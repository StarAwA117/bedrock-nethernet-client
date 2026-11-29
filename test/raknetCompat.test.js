'use strict'
// The RakNet protocol patches are gone (a modern client never speaks RakNet); what remains is
// backend selection, which is what keeps `transport: 'raknet'` usable without raknet-native.
const { describe, test } = require('node:test')
const assert = require('node:assert')

describe('raknetCompat', () => {
  test('exports only the backend selector', () => {
    const compat = require('../src/raknetCompat')
    assert.deepStrictEqual(Object.keys(compat), ['ensureRaknetBackend'])
  })

  test('ensureRaknetBackend reports a decision object', () => {
    const { ensureRaknetBackend } = require('../src/raknetCompat')
    const result = ensureRaknetBackend()
    assert.ok(result)
    assert.strictEqual(typeof result.patched, 'boolean')
    assert.strictEqual(typeof result.reason, 'string')
  })
})
