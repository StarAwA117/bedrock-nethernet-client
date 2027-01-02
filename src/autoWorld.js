'use strict'
// Auto mode: optional automatic world bootstrap: answers the resource-pack exchange, then replays the
// vanilla 1.26.70 join sequence (jigsaw data, voxel shapes, start_game, item registry, biomes,
// rules, abilities, inventory, commands, chunks) so a real client gets into a void world.
//
// The static vanilla payloads come from src/worldData/vanilla-1.26.70.json.gz (captured from a live
// 1.26.70 room, no player data). Dynamic packets are built per player/room. No terrain generation:
// every chunk in the requested radius reuses the captured empty chunk template.

const { randomUUID } = require('node:crypto')
const { loadWorldData, buildItemRegistry, cloneData } = require('./worldData')
const { normalizeGamemode, difficultyId, normalizePermissionLevel } = require('./serverOptions')

const ZERO_UUID = '00000000-0000-0000-0000-000000000000'
const EMPTY_ITEM = { network_id: 0, count: 0, metadata: 0, has_stack_id: false, block_runtime_id: 0 }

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

function jigsawStructureData () {
  const emptyList = () => ({ type: 'list', value: { type: 'compound', value: [] } })
  return {
    structure_data: {
      type: 'compound',
      name: '',
      value: {
        processors: emptyList(),
        template_pools: emptyList(),
        jigsaws: emptyList(),
        structure_sets: emptyList()
      }
    }
  }
}

function voxelShapes () {
  const data = loadWorldData()
  return cloneData(data.packets.voxel_shapes)
}

function normaliseSeed (seed) {
  if (seed == null) return 0n
  if (typeof seed === 'bigint') return seed
  if (Array.isArray(seed)) {
    // captured network representation is [low, high] 32-bit halves or similar
    try { return BigInt(seed[0]) } catch { return 0n }
  }
  try { return BigInt(seed) } catch { return 0n }
}

function gamemodeIdForPermission (permission) {
  if (permission === 'visitor') return 'visitor'
  if (permission === 'operator') return 'operator'
  if (permission === 'custom') return 'custom'
  return 'member'
}

function buildStartGame (params = {}) {
  const version = String(params.version ?? '1.26.70')
  const gameMode = normalizeGamemode(params.gamemode)
  const runtimeId = params.runtimeEntityId ?? params.entityId ?? 1n
  const entityId = params.entityId ?? runtimeId
  const position = params.position ?? params.spawnPosition ?? { x: 0.5, y: 64, z: 0.5 }
  const spawnPosition = params.spawnPosition ?? { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) }
  const levelName = String(params.worldName ?? params.levelName ?? 'Bedrock level')
  const template = loadWorldData().start_game_template
  const packet = cloneData(template)
  packet.entity_id = BigInt(entityId)
  packet.runtime_entity_id = BigInt(runtimeId)
  packet.player_gamemode = gameMode
  packet.player_position = { x: Number(position.x), y: Number(position.y), z: Number(position.z) }
  packet.rotation = { x: 0, z: 0 }
  packet.seed = normaliseSeed(params.seed)
  packet.biome_type = 0
  packet.biome_name = 'minecraft:plains'
  packet.dimension = 'overworld'
  packet.generator = 1
  packet.world_gamemode = normalizeGamemode(params.worldGamemode ?? gameMode)
  packet.hardcore = Boolean(params.hardcore ?? params.isHardcore)
  packet.difficulty = difficultyId(params.difficulty)
  packet.spawn_position = {
    x: Math.floor(Number(spawnPosition.x) || 0),
    y: Math.floor(Number(spawnPosition.y) || 64),
    z: Math.floor(Number(spawnPosition.z) || 0)
  }
  packet.achievements_disabled = params.achievementsDisabled == null ? true : Boolean(params.achievementsDisabled)
  packet.is_multiplayer = params.multiplayer == null ? true : Boolean(params.multiplayer)
  packet.broadcast_to_lan = Boolean(params.broadcastToLan ?? params.lan)
  packet.enable_commands = params.enableCommands == null ? true : Boolean(params.enableCommands)
  packet.permission_level = normalisePermissionForPacket(params.permissionLevel)
  packet.server_chunk_tick_range = Number(params.serverChunkTickRange ?? 4)
  packet.game_version = version
  packet.level_id = String(params.levelId ?? levelName)
  packet.world_name = levelName
  packet.engine = params.engine ?? version
  packet.owner_identifier = String(params.ownerId ?? '')
  packet.client_side_generation = false
  packet.block_network_ids_are_hashes = false
  packet.server_controlled_sound = false
  packet.server_authoritative_block_breaking = Boolean(params.serverAuthoritativeBlockBreaking)
  packet.server_authoritative_inventory = Boolean(params.serverAuthoritativeInventory)
  if (params.hasServerJoinInfo) {
    packet.has_server_join_info = true
    if (params.serverJoinInfo) packet.server_join_info = params.serverJoinInfo
  } else {
    packet.has_server_join_info = false
    delete packet.server_join_info
    packet.broadcast_to_lan = Boolean(params.broadcastToLan ?? params.lan)
    packet.xbox_live_broadcast_mode = 0
    packet.platform_broadcast_mode = 0
  }
  packet.limited_world_width = 0
  packet.limited_world_length = 0
  packet.block_properties = Array.isArray(params.blockProperties) ? params.blockProperties : []
  packet.block_pallette_checksum = 0n
  if (params.gamerules) packet.gamerules = params.gamerules
  return packet
}

function normalisePermissionForPacket (value) {
  const text = normalizePermissionLevel(value, 'member')
  return text
}

function buildPlayerList (player, runtimeId, host) {
  const profile = player.profile ?? {}
  const skin = {
    skin_id: 'Standard_Custom',
    // The client parses these string fields as JSON (max nesting depth enforced).
    skin_resource_pack: JSON.stringify({ geometry: { default: 'geometry.humanoid.custom' } }),
    skin_data: { width: 64, height: 64, data: Buffer.alloc(64 * 64 * 4) },
    animations: [],
    cape_data: { width: 0, height: 0, data: Buffer.alloc(0) },
    geometry_data: JSON.stringify({ format_version: '1.14.0', 'minecraft:geometry': [] }),
    geometry_data_version: '1.14.0',
    animation_data: '{}',
    cape_id: '',
    full_skin_id: 'Standard_Custom',
    arm_size: 'wide',
    skin_color: 0,
    personal_pieces: [],
    piece_tint_colors: [],
    premium: false,
    persona: false,
    cape_on_classic: false,
    primary_user: true,
    overriding_player_appearance: false,
    trusted: 'true',
    profile_hash: ''
  }
  return {
    records: [{
      type: 'add',
      legacy_type: 0,
      uuid: String(profile.uuid ?? randomUUID()),
      entity_unique_id: BigInt(runtimeId),
      username: String(profile.name ?? 'Player'),
      xbox_user_id: String(profile.xuid ?? ''),
      play_fab_id: '',
      platform_chat_id: '',
      build_platform: 12, // BuildPlatform.Nintendo (valid non-zero enum)
      skin_data: skin,
      is_teacher: false,
      is_host: Boolean(host),
      is_subclient: false,
      player_color: 0
    }]
  }
}

function buildAbilities (data, runtimeId, permissionLevel) {
  const template = data.update_abilities?.[0]
  if (!template) return null
  const packet = cloneData(template)
  packet.entity_unique_id = BigInt(runtimeId)
  const level = normalizePermissionLevel(permissionLevel, 'member')
  packet.permission_level = level
  packet.command_permission = level === 'operator' ? 'operator' : 'normal'
  if (level === 'visitor') {
    const layer = packet.abilities?.[0]
    if (layer?.enabled) {
      layer.enabled = { ...layer.enabled, build: false, mine: false, doors_and_switches: false, open_containers: false }
    }
  }
  return packet
}

function buildUpdateAttributes (data, runtimeId) {
  const template = data.packets.update_attributes
  const packet = cloneData(template)
  packet.runtime_entity_id = BigInt(runtimeId)
  packet.tick = 0n
  return packet
}

function buildSpawnPosition (data, spawnPosition) {
  const template = data.packets.set_spawn_position
  const packet = cloneData(template)
  const pos = {
    x: Math.floor(Number(spawnPosition.x) || 0),
    y: Math.floor(Number(spawnPosition.y) || 64),
    z: Math.floor(Number(spawnPosition.z) || 0)
  }
  packet.player_position = { ...pos }
  packet.world_position = { ...pos }
  return packet
}

function buildSubChunkEntry (dx, dy, dz) {
  return {
    dx,
    dy,
    dz,
    result: 'success_all_air',
    payload: null,
    heightmap_type: 'no_data',
    heightmap: null,
    render_heightmap_type: 'no_data',
    render_heightmap: null,
    blob_id: null
  }
}

function buildChunk (data, x, z) {
  const chunk = cloneData(data.level_chunk)
  chunk.x = x
  chunk.z = z
  chunk.dimension = 0
  return chunk
}

function emptyCraftingData () {
  return {
    shaped_recipes: [],
    shapeless_recipes: [],
    multi_recipes: [],
    shulker_box_recipes: [],
    shapeless_chemistry_recipes: [],
    shaped_chemistry_recipes: [],
    smithing_transform_recipes: [],
    smithing_trim_recipes: [],
    potion_type_recipes: [],
    potion_container_recipes: [],
    material_reducers: [],
    clear_recipes: true
  }
}

function emptyAvailableCommands () {
  return {
    values_len: 0,
    enum_values: [],
    chained_subcommand_values: [],
    suffixes: [],
    enums: [],
    chained_subcommands: [],
    command_data: [],
    dynamic_enums: [],
    enum_constraints: []
  }
}

function buildInventorySlot (windowId, slot) {
  return { window_id: windowId, slot, container: null, storage_item: null, item: cloneData(EMPTY_ITEM) }
}

function buildPlayerHotbar () {
  return { selected_slot: 0, window_id: 'inventory', select_slot: true }
}

function buildRespawn (position) {
  return {
    position: { x: Number(position.x), y: Number(position.y), z: Number(position.z) },
    state: 0,
    runtime_entity_id: 0n
  }
}

function buildInventoryOptions () {
  return { left_tab: 'search', right_tab: 'crafting', filtering: false, layout: 'none', crafting_layout: 'none' }
}

function buildFurnaceOptions (type = 'furnace') {
  return { furnace_type: type, furnace_options: { left_furnace_tab: 4, filtering: false, layout: 0 } }
}

/**
 * Attach the automatic world flow ('auto' mode) to a Server.
 *
 * @param {object} server bedrock-protocol-style Server
 * @param {{position?: {x:number,y:number,z:number}, gamemode?: string, permissionLevel?: string, chunkRadius?: number}} [options]
 */
function attachAutoWorld (server, options = {}) {
  if (!server || server.__autoWorldAttached) return server
  server.__autoWorldAttached = true
  let nextId = 1n

  server.on('connect', player => {
    const state = { stage: 0, chunksSent: false, entityId: null }
    const data = loadWorldData()

    const write = (name, params) => player.write(name, params)
    const queue = (name, params) => player.queue(name, params)
    // after the pack exchange, batch the burst like a real server (avoids flooding a fresh SCTP channel)
    let worldQueued = false
    const send = (name, params) => (worldQueued ? queue(name, params) : write(name, params))

    const sendWorldSequence = () => {
      const serverOptions = server.options ?? {}
      const ad = server.advertisement ?? {}
      const runtimeId = player.runtimeEntityId
      const spawnPos = options.spawnPosition ?? serverOptions.spawnPosition ?? { x: 0, y: 64, z: 0 }
      const chunkRadius = Number(options.chunkRadius ?? serverOptions.chunkRadius ?? 8)
      const permissionLevel = options.permissionLevel ?? serverOptions.permissionLevel ?? 'member'

      // 1.26.70 pre-start sequence (from a live room): empty armor slots, generic level event,
      // world clock sync, jigsaw rules and voxel shapes, then start_game.
      for (const slot of data.inventory_slots) send('inventory_slot', cloneData(slot))
      send('level_event_generic', cloneData(data.packets.level_event_generic))
      send('sync_world_clocks', cloneData(data.packets.sync_world_clocks))
      send('jigsaw_structure_data', jigsawStructureData())
      send('voxel_shapes', cloneData(data.packets.voxel_shapes))
      send('player_list', buildPlayerList(player, runtimeId, true))
      send('start_game', buildStartGame({
        version: serverOptions.version,
        entityId: player.entityId,
        runtimeEntityId: runtimeId,
        ownerId: player.profile?.xuid,
        worldName: options.worldName ?? serverOptions.worldName ?? ad.levelName ?? 'Bedrock level',
        levelId: options.levelId ?? serverOptions.levelId,
        gamemode: options.gamemode ?? serverOptions.gamemode ?? ad.gamemodeId,
        worldGamemode: options.worldGamemode ?? serverOptions.worldGamemode,
        difficulty: options.difficulty ?? serverOptions.difficulty,
        hardcore: options.hardcore ?? options.isHardcore ?? serverOptions.hardcore ?? serverOptions.isHardcore,
        seed: options.seed ?? serverOptions.seed,
        spawnPosition: spawnPos,
        enableCommands: options.enableCommands ?? serverOptions.enableCommands,
        achievementsDisabled: options.achievementsDisabled ?? serverOptions.achievementsDisabled,
        broadcastToLan: options.broadcastToLan ?? serverOptions.broadcastToLan,
        permissionLevel,
        serverChunkTickRange: options.serverChunkTickRange ?? serverOptions.serverChunkTickRange,
        gamerules: options.gamerules ?? serverOptions.gamerules,
        position: options.position ?? { x: spawnPos.x + 0.5, y: spawnPos.y + 1.62, z: spawnPos.z + 0.5 }
      }))

      send('item_registry', buildItemRegistry(serverOptions.version))
      send('set_spawn_position', buildSpawnPosition(data, spawnPos))
      send('sync_world_clocks', cloneData(data.packets.sync_world_clocks))
      send('set_difficulty', { difficulty: difficultyId(options.difficulty ?? serverOptions.difficulty) })
      send('set_commands_enabled', { enabled: options.enableCommands == null ? serverOptions.enableCommands !== false : Boolean(options.enableCommands) })
      send('update_adventure_settings', cloneData(data.packets.update_adventure_settings))
      const abilities = buildAbilities(data, runtimeId, permissionLevel)
      if (abilities) send('update_abilities', abilities)
      send('game_rules_changed', cloneData(data.packets.game_rules_changed))
      send('biome_definition_list', cloneData(data.packets.biome_definition_list))
      send('available_entity_identifiers', cloneData(data.packets.available_entity_identifiers))
      send('player_fog', cloneData(data.packets.player_fog))
      send('camera_presets', cloneData(data.packets.camera_presets))
      send('camera_aim_assist_presets', cloneData(data.packets.camera_aim_assist_presets))
      send('camera_spline', cloneData(data.packets.camera_spline))
      send('update_attributes', buildUpdateAttributes(data, runtimeId))
      send('creative_content', { groups: [], items: [] })
      send('trim_data', cloneData(data.packets.trim_data))
      send('crafting_data', emptyCraftingData())
      send('available_commands', emptyAvailableCommands())
      for (const content of data.inventory_content) send('inventory_content', cloneData(content))
      send('player_hotbar', buildPlayerHotbar())
      send('set_player_inventory_options', cloneData(data.packets.set_player_inventory_options ?? buildInventoryOptions()))
      const furnaceTemplates = data.set_player_furnace_options?.length
        ? data.set_player_furnace_options
        : [buildFurnaceOptions('furnace'), buildFurnaceOptions('blast_furnace'), buildFurnaceOptions('smoker')]
      for (const furnace of furnaceTemplates) send('set_player_furnace_options', cloneData(furnace))
      const respawnPosition = options.position ?? { x: spawnPos.x + 0.5, y: spawnPos.y + 1.62, z: spawnPos.z + 0.5 }
      const respawnTemplates = data.respawns?.length ? data.respawns : [buildRespawn(respawnPosition)]
      for (const respawn of respawnTemplates) {
        const packet = cloneData(respawn)
        packet.position = { x: Number(respawnPosition.x), y: Number(respawnPosition.y), z: Number(respawnPosition.z) }
        send('respawn', packet)
      }
      if (data.packets.set_health) send('set_health', cloneData(data.packets.set_health))
      send('chunk_radius_update', { chunk_radius: chunkRadius })
    }

    const sendAirSubChunks = (centerX, centerZ, radius) => {
      const entries = []
      for (let dz = -radius; dz <= radius; dz++) {
        for (let dx = -radius; dx <= radius; dx++) {
          for (let dy = -4; dy <= 19; dy++) entries.push(buildSubChunkEntry(dx, dy, dz))
        }
      }
      for (let i = 0; i < entries.length; i += 512) {
        try {
          queue('subchunk', {
            cache_enabled: false,
            dimension: 0,
            origin: { x: centerX, y: 0, z: centerZ },
            entries: entries.slice(i, i + 512)
          })
        } catch { /* player closed */ }
      }
    }

    const sendChunks = (requestedRadius) => {
      const serverOptions = server.options ?? {}
      const spawnPos = options.spawnPosition ?? serverOptions.spawnPosition ?? { x: 0, y: 64, z: 0 }
      const radius = Math.max(1, Math.min(8, Math.floor(Number(requestedRadius) || 8)))
      const centerX = Math.floor((Number(spawnPos.x) || 0) / 16)
      const centerZ = Math.floor((Number(spawnPos.z) || 0) / 16)
      const publish = () => send('network_chunk_publisher_update', {
        coordinates: {
          x: Math.floor(Number(spawnPos.x) || 0),
          y: Math.floor(Number(spawnPos.y) || 0),
          z: Math.floor(Number(spawnPos.z) || 0)
        },
        // View radius is in blocks: 64 blocks ~= 4 chunks (vanilla behaviour; radius=8 would
        // reject almost every chunk we send and leave the loading screen waiting forever).
        radius: Math.max(64, radius * 16),
        saved_chunks: []
      })
      // A server echoes chunk_radius_update after request_chunk_radius (official capture does).
      send('chunk_radius_update', { chunk_radius: radius })
      publish()
      const chunkData = loadWorldData()
      for (let dz = -radius; dz <= radius; dz++) {
        for (let dx = -radius; dx <= radius; dx++) {
          queue('level_chunk', buildChunk(chunkData, centerX + dx, centerZ + dz))
        }
      }
      publish()
      // Give the client a moment to ingest the skeleton level chunks, then proactively push
      // all-air sub-chunks (the request-system docs allow this; also handled via subchunk_request).
      setTimeout(() => {
        if (player._closed) return
        sendAirSubChunks(centerX, centerZ, radius)
        publish()
        // Official servers send play_status{player_spawn} only after the initial chunk batch.
        // Without it the client stays on the loading screen and never sends
        // serverbound_loading_screen{2} / set_local_player_as_initialized.
        send('set_health', { health: 20 })
        send('play_status', { status: 'player_spawn' })
      }, 400).unref?.()
      state.chunksSent = true
    }

    player.on('subchunk_request', params => {
      if (state.stage < 3 || !params?.requests?.length) return
      const entries = params.requests.map(req => buildSubChunkEntry(req.x, req.y, req.z))
      for (let i = 0; i < entries.length; i += 512) {
        try {
          queue('subchunk', {
            cache_enabled: false,
            dimension: Number(params.dimension ?? 0),
            origin: params.origin ?? { x: 0, y: 0, z: 0 },
            entries: entries.slice(i, i + 512)
          })
        } catch { /* player closed */ }
      }
    })

    player.on('join', () => {
      if (state.stage > 0) return
      state.stage = 1
      const entityId = nextId++
      player.entityId = entityId
      player.runtimeEntityId = entityId
      state.entityId = entityId
      write('resource_packs_info', resourcePacksInfo())
    })

    player.on('resource_pack_client_response', () => {
      if (state.stage === 1) {
        state.stage = 2
        write('resource_pack_stack', resourcePackStack(server.options?.version))
        return
      }
      if (state.stage === 2) {
        state.stage = 3
        worldQueued = true
        sendWorldSequence()
      }
    })

    player.on('request_chunk_radius', params => {
      if (state.stage < 3) return
      const requested = Number(params?.chunk_radius ?? options.chunkRadius ?? server.options?.chunkRadius ?? 8)
      sendChunks(requested)
    })
  })
  return server
}

module.exports = {
  attachAutoWorld,
  buildStartGame,
  jigsawStructureData,
  voxelShapes,
  resourcePacksInfo,
  resourcePackStack,
  ZERO_UUID,
  // exported for tests
  buildPlayerList,
  buildAbilities,
  buildSpawnPosition,
  buildChunk,
  buildSubChunkEntry,
  emptyCraftingData,
  emptyAvailableCommands
}
