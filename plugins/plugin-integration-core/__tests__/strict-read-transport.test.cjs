'use strict'

// Slice H3 - strict read transport. Two groups of cases:
//   - a fake fetch, for the request checks, the outbound shape and the closed error set;
//   - an in-process loopback server (127.0.0.1, random port) behind the REAL fetch, for what a
//     fake fetch cannot show: redirects, streamed size limits, deadlines, closed connections.
// Every address, credential and payload is synthetic. Nothing leaves the loopback interface.

const assert = require('node:assert/strict')
const http = require('node:http')
const zlib = require('node:zlib')
const { getEventListeners } = require('node:events')
const { inspect } = require('node:util')
const { after, before, test } = require('node:test')
const { HttpAdapterError, createHttpAdapter } = require('../lib/adapters/http-adapter.cjs')
const {
  STRICT_READ_MAX_RESPONSE_BYTES,
  STRICT_READ_REFUSALS,
  StrictReadTransportError,
  createStrictReadFetch,
} = require('../lib/strict-read-transport.cjs')

const SECRET = 'synthetic-secret-credential'
const QUERY_VALUE = 'synthetic-query-value'
const UPSTREAM_TEXT = 'synthetic-upstream-text'
const FOREIGN_HOST = 'vhost.internal.example.test'
const ORIGIN = 'http://registered.example.test:8080'
const PATHNAME = '/api/items'
const QUERY_KEYS = ['code', 'limit', 'cursor']
const ITEMS = { items: [{ code: 'A-01' }, { code: 'B-02' }] }

const unhandled = []
process.on('unhandledRejection', (reason) => { unhandled.push(reason) })

// Ledger of timers by delay: set, and not cleared since. Each case that looks at it gives the
// wrapper a `deadlineMs` no other timer in this file uses, so `unclearedTimers(deadlineMs)` is
// exactly "deadlines the wrapper armed and has not cleared".
const timersByDelay = new Map()
{
  const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis
  globalThis.setTimeout = (callback, delay, ...args) => {
    const handle = realSetTimeout(callback, delay, ...args)
    if (!timersByDelay.has(delay)) timersByDelay.set(delay, new Set())
    timersByDelay.get(delay).add(handle)
    return handle
  }
  globalThis.clearTimeout = (handle) => {
    for (const handles of timersByDelay.values()) handles.delete(handle)
    return realClearTimeout(handle)
  }
}
const unclearedTimers = (delay) => (timersByDelay.get(delay) || new Set()).size
const abortListeners = (signal) => getEventListeners(signal, 'abort').length

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const deferred = () => {
  let resolve
  const promise = new Promise((accept) => { resolve = accept })
  return { promise, resolve }
}

// A promise under test has to settle by itself: a hang is a failure, not a stuck suite.
async function settled(promise, label, withinMs = 6000) {
  let timer
  const outcome = await Promise.race([
    promise.then((value) => ({ value }), (error) => ({ error })),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), withinMs) }),
  ])
  clearTimeout(timer)
  assert.ok(outcome, `${label}: did not settle within ${withinMs} ms`)
  return outcome
}

const loopbackAuthorities = []

// No request header, credential, query value, response text or address may be readable from an
// error, by any route: message, stack, own properties, JSON, inspection, cause.
function assertValuesFree(error, label) {
  assert.equal(Object.hasOwn(error, 'cause'), false, `${label}: the error carries no cause`)
  const surface = [
    error.message,
    error.stack,
    JSON.stringify(error),
    JSON.stringify(Object.getOwnPropertyNames(error).map((key) => [key, String(error[key])])),
    inspect(error, { showHidden: true, depth: 8 }),
  ].join('\n')
  const values = [SECRET, QUERY_VALUE, UPSTREAM_TEXT, FOREIGN_HOST, 'example.test', '127.0.0.1', ...loopbackAuthorities]
  for (const value of values) {
    assert.equal(surface.includes(value), false, `${label}: the error exposes a request or response value`)
  }
}

async function transportError(promise, kind, label) {
  const { error } = await settled(promise, label)
  assert.ok(error instanceof StrictReadTransportError, `${label}: expected a strict transport error`)
  assert.equal(error.code, `STRICT_READ_${kind.toUpperCase()}`, label)
  assert.equal(error.name, kind === 'aborted' ? 'AbortError' : 'StrictReadTransportError', label)
  assert.deepEqual(Object.keys(error).sort(), ['code', 'name'], label)
  assertValuesFree(error, label)
  return error
}

function fakeStrict(fetchImpl, overrides = {}) {
  return createStrictReadFetch({
    fetchImpl,
    origin: ORIGIN,
    allowed: { method: 'GET', pathname: PATHNAME, queryKeys: QUERY_KEYS },
    maxResponseBytes: 4096,
    deadlineMs: 5003,
    ...overrides,
  })
}

// An upstream body whose reads and cancellation are observable. Nothing is pulled until someone
// reads, so `pulls === 0` means the body was never read. `chunks: null` is a body that stalls.
function observedBody(chunks) {
  const seen = { pulls: 0, cancels: 0 }
  let index = 0
  const stream = new ReadableStream({
    pull(controller) {
      seen.pulls += 1
      if (chunks === null) return new Promise(() => {})
      if (index === chunks.length) controller.close()
      else controller.enqueue(chunks[index++])
      return undefined
    },
    cancel() { seen.cancels += 1 },
  }, { highWaterMark: 0 })
  return { stream, seen }
}

const facts = (strict) => ({ ...strict.facts })

// ---------------------------------------------------------------------------
// Fake fetch
// ---------------------------------------------------------------------------

test('options are validated up front, with messages that name the option and nothing else', () => {
  const good = {
    fetchImpl: async () => new Response('{}'),
    origin: ORIGIN,
    allowed: { method: 'GET', pathname: PATHNAME, queryKeys: QUERY_KEYS },
    maxResponseBytes: 4096,
    deadlineMs: 1000,
  }
  assert.equal(typeof createStrictReadFetch(good).fetch, 'function')
  assert.equal(typeof createStrictReadFetch({ ...good, signal: new AbortController().signal }).fetch, 'function')

  const bad = {
    // No fallback to the global fetch: only the entry may supply one.
    fetchImpl: [undefined, null, 'fetch', {}],
    origin: [
      undefined, 5, '', 'registered.example.test', `${ORIGIN}/`, `${ORIGIN}/api`, 'HTTP://registered.example.test:8080',
      'http://registered.example.test:80', 'http://user@registered.example.test:8080', 'ftp://registered.example.test',
      'file:///etc', 'null', new URL(ORIGIN),
    ],
    allowed: [
      undefined, null, {},
      { ...good.allowed, method: 'POST' }, { ...good.allowed, method: 'get' },
      { ...good.allowed, pathname: undefined }, { ...good.allowed, pathname: 'api/items' }, { ...good.allowed, pathname: '' },
      { ...good.allowed, pathname: '//other.example.test/api/items' }, { ...good.allowed, pathname: '/\\other.example.test/api/items' },
      { ...good.allowed, pathname: `${ORIGIN}/api/items` }, { ...good.allowed, pathname: '/api/items?limit=1' },
      { ...good.allowed, pathname: '/api/items#top' }, { ...good.allowed, pathname: '//[' },
      { ...good.allowed, queryKeys: undefined }, { ...good.allowed, queryKeys: 'limit' }, { ...good.allowed, queryKeys: ['limit', 5] },
      { ...good.allowed, queryKeys: [''] },
    ],
    // A caller can tighten the limit, never lift it past the fixed ceiling.
    maxResponseBytes: [undefined, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '4096', STRICT_READ_MAX_RESPONSE_BYTES + 1],
    deadlineMs: [undefined, 0, -1, 1.5, Number.NaN, 2 ** 31, '1000'],
    signal: [null, {}, { aborted: false }, new AbortController()],
  }
  for (const [option, values] of Object.entries(bad)) {
    for (const value of values) {
      assert.throws(() => createStrictReadFetch({ ...good, [option]: value }), (error) => {
        assert.ok(error instanceof TypeError)
        assert.equal(error.message, `strict read transport: invalid ${option}`)
        assertValuesFree(error, `invalid ${option}`)
        return true
      }, `${option}: ${inspect(value)}`)
    }
  }
  assert.throws(() => createStrictReadFetch(), /invalid fetchImpl/)
})

test('the refusal vocabulary and the size limit are the ones the design fixes', () => {
  assert.deepEqual(STRICT_READ_REFUSALS, ['redirect_refused', 'origin_refused', 'request_not_allowed', 'response_too_large'])
  assert.ok(Object.isFrozen(STRICT_READ_REFUSALS))
  assert.equal(STRICT_READ_MAX_RESPONSE_BYTES, 4 * 1024 * 1024)
})

test('the approved request is rebuilt by the wrapper: fixed method, manual redirect, its own signal', async () => {
  const calls = []
  const upstream = new Response(JSON.stringify(ITEMS), {
    status: 200,
    statusText: 'synthetic-status',
    headers: { 'content-type': 'application/json', 'x-upstream': UPSTREAM_TEXT },
  })
  const strict = fakeStrict(async (url, options) => {
    calls.push({ url, options })
    return upstream
  })
  const caller = new AbortController()
  const address = `${ORIGIN}${PATHNAME}?code=${QUERY_VALUE}&limit=5&cursor=c1`
  const response = await strict.fetch(address, {
    method: 'GET',
    headers: { Authorization: `Bearer ${SECRET}`, Accept: 'application/json' },
    body: undefined,
    signal: caller.signal,
    // None of these may reach the real fetch.
    redirect: 'follow',
    credentials: 'include',
    dispatcher: { dispatch() { throw new Error('a caller dispatcher must never be used') } },
  })

  assert.equal(calls.length, 1)
  const [{ url, options }] = calls
  assert.equal(url, address)
  assert.deepEqual(Object.keys(options).sort(), ['headers', 'method', 'redirect', 'signal'])
  assert.equal(options.method, 'GET')
  assert.equal(options.redirect, 'manual')
  assert.ok(options.signal instanceof AbortSignal)
  assert.notEqual(options.signal, caller.signal)
  assert.deepEqual([...options.headers], [['accept', 'application/json'], ['authorization', `Bearer ${SECRET}`]])

  // The adapter is handed a new Response: the bytes and the status, nothing else of the upstream one.
  assert.notEqual(response, upstream)
  assert.equal(response.status, 200)
  assert.equal(response.ok, true)
  assert.deepEqual([...response.headers], [])
  assert.equal(response.statusText, '')
  assert.equal(response.url, '')
  assert.deepEqual(await response.json(), ITEMS)

  assert.deepEqual(facts(strict), { outbound: 1, refusal: null })
  assert.ok(Object.isFrozen(strict.facts))
  assert.throws(() => { strict.facts.outbound = 0 }, TypeError)
  assert.throws(() => { strict.facts.refusal = 'redirect_refused' }, TypeError)
  assert.deepEqual(facts(strict), { outbound: 1, refusal: null })
})

test('the approved request is fixed when the wrapper is created', async () => {
  const allowed = { method: 'GET', pathname: PATHNAME, queryKeys: ['limit'] }
  let calls = 0
  const strict = fakeStrict(async () => { calls += 1; return new Response('{}') }, { allowed })
  // Editing the object the caller passed in widens nothing afterwards.
  allowed.method = 'POST'
  allowed.pathname = '/api/other'
  allowed.queryKeys.push('debug')
  await transportError(strict.fetch(`${ORIGIN}/api/other?limit=1`), 'request_not_allowed', 'path edited after creation')
  await transportError(strict.fetch(`${ORIGIN}${PATHNAME}?debug=1`), 'request_not_allowed', 'key added after creation')
  await transportError(
    strict.fetch(`${ORIGIN}${PATHNAME}?limit=1`, { method: 'POST' }),
    'request_not_allowed',
    'method edited after creation',
  )
  assert.equal(calls, 0)
  await strict.fetch(`${ORIGIN}${PATHNAME}?limit=1`)
  assert.equal(calls, 1)
})

test('a spelling that normalizes to the approved path is the approved request, and is sent normalized', async () => {
  const sent = []
  const strict = fakeStrict(async (url) => {
    sent.push(url)
    return new Response('{}')
  })
  const spellings = [
    `${ORIGIN}/api/./items?limit=1`,
    `${ORIGIN}/api/x/../items?limit=1`,
    `${ORIGIN}/api/%2e/items?limit=1`,
    `${ORIGIN}/api/x/%2E%2e/items?limit=1`,
    `HTTP://REGISTERED.example.test:8080/api/items?limit=1`,
    `${ORIGIN}/api/items?limit=1#fragment`,
    new URL(`${ORIGIN}/api/items?limit=1`),
  ]
  for (const spelling of spellings) await strict.fetch(spelling)
  assert.deepEqual(sent, spellings.map(() => `${ORIGIN}/api/items?limit=1`))

  // The approved side goes through the same normalization (ADR G5: a single-dot segment in the
  // approved path reads successfully), and no query at all is inside any approved key set.
  const dotted = fakeStrict(async (url) => {
    sent.push(url)
    return new Response('{}')
  }, { allowed: { method: 'GET', pathname: '/api/./items', queryKeys: [] } })
  await dotted.fetch(`${ORIGIN}/api/items`)
  assert.equal(sent.at(-1), `${ORIGIN}/api/items`)
  await transportError(dotted.fetch(`${ORIGIN}/api/items?limit=1`), 'request_not_allowed', 'empty key set')
  assert.equal(facts(strict).outbound, spellings.length)

  // The query, too, goes out as the checked names and values serialize: an encoded spelling of an
  // approved name is sent as the name, and a value cannot carry a second parameter past a server
  // that also splits on `;`.
  const queries = [
    ['?%6Cimit=1', '?limit=1'],
    ['?limit=1;debug=2', '?limit=1%3Bdebug%3D2'],
    ['?code=a%20b&limit=1', '?code=a+b&limit=1'],
    ['?limit', '?limit='],
    ['?limit=1&', '?limit=1'],
    ['?', ''],
    // What the adapter builds is already in this form and goes out unchanged.
    [`?code=${QUERY_VALUE}&limit=5&cursor=c%2F2`, `?code=${QUERY_VALUE}&limit=5&cursor=c%2F2`],
  ]
  for (const [spelled, serialized] of queries) {
    await strict.fetch(`${ORIGIN}${PATHNAME}${spelled}`)
    assert.equal(sent.at(-1), `${ORIGIN}${PATHNAME}${serialized}`, spelled)
  }
})

test('a request outside the registered origin is refused before anything is sent', async () => {
  const addresses = [
    ['another host', 'http://other.example.test:8080/api/items?limit=1'],
    ['another port', 'http://registered.example.test:8081/api/items?limit=1'],
    ['the default port', 'http://registered.example.test/api/items?limit=1'],
    ['another scheme', 'https://registered.example.test:8080/api/items?limit=1'],
    ['the registered host as a leading label', 'http://registered.example.test.other.example.test:8080/api/items'],
    ['the registered authority as userinfo', 'http://registered.example.test:8080@other.example.test/api/items'],
    ['a backslash authority', 'http:\\\\other.example.test:8080/api/items'],
    ['a relative address', '/api/items?limit=1'],
    ['text that is not an address', `not an address ${SECRET}`],
    ['an object that is not an address', new Request(`${ORIGIN}${PATHNAME}`, { method: 'POST', body: SECRET })],
    ['no address', undefined],
  ]
  for (const [label, address] of addresses) {
    let calls = 0
    const strict = fakeStrict(async () => { calls += 1; return new Response('{}') })
    await transportError(strict.fetch(address, { headers: { 'X-Synthetic-Key': SECRET } }), 'origin_refused', label)
    assert.equal(calls, 0, label)
    assert.deepEqual(facts(strict), { outbound: 0, refusal: 'origin_refused' }, label)
  }

  // A `Host` header is the same question asked of the header: exactly the registered host, or refused.
  const hosts = [
    ['a foreign host', { Host: FOREIGN_HOST }],
    ['the registered name without its port', { host: 'registered.example.test' }],
    ['the registered host as a prefix', { HOST: `registered.example.test:8080.${FOREIGN_HOST}` }],
    ['another spelling of the registered host', { Host: 'REGISTERED.example.test:8080' }],
    ['a pair list', [['host', FOREIGN_HOST]]],
    ['a Headers instance', new Headers({ host: `${FOREIGN_HOST}:8080` })],
    ['two spellings of the key, one foreign', { Host: 'registered.example.test:8080', host: FOREIGN_HOST }],
  ]
  for (const [label, headers] of hosts) {
    let calls = 0
    const strict = fakeStrict(async () => { calls += 1; return new Response('{}') })
    await transportError(strict.fetch(`${ORIGIN}${PATHNAME}?limit=1`, { method: 'GET', headers }), 'origin_refused', label)
    assert.equal(calls, 0, label)
    assert.deepEqual(facts(strict), { outbound: 0, refusal: 'origin_refused' }, label)
  }

  // Control: the registered host itself passes, so the refusals above are about the value.
  let calls = 0
  const strict = fakeStrict(async () => { calls += 1; return new Response('{}') })
  await strict.fetch(`${ORIGIN}${PATHNAME}?limit=1`, { headers: { Host: 'registered.example.test:8080' } })
  assert.equal(calls, 1)
  assert.deepEqual(facts(strict), { outbound: 1, refusal: null })
})

test('a request that is not the approved read is refused before anything is sent', async () => {
  const approved = `${ORIGIN}${PATHNAME}?limit=1`
  const cases = [
    // Method, and GET with a body.
    ['POST', approved, { method: 'POST' }],
    ['POST with a body', approved, { method: 'POST', body: '{}' }],
    ['HEAD', approved, { method: 'HEAD' }],
    ['DELETE', approved, { method: 'DELETE' }],
    ['a lower-case method', approved, { method: 'get' }],
    ['a null method', approved, { method: null }],
    ['GET with a body', approved, { method: 'GET', body: '{}' }],
    ['GET with an empty body', approved, { method: 'GET', body: '' }],
    ['a body and no method', approved, { body: JSON.stringify({ code: QUERY_VALUE }) }],
    // Pathname: compared after URL normalization, then exactly.
    ['a trailing slash', `${ORIGIN}/api/items/?limit=1`],
    ['a trailing dot segment', `${ORIGIN}/api/items/.?limit=1`],
    ['a trailing double-dot segment', `${ORIGIN}/api/items/..?limit=1`],
    ['a dot segment that leaves a trailing slash', `${ORIGIN}/api/./items/?limit=1`],
    ['an encoded double-dot segment', `${ORIGIN}/api/%2e%2e/items?limit=1`],
    ['upper case in the last segment', `${ORIGIN}/api/Items?limit=1`],
    ['upper case in the first segment', `${ORIGIN}/API/items?limit=1`],
    ['a percent-encoded letter', `${ORIGIN}/api/%69tems?limit=1`],
    ['a doubled slash', `${ORIGIN}/api//items?limit=1`],
    ['a path parameter', `${ORIGIN}/api/items;v=2?limit=1`],
    ['a longer path', `${ORIGIN}/api/items/A-01?limit=1`],
    ['a shorter path', `${ORIGIN}/api?limit=1`],
    ['a sibling path', `${ORIGIN}/api/items2?limit=1`],
    ['the root', `${ORIGIN}/?limit=1`],
    ['a backslash path', `${ORIGIN}\\api\\items\\..\\other?limit=1`],
    // Query parameter names.
    ['an extra query key', `${ORIGIN}${PATHNAME}?limit=1&debug=${QUERY_VALUE}`],
    ['only a foreign query key', `${ORIGIN}${PATHNAME}?${QUERY_VALUE}=1`],
    ['an approved key in another case', `${ORIGIN}${PATHNAME}?Limit=1`],
    ['an encoded foreign key', `${ORIGIN}${PATHNAME}?limit=1&%64ebug=1`],
    ['an empty key', `${ORIGIN}${PATHNAME}?limit=1&=1`],
    // Credentials in the address, and call options that are not what an adapter sends.
    ['userinfo in the address', `http://user:${SECRET}@registered.example.test:8080${PATHNAME}?limit=1`],
    ['a header value fetch would reject', approved, { headers: { 'X-Synthetic-Key': `${SECRET}\r\nX-Injected: 1` } }],
    ['headers that are not headers', approved, { headers: null }],
    ['a signal that is not an AbortSignal', approved, { signal: { aborted: false } }],
  ]
  for (const [label, address, init] of cases) {
    let calls = 0
    const strict = fakeStrict(async () => { calls += 1; return new Response('{}') })
    await transportError(strict.fetch(address, init), 'request_not_allowed', label)
    assert.equal(calls, 0, label)
    assert.deepEqual(facts(strict), { outbound: 0, refusal: 'request_not_allowed' }, label)
  }

  // Controls: the approved request with every approved key, with none, and with no options at all.
  let calls = 0
  const strict = fakeStrict(async () => { calls += 1; return new Response('{}') })
  await strict.fetch(`${ORIGIN}${PATHNAME}?code=${QUERY_VALUE}&limit=1&cursor=c1`, { method: 'GET', body: undefined })
  await strict.fetch(`${ORIGIN}${PATHNAME}`, { body: null })
  await strict.fetch(`${ORIGIN}${PATHNAME}?limit=1`)
  assert.equal(calls, 3)
  assert.deepEqual(facts(strict), { outbound: 3, refusal: null })

  // The first refusal is the one `facts` keeps; later calls still count what they send.
  await transportError(strict.fetch('http://other.example.test:8080/api/items'), 'origin_refused', 'first refusal')
  await transportError(strict.fetch(approved, { method: 'POST' }), 'request_not_allowed', 'second refusal')
  await strict.fetch(approved)
  assert.deepEqual(facts(strict), { outbound: 4, refusal: 'origin_refused' })
})

test('every 3xx is refused, in whichever form fetch reports it, and its body is cancelled unread', async () => {
  for (const status of [300, 301, 302, 303, 305, 307, 308, 399]) {
    const { stream, seen } = observedBody([new TextEncoder().encode(UPSTREAM_TEXT)])
    const strict = fakeStrict(async () => new Response(stream, {
      status,
      headers: { location: `http://other.example.test/landing?token=${SECRET}` },
    }))
    await transportError(strict.fetch(`${ORIGIN}${PATHNAME}`), 'redirect_refused', `status ${status}`)
    assert.deepEqual(facts(strict), { outbound: 1, refusal: 'redirect_refused' }, `status ${status}`)
    assert.deepEqual(seen, { pulls: 0, cancels: 1 }, `status ${status}`)
  }

  // 304 has no body to cancel; it is a 3xx all the same.
  const notModified = fakeStrict(async () => new Response(null, { status: 304 }))
  await transportError(notModified.fetch(`${ORIGIN}${PATHNAME}`), 'redirect_refused', 'status 304')

  // The form the fetch standard specifies for `redirect: 'manual'` (Node does not produce it).
  const opaque = fakeStrict(async () => ({ status: 0, type: 'opaqueredirect', redirected: false, headers: new Headers(), body: null }))
  await transportError(opaque.fetch(`${ORIGIN}${PATHNAME}`), 'redirect_refused', 'opaque redirect')

  // A fetch that followed a redirect anyway: the response is a 200 from somewhere else.
  const { stream, seen } = observedBody([new TextEncoder().encode(UPSTREAM_TEXT)])
  const followed = fakeStrict(async () => Object.defineProperty(new Response(stream), 'redirected', { value: true }))
  await transportError(followed.fetch(`${ORIGIN}${PATHNAME}`), 'redirect_refused', 'followed redirect')
  assert.deepEqual(seen, { pulls: 0, cancels: 1 })
  assert.deepEqual(facts(followed), { outbound: 1, refusal: 'redirect_refused' })
})

test('a response that is not a 2xx reaches the adapter as a status alone, its body cancelled unread', async () => {
  for (const status of [400, 401, 403, 404, 409, 429, 500, 502, 503, 599]) {
    const DEADLINE = 5101
    const { stream, seen } = observedBody([new TextEncoder().encode(JSON.stringify({ error: UPSTREAM_TEXT, token: SECRET }))])
    const upstream = new Response(stream, {
      status,
      statusText: UPSTREAM_TEXT,
      headers: { 'content-type': 'application/json', 'www-authenticate': `Bearer realm="${UPSTREAM_TEXT}"`, 'content-length': '999999999' },
    })
    const caller = new AbortController()
    const strict = fakeStrict(async () => upstream, { deadlineMs: DEADLINE })
    const response = await strict.fetch(`${ORIGIN}${PATHNAME}`, { signal: caller.signal })
    assert.notEqual(response, upstream)
    assert.equal(response.status, status)
    assert.equal(response.ok, false)
    assert.equal(response.body, null)
    assert.equal(response.statusText, '')
    assert.deepEqual([...response.headers], [])
    assert.equal(await response.text(), '')
    assert.deepEqual(seen, { pulls: 0, cancels: 1 }, `status ${status}`)
    assert.deepEqual(facts(strict), { outbound: 1, refusal: null })
    assert.equal(unclearedTimers(DEADLINE), 0)
    assert.equal(abortListeners(caller.signal), 0)
  }

  // A status no Response can carry, and a response with no usable status, fail closed: neither
  // becomes an empty success.
  for (const upstream of [
    { status: 999, headers: new Headers(), body: null },
    { status: 0, type: 'error', headers: new Headers(), body: null },
    { status: 199, headers: new Headers(), body: null },
    { status: '200', headers: new Headers(), body: null },
    { ok: true, async text() { return JSON.stringify(ITEMS) } },
    {},
    null,
    undefined,
    `${UPSTREAM_TEXT}`,
  ]) {
    const strict = fakeStrict(async () => upstream)
    await transportError(strict.fetch(`${ORIGIN}${PATHNAME}`), 'failed', `upstream ${inspect(upstream)}`)
    assert.deepEqual(facts(strict), { outbound: 1, refusal: null })
  }

  // Releasing the upstream body never adds an error of its own, even when the body cannot be reached.
  const unreachable = fakeStrict(async () => ({
    status: 502,
    headers: new Headers(),
    get body() { throw new Error(SECRET) },
  }))
  const bodyless = await unreachable.fetch(`${ORIGIN}${PATHNAME}`)
  assert.equal(bodyless.status, 502)
  assert.equal(bodyless.body, null)

  // A 2xx whose body is not a stream fails closed too; a 2xx with no body at all is an empty 2xx.
  const noStream = fakeStrict(async () => ({ status: 200, headers: new Headers(), async text() { return '{}' } }))
  await transportError(noStream.fetch(`${ORIGIN}${PATHNAME}`), 'failed', 'a 2xx without a body stream')
  const empty = fakeStrict(async () => new Response(null, { status: 204 }))
  const response = await empty.fetch(`${ORIGIN}${PATHNAME}`)
  assert.equal(response.status, 204)
  assert.equal(await response.text(), '')
})

test('the size limit counts the bytes actually read; a declared length is only an early refusal', async () => {
  const address = `${ORIGIN}${PATHNAME}?limit=1`
  const kib = () => new Uint8Array(1024).fill(0x61)

  // Declared over the limit: refused with nothing read.
  {
    const { stream, seen } = observedBody([kib()])
    const strict = fakeStrict(async () => new Response(stream, { headers: { 'content-length': '4097' } }))
    await transportError(strict.fetch(address), 'response_too_large', 'declared length')
    assert.deepEqual(seen, { pulls: 0, cancels: 1 })
    assert.deepEqual(facts(strict), { outbound: 1, refusal: 'response_too_large' })
  }
  // Declared at the limit and delivered at the limit: accepted, byte for byte.
  {
    const { stream, seen } = observedBody([kib(), kib(), kib(), kib()])
    const strict = fakeStrict(async () => new Response(stream, { headers: { 'content-length': '4096' } }))
    const response = await strict.fetch(address)
    assert.equal(await response.text(), 'a'.repeat(4096))
    assert.deepEqual(seen, { pulls: 5, cancels: 0 })
    assert.deepEqual(facts(strict), { outbound: 1, refusal: null })
  }
  // No declared length (a chunked response): one byte over is refused, and reading stops there.
  {
    const { stream, seen } = observedBody([kib(), kib(), kib(), kib(), new Uint8Array(1), kib(), kib()])
    const strict = fakeStrict(async () => new Response(stream))
    await transportError(strict.fetch(address), 'response_too_large', 'streamed over the limit')
    assert.deepEqual(seen, { pulls: 5, cancels: 1 })
    assert.deepEqual(facts(strict), { outbound: 1, refusal: 'response_too_large' })
  }
  // A declared length under the limit proves nothing - for a compressed response it is the
  // compressed size - and one that is not a number proves nothing either. The count decides.
  for (const declared of ['133', 'not-a-number', '']) {
    const { stream, seen } = observedBody([kib(), kib(), kib(), kib(), kib()])
    const strict = fakeStrict(async () => new Response(stream, { headers: { 'content-length': declared, 'content-encoding': 'gzip' } }))
    await transportError(strict.fetch(address), 'response_too_large', `declared ${declared}`)
    assert.deepEqual(seen, { pulls: 5, cancels: 1 })
  }
  // The real limit: exactly 4 MiB is accepted, one more byte is not.
  {
    const exact = Buffer.alloc(STRICT_READ_MAX_RESPONSE_BYTES, 0x62)
    const strict = fakeStrict(async () => new Response(exact), { maxResponseBytes: STRICT_READ_MAX_RESPONSE_BYTES })
    const bytes = Buffer.from(await (await strict.fetch(address)).arrayBuffer())
    assert.equal(bytes.length, STRICT_READ_MAX_RESPONSE_BYTES)
    assert.ok(bytes.equals(exact))
    const over = fakeStrict(
      async () => new Response(Buffer.alloc(STRICT_READ_MAX_RESPONSE_BYTES + 1, 0x62)),
      { maxResponseBytes: STRICT_READ_MAX_RESPONSE_BYTES },
    )
    await transportError(over.fetch(address), 'response_too_large', 'one byte over 4 MiB')
  }
  // A body that arrives one byte at a time - exactly at the limit, or ending between two joins -
  // is put back together intact, and is never held as more than 1024 separate chunks, each of
  // which costs far more memory than the byte it carries.
  for (const length of [4096, 1500]) {
    const expected = Buffer.from(Array.from({ length }, (_, index) => index % 251))
    const { stream, seen } = observedBody(Array.from(expected, (byte) => Uint8Array.of(byte)))
    const strict = fakeStrict(async () => new Response(stream))
    const { concat } = Buffer
    let longest = 0
    Buffer.concat = (list, ...rest) => {
      longest = Math.max(longest, list.length)
      return concat(list, ...rest)
    }
    let response
    try {
      response = await strict.fetch(address)
    } finally {
      Buffer.concat = concat
    }
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(expected), `${length} one-byte chunks`)
    assert.equal(longest, 1024, `${length} one-byte chunks`)
    assert.deepEqual(seen, { pulls: length + 1, cancels: 0 })
  }
  // Empty chunks are part of a body like any other chunk...
  {
    const { stream } = observedBody([new Uint8Array(0), kib(), new Uint8Array(0), kib(), new Uint8Array(0)])
    const strict = fakeStrict(async () => new Response(stream))
    assert.equal(await (await strict.fetch(address)).text(), 'a'.repeat(2048))
  }
  // ...but they carry no bytes, so only the number of reads can stop a body made of them.
  {
    const { stream, seen } = observedBody(Array.from({ length: 3 * 4096 }, () => new Uint8Array(0)))
    const strict = fakeStrict(async () => new Response(stream))
    await transportError(strict.fetch(address), 'response_too_large', 'empty chunks')
    assert.deepEqual(seen, { pulls: 4097, cancels: 1 })
    assert.deepEqual(facts(strict), { outbound: 1, refusal: 'response_too_large' })
  }
  // A chunk that is not bytes cannot be counted: fail closed at that chunk, not after buffering
  // whatever follows it uncounted.
  {
    const { stream, seen } = observedBody(['a chunk of text', kib(), kib(), kib(), kib(), kib(), kib()])
    const strict = fakeStrict(async () => new Response(stream))
    await transportError(strict.fetch(address), 'failed', 'a chunk that is not bytes')
    assert.deepEqual(seen, { pulls: 1, cancels: 1 })
  }
})

test('a signal that has already fired sends nothing and arms nothing', async () => {
  for (const which of ['entry', 'call']) {
    const DEADLINE = 5201
    const fired = new AbortController()
    fired.abort(new Error(SECRET))
    let calls = 0
    const strict = fakeStrict(
      async () => { calls += 1; return new Response('{}') },
      which === 'entry' ? { signal: fired.signal, deadlineMs: DEADLINE } : { deadlineMs: DEADLINE },
    )
    const pending = strict.fetch(`${ORIGIN}${PATHNAME}?code=${QUERY_VALUE}`, which === 'call' ? { signal: fired.signal } : {})
    await transportError(pending, 'aborted', `${which} signal already fired`)
    assert.equal(calls, 0)
    assert.deepEqual(facts(strict), { outbound: 0, refusal: null })
    assert.equal(unclearedTimers(DEADLINE), 0)
    assert.equal(abortListeners(fired.signal), 0)
  }
})

test('the entry signal, the adapter signal and the deadline each abort the request and leave nothing behind', async () => {
  for (const source of ['entry', 'call', 'deadline']) {
    const DEADLINE = source === 'deadline' ? 97 : 5301
    const entry = new AbortController()
    const call = new AbortController()
    const arrived = deferred()
    let outboundSignal
    // A fetch that honours its signal the way the real one does, and rejects with text of its own.
    const strict = fakeStrict((url, options) => new Promise((resolve, reject) => {
      outboundSignal = options.signal
      options.signal.addEventListener('abort', () => reject(new Error(`aborted ${SECRET} ${url}`)), { once: true })
      arrived.resolve()
    }), { signal: entry.signal, deadlineMs: DEADLINE })
    const started = Date.now()
    const pending = strict.fetch(`${ORIGIN}${PATHNAME}?code=${QUERY_VALUE}`, { signal: call.signal })
    await arrived.promise
    // In flight: one deadline armed, one listener on each caller signal.
    assert.deepEqual([unclearedTimers(DEADLINE), abortListeners(entry.signal), abortListeners(call.signal)], [1, 1, 1], source)
    assert.equal(outboundSignal.aborted, false)
    if (source === 'entry') entry.abort(new Error(SECRET))
    if (source === 'call') call.abort(new Error(SECRET))
    await transportError(pending, 'aborted', `aborted by ${source}`)
    if (source === 'deadline') assert.ok(Date.now() - started >= DEADLINE - 25, 'the deadline did not fire early')
    assert.equal(outboundSignal.aborted, true)
    // The caller's abort reason is not passed on to the outbound request.
    assert.equal(String(outboundSignal.reason).includes(SECRET), false)
    assert.deepEqual([unclearedTimers(DEADLINE), abortListeners(entry.signal), abortListeners(call.signal)], [0, 0, 0], source)
    assert.deepEqual(facts(strict), { outbound: 1, refusal: null })
  }
})

test('the deadline covers the body: a response that stalls after its headers is aborted and cancelled', async () => {
  const DEADLINE = 89
  const { stream, seen } = observedBody(null)
  const caller = new AbortController()
  // This fetch does not connect its signal to the body, so only the wrapper can stop the read.
  const strict = fakeStrict(async () => new Response(stream), { deadlineMs: DEADLINE })
  const started = Date.now()
  await transportError(strict.fetch(`${ORIGIN}${PATHNAME}`, { signal: caller.signal }), 'aborted', 'stalled body')
  assert.ok(Date.now() - started >= DEADLINE - 25, 'the deadline did not fire early')
  assert.deepEqual(seen, { pulls: 1, cancels: 1 })
  assert.equal(unclearedTimers(DEADLINE), 0)
  assert.equal(abortListeners(caller.signal), 0)
  assert.deepEqual(facts(strict), { outbound: 1, refusal: null })
})

test('a response that only arrives after the abort is not handed over', async () => {
  const DEADLINE = 23
  const { stream, seen } = observedBody([new TextEncoder().encode(JSON.stringify(ITEMS))])
  // This fetch ignores its signal altogether and answers late.
  const strict = fakeStrict(async () => {
    await sleep(120)
    return new Response(stream)
  }, { deadlineMs: DEADLINE })
  await transportError(strict.fetch(`${ORIGIN}${PATHNAME}`), 'aborted', 'late response')
  assert.deepEqual(seen, { pulls: 0, cancels: 1 })
  assert.equal(unclearedTimers(DEADLINE), 0)
})

test('a completed call clears its deadline and its listeners, every time', async () => {
  const DEADLINE = 5401
  const entry = new AbortController()
  const call = new AbortController()
  let inFlight
  const strict = fakeStrict(async () => {
    inFlight = [unclearedTimers(DEADLINE), abortListeners(entry.signal), abortListeners(call.signal)]
    return new Response(JSON.stringify(ITEMS))
  }, { signal: entry.signal, deadlineMs: DEADLINE })
  for (let round = 0; round < 3; round += 1) {
    const response = await strict.fetch(`${ORIGIN}${PATHNAME}?limit=1`, { signal: call.signal })
    assert.deepEqual(await response.json(), ITEMS)
    assert.deepEqual(inFlight, [1, 1, 1])
    assert.deepEqual([unclearedTimers(DEADLINE), abortListeners(entry.signal), abortListeners(call.signal)], [0, 0, 0])
  }
  // Refusals and non-2xx answers go through the same cleanup.
  await transportError(strict.fetch(`${ORIGIN}${PATHNAME}/?limit=1`, { signal: call.signal }), 'request_not_allowed', 'refused')
  assert.deepEqual([unclearedTimers(DEADLINE), abortListeners(entry.signal), abortListeners(call.signal)], [0, 0, 0])
  // Aborting afterwards reaches nothing.
  entry.abort()
  call.abort()
  assert.deepEqual(facts(strict), { outbound: 3, refusal: 'request_not_allowed' })
})

test('whatever fetch or the body stream throws is replaced by one fixed error', async () => {
  const address = `${ORIGIN}${PATHNAME}?code=${QUERY_VALUE}`
  const hostile = { get message() { throw new Error(SECRET) }, get name() { throw new Error(SECRET) } }
  const thrown = [
    new TypeError('fetch failed', { cause: new Error(`connect ECONNREFUSED 127.0.0.1:8080 ${SECRET}`) }),
    Object.assign(new Error('getaddrinfo ENOTFOUND registered.example.test'), { code: 'ENOTFOUND', hostname: 'registered.example.test' }),
    // An AbortError the wrapper did not cause is a failure, not its own abort.
    new DOMException(`aborted elsewhere ${SECRET}`, 'AbortError'),
    SECRET,
    undefined,
    null,
    hostile,
  ]
  for (const value of thrown) {
    for (const mode of ['rejects', 'throws']) {
      const strict = fakeStrict(mode === 'rejects' ? async () => { throw value } : () => { throw value })
      await transportError(strict.fetch(address, { headers: { Authorization: `Bearer ${SECRET}` } }), 'failed', `fetch ${mode}`)
      assert.deepEqual(facts(strict), { outbound: 1, refusal: null })
    }
  }

  // The body fails part-way through.
  let pulls = 0
  const broken = new ReadableStream({
    pull(controller) {
      pulls += 1
      if (pulls === 1) controller.enqueue(new TextEncoder().encode('{"items":['))
      else controller.error(new Error(`socket hang up ${SECRET}`))
    },
  }, { highWaterMark: 0 })
  const strict = fakeStrict(async () => new Response(broken))
  await transportError(strict.fetch(address), 'failed', 'body stream error')
  assert.deepEqual(facts(strict), { outbound: 1, refusal: null })
})

// ---------------------------------------------------------------------------
// Loopback server, real fetch
// ---------------------------------------------------------------------------

const LIMIT = 64 * 1024
const FITS = JSON.stringify({ pad: 'x'.repeat(LIMIT - 10) })
const GZIP_FITS = zlib.gzipSync(Buffer.from(FITS))
const GZIP_OVER = zlib.gzipSync(Buffer.alloc(LIMIT + 1, 0x20))
const DRIBBLED = JSON.stringify({ pad: 'y'.repeat(1500) })

const servers = []
let registered
let elsewhere

// Every request is recorded before it is routed. `closed` resolves once the response is over,
// with whether the server got to finish it: `false` means the client went away first.
async function listen(routes) {
  const hits = []
  const waiting = []
  const server = http.createServer((req, res) => {
    const hit = {
      method: req.method,
      url: req.url,
      pathname: new URL(req.url, 'http://loopback.invalid').pathname,
      headers: req.headers,
      hosts: req.rawHeaders.filter((_, index, all) => index % 2 === 1 && all[index - 1].toLowerCase() === 'host'),
      closed: deferred(),
    }
    res.on('error', () => {})
    res.once('close', () => hit.closed.resolve(res.writableFinished))
    hits.push(hit)
    for (const waiter of waiting.splice(0)) waiter(hit)
    const route = routes[hit.pathname]
    if (route) route(req, res)
    else res.writeHead(404).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const { port } = server.address()
  loopbackAuthorities.push(`:${port}`)
  return {
    origin: `http://127.0.0.1:${port}`,
    host: `127.0.0.1:${port}`,
    // The hits from now on, so each case counts only its own requests.
    mark() {
      const from = hits.length
      return () => hits.slice(from)
    },
    nextHit: () => new Promise((resolve) => { waiting.push(resolve) }),
  }
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

// Keep sending until the client goes away, without queueing more than the socket will take.
function pour(res, first, chunk = Buffer.alloc(16 * 1024, 0x63)) {
  if (first) res.write(first)
  const timer = setInterval(() => {
    if (!res.destroyed && res.socket && !res.socket.destroyed && !res.writableNeedDrain) res.write(chunk)
  }, 5)
  res.once('close', () => clearInterval(timer))
}

before(async () => {
  elsewhere = await listen({
    '/landing': (req, res) => json(res, 200, { landed: true }),
  })
  registered = await listen({
    '/api/items': (req, res) => json(res, 200, ITEMS),
    '/api/landing': (req, res) => json(res, 200, { landed: true }),
    '/api/moved-away': (req, res) => {
      res.writeHead(302, { location: `${elsewhere.origin}/landing?token=${SECRET}` })
      res.end(UPSTREAM_TEXT)
    },
    '/api/moved-here': (req, res) => {
      res.writeHead(307, { location: '/api/landing' })
      res.end()
    },
    // Headers that declare one byte over the limit, then a body that never comes.
    '/api/declared-huge': (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(LIMIT + 1) })
      res.write('{')
    },
    '/api/endless': (req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      pour(res)
    },
    '/api/gzip-over': (req, res) => {
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': String(GZIP_OVER.length) })
      res.end(GZIP_OVER)
    },
    '/api/gzip-fits': (req, res) => {
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': String(GZIP_FITS.length) })
      res.end(GZIP_FITS)
    },
    // One byte per HTTP chunk, one chunk per turn of the event loop. Written in one go the bytes
    // do not stay apart: the server in Node 26 sends them as a single chunk, and fetch in Node 20
    // and 22 joins the chunks that arrive together.
    '/api/dribble': async (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      for (const byte of Buffer.from(DRIBBLED)) {
        if (res.destroyed) return
        res.write(Buffer.of(byte))
        await new Promise(setImmediate)
      }
      res.end()
    },
    '/api/no-headers': () => {},
    '/api/stalled-body': (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"items":[')
    },
    // Never silent and never over the limit: one byte every few milliseconds, for as long as the
    // client stays.
    '/api/drip': (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      pour(res, '{"items":[', Buffer.of(0x20))
    },
    '/api/hangup': (req) => { req.socket.destroy() },
    '/api/hangup-mid-body': (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '4096' })
      res.write('{"items":[')
      setTimeout(() => req.socket.destroy(), 30)
    },
    '/api/error': (req, res) => json(res, 404, { error: UPSTREAM_TEXT, token: SECRET }),
    '/api/error-endless': (req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      pour(res, `{"error":"${UPSTREAM_TEXT}","detail":"`)
    },
  })
})

after(async () => {
  for (const server of servers) {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
})

// The real fetch, with every upstream Response kept reachable. Node cancels an unconsumed body
// when its Response is garbage collected; keeping them means a body the wrapper failed to cancel
// stays open for the server to see, instead of being tidied up behind the wrapper's back.
const upstreamResponses = []
async function realFetch(input, init) {
  const response = await fetch(input, init)
  upstreamResponses.push(response)
  return response
}

const strictFor = (pathname, overrides = {}) => createStrictReadFetch({
  fetchImpl: realFetch,
  origin: registered.origin,
  allowed: { method: 'GET', pathname, queryKeys: QUERY_KEYS },
  maxResponseBytes: LIMIT,
  deadlineMs: 4000,
  ...overrides,
})

// The unmodified HTTP adapter, reading its one object from `pathname` through `fetchImpl`.
function adapterFor(fetchImpl, pathname, { objectConfig = {}, headers, timeoutMs } = {}) {
  return createHttpAdapter({
    fetchImpl,
    system: {
      id: 'sys_strict_read',
      name: 'Strict read fixture',
      kind: 'http',
      role: 'source',
      credentials: { bearerToken: SECRET, apiKey: SECRET },
      config: {
        // The path prefix is not part of the origin and is no fence: the adapter resolves from the root.
        baseUrl: `${registered.origin}/base-prefix/`,
        apiKeyHeader: 'X-Synthetic-Key',
        ...(headers ? { headers } : {}),
        ...(timeoutMs ? { timeoutMs } : {}),
        objects: { items: { path: pathname, operations: ['read'], ...objectConfig } },
      },
    },
  })
}

async function adapterError(promise, code, label) {
  const { error } = await settled(promise, label)
  assert.ok(error instanceof HttpAdapterError, `${label}: expected the adapter's own error`)
  assert.equal(error.details.code, code, label)
  assertValuesFree(error, label)
  return error
}

async function clientWentAway(hit, label) {
  const { value: finished } = await settled(hit.closed.promise, `${label}: the server sees the connection close`)
  assert.equal(finished, false, `${label}: the client must be gone before the server finishes the response`)
}

// On a busy machine a deadline can pass before the request has reached the server, which then has no
// connection to see closing. Such a round proves nothing about the source, so it is run again.
async function untilItArrives(label, round) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const here = registered.mark()
    await round()
    if (here().length > 0) return clientWentAway(here()[0], label)
  }
  return assert.fail(`${label}: the request never reached the server`)
}

test('loopback: the approved read goes out once per call, to the registered origin, and comes back intact', async () => {
  const DEADLINE = 4111
  const here = registered.mark()
  const strict = strictFor('/api/items', { deadlineMs: DEADLINE })
  const adapter = adapterFor(strict.fetch, '/api/items')
  assert.deepEqual((await adapter.read({ object: 'items', limit: 5, filters: { code: QUERY_VALUE } })).raw, ITEMS)
  assert.deepEqual((await adapter.read({ object: 'items', limit: 5, cursor: 'c2' })).raw, ITEMS)
  const hits = here()
  assert.deepEqual(hits.map((hit) => [hit.method, hit.url]), [
    ['GET', `/api/items?code=${QUERY_VALUE}&limit=5`],
    ['GET', '/api/items?limit=5&cursor=c2'],
  ])
  for (const hit of hits) {
    assert.equal(hit.headers.authorization, `Bearer ${SECRET}`)
    assert.equal(hit.headers['x-synthetic-key'], SECRET)
    assert.deepEqual(hit.hosts, [registered.host])
  }
  assert.deepEqual(facts(strict), { outbound: 2, refusal: null })
  assert.equal(unclearedTimers(DEADLINE), 0)
})

test('loopback: a 302 to another origin is refused and the second request is never sent', async () => {
  const here = registered.mark()
  const there = elsewhere.mark()
  const strict = strictFor('/api/moved-away')
  const error = await adapterError(
    adapterFor(strict.fetch, '/api/moved-away').read({ object: 'items', limit: 5 }),
    'FETCH_FAILED',
    'cross-origin redirect',
  )
  assert.equal(error.details.causeName, 'StrictReadTransportError')
  assert.deepEqual(facts(strict), { outbound: 1, refusal: 'redirect_refused' })
  assert.equal(here().length, 1)
  assert.equal(there().length, 0, 'the redirect target must not have been contacted')

  // Control: the same adapter on the bare fetch follows the redirect and carries the API key to
  // the other origin. Without it the zero above could be a fixture that never redirects.
  await adapterFor(fetch, '/api/moved-away').read({ object: 'items', limit: 5 })
  assert.equal(there().length, 1)
  assert.equal(there()[0].headers['x-synthetic-key'], SECRET)
})

test('loopback: a 307 to the same origin is refused too', async () => {
  const here = registered.mark()
  const strict = strictFor('/api/moved-here')
  await transportError(strict.fetch(`${registered.origin}/api/moved-here?limit=5`), 'redirect_refused', 'same-origin redirect')
  assert.deepEqual(facts(strict), { outbound: 1, refusal: 'redirect_refused' })
  assert.deepEqual(here().map((hit) => hit.pathname), ['/api/moved-here'])
})

test('loopback: another origin, a foreign Host, a system-side path or query key - nothing is sent', async () => {
  const here = registered.mark()
  const there = elsewhere.mark()

  const absolute = strictFor('/api/items')
  await transportError(
    absolute.fetch(`${elsewhere.origin}/api/items?limit=5`, { headers: { 'X-Synthetic-Key': SECRET } }),
    'origin_refused',
    'an absolute address on another origin',
  )
  assert.deepEqual(facts(absolute), { outbound: 0, refusal: 'origin_refused' })

  // The system configuration is what could add these; the wrapper is the layer under that check.
  const systemSide = [
    ['a foreign Host header', { headers: { Host: FOREIGN_HOST } }, '/api/items', 'origin_refused'],
    ['an entry path that is not the approved one', {}, '/api/landing', 'request_not_allowed'],
    ['an entry query key that is not approved', { objectConfig: { query: { debug: QUERY_VALUE } } }, '/api/items', 'request_not_allowed'],
  ]
  for (const [label, options, entryPath, refusal] of systemSide) {
    const strict = strictFor('/api/items')
    const error = await adapterError(
      adapterFor(strict.fetch, entryPath, options).read({ object: 'items', limit: 5 }),
      'FETCH_FAILED',
      label,
    )
    assert.equal(error.details.causeName, 'StrictReadTransportError')
    assert.deepEqual(facts(strict), { outbound: 0, refusal }, label)
  }

  // The adapter's other legs go through the same fetch, so a caller-steered connection test on an
  // adapter built this way reaches nothing but the approved read.
  const probing = strictFor('/api/items')
  const probe = await adapterFor(probing.fetch, '/api/items').testConnection({ path: '/api/landing' })
  assert.equal(probe.ok, false)
  assert.equal(probe.code, 'FETCH_FAILED')
  assert.deepEqual(facts(probing), { outbound: 0, refusal: 'request_not_allowed' })

  assert.equal(here().length, 0)
  assert.equal(there().length, 0)
})

test('loopback: a declared length over the limit is refused before the body is read', async () => {
  const here = registered.mark()
  const strict = strictFor('/api/declared-huge', { deadlineMs: 2900 })
  // The body never arrives, so only the declared length can produce this refusal; a wrapper that
  // waited to count bytes would end in the deadline instead.
  await transportError(strict.fetch(`${registered.origin}/api/declared-huge`), 'response_too_large', 'declared length')
  assert.deepEqual(facts(strict), { outbound: 1, refusal: 'response_too_large' })
  await clientWentAway(here()[0], 'declared length')
})

test('loopback: a chunked response that passes the limit is cancelled', async () => {
  const here = registered.mark()
  const strict = strictFor('/api/endless', { deadlineMs: 2900 })
  await transportError(strict.fetch(`${registered.origin}/api/endless`), 'response_too_large', 'chunked over the limit')
  assert.deepEqual(facts(strict), { outbound: 1, refusal: 'response_too_large' })
  await clientWentAway(here()[0], 'chunked over the limit')
})

test('loopback: the limit applies to the decoded bytes of a compressed response', async () => {
  // On the wire this response is a small fraction of the limit, and says so in content-length.
  assert.ok(GZIP_OVER.length < LIMIT / 100)
  const over = strictFor('/api/gzip-over')
  await transportError(over.fetch(`${registered.origin}/api/gzip-over`), 'response_too_large', 'compressed over the limit')
  assert.deepEqual(facts(over), { outbound: 1, refusal: 'response_too_large' })

  // Control: decoded to exactly the limit it is accepted, decoded.
  const fits = strictFor('/api/gzip-fits')
  const response = await fits.fetch(`${registered.origin}/api/gzip-fits`)
  assert.equal(Buffer.byteLength(FITS), LIMIT)
  assert.equal(await response.text(), FITS)
  assert.deepEqual(facts(fits), { outbound: 1, refusal: null })
})

test('loopback: a body the source sends one byte at a time comes back intact', async () => {
  // Fetch hands this body over a read per byte, or nearly: more reads than the wrapper holds as
  // separate chunks, though how many is up to timing - the joining itself is pinned above, with a
  // stream this file controls. The deadline is not the subject: a busy machine takes its time.
  const strict = strictFor('/api/dribble', { deadlineMs: 20011 })
  const result = await adapterFor(strict.fetch, '/api/dribble').read({ object: 'items', limit: 5 })
  assert.deepEqual(result.raw, JSON.parse(DRIBBLED))
  assert.deepEqual(facts(strict), { outbound: 1, refusal: null })
})

test('loopback: a source that never answers is aborted at the deadline and sees its connection close', async () => {
  const DEADLINE = 173
  await untilItArrives('no headers', async () => {
    const strict = strictFor('/api/no-headers', { deadlineMs: DEADLINE })
    const started = Date.now()
    // The adapter reports the wrapper's abort as its own timeout.
    await adapterError(adapterFor(strict.fetch, '/api/no-headers').read({ object: 'items', limit: 5 }), 'TIMEOUT', 'no headers')
    assert.ok(Date.now() - started >= DEADLINE - 25, 'the deadline did not fire early')
    assert.deepEqual(facts(strict), { outbound: 1, refusal: null })
    assert.equal(unclearedTimers(DEADLINE), 0)
  })

  // The adapter's own, shorter timeout still ends the request through the wrapper. The wrapper's
  // deadline lies beyond the time this case waits, so settling at all means it was not the deadline.
  const WRAPPER_DEADLINE = 9000
  await untilItArrives('adapter timeout', async () => {
    const patient = strictFor('/api/no-headers', { deadlineMs: WRAPPER_DEADLINE })
    await adapterError(
      adapterFor(patient.fetch, '/api/no-headers', { timeoutMs: 120 }).read({ object: 'items', limit: 5 }),
      'TIMEOUT',
      'adapter timeout',
    )
    assert.equal(unclearedTimers(WRAPPER_DEADLINE), 0)
  })
})

test('loopback: the deadline covers the body - one that stalls after its headers, and one that keeps arriving', async () => {
  // The deadline is for the whole call: a body that never goes quiet does not put it off.
  for (const [pathname, DEADLINE] of [['/api/stalled-body', 181], ['/api/drip', 191]]) {
    await untilItArrives(pathname, async () => {
      const strict = strictFor(pathname, { deadlineMs: DEADLINE })
      const started = Date.now()
      await transportError(strict.fetch(`${registered.origin}${pathname}`), 'aborted', pathname)
      assert.ok(Date.now() - started >= DEADLINE - 25, `${pathname}: the deadline did not fire early`)
      assert.deepEqual(facts(strict), { outbound: 1, refusal: null }, pathname)
      assert.equal(unclearedTimers(DEADLINE), 0, pathname)
    })
  }
})

test('loopback: the entry signal aborts a request in flight', async () => {
  const DEADLINE = 4327
  for (const pathname of ['/api/no-headers', '/api/stalled-body']) {
    const entry = new AbortController()
    const strict = strictFor(pathname, { signal: entry.signal, deadlineMs: DEADLINE })
    const arriving = registered.nextHit()
    const pending = strict.fetch(`${registered.origin}${pathname}?code=${QUERY_VALUE}`)
    pending.catch(() => {})
    const { value: hit } = await settled(arriving, `the request reaches ${pathname}`)
    // Let a stalled body get as far as its pending read before the abort.
    await sleep(40)
    assert.equal(abortListeners(entry.signal), 1)
    entry.abort(new Error(SECRET))
    await transportError(pending, 'aborted', `entry abort on ${pathname}`)
    assert.deepEqual([unclearedTimers(DEADLINE), abortListeners(entry.signal)], [0, 0])
    await clientWentAway(hit, `entry abort on ${pathname}`)
  }
})

test('loopback: a connection the source closes is one fixed failure, before or during the body', async () => {
  for (const pathname of ['/api/hangup', '/api/hangup-mid-body']) {
    const DEADLINE = 4421
    const strict = strictFor(pathname, { deadlineMs: DEADLINE })
    await transportError(
      strict.fetch(`${registered.origin}${pathname}?code=${QUERY_VALUE}`, { headers: { Authorization: `Bearer ${SECRET}` } }),
      'failed',
      `closed connection on ${pathname}`,
    )
    assert.deepEqual(facts(strict), { outbound: 1, refusal: null })
    assert.equal(unclearedTimers(DEADLINE), 0)

    const viaAdapter = strictFor(pathname)
    const error = await adapterError(
      adapterFor(viaAdapter.fetch, pathname).read({ object: 'items', limit: 5, filters: { code: QUERY_VALUE } }),
      'FETCH_FAILED',
      `closed connection on ${pathname}, through the adapter`,
    )
    assert.equal(error.details.causeName, 'StrictReadTransportError')
  }
})

test('loopback: a non-2xx answer reaches the adapter without its body, and the body is not left open', async () => {
  const strict = strictFor('/api/error')
  const { error } = await settled(adapterFor(strict.fetch, '/api/error').read({ object: 'items', limit: 5 }), 'error status')
  assert.ok(error instanceof HttpAdapterError)
  assert.equal(error.status, 404)
  assert.deepEqual(error.details, { status: 404, body: null, method: 'GET', path: '/api/error' })
  assertValuesFree(error, 'error status')
  assert.deepEqual(facts(strict), { outbound: 1, refusal: null })

  // Control: on the bare fetch the same adapter puts the source's error body into its error.
  const bare = await settled(adapterFor(fetch, '/api/error').read({ object: 'items', limit: 5 }), 'error status, bare fetch')
  assert.deepEqual(bare.error.details.body, { error: UPSTREAM_TEXT, token: SECRET })

  // An error body that never ends is cancelled, not drained and not left attached to the socket.
  const here = registered.mark()
  const endless = strictFor('/api/error-endless')
  const response = await endless.fetch(`${registered.origin}/api/error-endless`)
  assert.equal(response.status, 500)
  assert.equal(response.body, null)
  assert.equal(await response.text(), '')
  await clientWentAway(here()[0], 'endless error body')
})

test('nothing was left behind: no unhandled rejection anywhere in this file', async () => {
  await sleep(50)
  assert.deepEqual(unhandled, [])
})
