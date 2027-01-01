'use strict'
/*
 * Host an Xbox Live room over NetherNet (signalling: 'services').
 *
 *   node examples/server-xbox.js
 *
 * The account in credentials.json owns the MPSD session; friends/FOF see the room through
 * Xbox activity handles, depending on `joinability`.
 */
const { createServer } = require('..')

const server = createServer({
  host: '127.0.0.1', // unused in services mode
  version: '1.26.70',
  hostName: 'My Room',      // room name players see
  worldName: 'My World',
  motd: { motd: 'My Room', levelName: 'My World' },
  maxPlayers: 8,
  joinability: 'friends_of_friends', // invite_only | friends_only | friends_of_friends
  credentials: 'credentials.json',
  nethernet: { signalling: 'services' }
})

server.on('msaCode', info => console.log('sign in:', info.verification_uri, info.user_code))
server.on('error', error => console.error('server error:', error.message))
server.on('connect', player => {
  console.log('player connected:', player.address)
  player.on('join', () => console.log('player joined'))
  player.on('close', () => console.log('player left'))
})

server.listen().then(bound => {
  console.log('Xbox room:', bound.sessionName, 'hostName:', bound.hostName, 'pmsgId:', bound.pmsgId)
}).catch(error => console.error('listen failed:', error.message))

// setTimeout(() => server.invite('FriendGamertag').catch(console.error), 3000)
// server.setJoinability('friends_only').catch(console.error)
