# Contributing

## Setup

```bash
npm install
npm test
```

The suite is offline: Xbox authentication is faked and WebRTC runs over the loopback interface.
`NETHERNET_E2E=1 npm test` also runs the RakNet end-to-end relay test, which needs a real RakNet
backend ([jsp-raknet](https://www.npmjs.com/package/jsp-raknet) or `raknet-native`).

Chinese and English are both fine in issues and pull requests.

## Ground rules

1. **Do not invent protocol behaviour.** Packet sequences come from a capture or from
   `libminecraftpe.so`; when something is unclear, open an issue instead of guessing. A wrong field
   length desynchronises a whole batch and looks like an unrelated bug three packets later.
2. **Reuse upstream.** Authentication, framing, serialisation and the client lifecycle belong to
   [bedrock-protocol](https://github.com/PrismarineJS/bedrock-protocol). This package changes the
   transport and signalling layers, and the handful of places where a room needs something a plain
   server does not (see [wiki/Protocol.md](wiki/Protocol.md#upstream-differences)).
3. **Untouched packets are forwarded as their original bytes.** Re-encoding is only for packets a
   listener changed: `crafting_data` and `player_list` are not byte-stable.
4. **Never commit account material.** `credentials.json`, `nethernet-identity.pem`, logs and raw
   captures are in `.gitignore`. Replace gamertags with `Steve` and xuids with `0000000000000000` in
   tests and issues.
5. **Every queue has a ceiling.** Anything that parks packets for a peer that is not answering must
   count its bytes against `maxHeldBytes`, or a stalled peer turns the relay into an unbounded
   buffer.

## Style

- `standard`-ish: two spaces, no semicolons, single quotes.
- Comments explain *why* (the capture, the field, the failure it prevents), never *what*.
- No `console.log` in `src/`: use `debug` under a `nethernet-client:<area>` namespace.

## Pull requests

Keep the diff focused, say what you verified, and update `wiki/` when options or behaviour change.
