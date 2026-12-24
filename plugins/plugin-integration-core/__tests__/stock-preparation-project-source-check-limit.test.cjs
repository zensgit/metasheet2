'use strict'

// THE FIRST PULL'S SOURCE CHECK HAS ITS OWN TIME LIMIT (stock-preparation-table-actions.cjs
// `PROJECT_SOURCE_CHECK_BUDGET_MS` / `openProjectSourceCheckLimit` / `checkStockPreparationProjectSource`).
//
// The check runs inside the request that creates a project's sheet, behind a proxy that gives up after
// 60 s. Before this limit a large project (or a slow PLM) outlasted the proxy: 504 in the browser,
// nothing created, every retry from zero. What is pinned here:
//
//   L-01 a read that NEVER answers cannot outlast the limit (the expander only tests its clock between
//        reads): the project not reached => `slow`; nothing is read after the limit; the read left at
//        the source settles later without an unhandled rejection; no timer is left behind.
//   L-02 the project matched but no part read inside the limit => `slow`.
//   L-03 the project matched AND a material row read, then the limit => `ready`. Also when the limit falls
//        while the order lines' parts are still being read: no row exists yet, but a part was read.
//   L-04 an active BOM without component rows already seen, then the limit => `incomplete`.
//   L-05 any other read fault stays `failed`, limit or no limit.
//   L-06 the action's own, shorter `maxElapsedMs` keeps `failed` — unless a row was read (`ready`).
//   L-07 the same verdicts when no read hangs and only the clock runs out between reads.
//   L-08 a budget already spent before the first read sends nothing to the source => `slow`.
//   L-09 a project read to the end inside the limit gets the verdicts it always got.
//   L-10 an ARMED B2a registration is not given the limit: its batch is read whole, its one-time claim
//        is spent by that read, and the action's own limit still refuses with the fixed B2a code.
//   R-01 the route: `slow` => 503 STOCK_PREPARATION_PLM_PROJECT_CHECK_SLOW, values-free, no sheet, no
//        registry row, no audit row — and the time the gate spent before the read counts (a gate that
//        used the whole limit sends nothing to PLM); the retry creates the sheet.
//   R-02 the route: `ready` at the limit => 201, and the trial that follows reads the whole BOM in the
//        background lane (202 at once, the plan from the job).
//
// No test sleeps, and none depends on how fast this machine is: a suite-held timer fires the limit once
// the walk has gone as far as the fake source lets it (`limitTimer`, the check's test seam), or
// `Date.now` is stepped forward. L-01 alone also runs the REAL timer, with the gate's start back-dated
// so that 50 ms of the limit are left. Synthetic values only.

const assert = require('node:assert/strict')
const path = require('node:path')

const LIB = path.join(__dirname, '..', 'lib')
const {
  PLM_STOCK_PREPARATION_ACTION_ID,
  PROJECT_SOURCE_CHECK_BUDGET_MS,
  checkStockPreparationProjectSource,
} = require(path.join(LIB, 'stock-preparation-table-actions.cjs'))
const {
  B2A_PURPOSE_STOCK_PREPARATION_TABLE_ACTION,
  B2aReadAuthorizationError,
  createB2aOperationClaim,
  createB2aRegistry,
  readPlanSourceObjects,
} = require(path.join(LIB, 'b2a-trial-registry.cjs'))
const { PLM_STOCK_PREPARATION_BOM_READ_PLAN } = require(path.join(LIB, 'stock-preparation-bom-expansion.cjs'))
const dryRunJobs = require(path.join(LIB, 'stock-preparation-dry-run-jobs.cjs'))
const { STOCK_PREP_OPERATE, STOCK_PREP_PULL, STOCK_PREP_READ } = require(path.join(LIB, 'stock-preparation-workbench-access.cjs'))
const { consumableMap } = require('./support/consumable-storage.cjs')
const { mountProjectSheetRoutes, call } = require('./support/stock-preparation-project-sheet-harness.cjs')

const TENANT = 'tenant-check-limit'
const PROJECT = 'PRJ-CHECK-LIMIT'
const SOURCE_SYSTEM_ID = 'plm_sql_source_synthetic'
const SOURCE_KIND = 'data-source:sql-readonly'
const PULLER = Object.freeze({ id: 'u_limit_pull', tenantId: TENANT, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL] })
const CREATE_PATH = '/api/integration/stock-preparation/projects/:projectNo/target'
const JOBS_PATH = '/api/integration/table-actions/:actionId/dry-run-jobs'
// What is left of the limit once the gate's start is back-dated (the real-timer leg of L-01).
const LEFT_MS = 50
const PATH = 'DN_PDM_PathExAttrInfo'
const ORDER_DETAIL = 'DN_PDM_OrderDetailInfo'
const PART = 'DN_PDM_PartLibraryInfo'
const BOM_HEAD = 'DN_PDM_BomHeadInfo'
const BOM_DETAILS = 'DN_PDM_BomDetailsInfo'

assert.equal(PROJECT_SOURCE_CHECK_BUDGET_MS, 20000, 'the limit is 20 s: well under the proxy\'s 60 s with provisioning still to come')

function action(overrides = {}) {
  return {
    actionId: PLM_STOCK_PREPARATION_ACTION_ID,
    source: { externalSystemId: SOURCE_SYSTEM_ID, kind: SOURCE_KIND },
    target: { sheetId: 'sheet_env_synthetic', objectId: 'plm_stock_preparation_sandbox_synthetic_env', fieldIdMap: {} },
    ...overrides,
  }
}

/** One order with two lines (PART-A, PART-B), no BOM under either. */
function sourceData() {
  return {
    [PATH]: [{ FileCode: PROJECT, Parent_OBJ_ID: 'PATH-SYN' }],
    DN_PDM_PathInfo: [{ OBJ_ID: 'PATH-SYN' }],
    DN_PDM_OrderHeadInfo: [{ OBJ_ID: 'ORDER-SYN', path_id: 'PATH-SYN' }],
    [ORDER_DETAIL]: [
      { order_id: 'ORDER-SYN', part_id: 'PART-A', quantity: '2' },
      { order_id: 'ORDER-SYN', part_id: 'PART-B', quantity: '1' },
    ],
    [PART]: [
      { OBJ_ID: 'PART-A', IdentityNo: 'SYN-0001', IdentityName: 'Synthetic part A', Material: 'Synthetic', SysVer: 'V1' },
      { OBJ_ID: 'PART-B', IdentityNo: 'SYN-0002', IdentityName: 'Synthetic part B', Material: 'Synthetic', SysVer: 'V1' },
    ],
    [BOM_HEAD]: [],
    [BOM_DETAILS]: [],
  }
}

/**
 * A recording fake source. `intercept(input)` may return a page, a promise (a read that hangs is a
 * promise the test settles later, or never) or `undefined` for the data's own answer.
 */
function makeSource({ data = sourceData(), intercept = () => undefined } = {}) {
  const calls = []
  const answer = (input) => {
    const rows = Array.isArray(data[input.object]) ? data[input.object] : []
    const found = rows.filter((row) => Object.entries(input.filters || {}).every(([field, expected]) => row[field] === expected))
    return { records: found.map((row) => ({ ...row })), nextCursor: null, done: true }
  }
  return {
    calls,
    answer,
    adapter: {
      async getSchema(input = {}) {
        return { object: input.object, fields: [{ name: 'OBJ_ID', type: 'nvarchar', nullable: false }] }
      },
      read(input = {}) {
        calls.push({ object: input.object, filters: { ...(input.filters || {}) } })
        const injected = intercept(input)
        return injected === undefined ? Promise.resolve(answer(input)) : Promise.resolve(injected)
      },
    },
  }
}

const turn = () => new Promise((resolve) => setImmediate(resolve))

/** A read the source never answers, until the test says so. */
function hung() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** The limit's timer, held by the suite: `fire()` is the limit running out. */
function heldTimer() {
  const held = {
    ms: null,
    cancelled: false,
    fire: null,
    limitTimer(fire, ms) {
      held.ms = ms
      held.fire = fire
      return () => { held.cancelled = true }
    },
  }
  return held
}

/**
 * Run the check against a source with a read that hangs, let the walk go as far as it can (every
 * prompt answer of the fake is a microtask, so two turns of the loop drain them all), then let the
 * limit run out.
 */
async function checkUntilLimit(source, extra = {}) {
  const timer = heldTimer()
  const pending = check(source, { limitTimer: timer.limitTimer, ...extra })
  await turn()
  await turn()
  assert.equal(typeof timer.fire, 'function', 'the check armed its limit')
  assert.equal(timer.cancelled, false, 'and is still reading when the limit runs out')
  timer.fire()
  const verdict = await pending
  assert.equal(timer.cancelled, true, 'the limit\'s timer is released with the check')
  return { verdict, limitMs: timer.ms }
}

const check = (source, extra = {}) => checkStockPreparationProjectSource({
  action: action(), parameters: { projectNo: PROJECT }, tenantId: TENANT, sourceAdapter: source.adapter,
  b2aTrialRegistry: null, ...extra,
})
const activeTimers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length

const unhandled = []
process.on('unhandledRejection', (reason) => { unhandled.push(reason) })
async function assertNothingUnhandled(label) {
  await turn()
  await turn()
  assert.deepEqual(unhandled, [], `${label}: no unhandled rejection`)
}

/** `Date.now` with a forward offset the test steps; restored on the way out. */
async function withSteppedClock(run) {
  const real = Date.now
  let offset = 0
  Date.now = () => real() + offset
  try {
    return await run({ advance(ms) { offset += ms } })
  } finally {
    Date.now = real
  }
}

const tests = []
const test = (name, fn) => tests.push([name, fn])

test('L-01 a read that never answers cannot outlast the limit: `slow`, nothing read afterwards, the abandoned read settles harmlessly', async () => {
  const first = hung()
  const source = makeSource({ intercept: (input) => (input.object === PATH ? first.promise : undefined) })
  const { verdict, limitMs } = await checkUntilLimit(source)
  assert.equal(verdict, 'slow')
  assert.ok(limitMs > PROJECT_SOURCE_CHECK_BUDGET_MS - 5000 && limitMs <= PROJECT_SOURCE_CHECK_BUDGET_MS, `the whole budget was armed (${limitMs} ms)`)
  assert.deepEqual(source.calls.map((entry) => entry.object), [PATH], 'one read reached the source, none after the limit')
  // The driver gives up on the abandoned read much later.
  first.reject(new Error('synthetic-private-driver-detail'))
  await assertNothingUnhandled('L-01')
  assert.equal(source.calls.length, 1, 'still nothing read')

  // The same with the REAL timer, 50 ms of the limit left: answered at the limit, and no timer stays behind.
  const again = hung()
  const real = makeSource({ intercept: (input) => (input.object === PATH ? again.promise : undefined) })
  const timersBefore = activeTimers()
  const started = Date.now()
  assert.equal(await check(real, { startedAtMs: Date.now() - (PROJECT_SOURCE_CHECK_BUDGET_MS - LEFT_MS) }), 'slow')
  const took = Date.now() - started
  assert.ok(took < 5000, `answered at the limit, not when the source did (took ${took} ms)`)
  assert.ok(real.calls.length <= 1)
  assert.equal(activeTimers(), timersBefore, 'the limit\'s timer is gone')
  again.resolve({ records: [], nextCursor: null, done: true })
  await assertNothingUnhandled('L-01 real timer')
})

test('L-02 the project matched but no material row inside the limit: `slow`', async () => {
  const part = hung()
  const source = makeSource({ intercept: (input) => (input.object === PART ? part.promise : undefined) })
  assert.equal((await checkUntilLimit(source)).verdict, 'slow')
  assert.ok(source.calls.some((entry) => entry.object === ORDER_DETAIL), 'the project was matched and its order read')
  assert.ok(source.calls.some((entry) => entry.object === PART), 'the read that hung was reached')
  assert.ok(!source.calls.some((entry) => entry.object === BOM_HEAD), 'no row was produced, so no BOM was asked for')
  part.resolve(source.answer({ object: PART, filters: { OBJ_ID: 'PART-A' } }))
  await assertNothingUnhandled('L-02')
})

test('L-03 the project matched and a material row read, then the limit: `ready`', async () => {
  const head = hung()
  const source = makeSource({ intercept: (input) => (input.object === BOM_HEAD ? head.promise : undefined) })
  assert.equal((await checkUntilLimit(source)).verdict, 'ready')
  assert.ok(source.calls.some((entry) => entry.object === BOM_HEAD), 'the read that hung was reached')
  const reads = source.calls.length
  head.resolve({ records: [], nextCursor: null, done: true })
  await assertNothingUnhandled('L-03')
  assert.equal(source.calls.length, reads, 'the late answer starts no further read')

  // The parts of ALL order lines are read before the first row is made: PART-A answered, PART-B never does.
  const part = hung()
  const lines = makeSource({ intercept: (input) => (input.object === PART && input.filters.OBJ_ID === 'PART-B' ? part.promise : undefined) })
  assert.equal((await checkUntilLimit(lines)).verdict, 'ready')
  assert.ok(!lines.calls.some((entry) => entry.object === BOM_HEAD), 'no row was made yet')
  // An order line whose part PLM does not have is not material.
  const absent = hung()
  const unknown = makeSource({
    intercept: (input) => (input.object !== PART ? undefined : input.filters.OBJ_ID === 'PART-A' ? { records: [], nextCursor: null, done: true } : absent.promise),
  })
  assert.equal((await checkUntilLimit(unknown)).verdict, 'slow')
  // Nor is another part's record, from a source that says it did not filter.
  const other = hung()
  const unfiltered = makeSource({
    intercept: (input) => (input.object !== PART ? undefined : input.filters.OBJ_ID === 'PART-A'
      ? { records: [{ OBJ_ID: 'PART-Z', IdentityNo: 'SYN-0099', SysVer: 'V1' }], nextCursor: null, done: true, metadata: { filtersApplied: false } }
      : other.promise),
  })
  assert.equal((await checkUntilLimit(unfiltered)).verdict, 'slow')
  other.resolve({ records: [], nextCursor: null, done: true })
  // The plan is read as the expander reads it (it trims the configured object).
  const spaced = hung()
  const trimmed = makeSource({ intercept: (input) => (input.object === PART && input.filters.OBJ_ID === 'PART-B' ? spaced.promise : undefined) })
  const plan = JSON.parse(JSON.stringify(PLM_STOCK_PREPARATION_BOM_READ_PLAN))
  plan.part.object = ` ${plan.part.object} `
  plan.sourceKind = SOURCE_KIND
  assert.equal((await checkUntilLimit(trimmed, {
    action: action({ source: { externalSystemId: SOURCE_SYSTEM_ID, kind: SOURCE_KIND, readPlan: plan } }),
  })).verdict, 'ready')
  spaced.resolve({ records: [], nextCursor: null, done: true })
  part.reject(new Error('synthetic-private-driver-detail'))
  absent.resolve({ records: [], nextCursor: null, done: true })
  await assertNothingUnhandled('L-03 order lines')
})

test('L-04 an active BOM without component rows already seen, then the limit: `incomplete`', async () => {
  const head = hung()
  const source = makeSource({
    intercept(input) {
      if (input.object !== BOM_HEAD) return undefined
      // PART-A: an active BOM whose component list is empty. PART-B: the read that never answers.
      if (input.filters.part_id === 'PART-A') return { records: [{ part_id: 'PART-A', bom_id: 'BOM-SYN', SysVer: 'V1', bom_able: true }], done: true }
      return head.promise
    },
  })
  assert.equal((await checkUntilLimit(source)).verdict, 'incomplete')
  assert.ok(source.calls.some((entry) => entry.object === BOM_DETAILS), 'the empty component list was read')
  head.reject(new Error('synthetic-private-driver-detail'))
  await assertNothingUnhandled('L-04')
})

test('L-05 any other read fault stays `failed`, whatever is left of the limit', async () => {
  for (const startedAtMs of [undefined, Date.now() - (PROJECT_SOURCE_CHECK_BUDGET_MS - 5000)]) {
    const failing = makeSource({
      intercept(input) {
        if (input.object === BOM_HEAD) throw new Error('synthetic-private-driver-detail')
        return undefined
      },
    })
    assert.equal(await check(failing, { startedAtMs }), 'failed', 'a failed read after a row was found')
    const broken = makeSource({
      intercept(input) {
        if (input.object === BOM_HEAD) return { records: [{ part_id: input.filters.part_id, bom_id: 'BOM-SYN', SysVer: 'V1', bom_able: true }], done: true }
        if (input.object === BOM_DETAILS) return { records: [], done: false, nextCursor: null }
        return undefined
      },
    })
    assert.equal(await check(broken, { startedAtMs }), 'failed', 'a component list that broke off')
    const foreign = makeSource({ intercept: (input) => (input.object === PATH ? { records: [{ FileCode: `${PROJECT}-OTHER`, Parent_OBJ_ID: 'PATH-SYN' }], done: true } : undefined) })
    assert.equal(await check(foreign, { startedAtMs }), 'failed', 'a source that answered another project')
  }
  await assertNothingUnhandled('L-05')
})

test('L-06 the action\'s own shorter maxElapsedMs keeps `failed` — unless the project and a row were found', async () => {
  const own = { action: action({ maxElapsedMs: 3000 }) }
  const part = hung()
  const noRow = await checkUntilLimit(makeSource({ intercept: (input) => (input.object === PART ? part.promise : undefined) }), own)
  assert.equal(noRow.limitMs, 3000, 'the limit armed is the action\'s own')
  assert.equal(noRow.verdict, 'failed', 'and it keeps its old meaning — but a hung read no longer outlasts it')
  const first = hung()
  assert.equal((await checkUntilLimit(makeSource({ intercept: (input) => (input.object === PATH ? first.promise : undefined) }), own)).verdict, 'failed')
  const head = hung()
  assert.equal((await checkUntilLimit(makeSource({ intercept: (input) => (input.object === BOM_HEAD ? head.promise : undefined) }), own)).verdict, 'ready')
  // The action's limit longer than the check's: the check's own limit is the one armed, and says so.
  const later = hung()
  const longer = await checkUntilLimit(makeSource({ intercept: (input) => (input.object === PART ? later.promise : undefined) }), { action: action({ maxElapsedMs: 60 * 60 * 1000 }) })
  assert.ok(longer.limitMs <= PROJECT_SOURCE_CHECK_BUDGET_MS)
  assert.equal(longer.verdict, 'slow')
  await assertNothingUnhandled('L-06')
})

test('L-07 no read hangs and only the clock runs out between reads: the same verdicts', async () => {
  await withSteppedClock(async (clock) => {
    // The order lines take longer than the whole limit to come back.
    const slowOrder = makeSource({
      intercept(input) {
        if (input.object === ORDER_DETAIL) clock.advance(PROJECT_SOURCE_CHECK_BUDGET_MS + 1000)
        return undefined
      },
    })
    assert.equal(await check(slowOrder), 'slow')
    assert.ok(!slowOrder.calls.some((entry) => entry.object === BOM_HEAD))
  })
  await withSteppedClock(async (clock) => {
    // Both roots are rows; the first BOM head takes longer than the limit and names a component list
    // the walk may then no longer count (read to its end, this fixture is `incomplete` — see L-09).
    const slowHead = makeSource({
      intercept(input) {
        if (input.object !== BOM_HEAD) return undefined
        clock.advance(PROJECT_SOURCE_CHECK_BUDGET_MS + 1000)
        return { records: [{ part_id: input.filters.part_id, bom_id: 'BOM-SYN', SysVer: 'V1', bom_able: true }], done: true }
      },
    })
    assert.equal(await check(slowHead), 'ready')
  })
  await assertNothingUnhandled('L-07')
})

test('L-08 a budget already spent before the first read sends nothing to the source: `slow`', async () => {
  const source = makeSource()
  assert.equal(await check(source, { startedAtMs: Date.now() - PROJECT_SOURCE_CHECK_BUDGET_MS - 5000 }), 'slow')
  assert.deepEqual(source.calls, [])
})

test('L-09 a project read to the end inside the limit gets the verdicts it always got', async () => {
  const timersBefore = activeTimers()
  const whole = makeSource()
  assert.equal(await check(whole), 'ready')
  assert.deepEqual(whole.calls[0], { object: PATH, filters: { FileCode: PROJECT } })
  assert.equal(await checkStockPreparationProjectSource({
    action: action(), parameters: { projectNo: `${PROJECT}-MISSING` }, tenantId: TENANT, sourceAdapter: makeSource().adapter, b2aTrialRegistry: null,
  }), 'not_found')
  assert.equal(await check(makeSource({ intercept: (input) => (input.object === ORDER_DETAIL ? { records: [], done: true } : undefined) })), 'empty')
  assert.equal(await check(makeSource({
    intercept: (input) => (input.object === BOM_HEAD ? { records: [{ part_id: input.filters.part_id, bom_id: 'BOM-SYN', SysVer: 'V1', bom_able: true }], done: true } : undefined),
  })), 'incomplete')
  // A BOM over the interactive row cap, with its first row verified: still `ready` (the background lane's).
  assert.equal(await check(makeSource(), { action: action({ maxRows: 1 }) }), 'ready')
  assert.equal(activeTimers(), timersBefore, 'no timer outlives a check')
})

test('L-10 an armed B2a registration is not given the limit: whole batch, claim spent, the action\'s own limit still refuses', async () => {
  const sourceObjects = readPlanSourceObjects(PLM_STOCK_PREPARATION_BOM_READ_PLAN)
  const DAY_MS = 24 * 60 * 60 * 1000
  const isoAt = (offset) => new Date(Date.now() + offset).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const armed = () => {
    const claims = new Map()
    return {
      b2aTrialRegistry: createB2aRegistry({
        config: {
          b2aTrialRegistry: {
            registryId: 'b2a-check-limit',
            registryVersion: 1,
            registrations: [{
              registrationId: 'b2a-check-limit-plm',
              tenantScope: TENANT,
              sourceSystemType: SOURCE_KIND,
              sourceBindingRef: SOURCE_SYSTEM_ID,
              projectDataScope: { dataScopeRefs: [PROJECT] },
              objectScope: { sourceObjects: [...sourceObjects] },
              purpose: B2A_PURPOSE_STOCK_PREPARATION_TABLE_ACTION,
              ownerPrincipalRef: 'owner-ref-syn',
              authorizationRef: 'auth-ref-syn',
              operationRef: 'op-ref-syn',
              effectiveAt: isoAt(-30 * DAY_MS),
              expiresAt: isoAt(60 * DAY_MS),
              forbidReuse: true,
              sourceReadOperationLimit: 1,
              artifactReplayLimit: 0,
              consumptionState: 'unconsumed',
              consumedAt: null,
              b2bMigrationCondition: 'synthetic',
              expiryHandling: 'deny_replay',
              status: 'active',
              registrationVersion: 1,
            }],
          },
        },
      }),
      b2aClaimStore: consumableMap(),
      b2aOperationClaim: createB2aOperationClaim({
        db: {
          async insertOne(_table, row) {
            if (claims.has(row.claim_key)) throw Object.assign(new Error('duplicate key'), { code: '23505' })
            claims.set(row.claim_key, { ...row })
            return [{ ...row }]
          },
          async selectOne(_table, where) {
            return claims.get(where.claim_key) || null
          },
        },
      }),
      b2aSourceObjects: [...sourceObjects],
    }
  }
  // The gate began longer ago than the whole limit: an unarmed check would read nothing (L-08).
  const spent = Date.now() - PROJECT_SOURCE_CHECK_BUDGET_MS - 5000
  const env = armed()
  const whole = makeSource()
  assert.equal(await check(whole, { ...env, b2aRunId: 'project-source-check:syn-1', now: Date.now(), startedAtMs: spent }), 'ready')
  assert.ok(whole.calls.some((entry) => entry.object === BOM_HEAD), 'the governed batch was read to its end')
  // The registration's one read operation is spent by that read; a second run is refused before the source.
  const again = makeSource()
  await assert.rejects(
    check(again, { ...env, b2aRunId: 'project-source-check:syn-2', now: Date.now(), startedAtMs: spent }),
    (error) => error instanceof B2aReadAuthorizationError,
  )
  assert.deepEqual(again.calls, [])
  // The action's own limit, armed: the batch is not whole, so the existing refusal — never `ready`.
  await withSteppedClock(async (clock) => {
    const slowHead = makeSource({
      intercept(input) {
        if (input.object !== BOM_HEAD) return undefined
        clock.advance(5000)
        return { records: [{ part_id: input.filters.part_id, bom_id: 'BOM-SYN', SysVer: 'V1', bom_able: true }], done: true }
      },
    })
    await assert.rejects(
      check(slowHead, { ...armed(), action: action({ maxElapsedMs: 1000 }), b2aRunId: 'project-source-check:syn-3', now: Date.now() }),
      (error) => error instanceof B2aReadAuthorizationError && error.code === 'B2A_SOURCE_TIMEOUT' && error.details.fullBatch === false,
    )
  })
  await assertNothingUnhandled('L-10')
})

// ── the route ────────────────────────────────────────────────────────────────────────────────────

const createTarget = (h, body = { purpose: 'pull' }) => call(h.routes, 'POST', CREATE_PATH, { user: PULLER, params: { projectNo: PROJECT }, body })

/** The real route stack over the shared project-sheet substrate, on a stepped clock. */
async function withRoutes(run) {
  const h = mountProjectSheetRoutes({ tenantId: TENANT, projectNo: PROJECT })
  try {
    return await withSteppedClock((clock) => run(h, clock))
  } finally {
    h.restore()
  }
}

function assertNothingCreated(h, response) {
  assert.equal(response.statusCode, 503, JSON.stringify(response.body))
  assert.equal(response.body.error.code, 'STOCK_PREPARATION_PLM_PROJECT_CHECK_SLOW')
  assert.doesNotMatch(JSON.stringify(response.body), /synthetic-private-driver-detail|PATH-SYN|SYN-0001|PART-SYN/)
  assert.equal(h.provisioning.objects.size, 0)
  assert.ok(!h.provisioning.calls.some(([method]) => method.startsWith('ensure')))
  assert.deepEqual(h.registryRows(), [])
  assert.deepEqual(h.auditAppends, [])
  assert.deepEqual(h.records.calls, [])
}

test('R-01 the route: no material inside the limit is 503 CHECK_SLOW and creates nothing; the gate\'s own time counts; the retry starts clean', async () => {
  await withRoutes(async (h, clock) => {
    // The order lines take longer than the whole limit to come back.
    const read = h.source.adapter.read.bind(h.source.adapter)
    let slow = true
    h.source.adapter.read = async (input) => {
      if (slow && input.object === ORDER_DETAIL) clock.advance(PROJECT_SOURCE_CHECK_BUDGET_MS + 1000)
      return read(input)
    }
    assertNothingCreated(h, await createTarget(h))
    assert.ok(h.source.calls.some((entry) => entry.object === ORDER_DETAIL), 'the project was matched')
    assert.ok(!h.source.calls.some((entry) => entry.object === BOM_HEAD), 'and no row was produced')
    slow = false

    // Loading the source adapter — the gate's last step before the read — uses up the whole limit:
    // the budget counts from the gate's start, so the check sends nothing to PLM at all.
    const registry = h.services.externalSystemRegistry
    const load = registry.getExternalSystemForAdapter.bind(registry)
    registry.getExternalSystemForAdapter = async (input) => {
      clock.advance(PROJECT_SOURCE_CHECK_BUDGET_MS + 1000)
      return load(input)
    }
    const readsBefore = h.source.calls.length
    assertNothingCreated(h, await createTarget(h))
    assert.equal(h.source.calls.length, readsBefore, 'no read once the gate itself spent the budget')
    registry.getExternalSystemForAdapter = load

    // PLM answers in time again: the same request creates the sheet.
    const retried = await createTarget(h)
    assert.equal(retried.statusCode, 201, JSON.stringify(retried.body))
    assert.deepEqual(h.registryRows().map((row) => row.project_no), [PROJECT])
    await assertNothingUnhandled('R-01')
  })
})

test('R-02 the route: a material row inside the limit creates the sheet, and the trial reads the whole BOM in the background lane', async () => {
  await withRoutes(async (h, clock) => {
    // The root is a row; its BOM head takes longer than the limit and names a component list the
    // check may then no longer count. Read to its end this project would be 422 INCOMPLETE (that list
    // is empty in the fixture) — so the 201 below is the limit's verdict, not a full read's.
    // It stays that slow for the trial: a trial held to the check's limit would end in a time limit, not in a finding.
    const read = h.source.adapter.read.bind(h.source.adapter)
    h.source.adapter.read = async (input) => {
      if (input.object !== BOM_HEAD) return read(input)
      clock.advance(PROJECT_SOURCE_CHECK_BUDGET_MS + 1000)
      return { records: [{ part_id: input.filters.part_id, bom_id: 'BOM-SYN', SysVer: 'V1', bom_able: true }], done: true }
    }
    const response = await createTarget(h)
    assert.equal(response.statusCode, 201, JSON.stringify(response.body))
    assert.equal(response.body.data.created, true)
    assert.deepEqual(h.registryRows().map((row) => row.project_no), [PROJECT])
    assert.equal(h.provisioning.objects.size, 1)
    assert.ok(!h.records.calls.some(([method]) => method === 'createRecord' || method === 'patchRecord'), 'the check wrote no row')
    assert.doesNotMatch(JSON.stringify(response.body), /dryRunToken|BOM-SYN|SYN-0001|PART-SYN/, 'and no write token or source value left it')
    // What the page does next (apps/web projectSync.ts `dryRun`): enqueue the trial, then poll for it.
    const readsBefore = h.source.calls.length
    const job = { user: PULLER, params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID } }
    const started = await call(h.routes, 'POST', JOBS_PATH, { ...job, body: { parameters: { projectNo: PROJECT } }, query: { tenantId: TENANT } })
    assert.equal(started.statusCode, 202, JSON.stringify(started.body))
    assert.equal(started.body.data.status, 'running', 'answered before the read: the request does not wait for PLM')
    await dryRunJobs.settleDryRunJobsForTest(h.context.storage)
    const polled = await call(h.routes, 'GET', JOBS_PATH, { ...job, query: { tenantId: TENANT, projectNo: PROJECT } })
    assert.equal(polled.statusCode, 200, JSON.stringify(polled.body))
    assert.equal(polled.body.data.status, 'succeeded')
    assert.ok(h.source.calls.slice(readsBefore).some((entry) => entry.object === BOM_DETAILS), 'the trial read the component list, past the check\'s limit')
    assert.match(JSON.stringify(polled.body.data), /missing_child_bom/, 'and reports what the full read found')
    assert.doesNotMatch(JSON.stringify(polled.body.data), /read_time_limit_exceeded/)
    await assertNothingUnhandled('R-02')
  })
})

require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('stock-preparation-project-source-check-limit.test.cjs', tests, { passLine: '✓ stock-preparation-project-source-check-limit' })
