/**
 * End-to-end proof that the relay rewrites traffic in BOTH directions, using
 * bedrock-protocol on both sides (no Xbox Live room needed):
 *
 *   bedrock-protocol Server  <-  our Relay  <-  bedrock-protocol Client
 *
 * This is the property the Relay exists for: the `clientbound` / `serverbound` hooks must be
 * able to replace `data.params` — upstream's own RelayPlayer captured `name`/`params` before
 * emitting `clientbound`, so an S->C rewrite was silently dropped.
 */
const { test, describe } = require('node:test')
const assert = require('node:assert')
const dgram = require('node:dgram')
const path = require('node:path')

const bp = require('bedrock-protocol')
const { NetherNetRelay } = require('../src/relay')
const { ensureRaknetBackend } = require('../src/raknetCompat')

const VERSION = process.env.NETHERNET_TEST_VERSION || '1.26.60'

/**
 * End-to-end across a real RakNet session: a bedrock-protocol server, this package's Relay, and a
 * bedrock-protocol client. It needs a working RakNet backend (both jsp-raknet and raknet-native
 * are optional peers of bedrock-protocol) and a UDP loopback that behaves like a real one.
 *
 * The same routing is covered without sockets by test/packetRouting.test.js and
 * test/relayPlayer.test.js, so this one is opt-in: a CI runner without the native binding would
 * otherwise spend a minute on a session that cannot be established.
 *
 *   NETHERNET_E2E=1 npm test
 */
const noRaknet = (() => {
  if (process.env.NETHERNET_E2E !== '1') return 'set NETHERNET_E2E=1 to run the RakNet end-to-end test'
  try {
    require('jsp-raknet')
    return false
  } catch {
    return 'needs a RakNet backend (jsp-raknet or raknet-native)'
  }
})()
const chat = message => ({
  type: 'chat',
  needs_extra_data: undefined,
  needs_translation: false,
  source_name: 'srv',
  xuid: '',
  platform_chat_id: '',
  has_filtered_message: false,
  message
})

/** A UDP port that is free right now (bind, read, release). */
async function freePort () {
  const socket = dgram.createSocket('udp4')
  await new Promise(resolve => socket.bind(0, '127.0.0.1', resolve))
  const { port } = socket.address()
  await new Promise(resolve => socket.close(resolve))
  return port
}

describe('relay modification, both directions', () => {
  test('S->C and C->S rewrites reach the other side', { skip: noRaknet }, async () => {
    ensureRaknetBackend() // selects a RakNet backend that exists here
    const upstreamPort = await freePort()
    const relayPort = await freePort()

    const seenByServer = []
    const seenByClient = []
    const server = bp.createServer({
      host: '127.0.0.1', port: upstreamPort, version: VERSION, offline: true, raknetBackend: 'jsp-raknet'
    })
    server.on('connect', player => {
      player.on('text', data => seenByServer.push(data.message))
      // Send one line as soon as the relay's upstream client is in — no world needed.
      player.once('join', () => setTimeout(() => player.queue('text', chat('from-server')), 300))
    })

    await new Promise(resolve => {
      const timer = setInterval(() => { if (server.transport) { clearInterval(timer); resolve() } }, 50)
    })

    const relay = new NetherNetRelay({
      host: '127.0.0.1',
      port: relayPort,
      transport: 'raknet', // this test wires a JS server upstream, not a NetherNet room
      offline: true, // the probe logs in self-signed; the upstream side stays as configured
      raknetBackend: 'jsp-raknet',
      destination: { host: '127.0.0.1', port: upstreamPort, offline: true, transport: 'raknet' },
      conLog: () => {}
    })
    relay.on('error', () => {})
    let upstreamReady = false
    relay.on('join', () => { upstreamReady = true }) // fired once the upstream is spliced in
    relay.on('connect', player => {
      player.on('clientbound', data => {
        if (data.name === 'text') data.params = { ...data.params, message: '[relay] ' + data.params.message }
      })
      player.on('serverbound', data => {
        if (data.name === 'text') data.params = { ...data.params, message: '[relay] ' + data.params.message }
      })
    })
    await relay.listen()

    const client = bp.createClient({
      host: '127.0.0.1', port: relayPort, version: VERSION, offline: true, username: 'Probe', raknetBackend: 'jsp-raknet'
    })
    client.on('error', () => {})
    client.on('text', data => seenByClient.push(data.message))

    // Chat upstream only once the relay holds an upstream connection (before that the packet
    // is queued raw, exactly like upstream's Relay, and never reaches the hook).
    let sent = false
    const sendUpstreamChat = () => {
      if (sent || !upstreamReady) return
      sent = true
      client.queue('text', chat('from-client'))
    }
    const pump = setInterval(sendUpstreamChat, 250)

    try {
      // A RakNet handshake plus two logins takes longer on a shared CI runner than locally.
      await until(() => seenByClient.length > 0 && seenByServer.length > 0, 60_000)
    } finally {
      clearInterval(pump)
      try { client.close() } catch { /* already gone */ }
      relay.close()
      try { server.close() } catch { /* already gone */ }
    }

    assert.deepStrictEqual(seenByClient, ['[relay] from-server'], 'the client sees the rewritten S->C line')
    assert.deepStrictEqual(seenByServer, ['[relay] from-client'], 'the server sees the rewritten C->S line')
  })
})

function until (predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve()
      if (Date.now() > deadline) {
        return reject(new Error('timed out waiting for relayed chat'))
      }
      setTimeout(tick, 100)
    }
    tick()
  })
}
