'use strict'
// Xbox Live room hosting transport.
//
// A host creates an MPSD session (properties built with bedrock-protocol's createWorldProperties),
// publishes it to activity handles, writes the session nonce for each joining member, and carries
// WebRTC offers over the Xbox PlayerMessaging signaling WebSocket (HostSignal) into the same
// nethernet.Server used by the HTTP transport.

const { randomUUID, randomBytes } = require('node:crypto')
const path = require('node:path')
const { SignalType, SignalStructure } = require('nethernet')
const { XboxClient } = require('prismarine-xbox-services')
const { title, createWorldProperties } = require('bedrock-protocol/src/client/xboxSession')
const debug = require('debug')('nethernet-client:xbox')
const { ensureIPv4 } = require('./network')
const { createAuthflow } = require('./auth')
const { HostSignal } = require('./room/hostSignal')
const { loadIdentity, applyAnswerIdentity } = require('./serverIdentity')
const { verifyOfferPolicy } = require('./offerIdentity')
const { NethernetTransportBase } = require('./transportBase')
const { normalizeGamemode } = require('./serverOptions')

const JOINABILITY_KEYS = new Set(['invite_only', 'friends_only', 'friends_of_friends'])
const JOINABILITY_ALIASES = {
  private: 'invite_only',
  invite: 'invite_only',
  inviteonly: 'invite_only',
  invite_only: 'invite_only',
  friends: 'friends_only',
  friendsonly: 'friends_only',
  friends_only: 'friends_only',
  fof: 'friends_of_friends',
  friendsoffriends: 'friends_of_friends',
  friends_of_friends: 'friends_of_friends'
}

function normalizeJoinability (value, fallback = 'friends_of_friends') {
  const raw = String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_')
  if (!raw) return fallback
  if (JOINABILITY_KEYS.has(raw)) return raw
  const alias = JOINABILITY_ALIASES[raw.replace(/_/g, '')]
  return alias && JOINABILITY_KEYS.has(alias) ? alias : fallback
}

/** Extract the host's PlayerMessaging ID (`pmid`) from a Minecraft services MCToken JWT. */
function pmidFromToken (mcToken) {
  try {
    const raw = String(mcToken ?? '').replace(/^MCToken\s+/i, '')
    const payload = JSON.parse(Buffer.from(raw.split('.')[1] ?? '', 'base64url').toString('utf8'))
    return typeof payload.pmid === 'string' && payload.pmid.length > 0 ? payload.pmid : null
  } catch {
    return null
  }
}

/** Joinability fields as defined by bedrock-protocol's own world-property builder. */
function joinabilityConfig (joinability) {
  const key = normalizeJoinability(joinability)
  const sample = createWorldProperties({ xuid: '0' }, 0n, {
    hostName: '', name: '', version: '', protocol: 0, memberCount: 0, maxMemberCount: 0
  }, key)
  return {
    key,
    joinability: sample.custom.Joinability,
    broadcastSetting: sample.custom.BroadcastSetting,
    joinRestriction: sample.system.joinRestriction,
    readRestriction: sample.system.readRestriction
  }
}

/**
 * Build MPSD world properties for a Minecraft room, reusing upstream createWorldProperties()
 * and layering the fields upstream omits (PmsgId, nonces, optional vanilla world flags).
 */
function buildWorldProperties (params = {}) {
  const key = normalizeJoinability(params.joinability)
  const props = createWorldProperties(
    { xuid: String(params.xuid ?? '') },
    String(params.networkId ?? '0'),
    {
      hostName: params.hostName,
      name: params.worldName,
      version: params.version,
      protocol: params.protocol,
      memberCount: params.memberCount ?? 1,
      maxMemberCount: params.maxPlayers ?? 8
    },
    key
  )
  const custom = props.custom
  const connection = custom.SupportedConnections?.[0]
  if (connection) {
    if (params.pmsgId) connection.PmsgId = String(params.pmsgId)
    if (params.webrtcNetworkId) connection.WebRTCNetworkId = String(params.networkId)
  }
  custom.nonces = { ...(params.nonces ?? {}) }
  if (params.worldType != null) custom.worldType = String(params.worldType)
  if (params.isHardcore != null) custom.isHardcore = Boolean(params.isHardcore)
  if (params.isEditorWorld != null) custom.isEditorWorld = Boolean(params.isEditorWorld)
  if (params.onlineCrossPlatformGame != null) custom.OnlineCrossPlatformGame = Boolean(params.onlineCrossPlatformGame)
  if (params.crossPlayDisabled != null) custom.CrossPlayDisabled = Boolean(params.crossPlayDisabled)
  if (params.lanGame != null) custom.LanGame = Boolean(params.lanGame)
  if (params.titleId != null) custom.TitleId = Number(params.titleId)
  if (params.transportLayer != null) custom.TransportLayer = Number(params.transportLayer)
  if (params.levelId != null) custom.levelId = String(params.levelId)
  return props
}

class XboxSignalingTransport extends NethernetTransportBase {
  constructor (options = {}, server = null) {
    super(options, server)
    this.session = null
    this.signaling = null
    this.started = false
    this.sync = Promise.resolve()
    this.lastMemberCount = null
    this.nonces = new Map()
    this.profile = null
    this.world = null
    this.properties = null

    this.pmsgId = options.pmsgId ? String(options.pmsgId) : null

    const identityFile = options.identityFile === false
      ? false
      : (options.identityFile ?? path.join(__dirname, '..', 'nethernet-identity.pem'))
    this.identity = loadIdentity(identityFile)
  }

  #authflow () {
    if (this.options.authflow) return this.options.authflow
    const serverOptions = this.server?.options ?? {}
    if (serverOptions.authflow) return serverOptions.authflow
    return createAuthflow({ ...serverOptions, ...this.options })
  }

  #memberCount () {
    const members = this.session?.current?.members
    return members ? Math.max(1, Object.keys(members).length) : 1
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
    const version = String(options.version ?? serverOptions.version ?? '1.26.70')

    // PmsgId is the `pmid` claim of the Minecraft services token (MCToken). Clients address
    // offers to this value; a random UUID would never receive a CONNECTREQUEST.
    try {
      const token = await authflow.getMinecraftBedrockServicesToken({ version })
      const pmid = pmidFromToken(token?.mcToken)
      if (pmid) this.pmsgId = pmid
      else debug('Minecraft services token has no pmid claim; falling back to %s', this.pmsgId ?? '(none)')
    } catch (error) {
      debug('could not read pmid from services token: %s', error.message)
    }
    if (!this.pmsgId) this.pmsgId = randomUUID()

    const maxPlayers = Number(options.maxPlayers ?? serverOptions.maxPlayers ?? 8)
    const joinability = normalizeJoinability(options.joinability ?? serverOptions.joinability ?? 'friends_of_friends')
    const hostName = String(options.hostName ?? serverOptions.hostName ??
      (typeof serverOptions.motd === 'string' ? serverOptions.motd : serverOptions.motd?.motd) ??
      profile.gamertag)
    const worldName = String(options.worldName ?? serverOptions.worldName ??
      serverOptions.levelName ?? serverOptions.motd?.levelName ?? 'Bedrock level')
    const protocol = Number(options.protocol ?? serverOptions.protocolVersion ?? 0)
    const gamemode = normalizeGamemode(options.gamemode ?? serverOptions.gamemode)
    const hardcore = Boolean(options.hardcore ?? options.isHardcore ?? serverOptions.hardcore ?? serverOptions.isHardcore)
    const editorWorld = Boolean(options.editorWorld ?? options.isEditorWorld ?? serverOptions.editorWorld ?? serverOptions.isEditorWorld)
    const hostNonce = randomBytes(8).toString('hex')

    this.world = { hostName, worldName, maxPlayers, joinability, version, protocol, gamemode, hardcore, editorWorld }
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
      nonces: { [String(profile.xuid)]: hostNonce },
      worldType: options.worldType ?? serverOptions.worldType,
      isHardcore: hardcore,
      isEditorWorld: editorWorld,
      onlineCrossPlatformGame: options.onlineCrossPlatformGame ?? serverOptions.onlineCrossPlatformGame,
      crossPlayDisabled: options.crossPlayDisabled ?? serverOptions.crossPlayDisabled,
      lanGame: options.lanGame ?? serverOptions.lanGame,
      titleId: options.titleId ?? serverOptions.titleId,
      transportLayer: options.transportLayer ?? serverOptions.transportLayer,
      levelId: options.levelId ?? serverOptions.levelId,
      webrtcNetworkId: options.webrtcNetworkId === true
    })

    const session = await xbox.createSession({ properties })
    this.session = session
    this.properties = JSON.parse(JSON.stringify(session.current?.properties ?? properties))
    this.nonces.set(String(profile.xuid), hostNonce)
    session.on('error', error => { if (!this.closed) this.onError(error) })
    session.on('memberJoin', member => this.#onMemberJoin(member))
    session.on('memberLeave', member => this.#onMemberLeave(member))
    await session.setActivity()
    debug('Xbox session created: name=%s activity published', session.name)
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
      joinability,
      gamemode,
      maxPlayers
    }
    debug('Xbox room ready: host=%s world=%s session=%s pmsgId=%s joinability=%s',
      hostName, worldName, session.name, this.pmsgId, joinability)
    return this.bound
  }

  async #onSignal (signal) {
    if (this.closed) return
    debug('host signal received: type=%s connectionId=%s from=%s', signal.type, String(signal.connectionId), signal.networkId)
    const transport = this.nethernet
    const respond = outgoing => {
      if (!this.signaling) return
      if (outgoing?.type === SignalType.ConnectResponse) {
        try {
          outgoing.data = applyAnswerIdentity(this.identity, outgoing.data, {
            domain: this.options.identityDomain ?? this.options.domain ?? 'nethernet-server',
            issuer: this.options.issuer
          })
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
            respond(new SignalStructure(SignalType.ConnectError, signal.connectionId, '37', signal.networkId))
            return
          }
          await transport.handleOffer(signal, respond, credentialList(this.signaling))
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
    const result = await verifyOfferPolicy(sdp, this.options.verifyOfferIdentity)
    if (!result.ok) debug('client offer identity rejected: %s', result.reason)
    return result.ok
  }

  #onMemberJoin (member) {
    const xuid = member?.constants?.system?.xuid
    if (!xuid) return
    const key = String(xuid)
    if (key === String(this.profile?.xuid)) return
    const nonce = randomBytes(8).toString('hex')
    this.nonces.set(key, nonce)
    debug('member joined xuid=%s; issuing nonce', xuid)
    this.#updateProperties(properties => {
      properties.custom ??= {}
      const count = this.#memberCount()
      properties.custom.MemberCount = count
      properties.custom.nonces = { ...(properties.custom.nonces || {}), [key]: nonce }
    }).then(() => debug('nonce published for xuid=%s', xuid))
  }

  #onMemberLeave (member) {
    const xuid = member?.constants?.system?.xuid
    if (!xuid) return
    const key = String(xuid)
    this.nonces.delete(key)
    debug('member left xuid=%s', xuid)
    this.#updateProperties(properties => {
      properties.custom ??= {}
      properties.custom.MemberCount = this.#memberCount()
      if (properties.custom.nonces) {
        const nonces = { ...properties.custom.nonces }
        delete nonces[key]
        properties.custom.nonces = nonces
      }
    })
  }

  #updateProperties (mutator) {
    if (this.closed || !this.session) return this.sync
    this.sync = this.sync.then(async () => {
      if (this.closed || !this.session) return
      const properties = JSON.parse(JSON.stringify(this.properties ?? this.session.current?.properties ?? {}))
      properties.custom ??= {}
      properties.system ??= {}
      mutator(properties)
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
    const config = joinabilityConfig(value)
    if (!this.world) this.world = {}
    this.world.joinability = config.key
    await this.#updateProperties(properties => {
      properties.system = {
        ...(properties.system || {}),
        joinRestriction: config.joinRestriction,
        readRestriction: config.readRestriction,
        closed: false
      }
      properties.custom = {
        ...(properties.custom || {}),
        Joinability: config.joinability,
        BroadcastSetting: config.broadcastSetting
      }
    })
    await this.session?.setActivity?.().catch(() => {})
    return config.key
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
    try { await Promise.resolve(this.signaling?.destroy?.()) } catch { /* ignore */ }
    this.closeNethernet('transport closed')
    const session = this.session
    this.session = null
    if (session) {
      try { await session.close() } catch { /* ignore */ }
    }
  }
}

function credentialList (signaling) {
  const list = signaling?.credentials
  return Array.isArray(list) && list.length > 0 ? list : undefined
}

module.exports = {
  XboxSignalingTransport,
  buildWorldProperties,
  normalizeJoinability,
  joinabilityConfig,
  pmidFromToken
}
