'use strict'
// Official room-discovery path (reverse-engineered and verified live).
//
// Key facts:
//  1. `getActivityHandles(xuid)` returns handles whose `sessionRef.name` is the usable
//     session name; reading it yields the real properties.custom.
//  2. The real SupportedConnections entry matches the field set found in the binary:
//       [{ ConnectionType, HostIpAddress: "", HostPort: 0, NetherNetId, PmsgId }]
//     HostIpAddress is always empty for NetherNet rooms — the address lives in the SDP.
//  3. A session name is all that is needed to join: worldAuthenticate runs joinSession +
//     setActivity, and only then does the server issue the session nonce.
//  4. Every handle is owned by a direct friend (`handle.ownerXuid`), but the session it
//     points at can be hosted by anyone — measured live: 55/55 handles owned by friends,
//     23/55 rooms hosted by strangers, 18/20 of those strangers were friends-of-friend.
//     So `custom.hostName` is frequently NOT one of your friends; never assume it is.

const { extractConnections } = require('./session')
const debug = require('debug')('nethernet-client:discover')
const { Versions } = require('bedrock-protocol/src/options')

/**
 * Whether a handle is hopeless: the session is closed or already full.
 *
 * Handles arrive with `relatedInfo` (via `include=relatedInfo`), so dead candidates can be
 * dropped before any GET is issued — that is what makes discovery fast.
 *
 * Only skips when *certain*: missing information always counts as alive.
 */
function handleLooksDead (handle, custom = handle?.customProperties) {
  const ri = handle?.relatedInfo
  if (ri && typeof ri === 'object' && ri.closed === true) return true
  // Prefer the real capacity from custom (relatedInfo.maxMembersCount is a template value).
  const src = (custom && typeof custom === 'object') ? custom : (ri ?? {})
  const max = Number(src.MaxMemberCount ?? src.maxMembersCount)
  const cur = Number(src.MemberCount ?? src.membersCount)
  if (Number.isFinite(max) && max > 0 && Number.isFinite(cur) && cur >= max) return true
  return false
}

/**
 * Find a session we can actually join, scanning the account's activity handles.
 *
 * Speed relative to serial getSession calls:
 *   1. drop obviously dead handles using their own `relatedInfo` (zero HTTP);
 *   2. probe the rest in concurrent batches (6 by default) and stop at the first hit,
 *      which keeps handle order as priority.
 *
 * When the handle carries `customProperties` (observed on 60/60) no GET is needed at all.
 *
 * @param {object} xbox XboxClient
 * @param {object} [opts]
 * @param {string} [opts.version] bedrock version key, e.g. '1.26.60'
 * @param {string} [opts.hostName] restrict to this host gamertag (case-insensitive)
 * @param {number} [opts.maxProbe=40] max getSession calls
 * @param {number} [opts.concurrency=6] probes per batch
 * @param {boolean} [opts.prefilter=true] drop dead handles via relatedInfo first
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<object|null>}
 *   { sessionName, connections:{networkId,pmsgId,...}, joinability, hostName, version, protocol }
 */
async function findJoinableSession (xbox, opts = {}) {
  const {
    maxProbe = 40,
    concurrency = 6,
    prefilter = true,
    signal
  } = opts

  const profile = await xbox.getProfile('me', { signal })
  const handles = await xbox.getActivityHandles(profile.xuid, { signal })

  // ---- step 1: deduplicate and decide with zero HTTP ----------------------
  //
  // `include=customProperties` puts the whole properties.custom on the handle itself
  // (hostName, Joinability, protocol, capacity, SupportedConnections — seen on 60/60),
  // so a matching handle never needs a GET.
  const seen = new Set()
  const candidates = [] // only handles lacking customProperties end up here
  let skippedDup = 0
  let skippedDead = 0
  let fromHandle = 0
  const ctx = context(opts)

  for (const handle of handles) {
    const sessionName = handle.sessionRef?.name
    if (!sessionName || seen.has(sessionName)) { skippedDup++; continue }
    seen.add(sessionName)

    // The prefilter must cover both branches, otherwise a handle without
    // customProperties would still pay for a useless GET.
    if (prefilter && handleLooksDead(handle)) { skippedDead++; continue }

    const custom = handle.customProperties
    if (custom && typeof custom === 'object' && Object.keys(custom).length > 0) {
      fromHandle++
      const hit = evaluate(sessionName, custom, ctx)
      if (hit) {
        hit.source = 'handle'
        debug('hit from handle customProperties, 0 GET')
        return hit
      }
      continue // the handle's own custom is everything; no usable room means no GET
    }

    if (candidates.length >= maxProbe) break
    candidates.push({ sessionName, handle })
  }
  debug('handles=%d fromHandle=%d needGet=%d (dup=%d dead=%d) concurrency=%d',
    handles.length, fromHandle, candidates.length, skippedDup, skippedDead, concurrency)

  // ---- step 2: probe handles lacking customProperties, in concurrent batches ----
  const probe = async ({ sessionName }) => {
    let doc = null
    try {
      doc = await xbox.getSession(sessionName, { signal, timeout: 15000 })
    } catch {
      return null // expired / no permission / 429 — all treated as unusable
    }
    const hit = evaluate(sessionName, doc?.properties?.custom, ctx)
    if (hit) hit.source = 'getSession'
    return hit
  }

  const batch = Math.max(1, Math.min(concurrency, candidates.length || 1))
  for (let offset = 0; offset < candidates.length; offset += batch) {
    if (signal?.aborted) return null
    const slice = candidates.slice(offset, offset + batch)
    const hits = await Promise.all(slice.map(probe))
    // Preserve handle order as priority
    for (const hit of hits) if (hit) return hit
  }
  return null
}

/**
 * Decide + normalise. `custom` is either `doc.properties.custom` from `getSession()` or
 * the handle's own `customProperties`, which lets discovery run with zero GETs.
 */
function evaluate (sessionName, custom, { wantHost, wantProtocol }) {
  if (!custom || typeof custom !== 'object') return null
  if (wantHost && String(custom.hostName ?? '').toLowerCase() !== wantHost) return null

  const connections = extractConnections(custom.SupportedConnections)
  // Need both NetherNetId and PmsgId to be addressable.
  if (!connections?.networkId || !connections.pmsgId) return null
  // invite_only is readable but not joinable.
  if (custom.Joinability === 'invite_only') return null
  // Optional: only accept a matching protocol.
  if (wantProtocol != null && custom.protocol != null && Number(custom.protocol) !== wantProtocol) return null

  return {
    sessionName,
    connections,
    joinability: custom.Joinability ?? null,
    hostName: custom.hostName ?? null,
    ownerId: custom.ownerId ?? null,
    worldName: custom.worldName ?? null,
    version: custom.version ?? null,
    // The world's self-reported version may be newer than mcdata; protocol is authoritative.
    versionKey: protocolToVersionKey(custom.protocol),
    protocol: custom.protocol ?? null,
    memberCount: custom.MemberCount ?? null,
    maxMemberCount: custom.MaxMemberCount ?? null,
    observedAt: new Date().toISOString()
  }
}

/** Protocol number -> bedrock version key, or null when this build does not know it. */
function protocolToVersionKey (protocol) {
  const n = Number(protocol)
  if (!Number.isInteger(n) || n <= 0) return null
  return Object.keys(Versions).find(k => Versions[k] === n) ?? null
}

/**
 * Protocol number of a version option, accepting both spellings the package allows
 * (`1.26.70` and `26.70`). An unknown one yields null, which means "do not filter".
 */
function protocolOfVersion (version) {
  if (!version) return null
  return Versions[version] ?? Versions[`1.${version}`] ?? null
}

/** Build the evaluate() context from the public option names. */
function context (opts = {}) {
  return {
    wantHost: opts.hostName ? String(opts.hostName).toLowerCase() : null,
    wantProtocol: protocolOfVersion(opts.version)
  }
}

/**
 * Pick a room out of activity handles that were already fetched — zero HTTP.
 *
 * This is what `createClient({ host })` uses: worldAuthenticate already downloaded the
 * handles for you, so no extra getSession round trips are needed.
 *
 * @param {Array<object>} handles activity handles from getActivityHandles()
 * @param {{ hostName?: string, version?: string }} [opts]
 * @returns {object|null}
 */
function pickHandle (handles, opts = {}) {
  const ctx = context(opts)
  const seen = new Set()
  for (const handle of handles ?? []) {
    const sessionName = handle?.sessionRef?.name
    if (!sessionName || seen.has(sessionName)) continue
    seen.add(sessionName)
    if (handleLooksDead(handle)) continue
    const hit = evaluate(sessionName, handle.customProperties, ctx)
    if (hit) {
      hit.source = 'handle'
      return hit
    }
  }
  return null
}

/**
 * Why a host's handles were rejected — for the error a person reads when `$tp` cannot find the
 * room. Each entry is one session with its reasons, deduplicated by session name.
 *
 * @param {Array<object>} handles activity handles from getActivityHandles()
 * @param {{ hostName?: string, version?: string }} [opts]
 * @returns {string[]}
 */
function describeNoRoom (handles, opts = {}) {
  const ctx = context(opts)
  const seen = new Set()
  const out = []
  for (const handle of handles ?? []) {
    const custom = handle?.customProperties
    if (!custom || typeof custom !== 'object') continue
    if (ctx.wantHost && String(custom.hostName ?? '').toLowerCase() !== ctx.wantHost) continue
    const sessionName = handle.sessionRef?.name
    if (!sessionName || seen.has(sessionName)) continue
    seen.add(sessionName)
    const reasons = []
    if (handle.relatedInfo?.closed === true) reasons.push('closed')
    if (custom.Joinability === 'invite_only') reasons.push('invite only')
    if (handleLooksDead(handle, custom)) {
      reasons.push(`full (${custom.MemberCount ?? '?'}/${custom.MaxMemberCount ?? '?'})`)
    }
    const connections = extractConnections(custom.SupportedConnections)
    if (!connections?.networkId || !connections.pmsgId) reasons.push('no usable connection info')
    if (ctx.wantProtocol != null && custom.protocol != null && Number(custom.protocol) !== ctx.wantProtocol) {
      reasons.push(`protocol ${custom.protocol}, this bot speaks ${ctx.wantProtocol} (${opts.version})`)
    }
    out.push(reasons.length > 0 ? reasons.join(', ') : 'rejected')
  }
  return out
}

/**
 * List every room the signed-in account can see, with its connection info.
 *
 * Closed and `invite_only` sessions are dropped; full ones are kept (the capacity is in
 * the result), so the caller can decide.
 *
 * @param {object} xbox XboxClient
 * @param {{ hostName?: string, version?: string, maxProbe?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<object[]>}
 */
async function listRooms (xbox, opts = {}) {
  const { hostName = null, version = null, maxProbe = 200, signal } = opts
  const profile = await xbox.getProfile('me', { signal })
  const handles = await xbox.getActivityHandles(profile.xuid, { signal })
  const ctx = context({ hostName, version })

  const seen = new Set()
  const rooms = []
  for (const handle of handles) {
    if (rooms.length >= maxProbe) break
    const sessionName = handle?.sessionRef?.name
    if (!sessionName || seen.has(sessionName)) continue
    seen.add(sessionName)
    if (handle.relatedInfo?.closed === true) continue
    const hit = evaluate(sessionName, handle.customProperties, ctx)
    if (hit) {
      hit.source = 'handle'
      rooms.push(hit)
    }
  }
  return rooms
}

module.exports = {
  findJoinableSession,
  pickHandle,
  describeNoRoom,
  listRooms,
  handleLooksDead,
  protocolToVersionKey
}
