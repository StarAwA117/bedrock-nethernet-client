const { test, describe } = require('node:test')
const assert = require('node:assert')
const dns = require('node:dns')
const { ensureIPv4, detectIPv6, forceIPv4Lookup, PROBE_HOSTS } = require('../src/network')

describe('detectIPv6', () => {
  test('probes the AAAA of the hosts we actually use', async () => {
    const resolved = []
    const probed = []
    const reachable = await detectIPv6({
      resolve: async (host) => { resolved.push(host); return ['2001:db8::1', '2001:db8::2'] },
      probe: async (address) => { probed.push(address); return true }
    })
    assert.strictEqual(reachable, true)
    assert.deepStrictEqual(resolved, [PROBE_HOSTS[0]], 'stops at the first working host')
    assert.deepStrictEqual(probed, ['2001:db8::1'], 'stops at the first working address')
  })

  test('false when every address fails', async () => {
    let calls = 0
    const reachable = await detectIPv6({
      resolve: async () => ['2001:db8::1', '2001:db8::2'],
      probe: async () => { calls++; return false }
    })
    assert.strictEqual(reachable, false)
    assert.strictEqual(calls, PROBE_HOSTS.length * 2, 'tries both addresses of every host')
  })

  test('a host without AAAA records is skipped', async () => {
    const reachable = await detectIPv6({ resolve: async () => [], probe: async () => true })
    assert.strictEqual(reachable, false)
  })
})

describe('forceIPv4Lookup', () => {
  test('patches dns.lookup to default family 4 and is idempotent', () => {
    const before = dns.lookup
    forceIPv4Lookup()
    const patched = dns.lookup
    assert.notStrictEqual(patched, before, 'lookup must be replaced')
    assert.strictEqual(patched.__forcedIPv4, true)

    forceIPv4Lookup()
    assert.strictEqual(dns.lookup, patched, 'a second call must not wrap it again')
  })
})

describe('ensureIPv4', () => {
  test('is memoised: the second call costs nothing', async () => {
    const first = await ensureIPv4()
    const start = Date.now()
    const second = await ensureIPv4()
    assert.strictEqual(second, first)
    assert.ok(Date.now() - start < 20, 'second call must not re-probe')
  })
})
