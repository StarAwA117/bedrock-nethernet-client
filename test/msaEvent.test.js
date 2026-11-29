const { test, describe } = require('node:test')
const assert = require('node:assert')
const { NetherNetClient } = require('../src/client')
const { attachMsaCodeEvent } = require('../src/createClient')

// A client that is never init()'d: no sockets, no timers, so the suite exits cleanly.
function makeClient (extra = {}) {
  const client = new NetherNetClient({
    host: '127.0.0.1',
    port: 19132,
    username: 'Steve',
    version: '1.26.51',
    delayedInit: true,
    nethernet: { networkId: 1n },
    authflow: { title: {}, getMinecraftCode: () => {}, getMicrosoftCode: () => {}, authenticate: async () => ({}) },
    ...extra
  })
  attachMsaCodeEvent(client)
  return client
}

const CODE = { verification_uri: 'https://www.microsoft.com/link', user_code: 'ABCD' }

describe('msaCode event', () => {
  test('the device-code prompt is emitted as an event', () => {
    const client = makeClient()
    try {
      const seen = []
      client.on('msaCode', info => seen.push(info.user_code))
      client.options.onMsaCode(CODE)
      assert.deepStrictEqual(seen, ['ABCD'])
    } finally {
      client.close()
    }
  })

  test('an explicit onMsaCode option is still forwarded after the event', () => {
    const explicit = []
    const events = []
    const client = makeClient({ onMsaCode: info => explicit.push(info.user_code) })
    try {
      client.on('msaCode', info => events.push(info.user_code))
      client.options.onMsaCode({ ...CODE, user_code: 'EFGH' })
      assert.deepStrictEqual(events, ['EFGH'], 'the event must fire')
      assert.deepStrictEqual(explicit, ['EFGH'], 'the explicit callback must still run')
    } finally {
      client.close()
    }
  })

  test('no listener and no option does not throw', () => {
    const client = makeClient()
    try {
      assert.strictEqual(typeof client.options.onMsaCode, 'function')
      client.options.onMsaCode(CODE)
    } finally {
      client.close()
    }
  })
})
