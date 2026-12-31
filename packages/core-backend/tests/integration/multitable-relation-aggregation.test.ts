/**
 * 1b Slice A — relation-scoped criteria aggregation (RELSUMIF), real DB.
 *
 * RELSUMIF("link","target","criteria","op","value") sums a FOREIGN target field over the records linked to
 * the current row via "link", keeping only linked records whose "criteria" foreign field matches. It is
 * RELATION-SCOPED (NOT whole-sheet SUMIF). Materialized at write in the writer's permission context.
 *
 * The keystone is the READ-LEAK gate (the §2a.3 class): a RELSUMIF over a foreign field a READER cannot see
 * must be DROPPED from that reader's response — never the writer's materialized aggregate. Without the
 * resolveTaintedFormulaFieldIds extension this test is RED (the denied reader would receive 300).
 *
 * Trigger: a PATCH of the current-record criteria field ('unpaid'→'paid') recomputes dependent formulas via recalculateFormulaFields;
 * GET /records/:id reads through maskStoredRecordFieldIds → resolveTaintedFormulaFieldIds.
 */
import { setTimeout as delay } from 'node:timers/promises'
import express, { type Express } from 'express'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import { poolManager } from '../../src/integration/db/connection-pool'
import * as derived from '../../src/multitable/derived-write-fence'
import * as realtime from '../../src/multitable/realtime-publish'
import { univerMetaRouter } from '../../src/routes/univer-meta'
import { usePinnedServer } from '../utils/pinned-server'

const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip

const TS = Date.now()
const ALLOW = `u_rel_allow_${TS}` // reads everything
const DENY = `u_rel_deny_${TS}` // denied the foreign SECRET field

const BASE = `base_rel_${TS}`
const FS = `sheet_rel_fs_${TS}`
const MS = `sheet_rel_ms_${TS}`
const GRID = `view_rel_grid_${TS}`

const FLD_AMT = `fld_rel_amt_${TS}` // foreign number target (readable)
const FLD_STATUS = `fld_rel_status_${TS}` // foreign string criteria (readable)
const FLD_SECRET = `fld_rel_secret_${TS}` // foreign number target, DENIED for DENY
const FLD_LINK = `fld_rel_link_${TS}`
const FLD_SUMIF = `fld_rel_sumif_${TS}` // = RELSUMIF(link, amt, status, is, paid) -> 30
const FLD_SECRETSUM = `fld_rel_secsum_${TS}` // = RELSUMIF(link, SECRET, status, is, paid) -> 300 (leak gate)
const FLD_CLIFF = `fld_rel_cliff_${TS}` // = RELSUMIF(...)+1  -> composition cliff -> #ERROR!
const FLD_CURVAL = `fld_rel_curval_${TS}` // current-record string used as a {fld} criteria value
const FLD_AVGIF = `fld_rel_avgif_${TS}` // = RELAVGIF(link, amt, status, is, {curval}) -> avg(10,20) = 15
const FLD_COUNTIF = `fld_rel_countif_${TS}` // = RELCOUNTIF(link, status, is, {curval}) -> count(paid) = 2 (4-arg)
const FLD_SECRETCOUNT = `fld_rel_seccount_${TS}` // = RELCOUNTIF(link, SECRET, greater, 0) -> 3; DENIED-criteria leak gate
const FLD_LOOKUP = `fld_rel_lookup_${TS}` // = RELLOOKUP(link, status, amt, is, 10) -> 'paid' (FR1, only amt=10; order-independent)
const FLD_FIRST = `fld_rel_first_${TS}`
const FLD_LOOKUP_NA = `fld_rel_lookupna_${TS}` // = RELLOOKUP(link, status, amt, is, 999) -> #N/A (no match)
const FLD_LOOKUP_SECRET = `fld_rel_lookupsec_${TS}` // = RELLOOKUP(link, SECRET, amt, is, 10) -> 100; DENIED returnField leak gate
const FLD_VALUES = `fld_rel_values_${TS}` // = RELVALUES(link, amt, status, is, {curval}) -> [10, 20] (paid, link order)
const FLD_VALUES_SECRET = `fld_rel_valuessec_${TS}` // = RELVALUES(link, SECRET, status, is, {curval}) -> [100,200]; DENIED leak gate

const FR1 = `rec_rel_f1_${TS}` // amt 10, status paid,   secret 100
const FR2 = `rec_rel_f2_${TS}` // amt 20, status paid,   secret 200
const FR3 = `rec_rel_f3_${TS}` // amt  5, status unpaid, secret 300
const REC = `rec_rel_src_${TS}`

const q = (sql: string, params?: unknown[]) => poolManager.get().query(sql, params)

function buildApp(userId: string): Express {
  const a = express()
  a.use(express.json())
  a.use((req, _res, next) => {
    const perms = ['multitable:read', 'multitable:write']
    req.user = { id: userId, roles: ['member'], perms, permissions: perms }
    next()
  })
  a.use('/api/multitable', univerMetaRouter())
  return a
}
// criteria value = a current-record {fld} (the genuine delta over rollup-with-filter) — and patching it
// is a guaranteed real change that triggers recompute (re-setting the link to identical ids can be a no-op).
const relExpr = (target: string) => JSON.stringify({ expression: `RELSUMIF("${FLD_LINK}","${target}","${FLD_STATUS}","is",{${FLD_CURVAL}})` })

async function readField(userId: string, fieldId: string): Promise<unknown> {
  const res = await request(buildApp(userId)).get(`/api/multitable/records/${REC}`)
  expect(res.status).toBe(200)
  return res.body?.data?.record?.data?.[fieldId]
}
async function hasField(userId: string, fieldId: string): Promise<boolean> {
  const res = await request(buildApp(userId)).get(`/api/multitable/records/${REC}`)
  expect(res.status).toBe(200)
  return Object.prototype.hasOwnProperty.call(res.body?.data?.record?.data ?? {}, fieldId)
}
// Patch the current-record criteria field 'unpaid'→'paid' (a REAL change) → triggers recalculateFormulaFields
// (the formulas depend on it); the RELSUMIF criteria value resolves to this current-record {fld} = 'paid'.
async function materializeAs(userId: string): Promise<void> {
  const cur = await q('SELECT version FROM meta_records WHERE id = $1', [REC])
  const version = Number(cur.rows[0]?.version ?? 1)
  const res = await request(buildApp(userId)).post('/api/multitable/patch').send({
    sheetId: MS,
    changes: [{ recordId: REC, fieldId: FLD_CURVAL, value: 'paid', expectedVersion: version }],
  })
  expect(res.status).toBe(200)
}

describeIfDatabase('multitable 1b Slice A — relation-scoped RELSUMIF (real DB)', () => {
  beforeAll(async () => {
    await q('INSERT INTO meta_bases (id, name) VALUES ($1,$2)', [BASE, 'REL Base'])
    await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1,$2,$3)', [FS, BASE, 'REL Foreign'])
    await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1,$2,$3)', [MS, BASE, 'REL Main'])
    await q("INSERT INTO meta_views (id, sheet_id, name, type, filter_info, sort_info, hidden_field_ids, config) VALUES ($1,$2,'Grid','grid','{}','{}','[]','{}')",
      [GRID, MS])

    for (const [fid, name, type, order] of [
      [FLD_AMT, 'Amount', 'number', 1],
      [FLD_STATUS, 'Status', 'string', 2],
      [FLD_SECRET, 'Secret', 'number', 3],
    ] as const) {
      await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [fid, FS, name, type, '{}', order])
    }
    await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)', [FR1, FS, JSON.stringify({ [FLD_AMT]: 10, [FLD_STATUS]: 'paid', [FLD_SECRET]: 100 })])
    await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)', [FR2, FS, JSON.stringify({ [FLD_AMT]: 20, [FLD_STATUS]: 'paid', [FLD_SECRET]: 200 })])
    await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)', [FR3, FS, JSON.stringify({ [FLD_AMT]: 5, [FLD_STATUS]: 'unpaid', [FLD_SECRET]: 300 })])

    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_LINK, MS, 'Link', 'link', JSON.stringify({ foreignSheetId: FS }), 1])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_CURVAL, MS, 'CurVal', 'string', '{}', 2])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_SUMIF, MS, 'SumIf', 'formula', relExpr(FLD_AMT), 3])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_SECRETSUM, MS, 'SecretSum', 'formula', relExpr(FLD_SECRET), 4])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_CLIFF, MS, 'Cliff', 'formula', JSON.stringify({ expression: `RELSUMIF("${FLD_LINK}","${FLD_AMT}","${FLD_STATUS}","is",{${FLD_CURVAL}})+1` }), 5])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_AVGIF, MS, 'AvgIf', 'formula', JSON.stringify({ expression: `RELAVGIF("${FLD_LINK}","${FLD_AMT}","${FLD_STATUS}","is",{${FLD_CURVAL}})` }), 6])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_COUNTIF, MS, 'CountIf', 'formula', JSON.stringify({ expression: `RELCOUNTIF("${FLD_LINK}","${FLD_STATUS}","is",{${FLD_CURVAL}})` }), 7])
    // RELCOUNTIF over the DENIED foreign SECRET field as criteria — the target=criteria bridge must route it
    // through the same taint gate (a count over a denied criteria would otherwise leak its distribution).
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_SECRETCOUNT, MS, 'SecretCount', 'formula', JSON.stringify({ expression: `RELCOUNTIF("${FLD_LINK}","${FLD_SECRET}","greater","0")` }), 8])
    // Slice B — RELLOOKUP(link, returnField, matchField, op, value): single-row first-match. Single-match
    // criteria (amt=10 → only FR1) keeps the assertion order-independent.
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_LOOKUP, MS, 'Lookup', 'formula', JSON.stringify({ expression: `RELLOOKUP("${FLD_LINK}","${FLD_STATUS}","${FLD_AMT}","is","10")` }), 9])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_LOOKUP_NA, MS, 'LookupNA', 'formula', JSON.stringify({ expression: `RELLOOKUP("${FLD_LINK}","${FLD_STATUS}","${FLD_AMT}","is","999")` }), 10])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_LOOKUP_SECRET, MS, 'LookupSecret', 'formula', JSON.stringify({ expression: `RELLOOKUP("${FLD_LINK}","${FLD_SECRET}","${FLD_AMT}","is","10")` }), 11])
    // Two matches make a stale first-match order observable after reordering the same links.
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_FIRST, MS, 'First amount', 'formula', { expression: `RELLOOKUP("${FLD_LINK}","${FLD_AMT}","${FLD_STATUS}","is",{${FLD_CURVAL}})` }, 15])
    // Slice C — RELVALUES(link, target, criteria, op, value): array of ALL matched target values (link order).
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_VALUES, MS, 'Values', 'formula', JSON.stringify({ expression: `RELVALUES("${FLD_LINK}","${FLD_AMT}","${FLD_STATUS}","is",{${FLD_CURVAL}})` }), 12])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_VALUES_SECRET, MS, 'ValuesSecret', 'formula', JSON.stringify({ expression: `RELVALUES("${FLD_LINK}","${FLD_SECRET}","${FLD_STATUS}","is",{${FLD_CURVAL}})` }), 13])

    await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)', [REC, MS, JSON.stringify({ [FLD_LINK]: [FR1, FR2, FR3], [FLD_CURVAL]: 'unpaid' })])
    for (const fr of [FR1, FR2, FR3]) {
      await q('INSERT INTO meta_links (id, field_id, record_id, foreign_record_id) VALUES ($1,$2,$3,$4)', [`lnk_rel_${fr}`, FLD_LINK, REC, fr])
    }
    // Formula deps on the current-record criteria field {CURVAL} (the recompute trigger; the create handler
    // would register it via extractFieldReferences, but these fields are seeded via SQL → insert directly).
    for (const ff of [FLD_SUMIF, FLD_SECRETSUM, FLD_CLIFF, FLD_AVGIF, FLD_COUNTIF, FLD_SECRETCOUNT, FLD_LOOKUP, FLD_LOOKUP_NA, FLD_LOOKUP_SECRET, FLD_VALUES, FLD_VALUES_SECRET]) {
      await q('INSERT INTO formula_dependencies (sheet_id, field_id, depends_on_field_id, depends_on_sheet_id) VALUES ($1,$2,$3,NULL)', [MS, ff, FLD_CURVAL])
    }
    // DENY cannot read the foreign SECRET field → any RELSUMIF over it must be masked for DENY on read.
    await q('INSERT INTO field_permissions (sheet_id, field_id, subject_type, subject_id, visible, read_only) VALUES ($1,$2,$3,$4,$5,$6)', [FS, FLD_SECRET, 'user', DENY, false, false])

    // Materialize in ALLOW's context (can read everything).
    await materializeAs(ALLOW)
  })

  afterAll(async () => {
    await q('DELETE FROM meta_record_revisions WHERE sheet_id = ANY($1::text[])', [[MS, FS]])
    await q('DELETE FROM meta_views WHERE id = $1', [GRID])
    await q('DELETE FROM field_permissions WHERE sheet_id = ANY($1::text[])', [[FS, MS]]).catch(() => {})
    await q('DELETE FROM formula_dependencies WHERE sheet_id = $1', [MS]).catch(() => {})
    await q('DELETE FROM meta_links WHERE field_id = $1', [FLD_LINK]).catch(() => {})
    await q('DELETE FROM meta_records WHERE sheet_id = ANY($1::text[])', [[MS, FS]]).catch(() => {})
    await q('DELETE FROM meta_fields WHERE sheet_id = ANY($1::text[])', [[MS, FS]]).catch(() => {})
    await q('DELETE FROM meta_sheets WHERE id = ANY($1::text[])', [[MS, FS]]).catch(() => {})
    await q('DELETE FROM meta_bases WHERE id = $1', [BASE]).catch(() => {})
  })

  test('sentinel: DATABASE_URL set', () => { expect(process.env.DATABASE_URL).toBeTruthy() })

  async function createLinked(user: string, links: string[], criterion: string) {
    const response = await request(buildApp(user)).post('/api/multitable/records')
      .send({ sheetId: MS, data: { [FLD_LINK]: links, [FLD_CURVAL]: criterion } }).expect(200)
    const record = response.body.data.record
    const stored = await q('SELECT version, data FROM meta_records WHERE sheet_id = $1 AND id = $2', [MS, record.id])
    expect(stored.rows[0]?.version).toBe(1)
    return { id: record.id, echo: record.data, stored: stored.rows[0].data }
  }

  test('CREATE computes RELSUMIF before the first response, record read and grid render', async () => {
    const { id, echo, stored } = await createLinked(ALLOW, [FR1, FR2, FR3], 'paid')
    const expected = {
      [FLD_SUMIF]: 30, [FLD_AVGIF]: 15, [FLD_COUNTIF]: 2, [FLD_VALUES]: [10, 20], [FLD_FIRST]: 10,
      [FLD_LOOKUP]: 'paid', [FLD_LOOKUP_NA]: '#N/A', [FLD_CLIFF]: '#ERROR!',
    }
    expect(echo).toMatchObject(expected)
    expect(stored).toMatchObject(expected)
    const app = buildApp(ALLOW)
    const read = await request(app).get(`/api/multitable/records/${id}`).expect(200)
    expect(read.body.data.record.data[FLD_SUMIF]).toBe(30)
    const grid = await request(app).get('/api/multitable/view').query({ sheetId: MS, viewId: GRID }).expect(200)
    const row = grid.body.data.rows.find((r: { id: string }) => r.id === id)
    expect(row).toMatchObject({ data: { [FLD_SUMIF]: 30 } })

    const edited = await request(app).patch(`/api/multitable/records/${id}`)
      .send({ sheetId: MS, expectedVersion: 1, data: { [FLD_CURVAL]: 'unpaid' } }).expect(200)
    expect(edited.body.data.record.data[FLD_SUMIF]).toBe(5)
  })

  test('ordered relation results follow a link reorder but never admit a stale JSON-only link', async () => {
    const { id, echo } = await createLinked(ALLOW, [FR1, FR2], 'paid')
    expect(echo).toMatchObject({ [FLD_SUMIF]: 30, [FLD_FIRST]: 10, [FLD_VALUES]: [10, 20] })
    const edit = (version: number, data: Record<string, unknown>) => request(buildApp(ALLOW))
      .patch(`/api/multitable/records/${id}`).send({ sheetId: MS, expectedVersion: version, data }).expect(200)
    const reordered = await edit(1, { [FLD_LINK]: [FR2, FR1] })
    expect(reordered.body.data.record.data).toMatchObject({ [FLD_SUMIF]: 30, [FLD_FIRST]: 20, [FLD_VALUES]: [20, 10] })

    // Simulate an old link projection containing an extra, unlinked unpaid record.
    await q('UPDATE meta_records SET data = data || $2::jsonb WHERE id = $1', [id, { [FLD_LINK]: [FR3, FR2, FR1] }])
    const unmatched = await edit(2, { [FLD_CURVAL]: 'unpaid' })
    expect(unmatched.body.data.record.data).toMatchObject({ [FLD_SUMIF]: null, [FLD_FIRST]: '#N/A', [FLD_VALUES]: [] })
  })

  test.each([
    { scenario: 'empty links', links: [] },
    { scenario: 'no matching records', links: [FR3] },
  ])('CREATE preserves empty aggregate semantics for $scenario', async ({ links }) => {
    const { echo, stored } = await createLinked(ALLOW, links, 'paid')
    const expected = { [FLD_SUMIF]: null, [FLD_AVGIF]: null, [FLD_COUNTIF]: 0, [FLD_VALUES]: [] }
    expect(echo).toMatchObject(expected)
    expect(stored).toMatchObject(expected)
  })

  test('CREATE skips formulas over a denied foreign target or criterion while computing readable sums', async () => {
    const { echo, stored } = await createLinked(DENY, [FR1, FR2, FR3], 'paid')
    for (const data of [echo, stored]) {
      expect(data[FLD_SUMIF]).toBe(30)
      for (const field of [FLD_SECRETSUM, FLD_SECRETCOUNT, FLD_LOOKUP_SECRET, FLD_VALUES_SECRET]) {
        expect(data).not.toHaveProperty(field)
      }
    }
  })

  test('relation-scoped SUM over linked records matching the criteria (sum amt where status=paid → 30)', async () => {
    expect(await readField(ALLOW, FLD_SUMIF)).toBe(30) // FR1(10)+FR2(20); FR3 unpaid excluded
  })

  test('LEAK GATE: a RELSUMIF over a foreign field the reader cannot see is DROPPED on read, not leaked', async () => {
    // ALLOW (can read SECRET) sees the materialized aggregate…
    expect(await readField(ALLOW, FLD_SECRETSUM)).toBe(300) // SECRET of paid: FR1(100)+FR2(200)
    // …DENY (cannot read SECRET) must NOT receive it — the field is absent (taint drop), never 300.
    expect(await hasField(DENY, FLD_SECRETSUM)).toBe(false)
    // and the readable aggregate is unaffected for DENY (amount + status are readable).
    expect(await readField(DENY, FLD_SUMIF)).toBe(30)
    // A.3 RELCOUNTIF leak gate: a COUNT whose CRITERIA is the denied SECRET field (no separate target —
    // target=criteria bridge) must also be dropped for DENY, else the match count leaks SECRET's distribution.
    expect(await readField(ALLOW, FLD_SECRETCOUNT)).toBe(3) // SECRET > 0 for all 3 linked records
    expect(await hasField(DENY, FLD_SECRETCOUNT)).toBe(false)
  })

  test('composition cliff: RELSUMIF composed with arithmetic is rejected fail-loud as #ERROR! (not silent-wrong)', async () => {
    expect(await readField(ALLOW, FLD_CLIFF)).toBe('#ERROR!')
  })

  test('A.3 — RELAVGIF averages the matched target (15) and RELCOUNTIF counts matched records (2, 4-arg)', async () => {
    expect(await readField(ALLOW, FLD_AVGIF)).toBe(15) // avg amt where paid: (10+20)/2
    expect(await readField(ALLOW, FLD_COUNTIF)).toBe(2) // count where status=paid: FR1, FR2
  })

  test('B — RELLOOKUP: first matched record (happy), not-found #N/A, and denied-returnField leak gate', async () => {
    expect(await readField(ALLOW, FLD_LOOKUP)).toBe('paid') // returnField=status of the (only) amt=10 record (FR1)
    expect(await readField(ALLOW, FLD_LOOKUP_NA)).toBe('#N/A') // no linked record has amt=999
    // leak gate: returnField is the DENIED SECRET field → allowed reader gets the value, denied reader's field is dropped
    expect(await readField(ALLOW, FLD_LOOKUP_SECRET)).toBe(100) // FR1.secret (the amt=10 match)
    expect(await hasField(DENY, FLD_LOOKUP_SECRET)).toBe(false)
  })

  test('C — RELVALUES returns the matched values as an ARRAY (link order) + denied-field leak gate', async () => {
    expect(await readField(ALLOW, FLD_VALUES)).toEqual([10, 20]) // amts where status=paid: FR1, FR2 (link order)
    // leak gate: array over the DENIED SECRET field → allowed reader gets the array, denied reader's field is dropped
    expect(await readField(ALLOW, FLD_VALUES_SECRET)).toEqual([100, 200])
    expect(await hasField(DENY, FLD_VALUES_SECRET)).toBe(false)
  })

  // A.2 — foreign-write fan-out (reverse-edge). Runs LAST: it mutates FR1's amount, which the earlier
  // assertions (FLD_SUMIF=30) depend on staying at 10.
  test('A.2 fan-out: editing a FOREIGN target record recomputes the source RELSUMIF via the reverse-edge', async () => {
    const before = await readField(ALLOW, FLD_SUMIF)
    expect(before).toBe(30) // FR1(10)+FR2(20), both paid
    const cur = await q('SELECT version FROM meta_records WHERE id = $1', [FR1])
    const res = await request(buildApp(ALLOW)).post('/api/multitable/patch').send({
      sheetId: FS,
      changes: [{ recordId: FR1, fieldId: FLD_AMT, value: 1000, expectedVersion: Number(cur.rows[0]?.version ?? 1) }],
    })
    expect(res.status).toBe(200)
    // the source record's RELSUMIF recomputed without touching the source record: 1000(FR1)+20(FR2) = 1020
    expect(await readField(ALLOW, FLD_SUMIF)).toBe(1020)
  })
})

describeIfDatabase('CREATE and PATCH relation formulas', () => {
  const server = usePinnedServer()
  const baseId = `base_patch_relation_${TS}`
  const mainId = `sheet_patch_relation_main_${TS}`
  const foreignId = `sheet_patch_relation_foreign_${TS}`
  const linkId = `fld_patch_relation_link_${TS}`
  const criteriaId = `fld_patch_relation_criteria_${TS}`
  const sumId = `fld_patch_relation_sum_${TS}`
  const amountId = `fld_patch_relation_amount_${TS}`
  const statusId = `fld_patch_relation_status_${TS}`
  const seededSum = 71

  beforeAll(async () => {
    server.setApp(buildApp(ALLOW))
    await q(`INSERT INTO users (id, email, name, password_hash, role, permissions, is_active)
      VALUES ($1, $2, $1, 'x', 'member', $3::jsonb, TRUE)`,
    [ALLOW, ALLOW + '@example.invalid', JSON.stringify(['multitable:read', 'multitable:write'])])
    await q('INSERT INTO meta_bases (id, name) VALUES ($1, $2)', [baseId, 'Relation base'])
    for (const sheetId of [mainId, foreignId]) {
      await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [sheetId, baseId])
    }
    for (const [sheetId, fieldId, type, property] of [
      [foreignId, amountId, 'number', {}],
      [foreignId, statusId, 'string', {}],
      [mainId, linkId, 'link', { foreignSheetId: foreignId }],
      [mainId, criteriaId, 'string', null],
      [mainId, sumId, 'formula', { expression: `RELSUMIF("${linkId}","${amountId}","${statusId}","is",{${criteriaId}})` }],
    ] as const) {
      await q(
        'INSERT INTO meta_fields (sheet_id, id, name, type, property, "order") VALUES ($1, $2, $2, $3, $4::jsonb, 0)',
        [sheetId, fieldId, type, JSON.stringify(property)],
      )
    }
    await q('INSERT INTO formula_dependencies (sheet_id, field_id, depends_on_field_id) VALUES ($1, $2, $3), ($1, $2, $4)',
      [mainId, sumId, criteriaId, linkId])
  })

  afterAll(async () => {
    const sheets = [mainId, foreignId]
    await q('DELETE FROM record_permissions WHERE sheet_id = $1', [foreignId])
    await q('DELETE FROM meta_record_revisions WHERE sheet_id = ANY($1::text[])', [sheets])
    // Sealed history endpoints reject deletion even after their revisions are removed.
    await q('DELETE FROM formula_dependencies WHERE sheet_id = $1', [mainId])
    await q('DELETE FROM meta_links WHERE field_id = $1', [linkId])
    await q('DELETE FROM meta_records WHERE sheet_id = ANY($1::text[])', [sheets])
    await q('DELETE FROM meta_fields WHERE sheet_id = ANY($1::text[])', [sheets])
    await q('DELETE FROM meta_sheets WHERE id = ANY($1::text[])', [sheets])
    await q('DELETE FROM meta_bases WHERE id = $1', [baseId])
    await q('DELETE FROM users WHERE id = $1', [ALLOW])
  })

  async function seedReports(label: string, reports: Array<{ links: string[]; criterion: string }>) {
    const rows = reports.map(({ links, criterion }, i) => ({
      id: 'rec_rel_' + label + '_' + i + '_' + TS,
      // Only meta_links is authoritative, never the JSON copy.
      data: { [linkId]: links.slice(0, 1), [criteriaId]: criterion, [sumId]: seededSum },
      links,
    }))
    await q(`INSERT INTO meta_records (id, sheet_id, data, version)
      SELECT id, $1, data, 1 FROM jsonb_to_recordset($2::jsonb) AS r(id text, data jsonb)`, [mainId, JSON.stringify(rows)])
    await q(`INSERT INTO meta_links (field_id, record_id, foreign_record_id)
      SELECT $1, id, unnest(links) FROM jsonb_to_recordset($2::jsonb) AS r(id text, links text[])`,
    [linkId, JSON.stringify(rows)])
    return rows.map(row => row.id)
  }

  async function readSums(ids: string[]) {
    const result = await q(`SELECT version, data -> $1::text AS amount FROM meta_records
      WHERE id = ANY($2::text[]) ORDER BY array_position($2::text[], id)`, [sumId, ids])
    expect(result.rows.map(row => row.version)).toEqual(ids.map(() => 1))
    return result.rows.map(row => row.amount)
  }

  test('batches foreign edits while isolating link membership, local criteria and denied rows', async () => {
    const [shared, other, excluded, denied] = ['shared', 'other', 'excluded', 'private'].map(label => 'rec_batch_' + label + '_' + TS)
    for (const [id, amount] of [[shared, 1], [other, 9], [excluded, 33], [denied, 100]] as const) {
      await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)',
        [id, foreignId, { [amountId]: amount, [statusId]: id === excluded ? 'excluded' : 'included' }])
    }
    const examples = [
      { links: [shared], criterion: 'included', expected: 17 },
      { links: [shared, other], criterion: 'included', expected: 26 },
      { links: [shared, other, excluded], criterion: 'excluded', expected: 33 },
      { links: [shared, denied], criterion: 'included', expected: seededSum },
      { links: [shared, denied], criterion: 'excluded', expected: seededSum },
      { links: [shared], criterion: 'excluded', expected: null },
    ]
    const reports = Array.from({ length: 67 }, (_, i) => examples[i % examples.length])
    const ids = await seedReports('batch', reports)
    await q("INSERT INTO record_permissions (sheet_id,record_id,subject_type,subject_id,access_level) VALUES ($1,$2,'user',$3,'none')",
      [foreignId, denied, ALLOW])
    await q('UPDATE meta_sheets SET row_level_read_permissions_enabled = true WHERE id = $1', [foreignId])
    const spy = vi.spyOn(poolManager.get(), 'query')
    try {
      const response = await request(server.url()).post('/api/multitable/patch').send({
        sheetId: foreignId, changes: [{ recordId: shared, fieldId: amountId, value: 17, expectedVersion: 1 }],
      }).expect(200)
      const reads = spy.mock.calls.filter(([sql, params]) =>
        sql.includes('SELECT id, data FROM meta_records WHERE sheet_id = $1 AND id = ANY') && params?.[0] === foreignId)
      expect(await readSums(ids)).toEqual(reports.map(row => row.expected))
      const echoes = response.body.data.relatedRecords as Array<{ recordId: string; data: Record<string, unknown> }>
      for (const row of echoes) {
        const i = ids.indexOf(row.recordId)
        expect(i).toBeGreaterThanOrEqual(0)
        if (reports[i].links.includes(denied)) expect(row.data).not.toHaveProperty(sumId)
        else expect(row.data[sumId]).toBe(reports[i].expected)
      }
      expect(echoes.length).toBeGreaterThan(0)
      expect(reads.length).toBeGreaterThan(0)
      expect(reads.length).toBeLessThanOrEqual(3)
    } finally {
      spy.mockRestore()
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled = false WHERE id = $1', [foreignId])
    }
  })

  test.each(['sheet', 'amount', 'status'])('checks %s access again for the next group of reports', async scope => {
    const source = 'rec_permissions_' + scope + '_' + TS
    await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)',
      [source, foreignId, { [amountId]: 10, [statusId]: 'included' }])
    const ids = await seedReports('permissions_' + scope, Array.from({ length: 35 }, () => ({
      links: [source], criterion: 'included',
    })))
    const original = derived.applyFencedDerivedDataMerge
    const written = new Set<string>()
    const spy = vi.spyOn(derived, 'applyFencedDerivedDataMerge').mockImplementation(async (...args) => {
      await original(...args)
      if (args[1] !== mainId || args[3][sumId] !== 17) return
      written.add(args[2])
      // Revoke immediately after the first group commits. No inputs from
      // that group may be reused to fill or echo the remaining three rows.
      if (written.size !== 32) return
      if (scope === 'sheet') {
        await q(`INSERT INTO spreadsheet_permissions (sheet_id, user_id, perm_code, subject_type, subject_id)
          VALUES ($1, $2, 'spreadsheet:none', 'user', $2)`, [foreignId, ALLOW])
      } else {
        await q(`INSERT INTO field_permissions (sheet_id, field_id, subject_type, subject_id, visible, read_only)
          VALUES ($1,$2,'user',$3,false,false)`, [foreignId, scope === 'amount' ? amountId : statusId, ALLOW])
      }
    })
    try {
      const response = await request(server.url()).post('/api/multitable/patch').send({
        sheetId: foreignId, changes: [{ recordId: source, fieldId: amountId, value: 17, expectedVersion: 1 }],
      }).expect(200)
      expect(written.size).toBe(32)
      expect(await readSums(ids)).toEqual(ids.map(id => written.has(id) ? 17 : seededSum))
      for (const row of response.body.data.relatedRecords ?? []) {
        if (!written.has(row.recordId)) expect(row.data).not.toHaveProperty(sumId)
      }
      expect((await q('SELECT 1 FROM meta_patch_formula_repairs WHERE record_id = ANY($1::text[])', [ids])).rows).toHaveLength(0)
    } finally {
      spy.mockRestore()
      await q('DELETE FROM spreadsheet_permissions WHERE sheet_id = $1 AND subject_id = $2', [foreignId, ALLOW])
      await q('DELETE FROM field_permissions WHERE sheet_id = $1 AND subject_id = $2', [foreignId, ALLOW])
    }
  })

  test('applies the relation scan cap per report even when the combined set exceeds it', async () => {
    const sources = Array.from({ length: 1001 }, (_, i) => 'rec_limit_' + i + '_' + TS)
    await q(`INSERT INTO meta_records (id, sheet_id, data, version)
      SELECT id, $1, $2::jsonb, 1 FROM unnest($3::text[]) AS r(id)`,
    [foreignId, { [amountId]: 1, [statusId]: 'included' }, sources])
    const ids = await seedReports('limits', [sources.slice(0, 1000), [sources[0], sources[1000]], sources]
      .map(links => ({ links, criterion: 'included' })))
    await request(server.url()).patch('/api/multitable/records/' + sources[0])
      .send({ sheetId: foreignId, expectedVersion: 1, data: { [amountId]: 2 } }).expect(200)
    expect(await readSums(ids)).toEqual([1001, 3, '#LIMIT!'])
    // Only the small and the over-limit report now participate.
    await request(server.url()).patch('/api/multitable/records/' + sources[1000])
      .send({ sheetId: foreignId, expectedVersion: 1, data: { [amountId]: 3 } }).expect(200)
    expect(await readSums(ids)).toEqual([1001, 5, '#LIMIT!'])
  })

  test('refreshes only changed reports once, then locks and rereads after a second race', async () => {
    const sources = ['a', 'b'].map(label => 'rec_recheck_' + label + '_' + TS)
    for (const id of sources) {
      await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)',
        [id, foreignId, { [amountId]: 10, [statusId]: 'included' }])
    }
    const ids = await seedReports('recheck', Array.from({ length: 8 }, (_, i) => ({
      links: i < 5 ? sources : [sources[0]], criterion: 'included',
    })))
    const edit = (id: string, value: number, expectedVersion = 1) => request(server.url()).patch('/api/multitable/records/' + id)
      .send({ sheetId: foreignId, expectedVersion, data: { [amountId]: value } })
    const original = derived.applyFencedDerivedDataMerge
    let newer: request.Response | undefined
    let latest: request.Response | undefined
    const reads = vi.spyOn(poolManager.get(), 'query')
    const spy = vi.spyOn(derived, 'applyFencedDerivedDataMerge').mockImplementation(async (...args) => {
      if (args[1] === mainId && args[3][sumId] === 27 && !newer) {
        newer = await edit(sources[1], 30)
      } else if (args[1] === mainId && args[3][sumId] === 47 && newer && !latest) {
        spy.mockRestore()
        latest = await edit(sources[1], 31, 2)
      }
      return original(...args)
    })
    try {
      await edit(sources[0], 17).expect(200)
      expect(newer?.status).toBe(200)
      expect(latest?.status).toBe(200)
      expect(await readSums(ids)).toEqual([48, 48, 48, 48, 48, 17, 17, 17])
      const refreshed = reads.mock.calls.filter(([sql]) =>
        sql.startsWith('SELECT record_id FROM meta_links') && sql.includes('AND record_id = ANY'))
      expect(refreshed).toHaveLength(1)
      expect(new Set(refreshed[0][1]?.[1] as string[])).toEqual(new Set(ids.slice(0, 5)))
    } finally {
      spy.mockRestore()
      reads.mockRestore()
    }
  })

  test('drops a detached report from the refresh and uses the new membership for its neighbour', async () => {
    const [first, second] = ['first', 'second'].map(label => 'rec_relink_' + label + '_' + TS)
    for (const [id, amount] of [[first, 10], [second, 25]] as const) {
      await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)',
        [id, foreignId, { [amountId]: amount, [statusId]: 'included' }])
    }
    const ids = await seedReports('relink', Array.from({ length: 3 }, () => ({ links: [first], criterion: 'included' })))
    const read = async () => (await q(`SELECT version, data -> $1::text AS amount, xmin::text AS stamp FROM meta_records
      WHERE id = ANY($2::text[]) ORDER BY array_position($2::text[], id)`, [sumId, ids])).rows
    let relinked: request.Response | undefined
    let detachedStamp: string | undefined
    const original = derived.applyFencedDerivedDataMerge
    const spy = vi.spyOn(derived, 'applyFencedDerivedDataMerge').mockImplementation(async (...args) => {
      if (args[1] === mainId && args[3][sumId] === 17) {
        spy.mockRestore()
        relinked = await request(server.url()).post('/api/multitable/patch').send({
          sheetId: mainId, changes: [
            { recordId: ids[0], fieldId: linkId, value: [second], expectedVersion: 1 },
            { recordId: ids[1], fieldId: linkId, value: [first, second], expectedVersion: 1 },
          ],
        })
        detachedStamp = (await read())[0].stamp
      }
      return original(...args)
    })
    try {
      const response = await request(server.url()).post('/api/multitable/patch').send({
        sheetId: foreignId, changes: [{ recordId: first, fieldId: amountId, value: 17, expectedVersion: 1 }],
      }).expect(200)
      expect(relinked?.status).toBe(200)
      expect(await read()).toMatchObject([
        { version: 2, amount: 25, stamp: detachedStamp }, { version: 2, amount: 42 }, { version: 1, amount: 17 },
      ])
      const echoes = response.body.data.relatedRecords as Array<{ recordId: string; data: Record<string, unknown> }>
      expect(echoes).toHaveLength(2)
      expect(new Map(echoes.map(row => [row.recordId, row.data[sumId]]))).toEqual(new Map([[ids[1], 42], [ids[2], 17]]))
      expect((await q('SELECT 1 FROM meta_patch_formula_repairs WHERE record_id = ANY($1::text[])', [ids])).rows).toHaveLength(0)
    } finally {
      spy.mockRestore()
    }
  })

  test('a batch refresh checks row access again and never persists a partial sum', async () => {
    const sources = ['shared', 'private'].map(label => 'rec_revoke_' + label + '_' + TS)
    for (const id of sources) {
      await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)',
        [id, foreignId, { [amountId]: 10, [statusId]: 'included' }])
    }
    const ids = await seedReports('revoke', Array.from({ length: 4 }, () => ({ links: sources, criterion: 'included' })))
    await q('UPDATE meta_sheets SET row_level_read_permissions_enabled = true WHERE id = $1', [foreignId])
    const original = derived.applyFencedDerivedDataMerge
    let revoked = false
    const spy = vi.spyOn(derived, 'applyFencedDerivedDataMerge').mockImplementation(async (...args) => {
      if (args[1] === mainId && args[3][sumId] === 27) {
        spy.mockRestore()
        await q("INSERT INTO record_permissions (sheet_id,record_id,subject_type,subject_id,access_level) VALUES ($1,$2,'user',$3,'none')",
          [foreignId, sources[1], ALLOW])
        await q('UPDATE meta_records SET updated_at = now() WHERE id = ANY($1::text[])', [ids])
        revoked = true
      }
      return original(...args)
    })
    try {
      const response = await request(server.url()).post('/api/multitable/patch').send({
        sheetId: foreignId, changes: [{ recordId: sources[0], fieldId: amountId, value: 17, expectedVersion: 1 }],
      }).expect(200)
      expect(revoked).toBe(true)
      expect(await readSums(ids)).toEqual(ids.map(() => seededSum))
      for (const row of response.body.data.relatedRecords ?? []) expect(row.data).not.toHaveProperty(sumId)
      expect((await q('SELECT 1 FROM meta_patch_formula_repairs WHERE record_id = ANY($1::text[])', [ids])).rows).toHaveLength(0)
    } finally {
      spy.mockRestore()
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled = false WHERE id = $1', [foreignId])
    }
  })

  test('CREATE never stores a partial sum when a linked row is unreadable', async () => {
    const visible = `rec_rel_visible_${TS}`
    const denied = `rec_rel_denied_${TS}`
    await q(`INSERT INTO meta_records (id, sheet_id, data, version) VALUES
      ($1, $2, $3::jsonb, 1), ($4, $2, $5::jsonb, 1)`, [
      visible, foreignId, { [amountId]: 9, [statusId]: 'included' },
      denied, { [amountId]: 17, [statusId]: 'included' },
    ])
    await q("INSERT INTO record_permissions (sheet_id, record_id, subject_type, subject_id, access_level) VALUES ($1,$2,'user',$3,'none')",
      [foreignId, denied, ALLOW])
    await q('UPDATE meta_sheets SET row_level_read_permissions_enabled = true WHERE id = $1', [foreignId])
    try {
      const res = await request(server.url()).post('/api/multitable/records')
        .send({ sheetId: mainId, data: { [linkId]: [visible, denied], [criteriaId]: 'included' } }).expect(200)
      const created = res.body.data.record
      const stored = await q('SELECT data FROM meta_records WHERE id = $1', [created.id])
      expect(stored.rows[0].data).not.toHaveProperty(sumId)
      expect(created.data).not.toHaveProperty(sumId)
    } finally {
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled = false WHERE id = $1', [foreignId])
    }
  })

  test.each(['local', 'foreign'] as const)('a delayed CREATE calculation cannot overwrite a newer %s edit', async (path) => {
    const foreign = `rec_rel_race_${path}_${TS}`
    await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3::jsonb, 1)',
      [foreign, foreignId, { [amountId]: 9, [statusId]: 'included' }])
    const original = derived.applyFencedDerivedDataMerge
    let edit: request.Response | undefined
    const merge = vi.spyOn(derived, 'applyFencedDerivedDataMerge').mockImplementation(async (...args) => {
      if (args[1] === mainId && args[3][sumId] === 9) {
        merge.mockRestore()
        const local = path === 'local'
        edit = await request(server.url()).patch(`/api/multitable/records/${local ? args[2] : foreign}`)
          .send({
            sheetId: local ? mainId : foreignId, expectedVersion: 1,
            data: local ? { [criteriaId]: 'excluded' } : { [amountId]: 17 },
          })
      }
      return original(...args)
    })
    try {
      const res = await request(server.url()).post('/api/multitable/records')
        .send({ sheetId: mainId, data: { [linkId]: [foreign], [criteriaId]: 'included' } }).expect(200)
      expect(edit?.status).toBe(200)
      const created = res.body.data.record
      const stored = await q('SELECT version, data FROM meta_records WHERE id = $1', [created.id])
      // A foreign edit changes the computed value without incrementing the local version.
      expect(stored.rows[0]).toMatchObject({
        version: path === 'local' ? 2 : 1,
        data: { [sumId]: path === 'local' ? null : 17 },
      })
      if (path === 'local') expect(created.data).not.toHaveProperty(sumId)
      else expect(created.data[sumId]).toBe(17)
    } finally {
      merge.mockRestore()
    }
  })

  test('a grid paste can change the quoted RELSUMIF link on one row and its criteria on another', async () => {
    const foreign = `rec_patch_rel_grid_foreign_${TS}`
    const byLink = `rec_patch_rel_grid_link_${TS}`
    const byCriteria = `rec_patch_rel_grid_criteria_${TS}`
    await q(`INSERT INTO meta_records (id, sheet_id, data, version) VALUES
      ($1, $2, $3::jsonb, 1), ($4, $5, $6::jsonb, 1), ($7, $5, $8::jsonb, 1)`, [
      foreign, foreignId, { [amountId]: 9, [statusId]: 'included' },
      byLink, mainId, { [linkId]: [], [criteriaId]: 'included', [sumId]: 0 },
      byCriteria, { [linkId]: [foreign], [criteriaId]: 'excluded', [sumId]: 0 },
    ])
    await q('INSERT INTO meta_links (field_id, record_id, foreign_record_id) VALUES ($1, $2, $3)', [linkId, byCriteria, foreign])
    const res = await request(server.url()).post('/api/multitable/patch').send({
      sheetId: mainId, changes: [
        { recordId: byLink, fieldId: linkId, value: [foreign], expectedVersion: 1 },
        { recordId: byCriteria, fieldId: criteriaId, value: 'included', expectedVersion: 1 },
      ],
    }).expect(200)
    expect(res.body.data.records).toEqual(expect.arrayContaining([
      { recordId: byLink, data: { [sumId]: 9 } },
      { recordId: byCriteria, data: { [sumId]: 9 } },
    ]))
    const stored = await q('SELECT data -> $1::text AS amount FROM meta_records WHERE id = ANY($2::text[])',
      [sumId, [byLink, byCriteria]])
    expect(stored.rows).toEqual([{ amount: 9 }, { amount: 9 }])
  })

  test.each(['own', 'related'] as const)('repairs a contended %s relation formula before the next edit', async (path) => {
    const own = path === 'own'
    const mainRecord = `rec_patch_relation_${path}_main_${TS}`
    const foreignRecord = `rec_patch_relation_${path}_foreign_${TS}`
    await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3::jsonb, 1)',
      [foreignRecord, foreignId, JSON.stringify({ [amountId]: 9, [statusId]: 'included' })])
    await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3::jsonb, 1)',
      [mainRecord, mainId, JSON.stringify({ [linkId]: [foreignRecord], [criteriaId]: own ? 'excluded' : 'included', [sumId]: seededSum })])
    await q('INSERT INTO meta_links (id, field_id, record_id, foreign_record_id) VALUES ($1, $2, $3, $4)',
      [`lnk_patch_relation_${path}_${TS}`, linkId, mainRecord, foreignRecord])
    if (own) {
      const alternate = `rec_patch_relation_alt_${TS}`
      await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3::jsonb, 1)',
        [alternate, foreignId, JSON.stringify({ [amountId]: 17, [statusId]: 'alternate' })])
      await q('INSERT INTO meta_links (id, field_id, record_id, foreign_record_id) VALUES ($1, $2, $3, $4)',
        [`lnk_patch_relation_alt_${TS}`, linkId, mainRecord, alternate])
    }
    const readSum = async () => (await q('SELECT data -> $2 AS value FROM meta_records WHERE id = $1', [mainRecord, sumId])).rows[0]?.value
    expect(await readSum()).toBe(seededSum)

    const recordId = own ? mainRecord : foreignRecord
    const sheetId = own ? mainId : foreignId
    const fieldId = own ? criteriaId : amountId
    const patch = (value: string | number, expectedVersion: number) => request(server.url())
      .patch(`/api/multitable/records/${recordId}`)
      .send({ sheetId, expectedVersion, data: { [fieldId]: value } })
      .timeout({ deadline: 10_000 })
    const publish = vi.spyOn(realtime, 'publishMultitableSheetRealtime')
    const publishedEvents = () => publish.mock.calls.map(([event]) => event).filter(({ kind }) => kind === 'record-updated')
    let fieldLockReady!: (pid: number) => void
    let releaseLock!: () => void
    const ready = new Promise<number>((resolve) => { fieldLockReady = resolve })
    const released = new Promise<void>((resolve) => { releaseLock = resolve })
    const lock = poolManager.get().transaction(async ({ query }) => {
      const held = await query('SELECT pg_backend_pid() AS pid FROM meta_fields WHERE id = $1 FOR NO KEY UPDATE', [sumId])
      fieldLockReady(Number(held.rows[0]?.pid))
      await released
    })

    try {
      const holder = await Promise.race([ready, lock.then(() => { throw new Error('Formula lock ended before the PATCH') })])
      expect(holder).toBeGreaterThan(0)
      let settled = false
      const pending = patch(own ? 'included' : 14, 1).then((response) => response)
        .finally(() => { settled = true })
      void pending.catch(() => undefined)
      // Release a blocked contender so a regression reports the assertions instead of hanging.
      let waited = false
      try {
        while (!settled && !waited) {
          const probe = await q(
            'SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid))) AS blocked',
            [holder],
          )
          waited = probe.rows[0]?.blocked === true
          if (!settled && !waited) await delay(10)
        }
        if (waited) releaseLock()
        const response = await pending
        expect.soft(waited).toBe(false)
        expect(response.status, response.body.error?.code).toBe(200)
        expect(response.body.data.record).toMatchObject({ id: recordId, version: 2, data: { [fieldId]: own ? 'included' : 14 } })
        if (own) expect(response.body.data.record.data[sumId]).toBe(seededSum)
        expect.soft(await readSum()).toBe(seededSum)
        expect(publishedEvents()).toEqual([expect.objectContaining({
          spreadsheetId: sheetId,
          fieldIds: [fieldId],
          recordPatches: [{ recordId, version: 2, patch: { [fieldId]: own ? 'included' : 14 } }],
        })])
      } finally {
        releaseLock()
        await Promise.allSettled([pending, lock])
      }

      // The editor must be able to see the right result without editing a
      // second time. A deferred invalidation must reach the editor too.
      await vi.waitFor(async () => {
        expect(await readSum()).toBe(own ? 9 : 14)
        const [_, refresh] = publishedEvents()
        expect(refresh).toEqual({
          spreadsheetId: mainId, source: 'multitable', kind: 'record-updated',
          recordIds: [mainRecord], fieldIds: [sumId],
        })
      }, { timeout: 5_000 })

      publish.mockClear()
      const response = await patch(own ? 'alternate' : 19, 2)
      expect(response.status, response.body.error?.code).toBe(200)
      expect(response.body.data.record.version).toBe(3)
      expect(await readSum()).toBe(own ? 17 : 19)
      if (own) {
        expect(publishedEvents()).toEqual([expect.objectContaining({
          spreadsheetId: mainId, fieldIds: [criteriaId, sumId],
          recordPatches: [{ recordId, version: 3, patch: { [criteriaId]: 'alternate', [sumId]: 17 } }],
        })])
      } else {
        const related = publishedEvents().find((event) => event.spreadsheetId === mainId)
        expect(related).toMatchObject({ recordIds: [mainRecord], fieldIds: [sumId] })
        expect(related?.recordPatches).toBeUndefined()
      }
    } finally {
      releaseLock()
      publish.mockRestore()
      await lock
    }
  }, 25_000)
})
