'use strict'
// A frame the schema cannot read must not end the session, and must not be reported as a failure.
const { describe, test } = require('node:test')
const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const { skipUnreadable, isPartialRead } = require('../src/skipUnreadable')

/** A client that behaves like bedrock's: bad frames arrive as an emitted error. */
class FakeClient extends EventEmitter {
  constructor () {
    super()
    this.dumps = 0
    this.deserializer = { dumpFailedBuffer: () => { this.dumps += 1 } }
  }

  /** What upstream readPacket does when the schema cannot parse the frame. */
  unreadable () {
    const failure = Object.assign(new Error('Missing characters in string, found size is 297 expected size was 536870972'), { partialReadError: true })
    if (this.listenerCount('error') === 0) this.deserializer.dumpFailedBuffer()
    this.emit('error', failure)
  }
}

describe('isPartialRead', () => {
  test('recognises protodef running out of bytes, and nothing else', () => {
    assert.strictEqual(isPartialRead(Object.assign(new Error('x'), { partialReadError: true })), true)
    assert.strictEqual(isPartialRead(Object.assign(new Error('x'), { name: 'PartialReadError' })), true)
    assert.strictEqual(isPartialRead(new Error('something else')), false)
    assert.strictEqual(isPartialRead(undefined), false)
  })
})

describe('skipUnreadable', () => {
  test('drops the frame instead of throwing out of the callback', () => {
    const client = new FakeClient()
    skipUnreadable(client)
    assert.doesNotThrow(() => client.unreadable())
    assert.strictEqual(client.skippedPackets, 1)
    assert.strictEqual(client.dumps, 0, 'no failed.json is left behind')
  })

  test('other errors are still reported', () => {
    const client = new FakeClient()
    skipUnreadable(client)
    let seen = null
    client.on('error', error => { seen = error.message })
    client.emit('error', new Error('a real failure'))
    assert.strictEqual(seen, 'a real failure')
    assert.strictEqual(client.skippedPackets, 0)
  })

  test('every other event is untouched', () => {
    const client = new FakeClient()
    skipUnreadable(client)
    const packets = []
    client.on('packet', packet => packets.push(packet))
    client.emit('packet', { name: 'text' })
    assert.deepStrictEqual(packets, [{ name: 'text' }])
  })

  test('installing twice does not wrap the emitter twice', () => {
    const client = new FakeClient()
    const first = skipUnreadable(client)
    skipUnreadable(client)
    client.unreadable()
    assert.strictEqual(first(), 1, 'counted once, not twice')
  })
})
