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
const { attachAuthInput } = require('./authInput')
const { normalizeClientOptions, validateClientOptions, CONNECT_TIMEOUT_MS } = require('./options')
const debug = require('debug')('nethernet-client:client')

/**
 * protodef's "I ran out of bytes" error. It means the schema and the host disagree about one
 * packet, which is expected across minor versions and is not fatal.
 */
function isPartialRead (error) {
  return Boolean(error?.partialReadError) || error?.name === 'PartialReadError'
}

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
    // Upstream's wrapper forwards only `webrtcBackend`, so nethernet keeps its own timeouts:
    // 15s waiting for CONNECTRESPONSE (connecterror:14) and 5s for ICE to reach `connected`
    // (connecterror:9). TURN regularly needs longer than the second one, so both are raised to
    // the connect timeout; override with `nethernet.responseTimeoutMs` / `.inactivityTimeoutMs`.
    {
      const inner = this.connection?.nethernet
      const nethernetOptions = this.options.nethernet ?? {}
      if (inner && typeof inner === 'object') {
        inner.responseTimeoutMs = nethernetOptions.responseTimeoutMs ?? CONNECT_TIMEOUT_MS
        inner.inactivityTimeoutMs = nethernetOptions.inactivityTimeoutMs ?? CONNECT_TIMEOUT_MS
      }
    }

    // Track that the session actually carries traffic; a signalling close before that is fatal,
    // after it is noise (see the signalling error handler below).
    //
    // A frame the schema cannot parse is dropped instead of ending the session. A host announces
    // packets this build has never heard of (`server_script_debug_drawer` is one), and upstream
    // turns that into an `error` event — which, with no listener, throws out of the transport
    // callback and kills the process. One unreadable packet is not a reason to lose the room.
    const originalReadPacket = this.readPacket.bind(this)
    this.readPacket = packet => {
      this._gotPackets = true
      try {
        return originalReadPacket(packet)
      } catch (error) {
        if (!isPartialRead(error)) throw error
        this.skippedPackets = (this.skippedPackets ?? 0) + 1
        debug('skipping an unreadable %dB frame: %s', packet.length, error.message)
      }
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
