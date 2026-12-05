'use strict'
// Xbox Live session -> NetherNet connection info.
//
// Evidence from the binary (see re/REVERSE-ENGINEERING.md §1): the complete field set of a
// SupportedConnections element sits at xref 0xc68a804-0xc68a8fc, identical in the write and
// read blocks:
//
//     ConnectionType, HostIpAddress, HostPort, RakNetGUID, NetherNetId, PmsgId
//
// Upstream's createWorldProperties writes only three of the first four plus NetherNetId,
// and worldAuthenticate reads only NetherNetId — RakNetGUID and PmsgId are dropped.
//
// PmsgId = PlayerMessaging::NetworkID, confirmed live (RE §10.3): the toPlayerId parameter
// of Signaling_SendClientMessage_v1_0 is a System.Guid — a NetherNetId (u64) is rejected
// with -32602 while a PmsgId is accepted, and the inbound From is a PmsgId too.
// So this module is not just diagnostics: PmsgId is required for addressing.

const debug = require('debug')('nethernet-client:room')
const { XboxClient } = require('prismarine-xbox-services')
const { createAuthflow } = require('../auth')
const { title } = require('bedrock-protocol/src/client/xboxSession')

// Exact field names from the binary plus known case variants (hosts disagree on casing).
const FIELDS = {
  connectionType: ['ConnectionType'],
  hostIpAddress: ['HostIpAddress'],
  hostPort: ['HostPort'],
  rakNetGuid: ['RakNetGUID', 'RakNetGuid', 'rakNetGUID'],
  networkId: ['NetherNetId', 'netherNetId'],
  pmsgId: ['PmsgId', 'pmsgId', 'PmsgID']
}

function pick (entry, names) {
  for (const name of names) {
    // Only null/undefined counts as missing: upstream writes HostIpAddress: '' and that
    // empty string itself carries meaning (a NetherNet connection has no IP address).
    if (entry?.[name] != null) return entry[name]
  }
  return null
}

/**
 * Pick the NetherNet connection out of SupportedConnections and fill in the fields.
 *
 * NetherNet connections are identified by the presence of NetherNetId rather than by
 * ConnectionType, which is unstable across versions (a live 1.26.51 host advertises 7,
 * older code assumed 3).
 *
 * @param {Array<object>} supportedConnections
 * @returns {{ connectionType, hostIpAddress, hostPort, rakNetGuid, networkId, pmsgId }|null}
 *   networkId — inner params.netherNetId / the room NetherNetId
 *   pmsgId    — toPlayerId for JSON-RPC signalling (System.Guid, required)
 */
function extractConnections (supportedConnections) {
  if (!Array.isArray(supportedConnections)) return null
  const entry = supportedConnections.find(e => pick(e, FIELDS.networkId) != null)
  if (!entry) return null
  return {
    connectionType: pick(entry, FIELDS.connectionType),
    hostIpAddress: pick(entry, FIELDS.hostIpAddress),
    hostPort: pick(entry, FIELDS.hostPort),
    rakNetGuid: pick(entry, FIELDS.rakNetGuid),
    networkId: pick(entry, FIELDS.networkId),
    pmsgId: pick(entry, FIELDS.pmsgId)
  }
}

/**
 * Read the connection info off a client that already ran worldAuthenticate and attach it
 * to client.nethernet.
 *
 * Upstream stores the Xbox session in `client.nethernet.session`, so we reuse it instead
 * of parsing the session a second time.
 *
 * @returns {object|null} null when no session is available
 */
function captureConnections (client) {
  const supported = client?.nethernet?.session?.current?.properties?.custom?.SupportedConnections
  const extracted = extractConnections(supported)
  if (!extracted) {
    debug('no NetherNet entry in SupportedConnections (host may be a non-official server)')
    return null
  }
  client.nethernet.connections = extracted
  // Upstream only reads networkId; add the other two for diagnostics and wiring.
  if (extracted.pmsgId != null) debug('pmsgId=%s rakNetGuid=%s', extracted.pmsgId, extracted.rakNetGuid)
  return extracted
}

module.exports = {
  extractConnections,
  captureConnections,
  getMyXuid,
  pickSessionXuid,
  captureSessionNonce
}

// --------------------------------------------------------- session nonce
//
// Reverse-engineering findings:
//  * joinSession makes the Xbox session directory issue a nonce for our xuid:
//      custom.nonces = { "<xuid>": "<16 hex>" }
//  * logging in without it is rejected with reason=136 `nonce_missing`
//    (family: 137 nonce_not_found / 138 nonce_expired / 139 nonce_not_valid)
//  * `Nonce` appears in two client-data payload field clusters in the binary, so it lives
//    in `tokens.client` (the client-data JWT), not in the login identity envelope.
//
// Injection point: bedrock-protocol merges `options.skinData` into the client-data payload
// (src/handshake/login.js:94), so no upstream patch is required.

/**
 * Read the signed-in account's xuid (session nonces are indexed by xuid).
 * @param {object} config client options (must carry an authflow)
 */
async function getMyXuid (config) {
  config.authflow ??= createAuthflow(config)
  const xbox = new XboxClient(config.authflow, title)
  const profile = await xbox.getProfile('me')
  return String(profile.xuid)
}

/**
 * Our own xuid straight from the session member snapshot — saves a getProfile round trip.
 * After worldAuthenticate, `session.current.members.me.constants.system.xuid` is us.
 * @returns {string|null}
 */
function pickSessionXuid (session) {
  const v = session?.current?.members?.me?.constants?.system?.xuid
  return v != null ? String(v) : null
}

/**
 * Read the session-issued nonce for our xuid and store it as client-data `Nonce`.
 *
 * Why polling is needed: `worldAuthenticate` reads `session.current`, which is the
 * `joinSession()` response snapshot, while `properties.custom.nonces` is a session-level
 * property the server writes *after* our `setActivity()`. A substantial share of snapshots
 * therefore lack our xuid, and the login is then rejected with reason=136 nonce_missing.
 *
 * Order: inspect the snapshot (free) -> race an explicit `session.get()` against the RTA
 * `changed` event -> repeat until `timeoutMs`.
 *
 * @param {object} client      NetherNetClient
 * @param {object} config      client options (`config.skinData.Nonce` is written)
 * @param {string} xuid        our xuid
 * @param {object} [opts]      `{ timeoutMs = 10000, intervalMs = 1000 }`
 * @returns {Promise<string|null>} the nonce, or null
 */
async function captureSessionNonce (client, config, xuid, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? config.sessionNonceTimeoutMs ?? 10000
  const intervalMs = opts.intervalMs ?? 1000
  const session = client.nethernet?.session
  if (xuid == null) {
    debug('no xuid available; cannot look up a session nonce')
    return null
  }
  if (!session) {
    debug('no Xbox session attached; cannot look up a session nonce')
    return null
  }

  const noncesOf = doc => (doc && typeof doc === 'object') ? doc.properties?.custom?.nonces : null
  const nonceOf = doc => {
    const nonces = noncesOf(doc)
    if (!nonces || typeof nonces !== 'object') return null
    return nonces[xuid] ?? nonces[String(xuid)] ?? null
  }
  const issuedKeys = doc => Object.keys(noncesOf(doc) ?? {}).join(',') || '(none)'

  const apply = nonce => {
    // Only write when no explicit Nonce is present, so caller values survive.
    if (config.skinData?.Nonce == null) {
      config.skinData = { ...(config.skinData ?? {}), Nonce: nonce }
    }
    client.nethernet.sessionNonce = nonce
    debug('session nonce for %s = %s -> client-data.Nonce', xuid, nonce)
    return nonce
  }

  // 1) joinSession snapshot — usually enough, zero cost
  let nonce = nonceOf(session.current)
  if (nonce) return apply(nonce)
  debug('nonce absent from joinSession snapshot (issued keys: %s); polling for it', issuedKeys(session.current))

  // 2) race one explicit GET against one RTA push; loop if neither yields a nonce
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const raced = await new Promise(resolve => {
      let settled = false
      let timer = null
      const done = value => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        session.off('changed', onChanged)
        resolve(value)
      }
      const onChanged = doc => { const n = nonceOf(doc); if (n) done(n) }
      timer = setTimeout(() => done(null), intervalMs)
      session.on('changed', onChanged)
      // get() hits the API directly; it rejects while the session is not open — ignore, the loop times out
      Promise.resolve()
        .then(() => session.get({ timeout: intervalMs }))
        .then(doc => { const n = nonceOf(doc); if (n) done(n) })
        .catch(() => {})
    })
    if (raced) return apply(raced)
    // The RTA may also have updated _current without reaching this branch
    nonce = nonceOf(session.current)
    if (nonce) return apply(nonce)
  }

  debug('no session nonce for %s after %dms (last issued keys: %s) — expect reason=136 nonce_missing',
    xuid, timeoutMs, issuedKeys(session.current))
  return null
}
