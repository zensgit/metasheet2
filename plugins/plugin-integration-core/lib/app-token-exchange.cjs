'use strict'

// Declarative "application credential -> token" exchange (iPaaS slice C5): exactly one POST of
// a JSON body to <registered origin><declared relative path>, never following a redirect.
// Pure and unregistered. fetch is injected and has no global fallback, so requiring this
// module can never send anything. Whether this POST counts as an external write is an owner
// decision that is still open, so nothing may wire it before that ruling.
// It has no timer of its own: the deadline is the caller's signal (the cache's flight
// deadline), and aborting it also stops the body read.
// Behavioural reference: lib/yida-token-exchange.cjs.
const { ReadableStream, ReadableStreamDefaultReader } = require('node:stream/web')
const { types: { isProxy } } = require('node:util')
const { AppTokenError, exchangeCodeOf, isAppAccessToken } = require('./app-token-cache.cjs')

const MAX_BODY_BYTES = 16 * 1024
const MAX_BODY_READS = MAX_BODY_BYTES + 1
const MAX_FIELDS = 16
const MAX_VALUE_CHARS = 4096
const MAX_PATH_CHARS = 256
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
const VALUE_PATH = /^[A-Za-z_][A-Za-z0-9_]{0,63}(?:\.[A-Za-z_][A-Za-z0-9_]{0,63}){0,7}$/
// One leading slash, unreserved characters only: no scheme, host, query, fragment or escape.
const RELATIVE_PATH = /^(?:\/[A-Za-z0-9._~-]+)+\/?$/
const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength').get
const abortedGetter = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted').get
const responseStatus = Object.getOwnPropertyDescriptor(Response.prototype, 'status').get
const responseRedirected = Object.getOwnPropertyDescriptor(Response.prototype, 'redirected').get
const responseHeaders = Object.getOwnPropertyDescriptor(Response.prototype, 'headers').get
const responseBody = Object.getOwnPropertyDescriptor(Response.prototype, 'body').get

function fail(name) { throw new AppTokenError(`APP_TOKEN_EXCHANGE_${name}`) }

// Own properties of a plain object, copied from their descriptors: no getter and no proxy trap
// runs, and an accessor simply has no value. With `keys` the record is closed: exactly those.
function record(value, keys) {
  if (value === null || typeof value !== 'object' || isProxy(value)) fail('INPUT')
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) fail('INPUT')
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const names = Reflect.ownKeys(descriptors)
  if (keys && (names.length !== keys.length || names.some((name) => !keys.includes(name)))) fail('INPUT')
  const result = Object.create(null)
  for (const name of names) {
    if (typeof name !== 'string') fail('INPUT')
    result[name] = descriptors[name].value
  }
  return result
}

// Only a native signal: Object() gives null and primitives some other prototype, and the
// intrinsic getter throws for an object that merely inherits from the right one.
function nativeSignal(signal) {
  try {
    if (isProxy(signal) || Object.getPrototypeOf(Object(signal)) !== AbortSignal.prototype) fail('INPUT')
    abortedGetter.call(signal)
  } catch { fail('INPUT') }
  return signal
}

function checkAbort(signal) { if (abortedGetter.call(signal)) fail('ABORTED') }

// The request URL is the registered origin plus the declared path, literally.
function targetOf(origin, path) {
  try {
    if (typeof origin !== 'string' || typeof path !== 'string' || path.length > MAX_PATH_CHARS
      || !RELATIVE_PATH.test(path)) fail('TARGET_REFUSED')
    const registered = new URL(origin)
    if (!['https:', 'http:'].includes(registered.protocol) || registered.origin !== origin) fail('TARGET_REFUSED')
    const href = origin + path
    // A dot segment, or anything else the parser would rewrite, is not the declared path.
    if (new URL(href).href !== href) fail('TARGET_REFUSED')
    return href
  } catch { fail('TARGET_REFUSED') }
}

function fieldValue(spec, credentials) {
  const declared = record(spec)
  const shape = Object.keys(declared).sort().join()
  let value
  if (shape === 'literal') value = declared.literal
  else if (shape === 'from,key' && declared.from === 'credential' && typeof declared.key === 'string') {
    // `credentials` is a prototype-less copy: a missing or inherited name yields no value.
    value = credentials[declared.key]
  } else fail('INPUT')
  // Leading and trailing spaces of a credential are its bytes and are sent untouched.
  if (typeof value !== 'string' || value.length > MAX_VALUE_CHARS || value.trim().length === 0) fail('INPUT')
  return value
}

function requestOf(input) {
  const { origin, exchange, credentials } = record(input, ['origin', 'exchange', 'credentials'])
  const declared = record(exchange, ['method', 'path', 'format', 'fields', 'tokenPath', 'expiresInPath'])
  if (declared.method !== 'POST' || declared.format !== 'json'
    || typeof declared.tokenPath !== 'string' || !VALUE_PATH.test(declared.tokenPath)
    || typeof declared.expiresInPath !== 'string' || !VALUE_PATH.test(declared.expiresInPath)) fail('INPUT')
  const fields = record(declared.fields)
  const secrets = record(credentials)
  const names = Object.keys(fields)
  if (names.length < 1 || names.length > MAX_FIELDS) fail('INPUT')
  const body = Object.create(null)
  for (const name of names) {
    if (!FIELD_NAME.test(name)) fail('INPUT')
    body[name] = fieldValue(fields[name], secrets)
  }
  return {
    url: targetOf(origin, declared.path),
    body: JSON.stringify(body),
    tokenPath: declared.tokenPath,
    expiresInPath: declared.expiresInPath,
  }
}

// Intrinsic getters brand-check a real Response and bypass any accessor a dependency attached.
function bodyOf(response) {
  let status
  let redirected
  let declared
  let body
  try {
    if (isProxy(response)) fail('MALFORMED')
    status = responseStatus.call(response)
    redirected = responseRedirected.call(response)
    declared = Headers.prototype.get.call(responseHeaders.call(response), 'content-length')
    body = responseBody.call(response)
  } catch { fail('MALFORMED') }
  // Under redirect 'manual' Node hands back the 3xx itself; `redirected` covers a fetch that
  // followed one anyway.
  if (redirected || (status >= 300 && status <= 399)) fail('REDIRECTED')
  if (status !== 200) fail('HTTP_STATUS')
  if (declared !== null) {
    if (!/^[0-9]+$/.test(declared)) fail('MALFORMED')
    if (Number(declared) > MAX_BODY_BYTES) fail('TOO_LARGE')
  }
  if (body === null) fail('MALFORMED')
  return body
}

async function readBody(reader, signal) {
  const buffer = new Uint8Array(MAX_BODY_BYTES)
  let length = 0
  for (let reads = 0; ; reads += 1) {
    // Empty chunks must not buy an unbounded loop that starves the caller's deadline.
    if (reads >= MAX_BODY_READS) fail('TOO_LARGE')
    const { done, value } = await ReadableStreamDefaultReader.prototype.read.call(reader)
    checkAbort(signal)
    if (done) return buffer.subarray(0, length)
    if (isProxy(value) || !(value instanceof Uint8Array)) fail('MALFORMED')
    const chunkLength = typedArrayByteLength.call(value)
    if (length + chunkLength > MAX_BODY_BYTES) fail('TOO_LARGE')
    // Copied at once through the intrinsic: the source cannot change bytes already counted.
    Uint8Array.prototype.set.call(buffer, value, length)
    length += chunkLength
  }
}

// Own properties only, so a path can never reach `constructor` or another inherited member.
function valueAt(root, path) {
  let value = root
  for (const segment of path.split('.')) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
    value = Object.getOwnPropertyDescriptor(value, segment)?.value
  }
  return value
}

function tokenOf(bytes, tokenPath, expiresInPath) {
  let parsed
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch { fail('MALFORMED') }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) fail('MALFORMED')
  // A 200 that carries an error payload instead of a token ends here, like any missing token.
  const accessToken = valueAt(parsed, tokenPath)
  if (!isAppAccessToken(accessToken)) fail('NO_TOKEN')
  const expiresIn = valueAt(parsed, expiresInPath)
  if (!Number.isSafeInteger(expiresIn) || expiresIn < 1) fail('INVALID_EXPIRY')
  // The token rides as a non-enumerable member: a stray JSON.stringify or log line of this
  // transient record shows the lifetime only.
  return Object.freeze(Object.defineProperties(Object.create(null), {
    accessToken: { value: accessToken },
    expiresIn: { value: expiresIn, enumerable: true },
  }))
}

function cancelBody(response) {
  try {
    // On runtimes whose Response keeps its state under symbols, the getter would run proxy traps.
    if (isProxy(response)) return
    const body = responseBody.call(response)
    if (body) Promise.resolve(ReadableStream.prototype.cancel.call(body)).catch(() => {})
  } catch {
    // Best-effort cleanup: never wait for, or report, an uncooperative source.
  }
}

function cancelReader(reader) {
  try {
    Promise.resolve(ReadableStreamDefaultReader.prototype.cancel.call(reader)).catch(() => {})
  } catch {
    // The reader may already be released or errored.
  }
}

function createAppTokenExchange(options) {
  const { fetch: fetchImpl } = record(options, ['fetch'])
  if (typeof fetchImpl !== 'function') fail('INPUT')

  // request: { origin, exchange: { method, path, format, fields, tokenPath, expiresInPath }, credentials }
  // resolves to { accessToken, expiresIn }.
  return async function exchangeToken(request, context) {
    const { url, body, tokenPath, expiresInPath } = requestOf(request)
    const signal = nativeSignal(record(context, ['signal']).signal)
    checkAbort(signal)

    let response
    let reader
    let complete = false
    const release = () => {
      if (reader) cancelReader(reader)
      else if (response) cancelBody(response)
    }
    EventTarget.prototype.addEventListener.call(signal, 'abort', release, { once: true })
    try {
      // No race against the signal here: the cache settles its waiters at once and keeps this
      // work charged until the fetch and the body read have really ended.
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        redirect: 'manual',
        signal,
      })
      checkAbort(signal)
      reader = ReadableStream.prototype.getReader.call(bodyOf(response))
      const result = tokenOf(await readBody(reader, signal), tokenPath, expiresInPath)
      complete = true
      return result
    } catch (error) {
      // Recreate even this module's own errors, and never inspect a foreign one.
      throw new AppTokenError(abortedGetter.call(signal)
        ? 'APP_TOKEN_EXCHANGE_ABORTED' : exchangeCodeOf(error, 'UNAVAILABLE'))
    } finally {
      EventTarget.prototype.removeEventListener.call(signal, 'abort', release)
      if (!complete) release()
      if (reader) {
        try { ReadableStreamDefaultReader.prototype.releaseLock.call(reader) } catch { /* already released */ }
      }
    }
  }
}

module.exports = { createAppTokenExchange }
