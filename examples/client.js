'use strict'
/*
 * Join a room as a client and print what the server says.
 *
 *   node client.js    # edit HOST_NAME first
 *
 * A 1.26.60 client reaches an "external server" over NetherNet session signalling, so there is
 * no host/port here — the room is addressed by the gamertag of the player hosting it.
 */
const { randomUUID } = require('node:crypto')
const { createClient } = require('..')

const HOST_NAME = 'Steve' // the gamertag hosting the room
const CREDENTIALS = 'credentials.json' // written on the first sign-in, reused afterwards

const client = createClient({
  hostName: HOST_NAME,
  credentials: CREDENTIALS,
  version: '1.26.60',
  autoInitPlayer: false // stay out of the world: no "<name> joined the game"
})

// Nobody is listening for the device code by default, so print it.
client.on('msaCode', info => console.log('sign in:', info.verification_uri, info.user_code))
client.on('error', error => console.error('error:', error.message))
client.on('kick', packet => console.error('kicked:', packet?.message))

client.once('join', () => {
  console.log('joined the room')
  // A chat-typed command, exactly as the game sends it: `/me hi` -> "me hi".
  client.queue('command_request', {
    command: 'me hi',
    origin: { type: 'automationplayer', uuid: randomUUID(), request_id: randomUUID(), player_entity_id: 0n },
    internal: false,
    version: 'latest'
  })
})

// Everything the room sends, by name only.
client.on('packet', ({ data }) => console.log('<-', data.name))
client.on('text', params => console.log('chat:', params.message))
client.on('close', () => console.log('closed'))