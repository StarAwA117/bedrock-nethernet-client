'use strict'
// Static vanilla world data captured from a live 1.26.70 room (protocol 2259): item registry,
// biomes, jigsaw rules, voxel shapes, entity identifiers, game rules, camera/trim data and an
// empty chunk template. Everything player-specific is generated per connection by autoWorld.
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const DATA_FILE = path.join(__dirname, 'worldData', 'vanilla-1.26.70.json.gz')
let cached = null
const itemRegistryCache = new Map()

function hydrate (value) {
  if (typeof value === 'string') {
    if (value === '…') return ''
    if (/^0x[0-9a-f]*$/i.test(value)) return Buffer.from(value.slice(2), 'hex')
    if (/^-?\d+n$/.test(value)) return BigInt(value.slice(0, -1))
    return value
  }
  if (Array.isArray(value)) return value.map(hydrate)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = hydrate(item)
    return out
  }
  return value
}

function loadWorldData () {
  if (cached) return cached
  const raw = zlib.gunzipSync(fs.readFileSync(DATA_FILE)).toString('utf8')
  cached = hydrate(JSON.parse(raw))
  return cached
}

/** Deep clone preserving Buffers and BigInts. */
function cloneData (value) {
  if (Buffer.isBuffer(value)) return Buffer.from(value)
  if (Array.isArray(value)) return value.map(cloneData)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = cloneData(item)
    return out
  }
  return value
}

/**
 * Build the item_registry packet from minecraft-data's item table for a schema version.
 * Falls back to 1.26.70 when that version's items.json is not installed.
 */
function buildItemRegistry (version = '1.26.70') {
  const wanted = String(version ?? '1.26.70')
  if (itemRegistryCache.has(wanted)) return itemRegistryCache.get(wanted)
  const root = path.join(path.dirname(require.resolve('minecraft-data/package.json')), 'minecraft-data', 'data', 'bedrock')
  let file = path.join(root, wanted, 'items.json')
  if (!fs.existsSync(file)) file = path.join(root, '1.26.70', 'items.json')
  const items = JSON.parse(fs.readFileSync(file, 'utf8'))
  const itemstates = items.map(item => ({
    name: String(item.name).startsWith('minecraft:') ? String(item.name) : `minecraft:${item.name}`,
    runtime_id: Number(item.id),
    component_based: Boolean(item.componentBased),
    version: item.version ?? 'none',
    nbt: item.nbt ?? { type: 'compound', name: '', value: {} }
  }))
  const registry = { itemstates }
  itemRegistryCache.set(wanted, registry)
  return registry
}

module.exports = { loadWorldData, buildItemRegistry, cloneData, hydrate }
