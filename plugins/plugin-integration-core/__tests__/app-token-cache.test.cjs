'use strict'

// iPaaS slice C5: the generic token cache kernel, driven by a synthetic exchange only.
// No environment, database or network. Every credential and token below is made up and
// carries the marker `synthetic-private`, which the leak checks search for.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const util = require('node:util')
const { test: nodeTest } = require('node:test')
const {
  createAppTokenCache, AppTokenError, APP_TOKEN_CODES, appTokenCodeOf, exchangeCodeOf, isAppAccessToken,
} = require('../lib/app-token-cache.cjs')

const MARK = 'synthetic-private'
// A caller left waiting forever must show up as a red case, not as a run that never ends.
const test = (name, fn) => nodeTest(name, { timeout: 10000 }, fn)
const seenCodes = new Set()
const binding = (patch = {}) => ({ tenantId: 'synthetic-tenant-a', systemId: 'synthetic-system-a', ...patch })
const material = (patch = {}) => ({
  origin: 'https://synthetic.invalid',
  credentials: { appKey: `${MARK}-app-key`, appSecret: `${MARK}-app-secret`, ...patch },
})
const response = (patch = {}) => ({ accessToken: `${MARK}-token`, expiresIn: 60, ...patch })
const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const observe = (promise) => promise.then((value) => ({ value }), (error) => ({ error }))
const flush = async () => { await new Promise(setImmediate); await new Promise(setImmediate) }
const inspected = (value) => [
  util.inspect(value, { showHidden: true, getters: true, depth: null, showProxy: true }),
  util.inspect(value, { showHidden: true, getters: true, depth: null, customInspect: false }),
  util.format('%s %j %o %O', value, value, value, value),
  String(value instanceof Error ? value.stack : value),
].join('\n')
const everyView = (value) => `${JSON.stringify(value) ?? ''}\n${inspected(value)}`

function fixedError(error, name) {
  assert.ok(error instanceof AppTokenError)
  assert.equal(error.code, `APP_TOKEN_${name}`)
  assert.ok(APP_TOKEN_CODES.includes(error.code))
  assert.equal(error.message, error.code)
  assert.equal(error.cause, undefined)
  assert.deepEqual(Object.keys(error).sort(), ['code', 'name'])
  assert.ok(!everyView(error).includes(MARK), 'an error must not carry a token or a secret')
  seenCodes.add(error.code)
  return true
}

async function rejected(action, name) {
  await assert.rejects(action, (error) => fixedError(error, name))
}

async function failed(result, name) {
  const outcome = await result
  assert.ok(Object.hasOwn(outcome, 'error'), 'expected a rejected waiter')
  fixedError(outcome.error, name)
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

function harness(options = {}) {
  const h = { now: 0, exchanges: [], exchange: async () => response() }
  h.cache = createAppTokenCache({
    exchange: (input, context) => {
      h.exchanges.push({ material: input, signal: context.signal, context })
      return h.exchange(input, context)
    },
    monotonicNow: options.monotonicNow ?? (() => h.now),
    limits: { safetySkewMs: 0, refreshTimeoutMs: 1000, ...options.limits },
  })
  h.get = (scope = binding(), input = material(), signal) => h.cache.getToken(scope, input, signal)
  return h
}

// ---------------------------------------------------------------------------------------------
// Concurrency and lifetime
// ---------------------------------------------------------------------------------------------

test('N concurrent callers share one exchange and receive the same token holder', async () => {
  const h = harness()
  const gate = deferred()
  h.exchange = async () => { await gate.promise; return response() }
  const waiters = Array.from({ length: 25 }, () => h.get())
  await flush()
  assert.equal(h.exchanges.length, 1, 'no second exchange may start while one is in flight')
  gate.resolve()
  const tokens = await Promise.all(waiters)
  assert.equal(new Set(tokens).size, 1)
  assert.equal(tokens[0].reveal(), response().accessToken)
  assert.equal(h.exchanges.length, 1)
  assert.equal((await h.get()).reveal(), response().accessToken)
  assert.equal(h.exchanges.length, 1, 'a later caller inside the lifetime is served from the cache')
  // The exchange sees a frozen copy of the material and a frozen context holding only a signal.
  assert.deepEqual(h.exchanges[0].material, material())
  assert.ok(Object.isFrozen(h.exchanges[0].material) && Object.isFrozen(h.exchanges[0].material.credentials))
  assert.deepEqual(Object.keys(h.exchanges[0].context), ['signal'])
  assert.ok(Object.isFrozen(h.exchanges[0].context))
  assert.ok(h.exchanges[0].signal instanceof AbortSignal)
})

test('the lifetime starts when the exchange starts; entering the safety margin exchanges again', async () => {
  const h = harness({ limits: { safetySkewMs: 100 } })
  h.exchange = async () => { h.now += 300; return response({ expiresIn: 1 }) }
  const first = await h.get()
  assert.equal(first.expiresAtMs, 900, 'started at 0, one second, minus the 100 ms margin')
  assert.equal(h.now, 300)
  h.exchange = async () => response({ accessToken: `${MARK}-token-2`, expiresIn: 1 })
  h.now = 899
  assert.equal(await h.get(), first, 'one millisecond before the margin the cached token is still served')
  assert.equal(h.exchanges.length, 1)
  h.now = 900
  const second = await h.get()
  assert.equal(second.reveal(), `${MARK}-token-2`, 'at the margin the old token is no longer returned')
  assert.equal(h.exchanges.length, 2)
  assert.equal(second.expiresAtMs, 1800)
})

test('a token that arrives inside the safety margin is refused, never cached, never given a minimum life', async () => {
  const h = harness({ limits: { safetySkewMs: 100 } })
  h.exchange = async () => { h.now += 900; return response({ expiresIn: 1 }) }
  await rejected(h.get(), 'EXPIRED')
  h.exchange = async () => response({ expiresIn: 1 })
  assert.equal((await h.get()).reveal(), response().accessToken)
  assert.equal(h.exchanges.length, 2, 'the refused token must not have been cached')
})

test('a declared lifetime longer than one day is honoured for one day only', async () => {
  const h = harness()
  h.exchange = async () => response({ expiresIn: Number.MAX_SAFE_INTEGER })
  const token = await h.get()
  assert.equal(token.expiresAtMs, 86400000)
  h.now = 86399999
  assert.equal(await h.get(), token)
  h.now = 86400000
  await h.get()
  assert.equal(h.exchanges.length, 2)
})

test('no waiter receives a token at or after its expiry, across advancing clock schedules', async () => {
  let successes = 0
  let expirations = 0
  for (const step of [1, 25, 100, 200, 250, 300, 400, 500, 600, 1000]) {
    const readings = []
    let clock = 0
    const h = harness({ monotonicNow: () => { clock += step; readings.push(clock); return clock } })
    h.exchange = async () => response({ expiresIn: 1 })
    const results = await Promise.all([observe(h.get()), observe(h.get()), observe(h.get())])
    // Three reads on entry, then the flight start, then the arrival of the result.
    const expiry = readings[3] + 1000
    if (readings.length === 5) {
      // Refused on arrival: no waiter was asked individually.
      assert.ok(readings[4] >= expiry)
      for (const result of results) { fixedError(result.error, 'EXPIRED'); expirations += 1 }
      continue
    }
    assert.equal(readings.length, 8, 'one further read per waiter, at its own hand-over')
    results.forEach((result, index) => {
      if (readings[5 + index] < expiry) {
        assert.equal(result.value.reveal(), response().accessToken)
        assert.equal(result.value.expiresAtMs, expiry)
        successes += 1
      } else {
        fixedError(result.error, 'EXPIRED')
        expirations += 1
      }
    })
  }
  assert.ok(successes > 0, 'small steps must exercise publication')
  assert.ok(expirations > 0, 'large steps must exercise the expiry refusal')
})

test('the hand-over check is per waiter: the clock passing the expiry between two waiters stops the second', async () => {
  let clock = 0
  let reads = 0
  // Reads: getToken, getToken, flight start, exchange return, waiter 1, waiter 2.
  const h = harness({ monotonicNow: () => { reads += 1; if (reads === 6) clock = 1000; return clock } })
  h.exchange = async () => response({ expiresIn: 1 })
  const [first, second] = await Promise.all([observe(h.get()), observe(h.get())])
  assert.equal(first.value.reveal(), response().accessToken)
  fixedError(second.error, 'EXPIRED')
  assert.equal(reads, 6)
})

// ---------------------------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------------------------

test('one waiter cancelling, even the one that started the exchange, does not cancel the exchange', async () => {
  const h = harness()
  const gate = deferred()
  h.exchange = async () => { await gate.promise; return response() }
  const controller = new AbortController()
  const initiator = observe(h.get(binding(), material(), controller.signal))
  const remaining = h.get()
  await flush()
  controller.abort(new Error(`${MARK}-caller-reason`))
  await timely(failed(initiator, 'CANCELLED'))
  assert.equal(h.exchanges[0].signal.aborted, false, 'the shared exchange keeps running for the other waiter')
  gate.resolve()
  assert.equal((await remaining).reveal(), response().accessToken)
  assert.equal(h.exchanges.length, 1)
})

test('a caller that is already aborted creates no work and cannot disturb another credential in flight', async () => {
  const h = harness()
  const gate = deferred()
  h.exchange = async () => { await gate.promise; return response() }
  const aborted = new AbortController()
  aborted.abort(`${MARK}-reason`)
  await rejected(h.get(binding(), material(), aborted.signal), 'CANCELLED')
  await flush()
  assert.equal(h.exchanges.length, 0)
  const live = h.get()
  await flush()
  await rejected(h.get(binding(), material({ appSecret: `${MARK}-other-secret` }), aborted.signal), 'CANCELLED')
  assert.equal(h.exchanges[0].signal.aborted, false, 'an aborted caller must not supersede the flight in progress')
  gate.resolve()
  assert.equal((await live).reveal(), response().accessToken)
  assert.equal(h.exchanges.length, 1)
})

test('when every waiter has cancelled the exchange is aborted, stays charged until it ends, and its late result is dropped', async () => {
  const h = harness({ limits: { maxOutstandingFlights: 1 } })
  const gate = deferred()
  h.exchange = async () => {
    if (h.exchanges.length === 1) { await gate.promise; return response({ accessToken: `${MARK}-late-token` }) }
    return response({ accessToken: `${MARK}-fresh-token` })
  }
  const one = new AbortController()
  const two = new AbortController()
  const first = observe(h.get(binding(), material(), one.signal))
  const second = observe(h.get(binding(), material(), two.signal))
  await flush()
  one.abort()
  await timely(failed(first, 'CANCELLED'))
  assert.equal(h.exchanges[0].signal.aborted, false)
  two.abort()
  await timely(failed(second, 'CANCELLED'))
  assert.equal(h.exchanges[0].signal.aborted, true, 'the last waiter leaving aborts the exchange')
  // The abandoned exchange ignores the abort: it still occupies the only flight slot.
  await rejected(h.get(), 'FLIGHT_LIMIT')
  await rejected(h.get(binding({ systemId: 'synthetic-system-b' })), 'FLIGHT_LIMIT')
  assert.equal(h.exchanges.length, 1)
  gate.resolve()
  await flush()
  const token = await h.get()
  assert.equal(token.reveal(), `${MARK}-fresh-token`, 'the late result of the abandoned exchange was never cached')
  assert.equal(h.exchanges.length, 2)
})

test('a waiter cancelled before the exchange starts never starts it', async () => {
  const h = harness()
  const controller = new AbortController()
  const only = observe(h.get(binding(), material(), controller.signal))
  controller.abort()
  await failed(only, 'CANCELLED')
  await flush()
  assert.equal(h.exchanges.length, 0)
  assert.equal((await h.get()).reveal(), response().accessToken)
  assert.equal(h.exchanges.length, 1)
})

test('a signal aborted from inside the clock callback is still honoured', async () => {
  const controller = new AbortController()
  let armed = false
  const h = harness({ monotonicNow: () => { if (armed) { armed = false; controller.abort() } return 0 } })
  armed = true
  await rejected(h.get(binding(), material(), controller.signal), 'CANCELLED')
  await flush()
  assert.equal(h.exchanges.length, 0, 'its only waiter is gone, so the exchange never starts')
})

test('the deadline settles waiters, aborts the exchange and keeps it charged until it really ends', async () => {
  const h = harness({ limits: { refreshTimeoutMs: 20, maxOutstandingFlights: 1 } })
  const gate = deferred()
  h.exchange = async () => { if (h.exchanges.length === 1) await gate.promise; return response() }
  await timely(rejected(h.get(), 'TIMEOUT'))
  assert.equal(h.exchanges[0].signal.aborted, true)
  // A later caller is not parked behind the dead exchange: it gets a closed answer at once.
  await timely(rejected(h.get(), 'FLIGHT_LIMIT'))
  gate.resolve()
  await flush()
  assert.equal((await h.get()).reveal(), response().accessToken)
  assert.equal(h.exchanges.length, 2, 'the timed-out exchange published nothing')
})

test('with a free slot, a later caller starts a fresh exchange while the timed-out one is still hanging', async () => {
  const h = harness({ limits: { refreshTimeoutMs: 20, maxOutstandingFlights: 2 } })
  const gate = deferred()
  h.exchange = async () => { if (h.exchanges.length === 1) await gate.promise; return response() }
  await timely(rejected(h.get(), 'TIMEOUT'))
  assert.equal((await timely(h.get())).reveal(), response().accessToken)
  assert.equal(h.exchanges.length, 2)
  gate.resolve()
  await flush()
})

// ---------------------------------------------------------------------------------------------
// Failure handling
// ---------------------------------------------------------------------------------------------

test('a failed exchange reaches every waiter, is never cached and is never retried automatically', async () => {
  const h = harness()
  const gate = deferred()
  h.exchange = async () => { await gate.promise; throw new Error(`${MARK}-upstream`) }
  const waiters = [observe(h.get()), observe(h.get()), observe(h.get())]
  await flush()
  gate.resolve()
  for (const waiter of waiters) await failed(waiter, 'EXCHANGE_FAILED')
  assert.equal(h.exchanges.length, 1, 'no automatic retry')
  const errors = (await Promise.all(waiters)).map((outcome) => outcome.error)
  assert.equal(new Set(errors).size, 3, 'each waiter gets its own error object')
  h.exchange = async () => response()
  assert.equal((await timely(h.get())).reveal(), response().accessToken, 'a later caller is not stuck on the failure')
  assert.equal(h.exchanges.length, 2)
  h.exchange = async () => { throw new Error(`${MARK}-again`) }
  assert.equal((await h.get()).reveal(), response().accessToken, 'the success is cached, the earlier failure was not')
  assert.equal(h.exchanges.length, 2)
})

test('a caller that asks again in the very continuation that received a token or a failure is never parked on the finished exchange', async () => {
  // The first reaction after the hand-over runs before anything the kernel could have deferred.
  const h = harness()
  h.exchange = async () => response({ accessToken: `${MARK}-token-${h.exchanges.length}`, expiresIn: 1 })
  const again = h.get().then((token) => {
    assert.equal(token.reveal(), `${MARK}-token-1`)
    h.now = 1000
    return h.get()
  })
  assert.equal((await timely(again)).reveal(), `${MARK}-token-2`)
  assert.equal(h.exchanges.length, 2)

  const failing = harness()
  failing.exchange = async () => {
    if (failing.exchanges.length === 1) throw new Error(`${MARK}-upstream`)
    return response()
  }
  const retried = failing.get().then(() => assert.fail('the first exchange fails'), (error) => {
    fixedError(error, 'EXCHANGE_FAILED')
    return failing.get()
  })
  assert.equal((await timely(retried)).reveal(), response().accessToken)
  assert.equal(failing.exchanges.length, 2)
})

test('the deadline timer is released by completion and by cancellation', async () => {
  // Counted, not waited for: no real deadline is short enough to fire inside this case.
  const timers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length
  const h = harness({ limits: { refreshTimeoutMs: 5000 } })
  const gate = deferred()
  h.exchange = async () => { await gate.promise; return response() }
  const idle = timers()
  const pending = h.get()
  await flush()
  assert.equal(timers(), idle + 1, 'positive control: an exchange in flight holds exactly one deadline timer')
  gate.resolve()
  await pending
  assert.equal(timers(), idle, 'completion releases it')
  assert.equal(h.exchanges[0].signal.aborted, false)

  const hung = harness({ limits: { refreshTimeoutMs: 5000 } })
  const never = deferred()
  hung.exchange = async () => { await never.promise; return response() }
  const controller = new AbortController()
  const only = observe(hung.get(binding(), material(), controller.signal))
  await flush()
  assert.equal(timers(), idle + 1)
  controller.abort()
  await failed(only, 'CANCELLED')
  assert.equal(timers(), idle, 'cancellation releases it although the exchange is still hanging')
  never.resolve()
  await flush()
})

test('a signal aborted after its caller was served, or refused at the hand-over, does nothing to the binding', async () => {
  for (const firstOutcome of ['served', 'refused']) {
    let reads = 0
    const h = harness({ monotonicNow: () => {
      reads += 1
      // The fourth read is the hand-over of the first exchange.
      return firstOutcome === 'refused' && reads === 4 ? (h.now = 1000) : h.now
    } })
    const gate = deferred()
    h.exchange = async () => {
      if (h.exchanges.length === 2) await gate.promise
      return response({ accessToken: `${MARK}-token-${h.exchanges.length}`, expiresIn: 1 })
    }
    const controller = new AbortController()
    const first = await observe(h.get(binding(), material(), controller.signal))
    if (firstOutcome === 'served') assert.equal(first.value.reveal(), `${MARK}-token-1`)
    else fixedError(first.error, 'EXPIRED')
    h.now = 1000
    const second = h.get()
    await flush()
    assert.equal(h.exchanges.length, 2, 'positive control: a newer exchange is in flight for the same binding')
    controller.abort()
    await flush()
    assert.equal(h.exchanges[1].signal.aborted, false, `${firstOutcome}: the newer exchange is not aborted`)
    const third = h.get()
    await flush()
    assert.equal(h.exchanges.length, 2, `${firstOutcome}: a new caller still joins the exchange in flight`)
    gate.resolve()
    assert.equal(await second, await third)
    assert.equal((await second).reveal(), `${MARK}-token-2`)
  }
})

test('whatever the exchange throws is replaced by a closed code without being inspected', async () => {
  let touched = 0
  const hostile = { get message() { touched += 1; throw new Error(MARK) }, get code() { touched += 1; return MARK } }
  const trapped = new Proxy({}, { get() { touched += 1; throw new Error(MARK) }, getPrototypeOf() { touched += 1; throw new Error(MARK) } })
  const decorated = Object.assign(new AppTokenError('APP_TOKEN_EXCHANGE_NO_TOKEN'), { body: `${MARK}-body`, message: `${MARK}-message` })
  const cases = [
    [undefined, 'EXCHANGE_FAILED'], [null, 'EXCHANGE_FAILED'], [`${MARK}-string`, 'EXCHANGE_FAILED'],
    [Object.assign(new Error(`${MARK}-error`), { cause: new Error(`${MARK}-cause`), body: `${MARK}-body` }), 'EXCHANGE_FAILED'],
    [hostile, 'EXCHANGE_FAILED'], [trapped, 'EXCHANGE_FAILED'],
    [{ code: 'APP_TOKEN_EXCHANGE_NO_TOKEN', name: 'AppTokenError' }, 'EXCHANGE_FAILED'],
    // Cache-level codes are the cache's to give: a dependency cannot make a waiter believe it
    // was cancelled, timed out or superseded.
    [new AppTokenError('APP_TOKEN_CANCELLED'), 'EXCHANGE_FAILED'], [new AppTokenError('APP_TOKEN_TIMEOUT'), 'EXCHANGE_FAILED'],
    [new AppTokenError('APP_TOKEN_CREDENTIAL_CHANGED'), 'EXCHANGE_FAILED'], [new AppTokenError('APP_TOKEN_INVALID_INPUT'), 'EXCHANGE_FAILED'],
    [decorated, 'EXCHANGE_NO_TOKEN'], [new AppTokenError('APP_TOKEN_EXCHANGE_REDIRECTED'), 'EXCHANGE_REDIRECTED'],
  ]
  for (const [thrown, expected] of cases) {
    const h = harness()
    h.exchange = async () => { throw thrown }
    const outcome = await observe(h.get())
    fixedError(outcome.error, expected)
    assert.notEqual(outcome.error, thrown, 'even a recognised error is recreated, never forwarded')
  }
  const sync = harness()
  sync.exchange = () => { throw new Error(`${MARK}-sync`) }
  await rejected(sync.get(), 'EXCHANGE_FAILED')
  assert.equal(touched, 0)
})

test('exchange results use the exact shape; a lifetime is never guessed', async () => {
  let getters = 0
  const invalid = [
    null, undefined, 'token', [], { accessToken: `${MARK}-token` }, { expiresIn: 60 },
    response({ accessToken: '' }), response({ accessToken: ' token' }), response({ accessToken: 'token\n' }),
    response({ accessToken: 'to ken' }), response({ accessToken: 'tok\u00e9n' }), response({ accessToken: 'a'.repeat(8193) }),
    response({ accessToken: 7 }), response({ expiresIn: 0 }), response({ expiresIn: -1 }), response({ expiresIn: 1.5 }),
    response({ expiresIn: '60' }), response({ expiresIn: NaN }), response({ expiresIn: Infinity }),
    { ...response(), verified: true }, { accessToken: `${MARK}-token`, expireIn: 60 },
    Object.assign(Object.create({ expiresIn: 60 }), { accessToken: `${MARK}-token` }),
    // Every member present and valid, but not a plain record.
    Object.assign(Object.create({}), response()),
    Object.defineProperty(response(), 'accessToken', { get() { getters += 1; return `${MARK}-token` } }),
    // Promise resolution looks up `then` on any returned object; nothing else may be read.
    new Proxy(response(), { get(_target, key) { if (key === 'then') return undefined; getters += 1; return `${MARK}-token` } }),
  ]
  for (const value of invalid) {
    const h = harness()
    h.exchange = async () => value
    await rejected(h.get(), 'INVALID_RESPONSE')
    assert.equal(h.exchanges.length, 1)
    h.exchange = async () => response()
    await h.get()
    assert.equal(h.exchanges.length, 2, 'a malformed result must not have been cached')
  }
  assert.equal(getters, 0)
  const edge = harness()
  edge.exchange = async () => ({ accessToken: 'a'.repeat(8192), expiresIn: 1 })
  assert.equal((await edge.get()).reveal().length, 8192)
})

// ---------------------------------------------------------------------------------------------
// Credential change
// ---------------------------------------------------------------------------------------------

test('once the credential material changes, the token obtained with the old material is never returned', async () => {
  for (const field of ['appKey', 'appSecret']) {
    const h = harness()
    h.exchange = async (input) => response({ accessToken: `${MARK}-token-for-${input.credentials[field].slice(-3)}` })
    const changed = material({ [field]: `${MARK}-rotated-new` })
    const before = await h.get()
    assert.equal(before.reveal(), `${MARK}-token-for-${material().credentials[field].slice(-3)}`)
    const after = await h.get(binding(), changed)
    assert.equal(after.reveal(), `${MARK}-token-for-new`)
    assert.equal(h.exchanges.length, 2)
    assert.deepEqual(h.exchanges[1].material, changed, 'the second exchange ran with the new material')
    assert.equal(await h.get(binding(), changed), after)
    assert.equal(h.exchanges.length, 2)
    // Everything that reaches the exchange is part of the identity, not only the secret fields.
    await h.get(binding(), { ...changed, origin: 'https://synthetic-other.invalid' })
    assert.equal(h.exchanges.length, 3)
  }
})

test('material that changes while an exchange is in flight: old waiters are fenced, the late old result is neither handed over nor cached', async () => {
  const h = harness()
  const gate = deferred()
  h.exchange = async (input) => {
    if (input.credentials.appSecret === material().credentials.appSecret) {
      await gate.promise
      return response({ accessToken: `${MARK}-old-token` })
    }
    return response({ accessToken: `${MARK}-new-token` })
  }
  const rotated = material({ appSecret: `${MARK}-rotated-secret` })
  const oldWaiters = [observe(h.get()), observe(h.get())]
  await flush()
  const next = await timely(h.get(binding(), rotated))
  assert.equal(next.reveal(), `${MARK}-new-token`, 'the new credential never receives the result of the old exchange')
  for (const waiter of oldWaiters) await timely(failed(waiter, 'CREDENTIAL_CHANGED'))
  assert.equal(h.exchanges[0].signal.aborted, true)
  gate.resolve()
  await flush()
  assert.equal(await h.get(binding(), rotated), next, 'the late old result did not replace the cached new token')
  assert.equal(h.exchanges.length, 2)
})

test('an old exchange that ends late cannot detach the newer exchange for the same binding', async () => {
  const h = harness()
  const oldGate = deferred()
  const newGate = deferred()
  const rotated = material({ appSecret: `${MARK}-rotated-secret` })
  h.exchange = async (input) => {
    await (input.credentials.appSecret === rotated.credentials.appSecret ? newGate : oldGate).promise
    return response()
  }
  const old = observe(h.get())
  await flush()
  const a = h.get(binding(), rotated)
  await flush()
  oldGate.resolve()
  await failed(old, 'CREDENTIAL_CHANGED')
  await flush()
  const b = h.get(binding(), rotated)
  await flush()
  assert.equal(h.exchanges.length, 2, 'the new caller joins the exchange already in flight')
  newGate.resolve()
  assert.equal(await a, await b)
  assert.equal(h.exchanges.length, 2)
})

test('the superseded exchange stays charged against the flight limit until it really ends', async () => {
  const h = harness({ limits: { maxOutstandingFlights: 1 } })
  const gate = deferred()
  h.exchange = async () => { if (h.exchanges.length === 1) await gate.promise; return response() }
  const rotated = material({ appSecret: `${MARK}-rotated-secret` })
  const old = observe(h.get())
  await flush()
  await rejected(h.get(binding(), rotated), 'FLIGHT_LIMIT')
  await failed(old, 'CREDENTIAL_CHANGED')
  gate.resolve()
  await flush()
  assert.equal((await h.get(binding(), rotated)).reveal(), response().accessToken)
  assert.equal(h.exchanges.length, 2)
})

test('an abort listener that presents a third credential cannot hand its token to the caller that triggered the abort', async () => {
  const h = harness()
  const gate = deferred()
  const second = material({ appSecret: `${MARK}-second-secret` })
  const third = material({ appSecret: `${MARK}-third-secret` })
  let nested
  h.exchange = async (input, { signal }) => {
    if (input.credentials.appSecret === material().credentials.appSecret) {
      // Runs synchronously inside the abort that the second credential causes.
      signal.addEventListener('abort', () => { nested = h.get(binding(), third) }, { once: true })
      await gate.promise
    }
    return response({ accessToken: `${MARK}-token-${input.credentials.appSecret.slice(MARK.length + 1)}` })
  }
  const first = observe(h.get())
  try {
    await flush()
    const outer = await observe(h.get(binding(), second))
    await failed(first, 'CREDENTIAL_CHANGED')
    fixedError(outer.error, 'CREDENTIAL_CHANGED')
    assert.equal((await nested).reveal(), `${MARK}-token-third-secret`, 'the newest material presented stays current')
    assert.ok(h.exchanges.every((call) => call.material.credentials.appSecret !== second.credentials.appSecret),
      'no exchange ran for the caller that lost the race')
  } finally { gate.resolve() }
  await flush()
})

test('a credential change performed by the clock callback, on arrival or at the hand-over, cannot cache or publish the old token', async () => {
  // Clock reads for one caller: entry, flight start, arrival of the result, hand-over.
  for (const [moment, read] of [['arrival', 3], ['hand-over', 4]]) {
    let reads = 0
    let superseding
    const gate = deferred()
    const rotated = material({ appSecret: `${MARK}-rotated-secret` })
    const h = harness({ monotonicNow: () => {
      reads += 1
      if (reads === read) superseding = observe(h.get(binding(), rotated))
      return 0
    } })
    h.exchange = async (input) => {
      if (input.credentials.appSecret === rotated.credentials.appSecret) {
        await gate.promise
        return response({ accessToken: `${MARK}-new-token` })
      }
      return response({ accessToken: `${MARK}-old-token` })
    }
    await rejected(h.get(), 'CREDENTIAL_CHANGED')
    assert.ok(superseding, `${moment}: positive control, the clock callback ran its request`)
    // While the new exchange is still in flight, a new-credential caller must wait for it
    // rather than be served anything the old exchange brought back.
    const probe = observe(h.get(binding(), rotated))
    await flush()
    gate.resolve()
    assert.equal((await probe).value.reveal(), `${MARK}-new-token`, moment)
    assert.equal((await superseding).value.reveal(), `${MARK}-new-token`, moment)
    assert.equal(h.exchanges.length, 2, moment)
  }
})

test('key order does not change the identity, and mutating the material after the call cannot reach the exchange', async () => {
  const h = harness()
  const gate = deferred()
  h.exchange = async () => { await gate.promise; return response() }
  const mutable = { origin: 'https://synthetic.invalid', credentials: { appKey: `${MARK}-app-key`, appSecret: `${MARK}-app-secret` } }
  const reordered = { credentials: { appSecret: `${MARK}-app-secret`, appKey: `${MARK}-app-key` }, origin: 'https://synthetic.invalid' }
  const a = h.get(binding(), mutable)
  const b = h.get(binding(), reordered)
  mutable.credentials.appSecret = `${MARK}-mutated-after-call`
  mutable.origin = 'https://synthetic-mutated.invalid'
  await flush()
  gate.resolve()
  assert.equal(await a, await b)
  assert.equal(h.exchanges.length, 1)
  assert.deepEqual(h.exchanges[0].material, material(), 'the exchange received the material as it was when fingerprinted')
})

test('tenant and system each give a separate token identity, even with identical material', async () => {
  const h = harness()
  const scopes = [binding(), binding({ tenantId: 'synthetic-tenant-b' }), binding({ systemId: 'synthetic-system-b' }),
    binding({ tenantId: 'a:b', systemId: 'c' }), binding({ tenantId: 'a', systemId: 'b:c' }),
    binding({ tenantId: 'a","b', systemId: 'c' }), binding({ tenantId: 'a', systemId: 'b","c' })]
  h.exchange = async () => response({ accessToken: `${MARK}-token-${h.exchanges.length}` })
  const tokens = []
  for (const scope of scopes) tokens.push((await h.get(scope)).reveal())
  assert.equal(new Set(tokens).size, scopes.length)
  for (let index = 0; index < scopes.length; index += 1) assert.equal((await h.get(scopes[index])).reveal(), tokens[index])
  assert.equal(h.exchanges.length, scopes.length)
})

// ---------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------

test('waiter overflow gets a closed code and leaves the admitted callers intact', async () => {
  const h = harness({ limits: { maxWaitersPerFlight: 2 } })
  const gate = deferred()
  h.exchange = async () => { await gate.promise; return response() }
  const a = h.get()
  const b = h.get()
  await rejected(h.get(), 'WAITER_LIMIT')
  gate.resolve()
  assert.equal(await a, await b)
  assert.equal(h.exchanges.length, 1)
  assert.equal((await h.get()).reveal(), response().accessToken, 'once cached, the waiter limit no longer applies')
})

test('binding overflow gets a closed code; a binding with a live token or an exchange in flight is never evicted', async () => {
  const h = harness({ limits: { maxBindings: 2 } })
  const gate = deferred()
  const cachedScope = binding()
  const flyingScope = binding({ systemId: 'synthetic-system-b' })
  const third = binding({ systemId: 'synthetic-system-c' })
  const cached = await h.get(cachedScope)
  h.exchange = async () => { await gate.promise; return response({ accessToken: `${MARK}-flying-token` }) }
  const flying = h.get(flyingScope)
  await flush()
  await rejected(h.get(third), 'BINDING_LIMIT')
  await rejected(h.get(third), 'BINDING_LIMIT')
  assert.equal(h.exchanges.length, 2, 'the refused binding started nothing')
  assert.equal(await h.get(cachedScope), cached, 'the cached binding still serves its token without a new exchange')
  gate.resolve()
  assert.equal((await flying).reveal(), `${MARK}-flying-token`, 'the binding in flight was not disturbed')
  assert.equal(h.exchanges.length, 2)
})

test('a binding nobody can be using (expired token, or a failed exchange) is reclaimed instead of refusing forever', async () => {
  const h = harness({ limits: { maxBindings: 2 } })
  const shortLived = binding()
  const longLived = binding({ systemId: 'synthetic-system-b' })
  const third = binding({ systemId: 'synthetic-system-c' })
  const fourth = binding({ systemId: 'synthetic-system-d' })
  h.exchange = async () => response({ expiresIn: 1 })
  await h.get(shortLived)
  h.exchange = async () => response({ expiresIn: 3600 })
  const kept = await h.get(longLived)
  await rejected(h.get(third), 'BINDING_LIMIT')
  h.now = 1000
  assert.equal((await h.get(third)).reveal(), response().accessToken, 'the expired binding made room')
  assert.equal(await h.get(longLived), kept, 'the live binding was kept')
  await rejected(h.get(fourth), 'BINDING_LIMIT')
  // A binding whose only exchange failed holds nothing either.
  const failing = harness({ limits: { maxBindings: 1 } })
  failing.exchange = async () => { throw new Error(`${MARK}-upstream`) }
  await rejected(failing.get(shortLived), 'EXCHANGE_FAILED')
  failing.exchange = async () => response()
  assert.equal((await failing.get(longLived)).reveal(), response().accessToken)
})

test('the flight limit refuses a new exchange with a closed code instead of queueing it', async () => {
  const h = harness({ limits: { maxOutstandingFlights: 2 } })
  const gate = deferred()
  h.exchange = async () => { await gate.promise; return response() }
  const a = h.get(binding())
  const b = h.get(binding({ systemId: 'synthetic-system-b' }))
  await rejected(h.get(binding({ systemId: 'synthetic-system-c' })), 'FLIGHT_LIMIT')
  gate.resolve()
  await Promise.all([a, b])
  assert.equal((await h.get(binding({ systemId: 'synthetic-system-c' }))).reveal(), response().accessToken)
  assert.equal(h.exchanges.length, 3)
})

test('with no limits given: 8 exchanges at once, 64 waiters per exchange, 64 bindings, a 10 s deadline and a 30 s margin', async () => {
  // The same numbers as the reference lifecycle; the parity table checks them side by side.
  const gate = deferred()
  let exchanges = 0
  const cache = createAppTokenCache({
    exchange: async () => { exchanges += 1; await gate.promise; return response() },
    monotonicNow: () => 0,
  })
  const scope = (n) => binding({ systemId: `synthetic-system-${n}` })
  // The only timers created in this window are the deadlines of the exchanges being started.
  const deadlines = []
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (callback, delay, ...rest) => { deadlines.push(delay); return realSetTimeout(callback, delay, ...rest) }
  let flying
  try {
    flying = Array.from({ length: 8 }, (_, n) => cache.getToken(scope(n), material()))
    await rejected(cache.getToken(scope(8), material()), 'FLIGHT_LIMIT')
  } finally { globalThis.setTimeout = realSetTimeout }
  assert.deepEqual(deadlines, Array(8).fill(10000))
  const joined = Array.from({ length: 63 }, () => cache.getToken(scope(0), material()))
  await rejected(cache.getToken(scope(0), material()), 'WAITER_LIMIT')
  gate.resolve()
  const tokens = await Promise.all([...flying, ...joined])
  assert.equal(tokens[0].expiresAtMs, 30000, '60 s declared, minus the 30 s margin')
  for (let n = 8; n < 64; n += 1) await cache.getToken(scope(n), material())
  await rejected(cache.getToken(scope(64), material()), 'BINDING_LIMIT')
  assert.equal(exchanges, 64)
})

// ---------------------------------------------------------------------------------------------
// Invalidation
// ---------------------------------------------------------------------------------------------

test('invalidate drops exactly the refused token: not a newer one, not an exchange in flight', async () => {
  const h = harness()
  h.exchange = async () => response({ accessToken: `${MARK}-token-${h.exchanges.length}` })
  const first = await h.get()
  h.cache.invalidate(binding(), first)
  const second = await h.get()
  assert.equal(second.reveal(), `${MARK}-token-2`, 'the refused token is gone')
  // A slower reader reports the same old token again: the newer one must survive.
  h.cache.invalidate(binding(), first)
  assert.equal(await h.get(), second)
  assert.equal(h.exchanges.length, 2)
  // Unknown binding: nothing to drop.
  h.cache.invalidate(binding({ systemId: 'synthetic-system-unknown' }), first)
  // During an exchange it changes nothing.
  h.now = 60000
  const gate = deferred()
  h.exchange = async () => { await gate.promise; return response({ accessToken: `${MARK}-token-3` }) }
  const pending = h.get()
  await flush()
  h.cache.invalidate(binding(), second)
  assert.equal(h.exchanges[2].signal.aborted, false)
  gate.resolve()
  assert.equal((await pending).reveal(), `${MARK}-token-3`)
  // Only a holder issued by this module is accepted; a string or a look-alike is a caller bug.
  for (const value of [undefined, null, first.reveal(), { expiresAtMs: first.expiresAtMs, reveal() {} },
    Object.create(Object.getPrototypeOf(first)), new Proxy(first, {})]) {
    assert.throws(() => h.cache.invalidate(binding(), value), (error) => fixedError(error, 'INVALID_INPUT'))
  }
  assert.throws(() => h.cache.invalidate({ tenantId: 'synthetic-tenant-a' }, first), (error) => fixedError(error, 'INVALID_INPUT'))
})

// ---------------------------------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------------------------------

test('an invalid or backward clock is refused and drops the tokens whose expiry can no longer be judged', async () => {
  for (const bad of [-1, NaN, Infinity, '10', 9, undefined, 'throw']) {
    const h = harness({ monotonicNow: () => { if (h.now === 'throw') throw new Error(MARK); return h.now } })
    h.now = 10
    await h.get()
    h.now = bad
    await rejected(h.get(), 'CLOCK_INVALID')
    h.now = 11
    assert.equal((await h.get()).reveal(), response().accessToken)
    assert.equal(h.exchanges.length, 2, 'the token cached before the bad reading was dropped')
  }
})

// ---------------------------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------------------------

test('binding, material, signal and constructor inputs are closed own-data records; no getter or trap runs', async () => {
  const h = harness()
  let touched = 0
  const trap = { get() { touched += 1; throw new Error(MARK) }, ownKeys() { touched += 1; throw new Error(MARK) }, getPrototypeOf() { touched += 1; throw new Error(MARK) } }
  const badBindings = [undefined, null, [], 'x', {}, { tenantId: 'synthetic-tenant-a' }, binding({ systemId: undefined }),
    binding({ systemId: '' }), binding({ tenantId: ' ' }), binding({ tenantId: 'a\n' }), binding({ systemId: 'a'.repeat(129) }),
    binding({ tenantId: 'a\u0000b' }), binding({ systemId: 'a\u001fb' }), binding({ systemId: 'a\u007fb' }),
    binding({ systemId: 7 }), binding({ extra: true }), binding({ credentialFingerprint: 'x' }),
    Object.assign(Object.create({ tenantId: 'synthetic-tenant-a' }), { systemId: 'synthetic-system-a' }),
    Object.assign(Object.create({}), binding()),
    Object.defineProperty(binding(), 'tenantId', { get() { touched += 1; return 'synthetic-tenant-a' } }),
    Object.assign(binding(), { [Symbol('extra')]: true }), new Proxy(binding(), trap)]
  for (const value of badBindings) {
    await rejected(h.cache.getToken(value, material()), 'INVALID_INPUT')
    assert.throws(() => h.cache.invalidate(value, undefined), (error) => fixedError(error, 'INVALID_INPUT'))
  }
  const deep = {}
  let cursor = deep
  for (let level = 0; level < 6; level += 1) { cursor.next = {}; cursor = cursor.next }
  const badMaterials = [undefined, null, [], 'secret', 7, { list: [] }, { n: 1 }, { flag: true }, { nothing: null },
    { missing: undefined }, { fn() {} }, { when: new Date(0) }, { nested: new Map() }, deep,
    // One character over the 32 KiB bound on the canonical text ({"big":"..."} adds ten).
    { big: 'x'.repeat(32 * 1024 - 9) }, { [Symbol('extra')]: 'x' }, { a: 'x', [Symbol('extra')]: 'y' },
    Object.create({ inherited: 'x' }), Object.defineProperty({}, 'appSecret', { enumerable: true, get() { touched += 1; return MARK } }),
    { credentials: new Proxy({ appSecret: MARK }, trap) }, new Proxy(material(), trap)]
  for (const value of badMaterials) await rejected(h.cache.getToken(binding(), value), 'INVALID_INPUT')
  const native = new AbortController().signal
  for (const signal of [null, {}, 'abort', Object.create(AbortSignal.prototype), Object.create(native), new Proxy(native, trap),
    { aborted: false, addEventListener() {} }]) {
    await rejected(h.get(binding(), material(), signal), 'INVALID_INPUT')
  }
  // Input is judged before any limit is consulted: with every exchange slot taken, a
  // malformed call is still INVALID_INPUT and a well-formed one is FLIGHT_LIMIT.
  const full = harness({ limits: { maxOutstandingFlights: 1 } })
  const hold = deferred()
  full.exchange = async () => { await hold.promise; return response() }
  const occupying = full.get()
  await flush()
  const elsewhere = binding({ systemId: 'synthetic-system-b' })
  await rejected(full.cache.getToken(elsewhere, material()), 'FLIGHT_LIMIT')
  for (const value of badMaterials) await rejected(full.cache.getToken(elsewhere, value), 'INVALID_INPUT')
  for (const value of badBindings) await rejected(full.cache.getToken(value, material()), 'INVALID_INPUT')
  hold.resolve()
  await occupying
  assert.equal(full.exchanges.length, 1)
  assert.equal(touched, 0)
  assert.equal(h.exchanges.length, 0)
  // A tenant or system name of 128 characters is the bound and is accepted.
  assert.equal((await h.get(binding({ tenantId: 't'.repeat(128), systemId: 's'.repeat(128) }))).reveal(), response().accessToken)
  // Six levels of nesting (the bound) and a null-prototype record are fine.
  const nested = Object.assign(Object.create(null), { a: { b: { c: { d: { e: { f: 'x' } } } } } })
  assert.equal((await h.get(binding(), nested)).reveal(), response().accessToken)
  // Exactly 32 KiB of canonical text is the bound and is accepted.
  assert.equal((await h.get(binding(), { big: 'x'.repeat(32 * 1024 - 10) })).reveal(), response().accessToken)

  const valid = { exchange: async () => response() }
  for (const patch of [{ exchange: null }, { exchange: 'x' }, { monotonicNow: null }, { arbitrary: true }, { codePrefix: 'X' },
    { limits: null }, { limits: [] }, { limits: { arbitrary: 1 } },
    { limits: { maxBindings: 0 } }, { limits: { maxBindings: 257 } }, { limits: { maxBindings: 1.5 } },
    { limits: { maxOutstandingFlights: 0 } }, { limits: { maxOutstandingFlights: 65 } },
    { limits: { maxWaitersPerFlight: 0 } }, { limits: { maxWaitersPerFlight: 257 } },
    { limits: { refreshTimeoutMs: 9 } }, { limits: { refreshTimeoutMs: 60001 } },
    { limits: { safetySkewMs: -1 } }, { limits: { safetySkewMs: 120001 } }, { limits: { safetySkewMs: '0' } }]) {
    assert.throws(() => createAppTokenCache({ ...valid, ...patch }), (error) => fixedError(error, 'INVALID_INPUT'))
  }
  for (const value of [undefined, null, {}, [], Object.create(valid), Object.assign(Object.create({}), valid), 'x', () => {},
    new Proxy(valid, trap),
    // An accessor is never called, and is not quietly taken for "not given" either.
    Object.defineProperty({ ...valid }, 'limits', { enumerable: true, get() { touched += 1; return {} } }),
    Object.defineProperty({ ...valid }, 'monotonicNow', { enumerable: true, get() { touched += 1; return () => 0 } }),
    { ...valid, limits: Object.defineProperty({}, 'maxBindings', { enumerable: true, get() { touched += 1; return 1 } }) }]) {
    assert.throws(() => createAppTokenCache(value), (error) => fixedError(error, 'INVALID_INPUT'))
  }
  assert.equal(touched, 0)
  // Every documented bound is itself accepted, and the defaults need no limits at all.
  createAppTokenCache({ ...valid, limits: { maxBindings: 256, maxOutstandingFlights: 64, maxWaitersPerFlight: 256, refreshTimeoutMs: 60000, safetySkewMs: 120000 } })
  createAppTokenCache({ ...valid, limits: { maxBindings: 1, maxOutstandingFlights: 1, maxWaitersPerFlight: 1, refreshTimeoutMs: 10, safetySkewMs: 0 } })
  const defaults = createAppTokenCache(valid)
  const token = await defaults.getToken(binding(), material())
  assert.ok(token.expiresAtMs > 0 && token.expiresAtMs < performance.now() + 60000 - 30000 + 1,
    'defaults: the real monotonic clock and a 30 s safety margin')
})

// ---------------------------------------------------------------------------------------------
// Nothing shows a token or a secret
// ---------------------------------------------------------------------------------------------

test('the holder never renders its token: JSON, spread, clone and inspect with any options', async () => {
  const h = harness()
  const token = await h.get()
  assert.equal(token.reveal(), `${MARK}-token`, 'positive control: the marker really is in the token')
  assert.deepEqual(Reflect.ownKeys(token), ['expiresAtMs'])
  assert.ok(Object.isFrozen(token))
  assert.equal(JSON.stringify(token), '{"expiresAtMs":60000}')
  assert.equal(JSON.stringify({ ...token }), '{"expiresAtMs":60000}')
  assert.deepEqual(structuredClone(token), { expiresAtMs: 60000 })
  assert.equal(token.accessToken, undefined, 'there is no property to read by accident')
  for (const view of [everyView(token), everyView([token]), everyView({ nested: { token } }), `${token}`, String(token),
    util.inspect(Object.getPrototypeOf(token), { showHidden: true, getters: true, depth: null })]) {
    assert.ok(!view.includes(MARK), view)
  }
  // The cache object exposes two functions and no state.
  assert.deepEqual(Object.keys(h.cache), ['getToken', 'invalidate'])
  assert.ok(Object.isFrozen(h.cache))
  assert.ok(!everyView(h.cache).includes(MARK))
})

test('what the kernel stores: the key names tenant and system only, the fingerprint is a keyed digest', async () => {
  const stored = []
  const realSet = Map.prototype.set
  // White-box probe: the entries map is the only place the kernel keeps anything.
  Map.prototype.set = function set(key, value) {
    if (value !== null && typeof value === 'object' && Object.hasOwn(value, 'fingerprint')) stored.push({ key, entry: value })
    return realSet.call(this, key, value)
  }
  let h
  let other
  const logged = []
  const realConsole = {}
  for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace']) {
    realConsole[method] = console[method]
    console[method] = (...values) => { logged.push(values) }
  }
  try {
    h = harness()
    other = harness()
    const gate = deferred()
    h.exchange = async () => { await gate.promise; return response() }
    const pending = h.get()
    await flush()
    const inFlight = inspected(stored[0].entry)
    gate.resolve()
    await pending
    assert.ok(inFlight.includes('AbortController'), 'positive control: the entry was rendered with its exchange in flight')
    assert.ok(!inFlight.includes(MARK), 'an entry with an exchange in flight shows no material')
    await other.get()
    await h.get(binding({ systemId: 'synthetic-system-b' }), { credentials: material().credentials, origin: material().origin })
    await h.get(binding({ systemId: 'synthetic-system-c' }), material({ appSecret: `${MARK}-other-secret` }))
    h.exchange = async () => { throw new Error(`${MARK}-upstream`) }
    await rejected(h.get(binding({ systemId: 'synthetic-system-d' })), 'EXCHANGE_FAILED')
  } finally {
    Map.prototype.set = realSet
    for (const [method, real] of Object.entries(realConsole)) console[method] = real
  }
  assert.equal(stored.length, 5, 'positive control: the probe saw every binding')
  // A token that is already past its margin when it arrives is refused before it is stored.
  const late = harness({ limits: { safetySkewMs: 100 } })
  late.exchange = async () => { late.now += 900; return response({ expiresIn: 1 }) }
  Map.prototype.set = function set(key, value) {
    if (value !== null && typeof value === 'object' && Object.hasOwn(value, 'fingerprint')) stored.push({ key, entry: value })
    return realSet.call(this, key, value)
  }
  try { await rejected(late.get(), 'EXPIRED') } finally { Map.prototype.set = realSet }
  assert.equal(stored.length, 6)
  assert.equal(stored.pop().entry.cache, null)
  // An expired token is released as soon as a caller finds it expired, even if the new exchange fails.
  assert.equal(stored[0].entry.cache.reveal(), response().accessToken, 'positive control: the entry held the token')
  h.now = 60000
  await rejected(h.get(), 'EXCHANGE_FAILED')
  assert.equal(stored[0].entry.cache, null)
  assert.deepEqual(logged, [], 'the kernel never logs')
  for (const { key, entry } of stored) {
    assert.equal(typeof key, 'string')
    assert.ok(!key.includes(MARK) && !key.includes('token'))
    assert.match(entry.fingerprint, /^[0-9a-f]{64}$/)
    assert.deepEqual(Object.keys(entry).sort(), ['cache', 'fingerprint', 'flight'])
    assert.ok(!everyView(entry).includes(MARK))
  }
  assert.equal(stored[0].key, JSON.stringify([binding().tenantId, binding().systemId]))
  const [mine, theirs, reordered, differentSecret] = stored.map((item) => item.entry.fingerprint)
  assert.notEqual(mine, theirs, 'identical material, two cache instances: the digest is keyed per instance')
  assert.equal(mine, reordered, 'identical material in another key order: same digest')
  assert.notEqual(mine, differentSecret)
  const { createHash } = require('node:crypto')
  const canonical = JSON.stringify({ credentials: material().credentials, origin: material().origin })
  assert.notEqual(mine, createHash('sha256').update(canonical).digest('hex'), 'not a bare hash that could be recomputed offline')
})

// ---------------------------------------------------------------------------------------------
// Closed vocabulary, purity, wiring
// ---------------------------------------------------------------------------------------------

test('the error vocabulary is closed and every cache-level code was produced by a case above', () => {
  assert.ok(Object.isFrozen(APP_TOKEN_CODES))
  assert.equal(new Set(APP_TOKEN_CODES).size, APP_TOKEN_CODES.length)
  assert.ok(APP_TOKEN_CODES.every((code) => /^APP_TOKEN_[A-Z_]+$/.test(code)))
  const cacheLevel = APP_TOKEN_CODES.filter((code) => !code.startsWith('APP_TOKEN_EXCHANGE_') || code === 'APP_TOKEN_EXCHANGE_FAILED')
  assert.deepEqual([...seenCodes].filter((code) => cacheLevel.includes(code)).sort(), [...cacheLevel].sort())
  assert.equal(cacheLevel.length, 11)
  // The constructor cannot be talked into a code outside the table.
  const hostile = { toString() { throw new Error(MARK) } }
  for (const value of [undefined, null, 'APP_TOKEN_NOT_A_CODE', `${MARK}-code`, 7, hostile, ['APP_TOKEN_TIMEOUT']]) {
    const error = new AppTokenError(value)
    fixedError(error, 'INVALID_INPUT')
    assert.equal(appTokenCodeOf(error), 'APP_TOKEN_INVALID_INPUT')
  }
  for (const code of APP_TOKEN_CODES) assert.equal(appTokenCodeOf(new AppTokenError(code)), code)
  for (const value of [undefined, null, 'APP_TOKEN_TIMEOUT', {}, { code: 'APP_TOKEN_TIMEOUT' }, new Error('APP_TOKEN_TIMEOUT'),
    new Proxy(new AppTokenError('APP_TOKEN_TIMEOUT'), {})]) {
    assert.equal(appTokenCodeOf(value), undefined)
  }
  // Exchange-level codes only; anything else becomes the fallback the caller names.
  for (const code of APP_TOKEN_CODES) {
    const expected = code.startsWith('APP_TOKEN_EXCHANGE_') ? code : 'APP_TOKEN_EXCHANGE_UNAVAILABLE'
    assert.equal(exchangeCodeOf(new AppTokenError(code), 'UNAVAILABLE'), expected)
  }
  for (const value of [undefined, null, 'APP_TOKEN_EXCHANGE_NO_TOKEN', 7, {}, { code: 'APP_TOKEN_EXCHANGE_NO_TOKEN' }, new Error(MARK)]) {
    assert.equal(exchangeCodeOf(value, 'FAILED'), 'APP_TOKEN_EXCHANGE_FAILED')
  }
  assert.equal(isAppAccessToken('a'), true)
  assert.equal(isAppAccessToken('!~Az09-._+/='), true)
  for (const value of ['', ' ', 'a b', 'a\tb', '\u007f', '\u00e9', 'a'.repeat(8193), 7, null, undefined, ['a']]) {
    assert.equal(isAppAccessToken(value), false)
  }
})

test('pure and unwired: built-in imports only, no logging or environment, and no runtime file reaches the two modules', () => {
  const PLUGIN = path.join(__dirname, '..')
  const read = (relative) => fs.readFileSync(path.join(PLUGIN, relative), 'utf8')
  const requires = (source) => [...source.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1]).sort()
  const cacheSource = read('lib/app-token-cache.cjs')
  const exchangeSource = read('lib/app-token-exchange.cjs')
  assert.deepEqual(requires(cacheSource), ['node:crypto', 'node:perf_hooks', 'node:util'])
  assert.deepEqual(requires(exchangeSource), ['./app-token-cache.cjs', 'node:stream/web', 'node:util'])
  for (const source of [cacheSource, exchangeSource]) {
    assert.doesNotMatch(source, /\bconsole\s*[.[]|\bprocess\s*[.[]|\bglobalThis\b|\bimport\s*\(|\beval\s*\(|\bsetInterval\b|\bFunction\s*\(/)
    // No call of a bare `fetch`: the only way out is the injected function.
    assert.doesNotMatch(source, /(?<![A-Za-z0-9_.$])fetch\s*\(/)
    // Every require names a literal, so the list above is the whole import surface.
    assert.equal([...source.matchAll(/\brequire\b/g)].length, requires(source).length)
  }
  // Wiring is a later slice and needs an owner ruling first. Scope of this scan: this plugin's
  // own runtime tree (entry, lib, scripts, fixtures); tests are callers by design.
  const runtime = []
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== '__tests__' && entry.name !== 'node_modules') walk(full)
      } else if (entry.isFile() && /\.(cjs|mjs|js|json)$/.test(entry.name)) runtime.push(full)
    }
  }
  walk(PLUGIN)
  const relative = (file) => path.relative(PLUGIN, file).split(path.sep).join('/')
  const scanned = runtime.map(relative)
  assert.ok(scanned.length > 200, `the scan must see the plugin runtime, saw ${scanned.length}`)
  for (const mustSee of ['index.cjs', 'lib/http-routes.cjs', 'lib/adapters/http-adapter.cjs', 'lib/yida-owner-send-port.mjs']) {
    assert.ok(scanned.includes(mustSee), `${mustSee} must be in scan scope`)
  }
  const referrers = runtime
    .filter((file) => /app-token-(?:cache|exchange)/.test(fs.readFileSync(file, 'utf8')))
    .map(relative).sort()
  assert.deepEqual(referrers, ['lib/app-token-cache.cjs', 'lib/app-token-exchange.cjs'])
})

test('the three token suites are exact executable entries of the plugin test chain', () => {
  const { loadChain, toArgv } = require('../scripts/test-chain.cjs')
  const commands = loadChain()
  for (const name of ['app-token-cache', 'app-token-exchange', 'app-token-parity']) {
    const expected = `node __tests__/${name}.test.cjs`
    assert.equal(commands.filter((command) => command === expected).length, 1, expected)
    assert.deepEqual(toArgv(expected), [`__tests__/${name}.test.cjs`])
    assert.ok(fs.existsSync(path.join(__dirname, `${name}.test.cjs`)), expected)
  }
})
