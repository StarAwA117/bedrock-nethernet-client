# bedrock-nethernet-client

[![test](https://github.com/StarAwA117/bedrock-nethernet-client/actions/workflows/test.yml/badge.svg)](https://github.com/StarAwA117/bedrock-nethernet-client/actions/workflows/test.yml)
[![npm](https://img.shields.io/npm/v/bedrock-nethernet-client.svg)](https://www.npmjs.com/package/bedrock-nethernet-client)
[![license](https://img.shields.io/npm/l/bedrock-nethernet-client.svg)](LICENSE)

Minecraft Bedrock NetherNet client and relay, built on [bedrock-protocol](https://github.com/PrismarineJS/bedrock-protocol).

Since 1.26.60 a Bedrock client reaches an "external server" over **NetherNet**: Xbox Live session
signalling, WebRTC, no RakNet. This package makes that path usable from Node: join a room as a
client, or serve as a NetherNet server and forward a real game's traffic into a room.

```js
const { createClient } = require('bedrock-nethernet-client')

const client = createClient({ hostName: 'Steve' })
client.on('join', () => console.log('joined'))
```

```js
const { Relay } = require('bedrock-nethernet-client')

const relay = new Relay({
  host: '0.0.0.0', port: 19132,              // the game connects here (TCP, HTTP signalling)
  destination: { hostName: 'Steve' }          // the room it is forwarded into
})
relay.listen()
```

## Install

```bash
npm install bedrock-nethernet-client          # npm 12+: add --allow-git=all
```

Node 20+. Authentication is online-only; `offline: true` is rejected and Realms are unsupported.

## What you get

- **`createClient(options)`** — a Bedrock client that joins an Xbox Live room. Activity-handle
  discovery, the session nonce and the PmsgId addressing are handled for you. By default it joins
  without spawning, skips the resource-pack download, sends only the packets a non-spawning client
  needs, and ignores server-driven UI (dialogs, toasts, titles, camera, scoreboard, transfer).
- **`Relay`** — bedrock-protocol's relay with a room-capable upstream. `clientbound` and
  `serverbound` hooks can read and rewrite packets in both directions; untouched packets are
  forwarded as their original bytes.
- **`Client`** — the underlying class, if you want to drive it yourself.

## Documentation

| Document | Contents |
| --- | --- |
| [wiki/Getting-started.md](https://github.com/StarAwA117/bedrock-nethernet-client/blob/main/wiki/Getting-started.md) | install, credentials, first join, first relay |
| [wiki/Client.md](https://github.com/StarAwA117/bedrock-nethernet-client/blob/main/wiki/Client.md) | every `createClient` option, events, sending packets |
| [wiki/Relay.md](https://github.com/StarAwA117/bedrock-nethernet-client/blob/main/wiki/Relay.md) | relay topology, packet routing rules, rewriting traffic |
| [wiki/Protocol.md](https://github.com/StarAwA117/bedrock-nethernet-client/blob/main/wiki/Protocol.md) | how NetherNet works: signalling, identity, nonce, ICE |
| [wiki/Troubleshooting.md](https://github.com/StarAwA117/bedrock-nethernet-client/blob/main/wiki/Troubleshooting.md) | what each failure looks like and what causes it |
| [wiki/Using-as-a-dependency.md](https://github.com/StarAwA117/bedrock-nethernet-client/blob/main/wiki/Using-as-a-dependency.md) | consuming the repository directly, `npm link`, layout |

## Examples

```bash
node examples/client.js   # join a room, print what the server sends
node examples/relay.js    # listen on 19132 and forward into a room
```

Both read `HOST_NAME` from the file's top; change it to a room you can join.

## Testing

```bash
npm test
```

## Licence

MIT