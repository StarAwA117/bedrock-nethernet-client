'use strict'

const debug = require('debug')('nethernet-client:signaling')
/**
 * NetherNet HTTP signalling server (the way a 1.26.60 client reaches an "external server").
 *
 * The client does exactly two things (NetherNetOnboardingGuide.md §4):
 *
 *   GET  /v1/join?version=&protocol=&platform=&id=   -> JSON server info, 2xx means "NetherNet here"
 *   POST /v1/join/{clientNetworkId}   application/sdp -> SDP answer (full ICE, identity attribute)
 *
 * RakNet is not involved at all, which is why a RakNet listener never sees a packet from a
 * modern client connecting to an IP:port.
 */
const http = require('node:http')

/**
 * @param {object} options
 * @param {number} options.port port the game connects to
 * @param {string} [options.host]
 * @param {string|number|bigint} options.networkId our NetherNetId
 * @param {() => object} [options.getInfo] server info for GET /v1/join
 * @param {(offer: {sdp: string, clientNetworkId: string, query: object}) => Promise<string>} options.onOffer
 *        must resolve to the answer SDP (identity attribute is added by the caller)
 */
class HttpSignalingServer {
  constructor (options = {}) {
    this.options = options
    this.server = null
    this.networkId = String(options.networkId)
  }

  /** JSON body for GET /v1/join. */
  info (query = {}) {
    const base = this.options.getInfo?.() ?? {}
    return {
      name: base.name ?? 'nethernet-relay',
      protocol: base.protocol ?? Number(query.protocol) ?? 0,
      version: base.version ?? query.version ?? '',
      level: base.level ?? 'relay',
      players: base.players ?? 0,
      maxPlayers: base.maxPlayers ?? 10,
      gameType: base.gameType ?? 0
    }
  }

  async listen () {
    this.server = http.createServer((req, res) => this.#handle(req, res))
    await new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.options.port, this.options.host ?? '0.0.0.0', () => {
        this.server.removeListener('error', reject)
        resolve()
      })
    })
    // Report the bound address: port 0 (tests, or "any free port") resolves to the real one.
    const address = this.server.address()
    return { host: address.address, port: address.port }
  }

  close () {
    return new Promise(resolve => {
      if (!this.server) return resolve()
      this.server.close(() => resolve())
      this.server = null
    })
  }

  async #handle (req, res) {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`)
    debug(`${req.method} ${url.pathname}${url.search}`)

    // Capability check + server info. Non-2xx means "no NetherNet here".
    if (req.method === 'GET' && url.pathname === '/v1/join') {
      const body = JSON.stringify(this.info(Object.fromEntries(url.searchParams)))
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
      res.end(body)
      return
    }

    // SDP exchange: body is the client's full offer, response is our full answer.
    const match = /^\/v1\/join\/([^/]+)$/.exec(url.pathname)
    if (req.method === 'POST' && match) {
      const offer = await this.#readBody(req)
      if (!offer.trim()) {
        res.writeHead(400, { 'content-type': 'text/plain' })
        res.end('Missing SDP offer in request body')
        return
      }
      try {
        const answer = await this.options.onOffer({
          sdp: offer,
          clientNetworkId: decodeURIComponent(match[1]),
          query: Object.fromEntries(url.searchParams)
        })
        res.writeHead(200, { 'content-type': 'application/sdp', 'content-length': Buffer.byteLength(answer) })
        res.end(answer)
      } catch (error) {
        debug('offer handling failed:', error.message)
        const status = Number(error?.statusCode) || 500
        res.writeHead(status, { 'content-type': 'text/plain' })
        res.end(String(error.message ?? error))
      }
      return
    }

    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  }

  #readBody (req) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', chunk => {
        size += chunk.length
        if (size > 1 << 20) { reject(new Error('SDP body too large')); req.destroy(); return }
        chunks.push(chunk)
      })
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.on('error', reject)
    })
  }
}

module.exports = { HttpSignalingServer }
