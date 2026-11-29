'use strict'
/*
 * Serve as a NetherNet server and forward everything into a room.
 *
 *   node relay.js    # edit DESTINATION first
 *
 * A 1.26.60 client joining an "external server" speaks NetherNet over HTTP signalling
 * (`GET /v1/join`, then `POST /v1/join/{id}` with its SDP offer), so this listens on TCP.
 * In the game: Servers -> Add Server -> <this machine>:19132.
 *
 * Packets are forwarded byte for byte by default; the listeners below show how to read or
 * rewrite them in either direction.
 */
const { Relay } = require('..')

const DESTINATION = 'Steve' // gamertag of the player hosting the room
const PORT = 19132
const CREDENTIALS = 'credentials.json'

const relay = new Relay({
  host: '0.0.0.0',
  port: PORT,
  version: '1.26.60',
  credentials: CREDENTIALS,
  destination: { hostName: DESTINATION }
})

relay.on('error', error => console.error('error:', error.message))
relay.on('msaCode', info => console.log('sign in:', info.verification_uri, info.user_code))
relay.on('kick', (player, reason) => console.log('room kicked:', reason))

relay.on('connect', player => {
  console.log('game connected')

  // Both directions are readable and rewritable. Return nothing to change: the packet is then
  // forwarded as its original bytes, which is what keeps big packets intact.
  player.on('clientbound', data => {
    if (data.name === 'text') data.params = { ...data.params, message: '<' + data.params.message }
  })
  player.on('serverbound', data => {
    if (data.name === 'command_request') console.log('game ran:', data.params.command)
  })
})

// Fires once the room connection exists (ICE finished).
relay.on('join', () => console.log('room connected'))

relay.listen().then(({ host, port }) => console.log(`listening on ${host}:${port}`))