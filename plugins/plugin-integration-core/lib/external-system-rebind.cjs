'use strict'

// Authentication material is given for one origin (scheme, host and port). An update that moves a connection to
// another origin has to state all of it again in the same request, a new value or an explicit null; otherwise the
// stored secret would be sent to an address nobody entered it for. Only the `http` kind is covered so far: the
// other kinds derive their origin and their credentials from other keys.

const { isDeepStrictEqual } = require('node:util')
const { SANITIZATION_MARKER_PATTERN } = require('./payload-redaction.cjs')

const REBIND_REQUIRED_CODE = 'EXTERNAL_SYSTEM_CREDENTIAL_REBIND_REQUIRED'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const has = (value, key) => isObject(value) && Object.prototype.hasOwnProperty.call(value, key)
const isSet = (value) => value !== undefined && value !== null && value !== ''

/** The origin the HTTP adapter would dial, or null when it would refuse to. Same key order as the adapter. */
function httpOrigin(config) {
  const address = isObject(config) ? config.baseUrl || config.url : null
  if (typeof address !== 'string') return null
  try {
    const url = new URL(address)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null
  } catch {
    return null
  }
}

const isFilled = (value) => (value !== null && typeof value === 'object' ? Object.keys(value).length > 0 : isSet(value))

/** Request headers, fixed query values, and paths with a query of their own, at any depth: where they are -> value. */
function authMaterial(config) {
  const found = new Map()
  const walk = (name, value, at) => {
    if (name === 'headers' || name === 'apiKeyHeader' || name === 'query') {
      if (isFilled(value)) found.set(JSON.stringify(at), value)
    } else if (typeof value === 'string') {
      // `objects: { orders: '/orders' }` is short for a `path`.
      const isPath = /path$/i.test(name) || (at.length === 2 && at[0] === 'objects')
      if (isPath && value.includes('?')) found.set(JSON.stringify(at), value)
    } else if (value !== null && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) walk(key, child, [...at, key])
    }
  }
  walk('', isObject(config) ? config : {}, [])
  return found
}

/** A form that echoes the public projection stands for the stored secret, so it states nothing. */
function holdsRedaction(value) {
  if (typeof value === 'string') return SANITIZATION_MARKER_PATTERN.test(value)
  return value !== null && typeof value === 'object' && Object.values(value).some(holdsRedaction)
}

/** Compared as it will be read back: a `__proto__` key in the payload must not stand in for the address. */
function movesOrigin(storedConfig, nextConfig) {
  return httpOrigin(storedConfig) !== httpOrigin(nextConfig && JSON.parse(JSON.stringify(nextConfig)))
}

/**
 * What an update still has to state, or [] when it may go ahead. `sentConfig` is the config as the caller sent it,
 * before redacted values are replaced by the stored ones; `nextConfig` is what would be stored.
 */
function unstatedAuthMaterial({ kind, storedConfig, sentConfig, nextConfig, credentialsStored, credentialsSent }) {
  if (kind !== 'http' || !movesOrigin(storedConfig, nextConfig)) return []
  const keys = new Set([...authMaterial(storedConfig).keys()].map((at) => JSON.parse(at)[0]))
  const missing = [...keys]
    .filter((key) => !has(sentConfig, key) || holdsRedaction(sentConfig[key]))
  return credentialsStored && !credentialsSent ? ['credentials', ...missing] : missing
}

/**
 * Who a connection's reads run for: the last person to give it authentication material or an address. Undefined
 * when that is nobody known (a write without a signed-in person).
 */
function connectionOwner({ storedConfig, nextConfig, credentialsSent, principal }) {
  const next = JSON.parse(JSON.stringify(nextConfig || {}))
  const unchanged = storedConfig && !credentialsSent && !movesOrigin(storedConfig, next)
    && isDeepStrictEqual(authMaterial(storedConfig), authMaterial(next))
  const owner = unchanged ? storedConfig.connectionOwnerId : principal
  return typeof owner === 'string' && owner.trim() ? owner.trim() : undefined
}

module.exports = { REBIND_REQUIRED_CODE, httpOrigin, connectionOwner, movesOrigin, unstatedAuthMaterial }
