'use strict'
// IPv6 fallback.
//
// Some hosts publish AAAA records but cannot route IPv6 (connect -> ENETUNREACH).
// Node's undici fetch then tries both families via happy-eyeballs and fails with an
// AggregateError ETIMEDOUT, which breaks the Xbox session API (joinSession needs RTA).
// Forcing `dns.lookup` to family 4 fixes it; `setDefaultResultOrder('ipv4first')` does not.
// Applied only after probing, so dual-stack machines with working IPv6 are untouched.

const dns = require('node:dns')
const net = require('node:net')

// Probe the hostnames the SDK actually calls. Hardcoded AAAA addresses are not enough:
// on networks where IPv6 routing flaps they can answer while the real services do not,
// which made ensureIPv4() skip the patch and the next fetch die with ETIMEDOUT.
const PROBE_HOSTS = [
  'client.discovery.minecraft-services.net',
  'authorization.franchise.minecraft-services.net'
]

function canReach (address, timeoutMs) {
  return new Promise(resolve => {
    let settled = false
    const done = (v) => { if (!settled) { settled = true; try { socket.destroy() } catch { /* ignore */ } resolve(v) } }
    const socket = net.connect({ host: address, port: 443, family: 6, timeout: timeoutMs }, () => done(true))
    socket.on('error', () => done(false))
    socket.on('timeout', () => done(false))
  })
}

/** AAAA records of `host`, or [] when it has none / does not resolve. */
function ipv6Addresses (host) {
  return new Promise(resolve => {
    dns.lookup(host, { all: true }, (error, list) => {
      if (error || !Array.isArray(list)) return resolve([])
      resolve(list.filter(entry => entry.family === 6).map(entry => entry.address))
    })
  })
}

/**
 * Probe the IPv6 addresses of the hosts we actually use; true when at least one answers.
 *
 * @param {{ timeoutMs?: number,
 *           probe?: (address: string, timeoutMs: number) => Promise<boolean>,
 *           resolve?: (host: string) => Promise<string[]> }} [opts]
 * @returns {Promise<boolean>} whether IPv6 egress works
 */
async function detectIPv6 ({ timeoutMs = 2500, probe = canReach, resolve = ipv6Addresses } = {}) {
  for (const host of PROBE_HOSTS) {
    for (const address of (await resolve(host)).slice(0, 2)) {
      if (await probe(address, timeoutMs)) return true
    }
  }
  return false
}

/** Force every dns.lookup() to family 4. Process-wide and idempotent. */
function forceIPv4Lookup () {
  if (dns.lookup.__forcedIPv4) return
  const original = dns.lookup
  dns.lookup = (hostname, options, callback) => {
    if (typeof options === 'function') { callback = options; options = {} }
    else if (typeof options === 'number') options = { family: options }
    else options = { ...(options || {}) }
    if (!options.family) options.family = 4
    return original.call(dns, hostname, options, callback)
  }
  dns.lookup.__forcedIPv4 = true
}

let forced = null

/**
 * Downgrade to IPv4 when IPv6 is unreachable. The probe runs once per process; every later
 * call is free, so it is safe to call before any request that leaves the machine.
 *
 * @returns {Promise<boolean>} true when IPv4 was forced
 */
async function ensureIPv4 (opts = {}) {
  if (forced !== null) return forced
  const reachable = await detectIPv6(opts)
  forced = !reachable
  if (forced) forceIPv4Lookup()
  return forced
}

module.exports = { ensureIPv4, detectIPv6, forceIPv4Lookup, PROBE_HOSTS }
