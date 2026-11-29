# Getting started

## Requirements

- Node.js 20 or newer
- an Xbox Live account that can join the room you target
- Minecraft Bedrock **1.26.60** or newer (protocol 2225)

## Install

```bash
npm install bedrock-nethernet-client
```

## Sign in

Authentication is online-only: `offline: true` is rejected, and Realms are unsupported. The first
run prints a device code and a URL; after signing in, the tokens are cached in the file you pass as
`credentials`, and later runs skip the prompt.

```js
const { createClient } = require('bedrock-nethernet-client')

const client = createClient({
  hostName: 'Steve',              // the gamertag hosting the room
  credentials: 'credentials.json' // created on first sign-in, reused afterwards
})

client.on('msaCode', info => console.log(info.verification_uri, info.user_code))
client.on('error', error => console.error(error.message))
client.once('join', () => console.log('joined'))
```

Omit `credentials` to keep the account in memory only: every run signs in again.

## Join a room

A room can be addressed three ways.

```js
createClient({ hostName: 'Steve' })                        // resolved from your activity handles
createClient({ room: { sessionName: '<guid>' } })           // a session you already know
createClient({ room: { nethernetId, pmsgId } })             // connection ids, no lookup
```

`hostName` throws when no room of that host is joinable — it never falls back to another room.
The `sessionName` and `nethernetId` forms only work while that room is still the same session: both
identifiers change when the host restarts the world.

## Serve as a server

```js
const { Relay } = require('bedrock-nethernet-client')

const relay = new Relay({
  host: '0.0.0.0',
  port: 19132,
  destination: { hostName: 'Steve' },
  credentials: 'credentials.json'
})

relay.listen()
```

In the game: **Servers → Add Server → `<this machine>:19132`**. Port 19132 is TCP here, not UDP —
a modern client talks NetherNet over HTTP signalling.

## Next

- [Client.md](Client.md) — every option, events, sending packets
- [Relay.md](Relay.md) — routing rules, rewriting traffic, buffering
- [Troubleshooting.md](Troubleshooting.md) — what a failure looks like