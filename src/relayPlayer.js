'use strict'
/**
 * RelayPlayer — the MITM layer between the game and the room.
 *
 * Upstream `bedrock-protocol` already provides everything structural: `Player`/`Connection` do the
 * framing, encryption and login, `Relay` does the queueing contract (`downQ` before the game
 * joins, `upQ` before the room does). This file only adds what upstream cannot know:
 *
 *   1. two login conversations stay apart  (UPSTREAM_ONLY / DOWNSTREAM_ONLY)
 *   2. a packet nobody changed is forwarded byte for byte (re-encoding is not byte-stable)
 *   3. a packet this schema cannot parse is forwarded anyway instead of killing the session
 *   4. a dead peer is noticed, because WebRTC has no timeout of its own
 *
 * Both directions follow the same shape: decode → filter → (listeners) → queue or send.
 */
const debug = require('debug')('nethernet-client:relayplayer')
const { isDebug } = require('bedrock-protocol/src/datatypes/util')
/** Packets parked for an absent peer are capped at this many bytes. */
const DEFAULT_MAX_HELD_BYTES = 32 * 1024 * 1024

/** JSON-safe snapshot of params: null when the value cannot be compared this way (BigInt, …). */
function snapshotParams (params) {
  try {
    return JSON.stringify(params)
  } catch {
    return null
  }
}

// The relay authenticates to the room with its own client, so the room's login conversation
// belongs to that session only. A second `network_settings` resets the game's framing and another
// client's `server_to_client_handshake` makes it decrypt with the wrong key.
const UPSTREAM_ONLY = new Set(['network_settings', 'server_to_client_handshake'])

// The mirror image: these are the game's own login steps *with this relay*. The relay's client
// already performed them against the room, so forwarding them makes the room see a second login
// and close the connection with `unexpected_packet`.
const DOWNSTREAM_ONLY = new Set([
  'request_network_settings',
  'login',
  'client_to_server_handshake',
  'resource_pack_client_response'
])

/** Chunk packets that arrive before `start_game` are dropped by the vanilla client. */
const CHUNK_DELAY_MS = 500

/**
 * The pack handshake the game expects, answered on the room's behalf.
 *
 * A vanilla server sends `resource_packs_info`, the client answers, then the server sends
 * `resource_pack_stack` and the client answers again; only then comes `start_game`. Our room
 * performs that exchange with *its own* client, and some current rooms skip the stack packet
 * entirely — forwarding `start_game` while the game is still in the pack state machine crashes the
 * native client. So the relay supplies the missing stack and holds the world until the game has
 * finished the exchange (with a timeout, so a client that never answers cannot stall the session).
 */
const EMPTY_PACK_STACK = {
  must_accept: false,
  resource_packs: [],
  game_version: '',
  experiments: [],
  experiments_previously_used: false,
  has_editor_packs: false
}
const PACK_TIMEOUT_MS = 3000

/**
 * Hard ceiling for packets held back for the game (world queue + chunk cache).
 *
 * Without it a game that stops answering — a crash, or a stall in the pack handshake — makes the
 * relay buffer the room's entire stream, which grows without bound (a single world burst is tens
 * of megabytes, and the room keeps streaming). Dropping chunks is safe: the client asks for them
 * again through `request_chunk_radius`.
 */

function modifyingRelayPlayer (Base) {
  return class ModifyingRelayPlayer extends Base {
    constructor (...args) {
      super(...args)
      this.chunkCache = []
      this.packsSentStack = false // we answered the game's pack response with a stack
      // The gate is *closed* only once a pack exchange has actually started. Servers that never
      // send `resource_packs_info` (offline/test backends, some proxies) would otherwise have the
      // whole world held for ever.
      this.packsDone = true
      this.worldQueue = [] // packets held until it did
      this.packTimer = null
      this.heldBytes = 0 // bytes parked in downQ + upQ + worldQueue + chunkCache
      this.heldDropped = 0
      // WebRTC gives no reliable "peer is gone" signal: a killed game or a dropped network can
      // leave the connection object alive forever, and RakNet's timeout has no NetherNet
      // equivalent. Watch the inbound frames instead — while the game is playing it sends
      // `player_auth_input` continuously.
      this.lastFrameAt = Date.now()
      this.idleTimer = setInterval(() => {
        if (this._closed) return
        // Before the game is initialised it cannot be judged; after that a silent game is either
        // waiting for the room (dialling, 20-45s) or dead. Both need a deadline, or a game that
        // crashed while we were still buffering the world would let the room stream for ever.
        if (this.status !== 3) return
        const base = this.server?.options?.downstreamTimeoutMs ?? 30_000
        const timeoutMs = this.sentStartGame ? base : base * 2
        const idleMs = Date.now() - this.lastFrameAt
        if (idleMs < timeoutMs) return
        debug('downstream silent for %ds, closing', Math.round(idleMs / 1000))
        try { this.close('timeout') } catch { /* already gone */ }
      }, 250)
      this.idleTimer.unref?.()
      this.once('close', () => {
        clearInterval(this.idleTimer)
        clearTimeout(this.packTimer)
        clearTimeout(this.startGameTimer)
      })
    }

    /**
     * Feed a frame from the game.
     *
     * A malformed batch used to throw straight out of the transport callback, which nothing
     * catches, killing the whole process and every other player with it.
     */
    handle (buffer) {
      this.lastFrameAt = Date.now()
      this.framesIn = (this.framesIn ?? 0) + 1
      this.bytesIn = (this.bytesIn ?? 0) + buffer.length
      try {
        return super.handle(buffer)
      } catch (error) {
        debug('undecodable frame (%dB, first bytes %s): %s',
          buffer.length, buffer.slice(0, 8).toString('hex'), error.message)
        try { this.disconnect('Malformed packet') } catch { /* connection already gone */ }
      }
    }

    /**
     * Decode a packet, or `null` when this schema does not model it.
     *
     * A relay does not need to understand a packet to forward it: the game and the room speak the
     * same version, so bytes we cannot parse are still valid on the other side.
     */
    decode (packet, direction) {
      try {
        return this.server.deserializer.parsePacketBuffer(packet).data
      } catch (error) {
        this.server.deserializer.dumpFailedBuffer(packet, this.connection?.address)
        const log = direction === 'clientbound' ? this.upInLog : this.downInLog
        log(`unparsed ${direction} packet forwarded as-is:`, packet.length, 'bytes', error.message)
        return null
      }
    }

    // ---------------------------------------------------------------- room -> game

    /**
     * @param {Buffer} packet raw clientbound frame
     * @param {object|null} [preDecoded] already-decoded packet data (`null` = known unparseable).
     *   The relay decodes every frame once, to route it, and passing the result here avoids
     *   parsing a 400 KB `available_commands` twice.
     */
    readUpstream (packet, preDecoded) {
      if (this._closed) return // the game is gone; the room may still be streaming

      // Filter before queueing: the room logs in while the game is still on its way, and a queued
      // `network_settings` would later be flushed into the game, resetting its framing.
      const decoded = preDecoded !== undefined ? preDecoded : this.decode(packet, 'clientbound')
      if (decoded && UPSTREAM_ONLY.has(decoded.name)) return

      if (!this.startRelaying) {
        this.upInLog('Client not ready, queueing packet until join')
        if (this.reserve(packet.length)) this.downQ.push(packet)
        return
      }
      if (!decoded) return this.sendPacket(packet)
      // A listener (ours or the embedding script's) throwing must not swallow the packet: that is
      // indistinguishable from a broken relay — the handshake simply never reaches the game.
      try {
        this.deliver(decoded, packet)
      } catch (error) {
        debug('downstream handler failed (%s): %s', decoded.name, error?.message ?? error)
        this.sendPacket(packet)
      }
    }

    /** Decide what one decoded clientbound packet does. The only place that rule lives. */
    deliver (decoded, packet) {
      const original = { name: decoded.name, params: decoded.params }
      if (original.name === 'play_status' && original.params?.status === 'login_success') return

      // Small packets are compared by value, so an in-place edit is noticed; large ones only by
      // identity (stringifying a megabyte per packet would cost more than it saves) unless a
      // listener sets `des.modified`.
      const snapshot = packet.length <= 65536 ? snapshotParams(original.params) : null
      const inspect = this.listenerCount('clientbound') > 0 || this.listenerCount(original.name) > 0
      // One object for every event of this packet: a listener that edits a packet too large to be
      // compared by value (see above) can only be noticed through `des.modified`, so it must be
      // the same object the check below reads — not a fresh literal per emit.
      const des = { data: { name: decoded.name, params: decoded.params }, fullBuffer: packet }

      if (inspect) {
        this.emit('clientbound', des.data, des)
        if (des.canceled) return
        // Per-name events, the way bedrock-protocol's ServerPlayer emits them.
        if (this.listenerCount(des.data.name) > 0) this.emit(des.data.name, des.data.params, des)
      }

      const name = des.data.name
      const params = des.data.params
      const changed = Boolean(des.modified) ||
        name !== original.name ||
        params !== original.params ||
        (snapshot !== null && snapshotParams(params) !== snapshot)

      const entry = { packet, name, params, origName: original.name, origParams: original.params, changed }

      // Resource packs first: the game cannot take the world until it answered the pack exchange.
      if (name === 'resource_packs_info') {
        this.startPackExchange()
        return this.holdChunk(entry)
      }
      if (name === 'resource_pack_stack') {
        if (this.packsSentStack) return // we already answered with our own
        this.packsSentStack = true
        this.startPackExchange()
        return this.holdChunk(entry)
      }
      if (!this.packsDone) {
        this.hold(entry)
        return
      }
      this.holdChunk(entry)
    }

    /** The configured ceiling for packets parked for a peer that is not answering. */
    get maxHeldBytes () {
      return this.server?.options?.maxHeldBytes ?? DEFAULT_MAX_HELD_BYTES
    }

    /**
     * Park one packet in the world queue (held until the pack exchange finishes).
     *
     * @returns {boolean} false when the budget is exhausted and the packet was dropped
     */
    hold (entry) {
      if (!this.reserve(entry.packet?.length ?? 0)) return false
      this.worldQueue.push(entry)
      return true
    }

    /**
     * Reserve room in the held-packet budget.
     *
     * Every queue that parks packets for a peer that is not there yet (game not joined, room still
     * dialling, world held for the pack exchange) goes through here: without a ceiling a crashed or
     * stalled peer turns the relay into an unbounded buffer of the other side's stream.
     *
     * @returns {boolean} false when the budget is exhausted and the packet must be dropped
     */
    reserve (bytes) {
      if (this.heldBytes + bytes > this.maxHeldBytes) {
        if (this.heldDropped++ === 0) {
          debug('holding more than %dMB for a peer that is not answering; dropping packets ' +
            '(the client will request chunks again)', Math.round(this.maxHeldBytes / 1048576))
        }
        return false
      }
      this.heldBytes += bytes
      return true
    }

    /** Give budget back when a queue is flushed or a packet is dropped. */
    release (bytes) {
      this.heldBytes = Math.max(0, this.heldBytes - bytes)
    }

    /** Release the world once the game has completed the pack exchange. */
    markPacksDone () {
      if (this.packsDone) return
      this.packsDone = true
      clearTimeout(this.packTimer)
      this.packTimer = null
      const held = this.worldQueue
      this.worldQueue = []
      for (const entry of held) {
        this.release(entry.packet?.length ?? 0)
        this.holdChunk(entry)
      }
    }

    /** A pack exchange began: hold the world until the game answers, but not for ever. */
    startPackExchange () {
      this.packsDone = false
      this.armPackTimeout()
    }

    /** Never wait forever for a pack answer. */
    armPackTimeout () {
      if (this.packsDone || this.packTimer) return
      this.packTimer = setTimeout(() => this.markPacksDone(), PACK_TIMEOUT_MS)
      this.packTimer.unref?.()
    }

    /** Send now, or hold a chunk back until `start_game` has reached the client. */
    holdChunk (entry) {
      if (entry.name === 'start_game') {
        this.startGameTimer = setTimeout(() => {
          if (this._closed) return // the game left while the delay was running
          this.sentStartGame = true
          this.flushChunkCaches()
        }, CHUNK_DELAY_MS)
        this.startGameTimer.unref?.()
      } else if (entry.name === 'level_chunk' && !this.sentStartGame) {
        if (!this.reserve(entry.packet.length)) return
        this.chunkCache.push(entry)
        return
      }
      this.emitEntry(entry)
      this.flushChunkCaches()
    }

    /** Send a held or fresh entry: re-encode only when a listener changed it. */
    emitEntry (entry) {
      if (!entry.changed) return this.sendPacket(entry.packet)
      this.queueGuarded(entry.name, entry.params, entry.origName, entry.origParams, 'clientbound')
    }

    /** Chunks held back before `start_game`, released once the client has the world. */
    flushChunkCaches () {
      if (!this.sentStartGame || this.chunkCache.length === 0) return
      const held = this.chunkCache
      this.chunkCache = []
      for (const entry of held) this.release(entry.packet?.length ?? 0)
      for (const entry of held) this.emitEntry(entry)
    }

    /** Byte-for-byte forward to the game (used whenever nothing changed). */
    sendPacket (packet) {
      this.sendBuffer(packet)
    }

    // ---------------------------------------------------------------- game -> room

    readPacket (packet) {
      if (this._closed) return

      // The relay's own server side always handles the game's login (network_settings,
      // server_to_client_handshake, play_status). Upstream Relay does the same through
      // `super.readPacket`; skipping it leaves the game waiting on "connecting to the multiplayer
      // server" because it never receives `network_settings`.
      if (!this.startRelaying) return super.readPacket(packet)

      const decoded = this.decode(packet, 'serverbound')

      // The game's answer to the pack exchange: the first one is answered with the stack the room
      // never sent, the second one finishes the exchange. Never forwarded to the room.
      if (decoded?.name === 'resource_pack_client_response') {
        if (!this.packsSentStack) {
          this.packsSentStack = true
          this.queue('resource_pack_stack', EMPTY_PACK_STACK)
          this.startPackExchange()
        } else {
          this.markPacksDone()
        }
        return
      }
      if (decoded && DOWNSTREAM_ONLY.has(decoded.name)) return

      const original = decoded && { name: decoded.name, params: decoded.params }
      const snapshot = decoded && packet.length <= 65536 ? snapshotParams(original.params) : null
      const des = decoded ? { data: { name: decoded.name, params: decoded.params }, fullBuffer: packet } : null

      if (decoded && (this.listenerCount('serverbound') > 0 || this.listenerCount(decoded.name) > 0)) {
        this.emit('serverbound', des.data, des)
        if (des.canceled) return
        if (this.listenerCount(des.data.name) > 0) {
          this.emit(des.data.name, des.data.params, des)
        }
      }

      // The room is still dialling (20-45s): queue, but only what the room may see.
      if (!this.upstream) {
        this.downInLog('upstream not connected yet, queueing')
        if (this.reserve(packet.length)) this.upQ.push(packet)
        return
      }
      this.flushUpQueue()

      if (!decoded) return this.upstream.sendBuffer(packet)
      const name = des.data.name
      const params = des.data.params

      if (name === 'client_cache_status') {
        // Built here so the chunk cache setting stays ours.
        this.upstream.queue('client_cache_status', { enabled: this.enableChunkCaching })
        return
      }
      if (name === 'set_local_player_as_initialized') this.status = 3

      const changed = Boolean(des.modified) ||
        name !== original.name ||
        params !== original.params ||
        (snapshot !== null && snapshotParams(params) !== snapshot)

      if (!changed) return this.upstream.sendBuffer(packet)
      if (isDebug) {
        this.server.deserializer.verify({ data: { name, params }, fullBuffer: packet }, this.server.serializer)
      }
      this.downInLog('Relaying', des.data)
      this.queueGuarded(name, params, original.name, original.params, 'serverbound')
    }

    /** Release the queue that piled up while the room was dialling — byte for byte. */
    flushUpQueue () {
      if (!this.upQ || this.upQ.length === 0) return
      const queued = this.upQ
      this.upQ = []
      for (const packet of queued) {
        this.release(packet.length)
        try {
          this.upstream.sendBuffer(packet)
        } catch (error) {
          debug('upstream forward failed: %s', error?.message ?? error)
        }
      }
    }

    /** Release what the room sent before the game was ready — byte for byte. */
    flushDownQueue () {
      for (const packet of this.downQ) {
        this.release(packet.length)
        this.sendBuffer(packet)
      }
      this.downQ = []
    }

    /**
     * Serialise a modified packet; a shape protodef rejects is reported instead of thrown, and the
     * original values are retried so one bad edit cannot drop a handshake packet.
     */
    queueGuarded (name, params, origName, origParams, direction) {
      const target = direction === 'serverbound' ? this.upstream : this
      try {
        target.queue(name, params)
      } catch (error) {
        if (name === origName && params === origParams) throw error // nothing was modified
        this.emit('packetModifyError', { direction, name, params, error })
        try {
          target.queue(origName, origParams)
        } catch (retryError) {
          this.emit('packetModifyError', {
            direction, name: origName, params: origParams, error: retryError, originalError: error
          })
        }
      }
    }
  }
}

module.exports = { modifyingRelayPlayer, UPSTREAM_ONLY, DOWNSTREAM_ONLY }