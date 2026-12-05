'use strict'
/**
 * Server-driven UI, muted.
 *
 * A Script API world talks to the client through packets: `modal_form_request` opens a dialog,
 * `toast_request` pops a banner, `set_title` covers the screen, `camera_instruction` takes the
 * camera, `transfer` moves the session elsewhere. A bot that only reads chat does not want any of
 * it: a modal form blocks the client until it is answered, and `transfer` would end the session.
 *
 * The filter sits in front of `readPacket`, and decides from the **packet id** alone — parsing a
 * 400 KB packet just to drop it would cost more than the packet does. The ids come from
 * minecraft-data for the version in use, so they stay correct across versions.
 */
const mcData = require('minecraft-data')

/** Packets that only ever drive the client's UI or the camera. */
const MUTED = [
  'modal_form_request', // Script API dialog: blocks until answered
  'toast_request', // achievement-style banner
  'set_title', // title / subtitle / action bar
  'show_credits', // end-screen credits
  'boss_event', // boss bar
  'transfer', // "move to another server": would end the session
  'player_fog', // Script API fog
  'camera_instruction',
  'camera_presets',
  'camera_aim_assist_presets',
  'camera_spline',
  'motion_prediction_hints',
  // Scoreboards are a common way to detect and label clients (a hidden objective, a score per
  // player). A room client has nothing to display, so it never acts on them.
  'set_display_objective',
  'set_score',
  'remove_objective',
  'set_scoreboard_identity'
]

/** Varint, unsigned, little groups of seven bits — the packet id is the first field. */
function readVarint (buffer, offset = 0) {
  let value = 0
  let shift = 0
  while (offset < buffer.length) {
    const byte = buffer[offset++]
    value |= (byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return value
    shift += 7
    if (shift > 35) return null // not a varint we understand
  }
  return null
}

/** Packet ids of the muted packets, for this version. */
function mutedPacketIds (version) {
  const ids = new Set()
  let mappings
  try {
    mappings = mcData(`bedrock_${version}`)?.protocol?.types?.mcpe_packet?.[1]?.[0]?.type?.[1]?.mappings
  } catch {
    return ids // unknown version: nothing is muted, which is the safe direction
  }
  for (const [id, name] of Object.entries(mappings ?? {})) {
    if (MUTED.includes(name)) ids.add(Number(id))
  }
  return ids
}

/**
 * Drop the muted packets before the client sees them.
 *
 * @param {object} client a bedrock-protocol Client, after `deserializer` exists
 * @param {{version?: string, names?: string[]}} [options]
 * @returns {{ids: Set<number>, dropped: number, dispose: Function}}
 */
function muteServerUi (client, options = {}) {
  const ids = options.names
    ? new Set(Object.entries(mcData(`bedrock_${options.version}`)?.protocol?.types?.mcpe_packet?.[1]?.[0]?.type?.[1]?.mappings ?? {})
      .filter(([, name]) => options.names.includes(name)).map(([id]) => Number(id)))
    : mutedPacketIds(options.version ?? client.options?.version)

  const sink = client
  const original = sink.readPacket.bind(sink)
  const state = { ids, dropped: 0 }

  sink.readPacket = packet => {
    if (ids.size > 0) {
      const id = readVarint(packet)
      if (id != null && ids.has(id)) {
        state.dropped++
        return
      }
    }
    return original(packet)
  }

  return {
    get ids () { return ids },
    get dropped () { return state.dropped },
    dispose () { sink.readPacket = original }
  }
}

module.exports = { muteServerUi, mutedPacketIds, readVarint, MUTED }