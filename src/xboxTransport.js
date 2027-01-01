'use strict'
// Xbox Live room hosting transport.
//
// A host creates an MPSD session, publishes it to activity handles, writes the session nonce
// for each joining member, and carries WebRTC offers over the Xbox PlayerMessaging signaling
// WebSocket (HostSignal) into the same nethernet.Server used by the HTTP transport.

const { randomUUID, randomBytes } = require('node:crypto')
const path = require('node:path')
const { Server, SignalType } = require('nethernet')
const { XboxClient } = require('prismarine-xbox-services')
const { title } = require('bedrock-protocol/src/client/xboxSession')
const debug = require('debug')('nethernet-client:xbox')
const { ensureIPv4 } = require('./network')
const { createAuthflow } = require('./auth')
const { HostSignal } = require('./room/hostSignal')
const { loadIdentity, buildIdentityAttribute, withIdentity } = require('./serverIdentity')
const { validateOfferIdentity } = require('./offerIdentity')

const WEBRTC_BACKEND = 'wrtc'

const JOINABILITY = Object.freeze({
  invite_only: { joinability: 'invite_only', joinRestriction: 'local', readRestriction: 'local', broadcastSetting: 1 },
  friends_only: { joinability: 'joinable_by_friends', joinRestriction: 'followed', readRestriction: 'followed', broadcastSetting: 2 },
  friends_of_friends: { joinability: 'joinable_by_friends', joinRestriction: 'followed', readRestriction: 'followed', broadcastSetting: 3 }
})

const JOINABILITY_ALIASES = {
  private: 'invite_only',
  invite: 'invite_only',
  inviteonly: 'invite_only',
  friends: 'friends_only',
  friendsonly: 'friends_only',
  fof: 'friends_of_friends',
  friendsoffriends: 'friends_of_friends'
}

function normalizeJoinability (value, fallback = 'friends_of_friends') {
  const raw = String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_')
  if (!raw) return fallback
  if (JOINABILITY[raw]) return raw
  const alias = JOINABILITY_ALIASES[raw.replace(/_/g, '')]
  return alias ?? fallback
}

/**
 * Build MPSD world properties (session document properties) for a Minecraft room.
 */
function buildWorldProperties (params) {
  const config = JOINABILITY[normalizeJoinability(params.joinability)]
  const version = String(params.version ?? '1.26.70')
  return {
    system: {
      joinRestriction: config.joinRestriction,
      readRestriction: config.readRestriction,
      closed: false
    },
    custom: {
      hostName: String(params.hostName ?? 'Bedrock Server'),
      worldName: String(params.worldName ?? 'Bedrock level'),
      version,
      protocol: Number(params.protocol ?? 0),
      MemberCount: Number(params.memberCount ?? 1),
      MaxMemberCount: Number(params.maxPlayers ?? 8),
      Joinability: config.joinability,
      ownerId: String(params.xuid ?? ''),
      rakNetGUID: '',
      worldType: String(params.worldType ?? 'Survival'),
      BroadcastSetting: config.broadcastSetting,
      OnlineCrossPlatformGame: true,
      CrossPlayDisabled: false,
      TitleId: 0,
      TransportLayer: 2,
      LanGame: true,
      isEditorWorld: false,
      isHardcore: false,
      SupportedConnections: [{
        ConnectionType: 7,
        HostIpAddress: '',
        HostPort: 0,
        NetherNetId: String(params.networkId),
        PmsgId: String(params.pmsgId)
      }]
    }
  }
}

class XboxSignalingTransport {
  constructor (options = {}, server = null) {
    this.onOpenConnection = () => { }
    this.onCloseConnection = () => { }
    this.onEncapsulated = () => { }
    this.onError = () => { }
    this.onClose = () => { }

    this.options = options
    this.server = server || null
    this.bound = null
    this.session = null
    this.signaling = null
    this.started = false
    this.closed = false
    this.sync = Promise.resolve()
    this.lastMemberCount = null
    this.nonces = new Map()
    /** @type {object|null} local copy of session properties so concurrent updates merge */
    this.properties = null

    const { networkId } = options
    if (!networkId) throw new TypeError('XboxSignalingTransport requires a networkId')
    this.networkId = BigInt(networkId)
    this.pmsgId = options.pmsgId ? String(options.pmsgId) : randomUUID()

    const identityFile = options.identityFile === false
      ? false
      : (options.identityFile ?? path.join(__dirname, '..', 'nethernet-identity.pem'))
    this.identity = loadIdentity(identityFile)

    this.nethernet = new Server({
      networkId: this.networkId,
      webrtcBackend: WEBRTC_BACKEND
    })
    this.nethernet.on('error', error => this.onError(error))
    this.nethernet.on('openConnection', connection => {
      if (typeof connection.sendReliable !== 'function') {
        connection.sendReliable = buffer => connection.send(buffer)
      }
      this.onOpenConnection(connection)
    })
    this.nethernet.on('closeConnection', (address, reason) => this.onCloseConnection({ address }, reason))
    this.nethernet.on('encapsulated', (data, address) => this.onEncapsulated(data, address))
  }

  #authflow () {
    if (this.options.authflow) return this.options.authflow
    const serverOptions = this.server?.options ?? {}
    if (serverOptions.authflow) return serverOptions.authflow
    return createAuthflow({ ...serverOptions, ...this.options })
  }

  async listen () {
    if (this.started) return this.bound
    this.started = true
    await ensureIPv4()
    const serverOptions = this.server?.options ?? {}
    const authflow = this.#authflow()
    const xbox = new XboxClient(authflow, title)
    const profile = await xbox.getProfile('me')
    if (this.closed) return null
    this.profile = profile

    const options = this.options
    const maxPlayers = Number(options.maxPlayers ?? serverOptions.maxPlayers ?? 8)
    const joinability = normalizeJoinability(options.joinability ?? serverOptions.joinability ?? 'friends_of_friends')
    const hostName = String(options.hostName ?? serverOptions.hostName ??
      (typeof serverOptions.motd === 'string' ? serverOptions.motd : serverOptions.motd?.motd) ??
      profile.gamertag)
    const worldName = String(options.worldName ?? serverOptions.worldName ??
      serverOptions.levelName ?? serverOptions.motd?.levelName ?? 'Bedrock level')
    const version = String(options.version ?? serverOptions.version ?? '1.26.70')
    const protocol = Number(options.protocol ?? serverOptions.protocolVersion ?? 0)

    this.world = { hostName, worldName, maxPlayers, joinability, version, protocol }
    this.maxPlayers = maxPlayers

    const properties = buildWorldProperties({
      hostName,
      worldName,
      version,
      protocol,
      memberCount: 1,
      maxPlayers,
      joinability,
      xuid: profile.xuid,
      networkId: this.networkId,
      pmsgId: this.pmsgId,
      worldType: options.worldType ?? serverOptions.worldType ?? 'Survival'
    })

    const session = await xbox.createSession({ properties })
    this.session = session
    this.properties = JSON.parse(JSON.stringify(session.current?.properties ?? properties))
    session.on('error', error => { if (!this.closed) this.onError(error) })
    session.on('memberJoin', member => this.#onMemberJoin(member))
    session.on('memberLeave', member => this.#onMemberLeave(member))
    await session.setActivity()
    if (this.closed) return null

    const signalling = new HostSignal(this.networkId, authflow, version, {
      host: options.signallingHost ?? options._signallingHost,
      signalingUri: options.signalingUri,
      timeout: Number(options.signallingConnectTimeout) || 15000,
      localPmsgId: this.pmsgId
    })
    this.signaling = signalling
    signalling.on('error', error => { if (!this.closed) this.onError(error) })
    signalling.on('signalError', error => debug('host signalling error: %s', error.message))
    signalling.on('credentials', credentials => {
      try { this.nethernet.credentials = credentials } catch { /* ignore */ }
    })
    signalling.on('signal', signal => this.#onSignal(signal))

    await signalling.connect()
    if (this.closed) return null

    this.nethernet.signalHandler = signalling.write.bind(signalling)
    this.bound = {
      host: 'xbox',
      port: 0,
      hostName,
      worldName,
      sessionName: session.name,
      pmsgId: this.pmsgId,
      networkId: String(this.networkId),
      joinability
    }
    debug('Xbox room ready: host=%s world=%s session=%s pmsgId=%s joinability=%s',
      hostName, worldName, session.name, this.pmsgId, joinability)
    return this.bound
  }

  async #onSignal (signal) {
    if (this.closed) return
    const transport = this.nethernet
    const respond = outgoing => {
      if (!this.signaling) return
      if (outgoing?.type === SignalType.ConnectResponse) {
        try {
          const attribute = buildIdentityAttribute(this.identity, outgoing.data, {
            domain: this.options.identityDomain ?? this.options.domain ?? 'nethernet-server',
            issuer: this.options.issuer
          })
          outgoing.data = withIdentity(outgoing.data, attribute)
        } catch (error) {
          debug('identity assertion failed: %s', error.message)
        }
      }
      this.signaling.write(outgoing)
    }
    try {
      switch (signal.type) {
        case SignalType.ConnectRequest:
          if (!(await this.#verifyOffer(signal.data))) {
            respond(new (require('nethernet').SignalStructure)(SignalType.ConnectError, signal.connectionId, '37', signal.networkId))
            return
          }
          await transport.handleOffer(signal, respond, signallingCredentials(this.signaling))
          break
        case SignalType.CandidateAdd:
          await transport.handleCandidate(signal, respond)
          break
        case SignalType.ConnectError:
          transport.connections.get(signal.connectionId)?.close(`connecterror:${signal.data}`)
          break
      }
    } catch (error) {
      debug('host signal failed: %s', error.message)
    }
  }

  async #verifyOffer (sdp) {
    const policy = this.options.verifyOfferIdentity
    if (!policy) return true
    if (typeof policy === 'function') {
      const result = await policy(sdp)
      return result !== false
    }
    const result = await validateOfferIdentity(sdp, typeof policy === 'object' ? policy : {})
    if (!result.ok) debug('client offer identity rejected: %s', result.reason)
    return result.ok
  }

  #onMemberJoin (member) {
    const xuid = member?.constants?.system?.xuid
    if (!xuid) return
    const nonce = randomBytes(8).toString('hex')
    this.nonces.set(String(xuid), nonce)
    debug('member joined xuid=%s; issued nonce', xuid)
    this.#updateProperties(properties => {
      properties.custom ??= {}
      properties.custom.nonces = { ...(properties.custom.nonces || {}), [String(xuid)]: nonce }
    }, { refreshCount: true })
  }

  #onMemberLeave (member) {
    const xuid = member?.constants?.system?.xuid
    if (!xuid) return
    this.nonces.delete(String(xuid))
    debug('member left xuid=%s', xuid)
    this.#updateProperties(properties => {
      if (properties.custom?.nonces) {
        const nonces = { ...properties.custom.nonces }
        delete nonces[String(xuid)]
        properties.custom.nonces = nonces
      }
    }, { refreshCount: true })
  }

  #updateProperties (mutator, { refreshCount = false } = {}) {
    if (this.closed || !this.session) return this.sync
    this.sync = this.sync.then(async () => {
      if (this.closed || !this.session) return
      const current = this.session.current || { properties: {} }
      const properties = JSON.parse(JSON.stringify(this.properties ?? current.properties ?? {}))
      properties.custom ??= {}
      properties.system ??= {}
      mutator(properties)
      if (refreshCount) {
        const count = 1 + Number(this.server?.clientCount ?? 0)
        properties.custom.MemberCount = count
      }
      await this.session.updateProperties(properties)
      this.properties = properties
    }).catch(error => {
      debug('session properties update failed: %s', error.message)
    })
    return this.sync
  }

  /** Invite a friend by gamertag or xuid. */
  async invite (identifier) {
    if (!this.session) throw new Error('Xbox room is not open')
    if (identifier && typeof identifier === 'object') return this.session.invite(identifier)
    const text = String(identifier ?? '').trim()
    if (!text) throw new Error('gamertag or xuid is required')
    return this.session.invite(/^\d+$/.test(text) ? { xuid: text } : { gamertag: text })
  }

  /** Change room visibility at runtime. */
  async setJoinability (value) {
    const next = normalizeJoinability(value, this.world?.joinability ?? 'friends_of_friends')
    const config = JOINABILITY[next]
    this.world.joinability = next
    await this.#updateProperties(properties => {
      properties.system = { ...(properties.system || {}), joinRestriction: config.joinRestriction, readRestriction: config.readRestriction, closed: false }
      properties.custom = { ...(properties.custom || {}), Joinability: config.joinability, BroadcastSetting: config.broadcastSetting }
    })
    await this.session?.setActivity?.().catch(() => {})
    return next
  }

  async updateAdvertisement () {
    if (this.closed || !this.session) return
    const count = 1 + Number(this.server?.clientCount ?? 0)
    if (count === this.lastMemberCount) return
    this.lastMemberCount = count
    await this.#updateProperties(properties => {
      properties.custom ??= {}
      properties.custom.MemberCount = count
    })
  }

  async close () {
    if (this.closed) return
    this.closed = true
    try { this.signaling?.destroy?.() } catch { /* ignore */ }
    try { this.nethernet.close?.('transport closed') } catch { /* ignore */ }
    const session = this.session
    this.session = null
    if (session) {
      try { await session.close() } catch { /* ignore */ }
    }
  }
}

function signallingCredentials (signaling) {
  const list = signaling?.credentials
  if (!Array.isArray(list) || list.length === 0) return undefined
  return list
}

module.exports = {
  XboxSignalingTransport,
  buildWorldProperties,
  normalizeJoinability,
  JOINABILITY
}
