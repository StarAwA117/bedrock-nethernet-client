# nethernet-bedrock-protocol

[![test](https://github.com/StarAwA117/nethernet-bedrock-protocol/actions/workflows/test.yml/badge.svg)](https://github.com/StarAwA117/nethernet-bedrock-protocol/actions/workflows/test.yml)
[![npm](https://img.shields.io/npm/v/nethernet-bedrock-protocol.svg)](https://www.npmjs.com/package/nethernet-bedrock-protocol)
[![license](https://img.shields.io/npm/l/nethernet-bedrock-protocol.svg)](LICENSE)

Minecraft Bedrock NetherNet client, server and relay, built on [bedrock-protocol](https://github.com/PrismarineJS/bedrock-protocol).

Since 1.26.60 a Bedrock client reaches an external server over **NetherNet**: Xbox Live
signalling, WebRTC and no RakNet. This package makes that path usable from Node.

## Features

- **Client** — join an Xbox Live room with activity-handle discovery, session nonce and PmsgId addressing
- **Server** — `createServer()` / `Server` over HTTP signalling (`IP:port`, optional LAN UDP discovery)
  or Xbox Live rooms (`invite_only`, `friends_only`, `friends_of_friends`)
- **Relay** — forward a real game's RakNet traffic into a NetherNet room, rewriting packets in both directions
- Same entry points and option style as `bedrock-protocol`; protocol-level server (like upstream) leaves
  world generation to the caller
- Online-only Xbox authentication; Realms and `offline: true` are unsupported

## Install

```bash
npm install nethernet-bedrock-protocol          # npm 12+: add --allow-git=all
```

Node.js 20 or newer.

## Usage

### Client

```js
const { createClient } = require('nethernet-bedrock-protocol')

const client = createClient({ hostName: 'Steve', credentials: 'credentials.json' })
client.on('join', () => console.log('joined'))
client.on('text', packet => console.log(packet.message))
```

### Server

```js
const { createServer } = require('nethernet-bedrock-protocol')

const server = createServer({
  host: '0.0.0.0',
  port: 19132,
  version: '1.26.70',
  motd: { motd: 'My Server', levelName: 'My World' }
})

server.on('connect', player => {
  player.on('join', () => { /* send resource packs/start_game/... */ })
  player.on('spawn', () => console.log('spawned'))
})
```

Xbox Live room hosting uses `nethernet: { signalling: 'services' }` and `credentials`.

### Relay

```js
const { Relay } = require('nethernet-bedrock-protocol')

const relay = new Relay({
  host: '0.0.0.0', port: 19132,
  destination: { hostName: 'Steve' }
})
relay.listen()
```

## Documentation

- [Getting started](wiki/Getting-started.md)
- [Client](wiki/Client.md)
- [Server](wiki/Server.md)
- [Relay](wiki/Relay.md)
- [Protocol](wiki/Protocol.md)
- [Troubleshooting](wiki/Troubleshooting.md)
- [Using as a dependency](wiki/Using-as-a-dependency.md)

## Testing

```bash
npm test
```

## Debugging

```bash
DEBUG='nethernet-client:*' node examples/client.js
```

## Licence

GNU General Public License v3.0-only — see [LICENSE](LICENSE).
