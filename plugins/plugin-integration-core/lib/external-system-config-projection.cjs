'use strict'

// Public projection of an external system's `config`, and its inverse for a form that saves the
// projection back.
//
// The shared payload redaction (payload-redaction.cjs) also runs over pipeline payloads, dead letters
// and lossless-hash guards, so widening its key list would change what those record or refuse. The
// extra rules for a stored system config live here and only affect its public projection.

const { SANITIZATION_MARKER_PATTERN, sanitizeIntegrationPayload } = require('./payload-redaction.cjs')

const REDACTED = '[redacted]'

const CREDENTIAL_CONFIG_KEYS = new Set([
  'accesskey',
  'accesskeyid',
  'accesskeysecret',
  'appkey',
  'appsecret',
  'authcode',
  'authoritycode',
  'authtoken',
  'bearertoken',
  'clientkey',
  'ocpapimsubscriptionkey',
  'passphrase',
  'passwd',
  'pwd',
  'secretkey',
  'sessiontoken',
  'sharedsecret',
  'subscriptionkey',
  'systemtoken',
])

// Vendors invent header names (`X-Acme-Api-Key`), so inside `headers` a credential word anywhere in
// the name is enough. Diagnostic headers such as `X-Request-Id` stay readable.
const CREDENTIAL_HEADER_NAME = /key|token|secret|auth|cookie|sign|passw|session|credential/

function normalizeKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '')
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hideCredentialKeys(value, insideHeaders = false) {
  if (Array.isArray(value)) return value.map((item) => hideCredentialKeys(item))
  if (!isPlainObject(value)) return value
  const result = {}
  for (const [key, child] of Object.entries(value)) {
    const name = normalizeKey(key)
    const hidden = CREDENTIAL_CONFIG_KEYS.has(name) || (insideHeaders && CREDENTIAL_HEADER_NAME.test(name))
    result[key] = hidden && child !== null && child !== undefined && child !== ''
      ? REDACTED
      : hideCredentialKeys(child, name === 'headers')
  }
  return result
}

function projectPublicConfig(config) {
  // Shared redaction first: it bounds depth and drops unsafe keys and cycles before the walk below.
  return hideCredentialKeys(sanitizeIntegrationPayload(config))
}

function restoreValue(stored, projected, incoming) {
  if (typeof incoming === 'string') {
    return SANITIZATION_MARKER_PATTERN.test(incoming) && incoming === projected ? stored : incoming
  }
  if (Array.isArray(incoming)) {
    if (!Array.isArray(stored) || !Array.isArray(projected) || JSON.stringify(incoming) !== JSON.stringify(projected)) return incoming
    return stored
  }
  if (!isPlainObject(incoming) || !isPlainObject(stored) || !isPlainObject(projected)) return incoming
  const result = {}
  for (const [key, child] of Object.entries(incoming)) {
    const known = Object.prototype.hasOwnProperty.call(stored, key) && Object.prototype.hasOwnProperty.call(projected, key)
    result[key] = known ? restoreValue(stored[key], projected[key], child) : child
  }
  return result
}

/** Replace every value the caller got back redacted, and did not edit, with the stored one. */
function restoreRedactedConfig(storedConfig, incomingConfig) {
  if (!isPlainObject(storedConfig) || !isPlainObject(incomingConfig)) return incomingConfig
  return restoreValue(storedConfig, projectPublicConfig(storedConfig), incomingConfig)
}

function markedStrings(value, found = new Set()) {
  if (typeof value === 'string') {
    if (SANITIZATION_MARKER_PATTERN.test(value)) found.add(value)
  } else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) markedStrings(child, found)
  }
  return found
}

/**
 * True when a config about to be stored still holds a redaction marker that `storedConfig` does not: a copy of
 * another system, or an edited list whose hidden items can no longer be told apart. Storing it would replace a
 * credential with the marker text.
 */
function hasUnresolvedRedaction(nextConfig, storedConfig) {
  const known = markedStrings(storedConfig)
  return [...markedStrings(nextConfig)].some((marker) => !known.has(marker))
}

module.exports = {
  hasUnresolvedRedaction,
  projectPublicConfig,
  restoreRedactedConfig,
}
