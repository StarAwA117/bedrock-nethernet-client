const { test, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createCredentialStore, fileCache, memoryCache } = require('../src/credentials')
const { createAuthflow } = require('../src/auth')

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nethernet-cred-'))
const tmpFile = () => path.join(tmpDir(), 'account.json')
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))

describe('memoryCache', () => {
  test('keeps values in memory and writes nothing', async () => {
    const factory = memoryCache()
    const store = factory({ cacheName: 'live' })
    await store.setCachedPartial({ token: 'a' })
    assert.deepStrictEqual(await store.getCached(), { token: 'a' })
    assert.strictEqual(store.cacheLocation, undefined, 'no backing file')
  })

  test('each cacheName is independent', async () => {
    const factory = memoryCache()
    await factory({ cacheName: 'live' }).setCached({ token: 'a' })
    assert.deepStrictEqual(await factory({ cacheName: 'xbl' }).getCached(), {})
  })
})

describe('fileCache', () => {
  test('a missing file starts empty and is created on the first write', async () => {
    const file = tmpFile()
    const factory = fileCache(file)
    assert.strictEqual(fs.existsSync(file), false)
    assert.deepStrictEqual(await factory({ cacheName: 'live' }).getCached(), {})
    assert.strictEqual(fs.existsSync(file), false, 'reading must not create the file')

    await factory({ cacheName: 'live' }).setCachedPartial({ t: 1 })
    await factory({ cacheName: 'xbl' }).setCachedPartial({ x: 2 })
    assert.deepStrictEqual(read(file), { live: { t: 1 }, xbl: { x: 2 } }, 'one file, keyed by cacheName')
  })

  test('an existing file is reused', async () => {
    const file = tmpFile()
    fs.writeFileSync(file, JSON.stringify({ live: { token: 'cached' } }))
    assert.deepStrictEqual(await fileCache(file)({ cacheName: 'live' }).getCached(), { token: 'cached' })
  })

  test('missing parent directories are created', async () => {
    const file = path.join(tmpDir(), 'nested', 'deep', 'account.json')
    await fileCache(file)({ cacheName: 'live' }).setCached({ t: 1 })
    assert.ok(fs.existsSync(file))
  })

  test('setCachedPartial merges, reset drops only that cacheName', async () => {
    const file = tmpFile()
    const factory = fileCache(file)
    const live = factory({ cacheName: 'live' })
    await live.setCached({ a: 1 })
    await live.setCachedPartial({ b: 2 })
    await factory({ cacheName: 'xbl' }).setCached({ x: 2 })
    assert.deepStrictEqual(await live.getCached(), { a: 1, b: 2 })

    await live.reset()
    assert.deepStrictEqual(read(file), { xbl: { x: 2 } })
  })

  test('a corrupt file is treated as empty instead of throwing', async () => {
    const file = tmpFile()
    fs.writeFileSync(file, 'definitely not json')
    assert.deepStrictEqual(await fileCache(file)({ cacheName: 'live' }).getCached(), {})
  })
})

describe('createCredentialStore', () => {
  test('no path -> memory only', async () => {
    const store = createCredentialStore()({ cacheName: 'live' })
    await store.setCached({ t: 1 })
    assert.strictEqual(store.cacheLocation, undefined)
  })

  test('a path -> file backed', async () => {
    const file = tmpFile()
    await createCredentialStore(file)({ cacheName: 'live' }).setCached({ t: 1 })
    assert.deepStrictEqual(read(file), { live: { t: 1 } })
  })
})

describe('createAuthflow', () => {
  // prismarine-auth throws "Missing 'flow' argument in options" without these, and
  // bedrock-protocol's defaultOptions does not carry them.
  test('fills the options prismarine-auth requires', () => {
    const flow = createAuthflow({})
    assert.strictEqual(flow.options.flow, 'live')
    assert.strictEqual(flow.options.deviceType, 'Nintendo')
    assert.ok(flow.options.authTitle, 'authTitle must be defaulted')
  })

  test('an explicit authflow is returned untouched', () => {
    const fake = { fake: true }
    assert.strictEqual(createAuthflow({ authflow: fake }), fake)
  })

  test('a credentials path writes one file, keyed by cacheName', async () => {
    const file = tmpFile()
    const flow = createAuthflow({ credentials: file })
    await flow.mba.cache.setCached({ t: 1 })
    assert.deepStrictEqual(read(file), { bed: { t: 1 } })
  })

  test('omitting credentials keeps everything in memory', async () => {
    const flow = createAuthflow({})
    await flow.mba.cache.setCached({ t: 1 })
    assert.deepStrictEqual(await flow.mba.cache.getCached(), { t: 1 })
    assert.strictEqual(flow.mba.cache.cacheLocation, undefined, 'no path -> memory')
  })
})
