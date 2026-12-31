/**
 * A-full (formula-over-lookup foreign-record propagation, design #2410) — real-DB wire proof.
 *
 * Proves the bounded one-hop propagation through the actual PATCH write path:
 * editing a FOREIGN record's target field recomputes (and materializes) the formulas of the
 * related records whose lookup/rollup values changed — and ONLY those:
 *  - AF1: foreign target edit → related formula materialized fresh (flips A-min's T4a negative).
 *  - AF2: response echo masks the related formula per the related sheet's field-read gate,
 *    while the DB materialization stays reader-agnostic (full hydrated row, design §3.2).
 *  - AF3: editing an UNRELATED field on the foreign record does NOT rewrite the related
 *    formula — the affected-computed-id gate is target-field-aware (design §3.3).
 *  - AF4: per-related-sheet readability boundary — a sheet the actor cannot read is skipped
 *    (formula stays stale there), a readable one recomputes (design §3.4).
 *  - AF5: rollup-backed formulas recompute from the hydrated rollup value.
 *  - AF6: A-min same-record regression — a link edit on the related record itself still
 *    recomputes through the A-min path exactly as before.
 *
 * AF7 (create/submit/import regression) stays in multitable-formula-over-lookup-create-view
 * .test.ts; AF8 (no diff to src/formula/engine.ts / no migrations / no RBAC) is a static PR
 * boundary, not a runtime assertion.
 *
 * F1 guard (independent review of #2450): recompute must be restricted to the formulas the
 * dependency gate actually returns. M carries a SECOND, independent chain
 * (lu2 -> sheet G, f2 = {lu2}+1, seeded CORRECT at 8). A foreign edit on F must never rewrite
 * f2 — neither for an actor who cannot read G (pre-fix: actor-scoped hydration emptied lu2 and
 * persistently clobbered f2 to 1) nor for a full-perm actor (f2 simply does not depend on the
 * affected lookup).
 *
 * Stale seeding: related formulas are seeded as 6 (≠ current-value recompute results) so a
 * blind recompute (AF3) and a skipped recompute (AF4) are both distinguishable from a correct
 * one. Numeric semantics per A-min: lookup [9] + `={lu}+1` → 10; sum-rollup 9 + 1 → 10.
 *
 * Runs only with DATABASE_URL (describeIfDatabase) via the plugin-tests.yml real-DB runner list.
 */
import express, { type Express } from 'express'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import { poolManager } from '../../src/integration/db/connection-pool'
import { FormulaFencedWriteError, MultitableFormulaEngine } from '../../src/multitable/formula-engine'
import * as realtime from '../../src/multitable/realtime-publish'
import { drainPatchFormulaRepairs, startPatchFormulaRecovery, univerMetaRouter } from '../../src/routes/univer-meta'
import { usePinnedServer } from '../utils/pinned-server'
import { defineFormulaPatchConsistencyCases } from './multitable-formula-patch-consistency-realdb.cases'
import { definePatchFormulaJournalCases } from './multitable-patch-formula-journal-realdb.cases'

const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip

describeIfDatabase('Formula consistency after REST and grid patches', defineFormulaPatchConsistencyCases)
describeIfDatabase('Ordinary PATCH formula repair journal', definePatchFormulaJournalCases)

const TS = Date.now()
const BASE_ID = `base_afull_${TS}`
const FS = `sheet_afull_foreign_${TS}` // foreign/source sheet
const MS = `sheet_afull_main_${TS}` // related: link + lookup + formula (readable in AF4)
const RS = `sheet_afull_rollup_${TS}` // related: link + rollup + formula (AF5)
const NS = `sheet_afull_noread_${TS}` // related: link + lookup + formula (unreadable in AF4)

const GS = `sheet_afull_other_${TS}` // second foreign sheet feeding M's INDEPENDENT chain (F1 guard)

const FLD_FTARGET = `fld_afull_ftarget_${TS}`
const FLD_FNOISE = `fld_afull_fnoise_${TS}`
const FLD_GVAL = `fld_afull_gval_${TS}`
const FLD_M_LINK = `fld_afull_m_link_${TS}`
const FLD_M_LU = `fld_afull_m_lu_${TS}`
const FLD_M_F = `fld_afull_m_f_${TS}`
const FLD_M_LINK2 = `fld_afull_m_link2_${TS}` // link -> GS (independent chain)
const FLD_M_LU2 = `fld_afull_m_lu2_${TS}` // lookup(GVal)
const FLD_M_F2 = `fld_afull_m_f2_${TS}` // formula = {lu2}+1, seeded CORRECT — must never be rewritten here
const FLD_R_LINK = `fld_afull_r_link_${TS}`
const FLD_R_RU = `fld_afull_r_ru_${TS}`
const FLD_R_F = `fld_afull_r_f_${TS}`
const FLD_N_LINK = `fld_afull_n_link_${TS}`
const FLD_N_LU = `fld_afull_n_lu_${TS}`
const FLD_N_F = `fld_afull_n_f_${TS}`

const REC_F1 = `rec_afull_f1_${TS}` // target = 9, the record edited throughout
const REC_F2 = `rec_afull_f2_${TS}` // target = 200, AF6 same-record re-link target
const REC_G1 = `rec_afull_g1_${TS}` // gval = 7 — never edited in this file
const REC_M1 = `rec_afull_m1_${TS}`
const REC_R1 = `rec_afull_r1_${TS}`
const REC_N1 = `rec_afull_n1_${TS}`

const USER_FULL = `u_afull_full_${TS}` // global multitable read+write
const USER_LIMITED = `u_afull_limited_${TS}` // sheet-scoped: F + M only (N, R unreadable)
const USER_MASKED = `u_afull_masked_${TS}` // global perms, but M's formula field is deny-masked

let app: Express
let currentUser: { id: string; roles: string[]; perms: string[] } = {
  id: USER_FULL,
  roles: ['member'],
  perms: ['multitable:read', 'multitable:write'],
}

const q = (sql: string, params?: unknown[]) => poolManager.get().query(sql, params)

const readField = async (recordId: string, sheetId: string, fieldId: string) => {
  const r = await q('SELECT data FROM meta_records WHERE id = $1 AND sheet_id = $2', [recordId, sheetId])
  const data = (r.rows as any[])[0]?.data
  const parsed = typeof data === 'string' ? JSON.parse(data) : data
  return parsed?.[fieldId]
}

const patchForeign = (fieldId: string, value: unknown) =>
  request(app).post('/api/multitable/patch').send({
    sheetId: FS,
    changes: [{ recordId: REC_F1, fieldId, value }],
  })

const related = (body: any, sheetId: string, recordId: string) =>
  body.data?.relatedRecords?.find((r: { sheetId: string; recordId: string }) => r.sheetId === sheetId && r.recordId === recordId)

describeIfDatabase('multitable formula-over-lookup A-full (real DB)', () => {
  beforeAll(async () => {
    app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      Object.assign(req, { user: currentUser })
      next()
    })
    app.use('/api/multitable', univerMetaRouter())

    await q('INSERT INTO meta_bases (id, name) VALUES ($1,$2)', [BASE_ID, 'A-full Base'])
    await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1,$2,$3)', [FS, BASE_ID, 'Foreign'])
    await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1,$2,$3)', [MS, BASE_ID, 'Main Lookup'])
    await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1,$2,$3)', [RS, BASE_ID, 'Rollup'])
    await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1,$2,$3)', [NS, BASE_ID, 'No Read'])
    await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1,$2,$3)', [GS, BASE_ID, 'Other Foreign'])

    // foreign sheet: numeric target + an unrelated noise field
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_FTARGET, FS, 'FTarget', 'number', '{}', 1])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_FNOISE, FS, 'FNoise', 'string', '{}', 2])
    await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)',
      [REC_F1, FS, JSON.stringify({ [FLD_FTARGET]: 9, [FLD_FNOISE]: 'x' })])
    await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)',
      [REC_F2, FS, JSON.stringify({ [FLD_FTARGET]: 200 })])

    // second foreign sheet G: numeric value — feeds M's independent chain, never edited here
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_GVAL, GS, 'GVal', 'number', '{}', 1])
    await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)',
      [REC_G1, GS, JSON.stringify({ [FLD_GVAL]: 7 })])

    // M: link -> FS, lookup(FTarget), formula = {lookup}+1 — seeded STALE (6)
    // PLUS an INDEPENDENT chain (F1 guard): link2 -> GS, lu2 = lookup(GVal), f2 = {lu2}+1 —
    // seeded CORRECT (7+1 = 8). Nothing in this file edits G, so f2 must remain 8 throughout.
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_M_LINK, MS, 'Link', 'link', JSON.stringify({ foreignSheetId: FS }), 1])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_M_LU, MS, 'Lookup', 'lookup', JSON.stringify({ linkFieldId: FLD_M_LINK, targetFieldId: FLD_FTARGET, foreignSheetId: FS }), 2])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_M_F, MS, 'Formula', 'formula', JSON.stringify({ expression: `={${FLD_M_LU}}+1` }), 3])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_M_LINK2, MS, 'Link G', 'link', JSON.stringify({ foreignSheetId: GS }), 4])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_M_LU2, MS, 'Lookup G', 'lookup', JSON.stringify({ linkFieldId: FLD_M_LINK2, targetFieldId: FLD_GVAL, foreignSheetId: GS }), 5])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_M_F2, MS, 'Formula G', 'formula', JSON.stringify({ expression: `={${FLD_M_LU2}}+1` }), 6])
    await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)',
      [REC_M1, MS, JSON.stringify({ [FLD_M_F]: 6, [FLD_M_F2]: 8 })])
    await q('INSERT INTO meta_links (field_id, record_id, foreign_record_id) VALUES ($1,$2,$3)', [FLD_M_LINK, REC_M1, REC_F1])
    await q('INSERT INTO meta_links (field_id, record_id, foreign_record_id) VALUES ($1,$2,$3)', [FLD_M_LINK2, REC_M1, REC_G1])
    await q('INSERT INTO formula_dependencies (sheet_id, field_id, depends_on_field_id, depends_on_sheet_id) VALUES ($1,$2,$3,$4)',
      [MS, FLD_M_F, FLD_M_LU, MS])
    await q('INSERT INTO formula_dependencies (sheet_id, field_id, depends_on_field_id, depends_on_sheet_id) VALUES ($1,$2,$3,$4)',
      [MS, FLD_M_F2, FLD_M_LU2, MS])

    // R: link -> FS, rollup sum(FTarget), formula = {rollup}+1 — seeded STALE (6)
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_R_LINK, RS, 'Link', 'link', JSON.stringify({ foreignSheetId: FS }), 1])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_R_RU, RS, 'Rollup', 'rollup', JSON.stringify({ linkFieldId: FLD_R_LINK, targetFieldId: FLD_FTARGET, foreignSheetId: FS, aggregation: 'sum' }), 2])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_R_F, RS, 'Formula', 'formula', JSON.stringify({ expression: `={${FLD_R_RU}}+1` }), 3])
    await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)',
      [REC_R1, RS, JSON.stringify({ [FLD_R_F]: 6 })])
    await q('INSERT INTO meta_links (field_id, record_id, foreign_record_id) VALUES ($1,$2,$3)', [FLD_R_LINK, REC_R1, REC_F1])
    await q('INSERT INTO formula_dependencies (sheet_id, field_id, depends_on_field_id, depends_on_sheet_id) VALUES ($1,$2,$3,$4)',
      [RS, FLD_R_F, FLD_R_RU, RS])

    // N: link -> FS, lookup(FTarget), formula — seeded STALE (6); unreadable to USER_LIMITED
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_N_LINK, NS, 'Link', 'link', JSON.stringify({ foreignSheetId: FS }), 1])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_N_LU, NS, 'Lookup', 'lookup', JSON.stringify({ linkFieldId: FLD_N_LINK, targetFieldId: FLD_FTARGET, foreignSheetId: FS }), 2])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_N_F, NS, 'Formula', 'formula', JSON.stringify({ expression: `={${FLD_N_LU}}+1` }), 3])
    await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)',
      [REC_N1, NS, JSON.stringify({ [FLD_N_F]: 6 })])
    await q('INSERT INTO meta_links (field_id, record_id, foreign_record_id) VALUES ($1,$2,$3)', [FLD_N_LINK, REC_N1, REC_F1])
    await q('INSERT INTO formula_dependencies (sheet_id, field_id, depends_on_field_id, depends_on_sheet_id) VALUES ($1,$2,$3,$4)',
      [NS, FLD_N_F, FLD_N_LU, NS])

    // USER_LIMITED: sheet-scoped write on F (the edit) + M (the readable related sheet); no
    // grant on N/R and no global multitable perms → N and R are unreadable related sheets.
    await q('INSERT INTO spreadsheet_permissions(sheet_id, user_id, subject_type, subject_id, perm_code) VALUES ($1,$2,$3,$4,$5)',
      [FS, USER_LIMITED, 'user', USER_LIMITED, 'spreadsheet:write'])
    await q('INSERT INTO spreadsheet_permissions(sheet_id, user_id, subject_type, subject_id, perm_code) VALUES ($1,$2,$3,$4,$5)',
      [MS, USER_LIMITED, 'user', USER_LIMITED, 'spreadsheet:write'])

    // USER_MASKED: layer-3 field deny on M's formula field only.
    await q('INSERT INTO field_permissions (sheet_id, field_id, subject_type, subject_id, visible, read_only) VALUES ($1,$2,$3,$4,$5,$6)',
      [MS, FLD_M_F, 'user', USER_MASKED, false, false])
  })

  afterAll(async () => {
    await q('DELETE FROM formula_dependencies WHERE sheet_id = ANY($1::text[])', [[MS, RS, NS]]).catch(() => {})
    await q('DELETE FROM meta_links WHERE field_id = ANY($1::text[])', [[FLD_M_LINK, FLD_M_LINK2, FLD_R_LINK, FLD_N_LINK]]).catch(() => {})
    await q('DELETE FROM field_permissions WHERE sheet_id = ANY($1::text[])', [[FS, MS, RS, NS, GS]]).catch(() => {})
    await q('DELETE FROM spreadsheet_permissions WHERE sheet_id = ANY($1::text[])', [[FS, MS, RS, NS, GS]]).catch(() => {})
    await q('DELETE FROM meta_records WHERE sheet_id = ANY($1::text[])', [[FS, MS, RS, NS, GS]]).catch(() => {})
    await q('DELETE FROM meta_fields WHERE sheet_id = ANY($1::text[])', [[FS, MS, RS, NS, GS]]).catch(() => {})
    await q('DELETE FROM meta_sheets WHERE id = ANY($1::text[])', [[FS, MS, RS, NS, GS]]).catch(() => {})
    await q('DELETE FROM meta_bases WHERE id = $1', [BASE_ID]).catch(() => {})
  })

  test('sentinel: DATABASE_URL set', () => { expect(process.env.DATABASE_URL).toBeTruthy() })

  test('AF3: editing an UNRELATED foreign field does not rewrite related formulas (target-field-aware gate)', async () => {
    currentUser = { id: USER_FULL, roles: ['member'], perms: ['multitable:read', 'multitable:write'] }
    const res = await patchForeign(FLD_FNOISE, 'y')
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    // Stale seeds must survive untouched: a blind recompute would have produced 10 (9+1).
    expect(await readField(REC_M1, MS, FLD_M_F)).toBe(6)
    expect(await readField(REC_R1, RS, FLD_R_F)).toBe(6)
    expect(await readField(REC_N1, NS, FLD_N_F)).toBe(6)
    // The related echo always carries M for a full-perm actor; it must not carry a formula key.
    const m = related(res.body, MS, REC_M1)
    expect(m).toBeDefined()
    expect(m.data[FLD_M_F]).toBeUndefined()
  })

  test('AF4: readable related sheet recomputes, unreadable related sheets are skipped + unrelated formula untouched (F1 guard)', async () => {
    currentUser = { id: USER_LIMITED, roles: ['member'], perms: ['comments:write'] }
    const res = await patchForeign(FLD_FTARGET, 50)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    // M is readable to USER_LIMITED → its formula recomputes: lookup [50] → 51.
    expect(await readField(REC_M1, MS, FLD_M_F)).toBe(51)
    // F1 guard (the exact review repro): USER_LIMITED cannot read G, so lu2 hydrates to [] for
    // this actor — but f2 does not depend on the affected lookup, so it must NOT be re-evaluated.
    // Pre-fix this clobbered the correct 8 to 1 (empty lookup → 0 → +1).
    expect(await readField(REC_M1, MS, FLD_M_F2)).toBe(8)
    // N and R are unreadable to USER_LIMITED → skipped under the related-recompute boundary:
    // formulas stay stale (6) and the sheets do not appear in the response at all.
    expect(await readField(REC_N1, NS, FLD_N_F)).toBe(6)
    expect(await readField(REC_R1, RS, FLD_R_F)).toBe(6)
    expect(related(res.body, NS, REC_N1)).toBeUndefined()
    expect(related(res.body, RS, REC_R1)).toBeUndefined()
  })

  test('AF1/AF2/AF5: foreign target edit materializes related formulas; echo is field-read masked', async () => {
    currentUser = { id: USER_MASKED, roles: ['member'], perms: ['multitable:read', 'multitable:write'] }
    const res = await patchForeign(FLD_FTARGET, 100)
    expect(res.status, JSON.stringify(res.body)).toBe(200)

    // AF1 (headline, flips A-min T4a): related lookup-backed formula materialized: [100] → 101.
    // Reader-agnostic: USER_MASKED cannot SEE FLD_M_F, but the DB recompute uses the full
    // hydrated row, not the actor's echo mask (design §3.2).
    expect(await readField(REC_M1, MS, FLD_M_F)).toBe(101)

    // AF5: rollup-backed formula recomputes from the hydrated rollup: sum(100)+1 → 101.
    expect(await readField(REC_R1, RS, FLD_R_F)).toBe(101)
    // N readable for this actor → catches up too.
    expect(await readField(REC_N1, NS, FLD_N_F)).toBe(101)

    // F1 guard (allowlist, not permission luck): USER_MASKED CAN read G, yet f2 still must not
    // be rewritten — it does not depend on the affected lookup, so the dependency gate excludes
    // it from recompute entirely.
    expect(await readField(REC_M1, MS, FLD_M_F2)).toBe(8)

    // AF2: the related echo for M carries the visible lookup but NOT the denied formula field.
    const m = related(res.body, MS, REC_M1)
    expect(m).toBeDefined()
    expect(m.data[FLD_M_LU]).toEqual([100])
    expect(m.data[FLD_M_F]).toBeUndefined()
    // The unrecomputed f2 must not ride along in the formula echo either.
    expect(m.data[FLD_M_F2]).toBeUndefined()

    // Positive echo control: R's formula field has no deny row → fresh value present in echo.
    const r = related(res.body, RS, REC_R1)
    expect(r).toBeDefined()
    expect(r.data[FLD_R_RU]).toBe(100)
    expect(r.data[FLD_R_F]).toBe(101)
  })

  test('AF6: A-min same-record regression — link edit on the related record still recomputes', async () => {
    currentUser = { id: USER_FULL, roles: ['member'], perms: ['multitable:read', 'multitable:write'] }
    const res = await request(app).post('/api/multitable/patch').send({
      sheetId: MS,
      changes: [{ recordId: REC_M1, fieldId: FLD_M_LINK, value: [REC_F2] }],
    })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    // Same-record A-min path: lookup now [200] → formula 201, exactly as before A-full.
    expect(await readField(REC_M1, MS, FLD_M_F)).toBe(201)
    // F1 guard on the A-min path too: the link edit affects only lu1's chain; f2 stays put.
    expect(await readField(REC_M1, MS, FLD_M_F2)).toBe(8)
  })

  test('AF6b: A-min F1 guard is DISCRIMINATING — limited actor link edit cannot clobber the G-chain', async () => {
    // AF6 used USER_FULL, for whom a pre-fix all-formula recompute was value-idempotent (G readable
    // → f2 re-evaluates to the same 8). This variant is the airtight pin: USER_LIMITED (write on M,
    // NOTHING on G) edits M's link directly. Pre-fix, the A-min recompute would hydrate lu2 to []
    // for this actor and clobber f2 to 1; with the dependency allowlist f2 is not re-evaluated.
    currentUser = { id: USER_LIMITED, roles: ['member'], perms: ['comments:write'] }
    const res = await request(app).post('/api/multitable/patch').send({
      sheetId: MS,
      changes: [{ recordId: REC_M1, fieldId: FLD_M_LINK, value: [REC_F1] }],
    })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    // Re-linked back to F1 (target = 100 since AF1) → f1 recomputes through A-min: [100] → 101.
    expect(await readField(REC_M1, MS, FLD_M_F)).toBe(101)
    // The independent G-chain survives a limited-actor same-record edit untouched.
    expect(await readField(REC_M1, MS, FLD_M_F2)).toBe(8)
  })
})

describeIfDatabase('single-record PATCH formula recalculation', () => {
  const server = usePinnedServer()
  const fixtureId = (name: string) => `patch_formula_${TS}_${name}`
  const fieldId = (name: string) => `fld_${fixtureId(name)}`
  const base = fixtureId('base')
  const source = fixtureId('source')
  const derived = fixtureId('derived')
  const target = fieldId('target')
  const note = fieldId('note')
  const quantity = fieldId('quantity')
  const price = fieldId('price')
  const total = fieldId('total')
  const link = fieldId('link')
  const secondLink = fieldId('second_link')
  const lookup = fieldId('lookup')
  const lookupFormula = fieldId('lookup_formula')
  const lookupProperty = { linkFieldId: link, targetFieldId: target, foreignSheetId: source }
  const sourceRecord = fixtureId('source_record')
  const otherSourceRecord = fixtureId('other_source_record')
  const plainRecord = fixtureId('plain_record')
  const ownFormulaRecord = fixtureId('own_formula_record')
  const relinkRecord = fixtureId('relink_record')
  const dependant = fixtureId('dependant')
  const independentTotal = 73
  const summary = fixtureId('summary')
  const orders = fieldId('orders')
  const units = fieldId('sum_quantity')
  const amount = fieldId('sum_total')
  const doubleUnits = fieldId('double_units')
  const doubleAmount = fieldId('double_amount')
  const sumIf = fieldId('sum_if')
  const mixed = fieldId('mixed')
  const mixedExpression = `={${units}}+{${amount}}`
  let patchApp: Express

  const seedField = (id: string, sheetId: string, name: string, type: string, order: number, property = {}) =>
    q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [id, sheetId, name, type, JSON.stringify(property), order])
  const seedRecord = (id: string, sheetId: string, data: Record<string, unknown>) =>
    q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)',
      [id, sheetId, JSON.stringify(data)])
  const patch = (sheetId: string, recordId: string, expectedVersion: number, data: Record<string, unknown>) =>
    request(patchApp).patch(`/api/multitable/records/${recordId}`).send({ sheetId, expectedVersion, data })

  beforeAll(async () => {
    patchApp = express()
    patchApp.use(express.json())
    patchApp.use((req, _res, next) => {
      Object.assign(req, {
        user: { id: fixtureId('actor'), roles: ['member'], perms: ['multitable:read', 'multitable:write'] },
      })
      next()
    })
    patchApp.use('/api/multitable', univerMetaRouter())
    server.setApp(patchApp)
    await q(`INSERT INTO users (id, email, name, password_hash, role, permissions, is_active)
      VALUES ($1, $2, $1, 'x', 'member', $3::jsonb, TRUE)`,
    [fixtureId('actor'), fixtureId('actor') + '@example.invalid', JSON.stringify(['multitable:read', 'multitable:write'])])

    await q('INSERT INTO meta_bases (id, name) VALUES ($1,$2)', [base, 'Formula editing'])
    await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1,$2,$3), ($4,$2,$5)',
      [source, base, 'Source', derived, 'Formulas'])
    await seedField(target, source, 'Target', 'number', 1)
    await seedField(note, source, 'Note', 'string', 2)
    await seedField(quantity, derived, 'Quantity', 'number', 1)
    await seedField(price, derived, 'Price', 'number', 2)
    await seedField(total, derived, 'Total', 'formula', 3, { expression: `={${quantity}}*{${price}}` })
    await seedField(link, derived, 'Link', 'link', 4, { foreignSheetId: source })
    await seedField(lookup, derived, 'Lookup', 'lookup', 5, lookupProperty)
    await seedField(lookupFormula, derived, 'Lookup formula', 'formula', 6, { expression: `={${lookup}}+1` })
    await q(
      `INSERT INTO formula_dependencies (sheet_id, field_id, depends_on_field_id, depends_on_sheet_id)
       VALUES ($1,$2,$3,$1), ($1,$2,$4,$1), ($1,$5,$6,$1)`,
      [derived, total, quantity, price, lookupFormula, lookup],
    )
    await seedRecord(sourceRecord, source, { [target]: 9, [note]: 'initial' })
    await seedRecord(otherSourceRecord, source, { [target]: 20 })
    await seedRecord(plainRecord, source, { [note]: 'initial' })
    await q('INSERT INTO meta_sheets (id,base_id,name) VALUES ($1,$2,$3)', [summary, base, 'Summary'])
    await seedField(orders, summary, 'Orders', 'link', 1, { foreignSheetId: derived })
    await seedField(sumIf, summary, 'Sum if', 'formula', 6, {
      expression: `RELSUMIF("${orders}","${total}","${total}","greater","0")`,
    })
    await seedField(mixed, summary, 'Mixed', 'formula', 7, { expression: mixedExpression })
    await q(`INSERT INTO formula_dependencies (sheet_id,field_id,depends_on_field_id,depends_on_sheet_id)
      VALUES ($1,$2,$3,$1), ($1,$2,$4,$1)`, [summary, mixed, units, amount])
    for (const [targetId, sumId, formulaId, order] of [[quantity, units, doubleUnits, 2], [total, amount, doubleAmount, 4]] as const) {
      await seedField(sumId, summary, sumId, 'rollup', order, {
        linkFieldId: orders, foreignSheetId: derived, targetFieldId: targetId, aggregation: 'sum',
      })
      await seedField(formulaId, summary, formulaId, 'formula', order + 1, { expression: `={${sumId}}*2` })
      await q('INSERT INTO formula_dependencies (sheet_id,field_id,depends_on_field_id,depends_on_sheet_id) VALUES ($1,$2,$3,$1)',
        [summary, formulaId, sumId])
    }
    await seedRecord(ownFormulaRecord, derived, { [quantity]: 2, [price]: 3, [total]: 6 })
    await seedRecord(relinkRecord, derived, { [link]: [sourceRecord], [lookupFormula]: 10 })
    // A stale independent value makes an unrelated recalculation observable.
    await seedRecord(dependant, derived, { [link]: [sourceRecord], [lookupFormula]: 6, [quantity]: 2, [price]: 3, [total]: independentTotal })
    await q('INSERT INTO meta_links (field_id, record_id, foreign_record_id) VALUES ($1,$2,$4), ($1,$3,$4)',
      [link, relinkRecord, dependant, sourceRecord])
  })

  afterAll(async () => {
    await q('DELETE FROM meta_patch_formula_edits WHERE sheet_id = ANY($1::text[])', [[source, derived, summary]])
    await q('DELETE FROM users WHERE id = $1', [fixtureId('actor')])
    await q('DELETE FROM formula_dependencies WHERE sheet_id = ANY($1::text[])', [[derived, summary]])
    await q('DELETE FROM meta_links WHERE field_id = ANY($1::text[])', [[link, secondLink, orders]])
    await q('DELETE FROM meta_records WHERE sheet_id = ANY($1::text[])', [[source, derived, summary]])
    await q('DELETE FROM meta_fields WHERE sheet_id = ANY($1::text[])', [[source, derived, summary]])
    await q('DELETE FROM meta_sheets WHERE id = ANY($1::text[])', [[source, derived, summary]])
    await q('DELETE FROM meta_bases WHERE id = $1', [base])
  })

  test('recalculates and echoes a formula using the version of the saved edit', async () => {
    const response = await patch(derived, ownFormulaRecord, 1, { [quantity]: 5 })
    expect(response.status, response.body.error?.code).toBe(200)
    const record = response.body.data.record
    expect(record.data[total]).toBe(15)
    expect(record.version).toBe(2)
    expect(response.body.data).not.toHaveProperty('relatedRecords')
    const stored = await q('SELECT data, version FROM meta_records WHERE id = $1 AND sheet_id = $2', [ownFormulaRecord, derived])
    expect(stored.rows.map((row) => ({ total: row.data[total], version: Number(row.version) }))).toEqual([
      { total: 15, version: 2 },
    ])
  })

  test.each([
    ['quantity', 30, 6, 60],
    ['price', 30, 71, 60],
    ['denied', 30, 6, 40],
    ['source-drift', 20, 6, 40],
    ['target-drift', 30, 6, 40],
    ['target-error', 30, 6, 40],
    ['missing-dependency', 30, 6, 60],
    ['source-error', 20, 6, 40],
  ] as const)('propagates only committed formula results across rollups: %s', async (scenario, expectedTotal, expectedUnits, expectedAmount) => {
    const order = fixtureId('order_' + scenario)
    const report = fixtureId('report_' + scenario)
    const priceOnly = scenario === 'price'
    await seedRecord(order, derived, { [quantity]: 2, [price]: 10, [total]: 20 })
    await seedRecord(report, summary, { [orders]: [order], [doubleUnits]: priceOnly ? 71 : 4, [doubleAmount]: 40, [sumIf]: 73, [mixed]: 22 })
    await q('INSERT INTO meta_links (field_id,record_id,foreign_record_id) VALUES ($1,$2,$3)', [orders, report, order])
    const publish = vi.spyOn(realtime, 'publishMultitableSheetRealtime')
    const engine = MultitableFormulaEngine.prototype
    const original = engine.evaluateField
    const evaluate = vi.spyOn(engine, 'evaluateField')
    const materialize = engine.recalculateRecordFromData
    const recalc = vi.spyOn(engine, 'recalculateRecordFromData')
    const drifted = scenario === 'source-drift' ? total : doubleAmount
    try {
      if (scenario === 'source-error') recalc.mockRejectedValueOnce(new Error('source unavailable'))
      if (scenario === 'target-error') {
        recalc.mockImplementation(async function (this: MultitableFormulaEngine, ...args) {
          if (args[1] === summary && args[5]?.has(doubleAmount)) {
            throw new FormulaFencedWriteError(summary, report, new Error('target unavailable'))
          }
          return materialize.call(this, ...args)
        })
      }
      if (scenario === 'missing-dependency') {
        await q('DELETE FROM formula_dependencies WHERE sheet_id = $1 AND field_id = $2', [summary, doubleUnits])
      }
      if (scenario === 'denied') {
        await q(`INSERT INTO field_permissions (sheet_id, field_id, subject_type, subject_id, visible, read_only)
          VALUES ($1,$2,'user',$3,false,false)`, [derived, total, fixtureId('actor')])
      }
      if (scenario === 'source-drift' || scenario === 'target-drift') {
        const expression = drifted === total ? `={${quantity}}*{${price}}` : `={${amount}}*2`
        evaluate.mockImplementation(async function (this: MultitableFormulaEngine, ...args) {
          const result = await original.call(this, ...args)
          if (args[0] === expression) {
            await q('UPDATE meta_fields SET name = $1 WHERE id = $2', ['Renamed', drifted])
          }
          return result
        })
      }
      const edit = (value: number) => request(server.url()).patch(`/api/multitable/records/${order}`)
        .send({ sheetId: derived, expectedVersion: 1, data: { [priceOnly ? price : quantity]: value } })
      const response = await edit(priceOnly ? 15 : 3)
      expect(response.status).toBe(200)
      expect(response.body.data.record.version).toBe(2)
      expect(response.body.data).not.toHaveProperty('relatedRecords')
      expect(await readField(order, derived, total)).toBe(expectedTotal)
      const events = publish.mock.calls.map(([event]) => event)
      if (scenario === 'denied') {
        expect(response.body.data.record.data).not.toHaveProperty(total)
        expect(events.find(event => event.spreadsheetId === derived)?.recordPatches?.[0].patch).toEqual({ [quantity]: 3 })
      }
      expect.soft(await readField(report, summary, doubleUnits)).toBe(expectedUnits)
      expect.soft(await readField(report, summary, doubleAmount)).toBe(expectedAmount)
      expect.soft(await readField(report, summary, sumIf)).toBe(73)
      if (scenario === 'target-drift' || scenario === 'target-error' || scenario === 'quantity') {
        expect.soft(await readField(report, summary, mixed)).toBe(33)
        expect.soft(evaluate.mock.calls.filter(([expression]) => expression === mixedExpression)).toHaveLength(1)
      }
      if (scenario === 'denied') expect(await readField(report, summary, mixed)).toBe(22)
      const invalidations = events.filter(event => event.spreadsheetId === summary)
      expect.soft(invalidations).toHaveLength(1)
      expect.soft(invalidations[0]?.recordIds).toEqual([report])
      expect.soft(invalidations[0]?.recordPatches).toBeUndefined()
      const notified = invalidations[0]?.fieldIds ?? []
      expect.soft(notified).toContain(priceOnly ? amount : units)
      if (!priceOnly) expect.soft(notified).toContain(doubleUnits)
      if (scenario === 'target-error') expect.soft(notified).toContain(mixed)
      if (expectedTotal === 20) expect.soft(notified).not.toContain(amount)
      if (expectedAmount === 60) expect.soft(notified).toContain(doubleAmount)
      else expect.soft(notified).not.toContain(doubleAmount)
      const conflict = await edit(999)
      expect(conflict.status).toBe(409)
      expect(publish.mock.calls).toHaveLength(events.length)
      expect(await readField(order, derived, total)).toBe(expectedTotal)
      expect.soft(await readField(report, summary, doubleAmount)).toBe(expectedAmount)
    } finally {
      recalc.mockRestore()
      evaluate.mockRestore()
      publish.mockRestore()
      if (scenario === 'source-drift' || scenario === 'target-drift') {
        await q('UPDATE meta_fields SET name = $1 WHERE id = $2', [drifted === total ? 'Total' : doubleAmount, drifted])
      }
      if (scenario === 'missing-dependency') {
        await q('INSERT INTO formula_dependencies (sheet_id,field_id,depends_on_field_id,depends_on_sheet_id) VALUES ($1,$2,$3,$1)',
          [summary, doubleUnits, units])
      }
      if (scenario === 'denied') await q('DELETE FROM field_permissions WHERE sheet_id = $1 AND field_id = $2', [derived, total])
    }
    const pending = () => q('SELECT ticket FROM meta_patch_formula_edits WHERE record_id = $1', [order])
    if (scenario === 'source-error' || scenario === 'target-error') {
      // A tolerated post-commit error must not acknowledge unfinished work.
      expect((await pending()).rows).toHaveLength(1)
      await q('UPDATE meta_patch_formula_edits SET due_at = now() WHERE record_id = $1', [order])
      const stop = startPatchFormulaRecovery()
      await stop()
      await drainPatchFormulaRepairs()
      expect(await readField(order, derived, total)).toBe(30)
      expect(await readField(report, summary, doubleAmount)).toBe(60)
      expect(await readField(report, summary, doubleUnits)).toBe(6)
    }
    expect((await pending()).rows).toHaveLength(0)
  })

  test('recalculates a formula over the newly linked lookup value', async () => {
    const response = await patch(derived, relinkRecord, 1, { [link]: [otherSourceRecord] })
    expect(response.status, response.body.error?.code).toBe(200)
    expect(response.body.data.record.data[lookupFormula]).toBe(21)
    expect(await readField(relinkRecord, derived, lookupFormula)).toBe(21)
  })

  test('recalculates a dependent formula after its source changes and preserves independent formulas', async () => {
    const unrelated = await patch(source, sourceRecord, 1, { [note]: 'edited' })
    expect(unrelated.status, unrelated.body.error?.code).toBe(200)
    expect(await readField(dependant, derived, lookupFormula)).toBe(6)

    const changed = await patch(source, sourceRecord, 2, { [target]: 50 })
    expect(changed.status, changed.body.error?.code).toBe(200)
    expect(await readField(dependant, derived, lookupFormula)).toBe(51)
    expect(await readField(dependant, derived, total)).toBe(independentTotal)
  })

  test('keeps the stored formula when one of its lookups is not available to the request', async () => {
    const record = fixtureId('limited_lookup')
    await seedRecord(record, derived, { [lookupFormula]: 37 })
    await q(`INSERT INTO field_permissions (sheet_id, field_id, subject_type, subject_id, visible, read_only)
      VALUES ($1,$2,'user',$3,false,false)`, [derived, lookup, fixtureId('actor')])
    try {
      const response = await patch(derived, record, 1, { [link]: [otherSourceRecord] })
      expect(response.status, response.body.error?.code).toBe(200)
      expect(await readField(record, derived, link)).toEqual([otherSourceRecord])
      expect(await readField(record, derived, lookupFormula)).toBe(37)
    } finally {
      await q('DELETE FROM field_permissions WHERE sheet_id = $1 AND field_id = $2', [derived, lookup])
    }
  })

  test('keeps the stored formula when some linked records are not available to the request', async () => {
    const record = fixtureId('partial_lookup')
    await seedRecord(record, derived, { [lookupFormula]: 37 })
    await q('UPDATE meta_sheets SET row_level_read_permissions_enabled = true WHERE id = $1', [source])
    try {
      await q(`INSERT INTO record_permissions (sheet_id, record_id, subject_type, subject_id, access_level)
        VALUES ($1,$2,'user',$3,'none')`, [source, sourceRecord, fixtureId('actor')])
      const links = [sourceRecord, otherSourceRecord]
      const response = await patch(derived, record, 1, { [link]: links })
      expect(response.status, response.body.error?.code).toBe(200)
      expect(await readField(record, derived, link)).toEqual(links)
      expect(await readField(record, derived, lookupFormula)).toBe(37)
    } finally {
      await q('DELETE FROM record_permissions WHERE sheet_id = $1 AND record_id = $2', [source, sourceRecord])
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled = false WHERE id = $1', [source])
    }
  })

  test('saves the recalculated total with the writer fence and field conversion enabled', async () => {
    const record = fixtureId('guarded_total')
    await seedRecord(record, derived, { [quantity]: 2, [price]: 3, [total]: 6 })
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_FIELD_RETYPE_CONVERT', 'true')
    try {
      const response = await patch(derived, record, 1, { [quantity]: 4 })
      expect(response.status, response.body.error?.code).toBe(200)
      expect(response.body.data.record.data[total]).toBe(12)
      expect(await readField(record, derived, total)).toBe(12)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  test('returns the standard response and version for an edit on a sheet without formulas', async () => {
    const response = await patch(source, plainRecord, 1, { [note]: 'edited' })
    expect(response.status, response.body.error?.code).toBe(200)
    expect(Object.keys(response.body.data).sort()).toEqual(['commentsScope', 'record'])
    expect(response.body.data.record.data).toEqual({ [note]: 'edited' })
    expect(response.body.data.record.version).toBe(2)
  })

  test('recalculates only the formulas reached through the links on each record', async () => {
    const secondLookup = fieldId('second_lookup')
    const secondFormula = fieldId('second_formula')
    const edited = fixtureId('edited_source')
    const first = fixtureId('linked_first')
    const second = fixtureId('linked_second')
    await seedField(secondLink, derived, 'Second link', 'link', 7, { foreignSheetId: source })
    await seedField(secondLookup, derived, 'Second lookup', 'lookup', 8, { ...lookupProperty, linkFieldId: secondLink })
    await seedField(secondFormula, derived, 'Second formula', 'formula', 9, { expression: `={${secondLookup}}+2` })
    await q('INSERT INTO formula_dependencies (sheet_id, field_id, depends_on_field_id, depends_on_sheet_id) VALUES ($1,$2,$3,$1)',
      [derived, secondFormula, secondLookup])
    await seedRecord(edited, source, { [target]: 9 })
    await seedRecord(first, derived, { [link]: [edited], [secondLink]: [otherSourceRecord], [lookupFormula]: 10, [secondFormula]: 83 })
    await seedRecord(second, derived, { [link]: [otherSourceRecord], [secondLink]: [edited], [lookupFormula]: 74, [secondFormula]: 11 })
    await q(`INSERT INTO meta_links (field_id, record_id, foreign_record_id)
      VALUES ($1,$3,$5), ($2,$3,$6), ($1,$4,$6), ($2,$4,$5)`, [link, secondLink, first, second, edited, otherSourceRecord])

    const response = await patch(source, edited, 1, { [target]: 30 })
    expect(response.status, response.body.error?.code).toBe(200)
    expect(await readField(first, derived, lookupFormula)).toBe(31)
    expect(await readField(second, derived, secondFormula)).toBe(32)
    expect.soft(await readField(first, derived, secondFormula)).toBe(83)
    expect.soft(await readField(second, derived, lookupFormula)).toBe(74)
  })

  test('a source edit does not materialize a related formula evaluated with an older lookup definition', async () => {
    const alternate = fieldId('alternate')
    const driftSource = fixtureId('drift_source')
    const driftDependant = fixtureId('drift_dependant')
    const nextLookup = { ...lookupProperty, targetFieldId: alternate }
    await seedField(alternate, source, 'Alternate target', 'number', 3)
    await seedRecord(driftSource, source, { [target]: 9, [alternate]: 200 })
    await seedRecord(driftDependant, derived, { [link]: [driftSource], [lookupFormula]: 10, [total]: independentTotal })
    await q('INSERT INTO meta_links (field_id, record_id, foreign_record_id) VALUES ($1,$2,$3)', [link, driftDependant, driftSource])

    const original = MultitableFormulaEngine.prototype.evaluateField
    let overlap: { computed: unknown; committedInput: unknown; definition: unknown } | undefined
    const evaluate = vi.spyOn(MultitableFormulaEngine.prototype, 'evaluateField')
      .mockImplementation(async function (this: MultitableFormulaEngine, ...args) {
        const value = await original.call(this, ...args)
        if (args[0] === `={${lookup}}+1` && value === 81) {
          const committedInput = await readField(driftSource, source, target)
          // Change only the lookup used by the related formula, after its old value has
          // been evaluated. Keep the formula field and its expression byte-identical.
          const result = await q('UPDATE meta_fields SET property = $1::jsonb WHERE id = $2 RETURNING property',
            [JSON.stringify(nextLookup), lookup])
          overlap = { computed: value, committedInput, definition: result.rows[0]?.property }
        }
        return value
      })
    const publish = vi.spyOn(realtime, 'publishMultitableSheetRealtime')
    try {
      const response = await request(server.url())
        .patch(`/api/multitable/records/${driftSource}`)
        .send({ sheetId: source, expectedVersion: 1, data: { [target]: 80 } })
      expect(overlap).toEqual({ computed: 81, committedInput: 80, definition: nextLookup })
      expect(response.status, response.body.error?.code).toBe(200)
      expect(response.body.data.record).toMatchObject({ version: 2, data: { [target]: 80, [alternate]: 200 } })
      expect(response.body.data).not.toHaveProperty('relatedRecords')
      expect.soft(await readField(driftDependant, derived, lookupFormula)).toBe(10)
      expect(await readField(driftDependant, derived, total)).toBe(independentTotal)
      const relatedEvents = publish.mock.calls.map(([event]) => event)
        .filter((event) => event.spreadsheetId === derived && event.recordIds?.includes(driftDependant))
      expect(relatedEvents).toHaveLength(1)
      expect(relatedEvents[0].fieldIds).toEqual([lookup])
      expect(relatedEvents[0].recordPatches).toBeUndefined()
    } finally {
      publish.mockRestore()
      evaluate.mockRestore()
      await q('UPDATE meta_fields SET property = $1::jsonb WHERE id = $2', [JSON.stringify(lookupProperty), lookup])
    }
  })
})
