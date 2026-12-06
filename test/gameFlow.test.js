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
    this.options = { ...options }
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
  test('claims the packs are installed, so no pack data is requested', () => {
    const client = new FakeClient()
    wireGameFlow(client)
    client.emit('resource_packs_info', {})
    assert.deepStrictEqual(statuses(client), ['have_all_packs'])
    const answered = client.written.find(entry => entry.params?.response_status === 'have_all_packs')
    assert.strictEqual(answered.params.response_status_name, 'downloadingfinished')
  })

  test('the stack is completed, not acknowledged again', () => {
    // Answering the stack with `have_all_packs` made hosts re-send the exchange and finally close
    // with `unexpected_packet`.
    const client = new FakeClient()
    wireGameFlow(client)
    client.emit('resource_packs_info', {})
    client.emit('resource_pack_stack', {})
    assert.deepStrictEqual(statuses(client), ['have_all_packs', 'completed'])
  })

  test('a repeated exchange answers each stage once, then starts over', () => {
    const client = new FakeClient()
    wireGameFlow(client)
    client.emit('resource_packs_info', {})
    client.emit('resource_packs_info', {}) // an echo must not be answered twice
    client.emit('resource_pack_stack', {})
    client.emit('resource_pack_stack', {})
    assert.deepStrictEqual(statuses(client), ['have_all_packs', 'completed'])
    client.emit('start_game', {})
    client.emit('resource_packs_info', {}) // a second world: answered again
    assert.deepStrictEqual(statuses(client), ['have_all_packs', 'completed', 'have_all_packs'])
  })

  test('a re-sent exchange after a world is answered again', () => {
    // Within one exchange a repeat is an echo and is ignored (above); a new world starts over.
    const client = new FakeClient()
    wireGameFlow(client)
    client.emit('resource_packs_info', {})
    client.emit('start_game', {})
    client.emit('resource_packs_info', {})
    assert.strictEqual(statuses(client).length, 2)
  })

  test('a caller can replace the answer by removing the listener', () => {
    // This is the extension point: no option for it, just the event.
    const client = new FakeClient()
    wireGameFlow(client)
    client.removeAllListeners('resource_packs_info')
    client.on('resource_packs_info', () => {
      client.write('resource_pack_client_response', { response_status: 'completed', response_status_name: 'resourcepackstackfinished', resourcepackids: [] })
    })
    client.emit('resource_packs_info', {})
    assert.deepStrictEqual(statuses(client), ['completed'])
  })
})

describe('spawn', () => {
  test('autoInitPlayer: false keeps the client out of the world', () => {
    const client = new FakeClient({ autoInitPlayer: false })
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
