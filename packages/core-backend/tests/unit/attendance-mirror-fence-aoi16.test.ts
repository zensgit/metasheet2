/**
 * AOI-16 (attendance org isolation) — chart data, the automation test-run sample and field schema edits, where the
 * mirror fence does not apply: byte identity with a capture.
 *
 * The sites: the chart preview and saved-chart data routes (routes/dashboard.ts), the automation test-run sample
 * loader (routes/automation-test-run-sample.ts), and the field schema edit routes of routes/univer-meta.ts — PATCH and
 * DELETE /fields/:fieldId and the un-create and undelete branches of config-restore-execute. Each case drives the REAL
 * route handler (or the exported loader) over a recording query function and an in-memory world, and records the
 * status, the body and the ordered statement list (collapsed text plus parameters). Random ids, preview tokens and
 * timestamps are replaced by stable placeholders, numbered in order of appearance, so equality between two of them
 * is kept. Compared, as canonical JSON, with tests/fixtures/attendance-mirror-fence-off-aoi16.json.
 *
 * PROVENANCE. The fixture was captured with `AOI16_CAPTURE_BASELINE=<path>` on the commit that adds this file, whose
 * packages/core-backend/src is the src of its parent (no file under src edited yet): the file imports nothing AOI-16
 * adds, so it ran there unchanged. The sha256 of the fixture is in that commit message.
 *
 *   B1  enforcement switch off, in every spelling that is not the exact literal: equal to the capture.
 *
 * Mock query, no database.
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import express from 'express'
import type { Request } from 'express'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { usePinnedServer } from '../utils/pinned-server'

const rbacState = vi.hoisted(() => ({ admin: {} as Record<string, boolean>, perms: {} as Record<string, string[]> }))
vi.mock('../../src/rbac/service', () => ({
  isAdmin: vi.fn(async (userId: string) => rbacState.admin[userId] === true),
  userHasPermission: vi.fn(async () => false),
  listUserPermissions: vi.fn(async (userId: string) => rbacState.perms[userId] ?? []),
  invalidateUserPerms: vi.fn(),
  getPermCacheStatus: vi.fn(),
}))

/** Every statement of a case, from the route's pool, its transactions and the loader's query, in one ordered list. */
const recorder = vi.hoisted(() => ({
  statements: [] as Array<{ sql: string; params: unknown[]; tx: boolean }>,
  answer: (_sql: string, _params: unknown[]): unknown[] => [],
}))
vi.mock('../../src/integration/db/connection-pool', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/integration/db/connection-pool')>()
  const record = (tx: boolean) => async (sql: string, params: unknown[] = []) => {
    const text = sql.replace(/\s+/g, ' ').trim()
    recorder.statements.push({ sql: text, params: JSON.parse(JSON.stringify(params ?? [])) as unknown[], tx })
    const rows = recorder.answer(text, params ?? [])
    return { rows, rowCount: rows.length }
  }
  const query = record(false)
  const txQuery = record(true)
  const transaction = async (handler: (client: { query: typeof txQuery }) => Promise<unknown>) => handler({ query: txQuery })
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
const CAPTURE_TARGET = process.env.AOI16_CAPTURE_BASELINE
const BASELINE_PATH = join(__dirname, '..', 'fixtures', 'attendance-mirror-fence-off-aoi16.json')
const REGISTRY_TABLE = 'plugin_multitable_object_registry'
const MIRROR_PLUGIN = 'plugin-attendance'
const PREVIEW_SECRET = 'aoi16-identity-preview-secret-0123456789abcdef'

const BASE_ID = 'base_aoi16_identity'
const ORG = 'org-aoi16-identity'
const OWNER_ORG = 'org-aoi16-owner'
const PLAIN = 'sht_aoi16_identity_plain'
const OTHER_PLAIN = 'sht_aoi16_identity_other'
/** A host-derived id (`sheet_` + 24 hex) that no plugin registered. Synthetic. */
const DERIVED = 'sheet_0123456789abcdef01234567'
/** A well-formed mirror id: derived from the owner's attendance project and the records object, as the host does. */
const MIRROR = 'sheet_' + createHash('sha1').update(`${OWNER_ORG}:attendance:attendance_report_records`).digest('hex').slice(0, 24)
/** A derived-shape id whose registry row names the owner's project and the records object, which do not derive it. */
const BROKEN = 'sheet_fedcba9876543210fedcba98'
const FOREIGN_FIELD = 'fld_aoi16_foreign_target'
const FOREIGN_RECORD = 'rec_aoi16_foreign'
const RECORD = 'rec_aoi16_identity'
const CHART = 'chart_aoi16_identity'

type Foreign = 'plain' | 'derived' | 'mirror' | 'broken'
const FOREIGN_SHEET: Record<Foreign, string> = { plain: PLAIN, derived: DERIVED, mirror: MIRROR, broken: BROKEN }
const sourceOf = (foreign: Foreign) => `sht_aoi16_source_${foreign}`

const F = {
  title: 'fld_aoi16_title',
  link: 'fld_aoi16_link',
  lookup: 'fld_aoi16_lookup',
  formula: 'fld_aoi16_formula',
  rel: 'fld_aoi16_rel',
  chained: 'fld_aoi16_chained',
  plain: 'fld_aoi16_plain',
  rollup: 'fld_aoi16_rollup',
  link2: 'fld_aoi16_link_other',
} as const

const USERS = {
  admin: { id: 'u_aoi16_admin', admin: true, perms: [] as string[] },
  reader: { id: 'u_aoi16_reader', admin: false, perms: ['multitable:read'] },
} as const
type UserKey = keyof typeof USERS

type FieldRow = { id: string; sheet_id: string; name: string; type: string; property: Record<string, unknown>; order: number }
type RevisionRow = {
  id: string; sheet_id: string; entity_type: string; entity_id: string; action: string
  before: Record<string, unknown> | null; after: Record<string, unknown> | null; changed_keys: string[]
  created_at: string
}
type World = {
  fields: FieldRow[]
  records: Array<{ id: string; sheet_id: string; version: number; data: Record<string, unknown> }>
  registry: Array<{ sheet_id: string; project_id: string; object_id: string; plugin_name: string }>
  revisions: RevisionRow[]
}

/** The source sheet's fields: a link to the foreign sheet, a lookup of its field, a formula over the lookup, a relation
 *  lookup of the foreign field, a formula over that one, and a formula over the title alone. */
function sourceFields(foreign: Foreign): FieldRow[] {
  const sheetId = sourceOf(foreign)
  const foreignSheetId = FOREIGN_SHEET[foreign]
  const row = (id: string, name: string, type: string, property: Record<string, unknown>, order: number): FieldRow =>
    ({ id, sheet_id: sheetId, name, type, property, order })
  return [
    row(F.title, 'Title', 'string', {}, 0),
    row(F.link, 'Link', 'link', { foreignSheetId }, 1),
    row(F.lookup, 'Lookup', 'lookup', { linkFieldId: F.link, targetFieldId: FOREIGN_FIELD, foreignSheetId }, 2),
    row(F.formula, 'Formula', 'formula', { expression: `=CONCATENATE({${F.title}}, {${F.lookup}})` }, 3),
    row(F.rel, 'Relation lookup', 'formula',
      { expression: `=RELLOOKUP("${F.link}", "${FOREIGN_FIELD}", "${FOREIGN_FIELD}", "isNotEmpty", "x")` }, 4),
    row(F.chained, 'Chained', 'formula', { expression: `=CONCATENATE({${F.title}}, {${F.rel}})` }, 5),
    row(F.plain, 'Plain', 'formula', { expression: `={${F.title}}` }, 6),
    row(F.rollup, 'Rollup', 'rollup', { linkFieldId: F.link, targetFieldId: FOREIGN_FIELD, aggregation: 'count' }, 7),
    row(F.link2, 'Other link', 'link', { foreignSheetId: OTHER_PLAIN }, 8),
  ]
}

function worldOf(foreign: Foreign): World {
  const sheetId = sourceOf(foreign)
  const foreignFields = [PLAIN, OTHER_PLAIN, DERIVED, MIRROR, BROKEN].map((id) => ({
    id: id === FOREIGN_SHEET[foreign] ? FOREIGN_FIELD : `${FOREIGN_FIELD}_${id.slice(-6)}`,
    sheet_id: id, name: 'Target', type: 'string', property: {}, order: 0,
  }))
  const project = `${OWNER_ORG}:attendance`
  return {
    fields: [...sourceFields(foreign), ...foreignFields],
    records: [
      { id: RECORD, sheet_id: sheetId, version: 1, data: {
        [F.title]: 'synthetic title', [F.link]: [FOREIGN_RECORD], [F.lookup]: 'stored lookup value',
        [F.formula]: 'stored formula value', [F.rel]: 'stored relation value', [F.chained]: 'stored chained value',
        [F.plain]: 'stored plain value', [F.rollup]: 'stored rollup value', [F.link2]: [],
      } },
      { id: FOREIGN_RECORD, sheet_id: FOREIGN_SHEET[foreign], version: 1, data: { [FOREIGN_FIELD]: 'synthetic foreign value' } },
    ],
    registry: [
      { sheet_id: MIRROR, project_id: project, object_id: 'attendance_report_records', plugin_name: MIRROR_PLUGIN },
      { sheet_id: BROKEN, project_id: project, object_id: 'attendance_report_records', plugin_name: MIRROR_PLUGIN },
    ],
    revisions: [],
  }
}

let world: World = worldOf('plain')
const sheetIds = () => new Set([...world.fields.map((f) => f.sheet_id), ...world.records.map((r) => r.sheet_id)])
const fieldRowOut = (f: FieldRow) => ({ id: f.id, sheet_id: f.sheet_id, name: f.name, type: f.type, property: JSON.parse(JSON.stringify(f.property)), order: f.order })
const rows = (list: unknown[]) => list

function answer(sql: string, params: unknown[]): unknown[] {
  const p0 = params[0]
  if (sql.includes(REGISTRY_TABLE)) {
    const asked = (params[0] as string[] | undefined) ?? []
    return world.registry.filter((row) => Array.isArray(asked) && asked.includes(row.sheet_id) && row.plugin_name === params[1])
      .map(({ sheet_id, project_id, object_id }) => ({ sheet_id, project_id, object_id }))
  }
  const sheetKnown = typeof p0 === 'string' && sheetIds().has(p0)
  if (sql === 'SELECT deleted_at FROM meta_sheets WHERE id = $1') return rows(sheetKnown ? [{ deleted_at: null }] : [])
  if (sql === 'SELECT id, base_id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') return rows(sheetKnown ? [{ id: p0, base_id: BASE_ID }] : [])
  if (sql === 'SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') {
    return rows(sheetKnown ? [{ id: p0, base_id: BASE_ID, name: `synthetic ${String(p0).slice(-10)}`, description: null }] : [])
  }
  if (sql === 'SELECT owner_id FROM meta_bases WHERE id = $1 AND deleted_at IS NULL') return rows(p0 === BASE_ID ? [{ owner_id: null }] : [])
  if (sql === 'SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC') {
    return world.fields.filter((f) => f.sheet_id === p0).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
      .map((f) => ({ id: f.id, name: f.name, type: f.type, property: JSON.parse(JSON.stringify(f.property)), order: f.order }))
  }
  if (sql === 'SELECT id, sheet_id FROM meta_fields WHERE id = $1') {
    return world.fields.filter((f) => f.id === p0).map((f) => ({ id: f.id, sheet_id: f.sheet_id }))
  }
  if (sql.startsWith('SELECT id, sheet_id, name, type, property, "order" FROM meta_fields WHERE id = $1')) {
    return world.fields.filter((f) => f.id === p0).map(fieldRowOut)
  }
  if (sql.startsWith('UPDATE meta_fields SET name = $2, type = $3, property = $4::jsonb, "order" = $5, updated_at = now() WHERE id = $1')) {
    const field = world.fields.find((f) => f.id === p0)
    if (!field) return []
    field.name = String(params[1]); field.type = String(params[2]); field.property = JSON.parse(String(params[3])); field.order = Number(params[4])
    return [{ id: field.id, name: field.name, type: field.type, property: JSON.parse(JSON.stringify(field.property)), order: field.order }]
  }
  if (sql === 'DELETE FROM meta_fields WHERE id = $1') {
    world.fields = world.fields.filter((f) => f.id !== p0)
    return []
  }
  if (sql.startsWith('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES')) {
    world.fields.push({ id: String(p0), sheet_id: String(params[1]), name: String(params[2]), type: String(params[3]), property: JSON.parse(String(params[4])), order: Number(params[5]) })
    return []
  }
  if (sql === 'SELECT 1 FROM meta_fields WHERE id = $1' || sql === 'SELECT 1 FROM meta_fields WHERE id = $1 FOR UPDATE') {
    return world.fields.filter((f) => f.id === p0).map(() => ({ '?column?': 1 }))
  }
  if (sql === 'SELECT id, sheet_id, "order" FROM meta_fields WHERE id = $1') {
    return world.fields.filter((f) => f.id === p0).map((f) => ({ id: f.id, sheet_id: f.sheet_id, order: f.order }))
  }
  if (sql === 'SELECT id FROM meta_fields WHERE sheet_id = $1 AND "order" > $2') {
    return world.fields.filter((f) => f.sheet_id === p0 && f.order > Number(params[1])).map((f) => ({ id: f.id }))
  }
  if (sql === 'SELECT id FROM meta_fields WHERE sheet_id = $1 AND "order" >= $2') {
    return world.fields.filter((f) => f.sheet_id === p0 && f.order >= Number(params[1])).map((f) => ({ id: f.id }))
  }
  if (sql === 'SELECT id, data FROM meta_records WHERE sheet_id = $1') {
    return world.records.filter((r) => r.sheet_id === p0).map((r) => ({ id: r.id, data: JSON.parse(JSON.stringify(r.data)) }))
  }
  if (sql === 'SELECT id FROM meta_fields WHERE sheet_id = $1 AND id = $2') {
    return world.fields.filter((f) => f.sheet_id === p0 && f.id === params[1]).map((f) => ({ id: f.id }))
  }
  if (sql === 'SELECT id, type, property FROM meta_fields WHERE sheet_id = $1 AND id = $2') {
    return world.fields.filter((f) => f.sheet_id === p0 && f.id === params[1])
      .map((f) => ({ id: f.id, type: f.type, property: JSON.parse(JSON.stringify(f.property)) }))
  }
  if (sql === 'SELECT id, sheet_id FROM meta_records WHERE id = $1 AND sheet_id = $2') {
    return world.records.filter((r) => r.id === p0 && r.sheet_id === params[1]).map((r) => ({ id: r.id, sheet_id: r.sheet_id }))
  }
  if (sql === 'SELECT data FROM meta_records WHERE id = $1 AND sheet_id = $2') {
    return world.records.filter((r) => r.id === p0 && r.sheet_id === params[1]).map((r) => ({ data: JSON.parse(JSON.stringify(r.data)) }))
  }
  if (sql === 'SELECT id FROM meta_records WHERE sheet_id = $1 ORDER BY id ASC') {
    return world.records.filter((r) => r.sheet_id === p0).map((r) => ({ id: r.id })).sort((a, b) => a.id.localeCompare(b.id))
  }
  if (sql.startsWith('SELECT id, sheet_id, entity_type, entity_id, action, before, after, changed_keys FROM meta_config_revisions WHERE id = $1 AND sheet_id = $2')) {
    return world.revisions.filter((r) => r.id === p0 && r.sheet_id === params[1])
      .map(({ created_at: _created, ...rest }) => JSON.parse(JSON.stringify(rest)))
  }
  // Everything else answers "no row": no grant, no mask, no rule, no lock holder, no tombstone.
  return []
}

/** Stable placeholders for random ids, preview tokens and timestamps, numbered in order of appearance. */
function stabilize(value: unknown): unknown {
  const seen = new Map<string, string>()
  const replace = (text: string) => text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, (m) => {
      if (!seen.has(m)) seen.set(m, `<uuid#${seen.size + 1}>`)
      return seen.get(m)!
    })
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '<token>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, '<ts>')
  return JSON.parse(replace(JSON.stringify(value)))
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
  'reader:org': { user: 'reader', org: ORG },
}

const pinned = usePinnedServer()
let univerMeta: typeof import('../../src/routes/univer-meta')
let dashboard: typeof import('../../src/routes/dashboard')
let sample: typeof import('../../src/routes/automation-test-run-sample')

function appFor(session: Session) {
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
  return app
}

async function http(session: Session, method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: unknown) {
  pinned.setApp(appFor(session))
  const agent = request(pinned.url())
  const call = method === 'get' ? agent.get(path) : method === 'post' ? agent.post(path) : method === 'patch' ? agent.patch(path) : agent.delete(path)
  const res = body === undefined ? await call : await call.send(body as object)
  return { status: res.status, contentType: String(res.headers['content-type'] ?? ''), body: res.text }
}

const sessionReq = (session: Session) => ({
  user: { id: USERS[session.user].id, roles: USERS[session.user].admin ? ['admin'] : [], perms: [...USERS[session.user].perms] },
  ...(session.org !== undefined ? { authenticatedTenantId: session.org } : {}),
  headers: {}, query: {}, body: {}, params: {}, get: () => undefined,
}) as unknown as Request

type Case = { key: string; foreign: Foreign; run: () => Promise<unknown> }
type Observation = { result: unknown; statements: Array<{ sql: string; params: unknown[]; tx: boolean }> }

const GROUP_BY = ['title', 'formula', 'lookup', 'rel', 'chained', 'plain', 'rollup'] as const
const chartBody = (groupBy: (typeof GROUP_BY)[number]) => ({ type: 'bar', dataSource: { groupByFieldId: F[groupBy], aggregation: { function: 'count' } } })
const savedChart = (foreign: Foreign, groupBy: (typeof GROUP_BY)[number]) => ({
  id: CHART, name: 'synthetic chart', type: 'bar', sheetId: sourceOf(foreign),
  dataSource: chartBody(groupBy).dataSource, display: {}, createdBy: USERS.admin.id, createdAt: '2026-12-01T00:00:00.000Z',
})

/** The un-create and undelete branches answer the request only behind their own switches and the preview identity. */
async function configRestore(session: Session, sheetId: string, revisionId: string, confirm: string) {
  const preview = await http(session, 'post', `/api/multitable/sheets/${sheetId}/config-restore-preview`, { revisionId })
  const token = (() => { try { return String(JSON.parse(preview.body)?.data?.previewToken ?? '') } catch { return '' } })()
  const execute = await http(session, 'post', `/api/multitable/sheets/${sheetId}/config-restore-execute`, { revisionId, previewToken: token, confirm })
  return { preview, execute }
}

const revision = (over: Partial<RevisionRow>): RevisionRow => ({
  id: 'rev_aoi16_identity', sheet_id: '', entity_type: 'field', entity_id: '', action: 'update', before: null, after: null,
  changed_keys: [], created_at: '2026-12-01T00:00:00.000Z', ...over,
})

function buildCases(): Case[] {
  const cases: Case[] = []
  for (const foreign of ['plain', 'derived'] as const) {
    const sheetId = sourceOf(foreign)
    for (const [tag, session] of Object.entries(SESSIONS)) {
      for (const groupBy of GROUP_BY) {
        cases.push({
          key: `chart-preview:${groupBy}:${tag}:${foreign}`, foreign,
          run: () => http(session, 'post', `/api/multitable/sheets/${sheetId}/charts/preview-data`, chartBody(groupBy)),
        })
        cases.push({
          key: `chart-saved:${groupBy}:${tag}:${foreign}`, foreign,
          run: async () => {
            const service = dashboard.getDashboardService()
            const spy = vi.spyOn(service, 'getChart').mockResolvedValue(savedChart(foreign, groupBy) as never)
            try {
              return await http(session, 'get', `/api/multitable/sheets/${sheetId}/charts/${CHART}/data`)
            } finally {
              spy.mockRestore()
            }
          },
        })
      }
      cases.push({
        key: `sample:${tag}:${foreign}`, foreign,
        run: () => sample.loadReadableAutomationSampleRecord(sessionReq(session), (async (sql: string, params?: unknown[]) => {
          const text = sql.replace(/\s+/g, ' ').trim()
          recorder.statements.push({ sql: text, params: JSON.parse(JSON.stringify(params ?? [])) as unknown[], tx: false })
          const rows = recorder.answer(text, params ?? [])
          return { rows, rowCount: rows.length }
        }) as never, sheetId, RECORD),
      })
    }
    const admin = SESSIONS['admin:no-org']
    const patches: Array<[string, string, Record<string, unknown>]> = [
      ['rename-title', F.title, { name: 'Renamed title' }],
      ['rename-formula', F.formula, { name: 'Renamed formula' }],
      ['formula-to-text', F.formula, { type: 'string' }],
      ['lookup-to-text', F.lookup, { type: 'string' }],
      ['rel-to-text', F.rel, { type: 'string' }],
      ['rel-expression', F.rel, { property: { expression: `={${F.title}}` } }],
      ['rollup-to-text', F.rollup, { type: 'string' }],
      ['link-to-text', F.link, { type: 'string' }],
      ['link-repoint', F.link, { property: { foreignSheetId: OTHER_PLAIN } }],
      ['lookup-repoint', F.lookup, { property: { linkFieldId: F.link2, targetFieldId: `${FOREIGN_FIELD}_${OTHER_PLAIN.slice(-6)}`, foreignSheetId: OTHER_PLAIN } }],
    ]
    for (const [form, fieldId, body] of patches) {
      cases.push({ key: `field-patch:${form}:${foreign}`, foreign, run: () => http(admin, 'patch', `/api/multitable/fields/${fieldId}`, body) })
    }
    for (const field of ['lookup', 'rollup', 'link', 'formula', 'rel', 'chained'] as const) {
      cases.push({ key: `field-delete:${field}:${foreign}`, foreign, run: () => http(admin, 'delete', `/api/multitable/fields/${F[field]}`) })
    }
    cases.push({
      key: `field-uncreate:lookup:${foreign}`, foreign,
      run: () => {
        world.revisions.push(revision({
          id: 'rev_aoi16_create_lookup', sheet_id: sheetId, entity_id: F.lookup, action: 'create',
          after: { name: 'Lookup', type: 'lookup', property: sourceFields(foreign)[2].property, order: 2 }, changed_keys: ['name', 'type', 'property', 'order'],
        }))
        return configRestore(admin, sheetId, 'rev_aoi16_create_lookup', 'uncreate')
      },
    })
    // The formula over the lookup was deleted earlier, then the lookup: the undelete recreates the formula.
    cases.push({
      key: `field-undelete:formula:${foreign}`, foreign,
      run: () => {
        const formula = sourceFields(foreign)[3]
        const lookup = sourceFields(foreign)[2]
        world.fields = world.fields.filter((f) => f.id !== formula.id && f.id !== lookup.id)
        world.revisions.push(revision({
          id: 'rev_aoi16_delete_lookup', sheet_id: sheetId, entity_id: lookup.id, action: 'delete', created_at: '2026-12-01T00:00:02.000Z',
          before: { name: lookup.name, type: lookup.type, property: lookup.property, order: lookup.order }, changed_keys: ['name', 'type', 'property', 'order'],
        }))
        world.revisions.push(revision({
          id: 'rev_aoi16_delete_formula', sheet_id: sheetId, entity_id: formula.id, action: 'delete', created_at: '2026-12-01T00:00:01.000Z',
          before: { name: formula.name, type: formula.type, property: formula.property, order: formula.order }, changed_keys: ['name', 'type', 'property', 'order'],
        }))
        return configRestore(admin, sheetId, 'rev_aoi16_delete_formula', 'undelete')
      },
    })
  }
  return cases
}

const CASES = buildCases()

async function observe(testCase: Case): Promise<Observation> {
  world = worldOf(testCase.foreign)
  recorder.statements = []
  recorder.answer = answer
  try {
    const result = await testCase.run()
    return canonical(stabilize({ result, statements: recorder.statements })) as Observation
  } finally {
    recorder.statements = []
  }
}

const ENV_KEYS = [SWITCH, 'MULTITABLE_ENABLE_CONFIG_UNCREATE', 'MULTITABLE_ENABLE_CONFIG_UNDELETE', 'RESTORE_PREVIEW_SECRET'] as const
const priorEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
function setEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}
function setSwitch(value: string | undefined): void {
  setEnv(SWITCH, value)
}

const captured: Record<string, Observation> = {}
let baseline: Record<string, Observation> = {}

beforeAll(async () => {
  for (const user of Object.values(USERS)) {
    rbacState.admin[user.id] = user.admin
    rbacState.perms[user.id] = [...user.perms]
  }
  setEnv('MULTITABLE_ENABLE_CONFIG_UNCREATE', 'true')
  setEnv('MULTITABLE_ENABLE_CONFIG_UNDELETE', 'true')
  setEnv('RESTORE_PREVIEW_SECRET', PREVIEW_SECRET)
  univerMeta = await import('../../src/routes/univer-meta')
  dashboard = await import('../../src/routes/dashboard')
  sample = await import('../../src/routes/automation-test-run-sample')
  if (!CAPTURE_TARGET) baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Record<string, Observation>
}, 180_000)

afterEach(() => {
  setSwitch(priorEnv[SWITCH])
})

afterAll(() => {
  for (const key of ENV_KEYS) setEnv(key, priorEnv[key])
  if (CAPTURE_TARGET) writeFileSync(CAPTURE_TARGET, `${JSON.stringify(canonical(captured), null, 2)}\n`, 'utf8')
})

const isMirrorRegistryRead = (statement: { sql: string; params: unknown[] }) =>
  statement.sql.includes(REGISTRY_TABLE) && statement.params[1] === MIRROR_PLUGIN

describe('AOI-16 mirror fence — chart data, the test-run sample and field schema edits where the fence does not apply', () => {
  it.runIf(Boolean(CAPTURE_TARGET))('capture: records every case with the switch unset', async () => {
    setSwitch(undefined)
    for (const testCase of CASES) captured[testCase.key] = await observe(testCase)
    expect(Object.keys(captured)).toHaveLength(CASES.length)
  }, 180_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('the capture holds exactly the cases this file runs, none of them a registry read', () => {
    expect(Object.keys(baseline).sort()).toEqual(CASES.map((testCase) => testCase.key).sort())
    for (const entry of Object.values(baseline)) expect(entry.statements.filter(isMirrorRegistryRead)).toEqual([])
  })

  const OFF_SPELLINGS: Array<[string, string | undefined]> = [
    ['unset', undefined], ['empty', ''], ['false', 'false'], ['leading blank', ' true'], ['trailing blank', 'true '],
    ['upper case', 'TRUE'], ['capitalized', 'True'], ['one', '1'], ['yes', 'yes'], ['on', 'on'],
  ]
  it.skipIf(Boolean(CAPTURE_TARGET)).each(OFF_SPELLINGS)('B1 switch %s: every result and statement equals the capture', async (_name, value) => {
    for (const testCase of CASES) {
      setSwitch(value)
      const observed = await observe(testCase)
      expect(JSON.stringify(observed), testCase.key).toBe(JSON.stringify(baseline[testCase.key]))
    }
  }, 240_000)
})
