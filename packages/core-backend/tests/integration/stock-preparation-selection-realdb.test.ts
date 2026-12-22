// Run only in the migrated, synthetic PostgreSQL lane. Exercise the real decision and
// store APIs, with a Map for plugin receipt storage and an injected access verdict.
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest'

const requireCjs = createRequire(import.meta.url)
const plugin = '../../../../plugins/plugin-integration-core'
const lib = (name: string) => requireCjs(`${plugin}/lib/stock-preparation-${name}.cjs`)
const { createDb } = requireCjs(`${plugin}/lib/db.cjs`)
const fixture = requireCjs(`${plugin}/__tests__/support/stock-preparation-continuation-fixtures.cjs`)
const decisions = lib('refresh-decisions')
const continuation = lib('continuation-store')
const { REFRESH_STORE_TABLES: tables } = continuation
const { createStockPreparationRefreshGovernance } = lib('refresh-governance')
const { createStockPreparationProjectTargetStore, PROJECT_TARGET_TABLE } = lib('project-target-store')
const { createStockPreparationProjectWriteLock, PROJECT_WRITE_LOCK_TABLE, sheetWriteScopeKey } = lib('project-write-lock')
const { createStockPreparationAuditStore, AUDIT_TABLE } = lib('audit-store')

type Row = Record<string, unknown>
type Query = (sql: string, params?: unknown[]) => Promise<Row[]>
type ScopedTransaction = { selectOne(table: string, where: Row): Promise<Row | null> }

// Match the host adapter in stock-preparation-project-write-lock-realdb.cases.ts.
// Pool reads during a transaction use a separate connection, including the NOWAIT probes.
function hostLikeDb(pool: Pool) {
  return createDb({
    database: {
      query: async (sql: string, params?: unknown[]) => (await pool.query(sql, params)).rows,
      async transaction<T>(callback: (trx: { query: Query }) => Promise<T>) {
        const client = await pool.connect()
        try {
          await client.query('BEGIN')
          const result = await callback({
            query: async (sql, params) => (await client.query(sql, params)).rows,
          })
          await client.query('COMMIT')
          return result
        } catch (error) {
          await client.query('ROLLBACK')
          throw error
        } finally {
          client.release()
        }
      },
    },
  })
}

const enabled = process.env.METASHEET_REAL_DB_TEST_STEP === '1'
if (enabled && !process.env.DATABASE_URL) throw new Error('selection real-DB lane requires DATABASE_URL')

describe.runIf(enabled)('stock preparation selection on PostgreSQL', () => {
  let pool: Pool
  const rows: Query = async (sql, params) => (await pool.query(sql, params)).rows
  const seeded: { sheetId: string, tenantId: string }[] = []
  beforeAll(() => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 })
  })
  afterEach(async () => {
    for (const { sheetId, tenantId } of seeded.splice(0)) {
      // The audit log is append-only. Its synthetic rows live until the disposable database is retired.
      for (const table of [tables.hold, tables.state, PROJECT_TARGET_TABLE]) {
        await pool.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId])
      }
      await pool.query(`DELETE FROM ${PROJECT_WRITE_LOCK_TABLE} WHERE scope_key = $1`, [sheetWriteScopeKey(sheetId)])
      await pool.query('DELETE FROM meta_records WHERE sheet_id = $1', [sheetId])
      await pool.query('DELETE FROM meta_sheets WHERE id = $1', [sheetId])
    }
  })
  afterAll(async () => { await pool.end() })

  async function scenario() {
    const token = randomUUID()
    const sheetId = `s_sel_${token}`
    const tenantId = `t_sel_${token}`
    const scope = { tenantId, sheetId, projectNo: fixture.PROJECT_NO }
    seeded.push(scope)
    const db = hostLikeDb(pool)
    const store = continuation.createStockPreparationContinuationStore({ db })
    const projectTargetStore = createStockPreparationProjectTargetStore({ db })
    const projectWriteLock = createStockPreparationProjectWriteLock({ db })
    const governance = createStockPreparationRefreshGovernance({ continuationStore: store, projectTargetStore, projectWriteLock })
    const audit = createStockPreparationAuditStore({ db })
    const key = sheetWriteScopeKey(sheetId)
    await pool.query("INSERT INTO meta_sheets (id, name) VALUES ($1, 'Synthetic selection')", [sheetId])
    await pool.query(
      `INSERT INTO ${PROJECT_TARGET_TABLE}
        (id, tenant_id, project_no, sheet_id, object_id, status, pilot_enabled_at, pilot_enabled_by, pilot_readiness_version)
       VALUES ($1, $2, $3, $4, $5, 'active', now(), 'test_admin', 1)`,
      [token, tenantId, scope.projectNo, sheetId, `obj_${token}`],
    )
    const registrationId = await projectTargetStore.getActiveRegistrationId(scope)
    expect(registrationId).toBe(token)
    const generation = await projectWriteLock.bumpGeneration(key, { reason: 'small_preview', tenantId })
    const first = await fixture.firstPullSheet()
    for (const record of first) {
      await pool.query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3, 1)', [randomUUID(), sheetId, record])
    }
    const records = () => rows('SELECT id, data, version FROM meta_records WHERE sheet_id = $1 ORDER BY id', [sheetId])
    const readSheetRows = async () => (await records()).map(row => fixture.withRecordRef(row.data, row.id, row.version))
    // Change siblings A and B. Keep A's child C unchanged, so there is no dependency across the partition.
    const source = fixture.project({
      orders: [{ part: 'S-001', qty: 10 }],
      parts: fixture.PARTS.map((part: Row) => part.OBJ_ID === 'PART-A' ? { ...part, Material: 'M-TEST' } : part),
      boms: { ...fixture.S_BOMS, 'S-001': [{ part: 'PART-A', usage: 2 }, { part: 'PART-B', usage: 4 }] },
    })
    const expansion = await fixture.expand(source)
    const plan = fixture.plan(expansion, await readSheetRows(), {
      continuation: fixture.continuationInput({ demandEvidence: expansion.demandEvidence }),
    })
    expect(plan.holds.map((hold: Row) => hold.kind)).toEqual(['content_change', 'content_change'])
    await store.reconcileHolds({
      ...scope, decisionVersionObserved: 0, holds: plan.holds,
      computation: { lane: 'small_preview', suspended: true, generationToken: generation.generationToken, sourceContentDigest: 'src_selection' },
    })
    const ctx = {
      scope, store, audit, projectWriteLock, readSheetRows, registrationId,
      consult: await governance.consult(scope),
      actorId: 'test_puller', tenantClaimVerified: true,
      action: {
        actionId: 'synthetic_pull', projectTarget: { status: 'active' },
        source: { externalSystemId: fixture.SOURCE_IDENTITY.externalSystemId, readPlan: {} },
      },
      receipts: decisions.createReadReceiptStore({ storage: new Map() }),
      async lockDecisionRegistrationWithin(trx: ScopedTransaction) {
        const id = await projectTargetStore.getActiveRegistrationIdWithin(scope, trx)
        if (id !== registrationId) throw new decisions.StockPreparationRefreshDecisionError(
          409, decisions.REFRESH_DECISION_ERROR_CODES.REGISTRATION_STALE, 'the active registration changed',
        )
      },
    }
    const allow = async () => true
    const { proposal, refresh } = await decisions.readChangePlanCurrent(ctx, {}, allow)
    const { readReceipt } = await decisions.listHolds(ctx, {}, allow)
    const { holdIds, holdSetFingerprint, planFingerprint, sourceContentDigest } = proposal
    expect(holdIds).toHaveLength(2)
    expect(proposal.records.map((record: Row) => record.present)).toEqual([true, true])
    const body = {
      holdIds, holdSetFingerprint, planFingerprint, sourceContentDigest,
      decisionVersion: refresh.decisionVersion, deferredHoldIds: [holdIds[0]], readReceipt: readReceipt.id,
    }
    const bySheet = (table: string) => rows(`SELECT * FROM ${table} WHERE sheet_id = $1 ORDER BY id`, [sheetId])
    const snapshot = async () => ({
      records: await records(), holds: await bySheet(tables.hold), state: await bySheet(tables.state),
      plans: await bySheet(tables.changePlan), executions: await bySheet(tables.execution),
      registration: await bySheet(PROJECT_TARGET_TABLE),
      lock: await rows(`SELECT * FROM ${PROJECT_WRITE_LOCK_TABLE} WHERE scope_key = $1`, [key]),
    })
    const audits = () => rows(`SELECT * FROM ${AUDIT_TABLE} WHERE tenant_id = $1 ORDER BY created_at, id`, [tenantId])
    return { ctx, body, snapshot, audits, allow }
  }

  test('checks one of two open changes, committing only one audit and preserving the sheet and both versions', async () => {
    const { ctx, body, snapshot, audits, allow } = await scenario()
    const before = await snapshot()
    expect(before.records).toHaveLength(4)
    expect(before.state).toMatchObject([{ decision_version: body.decisionVersion }])
    expect(before.holds.map(hold => hold.status)).toEqual(['open', 'open'])
    expect(before.lock).toHaveLength(1)
    const previous = await audits()
    await expect(decisions.inspectSelectedChangePlan(ctx, body, allow)).resolves.toEqual({
      state: 'selection_checked', decisionVersion: body.decisionVersion,
      selectedHoldIds: [body.holdIds[1]], deferredHoldIds: body.deferredHoldIds,
    })
    expect(await snapshot()).toEqual(before)
    const after = await audits()
    expect(after).toHaveLength(previous.length + 1)
    expect(after.filter(row => !previous.some(item => item.id === row.id))).toMatchObject([{
      actor: ctx.actorId, action: decisions.REFRESH_DECISION_AUDIT.readAction,
      mode: decisions.REFRESH_DECISION_AUDIT.modes.changePlanRead,
      detail: { operation: 'selected_change_plan_checked', selectedHoldCount: 1, deferredHoldCount: 1 },
    }])
  })

  test('denial after audit insertion rolls back under both the registration and state row locks', async () => {
    const { ctx, body, snapshot, audits } = await scenario()
    const before = await snapshot()
    const previous = await audits()
    let inserted = false
    const observing = {
      ...ctx, audit: {
        ...ctx.audit,
        async appendWithin(trx: ScopedTransaction, entry: Row) {
          const { id } = await ctx.audit.appendWithin(trx, entry)
          expect(await trx.selectOne(AUDIT_TABLE, { id })).toMatchObject({ detail: { operation: 'selected_change_plan_checked' } })
          expect(await audits()).toEqual(previous)
          for (const table of [tables.state, PROJECT_TARGET_TABLE]) {
            await expect(pool.query(`SELECT id FROM ${table} WHERE sheet_id = $1 FOR UPDATE NOWAIT`, [ctx.scope.sheetId]))
              .rejects.toMatchObject({ code: '55P03' })
          }
          inserted = true
        },
      },
    }
    await expect(decisions.inspectSelectedChangePlan(observing, body, async () => !inserted))
      .rejects.toMatchObject({ status: 403, code: 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED' })
    expect(inserted).toBe(true)
    expect(await audits()).toEqual(previous)
    expect(await snapshot()).toEqual(before)
  })

  test('a decision version advanced after the read receipt refuses the stale selection', async () => {
    const { ctx, body, snapshot, audits, allow } = await scenario()
    await pool.query(`UPDATE ${tables.state} SET decision_version = decision_version + 1 WHERE sheet_id = $1`, [ctx.scope.sheetId])
    const before = await snapshot()
    const previous = await audits()
    await expect(decisions.inspectSelectedChangePlan(ctx, body, allow)).rejects.toMatchObject({
      status: 409, code: continuation.REFRESH_STORE_ERROR_CODES.STATE_MOVED, details: { reason: 'decision_version' },
    })
    expect(await snapshot()).toEqual(before)
    expect(await audits()).toEqual(previous)
  })

  test('a registration replaced after the read receipt cannot use the old selection', async () => {
    const { ctx, body, snapshot, audits, allow } = await scenario()
    await pool.query(`UPDATE ${PROJECT_TARGET_TABLE} SET id = $1 WHERE sheet_id = $2`, [randomUUID(), ctx.scope.sheetId])
    const before = await snapshot()
    const previous = await audits()
    await expect(decisions.inspectSelectedChangePlan(ctx, body, allow)).rejects.toMatchObject({
      status: 409, code: decisions.REFRESH_DECISION_ERROR_CODES.REGISTRATION_STALE,
    })
    expect(await snapshot()).toEqual(before)
    expect(await audits()).toEqual(previous)
  })
})
