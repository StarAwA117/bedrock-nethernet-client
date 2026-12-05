// Guards for prismarine-xbox-services bugs that would otherwise kill a long-running relay.
//
// `session.js` diffes session documents inside a `queueMicrotask`, and its member diff assumes
// the Real-Time Activity push contains a `members` map:
//
//   const members = value => new Map(Object.values(value.members || {}) ...
//
// Xbox sometimes pushes a document without `members` (or replaces `_current` with undefined
// while the push is in flight), which throws inside the microtask — not inside any promise we
// could await, so Node treats it as an unhandled rejection and exits the process.
//
// Losing a relay because a social-graph update was shaped unexpectedly is not acceptable, so the
// few shapes we know about are logged and ignored. Everything else keeps Node's default
// behaviour (crash), so real bugs are not hidden.

const IGNORED = [
  /reading 'members'/,
  /prismarine-xbox-services[\\/]src[\\/]xbox[\\/]session\.js/,
  // Join failures that already reach the caller through the client's 'error' event. Retrown, they
  // only crash the process a second time, after a clean error has been printed.
  /no joinable room hosted by/,
  /Couldn't find any sessions/,
  /Couldn't find a session/,
  /Couldn't find a Nethernet ID/,
  // A client torn down mid-join: AbortError with no message.
  /^AbortError/
]

let installed = false

/**
 * Ignore the known-benign Xbox services rejections. Idempotent.
 *
 * @param {(message: string) => void} [log]
 */
function installXboxGuards (log = () => {}) {
  if (installed) return
  installed = true
  process.on('unhandledRejection', reason => {
    const text = reason?.stack || String(reason)
    if (IGNORED.every(re => !re.test(text))) throw reason // default behaviour
    log(`ignored Xbox services failure: ${reason?.message ?? reason}`)
  })
}

module.exports = { installXboxGuards }
