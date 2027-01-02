# Getting started

## Requirements

- Node.js 20 or newer
- an Xbox Live account that can join the room you target
- Minecraft Bedrock **1.26.60** or newer (protocol 2225)

## Install

```bash
npm install nethernet-bedrock-protocol
```

### If npm refuses the git dependency

`bedrock-protocol` depends on `prismarine-xbox-services`, which is published on GitHub rather than
npm. npm 12 and newer refuse git dependencies by default:

```
npm error code EALLOWGIT
npm error Fetching packages of type "git" have been disabled
```

Allow them for this install (or once, with `npm config set allow-git all`):

```bash
npm install nethernet-bedrock-protocol --allow-git=all
```

No other dependency uses a git URL.

## Sign in

Authentication is online-only: `offline: true` is rejected, and Realms are unsupported. The first
run prints a device code and a URL; after signing in, the tokens are cached in the file you pass as
`credentials`, and later runs skip the prompt.

```js
const { createClient } = require('nethernet-bedrock-protocol')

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
const { Relay } = require('nethernet-bedrock-protocol')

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
- [Server.md](Server.md) — HTTP signalling server, LAN discovery, Xbox Live rooms
- [Relay.md](Relay.md) — routing rules, rewriting traffic, buffering
- [Troubleshooting.md](Troubleshooting.md) — what a failure looks like
## A client that stays out of the way

The package joins a room and forwards what the room sends — nothing more. What a *bot* usually
wants instead is a handful of small decisions, and all of them are plain events:

```js
const client = createClient({ hostName: 'Steve', autoInitPlayer: false }) // never spawns

// no pack download: claim the packs are installed
client.removeAllListeners('resource_packs_info')
client.on('resource_packs_info', () => client.write('resource_pack_client_response', {
  response_status: 'have_all_packs',
  response_status_name: 'downloadingfinished',
  resourcepackids: []
}))

// nothing that only exists to be simulated
const IGNORED = new Set(['client_cache_status', 'request_chunk_radius', 'network_stack_latency', 'tick_sync'])
for (const method of ['write', 'queue']) {
  const original = client[method].bind(client)
  client[method] = (name, params) => (IGNORED.has(name) ? undefined : original(name, params))
}

// server-driven UI, dropped by packet id before the frame is parsed
client.readPacket = packet => (muted(readVarint(packet)) ? undefined : parse(packet))
```

Wait for `start_game` before sending anything else — see [Client.md](Client.md#when-it-is-safe-to-send).
