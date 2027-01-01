'use strict'
/**
 * Server-side NetherNet identity assertion.
 *
 * `NetherNetOnboardingGuide.md` §5.2: every SDP answer must carry a session-level
 * `a=identity` attribute, even over plaintext HTTP — the client pins `cpk` (TOFU) and refuses
 * the connection when the attribute is missing or malformed.
 *
 *   envelope = base64(JSON { idp: {domain, protocol: 'default'}, assertion })
 *   assertion = JSON { token: <self-signed JWT carrying cpk>, fingerprints: <detached JWS> }
 *   fingerprints = detached JWS (ES384) over canonical JSON of the answer's a=fingerprint lines
 *
 * The keypair is the operator's long-lived identity: regenerating it re-prompts every client,
 * so it is persisted next to the process (or supplied by the caller).
 */
const crypto = require('node:crypto')
const fs = require('node:fs')

const b64url = input => Buffer.from(input).toString('base64url')

/**
 * Load or create the operator keypair.
 *
 * @param {string|false} [file] where to persist the private key; false = ephemeral
 * @returns {{privateKey: object, publicKeyJwk: object, pem: string}}
 */
function loadIdentity (file = 'nethernet-identity.pem') {
  let pem = null
  if (file) {
    try { pem = fs.readFileSync(file, 'utf8') } catch { /* first run */ }
  }
  const privateKey = pem
    ? crypto.createPrivateKey(pem)
    : crypto.generateKeyPairSync('ec', { namedCurve: 'P-384' }).privateKey
  if (file && !pem) {
    try { fs.writeFileSync(file, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 }) } catch { /* read-only fs */ }
  }
  return { privateKey, publicKeyJwk: crypto.createPublicKey(privateKey).export({ format: 'jwk' }) }
}

/** `sha-256:AB:CD:...` lines of a fingerprint attribute -> canonical JSON. */
function canonicalFingerprints (sdp) {
  const lines = String(sdp).split(/\r?\n/).filter(line => line.startsWith('a=fingerprint:'))
  const entries = lines.map(line => {
    const value = line.slice('a=fingerprint:'.length).trim()
    const [algorithm, ...rest] = value.split(' ')
    return { algorithm: algorithm.toLowerCase(), digest: rest.join(' ') }
  })
  return JSON.stringify({ fingerprint: entries })
}

/**
 * JWS/JWT ES384 expects the raw `R || S` concatenation (48 bytes each for P-384), while
 * `crypto.sign` returns ASN.1 DER. A DER signature is structurally a valid blob but every
 * standard verifier rejects it, which is exactly how a wrong-looking identity assertion shows
 * up as "you were not invited to this server".
 *
 * @param {Buffer} der
 * @param {number} [size] coordinate size in bytes (48 for P-384)
 * @returns {Buffer}
 */
function derToRaw (der, size = 48) {
  // SEQUENCE { INTEGER r, INTEGER s }
  let offset = 0
  if (der[offset++] !== 0x30) throw new Error('not a DER signature')
  let lengthByte = der[offset++]
  if (lengthByte & 0x80) offset += lengthByte & 0x7f // long form length
  const readInt = () => {
    if (der[offset++] !== 0x02) throw new Error('not a DER integer')
    const length = der[offset++]
    let value = der.subarray(offset, offset + length)
    offset += length
    while (value.length > size && value[0] === 0) value = value.subarray(1) // strip sign padding
    const padded = Buffer.alloc(size)
    value.copy(padded, size - value.length)
    return padded
  }
  const r = readInt()
  const sPart = readInt()
  return Buffer.concat([r, sPart])
}

/** `crypto.sign` output converted to the JWS form (raw R||S) for ES384. */
function signEs384Raw (data, privateKey) {
  return derToRaw(crypto.sign('sha384', Buffer.from(data), privateKey)).toString('base64url')
}

function signDetached (privateKey, payloadJson) {
  const header = b64url(JSON.stringify({ alg: 'ES384' }))
  const payload = b64url(payloadJson)
  return `${header}..${signEs384Raw(`${header}.${payload}`, privateKey)}`
}

/**
 * Build the complete `a=identity:...` attribute value for an answer SDP.
 *
 * @param {{privateKey: object, publicKeyJwk: object}} identity from loadIdentity()
 * @param {string} answerSdp the answer we are about to send
 * @param {{domain?: string, issuer?: string, lifetimeDays?: number}} [options]
 * @returns {string} attribute value (no `a=identity:` prefix)
 */
function buildIdentityAttribute (identity, answerSdp, options = {}) {
  const now = Math.floor(Date.now() / 1000)
  const days = options.lifetimeDays ?? 365
  const claims = {
    cpk: identity.publicKeyJwk,
    iat: now,
    exp: now + days * 24 * 3600,
    iss: options.issuer ?? options.domain ?? 'nethernet-relay'
  }
  const jwtHeader = b64url(JSON.stringify({ alg: 'ES384', typ: 'JWT' }))
  const jwtBody = b64url(JSON.stringify(claims))
  const jwtSig = signEs384Raw(`${jwtHeader}.${jwtBody}`, identity.privateKey)
  const token = `${jwtHeader}.${jwtBody}.${jwtSig}`

  const assertion = JSON.stringify({
    token,
    fingerprints: signDetached(identity.privateKey, canonicalFingerprints(answerSdp))
  })
  const envelope = {
    idp: { domain: options.domain ?? 'nethernet-relay', protocol: 'default' },
    assertion
  }
  return Buffer.from(JSON.stringify(envelope)).toString('base64')
}

/**
 * Insert `a=identity:...` into an SDP answer.
 *
 * The guide places it after the `a=fingerprint` lines and before the first `m=` line.
 *
 * @param {string} sdp
 * @param {string} attributeValue from buildIdentityAttribute()
 * @returns {string}
 */
function withIdentity (sdp, attributeValue) {
  const lines = String(sdp).split(/\r?\n/)
  const firstMedia = lines.findIndex(line => line.startsWith('m='))
  const insertAt = firstMedia === -1 ? lines.length : firstMedia
  lines.splice(insertAt, 0, `a=identity:${attributeValue}`)
  return lines.join('\r\n')
}

/** Build and insert the answer identity assertion in one step. */
function applyAnswerIdentity (identity, answerSdp, options = {}) {
  return withIdentity(answerSdp, buildIdentityAttribute(identity, answerSdp, options))
}

module.exports = { loadIdentity, buildIdentityAttribute, withIdentity, applyAnswerIdentity, canonicalFingerprints, signDetached, derToRaw }
