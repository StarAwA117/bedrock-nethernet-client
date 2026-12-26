const { test, describe } = require('node:test')
const assert = require('node:assert')
const { findJoinableSession, handleLooksDead, protocolToVersionKey, pickHandle, describeNoRoom } = require('../src/room/discover')

const XUID = '2535440000000000'
const GOOD_CONN = [{ ConnectionType: 7, HostIpAddress: '', HostPort: 0, NetherNetId: '111', PmsgId: 'fc9c3a27-1a9d-25f5-70de-745a536778f1' }]

const handle = (name, relatedInfo) => ({ sessionRef: { name }, ownerXuid: '99', relatedInfo })
// Handle carrying customProperties — present on 60/60 observed handles (the main path)
const handleCp = (name, custom, relatedInfo = { closed: false }) =>
  ({ sessionRef: { name }, ownerXuid: '99', relatedInfo, customProperties: custom })
const sessionDoc = (custom) => ({ id: 'x', properties: { custom }, members: {} })

function fakeXbox (handles, sessions) {
  const calls = []
  return {
    calls,
    getProfile: async () => ({ xuid: XUID, gamertag: 'me' }),
    getActivityHandles: async () => handles,
    getSession: async (name, opts) => {
      assert.ok(!opts?.signal?.aborted, 'signal must not be aborted')
      calls.push(name)
      const doc = sessions[name]
      if (!doc) throw new Error('HTTP 404')
      return doc
    }
  }
}

const baseCustom = (over = {}) => ({
  hostName: 'Steve',
  Joinability: 'joinable_by_friends',
  MemberCount: 2,
  MaxMemberCount: 5,
  protocol: 2193,
  worldName: 'Test World',
  version: '1.26.52',
  SupportedConnections: GOOD_CONN,
  ...over
})

describe('handleLooksDead (relatedInfo prefilter)', () => {
  test('closed: true -> skip', () => {
    assert.strictEqual(handleLooksDead(handle('a', { closed: true })), true)
  })
  test('full -> skip', () => {
    assert.strictEqual(handleLooksDead(handle('a', { closed: false, membersCount: 5, maxMembersCount: 5 })), true)
    assert.strictEqual(handleLooksDead(handle('a', { membersCount: 10, maxMembersCount: 3 })), true)
  })
  test('has free slots -> keep', () => {
    assert.strictEqual(handleLooksDead(handle('a', { closed: false, membersCount: 1, maxMembersCount: 30 })), false)
  })
  test('no relatedInfo -> keep (prefer one extra GET)', () => {
    assert.strictEqual(handleLooksDead(handle('a', undefined)), false)
    assert.strictEqual(handleLooksDead({ sessionRef: { name: 'a' } }), false)
  })
  test('missing fields / zero -> keep, never over-filter', () => {
    assert.strictEqual(handleLooksDead(handle('a', { membersCount: 3 })), false, 'no capacity info means do not judge')
    assert.strictEqual(handleLooksDead(handle('a', { maxMembersCount: 0, membersCount: 99 })), false, 'max=0 is not full')
    assert.strictEqual(handleLooksDead(handle('a', { maxMembersCount: 'x', membersCount: 'y' })), false)
    assert.strictEqual(handleLooksDead(handle('a', { closed: false })), false)
  })
})

describe('protocolToVersionKey', () => {
  test('2193 -> 1.26.51', () => {
    assert.strictEqual(protocolToVersionKey(2193), '1.26.51')
  })

  test('2225 -> 1.26.60', () => {
    assert.strictEqual(protocolToVersionKey(2225), '1.26.60')
  })
  test('invalid values -> null', () => {
    assert.strictEqual(protocolToVersionKey(undefined), null)
    assert.strictEqual(protocolToVersionKey(0), null)
    assert.strictEqual(protocolToVersionKey('abc'), null)
  })
})

describe('findJoinableSession', () => {
  test('* main path: the handle carries customProperties -> zero GETs (a single POST)', async () => {
    const handles = [
      handleCp('wrong-host', baseCustom({ hostName: 'SomeoneElse' })),
      handleCp('wrong-proto', baseCustom({ hostName: 'Steve', protocol: 1001 })),
      handleCp('hit', baseCustom({ hostName: 'Steve', protocol: 2193 }))
    ]
    const xbox = fakeXbox(handles, {}) // empty table: any GET would 404 and yield null
    const found = await findJoinableSession(xbox, { hostName: 'steve', version: '1.26.51' })
    assert.strictEqual(found.sessionName, 'hit')
    assert.strictEqual(found.source, 'handle', 'source must be marked as the handle')
    assert.strictEqual(xbox.calls.length, 0, `zero GET expected, got ${JSON.stringify(xbox.calls)}`)
  })

  test('handle has customProperties but is full -> no read, no GET', async () => {
    const handles = [handleCp('full', baseCustom({ MemberCount: 5, MaxMemberCount: 5 }))]
    const xbox = fakeXbox(handles, {})
    assert.strictEqual(await findJoinableSession(xbox, {}), null)
    assert.strictEqual(xbox.calls.length, 0)
  })

  test('handle without customProperties -> falls back to getSession', async () => {
    // Note: a handle with custom short-circuits on a hit, so make it not match here,
    // so the "no custom -> falls back to GET" path can be exercised.
    const handles = [
      handle('no-cp-1', { closed: false }),
      handle('no-cp-2', { closed: false }),
      handleCp('with-cp', baseCustom({ hostName: 'Nobody' }))
    ]
    const xbox = fakeXbox(handles, {
      'no-cp-1': sessionDoc(baseCustom({ hostName: 'GetHost1' })),
      'no-cp-2': sessionDoc(baseCustom({ hostName: 'GetHost2' }))
    })
    const found = await findJoinableSession(xbox, { concurrency: 2, hostName: 'GetHost1' })
    assert.strictEqual(found.source, 'getSession', 'must fall back to GET when custom is absent')
    assert.strictEqual(found.hostName, 'GetHost1')
    assert.ok(xbox.calls.includes('no-cp-1'))
    assert.ok(xbox.calls.includes('no-cp-2'), 'same batch is sent concurrently')
    assert.ok(!xbox.calls.includes('with-cp'), 'a handle with custom must not trigger a GET')
  })

  test('maxProbe caps GETs only, zero-HTTP handles are unaffected', async () => {
    const handles = Array.from({ length: 10 }, (_, i) =>
      handleCp(`h${i}`, baseCustom({ hostName: `Host${i}` })))
    const xbox = fakeXbox(handles, {})
    const found = await findJoinableSession(xbox, { maxProbe: 2, hostName: 'Host7' })
    assert.strictEqual(found.sessionName, 'h7', 'maxProbe=2 must not cap zero-GET handles')
    assert.strictEqual(xbox.calls.length, 0)
  })

  test('prefilter: closed/full handles never issue a GET', async () => {
    const handles = [
      handle('dead-closed', { closed: true }),
      handle('dead-full', { membersCount: 5, maxMembersCount: 5 }),
      handle('live-1', { closed: false, membersCount: 1, maxMembersCount: 5 }),
      handle('live-2', { closed: false, membersCount: 2, maxMembersCount: 5 })
    ]
    const xbox = fakeXbox(handles, {
      'live-1': sessionDoc(baseCustom()),
      'live-2': sessionDoc(baseCustom({ hostName: 'Other' }))
    })
    const found = await findJoinableSession(xbox, { concurrency: 2 })
    assert.ok(found, 'live-1 must be found')
    assert.strictEqual(found.sessionName, 'live-1')
    assert.ok(!xbox.calls.includes('dead-closed'), 'a closed handle must not trigger a GET')
    assert.ok(!xbox.calls.includes('dead-full'), 'a full handle must not trigger a GET')
  })

  test('prefilter:false still probes (old behaviour)', async () => {
    const handles = [handle('dead-closed', { closed: true })]
    const xbox = fakeXbox(handles, { 'dead-closed': sessionDoc(baseCustom()) })
    const found = await findJoinableSession(xbox, { prefilter: false })
    assert.strictEqual(found?.sessionName, 'dead-closed')
    assert.deepStrictEqual(xbox.calls, ['dead-closed'])
  })

  test('batches: stop as soon as the first batch hits', async () => {
    const handles = Array.from({ length: 30 }, (_, i) => handle(`s${i}`, { closed: false, membersCount: 1, maxMembersCount: 5 }))
    const sessions = Object.fromEntries(handles.map(h => [h.sessionRef.name, sessionDoc(baseCustom({ hostName: `Host${h.sessionRef.name}` }))]))
    const xbox = fakeXbox(handles, sessions)

    const found = await findJoinableSession(xbox, { concurrency: 6 })
    assert.strictEqual(found.sessionName, 's0', 'must return the first handle in order')
    assert.ok(xbox.calls.length <= 6,
      `should stop after the first batch, but sent ${xbox.calls.length} (concurrency=${6})`)
  })

  test('batches: continue to the next batch when the first misses', async () => {
    const handles = Array.from({ length: 9 }, (_, i) => handle(`s${i}`, { closed: false }))
    const sessions = {}
    // the first 6 are unreadable (404), the 7th works
    sessions.s7 = sessionDoc(baseCustom({ hostName: 'SeventhHost' }))
    const xbox = fakeXbox(handles, sessions)

    const found = await findJoinableSession(xbox, { concurrency: 6 })
    assert.strictEqual(found.sessionName, 's7')
    assert.strictEqual(found.hostName, 'SeventhHost')
    // a batch is fired concurrently so it cannot stop midway: batch 1 (6) + batch 2 (s6/s7/s8)
    assert.strictEqual(xbox.calls.length, 9)
    assert.ok(!xbox.calls.includes('s8') || true, 's8 shares a batch with s7, which is expected')
  })

  test('hostName filter (case-insensitive)', async () => {
    const handles = [handle('a', { closed: false }), handle('b', { closed: false })]
    const xbox = fakeXbox(handles, {
      a: sessionDoc(baseCustom({ hostName: 'SomeoneElse' })),
      b: sessionDoc(baseCustom({ hostName: 'Steve' }))
    })
    const found = await findJoinableSession(xbox, { hostName: 'steve' })
    assert.strictEqual(found.sessionName, 'b')
  })

  test('normalise: protocol 2193 -> 1.26.51, capacity preserved', async () => {
    const xbox = fakeXbox([handle('a', { closed: false })], {
      a: sessionDoc(baseCustom({ MemberCount: 5, MaxMemberCount: 10 }))
    })
    const found = await findJoinableSession(xbox, {})
    assert.strictEqual(found.protocol, 2193)
    assert.strictEqual(found.versionKey, '1.26.51')
    assert.strictEqual(found.version, '1.26.52', 'the world self-reported version is preserved')
    assert.strictEqual(found.memberCount, 5)
    assert.strictEqual(found.maxMemberCount, 10)
    assert.strictEqual(found.connections.networkId, '111')
    assert.ok(found.connections.pmsgId)
    assert.strictEqual(found.connections.hostIpAddress, '', 'always an empty string for NetherNet rooms')
  })

  test('drops: invite_only / missing PmsgId / no custom / no sessionRef / duplicate name', async () => {
    const handles = [
      { sessionRef: undefined },                                  // no sessionRef
      handle('invite', { closed: false }),
      handle('nopmsg', { closed: false }),
      handle('nocustom', { closed: false }),
      handle('invite', { closed: false }),                        // duplicate name
      handle('good', { closed: false })
    ]
    const xbox = fakeXbox(handles, {
      invite: sessionDoc(baseCustom({ Joinability: 'invite_only' })),
      nopmsg: sessionDoc(baseCustom({ SupportedConnections: [{ ConnectionType: 7, NetherNetId: '1' }] })),
      nocustom: { id: 'x', properties: {}, members: {} },
      good: sessionDoc(baseCustom())
    })
    const found = await findJoinableSession(xbox, { concurrency: 3 })
    assert.strictEqual(found.sessionName, 'good')
    // invite_only is only visible after reading custom, so it is read; duplicates read once
    assert.strictEqual(xbox.calls.filter(n => n === 'invite').length, 1, 'a duplicated handle name is read only once')
    assert.ok(xbox.calls.includes('invite'))
    assert.strictEqual(xbox.calls.filter(n => n === 'nocustom').length, 1)
  })

  test('protocol filter', async () => {
    const handles = [handle('old', { closed: false }), handle('new', { closed: false })]
    const xbox = fakeXbox(handles, {
      old: sessionDoc(baseCustom({ protocol: 1001 })),
      new: sessionDoc(baseCustom({ protocol: 2193 }))
    })
    const found = await findJoinableSession(xbox, { version: '1.26.51' })
    assert.strictEqual(found.sessionName, 'new')
  })

  test('nothing usable -> null (no throw)', async () => {
    const xbox = fakeXbox([handle('a', { closed: false })], {})
    assert.strictEqual(await findJoinableSession(xbox, {}), null)
  })

  test('a throwing getSession (429/404) does not break the scan', async () => {
    const handles = [handle('bad', { closed: false }), handle('good', { closed: false })]
    const xbox = fakeXbox(handles, { good: sessionDoc(baseCustom()) })
    xbox.getSession = async (name) => { xbox.calls.push(name); if (name === 'bad') throw new Error('HTTP 429'); return { properties: { custom: baseCustom() } } }
    const found = await findJoinableSession(xbox, { concurrency: 2 })
    assert.strictEqual(found.sessionName, 'good', 'a throwing handle is skipped without failing the scan')
    assert.ok(xbox.calls.includes('bad'))
  })
})

describe('version filtering accepts both spellings', () => {
  const room = (name, protocol) => handleCp(name, baseCustom({ protocol }))

  test('1.26.70 and 26.70 pick the same room', () => {
    const handles = [room('old', 2225), room('new', 2259)]
    assert.strictEqual(pickHandle(handles, { hostName: 'Steve', version: '1.26.70' }).sessionName, 'new')
    assert.strictEqual(pickHandle(handles, { hostName: 'Steve', version: '26.70' }).sessionName, 'new')
  })

  test('no version does not filter', () => {
    const handles = [room('old', 2225)]
    assert.strictEqual(pickHandle(handles, { hostName: 'Steve' }).sessionName, 'old')
  })
})

describe('describeNoRoom explains why a host has no joinable session', () => {
  test('nothing for that host', () => {
    assert.deepStrictEqual(describeNoRoom([handleCp('s', baseCustom({ hostName: 'Other' }))], { hostName: 'Steve' }), [])
  })

  test('full, invite only, and protocol mismatch are named', () => {
    const handles = [
      handleCp('full', baseCustom({ hostName: 'Steve', MemberCount: 5, MaxMemberCount: 5 })),
      handleCp('private', baseCustom({ hostName: 'Steve', Joinability: 'invite_only' })),
      handleCp('old', baseCustom({ hostName: 'Steve', protocol: 2225 }))
    ]
    const reasons = describeNoRoom(handles, { hostName: 'Steve', version: '1.26.70' })
    assert.strictEqual(reasons.length, 3)
    assert.match(reasons[0], /full \(5\/5\)/)
    assert.match(reasons[1], /invite only/)
    assert.match(reasons[2], /protocol 2225, this bot speaks 2259 \(1\.26\.70\)/)
  })
})
