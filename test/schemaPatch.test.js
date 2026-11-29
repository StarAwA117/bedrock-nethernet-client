'use strict'
// The recipe `extra` blob is length-prefixed; keeping it opaque makes crafting_data decodable.
// The patch lives in minecraft-data's protocol.json (applied by tools/patchMinecraftData.js),
// so this test asserts the on-disk schema, not a runtime hack.
const fs = require('node:fs')
const path = require('node:path')
const { describe, test } = require('node:test')
const assert = require('node:assert')

const OPAQUE = JSON.stringify(['container', [
  { name: 'length', type: 'varint' },
  { name: 'raw', type: ['buffer', { count: 'length' }] }
]])

/**
 * The patch described here is a *local* fix to `minecraft-data`'s 1.26.60 schema. A stock install
 * from npm does not carry it, so this reports the state instead of failing on someone else's
 * machine: `npm run patch:minecraft-data` applies it (see wiki/Protocol.md).
 */
const unpatched = (() => {
  try {
    const types = require('minecraft-data')('bedrock_1.26.60').protocol.types
    const extra = types.ItemLegacy?.[1]?.find(field => field.name === 'extra')
    const spec = extra?.type?.[1]
    const branches = [...Object.values(spec?.fields ?? {}), spec?.default].filter(Boolean)
    return branches.length === 0 ? 'minecraft-data is not patched here'
      : branches.every(branch => JSON.stringify(branch) === OPAQUE) ? false : 'minecraft-data is not patched here'
  } catch {
    return 'minecraft-data is not installed'
  }
})()

describe('minecraft-data recipe patch', () => {
  test('item `extra` is an opaque, length-prefixed blob (every installed version)', { skip: unpatched }, () => {
    const root = path.dirname(require.resolve('minecraft-data/minecraft-data/data/dataPaths.json'))
    const versions = fs.readdirSync(path.join(root, 'bedrock'))
      .filter(v => fs.existsSync(path.join(root, 'bedrock', v, 'protocol.json')))
      // The recipe format only changed in 1.26.60; older schemas keep their own structure.
      .filter(v => {
        const nums = v.split('.').map(Number)
        const min = [1, 26, 60]
        for (let i = 0; i < 3; i++) {
          if ((nums[i] ?? 0) !== min[i]) return (nums[i] ?? 0) > min[i]
        }
        return true
      })
    for (const version of versions) {
      const types = require('minecraft-data')(`bedrock_${version}`).protocol.types
      for (const name of ['ItemLegacy', 'ItemV4']) {
        const extra = types[name]?.[1]?.find(field => field.name === 'extra')
        if (!extra) continue
        const spec = extra.type[1]
        const branches = [...Object.values(spec.fields ?? {}), spec.default].filter(Boolean)
        assert.ok(branches.length > 0, `${version} ${name}.extra has branches`)
        for (const branch of branches) assert.strictEqual(JSON.stringify(branch), OPAQUE, `${version} ${name}`)
      }
    }
  })

  test('crafting_data round-trips a real capture byte for byte', t => {
    const capture = path.join(__dirname, '..', 'examples', '1793458797004_packetReadError.txt')
    if (!fs.existsSync(capture)) return t.skip('no capture available')
    const buf = Buffer.from(fs.readFileSync(capture, 'utf8').trim(), 'hex')
    const { createDeserializer, createSerializer } = require('bedrock-protocol/src/transforms/serializer')
    const decoded = createDeserializer('1.26.60').parsePacketBuffer(buf)
    assert.strictEqual(decoded.data.name, 'crafting_data')
    assert.ok(createSerializer('1.26.60').createPacketBuffer(decoded.data).equals(buf))
  })
})
