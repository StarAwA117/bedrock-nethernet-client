'use strict'
/**
 * NetherNet relay — bedrock-protocol's `Relay` with the upstream side able to reach an
 * Xbox Live room.
 *
 *   [vanilla client] --RakNet--> [Relay] --NetherNet--> [Xbox Live room]
 *   [vanilla client] --RakNet--> [Relay] --RakNet-----> [plain server]
 *
 * Upstream's `openUpstreamConnection()` calls `new Client()` directly, bypassing every fix
 * this package applies in `createClient()` (PmsgId addressing, session nonce, RoomSignal),
 * so it can never reach a room. Only that one method is replaced; queues, MITM events,
 * forceSingle and teardown all come from upstream.
 *
 * A destination is a room when it names one (`hostName`, `room` or `world`); anything else
 * — `{ host, port }`, `{ transport: 'raknet' }` — is handed to upstream unchanged.
 *
 * Encryption terminates on each hop, so the relay sees plaintext packets; that is what makes
 * the `clientbound` / `serverbound` hooks able to modify traffic.
 *
 * Room *hosting* (publishing a room of our own, the door and the Portal) lives in the
 * private `tries/` directory next to this package.
 */

const { Relay } = require('bedrock-protocol')
const debug = require('debug')('nethernet-client:relay')
const { createClient } = require('./createClient')
const { ensureRaknetBackend } = require('./raknetCompat')
const { tryNormalizeVersion } = require('./options')
const { CURRENT_VERSION } = require('bedrock-protocol/src/options')
const { modifyingRelayPlayer, UPSTREAM_ONLY } = require('./relayPlayer')
const { HttpSignalingTransport } = require('./httpTransport')
const { randomNetworkId, Versions } = require('./options')

/**
 * Whether this version can only be reached over NetherNet.
 *
 * RakNet was removed in 1.26.60, so anything at or above it speaks NetherNet (HTTP signalling for
 * external servers) and nothing else. Comparing versions keeps the choice a property of the
 * protocol rather than an option the caller has to know about.
 *
 * @param {string} version e.g. '1.26.60'
 * @returns {boolean}
 */
function netherNetOnly (version) {
  const parts = String(version ?? '').split('.').map(Number)
  const min = [1, 26, 60]
  for (let i = 0; i < min.length; i++) {
    const have = parts[i] ?? 0
    if (have !== min[i]) return have > min[i]
  }
  return true
}

/** Map key: RakNet `conn.address` has `.hash`, other transports may not. */
const addrKey = (clientAddr) => (clientAddr && typeof clientAddr === 'object' && 'hash' in clientAddr
  ? clientAddr.hash
  : String(clientAddr))

/**
 * Whether this `destination` is an Xbox Live room (and so needs this package's client).
 * Same selectors as `createClient()`; `transport: 'raknet'` always means upstream's path.
 *
 * @param {object} [dest]
 * @returns {boolean}
 */
function isNethernetDestination (dest = {}) {
  if (!dest || typeof dest !== 'object') return false
  if (dest.transport === 'raknet') return false
  return Boolean(dest.hostName || dest.room || dest.world)
}

/**
 * Convert the downstream player's client-data into the upstream `skinData`.
 *
 * `Nonce` MUST be dropped: the NetherNet nonce belongs to *our* upstream session and a
 * downstream one is rejected with reason=136 nonce_missing. `createClient()` fills in the
 * correct one afterwards.
 *
 * @param {object|undefined} downstreamSkinData  `RelayPlayer.skinData`
 * @returns {object}
 */
function buildUpstreamSkinData (downstreamSkinData) {
  const skin = { ...(downstreamSkinData ?? {}) }
  delete skin.Nonce
  return skin
}

/**
 * Options for `createClient()` (pure, unit-testable).
 *
 * @param {object} relayOptions `NetherNetRelay` options
 * @param {object} dest         `relayOptions.destination`
 * @param {object} [ds]         downstream RelayPlayer (falls back to relay options)
 * @returns {object}
 */
function buildUpstreamOptions (relayOptions, dest, ds) {
  const opts = {
    version: dest.version ?? relayOptions.version,
    // Allow a pre-built authflow (tests rely on this to fake auth)
    authflow: dest.authflow ?? relayOptions.authflow,
    // Same credential options as createClient(): omitted -> in-memory, sign in each run
    credentials: dest.credentials ?? relayOptions.credentials,
    authTitle: dest.authTitle ?? relayOptions.authTitle,
    flow: dest.flow ?? relayOptions.flow,
    deviceType: dest.deviceType ?? relayOptions.deviceType,
    // Forward skin/appearance, but never the nonce (see buildUpstreamSkinData)
    skinData: buildUpstreamSkinData(ds?.skinData),
    onMsaCode: relayOptions.onMsaCode
      ? (info) => relayOptions.onMsaCode(info, ds)
      : undefined,
    // Same as upstream Relay: the upstream client must stay passive. If it spawns itself the
    // room streams resource packs, start_game and the first chunks to it during its own login —
    // all before the downstream game is spliced in — and there is nothing left to forward.
    autoInitPlayer: false,
    // The relay forwards the room's packets, so it must not drop any of them, and its own client
    // still performs the full login a room expects.
    muteServerUi: false,
    minimalSteps: false
  }

  if (dest.hostName) opts.hostName = dest.hostName
  if (dest.room) opts.room = dest.room
  if (dest.world) opts.world = dest.world

  // Signalling (RoomSignal + TURN auth) alone takes 5-6s while upstream's default
  // connectTimeout is 9s, so ICE never gets enough time -> "Connect timed out".
  //
  // NOT `?? relayOptions.connectTimeout`: Relay extends Server and Server spreads
  // Options.defaultOptions — which contains connectTimeout: 9000 — so that key is always
  // populated and 45000 would never win. Use a differently-named key instead.
  opts.connectTimeout = dest.connectTimeout ?? relayOptions.upstreamConnectTimeout ?? 45000
  if (dest.sessionNonceTimeoutMs != null) opts.sessionNonceTimeoutMs = dest.sessionNonceTimeoutMs
  if (dest.signalingUri) opts.signalingUri = dest.signalingUri
  if (dest.nethernet) opts.nethernet = dest.nethernet

  return opts
}

/**
 * Re-emit the upstream client's device-code prompt on the relay, so callers can write
 * `relay.on('msaCode', ...)`. Without this the code is printed nowhere: the upstream client
 * is created inside openUpstreamConnection() and nobody listens on it.
 *
 * @param {object} relay
 * @param {object} client upstream NetherNetClient
 */
function forwardMsaCode (relay, client) {
  client.on('msaCode', info => relay.emit('msaCode', info))
}

function describeDestination (dest = {}) {
  if (dest.hostName) return `Xbox Live room hosted by "${dest.hostName}"`
  if (dest.room) {
    const room = typeof dest.room === 'string' ? { sessionName: dest.room } : dest.room
    return `Xbox Live room ${room.sessionName ?? room.nethernetId ?? 'object'}`
  }
  if (dest.world) return `Xbox Live room (world.pickSession=${typeof dest.world.pickSession})`
  return `plain server ${dest.host}:${dest.port} (upstream implementation)`
}

class NetherNetRelay extends Relay {
  /**
   * @param {object} options same as upstream `Relay`, plus:
   *   - `destination.hostName` / `.room` / `.world`  Xbox Live room to relay into
   *   - `destination.{host, port, transport:'raknet'}`  plain server (upstream path)
   *   - `offline` accept self-signed logins from the downstream (upstream stays online)
   *   - `credentials` / `onMsaCode` the account used to join the room
   */
  constructor (options = {}) {
    // `offline` here describes the *downstream* (the game connecting to this relay): it lets
    // bedrock-protocol accept self-signed logins instead of requiring an Xbox chain. The
    // upstream room always authenticates with real credentials — `buildUpstreamOptions()`
    // never forwards this flag — so the two are independent.
    // RakNet was removed in 1.26.60, so from that version on the only way in is NetherNet over
    // HTTP signalling. This has to be decided *before* super(): the Server constructor builds its
    // transport from `options.transport`, and an undefined value there means RakNet.
    const version = tryNormalizeVersion(options.version) ?? CURRENT_VERSION
    if (options.transport == null) {
      options = { ...options, transport: netherNetOnly(version) ? 'nethernet' : 'raknet' }
    }
    // Only relevant for `transport: 'raknet'` callers; it picks a backend that actually loads.
    const raknetCompat = options.transport === 'raknet' ? ensureRaknetBackend() : null
    // Server creation is upstream's, unchanged: the caller supplies `host`/`port` (a Relay
    // cannot guess them) and everything else comes from Options.defaultOptions.
    super(options)
    // Derived constructors cannot touch `this` before super(), so compute first.
    this.raknetCompat = raknetCompat
    // Fix upstream's clientbound MITM asymmetry (see src/relayPlayer.js). A caller-supplied
    // `relayPlayer` keeps its own readUpstream — that class may deliberately override it.
    if (!options.relayPlayer) this.RelayPlayer = modifyingRelayPlayer(this.RelayPlayer)
    this.destinations = this.upstreams

    // How a 1.26.60 client reaches an "external server": NetherNet over HTTP signalling
    // (GET /v1/join for server info, POST /v1/join/{id} with the SDP offer) — RakNet is not
    // involved, which is why a RakNet listener never sees a packet from a modern client.
    // `transport: 'nethernet'` supplies the right framing (no 0xFE batch header, DTLS secrecy);
    // `http: true` swaps the signalling transport for the HTTP one.
    // Downstream handshake visibility: the game's first packets (and our replies) are what tell
    // "the client waited for start_game" apart from "the client never got network_settings".
    this.on('connect', player => {
      let seen = 0
      const note = line => { if (seen++ < 60) debug(line) }
      player.on('packet', ({ data }) => note(`C->S ${data.name}`))
      for (const method of ['write', 'queue']) {
        const original = player[method]?.bind(player)
        if (!original) continue
        player[method] = (name, ...rest) => {
          if (name === 'disconnect') {
            const p = rest[0] ?? {}
            debug(`S->C disconnect: reason=${p.reason} message=${JSON.stringify(p.message ?? p.hide_disconnect_screen)}`)
          }
          note(`S->C ${name}`)
          return original(name, ...rest)
        }
      }
    })

    if (this.options.transport === 'nethernet') {
      // `Server.listen()` hands the transport `{ host, port, ...options.nethernet, maxPlayers }`,
      // so everything the signalling endpoint needs lives under `nethernet`.
      const nethernet = (this.options.nethernet = { ...this.options.nethernet })
      nethernet.networkId ??= randomNetworkId()
      nethernet.protocol ??= Versions[this.options.version]
      // The signalling endpoint reports these in `GET /v1/join`; the Server hands its transport
      // only `{host, port, ...nethernet, maxPlayers}`, so they have to travel here.
      nethernet.version ??= this.options.version
      nethernet.levelName ??= this.options.levelName
      nethernet.motd ??= this.options.motd
      // Surface the signalling requests (GET /v1/join, POST /v1/join/{id}) in the relay's log.
      this.transportServer = HttpSignalingTransport
    }

    // Dial the room as soon as a player connects, not at `join`.
    //
    // `play_status{login_success}` — what `join` means — is immediately followed, in the
    // vanilla client, by an expectation of `resource_packs_info`. Reaching an Xbox Live room
    // takes 10-20s (session nonce + signalling + TURN + ICE), so dialling at `join` starves
    // that expectation and the client denies itself. RelayPlayer queues downstream packets in
    // `upQ` until the upstream exists, so nothing sent meanwhile is lost.
    //
    // Plain RakNet destinations keep upstream's own join-time dial: they connect in
    // milliseconds and this early path would only race it.
    this.on('connect', player => {
      if (!isNethernetDestination(this.options.destination ?? {})) return
      this.openUpstreamConnection(player, player.connection?.address).catch(error => {
        debug('upstream could not start:', error.stack ?? error.message)
        if (!player._closed) player.disconnect('Could not connect to upstream server')
      })
    })
  }

  /**
   * Bind the listening port, turning upstream's catch-all warning into something actionable.
   *
   * Upstream prints `Failed to bind server on [host]/port, is the port free?` and rethrows the
   * raw EADDRINUSE — which says nothing about *which* port speaks which protocol, or what
   * usually holds it. A silent failure here is especially costly: the relay looks started while
   * nothing is listening, and the game reports a generic connection error.
   *
   * @returns {Promise<{host: string, port: number}>}
   */
  async listen () {
    const { port } = this.options
    // Default: bind exactly like upstream (udp4). That is the configuration that is known to be
    // reachable from other apps here; `ipv6: true` opts into a dual-stack udp6 socket for setups
    // where the client only speaks IPv6.
    const dualStack = this.options.ipv6 === true &&
      (this.options.host === '0.0.0.0' || this.options.host === '::')
    const dgram = require('node:dgram')
    const createSocket = dgram.createSocket
    const host = dualStack ? '::' : this.options.host
    if (dualStack) {
      dgram.createSocket = (options, callback) => (options && options.type === 'udp4'
        ? createSocket({ ...options, type: 'udp6', ipv6Only: false }, callback)
        : createSocket(options, callback))
      this.options.host = host
    }
    try {
      const bound = await super.listen()
      return bound
    } catch (error) {
      if (error?.code === 'EADDRINUSE') {
        // NetherNet signalling is TCP; RakNet is UDP.
        const nethernet = this.options.transport === 'nethernet'
        const protocol = nethernet ? 'TCP' : 'UDP'
        const probe = nethernet ? 'ss -tlnp' : 'ss -ulnp'
        throw new Error(`${protocol} port ${port} on ${host} is already in use, so the relay is ` +
          'NOT listening. A leftover relay or the game itself may hold it: stop it (or set ' +
          `\`port\` to another value) and try again. Check with: ${probe} | grep ${port}`)
      }
      throw error
    } finally {
      dgram.createSocket = createSocket
    }
  }

  /**
   * Close the room connection of a player who left. Same contract as upstream's, keyed with
   * `addrKey()` (a NetherNet address has no `.hash`) and tolerant of a missing entry.
   */
  closeUpstreamConnection (clientAddr) {
    const key = addrKey(clientAddr)
    const upstream = this.upstreams.get(key)
    if (!upstream) return
    this.upstreams.delete(key)
    try {
      upstream.close()
    } catch (error) {
      debug('closing upstream failed:', error.message)
    }
  }

  /**
   * Open one upstream connection per downstream player and splice both `readPacket`s.
   * Room destinations use this method; everything else is delegated to upstream.
   */
  async openUpstreamConnection (ds, clientAddr) {
    const dest = this.options.destination ?? {}
    if (!isNethernetDestination(dest)) return super.openUpstreamConnection(ds, clientAddr)

    // `onOpenConnection` fires this again at `join`; starting twice would dial twice.
    if (ds._upstreamStarted) return
    const key = addrKey(clientAddr)
    debug(`connecting upstream: ${describeDestination(dest)}`)
    const client = createClient(buildUpstreamOptions(this.options, dest, ds))
    forwardMsaCode(this, client)

    ds._upstreamStarted = true // set only after a synchronous throw would have happened

    // Forward the room's stream to the game from the very first packet.
    //
    // The relay's own client has to process the room's login (it is a real client), and the room
    // sends `resource_packs_info` the moment that login completes — seconds before the upstream
    // reaches `join`, which is where upstream Relay starts splicing. Those packets were consumed
    // by the relay's client and never reached the game, so it sat on "connecting to the external
    // server" and never asked to load resource packs. Only the room's own login packets are
    // skipped; everything else is handed to the downstream player (queued in `downQ` until it is
    // ready, exactly like any packet that arrives before the splice).
    const originalReadPacket = client.readPacket.bind(client)
    client.readPacket = packet => {
      // Decode once: the name decides routing and the params explain a kick.
      let decoded
      try {
        decoded = this.server.deserializer.parsePacketBuffer(packet).data
      } catch {
        decoded = null // unparseable here is fine: readUpstream forwards it verbatim
      }
      // A room's disconnect is the only explanation we get for a kick: surface its reason.
      if (decoded?.name === 'disconnect') debug('upstream disconnect %o', decoded.params)
      // Hand the decoded packet along: the relay already parsed it to route it.
      if (!UPSTREAM_ONLY.has(decoded?.name)) ds.readUpstream(packet, decoded)
      try {
        return originalReadPacket(packet)
      } catch (error) {
        // The relay's own client failing to process a packet must not escape into the WebRTC
        // callback, where nothing catches it.
        debug('upstream client failed on a packet: %s', error?.stack ?? error)
      }
    }

    let upstreamGone = false // avoid a second kick that would mask the real reason
    const splice = () => {
      // Keep the client in the loop. Upstream Relay swaps `readPacket` for a plain forward at this
      // point, which is fine when the backend is a real server that needs nothing more from it —
      // but a room still expects *its own* client to answer (`resource_pack_client_response`,
      // `client_cache_status`, …). Cutting it off leaves the room waiting until it times out, so
      // the tee above stays in place for the whole session.
      ds.upstream = client
      ds.flushUpQueue()
      debug('upstream connected')
      this.emit('join', ds, client)
    }
    client.once('join', splice)

    // Upstream Relay keeps one client per player in `this.upstreams` and closes it when the game
    // leaves. Without the entry the room session outlives the player and keeps streaming.
    this.upstreams.set(key, client)
    client.once('close', () => this.upstreams.delete(key))
    // Downstream closed first: never leave the room session hanging.
    ds.once('close', () => {
      this.upstreams.delete(key)
      if (!client._closed) client.close('downstream closed')
    })

    // Forward the backend's kick reason downstream (upstream Relay does not).
    // Note: Client emits 'kick' with the whole DisconnectPacket, not a string.
    client.on('kick', packet => {
      const reason = packet?.params?.reason ?? packet?.reason ?? String(packet)
      debug(`upstream kicked: ${reason || '(no reason)'}`)
      this.emit('kick', ds, reason)
      if (!ds._closed) ds.disconnect(`Backend server kicked: ${reason}`)
    })

    client.on('error', error => {
      // Empty-message errors are usually AbortError (the client was torn down while joining);
      // record the class name and code so "no message" is never all we have.
      const detail = [error?.name, error?.code, error?.message].filter(Boolean).join('/') || '(no detail)'
      // Full stack: slicing it once hid the frames that actually explain the failure.
      const where = (error?.stack ?? String(error)).split('\n').slice(1, 9).map(l => l.trim()).join(' <- ')
      debug('upstream error: %s%s', detail, where ? ' | ' + where : '')
      upstreamGone = true
      if (!ds._closed) ds.disconnect('Server error: ' + error.message)
      this.upstreams.delete(key)
    })

    client.on('close', reason => {
      debug(`upstream closed: ${String(reason)}`)
      if (!upstreamGone && !ds._closed) ds.disconnect('Backend server closed connection')
      upstreamGone = true
      this.upstreams.delete(key)
    })

    return client
  }
}

module.exports = {
  NetherNetRelay,
  isNethernetDestination,
  buildUpstreamOptions,
  buildUpstreamSkinData,
  forwardMsaCode,
  describeDestination
}
