/**
 * AOI-17 (attendance org isolation) — values that come from an attendance mirror through another sheet, where the mirror
 * fence does not apply: byte identity with a capture.
 *
 * The topology, built per world: a source sheet X (an attendance mirror, an ordinary sheet, or a derived-shape sheet no
 * plugin registered); a sheet M2 whose lookup, rollup and relation lookup read X, with formulas over them, a link to its
 * own row and a lookup of its own formula, and a link back to S with a lookup of S's formula; a sheet S whose lookups,
 * rollups (one filtered on M2's formula), relation lookups (one with M2's formula as criteria) and formulas read M2; and
 * a sheet S2 that looks up S's formula. So S -> M2 -> X is two hops, S2 -> S -> M2 -> X three, M2 -> M2 a self-link and
 * S <-> M2 a cycle.
 *
 * Each case drives the REAL code over a recording query function and an in-memory world, and records the result and the
 * ordered statement list (collapsed text plus parameters): the formula recompute through its two exported entries (the
 * explicit-authority helpers and the actor entry), the sheet-copy recompute with lookup hydration, the full-table read
 * check, the exported chart/sample field resolver, the chart preview route, the test-run sample loader and the grid read
 * route. Compared, as canonical JSON, with tests/fixtures/attendance-mirror-fence-off-aoi17.json.
 *
 * PROVENANCE. The fixture was captured with `AOI17_CAPTURE_BASELINE=<path>` on a packages/core-backend/src without AOI-17
 * (a captured case calls nothing AOI-17 adds), in batches, each captured twice, the two captures byte-identical; later
 * batches were appended, the earlier cases unchanged. The PATCH input checks changed the SQL or its ordering in
 * 18 patch, 12 bulk-patch and 6 ai-run cases. The fake now advances the authored version and models the conditional
 * formula merge, fixing 18 single-edit and 12 form-edit replies in the capture. Replaying with the same corrected
 * fake against 7b808914 and the updated writers gave identical results for all 417 cases. Two fresh captures matched.
 * The shared create/form resolver subsequently changed only the 12 form-edit traces. Their standalone RELLOOKUP
 * fields now return the linked values instead of #ERROR!. All other response fields and the 405 remaining traces
 * are identical. Two independent captures matched.
 * Ordinary edits now skip busy fields without raising a database error. Only the lock check in 18 patch and
 * 12 bulk-patch statements changed. All 417 results, SQL order, parameters and remaining SQL are identical.
 * Two independent captures matched.
 * Transactional edit recovery adds four statements (lock, stage, bounded
 * acknowledgement and delete) to 18 patch and 12 bulk-patch traces. All
 * 417 responses and every existing statement, parameter and position
 * relative to the other original statements matched the previous capture.
 * Two independent captures produced the same bytes.
 * SHA-256: 54d07d19edb28ee2dcee11d96746b4b1b9a086e7dfd8cf4900f841c0df521ad3.
 *
 *   E1  enforcement switch off, in every spelling that is not the exact literal: equal to the capture.
 *   E2  switch on, worlds whose X is not a mirror (an ordinary sheet, an unregistered derived-shape sheet): every result
 *       equals the capture, the saved AI shortcut cases included.
 *
 * Mock query, no database.
 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import express from 'express'
import type { Request } from 'express'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { ResolvedRequestAccess } from '../../src/multitable/access'
import { usePinnedServer } from '../utils/pinned-server'

const rbacState = vi.hoisted(() => ({ admin: {} as Record<string, boolean>, perms: {} as Record<string, string[]> }))
vi.mock('../../src/rbac/service', () => ({
  isAdmin: vi.fn(async (userId: string) => rbacState.admin[userId] === true),
  userHasPermission: vi.fn(async () => false),
  listUserPermissions: vi.fn(async (userId: string) => rbacState.perms[userId] ?? []),
  invalidateUserPerms: vi.fn(),
  getPermCacheStatus: vi.fn(),
}))

/** Every statement of a case, from the route's pool, its transactions and the direct query function, in one list. */
const recorder = vi.hoisted(() => ({
  statements: [] as Array<{ sql: string; params: unknown[] }>,
  answer: (_sql: string, _params: unknown[]): unknown[] => [],
}))
vi.mock('../../src/integration/db/connection-pool', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/integration/db/connection-pool')>()
  const query = async (sql: string, params: unknown[] = []) => {
    const text = sql.replace(/\s+/g, ' ').trim()
    recorder.statements.push({ sql: text, params: JSON.parse(JSON.stringify(params ?? [])) as unknown[] })
    const rows = recorder.answer(text, params ?? [])
    return { rows, rowCount: rows.length }
  }
  const transaction = async (handler: (client: { query: typeof query }) => Promise<unknown>) => handler({ query })
  const delegate = <T extends object>(target: T, override: Record<PropertyKey, unknown>): T => new Proxy(target, {
    get(object, property) {
      if (Object.prototype.hasOwnProperty.call(override, property)) return override[property]
      const value = Reflect.get(object, property, object)
      return typeof value === 'function' ? value.bind(object) : value
    },
  })
  const pool = delegate(actual.poolManager.get(), { query, transaction })
  return { ...actual, poolManager: delegate(actual.poolManager, { get: () => pool }) }
})

const SWITCH = 'ATTENDANCE_SESSION_ORG_ENFORCE_V1'
const CAPTURE_TARGET = process.env.AOI17_CAPTURE_BASELINE
const BASELINE_PATH = join(__dirname, '..', 'fixtures', 'attendance-mirror-fence-off-aoi17.json')
const REGISTRY_TABLE = 'plugin_multitable_object_registry'
const MIRROR_PLUGIN = 'plugin-attendance'

const BASE_ID = 'base_aoi17_identity'
const ORG = 'org-aoi17-identity'
const OWNER_ORG = 'org-aoi17-owner'
/** A well-formed mirror id: derived from the owner's attendance project and the records object, as the host does. */
const MIRROR = 'sheet_' + createHash('sha1').update(`${OWNER_ORG}:attendance:attendance_report_records`).digest('hex').slice(0, 24)
/** A host-derived id (`sheet_` + 24 hex) that no plugin registered. Synthetic. */
const DERIVED = 'sheet_0123456789abcdef0123aaaa'
const PLAIN = 'sht_aoi17_identity_plain'

type Variant = 'mirror' | 'plain' | 'derived'
const SOURCE_OF: Record<Variant, string> = { mirror: MIRROR, plain: PLAIN, derived: DERIVED }
const sheetsOf = (v: Variant) => ({ x: SOURCE_OF[v], m2: `sht_aoi17_m2_${v}`, s: `sht_aoi17_s_${v}`, s2: `sht_aoi17_s2_${v}` })
/** N: a lookup of X's name (its first field) and the link it reads through, no text field; T: a title and a link to N. */
const displaySheetsOf = (v: Variant) => ({ n: `sht_aoi17_n_${v}`, t: `sht_aoi17_t_${v}` })
const N = { lookup: 'fld_aoi17_n_lookup', link: 'fld_aoi17_n_link' } as const
const T = { title: 'fld_aoi17_t_title', link: 'fld_aoi17_t_link' } as const
const REC_N = 'rec_aoi17_n'
const REC_T = 'rec_aoi17_t'
/** The form view of a sheet. */
const formViewOf = (sheetId: string) => `view_aoi17_form_${sheetId.slice(4)}`
/** The value the mirror-side sheet holds, and the marker every value stored on M2 from it carries. */
const SOURCE_VALUE = 'aoi17 source value'
const HOP_MARKER = 'aoi17-m2-stored'
/** The marker of the values S and S2 stored while M2's values were readable. */
const S_MARKER = 'aoi17-s-stored'

const REC = { x: 'rec_aoi17_x', m2: 'rec_aoi17_m2', s: 'rec_aoi17_s', s2: 'rec_aoi17_s2' } as const
const X = { name: 'fld_aoi17_x_name' } as const
const M2 = {
  title: 'fld_aoi17_m2_title', link: 'fld_aoi17_m2_link', lookup: 'fld_aoi17_m2_lookup', rollup: 'fld_aoi17_m2_rollup',
  formula: 'fld_aoi17_m2_formula', rel: 'fld_aoi17_m2_rel', overRollup: 'fld_aoi17_m2_over_rollup',
  selfLink: 'fld_aoi17_m2_self_link', selfLookup: 'fld_aoi17_m2_self_lookup', back: 'fld_aoi17_m2_back', backLookup: 'fld_aoi17_m2_back_lookup',
} as const
const S = {
  title: 'fld_aoi17_s_title', link: 'fld_aoi17_s_link', lookup: 'fld_aoi17_s_lookup', lookupOptOut: 'fld_aoi17_s_lookup_opt_out',
  formula: 'fld_aoi17_s_formula', concatenated: 'fld_aoi17_s_concatenated', filtered: 'fld_aoi17_s_filtered',
  overFiltered: 'fld_aoi17_s_over_filtered', rel: 'fld_aoi17_s_rel', relCriteria: 'fld_aoi17_s_rel_criteria',
  chained: 'fld_aoi17_s_chained', ofLookup: 'fld_aoi17_s_of_lookup', ofOverRollup: 'fld_aoi17_s_of_over_rollup',
} as const
const S2 = { title: 'fld_aoi17_s2_title', link: 'fld_aoi17_s2_link', lookup: 'fld_aoi17_s2_lookup', formula: 'fld_aoi17_s2_formula' } as const

const USERS = {
  admin: { id: 'u_aoi17_admin', admin: true, perms: [] as string[] },
  writer: { id: 'u_aoi17_writer', admin: false, perms: ['multitable:read', 'multitable:write'] },
} as const
type UserKey = keyof typeof USERS

type FieldRow = { id: string; sheet_id: string; name: string; type: string; property: Record<string, unknown>; order: number }
type RecordRow = { id: string; sheet_id: string; data: Record<string, unknown>; version?: number; xmin?: string }
type LinkRow = { field_id: string; record_id: string; foreign_record_id: string }
type World = { fields: FieldRow[]; records: RecordRow[]; links: LinkRow[]; deps: Array<{ sheet_id: string; field_id: string; depends_on_field_id: string }> }

const concat = (...ids: string[]) => ({ expression: `=CONCATENATE(${ids.map((id) => `{${id}}`).join(', ')})` })
const relLookup = (link: string, target: string, criteria: string) => ({ expression: `=RELLOOKUP("${link}", "${target}", "${criteria}", "isNotEmpty", "x")` })

function worldOf(v: Variant): World {
  const sh = sheetsOf(v)
  const rowsOf = (sheetId: string, defs: Array<[string, string, string, Record<string, unknown>]>) =>
    defs.map(([id, name, type, property], order): FieldRow => ({ id, sheet_id: sheetId, name, type, property, order }))
  const fields = [
    ...rowsOf(sh.x, [[X.name, 'Name', 'string', {}]]),
    ...rowsOf(sh.m2, [
      [M2.title, 'Title', 'string', {}],
      [M2.link, 'Link', 'link', { foreignSheetId: sh.x }],
      [M2.lookup, 'Lookup', 'lookup', { linkFieldId: M2.link, targetFieldId: X.name, foreignSheetId: sh.x }],
      [M2.rollup, 'Rollup', 'rollup', { linkFieldId: M2.link, targetFieldId: X.name, foreignSheetId: sh.x, aggregation: 'concatenate' }],
      [M2.formula, 'Formula', 'formula', concat(M2.title, M2.lookup)],
      [M2.rel, 'Relation lookup', 'formula', relLookup(M2.link, X.name, X.name)],
      [M2.overRollup, 'Formula over the rollup', 'formula', concat(M2.title, M2.rollup)],
      [M2.selfLink, 'Self link', 'link', { foreignSheetId: sh.m2 }],
      [M2.selfLookup, 'Lookup of its own formula', 'lookup', { linkFieldId: M2.selfLink, targetFieldId: M2.formula, foreignSheetId: sh.m2 }],
      [M2.back, 'Link back', 'link', { foreignSheetId: sh.s }],
      [M2.backLookup, 'Lookup of S formula', 'lookup', { linkFieldId: M2.back, targetFieldId: S.formula, foreignSheetId: sh.s }],
    ]),
    ...rowsOf(sh.s, [
      [S.title, 'Title', 'string', {}],
      [S.link, 'Link', 'link', { foreignSheetId: sh.m2 }],
      [S.lookup, 'Lookup', 'lookup', { linkFieldId: S.link, targetFieldId: M2.formula, foreignSheetId: sh.m2 }],
      [S.lookupOptOut, 'Lookup opt-out', 'lookup', { linkFieldId: S.link, targetFieldId: M2.formula, foreignSheetId: sh.m2, skipForeignFieldMasking: true }],
      [S.formula, 'Formula', 'formula', concat(S.title, S.lookup)],
      [S.concatenated, 'Rollup of the formula', 'rollup', { linkFieldId: S.link, targetFieldId: M2.formula, foreignSheetId: sh.m2, aggregation: 'concatenate' }],
      [S.filtered, 'Rollup filtered on the formula', 'rollup', {
        linkFieldId: S.link, targetFieldId: M2.title, foreignSheetId: sh.m2, aggregation: 'concatenate',
        filters: [{ fieldId: M2.formula, operator: 'contains', value: HOP_MARKER }],
      }],
      [S.overFiltered, 'Formula over the filtered rollup', 'formula', concat(S.title, S.filtered)],
      [S.rel, 'Relation lookup of the formula', 'formula', relLookup(S.link, M2.formula, M2.formula)],
      [S.relCriteria, 'Relation lookup, criteria on the formula', 'formula', relLookup(S.link, M2.title, M2.formula)],
      [S.chained, 'Formula over the relation lookup', 'formula', concat(S.title, S.rel)],
      [S.ofLookup, 'Lookup of M2 lookup', 'lookup', { linkFieldId: S.link, targetFieldId: M2.lookup, foreignSheetId: sh.m2 }],
      [S.ofOverRollup, 'Lookup of M2 formula over the rollup', 'lookup', { linkFieldId: S.link, targetFieldId: M2.overRollup, foreignSheetId: sh.m2 }],
    ]),
    ...rowsOf(sh.s2, [
      [S2.title, 'Title', 'string', {}],
      [S2.link, 'Link', 'link', { foreignSheetId: sh.s }],
      [S2.lookup, 'Lookup of S formula', 'lookup', { linkFieldId: S2.link, targetFieldId: S.formula, foreignSheetId: sh.s }],
      [S2.formula, 'Formula', 'formula', concat(S2.title, S2.lookup)],
    ]),
  ]
  const records: RecordRow[] = [
    { id: REC.x, sheet_id: sh.x, data: { [X.name]: SOURCE_VALUE } },
    { id: REC.m2, sheet_id: sh.m2, data: {
      [M2.title]: 'm2 title', [M2.link]: [REC.x], [M2.lookup]: `${HOP_MARKER} lookup`, [M2.rollup]: `${HOP_MARKER} rollup`,
      [M2.formula]: `${HOP_MARKER} formula`, [M2.rel]: `${HOP_MARKER} rel`, [M2.overRollup]: `${HOP_MARKER} over rollup`,
      [M2.selfLink]: [REC.m2], [M2.back]: [REC.s],
    } },
    // S's and S2's values were stored while M2's were readable; they carry their own marker.
    { id: REC.s, sheet_id: sh.s, data: {
      [S.title]: 's title', [S.link]: [REC.m2], [S.lookup]: `s stored lookup ${S_MARKER}`, [S.formula]: `s stored formula ${S_MARKER}`,
      [S.overFiltered]: `s stored over filtered ${S_MARKER}`, [S.rel]: `s stored rel ${S_MARKER}`,
      [S.relCriteria]: `s stored rel criteria ${S_MARKER}`, [S.chained]: `s stored chained ${S_MARKER}`,
    } },
    { id: REC.s2, sheet_id: sh.s2, data: { [S2.title]: 's2 title', [S2.link]: [REC.s], [S2.formula]: `s2 stored formula ${S_MARKER}` } },
  ]
  const links: LinkRow[] = [
    { field_id: M2.link, record_id: REC.m2, foreign_record_id: REC.x },
    { field_id: M2.selfLink, record_id: REC.m2, foreign_record_id: REC.m2 },
    { field_id: M2.back, record_id: REC.m2, foreign_record_id: REC.s },
    { field_id: S.link, record_id: REC.s, foreign_record_id: REC.m2 },
    { field_id: S2.link, record_id: REC.s2, foreign_record_id: REC.s },
  ]
  const dep = (sheetId: string, pairs: Array<[string, string]>) => pairs.map(([fieldId, on]) => ({ sheet_id: sheetId, field_id: fieldId, depends_on_field_id: on }))
  const deps = [
    ...dep(sh.m2, [[M2.formula, M2.title], [M2.formula, M2.lookup], [M2.rel, M2.link], [M2.overRollup, M2.title], [M2.overRollup, M2.rollup]]),
    ...dep(sh.s, [[S.formula, S.title], [S.formula, S.lookup], [S.overFiltered, S.title], [S.overFiltered, S.filtered], [S.rel, S.link],
      [S.relCriteria, S.link], [S.chained, S.title], [S.chained, S.rel]]),
    ...dep(sh.s2, [[S2.formula, S2.title], [S2.formula, S2.lookup]]),
  ]
  const dsh = displaySheetsOf(v)
  fields.push(...rowsOf(dsh.n, [
    [N.lookup, 'Lookup', 'lookup', { linkFieldId: N.link, targetFieldId: X.name, foreignSheetId: sh.x }],
    [N.link, 'Link', 'link', { foreignSheetId: sh.x }],
  ]), ...rowsOf(dsh.t, [[T.title, 'Title', 'string', {}], [T.link, 'Link', 'link', { foreignSheetId: dsh.n }]]))
  records.push(
    { id: REC_N, sheet_id: dsh.n, data: { [N.lookup]: `${HOP_MARKER} n lookup`, [N.link]: [REC.x] } },
    { id: REC_T, sheet_id: dsh.t, data: { [T.title]: 't title', [T.link]: [REC_N] } },
  )
  links.push({ field_id: N.link, record_id: REC_N, foreign_record_id: REC.x }, { field_id: T.link, record_id: REC_T, foreign_record_id: REC_N })
  return { fields, records, links, deps }
}

let world: World = worldOf('plain')
const sheetIds = () => new Set(world.fields.map((f) => f.sheet_id))
const recordOut = (r: RecordRow) => ({
  id: r.id, sheet_id: r.sheet_id, version: r.version ?? 1, data: JSON.parse(JSON.stringify(r.data)),
  created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z', created_by: null, modified_by: null,
  locked: false, locked_by: null,
})

/** Statements the world does not know, by text, for diagnosing the fake (never asserted). */
const unknownStatements = new Set<string>()

/** Set by the stored-sink cases while they run: the row whose revision and trash entry the fake answers. */
let storedSinkRow: string | null = null

function storedSinkAnswer(sql: string, params: unknown[]): unknown[] | undefined {
  if (!storedSinkRow) return undefined
  const row = world.records.find((r) => r.id === storedSinkRow)
  if (!row) return undefined
  if (sql.includes(' FROM meta_record_revisions WHERE sheet_id = $1 AND record_id = $2 ')) {
    return params[1] === row.id ? [{
      id: 'rev_aoi17_1', sheet_id: row.sheet_id, record_id: row.id, version: 1, action: 'update', source: 'rest', actor_id: USERS.admin.id,
      changed_field_ids: Object.keys(row.data), patch: JSON.parse(JSON.stringify(row.data)), snapshot: JSON.parse(JSON.stringify(row.data)),
      batch_id: null, created_at: '2026-01-01T00:00:00.000Z',
    }] : []
  }
  if (sql.startsWith('SELECT COUNT(*)::int AS n FROM meta_records_trash WHERE sheet_id = $1')) return [{ n: params[0] === row.sheet_id ? 1 : 0 }]
  if (sql.startsWith('SELECT * FROM meta_records_trash WHERE sheet_id = $1')) {
    return params[0] === row.sheet_id ? [{
      record_id: row.id, sheet_id: row.sheet_id, data: JSON.parse(JSON.stringify(row.data)), version: 1, created_by: USERS.admin.id,
      deleted_by: USERS.admin.id, deleted_at: '2026-01-01T00:00:00.000Z',
    }] : []
  }
  const swapped = /^SELECT ([^;]*) FROM meta_records WHERE sheet_id = \$1 AND id = \$2( FOR UPDATE)?$/.exec(sql)
  if (swapped) return answer('SELECT ' + swapped[1] + ' FROM meta_records WHERE id = $1 AND sheet_id = $2' + (swapped[2] ?? ''), [params[1], params[0], ...params.slice(2)])
  if (sql.startsWith('UPDATE meta_records SET data = data || $1::jsonb') && sql.includes(' WHERE sheet_id = $2 AND id = $3')) {
    return answer(sql.replace(' WHERE sheet_id = $2 AND id = $3', ' WHERE id = $2 AND sheet_id = $3'), [params[0], params[2], params[1], ...params.slice(3)])
  }
  return undefined
}

/** A stored-sink case: the fake answers `recordId`'s revision and trash entry while `run` runs. */
async function withStoredSinkRow<T>(recordId: string, run: () => Promise<T>): Promise<T> {
  storedSinkRow = recordId
  try {
    return await run()
  } finally {
    storedSinkRow = null
  }
}

/** A case run with `values` set in the environment, restored after. */
async function withEnv<T>(values: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]))
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await run()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

/** The config revision that created M2's formula (the un-create cases). */
const UNCREATE_REVISION = 'cfgrev_aoi17_m2_formula_create'
/** A lookup of M2's formula on S, deleted, and the config revision of its delete (the undelete cases). */
const UNDELETED_LOOKUP = 'fld_aoi17_s_undeleted_lookup'
const UNDELETE_REVISION = 'cfgrev_aoi17_s_lookup_delete'
/** A formula of M2 over its lookup of X, dropped, and a lookup of it on S, deleted before; the config revisions of both
 *  deletes (the undelete-after-drop cases). */
const GONE_FORMULA = 'fld_aoi17_m2_gone_formula'
const GONE_FORMULA_REVISION = 'cfgrev_aoi17_m2_gone_formula_delete'
const UNDELETED_GONE_LOOKUP = 'fld_aoi17_s_undeleted_gone_lookup'
const UNDELETE_GONE_REVISION = 'cfgrev_aoi17_s_gone_lookup_delete'
const fieldOut = (f: FieldRow) => ({ id: f.id, sheet_id: f.sheet_id, name: f.name, type: f.type, property: JSON.parse(JSON.stringify(f.property)), order: f.order })
/** `fieldEditAnswer`, with the field history of S and M2 holding the deletes of GONE_FORMULA and of S's lookup of it. */
function goneFieldEditAnswer(sql: string, params: unknown[]): unknown[] | undefined {
  const link = world.fields.find((f) => f.id === S.link)
  const m2Title = world.fields.find((f) => f.id === M2.title)
  if (!link || !m2Title) return fieldEditAnswer(sql, params)
  const lookup = {
    name: 'Deleted lookup of a dropped M2 formula', type: 'lookup', order: 61,
    property: { linkFieldId: S.link, targetFieldId: GONE_FORMULA, foreignSheetId: m2Title.sheet_id, skipForeignFieldMasking: true },
  }
  if (sql.startsWith('SELECT id, entity_id, action, before FROM meta_config_revisions WHERE sheet_id = $1 AND entity_type = ')) {
    if (params[0] === link.sheet_id) return [{ id: UNDELETE_GONE_REVISION, entity_id: UNDELETED_GONE_LOOKUP, action: 'delete', before: lookup }]
    if (params[0] === m2Title.sheet_id) {
      return [{ id: GONE_FORMULA_REVISION, entity_id: GONE_FORMULA, action: 'delete', before: { name: 'Dropped formula', type: 'formula', property: concat(M2.title, M2.lookup), order: 40 } }]
    }
    return []
  }
  if (sql === 'SELECT id, sheet_id, entity_type, entity_id, action, before, after, changed_keys FROM meta_config_revisions WHERE id = $1 AND sheet_id = $2' && params[0] === UNDELETE_GONE_REVISION) {
    return params[1] === link.sheet_id
      ? [{ id: UNDELETE_GONE_REVISION, sheet_id: link.sheet_id, entity_type: 'field', entity_id: UNDELETED_GONE_LOOKUP, action: 'delete', before: lookup, after: null, changed_keys: [] }]
      : []
  }
  return fieldEditAnswer(sql, params)
}
/** The field edit routes' reads and writes of `meta_fields`, over the world. */
function fieldEditAnswer(sql: string, params: unknown[]): unknown[] | undefined {
  const p0 = params[0]
  if (/^SELECT id, sheet_id, name, type, property, "order" FROM meta_fields WHERE id = \$1( FOR UPDATE| FOR NO KEY UPDATE)?$/.test(sql)) return world.fields.filter((f) => f.id === p0).map(fieldOut)
  if (sql === 'SELECT id, sheet_id FROM meta_fields WHERE id = $1') return world.fields.filter((f) => f.id === p0).map((f) => ({ id: f.id, sheet_id: f.sheet_id }))
  if (sql === 'SELECT id, sheet_id, "order" FROM meta_fields WHERE id = $1') return world.fields.filter((f) => f.id === p0).map((f) => ({ id: f.id, sheet_id: f.sheet_id, order: f.order }))
  if (sql === 'SELECT id FROM meta_fields WHERE sheet_id = $1 AND "order" > $2') return world.fields.filter((f) => f.sheet_id === p0 && f.order > Number(params[1])).map((f) => ({ id: f.id }))
  if (sql === 'SELECT 1 FROM meta_records WHERE sheet_id = $1 AND data->>$2 IS NOT NULL LIMIT 1') {
    return world.records.some((r) => r.sheet_id === p0 && r.data[String(params[1])] != null) ? [{ '?column?': 1 }] : []
  }
  if (sql === 'SELECT id, name, type, property, "order" FROM meta_fields WHERE id = $1') return world.fields.filter((f) => f.id === p0).map(fieldOut)
  if (sql === 'SELECT id, type, property FROM meta_fields WHERE sheet_id = $1 AND id = $2') {
    return world.fields.filter((f) => f.sheet_id === p0 && f.id === params[1]).map((f) => ({ id: f.id, type: f.type, property: JSON.parse(JSON.stringify(f.property)) }))
  }
  if (sql === 'SELECT id FROM meta_fields WHERE sheet_id = $1 AND id = $2') return world.fields.filter((f) => f.sheet_id === p0 && f.id === params[1]).map((f) => ({ id: f.id }))
  if (sql.startsWith('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING')) {
    const row: FieldRow = { id: String(p0), sheet_id: String(params[1]), name: String(params[2]), type: String(params[3]), property: JSON.parse(String(params[4])) as Record<string, unknown>, order: Number(params[5]) }
    world.fields.push(row)
    return [fieldOut(row)]
  }
  if (sql === 'UPDATE meta_fields SET name = $2, type = $3, property = $4::jsonb, "order" = $5, updated_at = now() WHERE id = $1 RETURNING id, name, type, property, "order"') {
    const row = world.fields.find((f) => f.id === p0)
    if (!row) return []
    Object.assign(row, { name: String(params[1]), type: String(params[2]), property: JSON.parse(String(params[3])) as Record<string, unknown>, order: Number(params[4]) })
    return [fieldOut(row)]
  }
  // The sheet's field history (the enforced undelete check reads it): S's lookup of M2's formula, deleted.
  if (sql.startsWith('SELECT id, entity_id, action, before FROM meta_config_revisions WHERE sheet_id = $1 AND entity_type = ')) {
    const link = world.fields.find((f) => f.id === S.link)
    const formula = world.fields.find((f) => f.id === M2.formula)
    return link && formula && p0 === link.sheet_id ? [{
      id: UNDELETE_REVISION, entity_id: UNDELETED_LOOKUP, action: 'delete',
      before: { name: 'Deleted lookup of M2 formula', type: 'lookup', property: { linkFieldId: S.link, targetFieldId: M2.formula, foreignSheetId: formula.sheet_id, skipForeignFieldMasking: true }, order: 60 },
    }] : []
  }
  if (sql === 'SELECT id, sheet_id, entity_type, entity_id, action, before, after, changed_keys FROM meta_config_revisions WHERE id = $1 AND sheet_id = $2' && p0 === UNDELETE_REVISION) {
    const link = world.fields.find((f) => f.id === S.link)
    const formula = world.fields.find((f) => f.id === M2.formula)
    return link && formula && params[1] === link.sheet_id ? [{
      id: UNDELETE_REVISION, sheet_id: link.sheet_id, entity_type: 'field', entity_id: UNDELETED_LOOKUP, action: 'delete',
      before: { name: 'Deleted lookup of M2 formula', type: 'lookup', property: { linkFieldId: S.link, targetFieldId: M2.formula, foreignSheetId: formula.sheet_id, skipForeignFieldMasking: true }, order: 60 },
      after: null, changed_keys: [],
    }] : []
  }
  if (sql === 'SELECT id, sheet_id, entity_type, entity_id, action, before, after, changed_keys FROM meta_config_revisions WHERE id = $1 AND sheet_id = $2') {
    const formula = world.fields.find((f) => f.id === M2.formula)
    return p0 === UNCREATE_REVISION && formula && params[1] === formula.sheet_id ? [{
      id: UNCREATE_REVISION, sheet_id: formula.sheet_id, entity_type: 'field', entity_id: M2.formula, action: 'create', before: null,
      after: { name: formula.name, type: formula.type, property: JSON.parse(JSON.stringify(formula.property)), order: formula.order }, changed_keys: [],
    }] : []
  }
  return undefined
}

/** The grid view of a sheet. */
const gridViewOf = (sheetId: string) => `view_aoi17_grid_${sheetId.slice(4)}`
function gridViewAnswer(sql: string, params: unknown[]): unknown[] | undefined {
  const sheetId = [...sheetIds()].find((id) => gridViewOf(id) === params[0])
  if (sql === 'SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE id = $1') {
    return sheetId ? [{ id: params[0], sheet_id: sheetId, name: 'Grid', type: 'grid', filter_info: {}, sort_info: {}, group_info: {}, hidden_field_ids: [], config: {} }] : undefined
  }
  return undefined
}

/** N, the base's people sheet (its first field a lookup of X, no text field). */
function peopleAnswer(variant: Variant): (sql: string, params: unknown[]) => unknown[] | undefined {
  const people = displaySheetsOf(variant).n
  return (sql, params) => {
    if (sql === "SELECT id, base_id, name, description, (to_jsonb(s) ->> 'system_kind') AS system_kind FROM meta_sheets s WHERE base_id = $1 AND deleted_at IS NULL ORDER BY created_at ASC") {
      return params[0] === BASE_ID ? [...sheetIds()].sort().map((id) => ({ id, base_id: BASE_ID, name: `synthetic ${id.slice(-12)}`, description: null, system_kind: id === people ? 'people_directory' : null })) : []
    }
    if (sql === "SELECT description, (to_jsonb(s) ->> 'system_kind') AS system_kind FROM meta_sheets s WHERE id = $1") {
      return sheetIds().has(String(params[0])) ? [{ description: null, system_kind: params[0] === people ? 'people_directory' : null }] : []
    }
    return undefined
  }
}
/** The sheets of the base, for the base history. */
function baseSheetsAnswer(sql: string, params: unknown[]): unknown[] | undefined {
  if (sql === 'SELECT id FROM meta_sheets WHERE base_id = $1 AND deleted_at IS NULL') return params[0] === BASE_ID ? [...sheetIds()].sort().map((id) => ({ id })) : []
  if (sql === 'SELECT id FROM meta_sheets WHERE id = ANY($1::text[]) AND base_id = $2') return params[1] === BASE_ID ? ((params[0] as string[]) ?? []).filter((id) => sheetIds().has(id)).map((id) => ({ id })) : []
  // The base history's revisions: one update of S's row, its snapshot the row as stored.
  if (sql.startsWith('SELECT id, sheet_id, record_id, version, action, source, actor_id, CASE WHEN action') && sql.includes(' FROM meta_record_revisions')) {
    const row = world.records.find((r) => r.id === REC.s)
    return row && JSON.stringify(params).includes(row.sheet_id) ? [{
      id: 'rev_aoi17_base_1', sheet_id: row.sheet_id, record_id: row.id, version: 1, action: 'update', source: 'rest', actor_id: USERS.admin.id,
      changed_field_ids: Object.keys(row.data).sort(), batch_id: 'batch_aoi17_base_1', created_at: '2026-01-01T00:00:00.000Z',
      snapshot: JSON.parse(JSON.stringify(row.data)), patch: JSON.parse(JSON.stringify(row.data)),
    }] : []
  }
  return undefined
}

/** The saved AI summary of S's lookup of M2's formula (a field the shortcut cases add to S). */
const AI_SUMMARY = 'fld_aoi17_s_summary'
/** The prompts the provider got, in order. */
const aiPrompts: string[] = []
/** The provider of the AI cases: answers each prompt with itself (no network). */
const fakeAiFetch = (async (_url: unknown, init?: { body?: unknown }) => {
  let content = ''
  try {
    content = String((JSON.parse(String(init?.body ?? '')) as { messages?: Array<{ content?: unknown }> })?.messages?.[0]?.content ?? '')
  } catch {
    content = ''
  }
  aiPrompts.push(content)
  return new Response(JSON.stringify({
    id: 'aoi17', object: 'chat.completion', model: 'aoi17-local',
    choices: [{ index: 0, message: { role: 'assistant', content: `echo ${content}` }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}) as unknown as typeof fetch
const AI_ENV: Record<string, string | undefined> = {
  MULTITABLE_AI_ENABLED: '1', MULTITABLE_AI_PROVIDER: 'local-openai-compat', MULTITABLE_AI_BASE_URL: 'http://127.0.0.1:9',
  MULTITABLE_AI_MODEL: 'aoi17-local', MULTITABLE_AI_CONFIRM_LIVE_REQUESTS: '1', MULTITABLE_AI_API_KEY: 'aoi17-local-key',
  MULTITABLE_AI_ROUTING_POLICY: undefined, MULTITABLE_AI_BULK_MAX_ROWS: undefined,
}
/** An AI shortcut case: S gets the saved summary, the provider is the fake one; the result carries the prompts sent. */
async function withAiShortcut(sheetId: string, run: () => Promise<unknown>): Promise<unknown> {
  world.fields.push({ id: AI_SUMMARY, sheet_id: sheetId, name: 'Summary', type: 'longText', property: { aiShortcut: { kind: 'summarize', sourceFieldIds: [S.lookup] } }, order: 50 })
  const start = aiPrompts.length
  const reply = await withEnv(AI_ENV, run)
  // The usage ledger's settle carries the call's wall-clock duration: recorded as a placeholder.
  for (const statement of recorder.statements) {
    if (statement.sql.startsWith('UPDATE multitable_ai_usage_ledger SET prompt_tokens = $2') && statement.params.length > 7) statement.params[7] = '<duration>'
  }
  return { reply, prompts: aiPrompts.slice(start) }
}

/** Set by a round-5 case while it runs: answers the statements of its route that the world above does not (field edits,
 *  config revisions, AI usage), so the other cases see the same answers as before. */
let extraAnswer: ((sql: string, params: unknown[]) => unknown[] | undefined) | null = null

/** A case that runs with `extra` answering first. */
async function withExtraAnswers<T>(extra: (sql: string, params: unknown[]) => unknown[] | undefined, run: () => Promise<T>): Promise<T> {
  extraAnswer = extra
  try {
    return await run()
  } finally {
    extraAnswer = null
  }
}

function answer(sql: string, params: unknown[]): unknown[] {
  const extraRows = extraAnswer?.(sql, params)
  if (extraRows) return extraRows
  const sinkRows = storedSinkAnswer(sql, params)
  if (sinkRows) return sinkRows
  const p0 = params[0]
  if (sql.includes(REGISTRY_TABLE)) {
    const asked = (params[0] as string[] | undefined) ?? []
    return Array.isArray(asked) && asked.includes(MIRROR) && params[1] === MIRROR_PLUGIN
      ? [{ sheet_id: MIRROR, project_id: `${OWNER_ORG}:attendance`, object_id: 'attendance_report_records' }]
      : []
  }
  const sheetKnown = typeof p0 === 'string' && sheetIds().has(p0)
  if (sql === 'SELECT deleted_at FROM meta_sheets WHERE id = $1') return sheetKnown ? [{ deleted_at: null }] : []
  if (sql === 'SELECT id, base_id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') return sheetKnown ? [{ id: p0, base_id: BASE_ID }] : []
  if (sql === 'SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') {
    return sheetKnown ? [{ id: p0, base_id: BASE_ID, name: `synthetic ${String(p0).slice(-12)}`, description: null }] : []
  }
  if (sql === 'SELECT id, name FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') return sheetKnown ? [{ id: p0, name: `synthetic ${String(p0).slice(-12)}` }] : []
  if (sql === 'SELECT owner_id FROM meta_bases WHERE id = $1 AND deleted_at IS NULL') return p0 === BASE_ID ? [{ owner_id: null }] : []
  if (sql === 'SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC') {
    return world.fields.filter((f) => f.sheet_id === p0)
      .map((f) => ({ id: f.id, name: f.name, type: f.type, property: JSON.parse(JSON.stringify(f.property)), order: f.order }))
  }
  // Round 2: the record summaries' field list, a field by id (the link picker), a form view.
  if (sql === 'SELECT id, name, type FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC') {
    return world.fields.filter((f) => f.sheet_id === p0).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
      .map((f) => ({ id: f.id, name: f.name, type: f.type }))
  }
  if (sql === 'SELECT id, sheet_id, name, type, property FROM meta_fields WHERE id = $1') {
    return world.fields.filter((f) => f.id === p0).map((f) => ({ id: f.id, sheet_id: f.sheet_id, name: f.name, type: f.type, property: JSON.parse(JSON.stringify(f.property)) }))
  }
  if (sql === 'SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE id = $1') {
    const sheetId = [...sheetIds()].find((id) => formViewOf(id) === p0)
    return sheetId ? [{ id: p0, sheet_id: sheetId, name: 'Form', type: 'form', filter_info: {}, sort_info: {}, group_info: {}, hidden_field_ids: [], config: {} }] : []
  }
  if (sql.startsWith('SELECT field_id, depends_on_field_id FROM formula_dependencies')) {
    return world.deps.filter((d) => d.sheet_id === p0).map(({ field_id, depends_on_field_id }) => ({ field_id, depends_on_field_id }))
  }
  if (sql.startsWith('SELECT field_id, record_id, foreign_record_id FROM meta_links WHERE field_id = ANY($1::text[]) AND record_id = ANY($2::text[])')) {
    const fieldIds = (params[0] as string[]) ?? []
    const recordIds = (params[1] as string[]) ?? []
    return world.links.filter((l) => fieldIds.includes(l.field_id) && recordIds.includes(l.record_id)).map((l) => ({ ...l }))
  }
  // Record the complete transactional handoff, including the authentic
  // call order and parameters. Only the returned tickets are synthetic.
  if (sql.startsWith('SELECT e.id FROM unnest($1::text[])') && sql.includes('FROM meta_links')) {
    return (params[0] as string[]).filter(id => world.links.some(l => {
      const target = world.records.find(r => r.id === l.record_id)
      return l.foreign_record_id === id && target && world.fields.some(f => f.sheet_id === target.sheet_id && f.type === 'formula')
    })).map(id => ({ id }))
  }
  if (sql.startsWith("SELECT set_config('lock_timeout', '250ms', true)")) return []
  if (sql.startsWith('INSERT INTO meta_patch_formula_edits ')) {
    const edits = JSON.parse(String(params[0])) as Array<{ id: string }>
    return edits.filter(e => world.records.some(r => r.id === e.id && r.sheet_id === params[2])).map((_, i) => ({
      ticket: '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
    }))
  }
  if (sql === "SET LOCAL lock_timeout = '250ms'") return []
  if (sql === 'DELETE FROM meta_patch_formula_edits WHERE ticket = ANY($1::uuid[])') return []
  if (sql === 'SELECT record_id FROM meta_links WHERE foreign_record_id = ANY($1::text[])') {
    const ids = (params[0] as string[]) ?? []
    return world.links.filter((l) => ids.includes(l.foreign_record_id)).map((l) => ({ record_id: l.record_id }))
  }
  const project = (r: RecordRow) => sql.includes('xmin::text AS xmin')
    ? { ...recordOut(r), xmin: r.xmin ?? '100' }
    : recordOut(r)
  if (/^SELECT [^;]* FROM meta_records WHERE sheet_id = \$1 AND id = ANY\(\$2::text\[\]\)$/.test(sql)) {
    const ids = (params[1] as string[]) ?? []
    return world.records.filter((r) => r.sheet_id === p0 && ids.includes(r.id)).map(project)
  }
  if (/^SELECT [^;]* FROM meta_records WHERE id = ANY\(\$1::text\[\]\)$/.test(sql)) {
    const ids = (params[0] as string[]) ?? []
    return world.records.filter((r) => ids.includes(r.id)).map(project)
  }
  if (sql === 'SELECT id, data FROM meta_records WHERE sheet_id = $1') return world.records.filter((r) => r.sheet_id === p0).map(recordOut)
  if (sql === 'SELECT id, sheet_id FROM meta_records WHERE id = $1 AND sheet_id = $2') {
    return world.records.filter((r) => r.id === p0 && r.sheet_id === params[1]).map((r) => ({ id: r.id, sheet_id: r.sheet_id }))
  }
  // The record write: its row under lock, the merge of the patch into it, and the echo's read-back.
  if (sql.startsWith('WITH expected AS MATERIALIZED') && sql.includes('UPDATE meta_records SET data = data || $1::jsonb')) {
    const row = world.records.find(r => r.id === params[1] && r.sheet_id === params[2])
    if (!row) return []
    if (params[4] !== (row.version ?? 1) || params[5] !== (row.xmin ?? '100')) {
      return [{ current_input: false, xmin: null }]
    }
    row.data = { ...row.data, ...JSON.parse(String(p0)) }
    row.xmin = String(Number(row.xmin ?? '100') + 1)
    return [{ current_input: true, xmin: row.xmin }]
  }
  if (/^SELECT [^;]* FROM meta_records WHERE id = \$1 AND sheet_id = \$2( FOR UPDATE)?$/.test(sql) && !sql.startsWith('SELECT data ') && !sql.startsWith('SELECT id, sheet_id ')) {
    return world.records.filter((r) => r.id === p0 && r.sheet_id === params[1]).map(recordOut)
  }
  if (sql.startsWith('UPDATE meta_records SET data = data || $1::jsonb, updated_at = now()') && sql.includes(' WHERE id = $2 AND sheet_id = $3')) {
    const row = world.records.find((r) => r.id === params[1] && r.sheet_id === params[2])
    if (row) {
      row.data = { ...row.data, ...(JSON.parse(String(p0)) as Record<string, unknown>) }
      if (sql.includes('version = version + 1')) row.version = (row.version ?? 1) + 1
      row.xmin = String(Number(row.xmin ?? '100') + 1)
    }
    if (row && sql.endsWith(' RETURNING version, data')) return [{ version: 2, data: JSON.parse(JSON.stringify(row.data)) }]
    return row && sql.endsWith(' RETURNING version, yjs_incarnation') ? [{ version: 2, yjs_incarnation: 0 }] : []
  }
  if (sql === 'SELECT data FROM meta_records WHERE id = $1 AND sheet_id = $2') {
    return world.records.filter((r) => r.id === p0 && r.sheet_id === params[1]).map((r) => ({ data: JSON.parse(JSON.stringify(r.data)) }))
  }
  if (/FROM meta_records/.test(sql) && /^SELECT COUNT\(\*\)/i.test(sql)) {
    const n = world.records.filter((r) => r.sheet_id === p0).length
    return [{ count: String(n), total: n, n }]
  }
  if (/^SELECT [^;]* FROM meta_records WHERE sheet_id = \$1( ORDER BY .*)?( LIMIT .*)?$/.test(sql)) {
    return world.records.filter((r) => r.sheet_id === p0).map(recordOut)
  }
  unknownStatements.add(sql)
  // Everything else answers "no row": no grant, no mask, no rule, no lock holder, no tombstone.
  return []
}

/** Stable placeholders for random ids, tokens and timestamps, numbered in order of appearance. */
function stabilize(value: unknown): unknown {
  const seen = new Map<string, string>()
  const replace = (text: string) => text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, (m) => {
      if (!seen.has(m)) seen.set(m, `<uuid#${seen.size + 1}>`)
      return seen.get(m)!
    })
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '<token>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, '<ts>')
  return JSON.parse(replace(JSON.stringify(value ?? null)))
}

/** Canonical JSON: object keys sorted, so the comparison is about content and key presence, not insertion order. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) out[key] = canonical((value as Record<string, unknown>)[key])
    return out
  }
  return value
}

type Session = { user: UserKey; org: string | undefined }
const SESSIONS: Record<string, Session> = {
  'admin:no-org': { user: 'admin', org: undefined },
  'admin:org': { user: 'admin', org: ORG },
  'writer:org': { user: 'writer', org: ORG },
  'writer:owner': { user: 'writer', org: OWNER_ORG },
}
const HEAVY_SESSIONS = ['admin:no-org', 'writer:org'] as const
const accessOf = (session: Session): ResolvedRequestAccess => ({
  userId: USERS[session.user].id, permissions: [...USERS[session.user].perms], isAdminRole: USERS[session.user].admin,
  ...(session.org !== undefined ? { authenticatedTenantId: session.org } : {}),
})
const sessionReq = (session: Session) => ({
  user: { id: USERS[session.user].id, roles: USERS[session.user].admin ? ['admin'] : [], perms: [...USERS[session.user].perms] },
  ...(session.org !== undefined ? { authenticatedTenantId: session.org } : {}),
  headers: {}, query: {}, body: {}, params: {}, get: () => undefined,
}) as unknown as Request

const pinned = usePinnedServer()
let univerMeta: typeof import('../../src/routes/univer-meta')
let dashboard: typeof import('../../src/routes/dashboard')
let sample: typeof import('../../src/routes/automation-test-run-sample')
let loaders: typeof import('../../src/multitable/loaders')
let accessModule: typeof import('../../src/multitable/access')
let aiRoutes: typeof import('../../src/routes/multitable-ai')

function appFor(session: Session, ai = false) {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    const user = USERS[session.user]
    const r = req as unknown as { user: unknown; authenticatedTenantId?: string }
    r.user = { id: user.id, roles: user.admin ? ['admin'] : [], perms: [...user.perms] }
    if (session.org !== undefined) r.authenticatedTenantId = session.org
    next()
  })
  app.use('/api/multitable', dashboard.dashboardRouter())
  app.use('/api/multitable', univerMeta.univerMetaRouter())
  if (ai) app.use('/api/multitable', aiRoutes.createMultitableAiRoutes({ fetchFn: fakeAiFetch }))
  return app
}

async function http(session: Session, method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: unknown, opts: { ai?: boolean } = {}) {
  pinned.setApp(appFor(session, opts.ai === true))
  const agent = request(pinned.url())
  const call = method === 'get' ? agent.get(path) : method === 'patch' ? agent.patch(path) : method === 'delete' ? agent.delete(path) : agent.post(path)
  const res = body === undefined ? await call : await call.send(body as object)
  return { status: res.status, contentType: String(res.headers['content-type'] ?? ''), body: res.text }
}

/** The recording query function the direct cases use (the same list as the pool). */
async function recordingQuery(sql: string, params: unknown[] = []) {
  const text = sql.replace(/\s+/g, ' ').trim()
  recorder.statements.push({ sql: text, params: JSON.parse(JSON.stringify(params ?? [])) as unknown[] })
  const rows = recorder.answer(text, params ?? [])
  return { rows, rowCount: rows.length }
}
/** The sheet's fields as the loader reads them, without recording. */
const fieldsOf = (sheetId: string) => loaders.loadFieldsForSheet(async (sql: string, params?: unknown[]) => {
  const rows = answer(sql.replace(/\s+/g, ' ').trim(), params ?? [])
  return { rows, rowCount: rows.length }
}, sheetId)

type Case = { key: string; variant: Variant; run: () => Promise<unknown> }
type Observation = { result: unknown; statements: Array<{ sql: string; params: unknown[] }> }

type Target = 'm2' | 's' | 's2'
const REC_OF: Record<Target, string> = { m2: REC.m2, s: REC.s, s2: REC.s2 }
const TITLE_OF: Record<Target, string> = { m2: M2.title, s: S.title, s2: S2.title }

function buildCases(): Case[] {
  const cases: Case[] = []
  for (const variant of ['mirror', 'plain', 'derived'] as const) {
    const sh = sheetsOf(variant)
    for (const target of ['m2', 's', 's2'] as const) {
      const sheetId = sh[target]
      const recordId = REC_OF[target]
      const stored = () => new Map([[recordId, JSON.parse(JSON.stringify(world.records.find((r) => r.id === recordId)!.data)) as Record<string, unknown>]])
      cases.push({
        key: `recompute-actor:${target}:${variant}`, variant,
        run: async () => univerMeta.recalculateFormulaFieldsForActor(USERS.writer.id, recordingQuery as never, sheetId,
          (await fieldsOf(sheetId)) as never, [recordId], [TITLE_OF[target]], stored()),
      })
      for (const [tag, session] of Object.entries(SESSIONS)) {
        const access = accessOf(session)
        cases.push({
          key: `recompute-access:${target}:${tag}:${variant}`, variant,
          run: async () => univerMeta.createRecoveryComputedHelpers(access).recalculateFormulaFields(
            recordingQuery as never, sheetId, (await fieldsOf(sheetId)) as never, [recordId], [TITLE_OF[target]], stored()),
        })
        cases.push({
          key: `full-read:${target}:${tag}:${variant}`, variant,
          run: async () => univerMeta.hasFullTableReadAccess(sessionReq(session), recordingQuery as never, sheetId, access,
            accessModule.deriveCapabilities(access.permissions, access.isAdminRole)),
        })
        cases.push({
          key: `withheld:${target}:${tag}:${variant}`, variant,
          run: async () => [...await univerMeta.resolveAttendanceMirrorWithheldFieldIds(recordingQuery, sheetId, await fieldsOf(sheetId), session.org)].sort(),
        })
      }
      // The heavier cases: two sessions (an administrator without a claim, a writer of another organization).
      for (const tag of HEAVY_SESSIONS) {
        const session = SESSIONS[tag]
        const access = accessOf(session)
        cases.push({
          key: `copy-recompute:${target}:${tag}:${variant}`, variant,
          run: async () => univerMeta.recalculateAllFormulaFieldsForActor(USERS[session.user].id, recordingQuery as never, sheetId,
            (await fieldsOf(sheetId)) as never, [recordId], { hydrateLookupRollupFor: access }),
        })
        cases.push({
          key: `sample:${target}:${tag}:${variant}`, variant,
          run: () => sample.loadReadableAutomationSampleRecord(sessionReq(session), recordingQuery as never, sheetId, recordId),
        })
        cases.push({
          key: `view:${target}:${tag}:${variant}`, variant,
          run: () => http(session, 'get', `/api/multitable/view?sheetId=${sheetId}`),
        })
        cases.push({
          key: `patch:${target}:${tag}:${variant}`, variant,
          run: () => http(session, 'patch', `/api/multitable/records/${recordId}`, { sheetId, data: { [TITLE_OF[target]]: `${target} retitled` } }),
        })
        const chartFields = target === 's' ? [S.lookup, S.formula] : target === 's2' ? [S2.lookup, S2.formula] : [M2.selfLookup, M2.backLookup]
        for (const fieldId of chartFields) {
          cases.push({
            key: `chart:${target}:${fieldId}:${tag}:${variant}`, variant,
            run: () => http(session, 'post', `/api/multitable/sheets/${sheetId}/charts/preview-data`,
              { type: 'bar', dataSource: { groupByFieldId: fieldId, aggregation: { function: 'count' } } }),
          })
        }
      }
    }
  }
  // AOI-17 round 2 (appended so the cases above keep their order): the form edit reply, and the projections that show a
  // stored value as a display.
  for (const variant of ['mirror', 'plain', 'derived'] as const) {
    const sh = sheetsOf(variant)
    const dsh = displaySheetsOf(variant)
    for (const tag of HEAVY_SESSIONS) {
      const session = SESSIONS[tag]
      for (const target of ['m2', 's'] as const) {
        cases.push({
          key: `form-edit:${target}:${tag}:${variant}`, variant,
          run: () => http(session, 'post', `/api/multitable/views/${formViewOf(sh[target])}/submit`,
            { recordId: REC_OF[target], data: { [TITLE_OF[target]]: `${target} form edit` } }),
        })
      }
      cases.push({
        key: `display-view:t:${tag}:${variant}`, variant,
        run: () => http(session, 'get', `/api/multitable/view?sheetId=${dsh.t}&includeLinkSummaries=true`),
      })
      cases.push({
        key: `display-options:t:${tag}:${variant}`, variant,
        run: () => http(session, 'get', `/api/multitable/fields/${T.link}/link-options`),
      })
      cases.push({
        key: `display-summary:n:${tag}:${variant}`, variant,
        run: () => http(session, 'get', `/api/multitable/records-summary?sheetId=${dsh.n}`),
      })
      cases.push({
        key: `display-explicit:m2:${tag}:${variant}`, variant,
        run: () => http(session, 'get', `/api/multitable/records-summary?sheetId=${sh.m2}&displayFieldId=${M2.lookup}`),
      })
    }
  }
  // AOI-17 round 3 (appended): the sinks that project stored values without hydrating lookups and rollups, and the bulk
  // write's reply.
  for (const variant of ['mirror', 'plain', 'derived'] as const) {
    const sh = sheetsOf(variant)
    for (const target of ['m2', 's'] as const) {
      const sheetId = sh[target]
      const recordId = REC_OF[target]
      for (const [tag, session] of Object.entries(SESSIONS)) {
        const access = accessOf(session)
        cases.push({
          key: `readable-for-access:${target}:${tag}:${variant}`, variant,
          run: async () => [...await univerMeta.loadReadableRecordFieldIdsForAccess(recordingQuery as never, sheetId, access,
            accessModule.deriveCapabilities(access.permissions, access.isAdminRole))].sort(),
        })
      }
      for (const tag of HEAVY_SESSIONS) {
        const session = SESSIONS[tag]
        cases.push({
          key: `bulk-patch:${target}:${tag}:${variant}`, variant,
          run: () => withStoredSinkRow(recordId, () => http(session, 'post', '/api/multitable/patch',
            { sheetId, changes: [{ recordId, fieldId: TITLE_OF[target], value: `${target} bulk edit` }] })),
        })
        cases.push({
          key: `history:${target}:${tag}:${variant}`, variant,
          run: () => withStoredSinkRow(recordId, () => http(session, 'get', `/api/multitable/sheets/${sheetId}/records/${recordId}/history`)),
        })
        cases.push({
          key: `records-list:${target}:${tag}:${variant}`, variant,
          run: () => http(session, 'get', `/api/multitable/records?sheetId=${sheetId}`),
        })
        cases.push({
          key: `form-context:${target}:${tag}:${variant}`, variant,
          run: () => http(session, 'get', `/api/multitable/form-context?sheetId=${sheetId}&viewId=${formViewOf(sheetId)}&recordId=${recordId}`),
        })
        cases.push({
          key: `trash:${target}:${tag}:${variant}`, variant,
          run: () => withStoredSinkRow(recordId, () => http(session, 'get', `/api/multitable/sheets/${sheetId}/trash`)),
        })
      }
    }
  }
  // AOI-17 round 5 (appended): a field drop and un-create on M2 in the hop world, creates and re-points of a reader on S,
  // the searches over stored values (view footer, people, base history), and a saved AI shortcut over a field that is now a
  // lookup (preview, run, bulk preview; the provider answers each prompt with itself).
  for (const variant of ['mirror', 'plain', 'derived'] as const) {
    const sh = sheetsOf(variant)
    for (const tag of HEAVY_SESSIONS) {
      const session = SESSIONS[tag]
      cases.push({
        key: `field-drop:m2:${tag}:${variant}`, variant,
        run: () => withExtraAnswers(fieldEditAnswer, () => http(session, 'delete', `/api/multitable/fields/${M2.formula}`)),
      })
      cases.push({
        key: `field-uncreate:m2:${tag}:${variant}`, variant,
        run: () => withEnv({ MULTITABLE_ENABLE_CONFIG_UNCREATE: 'true' }, () => withExtraAnswers(fieldEditAnswer, async () => {
          const preview = await http(session, 'post', `/api/multitable/sheets/${sh.m2}/config-restore-preview`, { revisionId: UNCREATE_REVISION })
          const token = (JSON.parse(preview.body) as { data?: { previewToken?: unknown } })?.data?.previewToken
          const execute = await http(session, 'post', `/api/multitable/sheets/${sh.m2}/config-restore-execute`, { revisionId: UNCREATE_REVISION, previewToken: token, confirm: 'uncreate' })
          return { preview: { status: preview.status, tokened: typeof token === 'string' }, execute }
        })),
      })
      cases.push({
        key: `field-undelete:s:${tag}:${variant}`, variant,
        run: () => withEnv({ MULTITABLE_ENABLE_CONFIG_UNDELETE: 'true' }, () => withExtraAnswers(fieldEditAnswer, async () => {
          const preview = await http(session, 'post', `/api/multitable/sheets/${sh.s}/config-restore-preview`, { revisionId: UNDELETE_REVISION })
          const token = (JSON.parse(preview.body) as { data?: { previewToken?: unknown } })?.data?.previewToken
          const execute = await http(session, 'post', `/api/multitable/sheets/${sh.s}/config-restore-execute`, { revisionId: UNDELETE_REVISION, previewToken: token, confirm: 'undelete' })
          return { preview: { status: preview.status, tokened: typeof token === 'string' }, execute }
        })),
      })
      cases.push({
        key: `lookup-create:s:${tag}:${variant}`, variant,
        run: () => withExtraAnswers(fieldEditAnswer, () => http(session, 'post', '/api/multitable/fields', {
          sheetId: sh.s, name: 'Lookup of M2 formula, again', type: 'lookup', property: { linkFieldId: S.link, targetFieldId: M2.formula, foreignSheetId: sh.m2 },
        })),
      })
      cases.push({
        key: `lookup-repoint:s:${tag}:${variant}`, variant,
        run: () => withExtraAnswers(fieldEditAnswer, () => http(session, 'patch', `/api/multitable/fields/${S.lookupOptOut}`, {
          property: { linkFieldId: S.link, targetFieldId: M2.lookup, foreignSheetId: sh.m2, skipForeignFieldMasking: true },
        })),
      })
      cases.push({
        key: `footer-search:s:${tag}:${variant}`, variant,
        run: () => withExtraAnswers(gridViewAnswer, async () => {
          // The view's definition is cached for the life of the process: one call first so every observation
          // (the capture and each replay) records the same, cached, statements.
          const path = `/api/multitable/sheets/${sh.s}/view-aggregate?viewId=${gridViewOf(sh.s)}&search=${encodeURIComponent(S_MARKER)}`
          await http(session, 'get', path)
          recorder.statements.length = 0
          return http(session, 'get', path)
        }),
      })
      cases.push({
        key: `people-search:n:${tag}:${variant}`, variant,
        run: () => withExtraAnswers(peopleAnswer(variant), () => http(session, 'get', `/api/multitable/people-search?baseId=${BASE_ID}`)),
      })
      cases.push({
        key: `base-history-search:${tag}:${variant}`, variant,
        run: () => withExtraAnswers(baseSheetsAnswer, () => http(session, 'get', `/api/multitable/bases/${BASE_ID}/history/events?q=${encodeURIComponent(S_MARKER)}`)),
      })
      for (const action of ['preview', 'run', 'bulk-preview'] as const) {
        cases.push({
          key: `ai-${action}:s:${tag}:${variant}`, variant,
          run: () => withAiShortcut(sh.s, async () => {
            const body = action === 'bulk-preview' ? { fieldId: AI_SUMMARY, scope: 'sheet' } : { recordId: REC.s, fieldId: AI_SUMMARY }
            return withStoredSinkRow(REC.s, () => http(session, 'post', `/api/multitable/sheets/${sh.s}/ai/shortcut/${action}`, body, { ai: true }))
          }),
        })
      }
    }
  }
  // AOI-17 round 5b (appended): the undelete on S of a lookup of a formula M2 has dropped since.
  for (const variant of ['mirror', 'plain', 'derived'] as const) {
    const sh = sheetsOf(variant)
    for (const tag of HEAVY_SESSIONS) {
      const session = SESSIONS[tag]
      cases.push({
        key: `field-undelete-gone:s:${tag}:${variant}`, variant,
        run: () => withEnv({ MULTITABLE_ENABLE_CONFIG_UNDELETE: 'true' }, () => withExtraAnswers(goneFieldEditAnswer, async () => {
          const preview = await http(session, 'post', `/api/multitable/sheets/${sh.s}/config-restore-preview`, { revisionId: UNDELETE_GONE_REVISION })
          const token = (JSON.parse(preview.body) as { data?: { previewToken?: unknown } })?.data?.previewToken
          const execute = await http(session, 'post', `/api/multitable/sheets/${sh.s}/config-restore-execute`, { revisionId: UNDELETE_GONE_REVISION, previewToken: token, confirm: 'undelete' })
          return { preview: { status: preview.status, tokened: typeof token === 'string' }, execute }
        })),
      })
    }
  }
  return cases
}

const CASES = buildCases()

async function observe(testCase: Case): Promise<Observation> {
  world = worldOf(testCase.variant)
  // The grid read keeps process-lifetime caches of a sheet's field list, summary and view config: every case starts cold.
  for (const sheetId of sheetIds()) univerMeta.invalidateSheetCachesAfterCopy(sheetId)
  recorder.statements = []
  recorder.answer = answer
  try {
    const result = await testCase.run()
    return canonical(stabilize({ result, statements: recorder.statements })) as Observation
  } finally {
    recorder.statements = []
  }
}

const priorSwitch = process.env[SWITCH]
function setSwitch(value: string | undefined): void {
  if (value === undefined) delete process.env[SWITCH]
  else process.env[SWITCH] = value
}

const captured: Record<string, Observation> = {}
let baseline: Record<string, Observation> = {}

beforeAll(async () => {
  for (const user of Object.values(USERS)) {
    rbacState.admin[user.id] = user.admin
    rbacState.perms[user.id] = [...user.perms]
  }
  univerMeta = await import('../../src/routes/univer-meta')
  dashboard = await import('../../src/routes/dashboard')
  sample = await import('../../src/routes/automation-test-run-sample')
  loaders = await import('../../src/multitable/loaders')
  accessModule = await import('../../src/multitable/access')
  aiRoutes = await import('../../src/routes/multitable-ai')
  if (!CAPTURE_TARGET) baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Record<string, Observation>
}, 180_000)

afterEach(() => {
  setSwitch(priorSwitch)
})

afterAll(() => {
  setSwitch(priorSwitch)
  if (CAPTURE_TARGET) writeFileSync(CAPTURE_TARGET, `${JSON.stringify(canonical(captured), null, 2)}\n`, 'utf8')
  if (process.env.AOI17_DEBUG_UNKNOWN) writeFileSync(process.env.AOI17_DEBUG_UNKNOWN, [...unknownStatements].sort().join('\n') + '\n', 'utf8')
})

const isMirrorRegistryRead = (statement: { sql: string; params: unknown[] }) =>
  statement.sql.includes(REGISTRY_TABLE) && statement.params[1] === MIRROR_PLUGIN

/** Whether the observation's result carries `marker`. */
const carries = (entry: Observation, marker: string) => JSON.stringify(entry.result).includes(marker)
/** Non-vacuous: values M2 stored reach S through hydration (grid read, copy recompute) and M2 through its own self-link;
 *  values S stored reach S2 (three hops) and the chart of S. */
const REACHES: Array<[prefix: string, marker: string]> = [
  ['view:s:', HOP_MARKER], ['copy-recompute:s:', HOP_MARKER], ['view:m2:', HOP_MARKER], ['view:s2:', S_MARKER], ['chart:s:', S_MARKER],
]

describe('AOI-17 mirror fence — values through another sheet where the fence does not apply', () => {
  it.runIf(Boolean(CAPTURE_TARGET))('capture: records every case with the switch unset', async () => {
    setSwitch(undefined)
    for (const testCase of CASES) captured[testCase.key] = await observe(testCase)
    expect(Object.keys(captured)).toHaveLength(CASES.length)
    for (const [prefix, marker] of REACHES) {
      const hits = Object.entries(captured).filter(([key, entry]) => key.startsWith(prefix) && carries(entry, marker))
      expect(hits.length, prefix).toBeGreaterThan(0)
    }
  }, 600_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('the capture holds exactly the cases this file runs, none of them a registry read, and values M2 stored reach S, S2 and M2 itself', () => {
    expect(Object.keys(baseline).sort()).toEqual(CASES.map((testCase) => testCase.key).sort())
    for (const entry of Object.values(baseline)) expect(entry.statements.filter(isMirrorRegistryRead)).toEqual([])
    for (const [prefix, marker] of REACHES) {
      for (const variant of ['mirror', 'plain', 'derived']) {
        const hits = Object.entries(baseline).filter(([key, entry]) => key.startsWith(prefix) && key.endsWith(`:${variant}`) && carries(entry, marker))
        expect(hits.length, `${prefix}…:${variant}`).toBeGreaterThan(0)
      }
    }
  })

  const OFF_SPELLINGS: Array<[string, string | undefined]> = [
    ['unset', undefined], ['empty', ''], ['false', 'false'], ['leading blank', ' true'], ['trailing blank', 'true '],
    ['upper case', 'TRUE'], ['capitalized', 'True'], ['one', '1'], ['yes', 'yes'], ['on', 'on'],
  ]
  it.skipIf(Boolean(CAPTURE_TARGET)).each(OFF_SPELLINGS)('E1 switch %s: every result and statement equals the capture', async (_name, value) => {
    for (const testCase of CASES) {
      setSwitch(value)
      const observed = await observe(testCase)
      expect(JSON.stringify(observed), testCase.key).toBe(JSON.stringify(baseline[testCase.key]))
    }
  }, 600_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('E2 switch on, this file\'s two worlds with no mirror (X an ordinary sheet, or a derived-shape sheet no plugin registered): every result equals the capture, the saved AI shortcut cases included', async () => {
    const seen: Record<string, string> = {}
    const expected: Record<string, string> = {}
    for (const testCase of CASES.filter((c) => c.variant !== 'mirror')) {
      setSwitch('true')
      const observed = await observe(testCase)
      seen[testCase.key] = JSON.stringify(observed.result)
      expected[testCase.key] = JSON.stringify(baseline[testCase.key].result)
    }
    expect(seen).toEqual(expected)
  }, 600_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('E15 switch on, the mirror world: a saved AI shortcut whose source is S\'s lookup of M2\'s formula, which reads the mirror: preview, run and bulk preview answer 400 VALIDATION_ERROR for every session and send no prompt; with the switch off (the capture) each reaches the provider', async () => {
    const aiCases = CASES.filter((c) => c.key.startsWith('ai-') && c.variant === 'mirror')
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    const captured: Record<string, unknown> = {}
    for (const testCase of aiCases) {
      setSwitch('true')
      const observed = await observe(testCase)
      const result = observed.result as { reply: { status: number; body: string }; prompts: string[] }
      seen[testCase.key] = { status: result.reply.status, code: (JSON.parse(result.reply.body) as { error?: { code?: string } })?.error?.code ?? null, prompts: result.prompts.length }
      expected[testCase.key] = { status: 400, code: 'VALIDATION_ERROR', prompts: 0 }
      captured[testCase.key] = (baseline[testCase.key].result as { prompts: string[] }).prompts.length
    }
    expect(aiCases.length).toBe(6)
    expect({ seen, captured }).toEqual({ seen: expected, captured: Object.fromEntries(aiCases.map((c) => [c.key, 1])) })
  }, 600_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('E16 switch on, the mirror world: the undelete on S of a lookup of a formula M2 has dropped since (the formula read the mirror when it was dropped) is refused 403 FORBIDDEN for the administrator; with the switch off (the capture) it goes through; the writer is answered as captured (no preview token)', async () => {
    const goneCases = CASES.filter((c) => c.key.startsWith('field-undelete-gone:s:') && c.variant === 'mirror')
    type Undelete = { preview: { status: number }; execute: { status: number; body: string } }
    const outcome = (result: Undelete) => ({ preview: result.preview.status, status: result.execute.status, code: (JSON.parse(result.execute.body) as { error?: { code?: string } })?.error?.code ?? null })
    const seen: Record<string, unknown> = {}
    const captured: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const testCase of goneCases) {
      setSwitch('true')
      seen[testCase.key] = outcome((await observe(testCase)).result as Undelete)
      captured[testCase.key] = outcome(baseline[testCase.key].result as Undelete)
      expected[testCase.key] = testCase.key.includes(':admin:') ? { preview: 200, status: 403, code: 'FORBIDDEN' } : captured[testCase.key]
    }
    expect(goneCases.length).toBe(HEAVY_SESSIONS.length)
    expect(seen).toEqual(expected)
    expect(Object.entries(captured).filter(([key]) => key.includes(':admin:')).map(([, value]) => value)).toEqual([{ preview: 200, status: 200, code: null }])
  }, 600_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('E17 switch on, the undelete on S of a lookup of a field another sheet has dropped since, through further dropped fields of further sheets: refused 403 FORBIDDEN when that sheet\'s history holds no delete of the field, when the dropped fields lead to the mirror two sheets on, and when they run past the sheets one walk loads (64); three dropped fields that reach no mirror: it goes through', async () => {
    const chainSheet = (i: number) => `sht_aoi17_gone_chain_${i}`
    const gone = (i: number) => `fld_aoi17_gone_chain_${i}`
    const UNDELETED = 'fld_aoi17_s_undeleted_chain_lookup'
    const REVISION = 'cfgrev_aoi17_s_chain_lookup_delete'
    const lookupOf = (sheetId: string, target: string) => ({ linkFieldId: 'fld_aoi17_gone_chain_link', targetFieldId: target, foreignSheetId: sheetId })
    /** The undelete as the administrator: S's deleted lookup reads gone(0) of chain sheet 0; gone(i) read gone(i + 1) of
     *  the next chain sheet when it was dropped, and the last one X's name (`end` mirror) or a title of a chain sheet. */
    const undeleteThrough = async (variant: Variant, length: number, end: 'title' | 'mirror' | 'no-history') => {
      const sh = sheetsOf(variant)
      const undeleted = { name: 'Deleted lookup of a dropped field', type: 'lookup', order: 62, property: lookupOf(chainSheet(0), gone(0)) }
      const chainAnswer = (sql: string, params: unknown[]): unknown[] | undefined => {
        if (sql.startsWith('SELECT id, entity_id, action, before FROM meta_config_revisions WHERE sheet_id = $1 AND entity_type = ')) {
          if (params[0] === sh.s) return [{ id: REVISION, entity_id: UNDELETED, action: 'delete', before: undeleted }]
          const at = typeof params[0] === 'string' && params[0].startsWith('sht_aoi17_gone_chain_') ? Number(params[0].slice('sht_aoi17_gone_chain_'.length)) : -1
          if (at < 0 || at >= length || end === 'no-history') return []
          const read = at + 1 < length ? lookupOf(chainSheet(at + 1), gone(at + 1)) : end === 'mirror' ? lookupOf(sh.x, X.name) : lookupOf(chainSheet(length), `${gone(length)}_title`)
          return [{ id: `cfgrev_aoi17_gone_chain_${at}`, entity_id: gone(at), action: 'delete', before: { name: 'Dropped lookup', type: 'lookup', property: read, order: 1 } }]
        }
        if (sql === 'SELECT id, sheet_id, entity_type, entity_id, action, before, after, changed_keys FROM meta_config_revisions WHERE id = $1 AND sheet_id = $2' && params[0] === REVISION) {
          return params[1] === sh.s ? [{ id: REVISION, sheet_id: sh.s, entity_type: 'field', entity_id: UNDELETED, action: 'delete', before: undeleted, after: null, changed_keys: [] }] : []
        }
        return fieldEditAnswer(sql, params)
      }
      const observed = await observe({
        key: `e17:${variant}:${length}:${end}`, variant,
        run: () => {
          for (let i = 0; i <= length; i += 1) world.fields.push({ id: `${gone(i)}_title`, sheet_id: chainSheet(i), name: 'Title', type: 'string', property: {}, order: 0 })
          return withEnv({ MULTITABLE_ENABLE_CONFIG_UNDELETE: 'true' }, () => withExtraAnswers(chainAnswer, async () => {
            const session = SESSIONS['admin:no-org']
            const preview = await http(session, 'post', `/api/multitable/sheets/${sh.s}/config-restore-preview`, { revisionId: REVISION })
            const token = (JSON.parse(preview.body) as { data?: { previewToken?: unknown } })?.data?.previewToken
            return http(session, 'post', `/api/multitable/sheets/${sh.s}/config-restore-execute`, { revisionId: REVISION, previewToken: token, confirm: 'undelete' })
          }))
        },
      })
      const reply = observed.result as { status: number; body: string }
      return { status: reply.status, code: (JSON.parse(reply.body) as { error?: { code?: string } })?.error?.code ?? null }
    }
    setSwitch('true')
    const refused = { status: 403, code: 'FORBIDDEN' }
    expect({
      noHistory: await undeleteThrough('plain', 1, 'no-history'),
      toMirror: await undeleteThrough('mirror', 2, 'mirror'),
      pastWalk: await undeleteThrough('plain', 66, 'title'),
      short: await undeleteThrough('plain', 3, 'title'),
    }).toEqual({ noHistory: refused, toMirror: refused, pastWalk: refused, short: { status: 200, code: null } })
  }, 300_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('E18 switch on, the undelete on S of a lookup of a present field of sheet C0 that reads a field dropped since (which read X\'s name when it was dropped): refused 403 FORBIDDEN when X is the mirror and that field reads it as a lookup naming its sheet, a lookup through C0\'s link, a relation lookup through C0\'s link, a lookup through C0\'s self link of a dropped field of C0, or a formula of C0 over the lookup through its link; when X is an ordinary sheet each goes through; two dropped fields that read each other are refused', async () => {
    const C0 = 'sht_aoi17_gone_hop_0'
    const C1 = 'sht_aoi17_gone_hop_1'
    const C2 = 'sht_aoi17_gone_cycle_2'
    const C3 = 'sht_aoi17_gone_cycle_3'
    const F = {
      title0: 'fld_aoi17_hop0_title', link0: 'fld_aoi17_hop0_link', self0: 'fld_aoi17_hop0_self_link', title1: 'fld_aoi17_hop1_title',
      named: 'fld_aoi17_hop0_named', linked: 'fld_aoi17_hop0_linked', relation: 'fld_aoi17_hop0_relation', self: 'fld_aoi17_hop0_self', formula: 'fld_aoi17_hop0_formula',
      gone1: 'fld_aoi17_hop1_gone', goneSelf: 'fld_aoi17_hop0_gone_self', cycle2: 'fld_aoi17_cycle2_gone', cycle3: 'fld_aoi17_cycle3_gone',
    } as const
    const UNDELETED = 'fld_aoi17_s_undeleted_hop_lookup'
    const REVISION = 'cfgrev_aoi17_s_hop_lookup_delete'
    const undeleteOf = async (variant: Variant, sheetId: string, target: string) => {
      const sh = sheetsOf(variant)
      const ofX = { linkFieldId: 'fld_aoi17_hop_any_link', targetFieldId: X.name, foreignSheetId: sh.x }
      const present: FieldRow[] = [
        { id: F.title0, sheet_id: C0, name: 'Title', type: 'string', property: {}, order: 0 },
        { id: F.link0, sheet_id: C0, name: 'Link', type: 'link', property: { foreignSheetId: C1 }, order: 1 },
        { id: F.self0, sheet_id: C0, name: 'Self link', type: 'link', property: { foreignSheetId: C0 }, order: 2 },
        { id: F.named, sheet_id: C0, name: 'Named', type: 'lookup', property: { linkFieldId: F.link0, targetFieldId: F.gone1, foreignSheetId: C1 }, order: 3 },
        { id: F.linked, sheet_id: C0, name: 'Linked', type: 'lookup', property: { linkFieldId: F.link0, targetFieldId: F.gone1 }, order: 4 },
        { id: F.relation, sheet_id: C0, name: 'Relation', type: 'formula', property: relLookup(F.link0, F.gone1, F.title1), order: 5 },
        { id: F.self, sheet_id: C0, name: 'Self', type: 'lookup', property: { linkFieldId: F.self0, targetFieldId: F.goneSelf }, order: 6 },
        { id: F.formula, sheet_id: C0, name: 'Formula', type: 'formula', property: concat(F.linked), order: 7 },
        { id: F.title1, sheet_id: C1, name: 'Title', type: 'string', property: {}, order: 0 },
        { id: 'fld_aoi17_cycle2_title', sheet_id: C2, name: 'Title', type: 'string', property: {}, order: 0 },
        { id: 'fld_aoi17_cycle3_title', sheet_id: C3, name: 'Title', type: 'string', property: {}, order: 0 },
      ]
      const dropped = (id: string, property: unknown) => [{ id: `cfgrev_${id}`, entity_id: id, action: 'delete', before: { name: 'Dropped lookup', type: 'lookup', property, order: 9 } }]
      const history: Record<string, unknown[]> = {
        [C0]: dropped(F.goneSelf, ofX),
        [C1]: dropped(F.gone1, ofX),
        [C2]: dropped(F.cycle2, { linkFieldId: 'fld_aoi17_hop_any_link', targetFieldId: F.cycle3, foreignSheetId: C3 }),
        [C3]: dropped(F.cycle3, { linkFieldId: 'fld_aoi17_hop_any_link', targetFieldId: F.cycle2, foreignSheetId: C2 }),
      }
      const undeleted = { name: 'Deleted lookup of another sheet', type: 'lookup', order: 63, property: { linkFieldId: 'fld_aoi17_hop_any_link', targetFieldId: target, foreignSheetId: sheetId } }
      const hopAnswer = (sql: string, params: unknown[]): unknown[] | undefined => {
        if (sql.startsWith('SELECT id, entity_id, action, before FROM meta_config_revisions WHERE sheet_id = $1 AND entity_type = ')) {
          if (params[0] === sh.s) return [{ id: REVISION, entity_id: UNDELETED, action: 'delete', before: undeleted }]
          return history[String(params[0])] ?? []
        }
        if (sql === 'SELECT id, sheet_id, entity_type, entity_id, action, before, after, changed_keys FROM meta_config_revisions WHERE id = $1 AND sheet_id = $2' && params[0] === REVISION) {
          return params[1] === sh.s ? [{ id: REVISION, sheet_id: sh.s, entity_type: 'field', entity_id: UNDELETED, action: 'delete', before: undeleted, after: null, changed_keys: [] }] : []
        }
        return fieldEditAnswer(sql, params)
      }
      const observed = await observe({
        key: `e18:${variant}:${target}`, variant,
        run: () => {
          world.fields.push(...present)
          return withEnv({ MULTITABLE_ENABLE_CONFIG_UNDELETE: 'true' }, () => withExtraAnswers(hopAnswer, async () => {
            const session = SESSIONS['admin:no-org']
            const preview = await http(session, 'post', `/api/multitable/sheets/${sh.s}/config-restore-preview`, { revisionId: REVISION })
            const token = (JSON.parse(preview.body) as { data?: { previewToken?: unknown } })?.data?.previewToken
            return http(session, 'post', `/api/multitable/sheets/${sh.s}/config-restore-execute`, { revisionId: REVISION, previewToken: token, confirm: 'undelete' })
          }))
        },
      })
      const reply = observed.result as { status: number; body: string }
      return reply.status
    }
    setSwitch('true')
    const legs = { named: F.named, linked: F.linked, relation: F.relation, self: F.self, formula: F.formula }
    const seen: Record<string, unknown> = {}
    for (const variant of ['mirror', 'plain'] as const) {
      for (const [leg, target] of Object.entries(legs)) seen[`${leg}:${variant}`] = await undeleteOf(variant, C0, target)
    }
    seen.cycle = await undeleteOf('plain', C2, F.cycle2)
    expect(seen).toEqual({
      'named:mirror': 403, 'linked:mirror': 403, 'relation:mirror': 403, 'self:mirror': 403, 'formula:mirror': 403,
      'named:plain': 200, 'linked:plain': 200, 'relation:plain': 200, 'self:plain': 200, 'formula:plain': 200,
      cycle: 403,
    })
  }, 300_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('E3 switch on, another organization\'s mirror behind M2: no session but the owner\'s reads a value from it through M2, S or S2; the owner reads them', async () => {
    const MARKERS = [HOP_MARKER, S_MARKER, SOURCE_VALUE]
    // The grid read's values are its rows and the form context's its record (their field definitions carry the filter's
    // literal); every other result is values.
    const valuesOf = (key: string, result: unknown) => key.startsWith('view:')
      ? JSON.stringify((JSON.parse((result as { body: string }).body) as { data?: { rows?: unknown } })?.data?.rows ?? null)
      : key.startsWith('form-context:')
        ? JSON.stringify((JSON.parse((result as { body: string }).body) as { data?: { record?: unknown } })?.data?.record ?? null)
        : JSON.stringify(result)
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const testCase of CASES.filter((c) => c.variant === 'mirror')) {
      setSwitch('true')
      const observed = await observe(testCase)
      const owner = testCase.key.includes(':writer:owner:')
      if (testCase.key.startsWith('withheld:')) {
        // Every field of the sheet but its titles and links reads the mirror: through its own sheet (M2's self lookup), a
        // rollup filter only (S.filtered), relation criteria only (S.relCriteria), the cycle back (M2.backLookup) or hops.
        const sheetId = sheetsOf('mirror')[testCase.key.split(':')[1] as 'm2' | 's' | 's2']
        seen[testCase.key] = observed.result
        expected[testCase.key] = owner ? [] : world.fields
          .filter((f) => f.sheet_id === sheetId && f.type !== 'string' && f.type !== 'link').map((f) => f.id).sort()
      } else if (testCase.key.startsWith('readable-for-access:')) {
        // The read set of a caller with no request (webhook delivery, batch push): no field that reads the mirror but
        // for the owner.
        const sheetId = sheetsOf('mirror')[testCase.key.split(':')[1] as 'm2' | 's']
        const reading = world.fields.filter((f) => f.sheet_id === sheetId && f.type !== 'string' && f.type !== 'link').map((f) => f.id).sort()
        seen[testCase.key] = (observed.result as string[]).filter((id) => reading.includes(id))
        expected[testCase.key] = owner ? reading : []
      } else if (testCase.key.startsWith('full-read:')) {
        seen[testCase.key] = observed.result
        expected[testCase.key] = owner
      } else if (!owner) {
        seen[testCase.key] = MARKERS.filter((marker) => valuesOf(testCase.key, observed.result).includes(marker))
        expected[testCase.key] = []
      }
    }
    expect(Object.keys(seen).length).toBeGreaterThan(40)
    expect(seen).toEqual(expected)
  }, 600_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('E4 switch on, a chain of sheets each looking up the next one\'s lookup, the last one the mirror\'s: a short chain is judged by the mirror; past the sheets one walk loads (64 besides the first), what it does not reach counts as unreadable, the owner included', async () => {
    const chainSheet = (i: number) => `sht_aoi17_chain_${i}`
    const chainOf = (length: number): World => {
      const fields: FieldRow[] = [{ id: X.name, sheet_id: MIRROR, name: 'Name', type: 'string', property: {}, order: 0 }]
      for (let i = 0; i < length; i += 1) {
        const last = i === length - 1
        const next = last ? MIRROR : chainSheet(i + 1)
        fields.push(
          { id: `fld_aoi17_chain_${i}_link`, sheet_id: chainSheet(i), name: 'Link', type: 'link', property: { foreignSheetId: next }, order: 0 },
          {
            id: `fld_aoi17_chain_${i}_lookup`, sheet_id: chainSheet(i), name: 'Lookup', type: 'lookup', order: 1,
            property: { linkFieldId: `fld_aoi17_chain_${i}_link`, targetFieldId: last ? X.name : `fld_aoi17_chain_${i + 1}_lookup`, foreignSheetId: next },
          },
        )
      }
      return { fields, records: [], links: [], deps: [] }
    }
    const judge = async (length: number, org: string) => {
      world = chainOf(length)
      recorder.statements = []
      recorder.answer = answer
      const root = world.fields.filter((f) => f.sheet_id === chainSheet(0))
      return [...await univerMeta.resolveAttendanceMirrorWithheldFieldIds(recordingQuery, chainSheet(0), root, org)].sort()
    }
    setSwitch('true')
    expect({
      short: { owner: await judge(3, OWNER_ORG), other: await judge(3, ORG) },
      atCap: { owner: await judge(64, OWNER_ORG), other: await judge(64, ORG) },
      pastCap: { owner: await judge(65, OWNER_ORG), other: await judge(65, ORG) },
    }).toEqual({
      short: { owner: [], other: ['fld_aoi17_chain_0_lookup'] },
      atCap: { owner: [], other: ['fld_aoi17_chain_0_lookup'] },
      pastCap: { owner: ['fld_aoi17_chain_0_lookup'], other: ['fld_aoi17_chain_0_lookup'] },
    })
  }, 120_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('E6 switch on, one request: a walk from the same sheets is read once; a walk from other sheets is its own; another request reads again', async () => {
    setSwitch('true')
    world = worldOf('mirror')
    recorder.answer = answer
    const sh = sheetsOf('mirror')
    const walkOf = async (owner: object | undefined, sheetId: string) => {
      recorder.statements = []
      const walk = await univerMeta.resolveAttendanceMirrorSourceWalkForRequest(owner, recordingQuery, [sheetId], new Map([[sheetId, await fieldsOf(sheetId)]]))
      return { statements: recorder.statements.length, sources: JSON.stringify([...(walk.sources.get(sheetId) ?? new Map())].map(([id, s]) => [id, [...s].sort()]).sort()) }
    }
    const request = {}
    const fresh = { m2: await walkOf(undefined, sh.m2), s: await walkOf(undefined, sh.s) }
    const first = await walkOf(request, sh.m2)
    const again = await walkOf(request, sh.m2)
    const other = await walkOf(request, sh.s)
    const next = await walkOf({}, sh.m2)
    expect({ first, again, other, next }).toEqual({
      first: fresh.m2, again: { statements: 0, sources: fresh.m2.sources }, other: fresh.s, next: fresh.m2,
    })
    expect(fresh.m2.statements).toBeGreaterThan(0)
    expect(fresh.s.sources).not.toBe(fresh.m2.sources)
  }, 60_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('E7 a write on M2 that recomputes rows of S: the statements the switch adds do not grow with those rows', async () => {
    // Answers the recompute of other sheets' rows reads (absent from the capture's answers).
    const fanOutAnswer = (sql: string, params: unknown[]) => {
      if (sql === 'SELECT id, sheet_id, name, type, property, "order" FROM meta_fields WHERE sheet_id = ANY($1::text[]) ORDER BY "order" ASC') {
        const ids = (params[0] as string[]) ?? []
        return world.fields.filter((f) => ids.includes(f.sheet_id))
          .map((f) => ({ id: f.id, sheet_id: f.sheet_id, name: f.name, type: f.type, property: JSON.parse(JSON.stringify(f.property)), order: f.order }))
      }
      if (sql.startsWith('SELECT DISTINCT field_id FROM formula_dependencies')) {
        const on = (params[0] as string[]) ?? []
        return world.deps.filter((d) => d.sheet_id === params[1] && on.includes(d.depends_on_field_id)).map((d) => ({ field_id: d.field_id }))
      }
      return answer(sql, params)
    }
    const statementsOf = async (variant: Variant, sessionKey: keyof typeof SESSIONS, rows: number, value: string | undefined) => {
      setSwitch(value)
      world = worldOf(variant)
      const sh = sheetsOf(variant)
      const base = world.records.find((r) => r.id === REC.s)!
      for (let i = 1; i < rows; i += 1) {
        world.records.push({ id: `${REC.s}_${i}`, sheet_id: sh.s, data: JSON.parse(JSON.stringify(base.data)) })
        world.links.push({ field_id: S.link, record_id: `${REC.s}_${i}`, foreign_record_id: REC.m2 })
      }
      for (const sheetId of sheetIds()) univerMeta.invalidateSheetCachesAfterCopy(sheetId)
      recorder.statements = []
      recorder.answer = fanOutAnswer
      const reply = await http(SESSIONS[sessionKey], 'patch', `/api/multitable/records/${REC.m2}`, { sheetId: sh.m2, data: { [M2.title]: 'm2 fan-out' } })
      expect(reply.status).toBe(200)
      return recorder.statements.length
    }
    const growth: Record<string, { off: number; on: number }> = {}
    for (const variant of ['plain', 'mirror'] as const) {
      for (const sessionKey of ['writer:org', 'writer:owner'] as const) {
        const count = async (value: string | undefined) => (await statementsOf(variant, sessionKey, 3, value)) - (await statementsOf(variant, sessionKey, 1, value))
        growth[`${variant}:${sessionKey}`] = { off: await count(undefined), on: await count('true') }
      }
    }
    for (const [key, { off, on }] of Object.entries(growth)) {
      expect(off, key).toBeGreaterThan(0)
      expect(on, key).toBeLessThanOrEqual(off)
    }
  }, 180_000)

  it('E8 census: every maskStoredRecordFieldIds caller is classified; each that projects stored values without hydrating lookups and rollups also withholds the mirror\'s', () => {
    // raw: stored values reach the caller with no lookup or rollup re-read — must call withholdAttendanceMirrorFieldIds
    // between its mask and the next caller. hydrates: lookups and rollups are re-read (masked ones answer []/null).
    // ids: field ids only, no value. writes: selects what a write applies, answers ids. created: a row just created, whose
    // lookups and rollups the create refuses (record-service.ts, isFieldAlwaysReadOnly). restorable: values of restorable
    // fields only (record-restore-diff.ts: formula, lookup and rollup are not restorable).
    const SINKS: Record<string, 'raw' | 'hydrates' | 'ids' | 'writes' | 'created' | 'restorable'> = {
      'function resolveRecordPatchReadability#1': 'hydrates', // the bulk write: RecordWriteService hydrates (record-write-service.ts)
      'function loadReadableRecordFieldIds#1': 'ids', // record approvals: changed field ids only
      'function loadReadableRecordFieldIdsForAccess#1': 'raw', // webhook delivery, batch push
      'function buildHistoryAllowedFieldsBySheet#1': 'raw',
      'function loadDashboardSourceRows#1': 'hydrates',
      'function hasFullTableReadAccess#1': 'ids',
      'function createManualSupplementRow#1': 'raw',
      'function buildManualRowCopyData#1': 'raw',
      'function loadManualRowParentReadScope#1': 'raw',
      'get /sheets/:sheetId/point-in-time#1': 'raw',
      'get /sheets/:sheetId/records/:recordId/history#1': 'raw',
      'post /sheets/:sheetId/records/:recordId/restore-preview#1': 'restorable',
      'post /sheets/:sheetId/restore-batch-preview#1': 'restorable',
      'post /sheets/:sheetId/records/:recordId/restore-execute#1': 'writes',
      'post /sheets/:sheetId/restore-batch-execute#1': 'writes',
      'get /sheets/:sheetId/export-xlsx#1': 'hydrates',
      'get /sheets/:sheetId/export-xlsx#2': 'hydrates',
      'get /sheets/:sheetId/view-aggregate#1': 'raw',
      'post /sheets/:sheetId/formula/dry-run#1': 'hydrates',
      'get /view#1': 'hydrates',
      'get /form-context#1': 'raw',
      'post /views/:viewId/submit#1': 'raw',
      'patch /records/:recordId#1': 'raw',
      'get /records#1': 'raw',
      'get /records/:recordId#1': 'hydrates',
      'post /records#1': 'created',
      'post /records/:recordId/duplicate#1': 'created',
      'get /sheets/:sheetId/trash#1': 'raw',
    }
    const lines = readFileSync(join(__dirname, '..', '..', 'src', 'routes', 'univer-meta.ts'), 'utf8').split('\n')
    const headOf = (line: string): string | null => {
      const route = /^ {2}router\.(get|post|patch|put|delete)\('([^']+)'/.exec(line)
      if (route) return `${route[1]} ${route[2]}`
      const fn = /^(?:export )?(?:async )?function ([A-Za-z0-9_]+)/.exec(line)
      return fn ? `function ${fn[1]}` : null
    }
    const found: Array<{ key: string; line: number; window: string }> = []
    const seenPerHead = new Map<string, number>()
    let head = '(top)'
    const callLines: number[] = []
    const heads: number[] = []
    lines.forEach((line, i) => {
      if (headOf(line)) heads.push(i)
      if (line.includes('maskStoredRecordFieldIds(') && !/function maskStoredRecordFieldIds\(/.test(line)) callLines.push(i)
    })
    for (const i of callLines) {
      for (let j = i; j >= 0; j -= 1) {
        const h = headOf(lines[j])
        if (h) { head = h; break }
      }
      const ordinal = (seenPerHead.get(head) ?? 0) + 1
      seenPerHead.set(head, ordinal)
      const end = Math.min(...[...callLines, ...heads].filter((n) => n > i), lines.length)
      found.push({ key: `${head}#${ordinal}`, line: i + 1, window: lines.slice(i, end).join('\n') })
    }
    expect(found.map((f) => f.key).sort()).toEqual(Object.keys(SINKS).sort())
    const rawWithout = found.filter((f) => SINKS[f.key] === 'raw' && !f.window.includes('withholdAttendanceMirrorFieldIds('))
      .map((f) => `${f.key} (univer-meta.ts:${f.line})`)
    expect(rawWithout).toEqual([])
  })

  it.skipIf(Boolean(CAPTURE_TARGET))('E5 switch on, fields of one sheet that read each other through its own link, one of them over the mirror: the walk ends, and withholds the loop from every session but the owner\'s', async () => {
    const ring = 'sht_aoi17_ring'
    const f = (name: string) => `fld_aoi17_ring_${name}`
    const lookup = (id: string, link: string, target: string, sheet: string, order: number): FieldRow => ({
      id, sheet_id: ring, name: id, type: 'lookup', order, property: { linkFieldId: link, targetFieldId: target, foreignSheetId: sheet },
    })
    const fields: FieldRow[] = [
      { id: X.name, sheet_id: MIRROR, name: 'Name', type: 'string', property: {}, order: 0 },
      { id: f('self'), sheet_id: ring, name: 'Self link', type: 'link', property: { foreignSheetId: ring }, order: 0 },
      { id: f('mirror_link'), sheet_id: ring, name: 'Mirror link', type: 'link', property: { foreignSheetId: MIRROR }, order: 1 },
      // first → second → formula → first, and the formula also reads the mirror's lookup; plus a lookup of itself.
      lookup(f('first'), f('self'), f('second'), ring, 2),
      lookup(f('second'), f('self'), f('formula'), ring, 3),
      { id: f('formula'), sheet_id: ring, name: 'Formula', type: 'formula', property: concat(f('first'), f('of_mirror')), order: 4 },
      lookup(f('of_mirror'), f('mirror_link'), X.name, MIRROR, 5),
      lookup(f('itself'), f('self'), f('itself'), ring, 6),
    ]
    const judge = async (org: string) => {
      world = { fields, records: [], links: [], deps: [] }
      recorder.statements = []
      recorder.answer = answer
      return [...await univerMeta.resolveAttendanceMirrorWithheldFieldIds(recordingQuery, ring, fields.filter((x) => x.sheet_id === ring), org)].sort()
    }
    setSwitch('true')
    expect({ owner: await judge(OWNER_ORG), other: await judge(ORG) })
      .toEqual({ owner: [], other: [f('first'), f('formula'), f('of_mirror'), f('second')] })
  }, 60_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('E9 switch on, no mirror anywhere: a sheet that looks up the last of 66 lookups of a hub is judged by what that lookup reads (nothing withheld, two field lists read); a lookup of a chain of 66 sheets past the walk\'s reach is withheld from every session, and as a saved AI shortcut\'s source it counts as reading a mirror (the hub\'s does not)', async () => {
    const COUNT = 66
    const hub = 'sht_aoi17_hub'
    const kSheet = (i: number) => `sht_aoi17_hub_k${i}`
    const chainSheet = (i: number) => `sht_aoi17_plain_chain_${i}`
    const readerHub = 'sht_aoi17_hub_reader'
    const readerChain = 'sht_aoi17_chain_reader'
    const fields: FieldRow[] = [{ id: 'fld_aoi17_hub_title', sheet_id: hub, name: 'Title', type: 'string', property: {}, order: 0 }]
    for (let i = 0; i < COUNT; i += 1) {
      fields.push(
        { id: `fld_aoi17_hub_k${i}_title`, sheet_id: kSheet(i), name: 'Title', type: 'string', property: {}, order: 0 },
        { id: `fld_aoi17_hub_l${i}`, sheet_id: hub, name: `Link ${i}`, type: 'link', property: { foreignSheetId: kSheet(i) }, order: 1 + 2 * i },
        {
          id: `fld_aoi17_hub_k${i}`, sheet_id: hub, name: `Lookup ${i}`, type: 'lookup', order: 2 + 2 * i,
          property: { linkFieldId: `fld_aoi17_hub_l${i}`, targetFieldId: `fld_aoi17_hub_k${i}_title`, foreignSheetId: kSheet(i) },
        },
      )
    }
    // chain_i looks up chain_{i+1}'s lookup; the last sheet holds a title only.
    for (let i = 0; i < COUNT; i += 1) {
      const last = i === COUNT - 1
      fields.push(
        { id: `fld_aoi17_pchain_${i}_link`, sheet_id: chainSheet(i), name: 'Link', type: 'link', property: { foreignSheetId: chainSheet(i + 1) }, order: 0 },
        {
          id: `fld_aoi17_pchain_${i}_lookup`, sheet_id: chainSheet(i), name: 'Lookup', type: 'lookup', order: 1,
          property: { linkFieldId: `fld_aoi17_pchain_${i}_link`, targetFieldId: last ? 'fld_aoi17_pchain_end_title' : `fld_aoi17_pchain_${i + 1}_lookup`, foreignSheetId: chainSheet(i + 1) },
        },
      )
    }
    fields.push({ id: 'fld_aoi17_pchain_end_title', sheet_id: chainSheet(COUNT), name: 'Title', type: 'string', property: {}, order: 0 })
    const reader = (sheetId: string, prefix: string, target: string, targetField: string): FieldRow[] => [
      { id: `${prefix}_title`, sheet_id: sheetId, name: 'Title', type: 'string', property: {}, order: 0 },
      { id: `${prefix}_link`, sheet_id: sheetId, name: 'Link', type: 'link', property: { foreignSheetId: target }, order: 1 },
      { id: `${prefix}_lookup`, sheet_id: sheetId, name: 'Lookup', type: 'lookup', order: 2, property: { linkFieldId: `${prefix}_link`, targetFieldId: targetField, foreignSheetId: target } },
      { id: `${prefix}_formula`, sheet_id: sheetId, name: 'Formula', type: 'formula', order: 3, property: concat(`${prefix}_title`, `${prefix}_lookup`) },
    ]
    fields.push(...reader(readerHub, 'fld_aoi17_hubr', hub, `fld_aoi17_hub_k${COUNT - 1}`))
    fields.push(...reader(readerChain, 'fld_aoi17_chainr', chainSheet(0), 'fld_aoi17_pchain_0_lookup'))
    const isFieldList = (sql: string) => sql.startsWith('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')
    const judge = async (sheetId: string, org: string) => {
      world = { fields, records: [], links: [], deps: [] }
      recorder.statements = []
      recorder.answer = answer
      const withheld = [...await univerMeta.resolveAttendanceMirrorWithheldFieldIds(recordingQuery, sheetId, fields.filter((x) => x.sheet_id === sheetId), org)].sort()
      return { withheld, fieldLists: recorder.statements.filter((s) => isFieldList(s.sql)).map((s) => s.params[0]) }
    }
    const traced = (sheetId: string, sourceFieldId: string) => {
      world = { fields, records: [], links: [], deps: [] }
      recorder.answer = answer
      const query = recordingQuery as unknown as Parameters<typeof univerMeta.findAttendanceMirrorTracedShortcutSource>[1]
      return univerMeta.findAttendanceMirrorTracedShortcutSource(undefined, query, sheetId, fields.filter((x) => x.sheet_id === sheetId), [sourceFieldId])
    }
    setSwitch('true')
    const chainWithheld = ['fld_aoi17_chainr_formula', 'fld_aoi17_chainr_lookup']
    expect({
      hub: { owner: await judge(readerHub, OWNER_ORG), other: await judge(readerHub, ORG) },
      chain: { owner: (await judge(readerChain, OWNER_ORG)).withheld, other: (await judge(readerChain, ORG)).withheld },
      shortcut: { hub: await traced(readerHub, 'fld_aoi17_hubr_lookup'), chain: await traced(readerChain, 'fld_aoi17_chainr_lookup') },
    }).toEqual({
      hub: { owner: { withheld: [], fieldLists: [hub, kSheet(COUNT - 1)] }, other: { withheld: [], fieldLists: [hub, kSheet(COUNT - 1)] } },
      chain: { owner: chainWithheld, other: chainWithheld },
      shortcut: { hub: null, chain: 'fld_aoi17_chainr_lookup' },
    })
  }, 120_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('E10 switch on: a lookup of another sheet\'s self lookup, which reads that sheet\'s lookup of the mirror (and a rollup filtered on it), is withheld from every session but the owner\'s', async () => {
    const p = 'sht_aoi17_selfread'
    const r = 'sht_aoi17_selfread_reader'
    const f = (name: string) => `fld_aoi17_selfread_${name}`
    const fields: FieldRow[] = [
      { id: X.name, sheet_id: MIRROR, name: 'Name', type: 'string', property: {}, order: 0 },
      { id: f('title'), sheet_id: p, name: 'Title', type: 'string', property: {}, order: 0 },
      { id: f('self'), sheet_id: p, name: 'Self link', type: 'link', property: { foreignSheetId: p }, order: 1 },
      { id: f('mirror_link'), sheet_id: p, name: 'Mirror link', type: 'link', property: { foreignSheetId: MIRROR }, order: 2 },
      { id: f('of_mirror'), sheet_id: p, name: 'Of the mirror', type: 'lookup', order: 3, property: { linkFieldId: f('mirror_link'), targetFieldId: X.name, foreignSheetId: MIRROR } },
      { id: f('self_lookup'), sheet_id: p, name: 'Self lookup', type: 'lookup', order: 4, property: { linkFieldId: f('self'), targetFieldId: f('of_mirror'), foreignSheetId: p } },
      {
        id: f('self_filtered'), sheet_id: p, name: 'Self rollup, filtered', type: 'rollup', order: 5,
        property: { linkFieldId: f('self'), targetFieldId: f('title'), foreignSheetId: p, aggregation: 'concatenate', filters: [{ fieldId: f('of_mirror'), operator: 'contains', value: 'a' }] },
      },
      { id: f('r_link'), sheet_id: r, name: 'Link', type: 'link', property: { foreignSheetId: p }, order: 0 },
      { id: f('r_lookup'), sheet_id: r, name: 'Lookup of the self lookup', type: 'lookup', order: 1, property: { linkFieldId: f('r_link'), targetFieldId: f('self_lookup'), foreignSheetId: p } },
      { id: f('r_filtered'), sheet_id: r, name: 'Lookup of the self rollup', type: 'lookup', order: 2, property: { linkFieldId: f('r_link'), targetFieldId: f('self_filtered'), foreignSheetId: p } },
    ]
    const judge = async (org: string) => {
      world = { fields, records: [], links: [], deps: [] }
      recorder.statements = []
      recorder.answer = answer
      return [...await univerMeta.resolveAttendanceMirrorWithheldFieldIds(recordingQuery, r, fields.filter((x) => x.sheet_id === r), org)].sort()
    }
    setSwitch('true')
    expect({ owner: await judge(OWNER_ORG), other: await judge(ORG) }).toEqual({ owner: [], other: [f('r_filtered'), f('r_lookup')] })
  }, 60_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('E11 the recovery recompute of rows of S (no request: an explicit authority, the recovery helpers): the statements the switch adds do not grow with those rows', async () => {
    const fanOutAnswer = (sql: string, params: unknown[]) => {
      if (sql === 'SELECT id, sheet_id, name, type, property, "order" FROM meta_fields WHERE sheet_id = ANY($1::text[]) ORDER BY "order" ASC') {
        const ids = (params[0] as string[]) ?? []
        return world.fields.filter((f) => ids.includes(f.sheet_id))
          .map((f) => ({ id: f.id, sheet_id: f.sheet_id, name: f.name, type: f.type, property: JSON.parse(JSON.stringify(f.property)), order: f.order }))
      }
      if (sql.startsWith('SELECT DISTINCT field_id FROM formula_dependencies')) {
        const on = (params[0] as string[]) ?? []
        return world.deps.filter((d) => d.sheet_id === params[1] && on.includes(d.depends_on_field_id)).map((d) => ({ field_id: d.field_id }))
      }
      return answer(sql, params)
    }
    const statementsOf = async (variant: Variant, sessionKey: keyof typeof SESSIONS, rows: number, value: string | undefined) => {
      setSwitch(value)
      world = worldOf(variant)
      const sh = sheetsOf(variant)
      const base = world.records.find((r) => r.id === REC.s)!
      for (let i = 1; i < rows; i += 1) {
        world.records.push({ id: `${REC.s}_${i}`, sheet_id: sh.s, data: JSON.parse(JSON.stringify(base.data)) })
        world.links.push({ field_id: S.link, record_id: `${REC.s}_${i}`, foreign_record_id: REC.m2 })
      }
      for (const sheetId of sheetIds()) univerMeta.invalidateSheetCachesAfterCopy(sheetId)
      const ids = world.records.filter((r) => r.sheet_id === sh.s).map((r) => r.id)
      const stored = new Map(ids.map((id) => [id, JSON.parse(JSON.stringify(world.records.find((r) => r.id === id)!.data)) as Record<string, unknown>]))
      const fields = await fieldsOf(sh.s)
      recorder.statements = []
      recorder.answer = fanOutAnswer
      await univerMeta.createRecoveryComputedHelpers(accessOf(SESSIONS[sessionKey])).recalculateFormulaFields(
        recordingQuery as never, sh.s, fields as never, ids, [S.link], stored)
      return recorder.statements.length
    }
    const growth: Record<string, { off: number; on: number }> = {}
    for (const variant of ['plain', 'mirror'] as const) {
      for (const sessionKey of ['writer:org', 'writer:owner'] as const) {
        const count = async (value: string | undefined) => (await statementsOf(variant, sessionKey, 3, value)) - (await statementsOf(variant, sessionKey, 1, value))
        growth[`${variant}:${sessionKey}`] = { off: await count(undefined), on: await count('true') }
      }
    }
    for (const [key, { off, on }] of Object.entries(growth)) {
      expect(off, key).toBeGreaterThan(0)
      expect(on, key).toBeLessThanOrEqual(off)
    }
  }, 180_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('E12 switch on: one recovery recompute reads a walk once; the next recompute from the same authority reads it again (the fields may have changed in between)', async () => {
    setSwitch('true')
    world = worldOf('plain')
    recorder.answer = answer
    const sh = sheetsOf('plain')
    const ids = [REC.s]
    const fields = await fieldsOf(sh.s)
    const stored = () => new Map(ids.map((id) => [id, JSON.parse(JSON.stringify(world.records.find((r) => r.id === id)!.data)) as Record<string, unknown>]))
    const run = async (helpers: ReturnType<typeof univerMeta.createRecoveryComputedHelpers>) => {
      for (const sheetId of sheetIds()) univerMeta.invalidateSheetCachesAfterCopy(sheetId)
      recorder.statements = []
      await helpers.recalculateFormulaFields(recordingQuery as never, sh.s, fields as never, ids, [S.link], stored())
      return recorder.statements.length
    }
    const access = accessOf(SESSIONS['writer:org'])
    const one = univerMeta.createRecoveryComputedHelpers(access)
    const first = await run(one)
    const again = await run(one)
    const next = await run(univerMeta.createRecoveryComputedHelpers(access))
    expect({ againFewer: again < first, next }).toEqual({ againFewer: true, next: first })
  }, 60_000)

  it('E8 census, every file under src and plugins: each line that names the stored-data chokepoint (buildRecordPatchContext, loadReadableRecordFieldIds, loadReadableRecordFieldIdsForAccess) outside comments and their definitions (a call, an import or re-export under any name, a type, a property that hands it on) and each call through a name it is handed on under (the row handoffs\' context, the batch capture\'s loadReadableFieldIds and buildPatchContext) is listed and classified; each that turns a saved AI shortcut into a prompt runs the saved-shortcut check, each that projects stored values withholds the mirror\'s', () => {
    // withheld: the callee withholds the mirror's fields itself (loadReadableRecordFieldIdsForAccess, E8 above). prompt: a
    // saved AI shortcut becomes a prompt from a stored row (resolvePersistedShortcutConfig refuses a source the walk traces
    // to a mirror). ids: field ids, types, permissions or structure only, no value. writes: a write that answers its
    // outcome, or whose echo RecordWriteService hydrates. plain: values of string, long text, number, boolean, date or
    // select fields only (the route checks the type). raw: stored values reach the caller with no type check: must
    // withhold. run-context: a button's run (AOI-18). name: an import, a re-export or a type that names it, no call.
    // hands-on: a property that hands it to another file under a name this census follows (HANDED_ON).
    type Kind = 'withheld' | 'prompt' | 'ids' | 'writes' | 'plain' | 'raw' | 'run-context' | 'name' | 'hands-on'
    const CONSUMERS: Record<string, Kind> = {
      'integration/automation-row-writeback.ts::function parseConfirmation#1': 'name', // the dependency's type: two names on one line
      'integration/automation-row-writeback.ts::function parseConfirmation#2': 'name',
      'integration/automation-row-writeback.ts::function writeContext#1': 'writes', // present values come from readPickedRow: plain field types only
      'multitable/batch-config-capture.ts::function captureIncludedBatchWorkflow#1': 'name', // the input's type
      'multitable/batch-config-capture.ts::function captureIncludedBatchWorkflow#2': 'name',
      'multitable/batch-config-capture.ts::function captureIncludedBatchWorkflow#3': 'ids', // readable field ids
      'multitable/batch-config-capture.ts::function captureIncludedBatchWorkflow#4': 'ids', // field structure; its query refuses meta_records
      'multitable/webhook-delivery-authority.ts::function loadReadableFieldIds#1': 'withheld',
      'routes/automation.ts::function answerWithStepsPreview#1': 'name', // the import
      'routes/automation.ts::function answerWithStepsPreview#2': 'hands-on', // buildPatchContext (the row write-back)
      'routes/multitable-ai.ts::(top)#1': 'name',
      'routes/multitable-ai.ts::post /sheets/:sheetId/ai/shortcut/preview#1': 'prompt',
      'routes/multitable-ai.ts::post /sheets/:sheetId/ai/shortcut/run#1': 'prompt',
      'routes/multitable-ai.ts::post /sheets/:sheetId/ai/shortcut/bulk-preview#1': 'prompt', // the inline rows and the job's plan
      'routes/multitable-ai.ts::post /sheets/:sheetId/ai/shortcut/bulk-commit#1': 'writes',
      'routes/multitable-ai.ts::post /sheets/:sheetId/ai/shortcut/bulk-job/:jobId/commit#1': 'writes',
      'routes/multitable-batch-push.ts::(top)#1': 'name',
      'routes/multitable-batch-push.ts::(top)#2': 'name', // two names on one import line
      'routes/multitable-batch-push.ts::function loadBatchSources#1': 'withheld',
      'routes/multitable-batch-push.ts::function resultAuthority#1': 'ids',
      'routes/multitable-batch-push.ts::put /sheets/:sheetId/batch-result-config#1': 'ids',
      'routes/multitable-batch-push.ts::put /sheets/:sheetId/batch-workflow-links#1': 'ids',
      'routes/multitable-button.ts::(top)#1': 'name',
      'routes/multitable-button.ts::post /sheets/:sheetId/records/:recordId/fields/:fieldId/button/run#1': 'run-context',
      'routes/multitable-record-approvals.ts::(top)#1': 'name',
      'routes/multitable-record-approvals.ts::get /sheets/:sheetId/records/:recordId/approvals#1': 'ids',
      'routes/stock-preparation-row-handoffs.ts::(top)#1': 'name',
      'routes/stock-preparation-row-handoffs.ts::(top)#2': 'name',
      'routes/stock-preparation-row-handoffs.ts::(top)#3': 'name',
      'routes/stock-preparation-row-handoffs.ts::function readFillProgress#1': 'plain',
      'routes/stock-preparation-row-handoffs.ts::function detail#1': 'raw', // the row label (component name) and the audit's field names
      'routes/stock-preparation-row-handoffs.ts::function executionCheck#1': 'ids',
      'routes/stock-preparation-row-handoffs.ts::function failure#1': 'plain', // a row change's prior values
      'routes/stock-preparation-row-handoffs.ts::function failure#2': 'writes',
      'routes/stock-preparation-row-handoffs.ts::post /sheets/:sheetId/stock-prep-effective-demand-dates#1': 'raw',
      'routes/stock-preparation-row-handoffs.ts::get /stock-prep-flow-context/:instanceId#1': 'raw',
      'routes/univer-meta.ts::function univerMetaRouter#1': 'hands-on', // context: buildRecordPatchContext (the row handoffs)
      'routes/univer-meta.ts::post /templates#1': 'hands-on', // loadReadableFieldIds (the batch capture)
      'routes/univer-meta.ts::post /templates#2': 'hands-on', // buildPatchContext (the batch capture)
      'routes/univer-meta.ts::post /sheets/:sheetId/records/:recordId/restore-preview#1': 'ids',
      'routes/univer-meta.ts::post /sheets/:sheetId/restore-batch-preview#1': 'ids',
      'routes/univer-meta.ts::post /sheets/:sheetId/records/:recordId/restore#1': 'writes',
      'routes/univer-meta.ts::post /sheets/:sheetId/records/:recordId/restore-execute#1': 'writes',
      'routes/univer-meta.ts::post /sheets/:sheetId/restore-batch-execute#1': 'writes',
      'routes/univer-meta.ts::patch /records/:recordId#1': 'writes',
      'routes/univer-meta.ts::patch /records/:recordId/manual-fields#1': 'writes',
      'routes/univer-meta.ts::patch /records/:recordId/manual-fields#2': 'writes',
      'routes/univer-meta.ts::delete /attachments/:attachmentId#1': 'ids', // the field write gate: permissions only
      'routes/univer-meta.ts::post /crossbase/mirror-link#1': 'writes',
      'routes/univer-meta.ts::post /patch#1': 'writes',
    }
    /** The names the chokepoint is handed on under, by the file that calls it through them (a call, a property access or
     *  a destructuring of the name counts there). */
    const HANDED_ON: Record<string, RegExp> = {
      'integration/automation-row-writeback.ts': /\bbuildPatchContext\b/,
      'routes/stock-preparation-row-handoffs.ts': /\bcontext\s*\(|\.context\b|[{,]\s*context\s*[,}:]/,
      'multitable/batch-config-capture.ts': /\b(loadReadableFieldIds|buildPatchContext)\b/,
    }
    const HANDED_ON_NAMES = new Set(['context', 'loadReadableFieldIds', 'buildPatchContext'])
    const NAMES = /\b(buildRecordPatchContext|loadReadableRecordFieldIds|loadReadableRecordFieldIdsForAccess)\b/
    const DEFINITION = /function (buildRecordPatchContext|loadReadableRecordFieldIds|loadReadableRecordFieldIdsForAccess)\b/
    const srcRoot = join(__dirname, '..', '..', 'src')
    const pluginsRoot = join(__dirname, '..', '..', '..', '..', 'plugins')
    const files: Array<[root: string, path: string]> = []
    const walkDir = (root: string, dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
        const path = join(dir, entry.name)
        if (entry.isDirectory()) walkDir(root, path)
        else if (/\.(ts|js|cjs|mjs)$/.test(entry.name)) files.push([root, path])
      }
    }
    walkDir(srcRoot, srcRoot)
    walkDir(pluginsRoot, pluginsRoot)
    const headOf = (line: string): string | null => {
      const route = /^\s*router\.(get|post|patch|put|delete)\(\s*'([^']+)'/.exec(line)
      if (route) return `${route[1]} ${route[2]}`
      const fn = /^\s*(?:export )?(?:async )?function\s*\*?\s*([A-Za-z0-9_]+)/.exec(line)
      return fn ? `function ${fn[1]}` : null
    }
    const found: Array<{ key: string; where: string; line: string; window: string }> = []
    for (const [root, file] of files) {
      const rel = (root === srcRoot ? '' : 'plugins/') + relative(root, file).split('\\').join('/')
      const text = readFileSync(file, 'utf8')
      const handedOn = HANDED_ON[rel]
      if (!NAMES.test(text) && !handedOn) continue
      const lines = text.split('\n')
      const sites: number[] = []
      const heads: number[] = []
      lines.forEach((line, i) => {
        if (headOf(line)) heads.push(i)
        if (/^\s*(\/\/|\*|\/\*)/.test(line) || DEFINITION.test(line)) return
        // Each mention is a site: a second one on a listed line adds a key.
        const count = (line.match(new RegExp(NAMES.source, 'g')) ?? []).length
          + (handedOn ? (line.match(new RegExp(handedOn.source, 'g')) ?? []).length : 0)
        for (let k = 0; k < count; k += 1) sites.push(i)
      })
      const seen = new Map<string, number>()
      for (const i of sites) {
        let head = '(top)'
        for (let j = i; j >= 0; j -= 1) {
          const h = headOf(lines[j])
          if (h) { head = h; break }
        }
        const ordinal = (seen.get(head) ?? 0) + 1
        seen.set(head, ordinal)
        const end = Math.min(...[...sites, ...heads].filter((n) => n > i), lines.length)
        if (found.some((other) => other.where === `${rel}:${i + 1}`)) {
          found.push({ key: `${rel}::${head}#${ordinal}`, where: `${rel}:${i + 1}`, line: lines[i], window: '' })
          continue
        }
        found.push({ key: `${rel}::${head}#${ordinal}`, where: `${rel}:${i + 1}`, line: lines[i], window: lines.slice(i, end).join('\n') })
      }
    }
    expect(found.map((f) => f.key).sort()).toEqual(Object.keys(CONSUMERS).sort())
    const promptWithout = found.filter((f) => CONSUMERS[f.key] === 'prompt' && !f.window.includes('resolvePersistedShortcutConfig(')).map((f) => f.where)
    const rawWithout = found.filter((f) => CONSUMERS[f.key] === 'raw' && !/\b(deps\.withhold|withholdAttendanceMirrorFieldIds)\(/.test(f.window)).map((f) => f.where)
    // A name or a hand-on line calls nothing; a hand-on names a name this census follows.
    const nameCalls = found.filter((f) => CONSUMERS[f.key] === 'name' && /\b(buildRecordPatchContext|loadReadableRecordFieldIds|loadReadableRecordFieldIdsForAccess)\s*\(/.test(f.line)).map((f) => f.where)
    // No mention renames the chokepoint (an import or re-export under another name).
    const renamed = found.filter((f) => /\b(buildRecordPatchContext|loadReadableRecordFieldIds|loadReadableRecordFieldIdsForAccess)\s+as\b/.test(f.line)).map((f) => f.where)
    const handOnElsewhere = found.filter((f) => CONSUMERS[f.key] === 'hands-on' && !(/\b(\w+)\s*:\s*(buildRecordPatchContext|loadReadableRecordFieldIdsForAccess|loadReadableRecordFieldIds)\b/.exec(f.line) && HANDED_ON_NAMES.has(/\b(\w+)\s*:/.exec(f.line)![1]))).map((f) => f.where)
    const ai = readFileSync(join(srcRoot, 'routes', 'multitable-ai.ts'), 'utf8')
    const start = ai.indexOf('function resolvePersistedShortcutConfig(')
    const body = start < 0 ? '' : ai.slice(start, ai.indexOf('\n}\n', start))
    const recheck = body.includes('findAttendanceMirrorTracedShortcutSource(')
    // The row handoff routes' withhold is the fence's own.
    const wiring = /stockPreparationRowHandoffsRouter\(\{[^}]*\bwithhold: \(req, query, sheetId, ids, fields\) => withholdAttendanceMirrorFieldIds\(req, query, sheetId, ids, \{ fields \}\),/
      .test(readFileSync(join(srcRoot, 'routes', 'univer-meta.ts'), 'utf8'))
    expect({ promptWithout, rawWithout, nameCalls, renamed, handOnElsewhere, recheck, wiring }).toEqual({ promptWithout: [], rawWithout: [], nameCalls: [], renamed: [], handOnElsewhere: [], recheck: true, wiring: true })
  })

  it.skipIf(Boolean(CAPTURE_TARGET))('E13 switch on, one request: walks from the same sheet with different demands are each their own (a narrow demand read first does not answer a wider one, nor does one for an id of control characters)', async () => {
    setSwitch('true')
    world = worldOf('mirror')
    recorder.answer = answer
    const sh = sheetsOf('mirror')
    const fields = await fieldsOf(sh.s)
    const walkOf = async (owner: object | undefined, ids: string[] | null) => {
      recorder.statements = []
      const walk = await univerMeta.resolveAttendanceMirrorSourceWalkForRequest(owner, recordingQuery, [sh.s], new Map([[sh.s, fields]]), ids ? new Map([[sh.s, new Set(ids)]]) : undefined)
      return { statements: recorder.statements.length, sources: JSON.stringify([...(walk.sources.get(sh.s) ?? new Map())].map(([id, s]) => [id, [...s].sort()]).sort()) }
    }
    const fresh = { narrow: await walkOf(undefined, [S.title]), wide: await walkOf(undefined, [S.lookup]) }
    const request = {}
    const narrow = await walkOf(request, [S.title])
    const wide = await walkOf(request, [S.lookup])
    const wideAgain = await walkOf(request, [S.lookup])
    expect({ narrow, wide, wideAgain }).toEqual({ narrow: fresh.narrow, wide: fresh.wide, wideAgain: { statements: 0, sources: fresh.wide.sources } })
    expect(fresh.wide.sources).not.toEqual(fresh.narrow.sources)
    // A formula may name any id, control characters included: one id is neither "every field" nor two ids joined.
    const pair = [S.formula, S.lookup].sort()
    const after = async (first: string[], then: string[] | null) => {
      const owner = {}
      await walkOf(owner, first)
      return (await walkOf(owner, then)).sources
    }
    const seen: Record<string, string> = {}
    for (const c of ['\u0000', '\u0001', '\u0002', '\u0003', ',', '","']) {
      seen[`every field after ${JSON.stringify(c)}`] = await after([c], null)
      seen[`two fields after them joined by ${JSON.stringify(c)}`] = await after([pair.join(c)], pair)
    }
    const every = (await walkOf(undefined, null)).sources
    const both = (await walkOf(undefined, pair)).sources
    expect(seen).toEqual(Object.fromEntries(Object.keys(seen).map((label) => [label, label.startsWith('every') ? every : both])))
    expect([every, both].map((sources) => sources.includes(S.lookup))).toEqual([true, true])
  }, 60_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('E19 switch on, the grid of T with link summaries, T holding a relation count over an id of control characters (or an ordinary unknown id): the linked row\'s display carries no value of the mirror for another organization\'s member; the owning organization\'s member reads it', async () => {
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    const dsh = displaySheetsOf('mirror')
    for (const id of ['nope', '\u0003', '\u0002']) {
      for (const tag of ['writer:org', 'writer:owner']) {
        world = worldOf('mirror')
        world.fields.push({ id: 'fld_aoi17_t_count', sheet_id: dsh.t, name: 'Count', type: 'formula', property: { expression: `=RELCOUNTIF("${T.link}", "${id}", "is", "x")` }, order: 2 })
        for (const sheetId of sheetIds()) univerMeta.invalidateSheetCachesAfterCopy(sheetId)
        recorder.statements = []
        recorder.answer = answer
        setSwitch('true')
        const reply = await http(SESSIONS[tag], 'get', `/api/multitable/view?sheetId=${dsh.t}&includeLinkSummaries=true`)
        const summaries = JSON.stringify((JSON.parse(reply.body) as { data?: { linkSummaries?: unknown } }).data?.linkSummaries ?? null)
        const key = `${JSON.stringify(id)} ${tag}`
        seen[key] = { status: reply.status, linked: summaries.includes(REC_N), mirrorValue: summaries.includes(HOP_MARKER) }
        expected[key] = { status: 200, linked: true, mirrorValue: tag === 'writer:owner' }
      }
    }
    expect(seen).toEqual(expected)
  }, 60_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('E20 switch on, field edits past the sheets one walk loads (64): M2\'s lookup, which reads the mirror past them, re-pointed to a field that reads another field past them, on another sheet or on the same one, is refused 403 FORBIDDEN; re-pointed to a formula over what it read, or a plain lookup of M2 re-pointed, it goes through; the undelete on S of a formula over a lookup of a field dropped with no delete in the history is refused with and without a read past them', async () => {
    const COUNT = 64
    const A0 = 'sht_aoi17_cap_a', B0 = 'sht_aoi17_cap_b', B1 = 'sht_aoi17_cap_b1', M3 = 'sht_aoi17_cap_m3'
    const kSheet = (i: number) => `sht_aoi17_cap_k${i}`
    const many = Array.from({ length: COUNT }, (_v, i) => `fld_aoi17_cap_a_l${i}`)
    const GONE_ALL = 'fld_aoi17_cap_a_gone_all'
    const title = (id: string, sheetId: string): FieldRow => ({ id, sheet_id: sheetId, name: 'Title', type: 'string', property: {}, order: 0 })
    const linkTo = (id: string, sheetId: string, target: string, order: number): FieldRow => ({ id, sheet_id: sheetId, name: id, type: 'link', property: { foreignSheetId: target }, order })
    const lookupTo = (id: string, sheetId: string, link: string, target: string, targetField: string, order: number): FieldRow =>
      ({ id, sheet_id: sheetId, name: id, type: 'lookup', property: { linkFieldId: link, targetFieldId: targetField, foreignSheetId: target }, order })
    /** A0: 64 lookups of 64 sheets, a lookup of M3's lookup of X's name and one of M3's title, a formula over the 64 and
     *  each of those two, and a formula over the first of these formulas. B0: a title, a lookup of B1's title and one that
     *  names M3's field on B1. M2's lookup reads A0's formula, a further lookup of M2 B0's title. S: a lookup of A0's
     *  formula, one of a formula A0 has dropped (GONE_ALL, which read the same fields) and one of a field M2 has dropped. */
    const extend = (variant: Variant) => {
      const sh = sheetsOf(variant)
      world.fields.push(
        ...many.flatMap((id, i) => [title(`fld_aoi17_cap_k${i}`, kSheet(i)), linkTo(`${id}_link`, A0, kSheet(i), 2 * i), lookupTo(id, A0, `${id}_link`, kSheet(i), `fld_aoi17_cap_k${i}`, 2 * i + 1)]),
        title('fld_aoi17_cap_m3_title', M3), linkTo('fld_aoi17_cap_m3_link', M3, sh.x, 0), lookupTo('fld_aoi17_cap_m3_x', M3, 'fld_aoi17_cap_m3_link', sh.x, X.name, 1),
        linkTo('fld_aoi17_cap_a_m3_link', A0, M3, 200), lookupTo('fld_aoi17_cap_a_m3', A0, 'fld_aoi17_cap_a_m3_link', M3, 'fld_aoi17_cap_m3_x', 201),
        { id: 'fld_aoi17_cap_a_all', sheet_id: A0, name: 'All', type: 'formula', property: concat(...many, 'fld_aoi17_cap_a_m3'), order: 202 },
        lookupTo('fld_aoi17_cap_a_m3_t', A0, 'fld_aoi17_cap_a_m3_link', M3, 'fld_aoi17_cap_m3_title', 204),
        { id: 'fld_aoi17_cap_a_all_t', sheet_id: A0, name: 'All, with the title', type: 'formula', property: concat(...many, 'fld_aoi17_cap_a_m3_t'), order: 205 },
        { id: 'fld_aoi17_cap_a_over', sheet_id: A0, name: 'Over all', type: 'formula', property: concat('fld_aoi17_cap_a_all'), order: 203 },
        title('fld_aoi17_cap_b_title', B0), title('fld_aoi17_cap_b1_title', B1),
        linkTo('fld_aoi17_cap_b_link', B0, B1, 1), lookupTo('fld_aoi17_cap_b_l', B0, 'fld_aoi17_cap_b_link', B1, 'fld_aoi17_cap_b1_title', 2),
        lookupTo('fld_aoi17_cap_b_same', B0, 'fld_aoi17_cap_b_link', B1, 'fld_aoi17_cap_m3_x', 3),
        linkTo('fld_aoi17_cap_m2_a', sh.m2, A0, 50), linkTo('fld_aoi17_cap_m2_b', sh.m2, B0, 51),
        lookupTo('fld_aoi17_cap_m2_plain', sh.m2, 'fld_aoi17_cap_m2_b', B0, 'fld_aoi17_cap_b_title', 52),
        linkTo('fld_aoi17_cap_s_a', sh.s, A0, 50), lookupTo('fld_aoi17_cap_s_l', sh.s, 'fld_aoi17_cap_s_a', A0, 'fld_aoi17_cap_a_all', 51),
        lookupTo('fld_aoi17_cap_s_gone', sh.s, S.link, sh.m2, 'fld_aoi17_cap_m2_dropped', 52),
        lookupTo('fld_aoi17_cap_s_gone_all', sh.s, 'fld_aoi17_cap_s_a', A0, GONE_ALL, 53),
      )
      world.fields.find((f) => f.id === M2.lookup)!.property = { linkFieldId: 'fld_aoi17_cap_m2_a', targetFieldId: 'fld_aoi17_cap_a_all', foreignSheetId: A0 }
    }
    const status = (observed: Observation) => (observed.result as { status: number }).status
    const repoint = async (fieldId: string, linkFieldId: string, foreignSheetId: string, targetFieldId: string) => status(await observe({
      key: `e20:${fieldId}:${targetFieldId}`, variant: 'mirror',
      run: () => {
        extend('mirror')
        return withExtraAnswers(fieldEditAnswer, () => http(SESSIONS['admin:org'], 'patch', `/api/multitable/fields/${fieldId}`, { property: { linkFieldId, targetFieldId, foreignSheetId } }))
      },
    }))
    const REVISION = 'cfgrev_aoi17_cap_s_delete'
    const undelete = async (over: string[]) => status(await observe({
      key: `e20:undelete:${over.length}`, variant: 'plain',
      run: () => {
        extend('plain')
        const sheetId = sheetsOf('plain').s
        const before = { name: 'Deleted formula', type: 'formula', order: 64, property: concat(...over) }
        const capAnswer = (sql: string, params: unknown[]): unknown[] | undefined => {
          if (sql.startsWith('SELECT id, entity_id, action, before FROM meta_config_revisions WHERE sheet_id = $1 AND entity_type = ')) {
            if (params[0] === A0) return [{ id: 'cfgrev_aoi17_cap_a_delete', entity_id: GONE_ALL, action: 'delete', before: { name: 'Dropped formula', type: 'formula', order: 206, property: concat(...many, 'fld_aoi17_cap_a_m3') } }]
            return params[0] === sheetId ? [{ id: REVISION, entity_id: 'fld_aoi17_cap_s_deleted', action: 'delete', before }] : []
          }
          if (sql === 'SELECT id, sheet_id, entity_type, entity_id, action, before, after, changed_keys FROM meta_config_revisions WHERE id = $1 AND sheet_id = $2' && params[0] === REVISION) {
            return [{ id: REVISION, sheet_id: sheetId, entity_type: 'field', entity_id: 'fld_aoi17_cap_s_deleted', action: 'delete', before, after: null, changed_keys: [] }]
          }
          return fieldEditAnswer(sql, params)
        }
        return withEnv({ MULTITABLE_ENABLE_CONFIG_UNDELETE: 'true' }, () => withExtraAnswers(capAnswer, async () => {
          const preview = await http(SESSIONS['admin:no-org'], 'post', `/api/multitable/sheets/${sheetId}/config-restore-preview`, { revisionId: REVISION })
          const token = (JSON.parse(preview.body) as { data?: { previewToken?: unknown } })?.data?.previewToken
          return http(SESSIONS['admin:no-org'], 'post', `/api/multitable/sheets/${sheetId}/config-restore-execute`, { revisionId: REVISION, previewToken: token, confirm: 'undelete' })
        }))
      },
    }))
    setSwitch('true')
    expect({
      away: await repoint(M2.lookup, 'fld_aoi17_cap_m2_b', B0, 'fld_aoi17_cap_b_l'),
      awaySameSheet: await repoint(M2.lookup, 'fld_aoi17_cap_m2_a', A0, 'fld_aoi17_cap_a_all_t'),
      awaySameFieldId: await repoint(M2.lookup, 'fld_aoi17_cap_m2_b', B0, 'fld_aoi17_cap_b_same'),
      kept: await repoint(M2.lookup, 'fld_aoi17_cap_m2_a', A0, 'fld_aoi17_cap_a_over'),
      plain: await repoint('fld_aoi17_cap_m2_plain', 'fld_aoi17_cap_m2_b', B0, 'fld_aoi17_cap_b_l'),
      undeleteOverGone: await undelete(['fld_aoi17_cap_s_gone']),
      undeleteOverGoneAndPast: await undelete(['fld_aoi17_cap_s_gone', 'fld_aoi17_cap_s_l']),
      undeleteOverGoneReadingPast: await undelete(['fld_aoi17_cap_s_gone_all', 'fld_aoi17_cap_s_l']),
      undeleteOverPast: await undelete(['fld_aoi17_cap_s_l']),
    }).toEqual({
      away: 403, awaySameSheet: 403, awaySameFieldId: 403, kept: 200, plain: 200,
      undeleteOverGone: 403, undeleteOverGoneAndPast: 403, undeleteOverGoneReadingPast: 403, undeleteOverPast: 200,
    })
  }, 300_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('E21 switch on, the mirror world, S\'s formula over its lookup left without an expression (none, an empty or a blank one; its dependency rows and stored value stay): S2\'s lookup of it and the formula over that are withheld from every session but the owner\'s, the grid of S2 carries no value of S for another organization\'s member, and S2\'s lookup re-pointed to a plain field of S is refused 403 FORBIDDEN', async () => {
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const [label, property] of [['none', {}], ['empty', { expression: '' }], ['blank', { expression: ' ' }]] as Array<[string, Record<string, unknown>]>) {
      for (const variant of ['mirror', 'plain'] as const) {
        const sh = sheetsOf(variant)
        const emptied = (run: () => Promise<unknown>) => () => {
          world.fields.find((f) => f.id === S.formula)!.property = { ...property }
          return run()
        }
        for (const tag of ['writer:org', 'writer:owner']) {
          setSwitch('true')
          seen[`${label} ${variant} ${tag}`] = (await observe({
            key: `e21:${label}:${tag}`, variant,
            run: emptied(async () => {
              const grid = await http(SESSIONS[tag], 'get', `/api/multitable/view?sheetId=${sh.s2}`)
              const rows = JSON.stringify((JSON.parse(grid.body) as { data?: { rows?: unknown } }).data?.rows ?? null)
              const withheld = [...await univerMeta.resolveAttendanceMirrorWithheldFieldIds(recordingQuery, sh.s2, await fieldsOf(sh.s2), SESSIONS[tag].org)].sort()
              return { status: grid.status, row: rows.includes(REC.s2), value: rows.includes(S_MARKER), withheld }
            }),
          })).result
          const readable = variant === 'plain' || tag === 'writer:owner'
          expected[`${label} ${variant} ${tag}`] = { status: 200, row: true, value: readable, withheld: readable ? [] : [S2.formula, S2.lookup].sort() }
        }
        const edit = (await observe({
          key: `e21:${label}:edit`, variant,
          run: emptied(() => withExtraAnswers(fieldEditAnswer, () => http(SESSIONS['admin:org'], 'patch', `/api/multitable/fields/${S2.lookup}`,
            { property: { linkFieldId: S2.link, targetFieldId: S.title, foreignSheetId: sh.s } }))),
        })).result as { status: number }
        seen[`${label} ${variant} edit`] = edit.status
        expected[`${label} ${variant} edit`] = variant === 'plain' ? 200 : 403
      }
    }
    expect(seen).toEqual(expected)
  }, 120_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('E22 switch on, 60 generated worlds of four sheets that read each other and the mirror, their dependency rows unrelated to their formulas\' expressions (emptied formulas, rows naming gone fields, rows of a field re-typed to text): each field judged through a lookup of another sheet gets the verdict it gets on its own sheet', async () => {
    let state = 17
    const rnd = (n: number) => {
      state = (state + 0x6d2b79f5) | 0
      let x = Math.imul(state ^ (state >>> 15), 1 | state)
      x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
      return ((x ^ (x >>> 14)) >>> 0) % n
    }
    const pick = <V>(values: readonly V[]): V => values[rnd(values.length)]
    const SHEETS = [0, 1, 2, 3]
    const NAMES = ['title', 'l0', 'l1', 'rollup', 'f0', 'f1', 'f2', 'retyped']
    setSwitch('true')
    const differ: string[] = []
    let withheldOnOwnSheet = 0
    for (let w = 0; w < 60; w += 1) {
      const sheet = (k: number) => `sht_aoi17_gen_${w}_${k}`
      const id = (sheetId: string, name: string) => `fld_aoi17_gen_${sheetId.slice('sht_aoi17_gen_'.length)}_${name}`
      const readable = (sheetId: string) => sheetId === MIRROR ? [X.name] : NAMES.map((name) => id(sheetId, name))
      const fields: FieldRow[] = [{ id: X.name, sheet_id: MIRROR, name: 'Name', type: 'string', property: {}, order: 0 }]
      const deps: World['deps'] = []
      for (const k of SHEETS) {
        const s = sheet(k)
        const links = [0, 1, 2].map((n) => ({ id: id(s, `link${n}`), target: rnd(5) === 0 ? MIRROR : sheet(pick(SHEETS)) }))
        const read = () => {
          const link = pick(links)
          return { linkFieldId: link.id, targetFieldId: pick(readable(link.target)), foreignSheetId: link.target }
        }
        const own = [...readable(s), id(s, 'gone')]
        const formula = (): Record<string, unknown> => {
          const at = read()
          return pick<Record<string, unknown>>([
            {}, { expression: '' }, { expression: ' ' }, concat(pick(own)), concat(pick(own), pick(own)),
            relLookup(at.linkFieldId, at.targetFieldId, pick(readable(at.foreignSheetId))),
          ])
        }
        const add = (name: string, type: string, property: Record<string, unknown>) =>
          fields.push({ id: id(s, name), sheet_id: s, name, type, property, order: fields.length })
        links.forEach((link, n) => add(`link${n}`, 'link', { foreignSheetId: link.target }))
        add('title', 'string', {})
        add('l0', 'lookup', read())
        add('l1', 'lookup', read())
        const rolled = read()
        add('rollup', 'rollup', { ...rolled, aggregation: 'concatenate', filters: rnd(2) ? [{ fieldId: pick(readable(rolled.foreignSheetId)), operator: 'isNotEmpty' }] : [] })
        for (const name of ['f0', 'f1', 'f2']) add(name, 'formula', formula())
        add('retyped', 'string', {})
        for (let n = rnd(6); n > 0; n -= 1) deps.push({ sheet_id: s, field_id: id(s, pick(['f0', 'f1', 'f2', 'retyped'])), depends_on_field_id: pick(own) })
      }
      world = { fields, records: [], links: [], deps }
      recorder.answer = answer
      const withheldOn = async (sheetId: string, list: FieldRow[]) => {
        recorder.statements = []
        return univerMeta.resolveAttendanceMirrorWithheldFieldIds(recordingQuery, sheetId, list, ORG)
      }
      for (const k of SHEETS) {
        const own = await withheldOn(sheet(k), fields.filter((f) => f.sheet_id === sheet(k)))
        withheldOnOwnSheet += own.size
        for (const fieldId of readable(sheet(k))) {
          const reader = `sht_aoi17_gen_reader_${w}`
          const through = await withheldOn(reader, [
            { id: 'fld_aoi17_gen_reader_link', sheet_id: reader, name: 'Link', type: 'link', property: { foreignSheetId: sheet(k) }, order: 0 },
            { id: 'fld_aoi17_gen_reader_lookup', sheet_id: reader, name: 'Lookup', type: 'lookup', property: { linkFieldId: 'fld_aoi17_gen_reader_link', targetFieldId: fieldId, foreignSheetId: sheet(k) }, order: 1 },
          ])
          if (own.has(fieldId) !== through.has('fld_aoi17_gen_reader_lookup')) differ.push(`${fieldId}: ${own.has(fieldId) ? 'withheld on its own sheet only' : 'withheld through the lookup only'}`)
        }
      }
    }
    expect({ differ: differ.slice(0, 5), count: differ.length, someWithheld: withheldOnOwnSheet > 200 }).toEqual({ differ: [], count: 0, someWithheld: true })
  }, 300_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('E23 switch on, the undelete on S of a lookup of a formula of M2 left without an expression, whose dependency row names a lookup of a field dropped since: refused 403 FORBIDDEN when that field read the mirror when it was dropped, goes through when it read a plain sheet', async () => {
    const C0 = 'sht_aoi17_emptied_c0'
    const F = { title: 'fld_aoi17_emptied_c0_title', link: 'fld_aoi17_emptied_c0_link', gone: 'fld_aoi17_emptied_c0_gone', m2Link: 'fld_aoi17_emptied_m2_link', m2Lookup: 'fld_aoi17_emptied_m2_lookup', m2Formula: 'fld_aoi17_emptied_m2_formula' } as const
    const UNDELETED = 'fld_aoi17_s_undeleted_emptied_lookup'
    const REVISION = 'cfgrev_aoi17_s_emptied_lookup_delete'
    const undelete = async (variant: Variant) => {
      const sh = sheetsOf(variant)
      const undeleted = { name: 'Deleted lookup of an emptied formula', type: 'lookup', order: 63, property: { linkFieldId: S.link, targetFieldId: F.m2Formula, foreignSheetId: sh.m2 } }
      const emptiedAnswer = (sql: string, params: unknown[]): unknown[] | undefined => {
        if (sql.startsWith('SELECT id, entity_id, action, before FROM meta_config_revisions WHERE sheet_id = $1 AND entity_type = ')) {
          if (params[0] === sh.s) return [{ id: REVISION, entity_id: UNDELETED, action: 'delete', before: undeleted }]
          return params[0] === C0
            ? [{ id: 'cfgrev_aoi17_emptied_c0', entity_id: F.gone, action: 'delete', before: { name: 'Dropped lookup', type: 'lookup', property: { linkFieldId: F.link, targetFieldId: X.name, foreignSheetId: sh.x }, order: 2 } }]
            : []
        }
        if (sql === 'SELECT id, sheet_id, entity_type, entity_id, action, before, after, changed_keys FROM meta_config_revisions WHERE id = $1 AND sheet_id = $2' && params[0] === REVISION) {
          return params[1] === sh.s ? [{ id: REVISION, sheet_id: sh.s, entity_type: 'field', entity_id: UNDELETED, action: 'delete', before: undeleted, after: null, changed_keys: [] }] : []
        }
        return fieldEditAnswer(sql, params)
      }
      const observed = await observe({
        key: `e23:${variant}`, variant,
        run: () => {
          world.fields.push(
            { id: F.title, sheet_id: C0, name: 'Title', type: 'string', property: {}, order: 0 },
            { id: F.link, sheet_id: C0, name: 'Link', type: 'link', property: { foreignSheetId: sh.x }, order: 1 },
            { id: F.m2Link, sheet_id: sh.m2, name: 'Link c0', type: 'link', property: { foreignSheetId: C0 }, order: 70 },
            { id: F.m2Lookup, sheet_id: sh.m2, name: 'Lookup c0', type: 'lookup', property: { linkFieldId: F.m2Link, targetFieldId: F.gone, foreignSheetId: C0 }, order: 71 },
            { id: F.m2Formula, sheet_id: sh.m2, name: 'Emptied', type: 'formula', property: {}, order: 72 },
          )
          world.deps.push({ sheet_id: sh.m2, field_id: F.m2Formula, depends_on_field_id: F.m2Lookup })
          return withEnv({ MULTITABLE_ENABLE_CONFIG_UNDELETE: 'true' }, () => withExtraAnswers(emptiedAnswer, async () => {
            const session = SESSIONS['admin:no-org']
            const preview = await http(session, 'post', `/api/multitable/sheets/${sh.s}/config-restore-preview`, { revisionId: REVISION })
            const token = (JSON.parse(preview.body) as { data?: { previewToken?: unknown } })?.data?.previewToken
            return http(session, 'post', `/api/multitable/sheets/${sh.s}/config-restore-execute`, { revisionId: REVISION, previewToken: token, confirm: 'undelete' })
          }))
        },
      })
      return (observed.result as { status: number }).status
    }
    setSwitch('true')
    expect({ mirror: await undelete('mirror'), plain: await undelete('plain') }).toEqual({ mirror: 403, plain: 200 })
  }, 120_000)

  it('E14 a relation lookup names a field id that holds double quotes only when it holds an even number of them (the call has no escape); backslashes and control characters pass as they are', () => {
    const target = (id: string) => univerMeta.parseRelationAggregationCall(`RELLOOKUP("fld_link", "${id}", "fld_criteria", "isNotEmpty", "x")`)?.targetFieldId ?? null
    expect({
      inside: target('a"b"c'), leading: target('"a"b'), trailing: target('a"b"'), odd: target('a"b'), backslash: target('a\\b'), control: target('a\u0001b\nc'),
    }).toEqual({ inside: 'a"b"c', leading: '"a"b', trailing: 'a"b"', odd: null, backslash: 'a\\b', control: 'a\u0001b\nc' })
  })
})
