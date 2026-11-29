/**
 * Regression: upstream's `NethernetClient` wrapper only forwards `webrtcBackend`, so
 * nethernet keeps its default negotiation timeouts and the connection kills itself:
 *
 *   connecterror:14 = NegotiationTimeoutWaitingForResponse  (15s, waits for CONNECTRESPONSE)
 *   connecterror:9  = InactivityTimeout                     (only 5s, waits for ICE to go
 *                     connecting -> connected after the answer; over TURN this needs >5s)
 *
 * Both surface as "downstream stuck on resource packs, then refused": the upstream never
 * connects, `relay.on('join')` never fires, `readPacket` is never replaced, and zero
 * packets are relayed.
 */
const { test, describe } = require('node:test')
const assert = require('node:assert')
const { NetherNetClient } = require('../src/client')

function makeServicesClient (extra = {}) {
  return new NetherNetClient({
    host: '127.0.0.1',
    port: 19132,
    username: 'tester',
    version: '1.26.51',
    delayedInit: true,
    world: { pickSession: () => ({ sessionRef: { name: 'sess-x' } }) },
    nethernet: { networkId: 1n, peerPmsgId: 'fc9c3a27-1a9d-25f5-70de-745a536778f1', ...extra },
    authflow: { title: {}, getMinecraftCode: () => {}, getMicrosoftCode: () => {}, authenticate: async () => ({}) }
  })
}

describe('nethernet negotiation timeouts (not forwarded by the upstream wrapper)', () => {
  test('both timeouts are 45s under services signalling, not the upstream 15s / 5s', () => {
    const c = makeServicesClient()
    try {
      c.init()
      const inner = c.connection?.nethernet
      assert.ok(inner, 'must reach the nethernet Client instance')
      assert.strictEqual(inner.responseTimeoutMs, 45000, 'timeout waiting for CONNECTRESPONSE')
      assert.strictEqual(inner.inactivityTimeoutMs, 45000, 'timeout waiting for ICE connected (upstream default is only 5000)')
      assert.notStrictEqual(inner.inactivityTimeoutMs, 5000, 'must never be the upstream 5s default')
    } finally {
      try { c.close() } catch { /* noop */ }
    }
  })

  test('overridable via nethernet.responseTimeoutMs / inactivityTimeoutMs', () => {
    const c = makeServicesClient({ responseTimeoutMs: 1111, inactivityTimeoutMs: 2222 })
    try {
      c.init()
      const inner = c.connection.nethernet
      assert.strictEqual(inner.responseTimeoutMs, 1111)
      assert.strictEqual(inner.inactivityTimeoutMs, 2222)
    } finally {
      try { c.close() } catch { /* noop */ }
    }
  })

  // The upstream timer starts in `_connect()` while the client is still Disconnected, so it
  // covers RoomSignal + TURN auth + ICE — not just the handshake. At 9s it fired
  // "Connect timed out" and killed every join to a cross-network room before ICE finished
  // (the IP probe died this way on the first real attempt).
  test('connectTimeout defaults to 45s, not the upstream 9000', () => {
    const c = makeServicesClient()
    try {
      c.init()
      assert.strictEqual(c.options.connectTimeout, 45000)
      assert.notStrictEqual(c.options.connectTimeout, 9000, 'must never keep the upstream 9s default')
    } finally {
      try { c.close() } catch { /* noop */ }
    }
  })

  test('connectTimeout is overridable', () => {
    const c = makeServicesClient()
    c.options.connectTimeout = 1234
    try {
      c.init()
      assert.strictEqual(c.options.connectTimeout, 1234)
    } finally {
      try { c.close() } catch { /* noop */ }
    }
  })

})
