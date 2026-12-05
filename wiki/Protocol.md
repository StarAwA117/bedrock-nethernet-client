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

`minecraft-data` and `bedrock-protocol` decide what exists. Both ship 1.26.60 (protocol **2225**);
the Mojang documentation for 1.26.60 and 1.26.66 is byte-identical over all 1014 schema files, so a
1.26.66 client works when the package is told `version: '1.26.60'`.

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
| 8 | a room client does not spawn unless asked (`autoInitPlayer` defaults to false) | a client that spawns is a player in the world — announced, simulated, expected to send input — which is not what "join a room and read packets" means |
| 9 | the pack exchange is answered with `have_all_packs` (`skipResourcePacks`) | an add-on pack is megabytes of chunks for something a bot never renders; claiming the packs are installed ends the exchange in one packet |
| 10 | server-driven UI packets are dropped (`muteServerUi`) | a Script API world opens modal forms, toasts and titles, can `transfer` the session away, and labels clients through the scoreboard; a bot that only reads chat wants none of that |
| 11 | only the packets a non-spawning client needs are sent (`minimalSteps`) | the cache announcement, chunk radius, latency answers and input ticks exist to be simulated; each is a step a server can observe |
| 12 | the post-login flow is upstream's `connect()` logic, unchanged | latency echo, cache announcement, chunk radius and the old-version keepalive have exactly one implementation; `minimalSteps` decides whether they leave the client, so there is no second copy of that decision |
| 13 | the world is acknowledged on `start_game`, not on `play_status{player_spawn}` | some hosts never send `player_spawn`, and then nothing acknowledges the world; `start_game` carries the entity id, and a guard keeps both paths to a single packet |