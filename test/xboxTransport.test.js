'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const { NetherNetServer } = require('../src/server')
const { HttpSignalingTransport } = require('../src/httpTransport')
const {
  XboxSignalingTransport,
  buildWorldProperties,
  normalizeJoinability
} = require('../src/xboxTransport')

describe('Xbox Live host properties', () => {
  test('joinability presets map to MPSD restrictions and broadcast settings', () => {
    const base = {
      hostName: 'My Room', worldName: 'My World', version: '1.26.70', protocol: 2259,
      memberCount: 1, maxPlayers: 8, xuid: '123', networkId: 99n, pmsgId: '11111111-2222-3333-4444-555555555555'
    }
    const invite = buildWorldProperties({ ...base, joinability: 'invite_only' })
    assert.strictEqual(invite.system.joinRestriction, 'local')
    assert.strictEqual(invite.custom.Joinability, 'invite_only')
    assert.strictEqual(invite.custom.BroadcastSetting, 1)
    assert.strictEqual(invite.custom.SupportedConnections[0].NetherNetId, '99')
    assert.strictEqual(invite.custom.SupportedConnections[0].PmsgId, base.pmsgId)

    const friends = buildWorldProperties({ ...base, joinability: 'friends_only' })
    assert.strictEqual(friends.system.joinRestriction, 'followed')
    assert.strictEqual(friends.custom.Joinability, 'joinable_by_friends')
    assert.strictEqual(friends.custom.BroadcastSetting, 2)

    const fof = buildWorldProperties({ ...base, joinability: 'friends_of_friends' })
    assert.strictEqual(fof.custom.BroadcastSetting, 3)
    assert.strictEqual(fof.custom.MaxMemberCount, 8)
    assert.strictEqual(fof.custom.hostName, 'My Room')
    assert.strictEqual(fof.custom.worldName, 'My World')
  })

  test('joinability accepts aliases and falls back safely', () => {
    assert.strictEqual(normalizeJoinability('private'), 'invite_only')
    assert.strictEqual(normalizeJoinability('friends'), 'friends_only')
    assert.strictEqual(normalizeJoinability('friend of friends'), 'friends_of_friends')
    assert.strictEqual(normalizeJoinability('nonsense'), 'friends_of_friends')
    assert.strictEqual(normalizeJoinability('', 'invite_only'), 'invite_only')
  })
})

describe('XboxSignalingTransport', () => {
  test('Server selects the Xbox transport for nethernet.signalling services', () => {
    const server = new NetherNetServer({
      host: '127.0.0.1', port: 0, version: '1.26.70',
      nethernet: { signalling: 'services', identityFile: false }
    })
    assert.strictEqual(server.signalling, 'services')
    assert.strictEqual(server.transportServer, XboxSignalingTransport)
    assert.strictEqual(server.sessionName, null)
    assert.strictEqual(server.pmsgId, null)
  })

  test('Server selects the HTTP transport by default', () => {
    const server = new NetherNetServer({ host: '127.0.0.1', port: 0, version: '1.26.70' })
    assert.strictEqual(server.signalling, 'http')
    assert.strictEqual(server.transportServer, HttpSignalingTransport)
  })

  test('invite and setJoinability update the Xbox session', async () => {
    const transport = new XboxSignalingTransport({
      networkId: 42n,
      identityFile: false
    })
    const calls = []
    let updated = null
    transport.session = {
      current: {
        properties: {
          system: { joinRestriction: 'followed', readRestriction: 'followed' },
          custom: { Joinability: 'joinable_by_friends', BroadcastSetting: 2 }
        }
      },
      invite: async identifier => { calls.push(['invite', identifier]); return true },
      updateProperties: async properties => { updated = properties; calls.push(['update', properties]) },
      setActivity: async () => { calls.push(['activity']) },
      close: async () => { calls.push(['close']) }
    }
    transport.properties = JSON.parse(JSON.stringify(transport.session.current.properties))
    transport.world = { joinability: 'friends_only' }
    transport.bound = { sessionName: 'sess', pmsgId: 'p' }

    await transport.invite('Alex')
    await transport.invite('12345')
    assert.deepStrictEqual(calls[0], ['invite', { gamertag: 'Alex' }])
    assert.deepStrictEqual(calls[1], ['invite', { xuid: '12345' }])

    const next = await transport.setJoinability('private')
    assert.strictEqual(next, 'invite_only')
    assert.strictEqual(updated.system.joinRestriction, 'local')
    assert.strictEqual(updated.custom.Joinability, 'invite_only')
    assert.strictEqual(updated.custom.BroadcastSetting, 1)
    assert.ok(calls.some(entry => entry[0] === 'activity'))

    await transport.close()
    assert.ok(calls.some(entry => entry[0] === 'close'))
  })
})
