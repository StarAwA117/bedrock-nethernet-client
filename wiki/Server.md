# Server

`Server` / `createServer` mirror `bedrock-protocol`'s server API for both NetherNet propagation
modes. Login, encryption, serializers and `ServerPlayer` events are upstream bedrock-protocol;
this package only replaces the transport.

```js
const { createServer } = require('nethernet-bedrock-protocol')

const server = createServer({
  version: '1.26.70',
  motd: { motd: 'My Server', levelName: 'My World' },
  maxPlayers: 8
})

server.on('connect', player => {
  player.on('join', () => { /* player is authenticated */ })
  player.on('spawn', () => { /* player is in the world */ })
  player.on('close', () => { /* player left */ })
})
```

## HTTP signalling (IP + port)

The default mode is a traditional server: the player adds `<host>:<port>` in the game.
Since 1.26.60 this uses NetherNet HTTP signalling on the configured **TCP port**:

```
GET  /v1/join                      -> server info JSON
POST /v1/join/{clientNetworkId}    -> SDP offer -> SDP answer (with a=identity)
```

| Option | Default | Meaning |
| --- | --- | --- |
| `host` | `0.0.0.0` | TCP bind address |
| `port` | `19132` | HTTP signalling port (TCP) |
| `version` | latest | Bedrock game version / schema |
| `motd` | string or `{ motd, levelName }` | server name and world name |
| `hostName` / `worldName` | — | aliases for room/world display names |
| `maxPlayers` | `3` | maximum connected players |
| `gamemode` | `survival` | `survival` / `creative` / `adventure` / `spectator` (or numeric id) |
| `hardcore` | `false` | hardcore flag for advertisement/Xbox world |
| `levelId` | world name | level id for Xbox custom properties |
| `permissionLevel` | `member` | `visitor` / `member` / `operator` / `custom` |
| `worldType` | `Survival` | Xbox MPSD `worldType` string |
| `editorWorld` / `isEditorWorld` | `false` | editor world flag |
| `onlineCrossPlatformGame` | `true` | Xbox cross-platform flag |
| `crossPlayDisabled` | `false` | Xbox cross-play disabled flag |
| `lanGame` | `true` | Xbox LAN game flag |
| `titleId` / `transportLayer` | `0` / `2` | Xbox custom metadata overrides |
| `conLog` | upstream debug | optional logger for Server connection events |
| `nethernet.networkId` | random u64 | NetherNetId of the server |
| `nethernet.webrtcBackend` | `wrtc` | `wrtc`, `werift` or `auto` |
| `nethernet.iceServers` | — | optional STUN/TURN list for WebRTC |
| `nethernet.answerTimeoutMs` | `30000` | SDP answer deadline |
| `nethernet.identityFile` | `nethernet-identity.pem` | server P-384 key (`false` = ephemeral) |
| `nethernet.identityDomain` | `nethernet-server` | `idp.domain` in the SDP answer |
| `nethernet.verifyOfferIdentity` | `false` | validate the client's `a=identity` assertion (`true`, object policy or custom function) |
| `nethernet.lan` | `false` | also answer UDP 7551 LAN discovery requests |

Keep `nethernet-identity.pem` stable: over plaintext HTTP the game pins the public key (TOFU), so
changing it prompts every player again.

Like bedrock-protocol, Server is protocol-level: it handles login/auth/events/packets, but the caller
provides the world/bootstrap packet sequence (resource packs, start_game, registries, chunks).

## Xbox Live room (`nethernet.signalling: 'services'`)

Hosts an MPSD session for the account in `credentials`/`authflow`, publishes it to Xbox activity
handles and serves WebRTC offers over the Xbox PlayerMessaging signalling WebSocket.

```js
const server = createServer({
  version: '1.26.70',
  hostName: 'My Room',
  worldName: 'My World',
  maxPlayers: 8,
  joinability: 'friends_of_friends',
  credentials: 'credentials.json',
  nethernet: { signalling: 'services' }
})

await server.invite('FriendGamertag')      // or an xuid
await server.setJoinability('friends_only')
```

`joinability` values:

| Value | Aliases | Xbox meaning |
| --- | --- | --- |
| `invite_only` | `private` | only invited players can join |
| `friends_only` | `friends` | host's friends can see/join |
| `friends_of_friends` | `fof` | friends and friends-of-friends can see/join (default) |

The host builds MPSD properties through bedrock-protocol's `createWorldProperties()` and layers the
NetherNet fields upstream omits: `SupportedConnections[].PmsgId` comes from the `pmid` claim of the
Minecraft services token (MCToken) — not a random UUID — and `properties.custom.nonces[xuid]` is
written when each member joins (the session nonce the client sends in its login). SDP answers get
`a=identity`.

Useful fields after `listen()`:

- `server.sessionName` — MPSD session GUID
- `server.pmsgId` — host PlayerMessaging GUID
- `server.invite(gamertagOrXuid)`
- `server.setJoinability(value)`

## Lifecycle

`server.close(reason)` disconnects players, closes the HTTP listener, the signalling WebSocket
and leaves the Xbox session. `listen()` is idempotent; `close()` is safe to call twice.
