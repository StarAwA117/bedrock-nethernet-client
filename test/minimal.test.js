'use strict'
// A non-spawning room client sends only what it needs; everything else is refused.
const { describe, test } = require('node:test')
const assert = require('node:assert')

const { minimalSteps, ALLOWED } = require('../src/minimal')

class FakeClient {
  constructor () {
    this.sent = []
    this.write = (name, params) => this.sent.push(['write', name, params])
    this.queue = (name, params) => this.sent.push(['queue', name, params])
  }
}

describe('minimalSteps', () => {
  test('the login and the pack answers go out', () => {
    const client = new FakeClient()
    minimalSteps(client)
    for (const name of ['login', 'client_to_server_handshake', 'resource_pack_client_response', 'command_request']) {
      client.queue(name, {})
    }
    assert.deepStrictEqual(client.sent.map(entry => entry[1]), [
      'login', 'client_to_server_handshake', 'resource_pack_client_response', 'command_request'
    ])
  })

  test('everything that only exists to be simulated is refused', () => {
    const client = new FakeClient()
    const minimal = minimalSteps(client)
    const refused = [
      'client_cache_status', 'client_cache_blob_status', 'request_chunk_radius',
      'network_stack_latency', 'tick_sync', 'set_local_player_as_initialized',
      'player_auth_input', 'emote', 'interact', 'inventory_transaction'
    ]
    for (const name of refused) client.queue(name, {})
    assert.deepStrictEqual(client.sent, [], 'nothing left the client')
    assert.strictEqual(minimal.blocked.size, refused.length)
    assert.strictEqual(minimal.blocked.get('client_cache_status'), 1)
  })

  test('the allowlist can be extended for an experiment', () => {
    const client = new FakeClient()
    minimalSteps(client, { allow: ['client_cache_status'] })
    client.queue('client_cache_status', { enabled: false })
    assert.strictEqual(client.sent.length, 1)
  })

  test('dispose restores both methods', () => {
    const client = new FakeClient()
    const minimal = minimalSteps(client)
    minimal.dispose()
    client.queue('tick_sync', {})
    assert.strictEqual(client.sent.length, 1)
  })

  test('the allowlist is deliberately small', () => {
    assert.ok(ALLOWED.size <= 10, `allowlist grew to ${ALLOWED.size} entries`)
    for (const name of ['tick_sync', 'player_auth_input', 'client_cache_status', 'request_chunk_radius']) {
      assert.ok(!ALLOWED.has(name), `${name} must never be allowed`)
    }
  })
})
