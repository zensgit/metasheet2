'use strict'

// Authentication material is given for one origin (scheme, host and port). An update that moves a connection to
// another origin has to state all of it again in the same request, a new value or an explicit null; otherwise the
// stored secret would be sent to an address nobody entered it for. Only the `http` kind is covered so far: the
// other kinds derive their origin and their credentials from other keys.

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

/** Request headers, fixed query values, or a path with a query of its own, at any depth. */
function carriesMaterial(key, value) {
  if (key === 'headers' || key === 'apiKeyHeader' || key === 'query') return isFilled(value)
  if (typeof value === 'string') return /path$/i.test(key) && value.includes('?')
  // `objects: { orders: '/orders' }` is short for a `path`.
  if (key === 'objects' && isObject(value) && Object.values(value).some((path) => typeof path === 'string' && path.includes('?'))) return true
  return value !== null && typeof value === 'object' && Object.entries(value).some(([name, child]) => carriesMaterial(name, child))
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
  const missing = Object.keys(storedConfig || {})
    .filter((key) => carriesMaterial(key, storedConfig[key]))
    .filter((key) => !has(sentConfig, key) || holdsRedaction(sentConfig[key]))
  return credentialsStored && !credentialsSent ? ['credentials', ...missing] : missing
}

module.exports = { REBIND_REQUIRED_CODE, httpOrigin, movesOrigin, unstatedAuthMaterial }
