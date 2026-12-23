/**
 * §2a.3 export sink — "formula-over-lookup foreign-field-level over-read" (GA-T2b).
 *
 * Materialized formulas and computed-on-read lookup values have separate read paths.
 * Check both the formula column set and the calculated values returned to the caller.
 *
 * Contract (design §2a.3, export consistent with read): when a formula field DEPENDS on a
 * lookup/rollup whose foreign target field is masked for the exporting actor (cross-base
 * unconditional / same-base default unless opt-out), the WHOLE formula column is removed
 * from the export (fail-closed, consistent with existing field-level export masking).
 *
 * Real DB (describeIfDatabase). Asserts through the actual export-xlsx wire.
 */
import express, { type Express } from 'express'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import * as XLSX from 'xlsx'

import { poolManager } from '../../src/integration/db/connection-pool'
import { univerMetaRouter } from '../../src/routes/univer-meta'

const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip

const TS = Date.now()
const DENY_USER = `u_fexd_${TS}` // denied on the foreign target
const ALLOW_USER = `u_fexa_${TS}` // no field denial → sees the formula column

const BASE_A = `base_fex_a_${TS}`
const BASE_B = `base_fex_b_${TS}`
const FS_X = `sheet_fex_fx_${TS}` // cross-base foreign sheet (BASE_B)
const MS = `sheet_fex_main_${TS}` // main source sheet (BASE_A)

const FLD_XTARGET = `fld_fex_xt_${TS}` // cross-base foreign target (denied for DENY_USER)
const FLD_LINK = `fld_fex_lk_${TS}`
const FLD_LU = `fld_fex_lu_${TS}` // lookup over the cross-base target
const FLD_F = `fld_fex_f_${TS}` // formula = {lookup}+1, materialized to 8
const FLD_PLAIN = `fld_fex_p_${TS}` // a plain readable column (export control)

const TITLE = `fld_fex_title_${TS}`
const EVENT_AT = `fld_fex_event_${TS}`
const LOOKUP_AT = `fld_fex_lookup_at_${TS}`
const ROLLUP = `fld_fex_sum_${TS}`
const PEOPLE = `fld_fex_people_${TS}`
const FILES = `fld_fex_files_${TS}`
const CREATOR = `fld_fex_creator_${TS}`
const EDITOR = `fld_fex_editor_${TS}`
const NAMED = `u_fex_named_${TS}`
const UNNAMED = `u_fex_unnamed_${TS}`
const FILE_ID = `att_fex_${TS}`
const FILTERED_VIEW = `view_fex_${TS}`

const REC_FX = `rec_fex_fx_${TS}` // XTARGET = 7
const REC_M = `rec_fex_m_${TS}` // formula materialized = 8, plain = 'visible'

let app: Express
const q = (sql: string, params?: unknown[]) => poolManager.get().query(sql, params)

function buildApp(userId: string): Express {
  const a = express()
  a.use(express.json())
  a.use((req, _res, next) => {
    // ②b: this suite's foreign sheet is cross-base; grant `multitable:base:read` so the actor clears
    // the new §3.2 coarse base-read gate and these tests keep isolating FIELD-level masking (the DENY
    // cases stay masked by the field gate, non-vacuously). The base-gate axis is covered by the
    // dedicated XB-2* canaries in multitable-cross-base-link-optin.test.ts.
    ;(req as any).user = { id: userId, roles: ['member'], perms: ['multitable:read', 'multitable:base:read'], permissions: ['multitable:read', 'multitable:base:read'] }
    next()
  })
  a.use('/api/multitable', univerMetaRouter())
  return a
}

async function exportGrid(
  targetApp: Express, fieldIds?: string,
  { viewId, format = 'xlsx', language }: { viewId?: string; format?: string; language?: string } = {},
): Promise<string[][]> {
  const req = request(targetApp).get(`/api/multitable/sheets/${MS}/export-xlsx`).query({ fieldIds, viewId, format })
  if (language) req.set('Accept-Language', language)
  const res = await req
    .buffer(true)
    .parse((r, callback) => {
      const chunks: Buffer[] = []
      r.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
      r.on('end', () => callback(null, Buffer.concat(chunks)))
    })
    .expect(200)
  expect(res.type).toBe(format === 'csv' ? 'text/csv' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  const parsed = XLSX.read(res.body as Buffer, { type: 'buffer', raw: true })
  return XLSX.utils.sheet_to_json(parsed.Sheets[parsed.SheetNames[0]], { header: 1, raw: false, defval: '' }) as string[][]
}

describeIfDatabase('multitable formula-over-lookup foreign-field mask — export (GA-T2b, real DB)', () => {
  beforeAll(async () => {
    app = buildApp(DENY_USER)

    await q('INSERT INTO meta_bases (id, name) VALUES ($1, $2)', [BASE_A, 'FEX Base A'])
    await q('INSERT INTO meta_bases (id, name) VALUES ($1, $2)', [BASE_B, 'FEX Base B'])
    await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $3)', [FS_X, BASE_B, 'Cross Foreign'])
    await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $3)', [MS, BASE_A, 'Main Sheet'])

    const field = (sheet: string, id: string, name: string, type: string, order: number, property: unknown = {}) =>
      q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
        [id, sheet, name, type, JSON.stringify(property), order])
    await field(FS_X, TITLE, 'Title', 'string', 2)
    await field(FS_X, EVENT_AT, 'Event', 'dateTime', 3, { timezone: 'Asia/Tokyo' })
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_XTARGET, FS_X, 'XTarget', 'number', '{}', 1])
    await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)',
      [REC_FX, FS_X, JSON.stringify({ [FLD_XTARGET]: 7, [TITLE]: 'Linked title', [EVENT_AT]: '2026-01-01T15:30:00.000Z' })])

    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_LINK, MS, 'Link', 'link', JSON.stringify({ foreignSheetId: FS_X }), 1])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_LU, MS, 'Lookup', 'lookup', JSON.stringify({ linkFieldId: FLD_LINK, targetFieldId: FLD_XTARGET, foreignSheetId: FS_X }), 2])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_F, MS, 'FormulaCol', 'formula', JSON.stringify({ expression: `={${FLD_LU}}+1` }), 3])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_PLAIN, MS, 'PlainCol', 'string', '{}', 4])

    await field(MS, ROLLUP, 'Total', 'rollup', 5, { linkFieldId: FLD_LINK, targetFieldId: FLD_XTARGET, aggregation: 'sum' })
    await field(MS, LOOKUP_AT, 'Event time', 'lookup', 6, { linkFieldId: FLD_LINK, targetFieldId: EVENT_AT })
    await field(MS, PEOPLE, 'People', 'person', 7)
    await field(MS, FILES, 'Files', 'attachment', 8)
    await field(MS, CREATOR, 'Creator', 'createdBy', 9)
    await field(MS, EDITOR, 'Editor', 'modifiedBy', 10)
    await field(MS, `fld_fex_created_${TS}`, 'Created', 'createdTime', 11)
    await field(MS, `fld_fex_modified_${TS}`, 'Modified', 'modifiedTime', 12)
    await q(
      `INSERT INTO users (id, name, email, password_hash)
       VALUES ($1, 'Sample editor', $2, 'x'), ($3, '   ', $4, 'x')`,
      [NAMED, `${NAMED}@example.test`, UNNAMED, `${UNNAMED}@example.test`],
    )
    await q(
      `INSERT INTO meta_views (id, sheet_id, name, type, filter_info) VALUES ($1,$2,'Filtered','grid',$3::jsonb)`,
      [FILTERED_VIEW, MS, JSON.stringify({ conjunction: 'and', conditions: [{ fieldId: FLD_PLAIN, operator: 'is', value: 'visible' }] })],
    )
    // Links live in meta_links. Only the dependent formula has a stored result.
    await q(
      `INSERT INTO meta_records (id, sheet_id, data, version, created_by, modified_by, created_at, updated_at)
       VALUES ($1,$2,$3::jsonb,1,$4,$5,'2026-01-01T15:15:00Z','2026-01-01T16:45:00Z')`,
      [REC_M, MS, JSON.stringify({
        [FLD_F]: 8, [FLD_PLAIN]: 'visible', [PEOPLE]: [NAMED, UNNAMED], [FILES]: [FILE_ID],
      }), UNNAMED, NAMED],
    )
    await q(
      `INSERT INTO multitable_attachments (id, sheet_id, record_id, field_id, storage_file_id, filename, original_name, mime_type, storage_path)
       VALUES ($1,$2,$3,$4,$5,'report.txt','original.txt','text/plain',$6)`,
      [FILE_ID, MS, REC_M, FILES, `storage_${FILE_ID}`, `${FILE_ID}/path`],
    )
    await q('INSERT INTO meta_links (id, field_id, record_id, foreign_record_id) VALUES ($1,$2,$3,$4)',
      [`lnk_fex_${TS}`, FLD_LINK, REC_M, REC_FX])
    // formula depends on the lookup field (same sheet) — the taint edge the export-sink reads.
    await q('INSERT INTO formula_dependencies (sheet_id, field_id, depends_on_field_id, depends_on_sheet_id) VALUES ($1,$2,$3,$4)',
      [MS, FLD_F, FLD_LU, MS])

    // field-level DENY for DENY_USER on the cross-base foreign target only.
    await q(
      'INSERT INTO field_permissions (sheet_id, field_id, subject_type, subject_id, visible, read_only) VALUES ($1,$2,$3,$4,$5,$6)',
      [FS_X, FLD_XTARGET, 'user', DENY_USER, false, false],
    )
  })

  afterAll(async () => {
    await q('DELETE FROM multitable_attachments WHERE id = $1', [FILE_ID])
    await q('DELETE FROM meta_views WHERE sheet_id = $1', [MS])
    await q('DELETE FROM field_permissions WHERE sheet_id = ANY($1::text[])', [[FS_X, MS]]).catch(() => {})
    await q('DELETE FROM formula_dependencies WHERE sheet_id = $1', [MS]).catch(() => {})
    await q('DELETE FROM meta_links WHERE record_id = $1', [REC_M]).catch(() => {})
    await q('DELETE FROM meta_records WHERE sheet_id = ANY($1::text[])', [[MS, FS_X]]).catch(() => {})
    await q('DELETE FROM users WHERE id = ANY($1::text[])', [[NAMED, UNNAMED]])
    await q('DELETE FROM meta_fields WHERE sheet_id = ANY($1::text[])', [[MS, FS_X]]).catch(() => {})
    await q('DELETE FROM meta_sheets WHERE id = ANY($1::text[])', [[MS, FS_X]]).catch(() => {})
    await q('DELETE FROM meta_bases WHERE id = ANY($1::text[])', [[BASE_A, BASE_B]]).catch(() => {})
  })

  test('sentinel: DATABASE_URL set', () => { expect(process.env.DATABASE_URL).toBeTruthy() })

  for (const [path, viewId] of [['cursor', undefined], ['filtered', FILTERED_VIEW]] as const) {
    test.each(['csv', 'xlsx'])(`${path} %s exports names, filenames and calculated cells in the request language`, async (format) => {
      for (const language of ['zh-CN', 'en-US', undefined]) {
        const unknown = language === 'zh-CN' ? '未知用户' : 'Unknown user'
        const rows = await exportGrid(buildApp(ALLOW_USER), undefined, { viewId, format, language })
        expect(rows).toEqual([
          ['Link', 'Lookup', 'FormulaCol', 'PlainCol', 'Total', 'Event time', 'People', 'Files', 'Creator', 'Editor', 'Created', 'Modified'],
          ['Linked title', '7', '8', 'visible', '7', '2026-01-02 00:30', `Sample editor, ${unknown}`, 'report.txt', unknown, 'Sample editor', '2026-01-01 23:15', '2026-01-02 00:45'],
        ])
      }
    })

    test(`${path} computes selected values when the link column is omitted`, async () => {
      const columns = [FLD_LU, ROLLUP, LOOKUP_AT].join(',')
      const allowed = await exportGrid(buildApp(ALLOW_USER), columns, { viewId })
      const denied = await exportGrid(app, columns, { viewId })
      expect(allowed).toEqual([['Lookup', 'Total', 'Event time'], ['7', '7', '2026-01-02 00:30']])
      expect(denied).toEqual([['Lookup', 'Total', 'Event time'], ['', '', '2026-01-02 00:30']])
    })
  }

  test('DENY actor: formula column over a denied cross-base lookup is ABSENT from the export (header + cells)', async () => {
    const rows = await exportGrid(buildApp(DENY_USER))
    const header = rows[0] ?? []
    const flat = rows.flat()
    expect(header).not.toContain('FormulaCol') // whole column masked, fail-closed
    expect(flat).not.toContain('8') // the materialized leak value is gone
    // sanity: a plain readable column still exports
    expect(header).toContain('PlainCol')
    expect(flat).toContain('visible')
  })

  test('ALLOW actor (no field denial): the formula column exports normally', async () => {
    const rows = await exportGrid(buildApp(ALLOW_USER))
    const header = rows[0] ?? []
    const flat = rows.flat()
    expect(header).toContain('FormulaCol')
    expect(flat).toContain('8')
  })

  // Column-selection invariant against the TAINT leg (the part the mocked-pool canary cannot
  // reach — no formula_dependencies there): a DENY actor who EXPLICITLY requests the tainted
  // formula column via fieldIds must STILL be denied it. Selection intersects ON TOP of the
  // §2a.3 chokepoint mask; it can only narrow, never widen.
  test('SECURITY: DENY actor requesting the tainted formula column via fieldIds is STILL refused it; the plain column they also request exports', async () => {
    const rows = await exportGrid(buildApp(DENY_USER), `${FLD_F},${FLD_PLAIN}`)
    const header = rows[0] ?? []
    const flat = rows.flat()
    // tainted column stays masked even though explicitly requested
    expect(header).not.toContain('FormulaCol')
    expect(flat).not.toContain('8')
    // the permitted requested column is the only one exported (selection narrowed to it)
    expect(header).toEqual(['PlainCol'])
    expect(flat).toContain('visible')
  })

  test('ALLOW actor: fieldIds selection of the tainted formula column DOES export it (no denial → intersection keeps it)', async () => {
    const rows = await exportGrid(buildApp(ALLOW_USER), `${FLD_F},${FLD_PLAIN}`)
    const header = rows[0] ?? []
    const flat = rows.flat()
    expect(header).toEqual(['FormulaCol', 'PlainCol'])
    expect(flat).toContain('8')
  })

  async function hiddenLinkView(suffix: string, condition?: { fieldId: string; operator: string; value?: string | number }) {
    const viewId = `${FILTERED_VIEW}_${suffix}`
    await q(
      `INSERT INTO meta_views (id, sheet_id, name, type, filter_info, hidden_field_ids)
       VALUES ($1,$2,$3,'grid',$4::jsonb,$5::jsonb)`,
      [viewId, MS, suffix, condition ? JSON.stringify({ conjunction: 'and', conditions: [condition] }) : null, JSON.stringify([FLD_LINK])],
    )
    return viewId
  }

  test.each([
    { kind: 'link', fieldId: FLD_LINK, value: 'Linked title' },
    { kind: 'rollup', fieldId: ROLLUP, value: 7 },
  ])('filters by $kind with a view-hidden link when only the plain column is selected', async ({ kind, fieldId, value }) => {
    const allowed = buildApp(ALLOW_USER)
    for (const condition of [{ fieldId, operator: 'is', value }, { fieldId, operator: 'isEmpty' }]) {
      const viewId = await hiddenLinkView(`${kind}_${condition.operator}`, condition)
      const view = await request(allowed).get('/api/multitable/view').query({ sheetId: MS, viewId }).expect(200)
      const values = view.body.data.rows.map((row: { data: Record<string, string> }) => [row.data[FLD_PLAIN]])
      expect(values).toEqual(condition.operator === 'is' ? [['visible']] : [])
      expect(await exportGrid(allowed, FLD_PLAIN, { viewId })).toEqual([['PlainCol'], ...values])
    }
  })

  test('a readable view-hidden link still supplies an individually selected lookup or rollup', async () => {
    const viewId = await hiddenLinkView('calculated')
    const allowed = buildApp(ALLOW_USER)
    expect(await exportGrid(allowed, FLD_LU, { viewId })).toEqual([['Lookup'], ['7']])
    expect(await exportGrid(allowed, ROLLUP, { viewId })).toEqual([['Total'], ['7']])
  })
})
