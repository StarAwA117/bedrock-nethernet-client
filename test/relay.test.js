const { test, describe } = require('node:test')
const assert = require('node:assert')
const { Relay } = require('bedrock-protocol')
const {
  NetherNetRelay,
  isNethernetDestination,
  buildUpstreamOptions,
  buildUpstreamSkinData
} = require('../src/relay')

// raknet-native has no prebuilt binary on this platform, and upstream's
// defaultOptions.raknetBackend is 'raknet-native', which throws instead of falling back
// (rak.js only try/catches when no backend is given). So the pure JS backend must be
// selected explicitly when constructing a Relay.
const RELAY_OPTS = {
  host: '127.0.0.1',
  port: 0,
  version: '1.26.60',
  raknetBackend: 'jsp-raknet',
  conLog: () => {}
}

describe('NetherNetRelay class', () => {
  test('can be constructed offline with the jsp-raknet backend', () => {
    const relay = new NetherNetRelay({
      ...RELAY_OPTS,
      destination: { transport: 'raknet', host: 'example.com', port: 19132 }
    })
    try {
      assert.ok(relay instanceof Relay)
      assert.ok(relay instanceof NetherNetRelay)
      assert.deepStrictEqual(relay.options.destination, { transport: 'raknet', host: 'example.com', port: 19132 })
      assert.strictEqual(typeof relay.openUpstreamConnection, 'function')
      // upstream Relay behaviour must be preserved (queues / MITM events / teardown)
      assert.strictEqual(typeof relay.RelayPlayer, 'function')
    } finally {
      relay.close()
    }
  })

  test('raknet destinations are delegated to upstream', async () => {
    const original = Relay.prototype.openUpstreamConnection
    let called = null
    Relay.prototype.openUpstreamConnection = async function (ds, addr) {
      called = { ds, addr }
      return 'SUPER-RESULT'
    }
    try {
      const relay = new NetherNetRelay({
        ...RELAY_OPTS,
        destination: { transport: 'raknet', host: 'example.com', port: 19132 }
      })
      try {
        const r = await relay.openUpstreamConnection({ fake: 'player' }, 'addr-1')
        assert.strictEqual(r, 'SUPER-RESULT')
        assert.deepStrictEqual(called, { ds: { fake: 'player' }, addr: 'addr-1' })
      } finally {
        relay.close()
      }
    } finally {
      Relay.prototype.openUpstreamConnection = original
    }
  })
})

describe('offline', () => {
  test('means "accept self-signed downstream logins" and never reaches the room', () => {
    // The two sides are independent: `offline` is about the game connecting to this relay,
    // while the room upstream always uses the real account.
    const relay = new NetherNetRelay({
      ...RELAY_OPTS,
      offline: true,
      destination: { hostName: 'Steve' }
    })
    try {
      assert.strictEqual(relay.options.offline, true)
      const upstream = buildUpstreamOptions(relay.options, { hostName: 'Steve' }, undefined)
      assert.notStrictEqual(upstream.offline, true, 'the room must stay online')
    } finally {
      relay.close()
    }
  })

  test('is allowed for a plain RakNet destination, where it only means "do not sign in"', () => {
    const relay = new NetherNetRelay({
      ...RELAY_OPTS,
      offline: true,
      destination: { transport: 'raknet', host: '127.0.0.1', port: 19132 }
    })
    try {
      assert.strictEqual(relay.options.offline, true)
    } finally {
      relay.close()
    }
  })

  test('omitting offline is fine and matches the upstream default (false)', () => {
    const relay = new NetherNetRelay({
      ...RELAY_OPTS,
      destination: { transport: 'raknet', host: 'example.com', port: 19132 }
    })
    try {
      assert.strictEqual(relay.options.offline, false)
    } finally {
      relay.close()
    }
  })
})

describe('isNethernetDestination', () => {
  const cases = [
    ['hostName gamertag', { hostName: 'Steve' }, true],
    ['room object', { room: { nethernetId: '1', pmsgId: '2' } }, true],
    ['room string (a session name)', { room: 'sess_abc' }, true],
    ['world (upstream shape)', { world: { pickSession: s => s[0] } }, true],
    ['explicit raknet', { host: 'play.example.com', port: 19132, transport: 'raknet' }, false],
    ['empty object', {}, false]
  ]
  for (const [name, dest, want] of cases) {
    test(`${name} -> ${want}`, () => assert.strictEqual(isNethernetDestination(dest), want))
  }
  test('null / undefined do not throw', () => {
    assert.strictEqual(isNethernetDestination(null), false)
    assert.strictEqual(isNethernetDestination(undefined), false)
  })
})

describe('buildUpstreamSkinData', () => {
  test('strips the downstream Nonce (the upstream session issues its own)', () => {
    const out = buildUpstreamSkinData({ Skin: 's', Nonce: 'downstream-nonce', Cape: 'c' })
    assert.deepStrictEqual(out, { Skin: 's', Cape: 'c' }, 'Nonce must be removed')
    assert.ok(!('Nonce' in out))
  })

  test('undefined input returns an empty object', () => {
    assert.deepStrictEqual(buildUpstreamSkinData(undefined), {})
    assert.deepStrictEqual(buildUpstreamSkinData(null), {})
  })

  test('does not mutate the input (returns a copy)', () => {
    const input = { Nonce: 'keep-me' }
    buildUpstreamSkinData(input)
    assert.strictEqual(input.Nonce, 'keep-me', 'the original object must not change')
  })
})

describe('buildUpstreamOptions', () => {
  const relayOpts = {
    version: '1.26.60',
    credentials: '/tmp/operator.json',
    conLog: () => {},
    authflow: { fake: true }
  }
  const ds = { skinData: { Skin: 's', Nonce: 'bad' }, profile: { xuid: '111', name: 'Bob' } }

  test('world destination -> forwards world + the relay credentials', () => {
    const o = buildUpstreamOptions(relayOpts, { world: { pickSession: s => s[0] } }, ds)
    assert.ok(o.world)
    assert.strictEqual(o.version, '1.26.60')
    assert.strictEqual(o.credentials, '/tmp/operator.json')
    assert.strictEqual(o.username, undefined, 'username is no longer part of the API')
    assert.strictEqual(o.authflow, relayOpts.authflow, 'authflow must be forwarded (tests rely on it)')
    assert.strictEqual(o.autoInitPlayer, false, 'upstream must stay passive; the downstream drives the stream')
    assert.strictEqual(o.skinData.Nonce, undefined, 'the downstream Nonce must never reach the upstream')
    assert.strictEqual(o.skinData.Skin, 's')
  })

  test('room destination', () => {
    const o = buildUpstreamOptions(relayOpts, { room: { nethernetId: '9', pmsgId: 'u' } }, ds)
    assert.strictEqual(typeof o.room, 'object')
    assert.strictEqual(o.room.nethernetId, '9')
  })

  test('works without a downstream player (empty skinData)', () => {
    const o = buildUpstreamOptions(relayOpts, { world: { pickSession: s => s[0] } }, undefined)
    assert.strictEqual(o.credentials, '/tmp/operator.json')
    assert.deepStrictEqual(o.skinData, {})
  })

  test('hostName / room destinations are forwarded verbatim', () => {
    const byHost = buildUpstreamOptions(relayOpts, { hostName: 'SomeGamertag' }, ds)
    assert.strictEqual(byHost.hostName, 'SomeGamertag')
    const byRoom = buildUpstreamOptions(relayOpts, { room: 'abc-123' }, ds)
    assert.strictEqual(byRoom.room, 'abc-123')
  })

  test('destination.credentials wins over the relay account', () => {
    const o = buildUpstreamOptions(relayOpts, { hostName: 'X', credentials: '/tmp/alt.json' }, ds)
    assert.strictEqual(o.credentials, '/tmp/alt.json')
  })

  test('onMsaCode receives the downstream player', () => {
    let got = null
    const opts = { ...relayOpts, onMsaCode: (info, player) => { got = player } }
    const o = buildUpstreamOptions(opts, { world: { pickSession: s => s[0] } }, ds)
    o.onMsaCode({ user_code: 'ABCD' })
    assert.strictEqual(got, ds, 'the downstream RelayPlayer must be passed to onMsaCode')
  })

  test('destination nonce timeout is forwarded', () => {
    const o = buildUpstreamOptions(relayOpts, { room: 'sess_x', sessionNonceTimeoutMs: 1234 }, ds)
    assert.strictEqual(o.sessionNonceTimeoutMs, 1234)
  })

  test('connectTimeout defaults to 45s (signalling+TURN alone takes 5-6s, upstream 9s is too short)', () => {
    const def = buildUpstreamOptions(relayOpts, { world: { pickSession: s => s[0] } }, ds)
    assert.strictEqual(def.connectTimeout, 45000)
    const over1 = buildUpstreamOptions(relayOpts, { world: { pickSession: s => s[0] }, connectTimeout: 1234 }, ds)
    assert.strictEqual(over1.connectTimeout, 1234)
    const over2 = buildUpstreamOptions({ ...relayOpts, upstreamConnectTimeout: 777 }, { world: { pickSession: s => s[0] } }, ds)
    assert.strictEqual(over2.connectTimeout, 777)
  })

  test('not shadowed by Server defaultOptions.connectTimeout=9000 (regression)', () => {
    // NetherNetRelay extends Server and Server does
    // `this.options = { ...Options.defaultOptions, ...options }`, so relayOptions.connectTimeout
    // is always 9000. Writing `?? relayOptions.connectTimeout` therefore never reached 45000
    // and the connection died mid-signalling at ~8.9s.
    const withServerDefaults = { ...relayOpts, connectTimeout: 9000, offline: false, transport: 'raknet' }
    const o = buildUpstreamOptions(withServerDefaults, { world: { pickSession: s => s[0] } }, ds)
    assert.strictEqual(o.connectTimeout, 45000,
      'must use a key that does not clash with upstream defaults, or 9000 beats 45000')
  })

  test('the upstream never inherits the downstream offline/transport defaults', () => {
    const o = buildUpstreamOptions({ ...relayOpts, offline: true, transport: 'raknet' }, { world: { pickSession: s => s[0] } }, ds)
    assert.notStrictEqual(o.offline, true, 'the upstream must not inherit the relay offline:true')
    assert.strictEqual(o.transport, undefined, 'transport is decided by normalizeClientOptions and must not be forwarded')
  })
})

describe('listen() errors', () => {
  test('a taken TCP port is reported for a NetherNet relay', async () => {
    const net = require('node:net')
    const block = net.createServer()
    await new Promise(resolve => block.listen(0, '127.0.0.1', resolve))
    const port = block.address().port
    const relay = new NetherNetRelay({
      ...RELAY_OPTS,
      host: '127.0.0.1',
      port,
      destination: { hostName: 'Steve' }
    })
    assert.strictEqual(relay.options.transport, 'nethernet', '1.26.60 is NetherNet only')
    try {
      await assert.rejects(() => relay.listen(), /TCP port \d+ on 127\.0\.0\.1 is already in use/)
    } finally {
      relay.close()
      await new Promise(resolve => block.close(resolve))
    }
  })

  test('a taken UDP port is reported in terms of the port, not "is the port free?"', async () => {
    const dgram = require('node:dgram')
    const block = dgram.createSocket('udp4')
    await new Promise(resolve => block.bind(0, '127.0.0.1', resolve))
    const port = block.address().port
    const relay = new NetherNetRelay({
      ...RELAY_OPTS,
      host: '127.0.0.1',
      port,
      transport: 'raknet', // this case is about the UDP listener
      destination: { hostName: 'Steve' }
    })
    try {
      await assert.rejects(() => relay.listen(), /UDP port \d+ on 127\.0\.0\.1 is already in use/)
      await assert.rejects(() => relay.listen(), /ss -ulnp/)
    } finally {
      relay.close()
      await new Promise(resolve => block.close(resolve))
    }
  })
})
