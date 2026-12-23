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

/** Stored config keys the adapter takes request headers or query values from, where a secret can live. */
function materialKeys(config) {
  if (!isObject(config)) return []
  const keys = ['headers', 'apiKeyHeader'].filter((key) => isSet(config[key]))
  const objects = isObject(config.objects) || Array.isArray(config.objects) ? Object.values(config.objects) : []
  if (objects.some((object) => isObject(object) && (isSet(object.headers) || isSet(object.query)))) keys.push('objects')
  return keys
}

/** A form that echoes the public projection stands for the stored secret, so it states nothing. */
function holdsRedaction(value) {
  if (typeof value === 'string') return SANITIZATION_MARKER_PATTERN.test(value)
  return value !== null && typeof value === 'object' && Object.values(value).some(holdsRedaction)
}

/**
 * What an update still has to state, or [] when it may go ahead. `sentConfig` is the config as the caller sent it,
 * before redacted values are replaced by the stored ones; `nextConfig` is what would be stored.
 */
function unstatedAuthMaterial({ kind, storedConfig, sentConfig, nextConfig, credentialsStored, credentialsSent }) {
  if (kind !== 'http' || httpOrigin(storedConfig) === httpOrigin(nextConfig)) return []
  const missing = materialKeys(storedConfig).filter((key) => !has(sentConfig, key) || holdsRedaction(sentConfig[key]))
  return credentialsStored && !credentialsSent ? ['credentials', ...missing] : missing
}

module.exports = { REBIND_REQUIRED_CODE, httpOrigin, unstatedAuthMaterial }
