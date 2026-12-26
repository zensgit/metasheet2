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
 * FIELD CREATE. POST /fields (a generated id, a caller-chosen new id, a caller-chosen id the sheet's config history
 * names, and an auto-number field without and with an `order`) is compared the same way with
 * tests/fixtures/attendance-mirror-fence-off-aoi16-field-create.json, captured with
 * `AOI16_CAPTURE_CREATE_BASELINE=<path>` on the commit that adds those cases, whose src that route is unchanged
 * in (B1c). The auto-number cases were added later and captured on the src of main before AOI-16; the cases captured
 * before stayed byte-identical.
 *
 * RE-RECORDED, both fixtures, when the sheet's field list got its tie-breaker (`id ASC`) and every writer that renumbers
 * fields began to take the sheet's field rows first (lockSheetFieldRows). Nothing else changed, except that this file's
 * world now answers the page's field list too, so `field-patch:rel-expression` runs its recompute to the end.
 *
 * Mock query, no database.
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import express from 'express'
import type { Request } from 'express'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ATTENDANCE_MIRROR_REGISTRY_SQL } from '../../src/multitable/attendance-mirror-access'
import { canonicalSheetFenceKey } from '../../src/multitable/canonical-sheet-fence'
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
  /** A promise a statement waits for before it is answered (none: answered at once). */
  hold: (_sql: string, _params: unknown[]): Promise<void> | undefined => undefined,
}))
vi.mock('../../src/integration/db/connection-pool', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/integration/db/connection-pool')>()
  const record = (tx: boolean) => async (sql: string, params: unknown[] = []) => {
    const text = sql.replace(/\s+/g, ' ').trim()
    recorder.statements.push({ sql: text, params: JSON.parse(JSON.stringify(params ?? [])) as unknown[], tx })
    const held = recorder.hold(text, params ?? [])
    if (held) await held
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
const CREATE_CAPTURE_TARGET = process.env.AOI16_CAPTURE_CREATE_BASELINE
const CREATE_BASELINE_PATH = join(__dirname, '..', 'fixtures', 'attendance-mirror-fence-off-aoi16-field-create.json')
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
/** The two statements the fix adds under enforcement besides the fence's own registry read (collapsed text). */
const FIELDS_SQL = 'SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC'
const FIELD_REVISIONS_SQL = "SELECT id, entity_id, action, before FROM meta_config_revisions WHERE sheet_id = $1 AND entity_type = 'field' ORDER BY created_at ASC, id ASC"
const FIELD_ID_HISTORY_SQL = "SELECT 1 FROM meta_config_revisions WHERE sheet_id = $1 AND entity_type = 'field' AND entity_id = $2 LIMIT 1"
/** The sheet's canonical write fence (canonical-sheet-fence.ts), taken by the field edits under enforcement. */
const FENCE_SQL = 'SELECT pg_advisory_xact_lock(hashtext($1))'
/** AOI-17: the field reads lock, one two-int4 key ('AT17', 1) all sheets share, and an un-create's read of the field's type. */
const FIELD_READS_LOCK = { sql: 'SELECT pg_advisory_xact_lock($1::int4, $2::int4)', params: [0x41543137, 1] }
/** The limit of the wait for that lock: the transaction reads its lock_timeout, sets 3000 (ms), takes the lock and puts back what
 *  it read. The world's transactions run with PRIOR_LOCK_TIMEOUT. */
const LOCK_TIMEOUT_READ = { sql: "SELECT current_setting('lock_timeout') AS lock_timeout", params: [] as unknown[] }
const lockTimeoutSet = (value: string) => ({ sql: "SELECT set_config('lock_timeout', $1, true)", params: [value] as unknown[] })
const PRIOR_LOCK_TIMEOUT = '7s'
/** The four statements of one acquisition, in order. */
const FIELD_READS_ACQUISITION = [LOCK_TIMEOUT_READ, lockTimeoutSet('3000'), FIELD_READS_LOCK, lockTimeoutSet(PRIOR_LOCK_TIMEOUT)]
const FIELD_TYPE_SQL = 'SELECT id, sheet_id, name, type, property, "order" FROM meta_fields WHERE id = $1'
const isSheetFence = (s: { sql: string; params: unknown[] }) => s.sql === FENCE_SQL
  && (['plain', 'derived', 'mirror', 'broken'] as const).some((foreign) => s.params[0] === canonicalSheetFenceKey(`sht_aoi16_source_${foreign}`))
/** A second well-formed mirror, of the organization ORG's own attendance project. */
const OWN_MIRROR = 'sheet_' + createHash('sha1').update(`${ORG}:attendance:attendance_report_records`).digest('hex').slice(0, 24)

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
  /** Revision ids the sheet's field history read does not return. */
  historyOmits?: string[]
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
  if (sql === LOCK_TIMEOUT_READ.sql) return [{ lock_timeout: PRIOR_LOCK_TIMEOUT }]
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
    const field = { id: String(p0), sheet_id: String(params[1]), name: String(params[2]), type: String(params[3]), property: JSON.parse(String(params[4])), order: Number(params[5]) }
    world.fields.push(field)
    return sql.includes(' RETURNING ') ? [{ id: field.id, name: field.name, type: field.type, property: JSON.parse(JSON.stringify(field.property)), order: field.order }] : []
  }
  if (sql === 'SELECT COALESCE(MAX("order"), -1) AS max_order FROM meta_fields WHERE sheet_id = $1') {
    const orders = world.fields.filter((f) => f.sheet_id === p0).map((f) => f.order)
    return [{ max_order: orders.length > 0 ? Math.max(...orders) : -1 }]
  }
  if (sql === 'SELECT id, name, type, property, "order" FROM meta_fields WHERE id = $1') {
    return world.fields.filter((f) => f.id === p0)
      .map((f) => ({ id: f.id, name: f.name, type: f.type, property: JSON.parse(JSON.stringify(f.property)), order: f.order }))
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
  if (sql === FIELD_REVISIONS_SQL) {
    return world.revisions.filter((r) => r.sheet_id === p0 && r.entity_type === 'field' && !(world.historyOmits ?? []).includes(r.id))
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
      .map((r) => ({ id: r.id, entity_id: r.entity_id, action: r.action, before: JSON.parse(JSON.stringify(r.before)) }))
  }
  if (sql === FIELD_ID_HISTORY_SQL) {
    return world.revisions.some((r) => r.sheet_id === p0 && r.entity_type === 'field' && r.entity_id === params[1]) ? [{ '?column?': 1 }] : []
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

/** `naming`: the organization a request names in its headers, query and body (never a claim). */
type Session = { user: UserKey; org: string | undefined; naming?: string }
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

async function http(session: Session, method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: unknown, headers: Record<string, string> = {}) {
  pinned.setApp(appFor(session))
  const agent = request(pinned.url())
  const call = (method === 'get' ? agent.get(path) : method === 'post' ? agent.post(path) : method === 'patch' ? agent.patch(path) : agent.delete(path))
    .set(headers)
  const res = body === undefined ? await call : await call.send(body as object)
  return { status: res.status, contentType: String(res.headers['content-type'] ?? ''), body: res.text }
}

const sessionReq = (session: Session, naming?: string) => ({
  user: { id: USERS[session.user].id, roles: USERS[session.user].admin ? ['admin'] : [], perms: [...USERS[session.user].perms] },
  ...(session.org !== undefined ? { authenticatedTenantId: session.org } : {}),
  headers: naming ? { 'x-tenant-id': naming, 'x-org-id': naming } : {},
  query: naming ? { tenantId: naming, orgId: naming } : {},
  body: naming ? { tenantId: naming, orgId: naming } : {},
  params: {},
  get: (name: string) => (naming && /^x-(tenant|org)-id$/i.test(name) ? naming : undefined),
}) as unknown as Request

/** Sessions of the mirror legs: another organization, no claim, the owning organization (also padded), and a
 *  session without the claim whose headers, query and body name the owning organization. */
const namingQuery = (session: Session) => (session.naming ? `?tenantId=${session.naming}&orgId=${session.naming}` : '')
const namingBody = (session: Session) => (session.naming ? { tenantId: session.naming, orgId: session.naming } : {})
const namingHeaders = (session: Session): Record<string, string> =>
  (session.naming ? { 'X-Tenant-Id': session.naming, 'X-Org-Id': session.naming } : {})
const MIRROR_SESSIONS: Record<string, Session> = {
  'admin:org': { user: 'admin', org: ORG },
  'reader:org': { user: 'reader', org: ORG },
  'admin:no-org': { user: 'admin', org: undefined },
  'admin:no-org-naming-owner': { user: 'admin', org: undefined, naming: OWNER_ORG },
  'admin:owner': { user: 'admin', org: OWNER_ORG },
  'reader:owner': { user: 'reader', org: OWNER_ORG },
  'admin:owner-padded': { user: 'admin', org: `  ${OWNER_ORG} ` },
}

/** What the case does, for the statements the fix may add under enforcement (B2, B3). */
type CaseKind = 'chart' | 'sample' | 'rename' | 'edit' | 'drop' | 'undelete' | 'create'
/** `world`: the world the case runs in, when it is not `worldOf(foreign)`. */
type Case = { key: string; foreign: Foreign; kind: CaseKind; run: () => Promise<unknown>; world?: () => World }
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
  return (['plain', 'derived'] as const).flatMap((foreign) => casesFor(foreign, SESSIONS, SESSIONS['admin:no-org']))
}

/** Every case of one world: the chart and sample cases for each of `sessions`, the field edits for `admin`. */
function casesFor(foreign: Foreign, sessions: Record<string, Session>, admin: Session): Case[] {
  const cases: Case[] = []
  {
    const sheetId = sourceOf(foreign)
    for (const [tag, session] of Object.entries(sessions)) {
      for (const groupBy of GROUP_BY) {
        cases.push({
          key: `chart-preview:${groupBy}:${tag}:${foreign}`, foreign, kind: 'chart',
          run: () => http(session, 'post', `/api/multitable/sheets/${sheetId}/charts/preview-data${namingQuery(session)}`, { ...chartBody(groupBy), ...namingBody(session) }, namingHeaders(session)),
        })
        cases.push({
          key: `chart-saved:${groupBy}:${tag}:${foreign}`, foreign, kind: 'chart',
          run: async () => {
            const service = dashboard.getDashboardService()
            const spy = vi.spyOn(service, 'getChart').mockResolvedValue(savedChart(foreign, groupBy) as never)
            try {
              return await http(session, 'get', `/api/multitable/sheets/${sheetId}/charts/${CHART}/data${namingQuery(session)}`, undefined, namingHeaders(session))
            } finally {
              spy.mockRestore()
            }
          },
        })
      }
      cases.push({
        key: `sample:${tag}:${foreign}`, foreign, kind: 'sample',
        run: () => sample.loadReadableAutomationSampleRecord(sessionReq(session, session.naming), (async (sql: string, params?: unknown[]) => {
          const text = sql.replace(/\s+/g, ' ').trim()
          recorder.statements.push({ sql: text, params: JSON.parse(JSON.stringify(params ?? [])) as unknown[], tx: false })
          const rows = recorder.answer(text, params ?? [])
          return { rows, rowCount: rows.length }
        }) as never, sheetId, RECORD),
      })
    }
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
      cases.push({
        key: `field-patch:${form}:${foreign}`, foreign, kind: form.startsWith('rename-') ? 'rename' : 'edit',
        run: () => http(admin, 'patch', `/api/multitable/fields/${fieldId}`, body),
      })
    }
    for (const field of ['lookup', 'rollup', 'link', 'formula', 'rel', 'chained'] as const) {
      cases.push({ key: `field-delete:${field}:${foreign}`, foreign, kind: 'drop', run: () => http(admin, 'delete', `/api/multitable/fields/${F[field]}`) })
    }
    cases.push({
      key: `field-uncreate:lookup:${foreign}`, foreign, kind: 'drop',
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
      key: `field-undelete:formula:${foreign}`, foreign, kind: 'undelete',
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

/** POST /fields on the source sheet: a generated id, a caller-chosen new id, and the formula's id, which the sheet's
 *  config history names (its delete revision). */
function createCasesFor(foreign: Foreign, admin: Session): Case[] {
  const sheetId = sourceOf(foreign)
  const post = (body: Record<string, unknown>) => http(admin, 'post', '/api/multitable/fields', { sheetId, type: 'string', ...body })
  return [
    { key: `field-create:generated-id:${foreign}`, foreign, kind: 'create', run: () => post({ name: 'Created text' }) },
    { key: `field-create:new-id:${foreign}`, foreign, kind: 'create', run: () => post({ id: 'fld_aoi16_created', name: 'Created text' }) },
    {
      key: `field-create:dropped-id:${foreign}`, foreign, kind: 'create',
      run: () => {
        const formula = sourceFields(foreign)[3]
        world.fields = world.fields.filter((f) => f.id !== formula.id)
        world.revisions.push(revision({
          id: 'rev_aoi16_delete_formula_create', sheet_id: sheetId, entity_id: formula.id, action: 'delete',
          before: { name: formula.name, type: formula.type, property: formula.property, order: formula.order }, changed_keys: ['name', 'type', 'property', 'order'],
        }))
        return post({ id: formula.id, name: 'Formula again' })
      },
    },
  ]
}

/** POST /fields of an auto-number field on the source sheet, with a generated id, without and with an `order`. */
function autoNumberCreateCasesFor(foreign: Foreign, admin: Session): Case[] {
  const sheetId = sourceOf(foreign)
  const post = (body: Record<string, unknown>) => http(admin, 'post', '/api/multitable/fields', { sheetId, type: 'autoNumber', ...body })
  return [
    { key: `field-create:auto-number:${foreign}`, foreign, kind: 'create', run: () => post({ name: 'Created number' }) },
    { key: `field-create:auto-number-order:${foreign}`, foreign, kind: 'create', run: () => post({ name: 'Created number', order: 1 }) },
  ]
}
const isAutoNumberCreate = (testCase: Case) => testCase.key.startsWith('field-create:auto-number')

const CREATE_CASES = (['plain', 'derived'] as const).flatMap((foreign) => [
  ...createCasesFor(foreign, SESSIONS['admin:no-org']), ...autoNumberCreateCasesFor(foreign, SESSIONS['admin:no-org']),
])

async function observe(testCase: Case): Promise<Observation> {
  world = testCase.world ? testCase.world() : worldOf(testCase.foreign)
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
const capturedCreate: Record<string, Observation> = {}
let createBaseline: Record<string, Observation> = {}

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
  if (!CREATE_CAPTURE_TARGET) createBaseline = JSON.parse(readFileSync(CREATE_BASELINE_PATH, 'utf8')) as Record<string, Observation>
}, 180_000)

afterEach(() => {
  setSwitch(priorEnv[SWITCH])
})

afterAll(() => {
  for (const key of ENV_KEYS) setEnv(key, priorEnv[key])
  if (CAPTURE_TARGET) writeFileSync(CAPTURE_TARGET, `${JSON.stringify(canonical(captured), null, 2)}\n`, 'utf8')
  if (CREATE_CAPTURE_TARGET) writeFileSync(CREATE_CAPTURE_TARGET, `${JSON.stringify(canonical(capturedCreate), null, 2)}\n`, 'utf8')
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

  it.runIf(Boolean(CREATE_CAPTURE_TARGET))('capture: records every field create case with the switch unset', async () => {
    setSwitch(undefined)
    for (const testCase of CREATE_CASES) capturedCreate[testCase.key] = await observe(testCase)
    expect(Object.keys(capturedCreate)).toHaveLength(CREATE_CASES.length)
  }, 180_000)

  it.skipIf(Boolean(CREATE_CAPTURE_TARGET))('the field create capture holds exactly the create cases this file runs, none of them a registry read', () => {
    expect(Object.keys(createBaseline).sort()).toEqual(CREATE_CASES.map((testCase) => testCase.key).sort())
    for (const entry of Object.values(createBaseline)) expect(entry.statements.filter(isMirrorRegistryRead)).toEqual([])
  })

  it.skipIf(Boolean(CREATE_CAPTURE_TARGET)).each(OFF_SPELLINGS)('B1c switch %s: every field create result and statement equals the capture', async (_name, value) => {
    for (const testCase of CREATE_CASES) {
      setSwitch(value)
      const observed = await observe(testCase)
      expect(JSON.stringify(observed), testCase.key).toBe(JSON.stringify(createBaseline[testCase.key]))
    }
  }, 240_000)

  /**
   * The statements of `observed` that are not the capture's, in order, when the capture's statements are a
   * subsequence of `observed` (null otherwise).
   */
  function addedStatements(captured: Observation, observed: Observation): Array<{ sql: string; params: unknown[] }> | null {
    const added: Array<{ sql: string; params: unknown[] }> = []
    let next = 0
    for (const statement of observed.statements) {
      if (next < captured.statements.length && JSON.stringify(statement) === JSON.stringify(captured.statements[next])) next += 1
      else added.push({ sql: statement.sql, params: statement.params })
    }
    return next === captured.statements.length ? added : null
  }
  /** What the fix may add under enforcement for a case of the plain or the derived-unregistered world. */
  function expectedAdded(testCase: Case): Array<{ sql: string; params: unknown[] }> {
    const sheetId = sourceOf(testCase.foreign)
    const fields = { sql: FIELDS_SQL, params: [sheetId] }
    const fence = { sql: FENCE_SQL, params: [canonicalSheetFenceKey(sheetId)] }
    const own = testCase.kind === 'sample' ? [fields]
      : testCase.kind === 'edit' || testCase.kind === 'drop' ? [fence, fields]
        : testCase.kind === 'undelete' ? [fence, fields, { sql: FIELD_REVISIONS_SQL, params: [sheetId] }]
          : []
    const registryRead = { sql: ATTENDANCE_MIRROR_REGISTRY_SQL, params: [[DERIVED], MIRROR_PLUGIN] }
    // An expression edit recomputes the records after its commit: the read check and the value lookup of that recompute
    // each ask about the sheet they read as well.
    const registry = testCase.foreign === 'derived' && testCase.kind !== 'rename'
      ? [registryRead, ...(testCase.key.startsWith('field-patch:rel-expression:') ? [registryRead, registryRead] : [])]
      : []
    // AOI-17: the source walk reads the field list of the foreign sheet the source's fields read (none for a rename),
    // and for a re-point also of the sheet the new target is on.
    const walk = testCase.kind === 'rename' ? [] : [
      { sql: FIELDS_SQL, params: [FOREIGN_SHEET[testCase.foreign]] },
      ...(/^field-patch:(link|lookup)-repoint:/.test(testCase.key) ? [{ sql: FIELDS_SQL, params: [OTHER_PLAIN] }] : []),
    ]
    // AOI-17: every type or property edit, drop, un-create and undelete here is of a link, lookup, rollup or formula field,
    // so each takes the field reads lock, with the limit of its wait set before it and the prior lock_timeout put back
    // after it; an un-create reads the field's type first, without a row lock.
    const typeRead = testCase.key.startsWith('field-uncreate:') ? [{ sql: FIELD_TYPE_SQL, params: [F.lookup] }] : []
    const reads = testCase.kind === 'edit' || testCase.kind === 'drop' || testCase.kind === 'undelete' ? FIELD_READS_ACQUISITION : []
    return [...own, ...walk, ...registry, ...typeRead, ...reads]
  }
  /** The capture's read of a deleted field's row; a FOR UPDATE on it under enforcement would show as `locked` (AOI-17 round 5c: none). */
  const DROP_READ_SQL = 'SELECT id, sheet_id, name, type, property, "order" FROM meta_fields WHERE id = $1'
  function withDropReadUnlocked(observed: Observation, isDelete: boolean): { comparable: Observation; locked: boolean } {
    if (!isDelete) return { comparable: observed, locked: false }
    let locked = false
    const statements = observed.statements.map((statement) => {
      if (statement.sql !== `${DROP_READ_SQL} FOR UPDATE`) return statement
      locked = true
      return { ...statement, sql: DROP_READ_SQL }
    })
    return { comparable: { ...observed, statements }, locked }
  }
  const sortedJson = (list: unknown[]) => list.map((item) => JSON.stringify(item)).sort()

  it.skipIf(Boolean(CREATE_CAPTURE_TARGET))('B2c switch on: a create with a generated id or a new caller-chosen id equals the capture, the chosen id adding the sheet fence and one config history read; the id the history names is refused 403 FORBIDDEN with no write', async () => {
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const testCase of CREATE_CASES) {
      setSwitch('true')
      const observed = await observe(testCase)
      const sheetId = sourceOf(testCase.foreign)
      const chosen = !testCase.key.startsWith('field-create:generated-id:') && !isAutoNumberCreate(testCase)
      // An auto-number create (generated id) adds the field edit fence only.
      const extra = chosen
        ? [{ sql: FENCE_SQL, params: [canonicalSheetFenceKey(sheetId)] }, { sql: FIELD_ID_HISTORY_SQL, params: [sheetId, testCase.key.startsWith('field-create:new-id:') ? 'fld_aoi16_created' : F.formula] }]
        : isAutoNumberCreate(testCase) ? [{ sql: FENCE_SQL, params: [canonicalSheetFenceKey(sheetId)] }] : []
      if (testCase.key.startsWith('field-create:dropped-id:')) {
        const result = observed.result as { status: number; body: string }
        seen[testCase.key] = {
          status: result.status, body: result.body,
          writes: observed.statements.some((s) => /^(UPDATE|INSERT INTO|DELETE FROM) meta_/.test(s.sql)),
          extra: sortedJson(observed.statements.filter((s) => isSheetFence(s) || s.sql === FIELD_ID_HISTORY_SQL).map(({ sql, params }) => ({ sql, params }))),
        }
        expected[testCase.key] = {
          status: 403, body: JSON.stringify({ ok: false, error: { code: 'FORBIDDEN', message: 'Insufficient permissions' } }), writes: false, extra: sortedJson(extra),
        }
        continue
      }
      const added = addedStatements(createBaseline[testCase.key], observed)
      seen[testCase.key] = { result: JSON.stringify(observed.result), added: added && sortedJson(added) }
      expected[testCase.key] = { result: JSON.stringify(createBaseline[testCase.key].result), added: sortedJson(extra) }
    }
    expect(seen).toEqual(expected)
  }, 240_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('B2 switch on, plain foreign sheets: every result equals the capture; the statements are the capture\'s plus at most the sheet fence and the field list (and for an undelete the field revisions) of the sheet, the field list of each sheet its fields read, and for an edit, drop, un-create or undelete of a link, lookup, rollup or formula field the field reads lock and the three lock_timeout statements around it (an un-create reading the field\'s type first); no field row is locked for it (AOI-17)', async () => {
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const testCase of CASES.filter((c) => c.foreign === 'plain')) {
      setSwitch('true')
      const { comparable, locked } = withDropReadUnlocked(await observe(testCase), testCase.key.startsWith('field-delete:'))
      const added = addedStatements(baseline[testCase.key], comparable)
      seen[testCase.key] = { result: JSON.stringify(comparable.result), added: added && sortedJson(added), locked }
      expected[testCase.key] = { result: JSON.stringify(baseline[testCase.key].result), added: sortedJson(expectedAdded(testCase)), locked: false }
    }
    expect(seen).toEqual(expected)
  }, 240_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('B3 switch on, a derived-shape foreign sheet nobody registered: every result equals the capture; exactly one registry read more than B2 (none for a rename, three for an expression edit, whose recompute asks twice)', async () => {
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const testCase of CASES.filter((c) => c.foreign === 'derived')) {
      setSwitch('true')
      const { comparable, locked } = withDropReadUnlocked(await observe(testCase), testCase.key.startsWith('field-delete:'))
      const added = addedStatements(baseline[testCase.key], comparable)
      seen[testCase.key] = { result: JSON.stringify(comparable.result), added: added && sortedJson(added), locked }
      expected[testCase.key] = { result: JSON.stringify(baseline[testCase.key].result), added: sortedJson(expectedAdded(testCase)), locked: false }
    }
    expect(seen).toEqual(expected)
  }, 240_000)

  it.skipIf(Boolean(CAPTURE_TARGET) || Boolean(CREATE_CAPTURE_TARGET))('B4 switch on, plain and derived foreign sheets, the writer fence off and on: an edit, drop, un-create, undelete or create of a link, lookup, rollup or formula field (a create with an id or without) takes the field reads lock once, after the sheet\'s fence, the lock_timeout read and set to 3000 right before it and put back right after it (no other statement sets it), with no row locked or written before it (NOWAIT included: with the writer fence on, the link fence plan of a drop, an un-create or a link undelete locks its rows after it) and no fence of a sheet not yet fenced after it; a rename, a reorder, a plain property edit and a create of a plain or auto-number field take none (AOI-17)', async () => {
    const isReads = (s: { sql: string; params: unknown[] }) => s.sql === FIELD_READS_LOCK.sql && JSON.stringify(s.params) === JSON.stringify(FIELD_READS_LOCK.params)
    const ROW = /\bFOR (UPDATE|NO KEY UPDATE|SHARE|KEY SHARE)\b|^(UPDATE|INSERT INTO|DELETE FROM) /
    const readerCreate = (foreign: Foreign, key: string, body: Record<string, unknown>): Case => ({
      key: `field-create:${key}:${foreign}`, foreign, kind: 'create',
      run: () => http(SESSIONS['admin:no-org'], 'post', '/api/multitable/fields', { sheetId: sourceOf(foreign), ...body }),
    })
    const plainEdit = (foreign: Foreign, key: string, body: Record<string, unknown>): Case => ({
      key: `field-patch:${key}:${foreign}`, foreign, kind: 'rename',
      run: () => http(SESSIONS['admin:no-org'], 'patch', `/api/multitable/fields/${F.title}`, body),
    })
    const cases: Case[] = [
      ...CASES.filter((c) => c.kind !== 'chart' && c.kind !== 'sample' && (c.foreign === 'plain' || c.foreign === 'derived')),
      ...CREATE_CASES.filter((c) => !c.key.startsWith('field-create:dropped-id:')),
      ...(['plain', 'derived'] as const).flatMap((foreign) => [
        readerCreate(foreign, 'lookup-generated-id', { name: 'Created lookup', type: 'lookup', property: { linkFieldId: F.link, targetFieldId: FOREIGN_FIELD, foreignSheetId: FOREIGN_SHEET[foreign] } }),
        readerCreate(foreign, 'lookup-chosen-id', { id: 'fld_aoi16_created_lookup', name: 'Created lookup', type: 'lookup', property: { linkFieldId: F.link, targetFieldId: FOREIGN_FIELD, foreignSheetId: FOREIGN_SHEET[foreign] } }),
        readerCreate(foreign, 'formula-generated-id', { name: 'Created formula', type: 'formula', property: { expression: `={${F.title}}` } }),
        readerCreate(foreign, 'link-generated-id', { name: 'Created link', type: 'link', property: { foreignSheetId: FOREIGN_SHEET[foreign] } }),
        {
          key: `field-undelete:link:${foreign}`, foreign, kind: 'undelete',
          run: () => {
            const link = sourceFields(foreign).find((field) => field.id === F.link)!
            world.fields = world.fields.filter((field) => field.id !== link.id)
            world.revisions.push(revision({
              id: 'rev_aoi17_delete_link', sheet_id: sourceOf(foreign), entity_id: link.id, action: 'delete',
              before: { name: link.name, type: link.type, property: link.property, order: link.order }, changed_keys: ['name', 'type', 'property', 'order'],
            }))
            return configRestore(SESSIONS['admin:no-org'], sourceOf(foreign), 'rev_aoi17_delete_link', 'undelete')
          },
        } as Case,
        plainEdit(foreign, 'title-reorder', { order: 5 }),
        plainEdit(foreign, 'title-property', { property: {} }),
      ]),
    ]
    const takesIt = (testCase: Case) => testCase.kind === 'edit' || testCase.kind === 'drop' || testCase.kind === 'undelete'
      || /^field-create:(lookup|formula|link)-/.test(testCase.key)
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    const priorWriterFence = process.env.MULTITABLE_ENABLE_WRITER_FENCE
    try {
      for (const writerFence of ['off', 'on'] as const) {
        setEnv('MULTITABLE_ENABLE_WRITER_FENCE', writerFence === 'on' ? 'true' : undefined)
        for (const testCase of cases) {
          setSwitch('true')
          const statements = (await observe(testCase)).statements
          const at = statements.findIndex(isReads)
          const fenced = new Set(statements.slice(0, Math.max(at, 0)).filter(isSheetFence).map((s) => String(s.params[0])))
          const key = `${writerFence}:${testCase.key}`
          seen[key] = at < 0
            ? { reads: 0 }
            : {
              reads: statements.filter(isReads).length,
              around: statements.slice(Math.max(at - 2, 0), at + 2).map(({ sql, params }) => ({ sql, params })),
              lockTimeouts: statements.filter((s) => /lock_timeout/.test(s.sql)).length,
              ownFenceFirst: fenced.has(canonicalSheetFenceKey(sourceOf(testCase.foreign))),
              rowsBefore: statements.slice(0, at).filter((s) => ROW.test(s.sql) && !/\bNOWAIT\s*$/.test(s.sql)).map((s) => s.sql.replace(/\s+/g, ' ').slice(0, 60)),
              nowaitBefore: statements.slice(0, at).filter((s) => /\bNOWAIT\s*$/.test(s.sql)).length,
              newFenceAfter: statements.slice(at + 1).filter((s) => isSheetFence(s) && !fenced.has(String(s.params[0]))).length,
            }
          expected[key] = takesIt(testCase) ? { reads: 1, around: FIELD_READS_ACQUISITION, lockTimeouts: 3, ownFenceFirst: true, rowsBefore: [], nowaitBefore: 0, newFenceAfter: 0 } : { reads: 0 }
        }
      }
    } finally {
      setEnv('MULTITABLE_ENABLE_WRITER_FENCE', priorWriterFence)
    }
    expect(seen).toEqual(expected)
  }, 600_000)
})

/** The field values of the source sheet that come from the foreign sheet, as the fixture stores them. */
const DERIVED_FIELDS = ['formula', 'lookup', 'rel', 'chained', 'rollup'] as const
const STORED_DERIVED = ['stored formula value', 'stored lookup value', 'stored relation value', 'stored chained value', 'stored rollup value']
const OWNER_TAGS = new Set(['admin:owner', 'reader:owner', 'admin:owner-padded'])
const REFUSAL = JSON.stringify({ ok: false, error: { code: 'FORBIDDEN', message: 'Insufficient permissions' } })
const WRITE = /^(UPDATE|INSERT INTO|DELETE FROM) meta_/

/** Field edits beyond the captured ones: a lookup re-saved unchanged, and an undelete of the formula while its lookup is live. */
function extraEditCases(foreign: Foreign, admin: Session): Case[] {
  const sheetId = sourceOf(foreign)
  return [
    {
      key: `field-patch:lookup-resave:${foreign}`, foreign, kind: 'edit',
      run: () => http(admin, 'patch', `/api/multitable/fields/${F.lookup}`, { property: sourceFields(foreign)[2].property }),
    },
    {
      key: `field-patch:formula-expression:${foreign}`, foreign, kind: 'edit',
      run: () => http(admin, 'patch', `/api/multitable/fields/${F.formula}`, { property: { expression: `={${F.title}}` } }),
    },
    {
      key: `field-undelete:formula-input-live:${foreign}`, foreign, kind: 'undelete',
      run: () => {
        const formula = sourceFields(foreign)[3]
        world.fields = world.fields.filter((f) => f.id !== formula.id)
        world.revisions.push(revision({
          id: 'rev_aoi16_delete_formula_only', sheet_id: sheetId, entity_id: formula.id, action: 'delete',
          before: { name: formula.name, type: formula.type, property: formula.property, order: formula.order }, changed_keys: ['name', 'type', 'property', 'order'],
        }))
        return configRestore(admin, sheetId, 'rev_aoi16_delete_formula_only', 'undelete')
      },
    },
  ]
}

/** Undeletes read against the sheet's field history, and field creates. */
function historyEditCases(foreign: Foreign, admin: Session): Case[] {
  const sheetId = sourceOf(foreign)
  const fields = sourceFields(foreign)
  const [, link, lookup, formula, , , , rollup] = fields
  const def = (field: FieldRow, property: Record<string, unknown> = field.property) => ({ name: field.name, type: field.type, property, order: field.order })
  const keys = ['name', 'type', 'property', 'order']
  /** A lookup and a rollup that resolve their foreign sheet through the link only. */
  const viaLink = { lookup: { linkFieldId: F.link, targetFieldId: FOREIGN_FIELD }, rollup: { linkFieldId: F.link, targetFieldId: FOREIGN_FIELD, aggregation: 'count' } }
  const undelete = (key: string, prepare: () => void, revisionId: string): Case => ({
    key: `${key}:${foreign}`, foreign, kind: 'undelete',
    run: () => {
      prepare()
      return configRestore(admin, sheetId, revisionId, 'undelete')
    },
  })
  return [
    // The formula was deleted, then its lookup; then a text field is created as shown.
    undelete('field-undelete:formula-input-id-taken', () => {
      world.fields = world.fields.filter((f) => f.id !== formula.id && f.id !== lookup.id)
      world.fields.push({ ...lookup, name: 'Text again', type: 'string', property: {} })
      world.revisions.push(
        revision({ id: 'rev_aoi16_h_delete_formula', sheet_id: sheetId, entity_id: formula.id, action: 'delete', created_at: '2026-12-01T00:00:01.000Z', before: def(formula), changed_keys: keys }),
        revision({ id: 'rev_aoi16_h_delete_lookup', sheet_id: sheetId, entity_id: lookup.id, action: 'delete', created_at: '2026-12-01T00:00:02.000Z', before: def(lookup), changed_keys: keys }),
        revision({ id: 'rev_aoi16_h_create_text', sheet_id: sheetId, entity_id: lookup.id, action: 'create', created_at: '2026-12-01T00:00:03.000Z', after: { name: 'Text again', type: 'string', property: {}, order: lookup.order }, changed_keys: keys }),
      )
    }, 'rev_aoi16_h_delete_formula'),
    // The formula was deleted, then its lookup was retyped to text.
    undelete('field-undelete:formula-input-retyped-after', () => {
      world.fields = world.fields.filter((f) => f.id !== formula.id)
        .map((f) => (f.id === lookup.id ? { ...f, type: 'string', property: {} } : f))
      world.revisions.push(
        revision({ id: 'rev_aoi16_h_retype_formula', sheet_id: sheetId, entity_id: formula.id, action: 'delete', created_at: '2026-12-01T00:00:01.000Z', before: def(formula), changed_keys: keys }),
        revision({ id: 'rev_aoi16_h_retype_lookup', sheet_id: sheetId, entity_id: lookup.id, action: 'update', created_at: '2026-12-01T00:00:02.000Z', before: { type: lookup.type, property: lookup.property }, after: { type: 'string', property: {} }, changed_keys: ['type', 'property'] }),
      )
    }, 'rev_aoi16_h_retype_formula'),
    // The formula was deleted with its lookup live; the field history read does not return the delete revision.
    undelete('field-undelete:delete-revision-not-in-history', () => {
      world.fields = world.fields.filter((f) => f.id !== formula.id)
      world.revisions.push(
        revision({ id: 'rev_aoi16_h_unlisted_formula', sheet_id: sheetId, entity_id: formula.id, action: 'delete', created_at: '2026-12-01T00:00:01.000Z', before: def(formula), changed_keys: keys }),
      )
      world.historyOmits = ['rev_aoi16_h_unlisted_formula']
    }, 'rev_aoi16_h_unlisted_formula'),
    // The lookup was deleted first, then the formula over it.
    undelete('field-undelete:formula-input-gone-first', () => {
      world.fields = world.fields.filter((f) => f.id !== formula.id && f.id !== lookup.id)
      world.revisions.push(
        revision({ id: 'rev_aoi16_h_first_lookup', sheet_id: sheetId, entity_id: lookup.id, action: 'delete', created_at: '2026-12-01T00:00:01.000Z', before: def(lookup), changed_keys: keys }),
        revision({ id: 'rev_aoi16_h_then_formula', sheet_id: sheetId, entity_id: formula.id, action: 'delete', created_at: '2026-12-01T00:00:02.000Z', before: def(formula), changed_keys: keys }),
      )
    }, 'rev_aoi16_h_then_formula'),
    // A lookup over the link only, deleted, then the link.
    undelete('field-undelete:lookup-link-gone', () => {
      world.fields = world.fields.filter((f) => f.id !== lookup.id && f.id !== link.id)
      world.revisions.push(
        revision({ id: 'rev_aoi16_h_delete_lookup_l', sheet_id: sheetId, entity_id: lookup.id, action: 'delete', created_at: '2026-12-01T00:00:01.000Z', before: def(lookup, viaLink.lookup), changed_keys: keys }),
        revision({ id: 'rev_aoi16_h_delete_link', sheet_id: sheetId, entity_id: link.id, action: 'delete', created_at: '2026-12-01T00:00:02.000Z', before: def(link), changed_keys: keys }),
      )
    }, 'rev_aoi16_h_delete_lookup_l'),
    // A rollup, deleted, then the link.
    undelete('field-undelete:rollup-link-gone', () => {
      world.fields = world.fields.filter((f) => f.id !== rollup.id && f.id !== link.id)
      world.revisions.push(
        revision({ id: 'rev_aoi16_h_delete_rollup', sheet_id: sheetId, entity_id: rollup.id, action: 'delete', created_at: '2026-12-01T00:00:01.000Z', before: def(rollup, viaLink.rollup), changed_keys: keys }),
        revision({ id: 'rev_aoi16_h_delete_link_r', sheet_id: sheetId, entity_id: link.id, action: 'delete', created_at: '2026-12-01T00:00:02.000Z', before: def(link), changed_keys: keys }),
      )
    }, 'rev_aoi16_h_delete_rollup'),
    // Control: the same lookup deleted while its link stays.
    undelete('field-undelete:lookup-link-live', () => {
      world.fields = world.fields.filter((f) => f.id !== lookup.id)
      world.revisions.push(
        revision({ id: 'rev_aoi16_h_delete_lookup_only', sheet_id: sheetId, entity_id: lookup.id, action: 'delete', created_at: '2026-12-01T00:00:01.000Z', before: def(lookup, viaLink.lookup), changed_keys: keys }),
      )
    }, 'rev_aoi16_h_delete_lookup_only'),
    ...createCasesFor(foreign, admin).filter((c) => !c.key.startsWith('field-create:generated-id:')),
  ]
}

/** Status and body of an HTTP result (the execute leg of a config restore), with its writes, and whether the sheet's
 *  fence came before the transaction's first field list or config history read (or alone, when it read none). */
function editOutcome(observation: Observation) {
  const result = observation.result as { status?: number; body?: string; execute?: { status: number; body: string } }
  const reply = result.execute ?? (result as { status: number; body: string })
  const fenceAt = observation.statements.findIndex((s) => s.tx && isSheetFence(s))
  const readAt = observation.statements.findIndex((s) => s.tx && (s.sql === FIELDS_SQL || s.sql === FIELD_ID_HISTORY_SQL))
  return {
    status: reply.status, refusal: reply.body === REFUSAL, writes: observation.statements.some((s) => WRITE.test(s.sql)),
    fenceFirst: fenceAt >= 0 && (readAt < 0 || fenceAt < readAt),
  }
}

describe('AOI-16 mirror fence — under enforcement, chart data, the test-run sample and field edits read the mirror verdict', () => {
  const chartRows = (observation: Observation) => {
    const body = JSON.parse(String((observation.result as { body: string }).body)) as { dataPoints?: Array<{ label: string }>; metadata?: { restricted?: boolean } }
    return { restricted: body.metadata?.restricted === true, labels: (body.dataPoints ?? []).map((point) => point.label).sort() }
  }
  const storedIn = (text: string) => STORED_DERIVED.filter((value) => text.includes(value))

  it.each(['mirror', 'broken'] as const)('C1 %s: a chart over a field that reads the foreign sheet answers like a chart over a hidden field, unless the session is the mirror\'s own organization', async (foreign) => {
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const testCase of casesFor(foreign, MIRROR_SESSIONS, MIRROR_SESSIONS['admin:org']).filter((c) => c.kind === 'chart')) {
      setSwitch('true')
      const observed = await observe(testCase)
      const parts = testCase.key.split(':')
      const groupBy = parts[1]
      const tag = parts.slice(2, -1).join(':')
      const derived = (DERIVED_FIELDS as readonly string[]).includes(groupBy)
      const kept = !derived || (foreign === 'mirror' && OWNER_TAGS.has(tag))
      seen[testCase.key] = { ...chartRows(observed), stored: storedIn(String((observed.result as { body: string }).body)) }
      const label = groupBy === 'title' ? 'synthetic title' : groupBy === 'plain' ? 'stored plain value'
        : STORED_DERIVED[(DERIVED_FIELDS as readonly string[]).indexOf(groupBy)]
      expected[testCase.key] = kept
        ? { restricted: false, labels: [label], stored: derived ? [label] : [] }
        : { restricted: true, labels: [], stored: [] }
    }
    expect(seen).toEqual(expected)
  }, 240_000)

  it.each(['mirror', 'broken'] as const)('C2 %s: the test-run sample leaves out the fields that read the foreign sheet, unless the session is the mirror\'s own organization', async (foreign) => {
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    const all = Object.values(F).sort()
    for (const testCase of casesFor(foreign, MIRROR_SESSIONS, MIRROR_SESSIONS['admin:org']).filter((c) => c.kind === 'sample')) {
      setSwitch('true')
      const observed = await observe(testCase)
      const tag = testCase.key.slice('sample:'.length, -(foreign.length + 1))
      const result = observed.result as { ok: boolean; sampleRecord?: { data: Record<string, unknown> } }
      seen[testCase.key] = { ok: result.ok, keys: Object.keys(result.sampleRecord?.data ?? {}).sort() }
      const kept = foreign === 'mirror' && OWNER_TAGS.has(tag)
      expected[testCase.key] = { ok: true, keys: kept ? all : all.filter((id) => !DERIVED_FIELDS.some((name) => F[name] === id)) }
    }
    expect(seen).toEqual(expected)
  }, 240_000)

  /** The outcome of every edit form for one world and one editor, and what is expected of it under enforcement. */
  async function editOutcomes(foreign: 'mirror' | 'broken', admin: Session) {
    const refused = new Set([
      'field-patch:formula-to-text', 'field-patch:lookup-to-text', 'field-patch:rel-to-text', 'field-patch:rel-expression',
      'field-patch:rollup-to-text', 'field-patch:link-to-text', 'field-patch:link-repoint', 'field-patch:lookup-repoint',
      'field-delete:lookup', 'field-delete:link', 'field-delete:rel', 'field-uncreate:lookup', 'field-undelete:formula',
      'field-patch:formula-expression', 'field-undelete:formula-input-id-taken', 'field-undelete:lookup-link-gone',
      'field-undelete:rollup-link-gone', 'field-create:dropped-id', 'field-undelete:formula-input-gone-first',
      'field-undelete:formula-input-retyped-after', 'field-undelete:delete-revision-not-in-history',
    ])
    const unfenced = new Set(['field-patch:rename-title', 'field-patch:rename-formula'])
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    const cases = [...casesFor(foreign, {}, admin), ...extraEditCases(foreign, admin), ...historyEditCases(foreign, admin)]
    for (const testCase of cases) {
      setSwitch('true')
      const outcome = editOutcome(await observe(testCase))
      const form = testCase.key.slice(0, -(foreign.length + 1))
      seen[form] = outcome
      // The re-save names the foreign sheet as the lookup's target, which the lookup validation reads through the sheet
      // gates: only the mirror's own organization passes them (the refusal is that validation's own, not this one's).
      const ownsMirror = foreign === 'mirror' && admin.org === OWNER_ORG
      const passed = form.startsWith('field-create:') ? 201 : 200
      const outcomeOf = form === 'field-patch:lookup-resave' && !ownsMirror ? { status: 403, refusal: false, writes: false }
        : refused.has(form) ? { status: 403, refusal: true, writes: false } : { status: passed, refusal: false, writes: true }
      expected[form] = { ...outcomeOf, fenceFirst: !unfenced.has(form) }
    }
    return { seen, expected }
  }

  it.each([
    ['mirror', 'another organization', 'admin:org'],
    ['mirror', 'no claim', 'admin:no-org'],
    ['mirror', 'the owning organization', 'admin:owner'],
    ['broken', 'the organization the row names', 'admin:owner'],
  ] as const)('C3 %s, %s: an edit after which a field no longer reads the foreign sheet is refused 403 FORBIDDEN with no write; the others go through', async (foreign, _who, tag) => {
    const { seen, expected } = await editOutcomes(foreign, MIRROR_SESSIONS[tag])
    expect(seen).toEqual(expected)
  }, 240_000)

  it('C4 switch off, the same worlds: every one of those charts, samples and edits goes through as before', async () => {
    const seen: Record<string, unknown> = {}
    for (const foreign of ['mirror', 'broken'] as const) {
      const admin = MIRROR_SESSIONS['admin:org']
      for (const testCase of [...casesFor(foreign, MIRROR_SESSIONS, admin), ...extraEditCases(foreign, admin), ...historyEditCases(foreign, admin)]) {
        setSwitch(undefined)
        const observed = await observe(testCase)
        if (testCase.kind === 'chart') seen[testCase.key] = chartRows(observed).restricted
        else if (testCase.kind === 'sample') seen[testCase.key] = Object.keys((observed.result as { sampleRecord?: { data: object } }).sampleRecord?.data ?? {}).length
        else seen[testCase.key] = editOutcome(observed).status
        expect(observed.statements.filter(isMirrorRegistryRead), testCase.key).toEqual([])
        expect(observed.statements.filter((s) => isSheetFence(s) || s.sql === FIELD_ID_HISTORY_SQL || s.sql === FIELD_REVISIONS_SQL), testCase.key).toEqual([])
      }
    }
    const values = Object.entries(seen)
    expect(values.filter(([key, v]) => key.startsWith('chart-') && v !== false)).toEqual([])
    expect(values.filter(([key, v]) => key.startsWith('sample:') && v !== Object.keys(F).length)).toEqual([])
    expect(values.filter(([key, v]) => key.startsWith('field-create:') && v !== 201)).toEqual([])
    expect(values.filter(([key, v]) => key.startsWith('field-') && !key.startsWith('field-create:') && v !== 200)).toEqual([])
  }, 240_000)
})

/** Fields of the two-mirror world: a link to OWN_MIRROR and a lookup of it, both on the source sheet of the mirror world. */
const OWN = { link: 'fld_aoi16_own_link', lookup: 'fld_aoi16_own_lookup', target: 'fld_aoi16_own_target', record: 'rec_aoi16_own' } as const

/** The mirror world, with a second mirror (ORG's own) read by a lookup, and the formula over both lookups: the lookup of
 *  ORG's mirror first. */
function twoMirrorWorld(): World {
  const w = worldOf('mirror')
  const sheetId = sourceOf('mirror')
  w.fields.push(
    { id: OWN.link, sheet_id: sheetId, name: 'Own link', type: 'link', property: { foreignSheetId: OWN_MIRROR }, order: 9 },
    { id: OWN.lookup, sheet_id: sheetId, name: 'Own lookup', type: 'lookup', property: { linkFieldId: OWN.link, targetFieldId: OWN.target, foreignSheetId: OWN_MIRROR }, order: 10 },
    { id: OWN.target, sheet_id: OWN_MIRROR, name: 'Target', type: 'string', property: {}, order: 0 },
  )
  const formula = w.fields.find((f) => f.id === F.formula) as FieldRow
  formula.property = { expression: `=CONCATENATE({${OWN.lookup}}, {${F.lookup}})` }
  Object.assign(w.records[0].data, { [OWN.link]: [OWN.record], [OWN.lookup]: 'stored own lookup value' })
  w.records.push({ id: OWN.record, sheet_id: OWN_MIRROR, version: 1, data: { [OWN.target]: 'synthetic own value' } })
  w.registry.push({ sheet_id: OWN_MIRROR, project_id: `${ORG}:attendance`, object_id: 'attendance_report_records', plugin_name: MIRROR_PLUGIN })
  return w
}

/** The mirror world with the lookup hidden from every caller (its property says hidden); the formula over it is not. */
function hiddenInputWorld(): World {
  const w = worldOf('mirror')
  const lookup = w.fields.find((f) => f.id === F.lookup) as FieldRow
  lookup.property = { ...lookup.property, hidden: true }
  return w
}

/** The world of `foreign` with a key on the row that is not a field of the sheet. */
const EXTRA_KEY = 'fld_aoi16_extra'
function extraKeyWorld(foreign: Foreign): World {
  const w = worldOf(foreign)
  w.records[0].data[EXTRA_KEY] = 'extra value'
  return w
}

const sampleQuery = (async (sql: string, params?: unknown[]) => {
  const text = sql.replace(/\s+/g, ' ').trim()
  recorder.statements.push({ sql: text, params: JSON.parse(JSON.stringify(params ?? [])) as unknown[], tx: false })
  const rows = recorder.answer(text, params ?? [])
  return { rows, rowCount: rows.length }
}) as never

describe('AOI-16 mirror fence — under enforcement, chart data and the test-run sample in further worlds', () => {
  const previewCase = (foreign: Foreign, session: Session, dataSource: Record<string, unknown>, world?: () => World): Case => ({
    key: 'preview', foreign, kind: 'chart', world,
    run: () => http(session, 'post', `/api/multitable/sheets/${sourceOf(foreign)}/charts/preview-data`, { type: 'bar', dataSource }),
  })
  const sampleCase = (foreign: Foreign, session: Session, world?: () => World): Case => ({
    key: 'sample', foreign, kind: 'sample', world,
    run: () => sample.loadReadableAutomationSampleRecord(sessionReq(session), sampleQuery, sourceOf(foreign), RECORD),
  })
  const restrictedOf = (observation: Observation) => {
    const body = JSON.parse(String((observation.result as { body: string }).body)) as { metadata?: { restricted?: boolean }; dataPoints?: Array<{ label: string }> }
    return { restricted: body.metadata?.restricted === true, labels: (body.dataPoints ?? []).map((p) => p.label).sort() }
  }
  const sampleKeys = (observation: Observation) =>
    Object.keys((observation.result as { sampleRecord?: { data: Record<string, unknown> } }).sampleRecord?.data ?? {}).sort()

  it.each(['mirror', 'broken'] as const)('C1a %s: a chart whose aggregation field reads the foreign sheet answers like a chart over a hidden field, unless the session is the mirror\'s own organization', async (foreign) => {
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    const aggregations = {
      'sum over the rollup': { function: 'sum', fieldId: F.rollup },
      'count over the formula': { function: 'count', fieldId: F.formula },
      'count over the chained formula': { function: 'count', fieldId: F.chained },
      'count over the plain formula': { function: 'count', fieldId: F.plain },
    }
    for (const tag of ['admin:org', 'reader:org', 'admin:no-org', 'admin:owner', 'reader:owner'] as const) {
      for (const [name, aggregation] of Object.entries(aggregations)) {
        setSwitch('true')
        const observed = await observe(previewCase(foreign, MIRROR_SESSIONS[tag], { groupByFieldId: F.title, aggregation }))
        seen[`${tag} ${name}`] = restrictedOf(observed).restricted
        expected[`${tag} ${name}`] = name !== 'count over the plain formula' && !(foreign === 'mirror' && OWNER_TAGS.has(tag))
      }
    }
    expect(seen).toEqual(expected)
  }, 240_000)

  it.each(['plain', 'mirror'] as const)('C2a %s: under enforcement the test-run sample holds only fields of the sheet; switch off, it answers as before', async (foreign) => {
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const tag of ['admin:org', 'admin:owner'] as const) {
      setSwitch('true')
      seen[`${tag} on`] = sampleKeys(await observe(sampleCase(foreign, MIRROR_SESSIONS[tag], () => extraKeyWorld(foreign))))
      const kept = foreign === 'plain' || OWNER_TAGS.has(tag)
      expected[`${tag} on`] = Object.values(F).filter((id) => kept || !DERIVED_FIELDS.some((name) => F[name] === id)).sort()
      setSwitch(undefined)
      seen[`${tag} off`] = sampleKeys(await observe(sampleCase(foreign, MIRROR_SESSIONS[tag], () => extraKeyWorld(foreign))))
      expected[`${tag} off`] = [...Object.values(F), EXTRA_KEY].sort()
    }
    expect(seen).toEqual(expected)
  }, 240_000)

  it('C5 two mirrors, the readable one first: a formula over both is withheld when either mirror is not readable; dropping either lookup is refused', async () => {
    const seen: Record<string, unknown> = {}
    const groupBy = { formula: F.formula, 'own lookup': OWN.lookup, lookup: F.lookup }
    for (const tag of ['admin:org', 'admin:owner'] as const) {
      for (const [name, fieldId] of Object.entries(groupBy)) {
        setSwitch('true')
        seen[`chart ${tag} ${name}`] = restrictedOf(await observe(previewCase('mirror', MIRROR_SESSIONS[tag], { groupByFieldId: fieldId, aggregation: { function: 'count' } }, twoMirrorWorld)))
      }
      setSwitch('true')
      seen[`sample ${tag}`] = sampleKeys(await observe(sampleCase('mirror', MIRROR_SESSIONS[tag], twoMirrorWorld)))
    }
    for (const fieldId of [F.lookup, OWN.lookup]) {
      setSwitch('true')
      const observed = await observe({ key: 'drop', foreign: 'mirror', kind: 'drop', world: twoMirrorWorld, run: () => http(MIRROR_SESSIONS['admin:org'], 'delete', `/api/multitable/fields/${fieldId}`) })
      seen[`drop ${fieldId === F.lookup ? 'lookup' : 'own lookup'}`] = editOutcome(observed)
    }
    const all = [...Object.values(F), OWN.link, OWN.lookup]
    const withheldFor = { 'admin:org': [F.formula, F.lookup, F.rel, F.chained, F.rollup], 'admin:owner': [F.formula, OWN.lookup] }
    const refusedDrop = { status: 403, refusal: true, writes: false, fenceFirst: true }
    expect(seen).toEqual({
      'chart admin:org formula': { restricted: true, labels: [] },
      'chart admin:org own lookup': { restricted: false, labels: ['stored own lookup value'] },
      'chart admin:org lookup': { restricted: true, labels: [] },
      'sample admin:org': all.filter((id) => !withheldFor['admin:org'].includes(id)).sort(),
      'chart admin:owner formula': { restricted: true, labels: [] },
      'chart admin:owner own lookup': { restricted: true, labels: [] },
      'chart admin:owner lookup': { restricted: false, labels: ['stored lookup value'] },
      'sample admin:owner': all.filter((id) => !withheldFor['admin:owner'].includes(id)).sort(),
      'drop lookup': refusedDrop,
      'drop own lookup': refusedDrop,
    })
  }, 240_000)

  it('C6 an input the caller cannot see: a visible formula over a hidden lookup of the mirror is withheld from another organization; the owning organization charts it', async () => {
    const seen: Record<string, unknown> = {}
    for (const tag of ['admin:org', 'reader:org', 'admin:owner'] as const) {
      setSwitch('true')
      seen[tag] = restrictedOf(await observe(previewCase('mirror', MIRROR_SESSIONS[tag], { groupByFieldId: F.formula, aggregation: { function: 'count' } }, hiddenInputWorld)))
    }
    expect(seen).toEqual({
      'admin:org': { restricted: true, labels: [] },
      'reader:org': { restricted: true, labels: [] },
      'admin:owner': { restricted: false, labels: ['stored formula value'] },
    })
  }, 240_000)
})

/**
 * The wait for the field reads lock (enterAttendanceMirrorFieldReadsLock). One wait lasts at most 3 s (a transaction-local
 * lock_timeout around the acquisition, then the setting that was in force); an edit that runs again because its field
 * changed meanwhile waits again. At most five edits of a process wait at a time; an edit that does not get the lock is
 * answered 503 FIELD_EDIT_BUSY with Retry-After 1 and writes nothing.
 */
describe('AOI-17 the field reads lock under enforcement: the limit of its wait, the answer 503 FIELD_EDIT_BUSY and the edits that wait at one time', () => {
  type Reply = { status: number; body: string; retryAfter: string | null }
  type Statement = { sql: string; params: unknown[] }
  /** `prepare` sets the world up (and previews a config restore); the edit itself is what it returns. `ok`: the status of the
   *  edit when it goes through. `failed`: the route's own answer to an unknown error. `write`: its first field write. */
  type Edit = { name: string; prepare: () => Promise<() => Promise<Reply>>; ok: number; failed: string; write: string }
  const BUSY: Reply = {
    status: 503, retryAfter: '1',
    body: JSON.stringify({ ok: false, error: { code: 'FIELD_EDIT_BUSY', message: 'Another field change is being saved. Try again in a moment.' } }),
  }
  const admin = SESSIONS['admin:no-org']
  const sheetId = sourceOf('plain')
  const KEYS = ['name', 'type', 'property', 'order']
  const isAcquisition = (s: Statement) => s.sql === FIELD_READS_LOCK.sql && JSON.stringify(s.params) === JSON.stringify(FIELD_READS_LOCK.params)
  const isStatement = (wanted: Statement) => (s: Statement) => s.sql === wanted.sql && JSON.stringify(s.params) === JSON.stringify(wanted.params)
  const ofTheWait = (s: Statement) => isAcquisition(s) || /lock_timeout/.test(s.sql)
  const pgError = (code: string, message: string) => Object.assign(new Error(message), { code })
  const lockTimeout = () => pgError('55P03', 'canceling statement due to lock timeout')
  const PENDING = 'pending' as const
  const within = <T>(p: Promise<T>, ms: number): Promise<T | typeof PENDING> =>
    Promise.race([p, new Promise<typeof PENDING>((resolve) => { setTimeout(() => resolve(PENDING), ms) })])

  async function send(method: 'post' | 'patch' | 'delete', path: string, body?: Record<string, unknown>): Promise<Reply> {
    const agent = request(pinned.url())
    const call = method === 'post' ? agent.post(path) : method === 'patch' ? agent.patch(path) : agent.delete(path)
    const res = body === undefined ? await call : await call.send(body)
    return { status: res.status, body: res.text, retryAfter: (res.headers['retry-after'] as string | undefined) ?? null }
  }
  const failure = (code: string, message: string) => JSON.stringify({ ok: false, error: { code, message } })
  const createFormula = (name: string) => send('post', '/api/multitable/fields', { sheetId, name, type: 'formula', property: { expression: `={${F.title}}` } })
  const definitionOf = (fieldId: string) => {
    const field = sourceFields('plain').find((f) => f.id === fieldId)!
    return { name: field.name, type: field.type, property: field.property, order: field.order }
  }
  async function restoreOf(revisionId: string, confirm: string) {
    const preview = await send('post', `/api/multitable/sheets/${sheetId}/config-restore-preview`, { revisionId })
    const previewToken = String(JSON.parse(preview.body)?.data?.previewToken ?? '')
    return () => send('post', `/api/multitable/sheets/${sheetId}/config-restore-execute`, { revisionId, previewToken, confirm })
  }
  /** The five routes that take the lock. */
  const EDITS: Edit[] = [
    {
      name: 'create', ok: 201, failed: failure('INTERNAL_ERROR', 'Failed to create field'), write: 'INSERT INTO meta_fields',
      prepare: async () => () => createFormula('Created formula'),
    },
    {
      name: 'edit', ok: 200, failed: failure('INTERNAL_ERROR', 'Failed to update field'), write: 'UPDATE meta_fields SET name = $2',
      prepare: async () => () => send('patch', `/api/multitable/fields/${F.formula}`, { property: { expression: `={${F.title}}` } }),
    },
    {
      name: 'delete', ok: 200, failed: failure('INTERNAL_ERROR', 'Failed to delete field'), write: 'DELETE FROM meta_fields WHERE id = $1',
      prepare: async () => () => send('delete', `/api/multitable/fields/${F.plain}`),
    },
    {
      name: 'un-create', ok: 200, failed: failure('INTERNAL', 'Failed to execute config restore'), write: 'DELETE FROM meta_fields WHERE id = $1',
      prepare: () => {
        world.revisions.push(revision({ id: 'rev_reads_lock_create', sheet_id: sheetId, entity_id: F.lookup, action: 'create', after: definitionOf(F.lookup), changed_keys: KEYS }))
        return restoreOf('rev_reads_lock_create', 'uncreate')
      },
    },
    {
      name: 'undelete', ok: 200, failed: failure('INTERNAL', 'Failed to execute config restore'), write: 'INSERT INTO meta_fields',
      prepare: () => {
        world.fields = world.fields.filter((field) => field.id !== F.link2)
        world.revisions.push(revision({ id: 'rev_reads_lock_delete', sheet_id: sheetId, entity_id: F.link2, action: 'delete', before: definitionOf(F.link2), changed_keys: KEYS }))
        return restoreOf('rev_reads_lock_delete', 'undelete')
      },
    },
  ]
  /** With the writer fence on, the drop, un-create and undelete take the lock ahead of the link fence plan; off, after the edit fence. */
  const WRITER_FENCE = { off: undefined, on: 'true' } as const
  const priorWriterFence = process.env.MULTITABLE_ENABLE_WRITER_FENCE

  /** The world's answers, with the record history column a link undelete asks for when the writer fence is on. */
  const answers = (sql: string, params: unknown[]): unknown[] =>
    (sql.startsWith('SELECT 1 FROM information_schema.columns') && sql.includes("'operation_id'") ? [{ '?column?': 1 }] : answer(sql, params))
  /** The statements that `fails` answers an error for throw it; the others are answered as above. */
  const failing = (fails: (s: Statement) => Error | undefined) => {
    recorder.answer = (sql, params) => {
      const error = fails({ sql, params })
      if (error) throw error
      return answers(sql, params)
    }
  }
  const worldNow = () => JSON.stringify([world.fields, world.records, world.revisions])
  const since = (mark: number) => recorder.statements.slice(mark)
  /** With the acquisition held: how many of five formula creates ask for the lock, and the answer to one more. Then the lock
   *  is free and all of them end. */
  async function fiveAndOneMore(): Promise<{ waiting: number; more: Reply | typeof PENDING }> {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    recorder.hold = (sql, params) => (isAcquisition({ sql, params }) ? gate : undefined)
    const mark = recorder.statements.length
    const sent = Array.from({ length: 5 }, (_, i) => createFormula(`Held formula ${i}`))
    try {
      for (let i = 0; i < 200 && since(mark).filter(isAcquisition).length < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 10))
      const waiting = since(mark).filter(isAcquisition).length
      sent.push(createFormula('One more formula'))
      return { waiting, more: await within(sent[5], 1_000) }
    } finally {
      release()
      await Promise.all(sent)
      recorder.hold = () => undefined
    }
  }
  const isWrite = (s: Statement) => /^(UPDATE|INSERT INTO|DELETE FROM) /.test(s.sql)

  beforeEach(() => {
    world = worldOf('plain')
    recorder.statements = []
    recorder.answer = answers
    pinned.setApp(appFor(admin))
    setSwitch('true')
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    recorder.answer = answer
    recorder.hold = () => undefined
    recorder.statements = []
    setEnv('MULTITABLE_ENABLE_WRITER_FENCE', priorWriterFence)
  })

  it('W1 the wait ends with 55P03: a create, an edit, a delete, an un-create and an undelete, the writer fence off and on, each answer 503 FIELD_EDIT_BUSY with Retry-After 1 after one acquisition, with no statement after it and nothing written; sent again with the lock free, each goes through', async () => {
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const [fence, value] of Object.entries(WRITER_FENCE)) {
      setEnv('MULTITABLE_ENABLE_WRITER_FENCE', value)
      for (const edit of EDITS) {
        world = worldOf('plain')
        recorder.answer = answers
        const run = await edit.prepare()
        const before = worldNow()
        failing((s) => (isAcquisition(s) ? lockTimeout() : undefined))
        const mark = recorder.statements.length
        const reply = await run()
        const statements = since(mark)
        const at = statements.findIndex(isAcquisition)
        recorder.answer = answers
        const unchanged = worldNow() === before
        const again = await run()
        seen[`${fence}:${edit.name}`] = {
          reply, acquisitions: statements.filter(isAcquisition).length, after: statements.slice(at + 1).map((s) => s.sql),
          writes: statements.filter(isWrite).length, unchanged, again: { status: again.status, retryAfter: again.retryAfter },
        }
        expected[`${fence}:${edit.name}`] = { reply: BUSY, acquisitions: 1, after: [], writes: 0, unchanged: true, again: { status: edit.ok, retryAfter: null } }
      }
    }
    expect(seen).toEqual(expected)
  }, 240_000)

  it('W2 another error of the acquisition (57014, 40P01), and 55P03 of another statement of the same transaction (the sheet fence before the lock, the read of the setting, the limit, the setting put back, the first field write), answer what the route answers to that error (500, an undelete 409 to 40P01), with no Retry-After', async () => {
    const LEGS: Array<[string, (edit: Edit) => (s: Statement) => Error | undefined]> = [
      ['acquisition 57014', () => (s) => (isAcquisition(s) ? pgError('57014', 'canceling statement due to statement timeout') : undefined)],
      ['acquisition 40P01', () => (s) => (isAcquisition(s) ? pgError('40P01', 'deadlock detected') : undefined)],
      ['sheet fence', () => (s) => (isSheetFence(s) ? lockTimeout() : undefined)],
      ['read of the setting', () => (s) => (isStatement(LOCK_TIMEOUT_READ)(s) ? lockTimeout() : undefined)],
      ['limit', () => (s) => (isStatement(lockTimeoutSet('3000'))(s) ? lockTimeout() : undefined)],
      ['setting put back', () => (s) => (isStatement(lockTimeoutSet(PRIOR_LOCK_TIMEOUT))(s) ? lockTimeout() : undefined)],
      ['first field write', (edit) => (s) => (s.sql.startsWith(edit.write) ? lockTimeout() : undefined)],
    ]
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const [leg, failsOf] of LEGS) {
      for (const edit of EDITS) {
        world = worldOf('plain')
        recorder.answer = answers
        const run = await edit.prepare()
        failing(failsOf(edit))
        seen[`${leg}:${edit.name}`] = await run()
        expected[`${leg}:${edit.name}`] = leg === 'acquisition 40P01' && edit.name === 'undelete'
          ? { status: 409, body: failure('LINK_INTEGRITY', 'A linked record was deleted concurrently; retry the undelete.'), retryAfter: null }
          : { status: 500, body: edit.failed, retryAfter: null }
      }
    }
    expect(seen).toEqual(expected)
  }, 240_000)

  it.each(['0', '250ms', '7s'])('W3 with lock_timeout %s in force: the transaction reads it, sets 3000, takes the lock and puts it back, before any row', async (prior) => {
    recorder.answer = (sql, params) => (sql === LOCK_TIMEOUT_READ.sql ? [{ lock_timeout: prior }] : answers(sql, params))
    const reply = await createFormula('Created formula')
    const statements = recorder.statements.filter((s) => s.tx).map(({ sql, params }) => ({ sql, params }))
    const at = statements.findIndex(isAcquisition)
    expect({ status: reply.status, around: statements.slice(at - 2, at + 2), ofTheWait: statements.filter(ofTheWait).length, writesBefore: statements.slice(0, at).filter(isWrite) }).toEqual({
      status: 201, around: [LOCK_TIMEOUT_READ, lockTimeoutSet('3000'), FIELD_READS_LOCK, lockTimeoutSet(prior)], ofTheWait: 4, writesBefore: [],
    })
  })

  it('W4 five edits waiting: one more of each route answers 503 FIELD_EDIT_BUSY at once, without asking for the lock or its limit; a text field create and a rename go through; the five go through once the lock is free, and so does the next; then again five wait and one more is refused', async () => {
    const extra: Array<[string, () => Promise<Reply>]> = []
    for (const edit of EDITS) extra.push([edit.name, await edit.prepare()])
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    recorder.hold = (sql, params) => (isAcquisition({ sql, params }) ? gate : undefined)
    const mark = recorder.statements.length
    const waiting = Array.from({ length: 5 }, (_, i) => createFormula(`Waiting formula ${i}`))
    const more: Array<Promise<Reply>> = []
    const seen: Record<string, unknown> = {}
    try {
      for (let i = 0; i < 200 && since(mark).filter(isAcquisition).length < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 10))
      seen.waiting = since(mark).filter(isAcquisition).length
      const full = recorder.statements.length
      for (const [name, run] of extra) {
        const reply = run()
        more.push(reply)
        seen[name] = await within(reply, 1_000)
      }
      seen.askedByTheOthers = since(full).filter(ofTheWait).length
      seen.textCreate = (await send('post', '/api/multitable/fields', { sheetId, name: 'Created text', type: 'string' })).status
      seen.rename = (await send('patch', `/api/multitable/fields/${F.formula}`, { name: 'Renamed formula' })).status
    } finally {
      release()
    }
    seen.released = (await Promise.all(waiting)).map((reply) => reply.status)
    await Promise.all(more)
    recorder.hold = () => undefined
    seen.next = (await createFormula('Next formula')).status
    seen.again = await fiveAndOneMore()
    expect(seen).toEqual({
      waiting: 5, ...Object.fromEntries(EDITS.map((edit) => [edit.name, BUSY])), askedByTheOthers: 0,
      textCreate: 201, rename: 200, released: [201, 201, 201, 201, 201], next: 201, again: { waiting: 5, more: BUSY },
    })
  }, 60_000)

  it('W5 an edit that fails at any step of the acquisition or after it stops counting as waiting, once: after six failures of each kind in a row the next edit goes through, and then five wait and one more is refused', async () => {
    const KINDS: Array<[string, (s: Statement) => Error | undefined]> = [
      ['acquisition 55P03', (s) => (isAcquisition(s) ? lockTimeout() : undefined)],
      ['acquisition 57014', (s) => (isAcquisition(s) ? pgError('57014', 'canceling statement due to statement timeout') : undefined)],
      ['read of the setting', (s) => (isStatement(LOCK_TIMEOUT_READ)(s) ? pgError('08006', 'connection failure') : undefined)],
      ['limit', (s) => (isStatement(lockTimeoutSet('3000'))(s) ? pgError('08006', 'connection failure') : undefined)],
      ['setting put back', (s) => (isStatement(lockTimeoutSet(PRIOR_LOCK_TIMEOUT))(s) ? pgError('08006', 'connection failure') : undefined)],
      ['field write', (s) => (s.sql.startsWith('INSERT INTO meta_fields') ? pgError('08006', 'connection failure') : undefined)],
    ]
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const [kind, fails] of KINDS) {
      failing(fails)
      const failed: number[] = []
      for (let i = 0; i < 6; i += 1) failed.push((await createFormula(`Failed formula ${i}`)).status)
      recorder.answer = answers
      seen[kind] = { failed, next: (await createFormula('Next formula')).status, again: await fiveAndOneMore() }
      expected[kind] = { failed: Array.from({ length: 6 }, () => (kind === 'acquisition 55P03' ? 503 : 500)), next: 201, again: { waiting: 5, more: BUSY } }
    }
    expect(seen).toEqual(expected)
  }, 60_000)

  it('W6 switch off: the same five routes, the writer fence off and on, ask for neither the lock nor its limit and go through', async () => {
    setSwitch(undefined)
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const [fence, value] of Object.entries(WRITER_FENCE)) {
      setEnv('MULTITABLE_ENABLE_WRITER_FENCE', value)
      for (const edit of EDITS) {
        world = worldOf('plain')
        const mark = recorder.statements.length
        const reply = await (await edit.prepare())()
        seen[`${fence}:${edit.name}`] = { status: reply.status, retryAfter: reply.retryAfter, ofTheWait: since(mark).filter(ofTheWait).length }
        expected[`${fence}:${edit.name}`] = { status: edit.ok, retryAfter: null, ofTheWait: 0 }
      }
    }
    expect(seen).toEqual(expected)
  }, 120_000)
})
