'use strict'
const debug = require('debug')('nethernet-client:retry')
const { forceIPv4Lookup } = require('./network')

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

// Xbox Live / RTA occasionally answers with a deadline timeout, a 5xx or a dropped socket
// (observed live). Those are worth another attempt; anything else is deterministic and is
// rethrown immediately (for example "no joinable room hosted by X").
const TRANSIENT = /timed out|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|ECONNRESET|ECONNREFUSED|EPIPE|fetch failed|socket hang up|HTTP 5\d\d|50[023]/i

/**
 * Run one phase of the setup and prefix any failure with its name, so an error like
 * "Xbox session join: Operation timed out" says which step broke.
 *
 * @param {string} label
 * @param {() => Promise<any>|any} fn
 */
async function step (label, fn) {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof Error) error.message = `${label}: ${error.message}`
    throw error
  }
}

/**
 * Retry a call that can fail transiently.
 *
 * Before each retry every `dns.lookup` is forced to IPv4: on hosts where IPv6 routing flaps,
 * undici's happy-eyeballs reports ETIMEDOUT instead of falling back, so the first attempt
 * can fail even though IPv4 works fine. Forcing it here is idempotent and cheap.
 *
 * @param {() => Promise<any>} fn
 * @param {{attempts?: number, delayMs?: number}} [opts]
 */
async function withRetry (fn, { attempts = 3, delayMs = 1500 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (error) {
      const message = error?.message ?? ''
      if (attempt >= attempts || !TRANSIENT.test(message)) throw error
      debug('transient failure %d/%d: %s (forcing IPv4 before the retry)', attempt, attempts, message)
      try {
        forceIPv4Lookup()
      } catch { /* never let the mitigation mask the real error */ }
      await sleep(delayMs * attempt)
    }
  }
}

module.exports = { withRetry, step, TRANSIENT, sleep }
