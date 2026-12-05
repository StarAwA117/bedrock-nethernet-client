'use strict'
// The packets a Script API world uses to drive the client's UI are dropped before parsing.
const { describe, test } = require('node:test')
const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const mcData = require('minecraft-data')

const { muteServerUi, mutedPacketIds, readVarint, MUTED } = require('../src/serverUi')

const VERSION = '1.26.60'

/** Packet id -> name, straight from the schema the client will use. */
function mappings () {
  return mcData(`bedrock_${VERSION}`).protocol.types.mcpe_packet[1][0].type[1].mappings
}

function idOf (name) {
  const map = mappings()
  const id = Object.keys(map).find(key => map[key] === name)
  assert.ok(id != null, `${name} exists in ${VERSION}`)
  return Number(id)
}

/** A packet as far as this filter is concerned: the id, as a varint. */
function frame (name) {
  const id = idOf(name)
  return id < 128 ? Buffer.from([id]) : Buffer.from([(id & 0x7f) | 0x80, id >> 7])
}

class FakeClient extends EventEmitter {
  constructor () {
    super()
    this.seen = []
    this.readPacket = buffer => this.seen.push(buffer)
  }
}

describe('readVarint', () => {
  test('reads one and two byte varints', () => {
    assert.strictEqual(readVarint(Buffer.from([9])), 9)
    assert.strictEqual(readVarint(Buffer.from([186, 1])), 186)
    assert.strictEqual(readVarint(Buffer.from([0xac, 0x02])), 300)
  })

  test('gives up on something that is not a varint', () => {
    assert.strictEqual(readVarint(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80])), null)
    assert.strictEqual(readVarint(Buffer.alloc(0)), null)
  })
})

describe('mutedPacketIds', () => {
  test('the scoreboard is muted: it is a common way to label clients', () => {
    const ids = mutedPacketIds(VERSION)
    for (const name of ['set_display_objective', 'set_score', 'remove_objective']) {
      assert.ok(ids.has(idOf(name)), `${name} is muted`)
    }
  })

  test('resolves every muted name to an id for this version', () => {
    const ids = mutedPacketIds(VERSION)
    for (const name of MUTED) {
      assert.ok(ids.has(idOf(name)), `${name} is muted`)
    }
    assert.ok(!ids.has(idOf('text')), 'chat is never muted')
    assert.ok(!ids.has(idOf('move_player')), 'movement is never muted')
  })

  test('an unknown version mutes nothing, which is the safe direction', () => {
    assert.strictEqual(mutedPacketIds('0.0.0').size, 0)
  })
})

describe('muteServerUi', () => {
  test('drops dialogs, toasts, titles, camera and transfer; keeps chat and movement', () => {
    const client = new FakeClient()
    const ui = muteServerUi(client, { version: VERSION })

    for (const name of ['modal_form_request', 'toast_request', 'set_title', 'show_credits', 'boss_event',
      'transfer', 'player_fog', 'camera_instruction', 'camera_presets', 'camera_spline']) {
      client.readPacket(frame(name))
    }
    assert.deepStrictEqual(client.seen, [], 'none of them reach the client')
    assert.strictEqual(ui.dropped, 10)

    for (const name of ['text', 'move_player', 'level_chunk', 'start_game']) {
      client.readPacket(frame(name))
    }
    assert.strictEqual(client.seen.length, 4, 'everything else is passed through untouched')
  })

  test('dispose puts the client back', () => {
    const client = new FakeClient()
    const ui = muteServerUi(client, { version: VERSION })
    client.readPacket(frame('toast_request'))
    ui.dispose()
    client.readPacket(frame('toast_request'))
    assert.strictEqual(client.seen.length, 1)
  })

  test('a custom name list only mutes those', () => {
    const client = new FakeClient()
    muteServerUi(client, { version: VERSION, names: ['toast_request'] })
    client.readPacket(frame('toast_request'))
    client.readPacket(frame('set_title'))
    assert.strictEqual(client.seen.length, 1)
  })
})
