'use strict'
/**
 * The shortest possible client.
 *
 * A room client that will never spawn sends a handful of packets in its whole life: `login`,
 * the client-to-server handshake, the pack answers and whatever the caller queues. Everything
 * else a normal client does — announcing its cache, asking for a chunk radius, answering latency
 * probes, ticking — exists to be simulated, and each one is a step a server can observe.
 *
 * `minimalSteps` keeps an allowlist of what may leave the client. It is refused at the
 * `write`/`queue` boundary, so nothing deeper in bedrock-protocol can leak a packet either.
 */
const debug = require('debug')('nethernet-client:minimal')

/**
 * Packets a non-spawning room client legitimately sends.
 *
 * Deliberately absent, with the reason each one is a liability:
 * `client_cache_status` / `client_cache_blob_status`, `request_chunk_radius` — a client that
 * never enters the world asks for neither, and both are cheap signals that it did;
 * `network_stack_latency`, `tick_sync` — answering a latency probe proves someone is there;
 * `set_local_player_as_initialized`, `player_auth_input` — the spawn itself (§ autoInitPlayer);
 * `emote`, `interact`, `block_pick_request`, `inventory_transaction` — actions a world client
 * takes and a room observer does not.
 */
const ALLOWED = new Set([
  'login',
  'client_to_server_handshake',
  'resource_pack_client_response',
  'request_network_settings',
  'client_cache_miss_response', // only when the caller queues it explicitly
  'disconnect',
  'command_request',
  'text'
])

/**
 * Refuse anything not in the allowlist.
 *
 * @param {object} client a bedrock-protocol Client
 * @param {{allow?: string[]}} [options] extend the allowlist (e.g. for an experiment)
 * @returns {{blocked: Map<string, number>, dispose: Function}}
 */
function minimalSteps (client, options = {}) {
  const allowed = options.allow ? new Set([...ALLOWED, ...options.allow]) : ALLOWED
  const blocked = new Map()

  const restore = []
  for (const method of ['write', 'queue']) {
    const original = client[method].bind(client)
    client[method] = (name, ...rest) => {
      if (allowed.has(name)) return original(name, ...rest)
      blocked.set(name, (blocked.get(name) ?? 0) + 1)
      debug('%s(%s) refused: minimalSteps', method, name)
    }
    restore.push(() => { client[method] = original })
  }

  return {
    blocked,
    dispose () { for (const undo of restore) undo() }
  }
}

module.exports = { minimalSteps, ALLOWED }