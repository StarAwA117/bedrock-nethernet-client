const { test, describe } = require('node:test')
const assert = require('node:assert')
const crypto = require('node:crypto')
const { HttpSignalingServer } = require('../src/httpSignaling')
const { loadIdentity, buildIdentityAttribute, withIdentity, canonicalFingerprints, derToRaw } = require('../src/serverIdentity')

/** raw R||S -> DER, so node's crypto can verify a JWS-style signature. */
function rawToDer (raw) {
  const encode = value => {
    let i = 0
    while (i < value.length - 1 && value[i] === 0) i++
    let bytes = value.subarray(i)
    if (bytes[0] & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes])
    return Buffer.concat([Buffer.from([0x02, bytes.length]), bytes])
  }
  const body = Buffer.concat([encode(raw.subarray(0, 48)), encode(raw.subarray(48))])
  return Buffer.concat([Buffer.from([0x30, body.length]), body])
}

const ANSWER = [
  'v=0',
  'o=- 1 2 IN IP4 127.0.0.1',
  's=-',
  'a=fingerprint:sha-256 AB:CD:EF',
  'a=fingerprint:sha-1 11:22',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'a=setup:active',
  ''
].join('\r\n')

describe('serverIdentity', () => {
  test('the answer assertion is a self-signed JWT plus a detached JWS over the fingerprints', () => {
    const identity = loadIdentity(false)
    const attribute = buildIdentityAttribute(identity, ANSWER, { domain: 'example.test' })
    const envelope = JSON.parse(Buffer.from(attribute, 'base64').toString('utf8'))

    assert.deepStrictEqual(envelope.idp, { domain: 'example.test', protocol: 'default' })
    const assertion = JSON.parse(envelope.assertion)
    const [jwtHeader, jwtBody, jwtSig] = assertion.token.split('.')
    const claims = JSON.parse(Buffer.from(jwtBody, 'base64url'))
    assert.ok(claims.cpk, 'cpk is what the client pins')
    assert.ok(claims.exp > claims.iat, 'tokens are rejected when clearly expired')

    const publicKey = crypto.createPublicKey({ key: claims.cpk, format: 'jwk' })
    // JWS/JWT ES384 signatures are the raw R||S pair (96 bytes for P-384), NOT ASN.1 DER:
    // a DER blob fails every standard verifier, which the client reports as "not invited".
    const jwtRaw = Buffer.from(jwtSig, 'base64url')
    assert.strictEqual(jwtRaw.length, 96, 'ES384 JWS signature is raw R||S')
    assert.ok(crypto.verify('sha384', Buffer.from(`${jwtHeader}.${jwtBody}`), publicKey, rawToDer(jwtRaw)), 'JWT signature')

    const [fpHeader, , fpSig] = assertion.fingerprints.split('.')
    const fpRaw = Buffer.from(fpSig, 'base64url')
    assert.strictEqual(fpRaw.length, 96, 'detached JWS signature is raw R||S')
    const payload = Buffer.from(canonicalFingerprints(ANSWER)).toString('base64url')
    assert.ok(crypto.verify('sha384', Buffer.from(`${fpHeader}.${payload}`), publicKey, rawToDer(fpRaw)),
      'fingerprint JWS signature')
  })

  test('the attribute is a session-level line placed before the first m= line', () => {
    const identity = loadIdentity(false)
    const sdp = withIdentity(ANSWER, buildIdentityAttribute(identity, ANSWER))
    const lines = sdp.split('\r\n')
    const identityAt = lines.findIndex(line => line.startsWith('a=identity:'))
    const mediaAt = lines.findIndex(line => line.startsWith('m='))
    assert.ok(identityAt > -1 && identityAt < mediaAt, 'a=identity must precede m=')
  })
})

describe('HttpSignalingServer', () => {
  async function start (overrides = {}) {
    const server = new HttpSignalingServer({
      host: '127.0.0.1',
      port: 0,
      networkId: 42n,
      getInfo: () => ({ name: 'test', protocol: 2225, version: '1.26.60', level: 'world', players: 1, maxPlayers: 8, gameType: 1 }),
      onOffer: async ({ sdp }) => `${sdp}\r\n;answered`,
      ...overrides
    })
    await server.listen()
    const { port } = server.server.address()
    return { server, base: `http://127.0.0.1:${port}` }
  }

  test('GET /v1/join answers the server info the game expects', async () => {
    const { server, base } = await start()
    try {
      const response = await fetch(`${base}/v1/join?version=1.26.60&protocol=2225&platform=1&id=9`)
      assert.strictEqual(response.status, 200)
      assert.match(response.headers.get('content-type'), /application\/json/)
      const info = await response.json()
      assert.deepStrictEqual(info, {
        name: 'test', protocol: 2225, version: '1.26.60', level: 'world', players: 1, maxPlayers: 8, gameType: 1
      })
    } finally {
      await server.close()
    }
  })

  test('POST /v1/join/{id} hands the offer to the handler and returns its answer', async () => {
    let seen = null
    const { server, base } = await start({ onOffer: async offer => { seen = offer; return ANSWER } })
    try {
      const response = await fetch(`${base}/v1/join/123456`, {
        method: 'POST',
        headers: { 'content-type': 'application/sdp' },
        body: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n'
      })
      assert.strictEqual(response.status, 200)
      assert.match(response.headers.get('content-type'), /application\/sdp/)
      assert.strictEqual(await response.text(), ANSWER)
      assert.strictEqual(seen.clientNetworkId, '123456', 'the client network id is passed along')
      assert.match(seen.sdp, /m=application/, 'the raw offer is passed along')
    } finally {
      await server.close()
    }
  })

  test('an empty offer is rejected with the message the game logs', async () => {
    const { server, base } = await start()
    try {
      const response = await fetch(`${base}/v1/join/1`, { method: 'POST', headers: { 'content-type': 'application/sdp' }, body: '' })
      assert.strictEqual(response.status, 400)
      assert.match(await response.text(), /Missing SDP offer/)
    } finally {
      await server.close()
    }
  })

  test('anything else is a 404, which tells the client NetherNet is unavailable', async () => {
    const { server, base } = await start()
    try {
      const response = await fetch(`${base}/nope`)
      assert.strictEqual(response.status, 404)
    } finally {
      await server.close()
    }
  })
})

describe('derToRaw', () => {
  test('round-trips a P-384 signature', () => {
    const { privateKey } = require('node:crypto').generateKeyPairSync('ec', { namedCurve: 'P-384' })
    const der = crypto.sign('sha384', Buffer.from('payload'), privateKey)
    const raw = derToRaw(der)
    assert.strictEqual(raw.length, 96)
    const publicKey = crypto.createPublicKey(privateKey)
    assert.ok(crypto.verify('sha384', Buffer.from('payload'), publicKey, der), 'sanity: DER verifies')
    assert.ok(crypto.verify('sha384', Buffer.from('payload'), publicKey, rawToDer(raw)), 'converted raw verifies')
  })
})
