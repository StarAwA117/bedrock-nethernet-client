'use strict'

// The native libwebrtc backend is the only one used: its SCTP handles the room's multi-megabyte
// opening burst, which is where the pure-JS stack fell over.
const WEBRTC_BACKEND = 'wrtc'

const debug = require('debug')('nethernet-client:transport')

/**
 * bedrock-protocol transport backed by NetherNet **HTTP signalling** — how a 1.26.60 client
 * reaches a server entered as `IP:port`.
 *
 * `Server.listen()` builds `new this.transportServer({host, port, ...}, this)` and then assigns
 * the `onOpenConnection` / `onCloseConnection` / `onEncapsulated` / `onError` / `onClose` callbacks,
 * so this class only forwards events of the underlying `nethernet` Server.
 *
 * Flow per the onboarding guide: the game GETs `/v1/join` for server info, then POSTs its full
 * SDP offer (all ICE candidates) to `/v1/join/{clientNetworkId}` and expects our answer — with a
 * session-level `a=identity` assertion, or it refuses the connection.
 */
const { Server, SignalType } = require('nethernet')
const { randomUUID } = require('node:crypto')
const path = require('node:path')
const { HttpSignalingServer } = require('./httpSignaling')
const { loadIdentity, buildIdentityAttribute, withIdentity } = require('./serverIdentity')
const { validateOfferIdentity } = require('./offerIdentity')

class HttpSignalingTransport {
  /**
   * @param {object} options passed by bedrock-protocol Server.listen(): `{host, port, ...nethernet, maxPlayers}`
   * @param {object} [server] bedrock-protocol Server instance (second argument)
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
    const { networkId, port, host } = options
    if (!networkId) throw new TypeError('HttpSignalingTransport requires a networkId')
    this.lan = options.lan === true

    // The identity must not depend on the working directory: over plaintext HTTP the client pins
    // this public key (TOFU) and silently refuses any connection that presents a different one,
    // which looks exactly like "stuck at locating the server". One file per installation.
    const identityFile = options.identityFile === false
      ? false
      : (options.identityFile ?? path.join(__dirname, '..', 'nethernet-identity.pem'))
    this.identity = loadIdentity(identityFile)
    if (identityFile) debug(`server identity: ${identityFile}`)
    this.nethernet = new Server({
      networkId: BigInt(networkId),
      webrtcBackend: WEBRTC_BACKEND
    })
    this.nethernet.on('error', error => this.onError(error))
    this.nethernet.on('openConnection', connection => {
      // bedrock's Server sends through `connection.sendReliable`, which `nethernet`'s own
      // Connection does not define — upstream's NethernetServer adds exactly this alias. Without
      // it every server-side packet (network_settings first) is undeliverable and the client
      // waits forever on "connecting to multiplayer".
      if (typeof connection.sendReliable !== 'function') {
        // Write straight through: the connection is only usable after its data channels are open,
        // and every packet from network_settings onwards must reach the game immediately. (A
        // pacing queue used to sit here and could swallow that first burst.)
        let sendFailures = 0
        connection.sendReliable = buffer => {
          try {
            connection.send(buffer)
            sendFailures = 0
          } catch (error) {
            sendFailures++
            debug('downstream send failed (%dB): %s', buffer.length, error.message)
            if (sendFailures >= 3) {
              // The channel is gone for good; forwarding more only wastes CPU and hides the fact
              // that this player is dead.
              try { connection.close?.('send failed') } catch { /* already closed */ }
            }
          }
        }
      }
      this.onOpenConnection(connection)
    })
    this.nethernet.on('closeConnection', (address, reason) => {
      debug(`downstream connection closed by peer: ${reason ?? '(no reason)'}`)
      this.onCloseConnection({ address }, reason)
    })
    this.nethernet.on('encapsulated', (data, address) => this.onEncapsulated(data, address))

    this.http = new HttpSignalingServer({
      host: host === '0.0.0.0' ? '0.0.0.0' : host,
      port,
      networkId,
      getInfo: () => this.#serverInfo(),
      onOffer: ({ sdp, clientNetworkId }) => this.#answer(sdp, clientNetworkId)
    })
  }

  /** Values returned by GET /v1/join, reflecting the live Server advertisement when present. */
  #serverInfo () {
    const options = this.options
    const server = this.server
    const ad = server?.getAdvertisement?.()
    const custom = typeof options.getInfo === 'function' ? options.getInfo() : {}
    return {
      name: custom.name ?? ad?.motd ?? options.motd ?? 'nethernet server',
      protocol: custom.protocol ?? ad?.protocol ?? options.protocol ?? server?.options?.protocolVersion,
      version: custom.version ?? ad?.gameVersion ?? options.version ?? server?.options?.version ?? '',
      level: custom.level ?? ad?.levelName ?? options.levelName ?? 'world',
      players: custom.players ?? ad?.playerCount ?? server?.clientCount ?? 0,
      maxPlayers: custom.maxPlayers ?? ad?.playersMax ?? options.maxPlayers ?? server?.options?.maxPlayers ?? 10,
      gameType: custom.gameType ?? ad?.gamemodeId ?? options.gameType ?? 0
    }
  }

  /** Advertisement buffer for optional LAN UDP discovery (v7 layout by default). */
  #advertisementBuffer () {
    const ad = this.server?.getAdvertisement?.()
    if (!ad) return null
    return typeof ad.toBuffer === 'function' ? ad.toBuffer() : null
  }

  /** Turn the client's offer into an answer with our identity assertion. */
  async #answer (offerSdp, clientNetworkId) {
    await this.#verifyOffer(offerSdp)
    const signal = {
      type: SignalType.ConnectRequest,
      connectionId: BigInt('0x' + randomUUID().replace(/-/g, '').slice(0, 15)),
      networkId: /^\d+$/.test(String(clientNetworkId)) ? BigInt(clientNetworkId) : 0n,
      data: offerSdp
    }

    const answerSdp = await new Promise((resolve, reject) => {
      // Full ICE gathering (this transport sends no trickle candidates) regularly takes 10-20s;
      // 15s used to fire first on slow networks and the game reported a signalling failure.
      const timer = setTimeout(() => reject(new Error('no answer produced')), this.options?.answerTimeoutMs ?? 30_000)
      let settled = false
      const done = (sdp, error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) reject(error)
        else resolve(sdp)
      }
      Promise.resolve()
        .then(() => this.nethernet.handleOffer(signal, outbound => {
          if (outbound?.type === SignalType.ConnectResponse) done(outbound.data)
          else if (outbound?.type === SignalType.ConnectError) done(null, new Error(`peer error ${outbound.data}`))
          // candidates are already inside the full-ICE answer; trickle ones are ignored here
        }))
        .catch(error => done(null, error))
    })

    const attribute = buildIdentityAttribute(this.identity, answerSdp, {
      domain: this.options?.domain ?? 'nethernet-relay',
      issuer: this.options?.issuer
    })
    return withIdentity(answerSdp, attribute)
  }

  async #verifyOffer (sdp) {
    const policy = this.options.verifyOfferIdentity
    if (!policy) return null
    if (typeof policy === 'function') {
      const result = await policy(sdp)
      if (result === false) {
        const error = new Error('client offer rejected')
        error.statusCode = 403
        throw error
      }
      return result
    }
    const result = await validateOfferIdentity(sdp, typeof policy === 'object' ? policy : {})
    if (!result.ok) {
      const error = new Error(`client identity rejected: ${result.reason}`)
      error.statusCode = 403
      throw error
    }
    return result
  }

  async listen () {
    const bound = await this.http.listen()
    this.bound = bound
    if (this.lan) {
      const ad = this.#advertisementBuffer()
      if (ad) this.nethernet.setAdvertisement(ad)
      await this.nethernet.listen()
      debug(`LAN UDP discovery on 7551 (networkId=${this.nethernet.networkId})`)
    }
    debug(`HTTP signalling on ${bound.host}:${bound.port} (GET /v1/join, POST /v1/join/{id})`)
    return bound
  }

  close () {
    try { this.nethernet.close?.('transport closed') } catch { /* already closed */ }
    return this.http.close()
  }

  updateAdvertisement () {
    if (!this.lan) return
    const ad = this.#advertisementBuffer()
    if (ad) {
      try { this.nethernet.setAdvertisement(ad) } catch { /* closed */ }
    }
  }
}

module.exports = { HttpSignalingTransport }
