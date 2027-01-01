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
| `gamemode` | `survival` | `survival` / `creative` / `adventure` / `spectator` |
| `nethernet.networkId` | random u64 | NetherNetId of the server |
| `nethernet.identityFile` | `nethernet-identity.pem` | server P-384 key (`false` = ephemeral) |
| `nethernet.identityDomain` | `nethernet-server` | `idp.domain` in the SDP answer |
| `nethernet.verifyOfferIdentity` | `false` | validate the client's `a=identity` assertion (`true` or a custom function) |
| `nethernet.lan` | `false` | also answer UDP 7551 LAN discovery requests |
| `minimalWorld` | `false` | optional bootstrap: answer resource packs and send a mostly-empty `start_game` (void world; no chunks) |

Keep `nethernet-identity.pem` stable: over plaintext HTTP the game pins the public key (TOFU), so
changing it prompts every player again. `minimalWorld: true` is only a login/world bootstrap for
custom servers; a world provider or [Relay](Relay.md) should replace it for real gameplay.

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

The host writes `properties.custom.nonces[xuid]` when a member joins (the session nonce the
client must send in its login), advertises `SupportedConnections[].NetherNetId` and `PmsgId`, and
injects `a=identity` into its SDP answers.

Useful fields after `listen()`:

- `server.sessionName` — MPSD session GUID
- `server.pmsgId` — host PlayerMessaging GUID
- `server.invite(gamertagOrXuid)`
- `server.setJoinability(value)`

## Lifecycle

`server.close(reason)` disconnects players, closes the HTTP listener, the signalling WebSocket
and leaves the Xbox session. `listen()` is idempotent; `close()` is safe to call twice.
