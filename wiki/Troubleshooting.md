# Troubleshooting

Set `DEBUG='nethernet-client:*'` to see the decisions the package makes. Nothing is printed by
default except a device code, and only when nobody listens for `msaCode`.

## The join never completes

| Symptom | Cause |
| --- | --- |
| `no joinable room hosted by "X"` | The host is not in a world, the room is private, the gamertag is wrong, or the protocol does not match. Discovery only sees your own activity handles, never a global search. |
| `-32602` from the signalling server | `toPlayerId` was sent as a u64; it must be the peer PmsgId. Fixed in this package — check that `bedrock-protocol` is the expected version. |
| `connecterror:14` | No CONNECTRESPONSE within `nethernet.responseTimeoutMs`. |
| `connecterror:9` | ICE did not reach `connected` within `nethernet.inactivityTimeoutMs`; TURN relays legitimately need more than upstream's 5 s. |
| `Connect timed out` | `connectTimeout` fired. It covers signalling + TURN + ICE, so 9 s (upstream's default) is too short for a cross-network room; this package defaults to 45 s. |
| `reason=136 nonce_missing` | The session was never joined, so no nonce was issued. Use `hostName` or `room: { sessionName }`, not `room: { nethernetId, pmsgId }`. |
| `operation timed out` while joining the session | IPv6 is promised by DNS but unroutable. The package probes and forces IPv4; with `DEBUG` you can see `forcing IPv4 before the retry`. |

## The relay is up but the game stalls

| Where the game stops | What to look at |
| --- | --- |
| "Connecting to the multiplayer server" | The game never received `network_settings`. The relay's server side must handle the game's login; `DEBUG` shows `C->S request_network_settings` followed by `S->C network_settings`. |
| "Locating the server" | The pack exchange did not finish. The room's `resource_packs_info` must reach the game and `resource_pack_stack` must follow. If the room sends no packs a native client may also log missing geometry assets — that content mismatch is the room's, not the relay's. |
| The room disconnects with `unexpected_packet` | A second login reached the room (a game-side login packet was queued before the room was dialled and flushed later — both directions must filter **before** queueing), or a game packet was sent before `start_game`. Check the order of `C->S` packets: nothing but the login belongs before `start_game`. |
| `disconnect` with an empty `message` | Always read `reason`: `{"reason":"unexpected_packet","message":""}` names the cause that the message leaves out. Log the whole packet, not `message`. |
| The room disconnects with `invalid_command_request_packet` | A command was forwarded that the room rejects, e.g. a relay-only command such as `/.fly` was not cancelled. |
| The game freezes or crashes right after "Locating the server" | `start_game` arrived while the client was still in the pack state machine. The relay holds the world until the exchange finishes; check the timeout if a client never answers. |

## Commands do not appear in the chat bar

A command only completes in the chat bar if its parameters can be derived by the client. A shape
the client cannot resolve makes it log `Missing rule derivation … SYMBOL_ERROR` and drop the whole
command; the client then sends the typed text as **chat**, and the room answers "unknown command".

Use parameter shapes a real client sends:

| Kind | Parameter |
| --- | --- |
| boolean toggle | an enum that holds only `true` / `false` (`enums[].name === 'Boolean'`) |
| free word | `value` with `valid` |
| number | `float` / `int` with `valid` |
| player selector | `target` with `valid` |
| free text (greedy) | `message`, sent as the raw number **68** — not the `55` some schema files map it to |
| string | `string` **only** together with `enum` / `soft_enum`, never with `valid` |

Copy the descriptor from a native command in the same `available_commands` packet instead of
building one: the per-version spelling differs, and an entry cloned from a native command is
always resolvable.

## Memory

The relay caps everything it parks for an absent peer (`maxHeldBytes`, 32 MB by default) and closes
a game that stays silent (`downstreamTimeoutMs`). If `DEBUG` shows
`holding more than 32MB for a peer that is not answering`, the other side has stopped responding:
raise the cap only if the peer is genuinely slow, otherwise find out why it stopped.

## A frame the schema cannot read

A host may announce a packet this build has never seen — `server_script_debug_drawer` is a live
example, where protodef fails with `Missing characters in string, found size is 297 expected size
was 536870972`. Upstream *emits* `error` for that, which with no listener throws out of the
transport callback and kills the process, and with one is a failure reported to code that cannot
act on it.

So the client swallows the event itself (`src/skipUnreadable.js`): the frame is dropped, counted in
`client.skippedPackets`, and mentioned under `DEBUG='nethernet-client:*'`. `failed.json` is not
written either — a room that keeps announcing unknown packets would leave one behind after another.
Anything that is not a partial read is still reported normally.

If every packet from a room fails, the schema and the host disagree about the version: check that
`version` matches what the room speaks (1.26.60 and 1.26.66 share one protocol).

## Packet decode failures

`DEBUG` prints `undecodable frame (NB, first bytes …)`. Such a frame is forwarded unchanged rather
than dropped, so one bad packet does not end the session. A *persistent* failure on the same packet
name means the schema and the game disagree — check that `minecraft-data` is new enough for the
version, and that any hand-edited `protocol.json` entries are still correct.

## Running the tests

```bash
npm test                  # everything that runs without sockets
NETHERNET_E2E=1 npm test  # also the RakNet end-to-end relay test
```

The whole suite is offline: Xbox authentication is faked, WebRTC runs over the loopback interface.
`test/relayModify.test.js` is opt-in because it needs a real RakNet backend (both `jsp-raknet` and
`raknet-native` are optional peers of bedrock-protocol) and a UDP loopback that behaves like a real
one; the routing it covers is also pinned by `test/packetRouting.test.js` without sockets.

`test/schemaPatch.test.js` reports whether the local `minecraft-data` carries the recipe `extra`
patch (see [Protocol.md](Protocol.md)); on a stock install it skips.

## Known limits

- **Realms are unsupported**: a Realm join response carries no `SupportedConnections[].PmsgId`, and
  NetherNet cannot be addressed without one.
- **Discovery sees only your activity handles** — your Xbox social graph, not a gamertag search.
  Seeing a session does not mean you may join it.
- **No STUN is configured**, so only host candidates (LAN IPv4 / global IPv6 / CGNAT) are exchanged
  unless Xbox supplies TURN credentials for the session.
- **This package depends on bedrock-protocol internals** (`src/handshake/*`, `src/transforms/*`,
  `src/nethernet/*`), so on upgrade re-check `src/client.js#init()` and `#connect()`.