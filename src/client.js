'use strict'
// NetherNetClient — bedrock-protocol's Client with the transport swapped for Xbox Live
// room session signalling: trickle ICE + TURN relay over upstream's NethernetClient.
//
// Authentication, serialisation and the handshake stack are bedrock-protocol's; only the
// connection layer and the signalling class differ. Upstream `init()`/`connect()` hard-code
// both, so those two spots are overridden here. bedrock-protocol is version-pinned — keep
// them in sync when upgrading.

const { Client } = require('bedrock-protocol')
const auth = require('bedrock-protocol/src/client/auth')
const { createSerializer, createDeserializer } = require('bedrock-protocol/src/transforms/serializer')
const KeyExchange = require('bedrock-protocol/src/handshake/keyExchange')
const Login = require('bedrock-protocol/src/handshake/login')
const LoginVerify = require('bedrock-protocol/src/handshake/loginVerify')
const { NethernetClient } = require('bedrock-protocol/src/nethernet/index')

const { RoomSignal } = require('./room/signal')
const { muteServerUi } = require('./serverUi')
const { minimalSteps } = require('./minimal')
const { attachAuthInput } = require('./authInput')
const { normalizeClientOptions, validateClientOptions } = require('./options')

const debug = require('debug')('nethernet-client:client')
const { CONNECT_TIMEOUT_MS } = require('./options')

/** The packets that put a client into the world. Never sent while `autoInitPlayer` is false. */
const SPAWN_PACKETS = new Set(['set_local_player_as_initialized', 'player_auth_input'])

class NetherNetClient extends Client {
  /** @param {object} options see README; `offline: true` is always rejected */
  constructor (options = {}) {
    // Throws (offline / bad URL) before super() — legal, no `this` touched.
    super(normalizeClientOptions(options))
    // A client that never sends player_auth_input is not an ordinary player: the host
    // never advances its simulation and other players cannot hit it at all. Skipped for
    // the relay's upstream client, whose input is forwarded from the downstream player.
    if (this.options.autoInitPlayer !== false) attachAuthInput(this)
  }

  validateOptions () {
    validateClientOptions(this.options)
    // Parent validates transport === 'nethernet' + networkId, then version/protocol.
    super.validateOptions()
  }

  init () {
    if (this._closed) return
    this.validateOptions()

    this.compressionAlgorithm = this.versionGreaterThanOrEqualTo('1.19.30') ? 'none' : 'deflate'
    this.serializer = createSerializer(this.options.version)
    this.deserializer = createDeserializer(this.options.version)
    this._loadFeatures()

    KeyExchange(this)
    Login(this, null, this.options)
    LoginVerify(this, null, this.options)

    this.nethernet ??= {}
    // NetherNet batches carry no 0xFE header; confidentiality comes from DTLS.
    this.batchHeader = null
    this.disableEncryption = true

    // Session signalling: the peer address comes from the Xbox session (trickle ICE + TURN).
    this.connection = new NethernetClient({
      networkId: this.options.nethernet.networkId,
      host: this.options.host,
      webrtcBackend: 'wrtc'
    })
    // Upstream's wrapper only forwards `webrtcBackend`, so both negotiation timeouts keep
    // nethernet's defaults: responseTimeoutMs 15s (waiting for CONNECTRESPONSE ->
    // connecterror:14) and inactivityTimeoutMs only 5s (waiting for ICE to become
    // connected after the answer -> connecterror:9). ICE over TURN regularly needs more
    // than 5s, so both are raised here; override with the `nethernet.*` options.
    {
      const inner = this.connection?.nethernet
      const n = this.options.nethernet ?? {}
      if (inner && typeof inner === 'object') {
        // responseTimeoutMs / inactivityTimeoutMs — upstream defaults are 15s / 5s, both too
        // short for this path (connecterror:14 / connecterror:9). Same value as the overall
        // connect timeout in src/options.js.
        inner.responseTimeoutMs = n.responseTimeoutMs ?? CONNECT_TIMEOUT_MS
        inner.inactivityTimeoutMs = n.inactivityTimeoutMs ?? CONNECT_TIMEOUT_MS
      }
    }

    // No spawn, guaranteed: with `autoInitPlayer: false` the client must never announce itself as
    // an in-world player. Upstream only guards this in one place, so the two packets that put a
    // client into the world are refused here as well — a client that spawns is announced,
    // simulated and expected to send input, which is not what "join a room" means.
    if (this.options.autoInitPlayer === false) {
      for (const method of ['write', 'queue']) {
        const original = this[method].bind(this)
        this[method] = (name, ...rest) => {
          if (SPAWN_PACKETS.has(name)) {
            debug('%s(%s) refused: autoInitPlayer is false', method, name)
            return
          }
          return original(name, ...rest)
        }
      }
    }

    // A Script API world drives the client's UI with packets (dialogs, toasts, titles, camera,
    // transfer). Dropping them keeps a bot that only reads chat from being blocked by a modal
    // form or moved to another server. Off for the relay, which must forward everything.
    if (this.options.muteServerUi !== false) {
      this.serverUi = muteServerUi(this, { version: this.options.version })
    }

    // Send nothing a real client would not send. This runs after the spawn guard above, so its
    // refusal list composes with it: both drop packets at the write/queue boundary.
    if (this.options.minimalSteps !== false) this.minimal = minimalSteps(this)

    // Track that the session actually carries traffic; a signalling close before that is fatal,
    // after it is noise (see the signalling error handler below).
    const originalReadPacket = this.readPacket.bind(this)
    this.readPacket = packet => {
      this._gotPackets = true
      return originalReadPacket(packet)
    }

    this.connection.onError = error => this.onConnectionError(error)
    this.emit('connect_allowed')
  }

  /**
   * Override upstream `connect()`: the services branch swaps the hard-coded
   * NethernetSignal for RoomSignal (direct jsonrpc + Signaling_ReceiveError_v1_0).
   */
  connect () {
    if (!this.connection) throw new Error('Connect not currently allowed')
    if (this._closed) throw new Error('Client is closed')

    this.once('session', (sessionData) => {
      if (this._closed) return
      this.#connectViaServices(sessionData)
    })

    // offline is rejected in both the constructor and validateOptions.
    auth.authenticate(this, this.options)
    this.startQueue()
  }

  #connectViaServices (sessionData) {
    const n = this.options.nethernet

    // Outbound toPlayerId must be the peer PmsgId (System.Guid): a NetherNetId (u64) is
    // rejected with -32602, and upstream's encodeSignal fills in the NetherNetId.
    const peerPmsgId = this.nethernet?.connections?.pmsgId ?? n.peerPmsgId ?? null
    if (!peerPmsgId) {
      // Must be reported asynchronously — see the note below.
      //   once('session', handler) -> authenticate() -> startQueue()
      // Upstream Client.connect() runs: once('session') -> authenticate() -> startQueue().
      // The handler fires synchronously inside authenticate(); reporting the error there
      // would close() the client and clear the queue loop, only for startQueue() to then
      // create a 20ms interval nobody clears — the process hangs. queueMicrotask defers the
      // error until after the current stack (including startQueue) has finished.
      queueMicrotask(() => {
        if (this._closed) return
        this.onConnectionError(new Error(
          'NetherNet room signalling needs the peer PmsgId (System.Guid) used as toPlayerId, but none was found. ' +
          'createClient({ world }) reads it from SupportedConnections[].PmsgId; otherwise pass ' +
          'nethernet.peerPmsgId (e.g. the `pmsgId` field of tpmultiplayer.xyz/api/servers/list3).'
        ))
      })
      return
    }

    const signalling = new RoomSignal(
      this.connection.nethernet.networkId,
      this.options.authflow,
      this.options.version,
      {
        host: n._signallingHost,
        timeout: n.signallingConnectTimeout,
        signalingUri: n.signalingUri,
        // Room NetherNetId: inbound From(Guid) is rewritten to it for nethernet's check.
        serverNetworkId: this.connection.nethernet.serverNetworkId ?? n.networkId,
        peerPmsgId
      }
    )
    this.nethernet.signalling = signalling

    // The same three wirings as upstream, plus one diagnostic event.
    this.connection.nethernet.signalHandler = signalling.write.bind(signalling)
    signalling.on('signal', signal => {
      Promise.resolve().then(() => {
        if (!this._closed) return this.connection.nethernet.handleSignal(signal)
      }).catch(error => this.onConnectionError(error))
    })
    signalling.on('credentials', credentials => {
      this.connection.nethernet.credentials = credentials
    })
    // Upstream never subscribes to this; signalling errors would be dropped silently.
    signalling.on('signalError', error => {
      debug('signalling error: %s', error.message)
      debug(`NetherNet signalling error: ${error.message}`)
    })
    // Inbound From is a PmsgId (Guid); RoomSignal rewrites it to the room u64.
    debug('room signalling peerPmsgId=%s serverNetworkId=%s', peerPmsgId, this.connection.nethernet.serverNetworkId)
    // The signalling WebSocket only negotiates ICE. Once media flows, the room may close it at
    // any time (upstream's NethernetSignal reports that as a fatal error, which would tear down a
    // perfectly healthy session). Only pre-connection failures are fatal.
    signalling.on('error', error => {
      if (this._gotPackets) {
        this.emit('warning', `signalling closed after the session was up (ignored): ${error.message}`)
        return
      }
      this.onConnectionError(error)
    })

    signalling.connect()
      .then(() => {
        if (this._closed) return
        this._connect(sessionData)
        // Upstream only reports a transport close before login (its `status === Disconnected`
        // guard); after spawn the reason was dropped entirely, so a kick looked like nothing
        // happening. Surface it as 'transportClose' and keep upstream's handler behaviour.
        const onClose = this.connection.onCloseConnection
        this.connection.onCloseConnection = reason => {
          this.emit('transportClose', reason)
          return onClose(reason)
        }
      })
      .catch(error => this.onConnectionError(error))
  }
}

module.exports = { NetherNetClient }
