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

const { Server: UpstreamServer } = require('bedrock-protocol')
const { getRandomUint64 } = require('bedrock-protocol/src/datatypes/util')
const { HttpSignalingTransport } = require('./httpTransport')
const { XboxSignalingTransport } = require('./xboxTransport')
const { NethernetServerAdvertisement } = require('bedrock-protocol/src/nethernet/advertisement')
const { attachAutoWorld } = require('./autoWorld')
const { createLoginVerifier } = require('bedrock-protocol/src/auth/loginVerifier')
const { verifyOidcToken } = require('./oidcRobust')
const { normalizeGamemode, gamemodeId, difficultyId, normalizePermissionLevel } = require('./serverOptions')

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
    this.options.nethernet.networkId ??= getRandomUint64()
    const signalling = String(this.options.nethernet.signalling ?? 'http').toLowerCase()
    this.signalling = signalling === 'services' || signalling === 'xbox' ? 'services' : 'http'
    this.transportServer = this.signalling === 'services' ? XboxSignalingTransport : HttpSignalingTransport

    // Upstream advertisement defaults, plus the room/world aliases this package documents.
    const motd = this.options.motd
    if (motd && typeof motd === 'object') {
      if (motd.motd != null) this.advertisement.motd = String(motd.motd)
      if (motd.levelName != null) this.advertisement.levelName = String(motd.levelName)
    }
    if (this.options.hostName != null && this.advertisement.motd === 'Bedrock Protocol Server') {
      this.advertisement.motd = String(this.options.hostName)
    }
    if (this.options.worldName != null) this.advertisement.levelName = String(this.options.worldName)
    if (this.options.levelName != null) this.advertisement.levelName = String(this.options.levelName)
    if (this.options.gamemode != null || this.options.gamemodeId != null) {
      this.advertisement.gamemodeId = this.options.gamemodeId != null
        ? Number(this.options.gamemodeId)
        : gamemodeId(this.options.gamemode, this.advertisement.gamemodeId ?? 0)
    }
    if (this.options.hardcore != null || this.options.isHardcore != null) {
      this.advertisement.hardcore = Boolean(this.options.hardcore ?? this.options.isHardcore)
    }
    if (this.options.editorWorld != null || this.options.isEditorWorld != null) {
      this.advertisement.isEditorWorld = Boolean(this.options.editorWorld ?? this.options.isEditorWorld)
    }
    this.advertisement.playersMax = this.options.maxPlayers
    this.advertisement.gameVersion = this.options.version
    if (Object.prototype.hasOwnProperty.call(this.options, 'conLog')) {
      this.conLog = this.options.conLog ?? (() => {})
    }
    // Auto mode: let a vanilla client enter the minimal world automatically (default on).
    // Set `auto: false` to disable all automatic world packets and drive login yourself.
    const auto = this.options.auto ?? true
    if (auto !== false) attachAutoWorld(this, typeof auto === 'object' ? auto : {})

    // Normalized vanilla-style options shared with the transports and autoWorld.
    this.options.gamemode = normalizeGamemode(this.options.gamemode)
    this.options.difficulty = difficultyId(this.options.difficulty)
    this.options.permissionLevel = normalizePermissionLevel(this.options.permissionLevel)
    this.options.levelName = this.options.levelName ?? this.options.worldName ?? this.advertisement.levelName
    this.options.worldName = this.options.worldName ?? this.options.levelName
    this.options.hostName = this.options.hostName ?? this.advertisement.motd

    // Replace upstream's single-address OIDC verifier with one that races all IPv4 A records.
    // Otherwise a dead Azure Front Door IP turns a perfectly valid game login into
    // "Server authentication error" on flaky networks.
    const verifier = createLoginVerifier(this.options, { verifyOidcToken })
    this.on('connect', player => {
      player.verifyLogin = envelope => verifier.verifyLogin(envelope)
    })
  }

  /** Room host name (configured `hostName` or the advertised name). */
  get hostName () {
    return this.options.hostName
  }

  /** World/level name. */
  get worldName () {
    return this.options.worldName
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

  listen () {
    if (this._closed) return Promise.resolve(undefined)
    if (this._netherStartPromise) return this._netherStartPromise
    this._netherStartPromise = (async () => {
      if (this.transport) return this.transport.bound ?? { host: this.options.host, port: this.options.port }
      const result = await super.listen()
      const bound = this.transport?.bound
      if (bound) return bound
      return result
    })().catch(error => {
      this._netherStartPromise = null
      throw error
    })
    return this._netherStartPromise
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

module.exports = { NetherNetServer, NethernetServerAdvertisement }
