'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const { createSerializer } = require('bedrock-protocol/src/transforms/serializer')
const { NetherNetServer } = require('../src/server')
const {
  attachMinimalWorld,
  buildStartGame,
  resourcePacksInfo,
  resourcePackStack
} = require('../src/minimalWorld')

describe('minimal world bootstrap', () => {
  test('resource pack packets and start_game serialize for 1.26.60 and 1.26.70', () => {
    for (const version of ['1.26.60', '1.26.70']) {
      const serializer = createSerializer(version)
      assert.ok(serializer.createPacketBuffer({ name: 'resource_packs_info', params: resourcePacksInfo() }).length > 0)
      assert.ok(serializer.createPacketBuffer({ name: 'resource_pack_stack', params: resourcePackStack(version) }).length > 0)
      const start = buildStartGame({ version, worldName: 'World', ownerId: '123', runtimeEntityId: 5n })
      const buffer = serializer.createPacketBuffer({ name: 'start_game', params: start })
      assert.ok(buffer.length > 0)
      assert.strictEqual(start.world_name, 'World')
      assert.strictEqual(start.runtime_entity_id, 5n)
    }
  })

  test('attachMinimalWorld sends info -> stack -> start_game on a player join', () => {
    const server = new EventEmitter()
    server.options = { version: '1.26.70', gamemode: 'survival' }
    server.advertisement = { levelName: 'Test World', gamemodeId: 0 }
    attachMinimalWorld(server)
    attachMinimalWorld(server) // idempotent

    const player = new EventEmitter()
    player.profile = { xuid: '42' }
    const sent = []
    player.write = (name, params) => sent.push([name, params])
    server.emit('connect', player)
    player.emit('join')
    assert.deepStrictEqual(sent.map(entry => entry[0]), ['resource_packs_info'])
    player.emit('resource_pack_client_response', { response_status: 'have_all_packs' })
    assert.deepStrictEqual(sent.map(entry => entry[0]), ['resource_packs_info', 'resource_pack_stack'])
    player.emit('resource_pack_client_response', { response_status: 'completed' })
    assert.deepStrictEqual(sent.map(entry => entry[0]), ['resource_packs_info', 'resource_pack_stack', 'start_game', 'chunk_radius_update'])
    const start = sent[2][1]
    assert.strictEqual(start.world_name, 'Test World')
    assert.strictEqual(start.owner_identifier, '42')
    assert.strictEqual(player.entityId, 1n)
  })

  test('Server minimalWorld option attaches automatically', () => {
    const server = new NetherNetServer({
      host: '127.0.0.1', port: 0, version: '1.26.70',
      minimalWorld: true,
      nethernet: { identityFile: false }
    })
    assert.strictEqual(server.__minimalWorldAttached, true)
  })
})
