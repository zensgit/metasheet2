/**
 * W1-1 formula freshness — LOCK-B golden matrix (design-lock 2026-07-05, `26af7a560` / #3646),
 * §3 "expression-change bulk recompute". Real-DB.
 *
 * Headline fix: `PATCH /fields/:fieldId` with a `property.expression` change on a formula field
 * previously recomputed NOTHING — every existing record kept the OLD expression's materialized
 * value until its own next write. B1-B6 add a SYNCHRONOUS, pre-commit-COUNT-gated, fail-closed
 * bulk recompute: B1 trigger = the request explicitly carries `property.expression` (fires on
 * both an actual change AND a same-expression re-save); B2 bounds it (env cap, default 1000,
 * over-cap -> 422 + config NOT saved); B3 executes it chunked (200/page) AFTER the config commits,
 * under the editing actor's OWN req (B4, taint skip applies verbatim); B5 write posture = derived
 * raw UPDATE (no version bump, no meta_record_revisions row); B6 = coarse failure reporting +
 * idempotent re-save recovery.
 *
 * Golden coverage (§4 of the lock):
 *  - GF5 (<= cap): ALL live records reflect the new expression; response counts match.
 *  - GF6 (> cap): 422 FORMULA_EXPRESSION_BULK_OVER_CAP; config UNCHANGED; zero rows touched.
 *  - GF7: bulk recompute where the editor is masked on the formula's foreign dependency ->
 *    skipped (taintSkipped == attempted, recomputed == 0), old values preserved; an unmasked
 *    editor's identical PATCH recomputes fully.
 *  - GF8: an injected mid-chunk failure aborts the remaining chunk (failed:true, coarse error)
 *  - GF8-ON: flag-ON parity — a trigger failure INSIDE the engine's fenced txn still propagates:
 *    failed:true, poisoned record zero-committed,
 *    earlier record retained (per-record txn independence), later record not attempted
 *    while whatever already persisted stands; a same-expression re-save (the B1 no-op-resave
 *    trigger) re-runs the recompute and converges to full freshness.
 *  - GF12: a same-expression re-save fires the bulk recompute but records ZERO new
 *    meta_config_revisions rows (the config-revision recorder is diff-first; recompute-trigger
 *    and config-audit-trigger are deliberately decoupled).
 *  - GF11 (bulk part): folded into GF5/GF8 — zero meta_record_revisions rows / no version bump
 *    from the bulk recompute.
 *
 * Runs only with DATABASE_URL (sentinel fails-not-skips in CI per the suite convention).
 */
import { setTimeout as delay } from 'node:timers/promises'
import express, { type Express } from 'express'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest'

import { poolManager } from '../../src/integration/db/connection-pool'
import * as canonical from '../../src/multitable/canonical-sheet-fence'
import * as derived from '../../src/multitable/derived-write-fence'
import { loadSheetFieldRows, snapshotSheetFieldDefinition } from '../../src/multitable/loaders'
import { drainPatchFormulaRepairs, univerMetaRouter } from '../../src/routes/univer-meta'

const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip
const q = (sql: string, params?: unknown[]) => poolManager.get().query(sql, params)

const TS = Date.now()
const BASE_ID = `base_w11bulk_${TS}`

// Sheet ids (meta_sheets.id — no naming constraint).
const SHEET_GF5 = `sheet_w11bulk_gf5_${TS}`
const SHEET_GF6 = `sheet_w11bulk_gf6_${TS}`
const SHEET_GF7 = `sheet_w11bulk_gf7_${TS}`
const SHEET_GF8 = `sheet_w11bulk_gf8_${TS}`
const SHEET_GF12 = `sheet_w11bulk_gf12_${TS}`
const SHEET_FOREIGN = `sheet_w11bulk_foreign_${TS}`

// Field ids — MUST start with `fld_` (multitableFormulaEngine's FIELD_REF_PATTERN only matches
// `{fld_...}` inside an expression; a differently-prefixed id silently fails to resolve as a ref).
const FLD_SHARED_STATUS = `fld_w11bulk_status_${TS}` // on SHEET_FOREIGN, masked for MASKED actor

const FLD_GF5_NAME = `fld_w11bulk_gf5_name_${TS}`
const FLD_GF5_OTHER = `fld_w11bulk_gf5_other_${TS}`
const FLD_GF5_FORMULA = `fld_w11bulk_gf5_formula_${TS}`

const FLD_GF6_NAME = `fld_w11bulk_gf6_name_${TS}`
const FLD_GF6_FORMULA = `fld_w11bulk_gf6_formula_${TS}`

const FLD_GF7_LINK = `fld_w11bulk_gf7_link_${TS}`
const FLD_GF7_FORMULA = `fld_w11bulk_gf7_formula_${TS}`

const FLD_GF8_LINK = `fld_w11bulk_gf8_link_${TS}`
const FLD_GF8_FORMULA = `fld_w11bulk_gf8_formula_${TS}`

const FLD_GF12_NAME = `fld_w11bulk_gf12_name_${TS}`
const FLD_GF12_FORMULA = `fld_w11bulk_gf12_formula_${TS}`

const WRITER = `u_w11bulk_writer_${TS}` // canManageFields, reads everything
const MASKED = `u_w11bulk_masked_${TS}` // canManageFields, denied FLD_SHARED_STATUS

const REC_FOREIGN = `rec_w11bulk_foreign_${TS}` // on SHEET_FOREIGN, status='paid'
const REC_GF5 = [`rec_w11bulk_gf5_1_${TS}`, `rec_w11bulk_gf5_2_${TS}`, `rec_w11bulk_gf5_3_${TS}`]
const REC_GF6 = [`rec_w11bulk_gf6_1_${TS}`, `rec_w11bulk_gf6_2_${TS}`, `rec_w11bulk_gf6_3_${TS}`]
const REC_GF7 = [`rec_w11bulk_gf7_1_${TS}`, `rec_w11bulk_gf7_2_${TS}`]
// Alphabetically ordered (a/b/c) so the route's `ORDER BY id ASC` gives a deterministic
// processing order: rec_a is attempted (and persisted) BEFORE the poisoned rec_b.
const REC_GF8_A = `rec_w11bulk_gf8_a_${TS}`
const REC_GF8_B = `rec_w11bulk_gf8_b_${TS}`
const REC_GF8_C = `rec_w11bulk_gf8_c_${TS}`
const REC_GF12 = [`rec_w11bulk_gf12_1_${TS}`, `rec_w11bulk_gf12_2_${TS}`]

// GF8-ON — the flag-ON parity of GF8. PURE formula (no relation-agg) so the write goes through the
// ENGINE's fenced-txn path (`recalculateRecordFromData` under MULTITABLE_ENABLE_WRITER_FENCE), which is
// unlike GF8, where failure is injected before the merge.
// Alphabetical a/b/c for the route's deterministic ORDER BY id ASC processing order.
const SHEET_GF8ON = `sheet_w11bulk_gf8on_${TS}`
const FLD_GF8ON_NAME = `fld_w11bulk_gf8on_name_${TS}`
const FLD_GF8ON_FORMULA = `fld_w11bulk_gf8on_formula_${TS}`
const REC_GF8ON_A = `rec_w11bulk_gf8on_a_${TS}`
const REC_GF8ON_B = `rec_w11bulk_gf8on_b_${TS}`
const REC_GF8ON_C = `rec_w11bulk_gf8on_c_${TS}`
// Injection artifacts (shared-DB discipline: the trigger is WHEN-scoped to exactly REC_GF8ON_B, so no
// other file/fixture in the sequential real-DB bundle can ever fire it; both are dropped in finally).
const GF8ON_POISON_FN = `w11bulk_gf8on_poison_${TS}`
const GF8ON_POISON_TRG = `trg_w11bulk_gf8on_poison_${TS}`

function buildApp(userId: string): Express {
  const a = express()
  a.use(express.json())
  a.use((req, _res, next) => {
    // canManageFields now requires multitable:manage-schema (src/multitable/manage-schema-permission.ts)
    const perms = ['multitable:write', 'multitable:manage-schema']
    Object.assign(req, { user: { id: userId, roles: ['member'], perms, permissions: perms } })
    next()
  })
  a.use('/api/multitable', univerMetaRouter())
  return a
}
const patchField = (userId: string, fieldId: string, body: Record<string, unknown>) =>
  request(buildApp(userId)).patch(`/api/multitable/fields/${fieldId}`).send(body)

// Interleave a second operation after computation and before the actual PostgreSQL merge.
// Restore first so the second operation's own materialization runs normally.
function beforeMerge(recordId: string, run: () => Promise<void>) {
  const original = derived.applyFencedDerivedDataMerge
  const merge = vi.spyOn(derived, 'applyFencedDerivedDataMerge').mockImplementation(async (...args) => {
    if (args[2] === recordId) {
      merge.mockRestore()
      await run()
    }
    return original(...args)
  })
  return merge
}

async function readFormulaField(recordId: string, fieldId: string): Promise<unknown> {
  const r = await q('SELECT data FROM meta_records WHERE id = $1', [recordId])
  const data = (r.rows[0] as { data: unknown } | undefined)?.data
  const parsed = typeof data === 'string' ? JSON.parse(data) : data
  return (parsed as Record<string, unknown> | undefined)?.[fieldId]
}
async function fieldExpression(fieldId: string): Promise<string | null> {
  const r = await q('SELECT property FROM meta_fields WHERE id = $1', [fieldId])
  const prop = (r.rows[0] as { property: unknown } | undefined)?.property
  const parsed = typeof prop === 'string' ? JSON.parse(prop) : prop
  return (parsed as { expression?: string } | undefined)?.expression ?? null
}
async function configRevisionCount(sheetId: string, fieldId: string): Promise<number> {
  const r = await q(
    'SELECT COUNT(*)::int AS n FROM meta_config_revisions WHERE sheet_id = $1 AND entity_id = $2',
    [sheetId, fieldId],
  )
  return Number((r.rows[0] as { n: number }).n)
}
async function recordRevisionCount(recordId: string): Promise<number> {
  const r = await q('SELECT COUNT(*)::int AS n FROM meta_record_revisions WHERE record_id = $1', [recordId])
  return Number((r.rows[0] as { n: number }).n)
}
async function recordVersion(recordId: string): Promise<number> {
  const r = await q('SELECT version FROM meta_records WHERE id = $1', [recordId])
  return Number((r.rows[0] as { version: number }).version)
}

const relCountExpr = (linkFieldId: string) => `RELCOUNTIF("${linkFieldId}","${FLD_SHARED_STATUS}","is","paid")`

describeIfDatabase('W1-1 LOCK-B golden matrix — expression-change bulk recompute (real DB)', () => {
  beforeAll(async () => {
    await q('INSERT INTO meta_bases (id, name) VALUES ($1,$2)', [BASE_ID, 'W1-1 Bulk Base'])
    for (const sheetId of [SHEET_GF5, SHEET_GF6, SHEET_GF7, SHEET_GF8, SHEET_GF8ON, SHEET_GF12, SHEET_FOREIGN]) {
      await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1,$2,$3)', [sheetId, BASE_ID, sheetId])
    }
    for (const id of [WRITER, MASKED]) {
      await q(
        `INSERT INTO users (id, email, name, password_hash, role, permissions, is_active, is_admin)
         VALUES ($1,$2,$1,'x','member',$3::jsonb, TRUE, FALSE) ON CONFLICT (id) DO UPDATE SET permissions = EXCLUDED.permissions`,
        [id, `${id}@t.local`, JSON.stringify(['multitable:read', 'multitable:write', 'multitable:manage-schema'])],
      )
    }

    // Shared foreign sheet (relation-agg target for GF7/GF8) — one status field, masked for MASKED.
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_SHARED_STATUS, SHEET_FOREIGN, 'Status', 'string', '{}', 1])
    await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)', [REC_FOREIGN, SHEET_FOREIGN, JSON.stringify({ [FLD_SHARED_STATUS]: 'paid' })])
    await q('INSERT INTO field_permissions (sheet_id, field_id, subject_type, subject_id, visible, read_only) VALUES ($1,$2,$3,$4,$5,$6)', [SHEET_FOREIGN, FLD_SHARED_STATUS, 'user', MASKED, false, false])

    // ---- GF5 sheet: 3 records, pure formula (=NAME), PATCH to a different pure expression ----
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_GF5_NAME, SHEET_GF5, 'Name', 'string', '{}', 1])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_GF5_OTHER, SHEET_GF5, 'Other', 'string', '{}', 2])
    await q(
      'INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_GF5_FORMULA, SHEET_GF5, 'Formula', 'formula', JSON.stringify({ expression: `={${FLD_GF5_NAME}}` }), 3],
    )
    for (const [i, rid] of REC_GF5.entries()) {
      await q(
        'INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)',
        [rid, SHEET_GF5, JSON.stringify({ [FLD_GF5_NAME]: `name${i}`, [FLD_GF5_OTHER]: `other${i}`, [FLD_GF5_FORMULA]: `name${i}` })],
      )
    }

    // ---- GF6 sheet: 3 records, cap will be set to 2 for the test ----
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_GF6_NAME, SHEET_GF6, 'Name', 'string', '{}', 1])
    await q(
      'INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_GF6_FORMULA, SHEET_GF6, 'Formula', 'formula', JSON.stringify({ expression: `={${FLD_GF6_NAME}}` }), 2],
    )
    for (const [i, rid] of REC_GF6.entries()) {
      await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)', [rid, SHEET_GF6, JSON.stringify({ [FLD_GF6_NAME]: `name${i}` })])
    }

    // ---- GF7 sheet: relation-agg formula reaching SHEET_FOREIGN's masked status field ----
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_GF7_LINK, SHEET_GF7, 'Link', 'link', JSON.stringify({ foreignSheetId: SHEET_FOREIGN }), 1])
    await q(
      'INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_GF7_FORMULA, SHEET_GF7, 'Formula', 'formula', JSON.stringify({ expression: relCountExpr(FLD_GF7_LINK) }), 2],
    )
    for (const rid of REC_GF7) {
      await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)', [rid, SHEET_GF7, JSON.stringify({ [FLD_GF7_LINK]: [REC_FOREIGN], [FLD_GF7_FORMULA]: 1 })])
      await q('INSERT INTO meta_links (id, field_id, record_id, foreign_record_id) VALUES ($1,$2,$3,$4)', [`lnk_${rid}`, FLD_GF7_LINK, rid, REC_FOREIGN])
    }

    // ---- GF8 sheet: relation-agg formula (per-record UPDATE unwrapped -> a per-record query
    // failure propagates), 3 records rec_a/rec_b/rec_c (alphabetical -> deterministic iteration
    // order per the route's `ORDER BY id ASC`).
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_GF8_LINK, SHEET_GF8, 'Link', 'link', JSON.stringify({ foreignSheetId: SHEET_FOREIGN }), 1])
    await q(
      'INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_GF8_FORMULA, SHEET_GF8, 'Formula', 'formula', JSON.stringify({ expression: relCountExpr(FLD_GF8_LINK) }), 2],
    )
    for (const rid of [REC_GF8_A, REC_GF8_B, REC_GF8_C]) {
      await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)', [rid, SHEET_GF8, JSON.stringify({ [FLD_GF8_LINK]: [REC_FOREIGN], [FLD_GF8_FORMULA]: 0 })])
      await q('INSERT INTO meta_links (id, field_id, record_id, foreign_record_id) VALUES ($1,$2,$3,$4)', [`lnk_${rid}`, FLD_GF8_LINK, rid, REC_FOREIGN])
    }

    // ---- GF12 sheet: pure formula, 2 records, re-save decoupling ----
    // GF8-ON fixture: pure formula `={name}` seeded stale — the engine fenced-txn write path's sheet.
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_GF8ON_NAME, SHEET_GF8ON, 'Name', 'string', '{}', 1])
    await q(
      'INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_GF8ON_FORMULA, SHEET_GF8ON, 'Formula', 'formula', JSON.stringify({ expression: `={${FLD_GF8ON_NAME}}` }), 2],
    )
    for (const [i, rid] of [REC_GF8ON_A, REC_GF8ON_B, REC_GF8ON_C].entries()) {
      await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)', [rid, SHEET_GF8ON, JSON.stringify({ [FLD_GF8ON_NAME]: `n${i}`, [FLD_GF8ON_FORMULA]: 'stale' })])
    }

    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_GF12_NAME, SHEET_GF12, 'Name', 'string', '{}', 1])
    await q(
      'INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_GF12_FORMULA, SHEET_GF12, 'Formula', 'formula', JSON.stringify({ expression: `={${FLD_GF12_NAME}}` }), 2],
    )
    for (const [i, rid] of REC_GF12.entries()) {
      // seed the formula field STALE (as if the expression changed earlier and this record never
      // got a subsequent write) so the re-save's recompute has something visible to refresh.
      await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)', [rid, SHEET_GF12, JSON.stringify({ [FLD_GF12_NAME]: `n${i}`, [FLD_GF12_FORMULA]: 'stale' })])
    }
  })

  afterEach(() => {
    delete process.env.MULTITABLE_FORMULA_BULK_RECOMPUTE_MAX_ROWS
  })

  afterAll(async () => {
    const allSheets = [SHEET_GF5, SHEET_GF6, SHEET_GF7, SHEET_GF8, SHEET_GF8ON, SHEET_GF12, SHEET_FOREIGN]
    await q('DELETE FROM meta_links WHERE field_id = ANY($1::text[])', [[FLD_GF7_LINK, FLD_GF8_LINK]]).catch(() => {})
    await q('DELETE FROM formula_dependencies WHERE sheet_id = ANY($1::text[])', [allSheets]).catch(() => {})
    await q('DELETE FROM field_permissions WHERE sheet_id = $1', [SHEET_FOREIGN]).catch(() => {})
    await q('DELETE FROM meta_config_revisions WHERE sheet_id = ANY($1::text[])', [allSheets]).catch(() => {})
    await q('DELETE FROM meta_record_revisions WHERE sheet_id = ANY($1::text[])', [allSheets]).catch(() => {})
    await q('DELETE FROM meta_records WHERE sheet_id = ANY($1::text[])', [allSheets]).catch(() => {})
    await q('DELETE FROM meta_fields WHERE sheet_id = ANY($1::text[])', [allSheets]).catch(() => {})
    await q('DELETE FROM meta_sheets WHERE id = ANY($1::text[])', [allSheets]).catch(() => {})
    await q('DELETE FROM meta_bases WHERE id = $1', [BASE_ID]).catch(() => {})
    await q('DELETE FROM users WHERE id = ANY($1::text[])', [[WRITER, MASKED]]).catch(() => {})
  })

  test('sentinel: DATABASE_URL set (real DB run, not skipped)', () => {
    expect(process.env.DATABASE_URL).toBeTruthy()
  })

  test('GF5 (<= cap): ALL live records reflect the new expression; response counts match; zero meta_record_revisions/version-bump (GF11 bulk part)', async () => {
    const versionsBefore = await Promise.all(REC_GF5.map(recordVersion))
    const res = await patchField(WRITER, FLD_GF5_FORMULA, { property: { expression: `={${FLD_GF5_OTHER}}` } })
    expect(res.status).toBe(200)
    expect(res.body?.data?.bulkRecompute).toMatchObject({ attempted: 3, recomputed: 3, taintSkipped: 0, failed: false })

    for (const [i, rid] of REC_GF5.entries()) {
      expect(await readFormulaField(rid, FLD_GF5_FORMULA)).toBe(`other${i}`)
      expect(await recordRevisionCount(rid)).toBe(0)
    }
    const versionsAfter = await Promise.all(REC_GF5.map(recordVersion))
    expect(versionsAfter).toEqual(versionsBefore) // B5: derived materialization, no version bump
  })

  test('GF6 (> cap): 422 FORMULA_EXPRESSION_BULK_OVER_CAP; config UNCHANGED; zero rows touched', async () => {
    process.env.MULTITABLE_FORMULA_BULK_RECOMPUTE_MAX_ROWS = '2' // sheet has 3 live records
    const before = await fieldExpression(FLD_GF6_FORMULA)
    const res = await patchField(WRITER, FLD_GF6_FORMULA, { property: { expression: `=999` } })
    expect(res.status).toBe(422)
    expect(res.body?.error?.code).toBe('FORMULA_EXPRESSION_BULK_OVER_CAP')
    expect(res.body?.error?.total).toBe(3)
    expect(res.body?.error?.max).toBe(2)
    // Config NOT saved — re-read proves the OLD expression, not the rejected one.
    expect(await fieldExpression(FLD_GF6_FORMULA)).toBe(before)
    expect(before).not.toBe('999')
    // Zero rows touched.
    for (const rid of REC_GF6) {
      expect(await recordRevisionCount(rid)).toBe(0)
    }
  })

  test('GF7: masked editor -> recompute SKIPPED (taintSkipped == attempted, recomputed == 0), old values preserved; unmasked editor -> recomputes fully', async () => {
    // MASKED cannot read SHEET_FOREIGN's status field (the RELCOUNTIF criteria) -> the bulk
    // recompute must taint-skip the WHOLE field for every record, leaving the seeded value (1)
    // untouched.
    const resMasked = await patchField(MASKED, FLD_GF7_FORMULA, { property: { expression: relCountExpr(FLD_GF7_LINK) } })
    expect(resMasked.status).toBe(200)
    expect(resMasked.body?.data?.bulkRecompute).toMatchObject({ attempted: 2, recomputed: 0, taintSkipped: 2, failed: false })
    for (const rid of REC_GF7) {
      expect(await readFormulaField(rid, FLD_GF7_FORMULA)).toBe(1) // unchanged (seeded value)
    }

    // WRITER can read everything -> the SAME expression (re-save) now fully recomputes.
    const resWriter = await patchField(WRITER, FLD_GF7_FORMULA, { property: { expression: relCountExpr(FLD_GF7_LINK) } })
    expect(resWriter.status).toBe(200)
    expect(resWriter.body?.data?.bulkRecompute).toMatchObject({ attempted: 2, recomputed: 2, taintSkipped: 0, failed: false })
    for (const rid of REC_GF7) {
      expect(await readFormulaField(rid, FLD_GF7_FORMULA)).toBe(1) // RELCOUNTIF(link, status='paid') -> 1 match
    }
  })

  test('GF8: injected mid-chunk failure aborts remaining work (config stands, failed:true) — a same-expression re-save converges to full freshness', async () => {
    // The source read is batched. The per-record merge is still independent.
    const merge = beforeMerge(REC_GF8_B, async () => { throw new Error('injected mid-chunk failure') })

    let res: request.Response
    try {
      res = await patchField(WRITER, FLD_GF8_FORMULA, { property: { expression: relCountExpr(FLD_GF8_LINK) } })
    } finally {
      merge.mockRestore()
    }
    expect(res!.status).toBe(200) // the CONFIG patch itself succeeds — recompute failure never rolls it back
    expect(await fieldExpression(FLD_GF8_FORMULA)).toBe(relCountExpr(FLD_GF8_LINK))
    expect(res!.body?.data?.bulkRecompute).toEqual({
      attempted: 3, recomputed: 1, taintSkipped: 0, failed: true, error: 'BULK_RECOMPUTE_FAILED',
    })

    // rec_a (before the poison in ORDER BY id ASC) DID get recomputed and persisted; rec_b/rec_c
    // (poisoned / after) remain stale — "strictly no worse than today", not silently corrupted.
    expect(await readFormulaField(REC_GF8_A, FLD_GF8_FORMULA)).toBe(1)
    expect(await readFormulaField(REC_GF8_B, FLD_GF8_FORMULA)).toBe(0)
    expect(await readFormulaField(REC_GF8_C, FLD_GF8_FORMULA)).toBe(0)

    // Recovery: a same-expression re-save (B1 fires on expression-present, not expression-changed)
    // re-runs the recompute (no poison this time) and converges ALL records to full freshness.
    const revBefore = await configRevisionCount(SHEET_GF8, FLD_GF8_FORMULA)
    const resave = await patchField(WRITER, FLD_GF8_FORMULA, { property: { expression: relCountExpr(FLD_GF8_LINK) } })
    expect(resave.status).toBe(200)
    expect(resave.body?.data?.bulkRecompute).toMatchObject({ attempted: 3, recomputed: 3, taintSkipped: 0, failed: false })
    for (const rid of [REC_GF8_A, REC_GF8_B, REC_GF8_C]) {
      expect(await readFormulaField(rid, FLD_GF8_FORMULA)).toBe(1)
    }
    // The re-save is a config no-op (identical expression) -> no NEW meta_config_revisions row.
    expect(await configRevisionCount(SHEET_GF8, FLD_GF8_FORMULA)).toBe(revBefore)
  })

  test('GF8-ON: a failure INSIDE the engine fenced txn (flag ON) propagates — failed:true, poisoned record ZERO-committed, earlier record retained, later record not executed; healthy re-save converges', async () => {
    // Under MULTITABLE_ENABLE_WRITER_FENCE the engine's fence+UPDATE run on their own transaction
    // client. The WHEN-scoped BEFORE UPDATE trigger fires inside that fenced transaction.
    // Contract pinned here (owner GF8-ON review, 2026-07-17, adapted to the v2 per-record txn architecture):
    //  • the v2 atomicity unit is ONE record's fence+UPDATE txn — the poisoned record is ZERO-committed;
    //  • records already materialized earlier in the chunk KEEP their committed values (the original GF8
    //    partial-progress contract — per-record independence, NOT v1's per-chunk rollback);
    //  • the failure PROPAGATES: bulkRecompute reports failed:true (B6 abort) instead of silently
    //    mislabeling an infra failure as taintSkipped with failed:false (the pre-fix engine swallowed the
    //    fenced-txn error to null — reverting FormulaFencedWriteError propagation reds exactly this test);
    //  • records after the poison are NOT attempted (abort semantics, same as GF8).
    await q(`CREATE OR REPLACE FUNCTION ${GF8ON_POISON_FN}() RETURNS trigger AS $$
             BEGIN RAISE EXCEPTION 'injected fenced-txn failure (GF8-ON)'; END $$ LANGUAGE plpgsql`)
    await q(`CREATE TRIGGER ${GF8ON_POISON_TRG} BEFORE UPDATE ON meta_records
             FOR EACH ROW WHEN (NEW.id = '${REC_GF8ON_B}') EXECUTE FUNCTION ${GF8ON_POISON_FN}()`)
    const prevFence = process.env.MULTITABLE_ENABLE_WRITER_FENCE
    process.env.MULTITABLE_ENABLE_WRITER_FENCE = 'true'
    try {
      const res = await patchField(WRITER, FLD_GF8ON_FORMULA, { property: { expression: `={${FLD_GF8ON_NAME}}` } })
      expect(res.status).toBe(200) // the config PATCH stands — recompute failure never rolls it back
      expect(res.body?.data?.bulkRecompute).toEqual({
        attempted: 3, recomputed: 1, taintSkipped: 0, failed: true, error: 'BULK_RECOMPUTE_FAILED',
      })
      // rec_a (before the poison in ORDER BY id ASC): its OWN fenced txn committed — retained.
      expect(await readFormulaField(REC_GF8ON_A, FLD_GF8ON_FORMULA)).toBe('n0')
      // rec_b: the fenced txn rolled back — ZERO-committed, stale value byte-preserved.
      expect(await readFormulaField(REC_GF8ON_B, FLD_GF8ON_FORMULA)).toBe('stale')
      // rec_c (after the poison): never attempted (abort remaining).
      expect(await readFormulaField(REC_GF8ON_C, FLD_GF8ON_FORMULA)).toBe('stale')

      // Positive control for the HEALTHY flag-ON path (anti-vacuous): drop the poison, keep the fence ON —
      // a same-expression re-save converges every record through the fenced txn.
      await q(`DROP TRIGGER IF EXISTS ${GF8ON_POISON_TRG} ON meta_records`)
      const resave = await patchField(WRITER, FLD_GF8ON_FORMULA, { property: { expression: `={${FLD_GF8ON_NAME}}` } })
      expect(resave.status).toBe(200)
      expect(resave.body?.data?.bulkRecompute).toMatchObject({ attempted: 3, recomputed: 3, taintSkipped: 0, failed: false })
      expect(await readFormulaField(REC_GF8ON_A, FLD_GF8ON_FORMULA)).toBe('n0')
      expect(await readFormulaField(REC_GF8ON_B, FLD_GF8ON_FORMULA)).toBe('n1')
      expect(await readFormulaField(REC_GF8ON_C, FLD_GF8ON_FORMULA)).toBe('n2')
    } finally {
      if (prevFence === undefined) delete process.env.MULTITABLE_ENABLE_WRITER_FENCE
      else process.env.MULTITABLE_ENABLE_WRITER_FENCE = prevFence
      await q(`DROP TRIGGER IF EXISTS ${GF8ON_POISON_TRG} ON meta_records`).catch(() => {})
      await q(`DROP FUNCTION IF EXISTS ${GF8ON_POISON_FN}()`).catch(() => {})
    }
  })

  test('GF12: a same-expression re-save fires the bulk recompute but records ZERO new meta_config_revisions rows (recompute-trigger and config-audit-trigger are decoupled)', async () => {
    const before = await Promise.all(REC_GF12.map((rid) => readFormulaField(rid, FLD_GF12_FORMULA)))
    expect(before).toEqual(['stale', 'stale'])
    const revBefore = await configRevisionCount(SHEET_GF12, FLD_GF12_FORMULA)

    // Re-save the SAME expression already stored (`={${FLD_GF12_NAME}}`).
    const res = await patchField(WRITER, FLD_GF12_FORMULA, { property: { expression: `={${FLD_GF12_NAME}}` } })
    expect(res.status).toBe(200)
    expect(res.body?.data?.bulkRecompute).toMatchObject({ attempted: 2, recomputed: 2, taintSkipped: 0, failed: false })

    // Recompute DID fire — the stale seeded values are now fresh.
    expect(await readFormulaField(REC_GF12[0], FLD_GF12_FORMULA)).toBe('n0')
    expect(await readFormulaField(REC_GF12[1], FLD_GF12_FORMULA)).toBe('n1')

    // But the config-audit trail is untouched — a no-op re-save records no new revision row.
    expect(await configRevisionCount(SHEET_GF12, FLD_GF12_FORMULA)).toBe(revBefore)
  })

  describe('RELSUMIF same-expression recovery', () => {
    const sheets: string[] = []

    afterEach(async () => {
      const ids = sheets.splice(0)
      await q('DELETE FROM record_permissions WHERE sheet_id = ANY($1::text[])', [ids])
      await q('DELETE FROM field_permissions WHERE sheet_id = ANY($1::text[])', [ids])
      await q('DELETE FROM meta_views WHERE sheet_id = ANY($1::text[])', [ids])
      await q('DELETE FROM meta_links WHERE field_id IN (SELECT id FROM meta_fields WHERE sheet_id = ANY($1::text[]))', [ids])
      await q('DELETE FROM formula_dependencies WHERE sheet_id = ANY($1::text[])', [ids])
      await q('DELETE FROM meta_record_revisions WHERE sheet_id = ANY($1::text[])', [ids])
      await q('DELETE FROM meta_config_revisions WHERE sheet_id = ANY($1::text[])', [ids])
      await q('DELETE FROM meta_records WHERE sheet_id = ANY($1::text[])', [ids])
      await q('DELETE FROM meta_fields WHERE sheet_id = ANY($1::text[])', [ids])
      await q('DELETE FROM meta_sheets WHERE id = ANY($1::text[])', [ids])
    })

    async function seed(scenario: string, criterionType: 'string' | 'lookup' | 'rollup' = 'string') {
      const key = `bulk_rel_${scenario}_${TS}`
      const main = `sheet_m_${key}`
      const foreign = `sheet_f_${key}`
      const amount = `fld_amount_${key}`
      const status = `fld_status_${key}`
      const link = `fld_link_${key}`
      const criterion = `fld_criterion_${key}`
      const total = `fld_total_${key}`
      const other = `fld_other_${key}`
      const target = criterionType === 'string' ? status : amount
      const expression = `RELSUMIF("${link}","${amount}","${target}","is",{${criterion}})`
      const amounts = [10, 20, 5]
      const orders = amounts.map(n => `rec_${n}_${key}`)
      const row = `rec_main_${key}`
      sheets.push(main, foreign)
      await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1,$3,$1), ($2,$3,$2)', [main, foreign, BASE_ID])
      for (const [sheet, id, type, property] of [
        [foreign, amount, 'number', {}],
        [foreign, status, 'string', {}],
        [main, link, 'link', { foreignSheetId: foreign }],
        [main, criterion, criterionType, criterionType === 'string' ? {} : {
          linkFieldId: link, foreignSheetId: foreign, targetFieldId: amount,
          ...(criterionType === 'rollup' ? { aggregation: 'max' } : {}),
        }],
        [main, total, 'formula', { expression }],
        [main, other, 'formula', { expression: '=1' }],
      ] as const) {
        await q('INSERT INTO meta_fields (sheet_id, id, name, type, property, "order") VALUES ($1,$2,$2,$3,$4::jsonb,0)',
          [sheet, id, type, property])
      }
      for (const [i, value] of amounts.entries()) {
        await q('INSERT INTO meta_records (sheet_id, id, data, version) VALUES ($1,$2,$3::jsonb,1)',
          [foreign, orders[i], { [amount]: value, [status]: i === 2 ? 'pending' : 'paid' }])
      }
      async function addRow(id: string, links: string[], previous: number | string) {
        const data = { [link]: links, ...(criterionType === 'string' ? { [criterion]: 'paid' } : {}), [total]: previous, [other]: 77 }
        await q('INSERT INTO meta_records (sheet_id, id, data, version) VALUES ($1,$2,$3::jsonb,1)', [main, id, data])
        for (const target of links) {
          await q('INSERT INTO meta_links (id, field_id, record_id, foreign_record_id) VALUES ($1,$2,$3,$4)',
            [`lnk_${id}_${target}`, link, id, target])
        }
      }
      await addRow(row, criterionType === 'lookup' ? [orders[0]] : orders, '#ERROR!')
      const resave = () => patchField(WRITER, total, { property: { expression } }).expect(200)
      return { main, foreign, total, amount, criterion, link, other, orders, row, addRow, resave }
    }

    test('replaces only the requested historical error, including an empty relation, without authoring a revision', async () => {
      const { main, total, other, row, addRow, resave } = await seed('history')
      // A field manager may omit plugin-owned settings on a same-expression save.
      const stockPreparation = { ownership: 'plm_system', extension: true, preserveOnRefresh: false }
      await q('UPDATE meta_fields SET property = property || $2::jsonb WHERE id = $1', [total, { stockPreparation }])
      const empty = `rec_empty_${TS}`
      await addRow(empty, [], '#ERROR!')
      const viewId = `view_bulk_rel_${TS}`
      await q("INSERT INTO meta_views (id, sheet_id, name, type, filter_info, sort_info, hidden_field_ids, config) VALUES ($1,$2,'Grid','grid','{}','{}','[]','{}')",
        [viewId, main])
      const result = await resave()
      expect(result.body.data.bulkRecompute).toEqual({ attempted: 2, recomputed: 2, taintSkipped: 0, failed: false })
      expect(await readFormulaField(row, total)).toBe(30)
      expect(await readFormulaField(empty, total)).toBeNull()
      expect(await readFormulaField(row, other)).toBe(77)
      expect(await recordVersion(row)).toBe(1)
      expect(await recordRevisionCount(row)).toBe(0)
      expect(await configRevisionCount(main, total)).toBe(0)
      const field = await q('SELECT property FROM meta_fields WHERE id = $1', [total])
      expect(field.rows[0].property.stockPreparation).toEqual(stockPreparation)
      const read = await request(buildApp(WRITER)).get(`/api/multitable/records/${row}`).expect(200)
      expect(read.body.data.record.data[total]).toBe(30)
      const grid = await request(buildApp(WRITER)).get('/api/multitable/view').query({ sheetId: main, viewId }).expect(200)
      expect(grid.body.data.rows.find((r: { id: string }) => r.id === row)).toMatchObject({ data: { [total]: 30 } })
    })

    test.each(['lookup', 'rollup'] as const)('hydrates a same-row %s criterion before repairing the total', async type => {
      const { total, criterion, row, resave } = await seed(type, type)
      const result = await resave()
      expect(result.body.data.bulkRecompute).toEqual({ attempted: 1, recomputed: 1, taintSkipped: 0, failed: false })
      expect(await readFormulaField(row, total)).toBe(type === 'lookup' ? 10 : 20)
      expect(await readFormulaField(row, criterion)).toBeUndefined()
    })

    test('skips the total when the editor cannot read the lookup criterion', async () => {
      const { main, total, criterion, row, resave } = await seed('masked', 'lookup')
      await q("INSERT INTO field_permissions (sheet_id, field_id, subject_type, subject_id, visible, read_only) VALUES ($1,$2,'user',$3,false,false)",
        [main, criterion, WRITER])
      const result = await resave()
      expect(await readFormulaField(row, total)).toBe('#ERROR!')
      expect(result.body.data.bulkRecompute).toEqual({ attempted: 1, recomputed: 0, taintSkipped: 1, failed: false })
    })

    test('keeps a complete sum when one linked order is unreadable, and repairs a fully readable row', async () => {
      const { foreign, orders, total, row, addRow, resave } = await seed('partial')
      const visible = `rec_visible_${TS}`
      await addRow(visible, [orders[0]], '#ERROR!')
      await q('UPDATE meta_records SET data = data || $2::jsonb WHERE id = $1', [row, { [total]: 30 }])
      await q("INSERT INTO record_permissions (sheet_id, record_id, subject_type, subject_id, access_level) VALUES ($1,$2,'user',$3,'none')",
        [foreign, orders[1], WRITER])
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled = true WHERE id = $1', [foreign])
      // The unreadable row sorts first. Its permission skip still counts if the next merge fails.
      const merge = beforeMerge(visible, async () => { throw new Error('injected failure after a skip') })
      try {
        const partial = await resave()
        expect(partial.body.data.bulkRecompute).toEqual({
          attempted: 2, recomputed: 0, taintSkipped: 1, failed: true, error: 'BULK_RECOMPUTE_FAILED',
        })
        expect(await readFormulaField(visible, total)).toBe('#ERROR!')
        expect(await readFormulaField(row, total)).toBe(30)
      } finally {
        merge.mockRestore()
      }
      const result = await resave()
      expect(await readFormulaField(visible, total)).toBe(10)
      expect(await readFormulaField(row, total)).toBe(30)
      expect(result.body.data.bulkRecompute).toEqual({ attempted: 2, recomputed: 1, taintSkipped: 1, failed: false })
    })

    test('retains the first 200 results on a second-page failure and converges on re-save', async () => {
      const { main, row, total, resave } = await seed('pages')
      // Sort the 200 empty rows ahead of the linked row in the route's ORDER BY id.
      await q(`INSERT INTO meta_records (sheet_id, id, data, version)
        SELECT $1, 'rec_a_' || n || '_' || $1, $2::jsonb, 1 FROM generate_series(1, 200) AS n`,
      [main, { [total]: '#ERROR!' }])
      const merge = beforeMerge(row, async () => { throw new Error('injected second-page failure') })
      try {
        const result = await resave()
        expect(result.body.data.bulkRecompute).toEqual({
          attempted: 201, recomputed: 200, taintSkipped: 0, failed: true, error: 'BULK_RECOMPUTE_FAILED',
        })
        const repaired = await q(`SELECT count(*)::int AS n FROM meta_records
          WHERE sheet_id = $1 AND data -> $2::text = 'null'::jsonb AND version = 1`, [main, total])
        expect(repaired.rows[0].n).toBe(200)
        expect(await readFormulaField(row, total)).toBe('#ERROR!')
      } finally {
        merge.mockRestore()
      }
      const retry = await resave()
      expect(retry.body.data.bulkRecompute).toEqual({ attempted: 201, recomputed: 201, taintSkipped: 0, failed: false })
      expect(await readFormulaField(row, total)).toBe(30)
    })

    test.each(['link', 'amount'] as const)('never overwrites a newer %s edit while repairing a row', async change => {
      const { main, foreign, total, amount, link, orders, row, resave } = await seed(change)
      let edit: request.Response | undefined
      const merge = beforeMerge(row, async () => {
        const local = change === 'link'
        edit = await request(buildApp(WRITER)).patch(`/api/multitable/records/${local ? row : orders[0]}`)
          .send({
            sheetId: local ? main : foreign, expectedVersion: 1,
            data: local ? { [link]: [orders[1]] } : { [amount]: 17 },
          })
      })
      try {
        const result = await resave()
        expect(edit?.status).toBe(200)
        expect(await recordVersion(row)).toBe(change === 'link' ? 2 : 1)
        expect(await readFormulaField(row, total)).toBe(change === 'link' ? 20 : 37)
        expect(result.body.data.bulkRecompute).toEqual({ attempted: 1, recomputed: 1, taintSkipped: 0, failed: false })
      } finally {
        merge.mockRestore()
      }
    })

    // The holder commits as soon as PostgreSQL sees a waiter or the request
    // finishes. The synchronization does not depend on how long the edit takes.
    async function observeWhileLocked(pid: number, operation: request.Test) {
      let settled = false
      const pending = operation.timeout({ deadline: 8_000 }).then(response => response).finally(() => { settled = true })
      void pending.catch(() => undefined)
      while (!settled) {
        const blocked = await q('SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid))', [pid])
        if (blocked.rows.length) return { pending, waited: true }
        await delay(5)
      }
      return { pending, waited: false }
    }

    test.each(['readable', 'denied'] as const)('a formula save retries a busy link edit using the committed %s inputs', async visibility => {
      const { foreign, orders, link, row, total, other, addRow, resave } = await seed('busy_' + visibility)
      const free = `rec_free_${TS}`
      await addRow(free, [orders[0]], '#ERROR!')
      const denied = visibility === 'denied'
      if (denied) await q('UPDATE meta_sheets SET row_level_read_permissions_enabled = true WHERE id = $1', [foreign])

      // The optimistic pass reads [10, 20, 5]. The retry must see only [20]
      // and must resolve visibility again after the editor commits.
      const edit = await poolManager.get().transaction(async ({ query }) => {
        const held = await query(
          'UPDATE meta_records SET version = version + 1, data = data || $2::jsonb WHERE id = $1 RETURNING pg_backend_pid() AS pid',
          [row, { [link]: [orders[1]] }],
        )
        await query('DELETE FROM meta_links WHERE record_id = $1 AND foreign_record_id <> $2', [row, orders[1]])
        if (denied) {
          await query("INSERT INTO record_permissions (sheet_id, record_id, subject_type, subject_id, access_level) VALUES ($1,$2,'user',$3,'none')",
            [foreign, orders[1], WRITER])
        }
        return observeWhileLocked(held.rows[0].pid, resave())
      })
      const result = await edit.pending
      expect(result.body.data.bulkRecompute).toEqual({
        attempted: 2, recomputed: denied ? 1 : 2, taintSkipped: denied ? 1 : 0, failed: false,
      })
      expect(edit.waited).toBe(true)
      expect(await readFormulaField(row, total)).toBe(denied ? '#ERROR!' : 20)
      expect(await readFormulaField(free, total)).toBe(10)
      expect(await readFormulaField(row, other)).toBe(77)
      expect(await recordVersion(row)).toBe(2)
      expect(await recordRevisionCount(row)).toBe(0)
    })

    test.each(['row', 'field'] as const)('an ordinary order PATCH finishes without waiting and repairs a locked summary %s', async lock => {
      const { main, foreign, orders, amount, row, total, other } = await seed('busy_patch_' + lock)
      await q('UPDATE meta_records SET data = data || $2::jsonb WHERE id = $1', [row, { [total]: 30 }])
      const edit = await poolManager.get().transaction(async ({ query }) => {
        const held = lock === 'row'
          ? await query('SELECT pg_backend_pid() AS pid FROM meta_records WHERE id = $1 FOR UPDATE', [row])
          : await query('SELECT pg_backend_pid() AS pid FROM meta_fields WHERE id = $1 FOR NO KEY UPDATE', [total])
        const observed = await observeWhileLocked(held.rows[0].pid, request(buildApp(WRITER))
          .patch(`/api/multitable/records/${orders[0]}`)
          .send({ sheetId: foreign, expectedVersion: 1, data: { [amount]: 17 } })
          .expect(200))
        expect(await readFormulaField(row, total)).toBe(30)
        return observed
      })
      await edit.pending
      expect(edit.waited).toBe(false)
      expect(await readFormulaField(orders[0], amount)).toBe(17)
      // No field re-save, further edit, or computed read to fix up storage.
      await vi.waitFor(async () => expect(await readFormulaField(row, total)).toBe(37), { timeout: 5_000 })
      expect(await readFormulaField(row, other)).toBe(77)
      expect(await recordVersion(row)).toBe(1)
      expect(await recordRevisionCount(row)).toBe(0)
      expect(await configRevisionCount(main, total)).toBe(0)
      expect(await recordVersion(orders[0])).toBe(2)
      expect(await recordRevisionCount(orders[0])).toBe(1)
      const read = await request(buildApp(WRITER)).get(`/api/multitable/records/${row}`).expect(200)
      expect(read.body.data.record.data[total]).toBe(37)
    })

    test('an order PATCH waits only once for a busy sheet fence, then repairs all its summaries', async () => {
      const { main, foreign, orders, amount, row, total, addRow } = await seed('busy_sheet')
      const ids = [row, ...Array.from({ length: 3 }, (_, i) => `${row}_${i}`)]
      for (const id of ids.slice(1)) await addRow(id, orders, 30)
      vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
      const entry = vi.spyOn(canonical, 'fenceWriterEntry')
      try {
        await poolManager.get().transaction(async ({ query }) => {
          await query('SELECT pg_advisory_xact_lock(hashtext($1))', [canonical.canonicalSheetFenceKey(main)])
          await request(buildApp(WRITER)).patch(`/api/multitable/records/${orders[0]}`)
            .send({ sheetId: foreign, expectedVersion: 1, data: { [amount]: 17 } })
            .timeout({ deadline: 8_000 }).expect(200)
          expect(entry.mock.calls.filter(([, sheet]) => sheet === main)).toHaveLength(1)
          expect(await readFormulaField(row, total)).toBe('#ERROR!')
          expect(await readFormulaField(ids[1], total)).toBe(30)
        })
        await drainPatchFormulaRepairs()
        for (const id of ids) {
          expect(await readFormulaField(id, total)).toBe(37)
          expect(await recordVersion(id)).toBe(1)
          expect(await recordRevisionCount(id)).toBe(0)
        }
        expect(await recordRevisionCount(orders[0])).toBe(1)
      } finally {
        entry.mockRestore()
        vi.unstubAllEnvs()
      }
    })

    test('an order edit reuses pool connections when one locked field affects several summaries', async () => {
      const { foreign, orders, amount, row, total, addRow } = await seed('shared_lock')
      const ids = [row, ...Array.from({ length: 3 }, (_, i) => `${row}_${i}`)]
      for (const id of ids.slice(1)) await addRow(id, orders, 30)

      // pg.Pool.query discards a client released with an error. An ordinary
      // field lock must not discard a connection for every dependent row.
      const pool = poolManager.get().getInternalPool()
      let discarded = 0
      const onRelease = (error: unknown) => {
        if ((error as { code?: string } | null)?.code === '55P03') discarded++
      }
      pool.on('release', onRelease)
      try {
        let idle = false
        await poolManager.get().transaction(async ({ query }) => {
          await query('SELECT id FROM meta_fields WHERE id = $1 FOR NO KEY UPDATE', [total])
          await request(buildApp(WRITER)).patch(`/api/multitable/records/${orders[0]}`)
            .send({ sheetId: foreign, expectedVersion: 1, data: { [amount]: 17 } }).expect(200)
          // A shutdown may start immediately after the response. The pool
          // must remain available even if the first retry has not run yet.
          void drainPatchFormulaRepairs().then(() => { idle = true })
          await Promise.resolve()
          expect(idle).toBe(false)
        })
        await vi.waitFor(() => expect(idle).toBe(true), { timeout: 5_000 })
        const ready = await q("SELECT id FROM meta_records WHERE id = ANY($1::text[]) AND data->>$2 = '37' AND version = 1",
          [ids, total])
        expect(ready.rows).toHaveLength(ids.length)
        expect(discarded).toBe(0)
      } finally {
        pool.off('release', onRelease)
      }
    })

    test.each(['deleted', 'renamed'] as const)(
      'a %s input definition is not retryable even when a second field is locked', async change => {
        const { main, row, total, criterion, link } = await seed('invalid_' + change)
        const definitions = (await loadSheetFieldRows(q, main))
          .filter(field => [total, criterion, link].includes(field.id)).map(snapshotSheetFieldDefinition)
        const input = await q('SELECT xmin::text AS stamp FROM meta_records WHERE id = $1', [row])
        const read: derived.PatchDerivedRead = {
          sheetId: main, version: 1, xmin: input.rows[0].stamp,
          targets: new Map([[total, {
            field: definitions.find(field => field.id === total)!, inputIds: definitions.map(field => field.id),
          }]]),
        }
        const skipped = { count: 0 }
        // The lock probe alone cannot tell a missing field from a busy one.
        if (change === 'deleted') await q('DELETE FROM meta_fields WHERE id = $1', [criterion])
        else await q("UPDATE meta_fields SET name = 'renamed' WHERE id = $1", [criterion])
        await poolManager.get().transaction(async ({ query }) => {
          await query('SELECT id FROM meta_fields WHERE id = $1 FOR NO KEY UPDATE', [total])
          await expect(derived.applyFencedDerivedDataMerge(q, main, row, { [total]: 37 },
            () => ({ definitions, read, skipped }))).rejects.toBeInstanceOf(derived.PatchDerivedMergeSkipped)
        })
        expect(skipped.count).toBe(1)
        expect(read.stale).toBeUndefined()
        expect(read.busyFields).toBeUndefined()
        expect(await readFormulaField(row, total)).toBe('#ERROR!')
      },
    )

    test('an order edit can lose its summary row stamp and then encounter a field lock during the retry', async () => {
      const { foreign, orders, amount, row, total } = await seed('late_busy')
      await poolManager.get().transaction(async ({ query }) => {
        let retry: ReturnType<typeof beforeMerge> | undefined
        const first = beforeMerge(row, async () => {
          await q('UPDATE meta_records SET data = data WHERE id = $1', [row])
          retry = beforeMerge(row, async () => {
            await query('SELECT id FROM meta_fields WHERE id = $1 FOR NO KEY UPDATE', [total])
          })
        })
        try {
          await request(buildApp(WRITER)).patch(`/api/multitable/records/${orders[0]}`)
            .send({ sheetId: foreign, expectedVersion: 1, data: { [amount]: 17 } }).expect(200)
          expect(retry).toBeDefined()
          expect(await readFormulaField(row, total)).toBe('#ERROR!')
        } finally {
          retry?.mockRestore()
          first.mockRestore()
        }
      })
      await vi.waitFor(async () => expect(await readFormulaField(row, total)).toBe(37), { timeout: 5_000 })
      expect(await recordRevisionCount(orders[0])).toBe(1)
      expect(await recordRevisionCount(row)).toBe(0)
    })

    test.each(['nowait', 'nowait-then-read', 'deadlock-then-read', 'other-then-read'] as const)(
      'classifies the original failure during deferred materialization (%s)', async scenario => {
        const { foreign, orders, amount, row, total, other } = await seed('deferred_' + scenario.replaceAll('-', '_'))
        const hook = `w11_repair_${TS}`
        // A later read in any aborted transaction will see 25P02. Simulate
        // PostgreSQL choosing this UPDATE as a deadlock victim while the
        // fixture holds the lock, without deadlocking other test sessions.
        const probeLock = `PERFORM id FROM meta_fields WHERE id = '${other}' FOR SHARE NOWAIT`
        const fail = scenario === 'other-then-read' ? 'PERFORM 1 / 0'
          : scenario === 'deadlock-then-read'
            ? `BEGIN ${probeLock}; EXCEPTION WHEN lock_not_available THEN RAISE deadlock_detected; END`
            : probeLock
        await q(`CREATE FUNCTION ${hook}() RETURNS trigger AS $$
          BEGIN ${fail}; RETURN NEW; END $$ LANGUAGE plpgsql`)
        const original = derived.applyFencedDerivedDataMerge
        const warnings = vi.spyOn(console, 'warn')
        let attempts = 0
        let cause: unknown
        let followUp: unknown
        const probe = vi.spyOn(derived, 'applyFencedDerivedDataMerge').mockImplementation(async (...args) => {
          if (args[2] !== row) return original(...args)
          try {
            return await original(...args)
          } catch (error) {
            if (attempts > 0 && scenario !== 'nowait') {
              cause = error
              await args[0]('SELECT 1').catch((aborted: unknown) => {
                followUp = aborted
                throw aborted
              })
            }
            throw error
          } finally {
            attempts++
          }
        })
        try {
          await q(`CREATE TRIGGER ${hook} BEFORE UPDATE ON meta_records
            FOR EACH ROW WHEN (NEW.id = '${row}') EXECUTE FUNCTION ${hook}()`)
          await poolManager.get().transaction(async ({ query }) => {
            await query('SELECT id FROM meta_fields WHERE id = $1 FOR NO KEY UPDATE', [other])
            await poolManager.get().transaction(async tx => {
              await tx.query('SELECT id FROM meta_fields WHERE id = $1 FOR NO KEY UPDATE', [total])
              await request(buildApp(WRITER)).patch(`/api/multitable/records/${orders[0]}`)
                .send({ sheetId: foreign, expectedVersion: 1, data: { [amount]: 17 } }).expect(200)
              expect(attempts).toBe(1)
            })
            await vi.waitFor(() => expect(attempts).toBeGreaterThan(1), { timeout: 5_000 })
            expect(await readFormulaField(row, total)).toBe('#ERROR!')
          })
          if (scenario !== 'nowait') expect(followUp).toMatchObject({ code: '25P02' })
          const terminal = '[multitable] Deferred formula calculation failed'
          if (scenario === 'other-then-read') {
            expect(cause).toMatchObject({ code: '22012' })
            await vi.waitFor(() => expect(warnings).toHaveBeenCalledWith(terminal), { timeout: 5_000 })
            expect(attempts).toBe(2)
            expect(await readFormulaField(row, total)).toBe('#ERROR!')
          } else {
            if (scenario !== 'nowait') expect(cause).toBeInstanceOf(derived.PatchDerivedMergeSkipped)
            await vi.waitFor(async () => expect(await readFormulaField(row, total)).toBe(37), { timeout: 5_000 })
            expect(warnings).not.toHaveBeenCalledWith(terminal)
          }
          expect(await recordRevisionCount(orders[0])).toBe(1)
          expect(await recordRevisionCount(row)).toBe(0)
        } finally {
          probe.mockRestore()
          warnings.mockRestore()
          await q(`DROP TRIGGER IF EXISTS ${hook} ON meta_records`)
          await q(`DROP FUNCTION IF EXISTS ${hook}()`)
        }
      },
    )

    test('a delayed summary cannot write through a recovery block', async () => {
      const { main, foreign, orders, amount, row, total, resave } = await seed('deferred_block')
      const warnings = vi.spyOn(console, 'warn')
      vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
      try {
        await poolManager.get().transaction(async ({ query }) => {
          await query('SELECT id FROM meta_records WHERE id = $1 FOR NO KEY UPDATE', [row])
          await request(buildApp(WRITER)).patch(`/api/multitable/records/${orders[0]}`)
            .send({ sheetId: foreign, expectedVersion: 1, data: { [amount]: 17 } }).expect(200)
          await query("UPDATE meta_sheets SET recovery_writer_state = 'applying' WHERE id = $1", [main])
        })
        await vi.waitFor(() => expect(warnings).toHaveBeenCalledWith('[multitable] Deferred formula calculation failed'),
          { timeout: 5_000 })
        expect(await readFormulaField(row, total)).toBe('#ERROR!')
        expect(await recordVersion(orders[0])).toBe(2)
        expect(await recordRevisionCount(orders[0])).toBe(1)
      } finally {
        await q('UPDATE meta_sheets SET recovery_writer_state = NULL WHERE id = $1', [main])
        vi.unstubAllEnvs()
        warnings.mockRestore()
      }
      expect((await resave()).body.data.bulkRecompute.failed).toBe(false)
      expect(await readFormulaField(row, total)).toBe(37)
    })

    test('persistent row locks time out once, preserve committed progress and permit a later re-save', async () => {
      const { main, row, orders, total, addRow, resave } = await seed('busy_timeout')
      const free = `rec_free_${TS}`
      await addRow(free, [orders[0]], '#ERROR!')
      // Five locked rows would exhaust the request deadline if the two-second
      // timeout were paid again for each conflict after the first failure.
      const busy = [row]
      for (let i = 1; i < 5; i++) {
        busy.push(`rec_busy_${i}_${TS}`)
        await addRow(busy[i], orders, '#ERROR!')
      }
      await poolManager.get().transaction(async ({ query }) => {
        await query('SELECT id FROM meta_records WHERE id = ANY($1::text[]) FOR UPDATE', [busy])
        const result = await resave().timeout({ deadline: 8_000 })
        expect(result.body.data.bulkRecompute).toEqual({
          attempted: 6, recomputed: 1, taintSkipped: 0, failed: true, error: 'BULK_RECOMPUTE_FAILED',
        })
        for (const id of busy) expect(await readFormulaField(id, total)).toBe('#ERROR!')
        expect(await readFormulaField(free, total)).toBe(10)
      })
      const next = await resave()
      expect(next.body.data.bulkRecompute).toEqual({ attempted: 6, recomputed: 6, taintSkipped: 0, failed: false })
      for (const id of busy) expect(await readFormulaField(id, total)).toBe(30)
      expect(await recordVersion(row)).toBe(1)
      expect(await configRevisionCount(main, total)).toBe(0)
    })

    test('a field lock during the retry counts the refused row once, without a negative permission count', async () => {
      const { row, total, resave } = await seed('busy_schema')
      await poolManager.get().transaction(async ({ query }) => {
        let retry: ReturnType<typeof beforeMerge> | undefined
        const first = beforeMerge(row, async () => {
          await q('UPDATE meta_records SET version = version + 1 WHERE id = $1', [row])
          retry = beforeMerge(row, async () => {
            await query('SELECT id FROM meta_fields WHERE id = $1 FOR NO KEY UPDATE', [total])
          })
        })
        try {
          const result = await resave().timeout({ deadline: 8_000 })
          expect(retry).toBeDefined()
          expect(result.body.data.bulkRecompute).toEqual({
            attempted: 1, recomputed: 0, taintSkipped: 0, failed: true, error: 'BULK_RECOMPUTE_FAILED',
          })
          expect(await readFormulaField(row, total)).toBe('#ERROR!')
        } finally {
          retry?.mockRestore()
          first.mockRestore()
        }
      })
    })

    test('a late ordinary formula save cannot replace a newer RELSUMIF result', async () => {
      const { main, row, total, other, resave } = await seed('reverse')
      const expression = await fieldExpression(total)
      let newer: request.Response | undefined
      const merge = beforeMerge(row, async () => { newer = await resave() })
      try {
        const older = await patchField(WRITER, total, { property: { expression: '=42' } }).expect(200)
        expect(newer?.body.data.bulkRecompute).toEqual({ attempted: 1, recomputed: 1, taintSkipped: 0, failed: false })
        expect(await fieldExpression(total)).toBe(expression)
        expect(await readFormulaField(row, total)).toBe(30)
        expect(await readFormulaField(row, other)).toBe(77)
        expect(older.body.data.bulkRecompute).toEqual({
          attempted: 1, recomputed: 0, taintSkipped: 0, failed: true, error: 'BULK_RECOMPUTE_FAILED',
        })
        expect(await recordVersion(row)).toBe(1)
        expect(await recordRevisionCount(row)).toBe(0)
        expect(await configRevisionCount(main, total)).toBe(2)
      } finally {
        merge.mockRestore()
      }
    })

    test('saving a replacement ordinary formula uses the latest input after a concurrent record edit', async () => {
      const { main, row, total, criterion } = await seed('replace_input')
      const merge = beforeMerge(row, async () => {
        await request(buildApp(WRITER)).patch(`/api/multitable/records/${row}`)
          .send({ sheetId: main, expectedVersion: 1, data: { [criterion]: 'pending' } }).expect(200)
      })
      try {
        const saved = await patchField(WRITER, total, { property: { expression: `={${criterion}}` } }).expect(200)
        expect(saved.body.data.bulkRecompute).toEqual({ attempted: 1, recomputed: 1, taintSkipped: 0, failed: false })
        expect(await readFormulaField(row, total)).toBe('pending')
        expect(await recordVersion(row)).toBe(2)
        expect(await recordRevisionCount(row)).toBe(1)
      } finally {
        merge.mockRestore()
      }
    })

    test('a replacement ordinary formula uses the permitted lookup without storing the lookup itself', async () => {
      const { main, row, total, criterion } = await seed('replace_lookup', 'lookup')
      const save = (actor: string) => patchField(actor, total, { property: { expression: `={${criterion}}*2` } }).expect(200)
      await q("INSERT INTO field_permissions (sheet_id, field_id, subject_type, subject_id, visible, read_only) VALUES ($1,$2,'user',$3,false,false)",
        [main, criterion, MASKED])
      expect((await save(MASKED)).body.data.bulkRecompute).toEqual({ attempted: 1, recomputed: 0, taintSkipped: 1, failed: false })
      expect(await readFormulaField(row, total)).toBe('#ERROR!')
      expect((await save(WRITER)).body.data.bulkRecompute).toEqual({ attempted: 1, recomputed: 1, taintSkipped: 0, failed: false })
      expect(await readFormulaField(row, total)).toBe(20)
      expect(await readFormulaField(row, criterion)).toBeUndefined()
    })

    test.each(['same', 'changed', 'after_record'] as const)('waits for an overlapping field save without holding the record (%s)', async mode => {
      const { row, total, amount, orders, resave } = await seed('field_' + mode)
      const changed = mode === 'changed'
      let protectedDuringRetry = false
      const edit = await poolManager.get().transaction(async ({ query }) => {
        const holder = await query('SELECT pg_backend_pid() AS pid')
        const holdField = async () => {
          await query('UPDATE meta_fields SET property = property || $2::jsonb WHERE id = $1',
            [total, changed ? { expression: '=42' } : {}])
          await query('UPDATE meta_records SET data = data || $2::jsonb, version = version + 1 WHERE id = $1',
            [orders[0], { [amount]: 17 }])
        }
        let retry: ReturnType<typeof beforeMerge> | undefined
        const merge = beforeMerge(row, async () => {
          if (mode !== 'after_record') return holdField()
          // The first merge loses its record stamp. The other save takes the
          // field only once the retry has locked the record and read its inputs.
          await q('UPDATE meta_records SET version = version + 1 WHERE id = $1', [row])
          retry = beforeMerge(row, holdField)
        })
        let observed: Awaited<ReturnType<typeof observeWhileLocked>>
        try {
          observed = await observeWhileLocked(holder.rows[0].pid, resave())
        } finally {
          retry?.mockRestore()
          merge.mockRestore()
        }
        const probe = await query('SELECT id FROM meta_records WHERE id = $1 FOR NO KEY UPDATE SKIP LOCKED', [row])
        // A third writer would take this lock if the retry released its field
        // between the wait and the conditional merge.
        const next = beforeMerge(row, async () => {
          const field = await q('SELECT id FROM meta_fields WHERE id = $1 FOR NO KEY UPDATE SKIP LOCKED', [total])
          protectedDuringRetry = field.rows.length === 0
        })
        return { ...observed, available: probe.rows.length, next }
      })
      const result = await edit.pending.finally(() => edit.next.mockRestore())
      expect(edit.waited).toBe(true)
      expect(edit.available).toBe(1)
      if (!changed) expect(protectedDuringRetry).toBe(true)
      expect(result.body.data.bulkRecompute).toEqual(changed
        ? { attempted: 1, recomputed: 0, taintSkipped: 0, failed: true, error: 'BULK_RECOMPUTE_FAILED' }
        : { attempted: 1, recomputed: 1, taintSkipped: 0, failed: false })
      expect(await readFormulaField(row, total)).toBe(changed ? '#ERROR!' : 37)
      expect(await recordVersion(row)).toBe(mode === 'after_record' ? 2 : 1)
    })

    test('a persistent saved-field lock times out once and allows a later repair', async () => {
      const { row, total, orders, addRow, resave } = await seed('field_timeout')
      const busy = [row]
      for (let i = 1; i < 5; i++) {
        busy.push(`rec_z_${i}_${TS}`)
        await addRow(busy[i], orders, '#ERROR!')
      }
      await poolManager.get().transaction(async ({ query }) => {
        const merge = beforeMerge(row, async () => {
          await query('SELECT id FROM meta_fields WHERE id = $1 FOR NO KEY UPDATE', [total])
        })
        try {
          const result = await resave().timeout({ deadline: 8_000 })
          expect(result.body.data.bulkRecompute).toEqual({
            attempted: 5, recomputed: 0, taintSkipped: 0, failed: true, error: 'BULK_RECOMPUTE_FAILED',
          })
          for (const id of busy) expect(await readFormulaField(id, total)).toBe('#ERROR!')
        } finally {
          merge.mockRestore()
        }
      })
      expect((await resave()).body.data.bulkRecompute).toEqual({ attempted: 5, recomputed: 5, taintSkipped: 0, failed: false })
      for (const id of busy) expect(await readFormulaField(id, total)).toBe(30)
    })

    test.each(['relation', 'ordinary'] as const)('rechecks local lookup visibility when retrying %s formulas', async kind => {
      const { main, row, total, criterion, resave } = await seed('permissions_' + kind, 'lookup')
      const merge = beforeMerge(row, async () => {
        await q('UPDATE meta_records SET version = version + 1 WHERE id = $1', [row])
        await q("INSERT INTO field_permissions (sheet_id, field_id, subject_type, subject_id, visible, read_only) VALUES ($1,$2,'user',$3,false,false)",
          [main, criterion, WRITER])
      })
      try {
        const saved = kind === 'relation'
          ? await resave()
          : await patchField(WRITER, total, { property: { expression: `={${criterion}}*2` } }).expect(200)
        expect(await readFormulaField(row, total)).toBe('#ERROR!')
        expect(saved.body.data.bulkRecompute).toEqual({ attempted: 1, recomputed: 0, taintSkipped: 1, failed: false })
        expect(await readFormulaField(row, criterion)).toBeUndefined()
      } finally {
        merge.mockRestore()
      }
    })

    test('an ordinary bulk write failure aborts the chunk without being counted as a permission skip', async () => {
      const { total, row, orders, addRow } = await seed('failure')
      const first = `rec_a_${TS}`
      const last = `rec_z_${TS}`
      await addRow(first, orders, '#ERROR!')
      await addRow(last, orders, '#ERROR!')
      const save = () => patchField(WRITER, total, { property: { expression: '=42' } }).expect(200)
      vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'false')
      const merge = beforeMerge(row, async () => { throw new Error('injected ordinary bulk write failure') })
      try {
        const result = await save()
        expect(result.body.data.bulkRecompute).toEqual({
          attempted: 3, recomputed: 1, taintSkipped: 0, failed: true, error: 'BULK_RECOMPUTE_FAILED',
        })
        expect(await readFormulaField(first, total)).toBe(42)
        for (const id of [row, last]) expect(await readFormulaField(id, total)).toBe('#ERROR!')
      } finally {
        merge.mockRestore()
        vi.unstubAllEnvs()
      }
      expect((await save()).body.data.bulkRecompute).toEqual({ attempted: 3, recomputed: 3, taintSkipped: 0, failed: false })
      for (const id of [first, row, last]) expect(await readFormulaField(id, total)).toBe(42)
    })

    test('clearing an expression keeps its previous value without a spurious permission skip', async () => {
      const { total, row } = await seed('cleared')
      const saved = await patchField(WRITER, total, { property: { expression: '' } }).expect(200)
      expect(saved.body.data.bulkRecompute).toEqual({ attempted: 1, recomputed: 1, taintSkipped: 0, failed: false })
      expect(await readFormulaField(row, total)).toBe('#ERROR!')
      expect(await recordVersion(row)).toBe(1)
    })

    test('a skipped lookup stays counted if a later ordinary formula write fails', async () => {
      const { foreign, orders, total, row, addRow, criterion } = await seed('plain_partial', 'lookup')
      const visible = `rec_z_${TS}`
      await addRow(visible, [orders[1]], '#ERROR!')
      await q("INSERT INTO record_permissions (sheet_id, record_id, subject_type, subject_id, access_level) VALUES ($1,$2,'user',$3,'none')",
        [foreign, orders[0], WRITER])
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled = true WHERE id = $1', [foreign])
      const save = () => patchField(WRITER, total, { property: { expression: `={${criterion}}*2` } }).expect(200)
      const merge = beforeMerge(visible, async () => { throw new Error('injected failure after a lookup skip') })
      try {
        const result = await save()
        expect(result.body.data.bulkRecompute).toEqual({
          attempted: 2, recomputed: 0, taintSkipped: 1, failed: true, error: 'BULK_RECOMPUTE_FAILED',
        })
        for (const id of [row, visible]) expect(await readFormulaField(id, total)).toBe('#ERROR!')
      } finally {
        merge.mockRestore()
      }
      expect((await save()).body.data.bulkRecompute).toEqual({ attempted: 2, recomputed: 1, taintSkipped: 1, failed: false })
      expect(await readFormulaField(row, total)).toBe('#ERROR!')
      expect(await readFormulaField(visible, total)).toBe(40)
    })

    test('a newer formula wins and the superseded repair is reported as incomplete', async () => {
      const { total, row, resave } = await seed('schema')
      const merge = beforeMerge(row, async () => {
        await patchField(WRITER, total, { property: { expression: '=42' } }).expect(200)
      })
      try {
        const result = await resave()
        expect(await fieldExpression(total)).toBe('=42')
        expect(await readFormulaField(row, total)).toBe(42)
        expect(result.body.data.bulkRecompute).toEqual({
          attempted: 1, recomputed: 0, taintSkipped: 0, failed: true, error: 'BULK_RECOMPUTE_FAILED',
        })
      } finally {
        merge.mockRestore()
      }
    })

    test.each(['relation', 'ordinary'] as const)('a recovery block during %s formula recomputation signals failure and permits a later repair', async kind => {
      const { main, total, row, resave: saveRelation } = await seed('blocked_' + kind)
      const resave = kind === 'relation' ? saveRelation : () => patchField(WRITER, total, { property: { expression: '=42' } }).expect(200)
      vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
      const merge = beforeMerge(row, async () => {
        await q("UPDATE meta_sheets SET recovery_writer_state = 'applying' WHERE id = $1", [main])
      })
      try {
        const result = await resave()
        expect(await readFormulaField(row, total)).toBe('#ERROR!')
        expect(result.body.data.bulkRecompute).toEqual({
          attempted: 1, recomputed: 0, taintSkipped: 0, failed: true, error: 'BULK_RECOMPUTE_FAILED',
        })
      } finally {
        merge.mockRestore()
        vi.unstubAllEnvs()
        await q('UPDATE meta_sheets SET recovery_writer_state = NULL WHERE id = $1', [main])
      }
      const next = await resave()
      expect(next.body.data.bulkRecompute).toEqual({ attempted: 1, recomputed: 1, taintSkipped: 0, failed: false })
      expect(await readFormulaField(row, total)).toBe(kind === 'relation' ? 30 : 42)
    })
  })
})
