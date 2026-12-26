'use strict'
// createClient — connect to an Xbox Live room over session signalling.
//
// Online authentication is mandatory (offline: true is rejected). Realms are unsupported.

const assert = require('node:assert')
const auth = require('bedrock-protocol/src/client/auth')
const { NetherNetClient } = require('./client')
const { captureConnections, getMyXuid, pickSessionXuid, captureSessionNonce } = require('./room/session')
const { createAuthflow } = require('./auth')
const { ensureIPv4 } = require('./network')
const { installXboxGuards } = require('./xboxCompat')
const { pickHandle, describeNoRoom } = require('./room/discover')
const {
  normalizeClientOptions,
  pickVersionFromServerInfo,
  OFFLINE_MESSAGE,
  REALMS_MESSAGE,
  CURRENT_VERSION
} = require('./options')
const debug = require('debug')('nethernet-client:create')

const { withRetry, step, sleep } = require('./retry')

/** `step()` plus timing, so a slow join says where the seconds went. */
async function timed (client, label, fn) {
  const started = Date.now()
  try {
    return await step(label, fn)
  } finally {
    const ms = Date.now() - started
    if (ms > 500) debug(`step ${label}: ${ms}ms`)
  }
}

/**
 * Resolve the public room option into either a session to join or a direct id pair.
 *
 * Two entry points:
 *   room: { sessionName }              join that session -> nonce, no handle scan
 *   room: { nethernetId, pmsgId }      use them as-is: no lookup, no session join
 *   hostName: 'SomeGamertag'           resolve from the activity handles; throws when
 *                                       no such room exists (never falls back silently)
 *   world: { pickSession }             upstream's own shape, passed straight through
 *
 * @param {object} options
 * @returns {{ world?: object, direct?: object }}
 */
function resolveRoom (options) {
  const room = typeof options.room === 'string' ? { sessionName: options.room } : options.room

  // Upstream's own shape — kept for compatibility and used internally by NetherNetRelay.
  if (options.world) return { world: options.world }

  if (options.hostName) {
    const hostName = options.hostName
    const version = options.version
    return {
      world: {
        // worldAuthenticate already downloaded the handles — zero extra HTTP here.
        pickSession: handles => {
          const found = pickHandle(handles, { hostName, version })
          if (!found) {
            const reasons = describeNoRoom(handles, { hostName, version })
            const detail = reasons.length > 0
              ? `found ${reasons.length} session(s) for that host, none joinable: ${reasons.join('; ')}`
              : 'no session for that host is visible in the account\'s activity handles — the room ' +
                'is closed, invite-only, or the host is outside the bot\'s friends list'
            throw new Error(`no joinable room hosted by "${hostName}" — ${detail}`)
          }
          return { sessionRef: { name: found.sessionName } }
        }
      }
    }
  }

  if (room?.sessionName) {
    const name = room.sessionName
    return { world: { pickSession: () => ({ sessionRef: { name } }) } }
  }

  if (room && room.nethernetId && room.pmsgId) return { direct: room }

  throw new Error('createClient requires { hostName } or { room }: ' +
    'room: { sessionName } (joins the session, gets a nonce) or ' +
    'room: { nethernetId, pmsgId } (used directly, no lookup).')
}

/**
 * Post-connect game flow, mirroring bedrock-protocol's internal connect():
 * answer resource packs, enable the client cache, request a chunk radius.
 * @param {import('bedrock-protocol').Client} client
 */
function wireGameFlow (client) {
  client.connect()

  // Upstream waits for `play_status{player_spawn}` before announcing the player, and some hosts
  // never send it — the world then arrives and nothing acknowledges it. `start_game` carries the
  // entity id, so it is the earliest point that can be acknowledged; the guard makes the two
  // paths (`player_spawn` from upstream, this one) send it once.
  if (client.options.autoInitPlayer !== false) {
    const write = client.write.bind(client)
    client.write = (name, params) => {
      if (name === 'set_local_player_as_initialized') {
        if (client._initSent) return
        client._initSent = true
      }
      return write(name, params)
    }
    client.on('start_game', params => {
      const runtimeId = params?.runtime_entity_id ?? client.entityId
      if (runtimeId == null) return
      client.write('set_local_player_as_initialized', { runtime_entity_id: runtimeId })
    })
  }

  // The pack exchange: the list is acknowledged as "already installed", and the stack as "done".
  //
  // Answering both with `have_all_packs` — which is what this did until 0.7.2 — makes the host
  // re-send the exchange instead of starting the world, and it ends with
  // `disconnect{reason: unexpected_packet}`.
  //
  // `on`, not `once`, because a re-sent `resource_packs_info` must be answered again; a repeat of
  // the *same* stage within one exchange is ignored, which is what stops a host that echoes our
  // answer from turning the exchange into a loop.
  let stage = null
  client.on('resource_packs_info', () => {
    if (stage === 'info') return
    stage = 'info'
    answerPacks(client, 'have_all_packs', 'downloadingfinished')
  })
  client.on('resource_pack_stack', () => {
    if (stage === 'stack') return
    stage = 'stack'
    answerPacks(client, 'completed', 'resourcepackstackfinished')
  })
  client.on('start_game', () => { stage = null })

  wirePostLogin(client)
}

/**
 * Answer the pack exchange.
 *
 * Upstream answers `completed` straight away, which asks the host for the pack list and then waits
 * for the packs themselves. Answering `have_all_packs` claims they are already installed: the host
 * replies with `resource_pack_stack` and sends no `resource_pack_data_info` /
 * `resource_pack_chunk_data` at all. Override by replacing the client's `resource_packs_info`
 * listener.
 *
 * @param {object} client
 */
function answerPacks (client, status, statusName) {
  client.write('resource_pack_client_response', {
    response_status: status,
    // Added in 1.26.40; older serializers ignore this field.
    response_status_name: statusName,
    resourcepackids: []
  })
}

/**
 * What every client does after the packs — upstream's own `connect()` logic, unchanged.
 *
 * @param {object} client
 */
function wirePostLogin (client) {
  // Echo network_stack_latency back so latency-tracking servers stay happy.
  client.on('network_stack_latency', packet => {
    if (packet.needs_response) {
      client.queue('network_stack_latency', { timestamp: packet.timestamp, needs_response: false })
    }
  })

  client.once('resource_packs_info', () => {
    client.queue('client_cache_status', { enabled: false })
    if (client.versionLessThanOrEqualTo('1.20.80')) {
      client.queue('tick_sync', { request_time: BigInt(Date.now()), response_time: 0n })
    }
    // The client may be gone before the delay elapses; queueing then throws, and a rejected
    // promise nobody awaits would take the process down.
    sleep(500).then(() => {
      if (client._closed) return
      client.queue('request_chunk_radius', { chunk_radius: client.viewDistance || 10 })
    }).catch(error => debug('request_chunk_radius failed: %s', error.message))
  })

  if (client.versionLessThanOrEqualTo('1.20.80')) {
    const keepAliveInterval = 10
    const keepAliveIntervalBig = BigInt(keepAliveInterval)

    let keepalive
    client.tick = 0n

    client.once('spawn', () => {
      keepalive = setInterval(() => {
        // The client fills in request_time, the server answers with response_time.
        client.queue('tick_sync', { request_time: client.tick, response_time: 0n })
        client.tick += keepAliveIntervalBig
      }, 50 * keepAliveInterval)

      client.on('tick_sync', async packet => {
        client.emit('heartbeat', packet.response_time)
        client.tick = packet.response_time
      })
    })

    client.once('close', () => clearInterval(keepalive))
  }
}

// Transient network failures on the session's RTA socket must not kill a game that is
// already running over WebRTC.
const IGNORABLE_SESSION_ERROR = /EAI_AGAIN|ENOTFOUND|ECONNRESET|ETIMEDOUT|ECONNREFUSED|fetch failed|socket hang up|Operation timed out|timeout/i

/**
 * Stop a transient session error from tearing the connection down.
 *
 * worldAuthenticate wires `session.on('error', client.onConnectionError)`, but the Xbox
 * session socket only carries membership updates — the game data path is WebRTC and is
 * unaffected. A DNS hiccup on rta.xboxlive.com therefore used to drop a perfectly healthy
 * game; downgrade the transient cases to a warning and keep everything else fatal.
 *
 * @param {object} client NetherNetClient
 */
function tolerateSessionBlips (client) {
  const session = client.nethernet?.session
  if (typeof session?.removeAllListeners !== 'function') return
  session.removeAllListeners('error')
  session.on('error', error => {
    const message = error?.message ?? String(error)
    if (!IGNORABLE_SESSION_ERROR.test(message)) {
      client.onConnectionError(error)
      return
    }
    debug(`session error after join (ignored): ${message}`)
  })
}

/**
 * Read the session-issued nonce after joinSession and store it as client-data `Nonce`.
 * Without it the server rejects the login with reason=136 `nonce_missing`.
 *
 * The xuid is taken from the session member snapshot (free); only a miss falls back to a
 * getProfile round trip.
 *
 * @param {object} client NetherNetClient
 * @param {object} config client options
 */
async function applySessionNonce (client, config) {
  try {
    const session = client.nethernet?.session
    const xuid = pickSessionXuid(session) ?? await getMyXuid(config)
    const nonce = await captureSessionNonce(client, config, xuid)
    if (nonce) debug(`session nonce acquired for xuid ${xuid}`)
    else debug('warning: no session nonce issued; the host may reject with nonce_missing')
  } catch (error) {
    debug('session nonce lookup failed: %s', error.message)
    debug(`warning: could not read the session nonce: ${error.message}`)
  }
}

/**
 * Load a room's connection ids into the client options, without joining the session.
 *
 * Because the session is never joined no nonce is issued — hosts that require one reject
 * the login with `reason=136 nonce_missing`. Prefer a `sessionName` when you have one.
 */
function applyRoom (client, config, room, { version } = {}) {
  config.transport = 'nethernet'
  config.nethernet = {
    ...config.nethernet,
    signalling: 'services',
    _signallingProtocol: config.nethernet._signallingProtocol ?? 'jsonrpc',
    networkId: BigInt(room.nethernetId),
    // System.Guid required by toPlayerId.
    peerPmsgId: config.nethernet.peerPmsgId ?? room.pmsgId
  }
  // Mirrors captureConnections so #connectViaServices can read it.
  client.nethernet ??= {}
  client.nethernet.room = room
  client.nethernet.connections = {
    connectionType: room.connectionType,
    hostIpAddress: '',
    hostPort: null,
    rakNetGuid: null,
    networkId: room.nethernetId,
    pmsgId: room.pmsgId
  }
  if (version == null) {
    const picked = pickVersionFromServerInfo(room)
    if (picked) config.version = picked
  }
  // No HTTP endpoint; default the host so client-data never contains "undefined:0".
  config.host ??= '255.255.255.255'
  config.port ??= 19132
}

/**
 * Surface the Microsoft device-code prompt as a `msaCode` event, so callers can write
 * `client.on('msaCode', ...)` instead of threading a callback through the options.
 * An explicit `onMsaCode` option keeps working and is forwarded after the event.
 *
 * @param {object} client
 */
function attachMsaCodeEvent (client) {
  const explicit = client.options.onMsaCode
  client.options.onMsaCode = info => {
    const listeners = client.listenerCount('msaCode')
    client.emit('msaCode', info)
    if (explicit) explicit(info)
    else if (listeners === 0) {
      // Nobody is listening: printing beats hanging on a prompt nobody can see.
      console.log(`[msa] ${info.verification_uri}  code ${info.user_code}`)
    }
  }
}

/**
 * Connect to an Xbox Live room over session signalling.
 *
 *   createClient({ host: 'SomeGamertag' })     resolve the room by host gamertag
 *   createClient({ room: { sessionName } })     join that session (gets a nonce)
 *   createClient({ room: { nethernetId, pmsgId } })  use the ids as-is (no lookup)
 *
 * Realms are unsupported.
 *
 * @param {object} options
 * @param {string} [options.hostName] host gamertag; throws when no such room is joinable
 *   (NOT `host` — that is bedrock-protocol's server address and reaches the UDP layer)
 * @param {object|string} [options.room] a room, given directly (see above)
 * @param {string} [options.credentials] credential file; omit to sign in every run
 * @param {string} [options.version] '1.26.60' / '26.60'; defaults to the session protocol
 * @returns {NetherNetClient}
 */
function createClient (options) {
  installXboxGuards(debug)
  assert(options, 'options are required')
  if (options.offline) throw new Error(OFFLINE_MESSAGE)
  if (options.realms) throw new Error(REALMS_MESSAGE)

  // Resolves (and validates) before anything is constructed, so bad input throws sync.
  const target = resolveRoom(options)
  const normalized = normalizeClientOptions(options)

  const client = new NetherNetClient({ ...normalized, delayedInit: true })
  const config = client.options
  attachMsaCodeEvent(client)
  // Build the auth flow now, so `credentials` (and the flow/device defaults) apply before
  // worldAuthenticate would otherwise construct one itself.
  config.authflow ??= createAuthflow(config)
  client.once('connect_allowed', () => wireGameFlow(client))
  if (target.world) config.world = target.world

  const start = async () => {
    if (target.world) {
      // Some hosts publish AAAA records they cannot route; without forcing IPv4 the Xbox
      // API calls die with "Operation timed out" before the connection is even attempted.
      await timed(client, 'IPv4 check', () => ensureIPv4())
      // joinSession + RTA is the flakiest step of the whole flow; retry it politely.
      await timed(client, 'Xbox session join', () => withRetry(() => auth.worldAuthenticate(client, config)))
      // Upstream only reads NetherNetId; we also pick up PmsgId / RakNetGUID here.
      captureConnections(client)
      await timed(client, 'session nonce', () => applySessionNonce(client, config))
      tolerateSessionBlips(client)
    } else if (target.direct) {
      applyRoom(client, config, target.direct, { version: options.version })
      debug(`room ${config.nethernet.networkId} pmsgId=${config.nethernet.peerPmsgId} ` +
        '(used directly: the session is not joined, so no session nonce is issued — ' +
        'hosts that require one reject with reason=136 nonce_missing)')
    }

    debug(`Connecting over NetherNet session signalling to ${config.nethernet.networkId} ` +
      `(Xbox Live room), version ${config.version}`)

    if (config.version == null) config.version = CURRENT_VERSION
    if (client._closed) return
    // Emits connect_allowed -> wireGameFlow -> client.connect()
    await timed(client, 'client init', () => client.init())
  }

  start().catch(error => {
    if (!client._closed) client.onConnectionError(error)
  })

  return client
}

module.exports = { createClient, wireGameFlow, attachMsaCodeEvent, resolveRoom, applyRoom, applySessionNonce, withRetry, step }
