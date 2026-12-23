'use strict'

// iPaaS slice C5: the declarative token exchange. Two kinds of cases: an injected fake fetch,
// and the real fetch against an in-process HTTP server bound to the loopback interface. Nothing
// leaves this process. Every credential and token is made up and carries `synthetic-private`.
const assert = require('node:assert/strict')
const http = require('node:http')
const { getEventListeners } = require('node:events')
const util = require('node:util')
const { test: nodeTest, after } = require('node:test')

// Installed before the modules load: any use of the global fetch, at load time or later, is counted.
const realFetch = globalThis.fetch
let globalFetchCalls = 0
globalThis.fetch = (...values) => { globalFetchCalls += 1; return realFetch(...values) }
const logged = []
const realConsole = {}
for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace']) {
  realConsole[method] = console[method]
  console[method] = (...values) => { logged.push([method, ...values]) }
}
after(() => {
  globalThis.fetch = realFetch
  for (const [method, real] of Object.entries(realConsole)) console[method] = real
})
// A release that fails must be absorbed, not left to end the host process.
const unhandled = []
process.on('unhandledRejection', (reason) => { unhandled.push(reason) })

const { createAppTokenCache, AppTokenError, APP_TOKEN_CODES } = require('../lib/app-token-cache.cjs')
const { createAppTokenExchange } = require('../lib/app-token-exchange.cjs')
const { isSafeRelativeReadPath } = require('../lib/read-source-config.cjs')

const MARK = 'synthetic-private'
// A caller left waiting forever must show up as a red case, not as a run that never ends.
const test = (name, fn) => nodeTest(name, { timeout: 10000 }, fn)
const ORIGIN = 'https://synthetic.invalid'
const TOKEN = `${MARK}-token`
const seenCodes = new Set()
const declaration = (patch = {}) => ({
  method: 'POST',
  path: '/oauth/token',
  format: 'json',
  fields: {
    client_id: { from: 'credential', key: 'appKey' },
    client_secret: { from: 'credential', key: 'appSecret' },
    grant_type: { literal: 'client_credentials' },
  },
  tokenPath: 'data.access_token',
  expiresInPath: 'data.expires_in',
  ...patch,
})
const credentials = (patch = {}) => ({ appKey: `${MARK}-app-key`, appSecret: `${MARK}-app-secret`, ...patch })
const request = (patch = {}) => ({ origin: ORIGIN, exchange: declaration(), credentials: credentials(), ...patch })
const success = (patch = {}) => ({ data: { access_token: TOKEN, expires_in: 7200, ...patch } })
const json = (value, init = {}) => new Response(typeof value === 'string' ? value : JSON.stringify(value), { status: 200, ...init })
const observe = (promise) => promise.then((value) => ({ value }), (error) => ({ error }))
const flush = async () => { await new Promise(setImmediate); await new Promise(setImmediate) }
const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const everyView = (value) => [
  JSON.stringify(value) ?? '',
  util.inspect(value, { showHidden: true, getters: true, depth: null }),
  util.format('%s %j %o %O', value, value, value, value),
  String(value instanceof Error ? value.stack : value),
].join('\n')

function fixedError(error, name, prefix = 'APP_TOKEN_EXCHANGE_') {
  assert.ok(error instanceof AppTokenError, `expected a closed error, got ${util.inspect(error)}`)
  assert.equal(error.code, `${prefix}${name}`)
  assert.ok(APP_TOKEN_CODES.includes(error.code))
  assert.equal(error.message, error.code)
  assert.equal(error.cause, undefined)
  assert.deepEqual(Object.keys(error).sort(), ['code', 'name'])
  assert.ok(!everyView(error).includes(MARK), 'an error must not carry a token or a secret')
  seenCodes.add(error.code)
  return true
}

async function rejected(action, name, prefix) {
  await assert.rejects(action, (error) => fixedError(error, name, prefix))
}

async function timely(promise) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('did not settle promptly')), 5000) }),
    ])
  } finally { clearTimeout(timer) }
}

// A fake fetch that records every call and answers from `respond`.
function fake(respond = () => json(success())) {
  const calls = []
  const fetch = (url, init) => { calls.push({ url, init }); return respond(url, init) }
  const exchange = createAppTokenExchange({ fetch })
  const run = (input = request(), signal = new AbortController().signal) => exchange(input, { signal })
  return { calls, exchange, run }
}

// A body stream that is pulled only when read, so the number of reads is observable.
function lazyBody(chunks, hooks = {}) {
  const state = { pulls: 0, cancelled: 0 }
  const stream = new ReadableStream({
    pull(controller) {
      state.pulls += 1
      if (hooks.onPull) hooks.onPull(state.pulls)
      if (state.pulls > chunks.length) { controller.close(); return undefined }
      const chunk = chunks[state.pulls - 1]
      if (chunk === 'stall') return new Promise(() => {})
      controller.enqueue(chunk)
      return undefined
    },
    cancel() { state.cancelled += 1 },
  }, { highWaterMark: 0 })
  return { state, stream }
}

const bytes = (text) => new TextEncoder().encode(text)

// ---------------------------------------------------------------------------------------------
// Nothing is sent unless a fetch was handed in
// ---------------------------------------------------------------------------------------------

test('there is no default transport: without an injected fetch the executor cannot even be built', () => {
  const noop = async () => json(success())
  for (const options of [undefined, null, {}, { fetch: undefined }, { fetch: null }, { fetch: 'fetch' }, { fetch: {} },
    { fetch: noop, timeoutMs: 5 }, { fetch: noop, redirect: 'follow' }, [noop], noop,
    Object.create({ fetch: noop }), Object.assign(Object.create({}), { fetch: noop }),
    Object.defineProperty({}, 'fetch', { enumerable: true, get() { return noop } }),
    new Proxy({ fetch: noop }, {})]) {
    assert.throws(() => createAppTokenExchange(options), (error) => fixedError(error, 'INPUT'))
  }
  assert.equal(typeof createAppTokenExchange({ fetch: noop }), 'function')
})

// ---------------------------------------------------------------------------------------------
// The request
// ---------------------------------------------------------------------------------------------

test('exactly one POST of the declared JSON fields to origin + path, redirects not followed, caller signal passed on', async () => {
  const h = fake()
  const controller = new AbortController()
  const result = await h.run(request(), controller.signal)
  assert.equal(h.calls.length, 1)
  const { url, init } = h.calls[0]
  assert.equal(url, 'https://synthetic.invalid/oauth/token')
  assert.deepEqual(Object.keys(init).sort(), ['body', 'headers', 'method', 'redirect', 'signal'])
  assert.equal(init.method, 'POST')
  assert.equal(init.redirect, 'manual')
  assert.deepEqual(init.headers, { 'Content-Type': 'application/json' })
  assert.equal(init.signal, controller.signal)
  assert.equal(init.body, JSON.stringify({
    client_id: `${MARK}-app-key`, client_secret: `${MARK}-app-secret`, grant_type: 'client_credentials',
  }), 'declared fields only, in declared order')
  assert.equal(result.accessToken, TOKEN)
  assert.equal(result.expiresIn, 7200)
  // The transient result shows only the lifetime to a stray stringify or log line.
  assert.ok(Object.isFrozen(result))
  assert.deepEqual(Object.keys(result), ['expiresIn'])
  assert.equal(JSON.stringify(result), '{"expiresIn":7200}')
  assert.ok(!util.inspect(result).includes(MARK) && !util.format('%s %j %O', result, result, result).includes(MARK))
  // One listener on the caller's signal while the exchange runs, none after success or failure.
  const gate = deferred()
  const running = fake(() => gate.promise).run(request(), controller.signal)
  await flush()
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1)
  gate.resolve(json(success()))
  await running
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  await rejected(fake(() => json(success(), { status: 500 })).run(request(), controller.signal), 'HTTP_STATUS')
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  // The body is not left locked, whether the exchange succeeded or failed while reading it.
  const read = json(success())
  await fake(() => read).run(request(), controller.signal)
  assert.equal(read.body.locked, false)
  const unread = new Response('not json', { status: 200 })
  await rejected(fake(() => unread).run(request(), controller.signal), 'MALFORMED')
  assert.equal(unread.body.locked, false)
})

test('field values: literals and credential members are sent byte for byte; anything else is refused before any request', async () => {
  const sent = async (fields, secrets = credentials()) => {
    const h = fake()
    await h.run(request({ exchange: declaration({ fields }), credentials: secrets }))
    return JSON.parse(h.calls[0].init.body)
  }
  assert.deepEqual(await sent({ appkey: { from: 'credential', key: 'appKey' } }), { appkey: `${MARK}-app-key` })
  assert.deepEqual(await sent({ appkey: { key: 'appKey', from: 'credential' } }), { appkey: `${MARK}-app-key` }, 'member order is free')
  assert.deepEqual(await sent({ k: { literal: 'client_credentials' } }), { k: 'client_credentials' })
  // Spaces inside a secret are its bytes: nothing is trimmed.
  assert.deepEqual(await sent({ s: { from: 'credential', key: 'appSecret' } }, credentials({ appSecret: `  ${MARK} padded  ` })),
    { s: `  ${MARK} padded  ` })
  // A field may be called like an Object.prototype member; it is still only a JSON key.
  assert.deepEqual(await sent({ constructor: { literal: 'x' }, toString: { literal: 'y' } }), { constructor: 'x', toString: 'y' })
  const sixteen = Object.fromEntries(Array.from({ length: 16 }, (_, index) => [`f${index}`, { literal: 'v' }]))
  assert.equal(Object.keys(await sent(sixteen)).length, 16)
  assert.deepEqual(await sent({ ['n'.repeat(64)]: { literal: 'v' } }), { ['n'.repeat(64)]: 'v' })
  assert.deepEqual(await sent({ v: { literal: 'x'.repeat(4096) } }), { v: 'x'.repeat(4096) })

  let touched = 0
  const badFields = [
    undefined, null, [], 'client_id', {},
    { ...sixteen, f16: { literal: 'v' } },
    { '': { literal: 'v' } }, { '1a': { literal: 'v' } }, { 'a-b': { literal: 'v' } }, { 'a.b': { literal: 'v' } },
    { __proto__: null, ['__proto__']: { literal: 'v' } }, { ['a'.repeat(65)]: { literal: 'v' } },
    { v: undefined }, { v: null }, { v: 'literal' }, { v: [] }, { v: {} },
    { v: { literal: 7 } }, { v: { literal: null } }, { v: { literal: '' } }, { v: { literal: '   ' } },
    { v: { literal: 'x'.repeat(4097) } }, { v: { literal: ['x'] } },
    { v: { literal: 'x', from: 'credential', key: 'appKey' } }, { v: { literal: 'x', extra: true } },
    { v: { from: 'credential' } }, { v: { key: 'appKey' } }, { v: { from: 'credential', key: 'appKey', extra: true } },
    { v: { from: 'env', key: 'appKey' } }, { v: { from: 'literal', key: 'appKey' } }, { v: { from: 'credential', key: 7 } },
    { v: { from: 'credential', key: 'missing' } },
    // Inherited members of the credential record are not credentials.
    { v: { from: 'credential', key: 'constructor' } }, { v: { from: 'credential', key: 'toString' } },
    { v: { from: 'credential', key: '__proto__' } },
    // Only string keys name a field; a symbol-keyed one is not quietly dropped.
    { v: { literal: 'x' }, [Symbol('extra')]: { literal: 'y' } },
    { v: Object.defineProperty({}, 'literal', { enumerable: true, get() { touched += 1; return 'x' } }) },
    { v: new Proxy({ literal: 'x' }, { get() { touched += 1; return 'x' } }) },
  ]
  for (const fields of badFields) {
    const h = fake()
    await rejected(h.run(request({ exchange: declaration({ fields }) })), 'INPUT')
    assert.equal(h.calls.length, 0, 'nothing may be sent for a refused declaration')
  }
  const badCredentials = [undefined, null, [], 'secret', credentials({ appSecret: 7 }), credentials({ appSecret: '' }),
    credentials({ appSecret: ' \t ' }), credentials({ appSecret: null }), credentials({ appSecret: { nested: 'x' } }),
    credentials({ appSecret: 'x'.repeat(4097) }), { appKey: `${MARK}-app-key` },
    Object.assign(Object.create({ appSecret: `${MARK}-inherited` }), { appKey: `${MARK}-app-key` }),
    Object.assign(Object.create({}), credentials()),
    // An own member that happens to be called __proto__ is data; it must not become a parent to inherit a secret from.
    { appKey: `${MARK}-app-key`, ['__proto__']: { appSecret: `${MARK}-smuggled` } },
    Object.defineProperty(credentials(), 'appSecret', { enumerable: true, get() { touched += 1; return MARK } }),
    new Proxy(credentials(), { get() { touched += 1; return MARK } })]
  for (const secrets of badCredentials) {
    const h = fake()
    await rejected(h.run(request({ credentials: secrets })), 'INPUT')
    assert.equal(h.calls.length, 0)
  }
  // A credential name is a string; a number is not converted into one.
  const numeric = fake()
  await rejected(numeric.run(request({ credentials: credentials({ 7: `${MARK}-numeric` }), exchange: declaration({ fields: { v: { from: 'credential', key: 7 } } }) })), 'INPUT')
  assert.equal(numeric.calls.length, 0)
  assert.equal(touched, 0, 'no getter or proxy trap may run')
})

test('the declaration, the request and the context are closed records: POST and JSON only, no extra switches', async () => {
  const omit = (value, key) => { const copy = { ...value }; delete copy[key]; return copy }
  const badDeclarations = [undefined, null, [], 'POST /oauth/token',
    declaration({ method: 'GET' }), declaration({ method: 'post' }), declaration({ method: 'PUT' }), declaration({ method: undefined }),
    declaration({ format: 'form' }), declaration({ format: 'JSON' }), declaration({ format: undefined }),
    declaration({ headers: { Authorization: 'x' } }), declaration({ redirect: 'follow' }), declaration({ query: { a: 'b' } }),
    omit(declaration(), 'method'), omit(declaration(), 'format'), omit(declaration(), 'tokenPath'), omit(declaration(), 'expiresInPath'),
    declaration({ tokenPath: '' }), declaration({ tokenPath: 7 }), declaration({ tokenPath: 'data..token' }),
    declaration({ tokenPath: '.data' }), declaration({ tokenPath: 'data.' }), declaration({ tokenPath: '0data' }),
    declaration({ tokenPath: 'data[0]' }), declaration({ tokenPath: 'data token' }), declaration({ tokenPath: 'a.b.c.d.e.f.g.h.i' }),
    declaration({ tokenPath: 'a'.repeat(65) }), declaration({ expiresInPath: '' }), declaration({ expiresInPath: 'data-expires' }),
    declaration({ expiresInPath: ['data', 'expires_in'] }),
    // Not a string, although it would read as a valid path once converted.
    declaration({ tokenPath: ['data.access_token'] }), declaration({ expiresInPath: ['data.expires_in'] }),
    Object.assign(Object.create(declaration()), {}), new Proxy(declaration(), {})]
  for (const exchange of badDeclarations) {
    const h = fake()
    await rejected(h.run(request({ exchange })), 'INPUT')
    assert.equal(h.calls.length, 0)
  }
  const badRequests = [undefined, null, [], 'x', {}, omit(request(), 'origin'), omit(request(), 'credentials'),
    request({ headers: {} }), request({ method: 'DELETE' }), new Proxy(request(), {}), Object.create(request()),
    Object.assign(Object.create({}), request())]
  for (const input of badRequests) {
    const h = fake()
    await rejected(h.exchange(input, { signal: new AbortController().signal }), 'INPUT')
    assert.equal(h.calls.length, 0)
  }
  const native = new AbortController().signal
  const badContexts = [undefined, null, {}, { signal: undefined }, { signal: null }, { signal: {} },
    { signal: { aborted: false, addEventListener() {} } }, { signal: Object.create(native) }, { signal: new Proxy(native, {}) },
    { signal: Object.create(AbortSignal.prototype) },
    { signal: native, timeoutMs: 5 }, new Proxy({ signal: native }, {})]
  for (const context of badContexts) {
    const h = fake()
    await rejected(h.exchange(request(), context), 'INPUT')
    assert.equal(h.calls.length, 0)
  }
  // A path segment of 64 characters is the bound.
  const long = fake(() => json({ ['k'.repeat(64)]: TOKEN, ttl: 60 }))
  assert.equal((await long.run(request({ exchange: declaration({ tokenPath: 'k'.repeat(64), expiresInPath: 'ttl' }) }))).accessToken, TOKEN)
  // Eight path segments are the bound, and a top-level member is fine.
  const deep = fake(() => json({ a: { b: { c: { d: { e: { f: { g: { h: TOKEN } } } } } } }, ttl: 60 }))
  const result = await deep.run(request({ exchange: declaration({ tokenPath: 'a.b.c.d.e.f.g.h', expiresInPath: 'ttl' }) }))
  assert.equal(result.accessToken, TOKEN)
  assert.equal(result.expiresIn, 60)
})

// ---------------------------------------------------------------------------------------------
// The target: registered origin + relative path, nothing else
// ---------------------------------------------------------------------------------------------

test('an absolute, cross-origin, host-changing or rewritable exchange path is refused with nothing sent', async () => {
  let converted = 0
  const refusedPaths = [
    // Absolute or scheme-relative addresses.
    'https://evil.invalid/token', 'http://evil.invalid/token', '//evil.invalid/token', '/\\evil.invalid/token', '\\\\evil.invalid\\token',
    // No leading slash: plain concatenation would extend the host, add user-info or a port.
    '.evil.invalid/token', '@evil.invalid/token', ':8443/token', 'oauth/token', '-evil.invalid/token',
    // Query, fragment, escapes, user-info and other reserved characters.
    '/token?x=1', '/token#frag', '/a/%2e%2e/b', '/a%2Fb', '/a@b', '/a:b', '/a;b', '/a b', ' /a', '/a ', '/a\n', '/a\tb', '/a\\b',
    '/caf\u00e9', '/a//b', '//', '/', '',
    // Dot segments, which the URL parser would rewrite into another path.
    '/a/../b', '/../a', '/a/..', '/..', '/.', '/./a', '/a/./b', '/a/.',
    // Too long, or not a string at all.
    `/${'a'.repeat(256)}`, 7, null, undefined, ['/oauth/token'], { toString() { converted += 1; return '/oauth/token' } },
  ]
  for (const path of refusedPaths) {
    const h = fake()
    await rejected(h.run(request({ exchange: declaration({ path }) })), 'TARGET_REFUSED')
    assert.equal(h.calls.length, 0, `nothing may be sent for path ${util.inspect(path)}`)
  }
  const refusedOrigins = [
    // Not exactly an origin.
    'https://synthetic.invalid/', 'https://synthetic.invalid/base', 'https://synthetic.invalid?x=1', 'https://synthetic.invalid#f',
    `https://user:${MARK}@synthetic.invalid`, 'https://synthetic.invalid:443', 'http://synthetic.invalid:80',
    'HTTPS://synthetic.invalid', 'https://SYNTHETIC.invalid', ' https://synthetic.invalid', 'https://synthetic.invalid ',
    'synthetic.invalid', '//synthetic.invalid', '', 'https://', 'blob:https://synthetic.invalid/x',
    // Not HTTP at all.
    'ws://synthetic.invalid', 'wss://synthetic.invalid', 'ftp://synthetic.invalid', 'file:///synthetic', 'data:text/plain,x',
    'javascript:void(0)', 7, null, undefined, ['https://synthetic.invalid'], { toString() { converted += 1; return ORIGIN } },
  ]
  for (const origin of refusedOrigins) {
    const h = fake()
    await rejected(h.run(request({ origin })), 'TARGET_REFUSED')
    assert.equal(h.calls.length, 0, `nothing may be sent for origin ${util.inspect(origin)}`)
  }
  assert.equal(converted, 0, 'a value that is not a string is refused as it is, never converted')
  const accepted = [
    [ORIGIN, '/oauth/token'], [ORIGIN, '/v1.0/oauth2/accessToken'], [ORIGIN, '/a'], [ORIGIN, '/a/'], [ORIGIN, '/A-b_c~d.e/f'],
    [ORIGIN, '/...'], [ORIGIN, '/a..b'], [ORIGIN, `/${'a'.repeat(255)}`],
    ['http://synthetic.invalid', '/token'], ['https://synthetic.invalid:8443', '/token'], ['http://127.0.0.1:8080', '/token'],
    ['http://[::1]:8080', '/token'],
  ]
  for (const [origin, path] of accepted) {
    const h = fake()
    await h.run(request({ origin, exchange: declaration({ path }) }))
    assert.equal(h.calls.length, 1)
    assert.equal(h.calls[0].url, origin + path, 'the URL is the registered origin plus the declared path, literally')
    assert.equal(new URL(h.calls[0].url).origin, origin)
    // No looser than the rule the read path of a registered connection already obeys.
    assert.equal(isSafeRelativeReadPath(path), true, path)
  }
})

// ---------------------------------------------------------------------------------------------
// The response
// ---------------------------------------------------------------------------------------------

test('only a real 200 Response is read: look-alikes, other statuses and redirects each get their closed code', async () => {
  let touched = 0
  const lookAlike = { status: 200, redirected: false, headers: new Headers(), body: json(success()).body,
    get ok() { touched += 1; return true }, text() { touched += 1; return JSON.stringify(success()) }, json() { touched += 1; return success() } }
  for (const value of [undefined, null, 'ok', 200, {}, lookAlike, Object.create(Response.prototype),
    new Proxy(json(success()), { get(target, key) { if (key === 'then') return undefined; touched += 1; return Reflect.get(target, key, target) } })]) {
    await rejected(fake(() => value).run(), 'MALFORMED')
  }
  assert.equal(touched, 0, 'a look-alike is never asked for its content')
  // A body that would be a perfectly good token answer does not rescue a non-200 status.
  for (const status of [201, 202, 203, 206, 400, 401, 403, 404, 409, 429, 500, 502, 503]) {
    const body = lazyBody([bytes(JSON.stringify(success()))])
    await rejected(fake(() => new Response(body.stream, { status })).run(), 'HTTP_STATUS')
    assert.deepEqual(body.state, { pulls: 0, cancelled: 1 }, `${status}: the body is released unread`)
  }
  await rejected(fake(() => new Response(null, { status: 204 })).run(), 'HTTP_STATUS')
  for (const status of [300, 301, 302, 303, 304, 305, 307, 308, 399]) {
    const body = lazyBody([bytes(JSON.stringify(success()))])
    const respond = () => new Response([304].includes(status) ? null : body.stream, { status, headers: { location: 'https://evil.invalid/token' } })
    const h = fake(respond)
    await rejected(h.run(), 'REDIRECTED')
    assert.equal(h.calls.length, 1, 'the redirect target is never requested')
    assert.equal(body.state.pulls, 0, 'the body of a redirect is not read')
    if (status !== 304) assert.equal(body.state.cancelled, 1, 'and it is released')
  }
})

test('the body is bounded: declared or actual size over 16 KiB is refused, and the read stops at once', async () => {
  const LIMIT = 16 * 1024
  const exact = JSON.stringify(success()).padEnd(LIMIT, ' ')
  assert.equal(bytes(exact).length, LIMIT)
  assert.equal((await fake(() => json(exact)).run()).accessToken, TOKEN, 'exactly 16 KiB is accepted')
  assert.equal((await fake(() => json(exact, { headers: { 'content-length': String(LIMIT) } })).run()).accessToken, TOKEN)
  await rejected(fake(() => json(`${exact} `)).run(), 'TOO_LARGE')

  // Declared too large: refused before a single byte is read, whatever the body really holds.
  const declared = lazyBody([bytes(JSON.stringify(success()))])
  await rejected(fake(() => new Response(declared.stream, { status: 200, headers: { 'content-length': String(LIMIT + 1) } })).run(), 'TOO_LARGE')
  assert.equal(declared.state.pulls, 0)
  assert.equal(declared.state.cancelled, 1, 'the unread body is released')
  for (const header of ['abc', '-1', '1.5', '1e3', '0x10', '12, 12', '+5']) {
    const body = lazyBody([bytes(JSON.stringify(success()))])
    await rejected(fake(() => new Response(body.stream, { status: 200, headers: { 'content-length': header } })).run(), 'MALFORMED')
    assert.equal(body.state.pulls, 0, `content-length ${header}`)
  }

  // Not declared: counted while reading, and the source is cancelled as soon as the bound is crossed.
  const chunk = new Uint8Array(4096).fill(0x20)
  const endless = lazyBody(Array.from({ length: 64 }, () => chunk))
  await rejected(fake(() => new Response(endless.stream, { status: 200 })).run(), 'TOO_LARGE')
  assert.equal(endless.state.pulls, 5, 'four full chunks fit; the fifth crosses the bound and nothing more is pulled')
  assert.equal(endless.state.cancelled, 1)

  // Empty chunks cannot buy an endless loop either.
  const empty = lazyBody(Array.from({ length: LIMIT + 64 }, () => new Uint8Array(0)))
  await rejected(fake(() => new Response(empty.stream, { status: 200 })).run(), 'TOO_LARGE')
  assert.equal(empty.state.pulls, LIMIT + 1)
  assert.equal(empty.state.cancelled, 1)

  // A chunk that claims to be empty is measured by what it really holds.
  const liar = (chunk) => Object.defineProperty(chunk, 'byteLength', { value: 0 })
  const honestCount = lazyBody([liar(bytes(JSON.stringify(success())))])
  assert.equal((await fake(() => new Response(honestCount.stream, { status: 200 })).run()).accessToken, TOKEN)
  const lying = lazyBody(Array.from({ length: 64 }, () => liar(new Uint8Array(4096).fill(0x20))))
  await rejected(fake(() => new Response(lying.stream, { status: 200 })).run(), 'TOO_LARGE')
  assert.equal(lying.state.pulls, 5)

  // A source that hands over the same buffer and rewrites it afterwards cannot change what was counted.
  const shared = bytes(JSON.stringify(success()))
  const rewriting = lazyBody([shared], { onPull(pulls) { if (pulls === 2) shared.fill(0x20) } })
  assert.equal((await fake(() => new Response(rewriting.stream, { status: 200 })).run()).accessToken, TOKEN)
})

test('what is not a JSON object is malformed; chunks must be bytes', async () => {
  const bodies = ['', ' ', 'not json', '<html><body>Sign in</body></html>', '[]', `["${TOKEN}"]`, `"${TOKEN}"`, '7', 'null', 'true',
    '{"data":', `{"data":{"access_token":"${TOKEN}","expires_in":7200}} trailing`]
  for (const body of bodies) {
    const respond = () => (body === '' ? new Response(new Uint8Array(0), { status: 200 }) : json(body))
    await rejected(fake(respond).run(), 'MALFORMED')
  }
  await rejected(fake(() => new Response(null, { status: 200 })).run(), 'MALFORMED')
  await rejected(fake(() => new Response(new Uint8Array([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x3a, 0x31, 0x7d]), { status: 200 })).run(), 'MALFORMED')
  const text = JSON.stringify(success())
  for (const chunk of [text, bytes(text).buffer, new DataView(bytes(text).buffer), Array.from(bytes(text)), { length: 4 }, 7, null,
    new Proxy(bytes(text), {})]) {
    const body = lazyBody([chunk])
    await rejected(fake(() => new Response(body.stream, { status: 200 })).run(), 'MALFORMED')
    assert.equal(body.state.cancelled, 1)
  }
  // Several byte chunks, split inside a multi-byte character, are simply joined.
  const split = bytes(JSON.stringify({ note: '\u00e9\u4e2d', ...success() }))
  const joined = lazyBody([split.subarray(0, 10), split.subarray(10, 11), split.subarray(11)])
  assert.equal((await fake(() => new Response(joined.stream, { status: 200 })).run()).accessToken, TOKEN)
})

test('HTTP 200 without a usable token is a failure: error payloads, wrong types, and inherited members', async () => {
  const noToken = [
    {}, { data: {} }, { data: null }, { data: 'x' }, { data: [] }, { data: [{ access_token: TOKEN }] },
    // The usual shape of a provider that reports failure with status 200.
    { errcode: 40001, errmsg: `${MARK} invalid credential` },
    { code: 500, message: `${MARK} system busy`, data: null },
    { success: false, data: { access_token: null, expires_in: 0 } },
    { error: 'invalid_client', error_description: `${MARK} bad secret` },
    { access_token: TOKEN, expires_in: 7200 }, { Data: { access_token: TOKEN, expires_in: 7200 } },
    success({ access_token: '' }), success({ access_token: ' ' }), success({ access_token: `${TOKEN} x` }),
    success({ access_token: `${TOKEN}\n` }), success({ access_token: `${TOKEN}\u00e9` }), success({ access_token: 'a'.repeat(8193) }),
    success({ access_token: 7 }), success({ access_token: true }), success({ access_token: null }),
    success({ access_token: [TOKEN] }), success({ access_token: { value: TOKEN } }),
  ]
  for (const body of noToken) await rejected(fake(() => json(body)).run(), 'NO_TOKEN')
  // Paths walk own members only: `constructor.name` of an empty object is not a token.
  const inherited = declaration({ tokenPath: 'constructor.name', expiresInPath: 'constructor.length' })
  await rejected(fake(() => json({})).run(request({ exchange: inherited })), 'NO_TOKEN')
  await rejected(fake(() => json({ data: {} })).run(request({ exchange: declaration({ tokenPath: 'data.toString.name' }) })), 'NO_TOKEN')
  // A member literally called __proto__ in the JSON text is data, not a prototype.
  const own = fake(() => json(`{"__proto__":{"access_token":"${TOKEN}","expires_in":60}}`))
  const result = await own.run(request({ exchange: declaration({ tokenPath: '__proto__.access_token', expiresInPath: '__proto__.expires_in' }) }))
  assert.equal(result.accessToken, TOKEN)
  assert.equal((await fake(() => json(success({ access_token: 'a'.repeat(8192) }))).run()).accessToken.length, 8192)
})

test('a polluted Object.prototype supplies no token, lifetime or credential, and cannot block a declared field', async () => {
  // Read-only, like a hardened runtime would leave it; removed again below.
  Object.defineProperty(Object.prototype, 'inheritedToken', { value: TOKEN, configurable: true })
  Object.defineProperty(Object.prototype, 'inheritedLifetime', { value: 60, configurable: true })
  try {
    assert.equal({}.inheritedToken, TOKEN, 'positive control: every object inherits the value')
    const answered = (patch) => fake(() => json(success())).run(request({ exchange: declaration(patch) }))
    await rejected(answered({ tokenPath: 'inheritedToken' }), 'NO_TOKEN')
    await rejected(answered({ tokenPath: 'data.inheritedToken' }), 'NO_TOKEN')
    await rejected(answered({ expiresInPath: 'data.inheritedLifetime' }), 'INVALID_EXPIRY')
    // The credential record does not have it either.
    const asked = fake()
    await rejected(asked.run(request({ exchange: declaration({ fields: { v: { from: 'credential', key: 'inheritedToken' } } }) })), 'INPUT')
    assert.equal(asked.calls.length, 0)
    // A field of that name is still just a JSON key with its declared value.
    const named = fake()
    await named.run(request({ exchange: declaration({ fields: { inheritedToken: { literal: 'declared' } } }) }))
    assert.equal(named.calls[0].init.body, '{"inheritedToken":"declared"}')
  } finally {
    delete Object.prototype.inheritedToken
    delete Object.prototype.inheritedLifetime
  }
  assert.equal({}.inheritedToken, undefined)
})

test('a lifetime that is missing or not a positive whole number of seconds is refused, and the error does not carry the token', async () => {
  const bad = [undefined, null, 0, -1, -7200, 1.5, 0.5, '7200', '', true, [7200], { value: 7200 }, 9007199254740992]
  for (const value of bad) {
    const data = { access_token: TOKEN }
    if (value !== undefined) data.expires_in = value
    await rejected(fake(() => json({ data })).run(), 'INVALID_EXPIRY')
  }
  await rejected(fake(() => json(`{"data":{"access_token":"${TOKEN}","expires_in":1e400}}`)).run(), 'INVALID_EXPIRY')
  await rejected(fake(() => json(`{"data":{"access_token":"${TOKEN}","expires_in":-0}}`)).run(), 'INVALID_EXPIRY')
  // The length of the token string, or of an array, is not a declared lifetime.
  await rejected(fake(() => json(success())).run(request({ exchange: declaration({ expiresInPath: 'data.access_token.length' }) })), 'INVALID_EXPIRY')
  await rejected(fake(() => json({ data: { access_token: TOKEN }, list: [1, 2, 3] })).run(
    request({ exchange: declaration({ expiresInPath: 'list.length' }) })), 'INVALID_EXPIRY')
  assert.equal((await fake(() => json(success({ expires_in: 1 }))).run()).expiresIn, 1)
  assert.equal((await fake(() => json(success({ expires_in: Number.MAX_SAFE_INTEGER }))).run()).expiresIn, Number.MAX_SAFE_INTEGER)
})

test('whatever the injected fetch throws becomes one closed code and is never inspected', async () => {
  let touched = 0
  const hostile = { get message() { touched += 1; throw new Error(MARK) }, get code() { touched += 1; return MARK } }
  const trapped = new Proxy({}, { get() { touched += 1; throw new Error(MARK) } })
  const thrown = [undefined, null, `${MARK}-string`, Object.assign(new TypeError(`fetch failed ${MARK}`), { cause: new Error(`${MARK}-cause`) }),
    hostile, trapped, new DOMException(`${MARK}-abort`, 'AbortError'),
    // Not this executor's vocabulary: a cache-level code cannot be forged through the transport.
    new AppTokenError('APP_TOKEN_CANCELLED'), new AppTokenError('APP_TOKEN_TIMEOUT'), { code: 'APP_TOKEN_EXCHANGE_NO_TOKEN' }]
  for (const value of thrown) {
    await rejected(fake(async () => { throw value }).run(), 'UNAVAILABLE')
    await rejected(fake(() => { throw value }).run(), 'UNAVAILABLE')
  }
  const decorated = Object.assign(new AppTokenError('APP_TOKEN_EXCHANGE_HTTP_STATUS'), { body: `${MARK}-body` })
  const outcome = await observe(fake(async () => { throw decorated }).run())
  fixedError(outcome.error, 'HTTP_STATUS')
  assert.notEqual(outcome.error, decorated, 'even a recognised error is recreated')
  assert.equal(touched, 0)
})

test('a body source that fails, mid-read or while it is released, gives the same closed code and no unhandled rejection', async () => {
  const failing = (hooks = {}) => new ReadableStream({
    pull(controller) {
      if (hooks.failRead) controller.error(new Error(`${MARK}-read-failed`))
      else controller.enqueue(new Uint8Array(4096).fill(0x20))
    },
    cancel() { throw new Error(`${MARK}-release-failed`) },
  }, { highWaterMark: 0 })
  // Released through the reader: the bound is crossed while reading.
  await rejected(fake(() => new Response(failing(), { status: 200 })).run(), 'TOO_LARGE')
  // Released through the body: nothing was read at all.
  await rejected(fake(() => new Response(failing(), { status: 500 })).run(), 'HTTP_STATUS')
  // The source itself fails while it is read; what it threw is not looked at.
  await rejected(fake(() => new Response(failing({ failRead: true }), { status: 200 })).run(), 'UNAVAILABLE')
  await flush()
  assert.deepEqual(unhandled, [], 'a failed release is absorbed')
})

// ---------------------------------------------------------------------------------------------
// Abort and deadline
// ---------------------------------------------------------------------------------------------

test('an aborted signal sends nothing; an abort during the request or the body read ends as ABORTED and releases the body', async () => {
  const before = new AbortController()
  before.abort()
  const none = fake()
  await rejected(none.run(request(), before.signal), 'ABORTED')
  assert.equal(none.calls.length, 0)

  // A cooperative fetch rejects on abort; the code says who ended it, not "unavailable".
  const during = new AbortController()
  const cooperative = fake((_url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException(`${MARK}-aborted`, 'AbortError')), { once: true })
  }))
  const pending = observe(cooperative.run(request(), during.signal))
  await flush()
  during.abort()
  fixedError((await timely(pending)).error, 'ABORTED')

  // A fetch that ignores the abort keeps the work open until it really settles (the cache keeps it
  // charged for exactly that long), and the late response is not read at all.
  const ignored = new AbortController()
  const gate = deferred()
  const late = lazyBody([bytes(JSON.stringify(success()))])
  let settled = false
  const stubborn = fake(() => gate.promise)
  const result = observe(stubborn.run(request(), ignored.signal)).then((outcome) => { settled = true; return outcome })
  await flush()
  ignored.abort()
  await flush()
  assert.equal(settled, false, 'no race against the signal: still pending while the fetch is')
  gate.resolve(new Response(late.stream, { status: 200 }))
  fixedError((await timely(result)).error, 'ABORTED')
  assert.equal(late.state.pulls, 0, 'a response that arrives after the abort is not read')
  assert.equal(late.state.cancelled, 1, 'and its body is released')

  // Stalled body: the abort cancels the read, so a deadline set by the caller covers the body too.
  const reading = new AbortController()
  const stalled = lazyBody([bytes('{"data":'), 'stall'])
  const slow = observe(fake(() => new Response(stalled.stream, { status: 200 })).run(request(), reading.signal))
  await flush()
  assert.equal(stalled.state.pulls, 2, 'positive control: the read is parked on the stalled chunk')
  reading.abort()
  fixedError((await timely(slow)).error, 'ABORTED')
  assert.equal(stalled.state.cancelled, 1)

  // The whole answer has arrived and only the end of the body is missing. Cancelling the read
  // ends it exactly like a finished body would, with a complete token answer in hand: it is
  // still ABORTED, never a token.
  const afterAnswer = new AbortController()
  const whole = lazyBody([bytes(JSON.stringify(success())), 'stall'])
  const answered = observe(fake(() => new Response(whole.stream, { status: 200 })).run(request(), afterAnswer.signal))
  await flush()
  assert.equal(whole.state.pulls, 2, 'positive control: the answer was read and the read is parked on the end of the body')
  afterAnswer.abort()
  fixedError((await timely(answered)).error, 'ABORTED')
  assert.equal(whole.state.cancelled, 1)
})

// ---------------------------------------------------------------------------------------------
// The real fetch, against servers inside this process on the loopback interface only
// ---------------------------------------------------------------------------------------------

const servers = new Set()
// A case that is cut off by its time limit never reaches its own cleanup.
after(async () => { for (const server of servers) await server.close() })

async function listen(handler) {
  // The built-in fetch uses proxy variables only under this switch (observed on Node 22 and 26).
  // Fail closed rather than let a proxy carry a loopback request somewhere else.
  assert.equal(process.env.NODE_USE_ENV_PROXY, undefined, 'NODE_USE_ENV_PROXY must be unset for the loopback cases')
  assert.ok(![...process.execArgv, process.env.NODE_OPTIONS ?? ''].some((value) => value.includes('--use-env-proxy')),
    '--use-env-proxy must be off for the loopback cases')
  const state = { requests: [], closedSockets: 0, handler }
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const seen = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8'),
        remote: req.socket.remoteAddress }
      state.requests.push(seen)
      state.handler(req, res, seen)
    })
  })
  server.on('connection', (socket) => socket.on('close', () => { state.closedSockets += 1 }))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  state.origin = `http://127.0.0.1:${server.address().port}`
  state.close = () => new Promise((resolve) => { servers.delete(state); server.closeAllConnections(); server.close(resolve) })
  servers.add(state)
  return state
}

async function until(condition) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (await condition()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail('condition was not reached in time')
}

const reply = (status, body, headers = {}) => (_req, res) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(typeof body === 'string' ? body : JSON.stringify(body))
}
const live = () => createAppTokenExchange({ fetch: realFetch })
const signal = () => new AbortController().signal

test('loopback: the real request is one POST with the declared JSON body and no ambient credentials', async () => {
  const server = await listen(reply(200, success()))
  try {
    const result = await live()(request({ origin: server.origin }), { signal: signal() })
    assert.equal(result.accessToken, TOKEN)
    assert.equal(result.expiresIn, 7200)
    assert.equal(server.requests.length, 1)
    const [seen] = server.requests
    assert.equal(seen.method, 'POST')
    assert.equal(seen.url, '/oauth/token')
    assert.equal(seen.headers['content-type'], 'application/json')
    assert.deepEqual(JSON.parse(seen.body), {
      client_id: `${MARK}-app-key`, client_secret: `${MARK}-app-secret`, grant_type: 'client_credentials',
    })
    for (const header of ['authorization', 'cookie', 'proxy-authorization']) assert.equal(seen.headers[header], undefined)
    assert.ok(['127.0.0.1', '::ffff:127.0.0.1'].includes(seen.remote), 'positive control: the request came over loopback')
  } finally { await server.close() }
})

test('loopback: a redirect is refused with its own code and its target is never requested, same origin or not', async () => {
  const target = await listen(reply(200, success({ access_token: `${MARK}-token-from-redirect-target` })))
  const server = await listen(() => {})
  try {
    for (const status of [301, 302, 303, 307, 308]) {
      for (const location of [`${target.origin}/steal`, '/oauth/elsewhere']) {
        const before = server.requests.length
        server.handler = reply(status, success(), { location })
        await rejected(live()(request({ origin: server.origin }), { signal: signal() }), 'REDIRECTED')
        assert.equal(server.requests.length, before + 1, `${status} ${location}: exactly the one POST`)
        assert.equal(server.requests.at(-1).url, '/oauth/token')
      }
    }
    assert.equal(target.requests.length, 0, 'no request ever reached the redirect target')

    // A transport that follows redirects against its instructions: the answer it brings back,
    // a real 200 with a real token from the other server, is refused all the same.
    server.handler = reply(307, {}, { location: `${target.origin}/steal` })
    const following = createAppTokenExchange({ fetch: (url, init) => realFetch(url, { ...init, redirect: 'follow' }) })
    await rejected(following(request({ origin: server.origin }), { signal: signal() }), 'REDIRECTED')
    assert.equal(target.requests.length, 1, 'positive control: that transport really did follow')
    assert.equal(target.requests[0].url, '/steal')
  } finally {
    await server.close()
    await target.close()
  }
})

test('loopback: an oversized answer is refused whether or not its size is declared', async () => {
  const big = JSON.stringify(success()).padEnd(20000, ' ')
  const server = await listen(reply(200, big, { 'content-length': String(big.length) }))
  try {
    await rejected(live()(request({ origin: server.origin }), { signal: signal() }), 'TOO_LARGE')
    server.handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      for (let index = 0; index < 10; index += 1) res.write(' '.repeat(4000))
      res.end(JSON.stringify(success()))
    }
    await rejected(live()(request({ origin: server.origin }), { signal: signal() }), 'TOO_LARGE')
    assert.equal(server.requests.length, 2)
  } finally { await server.close() }
})

test('loopback: status 200 with an error payload, and non-200 statuses, never yield a token', async () => {
  const server = await listen(() => {})
  try {
    const cases = [
      [reply(200, { errcode: 40001, errmsg: `${MARK} invalid credential` }), 'NO_TOKEN'],
      [reply(200, { code: 500, msg: `${MARK} busy`, data: null }), 'NO_TOKEN'],
      [reply(200, success({ expires_in: 0 })), 'INVALID_EXPIRY'],
      [reply(200, '<html><body>Sign in</body></html>', { 'content-type': 'text/html' }), 'MALFORMED'],
      [reply(401, { message: `${MARK} unauthorized` }), 'HTTP_STATUS'],
      [reply(500, success()), 'HTTP_STATUS'],
    ]
    for (const [handler, code] of cases) {
      server.handler = handler
      await rejected(live()(request({ origin: server.origin }), { signal: signal() }), code)
    }
    assert.equal(server.requests.length, cases.length, 'one request each: nothing is retried')
  } finally { await server.close() }
})

test('loopback: a peer that drops the connection without answering is UNAVAILABLE, and the POST is not sent again', async () => {
  const server = await listen((req) => req.socket.destroy())
  try {
    await rejected(live()(request({ origin: server.origin }), { signal: signal() }), 'UNAVAILABLE')
    assert.equal(server.requests.length, 1)
  } finally { await server.close() }
})

// The cache's deadline is its own setTimeout. Here it is taken over and fired by hand once the
// peer is known to hold the request, so the case does not race a real clock on a busy machine.
function heldDeadline(delay) {
  const realSetTimeout = globalThis.setTimeout
  const held = { fire: null, restore() { globalThis.setTimeout = realSetTimeout } }
  globalThis.setTimeout = (callback, ms, ...rest) => {
    if (ms !== delay) return realSetTimeout(callback, ms, ...rest)
    held.fire = callback
    return realSetTimeout(() => {}, 0)
  }
  return held
}

test('loopback: the cache deadline covers a stalled body and stalled headers; the connection is dropped and the slot freed', async () => {
  for (const mode of ['stalled body', 'stalled headers']) {
    const server = await listen((_req, res) => {
      if (mode === 'stalled headers') return
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"data":{"access_token":"')
    })
    const deadline = heldDeadline(59999)
    try {
      let answered = 0
      const cache = createAppTokenCache({
        exchange: createAppTokenExchange({ fetch: async (url, init) => { const response = await realFetch(url, init); answered += 1; return response } }),
        limits: { refreshTimeoutMs: 59999, maxOutstandingFlights: 1, safetySkewMs: 0 },
      })
      const scope = { tenantId: 'synthetic-tenant-a', systemId: 'synthetic-system-a' }
      const waiter = observe(cache.getToken(scope, request({ origin: server.origin })))
      // Positive control: the exchange is parked exactly where the mode says, on the body or on the headers.
      await until(() => server.requests.length === 1 && answered === (mode === 'stalled body' ? 1 : 0))
      await flush()
      assert.equal(answered, mode === 'stalled body' ? 1 : 0)
      assert.equal(server.closedSockets, 0)
      deadline.fire()
      fixedError((await waiter).error, 'TIMEOUT', 'APP_TOKEN_')
      await until(() => server.closedSockets >= 1)
      assert.equal(server.requests.length, 1)
      // The abandoned exchange really ended, so its flight slot is free again.
      server.handler = reply(200, success())
      let token
      await until(async () => {
        const outcome = await observe(cache.getToken(scope, request({ origin: server.origin })))
        if (outcome.error) { fixedError(outcome.error, 'FLIGHT_LIMIT', 'APP_TOKEN_'); return false }
        token = outcome.value
        return true
      })
      assert.equal(token.reveal(), TOKEN)
      assert.equal(server.requests.length, 2)
    } finally {
      deadline.restore()
      await server.close()
    }
  }
})

test('loopback: cache and executor together exchange once for many callers, and again only after the token was reported refused', async () => {
  const server = await listen((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    setTimeout(() => res.end(JSON.stringify(success({ access_token: `${TOKEN}-${server.requests.length}` }))), 20)
  })
  try {
    const cache = createAppTokenCache({ exchange: live() })
    const scope = { tenantId: 'synthetic-tenant-a', systemId: 'synthetic-system-a' }
    const material = request({ origin: server.origin })
    const tokens = await Promise.all(Array.from({ length: 20 }, () => cache.getToken(scope, material)))
    assert.equal(server.requests.length, 1, 'twenty concurrent callers, one POST')
    assert.equal(new Set(tokens).size, 1)
    assert.equal(tokens[0].reveal(), `${TOKEN}-1`)
    assert.equal(await cache.getToken(scope, request({ origin: server.origin })), tokens[0])
    assert.equal(server.requests.length, 1)
    // A read answered 401: the caller reports that token, and the next caller exchanges again.
    cache.invalidate(scope, tokens[0])
    assert.equal((await cache.getToken(scope, material)).reveal(), `${TOKEN}-2`)
    assert.equal(server.requests.length, 2)
    // Rotated secret: a new POST carrying the new secret, never the cached token.
    const rotated = request({ origin: server.origin, credentials: credentials({ appSecret: `${MARK}-rotated-secret` }) })
    assert.equal((await cache.getToken(scope, rotated)).reveal(), `${TOKEN}-3`)
    assert.equal(JSON.parse(server.requests[2].body).client_secret, `${MARK}-rotated-secret`)
    // A refused target surfaces through the cache with the executor's own code, and nothing is sent.
    await rejected(cache.getToken(scope, request({ origin: server.origin, exchange: declaration({ path: '//evil.invalid/token' }) })), 'TARGET_REFUSED')
    assert.equal(server.requests.length, 3)
  } finally { await server.close() }
})

// ---------------------------------------------------------------------------------------------
// Closing checks
// ---------------------------------------------------------------------------------------------

test('every executor code was produced above, the global fetch was never used, and nothing was logged', () => {
  const executorCodes = APP_TOKEN_CODES.filter((code) => code.startsWith('APP_TOKEN_EXCHANGE_') && code !== 'APP_TOKEN_EXCHANGE_FAILED')
  assert.equal(executorCodes.length, 10)
  assert.deepEqual([...seenCodes].filter((code) => executorCodes.includes(code)).sort(), [...executorCodes].sort())
  assert.equal(globalFetchCalls, 0, 'the executor may only use the fetch it was given')
  assert.deepEqual(logged, [])
  assert.deepEqual(unhandled, [])
})
