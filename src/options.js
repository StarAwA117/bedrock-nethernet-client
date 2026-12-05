'use strict'
// Option normalization for the NetherNet HTTP-signaling client.
//
// Protocol reference: bedrock-protocol-docs/additional_docs/NetherNetOnboardingGuide.md
// (Sections 4 "HTTP Signaling Protocol" and 9 "NetworkID").

const crypto = require('node:crypto')
const { Versions, CURRENT_VERSION } = require('bedrock-protocol/src/options')

const OFFLINE_MESSAGE = 'NetherNet Client requires online authentication (Xbox Live); offline: true is not supported'

const SERVICES_MESSAGE =
  'NetherNet room signalling requires a networkId: use createClient({ world }) or createClient({ room }), ' +
  'or pass nethernet.networkId explicitly.'

// NetherNet targets Xbox Live rooms only; Realms use a different session model,
// and realmAuthenticate only yields a u64 join.address, with no toPlayerId-capable
// PmsgId (System.Guid) — failing fast beats a -32602 after the handshake.
const REALMS_MESSAGE =
  'NetherNet in this package targets Xbox Live rooms only; Realms is not supported. ' +
  'Use createClient({ world }) or createClient({ room }) instead.'

/**
 * How long a join may take end to end. Upstream's 9s covers only the handshake, while this path
 * also pays for RoomSignal, TURN auth and ICE — the same number is used for the WebRTC
 * negotiation timeouts so both stages give up together.
 */
const CONNECT_TIMEOUT_MS = 45_000

/** Packets parked for an absent peer are capped at this many bytes. */
const MAX_HELD_BYTES = 32 * 1024 * 1024

/**
 * A NetworkID is an opaque u64 (currently a decimal string on the wire, §9).
 * createClient() requires one; hosts that publish a room generate it here.
 */
function randomNetworkId () {
  return BigInt('0x' + crypto.randomBytes(8).toString('hex'))
}

/**
 * Version detection is bedrock-protocol's: any key its `Versions` table knows is accepted, plus
 * the shorthand form without the leading major (`'26.60'`). Unknown versions are an error rather
 * than a silent fallback, because the schema and the protocol number both come from that table.
 *
 * @param {string} [version]
 * @returns {string} the minecraft-data key used for (de)serialising
 */
function normalizeVersion (version) {
  if (version == null) return CURRENT_VERSION
  if (Versions[version]) return version
  if (/^\d+(\.\d+)*$/.test(version) && Versions['1.' + version]) return '1.' + version
  throw new Error(`Unsupported version '${version}'. Known versions come from ` +
    `bedrock-protocol/src/options Versions (e.g. ${Object.keys(Versions).slice(-3).join(', ')})`)
}

/** Like normalizeVersion but returns null instead of throwing. */
function tryNormalizeVersion (version) {
  try {
    return normalizeVersion(version)
  } catch {
    return null
  }
}

/**
 * Normalize raw constructor/createClient options into the shape Client expects.
 * Pure: safe to call before super().
 */
function normalizeClientOptions (options = {}) {
  if (options.offline) throw new Error(OFFLINE_MESSAGE)
  if (options.realms) throw new Error(REALMS_MESSAGE)

  const out = { ...options, transport: 'nethernet' }
  const nethernet = { ...options.nethernet }

  // Xbox Live room session signalling is the only path. The legacy WebSocket
  // /ws/v1.0/signaling/{id} does not exist in the binary, so force 'jsonrpc':
  // otherwise the client tries it first and wastes a timeout before falling back.
  nethernet.signalling = 'services'
  nethernet._signallingProtocol ??= 'jsonrpc'
  out.port ??= 19132

  // Upstream's default connectTimeout is 9s, and its timer starts in `_connect()` while the
  // client is still `Disconnected` — so it covers RoomSignal + TURN auth + ICE, not just the
  // handshake. On a cross-network room those alone need more than 9s, and the timer then
  // fires "Connect timed out" and kills the join before ICE can finish. The relay raises this
  // for the same reason (src/relay.js); keep both paths at 45s. Override with `connectTimeout`.
  out.connectTimeout ??= CONNECT_TIMEOUT_MS

  // Ceiling for packets the relay parks while the other peer is absent or still handshaking
  // (game not joined, room still dialling, world held for the pack exchange). A stalled peer
  // must not turn the relay into an unbounded buffer, so the budget is finite and chunks are the
  // first thing dropped — the client asks for them again.
  out.maxHeldBytes ??= MAX_HELD_BYTES

  // Join the room, do not enter the world. A client that spawns is a player in the world: it is
  // announced, simulated and expected to send input. A room client is usually after chat and
  // packets, so this is off unless asked for. `spawn` never fires while it is off.
  out.autoInitPlayer ??= false

  // Answer the pack exchange at all. `false` leaves it to the caller — useful when something in
  // front of the client has to see or rewrite those packets.
  out.respondToPacks ??= true

  // Skip the pack download: claim the packs are already installed and finish the exchange.
  // Rooms with add-ons ship megabytes of pack chunks that a bot never renders.
  out.skipResourcePacks ??= true

  // Drop the packets a Script API world uses to drive the client's UI (dialogs, toasts, titles,
  // camera, transfer) and the scoreboard, which is a common way to label clients.
  // See src/serverUi.js.
  out.muteServerUi ??= true

  // Send only what a non-spawning room client needs: no cache announcement, no chunk radius, no
  // latency answers. Every extra step is something a server can observe. See src/minimal.js.
  out.minimalSteps ??= true

  if (options.version != null) out.version = normalizeVersion(options.version)
  out.nethernet = nethernet
  return out
}

/**
 * Validate + fill defaults on an already-constructed Client's options.
 * Called first thing inside NetherNetClient#init(), before serializers load.
 */
function validateClientOptions (options) {
  if (options.offline) throw new Error(OFFLINE_MESSAGE)

  const nethernet = options.nethernet || (options.nethernet = {})

  // Session signalling: the address comes from the Xbox session, there is no HTTP endpoint.
  if (nethernet.signalling !== 'services') throw new Error(SERVICES_MESSAGE)
  if (nethernet.networkId == null) throw new Error(SERVICES_MESSAGE)
  if (typeof nethernet.networkId !== 'bigint') {
    try {
      nethernet.networkId = BigInt(nethernet.networkId)
    } catch {
      throw new Error(`Invalid nethernet.networkId '${nethernet.networkId}' (expected a u64)`)
    }
  }
  if (nethernet.networkId < 0n || nethernet.networkId > 0xffffffffffffffffn) {
    throw new Error('nethernet.networkId must fit in an unsigned 64-bit integer')
  }

  if (options.version == null) options.version = CURRENT_VERSION
  else options.version = normalizeVersion(options.version)

  return options
}

/**
 * Pick a bedrock-protocol version key from a GET /v1/join response body.
 * Returns null when the response does not identify a known version.
 */
function pickVersionFromServerInfo (info) {
  if (!info || typeof info !== 'object') return null
  const protocol = Number(info.protocol)
  if (Number.isInteger(protocol) && protocol > 0) {
    const byProtocol = Object.keys(Versions).find(v => Versions[v] === protocol)
    if (byProtocol) return byProtocol
  }
  return tryNormalizeVersion(info.version)
}

module.exports = {
  Versions,
  CONNECT_TIMEOUT_MS,
  MAX_HELD_BYTES,
  OFFLINE_MESSAGE,
  REALMS_MESSAGE,
  CURRENT_VERSION,
  randomNetworkId,
  normalizeVersion,
  tryNormalizeVersion,
  normalizeClientOptions,
  validateClientOptions,
  pickVersionFromServerInfo
}
