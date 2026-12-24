'use strict'

// Generic "application credential -> short-lived access token" cache kernel (iPaaS slice C5).
//
// Pure, in-memory and unregistered: nothing here reads the environment, performs I/O or logs,
// and no route requires it. The exchange is an injected function. Holding a binding is not
// authorization; callers decide who may ask. Single-process only: each process exchanges for
// itself. Behavioural reference: lib/yida-token-client.cjs. Every shared behaviour and every
// intentional difference is pinned row by row in __tests__/app-token-parity.test.cjs.
const { createHmac, randomBytes } = require('node:crypto')
const { performance } = require('node:perf_hooks')
const { types: { isProxy } } = require('node:util')

const APP_TOKEN_CODES = Object.freeze([
  'INVALID_INPUT', 'BINDING_LIMIT', 'FLIGHT_LIMIT', 'WAITER_LIMIT', 'CANCELLED', 'TIMEOUT',
  'CREDENTIAL_CHANGED', 'CLOCK_INVALID', 'EXPIRED', 'INVALID_RESPONSE', 'EXCHANGE_FAILED',
  // Raised by lib/app-token-exchange.cjs and passed through by the cache.
  'EXCHANGE_INPUT', 'EXCHANGE_TARGET_REFUSED', 'EXCHANGE_ABORTED', 'EXCHANGE_UNAVAILABLE',
  'EXCHANGE_REDIRECTED', 'EXCHANGE_HTTP_STATUS', 'EXCHANGE_TOO_LARGE', 'EXCHANGE_MALFORMED',
  'EXCHANGE_NO_TOKEN', 'EXCHANGE_INVALID_EXPIRY',
].map((name) => `APP_TOKEN_${name}`))
const BINDING_KEYS = ['tenantId', 'systemId']
const LIMIT_KEYS = ['maxBindings', 'maxOutstandingFlights', 'maxWaitersPerFlight', 'refreshTimeoutMs', 'safetySkewMs']
const MAX_MATERIAL_CHARS = 32 * 1024
const MAX_MATERIAL_DEPTH = 6
// A longer declared lifetime is honoured for one day only; holding a token for less is safe.
const MAX_TOKEN_LIFETIME_SECONDS = 86400
// Visible ASCII only: the token ends up as an HTTP header value.
const ACCESS_TOKEN = /^[\x21-\x7e]{1,8192}$/
const abortedGetter = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted').get
const addListener = EventTarget.prototype.addEventListener
const removeListener = EventTarget.prototype.removeEventListener
// Brand for this module's errors: a thrown value is recognised without reading its properties.
const errorCodes = new WeakMap()

// Fixed code, fixed message, no cause: nothing a dependency threw or returned is ever attached.
class AppTokenError extends Error {
  constructor(code) {
    const safeCode = APP_TOKEN_CODES.includes(code) ? code : 'APP_TOKEN_INVALID_INPUT'
    super(safeCode)
    this.name = 'AppTokenError'
    this.code = safeCode
    errorCodes.set(this, safeCode)
  }
}

// The token text lives in a private field and leaves only through reveal(), so JSON.stringify,
// object spread, structuredClone and util.inspect (with any options) never render it.
class AppToken {
  #accessToken

  constructor(accessToken, expiresAtMs) {
    this.#accessToken = accessToken
    // On the cache's monotonic clock: the last instant this token is still served. The
    // provider's own expiry is safetySkewMs later.
    this.expiresAtMs = expiresAtMs
    Object.freeze(this)
  }

  reveal() { return this.#accessToken }

  static issued(value) { return value !== null && typeof value === 'object' && #accessToken in value }
}

function fail(name) { throw new AppTokenError(`APP_TOKEN_${name}`) }

// The closed code of an error this module created, else undefined.
function appTokenCodeOf(error) { return errorCodes.get(error) }

// What a failed exchange is reported as: an exchange-level code only. Whatever else the
// dependency throws, branded or not, becomes the fallback and is never inspected.
function exchangeCodeOf(error, fallback) {
  const code = errorCodes.get(error)
  return code !== undefined && code.startsWith('APP_TOKEN_EXCHANGE_') ? code : `APP_TOKEN_EXCHANGE_${fallback}`
}

function isAppAccessToken(value) { return typeof value === 'string' && ACCESS_TOKEN.test(value) }

// Own property descriptors of a plain object. Proxies are refused first and only descriptors
// are read afterwards, so no trap and no accessor ever runs.
function descriptorsOf(value, code) {
  if (value === null || typeof value !== 'object' || isProxy(value)) fail(code)
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) fail(code)
  return Object.getOwnPropertyDescriptors(value)
}

// A closed record: only the named members, each a data property. A member that is absent
// comes back undefined and is judged by the caller's own check of its value.
function dataObject(value, keys, code = 'INVALID_INPUT') {
  const descriptors = descriptorsOf(value, code)
  for (const key of Reflect.ownKeys(descriptors)) {
    if (!keys.includes(key) || !('value' in descriptors[key])) fail(code)
  }
  const result = Object.create(null)
  for (const key of keys) result[key] = descriptors[key]?.value
  return result
}

function opaque(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128
    || value !== value.trim() || /[\u0000-\u001f\u007f]/u.test(value)) fail('INVALID_INPUT')
  return value
}

// Tenant and system only. Credential material never enters the key.
function keyOf(value) {
  const binding = dataObject(value, BINDING_KEYS)
  return JSON.stringify([opaque(binding.tenantId), opaque(binding.systemId)])
}

// Canonical text of the exchange input: plain objects with string leaves, keys sorted. It is
// both what gets fingerprinted and what the exchange is rebuilt from. Only descriptors are
// read; an accessor has no value there and fails as a leaf.
function canonicalMaterial(value, depth) {
  if (depth > MAX_MATERIAL_DEPTH) fail('INVALID_INPUT')
  const descriptors = descriptorsOf(value, 'INVALID_INPUT')
  const keys = Reflect.ownKeys(descriptors)
  if (keys.some((key) => typeof key !== 'string')) fail('INVALID_INPUT')
  const members = keys.sort().map((key) => {
    const leaf = descriptors[key].value
    return `${JSON.stringify(key)}:${typeof leaf === 'string' ? JSON.stringify(leaf) : canonicalMaterial(leaf, depth + 1)}`
  })
  return `{${members.join(',')}}`
}

function canonicalOf(material) {
  const text = canonicalMaterial(material, 1)
  if (text.length > MAX_MATERIAL_CHARS) fail('INVALID_INPUT')
  return text
}

// Validates the caller's optional signal and says whether it is already aborted. Only a native
// signal gives the synchronous abort-listener contract relied on below. Object() gives null
// and primitives some other prototype, and the intrinsic getter throws for an object that
// merely inherits from the right one.
function alreadyAborted(signal) {
  if (signal === undefined) return false
  if (isProxy(signal) || Object.getPrototypeOf(Object(signal)) !== AbortSignal.prototype) fail('INVALID_INPUT')
  return abortedGetter.call(signal)
}

function bounded(value, fallback, minimum, maximum) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) fail('INVALID_INPUT')
  return value
}

function createAppTokenCache(input) {
  const config = dataObject(input, ['exchange', 'monotonicNow', 'limits'])
  if (typeof config.exchange !== 'function'
    || (config.monotonicNow !== undefined && typeof config.monotonicNow !== 'function')) fail('INVALID_INPUT')
  const limits = config.limits === undefined ? {} : dataObject(config.limits, LIMIT_KEYS)
  const exchange = config.exchange
  const monotonicNow = config.monotonicNow ?? (() => performance.now())
  const maxBindings = bounded(limits.maxBindings, 64, 1, 256)
  const maxOutstandingFlights = bounded(limits.maxOutstandingFlights, 8, 1, 64)
  const maxWaitersPerFlight = bounded(limits.maxWaitersPerFlight, 64, 1, 256)
  const refreshTimeoutMs = bounded(limits.refreshTimeoutMs, 10000, 10, 60000)
  const safetySkewMs = bounded(limits.safetySkewMs, 30000, 0, 120000)
  // Keyed per instance: a fingerprint cannot be recomputed outside this closure.
  const fingerprintKey = randomBytes(32)
  const entries = new Map()
  let outstanding = 0
  let lastNow = 0

  function now() {
    let value
    try { value = monotonicNow() } catch { value = NaN }
    if (!Number.isFinite(value) || value < lastNow) {
      // Expiry can no longer be judged: drop every cached token instead of guessing.
      for (const entry of entries.values()) entry.cache = null
      fail('CLOCK_INVALID')
    }
    lastNow = value
    return value
  }

  function checkFlight(flight) {
    const checkedAt = now()
    // Read after the clock: the injected clock is caller code and may itself cancel this flight.
    if (flight.cancelled) throw new AppTokenError(flight.cancelled)
    return checkedAt
  }

  function detach(flight, waiter) {
    flight.waiters.delete(waiter)
    if (waiter.signal !== undefined) removeListener.call(waiter.signal, 'abort', waiter.onAbort)
  }

  // A fresh error per waiter: callers never share a mutable error object.
  function rejectWaiters(flight, code) {
    for (const waiter of flight.waiters) {
      detach(flight, waiter)
      waiter.reject(new AppTokenError(code))
    }
  }

  // Only ever reached for an entry's current flight, so at most once per flight: its timer is
  // cleared here and in finish, and a detached flight has no waiters left to cancel it.
  function cancelFlight(flight, name) {
    if (!flight) return
    flight.cancelled = `APP_TOKEN_${name}`
    clearTimeout(flight.timer)
    flight.entry.flight = null
    rejectWaiters(flight, flight.cancelled)
    flight.controller.abort()
    // Still charged to `outstanding`: an exchange can ignore the abort, and is released only
    // when it really settles (finish).
  }

  function finish(flight) {
    clearTimeout(flight.timer)
    outstanding -= 1
    if (flight.entry.flight === flight) flight.entry.flight = null
  }

  async function runFlight(flight, material) {
    // The lifetime counts from before the request: time spent exchanging is already spent.
    const startedAt = checkFlight(flight)
    let response
    try {
      response = await exchange(material, Object.freeze({ signal: flight.controller.signal }))
    } catch (error) {
      throw new AppTokenError(exchangeCodeOf(error, 'FAILED'))
    }
    // A cancelled flight stops here: its late result is neither cached nor handed to anyone.
    const receivedAt = checkFlight(flight)
    const { accessToken, expiresIn } = dataObject(response, ['accessToken', 'expiresIn'], 'INVALID_RESPONSE')
    if (!isAppAccessToken(accessToken) || !Number.isSafeInteger(expiresIn) || expiresIn < 1) fail('INVALID_RESPONSE')
    const expiresAtMs = startedAt + Math.min(expiresIn, MAX_TOKEN_LIFETIME_SECONDS) * 1000 - safetySkewMs
    if (!(expiresAtMs > receivedAt)) fail('EXPIRED')
    flight.entry.cache = new AppToken(accessToken, expiresAtMs)
    return flight.entry.cache
  }

  function settle(flight, token) {
    for (const waiter of flight.waiters) {
      try {
        // Re-checked for each waiter at the instant the token is handed over.
        if (!(token.expiresAtMs > checkFlight(flight))) fail('EXPIRED')
        detach(flight, waiter)
        waiter.resolve(token)
      } catch (error) {
        detach(flight, waiter)
        waiter.reject(error)
      }
    }
  }

  function startFlight(entry, canonical) {
    const flight = { entry, controller: new AbortController(), waiters: new Set(), cancelled: null, timer: null }
    entry.flight = flight
    outstanding += 1
    flight.timer = setTimeout(() => cancelFlight(flight, 'TIMEOUT'), refreshTimeoutMs)
    // Deferred so the first waiter registers before any dependency starts. The exchange gets a
    // frozen copy rebuilt from the fingerprinted text, out of reach of later caller mutation.
    // Waiters are released and the flight is finished in one job: a caller arriving in between
    // would join an exchange that has already been handed out, and wait forever.
    Promise.resolve()
      .then(() => runFlight(flight, JSON.parse(canonical, (_key, value) => Object.freeze(value))))
      .then(
        (token) => { settle(flight, token); finish(flight) },
        (error) => { rejectWaiters(flight, flight.cancelled || appTokenCodeOf(error)); finish(flight) },
      )
    return flight
  }

  // Only entries nobody can be using: no exchange in progress and no unexpired token.
  function reclaim(checkedAt) {
    for (const [key, entry] of entries) {
      if (!entry.flight && !(entry.cache && entry.cache.expiresAtMs > checkedAt)) entries.delete(key)
    }
  }

  // Resolves to a token holder: `expiresAtMs` plus `reveal()` for the token text.
  function getToken(bindingInput, materialInput, signal) {
    try {
      const key = keyOf(bindingInput)
      const canonical = canonicalOf(materialInput)
      // A caller that already gave up has no effect at all.
      if (alreadyAborted(signal)) fail('CANCELLED')
      const fingerprint = createHmac('sha256', fingerprintKey).update(canonical).digest('hex')
      const checkedAt = now()
      const known = entries.get(key)
      if (known && known.fingerprint !== fingerprint) {
        // Different material for a known binding: nothing obtained with the old material may be
        // served again. State first; the abort below runs the exchange's listeners synchronously.
        known.fingerprint = fingerprint
        known.cache = null
        cancelFlight(known.flight, 'CREDENTIAL_CHANGED')
      }
      // The clock and those listeners are caller code and may have re-entered: read again.
      let entry = entries.get(key)
      if (entry && entry.fingerprint !== fingerprint) fail('CREDENTIAL_CHANGED')
      if (entry && entry.cache && entry.cache.expiresAtMs > checkedAt) return Promise.resolve(entry.cache)
      if (!entry) {
        if (entries.size >= maxBindings) reclaim(checkedAt)
        if (entries.size >= maxBindings) fail('BINDING_LIMIT')
        entry = { fingerprint, cache: null, flight: null }
        entries.set(key, entry)
      }
      entry.cache = null
      let flight = entry.flight
      if (flight && flight.waiters.size >= maxWaitersPerFlight) fail('WAITER_LIMIT')
      if (!flight) {
        if (outstanding >= maxOutstandingFlights) fail('FLIGHT_LIMIT')
        flight = startFlight(entry, canonical)
      }
      return new Promise((resolve, reject) => {
        const waiter = { resolve, reject, signal, onAbort: null }
        waiter.onAbort = () => {
          detach(flight, waiter)
          reject(new AppTokenError('APP_TOKEN_CANCELLED'))
          // Other waiters keep the exchange alive; the last one leaving aborts it.
          if (flight.waiters.size === 0) cancelFlight(flight, 'CANCELLED')
        }
        flight.waiters.add(waiter)
        if (signal !== undefined) {
          addListener.call(signal, 'abort', waiter.onAbort, { once: true })
          // The clock or an abort listener above may have aborted it in the meantime.
          if (abortedGetter.call(signal)) waiter.onAbort()
        }
      })
    } catch (error) {
      // Always a fresh closed error; anything unforeseen is INVALID_INPUT.
      return Promise.reject(new AppTokenError(appTokenCodeOf(error)))
    }
  }

  // Drops exactly the token the caller saw refused (a 401), never a newer one, and never
  // touches an exchange in progress.
  function invalidate(bindingInput, token) {
    const entry = entries.get(keyOf(bindingInput))
    if (!AppToken.issued(token)) fail('INVALID_INPUT')
    if (entry && entry.cache === token) entry.cache = null
  }

  return Object.freeze({ getToken, invalidate })
}

module.exports = { createAppTokenCache, AppTokenError, APP_TOKEN_CODES, appTokenCodeOf, exchangeCodeOf, isAppAccessToken }
