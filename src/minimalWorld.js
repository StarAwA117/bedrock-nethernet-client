'use strict'
// Optional minimal world bootstrap: answers the resource-pack exchange and sends a mostly-empty
// start_game so a vanilla client can get past login into a void world. No terrain/chunks are
// generated; a full world provider or Relay should replace this.

const { normalizeGamemode, difficultyId, normalizePermissionLevel } = require('./serverOptions')

const ZERO_UUID = '00000000-0000-0000-0000-000000000000'

function resourcePacksInfo () {
  return {
    must_accept: false,
    has_addons: false,
    has_scripts: false,
    disable_vibrant_visuals: false,
    world_template: { uuid: ZERO_UUID, version: '' },
    texture_packs: []
  }
}

function resourcePackStack (version) {
  return {
    must_accept: false,
    resource_packs: [],
    game_version: String(version ?? ''),
    experiments: [],
    experiments_previously_used: false,
    editor_pack_types: 0
  }
}

function buildStartGame (params = {}) {
  const version = String(params.version ?? '1.26.70')
  const gameMode = normalizeGamemode(params.gamemode)
  const runtimeId = params.runtimeEntityId ?? params.entityId ?? 1n
  const entityId = params.entityId ?? runtimeId
  const position = params.position ?? params.spawnPosition ?? { x: 0.5, y: 64, z: 0.5 }
  const spawnPosition = params.spawnPosition ?? { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) }
  let seed = 0n
  try { seed = BigInt(params.seed ?? 0) } catch { seed = 0n }
  const levelName = String(params.worldName ?? params.levelName ?? 'Bedrock level')
  return {
    entity_id: BigInt(entityId),
    runtime_entity_id: BigInt(runtimeId),
    player_gamemode: gameMode,
    player_position: { x: Number(position.x), y: Number(position.y), z: Number(position.z) },
    rotation: { x: 0, z: 0 },
    seed,
    biome_type: 0,
    biome_name: 'plains',
    dimension: 'overworld',
    generator: 1,
    world_gamemode: gameMode,
    hardcore: Boolean(params.hardcore ?? params.isHardcore),
    difficulty: difficultyId(params.difficulty),
    spawn_position: { x: Math.floor(Number(spawnPosition.x) || 0), y: Math.floor(Number(spawnPosition.y) || 0), z: Math.floor(Number(spawnPosition.z) || 0) },
    achievements_disabled: params.achievementsDisabled == null ? true : Boolean(params.achievementsDisabled),
    editor_world_type: 'not_editor',
    created_in_editor: false,
    exported_from_editor: false,
    editor_level_migration_version: 'legacy',
    day_cycle_stop_time: 0,
    edu_offer: 0,
    edu_features_enabled: false,
    edu_product_uuid: '',
    rain_level: 0,
    lightning_level: 0,
    has_confirmed_platform_locked_content: false,
    is_multiplayer: params.multiplayer == null ? true : Boolean(params.multiplayer),
    broadcast_to_lan: Boolean(params.broadcastToLan ?? params.lan),
    xbox_live_broadcast_mode: 0,
    platform_broadcast_mode: 0,
    enable_commands: params.enableCommands == null ? true : Boolean(params.enableCommands),
    is_texturepacks_required: false,
    gamerules: [],
    experiments: [],
    experiments_previously_used: false,
    bonus_chest: false,
    map_enabled: false,
    permission_level: normalizePermissionLevel(params.permissionLevel),
    server_chunk_tick_range: Number(params.serverChunkTickRange ?? 4),
    has_locked_behavior_pack: false,
    has_locked_resource_pack: false,
    is_from_locked_world_template: false,
    msa_gamertags_only: false,
    is_from_world_template: false,
    is_world_template_option_locked: false,
    only_spawn_v1_villagers: false,
    persona_disabled: false,
    custom_skins_disabled: false,
    emote_chat_muted: false,
    game_version: version,
    limited_world_width: 0,
    limited_world_length: 0,
    is_new_nether: true,
    edu_resource_uri: { button_name: '', link_uri: '' },
    experimental_gameplay_override: false,
    chat_restriction_level: 'none',
    disable_player_interactions: false,
    server_editor_connection_policy: 0,
    allow_anonymous_block_drops_in_editor_worlds: false,
    level_id: String(params.levelId ?? levelName),
    world_name: levelName,
    premium_world_template_id: '',
    is_trial: false,
    rewind_history_size: 0,
    server_authoritative_block_breaking: false,
    current_tick: 0n,
    enchantment_seed: 0,
    block_properties: [],
    multiplayer_correlation_id: '',
    server_authoritative_inventory: false,
    engine: '1.26.70',
    property_data: { type: 'compound', name: '', value: {} },
    block_pallette_checksum: 0n,
    world_template_id: ZERO_UUID,
    client_side_generation: false,
    block_network_ids_are_hashes: false,
    server_controlled_sound: false,
    has_server_join_info: false,
    server_identifier: '',
    scenario_identifier: '',
    world_identifier: '',
    owner_identifier: String(params.ownerId ?? '')
  }
}

/**
 * Attach a minimal automatic world flow to a Server.
 *
 * @param {object} server bedrock-protocol-style Server
 * @param {{position?: {x:number,y:number,z:number}, gamemode?: string, permissionLevel?: string}} [options]
 */
function attachMinimalWorld (server, options = {}) {
  if (!server || server.__minimalWorldAttached) return server
  server.__minimalWorldAttached = true
  let nextId = 1n
  server.on('connect', player => {
    const state = { stage: 0 }
    player.on('join', () => {
      if (state.stage > 0) return
      state.stage = 1
      const entityId = nextId++
      player.entityId = entityId
      player.runtimeEntityId = entityId
      player.write('resource_packs_info', resourcePacksInfo())
    })
    player.on('resource_pack_client_response', () => {
      if (state.stage === 1) {
        state.stage = 2
        player.write('resource_pack_stack', resourcePackStack(server.options?.version))
        return
      }
      if (state.stage === 2) {
        state.stage = 3
        const serverOptions = server.options ?? {}
        const ad = server.advertisement ?? {}
        player.write('start_game', buildStartGame({
          version: serverOptions.version,
          entityId: player.entityId,
          runtimeEntityId: player.runtimeEntityId,
          ownerId: player.profile?.xuid,
          worldName: options.worldName ?? ad.levelName ?? serverOptions.worldName ?? 'Bedrock level',
          levelId: options.levelId ?? serverOptions.levelId,
          gamemode: options.gamemode ?? serverOptions.gamemode ?? ad.gamemodeId,
          difficulty: options.difficulty ?? serverOptions.difficulty,
          hardcore: options.hardcore ?? options.isHardcore ?? serverOptions.hardcore ?? serverOptions.isHardcore,
          seed: options.seed ?? serverOptions.seed,
          spawnPosition: options.spawnPosition ?? serverOptions.spawnPosition,
          enableCommands: options.enableCommands ?? serverOptions.enableCommands,
          achievementsDisabled: options.achievementsDisabled ?? serverOptions.achievementsDisabled,
          broadcastToLan: options.broadcastToLan ?? serverOptions.broadcastToLan,
          permissionLevel: options.permissionLevel ?? serverOptions.permissionLevel ?? 'member',
          serverChunkTickRange: options.serverChunkTickRange ?? serverOptions.serverChunkTickRange,
          position: options.position
        }))
        player.write('chunk_radius_update', { chunk_radius: Number(options.chunkRadius ?? serverOptions.chunkRadius ?? 4) })
      }
    })
  })
  return server
}

module.exports = {
  attachMinimalWorld,
  buildStartGame,
  resourcePacksInfo,
  resourcePackStack,
  ZERO_UUID
}
