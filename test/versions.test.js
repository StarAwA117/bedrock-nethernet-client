'use strict'
// Version compatibility: the schema comes from bedrock-protocol, so 1.26.70 (protocol 2259) has to
// stay usable without touching a single packet definition in this package.
const { describe, test } = require('node:test')
const assert = require('node:assert')
const { Versions, CURRENT_VERSION, normalizeClientOptions, pickVersionFromServerInfo } = require('../src/options')

/** Encode with one version and decode with the same one. */
function serializer (version) {
  const { createSerializer, createDeserializer } = require('bedrock-protocol/src/transforms/serializer')
  return { encode: params => createSerializer(version).createPacketBuffer(params), decode: buffer => createDeserializer(version).parsePacketBuffer(buffer).data }
}

const PACKETS = [
  ['command_request', {
    command: 'me hi',
    origin: { type: 'automationplayer', uuid: '11111111-2222-3333-4444-555555555555', request_id: 'req', player_entity_id: 0n },
    internal: false,
    version: 'latest'
  }],
  ['text', {
    needs_translation: false, category: 'authored', type: 'chat', source_name: 'Steve', message: 'hi',
    xuid: '', platform_chat_id: '', has_filtered_message: false, filtered_message: ''
  }],
  ['resource_packs_info', {
    must_accept: false, has_addons: false, has_scripts: false, disable_vibrant_visuals: false,
    world_template: { uuid: '00000000-0000-0000-0000-000000000000', version: '0.0.0' }, texture_packs: []
  }],
  ['resource_pack_client_response', { response_status: 'have_all_packs', response_status_name: 'downloadingfinished', resourcepackids: [] }],
  ['set_local_player_as_initialized', { runtime_entity_id: 42n }]
]

describe('version table', () => {
  test('1.26.70 is known and is the current version', () => {
    assert.strictEqual(Versions['1.26.70'], 2259)
    assert.strictEqual(CURRENT_VERSION, '1.26.70')
  })

  test('the shorthand form works, unknown versions are refused', () => {
    assert.strictEqual(normalizeClientOptions({ hostName: 'x', version: '26.70' }).version, '1.26.70')
    assert.throws(() => normalizeClientOptions({ hostName: 'x', version: '9.99.99' }), /Unsupported version/)
  })

  test('a room advertising a protocol number resolves to a version key', () => {
    assert.strictEqual(pickVersionFromServerInfo({ protocol: 2259 }), '1.26.70')
    assert.strictEqual(pickVersionFromServerInfo({ protocol: 2225 }), '1.26.60')
    assert.strictEqual(pickVersionFromServerInfo({ protocol: 1 }), null)
  })
})

describe('the packets this package builds', () => {
  for (const version of ['1.26.60', '1.26.70']) {
    test(`${version}: every packet round-trips`, () => {
      const codec = serializer(version)
      for (const [name, params] of PACKETS) {
        const buffer = codec.encode({ name, params })
        const back = codec.decode(buffer)
        assert.strictEqual(back.name, name, `${name} decodes as itself`)
      }
    })
  }

  test('1.26.60 and 1.26.70 produce the same bytes for the packets that did not change', () => {
    const older = serializer('1.26.60')
    const newer = serializer('1.26.70')
    for (const [name, params] of PACKETS) {
      const a = older.encode({ name, params })
      const b = newer.encode({ name, params })
      assert.deepStrictEqual(b, a, `${name} is byte-identical`)
    }
  })
})

describe('a frame the schema cannot read', () => {
  test('is a PartialReadError in every version, which is what the client drops', () => {
    const { isPartialRead } = require('../src/skipUnreadable')
    for (const version of ['1.26.60', '1.26.70']) {
      const codec = serializer(version)
      const buffer = codec.encode({ name: 'text', params: PACKETS[1][1] })
      let failure = null
      try { codec.decode(buffer.subarray(0, buffer.length - 6)) } catch (error) { failure = error }
      assert.ok(failure, `${version}: a truncated frame fails`)
      assert.strictEqual(isPartialRead(failure), true, `${version}: and it is a partial read`)
    }
  })
})
