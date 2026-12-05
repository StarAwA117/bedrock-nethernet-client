'use strict'
const debug = require('debug')('nethernet-client:auth')
const { Authflow, Titles } = require('prismarine-auth')
const { createCredentialStore } = require('./credentials')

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

module.exports = { createAuthflow }
