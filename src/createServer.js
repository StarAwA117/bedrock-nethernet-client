'use strict'
const { NetherNetServer } = require('./server')

/**
 * Create and start a NetherNet server (same shape as bedrock-protocol's createServer).
 *
 * @param {object} options see NetherNetServer
 * @returns {NetherNetServer}
 */
function createServer (options) {
  if (!options || typeof options !== 'object') throw new TypeError('options are required')
  const server = new NetherNetServer(options)
  server.listen().catch(error => server.onConnectionError(error))
  return server
}

module.exports = { createServer }
