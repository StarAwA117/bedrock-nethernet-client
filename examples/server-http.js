'use strict'
/*
 * Serve as a traditional NetherNet server over HTTP signalling (IP:port).
 *
 *   node examples/server-http.js
 *
 * In the game: Servers -> Add Server -> <this machine>:19132.
 * 1.26.60+ clients use GET /v1/join + POST /v1/join/{clientNetworkId} (TCP), then WebRTC.
 */
const { createServer } = require('..')

const server = createServer({
  host: '0.0.0.0',
  port: 19132,
  version: '1.26.70',
  motd: { motd: 'NetherNet Server', levelName: 'My World' },
  maxPlayers: 8,
  gamemode: 'survival',
  // auto: true is the default: answers resource packs and runs the vanilla join/world flow.
  // Set auto: false to handle login/world packets yourself.
  // nethernet: { lan: true }  // optional: also advertise on UDP 7551 for LAN discovery
})

server.on('error', error => console.error('server error:', error.message))
server.on('connect', player => {
  console.log('player connected:', player.address)
  player.on('join', () => console.log('player joined'))
  player.on('spawn', () => console.log('player spawned'))
  player.on('close', () => console.log('player left'))
})
server.on('close', reason => console.log('server closed:', reason))
