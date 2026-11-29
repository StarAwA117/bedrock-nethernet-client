# Relay

```
game client ──HTTP signalling──▶ Relay (NetherNet server)  ──session signalling──▶ Xbox Live room
                                     │
                                     └── its own client, one per player
```

The relay accepts a normal game client and forwards everything into a room. Because each side is a
full login conversation, the relay runs two of them: the game logs into the relay, and the relay's
own client logs into the room.

## Options

| Option | Default | Description |
| --- | --- | --- |
| `host` / `port` | `0.0.0.0` / `19132` | Where the game connects. NetherNet signalling is **TCP**. |
| `destination` | — | The room: `{ hostName }`, `{ room }`, `{ world }`, or `{ host, port, transport: 'raknet' }` for a plain server. |
| `credentials` | — | Account used to join the room. |
| `version` | `1.26.60` | Also picks the transport: `>= 1.26.60` speaks NetherNet, older versions RakNet. |
| `transport` | from `version` | Force `'nethernet'` or `'raknet'`. |
| `offline` | `false` | Accept self-signed logins from the **game** only; the room always authenticates normally. |
| `maxHeldBytes` | `33554432` | Cap on packets parked for a peer that is not answering. Chunks are dropped first. |
| `downstreamTimeoutMs` | `30000` | A game that stays silent this long after joining is disconnected instead of buffered forever. Doubled while the room is still delivering `start_game`. |
| `upstreamConnectTimeout` | `45000` | Deadline for the relay's own client to reach the room. |

## Packet routing

The two login conversations must never mix. Four sets decide that, all by packet name:

| Set | Contents | Rule |
| --- | --- | --- |
| room-only | `network_settings`, `server_to_client_handshake` | Consumed by the relay's own client, never forwarded to the game. A second `network_settings` re-frames the game's connection; another handshake makes it decrypt with the wrong key. |
| game-only | `request_network_settings`, `login`, `client_to_server_handshake`, `resource_pack_client_response` | Consumed by the relay, never forwarded to the room. Forwarding them makes the room see a second login and close with `unexpected_packet`. |
| held until `start_game` | `level_chunk` | The vanilla client drops chunks that arrive before it has the world; they are released 500 ms after `start_game`. |
| held until the pack exchange ends | everything else from the room | A vanilla server sends `resource_packs_info`, the client answers, then the stack, then it answers again, and only then `start_game`. Rooms that skip the stack would crash the native client, so the relay supplies an empty one and holds the world until the game has answered (3 s timeout). |

Filtering happens **before** queueing, in both directions. The room takes 20–45 s to dial, and a
queued login packet would otherwise be flushed into the room later as a second login.

Ordering:

```
C->S request_network_settings
R->G network_settings          (relay's server side answers)
R->G server_to_client_handshake
R->G play_status
R->G resource_packs_info       (from the room)
C->S resource_pack_client_response
R->G resource_pack_stack       (empty, supplied by the relay when the room skips it)
S->C start_game                (held until the exchange finished)
R->G start_game
R->G level_chunk ...           (released 500 ms after start_game)
```

## Rewriting traffic

```js
relay.on('connect', player => {
  player.on('clientbound', data => {        // room -> game
    if (data.name === 'text') data.params = { ...data.params, message: '<' + data.params.message }
  })
  player.on('serverbound', data => {        // game -> room
    if (data.name === 'command_request') data.canceled = true
  })
})
```

- Return values are ignored; edit `data.params` (or replace it) instead.
- A packet nobody touched is forwarded as its **original bytes**. Re-encoding a large packet such
  as `crafting_data` is not guaranteed to be byte-identical, so only edited packets are rebuilt.
- Packets up to 64 KB are compared by value, so an in-place edit is noticed. Larger ones are
  compared by identity: `data.params = {...}` is noticed, `data.params.field = x` is not — set
  `des.modified = true` (the second listener argument) for those.
- `des.canceled = true` drops the packet. `des.fullBuffer` is the raw frame.
- A shape protodef cannot serialise is reported as a `packetModifyError` event and the original
  values are retried, so one bad edit cannot break a handshake.

## Buffering limits

Four queues park packets while the other side is absent: `downQ` (room before the game joins),
`upQ` (game before the room is dialled), `worldQueue` (world before the pack exchange), and
`chunkCache` (chunks before `start_game`). All of them share one byte budget (`maxHeldBytes`).
Dropping chunks is safe: the client asks for them again through `request_chunk_radius`.

## Events

| Event | Args | Meaning |
| --- | --- | --- |
| `connect` | `player` | A game connected. Attach packet hooks here. |
| `join` | `player`, `client` | The room connection exists (ICE finished). |
| `msaCode` | `{ verification_uri, user_code }` | The relay's account needs a device-code sign-in. |
| `kick` | `player`, `reason` | The room kicked the relay's client. |
| `error` | `Error` | Fatal. |