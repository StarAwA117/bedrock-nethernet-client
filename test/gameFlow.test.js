'use strict'
// The post-login flow: who answers the pack exchange, and what stays skippable.
const { describe, test } = require('node:test')
const assert = require('node:assert')
const { EventEmitter } = require('node:events')

const { wireGameFlow } = require('../src/createClient')

/** A client with just enough surface for the flow, recording what it would send. */
class FakeClient extends EventEmitter {
  constructor (options = {}) {
    super()
    this.options = { autoInitPlayer: false, respondToPacks: true, skipResourcePacks: true, ...options }
    this.written = []
    this.queued = []
    this.versionLessThanOrEqualTo = () => false
  }

  connect () {}

  write (name, params) {
    this.written.push({ name, params })
  }

  queue (name, params) {
    this.queued.push({ name, params })
  }
}

const statuses = client => client.written
  .filter(entry => entry.name === 'resource_pack_client_response')
  .map(entry => entry.params.response_status)

describe('pack exchange', () => {
  test('skipResourcePacks claims the packs are installed, then completes the stack', () => {
    const client = new FakeClient({ skipResourcePacks: true })
    wireGameFlow(client)
    client.emit('resource_packs_info', {})
    assert.deepStrictEqual(statuses(client), ['have_all_packs'])
    client.emit('resource_pack_stack', {})
    assert.deepStrictEqual(statuses(client), ['have_all_packs', 'completed'])
    assert.strictEqual(client.written.find(entry => entry.params?.response_status === 'have_all_packs').params.response_status_name, 'downloadingfinished')
  })

  test('without the bypass the exchange completes the vanilla way', () => {
    const client = new FakeClient({ skipResourcePacks: false })
    wireGameFlow(client)
    client.emit('resource_packs_info', {})
    client.emit('resource_pack_stack', {})
    assert.deepStrictEqual(statuses(client), ['completed', 'completed'])
  })

  test('a repeated resource_packs_info is answered again, not ignored', () => {
    const client = new FakeClient({ skipResourcePacks: false })
    wireGameFlow(client)
    client.emit('resource_packs_info', {})
    client.emit('resource_packs_info', {})
    assert.strictEqual(statuses(client).length, 2)
  })

  test('respondToPacks: false leaves the exchange to the caller', () => {
    const client = new FakeClient({ respondToPacks: false })
    wireGameFlow(client)
    client.emit('resource_packs_info', {})
    client.emit('resource_pack_stack', {})
    assert.deepStrictEqual(statuses(client), [], 'nothing answered')
    // The rest of a normal client still happens: a relay answering the packs itself still wants
    // its cache status and latency echo.
    assert.ok(client.queued.some(entry => entry.name === 'client_cache_status'))
  })
})

describe('spawn', () => {
  test('autoInitPlayer default is off, so nothing announces the client', () => {
    const client = new FakeClient()
    wireGameFlow(client)
    client.emit('start_game', { runtime_entity_id: 42n })
    assert.deepStrictEqual(client.written.filter(entry => entry.name === 'set_local_player_as_initialized'), [])
  })

  test('with autoInitPlayer the world acknowledgement is sent exactly once', () => {
    const client = new FakeClient({ autoInitPlayer: true })
    wireGameFlow(client)
    client.emit('start_game', { runtime_entity_id: 42n })
    client.emit('start_game', { runtime_entity_id: 42n })
    const sent = client.written.filter(entry => entry.name === 'set_local_player_as_initialized')
    assert.strictEqual(sent.length, 1)
    assert.strictEqual(sent[0].params.runtime_entity_id, 42n)
  })
})

describe('rest of the flow', () => {
  test('latency is echoed only when the server asks for it', () => {
    const client = new FakeClient()
    wireGameFlow(client)
    client.emit('network_stack_latency', { timestamp: 7, needs_response: true })
    client.emit('network_stack_latency', { timestamp: 8, needs_response: false })
    const echoes = client.queued.filter(entry => entry.name === 'network_stack_latency')
    assert.deepStrictEqual(echoes.map(entry => entry.params.timestamp), [7])
  })
})
