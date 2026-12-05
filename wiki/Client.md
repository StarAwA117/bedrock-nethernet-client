# Client

`createClient(options)` returns a `NetherNetClient`, which extends bedrock-protocol's `Client`, so
`write` / `queue` / `on('packet')` / `disconnect()` behave exactly like upstream.

## Options

| Option | Default | Description |
| --- | --- | --- |
| `hostName` | — | Host gamertag. The room is resolved from your activity handles and throws when none matches. **Not `host`** — that is bedrock-protocol's server address and reaches the UDP layer. |
| `room` | — | A room given directly: `{ sessionName }` (joined, which also issues the session nonce) or `{ nethernetId, pmsgId }` (used as-is, no lookup, generally rejected with `nonce_missing`). |
| `world` | — | Upstream's own shape (`{ pickSession }`), passed straight through. |
| `version` | session's protocol | `'1.26.60'` or `'26.60'`; must exist in bedrock-protocol's `Versions` table. |
| `credentials` | — | Credential file. Reused when it exists, created on the first sign-in; omit to sign in every run. |
| `authflow` / `onMsaCode` | — | Passed through to bedrock-protocol's online auth. |
| `autoInitPlayer` | `false` | **Defaults to off here** (upstream defaults to on). Joins the room without entering the world: no `set_local_player_as_initialized`, no `spawn`, no "joined the game" announcement. Set `true` to behave like a real player. |
| `respondToPacks` | `true` | Answer the pack exchange at all. `false` leaves it to the caller — for something that has to see or rewrite those packets (a relay does this itself). The rest of the post-login flow still runs. |
| `skipResourcePacks` | `true` | Answer `resource_packs_info` with `have_all_packs`, so the room sends no `resource_pack_data_info` / `resource_pack_chunk_data` at all. A bot never renders the add-ons those megabytes are for; `false` runs the normal exchange but still does not download. |
| `minimalSteps` | `true` | Send only what a non-spawning room client needs. An allowlist at the `write`/`queue` boundary drops `client_cache_status`, `client_cache_blob_status`, `request_chunk_radius`, `network_stack_latency`, `tick_sync`, `emote`, `interact`, `inventory_transaction` and friends: every one of them exists to be simulated, and each is something a server can observe. Extend with `{ allow: ['client_cache_status'] }` for an experiment; the relay keeps it off. |
| `muteServerUi` | `true` | Drop the packets a Script API world uses to drive the client's UI: `modal_form_request` (a dialog blocks until answered), `toast_request`, `set_title`, `show_credits`, `boss_event`, `transfer` (would end the session), `player_fog`, the `camera_*` family, and the scoreboard (`set_display_objective`, `set_score`, `remove_objective`, `set_scoreboard_identity`) which is a common way to label clients. Chat and movement are never touched. The filter reads the packet id only, so it costs nothing per packet. The relay sets this to `false`: it has to forward everything. |
| `sessionNonceTimeoutMs` | `10000` | How long to wait for `custom.nonces[our xuid]`. |
| `connectTimeout` | `45000` | Outer deadline covering signalling, TURN auth and ICE. |
| `nethernet.networkId` | from `worldAuthenticate` | Our NetworkID (u64). |
| `nethernet.peerPmsgId` | from the session | Peer PmsgId (a `System.Guid`); read automatically for `hostName` / `room.sessionName`. |
| `nethernet.responseTimeoutMs` | `45000` | Waits for CONNECTRESPONSE; upstream's 15s produces `connecterror:14`. |
| `nethernet.inactivityTimeoutMs` | `45000` | Waits for ICE to become `connected`; upstream's 5s produces `connecterror:9`. |

## Events

| Event | Args | Meaning |
| --- | --- | --- |
| `msaCode` | `{ verification_uri, user_code }` | Device-code sign-in. Emitted by `createClient`; nothing is printed unless nobody listens. |
| `join` | — | Login finished (`server_to_client_handshake`, or `play_status` when the server skips encryption). **The world has not been delivered yet** — see below. |
| `spawn` | — | In the world. Never fires with `autoInitPlayer: false`. |
| `packet` | `{ data, fullBuffer }` | Every decoded packet, both directions. |
| `<packet name>` | `params` | Per-packet events, e.g. `on('text')`. |
| `kick` | disconnect params | The server refused us. |
| `error` | `Error` | The join failed. |
| `close` / `transportClose` | reason | Session over. |

## When it is safe to send

`join` fires as soon as the login handshake completes, which is *before* the room sends `play_status`,
the resource packs and `start_game`. A game packet in that window is an `unexpected_packet` and the
room closes the session with an empty message:

```
C->S command_request          <- too early
S->C play_status
S->C resource_packs_info
S->C disconnect {"reason":"unexpected_packet","message":""}
```

Wait for `start_game` before sending anything that is not part of the login. It arrives even with
`autoInitPlayer: false`, so this works for a client that never spawns:

```js
client.once('start_game', () => {
  client.queue('command_request', { /* ... */ })
})
```

`spawn` is the other safe point, but it only fires when the client actually enters the world.

## Sending packets

`queue` batches a packet into the next tick batch, `write` sends immediately. Both take
`(name, params)` and use minecraft-data's schema for the version you selected.

```js
client.queue('command_request', {
  command: 'me hi',                 // what a chat-typed `/me hi` produces, without the slash
  origin: {
    type: 'automationplayer',       // what the game itself sends for a chat command
    uuid: randomUUID(),             // fresh per command
    request_id: randomUUID(),
    player_entity_id: 0n            // li64: a BigInt, not a number
  },
  internal: false,
  version: 'latest'
})
```

A `player` origin (your own uuid plus your runtime entity id) is accepted by the schema but is what
the client sends for a command it could **not** parse, and rooms answer it with "unknown command".
Prefer `automationplayer`.

### BigInt fields

64-bit fields are `BigInt` on the wire. Passing a `Number` throws `SizeOf error`:

| Field | Type |
| --- | --- |
| `command_request.origin.player_entity_id` | `li64` |
| `move_player.tick`, `mob_effect.tick` | `varint64` |
| `update_abilities.entity_unique_id` | `li64` |
| `move_player.runtime_id`, `command_request` command strings' runtime ids | `varint` (Number) |

### Text / chat packets

minecraft-data models the `text` packet's body variant key as a three-value `category` enum, while
the game uses the message type as that key. Building the params by hand therefore yields key `0`
(raw) with member type `1` (chat), and the server closes with
`packet_violation_warning { packet_id: 9, reason: "Invalid enum value" }`.

The key must equal the type:

```js
client.queue('text', {
  needs_translation: false,
  category: 'authored',        // the wire key the game sends for `chat`
  type: 'chat',
  source_name: '',
  message: 'hello',
  xuid: '',
  platform_chat_id: '',
  has_filtered_message: false,
  filtered_message: ''
})
// wire: 09 00 01 01 00 02 <msg> 00 00 00
```

## Closing

`client.close()` (or `disconnect(reason)`) tears down the session. A session can also end from the
host leaving, which arrives as `transportClose`.