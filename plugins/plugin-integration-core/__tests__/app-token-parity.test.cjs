'use strict'

// iPaaS slice C5: one behaviour table, run against BOTH the reference lifecycle
// (lib/yida-token-client.cjs, read-only here) and the generic kernel (lib/app-token-cache.cjs).
//
// A row with `expect` must give that exact observation on both. A row with `yida` / `app` is an
// intentional difference: each side must give its own stated observation, and `why` says why the
// kernel departs from the reference. Synthetic dependencies only; every secret is made up.
const assert = require('node:assert/strict')
const util = require('node:util')
const { test: nodeTest } = require('node:test')
const { createYidaTokenClient, YidaTokenError } = require('../lib/yida-token-client.cjs')
const { createAppTokenCache, AppTokenError } = require('../lib/app-token-cache.cjs')

const MARK = 'synthetic-private'
// A caller left waiting forever must show up as a red case, not as a run that never ends.
const test = (name, fn) => nodeTest(name, { timeout: 10000 }, fn)
const SECRET = { v1: `${MARK}-secret-v1`, v2: `${MARK}-secret-v2`, v3: `${MARK}-secret-v3` }
const APP_KEY = `${MARK}-app-key`
const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const flush = async () => { await new Promise(setImmediate); await new Promise(setImmediate) }
const settle = (promise) => promise.then((value) => ({ value }), (error) => ({ error }))
const fresh = (n, ttl = 60) => ({ token: `T${n}`, ttl })

// The two adapters give both implementations one vocabulary:
//   get({ slot, signal, as, setup })  ask for a token; resolves to the token text
//   rotate(secret)                    the credential is replaced through the proper channel
//   drift(secret)                     the stored secret changes with no lifecycle call at all
//   exchanges / onExchange            what the exchange dependency saw / how it answers
function world(kind, limits = {}) {
  const w = { kind, now: 0, clock: null, exchanges: [], loads: 0, onExchange: async (_call, n) => fresh(n) }
  const settings = limits === 'defaults' ? {} : { safetySkewMs: 0, refreshTimeoutMs: 1000, ...limits }
  const monotonicNow = () => (w.clock ? w.clock() : w.now)
  const slots = new Map()
  const slot = (name) => {
    if (!slots.has(name)) slots.set(name, { secret: SECRET.v1, previous: null, generation: 1, activated: false })
    return slots.get(name)
  }
  const exchange = async (secret, signal, shape) => {
    const call = { secret, signal }
    w.exchanges.push(call)
    const answer = await w.onExchange(call, w.exchanges.length)
    return Object.hasOwn(answer, 'raw') ? answer.raw : shape(answer)
  }
  const quiet = (promise) => { promise.catch(() => {}); return promise }

  if (kind === 'yida') {
    const binding = (name, generation) => ({
      tenantId: 'synthetic-tenant', workspaceId: null, ownerId: 'synthetic-owner',
      credentialRef: `synthetic-ref-${name}`, credentialGeneration: generation,
    })
    const client = createYidaTokenClient({
      loadCredential: async (bound) => {
        w.loads += 1
        const name = bound.credentialRef.slice('synthetic-ref-'.length)
        return { ...bound, appKey: APP_KEY, appSecret: slot(name).secret }
      },
      exchangeToken: (material, { signal }) => exchange(material.appSecret, signal,
        (answer) => ({ accessToken: answer.token, expireIn: answer.ttl })),
      monotonicNow,
      ...settings,
    })
    w.api = Object.keys(client).sort()
    w.getRaw = ({ slot: name = 'a', signal, as, setup = true } = {}) => {
      const state = slot(name)
      try {
        if (setup && !state.activated) { client.activate(binding(name, state.generation)); state.activated = true }
      } catch (error) { return Promise.reject(error) }
      const generation = as === 'previous' ? state.generation - 1 : state.generation
      return quiet(client.getAccessToken(binding(name, generation), signal ? { signal } : undefined))
    }
    w.get = w.getRaw
    w.rotate = (secret, name = 'a') => {
      const state = slot(name)
      state.previous = state.secret
      state.secret = secret
      state.generation += 1
      client.activate(binding(name, state.generation))
    }
    w.drift = (secret, name = 'a') => { slot(name).secret = secret }
  } else {
    const cache = createAppTokenCache({
      exchange: (material, { signal }) => exchange(material.credentials.appSecret, signal,
        (answer) => ({ accessToken: answer.token, expiresIn: answer.ttl })),
      monotonicNow,
      limits: settings,
    })
    w.api = Object.keys(cache).sort()
    w.getRaw = ({ slot: name = 'a', signal, as } = {}) => {
      const state = slot(name)
      const appSecret = as === 'previous' ? state.previous : state.secret
      return quiet(cache.getToken({ tenantId: 'synthetic-tenant', systemId: `synthetic-system-${name}` },
        { origin: 'https://synthetic.invalid', credentials: { appKey: APP_KEY, appSecret } }, signal))
    }
    w.get = (options) => quiet(w.getRaw(options).then((holder) => holder.reveal()))
    // The kernel only ever sees material: both words mean "the next caller presents another secret".
    w.rotate = (secret, name = 'a') => { const state = slot(name); state.previous = state.secret; state.secret = secret }
    w.drift = w.rotate
  }
  return w
}

// Outcome of a request in the shared vocabulary: the token text, or the code without its prefix.
function strip(w, error) {
  const [Kind, prefix] = w.kind === 'yida' ? [YidaTokenError, 'YIDA_TOKEN_'] : [AppTokenError, 'APP_TOKEN_']
  assert.ok(error instanceof Kind, `${w.kind}: expected a closed error, got ${util.inspect(error)}`)
  assert.ok(error.code.startsWith(prefix))
  return error.code.slice(prefix.length)
}
const outcome = async (w, promise) => {
  const result = await settle(promise)
  return Object.hasOwn(result, 'error') ? strip(w, result.error) : result.value
}
const ask = (w, options) => outcome(w, w.get(options))
const secretName = (value) => Object.keys(SECRET).find((name) => SECRET[name] === value) ?? 'unknown'

const TABLE = [
  // ------------------------------------------------------------------------- concurrency
  {
    id: 'C1', area: 'concurrency', behaviour: 'N concurrent callers share one exchange and all receive its token',
    run: async (w) => {
      const gate = deferred()
      w.onExchange = async (_call, n) => { await gate.promise; return fresh(n) }
      const waiters = Array.from({ length: 12 }, () => ask(w))
      await flush()
      const whileWaiting = w.exchanges.length
      gate.resolve()
      return { whileWaiting, tokens: [...new Set(await Promise.all(waiters))], exchanges: w.exchanges.length }
    },
    expect: { whileWaiting: 1, tokens: ['T1'], exchanges: 1 },
  },
  {
    id: 'C2', area: 'concurrency', behaviour: 'inside the lifetime a later caller causes no new exchange',
    run: async (w) => ({ first: await ask(w), second: await ask(w), exchanges: w.exchanges.length }),
    expect: { first: 'T1', second: 'T1', exchanges: 1 },
  },
  {
    id: 'C3', area: 'concurrency', behaviour: 'a failed exchange reaches every waiter, is not cached, is not retried; the next caller exchanges again',
    run: async (w) => {
      const gate = deferred()
      w.onExchange = async (_call, n) => {
        if (n === 1) { await gate.promise; throw new Error(`${MARK}-upstream`) }
        return fresh(n)
      }
      const waiters = [ask(w), ask(w), ask(w)]
      await flush()
      gate.resolve()
      const failed = await Promise.all(waiters)
      const afterFailure = w.exchanges.length
      return { failed, afterFailure, next: await ask(w), again: await ask(w), exchanges: w.exchanges.length }
    },
    expect: { failed: ['EXCHANGE_FAILED', 'EXCHANGE_FAILED', 'EXCHANGE_FAILED'], afterFailure: 1, next: 'T2', again: 'T2', exchanges: 2 },
  },
  {
    id: 'C4', area: 'concurrency', behaviour: 'a malformed exchange answer is refused and not cached',
    run: async (w) => {
      w.onExchange = async (_call, n) => (n === 1 ? { raw: null } : n === 2 ? { raw: 'T2' } : fresh(n))
      return { nothing: await ask(w), bareString: await ask(w), next: await ask(w), exchanges: w.exchanges.length }
    },
    expect: { nothing: 'INVALID_RESPONSE', bareString: 'INVALID_RESPONSE', next: 'T3', exchanges: 3 },
  },
  {
    id: 'C5', area: 'concurrency', limits: { maxWaitersPerFlight: 2 },
    behaviour: 'waiters over the per-exchange limit get a closed code; the admitted ones are untouched',
    run: async (w) => {
      const gate = deferred()
      w.onExchange = async (_call, n) => { await gate.promise; return fresh(n) }
      const admitted = [ask(w), ask(w)]
      const overflow = await ask(w)
      gate.resolve()
      return { overflow, admitted: await Promise.all(admitted), exchanges: w.exchanges.length }
    },
    expect: { overflow: 'WAITER_LIMIT', admitted: ['T1', 'T1'], exchanges: 1 },
  },
  {
    id: 'C6', area: 'concurrency', limits: { maxOutstandingFlights: 1 },
    behaviour: 'an exchange over the flight limit is refused with a closed code, not queued',
    run: async (w) => {
      const gate = deferred()
      w.onExchange = async (_call, n) => { await gate.promise; return fresh(n) }
      const first = ask(w, { slot: 'a' })
      await flush()
      const refused = await ask(w, { slot: 'b' })
      gate.resolve()
      return { refused, first: await first, later: await ask(w, { slot: 'b' }), exchanges: w.exchanges.length }
    },
    expect: { refused: 'FLIGHT_LIMIT', first: 'T1', later: 'T2', exchanges: 2 },
  },
  {
    id: 'C7', area: 'concurrency', limits: { maxBindings: 1 },
    behaviour: 'a binding over the limit is refused with a closed code; the binding in use keeps its token',
    run: async (w) => ({
      first: await ask(w, { slot: 'a' }), refused: await ask(w, { slot: 'b' }), kept: await ask(w, { slot: 'a' }), exchanges: w.exchanges.length,
    }),
    expect: { first: 'T1', refused: 'BINDING_LIMIT', kept: 'T1', exchanges: 1 },
  },
  {
    id: 'C8', area: 'concurrency', limits: 'defaults',
    behaviour: 'with no limits given the defaults are equal: 8 exchanges at once, 64 waiters per exchange, 64 bindings, a 10 s deadline, a 30 s margin',
    run: async (w) => {
      const gate = deferred()
      w.onExchange = async (_call, n) => { await gate.promise; return fresh(n) }
      // The only timers created in this window are the deadlines of the exchanges being started.
      const deadlines = []
      const realSetTimeout = globalThis.setTimeout
      globalThis.setTimeout = (callback, delay, ...rest) => { deadlines.push(delay); return realSetTimeout(callback, delay, ...rest) }
      let flying
      let ninthExchange
      try {
        flying = Array.from({ length: 8 }, (_, n) => ask(w, { slot: `s${n}` }))
        ninthExchange = await ask(w, { slot: 's8' })
      } finally { globalThis.setTimeout = realSetTimeout }
      const joined = Array.from({ length: 63 }, () => ask(w, { slot: 's0' }))
      const sixtyFifthWaiter = await ask(w, { slot: 's0' })
      gate.resolve()
      await Promise.all([...flying, ...joined])
      for (let n = 8; n < 64; n += 1) await ask(w, { slot: `s${n}` })
      const sixtyFifthBinding = await ask(w, { slot: 's64' })
      const before = w.exchanges.length
      w.now = 29999
      await ask(w, { slot: 's0' })
      const exchangedBeforeTheMargin = w.exchanges.length - before
      w.now = 30000
      await ask(w, { slot: 's0' })
      return { deadlines, ninthExchange, sixtyFifthWaiter, sixtyFifthBinding, exchangedBeforeTheMargin, exchangedAtTheMargin: w.exchanges.length - before }
    },
    expect: {
      deadlines: Array(8).fill(10000), ninthExchange: 'FLIGHT_LIMIT', sixtyFifthWaiter: 'WAITER_LIMIT', sixtyFifthBinding: 'BINDING_LIMIT',
      exchangedBeforeTheMargin: 0, exchangedAtTheMargin: 1,
    },
  },
  // ------------------------------------------------------------------------- cancellation
  {
    id: 'X1', area: 'cancellation', behaviour: 'one waiter cancelling (even the first) does not cancel the shared exchange',
    run: async (w) => {
      const gate = deferred()
      w.onExchange = async (_call, n) => { await gate.promise; return fresh(n) }
      const controller = new AbortController()
      const first = ask(w, { signal: controller.signal })
      const second = ask(w)
      await flush()
      controller.abort(new Error(`${MARK}-reason`))
      const cancelled = await first
      const exchangeAborted = w.exchanges[0].signal.aborted
      gate.resolve()
      return { cancelled, exchangeAborted, second: await second, exchanges: w.exchanges.length }
    },
    expect: { cancelled: 'CANCELLED', exchangeAborted: false, second: 'T1', exchanges: 1 },
  },
  {
    id: 'X2', area: 'cancellation', behaviour: 'a caller that is already aborted starts nothing',
    run: async (w) => {
      const controller = new AbortController()
      controller.abort()
      const result = await ask(w, { signal: controller.signal })
      await flush()
      return { result, exchanges: w.exchanges.length }
    },
    expect: { result: 'CANCELLED', exchanges: 0 },
  },
  {
    id: 'X3', area: 'cancellation', behaviour: 'a waiter that cancels before the exchange has started prevents it from starting',
    run: async (w) => {
      const controller = new AbortController()
      const only = ask(w, { signal: controller.signal })
      controller.abort()
      const result = await only
      await flush()
      return { result, exchanges: w.exchanges.length, next: await ask(w) }
    },
    expect: { result: 'CANCELLED', exchanges: 0, next: 'T1' },
  },
  {
    id: 'X4', area: 'cancellation',
    behaviour: 'when all waiters have cancelled, the exchange is aborted; a new caller gets a new exchange at once; the late answer is neither returned nor cached',
    run: async (w) => {
      const gate = deferred()
      w.onExchange = async (_call, n) => { if (n === 1) { await gate.promise; return { token: 'T-late', ttl: 60 } } return fresh(n) }
      const one = new AbortController()
      const two = new AbortController()
      const waiters = [ask(w, { signal: one.signal }), ask(w, { signal: two.signal })]
      await flush()
      one.abort()
      await waiters[0]
      const abortedAfterOne = w.exchanges[0].signal.aborted
      two.abort()
      const cancelled = await Promise.all(waiters)
      const abortedAfterAll = w.exchanges[0].signal.aborted
      const whileAbandonedStillRuns = await ask(w)
      gate.resolve()
      await flush()
      return { cancelled, abortedAfterOne, abortedAfterAll, whileAbandonedStillRuns, afterLateAnswer: await ask(w), exchanges: w.exchanges.length }
    },
    expect: {
      cancelled: ['CANCELLED', 'CANCELLED'], abortedAfterOne: false, abortedAfterAll: true,
      whileAbandonedStillRuns: 'T2', afterLateAnswer: 'T2', exchanges: 2,
    },
  },
  {
    id: 'X5', area: 'cancellation', limits: { maxOutstandingFlights: 1 },
    behaviour: 'an abandoned exchange that ignores the abort stays charged against the flight limit until it really ends',
    run: async (w) => {
      const gate = deferred()
      w.onExchange = async (_call, n) => { if (n === 1) await gate.promise; return fresh(n) }
      const controller = new AbortController()
      const only = ask(w, { signal: controller.signal })
      await flush()
      controller.abort()
      const cancelled = await only
      const whileHanging = await ask(w)
      gate.resolve()
      await flush()
      return { cancelled, whileHanging, afterItEnded: await ask(w), exchanges: w.exchanges.length }
    },
    expect: { cancelled: 'CANCELLED', whileHanging: 'FLIGHT_LIMIT', afterItEnded: 'T2', exchanges: 2 },
  },
  {
    id: 'X6', area: 'cancellation', limits: { refreshTimeoutMs: 20, maxOutstandingFlights: 1 },
    behaviour: 'the deadline releases the waiters, aborts the exchange, and keeps it charged until it really ends',
    run: async (w) => {
      const gate = deferred()
      w.onExchange = async (_call, n) => { if (n === 1) await gate.promise; return fresh(n) }
      const waiters = await Promise.all([ask(w), ask(w)])
      const exchangeAborted = w.exchanges[0].signal.aborted
      const whileHanging = await ask(w)
      gate.resolve()
      await flush()
      return { waiters, exchangeAborted, whileHanging, afterItEnded: await ask(w), exchanges: w.exchanges.length }
    },
    expect: { waiters: ['TIMEOUT', 'TIMEOUT'], exchangeAborted: true, whileHanging: 'FLIGHT_LIMIT', afterItEnded: 'T2', exchanges: 2 },
  },
  {
    id: 'X7', area: 'cancellation',
    behaviour: 'errors are closed: message equals the code, no cause, and neither the abort reason nor the upstream error is carried',
    run: async (w) => {
      const facts = (error) => ({
        code: strip(w, error), messageIsCode: error.message === error.code, cause: error.cause === undefined ? 'none' : 'present',
        ownKeys: Object.keys(error).sort(),
        mentionsPrivate: [JSON.stringify(error), util.inspect(error, { showHidden: true, depth: null }), String(error.stack)].join('\n').includes(MARK),
      })
      const gate = deferred()
      w.onExchange = async (_call, n) => { if (n === 1) await gate.promise; throw new Error(`${MARK}-upstream`) }
      const controller = new AbortController()
      const pending = settle(w.get({ signal: controller.signal }))
      await flush()
      controller.abort(new Error(`${MARK}-reason`))
      const cancelled = facts((await pending).error)
      gate.resolve()
      await flush()
      return { cancelled, failed: facts((await settle(w.get())).error) }
    },
    expect: {
      cancelled: { code: 'CANCELLED', messageIsCode: true, cause: 'none', ownKeys: ['code', 'name'], mentionsPrivate: false },
      failed: { code: 'EXCHANGE_FAILED', messageIsCode: true, cause: 'none', ownKeys: ['code', 'name'], mentionsPrivate: false },
    },
  },
]

TABLE.push(
  // ------------------------------------------------------------------------- renewal before expiry
  {
    id: 'R1', area: 'renewal before expiry', limits: { safetySkewMs: 100 },
    behaviour: 'the lifetime counts from the start of the exchange; the token is served until start + ttl - margin and exchanged again from that instant',
    run: async (w) => {
      w.onExchange = async (_call, n) => { if (n === 1) w.now += 300; return fresh(n, 1) }
      const first = await ask(w)
      w.now = 899
      const justInside = await ask(w)
      const exchangesInside = w.exchanges.length
      w.now = 900
      return { first, justInside, exchangesInside, atTheMargin: await ask(w), exchanges: w.exchanges.length }
    },
    expect: { first: 'T1', justInside: 'T1', exchangesInside: 1, atTheMargin: 'T2', exchanges: 2 },
  },
  {
    id: 'R2', area: 'renewal before expiry', limits: { safetySkewMs: 100 },
    behaviour: 'a token already inside the margin when it arrives is refused and not cached; no minimum lifetime is invented',
    run: async (w) => {
      w.onExchange = async (_call, n) => { if (n === 1) w.now += 900; return fresh(n, 1) }
      return { slow: await ask(w), next: await ask(w), exchanges: w.exchanges.length }
    },
    expect: { slow: 'EXPIRED', next: 'T2', exchanges: 2 },
  },
  {
    id: 'R3', area: 'renewal before expiry',
    behaviour: 'at hand-over each waiter is checked against the clock again: one can be served while the next is refused, never the reverse',
    run: async (_w, make) => {
      // The clock jumps past the expiry at its k-th reading. Whichever k that is for an
      // implementation, the only possible outcomes for two waiters are: both served (the jump
      // came before the exchange started, or after both hand-overs), both refused, or the
      // first served and the second refused.
      const patterns = new Set()
      for (let k = 1; k <= 16; k += 1) {
        const each = make()
        let reads = 0
        each.clock = () => { reads += 1; return reads >= k ? 5000 : 0 }
        each.onExchange = async (_call, n) => fresh(n, 1)
        patterns.add((await Promise.all([ask(each), ask(each)])).join('+'))
      }
      return { patterns: [...patterns].sort() }
    },
    expect: { patterns: ['EXPIRED+EXPIRED', 'T1+EXPIRED', 'T1+T1'] },
  },
  {
    id: 'R4', area: 'renewal before expiry',
    behaviour: 'a clock that goes backwards or is not a number is refused, and the token whose expiry can no longer be judged is dropped',
    run: async (w) => {
      w.now = 10
      const first = await ask(w)
      w.now = 9
      const backwards = await ask(w)
      w.now = NaN
      const notANumber = await ask(w)
      w.now = 11
      return { first, backwards, notANumber, recovered: await ask(w), exchanges: w.exchanges.length }
    },
    expect: { first: 'T1', backwards: 'CLOCK_INVALID', notANumber: 'CLOCK_INVALID', recovered: 'T2', exchanges: 2 },
  },
  // ------------------------------------------------------------------------- credential change
  {
    id: 'K1', area: 'credential change',
    behaviour: 'after the credential is replaced, the token obtained with the old one is never returned; the next exchange uses the new secret',
    run: async (w) => {
      const before = await ask(w)
      w.rotate(SECRET.v2)
      const after = await ask(w)
      return { before, after, again: await ask(w), exchanges: w.exchanges.length, secrets: w.exchanges.map((call) => secretName(call.secret)) }
    },
    expect: { before: 'T1', after: 'T2', again: 'T2', exchanges: 2, secrets: ['v1', 'v2'] },
  },
  {
    id: 'K2', area: 'credential change',
    behaviour: 'replaced while an exchange is in flight: the old waiter is refused, the old exchange aborted, and its late answer is neither given to the new credential nor cached',
    run: async (w) => {
      const gate = deferred()
      w.onExchange = async (call, n) => {
        if (call.secret === SECRET.v1) { await gate.promise; return { token: 'T-old-late', ttl: 60 } }
        return fresh(n)
      }
      const old = settle(w.get())
      await flush()
      w.rotate(SECRET.v2)
      const next = await ask(w)
      const oldOutcome = await old
      const oldExchangeAborted = w.exchanges[0].signal.aborted
      gate.resolve()
      await flush()
      return {
        oldWaiterRefused: Object.hasOwn(oldOutcome, 'error'), oldExchangeAborted, next, afterLateAnswer: await ask(w),
        exchanges: w.exchanges.length, secrets: w.exchanges.map((call) => secretName(call.secret)),
      }
    },
    expect: { oldWaiterRefused: true, oldExchangeAborted: true, next: 'T2', afterLateAnswer: 'T2', exchanges: 2, secrets: ['v1', 'v2'] },
  },
  {
    id: 'K3', area: 'credential change', limits: { maxOutstandingFlights: 1 },
    behaviour: 'the superseded exchange stays charged against the flight limit until it really ends',
    run: async (w) => {
      const gate = deferred()
      w.onExchange = async (_call, n) => { if (n === 1) await gate.promise; return fresh(n) }
      const old = settle(w.get())
      await flush()
      w.rotate(SECRET.v2)
      const whileHanging = await ask(w)
      await old
      gate.resolve()
      await flush()
      return { whileHanging, afterItEnded: await ask(w), exchanges: w.exchanges.length }
    },
    expect: { whileHanging: 'FLIGHT_LIMIT', afterItEnded: 'T2', exchanges: 2 },
  },
  // ------------------------------------------------------------------------- intentional differences
  {
    id: 'D1', area: 'credential change',
    behaviour: 'when, and with which code, the waiter of a superseded exchange is refused',
    run: async (w) => {
      const gate = deferred()
      w.onExchange = async (_call, n) => { if (n === 1) await gate.promise; return fresh(n) }
      let settled = false
      const old = settle(w.get()).then((result) => { settled = true; return result })
      await flush()
      w.rotate(SECRET.v2)
      await flush()
      const refusedBeforeAnyNewCaller = settled
      await ask(w)
      const code = strip(w, (await old).error)
      gate.resolve()
      await flush()
      return { refusedBeforeAnyNewCaller, code }
    },
    yida: { refusedBeforeAnyNewCaller: true, code: 'GENERATION_MISMATCH' },
    app: { refusedBeforeAnyNewCaller: false, code: 'CREDENTIAL_CHANGED' },
    why: 'The kernel interface (design 2.4) has no activate step and no generation: the cache "invalidates itself by credential '
      + 'fingerprint". The only moment it can learn of a change is the first caller that presents other material, so that is when '
      + 'the old exchange is fenced, and the code names what was observed. The safety property is the same (rows K1-K3).',
  },
  {
    id: 'D2', area: 'credential change',
    behaviour: 'the stored secret changes with no lifecycle call (same identity, other material)',
    run: async (w) => {
      const first = await ask(w)
      w.drift(SECRET.v2)
      return { first, second: await ask(w), exchanges: w.exchanges.length }
    },
    yida: { first: 'T1', second: 'CREDENTIAL_CHANGED', exchanges: 1 },
    app: { first: 'T1', second: 'T2', exchanges: 2 },
    why: 'The reference binds a token to an explicit durable generation and treats silent drift as a fault. The kernel is told to '
      + 'follow the material: a secret edited on the system record must take effect on the next call without a separate step.',
  },
  {
    id: 'D3', area: 'credential change',
    behaviour: 'a caller still holding the previous credential after the replacement',
    run: async (w) => {
      await ask(w)
      w.rotate(SECRET.v2)
      await ask(w)
      const stale = await ask(w, { as: 'previous' })
      return { stale, exchanges: w.exchanges.length, lastSecret: secretName(w.exchanges.at(-1).secret) }
    },
    yida: { stale: 'GENERATION_MISMATCH', exchanges: 2, lastSecret: 'v2' },
    app: { stale: 'T3', exchanges: 3, lastSecret: 'v1' },
    why: 'Fingerprints carry no order, so the kernel cannot tell "older" from "newer": the material presented last wins, and a '
      + 'stale caller displaces the current token (each still only ever gets a token exchanged with its own material). Wiring '
      + '(C6) must therefore present one material per system, read from the stored record, not caller-held copies.',
  },
  {
    id: 'D4', area: 'concurrency',
    behaviour: 'what a cache hit costs: dependency calls made for the second of two calls inside the lifetime',
    run: async (w) => {
      await ask(w)
      const before = w.loads + w.exchanges.length
      await ask(w)
      return { dependencyCallsOnHit: w.loads + w.exchanges.length - before }
    },
    yida: { dependencyCallsOnHit: 1 },
    app: { dependencyCallsOnHit: 0 },
    why: 'The reference re-reads the credential through its loader on every call. The kernel has no loader: the caller hands the '
      + 'material in with each call and the fingerprint comparison takes the place of the re-read.',
  },
  {
    id: 'D5', area: 'concurrency',
    behaviour: 'a binding nobody announced beforehand',
    run: async (w) => ({ result: await ask(w, { slot: 'unannounced', setup: false }) }),
    yida: { result: 'NOT_ACTIVE' },
    app: { result: 'T1' },
    why: 'No activate/revoke/dispose in the kernel: who may ask, and for which system, is decided by the caller that wires it (C6). '
      + 'A binding exists from the first request for it.',
  },
  {
    id: 'D6', area: 'concurrency', limits: { maxBindings: 1 },
    behaviour: 'the binding limit when the only existing binding holds nothing usable any more (its token expired)',
    run: async (w) => {
      w.onExchange = async (_call, n) => fresh(n, 1)
      const first = await ask(w, { slot: 'a' })
      w.now = 1000
      return { first, other: await ask(w, { slot: 'b' }) }
    },
    yida: { first: 'T1', other: 'BINDING_LIMIT' },
    app: { first: 'T1', other: 'T2' },
    why: 'The reference frees a slot only through dispose. Without revoke/dispose the kernel would otherwise refuse forever once '
      + 'enough systems had been seen, so at the limit it reclaims bindings with no exchange in flight and no unexpired token. '
      + 'A binding in use is never evicted (row C7).',
  },
  {
    id: 'D7', area: 'renewal before expiry',
    behaviour: 'a declared lifetime longer than one day',
    run: async (w) => {
      w.onExchange = async (_call, n) => fresh(n, 30 * 86400)
      const first = await ask(w)
      w.now = 86400 * 1000 - 1
      const beforeOneDay = await ask(w)
      w.now = 86400 * 1000
      return { first, beforeOneDay, atOneDay: await ask(w) }
    },
    yida: { first: 'INVALID_RESPONSE', beforeOneDay: 'INVALID_RESPONSE', atOneDay: 'INVALID_RESPONSE' },
    app: { first: 'T1', beforeOneDay: 'T1', atOneDay: 'T2' },
    why: 'The reference knows its one provider never issues more than a day. A generic kernel will meet providers that issue '
      + 'weeks; holding such a token for one day at most is safe, refusing it would make those systems unusable.',
  },
  {
    id: 'D8', area: 'concurrency',
    behaviour: 'a token text containing a character outside visible ASCII',
    run: async (w) => {
      w.onExchange = async () => ({ token: 'T\u00e91', ttl: 60 })
      return { result: await ask(w) }
    },
    yida: { result: 'T\u00e91' },
    app: { result: 'INVALID_RESPONSE' },
    why: 'The kernel\'s token is destined for an HTTP header value built by generic code, so only visible ASCII is accepted.',
  },
  {
    id: 'D9', area: 'concurrency',
    behaviour: 'what the caller receives, and whether serialising it shows the token',
    run: async (w) => {
      const value = await w.getRaw()
      return {
        type: typeof value,
        jsonShowsToken: JSON.stringify(value).includes('T1'),
        inspectShowsToken: util.inspect(value, { showHidden: true, getters: true, depth: null }).includes('T1'),
      }
    },
    yida: { type: 'string', jsonShowsToken: true, inspectShowsToken: true },
    app: { type: 'object', jsonShowsToken: false, inspectShowsToken: false },
    why: 'The task requires that JSON and util.inspect output never show a token. The kernel resolves a frozen holder with the '
      + 'expiry as data and the text behind reveal(); it is also the handle that invalidate() compares.',
  },
  {
    id: 'D10', area: 'concurrency',
    behaviour: 'the code a waiter sees when the exchange fails with one of the executor\'s own closed codes',
    run: async (w) => {
      w.onExchange = async () => { throw new AppTokenError('APP_TOKEN_EXCHANGE_NO_TOKEN') }
      return { result: await ask(w) }
    },
    yida: { result: 'EXCHANGE_FAILED' },
    app: { result: 'EXCHANGE_NO_TOKEN' },
    why: 'C5 requires "no token", "bad expiry", "too large" and "redirected" to surface each with its own closed code. Only codes '
      + 'of this module family pass (recreated, never forwarded); anything else is EXCHANGE_FAILED exactly as in the reference.',
  },
  {
    id: 'D11', area: 'cancellation', limits: { refreshTimeoutMs: 20 },
    behaviour: 'whether two waiters released together are handed the very same error object',
    run: async (w) => {
      const gate = deferred()
      w.onExchange = async (_call, n) => { await gate.promise; return fresh(n) }
      const [a, b] = await Promise.all([settle(w.get()), settle(w.get())])
      gate.resolve()
      await flush()
      return { codes: [strip(w, a.error), strip(w, b.error)], sameObject: a.error === b.error }
    },
    yida: { codes: ['TIMEOUT', 'TIMEOUT'], sameObject: true },
    app: { codes: ['TIMEOUT', 'TIMEOUT'], sameObject: false },
    why: 'An Error is mutable (stack, added properties). Unrelated callers should not share one.',
  },
  {
    id: 'D12', area: 'concurrency',
    behaviour: 'the surface',
    run: async (w) => ({ api: w.api }),
    yida: { api: ['activate', 'dispose', 'disposeAndDrain', 'getAccessToken', 'revoke'] },
    app: { api: ['getToken', 'invalidate'] },
    why: 'Lifecycle is the caller\'s in the kernel. invalidate(binding, token) is the one addition: design 2.4 has a read that gets '
      + '401 drop the cached token, and comparing the holder means a slow reader cannot drop a newer token.',
  },
)

const REQUIRED_AREAS = ['concurrency', 'cancellation', 'renewal before expiry', 'credential change']
const make = (kind, row) => () => world(kind, row.limits)

for (const row of TABLE) {
  const same = Object.hasOwn(row, 'expect')
  test(`${row.id} [${row.area}] ${same ? 'same' : 'DIFFERENT'}: ${row.behaviour}`, async () => {
    const yida = await row.run(make('yida', row)(), make('yida', row))
    const app = await row.run(make('app', row)(), make('app', row))
    if (same) {
      assert.deepEqual(yida, row.expect, 'reference (yida-token-client)')
      assert.deepEqual(app, row.expect, 'kernel (app-token-cache)')
    } else {
      assert.deepEqual(yida, row.yida, 'reference (yida-token-client)')
      assert.deepEqual(app, row.app, 'kernel (app-token-cache)')
      assert.notDeepEqual(row.yida, row.app, 'a difference row must really differ')
      assert.ok(typeof row.why === 'string' && row.why.length > 40, 'a difference row must say why')
    }
  })
}

test('the table covers the four required areas with rows that are the same on both, and every difference carries a reason', (t) => {
  assert.equal(new Set(TABLE.map((row) => row.id)).size, TABLE.length)
  for (const area of REQUIRED_AREAS) {
    const same = TABLE.filter((row) => row.area === area && Object.hasOwn(row, 'expect'))
    assert.ok(same.length >= 3, `${area}: ${same.length} parity rows`)
  }
  for (const row of TABLE) {
    assert.ok(REQUIRED_AREAS.includes(row.area), row.id)
    assert.equal(Object.hasOwn(row, 'expect'), !Object.hasOwn(row, 'why'), row.id)
    assert.equal(Object.hasOwn(row, 'expect'), !(Object.hasOwn(row, 'yida') && Object.hasOwn(row, 'app')), row.id)
    t.diagnostic(`${row.id} | ${row.area} | ${Object.hasOwn(row, 'expect') ? 'same' : 'DIFFERENT'} | ${row.behaviour}`)
  }
})
