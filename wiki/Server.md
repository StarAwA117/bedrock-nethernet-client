# Server

`Server` / `createServer` mirror `bedrock-protocol`'s server API for both NetherNet propagation
modes. Login, encryption, serializers and `ServerPlayer` events are upstream bedrock-protocol;
this package only replaces the transport.

```js
const { createServer } = require('bedrock-nethernet-client')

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
| `difficulty` | `normal` | `peaceful` / `easy` / `normal` / `hard` (or 0–3) |
| `hardcore` | `false` | hardcore flag for advertisement/start_game/Xbox world |
| `seed` | `0` | world seed sent by auto mode |
| `spawnPosition` | `{x:0,y:64,z:0}` | initial spawn point |
| `enableCommands` | `true` | allow commands in minimal world |
| `achievementsDisabled` | `true` | achievements flag in minimal world |
| `broadcastToLan` | `false` | LAN broadcast flag in start_game |
| `levelId` | world name | level id for minimal world / Xbox custom properties |
| `permissionLevel` | `member` | `visitor` / `member` / `operator` / `custom` |
| `worldType` | `Survival` | Xbox MPSD `worldType` string |
| `editorWorld` / `isEditorWorld` | `false` | editor world flag |
| `onlineCrossPlatformGame` | `true` | Xbox cross-platform flag |
| `crossPlayDisabled` | `false` | Xbox cross-play disabled flag |
| `lanGame` | `true` | Xbox LAN game flag |
| `titleId` / `transportLayer` | `0` / `2` | Xbox custom metadata overrides |
| `chunkRadius` | `4` | chunk radius packet sent by minimal world |
| `serverChunkTickRange` | `4` | start_game tick range |
| `conLog` | upstream debug | optional logger for Server connection events |
| `nethernet.networkId` | random u64 | NetherNetId of the server |
| `nethernet.webrtcBackend` | `wrtc` | `wrtc`, `werift` or `auto` |
| `nethernet.iceServers` | — | optional STUN/TURN list for WebRTC |
| `nethernet.answerTimeoutMs` | `30000` | SDP answer deadline |
| `nethernet.identityFile` | `nethernet-identity.pem` | server P-384 key (`false` = ephemeral) |
| `nethernet.identityDomain` | `nethernet-server` | `idp.domain` in the SDP answer |
| `nethernet.verifyOfferIdentity` | `false` | validate the client's `a=identity` assertion (`true`, object policy or custom function) |
| `nethernet.lan` | `false` | also answer UDP 7551 LAN discovery requests |
| `auto` | `true` | automatic join/world flow (resource packs, start_game, registry, chunks, spawn). `false` disables all automatic world packets so the caller drives login/world. Also accepts an object overriding `gamemode`, `difficulty`, `hardcore`, `seed`, `spawnPosition`, `enableCommands`, `achievementsDisabled`, `broadcastToLan`, `levelId`, `permissionLevel`, `chunkRadius`, `serverChunkTickRange` |

Keep `nethernet-identity.pem` stable: over plaintext HTTP the game pins the public key (TOFU), so
changing it prompts every player again. `auto: true` is only a login/world bootstrap for
custom servers; a world provider or [Relay](Relay.md) should replace it for real gameplay. Auto mode data is a 1.26.70 (protocol 2259) snapshot; matching protocol-2259 clients (including 1.26.71 rooms) worked, but future protocol changes need a refreshed snapshot.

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
