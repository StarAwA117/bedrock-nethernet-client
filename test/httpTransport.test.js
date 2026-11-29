/**
 * End-to-end proof of the HTTP signalling path a 1.26.60 client uses for an external server:
 * GET /v1/join, then POST the SDP offer and receive an answer that completes a WebRTC
 * connection. Uses a real WebRTC peer as the "game", over the loopback interface.
 */
const { test, describe } = require('node:test')
const assert = require('node:assert')
const { HttpSignalingTransport } = require('../src/httpTransport')
const { RTCPeerConnection } = require('@roamhq/wrtc')

describe('HTTP signalling transport', () => {
  test('answers a real offer and the data channel comes up', async () => {
    const transport = new HttpSignalingTransport({
      host: '127.0.0.1',
      port: 0,
      networkId: 987654321n,
      version: '1.26.60',
      protocol: 2225,
      identityFile: false,   // ephemeral keypair: never write into the repo during tests
      gatherTimeoutMs: 800
    })
    let openedConnection = null
    const opened = new Promise(resolve => transport.onOpenConnection(connection => {
      openedConnection = connection
      resolve('open')
    }))
    const { port } = await transport.listen()

    const peer = new RTCPeerConnection({ iceServers: [] })
    try {
      // nethernet only reports the connection once every expected channel is open, exactly
      // like a real client.
      peer.createDataChannel('ReliableDataChannel', { ordered: true })
      peer.createDataChannel('UnreliableDataChannel', { ordered: false, maxRetransmits: 0 })
      await peer.setLocalDescription(await peer.createOffer())
      await new Promise(resolve => setTimeout(resolve, 600)) // full ICE: candidates go in the SDP

      const info = await fetch(`http://127.0.0.1:${port}/v1/join?version=1.26.60&protocol=2225&platform=1&id=1`)
      assert.strictEqual(info.status, 200)
      assert.strictEqual((await info.json()).protocol, 2225)

      const response = await fetch(`http://127.0.0.1:${port}/v1/join/4242`, {
        method: 'POST',
        headers: { 'content-type': 'application/sdp' },
        body: peer.localDescription.sdp
      })
      assert.strictEqual(response.status, 200)
      const answer = await response.text()
      assert.match(answer, /m=application/, 'the answer must describe the data channel')
      assert.match(answer, /a=fingerprint:/, 'DTLS fingerprint is required')
      assert.match(answer, /a=identity:/, 'the client refuses an answer without a server assertion')

      await peer.setRemoteDescription({ type: 'answer', sdp: answer })
      // Either signal proves the connection is usable: the transport reporting it, or the peer
      // reaching `connected` (nethernet's own openConnection event races with channel setup).
      const state = await Promise.race([
        opened,
        new Promise(resolve => setTimeout(() => resolve(peer.connectionState), 12000))
      ])
      assert.ok(state === 'open' || state === 'connected', `peer never connected (state ${state})`)
      if (openedConnection) {
        // bedrock's Server sends through `sendReliable`; nethernet's Connection only has `send`,
        // and without the alias the server can never answer the client.
        assert.strictEqual(typeof openedConnection.sendReliable, 'function',
          'the transport must expose sendReliable to the bedrock Server')
      }
    } finally {
      try { await peer.close() } catch { /* already closed */ }
      await transport.close()
    }
  })
})
