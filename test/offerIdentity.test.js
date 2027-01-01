'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const crypto = require('node:crypto')
const { loadIdentity, buildIdentityAttribute, withIdentity } = require('../src/serverIdentity')
const { validateOfferIdentity } = require('../src/offerIdentity')
const { HttpSignalingTransport } = require('../src/httpTransport')

const OFFER = [
  'v=0',
  'o=- 1 2 IN IP4 127.0.0.1',
  's=-',
  'a=fingerprint:sha-256 AB:CD:EF',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'a=setup:actpass',
  ''
].join('\r\n')

function signedOffer (options = {}) {
  const identity = loadIdentity(false)
  return withIdentity(OFFER, buildIdentityAttribute(identity, OFFER, options))
}

describe('offer identity validation', () => {
  test('accepts a client offer whose fingerprints JWS matches cpk', async () => {
    const result = await validateOfferIdentity(signedOffer({ domain: 'client.test' }))
    assert.strictEqual(result.ok, true)
    assert.strictEqual(result.idp.domain, 'client.test')
    assert.ok(result.claims.cpk)
    assert.ok(result.token)
  })

  test('rejects missing, malformed, tampered and expired assertions', async () => {
    const missing = await validateOfferIdentity(OFFER)
    assert.strictEqual(missing.ok, false)
    assert.match(missing.reason, /missing/)

    const malformed = await validateOfferIdentity(OFFER + 'a=identity:not-base64\r\n')
    assert.strictEqual(malformed.ok, false)
    assert.match(malformed.reason, /malformed/)

    const signed = signedOffer()
    const tampered = signed.replace('AB:CD:EF', '00:00:00')
    const badFp = await validateOfferIdentity(tampered)
    assert.strictEqual(badFp.ok, false)
    assert.match(badFp.reason, /fingerprints/)

    const expired = await validateOfferIdentity(signedOffer({ lifetimeDays: -1 }))
    assert.strictEqual(expired.ok, false)
    assert.match(expired.reason, /expired/)
  })

  test('supports a verifyToken hook and custom policy function', async () => {
    let seen = null
    const ok = await validateOfferIdentity(signedOffer(), {
      verifyToken: (token, claims) => { seen = { token, xuid: claims.xuid }; return true }
    })
    assert.strictEqual(ok.ok, true)
    assert.ok(seen.token.includes('.'))

    const rejected = await validateOfferIdentity(signedOffer(), { verifyToken: () => false })
    assert.strictEqual(rejected.ok, false)
    assert.match(rejected.reason, /verifyToken/)
  })

  test('HTTP transport can enforce verifyOfferIdentity and returns 403', async () => {
    const transport = new HttpSignalingTransport({
      host: '127.0.0.1',
      port: 0,
      networkId: 7n,
      version: '1.26.70',
      protocol: 2259,
      identityFile: false,
      gatherTimeoutMs: 400,
      verifyOfferIdentity: true
    })
    const { port } = await transport.listen()
    try {
      const response = await fetch(`http://127.0.0.1:${port}/v1/join/123`, {
        method: 'POST',
        headers: { 'content-type': 'application/sdp' },
        body: OFFER
      })
      assert.strictEqual(response.status, 403)
      assert.match(await response.text(), /client identity rejected/)
    } finally {
      await transport.close()
    }
  })
})
