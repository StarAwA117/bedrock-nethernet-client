'use strict'
/**
 * Routing matrix — which packet goes where, in which order.
 *
 * The relay has two legs and each has its own login conversation:
 *   room  -> relay client : network_settings, server_to_client_handshake, play_status, packs
 *   game  -> relay server : request_network_settings, login, client_to_server_handshake, packs
 *
 * A packet from one conversation must never appear in the other, and nothing may be *queued*
 * before that decision is made — the room takes 20-45s to connect, so the whole downstream login
 * happens while the upstream queue is still the only destination.
 *
 * This file pins that behaviour down so the ordering cannot regress again.
 */
const { describe, test } = require('node:test')
const assert = require('node:assert')
const { EventEmitter } = require('node:events')

const { modifyingRelayPlayer } = require('../src/relayPlayer')

/** Minimal stand-in for bedrock's player: enough for the forwarding paths. */
class FakePlayer extends EventEmitter {
  constructor () {
    super()
    this.startRelaying = false
    this.upInLog = () => {}
    this.downInLog = () => {}
    this.downQ = []
    this.upQ = []
    this.rawChunkCache = []
    this.chunkSendCache = []
    this.sentStartGame = false
    this.sent = []
    this.queued = []
    this.options = {}
    this.connection = { address: { hash: 'test' } }
    this.upstream = null
  }

  sendBuffer (buffer) { this.sent.push(buffer) }
  queue (name, params) { this.queued.push({ name, params }) }
  write (name, params) { this.queued.push({ name, params }) }
  flushUpQueue () {}
  close () {}
}

/** Player whose deserializer reports whatever name we hand it. */
function playerReporting (name, params = {}) {
  const Player = modifyingRelayPlayer(FakePlayer)
  const player = new Player()
  player.server = {
    deserializer: {
      parsePacketBuffer: () => ({ data: { name, params }, canceled: false }),
      dumpFailedBuffer: () => {}
    }
  }
  return player
}

const names = sent => sent.map(buffer => buffer.name)
const RAW = name => Object.assign(Buffer.from('00', 'hex'), { name })

describe('clientbound routing (room -> game)', () => {
  test("the room's own login never reaches the game, not even queued", () => {
    for (const name of ['network_settings', 'server_to_client_handshake']) {
      const player = playerReporting(name)
      player.readUpstream(RAW(name))
      assert.deepStrictEqual(player.sent, [], `${name} must not be sent`)
      assert.deepStrictEqual(player.downQ, [], `${name} must not be queued`)

      player.startRelaying = true // and still not after the game joined
      player.readUpstream(RAW(name))
      assert.deepStrictEqual(player.sent, [], `${name} must not be sent after join either`)
    }
  })

  test('world packets wait in downQ until the game has joined', () => {
    for (const name of ['resource_packs_info', 'start_game', 'player_list']) {
      const player = playerReporting(name)
      player.readUpstream(RAW(name))
      assert.strictEqual(player.downQ.length, 1, `${name} is queued`)
      assert.deepStrictEqual(player.sent, [], `${name} is not sent yet`)
    }
  })

  test('after join the same packets go straight out, untouched', () => {
    const player = playerReporting('resource_packs_info')
    player.startRelaying = true
    const packet = RAW('resource_packs_info')
    player.readUpstream(packet)
    assert.deepStrictEqual(player.sent, [packet])
  })

  test('chunks are held until start_game has been sent', () => {
    const player = playerReporting('level_chunk')
    player.startRelaying = true
    player.packsDone = true // the pack exchange is over: only the chunk rule is under test
    player.readUpstream(RAW('level_chunk'))
    assert.deepStrictEqual(player.sent, [], 'held back before start_game')
    assert.strictEqual(player.chunkCache.length, 1)

    player.server.deserializer.parsePacketBuffer = () => ({ data: { name: 'start_game', params: {} }, canceled: false })
    player.readUpstream(RAW('start_game'))
    assert.deepStrictEqual(player.sent.map(n => n.name), ['start_game'])
    assert.strictEqual(player.chunkCache.length, 1, 'still held: the 500ms mark has not passed')
  })
})

describe('downstream login always goes through the relay server', () => {
  test('readPacket hands the login to super even with no serverbound listener', () => {
    // Without this the game never receives `network_settings` and stalls on
    // "connecting to the multiplayer server" until it times out.
    const Player = modifyingRelayPlayer(FakePlayer)
    const player = new Player()
    const viaSuper = []
    player.startRelaying = false
    // FakePlayer has no super.readPacket: stub the base behaviour we care about.
    Object.getPrototypeOf(FakePlayer.prototype).readPacket = function (packet) { viaSuper.push(packet) }
    player.readPacket(RAW('request_network_settings'))
    assert.strictEqual(viaSuper.length, 1, 'login handled by the server side')
    assert.deepStrictEqual(player.upQ, [], 'and not queued for the room')
    delete Object.getPrototypeOf(FakePlayer.prototype).readPacket
  })
})

describe('serverbound routing (game -> room)', () => {
  test("the game's login is dropped before it can be queued", () => {
    for (const name of ['request_network_settings', 'login', 'client_to_server_handshake', 'resource_pack_client_response']) {
      const player = playerReporting(name)
      player.startRelaying = true
      player.readPacket(RAW(name))
      assert.deepStrictEqual(player.upQ, [], `${name} must not be queued`)

      player.upstream = { sent: [], sendBuffer (b) { this.sent.push(b) }, queue () {} }
      player.readPacket(RAW(name))
      assert.deepStrictEqual(player.upstream.sent, [], `${name} must not be forwarded`)
    }
  })

  test('gameplay packets queue while the room dials, then flush untouched', () => {
    const player = playerReporting('player_auth_input')
    const packet = RAW('player_auth_input')
    player.startRelaying = true
    player.readPacket(packet)
    assert.deepStrictEqual(player.upQ, [packet])

    const forwarded = []
    player.upstream = { sendBuffer: b => forwarded.push(b), queue: () => {} }
    player.readPacket(RAW('player_auth_input'))
    // The queued packet is flushed first, then the current one goes out.
    assert.strictEqual(forwarded.length, 2)
    assert.deepStrictEqual(player.upQ, [], 'the queue is drained')
  })
})
describe('pack handshake gating', () => {
  test('the world waits for the game to finish the pack exchange', () => {
    const player = playerReporting('resource_packs_info')
    player.startRelaying = true
    player.readUpstream(RAW('resource_packs_info'))
    assert.strictEqual(player.sent.length, 1, 'info is forwarded')

    // The room skips `resource_pack_stack`, so `start_game` arrives straight away: hold it.
    player.server.deserializer.parsePacketBuffer = () => ({ data: { name: 'start_game', params: {} }, canceled: false })
    player.readUpstream(RAW('start_game'))
    assert.deepStrictEqual(player.sent.map(n => n.name), ['resource_packs_info'], 'start_game held')
    assert.strictEqual(player.worldQueue.length, 1)

    // First answer: we supply the missing stack.
    player.server.deserializer.parsePacketBuffer = () => ({ data: { name: 'resource_pack_client_response', params: {} }, canceled: false })
    player.readPacket(RAW('resource_pack_client_response'))
    assert.deepStrictEqual(player.queued.map(q => q.name), ['resource_pack_stack'])

    // Second answer: the exchange is over, the world goes out.
    player.readPacket(RAW('resource_pack_client_response'))
    assert.deepStrictEqual(player.sent.map(n => n.name), ['resource_packs_info', 'start_game'])
    assert.strictEqual(player.worldQueue.length, 0)
  })

  test('a silent client cannot stall the session for ever', async () => {
    const player = playerReporting('resource_packs_info')
    player.startRelaying = true
    player.readUpstream(RAW('resource_packs_info'))
    player.server.deserializer.parsePacketBuffer = () => ({ data: { name: 'player_list', params: {} }, canceled: false })
    player.readUpstream(RAW('player_list'))
    assert.strictEqual(player.worldQueue.length, 1)
    player.markPacksDone() // what the timeout calls
    assert.deepStrictEqual(player.sent.map(n => n.name), ['resource_packs_info', 'player_list'])
  })
})

describe('memory guards', () => {
  test('held packets are capped, and chunks are the first to go', () => {
    const player = playerReporting('level_chunk')
    player.startRelaying = true
    player.server.options = { maxHeldBytes: 8 * 1024 } // 8 KB budget keeps the test tiny
    const chunk = Buffer.alloc(1024)
    for (let i = 0; i < 32; i++) player.readUpstream(chunk) // 32 KB offered
    assert.ok(player.heldBytes <= 8 * 1024, `held ${player.heldBytes} bytes`)
    assert.ok(player.chunkCache.length < 32, 'the rest was dropped')
    assert.ok(player.heldDropped > 0, 'and reported')
  })

  test('the watchdog is armed even while waiting for start_game', async () => {
    const Player = modifyingRelayPlayer(FakePlayer)
    const player = new Player()
    player.server = { options: { downstreamTimeoutMs: 10, maxHeldBytes: 1024 } }
    player.status = 3
    player.sentStartGame = false // still waiting for the room
    player.lastFrameAt = Date.now() - 10_000
    let closed = null
    player.close = reason => { closed = reason; player._closed = true }
    await new Promise(resolve => setTimeout(resolve, 400))
    clearInterval(player.idleTimer)
    assert.strictEqual(closed, 'timeout', 'a silent game is closed instead of buffering for ever')
  })
})

describe('large packets', () => {
  test('a per-name listener can force re-encoding with des.modified', () => {
    // `available_commands` is ~395 KB: too large to compare by value, so an in-place edit is only
    // seen through `des.modified`. The object handed to a per-name listener must be the same one
    // the change check reads, or the injection is silently dropped.
    const player = playerReporting('available_commands')
    player.packsDone = true
    player.startRelaying = true
    player.on('available_commands', (params, des) => {
      des.modified = true
      params.command_data = [{ name: 'star:neko' }]
    })
    player.readUpstream(Buffer.alloc(200_000))
    assert.deepStrictEqual(player.queued.map(q => q.name), ['available_commands'], 're-encoded')
    assert.deepStrictEqual(player.sent, [], 'not forwarded as the original bytes')
  })
})
