'use strict'
// RoomSignal — JSON-RPC signalling client for Xbox Live rooms.
//
// Extends the upstream NethernetSignal (WebSocket + JSON-RPC) with three fixes:
//
//  1. Always use protocol 'jsonrpc'. The legacy path /ws/v1.0/signaling/{id} does not
//     exist in the binary, so upstream would waste a full timeout (15s) on every join.
//  2. Outbound `toPlayerId` must be the peer PmsgId (System.Guid). A NetherNetId (u64)
//     is rejected with -32602 "cannot be converted to System.Guid"; inbound `From` is a
//     PmsgId and must be rewritten to the room u64 or nethernet drops every signal.
//  3. Handle Signaling_ReceiveError_v1_0 and surface it as 'signalError' (upstream
//     falls through to "Unhandled" and silently discards it).
//
// Connection, reconnect, TURN auth, heartbeats, request/response pairing and the codec
// all come from upstream. Event surface is unchanged: 'signal', 'credentials', 'error',
// 'messageError', 'signalError'.

const { stringify } = require('json-bigint')
const { NethernetSignal } = require('bedrock-protocol/src/nethernet/signalling')

const debug = require('debug')('nethernet-client:room')

/** JSON-RPC methods present in the binary (marked when upstream does not handle them). */
const JSONRPC_METHODS = Object.freeze({
  SEND: 'Signaling_SendClientMessage_v1_0',
  RECEIVE: 'Signaling_ReceiveMessage_v1_0',
  WEBRTC: 'Signaling_WebRtc_v1_0',
  TURN_AUTH: 'Signaling_TurnAuth_v1_0',
  DELIVERY: 'Signaling_DeliveryNotification_V1_0',
  RECEIVE_ERROR: 'Signaling_ReceiveError_v1_0', // not handled upstream
  PING: 'System_Ping_v1_0',
  PONG: 'System_Pong_v1_0'
})

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function looksLikeGuid (value) {
  return typeof value === 'string' && GUID_RE.test(value)
}

function normalizeReceiveError (message) {
  const params = Array.isArray(message.params) ? message.params[0] : message.params
  if (params && typeof params === 'object') {
    return Object.assign(new Error(
      params.message || params.error?.message || 'Signaling_ReceiveError_v1_0'
    ), { code: params.code ?? params.error?.code ?? null, raw: params })
  }
  return new Error(typeof params === 'string' ? params : 'Signaling_ReceiveError_v1_0')
}

class RoomSignal extends NethernetSignal {
  /**
   * @param {bigint} networkId our own NetworkID (goes into the inner params.netherNetId)
   * @param {object} authflow  prismarine-auth instance (fetches the Minecraft services token)
   * @param {string} version   bedrock version key
   * @param {object} [options]
   *   host / timeout / signalingUri — connection parameters
   *   serverNetworkId — room NetherNetId (u64), target of the inbound From rewrite
   *   peerPmsgId      — peer PmsgId (Guid), required for outbound toPlayerId
   */
  constructor (networkId, authflow, version, options = {}) {
    // Force 'jsonrpc' to bypass the legacy path that does not exist in the binary (RE §4).
    // Upstream derives _triedJsonRpc from protocol; 'jsonrpc' stops the legacy retry.
    super(networkId, authflow, version, { ...options, protocol: 'jsonrpc' })
    this.signalingUri = options.signalingUri ?? null
    if (this.signalingUri) this.host = hostOf(this.signalingUri) || this.host

    this.serverNetworkId = options.serverNetworkId != null ? String(options.serverNetworkId) : null
    this.peerPmsgId = options.peerPmsgId ?? null

    // Inbound From is a PmsgId (Guid) while nethernet's isExpectedSignal requires
    // networkId === serverNetworkId (u64) — hence the rewrite. Registered in the
    // constructor so it always runs before consumer 'signal' listeners.
    this.on('signal', signal => this.#rewriteInboundAddress(signal))
  }

  /**
   * Outbound: rewrite toPlayerId to the peer PmsgId (System.Guid).
   */
  write (signal) {
    if (!this.peerPmsgId) {
      throw new Error(
        'NetherNet room signalling requires the peer PmsgId (System.Guid), but none is available. ' +
        'Provide nethernet.peerPmsgId, or use createClient({ world }) so SupportedConnections[].PmsgId can be read.'
      )
    }
    const original = signal.networkId
    signal.networkId = this.peerPmsgId
    try {
      return super.write(signal)
    } finally {
      signal.networkId = original
    }
  }

  #rewriteInboundAddress (signal) {
    if (!this.serverNetworkId || !signal) return
    // Only Guid-shaped From values are rewritten; u64 values pass through.
    if (looksLikeGuid(signal.networkId)) signal.networkId = this.serverNetworkId
  }

  /**
   * Intercept Signaling_ReceiveError_v1_0 (unhandled upstream), delegate everything else.
   */
  _onJsonRpcMessage (message) {
    if (message?.method === JSONRPC_METHODS.RECEIVE_ERROR) {
      debug('Signaling_ReceiveError_v1_0: %o', message.params)
      const error = normalizeReceiveError(message)
      this.emit('signalError', error)
      // Match upstream: always answer notifications with a null result.
      if (message.id !== undefined && this.ws?.readyState === 1) {
        this.ws.send(stringify({ jsonrpc: '2.0', id: message.id, result: null }))
      }
      return
    }
    return super._onJsonRpcMessage(message)
  }
}

/** Extract `host` from a wss://host/path URL (upstream appends the path itself). */
function hostOf (signalingUri) {
  try {
    return new URL(signalingUri).host
  } catch {
    return null
  }
}

module.exports = { RoomSignal, JSONRPC_METHODS, normalizeReceiveError, looksLikeGuid }
