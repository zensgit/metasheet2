'use strict'

// ---------------------------------------------------------------------------
// db.cjs — committed tests for the strict CRUD builder
//
// Verifies:
//   1. Identifier whitelist — isAllowedTable, IDENT_RE
//   2. assertTable / assertColumn throw ScopeViolationError for bad input
//   3. Table prefix boundary: non-`integration_*` tables rejected
//   4. Quoted-identifier bypass (the regression the review flagged) is
//      no longer possible because the API accepts only raw identifiers
//      — there is no path to inject quotes.
//   5. select/insertOne/insertMany/updateRow/deleteRows/countRows build
//      parameterized SQL with whitelisted identifiers and never concatenate
//      user values into the statement.
//   6. updateRow / deleteRows refuse empty where clauses (no unbounded ops).
//   7. transaction() exposes the same scoped surface, no rawQuery — plus ONE handle-only method,
//      setTransactionIsolationLevel, whose level is a whitelist key rendering a fixed literal
//      (never on the root helper: outside a transaction block PostgreSQL only warns and ignores).
//   8. No rawQuery export at all.
//
// Run: node __tests__/db.test.cjs
// ---------------------------------------------------------------------------

const assert = require('node:assert/strict')
const path = require('node:path')
const { createDb, ScopeViolationError, ALLOWED_PREFIX, __internals } = require(
  path.join(__dirname, '..', 'lib', 'db.cjs'),
)

// Host-contract mock: query() returns an array (Record<string,unknown>[])
// directly, matching packages/core-backend/src/types/plugin.ts:685 and the
// concrete runtime at packages/core-backend/src/index.ts:324
// (`return (await pool.query(...)).rows`).
function mockDatabase({ nextRows } = {}) {
  const calls = []
  const rowsQueue = Array.isArray(nextRows) ? nextRows.slice() : []
  function takeRows() {
    return rowsQueue.length > 0 ? rowsQueue.shift() : []
  }
  const db = {
    calls,
    async query(sql, params) {
      calls.push({ sql, params: params ? params.slice() : undefined })
      return takeRows()
    },
    async transaction(cb) {
      return cb({
        async query(sql, params) {
          calls.push({ sql, params: params ? params.slice() : undefined, tx: true })
          return takeRows()
        },
        async commit() { calls.push({ commit: true }) },
        async rollback() { calls.push({ rollback: true }) },
      })
    },
  }
  return db
}

async function main() {
  // --- 1-3. Identifier whitelist & table prefix ------------------------
  assert.equal(ALLOWED_PREFIX, 'integration_')
  assert.equal(__internals.isAllowedTable('integration_pipelines'), true)
  assert.equal(__internals.isAllowedTable('integration_'), false)
  assert.equal(__internals.isAllowedTable('multitable_records'), false)
  assert.equal(__internals.isAllowedTable('integration_; DROP TABLE users; --'), false)
  assert.equal(__internals.isAllowedTable('integration_pipelines_1'), true)

  // assertTable
  let e1 = null
  try { __internals.assertTable('users') } catch (e) { e1 = e }
  assert.ok(e1 instanceof ScopeViolationError)

  // assertColumn: reject anything not matching IDENT_RE
  for (const bad of ['', '1col', 'col-name', 'col name', 'col"', 'col;', 'col--', null, undefined]) {
    let err = null
    try { __internals.assertColumn(bad) } catch (e) { err = e }
    assert.ok(err instanceof ScopeViolationError, `assertColumn rejects ${JSON.stringify(bad)}`)
  }
  assert.equal(__internals.assertColumn('valid_col_1'), 'valid_col_1')

  // --- 4. There is no path to raw SQL / quoted identifiers ------------
  // The exported surface exposes these methods only:
  const db = createDb({ database: mockDatabase() })
  const publicKeys = Object.keys(db).sort()
  const expected = [
    'ALLOWED_PREFIX', 'countKeptOpenHolds', 'countRows', 'deleteRows', 'insertMany', 'insertOne',
    // insertOneIfAbsent: the same sanctioned extension form as upsertOne (INSERT … ON CONFLICT (cols)
    // DO NOTHING), for append-only evidence keyed by a natural id (yida-issue-confirm-writeback.cjs).
    'insertOneIfAbsent',
    'inventorySnapshotHead',
    'listKeptOpenHoldIds',
    'listReviewAfterDeferralIds',
    'select', 'selectInventorySources', 'selectKeptHoldSubjects', 'selectOne',
    // selectOneForKeyShare: the writer's half of the external-system delete lock protocol
    // (external-system-pointer-lock.cjs). Same whitelist, same parameterization as
    // selectOneForUpdate; only the locking clause differs.
    'selectOneForKeyShare',
    'selectOneForUpdate',
    // selectUnmatched: the same extension form — a select whose WHERE also carries IS NOT NULL columns and ONE
    // NOT EXISTS anti-join on another integration_* table (the YiDa issue-confirm recovery scan, so traced and
    // unbound ledger rows never take a slot of the bounded batch). Root surface only, like insertOneIfAbsent.
    'selectUnmatched',
    'transaction', 'updateRow',
    // upsertOne is the module header's sanctioned extension form ("added here as a new validated
    // method"), NOT a raw-SQL hook: table, row columns and conflict columns all pass the same
    // identifier whitelist, and every value stays parameterized.
    'upsertOne',
  ]
  assert.deepEqual(publicKeys, expected, 'no rawQuery / execute / any raw SQL hook')

  // Source discovery, current snapshot metadata and retention have fixed projections and scopes.
  const tenant = "tenant'--"
  const ledger = "ledger'--"
  const sources = [{ id: 's1', tenantId: tenant }, { id: 's2', tenantId: tenant }]
  const head = { id: 'i1:1', tenant_id: tenant, ledger, first_material_code: 'MAT-1', row_count: 3 }
  const inventoryDb = mockDatabase({ nextRows: [sources, { rows: [head] }, [], { rows: sources }] })
  const inventory = createDb({ database: inventoryDb })
  assert.deepEqual(await inventory.selectInventorySources(tenant), sources)
  assert.deepEqual(await inventory.inventorySnapshotHead(tenant, ledger), head)
  assert.equal(await inventory.inventorySnapshotHead(tenant, ledger), null)
  await inventory.transaction(async trx => {
    assert.deepEqual(await trx.selectInventorySources(tenant, { forShare: true }), sources)
    assert.equal(await trx.pruneInventorySnapshots(tenant, ledger), undefined)
    for (const bad of [null, undefined, ' ', 7, {}]) {
      await assert.rejects(inventory.selectInventorySources(bad), ScopeViolationError)
      for (const args of [[bad, ledger], [tenant, bad]]) {
        await assert.rejects(inventory.inventorySnapshotHead(...args), ScopeViolationError)
        await assert.rejects(trx.pruneInventorySnapshots(...args), ScopeViolationError)
      }
    }
  })
  assert.equal(inventoryDb.calls.length, 5)
  const [sourceQuery, headQuery, , recheck, prune] = inventoryDb.calls
  assert.deepEqual(recheck, { ...sourceQuery, tx: true, sql: sourceQuery.sql + ' FOR SHARE' })
  assert.deepEqual(sourceQuery.params, [tenant])
  assert.match(sourceQuery.sql, /FROM integration_external_systems\s+WHERE tenant_id = \$1 AND status = 'active' AND role = 'source'/)
  assert.match(sourceQuery.sql, /kind = 'erp:k3-wise-sqlserver'\s+AND config #> '\{objects,inventory\}' <> 'null'::jsonb\s+LIMIT 2/)
  assert.doesNotMatch(sourceQuery.sql, /credentials|\*|->>|#>>|workspace_id =/)
  for (const query of [headQuery, prune]) {
    assert.deepEqual(query.params, [tenant, ledger])
    assert.match(query.sql, /WHERE tenant_id = \$1 AND ledger = \$2 AND id LIKE 'i1:%'\s+ORDER BY id COLLATE "C" DESC/)
    assert.doesNotMatch(query.sql, /RETURNING|\*/)
  }
  assert.match(headQuery.sql, /inventory->0->>'erpMaterialCode' AS first_material_code, jsonb_array_length\(inventory\) AS row_count/)
  assert.match(headQuery.sql, /LIMIT 1$/)
  assert.equal(prune.tx, true)
  assert.match(prune.sql, /OFFSET 3\s*\)[\s\S]+FOR UPDATE SKIP LOCKED[\s\S]+DELETE FROM integration_stock_prep_inventory_snapshot\s+WHERE tenant_id = \$1 AND ledger = \$2/)
  for (const { sql } of inventoryDb.calls) assert.doesNotMatch(sql, /'--/)

  // --- 5. select builds parameterized SQL ------------------------------
  const mockDb5 = mockDatabase()
  const db5 = createDb({ database: mockDb5 })
  await db5.select('integration_pipelines', { where: { status: 'active', tenant_id: 't1' }, orderBy: 'created_at', limit: 50, offset: 10 })
  assert.equal(mockDb5.calls.length, 1)
  const q5 = mockDb5.calls[0]
  assert.match(q5.sql, /^SELECT \* FROM "integration_pipelines"/)
  assert.match(q5.sql, / WHERE "status" = \$1 AND "tenant_id" = \$2/)
  assert.match(q5.sql, / ORDER BY "created_at" ASC/)
  assert.match(q5.sql, / LIMIT 50 OFFSET 10/)
  assert.deepEqual(q5.params, ['active', 't1'])

  await db5.select('integration_provenance_by_row', {
    where: { tenant_id: 't1', row_id: 'k1' },
    range: { run_created_at: { gte: '2026-04-24T00:00:00.000Z', lte: '2026-04-25T00:00:00.000Z' } },
    orderBy: ['run_created_at', 'ASC'],
    limit: 20,
  })
  const q5Range = mockDb5.calls[1]
  assert.match(q5Range.sql, /^SELECT \* FROM "integration_provenance_by_row"/)
  assert.match(q5Range.sql, / WHERE "tenant_id" = \$1 AND "row_id" = \$2 AND "run_created_at" >= \$3 AND "run_created_at" <= \$4/)
  assert.match(q5Range.sql, / ORDER BY "run_created_at" ASC/)
  assert.match(q5Range.sql, / LIMIT 20 OFFSET 0/)
  assert.deepEqual(q5Range.params, ['t1', 'k1', '2026-04-24T00:00:00.000Z', '2026-04-25T00:00:00.000Z'])

  // select with no WHERE
  await db5.select('integration_runs', { limit: 1 })
  const q5b = mockDb5.calls[2]
  assert.match(q5b.sql, /^SELECT \* FROM "integration_runs" LIMIT 1 OFFSET 0$/)
  assert.deepEqual(q5b.params, [])

  for (const invalidWhere of ['status=active', ['status'], 42]) {
    let whereErr = null
    try {
      await db5.select('integration_pipelines', { where: invalidWhere })
    } catch (error) {
      whereErr = error
    }
    assert.ok(whereErr instanceof ScopeViolationError,
      `select rejects invalid where shape ${JSON.stringify(invalidWhere)}`)
  }

  // select rejects forbidden table
  let selErr = null
  try { await db5.select('users') } catch (e) { selErr = e }
  assert.ok(selErr instanceof ScopeViolationError)

  let rangeErr = null
  try {
    await db5.select('integration_provenance_by_row', {
      range: { ['run_created_at; DROP TABLE users; --']: { gte: '2026-04-24T00:00:00.000Z' } },
    })
  } catch (e) { rangeErr = e }
  assert.ok(rangeErr instanceof ScopeViolationError, 'range column injection rejected')

  // Only current-project audit reads exclude rows with a strictly later confirmed deletion.
  const history = mockDatabase()
  const auditReader = createDb({ database: history })
  const page = { where: { tenant_id: 't1', action: 'prep_line_export' }, orderBy: ['created_at', 'DESC'], limit: 5 }
  await auditReader.select('integration_stock_prep_audit', page)
  await auditReader.select('integration_stock_prep_audit', { ...page, sinceLastProjectDelete: true })
  assert.ok(!history.calls[0].sql.includes('NOT EXISTS'))
  assert.ok(!history.calls[0].sql.includes('bom_reconciliation'))
  const current = history.calls[1].sql.replace(/\s+/g, ' ')
  assert.match(current, /mode IS DISTINCT FROM 'export_refused' AND mode IS DISTINCT FROM 'bom_reconciliation'.* ORDER BY .* LIMIT 5/)
  assert.ok(current.includes('AND NOT EXISTS (SELECT 1 FROM "integration_stock_prep_audit" d'))
  assert.ok(current.includes('d.tenant_id = "integration_stock_prep_audit".tenant_id'))
  assert.ok(current.includes('d.project_id = "integration_stock_prep_audit".project_id'))
  assert.ok(current.includes("d.action = 'project_delete' AND d.mode = 'confirmed'"))
  assert.ok(current.includes('d.created_at > "integration_stock_prep_audit".created_at) ORDER BY "created_at" DESC LIMIT 5'))
  assert.deepEqual(history.calls[1].params, history.calls[0].params)
  await assert.rejects(auditReader.select('integration_runs', { sinceLastProjectDelete: true }), ScopeViolationError)
  assert.equal(history.calls.length, 2)
  await auditReader.select('integration_stock_prep_audit', { where: { tenant_id: 't1', action: 'handoff_advance' }, sinceLastProjectDelete: true })
  assert.ok(!history.calls[2].sql.includes('bom_reconciliation'))

  // --- 5b. selectUnmatched: equality where + IS NOT NULL + ONE NOT EXISTS anti-join, all parameterized/whitelisted
  const mockDb5u = mockDatabase()
  const db5u = createDb({ database: mockDb5u })
  await db5u.selectUnmatched('integration_yida_delivery_ledger', {
    where: { tenant_id: 't1', workspace_id: null, status: 'acknowledged' },
    notNull: ['source_record_digest'],
    unmatched: { table: 'integration_yida_issue_confirm_writeback', on: { ledger_id: 'id' } },
    orderBy: ['created_at', 'ASC'], limit: 100,
  })
  assert.equal(mockDb5u.calls.length, 1)
  assert.equal(mockDb5u.calls[0].sql,
    'SELECT * FROM "integration_yida_delivery_ledger" WHERE "tenant_id" = $1 AND "workspace_id" IS NULL AND "status" = $2'
    + ' AND "source_record_digest" IS NOT NULL'
    + ' AND NOT EXISTS (SELECT 1 FROM "integration_yida_issue_confirm_writeback" WHERE'
    + ' "integration_yida_issue_confirm_writeback"."ledger_id" = "integration_yida_delivery_ledger"."id")'
    + ' ORDER BY "created_at" ASC LIMIT 100 OFFSET 0')
  assert.deepEqual(mockDb5u.calls[0].params, ['t1', 'acknowledged'])
  // Without where / notNull, several join columns, DESC, offset; the result is passed through as select's is.
  const mockDb5u2 = mockDatabase({ nextRows: [[{ id: 'r1' }]] })
  const rows5u = await createDb({ database: mockDb5u2 }).selectUnmatched('integration_runs', {
    unmatched: { table: 'integration_run_marks', on: { run_id: 'id', tenant_id: 'tenant_id' } }, orderBy: ['created_at', 'DESC'], limit: 5, offset: 10,
  })
  assert.deepEqual(rows5u, [{ id: 'r1' }])
  assert.equal(mockDb5u2.calls[0].sql,
    'SELECT * FROM "integration_runs" WHERE NOT EXISTS (SELECT 1 FROM "integration_run_marks" WHERE'
    + ' "integration_run_marks"."run_id" = "integration_runs"."id" AND "integration_run_marks"."tenant_id" = "integration_runs"."tenant_id")'
    + ' ORDER BY "created_at" DESC LIMIT 5 OFFSET 10')
  assert.deepEqual(mockDb5u2.calls[0].params, [])
  // Refusals: every identifier through the same whitelist, a well-formed anti-join required — nothing reaches SQL.
  const refusedUnmatched = [
    ['users', { unmatched: { table: 'integration_runs', on: { id: 'id' } } }],
    ['integration_runs', { unmatched: { table: 'users', on: { id: 'id' } } }],
    ['integration_runs', { unmatched: { table: 'integration_runs', on: { id: 'id' } } }],
    ['integration_runs', {}],
    ['integration_runs', { unmatched: null }],
    ['integration_runs', { unmatched: { table: 'integration_run_marks' } }],
    ['integration_runs', { unmatched: { table: 'integration_run_marks', on: {} } }],
    ['integration_runs', { unmatched: { table: 'integration_run_marks', on: ['id'] } }],
    ['integration_runs', { unmatched: { table: 'integration_run_marks', on: { 'id; DROP TABLE users; --': 'id' } } }],
    ['integration_runs', { unmatched: { table: 'integration_run_marks', on: { id: 'id"; DROP TABLE users; --' } } }],
    ['integration_runs', { unmatched: { table: 'integration_run_marks', on: { id: 1 } } }],
    ['integration_runs', { unmatched: { table: 'integration_run_marks', on: { a: 'a', b: 'b', c: 'c', d: 'd', e: 'e' } } }],
    ['integration_runs', { unmatched: { table: 'integration_run_marks', on: { id: 'id' } }, notNull: 'source_record_digest' }],
    ['integration_runs', { unmatched: { table: 'integration_run_marks', on: { id: 'id' } }, notNull: ['x; DROP TABLE users; --'] }],
    ['integration_runs', { unmatched: { table: 'integration_run_marks', on: { id: 'id' } }, where: 'status=active' }],
    ['integration_runs', { unmatched: { table: 'integration_run_marks', on: { id: 'id' } }, orderBy: ['created_at; --', 'ASC'] }],
  ]
  const mockDb5u3 = mockDatabase()
  const db5u3 = createDb({ database: mockDb5u3 })
  for (const [table, options] of refusedUnmatched) {
    let refusal = null
    try { await db5u3.selectUnmatched(table, options) } catch (error) { refusal = error }
    assert.ok(refusal instanceof ScopeViolationError, `selectUnmatched refuses ${table} ${JSON.stringify(options)}`)
  }
  assert.deepEqual(mockDb5u3.calls, [], 'a refused selectUnmatched issues no statement')

  // --- 5c. selectUnmatched keyset: ORDER BY (at, id), the exact UTC microsecond text of `at` as keyset_at, and with
  // `after` the row comparison (at, id) > ($n::timestamptz, $m) — the tie-break on id, both values parameters.
  const KEYSET_SQL_HEAD = 'SELECT *, to_char("integration_yida_delivery_ledger"."created_at" AT TIME ZONE \'UTC\','
    + ' \'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\') AS "keyset_at" FROM "integration_yida_delivery_ledger" WHERE "tenant_id" = $1'
    + ' AND "source_record_digest" IS NOT NULL'
    + ' AND NOT EXISTS (SELECT 1 FROM "integration_yida_issue_confirm_writeback" WHERE'
    + ' "integration_yida_issue_confirm_writeback"."ledger_id" = "integration_yida_delivery_ledger"."id")'
  const KEYSET_SQL_ORDER = ' ORDER BY "integration_yida_delivery_ledger"."created_at" ASC, "integration_yida_delivery_ledger"."id" ASC'
  const keysetBase = {
    where: { tenant_id: 't1' }, notNull: ['source_record_digest'],
    unmatched: { table: 'integration_yida_issue_confirm_writeback', on: { ledger_id: 'id' } },
  }
  const mockDb5k = mockDatabase()
  const db5k = createDb({ database: mockDb5k })
  await db5k.selectUnmatched('integration_yida_delivery_ledger', { ...keysetBase, keyset: { at: 'created_at', id: 'id' }, limit: 101 })
  assert.equal(mockDb5k.calls[0].sql, KEYSET_SQL_HEAD + KEYSET_SQL_ORDER + ' LIMIT 101 OFFSET 0')
  assert.deepEqual(mockDb5k.calls[0].params, ['t1'])
  await db5k.selectUnmatched('integration_yida_delivery_ledger', { ...keysetBase,
    keyset: { at: 'created_at', id: 'id', after: { at: '2026-03-01T00:00:00.000001Z', id: 'l-1' } }, limit: 3 })
  assert.equal(mockDb5k.calls[1].sql, KEYSET_SQL_HEAD
    + ' AND ("integration_yida_delivery_ledger"."created_at", "integration_yida_delivery_ledger"."id") > ($2::timestamptz, $3)'
    + KEYSET_SQL_ORDER + ' LIMIT 3 OFFSET 0')
  assert.deepEqual(mockDb5k.calls[1].params, ['t1', '2026-03-01T00:00:00.000001Z', 'l-1'])
  // Refusals: a keyset orders by itself, its two columns pass the whitelist and differ, `after` is exactly { at, id }
  // with `at` the fixed UTC microsecond text of a real instant — nothing reaches SQL.
  const keyed = (keyset, extra = {}) => ['integration_yida_delivery_ledger', { ...keysetBase, keyset, ...extra }]
  const goodAfter = { at: '2026-03-01T00:00:00.000001Z', id: 'l-1' }
  const refusedKeyset = [
    keyed(null), keyed('created_at'), keyed({ at: 'created_at', id: 'id', extra: 1 }),
    keyed({ at: 'created_at', id: 'id' }, { orderBy: ['created_at', 'ASC'] }), keyed({ at: 'created_at', id: 'id' }, { offset: 5 }),
    keyed({ at: 'created_at; --', id: 'id' }), keyed({ at: 'created_at', id: 'id"; DROP TABLE users; --' }), keyed({ at: 'id', id: 'id' }),
    keyed({ at: 'created_at', id: 'id', after: null }), keyed({ at: 'created_at', id: 'id', after: { at: goodAfter.at } }),
    keyed({ at: 'created_at', id: 'id', after: { ...goodAfter, tenant_id: 't2' } }),
    keyed({ at: 'created_at', id: 'id', after: { ...goodAfter, at: '2026-03-01T00:00:00.000Z' } }),
    keyed({ at: 'created_at', id: 'id', after: { ...goodAfter, at: '2026-03-01T00:00:00.000001+08:00' } }),
    keyed({ at: 'created_at', id: 'id', after: { ...goodAfter, at: '2026-02-30T00:00:00.000001Z' } }),
    keyed({ at: 'created_at', id: 'id', after: { ...goodAfter, at: "2026-03-01T00:00:00.000001Z'; --" } }),
    keyed({ at: 'created_at', id: 'id', after: { ...goodAfter, at: new Date('2026-03-01T00:00:00Z') } }),
    keyed({ at: 'created_at', id: 'id', after: { ...goodAfter, id: '' } }), keyed({ at: 'created_at', id: 'id', after: { ...goodAfter, id: 7 } }),
    keyed({ at: 'created_at', id: 'id', after: { ...goodAfter, id: 'a\u0000b' } }),
  ]
  const mockDb5k2 = mockDatabase()
  const db5k2 = createDb({ database: mockDb5k2 })
  for (const [table, options] of refusedKeyset) {
    let refusal = null
    try { await db5k2.selectUnmatched(table, options) } catch (error) { refusal = error }
    assert.ok(refusal instanceof ScopeViolationError, `selectUnmatched keyset refuses ${JSON.stringify(options.keyset)} ${JSON.stringify(options.orderBy || options.offset || '')}`)
  }
  assert.deepEqual(mockDb5k2.calls, [], 'a refused keyset issues no statement')

  // The only returned column is the id. The table, action, mode and column names
  // are fixed even if a caller supplies unrelated options. All input is bound.
  const auditDb = mockDatabase()
  const reader = createDb({ database: auditDb })
  const tenantId = "t1' OR TRUE --"
  const holdIds = ['hold_a', "h') OR TRUE --"]
  await reader.selectKeptHoldSubjects({ tenantId, holdIds, table: 'users', mode: 'bogus' })
  assert.equal(auditDb.calls.length, 1)
  assert.equal(auditDb.calls[0].sql.replace(/\s+/g, ' '),
    'SELECT DISTINCT "subject_id" FROM "integration_stock_prep_audit" WHERE "tenant_id" = $1'
      + ` AND "action" = 'exception_resolve' AND "mode" = 'continuation_hold_kept' AND "subject_id" IN ($2, $3)`)
  assert.deepEqual(auditDb.calls[0].params, [tenantId, ...holdIds])
  for (const invalid of [
    {}, { holdIds }, { tenantId: ' ', holdIds }, { tenantId, holdIds: 'hold_a' },
    { tenantId, holdIds: [] }, { tenantId, holdIds: Array(51).fill('hold_a') },
    { tenantId, holdIds: [null] }, { tenantId, holdIds: [' '] }, { tenantId, holdIds: ['x'.repeat(81)] },
  ]) {
    await assert.rejects(reader.selectKeptHoldSubjects(invalid), ScopeViolationError)
  }
  assert.equal(auditDb.calls.length, 1, 'a refused page issues no statement')

  // Both whole-project projections check the live set, even for [].
  const keptRow = (count, id) => ({ kept_count: count, kept_id: id })
  const counterDb = mockDatabase({ nextRows: [
    [{ kept_count: 1 }], { rows: [{ kept_count: 0 }] },
    [keptRow(1, 'hold_b')], { rows: [keptRow(0, null)] },
  ] })
  const counter = createDb({ database: counterDb })
  const scope = { tenantId, sheetId: "s'--", projectNo: '项目 A / 02', holdIds: ['hold_a', 'hold_b'] }
  assert.equal(await counter.countKeptOpenHolds({ ...scope, table: 'users', mode: 'bogus' }), 1)
  assert.equal(await counter.countKeptOpenHolds({ ...scope, holdIds: [] }), 0)
  assert.deepEqual(await counter.listKeptOpenHoldIds({ ...scope, table: 'users', mode: 'bogus' }), ['hold_b'])
  assert.deepEqual(await counter.listKeptOpenHoldIds({ ...scope, holdIds: [] }), [])
  assert.equal(counterDb.calls.length, 4)
  for (const [index, query] of counterDb.calls.entries()) {
    const ids = index % 2 === 0 ? scope.holdIds : []
    assert.equal(query.sql.includes('"kept_id"'), index >= 2, 'the count remains aggregate-only')
    assert.deepEqual(query.params, [tenantId, scope.sheetId, scope.projectNo, ids.length, ...ids])
    for (const value of [tenantId, scope.sheetId, scope.projectNo, ...ids, 'users', 'bogus']) assert.ok(!query.sql.includes(value))
    assert.match(query.sql, /FROM "integration_stock_prep_refresh_hold"/)
    assert.match(query.sql, /FROM "integration_stock_prep_audit"/)
    assert.doesNotMatch(query.sql, /\b(actor|detail|fingerprint|subject)\b/i)
    assert.match(query.sql, /HAVING COUNT\(\*\) = \$4/)
    assert.ok(!query.sql.includes('IN ()'))
  }
  for (const invalid of [
    null, {}, ...['tenantId', 'sheetId', 'projectNo'].flatMap(key => [null, ' ', 1].map(value => ({ ...scope, [key]: value }))),
    ...[undefined, 'id', [null], [1], [''], [' '], ['x'.repeat(81)], ['a', 'a'], Array(1),
      Array.from({ length: 5001 }, (_, index) => `h${index}`)].map(ids => ({ ...scope, holdIds: ids })),
  ]) {
    await assert.rejects(counter.countKeptOpenHolds(invalid), ScopeViolationError)
    await assert.rejects(counter.listKeptOpenHoldIds(invalid), ScopeViolationError)
  }
  assert.equal(counterDb.calls.length, 4, 'invalid open sets issue no statement')
  for (const result of [
    undefined, { rows: null }, [], [{}], [{ kept_count: 0 }, { kept_count: 1 }],
    [{ kept_count: 0, subject_id: 'unexpected' }], [Object.create({ kept_count: 0 })],
    ...[null, '0', -1, 1.2, 3, false, NaN, Infinity].map(kept_count => [{ kept_count }]),
  ]) {
    const broken = createDb({ database: { async query() { return result } } })
    await assert.rejects(broken.countKeptOpenHolds(scope))
  }
  const redacted = error => !String(error).includes(scope.projectNo) && !JSON.stringify(error).includes(scope.projectNo)
  for (const result of [
    undefined, { rows: null }, [], [{}], [null], Array(1), [Object.create(keptRow(1, 'hold_a'))],
    [{ ...keptRow(1, 'hold_a'), detail: scope.projectNo }], [keptRow(1, scope.projectNo)],
    [keptRow(0, 'hold_a')], [keptRow(1, null)], [keptRow('1', 'hold_a')], [keptRow(2, 'hold_a')],
    [keptRow(2, 'hold_a'), keptRow(2, 'hold_a')], [keptRow(2, 'hold_a'), keptRow(1, 'hold_b')],
    [keptRow(0, null), keptRow(0, null)], { get rows() { throw new Error(scope.projectNo) } },
  ]) {
    const broken = createDb({ database: { async query() { return result } } })
    await assert.rejects(broken.listKeptOpenHoldIds(scope), redacted)
  }
  const offline = createDb({ database: { async query() { throw new Error(scope.projectNo) } } })
  await assert.rejects(offline.countKeptOpenHolds(scope), redacted)
  await assert.rejects(offline.listKeptOpenHoldIds(scope), redacted)

  const priorScope = { ...scope, registrationId: "registration'--" }
  const priorDb = mockDatabase({ nextRows: [{ rows: [{ current_id: 'hold_b' }] }, []] })
  const priorReader = createDb({ database: priorDb })
  assert.deepEqual(await priorReader.listReviewAfterDeferralIds(priorScope), ['hold_b'])
  assert.deepEqual(await priorReader.listReviewAfterDeferralIds(priorScope), [])
  assert.deepEqual(priorDb.calls[0].params, [tenantId, scope.sheetId, scope.projectNo, priorScope.registrationId, ...scope.holdIds])
  assert.match(priorDb.calls[0].sql, /m\.registration_id = \$4 AND m\.state_id = x\.state_id AND m\.hold_id = x\.current_id/)
  assert.match(priorDb.calls[0].sql, /m\.registration_id = \$4 AND m\.state_id = x\.state_id AND m\.hold_id = x\.prior_id/)
  const projection = priorDb.calls[0].sql
  assert.match(projection, /c\.invalidated_reason = 'protected_spec_change' AND c\.invalidated_at = p\.opened_at/)
  assert.match(projection, /c\.hold_ids = jsonb_build_array\(o\.id\)/)
  assert.match(projection, /o\.fingerprint = p\.fingerprint/)
  assert.match(projection, /o\.resolution = 'change_plan_confirmed'/)
  assert.match(projection, /m\.hold_id = o\.id AND m\.source_content_digest = c\.source_content_digest/)
  assert.match(projection, /cur\.source_binding = src\.source_binding AND cur\.source_version > src\.source_version/)
  assert.match(projection, /c\.write_scope_key = x\.write_scope_key AND c\.status = 'invalidated'\s+AND c\.invalidated_reason = 'protected_spec_change'/)
  assert.match(projection, /cardinality\(x\.pair_ids\) = 1/)
  assert.match(projection, /cur\.source_binding = src\.source_binding AND cur\.source_version = src\.source_version \+ 1/)
  assert.match(projection, /m\.hold_id = ANY\(held\.ids\)/)
  assert.match(projection, /a\.subject_id = x\.prior_id\s+AND a\.action = 'exception_resolve' AND a\.mode = 'continuation_hold_kept' AND btrim\(a\.actor\) <> ''/)
  assert.match(projection, /"operation":"continuation_hold_kept","kind":"content_change"/)
  assert.match(projection, /p\.detail->>'reason' = 'component_identity_conflict'/)
  assert.match(projection, /p\.detail->'fields' = jsonb_build_object\('componentName', p\.detail->'fields'->'componentName',\s*'componentSpec', p\.detail->'fields'->'componentSpec'\)/)
  assert.doesNotMatch(projection, /\b(?:INSERT|UPDATE|DELETE)\b/i)
  assert.match(priorDb.calls[0].sql, /a\.created_at BETWEEN x\.prior_opened_at AND x\.transition_at/)
  for (const value of priorDb.calls[0].params) assert.ok(!priorDb.calls[0].sql.includes(value))
  await assert.rejects(priorReader.listReviewAfterDeferralIds({ ...priorScope, registrationId: ' ' }), ScopeViolationError)
  await assert.rejects(priorReader.listReviewAfterDeferralIds({ ...priorScope, holdIds: Array.from({ length: 51 }, (_, i) => `hold_${i}`) }), ScopeViolationError)
  assert.equal(priorDb.calls.length, 2)
  for (const result of [
    [{ current_id: 'outside_page' }],
    [{ current_id: 'hold_a' }, { current_id: 'hold_a' }],
    [{ current_id: 'hold_a', prior_id: 'historical_hold' }],
  ]) {
    const broken = createDb({ database: { async query() { return result } } })
    await assert.rejects(broken.listReviewAfterDeferralIds(priorScope), redacted)
  }

  // insertOne
  const mockDb6 = mockDatabase()
  const db6 = createDb({ database: mockDb6 })
  await db6.insertOne('integration_pipelines', { id: 'p1', name: 'X', status: 'draft' })
  const q6 = mockDb6.calls[0]
  assert.match(q6.sql, /^INSERT INTO "integration_pipelines" \("id", "name", "status"\) VALUES \(\$1, \$2, \$3\) RETURNING \*$/)
  assert.deepEqual(q6.params, ['p1', 'X', 'draft'])

  await db6.insertOne('integration_pipelines', {
    id: 'p_json',
    idempotency_key_fields: ['sourceId', 'revision'],
    options: { k3Template: { id: 'material', version: 1 } },
  })
  const q6b = mockDb6.calls[1]
  assert.deepEqual(
    q6b.params,
    ['p_json', '["sourceId","revision"]', '{"k3Template":{"id":"material","version":1}}'],
    'arrays/plain objects are serialized as JSON text before reaching node-postgres',
  )

  // upsertOne: single-statement INSERT ... ON CONFLICT DO UPDATE on a UNIQUE key.
  const mockDb6c = mockDatabase()
  const db6c = createDb({ database: mockDb6c })
  await db6c.upsertOne(
    'integration_stock_prep_pack_installs',
    { id: 'i1', tenant_id: 't1', project_id: 'p1', object_id: 'o1', pack_id: 'pk1', status: 'installed' },
    { conflictColumns: ['tenant_id', 'project_id', 'object_id', 'pack_id'] },
  )
  const q6c = mockDb6c.calls[0]
  assert.match(q6c.sql, /^INSERT INTO "integration_stock_prep_pack_installs" \("id", "tenant_id", "project_id", "object_id", "pack_id", "status"\) VALUES \(\$1, \$2, \$3, \$4, \$5, \$6\)/)
  assert.match(q6c.sql, / ON CONFLICT \("tenant_id", "project_id", "object_id", "pack_id"\) DO UPDATE SET /)
  // conflict columns are never in the SET list (updating a key column by EXCLUDED is a no-op at best)
  assert.match(q6c.sql, /DO UPDATE SET "id" = EXCLUDED\."id", "status" = EXCLUDED\."status" RETURNING \*$/)
  assert.deepEqual(q6c.params, ['i1', 't1', 'p1', 'o1', 'pk1', 'installed'])

  // explicit updateColumns narrows what a conflict may overwrite, and may name a column the INSERT
  // omits (EXCLUDED carries that column's DEFAULT for the proposed row).
  await db6c.upsertOne(
    'integration_stock_prep_pack_installs',
    { id: 'i2', tenant_id: 't1', project_id: 'p1', object_id: 'o1', pack_id: 'pk1', status: 'partial' },
    { conflictColumns: ['tenant_id', 'project_id', 'object_id', 'pack_id'], updateColumns: ['status', 'last_install_at'] },
  )
  assert.match(mockDb6c.calls[1].sql, /DO UPDATE SET "status" = EXCLUDED\."status", "last_install_at" = EXCLUDED\."last_install_at" RETURNING \*$/)

  // an UNKEYED upsert is refused: without conflict columns it is just an INSERT that can duplicate.
  for (const badOptions of [undefined, {}, { conflictColumns: [] }, { conflictColumns: 'tenant_id' }]) {
    let upsertErr = null
    try { await db6c.upsertOne('integration_pipelines', { id: 'x' }, badOptions) } catch (e) { upsertErr = e }
    assert.ok(upsertErr && /conflictColumns/.test(upsertErr.message), 'unkeyed upsert refused')
  }

  // identifier injection through a conflict column is rejected by the same whitelist.
  let upsertIdentErr = null
  try {
    await db6c.upsertOne('integration_pipelines', { id: 'x', name: 'y' }, { conflictColumns: ['id"; DROP TABLE users; --'] })
  } catch (e) { upsertIdentErr = e }
  assert.ok(upsertIdentErr instanceof ScopeViolationError, 'conflict column injection rejected')

  // an upsert whose every column is a conflict column has nothing to update — refused, not silently
  // turned into DO NOTHING (which would be a different statement than the caller asked for).
  let upsertNoSetErr = null
  try {
    await db6c.upsertOne('integration_pipelines', { id: 'x' }, { conflictColumns: ['id'] })
  } catch (e) { upsertNoSetErr = e }
  assert.ok(upsertNoSetErr && /no updatable column/.test(upsertNoSetErr.message))

  // insertOneIfAbsent: single-statement INSERT ... ON CONFLICT (key) DO NOTHING, parameterized.
  const mockDb6d = mockDatabase()
  const db6d = createDb({ database: mockDb6d })
  await db6d.insertOneIfAbsent(
    'integration_yida_issue_confirm_writeback',
    { ledger_id: 'l1', tenant_id: 't1', outcome: 'written' },
    { conflictColumns: ['ledger_id'] },
  )
  assert.equal(mockDb6d.calls[0].sql,
    'INSERT INTO "integration_yida_issue_confirm_writeback" ("ledger_id", "tenant_id", "outcome") VALUES ($1, $2, $3)'
    + ' ON CONFLICT ("ledger_id") DO NOTHING RETURNING *')
  assert.deepEqual(mockDb6d.calls[0].params, ['l1', 't1', 'written'])
  for (const badOptions of [undefined, {}, { conflictColumns: [] }, { conflictColumns: 'ledger_id' }]) {
    let ifAbsentErr = null
    try { await db6d.insertOneIfAbsent('integration_pipelines', { id: 'x' }, badOptions) } catch (e) { ifAbsentErr = e }
    assert.ok(ifAbsentErr && /conflictColumns/.test(ifAbsentErr.message), 'unkeyed DO NOTHING refused')
  }
  for (const [table, row, conflictColumns] of [
    ['users', { id: 'x' }, ['id']],
    ['integration_pipelines', { 'id"; DROP TABLE users; --': 'x' }, ['id']],
    ['integration_pipelines', { id: 'x' }, ['id"; DROP TABLE users; --']],
  ]) {
    let scopeErr = null
    try { await db6d.insertOneIfAbsent(table, row, { conflictColumns }) } catch (e) { scopeErr = e }
    assert.ok(scopeErr instanceof ScopeViolationError, 'table / column / conflict-column whitelist applies')
  }
  assert.equal(mockDb6d.calls.length, 1, 'refused calls reach no SQL')

  // insertMany with consistent keys
  const mockDb7 = mockDatabase()
  const db7 = createDb({ database: mockDb7 })
  await db7.insertMany('integration_runs', [
    { id: 'r1', pipeline_id: 'p1', status: 'running' },
    { id: 'r2', pipeline_id: 'p1', status: 'succeeded' },
  ])
  const q7 = mockDb7.calls[0]
  assert.match(q7.sql, /^INSERT INTO "integration_runs" \("id", "pipeline_id", "status"\) VALUES \(\$1, \$2, \$3\), \(\$4, \$5, \$6\) RETURNING \*$/)
  assert.deepEqual(q7.params, ['r1', 'p1', 'running', 'r2', 'p1', 'succeeded'])

  const emptyInsert = await db7.insertMany('integration_runs', [])
  assert.deepEqual(emptyInsert, [], 'insertMany empty batch keeps host array-return shape')

  // insertMany with inconsistent keys → throws
  let imErr = null
  try {
    await db7.insertMany('integration_runs', [
      { id: 'r3', pipeline_id: 'p1' },
      { id: 'r4', pipeline_id: 'p1', status: 'failed' },
    ])
  } catch (e) { imErr = e }
  assert.ok(imErr && /inconsistent keys/.test(imErr.message))

  // updateRow
  const mockDb8 = mockDatabase()
  const db8 = createDb({ database: mockDb8 })
  await db8.updateRow('integration_dead_letters', { status: 'replayed', retry_count: 1 }, { id: 'dl1' })
  const q8 = mockDb8.calls[0]
  assert.match(q8.sql, /^UPDATE "integration_dead_letters" SET "status" = \$1, "retry_count" = \$2 WHERE "id" = \$3 RETURNING \*$/)
  assert.deepEqual(q8.params, ['replayed', 1, 'dl1'])

  // --- 6. updateRow / deleteRows refuse empty where --------------------
  let upErr = null
  try { await db8.updateRow('integration_pipelines', { status: 'paused' }, {}) } catch (e) { upErr = e }
  assert.ok(upErr && /non-empty/.test(upErr.message), 'updateRow refuses empty where')

  let delErr = null
  try { await db8.deleteRows('integration_pipelines', {}) } catch (e) { delErr = e }
  assert.ok(delErr && /non-empty/.test(delErr.message), 'deleteRows refuses empty where')

  // deleteRows with where
  await db8.deleteRows('integration_dead_letters', { status: 'discarded' })
  const q8b = mockDb8.calls[1]
  assert.match(q8b.sql, /^DELETE FROM "integration_dead_letters" WHERE "status" = \$1 RETURNING \*$/)
  assert.deepEqual(q8b.params, ['discarded'])

  // countRows
  await db8.countRows('integration_runs', { pipeline_id: 'p1' })
  const q8c = mockDb8.calls[2]
  assert.match(q8c.sql, /^SELECT COUNT\(\*\)::int AS count FROM "integration_runs" WHERE "pipeline_id" = \$1$/)

  // --- 6b. Return-shape contract: host returns array directly ----------
  // Regression: PR #0 v1 assumed { rows: [...] } wrapper; real runtime
  // (types/plugin.ts:685, src/index.ts:324) returns Record<string,unknown>[]
  // directly, which made selectOne/countRows silently return null/0.
  const mockDb6b_one = mockDatabase({ nextRows: [
    [{ id: 'p1', name: 'x', status: 'draft' }],  // selectOne → select() uses limit:1
  ] })
  const db6b_one = createDb({ database: mockDb6b_one })
  const row = await db6b_one.selectOne('integration_pipelines', { id: 'p1' })
  assert.ok(row && row.id === 'p1', 'selectOne unwraps array-return shape')

  const mockDb6b_lock = mockDatabase({ nextRows: [
    [{ id: 'p1', status: 'approved' }],
  ] })
  const db6b_lock = createDb({ database: mockDb6b_lock })
  const locked = await db6b_lock.selectOneForUpdate(
    'integration_pipelines',
    { id: 'p1', status: 'approved' },
  )
  assert.equal(locked.id, 'p1')
  assert.match(
    mockDb6b_lock.calls[0].sql,
    /^SELECT \* FROM "integration_pipelines" WHERE "id" = \$1 AND "status" = \$2 LIMIT 1 FOR UPDATE$/,
  )
  assert.deepEqual(mockDb6b_lock.calls[0].params, ['p1', 'approved'])
  await db6b_lock.selectOneForUpdate('integration_pipelines', { id: 'p1' }, { nowait: true })
  assert.equal(mockDb6b_lock.calls[1].sql, 'SELECT * FROM "integration_pipelines" WHERE "id" = $1 LIMIT 1 FOR UPDATE NOWAIT')
  assert.deepEqual(mockDb6b_lock.calls[1].params, ['p1'])

  // selectOneForKeyShare renders the KEY SHARE clause — not FOR SHARE, not FOR UPDATE — and is
  // otherwise byte-identical in shape to selectOneForUpdate (whitelist, quoting, parameters).
  const mockDb6b_keyShare = mockDatabase({ nextRows: [
    [{ id: 'sys_1', tenant_id: 't1' }],
  ] })
  const db6b_keyShare = createDb({ database: mockDb6b_keyShare })
  const pinned = await db6b_keyShare.selectOneForKeyShare(
    'integration_external_systems',
    { tenant_id: 't1', id: 'sys_1' },
  )
  assert.equal(pinned.id, 'sys_1')
  assert.match(
    mockDb6b_keyShare.calls[0].sql,
    /^SELECT \* FROM "integration_external_systems" WHERE "tenant_id" = \$1 AND "id" = \$2 LIMIT 1 FOR KEY SHARE$/,
  )
  assert.deepEqual(mockDb6b_keyShare.calls[0].params, ['t1', 'sys_1'])
  await assert.rejects(
    () => db6b_keyShare.selectOneForKeyShare('users', { id: 'x' }),
    /outside the "integration_" scope/,
    'selectOneForKeyShare enforces the same table whitelist',
  )
  await assert.rejects(
    () => db6b_keyShare.selectOneForKeyShare('integration_external_systems'),
    /where clause is required/,
    'selectOneForKeyShare refuses an unbounded lock',
  )

  const mockDb6b_count = mockDatabase({ nextRows: [
    [{ count: 42 }],
  ] })
  const db6b_count = createDb({ database: mockDb6b_count })
  const n = await db6b_count.countRows('integration_runs', { pipeline_id: 'p1' })
  assert.equal(n, 42, 'countRows unwraps array-return shape')

  // And when host returns empty array, these degrade gracefully
  const mockDb6b_empty = mockDatabase({ nextRows: [[], []] })
  const db6b_empty = createDb({ database: mockDb6b_empty })
  assert.equal(await db6b_empty.selectOne('integration_pipelines', { id: 'x' }), null, 'selectOne empty → null')
  assert.equal(await db6b_empty.countRows('integration_runs', { pipeline_id: 'x' }), 0, 'countRows empty → 0')

  // Defence: if a custom binding returns { rows: [...] }, we still work.
  const legacyShapeDb = {
    async query() { return { rows: [{ id: 'legacy' }] } },
    async transaction() { throw new Error('not used') },
  }
  const dbLegacy = createDb({ database: legacyShapeDb })
  const legacyRow = await dbLegacy.selectOne('integration_pipelines', { id: 'legacy' })
  assert.ok(legacyRow && legacyRow.id === 'legacy', 'defensive: {rows:[]} shape still works')

  // --- 7. transaction() exposes scoped surface, no rawQuery -----------
  const mockDb9 = mockDatabase()
  const db9 = createDb({ database: mockDb9 })
  await db9.transaction(async (trx) => {
    const trxKeys = Object.keys(trx).sort()
    assert.deepEqual(
      trxKeys,
      [
        // advisoryXactLock: HANDLE-ONLY (asserted absent from the root surface in 7c.), the
        // per-tenant "count then insert under a cap" mutex (stock-preparation-project-target-store.cjs).
        'advisoryXactLock',
        'commit', 'countRows', 'deleteRows', 'insertMany', 'insertOne', 'inventorySnapshotHead', 'pruneInventorySnapshots', 'readAppliedSnapshotSpecEvidence', 'readProtectedSnapshotSpecEvidence',
        'readSelectedDeferralEvidence', 'readStandaloneDeferralEvidence', 'rollback', 'select', 'selectInventorySources', 'selectOne', 'selectOneForKeyShare', 'selectOneForUpdate',
        // setLocalLockTimeout: HANDLE-ONLY (asserted absent from the root surface in 7e.), the stock-prep
        // sheet write lock's bound on how long its takeover / abandoned-lease clear / release may wait for
        // a row a stalled fenced write holds FOR SHARE (stock-preparation-project-write-lock.cjs, PR #6501 S1).
        'setLocalLockTimeout',
        // setTransactionIsolationLevel: HANDLE-ONLY (asserted absent from the root surface in 4.),
        // the external-system delete lock protocol's isolation pin (external-system-pointer-lock.cjs).
        'setTransactionIsolationLevel',
        // tryAdvisoryXactLock: HANDLE-ONLY (asserted absent from the root surface in 7d.), the NON-blocking
        // per-tenant overview-writer lock (S3 fix round 2, F4; stock-preparation-project-target-store.cjs).
        'tryAdvisoryXactLock',
        'updateRow', 'upsertOne'],
      'transaction exposes scoped surface only, no rawQuery',
    )
    await trx.insertOne('integration_runs', { id: 'rtx', status: 'running' })
  })
  assert.ok(mockDb9.calls.some((c) => c.tx && /INSERT INTO "integration_runs"/.test(c.sql)))

  // The registration-bound history projection only runs inside the caller's transaction.
  const evidenceDb = mockDatabase({ nextRows: [{ rows: [] }, { rows: [] }, { rows: [] }, { rows: [] }] })
  const scopedEvidence = createDb({ database: evidenceDb })
  const registered = { tenantId: 'test-tenant', projectNo: 'test-project', sheetId: 'test-sheet',
    registrationId: 'test-registration', snapshotBatchId: "test-batch'--", snapshotVersion: 7 }
  assert.equal(scopedEvidence.readProtectedSnapshotSpecEvidence, undefined)
  assert.equal(scopedEvidence.readAppliedSnapshotSpecEvidence, undefined)
  assert.equal(scopedEvidence.readSelectedDeferralEvidence, undefined)
  assert.equal(scopedEvidence.readStandaloneDeferralEvidence, undefined)
  const deferred = { ...registered, payloadDigest: 'f'.repeat(64), holdIds: ["test-hold'--"] }
  await scopedEvidence.transaction(async trx => {
    assert.deepEqual(await trx.readProtectedSnapshotSpecEvidence({ ...registered, registrationId: '' }), [])
    assert.deepEqual(await trx.readProtectedSnapshotSpecEvidence({ ...registered, snapshotVersion: 0 }), [])
    assert.deepEqual(await trx.readProtectedSnapshotSpecEvidence(registered), [])
    assert.deepEqual(await trx.readAppliedSnapshotSpecEvidence({ ...registered, snapshotBatchId: '' }), [])
    assert.deepEqual(await trx.readAppliedSnapshotSpecEvidence({ ...registered, registrationId: ' ' }), [])
    assert.deepEqual(await trx.readAppliedSnapshotSpecEvidence(registered), [])
    assert.deepEqual(await trx.readSelectedDeferralEvidence({ ...deferred, registrationId: '' }), [])
    assert.deepEqual(await trx.readSelectedDeferralEvidence({ ...deferred, snapshotVersion: '7' }), [])
    assert.deepEqual(await trx.readSelectedDeferralEvidence({ ...deferred, holdIds: [] }), [])
    assert.deepEqual(await trx.readSelectedDeferralEvidence({ ...deferred, holdIds: ['same', 'same'] }), [])
    assert.deepEqual(await trx.readSelectedDeferralEvidence({ ...deferred, holdIds: Array.from({ length: 101 }, (_, i) => String(i)) }), [])
    assert.deepEqual(await trx.readSelectedDeferralEvidence(deferred), [])
    assert.deepEqual(await trx.readStandaloneDeferralEvidence({ ...registered, registrationId: '' }), [])
    assert.deepEqual(await trx.readStandaloneDeferralEvidence({ ...registered, snapshotVersion: '7' }), [])
    assert.deepEqual(await trx.readStandaloneDeferralEvidence(registered), [])
  })
  assert.equal(evidenceDb.calls.length, 4)
  const [proof, applied, kept, standalone] = evidenceDb.calls
  assert.equal(kept.tx, true)
  assert.deepEqual(kept.params, [...Object.values(deferred), require('../lib/stock-preparation-project-write-lock.cjs').sheetWriteScopeKey(registered.sheetId)])
  for (const value of kept.params.flat()) if (typeof value === 'string') assert.ok(!kept.sql.includes(value))
  assert.match(kept.sql, /a\.detail->'registrationId' = to_jsonb\(src\.registration_id\)/)
  assert.match(kept.sql, /a\.detail->'snapshotVersion' = to_jsonb\(src\.source_version\)/)
  assert.match(kept.sql, /r\.actor_id = a\.actor AND r\.committed_at = a\.created_at/)
  assert.match(kept.sql, /l\.operation_id = r\.operation_id AND l\.committed_at = r\.committed_at/)
  assert.match(kept.sql, /a\.created_at BETWEEN h\.opened_at AND coalesce\(h\.resolved_at, statement_timestamp\(\)\)/)
  assert.doesNotMatch(kept.sql, /\b(?:INSERT|UPDATE|DELETE|TRUNCATE)\b/i)
  assert.equal(standalone.tx, true)
  assert.deepEqual(standalone.params, [...Object.values(registered), require('../lib/stock-preparation-project-write-lock.cjs').sheetWriteScopeKey(registered.sheetId)])
  for (const value of standalone.params) if (typeof value === 'string') assert.ok(!standalone.sql.includes(value))
  assert.match(standalone.sql, /m\.occurrence_digest = src\.occurrence_digest/)
  assert.match(standalone.sql, /a\.detail->'registrationId' = to_jsonb\(src\.registration_id\)/)
  assert.match(standalone.sql, /a\.detail->'snapshotVersion' = to_jsonb\(src\.source_version\)/)
  assert.match(standalone.sql, /"operation":"continuation_hold_kept","kind":"content_change"/)
  assert.doesNotMatch(standalone.sql, /integration_stock_prep_selected_append_receipt|\b(?:INSERT|UPDATE|DELETE|TRUNCATE)\b/i)
  for (const query of [proof, applied]) {
    assert.equal(query.tx, true)
    assert.deepEqual(query.params, Object.values(registered))
    for (const value of query.params.slice(0, -1)) assert.ok(!query.sql.includes(value))
    assert.match(query.sql, /c\.confirmed_by = o\.resolved_by AND c\.confirmed_at = o\.resolved_at/)
    assert.match(query.sql, /c\.source_content_digest = src\.source_content_digest/)
    assert.match(query.sql, /m\.occurrence_digest = src\.occurrence_digest/)
    assert.doesNotMatch(query.sql, /\b(?:INSERT|UPDATE|DELETE|TRUNCATE)\b/i)
  }
  assert.match(proof.sql, /c\.record_count BETWEEN 1 AND 2/)
  assert.match(proof.sql, /HAVING count\(\*\) = c\.record_count AND count\(DISTINCT o\.id\) = c\.record_count/)
  assert.match(proof.sql, /AND count\(DISTINCT p\.id\) = c\.record_count/)
  assert.match(proof.sql, /'reason', 'protected_spec_change', 'recordCount', c\.record_count/)
  assert.match(proof.sql, /p\.opened_at = c\.invalidated_at AND p\.fingerprint = o\.fingerprint/)
  assert.match(proof.sql, /k\.created_at BETWEEN p\.opened_at AND coalesce\(p\.resolved_at, statement_timestamp\(\)\)/)
  assert.match(proof.sql, /NOT EXISTS \(SELECT 1 FROM integration_stock_prep_refresh_execution/)
  assert.match(applied.sql, /c\.hold_ids, h\.original_holds,\s+c\.record_set/)
  assert.match(applied.sql, /HAVING count\(\*\) = c\.record_count AND count\(o\.id\) = c\.record_count/)
  assert.match(applied.sql, /e\.written = c\.record_count AND e\.attempted_writes = c\.record_count AND e\.intent_entry_count = c\.record_count/)
  assert.match(applied.sql, /'holdCount', c\.record_count,\s+'recordCount', c\.record_count, 'continuationCount', 0/)
  assert.match(applied.sql, /'change_review_completed', 'recordCount', c\.record_count/)
  assert.match(applied.sql, /e\.id = c\.execution_id AND e\.tenant_id = c\.tenant_id/)
  assert.match(applied.sql, /e\.refresh_binding->>'changePlanId' = c\.id AND e\.status = 'succeeded'/)
  assert.match(applied.sql, /j\.execution_id = e\.id AND j\.tenant_id = e\.tenant_id/)
  assert.match(applied.sql, /c\.recovered_from_change_plan_id IS NULL/)
  assert.match(applied.sql, /c\.written_content_digest = c\.planned_content_digest/)
  assert.match(applied.sql, /c\.reviewed_content_digest = c\.written_content_digest/)
  assert.match(applied.sql, /r\.mode = 'change_review_completed'/)
  assert.match(applied.sql, /r\.actor = c\.reviewed_by/)
  assert.match(applied.sql, /r\.detail->>'conclusion' = c\.review_conclusion/)

  // --- 7c. advisoryXactLock (E1): ONE fixed literal, the key as its ONE parameter, on the tx connection
  assert.equal(typeof db9.advisoryXactLock, 'undefined',
    'advisoryXactLock is NOT on the root helper (pg_advisory_xact_lock in autocommit guards nothing)')
  const mockDb9lock = mockDatabase()
  const db9lock = createDb({ database: mockDb9lock })
  await db9lock.transaction(async (trx) => {
    await trx.advisoryXactLock('stock-prep-project-target:tenant-a')
    await trx.advisoryXactLock("x'); DROP TABLE users; --")
  })
  assert.deepEqual(
    mockDb9lock.calls.map((c) => ({ sql: c.sql, params: c.params, tx: c.tx })),
    [
      { sql: 'SELECT pg_advisory_xact_lock(hashtext($1))', params: ['stock-prep-project-target:tenant-a'], tx: true },
      // Caller text NEVER reaches the SQL: a hostile key is just a parameter value.
      { sql: 'SELECT pg_advisory_xact_lock(hashtext($1))', params: ["x'); DROP TABLE users; --"], tx: true },
    ],
    'the lock statement is a fixed literal; the key is its only parameter; it runs on the transaction connection',
  )
  const mockDb9lockBad = mockDatabase()
  const db9lockBad = createDb({ database: mockDb9lockBad })
  for (const badKey of ['', '   ', null, undefined, 42, {}, ['k'], { toString: () => 'k' }]) {
    await assert.rejects(
      db9lockBad.transaction((trx) => trx.advisoryXactLock(badKey)),
      (error) => error instanceof ScopeViolationError,
      `advisoryXactLock refuses a non-string / blank key: ${JSON.stringify(badKey)}`,
    )
  }
  assert.ok(!mockDb9lockBad.calls.some((c) => c.sql), 'a refused key issues no statement')

  // --- 7d. tryAdvisoryXactLock (S3 fix round 2, F4): the NON-blocking sibling — ONE fixed literal, the key as
  // its ONE parameter, on the tx connection; ONLY an explicit boolean true from PostgreSQL counts as acquired.
  assert.equal(typeof db9.tryAdvisoryXactLock, 'undefined',
    'tryAdvisoryXactLock is NOT on the root helper (a transaction-scoped lock in autocommit guards nothing)')
  const mockDb9try = mockDatabase({ nextRows: [[{ locked: true }], [{ locked: false }], [], [{ locked: 't' }], [{ locked: 1 }]] })
  const db9try = createDb({ database: mockDb9try })
  const tryAnswers = await db9try.transaction(async (trx) => [
    await trx.tryAdvisoryXactLock('stock-prep-project-overview:tenant-a'),
    await trx.tryAdvisoryXactLock('stock-prep-project-overview:tenant-a'),
    await trx.tryAdvisoryXactLock("x'); DROP TABLE users; --"),
    await trx.tryAdvisoryXactLock('k'),
    await trx.tryAdvisoryXactLock('k'),
  ])
  assert.deepEqual(tryAnswers, [true, false, false, false, false], 'acquired only on an explicit boolean true; busy / empty / truthy-but-not-true is NOT acquired')
  assert.deepEqual(
    mockDb9try.calls.map((c) => ({ sql: c.sql, params: c.params, tx: c.tx })),
    [
      { sql: 'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked', params: ['stock-prep-project-overview:tenant-a'], tx: true },
      { sql: 'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked', params: ['stock-prep-project-overview:tenant-a'], tx: true },
      // Caller text NEVER reaches the SQL.
      { sql: 'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked', params: ["x'); DROP TABLE users; --"], tx: true },
      { sql: 'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked', params: ['k'], tx: true },
      { sql: 'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked', params: ['k'], tx: true },
    ],
    'the try-lock statement is a fixed literal; the key is its only parameter; it runs on the transaction connection',
  )
  const mockDb9tryBad = mockDatabase()
  const db9tryBad = createDb({ database: mockDb9tryBad })
  for (const badKey of ['', '   ', null, undefined, 42, {}, ['k'], { toString: () => 'k' }]) {
    await assert.rejects(
      db9tryBad.transaction((trx) => trx.tryAdvisoryXactLock(badKey)),
      (error) => error instanceof ScopeViolationError,
      `tryAdvisoryXactLock refuses a non-string / blank key: ${JSON.stringify(badKey)}`,
    )
  }
  assert.ok(!mockDb9tryBad.calls.some((c) => c.sql), 'a refused key issues no statement')

  // --- 7e. setLocalLockTimeout (PR #6501 S1): ONE fixed literal (set_config, is_local = true), the timeout as
  // its ONE parameter (decimal milliseconds text), on the tx connection; refused outside 1..30000 ms, before
  // any statement; NOT on the root helper (a local setting in autocommit ends with its own statement).
  assert.equal(typeof db9.setLocalLockTimeout, 'undefined',
    'setLocalLockTimeout is NOT on the root helper (in autocommit a local setting bounds nothing)')
  assert.equal(__internals.LOCAL_LOCK_TIMEOUT_STATEMENT, "SELECT set_config('lock_timeout', $1, true)",
    'the lock-timeout statement is set_config with is_local = true (SET LOCAL takes no bind parameter)')
  assert.equal(__internals.LOCAL_LOCK_TIMEOUT_MAX_MS, 30000, 'the bound never exceeds the pool statement_timeout (30 s)')
  const mockDb9lt = mockDatabase()
  const db9lt = createDb({ database: mockDb9lt })
  await db9lt.transaction(async (trx) => {
    await trx.setLocalLockTimeout(5000)
    await trx.setLocalLockTimeout(1)
    await trx.setLocalLockTimeout(30000)
    await trx.updateRow('integration_runs', { status: 'done' }, { id: 'r1' })
  })
  assert.deepEqual(
    mockDb9lt.calls.filter((c) => c.sql).map((c) => ({ sql: c.sql, params: c.params, tx: c.tx })).slice(0, 3),
    [
      { sql: "SELECT set_config('lock_timeout', $1, true)", params: ['5000'], tx: true },
      { sql: "SELECT set_config('lock_timeout', $1, true)", params: ['1'], tx: true },
      { sql: "SELECT set_config('lock_timeout', $1, true)", params: ['30000'], tx: true },
    ],
    'the lock-timeout statement is a fixed literal; the timeout is its only parameter, as decimal text; it runs on the transaction connection',
  )
  assert.ok(/UPDATE "integration_runs"/.test(mockDb9lt.calls[3].sql) && mockDb9lt.calls[3].tx === true,
    'the statements that follow run in the same transaction')
  const mockDb9ltBad = mockDatabase()
  const db9ltBad = createDb({ database: mockDb9ltBad })
  for (const badMs of [0, -1, 30001, 1.5, NaN, Infinity, '5000', null, undefined, {}, [5000], { valueOf: () => 5000 }]) {
    await assert.rejects(
      db9ltBad.transaction((trx) => trx.setLocalLockTimeout(badMs)),
      (error) => error instanceof ScopeViolationError,
      `setLocalLockTimeout refuses a non-integer / out-of-range timeout: ${JSON.stringify(badMs)}`,
    )
  }
  assert.ok(!mockDb9ltBad.calls.some((c) => c.sql), 'a refused timeout issues no statement')

  // --- 7b. setTransactionIsolationLevel: whitelist key -> fixed literal, on the tx connection ----
  assert.equal(typeof db9.setTransactionIsolationLevel, 'undefined',
    'setTransactionIsolationLevel is NOT on the root helper (autocommit would make it a silent no-op)')
  const mockDb9b = mockDatabase()
  const db9b = createDb({ database: mockDb9b })
  await db9b.transaction(async (trx) => {
    await trx.setTransactionIsolationLevel('read committed')
    await trx.setTransactionIsolationLevel('repeatable read')
    await trx.setTransactionIsolationLevel('serializable')
  })
  assert.deepEqual(
    mockDb9b.calls.map((c) => ({ sql: c.sql, params: c.params, tx: c.tx })),
    [
      { sql: 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED', params: [], tx: true },
      { sql: 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ', params: [], tx: true },
      { sql: 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE', params: [], tx: true },
    ],
    'each whitelisted level renders its ONE fixed statement, on the transaction connection, with no parameters',
  )
  const hostile = [
    'READ COMMITTED', // case is part of the key: only the exact whitelist spellings pass
    'read uncommitted', // deliberately absent (PostgreSQL runs it as read committed)
    "read committed; DROP TABLE users; --",
    'read committed ',
    '',
    null,
    undefined,
    42,
    { toString: () => 'read committed' },
    ['read committed'],
    'constructor',
    '__proto__',
    'hasOwnProperty',
  ]
  const mockDb9c = mockDatabase()
  const db9c = createDb({ database: mockDb9c })
  await db9c.transaction(async (trx) => {
    for (const level of hostile) {
      await assert.rejects(
        () => trx.setTransactionIsolationLevel(level),
        (error) => error instanceof ScopeViolationError
          && /not one of the whitelisted levels/.test(error.message)
          // values-free: the refusal never echoes what it was handed
          && !error.message.includes('DROP') && !error.message.includes('READ COMMITTED'),
        `setTransactionIsolationLevel refuses ${JSON.stringify(String(level))}`,
      )
    }
  })
  assert.equal(mockDb9c.calls.length, 0, 'a refused level issues NO statement at all')
  assert.deepEqual(Object.keys(__internals.TRANSACTION_ISOLATION_STATEMENTS).sort(),
    ['read committed', 'repeatable read', 'serializable'], 'the isolation whitelist is exactly three levels')
  assert.ok(Object.isFrozen(__internals.TRANSACTION_ISOLATION_STATEMENTS), 'the isolation whitelist is frozen')

  // --- 8. No rawQuery export ------------------------------------------
  assert.equal(typeof db.rawQuery, 'undefined', 'db has no rawQuery')

  // --- 9. Injection attempt through values is harmless (parameterized) ---
  const mockDb10 = mockDatabase()
  const db10 = createDb({ database: mockDb10 })
  await db10.insertOne('integration_pipelines', {
    id: 'p_inj',
    name: "'; DROP TABLE users; --",  // value, not identifier — safe
  })
  const q10 = mockDb10.calls[0]
  // SQL must NOT contain the injection payload; it must be in params.
  assert.doesNotMatch(q10.sql, /DROP/, 'injection payload not in SQL')
  assert.ok(q10.params.includes("'; DROP TABLE users; --"), 'injection payload parameterized')

  // --- 10. Injection attempt through identifier is rejected -----------
  let idErr = null
  try {
    await db10.insertOne('integration_pipelines', { ['name"; DROP TABLE users; --']: 'x' })
  } catch (e) { idErr = e }
  assert.ok(idErr instanceof ScopeViolationError, 'identifier injection rejected')

  console.log('✓ db.cjs: all CRUD + boundary + injection tests passed')
}

require('./support/fail-closed-suite-runner.cjs').runFailClosedMain('db.test.cjs', main)
