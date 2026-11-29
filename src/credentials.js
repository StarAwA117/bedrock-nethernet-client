'use strict'
const fs = require('node:fs')
const path = require('node:path')

/**
 * Credential storage for prismarine-auth.
 *
 * prismarine-auth takes a *function* where a cache directory would normally go:
 *
 *     cache({ cacheName, username }) -> store
 *
 * so the whole account (msa / live / xbl / mcs / pfb, ...) can live in a single file
 * instead of one `<hash>_<name>-cache.json` per token manager.
 *
 * Semantics:
 *   - no `credentials` path   -> nothing is written; every run signs in again
 *   - path given, file exists -> cached tokens are reused (no interactive sign-in)
 *   - path given, missing     -> created on the first successful sign-in
 */

/** prismarine-auth cache store backed by memory only: nothing ever reaches the disk. */
function memoryCache () {
  return () => {
    let cache = {}
    return {
      async loadInitialValue () { return cache },
      async getCached () { return cache },
      async setCached (next) { cache = next },
      async setCachedPartial (next) { cache = { ...cache, ...next } },
      async reset () { cache = {}; return cache }
    }
  }
}

/** prismarine-auth cache store backed by a single JSON file. */
function fileCache (file) {
  const resolved = path.resolve(file)
  const read = () => {
    try {
      return JSON.parse(fs.readFileSync(resolved, 'utf8'))
    } catch {
      return {} // missing or unreadable: start from scratch and rewrite on the next write
    }
  }
  const write = (data) => {
    fs.mkdirSync(path.dirname(resolved), { recursive: true })
    fs.writeFileSync(resolved, JSON.stringify(data, null, 2) + '\n')
  }

  return ({ cacheName }) => {
    let cache
    const current = () => {
      if (cache === undefined) cache = read()[cacheName] ?? {}
      return cache
    }
    const store = {
      cacheLocation: resolved,
      async loadInitialValue () { return current() },
      async getCached () { return current() },
      async setCached (next) {
        cache = next
        const data = read()
        data[cacheName] = next
        write(data)
      },
      async setCachedPartial (next) { await store.setCached({ ...current(), ...next }) },
      async reset () {
        cache = {}
        const data = read()
        delete data[cacheName]
        write(data)
        return cache
      }
    }
    return store
  }
}

/**
 * @param {string} [credentials] path to a JSON file; omit for memory-only credentials
 * @returns {(ctx: {cacheName: string, username?: string}) => object} prismarine-auth cache factory
 */
function createCredentialStore (credentials) {
  return credentials ? fileCache(credentials) : memoryCache()
}

module.exports = { createCredentialStore, fileCache, memoryCache }
