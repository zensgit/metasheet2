'use strict'

// #3751 stock-prep MVP W5b (#3890) — values-free audit store. Covered:
//   (a) append happy path — row shape (snake_case columns, scoped table), returned id;
//   (b) closed action vocabulary — all 9 accepted, unknown refused 422 (never stored);
//   (c) tenantId required fail-closed;
//   (d) STRUCTURAL values-free gate — long strings, strings with spaces (drawing-number shaped),
//       URL-shaped strings, arrays, deep nesting all refused; the thrown error carries the offending
//       PATH only, never the value; enum-shaped scalars + numeric count maps pass;
//   (e) list — tenant/project/action filters, bounded limit clamp, public entry mapping, unknown
//       action filter refused.

const assert = require('node:assert/strict')
const path = require('node:path')
const { createDb, MAX_KEPT_HOLD_IDS, MAX_OPEN_HOLD_IDS } = require('../lib/db.cjs')
const { READ_CEILINGS } = require('../lib/stock-preparation-continuation-store.cjs')
const { HOLD_PAGE_LIMIT_MAX, REFRESH_DECISION_AUDIT } = require('../lib/stock-preparation-refresh-decisions.cjs')

const {
  createStockPreparationAuditStore,
  StockPreparationAuditError,
  STOCK_PREP_AUDIT_ACTIONS,
  AUDIT_TABLE,
  __internals: { MAX_LIST_LIMIT },
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-audit-store.cjs'))

const SECRET = 'SECRET W4B值 7f2/x'

let passed = 0
let failed = 0
const failures = []

function run(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1
    })
    .catch((error) => {
      failed += 1
      failures.push({ name, error })
      console.error(`FAIL: ${name}`)
      console.error(error && error.stack ? error.stack : error)
    })
}

function makeDb() {
  const inserted = []
  const selects = []
  return {
    inserted,
    selects,
    async insertOne(table, row) {
      inserted.push({ table, row: { ...row } })
      return { ...row }
    },
    async select(table, options) {
      selects.push({ table, options })
      return inserted.filter((entry) => entry.table === table).map((entry) => ({ ...entry.row, created_at: 't0' }))
    },
  }
}

function newStore() {
  const db = makeDb()
  let seq = 0
  const store = createStockPreparationAuditStore({ db, idGenerator: () => `audit_${++seq}` })
  return { db, store }
}

async function expectAuditError(promise, code) {
  let caught = null
  try {
    await promise
  } catch (error) {
    caught = error
  }
  assert.ok(caught, 'expected an error')
  assert.ok(caught instanceof StockPreparationAuditError, `expected audit error, got ${caught && caught.name}`)
  assert.equal(caught.code, code)
  return caught
}

async function main() {
  await run('append writes a scoped snake_case row and returns the id', async () => {
    const { db, store } = newStore()
    const result = await store.append({
      tenantId: 'tenant_1',
      workspaceId: 'ws_1',
      projectId: 'proj_1',
      action: 'mapping_confirm',
      subjectId: 'stockprep_mapping_abc123',
      mode: 'confirmed',
      actor: 'user_admin_1',
      detail: { persisted: true },
    })
    assert.equal(result.id, 'audit_1')
    assert.equal(db.inserted.length, 1)
    const { table, row } = db.inserted[0]
    assert.equal(table, AUDIT_TABLE)
    assert.equal(row.tenant_id, 'tenant_1')
    assert.equal(row.project_id, 'proj_1')
    assert.equal(row.action, 'mapping_confirm')
    assert.equal(row.subject_id, 'stockprep_mapping_abc123')
    assert.equal(row.mode, 'confirmed')
    assert.equal(row.actor, 'user_admin_1')
    assert.deepEqual(row.detail, { persisted: true })
  })

  await run('every vocabulary action is accepted; an unknown action is refused and never stored', async () => {
    const { db, store } = newStore()
    for (const action of STOCK_PREP_AUDIT_ACTIONS) {
      await store.append({ tenantId: 'tenant_1', action, detail: { count: 1 } })
    }
    assert.equal(db.inserted.length, STOCK_PREP_AUDIT_ACTIONS.length)
    await expectAuditError(store.append({ tenantId: 'tenant_1', action: 'bogus_action' }), 'AUDIT_ACTION_INVALID')
    await expectAuditError(store.append({ tenantId: 'tenant_1' }), 'AUDIT_ACTION_INVALID')
    assert.equal(db.inserted.length, STOCK_PREP_AUDIT_ACTIONS.length, 'refused actions never reach the table')
  })

  await run('tenantId is required fail-closed', async () => {
    const { db, store } = newStore()
    await expectAuditError(store.append({ action: 'generation_run' }), 'AUDIT_CONFIG_INVALID')
    assert.equal(db.inserted.length, 0)
  })

  await run('structural values-free gate refuses unshaped values and never echoes them', async () => {
    const { db, store } = newStore()
    const base = { tenantId: 'tenant_1', action: 'generation_run' }
    for (const [label, detail] of [
      ['string with spaces (drawing-number shaped)', { note: SECRET }],
      ['overlong string', { token: 'x'.repeat(81) }],
      ['URL-shaped string', { endpoint: 'https://internal.example.com/x' }],
      ['array value', { list: ['a', 'b'] }],
      ['deep nesting', { outer: { inner: { deep: 1 } } }],
      ['nested non-numeric', { counts: { open: 'many' } }],
      ['non-object detail', 'just-a-string'],
      ['unshaped KEY', { [`bad key ${SECRET}`]: 1 }],
      ['NaN number', { count: NaN }],
      ['Infinity number', { count: Infinity }],
      ['negative Infinity nested', { counts: { open: -Infinity } }],
    ]) {
      const error = await expectAuditError(store.append({ ...base, detail }), label === 'non-object detail' ? 'AUDIT_DETAIL_INVALID' : 'AUDIT_DETAIL_INVALID')
      assert.ok(!JSON.stringify({ message: error.message, details: error.details }).includes(SECRET), `${label}: error must not echo the value`)
    }
    assert.equal(db.inserted.length, 0, 'nothing unshaped ever reaches the table')
    // shaped payloads pass: enum scalars, booleans, numbers, one-level numeric count maps.
    await store.append({ ...base, detail: { status: 'partial', ready: false, linesCreated: 3, byType: { missing_mapping: 2, unit_missing: 1 } } })
    assert.equal(db.inserted.length, 1)
  })

  // WHICH COLUMNS THE SHAPE GATE MAY GOVERN — and why applying it to the rest was a fail-closed bug.
  //
  // The gate exists so a values-free trail stays values-free. But a shape gate is only safe on a
  // column whose contents the SERVER generates. Round 2 of this PR applied it to all five nullable
  // TEXT columns, including the two that carry CALLER and CUSTOMER data, and that turned a
  // values-free guarantee into an availability bug in two directions:
  //
  //   * project_id is where the export route stamps the customer's own projectNo — deliberately,
  //     it is that route's subject. A customer whose project numbers contain a Chinese character, a
  //     space or a slash is not exotic; with the gate on that column their export 422s. The workbook
  //     they came for is refused to protect a trail from a value the trail is SUPPOSED to carry.
  //   * eight write routes append AFTER their effect. A 422 there does not prevent anything — the
  //     write already happened — it only destroys the audit row that was supposed to record it. The
  //     gate would convert "audited write" into "unaudited write plus an error", which is strictly
  //     worse than the thing it was guarding against.
  //
  // So the gate is confined to the columns the SERVER controls and that are closed by construction:
  // `mode` (a closed enum, chosen from a frozen set in code) and `subject_id` (a content handle).
  // `project_id`, `workspace_id` and `actor` go back to `optionalString`. The values-free property
  // for those is kept where it belongs and where it can be kept without refusing real work — AT THE
  // ROUTES, which no longer forward a caller's raw `?workspaceId` at all.
  await run('the shape gate governs the SERVER-generated columns, and only those', async () => {
    const { db, store } = newStore()
    const base = { tenantId: 'tenant_1', action: 'generation_run' }

    // GATED: mode and subject_id. Both are server-chosen, so a non-conforming value is a bug in this
    // repository, not a customer's data — fail closed, name the column, never echo the value.
    for (const column of ['subjectId', 'mode']) {
      const error = await expectAuditError(store.append({ ...base, [column]: SECRET }), 'AUDIT_FIELD_INVALID')
      assert.ok(
        !JSON.stringify(error.details || {}).includes(SECRET),
        `${column}: the refusal must name the column, never echo the value`,
      )
      assert.equal(error.details && error.details.field, column, `${column}: the offending column is named`)
      await expectAuditError(store.append({ ...base, [column]: 'x'.repeat(81) }), 'AUDIT_FIELD_INVALID')
      await expectAuditError(store.append({ ...base, [column]: 'has space' }), 'AUDIT_FIELD_INVALID')
    }
    assert.equal(db.inserted.length, 0, 'a refused server-generated value never reaches the table')

    // NOT GATED: the columns that carry caller/customer data. A free-text projectNo is exactly what
    // the export route stamps, and refusing it would refuse the export.
    for (const [column, value] of [
      ['projectId', '示例乙型 / EX0-2000'],
      ['workspaceId', 'my workspace (2026)'],
      ['actor', 'ops.lead+beiliao@example.com'],
      ['actor', '张三'],
    ]) {
      const before = db.inserted.length
      await store.append({ ...base, [column]: value })
      assert.equal(
        db.inserted.length,
        before + 1,
        `${column}: a caller/customer value must be STORED, not refused — the gate here would only `
        + 'destroy the audit row of work that already happened',
      )
      const row = db.inserted[db.inserted.length - 1].row
      const stored = column === 'projectId' ? row.project_id : (column === 'workspaceId' ? row.workspace_id : row.actor)
      assert.equal(stored, value, `${column}: stored verbatim`)
    }

    // And the shapes real call sites pass still go through.
    await store.append({
      ...base,
      workspaceId: 'workspace-default',
      projectId: 'tenant_1:integration-core',
      subjectId: 'sha16:0000000000000001',
      mode: 'created',
      actor: 'ops.lead@example.com',
    })
    await store.append({ ...base })
  })

  await run('list filters by tenant/action/project, clamps limit, and maps public entries', async () => {
    const { db, store } = newStore()
    await store.append({ tenantId: 'tenant_1', projectId: 'proj_1', action: 'unit_confirm', subjectId: 'rule_1', mode: 'created', actor: 'user_admin_1', detail: { persisted: true } })
    const result = await store.list({ tenantId: 'tenant_1', projectId: 'proj_1', action: 'unit_confirm', limit: 99999 })
    assert.equal(result.rowCount, 1)
    const entry = result.entries[0]
    assert.deepEqual(
      Object.keys(entry).sort(),
      ['action', 'actor', 'createdAt', 'detail', 'id', 'mode', 'projectId', 'subjectId', 'tenantId', 'workspaceId'],
    )
    assert.equal(entry.action, 'unit_confirm')
    const call = db.selects[0]
    assert.equal(call.table, AUDIT_TABLE)
    assert.deepEqual(call.options.where, { tenant_id: 'tenant_1', action: 'unit_confirm', project_id: 'proj_1' })
    // NIT (review #4029): workspaceId is a real filter, not a dead allowlist key.
    await store.list({ tenantId: 'tenant_1', workspaceId: 'ws_9' })
    assert.deepEqual(db.selects[1].options.where, { tenant_id: 'tenant_1', workspace_id: 'ws_9' })
    assert.equal(call.options.limit, MAX_LIST_LIMIT, 'limit clamps to the bound')
    await expectAuditError(store.list({ tenantId: 'tenant_1', action: 'bogus' }), 'AUDIT_ACTION_INVALID')
    await expectAuditError(store.list({}), 'AUDIT_CONFIG_INVALID')
  })

  await run('(f) appendWithin (pre-enable hardening F-4(c)): the SAME row on the caller\'s transaction handle, never on the store db; the same gates; no handle ⇒ 500 before anything', async () => {
    const { db, store } = newStore()
    const trxInserted = []
    const trx = { async insertOne(table, row) { trxInserted.push({ table, row: { ...row } }); return { ...row } } }
    const entry = { tenantId: 'tenant_1', projectId: 'proj_1', action: 'project_pilot_enable', subjectId: 'sheet_syn_1', mode: 'enabled', actor: 'u_1', detail: { readinessVersion: 2, generationBumped: true } }
    const within = await store.appendWithin(trx, entry)
    assert.deepEqual(within, { id: 'audit_1', action: 'project_pilot_enable' })
    assert.equal(db.inserted.length, 0, 'nothing on the store db: the row rides the caller\'s transaction')
    assert.equal(trxInserted.length, 1)
    assert.equal(trxInserted[0].table, AUDIT_TABLE)
    // Byte-identical to what `append` stores for the same entry (same id sequence position aside).
    await store.append(entry)
    assert.deepEqual({ ...trxInserted[0].row, id: null }, { ...db.inserted[0].row, id: null })
    // The same gates refuse on the transaction path too, before the insert.
    await expectAuditError(store.appendWithin(trx, { ...entry, action: 'bogus' }), 'AUDIT_ACTION_INVALID')
    await expectAuditError(store.appendWithin(trx, { ...entry, detail: { note: SECRET } }), 'AUDIT_DETAIL_INVALID')
    await expectAuditError(store.appendWithin(trx, { ...entry, tenantId: '' }), 'AUDIT_CONFIG_INVALID')
    assert.equal(trxInserted.length, 1, 'a refused row is never inserted')
    for (const bad of [null, undefined, {}, { insertOne: 'no' }]) {
      const caught = await expectAuditError(store.appendWithin(bad, entry), 'AUDIT_TRANSACTION_INVALID')
      assert.equal(caught.status, 500)
    }
    assert.equal(db.inserted.length, 1, 'a missing handle never falls back to the store db')
  })

  await run('kept hold projection is bounded before SQL, rejects malformed ids without echoing values and has no legacy list fallback', async () => {
    assert.equal(MAX_KEPT_HOLD_IDS, HOLD_PAGE_LIMIT_MAX)
    const legacy = newStore()
    assert.equal(legacy.store.listKeptHoldIds, undefined)
    const calls = []
    const db = createDb({ database: { async query(sql, params) {
      calls.push({ sql, params })
      return [{ subject_id: 'hold_49' }, { subject_id: 'hold_0' }, { subject_id: 'hold_0' }]
    } } })
    const store = createStockPreparationAuditStore({ db })
    const tenantId = 'tenant_1'
    assert.deepEqual(await store.listKeptHoldIds({ tenantId, holdIds: [] }), [])
    await expectAuditError(store.listKeptHoldIds({ tenantId: ' ', holdIds: ['hold_1'] }), 'AUDIT_CONFIG_INVALID')
    for (const holdIds of [undefined, 'hold_1', [null], [123], [''], [' hold_1'], ['x'.repeat(81)], [SECRET], Array(51).fill('hold_1')]) {
      const err = await expectAuditError(store.listKeptHoldIds({ tenantId, holdIds }), 'AUDIT_FIELD_INVALID')
      assert.ok(!JSON.stringify(err).includes(SECRET))
      assert.ok(!err.message.includes(SECRET))
    }
    assert.deepEqual(calls, [])
    const page = Array.from({ length: HOLD_PAGE_LIMIT_MAX }, (_, i) => `hold_${i}`)
    assert.deepEqual(await store.listKeptHoldIds({ tenantId, holdIds: page }), ['hold_0', 'hold_49'])
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].params, [tenantId, ...page])
    assert.match(calls[0].sql, /\$50, \$51\)$/)
    assert.ok(calls[0].sql.includes(`"action" = '${REFRESH_DECISION_AUDIT.decisionAction}'`))
    assert.ok(calls[0].sql.includes(`"mode" = '${REFRESH_DECISION_AUDIT.modes.kept}'`))
  })

  await run('kept hold projection preserves page order, accepts wrapped rows and distinguishes failed reads from empty history', async () => {
    const db = makeDb()
    const page = { tenantId: 'tenant_1', holdIds: ['hold_b', 'hold_a', 'hold_b'] }
    db.selectKeptHoldSubjects = async (input) => {
      assert.deepEqual(input, { tenantId: 'tenant_1', holdIds: ['hold_b', 'hold_a'] })
      return { rows: [{ subject_id: 'hold_a' }, { subject_id: 'hold_b' }] }
    }
    const store = createStockPreparationAuditStore({ db })
    assert.deepEqual(await store.listKeptHoldIds(page), ['hold_b', 'hold_a'])
    db.selectKeptHoldSubjects = async () => []
    assert.deepEqual(await store.listKeptHoldIds(page), [])
    for (const malformed of [undefined, { rows: null }, [{}], [{ subject_id: null }], [{ subject_id: 'off_page' }]]) {
      db.selectKeptHoldSubjects = async () => malformed
      await expectAuditError(store.listKeptHoldIds(page), 'AUDIT_READ_INVALID')
    }
    db.selectKeptHoldSubjects = async () => { throw new Error('synthetic read failure') }
    await assert.rejects(store.listKeptHoldIds(page), /synthetic read failure/)
    assert.deepEqual(db.selects, [])
    assert.deepEqual(db.inserted, [])
  })

  await run('project projections require a complete bounded set and never fall back to a page', async () => {
    assert.equal(MAX_OPEN_HOLD_IDS, READ_CEILINGS.hold)
    assert.equal(newStore().store.countKeptOpenHolds, undefined)
    assert.equal(newStore().store.listKeptOpenHoldIds, undefined)
    const scope = { tenantId: 'tenant_1', sheetId: 'sheet_1', projectNo: '项目 A / 02' }
    const db = makeDb()
    const calls = []
    db.countKeptOpenHolds = async input => { calls.push(input); return input.holdIds.length }
    db.listKeptOpenHoldIds = async input => { calls.push(input); return [...input.holdIds].reverse() }
    const store = createStockPreparationAuditStore({ db })
    const page = Array.from({ length: MAX_OPEN_HOLD_IDS }, (_, i) => `hold_${i}`)
    for (const holdIds of [[], page]) {
      const input = { ...scope, holdIds }
      assert.equal(await store.countKeptOpenHolds({ ...input, detail: SECRET }), holdIds.length)
      assert.deepEqual(calls.at(-1), input)
      assert.deepEqual(await store.listKeptOpenHoldIds({ ...input, detail: SECRET }), holdIds)
      assert.deepEqual(calls.at(-1), input)
    }
    for (const invalid of [
      null, {}, ...['tenantId', 'sheetId', 'projectNo'].map(key => ({ ...scope, [key]: ' ', holdIds: [] })),
      ...[undefined, 'id', [null], [1], [''], [' hold_1'], ['x'.repeat(81)], [SECRET], ['a', 'a'],
        Array(1), [...page, 'extra']].map(holdIds => ({ ...scope, holdIds })),
    ]) {
      for (const project of [store.countKeptOpenHolds, store.listKeptOpenHoldIds]) {
        const err = await expectAuditError(project(invalid), 'AUDIT_FIELD_INVALID')
        assert.equal(err.status, 422)
        assert.ok(!err.message.includes(SECRET) && !JSON.stringify(err).includes(SECRET))
      }
    }
    assert.equal(calls.length, 4)
    for (const bad of [null, '0', -1, 1.5, 2, NaN, [], { kept_count: 1 }, new Error(SECRET)]) {
      db.countKeptOpenHolds = async () => { if (bad instanceof Error) throw bad; return bad }
      const err = await expectAuditError(store.countKeptOpenHolds({ ...scope, holdIds: ['a'] }), 'AUDIT_READ_INVALID')
      assert.ok(!err.message.includes(SECRET) && !JSON.stringify(err).includes(SECRET))
    }
    assert.deepEqual(db.selects, [])
    assert.deepEqual(db.inserted, [])
  })

  await run('the internal filter rejects malformed projections and driver errors without echoing values', async () => {
    const db = makeDb()
    const scope = { tenantId: 't1', sheetId: 's1', projectNo: SECRET, holdIds: ['b', 'a'] }
    db.countKeptOpenHolds = async () => 0
    db.selectKeptHoldSubjects = async () => []
    assert.equal(createStockPreparationAuditStore({ db }).listKeptOpenHoldIds, undefined)
    db.listKeptOpenHoldIds = async () => []
    const store = createStockPreparationAuditStore({ db })
    assert.deepEqual(await store.listKeptOpenHoldIds(scope), [])
    for (const bad of [
      null, 'a', 0, { rows: ['a'] }, [null], Array(1), [{ kept_id: 'a' }], ['a', 'a'],
      ['a', 'b', 'extra'], ['a', SECRET], new Error(SECRET),
    ]) {
      db.listKeptOpenHoldIds = async () => { if (bad instanceof Error) throw bad; return bad }
      const err = await expectAuditError(store.listKeptOpenHoldIds(scope), 'AUDIT_READ_INVALID')
      assert.equal(err.status, 503)
      assert.ok(!err.message.includes(SECRET) && !JSON.stringify(err).includes(SECRET))
    }
    assert.deepEqual(db.selects, [])
    assert.deepEqual(db.inserted, [])
  })

  // On Node builds with built-in SQLite, execute the actual statement against a synthetic
  // pre-index table as well. Node 18 still runs the parameter and projection contracts above.
  const sqlite = process.getBuiltinModule?.('node:sqlite')
  if (sqlite) await run('single-statement projections check the exact live set and isolate sheet, project, tenant and audit mode', async () => {
    const memory = new sqlite.DatabaseSync(':memory:')
    try {
      memory.exec(`CREATE TABLE integration_stock_prep_refresh_hold (
        id TEXT PRIMARY KEY, tenant_id TEXT, sheet_id TEXT, project_no TEXT, status TEXT
      );
      CREATE TABLE integration_stock_prep_audit (tenant_id TEXT, action TEXT, mode TEXT, subject_id TEXT);`)
      const insert = memory.prepare('INSERT INTO integration_stock_prep_refresh_hold VALUES (?, ?, ?, ?, ?)')
      const keep = memory.prepare('INSERT INTO integration_stock_prep_audit VALUES (?, ?, ?, ?)')
      const { decisionAction, readAction, modes } = REFRESH_DECISION_AUDIT
      const scope = { tenantId: 't1', sheetId: 's1', projectNo: '项目 A / 02' }
      const holdIds = ['a', 'b', 'c', 'd']
      for (const [id, tenant = 't1', sheet = 's1', project = scope.projectNo, status = 'open'] of [
        ...holdIds.map(id => [id]), ['foreign', 't2'], ['other_sheet', 't1', 's2'], ['other_project', 't1', 's1', 'p2'],
        ['resolved', 't1', 's1', scope.projectNo, 'resolved'], ['obsolete', 't1', 's1', scope.projectNo, 'superseded'],
      ]) insert.run(id, tenant, sheet, project, status)
      for (const id of ['a', 'a', 'other_project', 'other_sheet', 'resolved', 'obsolete', 'foreign']) keep.run('t1', decisionAction, modes.kept, id)
      keep.run('t2', decisionAction, modes.kept, 'b')
      keep.run('t1', readAction, modes.kept, 'c')
      keep.run('t1', decisionAction, modes.confirmed, 'd')
      const results = []
      const db = createDb({ database: { async query(sql, params) {
        const rows = memory.prepare(sql).all(Object.fromEntries(params.map((value, i) => [`$${i + 1}`, value])))
        results.push(rows.map(row => ({ ...row })))
        return rows
      } } })
      const store = createStockPreparationAuditStore({ db })
      const count = (ids, overrides = {}) => store.countKeptOpenHolds({ ...scope, holdIds: ids, ...overrides })
      const list = (ids, overrides = {}) => store.listKeptOpenHoldIds({ ...scope, holdIds: ids, ...overrides })
      assert.equal(await count([...holdIds].reverse()), 1)
      assert.equal(await count([], { projectNo: 'empty' }), 0)
      assert.equal(await count(['foreign'], { tenantId: 't2' }), 0)
      assert.deepEqual(results, [[{ kept_count: 1 }], [{ kept_count: 0 }], [{ kept_count: 0 }]])
      assert.deepEqual(await list(holdIds), ['a'])
      assert.deepEqual(await list([], { projectNo: 'empty' }), [])
      assert.deepEqual(await list(['foreign'], { tenantId: 't2' }), [])
      assert.deepEqual(await list(['other_sheet'], { sheetId: 's2' }), ['other_sheet'])
      assert.deepEqual(results.slice(3), [
        [{ kept_count: 1, kept_id: 'a' }], [{ kept_count: 0, kept_id: null }],
        [{ kept_count: 0, kept_id: null }], [{ kept_count: 1, kept_id: 'other_sheet' }],
      ])
      const staleStart = results.length
      const invalidSets = [[], ['a'], [...holdIds, 'extra'],
        ...['resolved', 'obsolete', 'other_sheet', 'other_project', 'foreign'].map(id => ['a', 'b', 'c', id])]
      for (const ids of invalidSets) {
        await expectAuditError(count(ids), 'AUDIT_READ_INVALID')
        await expectAuditError(list(ids), 'AUDIT_READ_INVALID')
      }
      memory.exec("UPDATE integration_stock_prep_refresh_hold SET status = 'superseded' WHERE id = 'a'")
      insert.run('replacement', 't1', 's1', scope.projectNo, 'open')
      await expectAuditError(count(holdIds), 'AUDIT_READ_INVALID')
      await expectAuditError(list(holdIds), 'AUDIT_READ_INVALID')
      assert.deepEqual(results.slice(staleStart), Array((invalidSets.length + 1) * 2).fill([]),
        'moved sets yield no rows, even at equal cardinality')
      assert.equal(await count(['replacement', 'b', 'c', 'd']), 0)
      assert.deepEqual(await list(['replacement', 'b', 'c', 'd']), [])

      // Complete project at the governance ceiling. The page limit stays at 50.
      const large = Array.from({ length: MAX_OPEN_HOLD_IDS }, (_, index) => `large_${index}`)
      for (const id of large) insert.run(id, 't1', 's1', 'large', 'open')
      for (const id of [large[0], large.at(-1)]) keep.run('t1', decisionAction, modes.kept, id)
      const before = results.length
      assert.equal(await count(large, { projectNo: 'large' }), 2)
      assert.deepEqual(results.slice(before), [[{ kept_count: 2 }]])
      const kept = large.slice(-HOLD_PAGE_LIMIT_MAX - 1)
      for (const id of kept) keep.run('t1', decisionAction, modes.kept, id)
      const expected = [large[0], ...kept].reverse()
      assert.deepEqual(await list([...large].reverse(), { projectNo: 'large' }), expected)
      assert.equal(results.length, before + 2, 'one query for all matching ids across pages')
      assert.equal(results.at(-1).length, expected.length)
      await expectAuditError(store.listKeptHoldIds({ tenantId: 't1', holdIds: kept }), 'AUDIT_FIELD_INVALID')
      insert.run('over_limit', 't1', 's1', 'large', 'open')
      await expectAuditError(list(large, { projectNo: 'large' }), 'AUDIT_READ_INVALID')
    } finally {
      memory.close()
    }
  })
  if (sqlite) await run('one real query isolates tenant, action, mode and page even with repeated keeps', async () => {
    const memory = new sqlite.DatabaseSync(':memory:')
    try {
      memory.exec(`CREATE TABLE integration_stock_prep_audit (
        tenant_id TEXT, action TEXT, mode TEXT, subject_id TEXT, actor TEXT, detail TEXT
      )`)
      const insert = memory.prepare('INSERT INTO integration_stock_prep_audit VALUES (?, ?, ?, ?, ?, ?)')
      const { decisionAction, readAction, modes } = REFRESH_DECISION_AUDIT
      for (const [id, tenant = 't1', action = decisionAction, mode = modes.kept] of [
        ['hold_a'], ['hold_a'], ['hold_b', 't2'], ['hold_c', 't1', readAction],
        ['hold_d', 't1', decisionAction, modes.confirmed], ['off_page'], [null],
      ]) insert.run(tenant, action, mode, id, SECRET, SECRET)
      let count = 0
      const db = createDb({ database: { async query(sql, params) {
        count += 1
        const rows = memory.prepare(sql).all(Object.fromEntries(params.map((value, i) => [`$${i + 1}`, value])))
        assert.deepEqual(rows.map((row) => ({ ...row })), [{ subject_id: 'hold_a' }])
        return rows
      } } })
      const store = createStockPreparationAuditStore({ db })
      const holdIds = ['hold_a', 'hold_b', 'hold_c', 'hold_d']
      assert.deepEqual(await store.listKeptHoldIds({ tenantId: 't1', holdIds }), ['hold_a'])
      assert.equal(count, 1)
    } finally {
      memory.close()
    }
  })

  const total = passed + failed
  console.log(`\nstock-preparation-audit-store: ${passed}/${total} passed`)
  if (failed > 0) {
    console.error(`${failed} test(s) failed`)
    process.exit(1)
  }
  console.log('✓ stock-preparation-audit-store')
}

// S3 follow-ups 2 (item 5): the fail-closed runner (support/fail-closed-suite-runner.cjs) — `main` runs as one test
// under the exit sentinel and the whole-suite timeout, so a check that hangs can never end this suite with exit 0.
require('./support/fail-closed-suite-runner.cjs').runFailClosedMain('stock-preparation-audit-store.test.cjs', main)
