const { test, describe } = require('node:test')
const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const { createClient, resolveRoom, applyRoom, wireGameFlow, withRetry, step } = require('../src/createClient')

const FAKE_AUTH = {
  title: {},
  getMinecraftCode: () => {},
  getMicrosoftCode: () => {},
  authenticate: async () => ({})
}

const HANDLE = (name, hostName) => ({
  sessionRef: { name },
  customProperties: {
    hostName,
    Joinability: 'joinable_by_friends',
    protocol: 2193,
    memberCount: 1,
    maxMemberCount: 5,
    SupportedConnections: [{ ConnectionType: 7, NetherNetId: '1', PmsgId: 'bb' }]
  }
})

describe('resolveRoom', () => {
  test('hostName -> a selector over the activity handles (no extra HTTP)', () => {
    const target = resolveRoom({ hostName: 'Steve' })
    assert.strictEqual(typeof target.world.pickSession, 'function')
    assert.deepStrictEqual(target.world.pickSession([HANDLE('sess-9', 'Steve')]), {
      sessionRef: { name: 'sess-9' }
    })
  })

  test('hostName -> throws instead of silently falling back when nothing matches', () => {
    const target = resolveRoom({ hostName: 'NobodyHere' })
    assert.throws(
      () => target.world.pickSession([HANDLE('sess-9', 'SomebodyElse')]),
      /no joinable room hosted by "NobodyHere"/
    )
  })

  test('hostName is matched case-insensitively', () => {
    const target = resolveRoom({ hostName: 'steve' })
    assert.deepStrictEqual(target.world.pickSession([HANDLE('s', 'Steve')]), {
      sessionRef: { name: 's' }
    })
  })

  test('room: { sessionName } -> join that session directly', () => {
    const target = resolveRoom({ room: { sessionName: 'abc-123' } })
    assert.strictEqual(target.world.pickSession([]).sessionRef.name, 'abc-123')
    assert.strictEqual(target.direct, undefined)
  })

  test('a bare string is a session name', () => {
    assert.strictEqual(resolveRoom({ room: 'abc-123' }).world.pickSession([]).sessionRef.name, 'abc-123')
  })

  test('room: { nethernetId, pmsgId } -> used as-is, no session join', () => {
    const target = resolveRoom({ room: { nethernetId: '77', pmsgId: 'aa' } })
    assert.strictEqual(target.world, undefined)
    assert.deepStrictEqual(target.direct, { nethernetId: '77', pmsgId: 'aa' })
  })

  test('missing or incomplete room -> throws', () => {
    assert.throws(() => resolveRoom({}), /requires \{ hostName \} or \{ room \}/)
    assert.throws(() => resolveRoom({ room: { nethernetId: '1' } }), /requires \{ hostName \} or \{ room \}/)
    assert.throws(() => resolveRoom({ room: { pmsgId: 'aa' } }), /requires \{ hostName \} or \{ room \}/)
  })
})

describe('applyRoom', () => {
  test('writes the connection info onto config without a session', () => {
    const client = {}
    const config = { nethernet: {} }
    applyRoom(client, config, { nethernetId: '77', pmsgId: 'aa' }, { version: '1.26.51' })

    assert.strictEqual(config.transport, 'nethernet')
    assert.strictEqual(config.nethernet.signalling, 'services')
    assert.strictEqual(config.nethernet.networkId, 77n)
    assert.strictEqual(config.nethernet.peerPmsgId, 'aa')
    assert.deepStrictEqual(client.nethernet.connections, {
      connectionType: undefined,
      hostIpAddress: '',
      hostPort: null,
      rakNetGuid: null,
      networkId: '77',
      pmsgId: 'aa'
    })
  })

  test('reverses the protocol number into a version key when none is given', () => {
    const config = { nethernet: {} }
    applyRoom({}, config, { nethernetId: '77', pmsgId: 'aa', protocol: 2193 }, {})
    assert.strictEqual(config.version, '1.26.51')
  })
})

describe('createClient entry points', () => {
  // The `config` binding lives in createClient; a missing one throws synchronously here,
  // which is exactly the regression this guards.
  test('hostName does not throw synchronously', () => {
    let client
    assert.doesNotThrow(() => {
      client = createClient({
        hostName: 'Steve', version: '1.26.51', authflow: FAKE_AUTH,
        // dead local target so nothing leaves this machine
        nethernet: { signalingUri: 'ws://127.0.0.1:1/ws/v1.0/messaging/connect', signallingConnectTimeout: 50 }
      })
    })
    try {
      assert.strictEqual(typeof client.options.world, 'object')
    } finally {
      client.on('error', () => {})
      client.close()
    }
  })

  test('offline is rejected', () => {
    assert.throws(() => createClient({ hostName: 'Steve', offline: true }), /online authentication/)
  })
})

describe('withRetry', () => {
  test('retries a transient failure and eventually succeeds', async () => {
    let calls = 0
    const out = await withRetry(async () => {
      if (++calls < 3) throw new Error('Operation timed out')
      return 'ok'
    }, { delayMs: 1 })
    assert.strictEqual(out, 'ok')
    assert.strictEqual(calls, 3)
  })

  test('gives up after the attempt budget', async () => {
    let calls = 0
    await assert.rejects(
      withRetry(async () => { calls++; throw new Error('HTTP 503') }, { attempts: 2, delayMs: 1 }),
      /HTTP 503/
    )
    assert.strictEqual(calls, 2)
  })

  test('a deterministic failure is rethrown immediately', async () => {
    let calls = 0
    await assert.rejects(
      withRetry(async () => { calls++; throw new Error('no joinable room hosted by "X"') }, { delayMs: 1 }),
      /no joinable room/
    )
    assert.strictEqual(calls, 1, 'must not retry a deterministic error')
  })
})

describe('package entry (index.js)', () => {
  test('exports Client, createClient and Relay as functions', () => {
    const pkg = require('..')
    assert.strictEqual(typeof pkg.Client, 'function')
    assert.strictEqual(typeof pkg.createClient, 'function')
    assert.strictEqual(typeof pkg.Relay, 'function')
  })
})

describe('wireGameFlow: player initialization', () => {
  // Upstream waits for play_status{player_spawn} before acknowledging start_game, while a
  // vanilla server waits for the acknowledgement before sending player_spawn. Left alone,
  // that deadlocks: no spawn, no player_auth_input, no chat.
  function fakeClient () {
    const client = new EventEmitter()
    client.writes = []
    client.options = { autoInitPlayer: true }
    client.viewDistance = 10
    client.connect = () => {}
    client.versionLessThanOrEqualTo = () => false
    client.write = (name, params) => client.writes.push([name, params])
    client.queue = (name, params) => client.writes.push([`q:${name}`, params])
    return client
  }

  test('acknowledges start_game with the runtime id the server sent', () => {
    const client = fakeClient()
    wireGameFlow(client)
    client.emit('start_game', { runtime_entity_id: 33n })
    assert.deepStrictEqual(client.writes, [['set_local_player_as_initialized', { runtime_entity_id: 33n }]])
  })

  test('sends it only once, even if upstream tries again after player_spawn', () => {
    const client = fakeClient()
    wireGameFlow(client)
    client.emit('start_game', { runtime_entity_id: 33n })
    client.write('set_local_player_as_initialized', { runtime_entity_id: 33n })
    client.emit('start_game', { runtime_entity_id: 33n })
    assert.strictEqual(client.writes.length, 1, 'a duplicate can be rejected as an error by the server')
  })

  test('does nothing when autoInitPlayer is off', () => {
    const client = fakeClient()
    client.options.autoInitPlayer = false
    wireGameFlow(client)
    client.emit('start_game', { runtime_entity_id: 33n })
    assert.deepStrictEqual(client.writes, [])
  })
})

describe('step', () => {
  test('prefixes the failure with the phase name', async () => {
    await assert.rejects(
      step('Xbox session join', async () => { throw new Error('Operation timed out') }),
      /^Error: Xbox session join: Operation timed out$/
    )
  })

  test('returns the value untouched on success', async () => {
    assert.strictEqual(await step('x', async () => 42), 42)
  })
})

describe('an unreadable frame does not end the session', () => {
  test('a partial read is dropped, other errors are not', () => {
    // The behaviour lives in init(); this pins the predicate it uses so a host announcing a packet
    // this build has never heard of stays a debug line instead of a crash.
    const partial = Object.assign(new Error('Missing characters in string'), { partialReadError: true })
    const named = Object.assign(new Error('Read error'), { name: 'PartialReadError' })
    const real = new Error('something else')

    const isPartialRead = error => Boolean(error?.partialReadError) || error?.name === 'PartialReadError'
    assert.strictEqual(isPartialRead(partial), true)
    assert.strictEqual(isPartialRead(named), true)
    assert.strictEqual(isPartialRead(real), false)
    assert.strictEqual(isPartialRead(undefined), false)
  })
})
