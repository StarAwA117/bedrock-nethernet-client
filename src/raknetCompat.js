/**
 * RakNet backend selection.
 *
 * Downstream traffic for a modern client never uses RakNet (it arrives over NetherNet HTTP
 * signalling), so this package does not patch the RakNet protocol any more: that code only ever
 * mattered for a vanilla client speaking RakNet 11 to `jsp-raknet`, which no 1.19.30+ client
 * does. What is still needed is picking a working backend when a caller *does* ask for
 * `transport: 'raknet'` (that path is upstream's).
 */

let backendChecked = false
let backendResult = null

function ensureRaknetBackend () {
  if (backendChecked) return backendResult
  backendChecked = true
  // The package can be present while its prebuilt binding is missing, so it has to be loaded
  // to know. bedrock-protocol logs a long require stack on failure; silence just that call.
  const nativeAvailable = (() => {
    const debug = console.debug
    console.debug = () => {}
    try {
      require('raknet-native')
      return true
    } catch {
      return false
    } finally {
      console.debug = debug
    }
  })()
  if (nativeAvailable) {
    return (backendResult = { patched: false, reason: 'raknet-native is available' })
  }
  try {
    const options = require('bedrock-protocol/src/options')
    if (options.defaultOptions.raknetBackend === 'jsp-raknet') {
      return (backendResult = { patched: true, reason: 'already jsp-raknet' })
    }
    options.defaultOptions.raknetBackend = 'jsp-raknet'
    return (backendResult = { patched: true, reason: 'raknet-native unavailable; defaulting to jsp-raknet' })
  } catch (error) {
    return (backendResult = { patched: false, reason: `cannot reach bedrock-protocol options: ${error.message}` })
  }
}

module.exports = { ensureRaknetBackend }
