'use strict'
// NetherNet Server over HTTP signaling: options, GET /v1/join advertisement and a real SDP answer.
const { test, describe } = require('node:test')
const assert = require('node:assert')
const { RTCPeerConnection } = require('@roamhq/wrtc')
const { NetherNetServer } = require('../src/server')
const { createServer } = require('../src/createServer')
const { Server, createClient, Client, Relay } = require('..')

describe('NetherNet Server (HTTP signaling)', () => {
  async function startServer (overrides = {}) {
    const server = new NetherNetServer({
      host: '127.0.0.1',
      port: 0,
      version: '1.26.70',
      motd: { motd: 'My Room', levelName: 'My World' },
      maxPlayers: 8,
      nethernet: { identityFile: false, gatherTimeoutMs: 600 },
      ...overrides
    })
    const bound = await server.listen()
    return { server, port: bound.port }
  }

  test('package exports Server and createServer', () => {
    assert.strictEqual(typeof Server, 'function')
    assert.strictEqual(typeof createServer, 'function')
    assert.strictEqual(typeof Client, 'function')
    assert.strictEqual(typeof createClient, 'function')
    assert.strictEqual(typeof Relay, 'function')
  })

  test('GET /v1/join advertises the configured room name, world, version and capacity', async () => {
    const { server, port } = await startServer()
    try {
      const response = await fetch(`http://127.0.0.1:${port}/v1/join?version=1.26.70&protocol=2259&platform=1&id=7`)
      assert.strictEqual(response.status, 200)
      const info = await response.json()
      assert.strictEqual(info.name, 'My Room')
      assert.strictEqual(info.level, 'My World')
      assert.strictEqual(info.version, '1.26.70')
      assert.strictEqual(info.protocol, 2259)
      assert.strictEqual(info.players, 0)
      assert.strictEqual(info.maxPlayers, 8)
      assert.strictEqual(info.gameType, 0)
      assert.strictEqual(server.hostName, 'My Room')
      assert.strictEqual(server.worldName, 'My World')
    } finally {
      await server.close()
    }
  })

  test('a real WebRTC offer gets an answer with a=identity and emits connect', async () => {
    const { server, port } = await startServer()
    let opened = null
    const connected = new Promise(resolve => {
      server.once('connect', player => {
        opened = player
        resolve(true)
      })
    })
    const peer = new RTCPeerConnection({ iceServers: [] })
    try {
      peer.createDataChannel('ReliableDataChannel', { ordered: true })
      peer.createDataChannel('UnreliableDataChannel', { ordered: false, maxRetransmits: 0 })
      await peer.setLocalDescription(await peer.createOffer())
      await new Promise(resolve => setTimeout(resolve, 600))

      const response = await fetch(`http://127.0.0.1:${port}/v1/join/4242`, {
        method: 'POST',
        headers: { 'content-type': 'application/sdp' },
        body: peer.localDescription.sdp
      })
      assert.strictEqual(response.status, 200)
      const answer = await response.text()
      assert.match(answer, /^v=0/m)
      assert.match(answer, /a=fingerprint:/)
      assert.match(answer, /a=identity:/, 'the game rejects an answer without a server identity assertion')
      await peer.setRemoteDescription({ type: 'answer', sdp: answer })

      const outcome = await Promise.race([
        connected,
        new Promise(resolve => setTimeout(() => resolve(false), 12000))
      ])
      assert.strictEqual(outcome, true, 'Server did not emit connect for the WebRTC peer')
      assert.ok(opened, 'ServerPlayer instance expected')
    } finally {
      try { await peer.close() } catch { /* already closed */ }
      await server.close()
    }
  })

  test('createServer starts listening and closes cleanly', async () => {
    const server = createServer({
      host: '127.0.0.1',
      port: 0,
      version: '1.26.70',
      motd: 'Quick Server',
      nethernet: { identityFile: false, gatherTimeoutMs: 500 }
    })
    try {
      // listen() runs asynchronously from createServer
      for (let i = 0; i < 50 && !server.transport?.bound; i++) await new Promise(resolve => setTimeout(resolve, 50))
      assert.ok(server.transport?.bound?.port > 0)
      const info = await fetch(`http://127.0.0.1:${server.transport.bound.port}/v1/join`)
      assert.strictEqual((await info.json()).name, 'Quick Server')
    } finally {
      await server.close()
    }
  })
})
