'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const { NetherNetServer } = require('../src/server')
const { normalizeGamemode, gamemodeId, difficultyId, normalizePermissionLevel } = require('../src/serverOptions')
const { buildStartGame } = require('../src/minimalWorld')
const { buildWorldProperties, normalizeJoinability, pmidFromToken } = require('../src/xboxTransport')

describe('server option helpers', () => {
  test('gamemode, difficulty and permission level normalize', () => {
    assert.strictEqual(normalizeGamemode('Creative'), 'creative')
    assert.strictEqual(normalizeGamemode(2), 'adventure')
    assert.strictEqual(normalizeGamemode('bogus'), 'survival')
    assert.strictEqual(gamemodeId('spectator'), 6)
    assert.strictEqual(gamemodeId('bogus', 1), 1)
    assert.strictEqual(difficultyId('hard'), 3)
    assert.strictEqual(difficultyId(99), 3)
    assert.strictEqual(difficultyId('nope'), 1)
    assert.strictEqual(normalizePermissionLevel('Operator'), 'operator')
    assert.strictEqual(normalizePermissionLevel('bogus'), 'member')
  })

  test('pmidFromToken reads the pmid claim and ignores malformed tokens', () => {
    const payload = Buffer.from(JSON.stringify({ pmid: '11111111-2222-3333-4444-555555555555' })).toString('base64url')
    assert.strictEqual(pmidFromToken(`MCToken a.${payload}.sig`), '11111111-2222-3333-4444-555555555555')
    assert.strictEqual(pmidFromToken('nope'), null)
    assert.strictEqual(pmidFromToken(''), null)
  })
})

describe('Server vanilla-style options', () => {
  test('advertisement reflects gamemode, hardcore, editor and world names', () => {
    const server = new NetherNetServer({
      host: '127.0.0.1', port: 0, version: '1.26.70',
      motd: { motd: 'MOTD', levelName: 'Level' },
      hostName: 'Room', worldName: 'World',
      gamemode: 'creative', hardcore: true, editorWorld: true,
      maxPlayers: 12, nethernet: { identityFile: false }
    })
    assert.strictEqual(server.advertisement.motd, 'MOTD')
    assert.strictEqual(server.advertisement.levelName, 'World')
    assert.strictEqual(server.hostName, 'Room')
    assert.strictEqual(server.worldName, 'World')
    assert.strictEqual(server.advertisement.gamemodeId, 1)
    assert.strictEqual(server.advertisement.hardcore, true)
    assert.strictEqual(server.advertisement.isEditorWorld, true)
    assert.strictEqual(server.advertisement.playersMax, 12)
    assert.strictEqual(server.options.gamemode, 'creative')
    assert.strictEqual(server.options.difficulty, 1)
    assert.strictEqual(server.options.permissionLevel, 'member')
  })

  test('upstream Server defaults remain (maxPlayers 3, offline false)', () => {
    const server = new NetherNetServer({ host: '127.0.0.1', port: 0, version: '1.26.70' })
    assert.strictEqual(server.options.maxPlayers, 3)
    assert.strictEqual(server.options.offline, false)
    assert.strictEqual(server.options.transport, 'nethernet')
  })

  test('conLog option is honoured', () => {
    const logs = []
    const custom = (message, ...args) => logs.push([message, ...args])
    const server = new NetherNetServer({ host: '127.0.0.1', port: 0, version: '1.26.70', conLog: custom })
    assert.strictEqual(server.conLog, custom)
  })
})

describe('vanilla start_game and world properties options', () => {
  test('buildStartGame honours difficulty, hardcore, seed, commands and permissions', () => {
    const packet = buildStartGame({
      version: '1.26.70', worldName: 'World', gamemode: 'adventure',
      difficulty: 'hard', hardcore: true, seed: '12345',
      spawnPosition: { x: 10, y: 70, z: 20 },
      enableCommands: false, achievementsDisabled: false, broadcastToLan: true,
      levelId: 'custom-level', permissionLevel: 'operator', serverChunkTickRange: 8
    })
    assert.strictEqual(packet.player_gamemode, 'adventure')
    assert.strictEqual(packet.world_gamemode, 'adventure')
    assert.strictEqual(packet.difficulty, 3)
    assert.strictEqual(packet.hardcore, true)
    assert.strictEqual(packet.seed, 12345n)
    assert.deepStrictEqual(packet.spawn_position, { x: 10, y: 70, z: 20 })
    assert.strictEqual(packet.enable_commands, false)
    assert.strictEqual(packet.achievements_disabled, false)
    assert.strictEqual(packet.broadcast_to_lan, true)
    assert.strictEqual(packet.level_id, 'custom-level')
    assert.strictEqual(packet.permission_level, 'operator')
    assert.strictEqual(packet.server_chunk_tick_range, 8)
  })

  test('buildWorldProperties layers optional vanilla fields over upstream defaults', () => {
    const props = buildWorldProperties({
      hostName: 'Room', worldName: 'World', version: '1.26.70', protocol: 2259,
      memberCount: 1, maxPlayers: 8, joinability: 'friends_only',
      xuid: '123', networkId: 99n, pmsgId: 'pmsg',
      nonces: { 123: 'abc' },
      worldType: 'Creative', isHardcore: true, isEditorWorld: true,
      onlineCrossPlatformGame: false, crossPlayDisabled: true, lanGame: false,
      titleId: 42, transportLayer: 4, levelId: 'level-x'
    })
    assert.strictEqual(props.custom.hostName, 'Room')
    assert.strictEqual(props.custom.worldName, 'World')
    assert.strictEqual(props.custom.Joinability, 'joinable_by_friends')
    assert.strictEqual(props.custom.BroadcastSetting, 2)
    assert.strictEqual(props.custom.SupportedConnections[0].NetherNetId, '99')
    assert.strictEqual(props.custom.SupportedConnections[0].PmsgId, 'pmsg')
    assert.deepStrictEqual(props.custom.nonces, { 123: 'abc' })
    assert.strictEqual(props.custom.worldType, 'Creative')
    assert.strictEqual(props.custom.isHardcore, true)
    assert.strictEqual(props.custom.isEditorWorld, true)
    assert.strictEqual(props.custom.OnlineCrossPlatformGame, false)
    assert.strictEqual(props.custom.CrossPlayDisabled, true)
    assert.strictEqual(props.custom.LanGame, false)
    assert.strictEqual(props.custom.TitleId, 42)
    assert.strictEqual(props.custom.TransportLayer, 4)
    assert.strictEqual(props.custom.levelId, 'level-x')
    assert.strictEqual(normalizeJoinability('friends of friends'), 'friends_of_friends')
  })
})
