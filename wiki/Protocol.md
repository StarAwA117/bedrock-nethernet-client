# Protocol

Mojang does not document the Xbox Live signalling path. What follows was recovered from
`libminecraftpe.so` (1.26.60) and from captures of a real client joining a room.

## How a client reaches a room

```
  1. GET  client.discovery.minecraft-services.net  -> activity handles of your social graph
     PUT  session directory                        -> joinSession + setActivity
     (the session document then carries custom.nonces[our xuid] and SupportedConnections[])

  2. wss://<signalling>/ws/v1.0/messaging/connect (JSON-RPC)
       Signaling_WebRtc_v1_0   { toPlayerId: peer PmsgId, ... SDP }
       Signaling_TurnAuth_v1_0 -> TURN credentials
     toPlayerId is a System.Guid; a u64 is rejected with -32602.

  3. WebRTC: DTLS for confidentiality, two data channels for frames
       ReliableDataChannel    ordered
       UnreliableDataChannel  unordered, maxRetransmits 0

  4. Bedrock login over that channel: network_settings -> login -> handshake -> packs -> start_game
```

Key facts:

| Item | Value |
| --- | --- |
| ConnectionType for NetherNet | `7` (a 1.26.51 host advertised `3`; match on the NetherNetId, not the type) |
| Addressing | `toPlayerId` = peer **PmsgId**, outbound only; inbound `From` is rewritten back to the room's u64 |
| Batch header | none — `batchHeader = null`, confidentiality comes from DTLS |
| Compression | `none` from 1.19.30 |
| Max frame | 10 000 bytes; the first byte is the number of remaining segments |

## Session nonce

Joining a session makes the directory publish a nonce for our xuid:

```
properties.custom.nonces = { "<xuid>": "<16 hex>" }
```

It must be sent as client-data `Nonce`. Without it the host rejects the login with
`reason=136 nonce_missing`. The nonce is issued by *joining the session* — a client that connects
straight to the room's `nethernetId` / `pmsgId` never receives one, which is why that path is
generally rejected.

## Identity in an SDP answer (`a=identity`)

A server answering `POST /v1/join/{clientNetworkId}` must add an identity attribute:

```
a=identity <base64url(JWS)>
```

The envelope is `{ idp: { domain, protocol: 'default' }, assertion: { token, fingerprints } }`,
where `fingerprints` is a **detached JWS** (`header..signature`, payload omitted) and the payload is
rebuilt from canonical JSON:

```json
{"fingerprint":[{"algorithm":"sha-256","digest":"<sha256 of the certificate>"}]}
```

It is inserted after `a=fingerprint` and before the first `m=` line. The signature is ES384 with
**raw R‖S** (96 bytes), not DER — a DER signature is rejected by every standard JWS verifier.

A self-signed certificate chain is enough: the game shows a "not invited" prompt only if the
assertion itself is malformed.

## External servers before 1.26.60

Older clients reach an IP:port server over RakNet (UDP). Since 1.26.60 a client sends no UDP at all
to an external server: it uses NetherNet HTTP signalling instead, which is why a RakNet listener
never sees a modern client. The relay picks the transport from the version for exactly this reason.

## Version table

`minecraft-data` and `bedrock-protocol` decide what exists; this package builds no packet schema of
its own, so a new game version only needs those two upgraded.

| Version | Protocol | Notes |
| --- | --- | --- |
| 1.26.60 | 2225 | |
| 1.26.66 | 2225 | same schema as 1.26.60 |
| 1.26.70 | 2259 | adds `chat`, the online-music packets, `virtual_container_open/close`, removes `add_volume_entity` / `remove_volume_entity`; `text` gained a `queue` field |

The packets this package builds — `command_request`, `text` (`chat` body), `resource_packs_info`,
`resource_pack_client_response`, `set_local_player_as_initialized` — are byte-identical under
`1.26.60` and `1.26.70`, which is what `test/versions.test.js` pins.

A room that advertises a protocol this build does not know resolves to `null` rather than the
newest known version: guessing would apply the wrong schema, and every packet would then fail to
parse.

## Upstream differences

| # | Change | Why |
| --- | --- | --- |
| 1 | `RoomSignal` forces `protocol='jsonrpc'` | the legacy `/ws/v1.0/signaling/{id}` path does not exist in the binary; upstream loses 15 s to it on every join |
| 2 | outbound `toPlayerId` is the peer **PmsgId**, inbound `From` is rewritten to the room u64 | a u64 is rejected with `-32602`; without the inbound rewrite nethernet drops every signal |
| 3 | `SupportedConnections` is read in full | upstream keeps only `NetherNetId`, losing `PmsgId` (needed for addressing) and `RakNetGUID` |
| 4 | the session nonce is read and injected as client-data `Nonce` | otherwise the host kicks with `reason=136 nonce_missing` |
| 5 | `player_auth_input` is sent about 20×/s after spawning | the host never advances our simulation otherwise, so our entity cannot be hit and the bot looks idle; the position is echoed from the host, never simulated locally |
| 6 | relay `clientbound` listeners can replace `data.params` | upstream captures the values before emitting, so a server→client rewrite was silently dropped |
| 7 | the relay's own client keeps answering the room for the whole session | upstream swaps `readPacket` for a plain forward at `join`, which leaves the room waiting on a resource-pack answer until it times out |
| 8 | the world is acknowledged on `start_game`, not on `play_status{player_spawn}` | some hosts never send `player_spawn`, and then nothing acknowledges the world; `start_game` carries the entity id, and a guard keeps both paths to a single packet |
| 9 | the pack exchange is answered with `have_all_packs` | upstream answers `completed`, which asks the host for the pack list and waits for the packs themselves; claiming they are installed ends the exchange in one packet |