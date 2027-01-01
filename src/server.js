'use strict'
// NetherNet Server — bedrock-protocol's Server with the transport replaced by NetherNet.
//
// Two propagation modes are supported:
//   nethernet.signalling: 'http' (default)  traditional IP:port server: the 1.26.60+ game
//       reaches us over HTTP signaling (/v1/join + /v1/join/{clientNetworkId}); WebRTC then
//       carries the Bedrock protocol. `lan: true` additionally advertises on UDP 7551.
//   nethernet.signalling: 'services'        Xbox Live room hosting (implemented separately;
//       see src/xboxServer.js when present).
//
// Everything below the transport (login, encryption stack, Player, serializer, packets,
// events) is upstream bedrock-protocol Server, so existing servers keep working.

const { randomBytes } = require('node:crypto')
const { Server: UpstreamServer } = require('bedrock-protocol')
const { HttpSignalingTransport } = require('./httpTransport')
const { XboxSignalingTransport } = require('./xboxTransport')
const { NethernetServerAdvertisement } = require('bedrock-protocol/src/nethernet/advertisement')
const { attachMinimalWorld } = require('./minimalWorld')

function randomNetworkId () {
  return BigInt('0x' + randomBytes(8).toString('hex'))
}

const GAMEMODE_IDS = {
  survival: 0,
  creative: 1,
  adventure: 2,
  spectator: 6
}

class NetherNetServer extends UpstreamServer {
  /**
   * @param {object} options bedrock-protocol Server options plus:
   *   motd: string | { motd?, levelName?, playersMax? }   server display name
   *   hostName / worldName / levelName                    room/world names
   *   nethernet.networkId                                 NetherNetId (bigint/string; generated when omitted)
   *   nethernet.signalling                                'http' (default) or 'services'
   *   nethernet.lan                                       true adds UDP 7551 LAN discovery
   *   nethernet.identityFile                              server P-384 key path; false = ephemeral
   *   nethernet.identityDomain                            a=identity idp.domain
   *   nethernet.answerTimeoutMs                           SDP answer deadline (default 30s)
   */
  constructor (options = {}) {
    const nethernet = { signalling: 'http', ...(options.nethernet || {}) }
    super({ ...options, transport: 'nethernet', nethernet })

    this.options.host ??= '0.0.0.0'
    this.options.port ??= 19132
    this.options.nethernet.networkId ??= randomNetworkId()
    const signalling = String(this.options.nethernet.signalling ?? 'http').toLowerCase()
    this.signalling = signalling === 'services' || signalling === 'xbox' ? 'services' : 'http'
    this.transportServer = this.signalling === 'services' ? XboxSignalingTransport : HttpSignalingTransport

    // Advertisement defaults: motd may be a string or an object like RakNet's ServerAdvertisement.
    const motd = this.options.motd
    if (motd && typeof motd === 'object') {
      if (motd.motd != null) this.advertisement.motd = String(motd.motd)
      if (motd.levelName != null) this.advertisement.levelName = String(motd.levelName)
    }
    if (this.options.hostName != null && (motd == null || typeof motd === 'string')) {
      this.advertisement.motd = String(this.options.hostName)
    }
    if (this.options.worldName != null) this.advertisement.levelName = String(this.options.worldName)
    if (this.options.levelName != null) this.advertisement.levelName = String(this.options.levelName)
    if (this.options.gamemode != null) {
      const id = typeof this.options.gamemode === 'number'
        ? this.options.gamemode
        : GAMEMODE_IDS[String(this.options.gamemode).toLowerCase()]
      if (id != null) this.advertisement.gamemodeId = id
    }
    this.advertisement.playersMax = this.options.maxPlayers
    this.advertisement.gameVersion = this.options.version
    if (this.options.minimalWorld) attachMinimalWorld(this, typeof this.options.minimalWorld === 'object' ? this.options.minimalWorld : {})
  }

  /** Advertised room name (custom host name), kept in sync with the Server advertisement. */
  get hostName () {
    return this.advertisement.motd
  }

  /** Advertised world name. */
  get worldName () {
    return this.advertisement.levelName
  }

  /** Xbox Live session name (null in HTTP signaling mode or before listen completes). */
  get sessionName () {
    return this.transport?.bound?.sessionName ?? null
  }

  /** Host PmsgId used in Xbox Live room mode (null in HTTP mode). */
  get pmsgId () {
    return this.transport?.bound?.pmsgId ?? null
  }

  /** Invite a player to an Xbox Live room (gamertag or xuid). */
  async invite (identifier) {
    if (typeof this.transport?.invite !== 'function') {
      throw new Error('invite() requires nethernet.signalling: "services"')
    }
    return this.transport.invite(identifier)
  }

  /** Change Xbox room visibility: invite_only | friends_only | friends_of_friends. */
  async setJoinability (value) {
    if (typeof this.transport?.setJoinability !== 'function') {
      throw new Error('setJoinability() requires nethernet.signalling: "services"')
    }
    const next = await this.transport.setJoinability(value)
    this.options.joinability = next
    return next
  }

  async listen () {
    if (this.transport) return this.transport.bound ?? { host: this.options.host, port: this.options.port }
    const result = await super.listen()
    const bound = this.transport?.bound
    if (bound) return bound
    return result
  }

  async _close (disconnectReason = 'Server closed') {
    if (this._closedCleanup) return
    this._closedCleanup = true
    clearInterval(this.serverTimer)
    try {
      this.emit('close', disconnectReason)
      for (const client of Object.values(this.clients)) {
        try { client.disconnect(disconnectReason) } catch { /* ignore */ }
      }
    } finally {
      this.clients = {}
      this.clientCount = 0
      await new Promise(resolve => setTimeout(resolve, 60))
      await this._listenPromise?.catch(() => {})
      try { await this.transport?.close?.() } catch { /* ignore */ }
    }
  }
}

module.exports = { NetherNetServer, randomNetworkId, NethernetServerAdvertisement }
