const { test, describe } = require('node:test')
const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const { attachAuthInput, TICK_MS } = require('../src/authInput')

/** Minimal stand-in for NetherNetClient. */
function fakeClient () {
  const client = new EventEmitter()
  client._closed = false
  client.conLog = () => {}
  client.writes = []
  client.write = (name, params) => client.writes.push({ name, params })
  return client
}

const startGame = (client, params = {}) => client.emit('packet', {
  data: {
    name: 'start_game',
    params: {
      player_position: { x: 1.5, y: 64, z: -3.5 },
      rotation: { x: 10, z: 90 },
      ...params
    }
  }
})

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms))

/** Poll until `ok` holds — a fixed sleep is a flake under parallel test load. */
async function until (ok, timeout = 3000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (ok()) return true
    await wait(20)
  }
  return ok()
}

describe('attachAuthInput', () => {
  test('ties the tick rate to a real client (~20/s)', () => {
    assert.strictEqual(TICK_MS, 50)
  })

  test('sends player_auth_input after spawn, echoing the start_game position', async () => {
    const client = fakeClient()
    attachAuthInput(client)
    startGame(client)
    client.emit('spawn')
    assert.strictEqual(await until(() => client.writes.length >= 2), true, 'the tick must start')
    client.emit('close')

    assert.ok(client.writes.length >= 2, `expected a tick, got ${client.writes.length}`)
    for (const w of client.writes) assert.strictEqual(w.name, 'player_auth_input')
    const first = client.writes[0].params
    assert.deepStrictEqual(first.position, { x: 1.5, y: 64, z: -3.5 }, 'position is echoed, not simulated')
    assert.strictEqual(first.yaw, 90)
    assert.strictEqual(first.pitch, 10)
    assert.deepStrictEqual(first.move_vector, { x: 0, z: 0 }, 'a standing bot does not move')
    assert.deepStrictEqual(first.input_data, [], 'no inputs pressed')
  })

  test('the tick counter grows monotonically as a BigInt', async () => {
    const client = fakeClient()
    attachAuthInput(client)
    startGame(client)
    client.emit('spawn')
    await until(() => client.writes.length >= 3)
    client.emit('close')

    const ticks = client.writes.map(w => w.params.tick)
    assert.ok(ticks.every(t => typeof t === 'bigint'), 'tick must be a BigInt (varint64)')
    for (let i = 1; i < ticks.length; i++) assert.ok(ticks[i] > ticks[i - 1], 'tick must increase')
  })

  test('follows the host when it moves us', async () => {
    const client = fakeClient()
    attachAuthInput(client)
    startGame(client)
    client.emit('spawn')
    client.emit('packet', { data: { name: 'move_player', params: { position: { x: 9, y: 70, z: 9 }, pitch: 1, yaw: 2 } } })
    assert.strictEqual(await until(() => client.writes.length >= 1), true, '.at(-1) below would throw otherwise')
    client.emit('close')

    const last = client.writes.at(-1).params
    assert.deepStrictEqual(last.position, { x: 9, y: 70, z: 9 })
    assert.strictEqual(last.yaw, 2)
  })

  test('says nothing when the position never arrived', async () => {
    const client = fakeClient()
    attachAuthInput(client)
    client.emit('spawn') // no start_game yet
    await wait(80)
    client.emit('close')

    assert.deepStrictEqual(client.writes, []) // nothing is sent, and nothing is logged
  })

  test('stops on close', async () => {
    const client = fakeClient()
    attachAuthInput(client)
    startGame(client)
    client.emit('spawn')
    await wait(60)
    client.emit('close')
    const afterClose = client.writes.length
    await wait(120)
    assert.strictEqual(client.writes.length, afterClose, 'no packets after close')
  })
})
