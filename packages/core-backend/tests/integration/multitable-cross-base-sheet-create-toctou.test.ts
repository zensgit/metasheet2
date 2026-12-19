/**
 * ②a wall — §2a.4-c sheet-create TOCTOU close (real DB).
 *
 * The §2a.2 wall (`validateLinkFieldConfig`) only compares bases when BOTH sheets exist. When a link
 * field is created pointing at a foreign sheet id that does NOT exist yet, the wall returns null (the
 * Lane-1 review flagged this deferred-binding hole, `validateLinkFieldConfig` line ~1061). An attacker
 * can then materialize the silently-cross-base link from the OTHER side:
 *
 *   1. POST /fields a link in SHEET_A (base A) whose foreignSheetId = a not-yet-existent sheet id → 201
 *      (the wall no-ops: foreign sheet absent).
 *   2. POST /sheets with that exact caller-chosen id but baseId = base B → the link is now cross-base,
 *      and it never hit the wall.
 *
 * This lane closes the second step: POST /sheets (the caller-chosen-id + caller-chosen-baseId route,
 * univer-meta.ts ~6682) rejects (4xx) when creating this sheet would retroactively make an EXISTING
 * link field cross-base — i.e. some live link field's foreignSheetId equals the new sheet's id while
 * that field's source sheet is in a DIFFERENT base than the new sheet's baseId. Symmetric to the wall,
 * applied at sheet-create. Mirrors the wall's null-aware base compare (strict !==, null-vs-set counts)
 * and alias coverage (foreignSheetId / foreignDatasheetId / datasheetId via parseLinkFieldConfig).
 *
 * Status code mirrors the wall = 400 VALIDATION_ERROR (NOT the route's ValidationError→403 path).
 *
 * Real DB (describeIfDatabase). Drives the actual POST /api/multitable/fields + POST /api/multitable/sheets
 * wires (not hand-built helper calls — see the wire-vs-fixture rule).
 */
import express, { type Express } from 'express'
import type { QueryResultRow } from 'pg'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

import { poolManager } from '../../src/integration/db/connection-pool'
import { canonicalSheetFenceKey } from '../../src/multitable/canonical-sheet-fence'
import { univerMetaRouter } from '../../src/routes/univer-meta'

const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip

const TS = Date.now()
const USER = `u_toctou_${TS}`

const BASE_A = `base_toctou_a_${TS}`
const BASE_B = `base_toctou_b_${TS}`
const SHEET_A = `sheet_toctou_a_${TS}` // source sheet, BASE_A

// Future (not-yet-existent) foreign target ids referenced by link fields created BEFORE the sheet exists.
const FUTURE_CROSS = `sheet_toctou_future_cross_${TS}` // will be created in BASE_B → cross-base
const FUTURE_SAME = `sheet_toctou_future_same_${TS}` // will be created in BASE_A → same-base
const FUTURE_NULL = `sheet_toctou_future_null_${TS}` // created with null base → cross-base vs set-base source
const FUTURE_ALIAS = `sheet_toctou_future_alias_${TS}` // referenced via the datasheetId alias
const FUTURE_SEED_SAME = `sheet_toctou_future_seed_same_${TS}` // POST /sheets + seed:true, SAME base as source
const FUTURE_LOCKED_CROSS = `sheet_toctou_future_locked_cross_${TS}` // used by the advisory-lock serialization test
const FUTURE_LOCKED_FIELD = `sheet_toctou_future_locked_field_${TS}` // route-created link points here while lock is held

const FLD_CROSS = `fld_toctou_cross_${TS}`
const FLD_SAME = `fld_toctou_same_${TS}`
const FLD_NULL = `fld_toctou_null_${TS}`
const FLD_ALIAS = `fld_toctou_alias_${TS}`
const FLD_SEED_SAME = `fld_toctou_seed_same_${TS}`
const FLD_LOCKED_CROSS = `fld_toctou_locked_cross_${TS}`
const FLD_LOCKED_CREATE = `fld_toctou_locked_create_${TS}`

const q = (sql: string, params?: unknown[]) => poolManager.get().query(sql, params)

function buildApp(userId: string): Express {
  const a = express()
  a.use(express.json())
  a.use((req, _res, next) => {
    ;(req as { user?: unknown }).user = {
      id: userId,
      roles: ['member', 'admin'],
      perms: ['multitable:read', 'multitable:write'],
      permissions: ['multitable:read', 'multitable:write'],
      isAdmin: true,
    }
    next()
  })
  a.use('/api/multitable', univerMetaRouter())
  return a
}

const sheetExists = async (sheetId: string): Promise<boolean> => {
  const r = await q('SELECT id FROM meta_sheets WHERE id = $1', [sheetId])
  return (r.rows as unknown[]).length > 0
}

const linkTargetMaterializationLockKey = (sheetId: string): string => `multitable:link-target:${sheetId}`

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function runWhileAdvisoryLockHeld<T>(sheetId: string, start: () => Promise<T>): Promise<T> {
  const client = await poolManager.get().getInternalPool().connect()
  const lockKey = linkTargetMaterializationLockKey(sheetId)
  await client.query('SELECT pg_advisory_lock(hashtext($1))', [lockKey])
  let settled = false
  const requestPromise = start().then(
    (value) => {
      settled = true
      return value
    },
    (error) => {
      settled = true
      throw error
    },
  )
  try {
    await sleep(100)
    const settledWhileLocked = settled
    await client.query('SELECT pg_advisory_unlock(hashtext($1))', [lockKey])
    const result = await requestPromise
    expect(settledWhileLocked).toBe(false)
    return result
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtext($1))', [lockKey]).catch(() => {})
    client.release()
  }
}

describeIfDatabase('②a wall — sheet-create TOCTOU close (§2a.4-c, real DB)', () => {
  beforeAll(async () => {
    await q('INSERT INTO meta_bases (id, name) VALUES ($1, $2)', [BASE_A, 'TOCTOU Base A'])
    await q('INSERT INTO meta_bases (id, name) VALUES ($1, $2)', [BASE_B, 'TOCTOU Base B'])
    await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $3)', [SHEET_A, BASE_A, 'Source A'])

    // Seed link fields whose foreignSheetId points at sheets that do NOT exist yet. These are created
    // directly via SQL: they model links written through the deferred-binding hole (the wall no-ops when
    // the foreign sheet is absent, so even via the route these would be accepted at 201).
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_CROSS, SHEET_A, 'Link Future Cross', 'link', JSON.stringify({ foreignSheetId: FUTURE_CROSS }), 1])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_SAME, SHEET_A, 'Link Future Same', 'link', JSON.stringify({ foreignSheetId: FUTURE_SAME }), 2])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_NULL, SHEET_A, 'Link Future Null', 'link', JSON.stringify({ foreignSheetId: FUTURE_NULL }), 3])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_ALIAS, SHEET_A, 'Link Future Alias', 'link', JSON.stringify({ datasheetId: FUTURE_ALIAS }), 4])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_SEED_SAME, SHEET_A, 'Link Future Seed Same', 'link', JSON.stringify({ foreignSheetId: FUTURE_SEED_SAME }), 5])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_LOCKED_CROSS, SHEET_A, 'Link Future Locked Cross', 'link', JSON.stringify({ foreignSheetId: FUTURE_LOCKED_CROSS }), 6])
  })

  afterAll(async () => {
    await q('DELETE FROM formula_dependencies WHERE sheet_id = $1', [FUTURE_SEED_SAME])
    const allSheets = [
      SHEET_A,
      FUTURE_CROSS,
      FUTURE_SAME,
      FUTURE_NULL,
      FUTURE_ALIAS,
      FUTURE_SEED_SAME,
      FUTURE_LOCKED_CROSS,
      FUTURE_LOCKED_FIELD,
    ]
    await q('DELETE FROM meta_fields WHERE sheet_id = ANY($1::text[])', [allSheets]).catch(() => {})
    await q('DELETE FROM meta_records WHERE sheet_id = ANY($1::text[])', [allSheets]).catch(() => {})
    await q('DELETE FROM meta_views WHERE sheet_id = ANY($1::text[])', [allSheets]).catch(() => {})
    await q('DELETE FROM meta_sheets WHERE id = ANY($1::text[])', [allSheets]).catch(() => {})
    await q('DELETE FROM meta_bases WHERE id = ANY($1::text[])', [[BASE_A, BASE_B]]).catch(() => {})
  })

  test('sentinel: DATABASE_URL set', () => { expect(process.env.DATABASE_URL).toBeTruthy() })

  // §2a.4-c (core): creating the future sheet in a DIFFERENT base than the existing link's source sheet
  // would materialize a silently-cross-base link → 4xx, sheet NOT created.
  test('TOCTOU: create future sheet in a DIFFERENT base (retroactive cross-base link) is rejected (4xx)', async () => {
    const res = await request(buildApp(USER)).post('/api/multitable/sheets').send({
      id: FUTURE_CROSS,
      baseId: BASE_B,
      name: 'Retroactive Cross Target',
    })

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('VALIDATION_ERROR')
    expect(await sheetExists(FUTURE_CROSS)).toBe(false)
  })

  // §2a.4-c (omitted-baseId / legacy base): POST /sheets never assigns base_id = NULL — an omitted
  // baseId resolves to the fixed legacy base (ensureLegacyBase, DEFAULT_BASE_ID), which differs from
  // BASE_A. So FLD_NULL's source (BASE_A) vs the new sheet's legacy base = cross-base → reject. (The
  // pure null-base detection is covered in the helper unit test, since the wire can't create a
  // null-base sheet.)
  test('TOCTOU (omitted baseId → legacy base): retroactive cross-base via legacy base is rejected (4xx)', async () => {
    const res = await request(buildApp(USER)).post('/api/multitable/sheets').send({
      id: FUTURE_NULL,
      // No baseId → ensureLegacyBase assigns the legacy base, which is NOT BASE_A → cross-base for FLD_NULL.
      name: 'Legacy Base Target',
    })

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('VALIDATION_ERROR')
    expect(await sheetExists(FUTURE_NULL)).toBe(false)
  })

  // §2a.4-c (alias): the guard must also fire when the existing link stored its target under an alias
  // (datasheetId / foreignDatasheetId) — a foreignSheetId-only scan would be trivially bypassable.
  test('TOCTOU (alias): create future sheet that retroactively crosses an aliased link is rejected (4xx)', async () => {
    const res = await request(buildApp(USER)).post('/api/multitable/sheets').send({
      id: FUTURE_ALIAS,
      baseId: BASE_B,
      name: 'Aliased Cross Target',
    })

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('VALIDATION_ERROR')
    expect(await sheetExists(FUTURE_ALIAS)).toBe(false)
  })

  // §2a.4-c (compat): creating the future sheet in the SAME base as the link's source sheet is fine —
  // the guard must not over-reject a legitimate same-base deferred binding.
  test('TOCTOU compat: create future sheet in the SAME base succeeds (200)', async () => {
    const res = await request(buildApp(USER)).post('/api/multitable/sheets').send({
      id: FUTURE_SAME,
      baseId: BASE_A,
      name: 'Same Base Target',
    })

    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(await sheetExists(FUTURE_SAME)).toBe(true)
  })

  // §2a.4-c (centralized-chokepoint no-false-positive): POST /sheets with seed:true SAME base. The route
  // inserts the sheet at BASE_A (caller-chosen) BEFORE calling createSeededSheet within the same txn, so
  // the centralized guard's existence check sees the row → isGenuinelyNew=false → it skips (it must NOT
  // re-reject against the LEGACY base, which would false-positive this legit caller-chosen-base seed).
  // This is the only test that turns RED if the chokepoint gate regresses to running against base_legacy.
  test('TOCTOU compat (seed:true SAME base): POST /sheets + seed does NOT false-positive — 200, created at the caller base', async () => {
    const res = await request(buildApp(USER)).post('/api/multitable/sheets').send({
      id: FUTURE_SEED_SAME,
      baseId: BASE_A,
      name: 'Same Base Seed Target',
      seed: true,
    })

    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.data.sheet.seeded).toBe(true)
    // Created at the caller-chosen BASE_A (route insert), NOT rejected and NOT relocated to the legacy base.
    const r = await q('SELECT base_id FROM meta_sheets WHERE id = $1', [FUTURE_SEED_SAME])
    const rows = r.rows as Array<{ base_id: string | null }>
    expect(rows).toHaveLength(1)
    expect(rows[0].base_id).toBe(BASE_A)
    const dependencies = await q(
      `SELECT f.name AS formula, input.name AS source, d.depends_on_sheet_id
         FROM formula_dependencies d
         LEFT JOIN meta_fields f ON f.sheet_id = d.sheet_id AND f.id = d.field_id
         LEFT JOIN meta_fields input ON input.sheet_id = d.sheet_id AND input.id = d.depends_on_field_id
        WHERE d.sheet_id = $1 ORDER BY input."order"`, [FUTURE_SEED_SAME],
    )
    expect(dependencies.rows).toEqual([
      { formula: '总价', source: '数量', depends_on_sheet_id: null },
      { formula: '总价', source: '单价', depends_on_sheet_id: null },
    ])
  })

  // §2a.4-d (concurrency): POST /sheets must take the same per-target advisory lock used by link field
  // writes before it scans for existing link fields. Holding the session-level version of that lock makes
  // the real HTTP route wait; if this regresses, the request settles while the lock is still held.
  test('TOCTOU concurrency: sheet create waits on the target materialization advisory lock before validating retroactive links', async () => {
    const res = await runWhileAdvisoryLockHeld(FUTURE_LOCKED_CROSS, () =>
      request(buildApp(USER))
        .post('/api/multitable/sheets')
        .send({
          id: FUTURE_LOCKED_CROSS,
          baseId: BASE_B,
          name: 'Locked Retroactive Cross Target',
        })
        .timeout({ deadline: 5000 }),
    )

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('VALIDATION_ERROR')
    expect(await sheetExists(FUTURE_LOCKED_CROSS)).toBe(false)
  })

  // §2a.4-d (concurrency): POST /fields must take the same per-target advisory lock before validating or
  // inserting a link to a not-yet-existent target. This is the symmetric half of the materialization race:
  // link writes and target-sheet creation now serialize on `multitable:link-target:<sheetId>`.
  test('TOCTOU concurrency: link field create waits on the target materialization advisory lock', async () => {
    const res = await runWhileAdvisoryLockHeld(FUTURE_LOCKED_FIELD, () =>
      request(buildApp(USER))
        .post('/api/multitable/fields')
        .send({
          id: FLD_LOCKED_CREATE,
          sheetId: SHEET_A,
          name: 'Locked Future Link',
          type: 'link',
          property: { foreignSheetId: FUTURE_LOCKED_FIELD },
        })
        .timeout({ deadline: 5000 }),
    )

    expect(res.status).toBe(201)
    expect(res.body.ok).toBe(true)
    const fieldRes = await q('SELECT property FROM meta_fields WHERE id = $1', [FLD_LOCKED_CREATE])
    expect((fieldRes.rows as Array<{ property: { foreignSheetId?: string } }>)[0]?.property?.foreignSheetId).toBe(
      FUTURE_LOCKED_FIELD,
    )
  })
})



describeIfDatabase('TM-01 — ordinary sheet create with archive writer admission (real DB)', () => {
  const baseId = 'base_tm01_' + TS
  const otherBaseId = 'base_tm01_other_' + TS
  const name = 'TM-01 ordinary sheet'
  const sheetIds: string[] = []
  let app: Express
  const noStructure = { sheets: 0, views: 0, revisions: 0, fields: 0, records: 0 }
  const existingSheetOnly = { ...noStructure, sheets: 1 }
  const createdStructure = { ...existingSheetOnly, views: 1, revisions: 1 }

  function newSheetId(tag: string): string {
    const id = ['sheet', 'tm01', tag, TS].join('_')
    sheetIds.push(id)
    return id
  }

  const postSheet = (id: string, description = 'Ordinary sheet', targetBaseId = baseId, seed = false) =>
    request(app).post('/api/multitable/sheets')
      .send({ id, baseId: targetBaseId, name, description, seed })
      .timeout({ deadline: 8000 })

  async function structureCounts(id: string, query = q) {
    const result = await query(
      `SELECT
         (SELECT count(*)::int FROM meta_sheets WHERE id = $1) AS sheets,
         (SELECT count(*)::int FROM meta_views WHERE sheet_id = $1) AS views,
         (SELECT count(*)::int FROM meta_config_revisions WHERE sheet_id = $1) AS revisions,
         (SELECT count(*)::int FROM meta_fields WHERE sheet_id = $1) AS fields,
         (SELECT count(*)::int FROM meta_records WHERE sheet_id = $1) AS records`,
      [id],
    )
    return result.rows[0]
  }

  async function waitForCanonicalFenceWaiters(blockerPid: number, count: number): Promise<void> {
    const deadline = Date.now() + 4000
    while (Date.now() < deadline) {
      const result = await q(
        `SELECT count(*)::int AS waiters FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query ILIKE '%pg_advisory_xact_lock%' AND $1 = ANY(pg_blocking_pids(pid))`,
        [blockerPid],
      )
      if (result.rows[0].waiters === count) return
      await sleep(25)
    }
    throw new Error('Sheet create did not wait on the canonical fence')
  }

  beforeAll(async () => {
    app = buildApp(USER)
    await q('INSERT INTO meta_bases (id, name) VALUES ($1, $2), ($3, $4)', [
      baseId, 'TM-01 Base', otherBaseId, 'TM-01 Other Base',
    ])
  })

  beforeEach(() => {
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  afterAll(async () => {
    await q('DELETE FROM meta_config_revisions WHERE sheet_id = ANY($1::text[])', [sheetIds])
    await q('DELETE FROM formula_dependencies WHERE sheet_id = ANY($1::text[])', [sheetIds])
    await q('DELETE FROM meta_records WHERE sheet_id = ANY($1::text[])', [sheetIds])
    await q('DELETE FROM meta_fields WHERE sheet_id = ANY($1::text[])', [sheetIds])
    await q('DELETE FROM meta_views WHERE sheet_id = ANY($1::text[])', [sheetIds])
    await q('DELETE FROM meta_sheets WHERE id = ANY($1::text[])', [sheetIds])
    await q('DELETE FROM meta_bases WHERE id = ANY($1::text[])', [[baseId, otherBaseId]])
  })

  test('creates a fresh sheet with one default view and one view-create revision', async () => {
    const id = newSheetId('plain')
    const description = 'Ordinary sheet'
    const res = await postSheet(id, description)
    expect([res.status, res.body.error?.code]).toEqual([200, undefined])
    expect(res.body).toEqual({ ok: true, data: { sheet: { id, baseId, name, description, seeded: false } } })
    expect(await structureCounts(id)).toEqual(createdStructure)

    const sheet = await q('SELECT base_id, name, description, recovery_writer_state FROM meta_sheets WHERE id = $1', [id])
    expect(sheet.rows).toEqual([{ base_id: baseId, name, description, recovery_writer_state: null }])

    const view = await q(
      `SELECT id, name, type, filter_info AS "filterInfo", sort_info AS "sortInfo", group_info AS "groupInfo",
              hidden_field_ids AS "hiddenFieldIds", config FROM meta_views WHERE sheet_id = $1`,
      [id],
    )
    const defaultView = {
      name: '默认视图', type: 'grid', filterInfo: {}, sortInfo: {}, groupInfo: {}, hiddenFieldIds: [], config: {},
    }
    expect(view.rows).toEqual([{ id: expect.any(String), ...defaultView }])

    const revision = await q(
      `SELECT entity_type, entity_id, action, before, after, changed_keys, batch_id, actor_id, source
         FROM meta_config_revisions WHERE sheet_id = $1`,
      [id],
    )
    expect(revision.rows).toEqual([{
      entity_type: 'view',
      entity_id: view.rows[0].id,
      action: 'create',
      before: null,
      after: defaultView,
      changed_keys: Object.keys(defaultView),
      batch_id: expect.any(String),
      actor_id: USER,
      source: 'mutation',
    }])
  })

  test('creates the seed template, default view and config revision with both flags on', async () => {
    const id = newSheetId('seeded')
    const description = 'Seeded sheet'
    const res = await postSheet(id, description, baseId, true)
    expect([res.status, res.body.error?.code]).toEqual([200, undefined])
    expect(res.body.data.sheet).toEqual({ id, name, description, baseId, seeded: true })
    expect(await structureCounts(id)).toEqual({ ...createdStructure, fields: 6, records: 5 })

    const view = await q('SELECT id, name, type FROM meta_views WHERE sheet_id = $1', [id])
    expect(view.rows).toEqual([{ id: expect.any(String), name: '默认视图', type: 'grid' }])
    const revisions = await q(
      'SELECT entity_type, entity_id, action, source, actor_id FROM meta_config_revisions WHERE sheet_id = $1',
      [id],
    )
    expect(revisions.rows).toEqual([{
      entity_type: 'view', entity_id: view.rows[0].id, action: 'create', source: 'mutation', actor_id: USER,
    }])
    const fields = await q('SELECT name, type FROM meta_fields WHERE sheet_id = $1 ORDER BY "order"', [id])
    expect(fields.rows).toEqual([
      { name: '产品名称', type: 'string' },
      { name: '数量', type: 'number' },
      { name: '单价', type: 'number' },
      { name: '总价', type: 'formula' },
      { name: '优先级', type: 'select' },
      { name: '关联', type: 'string' },
    ])
    const dependencies = await q(
      `SELECT formula.name AS formula, input.name AS input, dependencies.depends_on_sheet_id
         FROM formula_dependencies dependencies
         JOIN meta_fields formula ON formula.sheet_id = dependencies.sheet_id AND formula.id = dependencies.field_id
         JOIN meta_fields input ON input.sheet_id = dependencies.sheet_id AND input.id = dependencies.depends_on_field_id
        WHERE dependencies.sheet_id = $1 ORDER BY input."order"`,
      [id],
    )
    expect(dependencies.rows).toEqual([
      { formula: '总价', input: '数量', depends_on_sheet_id: null },
      { formula: '总价', input: '单价', depends_on_sheet_id: null },
    ])
    const totals = await q(
      `SELECT (records.data->>formula.id)::int AS total
         FROM meta_records records
         JOIN meta_fields formula ON formula.sheet_id = records.sheet_id AND formula.type = 'formula'
        WHERE records.sheet_id = $1 ORDER BY total`,
      [id],
    )
    expect(totals.rows).toEqual([960, 1000, 3000, 3000, 3000].map(total => ({ total })))
  })

  test('refuses view initialization after the newly inserted sheet is replaced across a savepoint', async () => {
    const id = newSheetId('replacement')
    const pool = poolManager.get()
    const transaction = pool.transaction.bind(pool)
    let originalXmin: string | undefined
    let replacementXmin: string | undefined
    let viewInsertRows: number | null | undefined
    const replaceSheet = vi.spyOn(pool, 'transaction').mockImplementationOnce(handler =>
      transaction(client =>
        handler({
          ...client,
          async query<Row extends QueryResultRow>(...args: Parameters<typeof client.query>) {
            const [sql, params] = args
            if (typeof sql === 'string' && sql.startsWith('INSERT INTO public.meta_sheets ') && params?.[0] === id) {
              await client.query('SAVEPOINT tm01_create')
              const result = await client.query<Row>(...args)
              const first = await client.query<{ xmin: string }>(
                'SELECT xmin::text AS xmin FROM public.meta_sheets WHERE id = $1',
                [id],
              )
              originalXmin = first.rows[0]?.xmin
              await client.query('ROLLBACK TO SAVEPOINT tm01_create')
              // The route connection is still checked out. This transaction commits on another connection.
              replacementXmin = await transaction(async ({ query }) => {
                await query("SET LOCAL lock_timeout = '2s'")
                const replacement = await query<{ xmin: string }>(
                  `INSERT INTO public.meta_sheets (id, base_id, name, recovery_writer_state)
                   VALUES ($1, $2, 'Replacement sheet', NULL) RETURNING xmin::text AS xmin`,
                  [id, baseId],
                )
                return replacement.rows[0]?.xmin
              })
              return result
            }
            const result = await client.query<Row>(...args)
            if (typeof sql === 'string' && /^INSERT INTO (?:public\.)?meta_views /.test(sql) && params?.[1] === id) {
              viewInsertRows = result.rowCount
            }
            return result
          },
        }),
      ),
    )
    try {
      const res = await postSheet(id)
      expect(originalXmin).toEqual(expect.any(String))
      expect(replacementXmin).toEqual(expect.any(String))
      expect(replacementXmin).not.toBe(originalXmin)
      expect(viewInsertRows).toBe(0)
      expect([res.status, res.body.error?.code]).toEqual([409, 'RECOVERY_IN_PROGRESS'])
      const sheet = await q('SELECT name, base_id, recovery_writer_state FROM meta_sheets WHERE id = $1', [id])
      expect(sheet.rows).toEqual([{ name: 'Replacement sheet', base_id: baseId, recovery_writer_state: null }])
      expect(await structureCounts(id)).toEqual(existingSheetOnly)
    } finally {
      replaceSheet.mockRestore()
    }
  })

  test('serializes concurrent creates of the same ID and commits only the winner', async () => {
    const id = newSheetId('concurrent')
    const client = await poolManager.get().getInternalPool().connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [canonicalSheetFenceKey(id)])
      const blocker = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      const pending = Promise.all([postSheet(id, 'First request'), postSheet(id, 'Second request')])
      try {
        await waitForCanonicalFenceWaiters(blocker.rows[0].pid, 2)
      } finally {
        await client.query('ROLLBACK')
        await pending
      }
      const [first, second] = await pending
      expect([first.status, second.status].sort()).toEqual([200, 409])
      const winner = first.status === 200 ? first : second
      const loser = first.status === 409 ? first : second
      expect(loser.body.error.code).toBe('CONFLICT')
      const persisted = await q('SELECT name, description FROM meta_sheets WHERE id = $1', [id])
      expect(persisted.rows).toEqual([{ name, description: winner.body.data.sheet.description }])
      expect(await structureCounts(id)).toEqual(createdStructure)
    } finally {
      client.release()
    }
  })

  test.each([
    { tag: 'live', deletedAt: null },
    { tag: 'soft-deleted', deletedAt: new Date('2026-01-01T00:00:00Z') },
  ])('preserves the $tag sheet on an ID collision', async ({ tag, deletedAt }) => {
    const id = newSheetId(tag)
    await q(
      'INSERT INTO meta_sheets (id, base_id, name, description, deleted_at) VALUES ($1, $2, $3, $4, $5)',
      [id, otherBaseId, 'Existing sheet', 'Existing description', deletedAt],
    )

    const res = await postSheet(id)
    expect([res.status, res.body.error?.code]).toEqual([409, 'CONFLICT'])
    const sheet = await q('SELECT base_id, name, description, deleted_at FROM meta_sheets WHERE id = $1', [id])
    expect(sheet.rows).toEqual([{
      base_id: otherBaseId, name: 'Existing sheet', description: 'Existing description', deleted_at: deletedAt,
    }])
    expect(await structureCounts(id)).toEqual(existingSheetOnly)
  })

  test('observes a durable writer block committed while waiting on the canonical fence', async () => {
    const id = newSheetId('blocked')
    const client = await poolManager.get().getInternalPool().connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [canonicalSheetFenceKey(id)])
      const blocker = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      const pending = postSheet(id).then(res => res)
      try {
        await waitForCanonicalFenceWaiters(blocker.rows[0].pid, 1)
        await client.query(
          "INSERT INTO meta_sheets (id, base_id, name, recovery_writer_state) VALUES ($1, $2, $3, 'applying')",
          [id, baseId, 'Blocked sheet'],
        )
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        await pending
      }
      const res = await pending
      expect([res.status, res.body.error?.code]).toEqual([409, 'RECOVERY_IN_PROGRESS'])
      const sheet = await q('SELECT name, recovery_writer_state FROM meta_sheets WHERE id = $1', [id])
      expect(sheet.rows).toEqual([{ name: 'Blocked sheet', recovery_writer_state: 'applying' }])
      expect(await structureCounts(id)).toEqual(existingSheetOnly)
    } finally {
      client.release()
    }
  })

  test('refuses to materialize a preexisting cross-base link and allows the same-base target', async () => {
    const source = newSheetId('link_source')
    const target = newSheetId('link_target')
    const fieldId = 'fld_tm01_' + TS
    const property = { foreignSheetId: target }
    await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $3)', [source, otherBaseId, 'Link source'])
    await q(
      `INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
       VALUES ($1, $2, 'Future link', 'link', $3::jsonb, 1)`,
      [fieldId, source, JSON.stringify(property)],
    )

    const rejected = await postSheet(target)
    expect([rejected.status, rejected.body.error?.code]).toEqual([400, 'VALIDATION_ERROR'])
    expect(await structureCounts(target)).toEqual(noStructure)
    expect((await q('SELECT property FROM meta_fields WHERE id = $1', [fieldId])).rows).toEqual([{ property }])

    const accepted = await postSheet(target, 'Same-base target', otherBaseId)
    expect([accepted.status, accepted.body.error?.code]).toEqual([200, undefined])
    expect(await structureCounts(target)).toEqual(createdStructure)
  })

  test('rolls back the sheet, view and revision after a late PostgreSQL error and can retry', async () => {
    const id = newSheetId('rollback')
    const pool = poolManager.get()
    const transaction = pool.transaction.bind(pool)
    let beforeFailure: Awaited<ReturnType<typeof structureCounts>> | undefined
    const failBeforeCommit = vi.spyOn(pool, 'transaction').mockImplementationOnce(handler =>
      transaction(async client => {
        const result = await handler(client)
        beforeFailure = await structureCounts(id, client.query)
        await client.query('SELECT 1 / 0')
        return result
      }),
    )
    try {
      const rejected = await postSheet(id)
      expect([rejected.status, rejected.body.error?.code]).toEqual([500, 'INTERNAL_ERROR'])
      expect(beforeFailure).toEqual(createdStructure)
      expect(await structureCounts(id)).toEqual(noStructure)
    } finally {
      failBeforeCommit.mockRestore()
    }

    const accepted = await postSheet(id)
    expect([accepted.status, accepted.body.error?.code]).toEqual([200, undefined])
    expect(await structureCounts(id)).toEqual(createdStructure)
  })

  test('refuses a fresh sheet in a serializable transaction', async () => {
    const id = newSheetId('serializable')
    const pool = poolManager.get()
    const transaction = pool.transaction.bind(pool)
    const forceSerializable = vi.spyOn(pool, 'transaction').mockImplementationOnce(handler =>
      transaction(async client => {
        await client.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE')
        return handler(client)
      }),
    )
    try {
      const res = await postSheet(id)
      expect([res.status, res.body.error?.code]).toEqual([409, 'RECOVERY_IN_PROGRESS'])
      expect(await structureCounts(id)).toEqual(noStructure)
    } finally {
      forceSerializable.mockRestore()
    }
  })

  test('writer fence OFF creates the sheet while the canonical lock is held', async () => {
    const id = newSheetId('fence_off')
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'false')
    const client = await poolManager.get().getInternalPool().connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [canonicalSheetFenceKey(id)])
      const res = await postSheet(id)
      expect([res.status, res.body.error?.code]).toEqual([200, undefined])
      expect(await structureCounts(id)).toEqual(createdStructure)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  test.each([
    ['archive flag off', 'true'],
    ['both flags off', 'false'],
  ])('creates the same empty sheet with %s', async (label, fenceFlag) => {
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'false')
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', fenceFlag)
    const id = newSheetId(label.replaceAll(' ', '_'))

    const res = await postSheet(id)
    expect([res.status, res.body.error?.code]).toEqual([200, undefined])
    expect(await structureCounts(id)).toEqual(createdStructure)
  })
})
