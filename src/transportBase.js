'use strict'
// Shared NetherNet transport core for HTTP-signalling (IP:port) and Xbox Live room servers.

const { Server } = require('nethernet')
const debug = require('debug')('nethernet-client:transport')

/**
 * Give a nethernet connection the `sendReliable` method bedrock-protocol's Server calls.
 * A closed/failed channel is torn down after a few failures instead of spinning forever.
 */
function attachSendReliable (connection) {
  if (!connection || typeof connection.sendReliable === 'function') return connection
  let failures = 0
  connection.sendReliable = buffer => {
    try {
      connection.send(buffer)
      failures = 0
    } catch (error) {
      failures++
      debug('send failure %d (%dB): %s', failures, buffer?.length ?? 0, error?.message ?? String(error))
      if (failures >= 3) {
        try { connection.close?.('send failed') } catch { /* already closed */ }
      }
    }
  }
  return connection
}

/** Shared constructor/events for both transports. Subclass callbacks are assigned after super(). */
class NethernetTransportBase {
  /**
   * @param {object} options passed by bedrock-protocol Server.listen()
   * @param {object} [server] bedrock-protocol Server instance
   */
  constructor (options = {}, server = null) {
    this.onOpenConnection = () => { }
    this.onCloseConnection = () => { }
    this.onEncapsulated = () => { }
    this.onError = () => { }
    this.onClose = () => { }

    this.options = options
    this.server = server || null
    this.bound = null
    this.closed = false
    if (options.networkId == null) throw new TypeError('transport requires a networkId')
    this.networkId = BigInt(options.networkId)

    const backend = options.webrtcBackend ?? 'wrtc'
    this.nethernet = new Server({
      networkId: this.networkId,
      webrtcBackend: backend,
      ...(options.iceServers ? { iceServers: options.iceServers } : {})
    })
    this.nethernet.on('error', error => { if (!this.closed) this.onError(error) })
    this.nethernet.on('openConnection', connection => {
      attachSendReliable(connection)
      this.onOpenConnection(connection)
    })
    this.nethernet.on('closeConnection', (address, reason) => {
      debug('nethernet connection closed: %s (%s)', String(address), reason ?? 'no reason')
      if (!this.closed) this.onCloseConnection({ address }, reason)
    })
    this.nethernet.on('encapsulated', (data, address) => this.onEncapsulated(data, address))
  }

  closeNethernet (reason = 'transport closed') {
    try { this.nethernet.close?.(reason) } catch { /* already closed */ }
  }
}

module.exports = { NethernetTransportBase, attachSendReliable }
