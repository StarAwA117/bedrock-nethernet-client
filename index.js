'use strict'
// Copyright (C) 2026 StarAwA117
//
// This file is part of bedrock-nethernet-client, free software under the GNU General Public
// License v3.0 or later; see LICENSE. It is distributed in the hope that it will be useful, but
// WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A
// PARTICULAR PURPOSE.
//
// NetherNet client for Minecraft Bedrock Edition, built on `bedrock-protocol`.
//
// Join Xbox Live rooms over session signalling (reverse-engineered): activity-handle
// discovery, PmsgId addressing and the session nonce are handled for you, and `Relay`
// forwards vanilla RakNet clients for debugging.
//
// Online-only: `offline: true` is rejected by construction. Realms are unsupported.
//
// Everything else (auth, discovery, nonce, ICE, signalling internals) stays in `src/`
// and remains requireable by path, mirroring how bedrock-protocol is consumed.

const { NetherNetClient: Client } = require('./src/client')
const { createClient } = require('./src/createClient')
const { NetherNetRelay: Relay } = require('./src/relay')
const { NetherNetServer: Server } = require('./src/server')
const { createServer } = require('./src/createServer')
const { attachMinimalWorld } = require('./src/minimalWorld')

module.exports = {
  // Entry points — same shape as bedrock-protocol
  Client,
  createClient,
  Relay,
  Server,
  createServer,
  attachMinimalWorld
}
