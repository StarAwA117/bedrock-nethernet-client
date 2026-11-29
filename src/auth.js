'use strict'
const debug = require('debug')('nethernet-client:auth')
const { Authflow, Titles } = require('prismarine-auth')
const { XboxClient } = require('prismarine-xbox-services')
const xboxTitle = require('bedrock-protocol/src/client/xboxSession').title
const { createCredentialStore } = require('./credentials')
const { ensureIPv4 } = require('./network')
const { withRetry } = require('./retry')

/**
 * Build the prismarine-auth flow every online operation goes through.
 *
 * `credentials` decides where the account lives:
 *   - a file path: reused when it exists, created on the first successful sign-in
 *   - undefined:   memory only, so each run signs in again
 *
 * `flow` / `authTitle` / `deviceType` have no defaults upstream, so they are filled in
 * here — without them prismarine-auth throws "Missing 'flow' argument in options".
 *
 * @param {object} [options] client options (or anything carrying the keys below)
 * @returns {object} prismarine-auth Authflow
 */
function createAuthflow (options = {}) {
  if (options.authflow) return options.authflow
  return new Authflow(
    options.username ?? '',
    createCredentialStore(options.credentials),
    {
      ...options,
      flow: options.flow ?? 'live',
      deviceType: options.deviceType ?? 'Nintendo',
      authTitle: options.authTitle ?? Titles.MinecraftNintendoSwitch
    },
    options.onMsaCode ??
      (info => debug('sign in at %s with code %s', info.verification_uri, info.user_code))
  )
}

/**
 * Create an authenticated Xbox context (authflow + XboxClient).
 *
 * Needed for room discovery (`listRooms` / `findJoinableSession`); `createClient()`
 * builds its own context for the connection itself.
 *
 * @param {object} [options]
 * @param {string} [options.credentials] credential file path (see createAuthflow)
 * @param {Function} [options.onMsaCode] device-code callback (defaults to printing it)
 * @param {object} [options.authflow] reuse a pre-built authflow
 * @returns {{authflow: object, xbox: object, credentials: string|null,
 *            authenticate: (version?: string) => Promise<object>}}
 */
function createXboxContext (options = {}) {
  const authflow = createAuthflow(options)
  const xbox = options.xbox ?? new XboxClient(authflow, xboxTitle)

  let ipv4Forced = null
  return {
    authflow,
    xbox,
    credentials: options.credentials ?? null,
    /**
     * Downgrade to IPv4 when IPv6 is unreachable, then fetch the Minecraft services
     * token (mcToken). Call once before discovery / session join.
     *
     * @param {string} [version] bedrock version key, e.g. '1.26.60'
     */
    async authenticate (version) {
      if (ipv4Forced === null) ipv4Forced = await ensureIPv4()
      // The token endpoint is the first network call of any flow; retry it (and let the
      // retry force IPv4) instead of dying on a single happy-eyeballs hiccup.
      return withRetry(async () => {
        const services = await authflow.getMinecraftBedrockServicesToken({ version })
        return { ...services, ipv4Forced }
      })
    }
  }
}

module.exports = { createAuthflow }
