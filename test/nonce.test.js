const { test, describe } = require('node:test')
const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const { captureSessionNonce, pickSessionXuid } = require('../src/room/session')

const XUID = '2535440000000000'

/** Minimal XboxSession stand-in exposing only what captureSessionNonce touches. */
function fakeSession (doc) {
  const s = new EventEmitter()
  s.state = 'open'
  s.current = doc
  s.get = async () => doc
  s.get = s.get.bind(s)
  return s
}

const docWithNonce = (nonce) => ({
  properties: { custom: { nonces: nonce == null ? undefined : { [XUID]: nonce, '111': 'other' } } },
  members: { me: { constants: { system: { xuid: XUID } } } }
})

describe('pickSessionXuid', () => {
  test('read our xuid from the session member snapshot (no getProfile)', () => {
    assert.strictEqual(pickSessionXuid(fakeSession(docWithNonce('aaa'))), XUID)
  })
  test('snapshot missing -> returns null without throwing', () => {
    assert.strictEqual(pickSessionXuid(fakeSession({})), null)
    assert.strictEqual(pickSessionXuid(null), null)
    assert.strictEqual(pickSessionXuid(undefined), null)
  })
})

describe('captureSessionNonce', () => {
  test('nonce already in the joinSession snapshot -> immediate hit, no get()', async () => {
    const session = fakeSession(docWithNonce('aaaa111122223333'))
    let getCalls = 0
    session.get = async () => { getCalls++; return session.current }

    const client = { nethernet: { session } }
    const config = {}
    const nonce = await captureSessionNonce(client, config, XUID, { timeoutMs: 500, intervalMs: 50 })

    assert.strictEqual(nonce, 'aaaa111122223333')
    assert.strictEqual(config.skinData.Nonce, 'aaaa111122223333')
    assert.strictEqual(client.nethernet.sessionNonce, 'aaaa111122223333')
    assert.strictEqual(getCalls, 0, 'a snapshot hit must not cost an API round trip')
  })

  test('snapshot missing -> an explicit session.get() fills it (the RE §10.4c fix)', async () => {
    // the snapshot is the joinSession response (no nonces); the server writes them after setActivity
    const stale = { properties: { custom: {} }, members: { me: { constants: { system: { xuid: XUID } } } } }
    const session = fakeSession(stale)
    let calls = 0
    session.get = async () => {
      calls++
      if (calls >= 2) return docWithNonce('fedcba9876543210') // written only on the second call
      return { ...stale, properties: { custom: { nonces: {} } } }
    }

    const client = { nethernet: { session } }
    const config = {}
    const nonce = await captureSessionNonce(client, config, XUID, { timeoutMs: 2000, intervalMs: 50 })

    assert.strictEqual(nonce, 'fedcba9876543210')
    assert.strictEqual(config.skinData.Nonce, 'fedcba9876543210')
    assert.ok(calls >= 2, 'must poll until the nonce appears')
  })

  test('an RTA-pushed "changed" event also hits', async () => {
    const stale = { properties: { custom: {} } }
    const session = fakeSession(stale)
    session.get = async () => stale // the API never yields it
    setTimeout(() => session.emit('changed', docWithNonce('rta0000000000000')), 40)

    const client = { nethernet: { session } }
    const config = {}
    const nonce = await captureSessionNonce(client, config, XUID, { timeoutMs: 2000, intervalMs: 1000 })

    assert.strictEqual(nonce, 'rta0000000000000')
  })

  test('never obtained -> times out to null, no skinData written', async () => {
    const session = fakeSession({ properties: { custom: { nonces: { '999': 'not-ours' } } } })
    session.get = async () => session.current

    const client = { nethernet: { session } }
    const config = {}
    const nonce = await captureSessionNonce(client, config, XUID, { timeoutMs: 150, intervalMs: 40 })

    assert.strictEqual(nonce, null)
    assert.strictEqual(config.skinData, undefined, 'must not write skinData without a nonce')
    assert.strictEqual(client.nethernet.sessionNonce, undefined)
  })

  test('session has no nonces field at all -> returns null quickly', async () => {
    const session = fakeSession({ properties: { custom: {} } })
    session.get = async () => session.current
    const client = { nethernet: { session } }
    const nonce = await captureSessionNonce(client, config(), XUID, { timeoutMs: 80, intervalMs: 30 })
    assert.strictEqual(nonce, null)
  })

  test('does not overwrite an explicit Nonce', async () => {
    const session = fakeSession(docWithNonce('from-service'))
    const client = { nethernet: { session } }
    const cfg = { skinData: { Nonce: 'operator-supplied' } }
    await captureSessionNonce(client, cfg, XUID, { timeoutMs: 200, intervalMs: 40 })
    assert.strictEqual(cfg.skinData.Nonce, 'operator-supplied')
  })

  test('no xuid / no session -> null immediately, no throw', async () => {
    assert.strictEqual(await captureSessionNonce({ nethernet: {} }, {}, null, {}), null)
    assert.strictEqual(await captureSessionNonce({}, {}, XUID, {}), null)
  })

  test('get() always rejects (session closed) -> no throw, exits on timeout', async () => {
    const session = fakeSession({ properties: { custom: {} } })
    session.get = async () => { throw new Error('Xbox session is not open') }
    const client = { nethernet: { session } }
    const nonce = await captureSessionNonce(client, {}, XUID, { timeoutMs: 120, intervalMs: 40 })
    assert.strictEqual(nonce, null)
  })
})

function config () {
  return {}
}
