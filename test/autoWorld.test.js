'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const { createSerializer } = require('bedrock-protocol/src/transforms/serializer')
const { NetherNetServer } = require('../src/server')
const {
  attachAutoWorld,
  buildStartGame,
  jigsawStructureData,
  voxelShapes,
  resourcePacksInfo,
  resourcePackStack
} = require('../src/autoWorld')

describe('minimal world bootstrap', () => {
  test('resource pack packets and start_game serialize for 1.26.60 and 1.26.70', () => {
    for (const version of ['1.26.60', '1.26.70']) {
      const serializer = createSerializer(version)
      assert.ok(serializer.createPacketBuffer({ name: 'resource_packs_info', params: resourcePacksInfo() }).length > 0)
      assert.ok(serializer.createPacketBuffer({ name: 'resource_pack_stack', params: resourcePackStack(version) }).length > 0)
      assert.ok(serializer.createPacketBuffer({ name: 'jigsaw_structure_data', params: jigsawStructureData() }).length > 0)
      assert.ok(serializer.createPacketBuffer({ name: 'voxel_shapes', params: voxelShapes() }).length > 0)
      const start = buildStartGame({ version, worldName: 'World', ownerId: '123', runtimeEntityId: 5n })
      const buffer = serializer.createPacketBuffer({ name: 'start_game', params: start })
      assert.ok(buffer.length > 0)
      assert.strictEqual(start.world_name, 'World')
      assert.strictEqual(start.runtime_entity_id, 5n)
    }
  })

  test('attachAutoWorld sends info -> stack -> start_game on a player join', async () => {
    const server = new EventEmitter()
    server.options = { version: '1.26.70', protocolVersion: 2259, gamemode: 'survival' }
    server.advertisement = { levelName: 'Test World', gamemodeId: 0 }
    attachAutoWorld(server, { chunkRadius: 1 })
    attachAutoWorld(server, { chunkRadius: 1 }) // idempotent

    const player = new EventEmitter()
    player.profile = { xuid: '42' }
    const sent = []
    player.write = (name, params) => sent.push([name, params])
    player.queue = (name, params) => sent.push([name, params])
    server.emit('connect', player)
    player.emit('join')
    assert.deepStrictEqual(sent.map(entry => entry[0]), ['resource_packs_info'])
    player.emit('resource_pack_client_response', { response_status: 'have_all_packs' })
    assert.deepStrictEqual(sent.map(entry => entry[0]), ['resource_packs_info', 'resource_pack_stack'])
    player.emit('resource_pack_client_response', { response_status: 'completed' })
    const names = sent.map(entry => entry[0])
    assert.ok(names.indexOf('jigsaw_structure_data') > 1)
    assert.ok(names.indexOf('voxel_shapes') > names.indexOf('jigsaw_structure_data'))
    assert.ok(names.indexOf('start_game') > names.indexOf('voxel_shapes'))
    assert.ok(names.includes('item_registry'))
    assert.ok(names.includes('biome_definition_list'))
    assert.ok(names.includes('player_list'))
    const start = sent.find(entry => entry[0] === 'start_game')[1]
    assert.strictEqual(start.world_name, 'Test World')
    assert.strictEqual(start.owner_identifier, '42')
    assert.strictEqual(player.entityId, 1n)
    player.emit('request_chunk_radius', { chunk_radius: 1 })
    await new Promise(resolve => setTimeout(resolve, 450))
    const after = sent.map(entry => entry[0])
    assert.ok(after.includes('level_chunk'))
    assert.ok(after.includes('subchunk'))
  })

  test('Server auto option attaches by default and can be disabled', () => {
    const automatic = new NetherNetServer({
      host: '127.0.0.1', port: 0, version: '1.26.70',
      nethernet: { identityFile: false }
    })
    assert.strictEqual(automatic.__autoWorldAttached, true)
    const disabled = new NetherNetServer({
      host: '127.0.0.1', port: 0, version: '1.26.70',
      auto: false,
      nethernet: { identityFile: false }
    })
    assert.notStrictEqual(disabled.__autoWorldAttached, true)
  })


  test('all emitted world packets serialize for 1.26.60 and 1.26.70 with docs-valid values', async () => {
    const server = new EventEmitter()
    server.options = { version: '1.26.70', protocolVersion: 2259, gamemode: 'survival', permissionLevel: 'member' }
    server.advertisement = { levelName: 'World', gamemodeId: 0 }
    attachAutoWorld(server, { chunkRadius: 1 })
    const player = new EventEmitter()
    player.profile = { name: 'Tester', uuid: '11111111-2222-3333-4444-555555555555', xuid: '42' }
    const packets = []
    player.write = (name, params) => packets.push([name, params])
    player.queue = (name, params) => packets.push([name, params])
    server.emit('connect', player)
    player.emit('join')
    player.emit('resource_pack_client_response')
    player.emit('resource_pack_client_response')
    player.emit('request_chunk_radius', { chunk_radius: 1 })
    await new Promise(resolve => setTimeout(resolve, 450))

    const names = packets.map(entry => entry[0])
    const publisher = packets.find(entry => entry[0] === 'network_chunk_publisher_update')[1]
    assert.ok(publisher.radius >= 64, 'view radius is in blocks, not chunks')
    const playerList = packets.find(entry => entry[0] === 'player_list')[1]
    const record = playerList.records[0]
    assert.strictEqual(record.build_platform, 12)
    assert.doesNotThrow(() => JSON.parse(record.skin_data.skin_resource_pack))
    assert.doesNotThrow(() => JSON.parse(record.skin_data.geometry_data))
    const jigsaw = packets.find(entry => entry[0] === 'jigsaw_structure_data')[1]
    assert.deepStrictEqual(Object.keys(jigsaw.structure_data.value).sort(), ['jigsaws', 'processors', 'structure_sets', 'template_pools'])
    assert.ok(names.includes('subchunk'))
    assert.ok(packets.some(entry => entry[0] === 'play_status' && entry[1].status === 'player_spawn'),
      'player_spawn must be sent after the initial chunks')
    assert.ok(names.lastIndexOf('play_status') > names.lastIndexOf('subchunk'))
    assert.ok(packets.some(entry => entry[0] === 'chunk_radius_update' && entry[1].chunk_radius === 1),
      'server echoes chunk_radius_update after request_chunk_radius')

    // subchunk_request is answered relative to the client's origin/offsets.
    const before = packets.length
    player.emit('subchunk_request', {
      dimension: 0,
      origin: { x: 2, y: 0, z: 3 },
      requests: [{ x: 1, y: 4, z: -1 }]
    })
    const requested = packets.slice(before).find(entry => entry[0] === 'subchunk')
    assert.ok(requested, 'subchunk_request must be answered')
    assert.deepStrictEqual(requested[1].origin, { x: 2, y: 0, z: 3 })
    assert.strictEqual(requested[1].entries[0].dx, 1)
    assert.strictEqual(requested[1].entries[0].dy, 4)
    assert.strictEqual(requested[1].entries[0].dz, -1)
    assert.strictEqual(requested[1].entries[0].result, 'success_all_air')

    for (const version of ['1.26.60', '1.26.70']) {
      const serializer = createSerializer(version)
      for (const [name, params] of packets) {
        assert.doesNotThrow(() => serializer.createPacketBuffer({ name, params }), `${version} ${name}`)
      }
    }
  })
})