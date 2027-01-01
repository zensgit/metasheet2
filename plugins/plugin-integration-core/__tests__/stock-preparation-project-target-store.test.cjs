'use strict'

// 一个项目一张备料表 — the REGISTRY store (S1 of ADR adr-stock-prep-project-sheets-20261008) and its
// migration 087, against the in-memory db fake the handoff suite established.
//
//   S-01 THE UNIQUE INDEX IS THE ARBITER: a second create for the same (tenant, project) — the
//        23505 a real database raises on `uniq_integration_stock_prep_project_target_scope` — is a
//        typed 409 STOCK_PREPARATION_PROJECT_TARGET_EXISTS, never a second row and never a raw error.
//        Mutation: drop the `isUniqueViolation` branch in `create` and this reds (the raw error
//        escapes with no `.status`).
//   S-02 the sheet-uniqueness index gets the same 409; any OTHER error propagates untouched.
//   S-03 the public projection is handles, enums, counts and clocks ONLY — the three O2(a) free-text
//        columns never leave the store through S1's reads.
//   S-04 scope validation: a blank tenant or project number is a 422, before any db call.
//   S-05 get / list / count read what create wrote; count includes an archived row.
//   S-06 migration 087 text: both unique indexes, the status / archived / outcome CHECKs, the
//        integration_ prefix, no value-bearing column, no DROP.
//   S-07 (E1) `create` is ONE transaction: the per-tenant advisory lock is taken FIRST, then the
//        count, then the insert — every statement on the transaction handle — and the cap is enforced
//        under the lock. Mutation: drop the `advisoryXactLock` call, or move the count / insert onto
//        the autocommit db, and the recorded call sequence reds.
//   S-08 (S4) `archive` is ONE transaction under the SAME tenant lock: lock → row FOR UPDATE →
//        compare-and-set update whose `where` repeats `status: 'active'`; it stamps status, the
//        archive outcome columns and `updated_at` and NOTHING else (sheet id, object id, creator,
//        counts untouched); 087's CHECK pairing holds after it.
//   S-09 (S4) `restore` mirrors it: archived → active, `archived_at` cleared in the same statement,
//        `restored_at` / `restored_by` stamped, `archived_by` kept as a fact.
//   S-10 (S4) the preconditions: archive of an archived row → 409 ALREADY_ARCHIVED, restore of an
//        active row → 409 NOT_ARCHIVED, a missing row → 409 ABSENT — each WITHOUT an update
//        statement, and another tenant's row with the same project number is never read or moved.
//   S-11 (S4) the compare-and-set backstop: a row whose status moved between the read and the write
//        (an update matching nothing) is the same typed 409, never a silent success.
//   S-12 (S4 fix round 1) `withActiveRowLocked` — the create replay's guard: lock → row FOR UPDATE →
//        active check → the callback, all inside ONE transaction; an archived row is 409 ARCHIVED
//        and a missing one 409 ABSENT, the callback never called; a callback's throw propagates.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const LIB = path.join(__dirname, '..', 'lib')
const {
  PROJECT_TARGET_TABLE,
  PROJECT_TARGET_CREATE_LOCK_PREFIX,
  SCOPE_CONSTRAINT,
  SHEET_CONSTRAINT,
  StockPreparationProjectTargetStoreError,
  createStockPreparationProjectTargetStore,
} = require(path.join(LIB, 'stock-preparation-project-target-store.cjs'))

const TENANT = 'tenant-s1-store'
const OTHER_TENANT = 'tenant-s1-other'

function makeMemoryDb({ failInsertWith } = {}) {
  const rows = []
  const calls = []
  function matches(row, where) {
    return Object.entries(where).every(([column, value]) => {
      const actual = row[column] === undefined ? null : row[column]
      return actual === (value === undefined ? null : value)
    })
  }
  // The statements, untagged; `api` (autocommit) and the transaction handle each log their own tag
  // before delegating here, so a suite can tell a statement that ran INSIDE the transaction from one
  // that ran in autocommit (E1: a lock in autocommit would guard nothing).
  const impl = {
    async selectOne(table, where) {
      assert.equal(table, PROJECT_TARGET_TABLE)
      return rows.find((row) => matches(row, where)) || null
    },
    async select(table, { where } = {}) {
      assert.equal(table, PROJECT_TARGET_TABLE)
      return rows.filter((row) => matches(row, where || {}))
    },
    async countRows(table, where) {
      assert.equal(table, PROJECT_TARGET_TABLE)
      return rows.filter((row) => matches(row, where || {})).length
    },
    async selectOneForUpdate(table, where) {
      assert.equal(table, PROJECT_TARGET_TABLE)
      return rows.find((row) => matches(row, where)) || null
    },
    async updateRow(table, set, where) {
      assert.equal(table, PROJECT_TARGET_TABLE)
      const hit = rows.filter((row) => matches(row, where))
      for (const row of hit) Object.assign(row, set)
      return hit.map((row) => ({ ...row }))
    },
    async insertOne(table, row) {
      assert.equal(table, PROJECT_TARGET_TABLE)
      if (failInsertWith) throw failInsertWith
      // The REAL unique indexes, modelled: a real database raises 23505 with the constraint name.
      if (rows.some((existing) => existing.tenant_id === row.tenant_id && existing.project_no === row.project_no)) {
        throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505', constraint: SCOPE_CONSTRAINT })
      }
      if (rows.some((existing) => existing.sheet_id === row.sheet_id)) {
        throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505', constraint: SHEET_CONSTRAINT })
      }
      const stored = {
        archived_by: null, archived_at: null, restored_by: null, restored_at: null,
        responsible_label: null, note: null, planned_finish_on: null,
        last_pull_at: null, last_pull_outcome: null, last_pull_code: null,
        row_count: null, active_row_count: null, counts_bounded: null, counts_at: null,
        created_at: new Date('2026-10-09T00:00:00Z'), updated_at: new Date('2026-10-09T00:00:00Z'),
        ...row,
      }
      rows.push(stored)
      return [stored]
    },
  }
  const tagged = (prefix) => ({
    async selectOne(table, where) { calls.push([`${prefix}selectOne`, table]); return impl.selectOne(table, where) },
    async select(table, options) { calls.push([`${prefix}select`, table]); return impl.select(table, options) },
    async countRows(table, where) { calls.push([`${prefix}countRows`, table]); return impl.countRows(table, where) },
    async insertOne(table, row) { calls.push([`${prefix}insertOne`, table]); return impl.insertOne(table, row) },
    async selectOneForUpdate(table, where) { calls.push([`${prefix}selectOneForUpdate`, table, { ...where }]); return impl.selectOneForUpdate(table, where) },
    async updateRow(table, set, where) { calls.push([`${prefix}updateRow`, table, { ...where }, Object.keys(set).sort()]); return impl.updateRow(table, set, where) },
  })
  const api = {
    rows,
    calls,
    ...tagged(''),
    async transaction(fn) {
      calls.push(['transaction'])
      return fn({
        ...tagged('trx.'),
        async setTransactionIsolationLevel(level) { calls.push(['trx.isolation', level]) },
        async advisoryXactLock(key) { calls.push(['trx.advisoryXactLock', key]) },
      })
    },
  }
  return api
}

const CLOCK = new Date('2026-10-09T08:00:00Z')

function makeStore(db) {
  let n = 0
  return createStockPreparationProjectTargetStore({ db, idGenerator: () => `pt-${(n += 1)}`, now: () => CLOCK })
}

/** 087's CHECK, asserted over every row the fake holds: archived ⇔ archived_at set. */
function assertArchivedCheckHolds(db) {
  for (const row of db.rows) {
    assert.equal(row.status === 'archived', row.archived_at !== null && row.archived_at !== undefined, `087 CHECK: status ${row.status} with archived_at ${row.archived_at}`)
    assert.ok(['active', 'archived'].includes(row.status), `087 CHECK: status ${row.status}`)
  }
}

async function expectStoreError(promise, status, code) {
  let caught = null
  try { await promise } catch (error) { caught = error }
  assert.ok(caught, `expected ${code}`)
  assert.ok(caught instanceof StockPreparationProjectTargetStoreError, `typed error, got ${caught && caught.name}`)
  assert.equal(caught.status, status)
  assert.equal(caught.code, code)
  return caught
}

const tests = []
const test = (name, fn) => tests.push([name, fn])

test('S-01 a second create for the same (tenant, project) is 409 EXISTS — the unique index arbitrates', async () => {
  const db = makeMemoryDb()
  const store = makeStore(db)
  const first = await store.create({ tenantId: TENANT, projectNo: 'PRJ-S1-A', sheetId: 'sheet_a', objectId: 'plm_stock_preparation_sandbox_p_000000000000000000000001', createdBy: 'u_pull' })
  assert.equal(first.status, 'active')
  assert.equal(first.createdBy, 'u_pull')
  const error = await expectStoreError(
    store.create({ tenantId: TENANT, projectNo: 'PRJ-S1-A', sheetId: 'sheet_a2', objectId: 'plm_stock_preparation_sandbox_p_000000000000000000000002' }),
    409,
    'STOCK_PREPARATION_PROJECT_TARGET_EXISTS',
  )
  assert.deepEqual(error.details, { field: 'projectNo' })
  assert.equal(db.rows.length, 1, 'no second row')
  // The SAME project number for ANOTHER tenant is a different scope and lands.
  const other = await store.create({ tenantId: OTHER_TENANT, projectNo: 'PRJ-S1-A', sheetId: 'sheet_b', objectId: 'plm_stock_preparation_sandbox_p_000000000000000000000003' })
  assert.equal(other.tenantId, OTHER_TENANT)
  assert.equal(db.rows.length, 2)
})

test('S-02 the sheet index gets the same 409; a non-unique error propagates untouched', async () => {
  const db = makeMemoryDb()
  const store = makeStore(db)
  await store.create({ tenantId: TENANT, projectNo: 'PRJ-S1-A', sheetId: 'sheet_shared', objectId: 'plm_stock_preparation_sandbox_p_000000000000000000000001' })
  await expectStoreError(
    store.create({ tenantId: TENANT, projectNo: 'PRJ-S1-B', sheetId: 'sheet_shared', objectId: 'plm_stock_preparation_sandbox_p_000000000000000000000002' }),
    409,
    'STOCK_PREPARATION_PROJECT_TARGET_EXISTS',
  )
  const boom = Object.assign(new Error('relation does not exist'), { code: '42P01' })
  const failing = makeStore(makeMemoryDb({ failInsertWith: boom }))
  let caught = null
  try {
    await failing.create({ tenantId: TENANT, projectNo: 'PRJ-S1-C', sheetId: 'sheet_c', objectId: 'plm_stock_preparation_sandbox_p_000000000000000000000004' })
  } catch (error) { caught = error }
  assert.equal(caught, boom, 'a non-23505 error is not re-typed')
  // A 23505 on an UNRELATED constraint is not this store's refusal either.
  const foreign = Object.assign(new Error('dup'), { code: '23505', constraint: 'some_other_index' })
  const failingForeign = makeStore(makeMemoryDb({ failInsertWith: foreign }))
  caught = null
  try {
    await failingForeign.create({ tenantId: TENANT, projectNo: 'PRJ-S1-C', sheetId: 'sheet_c', objectId: 'plm_stock_preparation_sandbox_p_000000000000000000000004' })
  } catch (error) { caught = error }
  assert.equal(caught, foreign)
})

test('S-03 the public projection carries handles, enums, counts and clocks — never the three free-text columns', async () => {
  const db = makeMemoryDb()
  const store = makeStore(db)
  await store.create({ tenantId: TENANT, projectNo: 'PRJ-S1-A', sheetId: 'sheet_a', objectId: 'plm_stock_preparation_sandbox_p_000000000000000000000001' })
  // Simulate S3 having written the O2(a) columns and the counts.
  Object.assign(db.rows[0], { responsible_label: '某负责人', note: '自由文本备注', planned_finish_on: '2026-12-31', row_count: 12, active_row_count: 10, counts_bounded: false, last_pull_outcome: 'applied' })
  const row = await store.get({ tenantId: TENANT, projectNo: 'PRJ-S1-A' })
  assert.deepEqual(Object.keys(row).sort(), [
    'activeRowCount', 'archivedAt', 'countsAt', 'countsBounded', 'createdAt', 'createdBy', 'lastPullAt', 'lastPullCode',
    'lastPullOutcome', 'missingComponentsCount', 'objectId', 'procurementOpenCount', 'projectNo', 'restoredAt', 'rowCount',
    'sheetId', 'status', 'targetId', 'tenantId', 'updatedAt', 'warehouseOpenCount',
  ])
  const serialized = JSON.stringify(row)
  for (const forbidden of ['某负责人', '自由文本备注', '2026-12-31', 'responsible', 'note', 'planned']) {
    assert.ok(!serialized.includes(forbidden), `projection must not carry ${forbidden}`)
  }
  assert.equal(row.rowCount, 12)
  assert.equal(row.activeRowCount, 10)
  assert.equal(row.countsBounded, false)
  assert.equal(row.lastPullOutcome, 'applied')
  assert.equal(row.createdAt, '2026-10-09T00:00:00.000Z')
})

test('S-04 a blank tenant or project number is refused 422 before any db call', async () => {
  const db = makeMemoryDb()
  const store = makeStore(db)
  for (const input of [{ tenantId: '', projectNo: 'P' }, { tenantId: TENANT, projectNo: '   ' }, { projectNo: 'P' }, {}]) {
    await expectStoreError(store.get(input), 422, 'STOCK_PREPARATION_PROJECT_TARGET_SCOPE_INVALID')
    await expectStoreError(store.create({ ...input, sheetId: 's', objectId: 'o' }), 422, 'STOCK_PREPARATION_PROJECT_TARGET_SCOPE_INVALID')
  }
  await expectStoreError(store.create({ tenantId: TENANT, projectNo: 'P', sheetId: '', objectId: 'o' }), 422, 'STOCK_PREPARATION_PROJECT_TARGET_SCOPE_INVALID')
  await expectStoreError(store.list({}), 422, 'STOCK_PREPARATION_PROJECT_TARGET_SCOPE_INVALID')
  await expectStoreError(store.count({ tenantId: ' ' }), 422, 'STOCK_PREPARATION_PROJECT_TARGET_SCOPE_INVALID')
  assert.deepEqual(db.calls, [], 'no db call for a refused scope')
  // Trimmed exactly as the pull parameter is: the key cannot differ by whitespace.
  await store.create({ tenantId: TENANT, projectNo: '  PRJ-S1-T  ', sheetId: 'sheet_t', objectId: 'plm_stock_preparation_sandbox_p_000000000000000000000001' })
  assert.equal((await store.get({ tenantId: TENANT, projectNo: 'PRJ-S1-T' })).projectNo, 'PRJ-S1-T')
})

test('S-05 get / list / count read what create wrote; count includes an archived row; absent is null', async () => {
  const db = makeMemoryDb()
  const store = makeStore(db)
  assert.equal(await store.get({ tenantId: TENANT, projectNo: 'PRJ-S1-A' }), null)
  assert.equal(await store.count({ tenantId: TENANT }), 0)
  await store.create({ tenantId: TENANT, projectNo: 'PRJ-S1-A', sheetId: 'sheet_a', objectId: 'plm_stock_preparation_sandbox_p_000000000000000000000001' })
  await store.create({ tenantId: TENANT, projectNo: 'PRJ-S1-B', sheetId: 'sheet_b', objectId: 'plm_stock_preparation_sandbox_p_000000000000000000000002' })
  await store.create({ tenantId: OTHER_TENANT, projectNo: 'PRJ-S1-C', sheetId: 'sheet_c', objectId: 'plm_stock_preparation_sandbox_p_000000000000000000000003' })
  // S4 will archive; the store's reads must already treat an archived row as a registered one.
  Object.assign(db.rows[1], { status: 'archived', archived_at: new Date('2026-10-10T00:00:00Z'), archived_by: 'u_pull' })
  assert.equal(await store.count({ tenantId: TENANT }), 2, 'archived rows count toward the cap')
  const listed = await store.list({ tenantId: TENANT })
  assert.deepEqual(listed.map((row) => [row.projectNo, row.status]), [['PRJ-S1-A', 'active'], ['PRJ-S1-B', 'archived']])
  assert.equal(listed[1].archivedAt, '2026-10-10T00:00:00.000Z')
  assert.ok(listed.every((row) => row.tenantId === TENANT), 'list is tenant-scoped')
})

test('S-07 (E1) create serializes count + insert per tenant: ONE transaction, the advisory lock first, then the count, then the insert — and the cap is enforced under the lock', async () => {
  const db = makeMemoryDb()
  const store = makeStore(db)
  const base = { tenantId: 'tenant-s1-lock', objectId: 'plm_stock_preparation_sandbox_p_0123456789abcdef01234567' }
  await store.create({ ...base, projectNo: 'P-1', sheetId: 'sheet_lock_1', maxPerTenant: 2 })
  assert.deepEqual(db.calls, [
    ['transaction'],
    ['trx.advisoryXactLock', `${PROJECT_TARGET_CREATE_LOCK_PREFIX}tenant-s1-lock`],
    ['trx.countRows', PROJECT_TARGET_TABLE],
    ['trx.insertOne', PROJECT_TARGET_TABLE],
  ], 'lock → count → insert, every statement on the transaction handle')
  db.calls.length = 0
  await store.create({ ...base, projectNo: 'P-2', sheetId: 'sheet_lock_2', maxPerTenant: 2 })
  // At the cap: refused UNDER THE LOCK, after the count, with nothing inserted.
  const limited = await expectStoreError(store.create({ ...base, projectNo: 'P-3', sheetId: 'sheet_lock_3', maxPerTenant: 2 }), 409, 'STOCK_PREPARATION_PROJECT_TARGET_LIMIT')
  assert.deepEqual(limited.details, { limit: 2 })
  assert.deepEqual(db.calls.slice(-3), [['transaction'], ['trx.advisoryXactLock', `${PROJECT_TARGET_CREATE_LOCK_PREFIX}tenant-s1-lock`], ['trx.countRows', PROJECT_TARGET_TABLE]])
  assert.equal(db.rows.filter((row) => row.tenant_id === 'tenant-s1-lock').length, 2)
  // Another tenant is not counted against this one.
  await store.create({ ...base, tenantId: 'tenant-s1-other', projectNo: 'P-1', sheetId: 'sheet_lock_4', maxPerTenant: 2 })
  // No cap given: no count, still locked, still transactional.
  db.calls.length = 0
  await store.create({ ...base, tenantId: 'tenant-s1-uncapped', projectNo: 'P-1', sheetId: 'sheet_lock_5' })
  assert.deepEqual(db.calls, [['transaction'], ['trx.advisoryXactLock', `${PROJECT_TARGET_CREATE_LOCK_PREFIX}tenant-s1-uncapped`], ['trx.insertOne', PROJECT_TARGET_TABLE]])
  // A malformed cap is refused before any db call.
  db.calls.length = 0
  for (const bad of [0, -1, 1.5, '200', NaN]) {
    await expectStoreError(store.create({ ...base, projectNo: 'P-9', sheetId: 'sheet_lock_9', maxPerTenant: bad }), 422, 'STOCK_PREPARATION_PROJECT_TARGET_SCOPE_INVALID')
  }
  assert.deepEqual(db.calls, [])
  // A db without `transaction` cannot build the store at all (a lock in autocommit would guard nothing).
  const { transaction: _omitted, ...autocommitOnly } = makeMemoryDb()
  assert.throws(() => createStockPreparationProjectTargetStore({ db: autocommitOnly }), /transaction/)
})

const LIFECYCLE_BASE = Object.freeze({ tenantId: 'tenant-s4-store', objectId: 'plm_stock_preparation_sandbox_p_abcdefabcdefabcdefabcdef' })

test('S-08 (S4) archive: ONE transaction, the tenant lock, the row FOR UPDATE, a compare-and-set update that stamps the archive columns and nothing else', async () => {
  const db = makeMemoryDb()
  const store = makeStore(db)
  await store.create({ ...LIFECYCLE_BASE, projectNo: 'P-ARC', sheetId: 'sheet_s4_arc', createdBy: 'u_creator', maxPerTenant: 200 })
  const before = { ...db.rows[0] }
  db.calls.length = 0
  const archived = await store.archive({ tenantId: LIFECYCLE_BASE.tenantId, projectNo: ' P-ARC ', expectedTargetId: before.id, actorId: 'u_puller' })
  const key = { tenant_id: LIFECYCLE_BASE.tenantId, project_no: 'P-ARC' }
  assert.deepEqual(db.calls, [
    ['transaction'],
    ['trx.advisoryXactLock', `${PROJECT_TARGET_CREATE_LOCK_PREFIX}${LIFECYCLE_BASE.tenantId}`],
    ['trx.selectOneForUpdate', PROJECT_TARGET_TABLE, key],
    ['trx.updateRow', PROJECT_TARGET_TABLE, { ...key, id: before.id, status: 'active' }, ['archived_at', 'archived_by', 'status', 'updated_at']],
  ], 'lock → FOR UPDATE → compare-and-set, every statement on the transaction handle; the SAME lock key as create')
  assert.equal(archived.status, 'archived')
  assert.equal(archived.archivedAt, CLOCK.toISOString())
  assert.equal(archived.sheetId, 'sheet_s4_arc')
  const after = db.rows[0]
  assert.equal(after.status, 'archived')
  assert.equal(after.archived_by, 'u_puller')
  assert.equal(after.archived_at, CLOCK)
  assert.equal(after.updated_at, CLOCK)
  // Nothing else on the row moved: the sheet is not re-pointed, the creator is not rewritten.
  for (const column of Object.keys(before)) {
    if (['status', 'archived_at', 'archived_by', 'updated_at'].includes(column)) continue
    assert.deepEqual(after[column], before[column], `archive leaves ${column} untouched`)
  }
  assertArchivedCheckHolds(db)
  // The cap still counts it: an archived sheet is a live sheet.
  assert.equal(await store.count({ tenantId: LIFECYCLE_BASE.tenantId }), 1)
})

test('S-09 (S4) restore: archived → active, archived_at cleared in the same statement, restored_* stamped, archived_by kept', async () => {
  const db = makeMemoryDb()
  const store = makeStore(db)
  const { targetId } = await store.create({ ...LIFECYCLE_BASE, projectNo: 'P-RES', sheetId: 'sheet_s4_res' })
  const scope = { tenantId: LIFECYCLE_BASE.tenantId, projectNo: 'P-RES', expectedTargetId: targetId }
  await store.archive({ ...scope, actorId: 'u_archiver' })
  db.calls.length = 0
  const restored = await store.restore({ ...scope, actorId: 'u_restorer' })
  const key = { tenant_id: LIFECYCLE_BASE.tenantId, project_no: 'P-RES' }
  assert.deepEqual(db.calls, [
    ['transaction'],
    ['trx.advisoryXactLock', `${PROJECT_TARGET_CREATE_LOCK_PREFIX}${LIFECYCLE_BASE.tenantId}`],
    ['trx.selectOneForUpdate', PROJECT_TARGET_TABLE, key],
    ['trx.updateRow', PROJECT_TARGET_TABLE, { ...key, id: targetId, status: 'archived' }, ['archived_at', 'restored_at', 'restored_by', 'status', 'updated_at']],
  ], 'no count: the cap is NOT re-checked on restore (the row was counted while archived)')
  assert.equal(restored.status, 'active')
  assert.equal(restored.archivedAt, null)
  assert.equal(restored.restoredAt, CLOCK.toISOString())
  const row = db.rows[0]
  assert.equal(row.archived_at, null)
  assert.equal(row.restored_by, 'u_restorer')
  assert.equal(row.archived_by, 'u_archiver', 'the last archiver stays as a fact')
  assertArchivedCheckHolds(db)
  // ...and the row can be archived again: the lifecycle is a cycle, not a one-way door.
  assert.equal((await store.archive({ ...scope, actorId: 'u_archiver' })).status, 'archived')
  assertArchivedCheckHolds(db)
})

test('S-10 (S4) preconditions: ALREADY_ARCHIVED / NOT_ARCHIVED / ABSENT are typed 409s with no update statement; another tenant is never touched', async () => {
  const db = makeMemoryDb()
  const store = makeStore(db)
  const { targetId } = await store.create({ ...LIFECYCLE_BASE, projectNo: 'P-PRE', sheetId: 'sheet_s4_pre' })
  await store.create({ ...LIFECYCLE_BASE, tenantId: 'tenant-s4-foreign', projectNo: 'P-FOREIGN', sheetId: 'sheet_s4_foreign' })
  const scope = { tenantId: LIFECYCLE_BASE.tenantId, actorId: 'u_puller', expectedTargetId: targetId }

  db.calls.length = 0
  await expectStoreError(store.restore({ ...scope, projectNo: 'P-PRE' }), 409, 'STOCK_PREPARATION_PROJECT_NOT_ARCHIVED')
  assert.ok(!db.calls.some((call) => call[0] === 'trx.updateRow'), 'restoring an ACTIVE row issues no update')
  assert.equal(db.rows[0].status, 'active')

  await store.archive({ ...scope, projectNo: 'P-PRE' })
  db.calls.length = 0
  await expectStoreError(store.archive({ ...scope, projectNo: 'P-PRE' }), 409, 'STOCK_PREPARATION_PROJECT_ALREADY_ARCHIVED')
  assert.ok(!db.calls.some((call) => call[0] === 'trx.updateRow'), 'archiving an ARCHIVED row issues no update')
  assert.equal(db.rows[0].archived_at, CLOCK, 'the first archive stamp is not rewritten')

  for (const transition of ['archive', 'restore']) {
    db.calls.length = 0
    const absent = await expectStoreError(store[transition]({ ...scope, projectNo: 'P-NOPE' }), 409, 'STOCK_PREPARATION_PROJECT_ABSENT')
    assert.deepEqual(absent.details, { field: 'projectNo' }, 'values-free: the field, never the number')
    assert.ok(!db.calls.some((call) => call[0] === 'trx.updateRow'), `${transition} of a missing row issues no update`)
    // Another tenant's project number is ABSENT for this tenant — never found, never moved.
    await expectStoreError(store[transition]({ ...scope, projectNo: 'P-FOREIGN' }), 409, 'STOCK_PREPARATION_PROJECT_ABSENT')
  }
  assert.equal(db.rows.find((row) => row.tenant_id === 'tenant-s4-foreign').status, 'active', 'the foreign row is untouched')
  // Scope validation precedes any db call.
  db.calls.length = 0
  for (const transition of ['archive', 'restore']) {
    await expectStoreError(store[transition]({ tenantId: '', projectNo: 'P-PRE' }), 422, 'STOCK_PREPARATION_PROJECT_TARGET_SCOPE_INVALID')
    await expectStoreError(store[transition]({ tenantId: LIFECYCLE_BASE.tenantId, projectNo: '  ' }), 422, 'STOCK_PREPARATION_PROJECT_TARGET_SCOPE_INVALID')
  }
  assert.deepEqual(db.calls, [])
  assertArchivedCheckHolds(db)
})

test('S4 checks the confirmed registration on the locked row before considering its status', async () => {
  const db = makeMemoryDb()
  const store = makeStore(db)
  const scope = { ...LIFECYCLE_BASE, projectNo: 'P-REBUILT', sheetId: 'sheet_s4_rebuilt' }
  await store.create(scope)
  const expectedTargetId = db.rows[0].id
  db.rows.length = 0
  await store.create(scope)
  for (const transition of ['archive', 'restore']) {
    db.calls.length = 0
    await expectStoreError(store[transition]({ ...scope, expectedTargetId }), 409, 'STOCK_PREPARATION_PROJECT_TARGET_REPLACED')
    assert.deepEqual(db.calls.map(([method]) => method), ['transaction', 'trx.advisoryXactLock', 'trx.selectOneForUpdate'])
    const fence = { sheetId: 'sheet_s4_previous', objectId: scope.objectId, async holderWithin() {} }
    await expectStoreError(store[transition]({ ...scope, expectedTargetId, fence }), 409, 'STOCK_PREPARATION_PROJECT_TARGET_REPLACED')
    assert.ok(!db.calls.some(([method]) => method === 'trx.updateRow'))
    assert.equal(db.rows[0].status, 'active')
  }
})

test('S-11 (S4) the compare-and-set backstop: an update that matches nothing is the typed 409, never a silent success', async () => {
  const db = makeMemoryDb()
  const store = makeStore(db)
  await store.create({ ...LIFECYCLE_BASE, projectNo: 'P-CAS', sheetId: 'sheet_s4_cas' })
  // A read that answers "active" while the row has already moved (what a missing lock would allow):
  // the update's own `status: 'active'` predicate matches nothing.
  const stale = { ...db.rows[0] }
  db.rows[0].status = 'archived'
  db.rows[0].archived_at = CLOCK
  const original = db.transaction
  db.transaction = async (fn) => original.call(db, (trx) => fn({ ...trx, selectOneForUpdate: async () => stale }))
  await expectStoreError(store.archive({ tenantId: LIFECYCLE_BASE.tenantId, projectNo: 'P-CAS', expectedTargetId: stale.id, actorId: 'u_late' }), 409, 'STOCK_PREPARATION_PROJECT_ALREADY_ARCHIVED')
  assert.equal(db.rows[0].archived_by, null, 'the row was not re-stamped by the late transition')
})

test('S-12 (S4 fix round 1) withActiveRowLocked: lock → FOR UPDATE → active check → callback; archived / absent refuse without calling it', async () => {
  const db = makeMemoryDb()
  const store = makeStore(db)
  const { targetId } = await store.create({ ...LIFECYCLE_BASE, projectNo: 'P-LOCK', sheetId: 'sheet_s4_lock' })
  db.calls.length = 0
  const seen = []
  const out = await store.withActiveRowLocked({ tenantId: LIFECYCLE_BASE.tenantId, projectNo: 'P-LOCK' }, async (row) => {
    seen.push([...db.calls.map((call) => call[0])])
    return { status: row.status, sheetId: row.sheetId }
  })
  assert.deepEqual(out, { status: 'active', sheetId: 'sheet_s4_lock' })
  assert.deepEqual(seen, [['transaction', 'trx.advisoryXactLock', 'trx.selectOneForUpdate']], 'the callback runs AFTER the lock and the FOR UPDATE read, inside the transaction')
  assert.equal(db.calls[1][1], `${PROJECT_TARGET_CREATE_LOCK_PREFIX}${LIFECYCLE_BASE.tenantId}`, 'the SAME lock key create / archive / restore take')

  await store.archive({ tenantId: LIFECYCLE_BASE.tenantId, projectNo: 'P-LOCK', expectedTargetId: targetId, actorId: 'u_archiver' })
  let called = 0
  const archived = await expectStoreError(store.withActiveRowLocked({ tenantId: LIFECYCLE_BASE.tenantId, projectNo: 'P-LOCK' }, async () => { called += 1 }), 409, 'STOCK_PREPARATION_PROJECT_ARCHIVED')
  assert.deepEqual(archived.details, { field: 'projectNo' })
  await expectStoreError(store.withActiveRowLocked({ tenantId: LIFECYCLE_BASE.tenantId, projectNo: 'P-NONE' }, async () => { called += 1 }), 409, 'STOCK_PREPARATION_PROJECT_ABSENT')
  assert.equal(called, 0, 'the callback never runs for an archived or missing row')

  await store.restore({ tenantId: LIFECYCLE_BASE.tenantId, projectNo: 'P-LOCK', expectedTargetId: targetId, actorId: 'u_restorer' })
  await assert.rejects(store.withActiveRowLocked({ tenantId: LIFECYCLE_BASE.tenantId, projectNo: 'P-LOCK' }, async () => { throw new Error('heal failed') }), /heal failed/)
})

test('S-06 migration 087: two unique indexes, the CHECKs, the integration_ prefix, no value column, no DROP', () => {
  const migrationPath = path.join(__dirname, '..', '..', '..', 'packages', 'core-backend', 'migrations', '087_create_integration_stock_prep_project_target.sql')
  const raw = fs.readFileSync(migrationPath, 'utf8')
  const sql = raw.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n')
  assert.ok(PROJECT_TARGET_TABLE.startsWith('integration_'))
  assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${PROJECT_TARGET_TABLE} \\(`))
  assert.match(sql, new RegExp(`CREATE UNIQUE INDEX IF NOT EXISTS ${SCOPE_CONSTRAINT}\\s+ON ${PROJECT_TARGET_TABLE} \\(tenant_id, project_no\\)`))
  assert.match(sql, new RegExp(`CREATE UNIQUE INDEX IF NOT EXISTS ${SHEET_CONSTRAINT}\\s+ON ${PROJECT_TARGET_TABLE} \\(sheet_id\\)`))
  assert.match(sql, /CHECK \(status IN \('active', 'archived'\)\)/)
  assert.match(sql, /CHECK \(\(status = 'archived'\) = \(archived_at IS NOT NULL\)\)/)
  assert.match(sql, /last_pull_outcome IN \('applied', 'previewed', 'refused'\)/)
  assert.match(sql, /tenant_id\s+TEXT NOT NULL/)
  assert.match(sql, /project_no\s+TEXT NOT NULL/)
  assert.match(sql, /sheet_id\s+TEXT NOT NULL/)
  assert.match(sql, /object_id\s+TEXT NOT NULL/)
  assert.doesNotMatch(sql, /\bDROP\s+TABLE\b/i)
  assert.doesNotMatch(sql, /\borigin\b/, 'no origin column — the old mixed sheet is never registered (Q3)')
  assert.doesNotMatch(sql, /workspace_id/, 'no workspace dimension (084 reasoning)')
  for (const forbidden of ['drawing', 'quantity', 'qty', 'unit_symbol', 'material', 'credential', 'token', 'password', 'host', 'base_url']) {
    assert.ok(!sql.includes(forbidden), `087 must not declare a ${forbidden} column`)
  }
})

const { defaultMaterialChangeRules, parseMaterialChangeRules } = require('../lib/stock-preparation-material-change-rules.cjs')
const { CHANGE_TYPES } = require('../lib/stock-preparation-snapshot-diff.cjs')

test('material change rules: all snapshot and field overrides must respect their review floor', () => {
  const editable = {
    added: ['must', 'warn', 'auto'],
    version_changed: ['must', 'warn', 'log'],
    parent_changed: ['must', 'warn', 'log'],
    material_changed: ['must', 'warn'],
    path_changed: ['must', 'warn'],
    spec_changed: ['must', 'warn'],
    material_type_changed: ['must', 'warn'],
    blank_type_changed: ['must', 'warn'],
    name_changed: ['must', 'warn', 'log'],
  }
  const keys = new Set([...Object.values(CHANGE_TYPES), ...Object.keys(editable)])
  for (const type of keys) {
    for (const level of ['must', 'warn', 'auto', 'log', 'unknown', false]) {
      const rules = defaultMaterialChangeRules()
      rules.active.overrides[type] = level
      const allowed = (editable[type] || ['must']).includes(level)
      assert.deepEqual(parseMaterialChangeRules(rules), allowed ? rules : null, type + '/' + level)
    }
  }
})

test('material change rules: copy only validated plans, bound the list and reject hidden data or ambiguous names', () => {
  const active = { preset: 'custom', name: '  方案 A  ', overrides: { spec_changed: 'warn' } }
  const copy = { preset: 'spare', name: 'Copy A', overrides: { version_changed: 'log' } }
  const saved = Array.from({ length: 20 }, (_, index) => ({ ...copy, name: '副本' + index }))
  const parsed = parseMaterialChangeRules({ active, saved })
  assert.equal(parsed.active.name, '方案 A')
  assert.equal(parsed.saved.length, 20)
  assert.notEqual(parsed.saved[0].overrides, copy.overrides)
  assert.notEqual(parsed.active.overrides, active.overrides)
  for (const bad of [
    [], null, { active }, { saved }, { active, saved, tenantId: TENANT }, { active, saved: {} },
    { active, saved: [...saved, copy] }, { active, saved: [copy, { ...copy, name: ' COPY a ' }] },
    { active, saved: [{ ...copy, name: '非标设备' }] }, { active, saved: [{ ...copy, name: 'Custom Equipment' }] },
    { active, saved: [{ ...copy, overrides: { quantity_changed: 'warn' } }] },
    { active, saved: new Array(1) }, Object.create({ active, saved }),
  ]) assert.equal(parseMaterialChangeRules(bad), null)
  for (const bad of [
    null, Object.create(active), { ...active, preset: 'unknown' }, { ...active, rowId: 'private' },
    { ...active, overrides: [] }, { ...active, overrides: Object.create({ added: 'auto' }) },
    { ...active, overrides: { constructor: 'must' } }, { ...active, overrides: { unknown: 'must' } },
    { ...active, overrides: JSON.parse('{"__proto__":"must"}') },
    ...['', '  ', '<tag>', 'line\nbreak', 'a\u202eb', 'a\u2028b', 'a'.repeat(33), null].map(name => ({ ...active, name })),
  ]) assert.equal(parseMaterialChangeRules({ active: bad, saved: [] }), null)
})

async function materialFixture() {
  const db = makeMemoryDb()
  const store = makeStore(db)
  const scope = { tenantId: TENANT, projectNo: 'MAT', sheetId: 'sheet_mat' }
  await store.create({ ...scope, objectId: 'sheet_object' })
  const row = db.rows[0]
  Object.assign(row, { material_change_rules: null, material_change_rules_version: 0, material_change_rules_history: [] })
  const audits = []
  const request = {
    tenantId: TENANT, projectNo: scope.projectNo, expectedTargetId: row.id, expectedVersion: 0, editorVersion: 2,
    rules: { active: { preset: 'custom', name: '方案 B', overrides: { path_changed: 'warn', added: 'auto' } }, saved: [] },
    recheckAccess: async () => true,
    onUpdated: async (trx, entry) => {
      assert.equal(typeof trx.selectOneForUpdate, 'function')
      assert.equal(row.material_change_rules_version, entry.version)
      audits.push(entry)
    },
  }
  db.calls.length = 0
  return { db, store, row, scope, request, audits }
}

test('material change rules refuse a transaction that cannot pin the snapshot before waiting', async () => {
  const { db, store, request, audits } = await materialFixture()
  const transaction = db.transaction
  db.transaction = fn => transaction(trx => fn({ ...trx, setTransactionIsolationLevel: undefined }))
  await expectStoreError(store.updateMaterialChangeRules(request), 501, 'STOCK_PREP_MATERIAL_CHANGE_RULES_UNAVAILABLE')
  assert.deepEqual(db.calls, [['transaction']])
  assert.deepEqual(audits, [])
})

test('material change rules: only explicit approval after both locks permits an update or a no-op', async () => {
  const { db, store, row, request, audits } = await materialFixture()
  await expectStoreError(store.updateMaterialChangeRules({ ...request, recheckAccess: undefined }), 501, 'STOCK_PREP_MATERIAL_CHANGE_RULES_UNAVAILABLE')
  assert.deepEqual(db.calls, [])
  for (const rules of [request.rules, defaultMaterialChangeRules()]) {
    for (const verdict of [false, undefined, 'true']) {
      db.calls.length = 0
      const recheckAccess = async () => {
        db.calls.push(['access'])
        return verdict
      }
      await expectStoreError(store.updateMaterialChangeRules({ ...request, rules, recheckAccess }), 403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED')
      assert.deepEqual(db.calls.map(call => call[0]), ['transaction', 'trx.isolation', 'trx.advisoryXactLock', 'trx.selectOneForUpdate', 'access'])
      assert.equal(db.calls[1][1], 'read committed')
    }
  }
  assert.equal(row.material_change_rules_version, 0)
  assert.deepEqual(audits, [])
})

test('the private plan binds only the matching registration, including when a sheet is reused', async () => {
  const { store, row, scope, request } = await materialFixture()
  const expected = { sheetId: scope.sheetId, targetId: row.id, projectNo: scope.projectNo, version: 0, status: 'active' }
  assert.equal(await store.getActiveRegistrationId(scope), row.id)
  assert.deepEqual(await store.getMaterialRulesBinding(scope), expected)
  for (const mismatch of [{ tenantId: OTHER_TENANT }, { sheetId: 'other' }, { projectNo: 'another' }]) {
    assert.equal(await store.getActiveRegistrationId({ ...scope, ...mismatch }), null)
    assert.equal(await store.getMaterialRulesBinding({ ...scope, ...mismatch }), null)
  }
  await store.updateMaterialChangeRules(request)
  assert.deepEqual(await store.getMaterialRulesBinding(scope), { ...expected, version: 1 })
  Object.assign(row, { id: 'new-id', material_change_rules_version: 0, material_change_rules: null })
  assert.deepEqual(await store.getMaterialRulesBinding(scope), { ...expected, targetId: 'new-id' })
  delete row.material_change_rules_version
  assert.equal(await store.getMaterialRulesBinding(scope), null)
  // Deferred counts do not depend on rule settings or the settings migration.
  assert.equal(await store.getActiveRegistrationId(scope), 'new-id')
  row.status = 'archived'
  assert.equal(await store.getActiveRegistrationId(scope), null)
})

test('keep: lock the matching registration on the audit transaction and expose a replacement id to the caller', async () => {
  const { createDb } = require('../lib/db.cjs')
  const scope = { tenantId: TENANT, projectNo: 'MAT', sheetId: 'sheet_mat' }
  const original = { tenant_id: TENANT, project_no: scope.projectNo, sheet_id: scope.sheetId, status: 'active', id: 'original' }
  const calls = []
  const db = createDb({ database: {
    async query() { assert.fail('a keep must not acquire the registration lock in autocommit') },
    async transaction(fn) {
      return fn({ async query(sql, params) {
        calls.push({ sql, params })
        return [{ ...original, id: 'replacement' }]
      } })
    },
  } })
  const store = makeStore(db)
  const id = await db.transaction(trx => store.getActiveRegistrationIdWithin(scope, trx))
  assert.equal(id, 'replacement')
  assert.deepEqual(calls, [{
    sql: `SELECT * FROM "${PROJECT_TARGET_TABLE}" WHERE "tenant_id" = $1 AND "project_no" = $2 AND "sheet_id" = $3 LIMIT 1 FOR UPDATE`,
    params: [TENANT, scope.projectNo, scope.sheetId],
  }])
})

test('keep: absent, archived, foreign or malformed registrations cannot authorize a marker', async () => {
  const { db, store, row, scope } = await materialFixture()
  await db.transaction(async trx => {
    assert.equal(await store.getActiveRegistrationIdWithin(scope, trx), row.id)
    for (const mismatch of [{ tenantId: OTHER_TENANT }, { projectNo: 'other' }, { sheetId: 'other' }]) {
      assert.equal(await store.getActiveRegistrationIdWithin({ ...scope, ...mismatch }, trx), null)
    }
  })
  // Reject a mismatched row even if a host returns it despite the scoped predicates.
  for (const invalid of [null, { status: 'archived' }, { status: 'unknown' }, { tenant_id: OTHER_TENANT },
    { project_no: 'other' }, { sheet_id: 'other' }, { id: null }, { id: ' ' }, { id: 1 }]) {
    const trx = { async selectOneForUpdate() { return invalid && { ...row, ...invalid } } }
    assert.equal(await store.getActiveRegistrationIdWithin(scope, trx), null)
  }
})

test('keep: a missing transaction lock or failed read never falls back to an unlocked registration', async () => {
  const { db, store, scope } = await materialFixture()
  for (const trx of [undefined, null, {}, { selectOne: db.selectOne }, db]) {
    await expectStoreError(store.getActiveRegistrationIdWithin(scope, trx), 501, 'STOCK_PREP_REFRESH_STORE_UNAVAILABLE')
  }
  const failure = new Error('synthetic lock failure')
  const trx = { async selectOneForUpdate() { throw failure } }
  await assert.rejects(store.getActiveRegistrationIdWithin(scope, trx), error => error === failure)
  for (const field of ['tenantId', 'projectNo', 'sheetId']) {
    await expectStoreError(store.getActiveRegistrationIdWithin({ ...scope, [field]: ' ' }, trx),
      422, 'STOCK_PREPARATION_PROJECT_TARGET_SCOPE_INVALID')
  }
  assert.deepEqual(db.calls, [])
})

test('material change rules: lock, guarded update and audit, tenant-scoped readback, no public leakage or no-op bump', async () => {
  const { db, store, row, scope, request, audits } = await materialFixture()
  const initial = await store.getMaterialChangeRules(scope)
  const identity = { targetId: row.id, projectNo: 'MAT', sheetId: scope.sheetId }
  assert.deepEqual(initial, { ...identity, status: 'active', version: 0, rules: defaultMaterialChangeRules() })
  assert.deepEqual(await store.getMaterialChangeRules({ ...scope, includeHistory: true }), { ...initial, history: [] })
  initial.rules.active.name = 'mutated'
  assert.equal((await store.getMaterialChangeRules(scope)).rules.active.name, '标准设备')
  assert.equal((await store.updateMaterialChangeRules({ ...request, rules: defaultMaterialChangeRules() })).written, false)
  assert.equal(audits.length, 0)
  db.calls.length = 0
  const updated = await store.updateMaterialChangeRules(request)
  assert.deepEqual(updated, { ...identity, status: 'active', version: 1, rules: request.rules, written: true })
  assert.deepEqual(db.calls.map(call => call[0]), ['transaction', 'trx.isolation', 'trx.advisoryXactLock', 'trx.selectOneForUpdate', 'trx.updateRow'])
  assert.equal(db.calls[1][1], 'read committed')
  assert.equal(db.calls[2][1], PROJECT_TARGET_CREATE_LOCK_PREFIX + TENANT)
  assert.deepEqual(db.calls[4][2], {
    tenant_id: TENANT, project_no: scope.projectNo, id: row.id, sheet_id: scope.sheetId, status: 'active', material_change_rules_version: 0,
  })
  assert.deepEqual(db.calls[4][3], ['material_change_rules', 'material_change_rules_history', 'material_change_rules_version', 'updated_at'])
  assert.deepEqual(audits, [{ ...identity, version: 1 }])
  updated.rules.active.name = 'mutated'
  assert.deepEqual((await makeStore(db).getMaterialChangeRules(scope)).rules, request.rules)
  assert.ok(!JSON.stringify(await store.get(scope)).includes('方案 B'))
  assert.ok(!JSON.stringify(await store.list(scope)).includes('方案 B'))
  const reordered = { active: { ...request.rules.active, overrides: { added: 'auto', path_changed: 'warn' } }, saved: [] }
  assert.equal((await store.updateMaterialChangeRules({ ...request, rules: reordered, expectedVersion: 1 })).written, false)
  await expectStoreError(store.updateMaterialChangeRules(request), 409, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT')
  assert.equal(audits.length, 1)
  assert.equal(row.material_change_rules_version, 1)
  assert.deepEqual(row.material_change_rules_history, [])
})

test('material change rules: a save under the same plan name keeps the link to its shared plan, another plan ends it', async () => {
  const { db, store, row, scope, request, audits } = await materialFixture()
  const { active } = request.rules
  const other = { preset: 'spare', name: '方案 C', overrides: {} }
  const link = { material_rule_plan_id: 'srp_test', material_rule_plan_version: 2, material_rule_plan_digest: 'a'.repeat(64) }
  const unlinked = { material_rule_plan_id: null, material_rule_plan_version: null, material_rule_plan_digest: null }
  const ordinary = ['material_change_rules', 'material_change_rules_history', 'material_change_rules_version', 'updated_at']
  const save = async (origin, rules) => {
    Object.assign(row, { material_change_rules: { active, saved: [active, other] }, material_change_rules_version: 3, material_change_rules_history: [], ...origin })
    db.calls.length = 0
    audits.length = 0
    const { written } = await store.updateMaterialChangeRules({ ...request, expectedVersion: 3, rules })
    // The audit row says nothing about the link either way.
    assert.deepEqual(audits, written ? [{ targetId: row.id, projectNo: 'MAT', sheetId: scope.sheetId, version: 4 }] : [])
    const { material_rule_plan_id, material_rule_plan_version, material_rule_plan_digest } = row
    return [db.calls.find(call => call[0] === 'trx.updateRow')?.[3], { material_rule_plan_id, material_rule_plan_version, material_rule_plan_digest }]
  }
  const edited = { ...active, overrides: { added: 'must' } }
  for (const rules of [
    { active: edited, saved: [edited, other] }, { active: edited, saved: [active, other] }, { active, saved: [active] },
    { active: { ...active, name: active.name.toLowerCase() }, saved: [active, other] },
  ]) assert.deepEqual(await save(link, rules), [ordinary, link])
  assert.deepEqual(await save(link, { active, saved: [active, other] }), [undefined, link])
  const leaving = { active: other, saved: [active, other] }
  assert.deepEqual(await save(link, leaving), [[...ordinary, ...Object.keys(link)].sort(), unlinked])
  assert.deepEqual(await save(unlinked, leaving), [ordinary, unlinked])
  // The database must confirm that the link is gone.
  const transaction = db.transaction
  for (const column of Object.keys(link)) {
    db.transaction = fn => transaction(trx => fn({ ...trx, updateRow: async (_table, set) => [{ ...row, ...set, [column]: link[column] }] }))
    await expectStoreError(save(link, leaving), 500, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CORRUPT')
    assert.deepEqual(audits, [])
  }
})

test('material history: keep the last ten saved active plans including copy-only edits, never copies or v0', async () => {
  const { db, store, row, scope, request, audits } = await materialFixture()
  const read = () => makeStore(db).getMaterialChangeRules({ ...scope, includeHistory: true })
  const revisions = []
  for (let version = 1; version <= 13; version += 1) {
    const active = { ...request.rules.active, name: '方案 ' + (version === 12 ? 11 : version) }
    const saved = [{ ...active, name: '副本 ' + version }]
    const update = { ...request, expectedVersion: version - 1, rules: { active, saved } }
    const result = await store.updateMaterialChangeRules(update)
    assert.equal(result.version, version)
    assert.equal(result.written, true)
    assert.ok(!Object.hasOwn(result, 'history'))
    assert.deepEqual(row.material_change_rules_history, revisions.slice(0, 10))
    assert.deepEqual((await read()).history, revisions.slice(0, 10))
    revisions.unshift({ version, active })
  }
  const expected = revisions.slice(1, 11)
  assert.deepEqual(expected.map(entry => entry.version), [12, 11, 10, 9, 8, 7, 6, 5, 4, 3])
  assert.deepEqual(expected[0].active, expected[1].active)
  const { history, ...state } = await read()
  history[0].active.overrides.added = 'must'
  history[1].active.name = 'mutated'
  history.pop()
  assert.deepEqual((await read()).history, expected)
  for (const includeHistory of [undefined, false, 'true', 1]) {
    assert.deepEqual(await store.getMaterialChangeRules({ ...scope, includeHistory }), state)
  }
  const unchanged = { ...request, expectedVersion: 13, rules: state.rules }
  assert.deepEqual(await store.updateMaterialChangeRules(unchanged), { ...state, written: false })
  await expectStoreError(store.updateMaterialChangeRules({ ...unchanged, expectedVersion: 12 }), 409, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT')
  assert.deepEqual((await read()).history, expected)
  assert.equal(audits.length, 13)
  assert.doesNotMatch(JSON.stringify([audits, await store.get(scope), await store.list(scope)]), /方案|副本|overrides|history/)
})

test('material history: migration starts with an empty window and preserves only known revisions', async () => {
  const { store, row, scope, request } = await materialFixture()
  const read = () => store.getMaterialChangeRules({ ...scope, includeHistory: true })
  Object.assign(row, { material_change_rules_version: 8, material_change_rules: request.rules })
  assert.deepEqual((await read()).history, [])
  await store.updateMaterialChangeRules({ ...request, expectedVersion: 8, rules: defaultMaterialChangeRules() })
  const expected = [{ version: 8, active: request.rules.active }]
  assert.deepEqual((await read()).history, expected)
  await store.archive({ ...scope, expectedTargetId: row.id })
  assert.deepEqual((await read()).history, expected)
  await expectStoreError(store.updateMaterialChangeRules({ ...request, expectedVersion: 9 }), 409, 'STOCK_PREPARATION_PROJECT_ARCHIVED')
  await store.restore({ ...scope, expectedTargetId: row.id })
  await store.updateMaterialChangeRules({ ...request, expectedVersion: 9 })
  assert.deepEqual((await read()).history, [{ version: 9, active: defaultMaterialChangeRules().active }, ...expected])
})

test('material history: missing schema or invalid history blocks only history reads and changed saves', async () => {
  const { db, store, row, scope, request, audits } = await materialFixture()
  const { active } = request.rules
  const entry = version => ({ version, active })
  const corrupt = 'STOCK_PREP_MATERIAL_CHANGE_RULES_CORRUPT'
  const read = () => store.getMaterialChangeRules({ ...scope, includeHistory: true })
  delete row.material_change_rules_history
  assert.equal((await store.getMaterialChangeRules(scope)).version, 0)
  await expectStoreError(read(), 501, 'STOCK_PREP_MATERIAL_CHANGE_RULES_UNAVAILABLE')
  await expectStoreError(store.updateMaterialChangeRules(request), 501, 'STOCK_PREP_MATERIAL_CHANGE_RULES_UNAVAILABLE')
  row.material_change_rules_history = [entry(-1)]
  await expectStoreError(read(), 500, corrupt)
  Object.assign(row, { material_change_rules_version: 1, material_change_rules: request.rules, material_change_rules_history: [entry(0)] })
  await expectStoreError(read(), 500, corrupt)
  row.material_change_rules_version = 12
  const current = await store.getMaterialChangeRules(scope)
  for (const invalid of [
    null, {}, '[]', [null], new Array(1), [Object.create(entry(11))], [entry('11')], [entry(11.5)],
    [entry(12)], [entry(10)], [entry(11), entry(9)], [entry(11), entry(11)], [entry(11), entry(12)],
    Array.from({ length: 11 }, (_, index) => entry(11 - index)),
    [{ version: 11 }], [{ ...entry(11), saved: [] }], [{ ...entry(11), tenantId: 'test-sentinel' }],
    [{ version: 11, active: { ...active, hidden: 'test-sentinel' } }],
    [entry(11), { version: 10, active: { ...active, overrides: { quantity_changed: 'auto' } } }],
  ]) {
    row.material_change_rules_history = invalid
    assert.deepEqual(await store.getMaterialChangeRules(scope), current)
    const error = await expectStoreError(read(), 500, corrupt)
    assert.doesNotMatch(error.message + JSON.stringify(error), /test-sentinel|方案/)
    assert.deepEqual(await store.updateMaterialChangeRules({ ...request, expectedVersion: 12 }), { ...current, written: false })
    const save = store.updateMaterialChangeRules({ ...request, expectedVersion: 12, rules: defaultMaterialChangeRules() })
    await expectStoreError(save, 500, corrupt)
    assert.equal(row.material_change_rules_history, invalid)
  }
  assert.equal(db.calls.some(call => call[0] === 'trx.updateRow'), false)
  assert.deepEqual(audits, [])
})

test('material change rules: reject cross-tenant, wrong sheet, archive, recreated registration, and lost CAS', async () => {
  const { db, store, row, scope, request, audits } = await materialFixture()
  for (const other of [{ tenantId: OTHER_TENANT }, { projectNo: 'another' }, { sheetId: 'wrong' }]) {
    await expectStoreError(store.getMaterialChangeRules({ ...scope, ...other }), 409, 'STOCK_PREPARATION_PROJECT_ABSENT')
    await expectStoreError(store.getMaterialChangeRules({ ...scope, ...other, includeHistory: true }), 409, 'STOCK_PREPARATION_PROJECT_ABSENT')
  }
  await expectStoreError(store.updateMaterialChangeRules({ ...request, tenantId: OTHER_TENANT }), 409, 'STOCK_PREPARATION_PROJECT_ABSENT')
  await expectStoreError(store.updateMaterialChangeRules({ ...request, expectedTargetId: 'retired' }), 409, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT')
  await store.archive({ ...scope, expectedTargetId: row.id })
  assert.equal((await store.getMaterialChangeRules(scope)).status, 'archived')
  await expectStoreError(store.updateMaterialChangeRules(request), 409, 'STOCK_PREPARATION_PROJECT_ARCHIVED')
  await store.restore({ ...scope, expectedTargetId: row.id })
  const transaction = db.transaction
  db.transaction = fn => transaction(trx => fn({ ...trx, updateRow: async () => [] }))
  await expectStoreError(store.updateMaterialChangeRules(request), 409, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT')
  assert.equal(row.material_change_rules_version, 0)
  assert.equal(audits.length, 0)
})

test('material history: a stale UPDATE RETURNING row cannot be audited as a successful save', async () => {
  const { db, store, row, request, audits } = await materialFixture()
  Object.assign(row, { material_change_rules_version: 4, material_change_rules: request.rules })
  const transaction = db.transaction
  for (const stale of ['material_change_rules_history', 'material_change_rules_version', 'material_change_rules']) {
    db.transaction = fn => transaction(trx => fn({
      ...trx,
      updateRow: async (_table, set) => [{ ...row, ...set, [stale]: row[stale] }],
    }))
    const save = store.updateMaterialChangeRules({ ...request, expectedVersion: 4, rules: defaultMaterialChangeRules() })
    await expectStoreError(save, 500, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CORRUPT')
  }
  for (const patch of [{ id: 'other' }, { sheet_id: 'other' }, { tenant_id: OTHER_TENANT }, { project_no: 'other' }, { status: 'archived' }]) {
    db.transaction = fn => transaction(trx => fn({
      ...trx,
      updateRow: async (_table, set) => [{ ...row, ...set, ...patch }],
    }))
    const save = store.updateMaterialChangeRules({ ...request, expectedVersion: 4, rules: defaultMaterialChangeRules() })
    await expectStoreError(save, 500, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CORRUPT')
  }
  assert.deepEqual(row.material_change_rules_history, [])
  assert.deepEqual(audits, [])
})

test('material change rules: pre-migration and corrupt rows fail closed only at the new boundary, invalid requests do no IO', async () => {
  const { db, store, row, scope, request } = await materialFixture()
  for (const patch of [{ rules: null }, { expectedTargetId: ' ' }, { expectedVersion: '0' }, { expectedVersion: -1 }, { expectedVersion: 0.5 }]) {
    await expectStoreError(store.updateMaterialChangeRules({ ...request, ...patch }), 400, 'STOCK_PREP_MATERIAL_CHANGE_RULES_INVALID')
  }
  await expectStoreError(store.updateMaterialChangeRules({ ...request, onUpdated: undefined }), 501, 'STOCK_PREP_MATERIAL_CHANGE_RULES_UNAVAILABLE')
  assert.equal(db.calls.length, 0)
  delete row.material_change_rules
  delete row.material_change_rules_version
  assert.equal((await store.get(scope)).sheetId, scope.sheetId)
  await expectStoreError(store.getMaterialChangeRules(scope), 501, 'STOCK_PREP_MATERIAL_CHANGE_RULES_UNAVAILABLE')
  await expectStoreError(store.updateMaterialChangeRules(request), 501, 'STOCK_PREP_MATERIAL_CHANGE_RULES_UNAVAILABLE')
  Object.assign(row, { material_change_rules: { secret: 'test-sentinel' }, material_change_rules_version: 1 })
  const error = await expectStoreError(store.getMaterialChangeRules(scope), 500, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CORRUPT')
  assert.ok(!JSON.stringify(error).includes('test-sentinel'))
})

test('material change rules: the audit uses the very same transaction and rejection rolls back the settings', async () => {
  const { db, store, row, request } = await materialFixture()
  const transaction = db.transaction
  let inside
  db.transaction = fn => transaction(async trx => {
    const original = { ...row }
    inside = trx
    try { return await fn(trx) } catch (error) { Object.assign(row, original); throw error }
    finally { inside = null }
  })
  await assert.rejects(store.updateMaterialChangeRules({
    ...request,
    onUpdated: async trx => {
      assert.equal(trx, inside)
      assert.equal(row.material_change_rules_version, 1)
      throw new Error('audit failed')
    },
  }), /audit failed/)
  assert.equal(row.material_change_rules_version, 0)
  assert.equal(row.material_change_rules, null)
  assert.deepEqual(row.material_change_rules_history, [])
  await store.updateMaterialChangeRules(request)
  const before = structuredClone(row)
  await assert.rejects(store.updateMaterialChangeRules({
    ...request, expectedVersion: 1, rules: defaultMaterialChangeRules(),
    onUpdated: async trx => {
      assert.equal(trx, inside)
      assert.deepEqual(row.material_change_rules_history, [{ version: 1, active: request.rules.active }])
      throw new Error('audit failed')
    },
  }), /audit failed/)
  assert.deepEqual(row, before)
})

// S3 follow-ups 2 (item 5): the fail-closed runner (support/fail-closed-suite-runner.cjs) — the same per-test loop
// and output lines, plus the exit sentinel and the per-test timeout: a hung test can never end this suite with exit 0.
require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('stock-preparation-project-target-store.test.cjs', tests, { passLine: '✓ stock-preparation-project-target-store' })
