'use strict'
// Resilient HTTPS JSON fetch for Minecraft OIDC verification.
//
// Azure Front Door returns several A records and some routes intermittently time out from
// residential/mobile networks. Node's https.get picks one address and gives up, which surfaces
// as a spurious "Server authentication error" on login. Resolve the A records and race the IPv4
// requests; the first successful HTTP 200 wins and the rest are destroyed.

const dns = require('node:dns').promises
const https = require('node:https')
const { createOidcVerifier } = require('bedrock-protocol/src/handshake/oidc')

const MAX_RESPONSE_SIZE = 1024 * 1024

function requestFromAddress (url, address, timeoutMs) {
  return new Promise((resolve, reject) => {
    const request = https.request(url, {
      method: 'GET',
      servername: url.hostname,
      lookup: (_hostname, options, callback) => {
        if (options?.all) callback(null, [{ address, family: 4 }])
        else callback(null, address, 4)
      },
      headers: { Accept: 'application/json', 'User-Agent': 'bedrock-protocol' }
    }, response => {
      if (response.statusCode !== 200) {
        response.resume()
        reject(new Error(`OIDC request failed with status ${response.statusCode}`))
        return
      }
      const chunks = []
      let length = 0
      response.on('data', chunk => {
        length += chunk.length
        if (length > MAX_RESPONSE_SIZE) {
          request.destroy(new Error('OIDC response is too large'))
          return
        }
        chunks.push(chunk)
      })
      response.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (error) {
          reject(new Error(`Invalid OIDC response: ${error.message}`))
        }
      })
      response.on('error', reject)
    })
    request.setTimeout(timeoutMs, () => request.destroy(new Error('OIDC request timed out')))
    request.on('error', reject)
    request.end()
  })
}

function requestHostname (url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      family: 4,
      headers: { Accept: 'application/json', 'User-Agent': 'bedrock-protocol' }
    }, response => {
      if (response.statusCode !== 200) {
        response.resume()
        reject(new Error(`OIDC request failed with status ${response.statusCode}`))
        return
      }
      const chunks = []
      let length = 0
      response.on('data', chunk => {
        length += chunk.length
        if (length > MAX_RESPONSE_SIZE) {
          request.destroy(new Error('OIDC response is too large'))
          return
        }
        chunks.push(chunk)
      })
      response.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (error) {
          reject(new Error(`Invalid OIDC response: ${error.message}`))
        }
      })
      response.on('error', reject)
    })
    request.setTimeout(timeoutMs, () => request.destroy(new Error('OIDC request timed out')))
    request.on('error', reject)
    request.end()
  })
}

async function fetchJson (urlString, { timeoutMs = 6000 } = {}) {
  const url = new URL(urlString)
  let addresses = []
  try {
    const found = await dns.resolve4(url.hostname)
    addresses = [...new Set(found)].slice(0, 6)
  } catch { /* fall back to the system resolver below */ }
  if (addresses.length === 0) return requestHostname(url, timeoutMs)

  return await new Promise((resolve, reject) => {
    let settled = false
    let pending = addresses.length
    const errors = []
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (error) reject(error)
      else resolve(value)
    }
    for (const address of addresses) {
      requestFromAddress(url, address, timeoutMs).then(value => finish(null, value), error => {
        errors.push(`${address}: ${error.message}`)
        pending--
        if (pending === 0) finish(new Error(`OIDC unreachable (${errors.join('; ')})`))
      })
    }
  })
}

const verifier = createOidcVerifier({ fetchJson })
const verifyOidcToken = (token, version) => verifier.verify(token, version)

module.exports = { fetchJson, verifyOidcToken }
