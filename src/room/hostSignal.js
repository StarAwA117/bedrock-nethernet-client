'use strict'
// Host-side signalling WebSocket for an Xbox Live room.
//
// Clients address their offers to the host's PmsgId; the host answers to the client's PmsgId
// (the inbound `From`). The `session-id` header identifies this player's signalling connection,
// so it is set to the host's PmsgId (the same Guid advertised in SupportedConnections[]).

const { randomUUID } = require('node:crypto')
const { WebSocket } = require('ws')
const { stringify } = require('json-bigint')
const { NethernetSignal } = require('bedrock-protocol/src/nethernet/signalling')
const debug = require('debug')('nethernet-client:hostSignal')

class HostSignal extends NethernetSignal {
  /**
   * @param {bigint|string} networkId host NetherNetId
   * @param {object} authflow prismarine-auth Authflow
   * @param {string} version bedrock version
   * @param {{localPmsgId: string, host?: string, signalingUri?: string, timeout?: number}} options
   */
  constructor (networkId, authflow, version, options = {}) {
    super(networkId, authflow, version, { ...options, protocol: 'jsonrpc' })
    this.localPmsgId = options.localPmsgId ?? null
    this.signalingUri = options.signalingUri ?? null
    if (this.signalingUri) {
      try { this.host = new URL(this.signalingUri).host } catch { /* keep default */ }
    }
  }

  async init () {
    if (this._closed) return
    if (!this.localPmsgId) throw new Error('HostSignal requires localPmsgId (the host PmsgId)')
    const generation = this._generation
    const xbl = await this.authflow.getMinecraftBedrockServicesToken({ version: this.version })
    if (this._closed || generation !== this._generation) return

    const signalHost = this.host || 'signal.franchise.minecraft-services.net'
    const address = `wss://${signalHost}/ws/v1.0/messaging/connect`
    const headers = {
      Authorization: xbl.mcToken,
      'session-id': this.localPmsgId,
      'request-id': randomUUID()
    }
    debug('Host signal connecting to %s (pmsgId=%s)', address, this.localPmsgId)

    const ws = new WebSocket(address, { headers })
    ws.onopen = () => this.onOpen()
    ws.onclose = event => this.onClose(event.code, event.reason)
    ws.onerror = event => this.onError(event)
    ws.onmessage = event => {
      try { this.onMessage(event.data) } catch (error) { this.fail(error) }
    }
    this.ws = ws
  }

  _onJsonRpcMessage (message) {
    if (message?.method === 'Signaling_ReceiveError_v1_0') {
      const params = Array.isArray(message.params) ? message.params[0] : message.params
      const error = new Error(params?.message || 'Signaling_ReceiveError_v1_0')
      error.code = params?.code ?? null
      this.emit('signalError', error)
      if (message.id !== undefined && this.ws?.readyState === 1) {
        this.ws.send(stringify({ jsonrpc: '2.0', id: message.id, result: null }))
      }
      return
    }
    return super._onJsonRpcMessage(message)
  }
}

module.exports = { HostSignal }
