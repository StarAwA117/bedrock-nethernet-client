const { test, describe } = require('node:test')
const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const { modifyingRelayPlayer } = require('../src/relayPlayer')
const { NetherNetRelay } = require('../src/relay')

// Mirrors the parts of upstream's RelayPlayer that readUpstream touches, without a network.
class FakePlayer extends EventEmitter {
  constructor () {
    super()
    this.startRelaying = true
    this.upInLog = () => {}
    this.downQ = []
    this.chunkSendCache = []
    this.sentStartGame = false
    this.queued = []
    this.sent = []
    this.options = {}
    this.connection = { address: { hash: 'test' } }
  }

  close (reason) {
    this.closedWith = reason
    this.emit('close', reason)
  }

  queue (name, params) { this.queued.push({ name, params }) }
  // bedrock's Connection method used to forward untouched packets byte for byte
  sendBuffer (buffer) { this.sent.push(buffer) }
  disconnect (reason) { this.disconnected = reason }
}

function makePlayer (name, params) {
  const Fixed = modifyingRelayPlayer(FakePlayer)
  const player = new Fixed()
  player.server = {
    deserializer: {
      parsePacketBuffer: () => ({ data: { name, params }, canceled: false }),
      dumpFailedBuffer: () => {}
    }
  }
  player.on('clientbound', () => {}) // a listener selects the modifying path
  return player
}

describe('modifyingRelayPlayer', () => {
  test('a clientbound listener replacing params is what gets queued', () => {
    const player = makePlayer('text', { message: 'original' })
    player.on('clientbound', (data) => { data.params = { message: 'modified' } })
    player.readUpstream(Buffer.alloc(0))
    assert.deepStrictEqual(player.queued, [{ name: 'text', params: { message: 'modified' } }])
  })

  test('a clientbound listener renaming the packet is what gets queued', () => {
    const player = makePlayer('a', { x: 1 })
    player.on('clientbound', (data) => { data.name = 'b'; data.params = { y: 2 } })
    player.readUpstream(Buffer.alloc(0))
    assert.deepStrictEqual(player.queued, [{ name: 'b', params: { y: 2 } }])
  })

  test('des.canceled suppresses queueing', () => {
    const player = makePlayer('text', { message: 'x' })
    player.on('clientbound', (data, des) => { des.canceled = true })
    player.readUpstream(Buffer.alloc(0))
    assert.deepStrictEqual(player.queued, [])
  })

  test('in-place mutation still works', () => {
    const params = { message: 'before' }
    const player = makePlayer('text', params)
    player.on('clientbound', (data) => { data.params.message = 'after' })
    player.readUpstream(Buffer.alloc(0))
    assert.deepStrictEqual(player.queued, [{ name: 'text', params: { message: 'after' } }])
  })

  test('level_chunk before start_game is still cached, and flushed later', () => {
    const player = makePlayer('level_chunk', { x: 1 })
    player.packsDone = true // isolate the chunk ordering rule
    player.readUpstream(Buffer.alloc(0))
    assert.deepStrictEqual(player.queued, [])
    assert.strictEqual(player.chunkCache.length, 1)
    player.sentStartGame = true
    player.server.deserializer.parsePacketBuffer = () => ({ data: { name: 'text', params: { m: 'go' } }, canceled: false })
    player.readUpstream(Buffer.alloc(0))
    // The held-back chunk is released as its original bytes, then `text` follows untouched.
    assert.deepStrictEqual(player.queued, [], 'nothing needed re-encoding')
    assert.strictEqual(player.sent.length, 2, 'chunk + text')
  })

  test('login_success still short-circuits before the event', () => {
    const player = makePlayer('play_status', { status: 'login_success' })
    let seen = 0
    player.on('clientbound', () => { seen++ })
    player.readUpstream(Buffer.alloc(0))
    assert.strictEqual(seen, 0)
    assert.deepStrictEqual(player.queued, [])
  })

  test('a clientbound listener replacing params with a bad shape falls back to the original packet', () => {
    const player = makePlayer('text', { message: 'original' })
    // Simulate protodef rejecting the replacement (e.g. a required field was dropped).
    player.queue = (name, params) => {
      if (params && params.message === 'broken') throw new TypeError('SizeOf error for undefined')
      player.queued.push({ name, params })
    }
    const errors = []
    player.on('packetModifyError', (e) => errors.push(e))
    player.on('clientbound', (data) => { data.params = { message: 'broken' } })
    player.readUpstream(Buffer.alloc(0))
    // The relay survives and the unmodified packet still reaches the client.
    assert.deepStrictEqual(player.queued, [{ name: 'text', params: { message: 'original' } }])
    assert.strictEqual(errors.length, 1)
    assert.strictEqual(errors[0].direction, 'clientbound')
    assert.strictEqual(errors[0].name, 'text')
    assert.match(errors[0].error.message, /SizeOf error/)
  })

  test('a large packet nobody modified keeps its original bytes', () => {
    // Big packets (player_list, crafting_data) are the ones re-serialisation corrupts, so an
    // untouched one is forwarded verbatim.
    const player = makePlayer('player_list', { records: [] })
    player.on('clientbound', () => {}) // a listener that only reads
    const big = Buffer.alloc(200_000)
    player.readUpstream(big)
    assert.deepStrictEqual(player.sent, [big])
  })

  test('a modification that cannot even be rolled back is reported, not thrown', () => {
    const player = makePlayer('text', { message: 'broken' })
    player.queue = (name, params) => { throw new TypeError(`SizeOf error for ${params.message}`) }
    const errors = []
    player.on('packetModifyError', (e) => errors.push(e))
    player.on('clientbound', (data) => { data.params = { message: 'also-broken' } })
    assert.doesNotThrow(() => player.readUpstream(Buffer.alloc(0)))
    assert.strictEqual(errors.length, 2, 'first the bad edit, then the failed rollback')
    assert.ok(errors[1].originalError, 'the original failure is kept for diagnostics')
  })
})

describe('ModifyingRelayPlayer serverbound (readPacket)', () => {
  function makeServerboundPlayer (name, params) {
    const Fixed = modifyingRelayPlayer(FakePlayer)
    const player = new Fixed()
    player.upstream = {
      queued: [],
      sent: [],
      queue (n, p) { this.queued.push({ name: n, params: p }) },
      sendBuffer (b) { this.sent.push(b) }
    }
    player.upQ = []
    player.downInLog = () => {}
    player.flushUpQueue = () => {}
    player.enableChunkCaching = false
    player.server = {
      deserializer: {
        parsePacketBuffer: () => ({ data: { name, params }, canceled: false }),
        dumpFailedBuffer: () => {}
      }
    }
    player.on('serverbound', () => {}) // a listener selects the modifying path
    return player
  }

  test('a serverbound listener replacing params is what goes upstream', () => {
    const player = makeServerboundPlayer('text', { message: 'original' })
    player.on('serverbound', (data) => { data.params = { message: 'modified' } })
    player.readPacket(Buffer.alloc(0))
    assert.deepStrictEqual(player.upstream.queued, [{ name: 'text', params: { message: 'modified' } }])
  })

  test('a serverbound listener replacing params with a bad shape falls back to the original packet', () => {
    const player = makeServerboundPlayer('text', { message: 'original' })
    player.upstream.queue = (name, params) => {
      if (params && params.message === 'broken') throw new TypeError('SizeOf error for undefined')
      player.upstream.queued.push({ name, params })
    }
    const errors = []
    player.on('packetModifyError', (e) => errors.push(e))
    player.on('serverbound', (data) => { data.params = { message: 'broken' } })
    assert.doesNotThrow(() => player.readPacket(Buffer.alloc(0)))
    assert.deepStrictEqual(player.upstream.queued, [{ name: 'text', params: { message: 'original' } }])
    assert.strictEqual(errors.length, 1)
    assert.strictEqual(errors[0].direction, 'serverbound')
  })

  test('set_local_player_as_initialized still sets status and relays', () => {
    const player = makeServerboundPlayer('set_local_player_as_initialized', { position: [0, 0, 0] })
    player.readPacket(Buffer.alloc(0))
    assert.strictEqual(player.status, 3)
    assert.strictEqual(player.upstream.sent.length + player.upstream.queued.length, 1)
  })

  test('client_cache_status keeps forcing the chunk cache flag', () => {
    const player = makeServerboundPlayer('client_cache_status', { enabled: true })
    player.enableChunkCaching = false
    player.readPacket(Buffer.alloc(0))
    assert.deepStrictEqual(player.upstream.queued, [{ name: 'client_cache_status', params: { enabled: false } }])
  })

  test('canceled serverbound packets are not relayed', () => {
    const player = makeServerboundPlayer('text', { message: 'x' })
    player.on('serverbound', (data, des) => { des.canceled = true })
    player.readPacket(Buffer.alloc(0))
    assert.deepStrictEqual(player.upstream.queued, [])
  })

  test('before startRelaying it defers to super.readPacket', () => {
    const player = makeServerboundPlayer('text', { message: 'x' })
    player.startRelaying = false
    let calledSuper = false
    Object.getPrototypeOf(Object.getPrototypeOf(player)).readPacket = function () { calledSuper = true }
    player.readPacket(Buffer.alloc(0))
    assert.strictEqual(calledSuper, true)
  })

  test('packets before upstream connects go to upQ', () => {
    const player = makeServerboundPlayer('text', { message: 'x' })
    player.upstream = null
    player.readPacket(Buffer.from([1, 2, 3]))
    assert.strictEqual(player.upQ.length, 1)
  })
})

describe('NetherNetRelay wiring', () => {
  test('the relay swaps in the fixed RelayPlayer', () => {
    const relay = new NetherNetRelay({
      host: '127.0.0.1',
      port: 0,
      version: '1.26.51',
      raknetBackend: 'jsp-raknet',
      conLog: () => {}
    })
    assert.strictEqual(relay.RelayPlayer.name, 'ModifyingRelayPlayer')
  })
})

describe('inert without listeners', () => {
  // With nothing subscribed the relay must behave exactly like bedrock-protocol's Relay:
  // that is the whole promise of "copy upstream for the server side".
  test('readUpstream forwards raw bytes when nobody inspects S->C', () => {
    const Fixed = modifyingRelayPlayer(FakePlayer)
    const player = new Fixed()
    player.server = {
      deserializer: {
        parsePacketBuffer: () => ({ data: { name: 'text', params: {} }, canceled: false }),
        dumpFailedBuffer: () => {}
      }
    }
    const raw = Buffer.from('0011', 'hex')
    player.readUpstream(raw)
    assert.deepStrictEqual(player.sent, [raw])
  })

  test('readPacket forwards raw bytes when nobody inspects C->S', () => {
    const Fixed = modifyingRelayPlayer(FakePlayer)
    const player = new Fixed()
    player.startRelaying = true
    player.flushUpQueue = () => {}
    player.upstream = { sendBuffer (b) { (this.sent ??= []).push(b) } }
    player.server = { deserializer: { parsePacketBuffer: () => ({ data: { name: 'text', params: {} } }) } }
    const raw = Buffer.from('0a0b', 'hex')
    player.readPacket(raw)
    assert.deepStrictEqual(player.upstream.sent, [raw], 'the exact game bytes are forwarded')
  })
})

describe('stability guards', () => {
  test('the upstream queue forwards raw bytes, so an unparseable packet cannot throw', () => {
    const Fixed = modifyingRelayPlayer(FakePlayer)
    const player = new Fixed()
    const sent = []
    player.upstream = { sendBuffer: b => sent.push(b) }
    player.server = { deserializer: { parsePacketBuffer: () => { throw new Error('schema drift') } } }
    const packet = Buffer.from('deadbeef', 'hex')
    player.upQ = [packet]
    player.flushUpQueue()
    assert.deepStrictEqual(sent, [packet], 'forwarded untouched instead of re-encoded')
    assert.deepStrictEqual(player.upQ, [])
  })

  test('a silent downstream is closed once the player is initialised', async () => {
    const Fixed = modifyingRelayPlayer(FakePlayer)
    const player = new Fixed()
    player.server = { options: { transport: 'nethernet', downstreamTimeoutMs: 50 } }
    player.status = 3 // Initialized: the game is in the world and should be sending packets
    player.sentStartGame = true // the watchdog only applies once the world has been delivered
    player.lastFrameAt = Date.now() - 1000
    await new Promise(resolve => setTimeout(resolve, 600))
    player.idleTimer && clearInterval(player.idleTimer)
    assert.ok(player.closedWith, 'the player was closed by the watchdog')
  })
})

describe('per-name clientbound listeners', () => {
  test('only the named packet is re-encoded, the rest stay verbatim', () => {
    const Fixed = modifyingRelayPlayer(FakePlayer)
    const player = new Fixed()
    const seen = []
    player.server = {
      deserializer: {
        parsePacketBuffer: () => ({ data: { name: 'available_commands', params: { command_data: [] } }, canceled: false }),
        dumpFailedBuffer: () => {}
      }
    }
    player.on('available_commands', params => {
      params.command_data.push({ name: 'star:neko' })
      seen.push(params.command_data.length)
    })
    player.readUpstream(Buffer.from('c0ffee', 'hex'))
    assert.deepStrictEqual(seen, [1])
    assert.deepStrictEqual(player.queued.map(q => q.name), ['available_commands'])
  })
})

describe('raw forwarding (no listeners)', () => {
  test('an untouched clientbound packet goes out as the upstream bytes', () => {
    const Fixed = modifyingRelayPlayer(FakePlayer)
    const player = new Fixed()
    player.server = {
      deserializer: {
        parsePacketBuffer: () => ({ data: { name: 'move_entity_delta', params: { x: 1 } }, canceled: false }),
        dumpFailedBuffer: () => {}
      }
    }
    const raw = Buffer.from('cafebabe', 'hex')
    player.readUpstream(raw) // nothing subscribed
    assert.deepStrictEqual(player.sent, [raw], 'the exact upstream buffer is forwarded')
    assert.deepStrictEqual(player.queued, [], 'nothing is re-serialized')
  })

  test('with a listener the packet is re-encoded so modifications apply', () => {
    const Fixed = modifyingRelayPlayer(FakePlayer)
    const player = new Fixed()
    player.server = {
      deserializer: {
        parsePacketBuffer: () => ({ data: { name: 'move_entity_delta', params: { x: 1 } }, canceled: false }),
        dumpFailedBuffer: () => {}
      }
    }
    player.on('clientbound', data => { data.params = { x: 2 } })
    player.readUpstream(Buffer.from('cafebabe', 'hex'))
    assert.deepStrictEqual(player.queued, [{ name: 'move_entity_delta', params: { x: 2 } }])
    assert.deepStrictEqual(player.sent, [], 'the modified packet is not sent raw')
  })
})

describe('login packets stay on their own leg', () => {
  const packetFor = name => () => ({ data: { name, params: {} }, canceled: false })

  test("the room's resource packs never reach the game", () => {
    for (const name of ['network_settings', 'server_to_client_handshake']) {
      const player = new (modifyingRelayPlayer(FakePlayer))()
      player.server = { deserializer: { parsePacketBuffer: packetFor(name), dumpFailedBuffer: () => {} } }
      player.readUpstream(Buffer.from('00', 'hex'))
      assert.deepStrictEqual(player.sent, [], `${name} was filtered`)
      assert.deepStrictEqual(player.queued, [])
    }
  })

  test("the game's login is not even queued while the room is dialling", () => {
    // The room takes 20-45s to connect, so the whole downstream login happens before it exists.
    // Queueing it and flushing later is what made the room answer `unexpected_packet`.
    for (const name of ['request_network_settings', 'login', 'client_to_server_handshake', 'resource_pack_client_response']) {
      const player = new (modifyingRelayPlayer(FakePlayer))()
      player.startRelaying = false // the room is still dialling
      player.upstream = null
      player.upQ = []
      player.server = { deserializer: { parsePacketBuffer: packetFor(name), dumpFailedBuffer: () => {} } }
      player.readPacket(Buffer.from('00', 'hex'))
      assert.deepStrictEqual(player.upQ, [], `${name} must not be queued`)
      player.flushUpQueue()
      assert.deepStrictEqual(player.upQ, [], `${name} must not be flushed later either`)
    }
  })

  test("the game's login is never forwarded to the room", () => {
    for (const name of ['request_network_settings', 'login', 'client_to_server_handshake', 'resource_pack_client_response']) {
      const player = new (modifyingRelayPlayer(FakePlayer))()
      const forwarded = []
      player.upstream = { sendBuffer: b => forwarded.push(b), queue: () => forwarded.push('queued') }
      player.server = { deserializer: { parsePacketBuffer: packetFor(name), dumpFailedBuffer: () => {} } }
      player.readPacket(Buffer.from('00', 'hex'))
      assert.deepStrictEqual(forwarded, [], `${name} was not forwarded`)
    }
  })

  test('ordinary gameplay packets are still forwarded both ways', () => {
    const player = new (modifyingRelayPlayer(FakePlayer))()
    const forwarded = []
    player.upstream = { sendBuffer: b => forwarded.push(b), queue: () => {} }
    player.server = { deserializer: { parsePacketBuffer: packetFor('player_auth_input'), dumpFailedBuffer: () => {} } }
    const packet = Buffer.from('00', 'hex')
    player.readPacket(packet)
    assert.deepStrictEqual(forwarded, [packet])
  })
})
