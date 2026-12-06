'use strict'
/**
 * Frames this build cannot read.
 *
 * A room may announce packets a given protocol schema has never heard of —
 * `server_script_debug_drawer` is a live example, where protodef fails with
 * `Missing characters in string, found size is 297 expected size was 536870972`. Upstream's
 * `readPacket` catches that and **emits** `error`, which means:
 *
 *   - with no listener, `emit('error')` throws out of the transport callback and kills the process;
 *   - with a listener, the failure is reported to code that cannot do anything about it.
 *
 * Neither is right for a packet nobody needs, so the event is swallowed here and counted. Anything
 * that is not a partial read is passed through untouched.
 */
const debug = require('debug')('nethernet-client:skip')

/**
 * protodef's "I ran out of bytes": the schema and the host disagree about this one packet.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
function isPartialRead (error) {
  return Boolean(error?.partialReadError) || error?.name === 'PartialReadError'
}

/**
 * Make `client` drop unreadable frames instead of reporting them.
 *
 * Idempotent; call once after the deserializer exists.
 *
 * @param {object} client a bedrock-protocol Client
 * @returns {() => number} read the number of frames skipped so far
 */
function skipUnreadable (client) {
  if (client._skipsUnreadable) return () => client.skippedPackets ?? 0
  client._skipsUnreadable = true
  client.skippedPackets = 0

  // `dumpFailedBuffer` writes `failed.json` into the working directory; a room that keeps announcing
  // unknown packets would leave one behind after another. The count and the debug line are enough.
  if (client.deserializer && typeof client.deserializer.dumpFailedBuffer === 'function') {
    client.deserializer.dumpFailedBuffer = () => {}
  }

  const emit = client.emit.bind(client)
  client.emit = (event, ...args) => {
    if (event === 'error' && isPartialRead(args[0])) {
      client.skippedPackets += 1
      debug('skipping an unreadable frame (%d so far): %s', client.skippedPackets, args[0]?.message ?? args[0])
      return false
    }
    return emit(event, ...args)
  }

  return () => client.skippedPackets
}

module.exports = { skipUnreadable, isPartialRead }