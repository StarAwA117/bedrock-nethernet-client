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
  discovery, the session nonce and the PmsgId addressing are handled for you. Same options as
  bedrock-protocol, plus the hooks to change anything: no added policy.
- **`Relay`** — bedrock-protocol's relay with a room-capable upstream. `clientbound` and
  `serverbound` hooks can read and rewrite packets in both directions; untouched packets are
  forwarded as their original bytes.
- **`Server` / `createServer`** — bedrock-protocol's server API on NetherNet: traditional
  IP:port over HTTP signalling, optional LAN UDP discovery, or Xbox Live room hosting with
  invite-only / friends-only / friends-of-friends visibility; vanilla world options (gamemode,
  difficulty, hardcore, seed, spawn, commands, permissions, …) and automatic (auto) world flow enabled by default (`auto: false` disables it).
- **`Client`** — the underlying class, if you want to drive it yourself.

## Documentation

| Document | Contents |
| --- | --- |
| [wiki/Getting-started.md](https://github.com/StarAwA117/bedrock-nethernet-client/blob/main/wiki/Getting-started.md) | install, credentials, first join, first relay |
| [wiki/Client.md](https://github.com/StarAwA117/bedrock-nethernet-client/blob/main/wiki/Client.md) | every `createClient` option, events, sending packets |
| [wiki/Relay.md](https://github.com/StarAwA117/bedrock-nethernet-client/blob/main/wiki/Relay.md) | relay topology, packet routing rules, rewriting traffic |
| [wiki/Server.md](https://github.com/StarAwA117/bedrock-nethernet-client/blob/main/wiki/Server.md) | HTTP signalling server, optional LAN discovery, Xbox Live room hosting |
| [wiki/Protocol.md](https://github.com/StarAwA117/bedrock-nethernet-client/blob/main/wiki/Protocol.md) | how NetherNet works: signalling, identity, nonce, ICE |
| [wiki/Troubleshooting.md](https://github.com/StarAwA117/bedrock-nethernet-client/blob/main/wiki/Troubleshooting.md) | what each failure looks like and what causes it |
| [wiki/Using-as-a-dependency.md](https://github.com/StarAwA117/bedrock-nethernet-client/blob/main/wiki/Using-as-a-dependency.md) | consuming the repository directly, `npm link`, layout |

## Examples

```bash
node examples/client.js        # join a room, print what the server sends
node examples/relay.js         # listen on 19132 and forward into a room
node examples/server-http.js   # traditional server over HTTP signalling (IP:port)
node examples/server-xbox.js   # host an Xbox Live room
```

Both read their room from the top of the file; change it to a room you can join.

## Testing

```bash
npm test
```

## Licence

GNU General Public License v3.0 — see [LICENSE](LICENSE).

Copyright (C) 2026 StarAwA117

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.

Everything in this repository — `index.js`, `src/`, `wiki/`, `examples/`, `test/` and `tools/` —
is covered by that licence. It depends on [bedrock-protocol](https://github.com/PrismarineJS/bedrock-protocol)
and `nethernet`, both MIT; MIT code may be used in a GPL-3.0 work, so the combined program is
distributed under the GPL as a whole.