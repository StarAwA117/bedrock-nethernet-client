'use strict'
// Structural validation of a client's SDP `a=identity` assertion (NetherNet HTTP/Xbox signaling).
//
// The client token is a Minecraft-issued GameServerToken: its signature needs Mojang's public
// keys (not bundled here), but its `cpk` claim is the client's DTLS public key and MUST sign the
// detached JWS over the offer's `a=fingerprint` lines. We verify that binding by default and
// optionally call a caller-supplied `verifyToken(token, claims)` hook for issuer verification.

const crypto = require('node:crypto')
const { canonicalFingerprints } = require('./serverIdentity')

function rawToDer (raw, size = 48) {
  if (!Buffer.isBuffer(raw) || raw.length !== size * 2) throw new Error('expected raw ES384 signature (96 bytes)')
  const encodeInt = value => {
    let i = 0
    while (i < value.length - 1 && value[i] === 0) i++
    let bytes = value.subarray(i)
    if (bytes[0] & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes])
    return Buffer.concat([Buffer.from([0x02, bytes.length]), bytes])
  }
  const body = Buffer.concat([encodeInt(raw.subarray(0, size)), encodeInt(raw.subarray(size))])
  return Buffer.concat([Buffer.from([0x30, body.length]), body])
}

/** Extract `a=identity:<base64>` from an SDP, or null. */
function extractIdentityAttribute (sdp) {
  for (const line of String(sdp ?? '').split(/\r?\n/)) {
    if (line.startsWith('a=identity:')) return line.slice('a=identity:'.length).trim()
    if (line.startsWith('a=identity')) return line.slice('a=identity'.length).trim()
  }
  return null
}

function decodeJwtPart (part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
}

/**
 * Validate the client assertion embedded in an offer SDP.
 *
 * @param {string} sdp offer SDP
 * @param {{verifyFingerprints?: boolean, verifyToken?: Function}} [options]
 * @returns {Promise<{ok: boolean, reason?: string, claims?: object, idp?: object, token?: string}>}
 */
async function validateOfferIdentity (sdp, options = {}) {
  const raw = extractIdentityAttribute(sdp)
  if (!raw) return { ok: false, reason: 'missing a=identity assertion' }
  let envelope
  try {
    envelope = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'))
    if (typeof envelope?.assertion === 'string') envelope.assertion = JSON.parse(envelope.assertion)
  } catch (error) {
    return { ok: false, reason: `malformed identity envelope: ${error.message}` }
  }
  const token = envelope?.assertion?.token
  const fingerprints = envelope?.assertion?.fingerprints
  if (typeof token !== 'string' || typeof fingerprints !== 'string') {
    return { ok: false, reason: 'assertion needs token and fingerprints' }
  }
  const parts = token.split('.')
  if (parts.length !== 3) return { ok: false, reason: 'malformed token JWT' }
  let claims
  let header
  try {
    claims = decodeJwtPart(parts[1])
    header = decodeJwtPart(parts[0])
  } catch (error) {
    return { ok: false, reason: `unreadable token: ${error.message}` }
  }
  if (!claims?.cpk || typeof claims.cpk !== 'object') return { ok: false, reason: 'token is missing cpk' }
  if (claims.exp != null && Number(claims.exp) * 1000 < Date.now()) return { ok: false, reason: 'token is expired' }

  if (options.verifyFingerprints !== false) {
    let publicKey
    try {
      publicKey = crypto.createPublicKey({ key: claims.cpk, format: 'jwk' })
    } catch (error) {
      return { ok: false, reason: `invalid cpk: ${error.message}` }
    }
    const fpParts = fingerprints.split('.')
    if (fpParts.length !== 3) return { ok: false, reason: 'malformed fingerprints JWS' }
    const signingInput = `${fpParts[0]}.${Buffer.from(canonicalFingerprints(sdp)).toString('base64url')}`
    let verified = false
    try {
      const sig = Buffer.from(fpParts[2], 'base64url')
      const alg = decodeJwtPart(fpParts[0])?.alg ?? header?.alg ?? 'ES384'
      const digest = alg === 'ES256' ? 'sha256' : 'sha384'
      const key = publicKey
      const signature = sig.length === 64 ? rawToDer(sig, 32) : rawToDer(sig, 48)
      verified = crypto.verify(digest, Buffer.from(signingInput), key, signature)
    } catch {
      verified = false
    }
    if (!verified) return { ok: false, reason: 'fingerprints JWS does not match cpk' }
  }

  if (typeof options.verifyToken === 'function') {
    try {
      const trusted = await options.verifyToken(token, claims, envelope)
      if (trusted === false) return { ok: false, reason: 'token was rejected by verifyToken' }
    } catch (error) {
      return { ok: false, reason: `token verification failed: ${error.message}` }
    }
  }

  return {
    ok: true,
    idp: envelope.idp ?? null,
    claims,
    token,
    xuid: claims.xuid ?? claims.XUID ?? null
  }
}

/** Evaluate a Server's verifyOfferIdentity option (false/true/object/function). */
async function verifyOfferPolicy (sdp, policy) {
  if (!policy) return { ok: true, skipped: true }
  if (typeof policy === 'function') {
    const result = await policy(sdp)
    return result === false ? { ok: false, reason: 'client offer rejected' } : { ok: true, result }
  }
  return validateOfferIdentity(sdp, typeof policy === 'object' ? policy : {})
}

module.exports = { validateOfferIdentity, verifyOfferPolicy, extractIdentityAttribute, rawToDer }
