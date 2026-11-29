Development-only helpers, not part of the package.

- `httpSniff.js` — prints the HTTP signalling a game client sends to an "external server" address.
  Start it on the port the game is pointed at, then join from the game.
- `raknetProbe.js` — replays a vanilla RakNet open against a RakNet relay, for the pre-1.26.60 path.

Neither is published (`package.json` → `files`).
