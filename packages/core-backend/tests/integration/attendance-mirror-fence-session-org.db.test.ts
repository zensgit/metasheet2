/**
 * AOI-13 (attendance org isolation) — the mirror read fence, against a real PostgreSQL, the real server and the
 * real attendance plugin.
 *
 * WHAT IS UNDER TEST. While the enforcement switch is exactly 'true', a sheet the registry identifies as an
 * attendance mirror (multitable/attendance-mirror-access.ts) keeps its capabilities only for a session whose
 * organization is the sheet's owning organization. Another organization, a session without the claim and an
 * administrator of another organization lose every capability; the two resolvers that know no session answer
 * "no authority" for a mirror, for everyone.
 *
 * FIXTURES — live and plugin-made, nothing about a mirror is written by hand:
 *   - organizations A and B, one member in each (a `user_orgs` row for that organization and a token carrying
 *     it as the tenant claim). The mirrors are provisioned UNDER ENFORCEMENT by the plugin's own sync routes:
 *     the field catalog, the daily records (one seeded attendance record each, so the sheet holds a row) and
 *     the period summaries. All three mirror objects therefore exist for both organizations.
 *   - an administrator of A and an administrator of B: the `admin` role and NO multitable code, so everything
 *     they may do in the grid comes from the role.
 *   - a token WITHOUT the tenant claim, minted for B's own member.
 *   - a reader: a user of organization A who holds NO multitable code, on a token with A's claim and on a token
 *     without a claim. Whatever it reads in the grid, it reads through a sheet grant.
 *   - sheet read grants (D11, and again in D9): made by B's administrator through the sheet's own access route,
 *     so the rows are the ones the permission model writes, and taken back the same way. An ordinary sheet
 *     (SHARED) receives the same grants as their control.
 *   - two API tokens (D12 and D12b, and again in D9): created by B's own member through the token route with the
 *     `records:read` and `fields:read` scopes, one creator-wide and one whose sheet whitelist names B's records
 *     mirror. Every request made with them passes the real token middleware.
 *   - sheets that are not mirrors (a client-id sheet, a derived-shape sheet without a registry row, a
 *     derived-shape sheet registered by another plugin) and two malformed plugin rows (a row whose project and
 *     object derive another sheet id, a row with an object the plugin does not have). Those five are written
 *     with SQL because no route can produce them.
 *
 * AUTHORITY IN THIS FIXTURE. The server runs with token trust off, so the STORED permission rows decide, not
 * the token's `perms` claim; the members hold `multitable:read` and `multitable:write` in both places. A
 * refusal below is therefore never "this caller cannot read the grid at all", and three controls say so in the
 * suite itself: each actor reads its own mirror or an ordinary sheet in the same run (D1, D3, D4, D8), the
 * same actors read the same sheets once enforcement is off (D9), and the refusal body is the sheet gate's own.
 * The reader of D11 is the one caller without a code, on purpose: its control is the ordinary sheet it is refused
 * before the grant and reads once the grant exists, and the mirror it reads through that grant in D9.
 *
 * Gates 3, 4 and 6 have no simple REST surface; they are called as functions, on the real pool, in the
 * server's process.
 *
 * THE AUTOMATION RUNS API (D13). A run of a rule on a mirror holds the mirror row's values. The runs API (list,
 * detail, retry, resume) is addressed by an execution id or a resume token; under enforcement it answers a run on a
 * mirror the session's organization may not read exactly as an absent one. The runs are real (rules made through
 * the sheet's automation route, fired by the reminder scan and by a member's edit); the refill case alone writes
 * its execution rows with SQL.
 *
 * MIRROR VALUES ELSEWHERE (D14). The exports, batch pushes and the YiDa sheet source that read a mirror (P1 to P5),
 * and two AOI-15 sites: a formula value stored on an ordinary sheet that reads the mirror through a lookup (T), and an
 * AI bulk-fill job on the mirror (J). Each has a switch-off control in the same block. Also: a relation lookup of the
 * mirror and a formula over it (T-chain), the owning organization's and another organization's copy of the formula
 * sheet (T-copy), and both sites against the sheets behind malformed registry rows (M).
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import type { Request } from 'express'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createYidaSheetSourceHostDependencies } from '../../src/integration/yida-sheet-source-host'
import type { ResolvedRequestAccess } from '../../src/multitable/access'
import { getAutomationServiceInstance } from '../../src/multitable/automation-service'
import { resolveReadableSheetIds } from '../../src/multitable/permission-service'
import { getObjectFieldId, getObjectSheetId } from '../../src/multitable/provisioning'
import { resolveSheetCapabilitiesForUser } from '../../src/multitable/sheet-capabilities'
import {
  resolveRecordLinkTargetAuthOnQuery,
  resolveSheetCapabilitiesForUserOnQuery,
} from '../../src/services/approval-record-link-txn-auth'
import { insertBulkJobHeader, insertBulkJobRowsPending } from '../../src/services/ai-bulk-job-service'
import { attachOwnedPoolTerminationHandler } from '../helpers/scratch-database'
import {
  createP11ScratchDatabase, dropP11ScratchDatabase, migrateP11ScratchDatabase, p11MainPool,
} from '../helpers/settlement-coordination-inertness-harness'
import { createOnlinePunchDbFixture } from '../utils/attendance-online-punch-db'
import { seedAuthoritativePrior } from '../utils/attendance-record-calculation-prior'

// The W4 ledgers are append-only. Use the existing migrated-scratch lifecycle so the record writes and
// their outbox entries leave no state in the shared CI database.
const scratch = vi.hoisted(() => {
  const shared = process.env.ATTENDANCE_TEST_DATABASE_URL || process.env.DATABASE_URL
  if (!shared) throw new Error('ATTENDANCE_TEST_DATABASE_REQUIRED')
  const name = 'ms2_aoi13_' + process.pid.toString(36) + Math.random().toString(36).slice(2)
  const url = new URL(shared)
  url.pathname = '/' + name
  vi.stubEnv('DATABASE_URL', url.toString())
  vi.stubEnv('ATTENDANCE_TEST_DATABASE_URL', url.toString())
  return { shared, name, url: url.toString() }
})
const fixture = createOnlinePunchDbFixture({ retainHistoryInIsolatedDatabase: true })
const { pool } = fixture
const query = pool.query.bind(pool)
const requireCjs = createRequire(import.meta.url)
const sessionOrg = requireCjs('../../../../plugins/plugin-attendance/lib/attendance-session-org.cjs') as {
  ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE: boolean
}

const MIRROR_PLUGIN = 'plugin-attendance'
const OBJECTS = {
  catalog: 'attendance_report_field_catalog',
  records: 'attendance_report_records',
  summaries: 'attendance_report_period_summaries',
} as const
type MirrorObject = keyof typeof OBJECTS
/** What the members hold, in the token and as stored rows. */
const MEMBER_CODES = ['attendance:admin', 'multitable:read', 'multitable:write', 'comments:read', 'comments:write']
const MEMBER_TOKEN_PERMS = 'attendance:admin,multitable:read,multitable:write'
/** An administrator token names no multitable code either. */
const ADMIN_TOKEN_PERMS = 'attendance:admin'
/** What the reader holds, in the token and as stored rows: no multitable code at all. */
const READER_CODES = ['attendance:read']
const READER_TOKEN_PERMS = 'attendance:read'
const SHEET_REFUSAL = { ok: false, error: { code: 'FORBIDDEN', message: 'Insufficient permissions' } }
const COMMENT_REFUSAL = { ok: false, error: { code: 'FORBIDDEN', message: 'Not permitted to access comments on this sheet' } }

type Actor = { orgId: string; userId: string; token: string }
type Mirror = Record<MirrorObject, string> & { orgId: string; all: string[]; rowId: string }
type Reply = { status: number; body: ReturnType<typeof JSON.parse> }
type Capabilities = Record<string, unknown>

let operator: Actor
let memberA: Actor
let memberB: Actor
let memberC: Actor
let adminA: Actor
let adminB: Actor
/** B's own member, on a token that carries no tenant claim. */
let claimless: Actor
/** A's user without any multitable code, on a token with A's claim and on a token without a claim. */
let reader: Actor
let readerClaimless: Actor
/** The API tokens of B's own member, created on first use (D12) and read again in D9. */
let apiTokens: { wide: string; scoped: string } | undefined
let mirrorA: Mirror
let mirrorB: Mirror
let baseId = ''
let commentId = ''
let created = false
const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
const derivedShapeId = () => 'sheet_' + randomBytes(12).toString('hex')
/** Not mirrors. */
const PLAIN = 'sht_aoi13_' + randomBytes(6).toString('hex')
const UNREGISTERED = derivedShapeId()
const OTHER_PLUGIN = derivedShapeId()
const NOT_MIRRORS = [PLAIN, UNREGISTERED, OTHER_PLUGIN]
/** An ordinary sheet, like PLAIN, that the grant cases share for reading (D11, D9). */
const SHARED = 'sht_aoi13_' + randomBytes(6).toString('hex')
/**
 * Malformed rows of the mirror plugin, both under organization C's project. Each one fails exactly ONE check of
 * the classification, so each check is decided on its own:
 *   - BROKEN names a known object, at a sheet id its project and object do not derive;
 *   - UNKNOWN_OBJECT sits at the very id its project and object derive (set once organization C exists), and
 *     only its object id is not one of the plugin's.
 */
const BROKEN = derivedShapeId()
const UNKNOWN_OBJECT_ID = 'attendance_report_unknown_object'
let UNKNOWN_OBJECT = ''
let MALFORMED: string[] = []

const projectOf = (orgId: string) => orgId + ':attendance'
const sheetOf = (orgId: string, object: MirrorObject) => getObjectSheetId(projectOf(orgId), OBJECTS[object])
const recordField = (orgId: string, code: string) => getObjectFieldId(projectOf(orgId), OBJECTS.records, code)

async function http(
  route: string,
  token: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const response = await fetch(fixture.getBaseUrl() + route, {
    method: init.method ?? 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
  const raw = await response.text()
  return { status: response.status, body: raw.length > 0 ? JSON.parse(raw) : null }
}

async function mint(
  userId: string,
  orgId: string | null,
  role: 'viewer' | 'admin',
  perms: string = role === 'admin' ? ADMIN_TOKEN_PERMS : MEMBER_TOKEN_PERMS,
): Promise<string> {
  const tenant = orgId === null ? '' : `&tenantId=${orgId}`
  const minted = await fixture.request(
    `/api/auth/dev-token?userId=${userId}${tenant}&roles=${role}&perms=${perms}`, undefined, undefined, 'GET',
  )
  expect(minted.status).toBe(200)
  if (orgId === null) expect(Object.keys(minted.body.payload)).not.toContain('tenantId')
  else expect(minted.body.payload.tenantId).toBe(orgId)
  return minted.body.token
}

async function member(orgId: string, authoritative: boolean): Promise<Actor> {
  const { userId } = await fixture.user(false)
  if (orgId !== fixture.orgId) {
    await query('UPDATE user_orgs SET org_id = $2 WHERE user_id = $1 AND org_id = $3', [userId, orgId, fixture.orgId])
    await query(`INSERT INTO attendance_rules
      (id, org_id, name, timezone, timezone_version, work_start_time, work_end_time, working_days, is_default)
      VALUES ($1, $2, 'fixture', 'UTC', 1, '09:00', '18:00', '[0,1,2,3,4,5,6]'::jsonb, true)`, [randomUUID(), orgId])
  }
  await query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'attendance_admin')", [userId])
  await query(
    'INSERT INTO user_permissions (user_id, permission_code) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING',
    [userId, MEMBER_CODES],
  )
  const actor = { userId, orgId, token: await mint(userId, orgId, 'viewer') }
  if (!authoritative) return actor
  await query(`INSERT INTO attendance_calculation_rollout_state
    (org_id, state, engine_version, reason_code, actor_id, version, prior_state, scope)
    VALUES ($1, 'legacy', 'aoi13-test', 'TEST_FIXTURE', $2, 1, NULL, 'synthetic_staging')`, [orgId, userId])
  for (const state of ['shadow', 'eligible', 'authoritative']) {
    await query(`UPDATE attendance_calculation_rollout_state SET state = $2, prior_state = state, version = version + 1
      WHERE org_id = $1`, [orgId, state])
  }
  return actor
}

/** An administrator by role only: the `admin` role, a membership of `orgId`, and no multitable code. */
async function administrator(orgId: string): Promise<Actor> {
  const { userId } = await fixture.user(true)
  if (orgId !== fixture.orgId) {
    await query('UPDATE user_orgs SET org_id = $2 WHERE user_id = $1 AND org_id = $3', [userId, orgId, fixture.orgId])
  }
  await query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin') ON CONFLICT DO NOTHING", [userId])
  const codes = await query("SELECT permission_code FROM user_permissions WHERE user_id = $1 AND permission_code LIKE 'multitable:%'", [userId])
  expect(codes.rows).toEqual([])
  return { userId, orgId, token: await mint(userId, orgId, 'admin') }
}

/** The plugin provisions the three mirror objects of the actor's organization, under enforcement. */
async function provisionMirrors(actor: Actor): Promise<Mirror> {
  const recordId = randomUUID()
  await query(`INSERT INTO attendance_records
    (id, user_id, org_id, work_date, timezone, first_in_at, last_out_at,
     work_minutes, late_minutes, early_leave_minutes, status, is_workday)
    VALUES ($1, $2, $3, $4::date, 'UTC', $5, $6, 400, 15, 0, 'late', true)`,
  [recordId, actor.userId, actor.orgId, day, day + 'T01:10:00Z', day + 'T10:00:00Z'])
  await seedAuthoritativePrior(pool, actor.orgId, actor.userId, recordId, day)
  const selector = { orgId: actor.orgId }
  const catalog = await fixture.request('/api/attendance/report-fields/sync', actor.token, selector)
  expect(catalog.status, catalog.body.error?.code).toBe(200)
  const records = await fixture.request('/api/attendance/report-records/sync', actor.token, {
    ...selector, userId: actor.userId, from: day, to: day,
  })
  expect(records.status, records.body.error?.code).toBe(200)
  expect(records.body.data.degraded).not.toBe(true)
  expect(records.body.data).toMatchObject({ synced: 1, created: 1, failed: 0 })
  const summaries = await fixture.request('/api/attendance/report-period-summaries/sync', actor.token, {
    ...selector, userId: actor.userId, from: day, to: day,
  })
  expect(summaries.status, summaries.body.error?.code).toBe(200)
  expect(summaries.body.data.degraded).not.toBe(true)
  const sheets = {
    catalog: sheetOf(actor.orgId, 'catalog'),
    records: sheetOf(actor.orgId, 'records'),
    summaries: sheetOf(actor.orgId, 'summaries'),
  }
  const rows = await query('SELECT id FROM meta_records WHERE sheet_id = $1', [sheets.records])
  expect(rows.rows).toHaveLength(1)
  return { ...sheets, orgId: actor.orgId, all: Object.values(sheets), rowId: String(rows.rows[0].id) }
}

/** A sheet no route can produce: one field, one view, one record, in the base the mirrors live in. */
async function seedSheet(sheetId: string, label: string) {
  const suffix = randomBytes(6).toString('hex')
  const fieldId = 'fld_aoi13_' + suffix
  await query('INSERT INTO meta_sheets (id, base_id, name, description) VALUES ($1, $2, $3, NULL)', [sheetId, baseId, label])
  await query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
    VALUES ($1, $2, 'Title', 'string', '{}'::jsonb, 0)`, [fieldId, sheetId])
  await query("INSERT INTO meta_views (id, sheet_id, name, type) VALUES ($1, $2, 'Grid', 'grid')", ['view_aoi13_' + suffix, sheetId])
  await query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3::jsonb, 1)',
    ['rec_aoi13_' + suffix, sheetId, JSON.stringify({ [fieldId]: label })])
}

async function register(sheetId: string, projectId: string, objectId: string, pluginName: string) {
  await query(`INSERT INTO plugin_multitable_object_registry (sheet_id, project_id, object_id, plugin_name)
    VALUES ($1, $2, $3, $4)`, [sheetId, projectId, objectId, pluginName])
}

async function activate(enforce: boolean) {
  vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', String(enforce))
  const result = await fixture.request('/api/admin/plugins/plugin-attendance/enable', operator.token)
  expect(result.status).toBe(200)
  expect(result.body.runtime.status).toBe('active')
}

const recordsOf = (sheetId: string, token: string, headers?: Record<string, string>) =>
  http(`/api/multitable/records?sheetId=${sheetId}&limit=50`, token, { headers })
const viewOf = (sheetId: string, token: string) => http(`/api/multitable/view?sheetId=${sheetId}`, token)
const contextOf = (sheetId: string, token: string) => http(`/api/multitable/context?sheetId=${sheetId}`, token)
/** The single record, addressed by its id alone or with its sheet id. */
const recordOf = (rowId: string, token: string, sheetId?: string) =>
  http(`/api/multitable/records/${rowId}${sheetId ? `?sheetId=${sheetId}` : ''}`, token)
const firstRowIdOf = async (sheetId: string) =>
  String((await query('SELECT id FROM meta_records WHERE sheet_id = $1 ORDER BY id LIMIT 1', [sheetId])).rows[0].id)
/** Three more sheet-addressed reads a token may make: the record summaries, the view aggregate (no view: the
 *  whole sheet) and the field list. Each takes the sheet id and nothing else. */
const recordsSummaryOf = (sheetId: string, token: string) => http(`/api/multitable/records-summary?sheetId=${sheetId}`, token)
const viewAggregateOf = (sheetId: string, token: string) => http(`/api/multitable/sheets/${sheetId}/view-aggregate`, token)
const fieldsOf = (sheetId: string, token: string) => http(`/api/multitable/fields?sheetId=${sheetId}`, token)

async function listedSheetIds(token: string): Promise<string[]> {
  const reply = await http('/api/multitable/sheets', token)
  expect(reply.status).toBe(200)
  return (reply.body.data.sheets as Array<{ id: string }>).map((sheet) => sheet.id)
}

/** 200 with at least one row, on the cursor list and on the grid read. */
async function expectReadable(sheetId: string, token: string, label: string) {
  const list = await recordsOf(sheetId, token)
  expect(list.status, label + ' /records').toBe(200)
  expect(list.body.data.records.length, label + ' /records rows').toBeGreaterThan(0)
  const grid = await viewOf(sheetId, token)
  expect(grid.status, label + ' /view').toBe(200)
  expect(grid.body.data.rows.length, label + ' /view rows').toBeGreaterThan(0)
  const context = await contextOf(sheetId, token)
  expect(context.status, label + ' /context').toBe(200)
  expect(context.body.data.sheet.id, label + ' /context sheet').toBe(sheetId)
  expect(context.body.data.capabilities.canRead, label + ' /context canRead').toBe(true)
  expect(await listedSheetIds(token), label + ' /sheets').toContain(sheetId)
}

/**
 * The sheet gate's own refusal on every read surface: 403 FORBIDDEN on the two record reads, and on /context
 * the answer this very caller gets for a sheet id that does not exist. Never listed.
 */
async function expectFenced(sheetId: string, token: string, label: string) {
  const list = await recordsOf(sheetId, token)
  expect({ status: list.status, body: list.body }, label + ' /records').toEqual({ status: 403, body: SHEET_REFUSAL })
  const grid = await viewOf(sheetId, token)
  expect({ status: grid.status, body: grid.body }, label + ' /view').toEqual({ status: 403, body: SHEET_REFUSAL })
  const absent = await contextOf(derivedShapeId(), token)
  expect(absent.status, label + ' /context of an absent sheet').toBe(404)
  const context = await contextOf(sheetId, token)
  expect({ status: context.status, body: context.body }, label + ' /context').toEqual({ status: absent.status, body: absent.body })
  expect(await listedSheetIds(token), label + ' /sheets').not.toContain(sheetId)
}

/**
 * Every sheet-addressed read of `sheetId` and of its row `rowId`, refused by the sheet gate: 403 FORBIDDEN on
 * the cursor list, on the grid read and on the single record (addressed by its id alone and with the sheet
 * id); on /context the answer this very caller gets for a sheet id that does not exist; never listed.
 * `absentStatus` is the status of that answer: 404 for a caller who holds a global read code, 403 for one who
 * reads through sheet grants only (no grant can name an absent sheet).
 */
async function expectEveryReadRefused(sheetId: string, rowId: string, token: string, absentStatus: 403 | 404, label: string) {
  const replies: Array<[string, Reply]> = [
    ['/records', await recordsOf(sheetId, token)],
    ['/view', await viewOf(sheetId, token)],
    ['/records/:id', await recordOf(rowId, token)],
    ['/records/:id with the sheet id', await recordOf(rowId, token, sheetId)],
  ]
  for (const [surface, reply] of replies) {
    expect({ status: reply.status, body: reply.body }, `${label} ${surface}`).toEqual({ status: 403, body: SHEET_REFUSAL })
  }
  const absent = await contextOf(derivedShapeId(), token)
  expect(absent.status, label + ' /context of an absent sheet').toBe(absentStatus)
  const context = await contextOf(sheetId, token)
  expect({ status: context.status, body: context.body }, label + ' /context').toEqual({ status: absent.status, body: absent.body })
  expect(await listedSheetIds(token), label + ' /sheets').not.toContain(sheetId)
}

/** The capability block /context reports to this caller for `sheetId`. */
async function capabilitiesOf(sheetId: string, token: string): Promise<Capabilities> {
  const context = await contextOf(sheetId, token)
  expect(context.status, JSON.stringify(context.body?.error)).toBe(200)
  return context.body.data.capabilities as Capabilities
}

/**
 * B's administrator sets the sheet-level access of each user on `sheetId` through the sheet's own access route:
 * 'read' writes the grant row the permission model reads, 'none' takes it back.
 */
async function setSheetAccess(sheetId: string, userIds: string[], accessLevel: 'read' | 'none') {
  for (const userId of userIds) {
    const reply = await http(`/api/multitable/sheets/${sheetId}/permissions/user/${userId}`, adminB.token, {
      method: 'PUT', body: { accessLevel },
    })
    expect(reply.status, JSON.stringify(reply.body?.error)).toBe(200)
    expect(reply.body.data).toMatchObject({ subjectType: 'user', subjectId: userId, accessLevel })
  }
}

/** The user grant rows on the given sheets, one `sheet user code` line each. */
async function userGrantsOn(sheetIds: string[]): Promise<string[]> {
  const grants = await query(
    "SELECT sheet_id, subject_id, perm_code FROM spreadsheet_permissions WHERE sheet_id = ANY($1::text[]) AND subject_type = 'user'",
    [sheetIds],
  )
  return (grants.rows as Array<{ sheet_id: string; subject_id: string; perm_code: string }>)
    .map((grant) => `${grant.sheet_id} ${grant.subject_id} ${grant.perm_code}`)
    .sort()
}

/**
 * Takes the grants back after a case, whatever the case did: through the access route first, then the rows
 * themselves, so that a failing case cannot leave a grant behind for the cases after it. It asserts nothing.
 */
async function revokeSheetAccess(sheetIds: string[], userIds: string[]) {
  for (const sheetId of sheetIds) {
    for (const userId of userIds) {
      await http(`/api/multitable/sheets/${sheetId}/permissions/user/${userId}`, adminB.token, {
        method: 'PUT', body: { accessLevel: 'none' },
      }).catch(() => undefined)
    }
  }
  await query(
    "DELETE FROM spreadsheet_permissions WHERE sheet_id = ANY($1::text[]) AND subject_type = 'user' AND subject_id = ANY($2::text[])",
    [sheetIds, userIds],
  )
}

/**
 * Two API tokens created by B's own member through the token route, with its claim-bearing session: one
 * creator-wide, one whose sheet whitelist names B's records mirror and an ordinary sheet. Both hold the
 * `records:read` and `fields:read` scopes, so the field list (D12b) reaches the sheet gate instead of stopping at the
 * scope check. Created once.
 */
async function apiTokensOfMemberB(): Promise<{ wide: string; scoped: string }> {
  if (apiTokens) return apiTokens
  const create = async (name: string, sheetIds?: string[]): Promise<string> => {
    const created = await http('/api/multitable/api-tokens', memberB.token, {
      method: 'POST', body: { name, scopes: ['records:read', 'fields:read'], ...(sheetIds ? { sheetIds } : {}) },
    })
    expect(created.status, JSON.stringify(created.body?.error)).toBe(201)
    expect(created.body.data.token.createdBy).toBe(memberB.userId)
    expect(created.body.data.token.scopes).toEqual(['records:read', 'fields:read'])
    expect(created.body.data.token.sheetIds).toEqual(sheetIds)
    const plaintext = String(created.body.data.plaintext)
    expect(/^mst_[0-9a-f]{32}$/.test(plaintext)).toBe(true)
    return plaintext
  }
  apiTokens = {
    wide: await create('aoi13 synthetic reader'),
    scoped: await create('aoi13 synthetic scoped reader', [mirrorB.records, PLAIN]),
  }
  return apiTokens
}

function expectNoCapability(capabilities: Capabilities, label: string) {
  const keys = Object.keys(capabilities).filter((key) => key.startsWith('can'))
  expect(keys.length, label).toBeGreaterThan(5)
  for (const key of keys) expect(capabilities[key], `${label} ${key}`).toBe(false)
}

/** Gates 4 and 6: what the two resolvers without a session answer for `userId` on `sheetId`. */
async function withoutSession(sheetId: string, userId: string, tenant?: string) {
  const user = await resolveSheetCapabilitiesForUser(query, sheetId, userId, tenant)
  const onQuery = await resolveSheetCapabilitiesForUserOnQuery(query, sheetId, userId)
  return { user, onQuery }
}

function expectNoAuthority(resolved: Awaited<ReturnType<typeof withoutSession>>, label: string) {
  expectNoCapability(resolved.user.capabilities as unknown as Capabilities, label + ' gate 4')
  expect(resolved.user.isAdminRole, label + ' gate 4').toBe(false)
  expect(resolved.user.permissions, label + ' gate 4').toEqual([])
  expectNoCapability(resolved.onQuery.capabilities as unknown as Capabilities, label + ' gate 6')
  expect(resolved.onQuery.isAdminRole, label + ' gate 6').toBe(false)
  expect(resolved.onQuery.permissions, label + ' gate 6').toEqual([])
}

const adminAccessOf = (actor: Actor): ResolvedRequestAccess =>
  ({ userId: actor.userId, permissions: [], isAdminRole: true, authenticatedTenantId: actor.orgId })

/** Rows of `sql` once there is at least one (the automation log is written after the run returns). */
async function waitForRows(sql: string, params: unknown[], timeoutMs = 15_000): Promise<Array<Record<string, unknown>>> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const result = await query(sql, params)
    if (result.rows.length > 0 || Date.now() > deadline) return result.rows as Array<Record<string, unknown>>
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

/** A rule on B's records mirror, created by B's administrator through the sheet's automation route. */
async function automationOnMirrorB(body: Record<string, unknown>): Promise<string> {
  const reply = await http(`/api/multitable/sheets/${mirrorB.records}/automations`, adminB.token, { method: 'POST', body })
  expect(reply.status, JSON.stringify(reply.body?.error)).toBe(200)
  return String(reply.body.data.rule.id)
}

async function disableRules(ruleIds: string[]) {
  if (ruleIds.length > 0) await query('UPDATE automation_rules SET enabled = false WHERE id = ANY($1::text[])', [ruleIds])
}

/** The runs API, as a caller sees it: list, detail, retry and resume. */
const runsList = (actor: Actor, search: string, headers?: Record<string, string>) =>
  http(`/api/multitable/automation-executions?${search}`, actor.token, { headers })
const runDetail = (actor: Actor, executionId: string, search = '', headers?: Record<string, string>) =>
  http(`/api/multitable/automation-executions/${executionId}${search ? `?${search}` : ''}`, actor.token, { headers })
const runRetry = (actor: Actor, executionId: string, search = '', headers?: Record<string, string>) =>
  http(`/api/multitable/automation-executions/${executionId}/retry${search ? `?${search}` : ''}`, actor.token, {
    method: 'POST', body: { confirmSideEffects: true }, headers,
  })
const runResume = (actor: Actor, resumeToken: string, search = '', headers?: Record<string, string>) =>
  http(`/api/multitable/automation/resume${search ? `?${search}` : ''}`, actor.token, {
    method: 'POST', body: { resumeToken, confirmSideEffects: true }, headers,
  })
const listedRunIds = (reply: Reply): string[] => {
  expect(reply.status, JSON.stringify(reply.body)).toBe(200)
  return (reply.body.executions as Array<{ id: string }>).map((run) => run.id)
}

async function inboxOf(token: string) {
  const inbox = await http('/api/comments/inbox?limit=50', token)
  expect(inbox.status).toBe(200)
  const unread = await http('/api/comments/unread-count', token)
  expect(unread.status).toBe(200)
  return {
    ids: (inbox.body.data.items as Array<{ id: string }>).map((item) => item.id),
    total: inbox.body.data.total as number,
    unreadCount: unread.body.data.unreadCount as number,
  }
}

describe('AOI-13 attendance mirror read fence through HTTP and PostgreSQL', () => {
  beforeAll(async () => {
    await createP11ScratchDatabase(scratch.shared, scratch.name)
    created = true
    await migrateP11ScratchDatabase(scratch.url)
    expect(sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE).toBe(false)
    sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'true')
    vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', 'off')
    operator = { ...await fixture.start(), orgId: fixture.orgId }
    await query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin') ON CONFLICT DO NOTHING", [operator.userId])
    memberA = await member(fixture.orgId, true)
    memberB = await member('ab' + randomUUID().slice(2), true)
    memberC = await member('ac' + randomUUID().slice(2), false)
    vi.stubEnv('ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED', [memberA.orgId, memberB.orgId].join(','))
    await fixture.configure(operator.token, {
      attendanceMultitableCleaningPolicy: { enabled: true },
      attendanceResultEditPolicy: { enabled: true, notifyAffectedEmployee: false },
    })
    adminA = await administrator(memberA.orgId)
    adminB = await administrator(memberB.orgId)
    claimless = { userId: memberB.userId, orgId: memberB.orgId, token: await mint(memberB.userId, null, 'viewer') }

    mirrorA = await provisionMirrors(memberA)
    mirrorB = await provisionMirrors(memberB)
    const base = await query('SELECT DISTINCT base_id FROM meta_sheets WHERE id = ANY($1::text[])', [[...mirrorA.all, ...mirrorB.all]])
    expect(base.rows).toHaveLength(1)
    baseId = String(base.rows[0].base_id)

    await seedSheet(PLAIN, 'client id')
    await seedSheet(UNREGISTERED, 'derived shape, no registry row')
    await seedSheet(OTHER_PLUGIN, 'derived shape, another plugin')
    await register(OTHER_PLUGIN, 'aoi13-other:project', 'aoi13_other_object', 'plugin-aoi13-other')
    // Organization C has no mirror of its own, so these two rows meet no (project, object) uniqueness.
    await seedSheet(BROKEN, 'registry row deriving another id')
    await register(BROKEN, projectOf(memberC.orgId), OBJECTS.records, MIRROR_PLUGIN)
    UNKNOWN_OBJECT = getObjectSheetId(projectOf(memberC.orgId), UNKNOWN_OBJECT_ID)
    MALFORMED = [BROKEN, UNKNOWN_OBJECT]
    await seedSheet(UNKNOWN_OBJECT, 'registry row with an unknown object')
    await register(UNKNOWN_OBJECT, projectOf(memberC.orgId), UNKNOWN_OBJECT_ID, MIRROR_PLUGIN)

    // Last, so that everything above is provisioned exactly as it was: the reader (a user of A with no
    // multitable code, in the token or as a stored row) and the ordinary sheet the grant cases share.
    reader = { ...await fixture.user(false), orgId: memberA.orgId }
    readerClaimless = { ...reader, token: await mint(reader.userId, null, 'viewer', READER_TOKEN_PERMS) }
    await seedSheet(SHARED, 'ordinary sheet, shared by grant')
  }, 420_000)

  afterAll(async () => {
    const handler = attachOwnedPoolTerminationHandler(p11MainPool())
    try {
      await fixture.stop()
    } finally {
      try {
        if (created) await dropP11ScratchDatabase(scratch.shared, scratch.name, 'aoi13-mirror-fence-session-org')
      } finally {
        handler.detach()
        sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = false
        vi.unstubAllEnvs()
      }
    }
  }, 60_000)

  describe('enforcement on', () => {
    beforeAll(async () => {
      // Nothing of a mirror is touched here: an own-organization refusal must turn D1 red, not this hook.
      await activate(true)
    }, 60_000)

    it('D0 control: the plugin registered every mirror under its own name and at the derived sheet id', async () => {
      const registry = await query(
        `SELECT sheet_id, project_id, object_id, plugin_name FROM plugin_multitable_object_registry
          WHERE project_id = ANY($1::text[]) ORDER BY project_id, object_id`,
        [[projectOf(memberA.orgId), projectOf(memberB.orgId)]],
      )
      const rows = registry.rows as Array<{ sheet_id: string; project_id: string; object_id: string; plugin_name: string }>
      for (const mirror of [mirrorA, mirrorB]) {
        const own = rows.filter((row) => row.project_id === projectOf(mirror.orgId))
        expect(own.map((row) => row.object_id).sort()).toEqual(Object.values(OBJECTS).sort())
        for (const row of own) {
          expect(row.plugin_name).toBe(MIRROR_PLUGIN)
          expect(row.sheet_id).toBe(getObjectSheetId(row.project_id, row.object_id))
          expect(row.sheet_id).toMatch(/^sheet_[0-9a-f]{24}$/)
        }
        expect(own.map((row) => row.sheet_id).sort()).toEqual([...mirror.all].sort())
        const held = await query('SELECT count(*)::int AS rows FROM meta_records WHERE sheet_id = $1', [mirror.records])
        expect(held.rows[0].rows).toBeGreaterThan(0)
      }
      expect(new Set([...mirrorA.all, ...mirrorB.all]).size).toBe(6)
    })

    it('D1 each member reads, edits and comments on the mirror of its own organization, and the cleaning review list loads', async () => {
      await expectReadable(mirrorA.records, memberA.token, 'member A, own records mirror')
      for (const sheetId of mirrorB.all) {
        const list = await recordsOf(sheetId, memberB.token)
        expect(list.status, sheetId).toBe(200)
        expect(await listedSheetIds(memberB.token)).toContain(sheetId)
      }
      await expectReadable(mirrorB.records, memberB.token, 'member B, own records mirror')

      // The grid edit: member B ticks the cleaning request on B's own mirror row, over REST.
      const requested = recordField(memberB.orgId, 'cleaning_requested')
      const reason = recordField(memberB.orgId, 'cleaning_reason')
      const edit = await http(`/api/multitable/records/${mirrorB.rowId}`, memberB.token, {
        method: 'PATCH',
        body: { sheetId: mirrorB.records, data: { [requested]: true, [reason]: 'synthetic correction' } },
      })
      expect(edit.status, JSON.stringify(edit.body)).toBe(200)

      // The cleaning review, as the web issues it: the descriptor from the plugin, then the cursor list on
      // the mirror with the cleaning filter and the organization header.
      const descriptor = await http('/api/attendance/report-fields', memberB.token)
      expect(descriptor.status, descriptor.body.error?.code).toBe(200)
      const review = descriptor.body.data.cleaningReview
      expect(review).toMatchObject({ enabled: true, orgId: memberB.orgId, sheetId: mirrorB.records })
      expect(review.fieldIds.cleaning_requested).toBe(requested)
      const search = new URLSearchParams({
        sheetId: review.sheetId, limit: '50', [`filter.${review.fieldIds.cleaning_requested}`]: 'true',
      })
      const proposals = await http(`/api/multitable/records?${search}`, memberB.token, { headers: { 'X-Org-Id': review.orgId } })
      expect(proposals.status, JSON.stringify(proposals.body)).toBe(200)
      expect(proposals.body.data.records).toHaveLength(1)
      expect(proposals.body.data.records[0].id).toBe(mirrorB.rowId)
      expect(proposals.body.data.records[0].data[requested]).toBe(true)
      expect(proposals.body.data.records[0].data[reason]).toBe('synthetic correction')

      // B's own member comments on B's own mirror row, under enforcement: the candidate for the inbox cases.
      const comment = await http('/api/comments', memberB.token, {
        method: 'POST', body: { spreadsheetId: mirrorB.records, rowId: mirrorB.rowId, content: 'synthetic comment' },
      })
      expect(comment.status, JSON.stringify(comment.body)).toBe(201)
      commentId = String(comment.body.data.comment.id)
      expect(commentId).not.toBe('')
    }, 60_000)

    it('D2 a member of another organization cannot read, list, edit or comment on the mirror', async () => {
      for (const sheetId of mirrorB.all) await expectFenced(sheetId, memberA.token, 'member A on ' + sheetId)
      for (const sheetId of mirrorA.all) await expectFenced(sheetId, memberB.token, 'member B on ' + sheetId)

      // The organization header selects nothing: the literal cleaning-list request, with A's session.
      const requested = recordField(memberB.orgId, 'cleaning_requested')
      const search = new URLSearchParams({ sheetId: mirrorB.records, limit: '50', [`filter.${requested}`]: 'true' })
      const proposals = await http(`/api/multitable/records?${search}`, memberA.token, { headers: { 'X-Org-Id': memberB.orgId } })
      expect({ status: proposals.status, body: proposals.body }).toEqual({ status: 403, body: SHEET_REFUSAL })

      const before = await query('SELECT version, data FROM meta_records WHERE id = $1', [mirrorB.rowId])
      const edit = await http(`/api/multitable/records/${mirrorB.rowId}`, memberA.token, {
        method: 'PATCH', body: { sheetId: mirrorB.records, data: { [requested]: false } },
      })
      expect({ status: edit.status, body: edit.body }).toEqual({ status: 403, body: SHEET_REFUSAL })
      expect((await query('SELECT version, data FROM meta_records WHERE id = $1', [mirrorB.rowId])).rows).toEqual(before.rows)

      const comments = await http(`/api/comments?spreadsheetId=${mirrorB.records}&rowId=${mirrorB.rowId}`, memberA.token)
      expect({ status: comments.status, body: comments.body }).toEqual({ status: 403, body: COMMENT_REFUSAL })
      const write = await http('/api/comments', memberA.token, {
        method: 'POST', body: { spreadsheetId: mirrorB.records, rowId: mirrorB.rowId, content: 'synthetic comment' },
      })
      expect({ status: write.status, body: write.body }).toEqual({ status: 403, body: COMMENT_REFUSAL })
      expect(await inboxOf(memberA.token)).toEqual({ ids: [], total: 0, unreadCount: 0 })
    }, 60_000)

    it('D3 a session without the tenant claim is refused by the sheet gate, for a member of the owning organization too', async () => {
      // The token is what it claims to be: no claim (asserted when minted), refused as claimless by the
      // plugin's own session-organization routes, and still an ordinary reader of an ordinary sheet.
      const pluginRoute = await http('/api/attendance/report-fields', claimless.token)
      expect(pluginRoute.status).toBe(403)
      expect(pluginRoute.body.error.code).toBe('SESSION_ORG_REQUIRED')
      await expectReadable(PLAIN, claimless.token, 'claimless, ordinary sheet')

      for (const sheetId of mirrorB.all) await expectFenced(sheetId, claimless.token, 'claimless on ' + sheetId)

      // Naming the organization in request headers does not stand in for the claim. The layer that answers is
      // still the sheet gate: the session middleware copies a header tenant onto the user object only, never
      // onto the authenticated claim the gate compares.
      const headers = { 'x-tenant-id': memberB.orgId, 'x-org-id': memberB.orgId }
      const named = await recordsOf(mirrorB.records, claimless.token, headers)
      expect({ status: named.status, body: named.body }).toEqual({ status: 403, body: SHEET_REFUSAL })
      const control = await recordsOf(PLAIN, claimless.token, headers)
      expect(control.status).toBe(200)
    }, 60_000)

    it('D4 an administrator of another organization is refused at every gate', async () => {
      // Control: this session is an administrator in the grid (it holds no multitable code at all).
      await expectReadable(mirrorA.records, adminA.token, 'admin A, own records mirror')
      await expectReadable(PLAIN, adminA.token, 'admin A, ordinary sheet')

      // (1) gate 1, the sheet list; (2) gate 2, the sheet-addressed reads.
      for (const sheetId of mirrorB.all) await expectFenced(sheetId, adminA.token, 'admin A on ' + sheetId)
      const listed = await listedSheetIds(adminA.token)
      for (const sheetId of [...mirrorA.all, ...NOT_MIRRORS]) expect(listed).toContain(sheetId)

      // (3) gate 3, the id-set resolver.
      const readable = await resolveReadableSheetIds(undefined, query, [mirrorB.records, mirrorA.records, PLAIN], adminAccessOf(adminA))
      expect([...readable].sort()).toEqual([mirrorA.records, PLAIN].sort())

      // (4) gate 4 and (6) gate 6, the resolvers without a session.
      expectNoAuthority(await withoutSession(mirrorB.records, adminA.userId), 'admin A')
      const ordinary = await withoutSession(PLAIN, adminA.userId)
      expect(ordinary.user.isAdminRole).toBe(true)
      expect(ordinary.user.capabilities.canRead).toBe(true)
      expect(ordinary.onQuery.isAdminRole).toBe(true)
      const target = await resolveRecordLinkTargetAuthOnQuery(query, { userId: adminA.userId, baseId, sheetId: mirrorB.records })
      expect(target).toMatchObject({ ok: false, membershipOk: true, baseReadable: true, sheetReadable: false, isAdminRole: false })
      const ordinaryTarget = await resolveRecordLinkTargetAuthOnQuery(query, { userId: adminA.userId, baseId, sheetId: PLAIN })
      expect(ordinaryTarget).toMatchObject({ ok: true, sheetReadable: true, isAdminRole: true })

      // (5) gate 5, the comment inbox and its unread count: the comment on B's mirror row is not there.
      expect(await inboxOf(adminA.token)).toEqual({ ids: [], total: 0, unreadCount: 0 })
    }, 60_000)

    it('D5 an administrator of the owning organization reads the mirror: the fence is an organization test', async () => {
      for (const sheetId of mirrorB.all) {
        const list = await recordsOf(sheetId, adminB.token)
        expect(list.status, sheetId).toBe(200)
      }
      await expectReadable(mirrorB.records, adminB.token, 'admin B, own records mirror')
      const inbox = await inboxOf(adminB.token)
      expect(inbox.ids).toEqual([commentId])
      expect(inbox).toMatchObject({ total: 1, unreadCount: 1 })
      const readable = await resolveReadableSheetIds(undefined, query, [mirrorB.records, mirrorA.records, PLAIN], adminAccessOf(adminB))
      expect([...readable].sort()).toEqual([mirrorB.records, PLAIN].sort())
      // And it is refused the other organization's mirror, like any other session of B.
      for (const sheetId of mirrorA.all) await expectFenced(sheetId, adminB.token, 'admin B on ' + sheetId)
    }, 60_000)

    it('D6 the resolvers without a session answer no authority for the owning organization\'s own member', async () => {
      expectNoAuthority(await withoutSession(mirrorB.records, memberB.userId), 'member B')
      // Handing gate 4 the owning organization as its tenant argument changes nothing.
      expectNoAuthority(await withoutSession(mirrorB.records, memberB.userId, memberB.orgId), 'member B with the tenant argument')
      for (const sheetId of [mirrorB.catalog, mirrorB.summaries]) {
        expectNoAuthority(await withoutSession(sheetId, memberB.userId, memberB.orgId), 'member B on ' + sheetId)
      }
      const target = await resolveRecordLinkTargetAuthOnQuery(query, { userId: memberB.userId, baseId, sheetId: mirrorB.records })
      expect(target).toMatchObject({ ok: false, membershipOk: true, sheetReadable: false, isAdminRole: false })
      // Control: the same member, the same two resolvers, an ordinary sheet.
      const ordinary = await withoutSession(PLAIN, memberB.userId)
      expect(ordinary.user.capabilities.canRead).toBe(true)
      expect(ordinary.user.capabilities.canEditRecord).toBe(true)
      expect(ordinary.onQuery.capabilities.canRead).toBe(true)
    })

    it('D7 a malformed registry row of the plugin leaves its sheet unreadable for everyone', async () => {
      // Control: each row fails one check only. The first is not at the id its project and object derive; the
      // second is, and its object id is the only thing wrong with it.
      expect(MALFORMED).toEqual([BROKEN, UNKNOWN_OBJECT])
      expect(BROKEN).not.toBe(sheetOf(memberC.orgId, 'records'))
      expect(UNKNOWN_OBJECT).toBe(getObjectSheetId(projectOf(memberC.orgId), UNKNOWN_OBJECT_ID))
      expect(Object.values(OBJECTS)).not.toContain(UNKNOWN_OBJECT_ID)
      const rows = await query(
        'SELECT sheet_id, project_id, object_id, plugin_name FROM plugin_multitable_object_registry WHERE sheet_id = ANY($1::text[]) ORDER BY object_id',
        [MALFORMED],
      )
      expect(rows.rows).toEqual([
        { sheet_id: BROKEN, project_id: projectOf(memberC.orgId), object_id: OBJECTS.records, plugin_name: MIRROR_PLUGIN },
        { sheet_id: UNKNOWN_OBJECT, project_id: projectOf(memberC.orgId), object_id: UNKNOWN_OBJECT_ID, plugin_name: MIRROR_PLUGIN },
      ])
      for (const sheetId of MALFORMED) {
        // The organization named in the row, the other organizations, and both administrators.
        for (const actor of [memberC, memberA, memberB, adminA, adminB]) {
          await expectFenced(sheetId, actor.token, `${actor.userId} on ${sheetId}`)
        }
        expectNoAuthority(await withoutSession(sheetId, memberC.userId, memberC.orgId), 'member C on ' + sheetId)
        expectNoAuthority(await withoutSession(sheetId, adminA.userId), 'admin A on ' + sheetId)
      }
      const readable = await resolveReadableSheetIds(undefined, query, [...MALFORMED, PLAIN], adminAccessOf(adminA))
      expect([...readable]).toEqual([PLAIN])
    }, 60_000)

    it('D8 sheets that are not mirrors are unaffected', async () => {
      for (const sheetId of NOT_MIRRORS) {
        for (const actor of [memberA, memberB, memberC]) {
          await expectReadable(sheetId, actor.token, `${actor.userId} on ${sheetId}`)
        }
        const resolved = await withoutSession(sheetId, memberA.userId)
        expect(resolved.user.capabilities.canRead, sheetId).toBe(true)
        expect(resolved.onQuery.capabilities.canRead, sheetId).toBe(true)
      }
      const access: ResolvedRequestAccess = {
        userId: memberA.userId, permissions: MEMBER_CODES, isAdminRole: false, authenticatedTenantId: memberA.orgId,
      }
      const readable = await resolveReadableSheetIds(undefined, query, [...NOT_MIRRORS, ...mirrorA.all, ...mirrorB.all], access)
      expect([...readable].sort()).toEqual([...NOT_MIRRORS, ...mirrorA.all].sort())
    }, 60_000)

    it('D10 the plugin still syncs into its own mirror', async () => {
      // A managed column drifts; the next sync, run by B's member under enforcement, repairs the row
      // through the plugin's in-process records interface.
      const employeeName = recordField(memberB.orgId, 'employee_name')
      const before = await query('SELECT version, data FROM meta_records WHERE id = $1', [mirrorB.rowId])
      await query('UPDATE meta_records SET data = data || $2::jsonb WHERE id = $1',
        [mirrorB.rowId, JSON.stringify({ [employeeName]: 'drifted by the fixture' })])
      const sync = await fixture.request('/api/attendance/report-records/sync', memberB.token, {
        orgId: memberB.orgId, userId: memberB.userId, from: day, to: day,
      })
      expect(sync.status, sync.body.error?.code).toBe(200)
      expect(sync.body.data.degraded).not.toBe(true)
      expect(sync.body.data).toMatchObject({ synced: 1, patched: 1, repaired: 1, created: 0, failed: 0 })
      const after = await query('SELECT version, data FROM meta_records WHERE id = $1', [mirrorB.rowId])
      expect(after.rows[0].data[employeeName]).toBe(before.rows[0].data[employeeName])
      expect(Number(after.rows[0].version)).toBeGreaterThan(Number(before.rows[0].version))
      // The cleaning request the member wrote in D1 is not a managed column: the sync leaves it alone.
      expect(after.rows[0].data[recordField(memberB.orgId, 'cleaning_requested')]).toBe(true)
      const catalog = await fixture.request('/api/attendance/report-fields/sync', memberB.token, { orgId: memberB.orgId })
      expect(catalog.status, catalog.body.error?.code).toBe(200)
    }, 60_000)

    it('D11 an explicit sheet read grant does not open a mirror: holders in another organization or without the claim are refused', async () => {
      // The holders: A's member, B's own member (the user id behind the claimless token) and the reader.
      const holders = [memberA.userId, claimless.userId, reader.userId]
      const granted = [SHARED, mirrorB.records]
      const before = await userGrantsOn(granted)

      // Control, before any grant. The reader holds no multitable code: an ordinary sheet refuses it on either
      // token and is not listed for it. The two members read AND edit that sheet through their global codes.
      for (const session of [reader, readerClaimless]) {
        const refused = await recordsOf(SHARED, session.token)
        expect({ status: refused.status, body: refused.body }).toEqual({ status: 403, body: SHEET_REFUSAL })
        expect(await listedSheetIds(session.token)).not.toContain(SHARED)
      }
      for (const session of [memberA, claimless]) {
        expect(await capabilitiesOf(SHARED, session.token)).toMatchObject({ canRead: true, canEditRecord: true })
      }

      try {
        // B's administrator shares both sheets for reading, under enforcement, through the access route.
        for (const sheetId of granted) await setSheetAccess(sheetId, holders, 'read')
        expect((await userGrantsOn(granted)).filter((grant) => !before.includes(grant))).toEqual(
          granted.flatMap((sheetId) => holders.map((userId) => `${sheetId} ${userId} spreadsheet:read`)).sort(),
        )

        // The grant is live for every holder: each of them reads the ordinary sheet it names. For the reader it
        // is the only way in, on either token, and it names that one sheet only. A member it narrows to reading,
        // because a user who holds an assignment on a sheet gets what the assignment grants there.
        for (const [label, session] of [['reader', reader], ['claimless reader', readerClaimless]] as const) {
          await expectReadable(SHARED, session.token, `${label}, ordinary sheet shared with it`)
          const unshared = await recordsOf(PLAIN, session.token)
          expect({ status: unshared.status, body: unshared.body }, label).toEqual({ status: 403, body: SHEET_REFUSAL })
        }
        for (const [label, session] of [['member A', memberA], ['claimless member B', claimless]] as const) {
          await expectReadable(SHARED, session.token, `${label}, ordinary sheet shared with it`)
          expect(await capabilitiesOf(SHARED, session.token), label).toMatchObject({ canRead: true, canEditRecord: false })
        }

        // The very same grant on B's records mirror opens nothing: every sheet-addressed read is refused, for
        // the member of another organization, for the session without the claim, and for the reader either way.
        await expectEveryReadRefused(mirrorB.records, mirrorB.rowId, memberA.token, 404, 'member A with the grant')
        await expectEveryReadRefused(mirrorB.records, mirrorB.rowId, claimless.token, 404, 'claimless member B with the grant')
        await expectEveryReadRefused(mirrorB.records, mirrorB.rowId, reader.token, 403, 'reader with the grant')
        await expectEveryReadRefused(mirrorB.records, mirrorB.rowId, readerClaimless.token, 403, 'claimless reader with the grant')

        // With the grant in place the fence is still an organization test: the user id behind the claimless
        // token, on the token that carries B's claim, reads the mirror.
        const own = await recordsOf(mirrorB.records, memberB.token)
        expect(own.status).toBe(200)
        expect(own.body.data.records.map((record: { id: string }) => record.id)).toContain(mirrorB.rowId)

        // Gate 3, the id-set resolver: with the access each session resolves to, and with no global code at
        // all, where a sheet grant is the only thing that can answer. The shared sheet comes back, the mirror
        // never does.
        const asked = [mirrorB.records, SHARED, PLAIN]
        const accesses: Array<[string, ResolvedRequestAccess, string[]]> = [
          ['member A', { userId: memberA.userId, permissions: MEMBER_CODES, isAdminRole: false, authenticatedTenantId: memberA.orgId }, [SHARED, PLAIN]],
          ['member A, no global code', { userId: memberA.userId, permissions: [], isAdminRole: false, authenticatedTenantId: memberA.orgId }, [SHARED]],
          ['claimless member B', { userId: claimless.userId, permissions: MEMBER_CODES, isAdminRole: false }, [SHARED, PLAIN]],
          ['claimless member B, no global code', { userId: claimless.userId, permissions: [], isAdminRole: false }, [SHARED]],
          ['reader', { userId: reader.userId, permissions: READER_CODES, isAdminRole: false, authenticatedTenantId: reader.orgId }, [SHARED]],
          ['claimless reader', { userId: reader.userId, permissions: READER_CODES, isAdminRole: false }, [SHARED]],
          // Control: B's member with B's claim keeps the mirror in the set, the grant in place.
          ['member B with the claim', { userId: memberB.userId, permissions: MEMBER_CODES, isAdminRole: false, authenticatedTenantId: memberB.orgId }, asked],
        ]
        for (const [label, access, expected] of accesses) {
          const readable = await resolveReadableSheetIds(undefined, query, asked, access)
          expect([...readable].sort(), label).toEqual([...expected].sort())
        }

        // Gates 4 and 6, the two resolvers without a session, with the grant in place. Control: both see the grant,
        // because on the ordinary sheet it is the reader's only way in. On the mirror no holder gets any authority.
        const sharedByGrant = await withoutSession(SHARED, reader.userId)
        expect(sharedByGrant.user.capabilities.canRead, 'reader, gate 4, ordinary sheet shared with it').toBe(true)
        expect(sharedByGrant.onQuery.capabilities.canRead, 'reader, gate 6, ordinary sheet shared with it').toBe(true)
        const holderNames = ['member A', 'member B (the user behind the claimless token)', 'reader']
        for (const [index, userId] of holders.entries()) {
          expectNoAuthority(await withoutSession(mirrorB.records, userId), `${holderNames[index]} with the grant`)
        }
      } finally {
        await revokeSheetAccess(granted, holders)
      }
      // Taken back: the cases after this one meet the grant rows they would have met without it.
      expect(await userGrantsOn(granted)).toEqual(before)
    }, 120_000)

    it('D12 an API token created by the owning organization\'s own member carries no session organization and is refused on the mirror', async () => {
      const tokens = await apiTokensOfMemberB()
      const plainRowId = await firstRowIdOf(PLAIN)

      // Control: each token is live and reads as its creator. An ordinary sheet answers on the three routes this case
      // probes: the cursor list, the grid read and the single record.
      for (const [label, token] of [['creator-wide token', tokens.wide], ['sheet-scoped token', tokens.scoped]] as const) {
        const list = await recordsOf(PLAIN, token)
        expect(list.status, label + ' /records').toBe(200)
        expect(list.body.data.records.map((record: { id: string }) => record.id), label + ' /records').toEqual([plainRowId])
        const grid = await viewOf(PLAIN, token)
        expect(grid.status, label + ' /view').toBe(200)
        expect(grid.body.data.rows.length, label + ' /view rows').toBeGreaterThan(0)
        const single = await recordOf(plainRowId, token)
        expect(single.status, label + ' /records/:id').toBe(200)
        expect(single.body.data.record.id, label + ' /records/:id').toBe(plainRowId)
      }
      // Control: the whitelist of the scoped token is enforced. A sheet it does not name is refused by the scope
      // guard, with the guard's own code, so reaching the sheet gate below means the whitelist let the mirror in.
      const outside = await recordsOf(UNREGISTERED, tokens.scoped)
      expect({ status: outside.status, code: outside.body.error.code }).toEqual({ status: 403, code: 'OUT_OF_SCOPE' })

      // The mirror of the creator's own organization: the token names a user and no organization, so the sheet
      // gate refuses it as it refuses a session without the claim, on each route this case probes: GET /records,
      // GET /view and GET /records/:recordId (by the record id alone and with the sheet id). D12b probes
      // GET /records-summary, GET /sheets/:sheetId/view-aggregate and GET /fields; no token is sent to a comment route.
      for (const [label, token] of [['creator-wide token', tokens.wide], ['sheet-scoped token', tokens.scoped]] as const) {
        const replies: Array<[string, Reply]> = [
          ['/records', await recordsOf(mirrorB.records, token)],
          ['/view', await viewOf(mirrorB.records, token)],
          ['/records/:id', await recordOf(mirrorB.rowId, token)],
          ['/records/:id with the sheet id', await recordOf(mirrorB.rowId, token, mirrorB.records)],
        ]
        for (const [surface, reply] of replies) {
          expect({ status: reply.status, body: reply.body }, `${label} ${surface}`).toEqual({ status: 403, body: SHEET_REFUSAL })
        }
      }
      // The other two mirrors of that organization as well.
      for (const sheetId of [mirrorB.catalog, mirrorB.summaries]) {
        const list = await recordsOf(sheetId, tokens.wide)
        expect({ status: list.status, body: list.body }, sheetId).toEqual({ status: 403, body: SHEET_REFUSAL })
      }
      // Naming the organization in request headers does not stand in for the claim on the token path either.
      const named = await recordsOf(mirrorB.records, tokens.wide, { 'x-tenant-id': memberB.orgId, 'x-org-id': memberB.orgId })
      expect({ status: named.status, body: named.body }).toEqual({ status: 403, body: SHEET_REFUSAL })

      // The creator itself, on its session with B's claim, reads the same mirror in the same run.
      const own = await recordsOf(mirrorB.records, memberB.token)
      expect(own.status).toBe(200)
      expect(own.body.data.records.map((record: { id: string }) => record.id)).toContain(mirrorB.rowId)
    }, 60_000)

    it('D12b the same API tokens are refused on the mirror at the record summaries, the view aggregate and the field list', async () => {
      const tokens = await apiTokensOfMemberB()
      const plainRowId = await firstRowIdOf(PLAIN)
      const sessions = [['creator-wide token', tokens.wide], ['sheet-scoped token', tokens.scoped]] as const

      // Control: under enforcement, in this run, each token reads an ordinary sheet on the three routes.
      for (const [label, token] of sessions) {
        const summary = await recordsSummaryOf(PLAIN, token)
        expect(summary.status, label + ' /records-summary').toBe(200)
        expect(summary.body.data.records.map((record: { id: string }) => record.id), label + ' /records-summary').toContain(plainRowId)
        const aggregate = await viewAggregateOf(PLAIN, token)
        expect(aggregate.status, label + ' /sheets/:sheetId/view-aggregate').toBe(200)
        expect(aggregate.body.data.total, label + ' /sheets/:sheetId/view-aggregate total').toBeGreaterThan(0)
        const fields = await fieldsOf(PLAIN, token)
        expect(fields.status, label + ' /fields').toBe(200)
        expect(fields.body.data.fields.length, label + ' /fields').toBeGreaterThan(0)
      }

      // B's records mirror on the same three routes, for both tokens: the sheet gate's own refusal, body included, so a
      // scope refusal cannot pass for it. One comparison over all six legs, so a failure names every leg that answered.
      const replies: Array<[string, Reply]> = []
      for (const [label, token] of sessions) {
        replies.push(
          [`${label} /records-summary`, await recordsSummaryOf(mirrorB.records, token)],
          [`${label} /sheets/:sheetId/view-aggregate`, await viewAggregateOf(mirrorB.records, token)],
          [`${label} /fields`, await fieldsOf(mirrorB.records, token)],
        )
      }
      expect(Object.fromEntries(replies.map(([leg, reply]) => [leg, { status: reply.status, body: reply.body }])))
        .toEqual(Object.fromEntries(replies.map(([leg]) => [leg, { status: 403, body: SHEET_REFUSAL }])))
    }, 60_000)
  })

  describe('D9 enforcement off: every refusal above was the fence', () => {
    beforeAll(async () => {
      await activate(false)
    }, 60_000)

    it('the other organization, the claimless session and the administrator read the mirror', async () => {
      for (const actor of [memberA, claimless, adminA]) {
        for (const sheetId of mirrorB.all) {
          const list = await recordsOf(sheetId, actor.token)
          expect(list.status, `${actor.userId} on ${sheetId}`).toBe(200)
        }
        await expectReadable(mirrorB.records, actor.token, `${actor.userId} on B's records mirror`)
      }
      const requested = recordField(memberB.orgId, 'cleaning_requested')
      const search = new URLSearchParams({ sheetId: mirrorB.records, limit: '50', [`filter.${requested}`]: 'true' })
      const proposals = await http(`/api/multitable/records?${search}`, memberA.token, { headers: { 'X-Org-Id': memberB.orgId } })
      expect(proposals.status).toBe(200)
      expect(proposals.body.data.records.map((record: { id: string }) => record.id)).toEqual([mirrorB.rowId])
      const comments = await http(`/api/comments?spreadsheetId=${mirrorB.records}&rowId=${mirrorB.rowId}`, memberA.token)
      expect(comments.status).toBe(200)
    }, 60_000)

    it('the administrator passes every gate again', async () => {
      const readable = await resolveReadableSheetIds(undefined, query, [mirrorB.records, mirrorA.records, PLAIN], adminAccessOf(adminA))
      expect([...readable].sort()).toEqual([mirrorA.records, mirrorB.records, PLAIN].sort())
      const resolved = await withoutSession(mirrorB.records, adminA.userId)
      expect(resolved.user).toMatchObject({ isAdminRole: true })
      expect(resolved.user.capabilities).toMatchObject({ canRead: true, canEditRecord: true, canManageSheetAccess: true })
      expect(resolved.onQuery).toMatchObject({ isAdminRole: true })
      expect(resolved.onQuery.capabilities).toMatchObject({ canRead: true, canEditRecord: true })
      const target = await resolveRecordLinkTargetAuthOnQuery(query, { userId: adminA.userId, baseId, sheetId: mirrorB.records })
      expect(target).toMatchObject({ ok: true, membershipOk: true, baseReadable: true, sheetReadable: true, isAdminRole: true })
      const inbox = await inboxOf(adminA.token)
      expect(inbox.ids).toEqual([commentId])
      expect(inbox).toMatchObject({ total: 1, unreadCount: 1 })
    })

    it('the resolvers without a session answer for the member again', async () => {
      for (const tenant of [undefined, memberB.orgId]) {
        const resolved = await withoutSession(mirrorB.records, memberB.userId, tenant)
        expect(resolved.user.capabilities).toMatchObject({ canRead: true, canEditRecord: true })
        expect(resolved.user.permissions).toEqual(expect.arrayContaining(['multitable:read', 'multitable:write']))
        expect(resolved.onQuery.capabilities).toMatchObject({ canRead: true, canEditRecord: true })
      }
    })

    it('the sheets behind malformed registry rows are ordinary sheets again', async () => {
      for (const sheetId of MALFORMED) {
        for (const actor of [memberC, memberA, adminA]) {
          await expectReadable(sheetId, actor.token, `${actor.userId} on ${sheetId}`)
        }
        const resolved = await withoutSession(sheetId, memberC.userId)
        expect(resolved.user.capabilities.canRead, sheetId).toBe(true)
        expect(resolved.onQuery.capabilities.canRead, sheetId).toBe(true)
      }
    }, 60_000)

    it('the holders of a sheet read grant read the mirror: the grant was live, the fence was what refused them', async () => {
      const holders = [memberA.userId, claimless.userId, reader.userId]
      const granted = [mirrorB.records]
      const before = await userGrantsOn(granted)
      // Before the grant: the reader, who holds no multitable code, is refused the mirror as it is any sheet,
      // and A's member reads and edits it through its global codes.
      for (const session of [reader, readerClaimless]) {
        const refused = await recordsOf(mirrorB.records, session.token)
        expect({ status: refused.status, body: refused.body }).toEqual({ status: 403, body: SHEET_REFUSAL })
      }
      expect(await capabilitiesOf(mirrorB.records, memberA.token)).toMatchObject({ canRead: true, canEditRecord: true })

      try {
        // The grants of D11, made the same way.
        await setSheetAccess(mirrorB.records, holders, 'read')
        const sessions = [['member A', memberA], ['claimless member B', claimless], ['reader', reader], ['claimless reader', readerClaimless]] as const
        for (const [label, session] of sessions) {
          await expectReadable(mirrorB.records, session.token, `${label} with the grant`)
          for (const single of [await recordOf(mirrorB.rowId, session.token), await recordOf(mirrorB.rowId, session.token, mirrorB.records)]) {
            expect(single.status, label).toBe(200)
            expect(single.body.data.record.id, label).toBe(mirrorB.rowId)
          }
        }
        // The grant is what the resolver applies: it narrows A's member to reading, and it alone lets the reader
        // in — B's catalog mirror, which no grant names, still refuses the reader.
        expect(await capabilitiesOf(mirrorB.records, memberA.token)).toMatchObject({ canRead: true, canEditRecord: false })
        const ungranted = await recordsOf(mirrorB.catalog, reader.token)
        expect({ status: ungranted.status, body: ungranted.body }).toEqual({ status: 403, body: SHEET_REFUSAL })

        // Gate 3: the reader's id set now holds the mirror the grant names, and nothing else.
        for (const tenant of [reader.orgId, undefined]) {
          const access: ResolvedRequestAccess = {
            userId: reader.userId, permissions: READER_CODES, isAdminRole: false, ...(tenant ? { authenticatedTenantId: tenant } : {}),
          }
          const readable = await resolveReadableSheetIds(undefined, query, [mirrorB.records, mirrorB.catalog, PLAIN], access)
          expect([...readable]).toEqual([mirrorB.records])
        }
      } finally {
        await revokeSheetAccess(granted, holders)
      }
      expect(await userGrantsOn(granted)).toEqual(before)
    }, 120_000)

    it('the API tokens read the mirror: what refused them was the fence', async () => {
      const tokens = await apiTokensOfMemberB()
      for (const [label, token] of [['creator-wide token', tokens.wide], ['sheet-scoped token', tokens.scoped]] as const) {
        const list = await recordsOf(mirrorB.records, token)
        expect(list.status, label + ' /records').toBe(200)
        expect(list.body.data.records.map((record: { id: string }) => record.id), label + ' /records').toContain(mirrorB.rowId)
        const grid = await viewOf(mirrorB.records, token)
        expect(grid.status, label + ' /view').toBe(200)
        expect(grid.body.data.rows.length, label + ' /view rows').toBeGreaterThan(0)
        for (const single of [await recordOf(mirrorB.rowId, token), await recordOf(mirrorB.rowId, token, mirrorB.records)]) {
          expect(single.status, label + ' /records/:id').toBe(200)
          expect(single.body.data.record.id, label + ' /records/:id').toBe(mirrorB.rowId)
        }
      }
    }, 60_000)

    it('the API tokens read the mirror at the record summaries, the view aggregate and the field list: what refused them in D12b was the fence', async () => {
      const tokens = await apiTokensOfMemberB()
      for (const [label, token] of [['creator-wide token', tokens.wide], ['sheet-scoped token', tokens.scoped]] as const) {
        const summary = await recordsSummaryOf(mirrorB.records, token)
        expect(summary.status, label + ' /records-summary').toBe(200)
        expect(summary.body.data.records.map((record: { id: string }) => record.id), label + ' /records-summary').toContain(mirrorB.rowId)
        const aggregate = await viewAggregateOf(mirrorB.records, token)
        expect(aggregate.status, label + ' /sheets/:sheetId/view-aggregate').toBe(200)
        expect(aggregate.body.data.total, label + ' /sheets/:sheetId/view-aggregate total').toBeGreaterThan(0)
        const fields = await fieldsOf(mirrorB.records, token)
        expect(fields.status, label + ' /fields').toBe(200)
        expect(fields.body.data.fields.map((field: { id: string }) => field.id), label + ' /fields')
          .toContain(recordField(memberB.orgId, 'cleaning_requested'))
      }
    }, 60_000)
  })

  // D13 — a stored run of a rule on a mirror holds the row's values (trigger event, steps, rule snapshot). The
  // automation runs API (list, detail, retry, resume) is addressed by an execution id or a resume token, so the
  // fence reads the sheet stored on the run. Under enforcement a run on a mirror the session's organization may not
  // read is answered exactly as an absent one. The runs are real: rules created by B's administrator through the
  // sheet's automation route on B's records mirror, fired by the reminder scan and by B's member's own edit. Only
  // the rows of the refill case (d) are written with SQL, because no route stores an execution at a chosen time.
  // Every refused request also names B in the tenant and organization headers and in the query: the verified claim
  // alone decides.
  describe('D13 the automation runs API answers the runs of a mirror the session may not read as absent', () => {
    let adminBClaimless: Actor
    const namingB = () => ({ 'X-Tenant-Id': memberB.orgId, 'X-Org-Id': memberB.orgId })
    const searchNamingB = () => `tenantId=${memberB.orgId}&orgId=${memberB.orgId}`
    /** The runs of (a) and (b) and the value each one holds, read again with the switch off in (e). Keyed by case. */
    const seen = new Map<'a' | 'b', { executionId: string; value: string }>()

    beforeAll(async () => {
      await activate(true)
      adminBClaimless = { ...adminB, token: await mint(adminB.userId, null, 'admin') }
    }, 60_000)

    /**
     * Each caller gets, for this run, the reply it gets for an execution id (and a resume token) that does not exist,
     * on detail, retry and resume; the run is in none of its lists; and no reply holds one of `values` or the mirror.
     */
    async function expectRunAbsent(executionId: string, resumeToken: string | null, callers: Actor[], values: string[], label: string) {
      const absentId = 'axe_aoi13_absent_' + randomBytes(6).toString('hex')
      const absentToken = 'aoi13-absent-' + randomBytes(12).toString('hex')
      for (const caller of callers) {
        const who = `${label} ${caller.userId}`
        const replies: Reply[] = []
        const absentDetail = await runDetail(caller, absentId)
        expect(absentDetail.status, who + ' absent detail').toBe(404)
        const detail = await runDetail(caller, executionId, searchNamingB(), namingB())
        expect({ status: detail.status, body: detail.body }, who + ' detail').toEqual({ status: 404, body: absentDetail.body })
        const absentRetry = await runRetry(caller, absentId)
        expect(absentRetry.status, who + ' absent retry').toBe(404)
        const retry = await runRetry(caller, executionId, searchNamingB(), namingB())
        const absentRetryBody = JSON.parse(JSON.stringify(absentRetry.body).split(absentId).join(executionId))
        expect({ status: retry.status, body: retry.body }, who + ' retry').toEqual({ status: 404, body: absentRetryBody })
        replies.push(detail, retry)
        if (resumeToken !== null) {
          const absentResume = await runResume(caller, absentToken)
          expect(absentResume.status, who + ' absent resume').toBe(404)
          const resume = await runResume(caller, resumeToken, searchNamingB(), namingB())
          expect({ status: resume.status, body: resume.body }, who + ' resume').toEqual({ status: 404, body: absentResume.body })
          replies.push(resume)
        }
        const ofTheMirror = await runsList(caller, `sheetId=${mirrorB.records}&limit=200&${searchNamingB()}`, namingB())
        expect(listedRunIds(ofTheMirror), who + ' list of the mirror').toEqual([])
        const all = await runsList(caller, `limit=200&${searchNamingB()}`, namingB())
        expect(listedRunIds(all), who + ' list').not.toContain(executionId)
        replies.push(ofTheMirror, all)
        for (const reply of replies) {
          const text = JSON.stringify(reply.body)
          for (const value of values) expect(text.includes(value), who + ' reply holds a value of the run').toBe(false)
          expect(text.includes(mirrorB.records), who + ' reply names the mirror').toBe(false)
        }
      }
    }

    it('(a) a date-reminder run: absent for the foreign administrator and for B\'s administrator without the claim; B\'s administrator reads and resumes it', async () => {
      const service = getAutomationServiceInstance()
      expect(service).not.toBeNull()
      const employeeName = recordField(memberB.orgId, 'employee_name')
      const row = await query('SELECT data FROM meta_records WHERE id = $1', [mirrorB.rowId])
      const data = (typeof row.rows[0].data === 'string' ? JSON.parse(row.rows[0].data) : row.rows[0].data) as Record<string, unknown>
      const name = String(data[employeeName] ?? '')
      expect(name.length, 'the mirror row names its employee').toBeGreaterThan(2)
      const ruleId = await automationOnMirrorB({
        name: 'aoi13 runs api date reminder',
        triggerType: 'schedule.date_field',
        triggerConfig: { dateFieldId: recordField(memberB.orgId, 'work_date'), offsetDays: 1, direction: 'after', timeOfDay: '00:00' },
        actions: [{ type: 'wait_for_callback', config: {} }],
        executionMode: 'workflow_job_v1',
      })
      try {
        // Time passing, emulated as the date-reminder tests do: the rule's start moves back ten days.
        const past = new Date(Date.now() - 10 * 86_400_000).toISOString()
        await query(`UPDATE automation_rules SET created_at = $1::timestamptz,
            trigger_config = jsonb_set(trigger_config, '{effectiveAt}', to_jsonb($1::text)) WHERE id = $2`, [past, ruleId])
        await service!.runDateReminderScanNow(ruleId)
        const runs = await waitForRows('SELECT id, sheet_id, trigger_event FROM multitable_automation_executions WHERE rule_id = $1', [ruleId])
        expect(runs).toHaveLength(1)
        const executionId = String(runs[0].id)
        expect(runs[0].sheet_id).toBe(mirrorB.records)
        expect(JSON.stringify(runs[0].trigger_event), 'the stored trigger event holds the row').toContain(name)
        const pending = await waitForRows(
          "SELECT resume_token FROM multitable_automation_suspensions WHERE execution_id = $1 AND status = 'pending'", [executionId],
        )
        expect(pending).toHaveLength(1)
        const resumeToken = String(pending[0].resume_token)
        seen.set('a', { executionId, value: name })

        // Control: B's administrator reads the run, values included, and finds it in the list. A suspended run is
        // not retryable, and B's administrator is told so; the refused callers below are told "absent" instead.
        const own = await runDetail(adminB, executionId)
        expect(own.status, JSON.stringify(own.body)).toBe(200)
        expect(JSON.stringify(own.body)).toContain(name)
        expect(listedRunIds(await runsList(adminB, `sheetId=${mirrorB.records}&limit=200`))).toContain(executionId)
        const ownRetry = await runRetry(adminB, executionId)
        expect({ status: ownRetry.status, code: ownRetry.body?.error?.code }).toEqual({ status: 409, code: 'NOT_RETRYABLE' })

        await expectRunAbsent(executionId, resumeToken, [adminA, adminBClaimless], [name], '(a)')
        const state = await query('SELECT status FROM multitable_automation_suspensions WHERE resume_token = $1', [resumeToken])
        expect(state.rows[0].status, 'the refused resumes claimed nothing').toBe('pending')

        // B's administrator resumes it. Afterwards the refused callers still get "absent", not "already resumed".
        const resumed = await runResume(adminB, resumeToken)
        expect(resumed.status, JSON.stringify(resumed.body)).toBe(200)
        const again = await runResume(adminB, resumeToken)
        expect({ status: again.status, code: again.body?.error?.code }).toEqual({ status: 409, code: 'ALREADY_RESUMED' })
        await expectRunAbsent(executionId, resumeToken, [adminA], [name], '(a) after the resume')
      } finally {
        await disableRules([ruleId])
      }
    }, 180_000)

    it('(b) a record-updated run fired by B\'s member: the foreign administrator can neither read nor re-run it; B\'s administrator re-runs it', async () => {
      const marker = 'aoi13-runs-' + randomBytes(6).toString('hex')
      const ruleId = await automationOnMirrorB({
        name: 'aoi13 runs api record updated',
        triggerType: 'record.updated',
        triggerConfig: {},
        actionType: 'lock_record',
        actionConfig: { locked: false },
      })
      try {
        const edit = await http(`/api/multitable/records/${mirrorB.rowId}`, memberB.token, {
          method: 'PATCH', body: { sheetId: mirrorB.records, data: { [recordField(memberB.orgId, 'cleaning_reason')]: marker } },
        })
        expect(edit.status, JSON.stringify(edit.body)).toBe(200)
        const runs = await waitForRows(
          `SELECT id, sheet_id FROM multitable_automation_executions
            WHERE rule_id = $1 AND trigger_event::text LIKE $2 ORDER BY created_at LIMIT 1`, [ruleId, `%${marker}%`],
        )
        expect(runs).toHaveLength(1)
        const executionId = String(runs[0].id)
        expect(runs[0].sheet_id).toBe(mirrorB.records)
        seen.set('b', { executionId, value: marker })
        // Failed, so that a retry that got through would really run again.
        await query("UPDATE multitable_automation_executions SET status = 'failed' WHERE id = $1", [executionId])
        const reruns = async () =>
          (await query('SELECT id FROM multitable_automation_executions WHERE rerun_of_execution_id = $1', [executionId])).rows

        await expectRunAbsent(executionId, null, [adminA, adminBClaimless], [marker], '(b)')
        expect(await reruns(), 'the refused retries ran nothing').toEqual([])

        // Control: B's administrator reads it and re-runs it.
        const own = await runDetail(adminB, executionId)
        expect(own.status, JSON.stringify(own.body)).toBe(200)
        expect(JSON.stringify(own.body)).toContain(marker)
        const retried = await runRetry(adminB, executionId)
        expect(retried.status, JSON.stringify(retried.body)).toBe(200)
        expect(retried.body.rerunOfExecutionId).toBe(executionId)
        expect(await reruns()).toHaveLength(1)
      } finally {
        await disableRules([ruleId])
      }
    }, 120_000)

    it('(c) a run stored while the switch was off: the foreign administrator reads it then, and gets the absent answer once it is on', async () => {
      const marker = 'aoi13-off-' + randomBytes(6).toString('hex')
      let ruleId = ''
      let executionId = ''
      await activate(false)
      try {
        ruleId = await automationOnMirrorB({
          name: 'aoi13 runs api stored before the switch',
          triggerType: 'record.updated',
          triggerConfig: {},
          actionType: 'lock_record',
          actionConfig: { locked: false },
        })
        const edit = await http(`/api/multitable/records/${mirrorB.rowId}`, memberB.token, {
          method: 'PATCH', body: { sheetId: mirrorB.records, data: { [recordField(memberB.orgId, 'cleaning_reason')]: marker } },
        })
        expect(edit.status, JSON.stringify(edit.body)).toBe(200)
        const runs = await waitForRows(
          `SELECT id FROM multitable_automation_executions
            WHERE rule_id = $1 AND trigger_event::text LIKE $2 ORDER BY created_at LIMIT 1`, [ruleId, `%${marker}%`],
        )
        expect(runs).toHaveLength(1)
        executionId = String(runs[0].id)
        await disableRules([ruleId])
        // Switch off: the foreign administrator reads it as before.
        const before = await runDetail(adminA, executionId)
        expect(before.status, JSON.stringify(before.body)).toBe(200)
        expect(JSON.stringify(before.body)).toContain(marker)
        expect(listedRunIds(await runsList(adminA, `sheetId=${mirrorB.records}&limit=200`))).toContain(executionId)
      } finally {
        await activate(true)
        await disableRules(ruleId ? [ruleId] : [])
      }
      await expectRunAbsent(executionId, null, [adminA], [marker], '(c)')
      const own = await runDetail(adminB, executionId)
      expect(own.status, JSON.stringify(own.body)).toBe(200)
      expect(JSON.stringify(own.body)).toContain(marker)
    }, 120_000)

    it('(d) the foreign administrator\'s page refills past the refused runs; runs without a sheet stay in it', async () => {
      const tag = randomBytes(6).toString('hex')
      const ruleId = 'atr_aoi13_fill_' + tag
      const at = (seconds: number) => new Date(Date.now() + 86_400_000 + seconds * 1000).toISOString()
      // Newest first: two runs of B's records mirror, then a run without a sheet, then a run of an ordinary sheet.
      const seeded: Array<[string, string | null, number]> = [
        [`axe_aoi13_fill_m1_${tag}`, mirrorB.records, 4],
        [`axe_aoi13_fill_m2_${tag}`, mirrorB.records, 3],
        [`axe_aoi13_fill_n1_${tag}`, null, 2],
        [`axe_aoi13_fill_p1_${tag}`, PLAIN, 1],
      ]
      for (const [id, sheetId, seconds] of seeded) {
        await query(`INSERT INTO multitable_automation_executions
          (id, rule_id, triggered_by, triggered_at, status, steps, sheet_id, trigger_event, created_at)
          VALUES ($1, $2, 'event', $3::timestamptz, 'success', '[]'::jsonb, $4, '{}'::jsonb, $3::timestamptz)`,
        [id, ruleId, at(seconds), sheetId])
      }
      const [m1, m2, n1, p1] = seeded.map(([id]) => id)
      try {
        for (const caller of [adminA, adminBClaimless]) {
          const page = await runsList(caller, `ruleId=${ruleId}&limit=2&${searchNamingB()}`, namingB())
          expect(listedRunIds(page), caller.userId).toEqual([n1, p1])
        }
        expect(listedRunIds(await runsList(adminA, `ruleId=${ruleId}&limit=200`))).toEqual([n1, p1])
        expect(listedRunIds(await runsList(adminB, `ruleId=${ruleId}&limit=2`))).toEqual([m1, m2])
        expect(listedRunIds(await runsList(adminB, `ruleId=${ruleId}&limit=200`))).toEqual([m1, m2, n1, p1])
      } finally {
        await query('DELETE FROM multitable_automation_executions WHERE rule_id = $1', [ruleId])
      }
    }, 60_000)

    it('(e) with the switch off the foreign administrator reads the same runs again: what answered "absent" was the fence', async () => {
      expect([...seen.keys()].sort()).toEqual(['a', 'b'])
      await activate(false)
      const listed = listedRunIds(await runsList(adminA, `sheetId=${mirrorB.records}&limit=200`))
      for (const { executionId, value } of seen.values()) {
        const detail = await runDetail(adminA, executionId)
        expect(detail.status, JSON.stringify(detail.body)).toBe(200)
        expect(JSON.stringify(detail.body)).toContain(value)
        expect(listed).toContain(executionId)
      }
    }, 60_000)
  })

  // D14 — mirror values that leave the mirror sheet, under enforcement.
  //   P1 to P5 (the AOI-13 review probes): the export of the mirror itself; the export of an ordinary sheet that links the
  //   mirror (link titles and lookups go through gate 3); the batch-push preview, settings and result config on the
  //   mirror; a push stored while the switch was off, read once it is on; and the YiDa sheet source's access resolver.
  //   T (AOI-15): a formula value STORED on an ordinary sheet that reads the mirror through a lookup. The formula taint
  //   check treats a mirror the session's organization may not read as unreadable and cross-base, so the stored value is
  //   dropped on the read sinks and a write does not recompute it, the same-base opt-out included.
  //   J (AOI-15): an AI bulk-fill job on the mirror. Its rows hold the mirror's values; every job route answers a job on a
  //   mirror the session's organization may not read exactly as an absent job, for its creator too.
  //   C1, C3, T-off, J-off: the same reads with the switch off, so each refusal above is the fence.
  // The linker, the formula sheet and the two jobs are written with SQL (the jobs through the job service's own writers):
  // no route stores a formula value at a chosen value, and no route starts a job without a model provider.
  describe('D14 mirror values copied, exported or stored elsewhere', () => {
    const LINKER = 'sht_aoi13_linker_' + randomBytes(6).toString('hex')
    const TAINTED = 'sht_aoi15_formula_' + randomBytes(6).toString('hex')
    const JOB_OF_ADMIN_A = 'aibulkjob_aoi15_a_' + randomBytes(6).toString('hex')
    const JOB_OF_MEMBER_B = 'aibulkjob_aoi15_b_' + randomBytes(6).toString('hex')
    const namingB = () => ({ 'X-Tenant-Id': memberB.orgId, 'X-Org-Id': memberB.orgId })
    let adminBClaimless: Actor
    let mirrorStrings: string[] = []
    let employeeName = ''
    let pushId = ''
    const formulaSheet = { rowId: '', title: '', formula: '', formulaOptOut: '', stored: '', storedOptOut: '' }
    const RELATION = 'sht_aoi15_relation_' + randomBytes(6).toString('hex')
    const relationSheet = { rowId: '', title: '', link: '', relation: '', chained: '', storedRelation: '', storedChained: '' }
    const malformedReaders: Array<{ target: string; targetRow: string; sheetId: string; rowId: string; formula: string; jobId: string }> = []

    const rawGet = async (route: string, token: string, headers: Record<string, string> = {}) => {
      const response = await fetch(fixture.getBaseUrl() + route, { headers: { Authorization: `Bearer ${token}`, ...headers } })
      return { status: response.status, text: await response.text() }
    }
    const exportOf = (sheetId: string, token: string, format: 'csv' | 'xlsx' = 'csv', headers?: Record<string, string>) =>
      rawGet(`/api/multitable/sheets/${sheetId}/export-xlsx?format=${format}`, token, headers)
    const leakedIn = (text: string) => mirrorStrings.filter((value) => text.includes(value))
    const fakeReq = (userId: string, roles: string[], tenant?: string) =>
      ({ user: { id: userId, roles }, ...(tenant ? { authenticatedTenantId: tenant } : {}), headers: {}, query: {}, body: {}, get: () => undefined }) as unknown as Request
    const storedRow = async (rowId: string) =>
      (await query('SELECT data FROM meta_records WHERE id = $1', [rowId])).rows[0].data as Record<string, unknown>
    const jobRoute = (jobId: string, suffix: '' | '/rows' | '/cancel' | '/commit') =>
      `/api/multitable/sheets/${mirrorB.records}/ai/shortcut/bulk-job/${jobId}${suffix}`
    const jobCall = (actor: Actor, jobId: string, suffix: '' | '/rows' | '/cancel' | '/commit', headers?: Record<string, string>) =>
      http(jobRoute(jobId, suffix), actor.token, suffix === '/cancel' || suffix === '/commit'
        ? { method: 'POST', body: suffix === '/commit' ? { recordIds: [mirrorB.rowId] } : {}, headers }
        : { headers })
    const jobStatus = async (jobId: string) =>
      String((await query('SELECT status FROM multitable_ai_bulk_job WHERE job_id = $1', [jobId])).rows[0].status)

    async function seedLinker() {
      const suffix = randomBytes(6).toString('hex')
      const titleFieldId = 'fld_d14t_' + suffix
      const linkFieldId = 'fld_d14l_' + suffix
      const lookupFieldId = 'fld_d14k_' + suffix
      const rowId = 'rec_d14_' + suffix
      const nameField = recordField(memberB.orgId, 'employee_name')
      await query('INSERT INTO meta_sheets (id, base_id, name, description) VALUES ($1, $2, $3, NULL)', [LINKER, baseId, 'd14 linker'])
      await query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES
        ($1, $4, 'Title', 'string', '{}'::jsonb, 0),
        ($2, $4, 'Link', 'link', $5::jsonb, 1),
        ($3, $4, 'Lookup', 'lookup', $6::jsonb, 2)`,
      [titleFieldId, linkFieldId, lookupFieldId, LINKER,
        JSON.stringify({ foreignSheetId: mirrorB.records }),
        JSON.stringify({ linkFieldId, targetFieldId: nameField, foreignSheetId: mirrorB.records })])
      await query("INSERT INTO meta_views (id, sheet_id, name, type) VALUES ($1, $2, 'Grid', 'grid')", ['view_d14_' + suffix, LINKER])
      await query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3::jsonb, 1)',
        [rowId, LINKER, JSON.stringify({ [titleFieldId]: 'd14 linker row', [linkFieldId]: [mirrorB.rowId] })])
      await query('INSERT INTO meta_links (id, field_id, record_id, foreign_record_id) VALUES ($1, $2, $3, $4)',
        ['lnk_d14_' + suffix, linkFieldId, rowId, mirrorB.rowId])
    }

    /** An ordinary sheet in the mirrors' base: a title, a link to B's mirror row, two lookups of the employee name (the
     *  second with the same-base opt-out) and a formula over each, whose values were stored while they were readable. */
    async function seedFormulaSheet() {
      const suffix = randomBytes(6).toString('hex')
      const title = 'fld_d14ft_' + suffix
      const link = 'fld_d14fl_' + suffix
      const lookup = 'fld_d14fk_' + suffix
      const lookupOptOut = 'fld_d14fo_' + suffix
      formulaSheet.formula = 'fld_d14ff_' + suffix
      formulaSheet.formulaOptOut = 'fld_d14fp_' + suffix
      formulaSheet.title = title
      formulaSheet.rowId = 'rec_d14f_' + suffix
      formulaSheet.stored = 'stored ' + employeeName
      formulaSheet.storedOptOut = 'stored opt-out ' + employeeName
      const nameField = recordField(memberB.orgId, 'employee_name')
      const lookupOf = (skip: boolean) => JSON.stringify({
        linkFieldId: link, targetFieldId: nameField, foreignSheetId: mirrorB.records, ...(skip ? { skipForeignFieldMasking: true } : {}),
      })
      await query('INSERT INTO meta_sheets (id, base_id, name, description) VALUES ($1, $2, $3, NULL)', [TAINTED, baseId, 'd14 formula sheet'])
      await query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES
        ($1, $7, 'Title', 'string', '{}'::jsonb, 0),
        ($2, $7, 'Link', 'link', $8::jsonb, 1),
        ($3, $7, 'Lookup', 'lookup', $9::jsonb, 2),
        ($4, $7, 'Lookup opt-out', 'lookup', $10::jsonb, 3),
        ($5, $7, 'Formula', 'formula', $11::jsonb, 4),
        ($6, $7, 'Formula opt-out', 'formula', $12::jsonb, 5)`,
      [title, link, lookup, lookupOptOut, formulaSheet.formula, formulaSheet.formulaOptOut, TAINTED,
        JSON.stringify({ foreignSheetId: mirrorB.records }), lookupOf(false), lookupOf(true),
        JSON.stringify({ expression: `=CONCATENATE({${title}}, {${lookup}})` }),
        JSON.stringify({ expression: `=CONCATENATE({${title}}, {${lookupOptOut}})` })])
      await query("INSERT INTO meta_views (id, sheet_id, name, type) VALUES ($1, $2, 'Grid', 'grid')", ['view_d14f_' + suffix, TAINTED])
      await query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3::jsonb, 1)', [formulaSheet.rowId, TAINTED, JSON.stringify({
        [title]: 'd14 formula row', [link]: [mirrorB.rowId],
        [formulaSheet.formula]: formulaSheet.stored, [formulaSheet.formulaOptOut]: formulaSheet.storedOptOut,
      })])
      await query('INSERT INTO meta_links (id, field_id, record_id, foreign_record_id) VALUES ($1, $2, $3, $4)',
        ['lnk_d14f_' + suffix, link, formulaSheet.rowId, mirrorB.rowId])
    }

    /** Two queued jobs on B's records mirror, one created by A's administrator and one by B's member, each with the
     *  mirror row and its current value. */
    async function seedJobs() {
      for (const [jobId, actorId] of [[JOB_OF_ADMIN_A, adminA.userId], [JOB_OF_MEMBER_B, memberB.userId]] as const) {
        await insertBulkJobHeader(query, {
          jobId, actorId, sheetId: mirrorB.records, fieldId: recordField(memberB.orgId, 'cleaning_reason'), scopeFingerprint: 'sheet:all', total: 1,
        })
        await insertBulkJobRowsPending(query, jobId, [{ recordId: mirrorB.rowId, ordinal: 1, state: 'pending', currentValue: employeeName }])
      }
    }

    /** An ordinary sheet in the mirrors' base: a title, a link to B's mirror row, a relation lookup of the employee
     *  name and a formula over the title and the relation lookup, both values stored while they were readable. */
    async function seedRelationSheet() {
      const suffix = randomBytes(6).toString('hex')
      relationSheet.title = 'fld_d14rt_' + suffix
      relationSheet.link = 'fld_d14rl_' + suffix
      relationSheet.relation = 'fld_d14rr_' + suffix
      relationSheet.chained = 'fld_d14rc_' + suffix
      relationSheet.rowId = 'rec_d14r_' + suffix
      relationSheet.storedRelation = 'stored relation ' + employeeName
      relationSheet.storedChained = 'stored chained ' + employeeName
      const nameField = recordField(memberB.orgId, 'employee_name')
      await query('INSERT INTO meta_sheets (id, base_id, name, description) VALUES ($1, $2, $3, NULL)', [RELATION, baseId, 'd14 relation sheet'])
      await query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES
        ($1, $5, 'Title', 'string', '{}'::jsonb, 0),
        ($2, $5, 'Link', 'link', $6::jsonb, 1),
        ($3, $5, 'Relation lookup', 'formula', $7::jsonb, 2),
        ($4, $5, 'Chained', 'formula', $8::jsonb, 3)`,
      [relationSheet.title, relationSheet.link, relationSheet.relation, relationSheet.chained, RELATION,
        JSON.stringify({ foreignSheetId: mirrorB.records }),
        JSON.stringify({ expression: `=RELLOOKUP("${relationSheet.link}", "${nameField}", "${nameField}", "isNotEmpty", "x")` }),
        JSON.stringify({ expression: `=CONCATENATE({${relationSheet.title}}, {${relationSheet.relation}})` })])
      await query("INSERT INTO meta_views (id, sheet_id, name, type) VALUES ($1, $2, 'Grid', 'grid')", ['view_d14r_' + suffix, RELATION])
      await query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3::jsonb, 1)', [relationSheet.rowId, RELATION, JSON.stringify({
        [relationSheet.title]: 'd14 relation row', [relationSheet.link]: [mirrorB.rowId],
        [relationSheet.relation]: relationSheet.storedRelation, [relationSheet.chained]: relationSheet.storedChained,
      })])
      await query('INSERT INTO meta_links (id, field_id, record_id, foreign_record_id) VALUES ($1, $2, $3, $4)',
        ['lnk_d14r_' + suffix, relationSheet.link, relationSheet.rowId, mirrorB.rowId])
    }

    /** For each sheet behind a malformed registry row (BROKEN, UNKNOWN_OBJECT): an ordinary sheet with a lookup of its
     *  title and a stored formula over the lookup, and a queued job of C's member on the malformed sheet itself. */
    async function seedMalformedReaders() {
      for (const target of MALFORMED) {
        const suffix = randomBytes(6).toString('hex')
        const targetField = String((await query('SELECT id FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" LIMIT 1', [target])).rows[0].id)
        const targetRow = String((await query('SELECT id FROM meta_records WHERE sheet_id = $1 LIMIT 1', [target])).rows[0].id)
        const reader = { sheetId: 'sht_aoi15_malformed_' + suffix, rowId: 'rec_d14m_' + suffix, formula: 'fld_d14mf_' + suffix, jobId: 'aibulkjob_aoi15_m_' + suffix }
        const title = 'fld_d14mt_' + suffix
        const link = 'fld_d14ml_' + suffix
        const lookup = 'fld_d14mk_' + suffix
        await query('INSERT INTO meta_sheets (id, base_id, name, description) VALUES ($1, $2, $3, NULL)', [reader.sheetId, baseId, 'd14 malformed reader'])
        await query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES
          ($1, $5, 'Title', 'string', '{}'::jsonb, 0),
          ($2, $5, 'Link', 'link', $6::jsonb, 1),
          ($3, $5, 'Lookup', 'lookup', $7::jsonb, 2),
          ($4, $5, 'Formula', 'formula', $8::jsonb, 3)`,
        [title, link, lookup, reader.formula, reader.sheetId,
          JSON.stringify({ foreignSheetId: target }),
          JSON.stringify({ linkFieldId: link, targetFieldId: targetField, foreignSheetId: target }),
          JSON.stringify({ expression: `=CONCATENATE({${title}}, {${lookup}})` })])
        await query("INSERT INTO meta_views (id, sheet_id, name, type) VALUES ($1, $2, 'Grid', 'grid')", ['view_d14m_' + suffix, reader.sheetId])
        await query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3::jsonb, 1)', [reader.rowId, reader.sheetId, JSON.stringify({
          [title]: 'd14 malformed reader row', [link]: [targetRow], [reader.formula]: 'stored malformed ' + suffix,
        })])
        await query('INSERT INTO meta_links (id, field_id, record_id, foreign_record_id) VALUES ($1, $2, $3, $4)',
          ['lnk_d14m_' + suffix, link, reader.rowId, targetRow])
        await insertBulkJobHeader(query, {
          jobId: reader.jobId, actorId: memberC.userId, sheetId: target, fieldId: targetField, scopeFingerprint: 'sheet:all', total: 1,
        })
        await insertBulkJobRowsPending(query, reader.jobId, [{ recordId: targetRow, ordinal: 1, state: 'pending', currentValue: 'malformed current ' + suffix }])
        malformedReaders.push({ target, targetRow, ...reader })
      }
    }
    const malformedJobCall = (reader: { target: string; targetRow: string }, jobId: string, suffix: '' | '/rows' | '/cancel' | '/commit') =>
      http(`/api/multitable/sheets/${reader.target}/ai/shortcut/bulk-job/${jobId}${suffix}`, memberC.token, suffix === '/cancel' || suffix === '/commit'
        ? { method: 'POST', body: suffix === '/commit' ? { recordIds: [reader.targetRow] } : {} }
        : {})
    const copyOf = (actor: Actor, name: string, headers?: Record<string, string>) =>
      http(`/api/multitable/sheets/${TAINTED}/copy`, actor.token, {
        method: 'POST', body: { withData: true, permissionMode: 'inherit', name }, headers,
      })
    /** The copy's stored formula values and the owner-visible formula of its view, by field name. */
    async function copiedFormulas(newSheetId: string, actor: Actor) {
      const fields = (await query('SELECT id, name FROM meta_fields WHERE sheet_id = $1', [newSheetId])).rows as Array<{ id: string; name: string }>
      const byName = new Map(fields.map((field) => [field.name, field.id]))
      const record = (await query('SELECT data FROM meta_records WHERE sheet_id = $1', [newSheetId])).rows[0]?.data as Record<string, unknown> | undefined
      const view = await viewOf(newSheetId, actor.token)
      const viewRow = (view.body?.data?.rows as Array<{ data: Record<string, unknown> }> | undefined)?.[0]
      const named = (data: Record<string, unknown> | undefined, name: string) => String(data?.[byName.get(name) ?? '__none__'] ?? '')
      return {
        stored: { formula: named(record, 'Formula').includes(employeeName), optOut: named(record, 'Formula opt-out').includes(employeeName) },
        view: { status: view.status, formula: named(viewRow?.data, 'Formula').includes(employeeName) },
      }
    }

    beforeAll(async () => {
      await activate(true)
      adminBClaimless = { ...adminB, token: await mint(adminB.userId, null, 'admin') }
      const data = await storedRow(mirrorB.rowId)
      employeeName = String(data[recordField(memberB.orgId, 'employee_name')] ?? '')
      expect(employeeName.length, 'the mirror row names its employee').toBeGreaterThan(2)
      mirrorStrings = [...new Set(Object.values(data).filter((v): v is string => typeof v === 'string' && v.trim().length >= 6))]
      expect(mirrorStrings.length).toBeGreaterThan(2)
      expect(mirrorStrings).toContain(employeeName)
      await seedLinker()
      await seedFormulaSheet()
      await seedJobs()
      await seedRelationSheet()
      await seedMalformedReaders()
    }, 120_000)

    const JOB_ROUTES = ['', '/rows', '/cancel', '/commit'] as const
    /** What every job route answers `caller` for `jobId` (the request names B in the headers), and the values it holds. */
    async function jobReplies(caller: Actor, jobId: string, label: string): Promise<Record<string, unknown>> {
      const out: Record<string, unknown> = {}
      for (const suffix of JOB_ROUTES) {
        const reply = await jobCall(caller, jobId, suffix, namingB())
        out[`${label} ${suffix || 'poll'}`] = { status: reply.status, body: reply.body, values: leakedIn(JSON.stringify(reply.body)) }
      }
      return out
    }
    /** What every job route answers `caller` for a job id that does not exist, written with `jobId` in its place. */
    async function absentJobReplies(caller: Actor, jobId: string, label: string): Promise<Record<string, unknown>> {
      const absentId = 'aibulkjob_aoi15_absent_' + randomBytes(6).toString('hex')
      const out: Record<string, unknown> = {}
      for (const suffix of JOB_ROUTES) {
        const absent = await jobCall(caller, absentId, suffix)
        expect(absent.status, `${label} ${suffix || 'poll'} absent`).toBe(404)
        out[`${label} ${suffix || 'poll'}`] = { status: 404, body: JSON.parse(JSON.stringify(absent.body).split(absentId).join(jobId)), values: [] }
      }
      return out
    }

    describe('enforcement on', () => {
      beforeAll(async () => {
        await activate(true)
      }, 60_000)

      it('P0 control: the owning member with the claim reads mirror values through the linker, the formula sheet and its own job', async () => {
        const grid = await http(`/api/multitable/view?sheetId=${LINKER}&includeLinkSummaries=true`, memberB.token)
        expect(grid.status, JSON.stringify(grid.body?.error)).toBe(200)
        expect(leakedIn(JSON.stringify(grid.body.data)).length).toBeGreaterThan(0)
        const linkerCsv = await exportOf(LINKER, memberB.token)
        expect(linkerCsv.status).toBe(200)
        expect(leakedIn(linkerCsv.text).length).toBeGreaterThan(0)
        const own = await exportOf(mirrorB.records, memberB.token)
        expect(own.status).toBe(200)
        expect(leakedIn(own.text).length).toBeGreaterThan(0)
        const formulaGrid = await viewOf(TAINTED, memberB.token)
        expect(formulaGrid.status).toBe(200)
        const row = (formulaGrid.body.data.rows as Array<{ id: string; data: Record<string, unknown> }>).find((r) => r.id === formulaSheet.rowId)
        expect(row?.data[formulaSheet.formula]).toBe(formulaSheet.stored)
        expect(row?.data[formulaSheet.formulaOptOut]).toBe(formulaSheet.storedOptOut)
        const poll = await jobCall(memberB, JOB_OF_MEMBER_B, '')
        expect({ status: poll.status, jobId: poll.body.jobId, state: poll.body.state }).toEqual({ status: 200, jobId: JOB_OF_MEMBER_B, state: 'queued' })
        const rows = await jobCall(memberB, JOB_OF_MEMBER_B, '/rows')
        expect(rows.status).toBe(200)
        expect(rows.body.rows.map((r: { currentValue: string }) => r.currentValue)).toEqual([employeeName])
        // The commit route passes the job gate and stops at the job's state.
        const commit = await jobCall(memberB, JOB_OF_MEMBER_B, '/commit')
        expect({ status: commit.status, code: commit.body.error?.code }).toEqual({ status: 409, code: 'BULK_JOB_NOT_COMMITTABLE' })
      }, 60_000)

      it('P1 the export of the mirror itself is refused for a foreign admin, a foreign member, the claimless owner and the claimless owning admin', async () => {
        const seen: Record<string, unknown> = {}
        for (const [label, actor] of [['adminA', adminA], ['memberA', memberA], ['claimless', claimless], ['adminB-claimless', adminBClaimless]] as const) {
          for (const format of ['csv', 'xlsx'] as const) {
            const reply = await exportOf(mirrorB.records, actor.token, format, namingB())
            seen[`${label} ${format}`] = { status: reply.status, leaked: leakedIn(reply.text).length }
          }
        }
        for (const [key, v] of Object.entries(seen)) expect(v, key).toEqual({ status: 403, leaked: 0 })
      }, 60_000)

      it('P2 an ordinary sheet that links the mirror exports no mirror value: link titles and lookups go through gate 3', async () => {
        const seen: Record<string, unknown> = {}
        for (const [label, actor] of [['adminA', adminA], ['memberA', memberA], ['claimless', claimless], ['adminB-claimless', adminBClaimless]] as const) {
          const csv = await exportOf(LINKER, actor.token, 'csv', namingB())
          const xlsx = await exportOf(LINKER, actor.token, 'xlsx', namingB())
          seen[label] = { status: csv.status, leaked: leakedIn(csv.text), hasOwnRow: csv.text.includes('d14 linker row'), xlsx: xlsx.status }
        }
        for (const [key, v] of Object.entries(seen)) expect(v, key).toEqual({ status: 200, leaked: [], hasOwnRow: true, xlsx: 200 })
      }, 60_000)

      it('P3 a batch push on the mirror is refused (gate 2, through the batch source loader) and returns no row value', async () => {
        const seen: Record<string, unknown> = {}
        for (const [label, actor] of [['adminA', adminA], ['adminB-claimless', adminBClaimless], ['memberA', memberA], ['claimless', claimless]] as const) {
          const preview = await http(`/api/multitable/sheets/${mirrorB.records}/batch-pushes/preview`, actor.token, {
            method: 'POST', body: { operationId: randomUUID(), recordIds: [mirrorB.rowId], groupFieldIds: [] }, headers: namingB(),
          })
          const settings = await http(`/api/multitable/sheets/${mirrorB.records}/batch-push-settings`, actor.token, { headers: namingB() })
          const resultConfig = await http(`/api/multitable/sheets/${mirrorB.records}/batch-result-config`, actor.token, { headers: namingB() })
          seen[label] = {
            preview: preview.status, settings: settings.status, resultConfig: resultConfig.status,
            leaked: leakedIn(JSON.stringify(preview.body) + JSON.stringify(settings.body) + JSON.stringify(resultConfig.body)).length,
          }
        }
        for (const [key, v] of Object.entries(seen)) expect(v, key).toEqual({ preview: 403, settings: 403, resultConfig: 403, leaked: 0 })
      }, 60_000)

      it('P5 the YiDa sheet source resolves mirror access through gate 2', async () => {
        const yida = createYidaSheetSourceHostDependencies()
        const seen: Record<string, unknown> = {}
        for (const [label, req] of [
          ['adminA', fakeReq(adminA.userId, ['admin'], adminA.orgId)],
          ['adminB-claimless', fakeReq(adminB.userId, ['admin'])],
          ['memberA', fakeReq(memberA.userId, [], memberA.orgId)],
          ['claimless', fakeReq(memberB.userId, [])],
          ['memberB-owner', fakeReq(memberB.userId, [], memberB.orgId)],
        ] as const) {
          const access = await yida.resolveAccess(req, mirrorB.records)
          seen[label] = { canRead: access.canRead, canExport: access.canExport }
        }
        for (const label of ['adminA', 'adminB-claimless', 'memberA', 'claimless']) expect(seen[label], label).toEqual({ canRead: false, canExport: false })
        expect(seen['memberB-owner']).toEqual({ canRead: true, canExport: true })
      }, 60_000)

      it('T-read a formula value stored from the mirror is dropped on the read sinks, the same-base opt-out included', async () => {
        const formulaKeys = [formulaSheet.formula, formulaSheet.formulaOptOut]
        // Read sinks: the grid read, the single record and the export. The row itself is there; the two formula values are
        // not. One comparison over every caller and sink, so a red names each leg that answered.
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, actor] of [['adminA', adminA], ['memberA', memberA], ['claimless', claimless], ['adminB-claimless', adminBClaimless]] as const) {
          const grid = await http(`/api/multitable/view?sheetId=${TAINTED}`, actor.token, { headers: namingB() })
          const row = (grid.body?.data?.rows as Array<{ id: string; data: Record<string, unknown> }> | undefined)?.find((r) => r.id === formulaSheet.rowId)
          const single = await http(`/api/multitable/records/${formulaSheet.rowId}?sheetId=${TAINTED}`, actor.token, { headers: namingB() })
          const csv = await exportOf(TAINTED, actor.token, 'csv', namingB())
          seen[label] = {
            view: { status: grid.status, title: row?.data[formulaSheet.title], formulas: formulaKeys.filter((key) => key in (row?.data ?? {})) },
            record: { status: single.status, formulas: formulaKeys.filter((key) => key in (single.body?.data?.record?.data ?? {})) },
            export: { status: csv.status, row: csv.text.includes('d14 formula row') },
            values: leakedIn(JSON.stringify(grid.body) + JSON.stringify(single.body) + csv.text),
          }
          expected[label] = {
            view: { status: 200, title: 'd14 formula row', formulas: [] },
            record: { status: 200, formulas: [] },
            export: { status: 200, row: true },
            values: [],
          }
        }
        expect(seen).toEqual(expected)
        // Control: the owning member still reads both stored values.
        const own = await viewOf(TAINTED, memberB.token)
        const ownRow = (own.body.data.rows as Array<{ id: string; data: Record<string, unknown> }>).find((r) => r.id === formulaSheet.rowId)
        expect([ownRow?.data[formulaSheet.formula], ownRow?.data[formulaSheet.formulaOptOut]]).toEqual([formulaSheet.stored, formulaSheet.storedOptOut])
      }, 120_000)

      it('T-recompute a write does not recompute a formula over the mirror from the masked lookups, the same-base opt-out included', async () => {
        // Recompute sink: A's administrator retitles the row. Both stored formula values stay as they were (not replaced by a
        // value computed from the hidden lookups), and the echo carries neither.
        const formulaKeys = [formulaSheet.formula, formulaSheet.formulaOptOut]
        const edit = await http(`/api/multitable/records/${formulaSheet.rowId}`, adminA.token, {
          method: 'PATCH', body: { sheetId: TAINTED, data: { [formulaSheet.title]: 'd14 retitled under enforcement' } }, headers: namingB(),
        })
        const after = await storedRow(formulaSheet.rowId)
        expect({
          status: edit.status,
          echo: formulaKeys.filter((key) => key in (edit.body?.data?.record?.data ?? {})),
          echoValues: leakedIn(JSON.stringify(edit.body)),
          stored: { title: after[formulaSheet.title], formula: after[formulaSheet.formula], optOut: after[formulaSheet.formulaOptOut] },
        }).toEqual({
          status: 200,
          echo: [],
          echoValues: [],
          stored: { title: 'd14 retitled under enforcement', formula: formulaSheet.stored, optOut: formulaSheet.storedOptOut },
        })
      }, 60_000)

      it('J an AI bulk job on the mirror answers its own creator as an absent job: A\'s administrator, and B\'s member without the claim', async () => {
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, caller, jobId] of [['adminA', adminA, JOB_OF_ADMIN_A], ['claimless member B', claimless, JOB_OF_MEMBER_B]] as const) {
          Object.assign(seen, await jobReplies(caller, jobId, label))
          Object.assign(expected, await absentJobReplies(caller, jobId, label))
        }
        expect(seen).toEqual(expected)
        // The refused cancels changed nothing.
        expect([await jobStatus(JOB_OF_ADMIN_A), await jobStatus(JOB_OF_MEMBER_B)]).toEqual(['queued', 'queued'])
        // Control: the creator with B's claim still reads its job, values included.
        const rows = await jobCall(memberB, JOB_OF_MEMBER_B, '/rows')
        expect(rows.status).toBe(200)
        expect(rows.body.rows.map((r: { currentValue: string }) => r.currentValue)).toEqual([employeeName])
      }, 60_000)

      it('T-chain-read a relation lookup of the mirror and a formula over it are both dropped on the read sinks', async () => {
        const formulaKeys = [relationSheet.relation, relationSheet.chained]
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, actor] of [['adminA', adminA], ['memberA', memberA], ['claimless', claimless], ['adminB-claimless', adminBClaimless]] as const) {
          const grid = await http(`/api/multitable/view?sheetId=${RELATION}`, actor.token, { headers: namingB() })
          const row = (grid.body?.data?.rows as Array<{ id: string; data: Record<string, unknown> }> | undefined)?.find((r) => r.id === relationSheet.rowId)
          const single = await http(`/api/multitable/records/${relationSheet.rowId}?sheetId=${RELATION}`, actor.token, { headers: namingB() })
          const csv = await exportOf(RELATION, actor.token, 'csv', namingB())
          seen[label] = {
            view: { status: grid.status, title: row?.data[relationSheet.title], formulas: formulaKeys.filter((key) => key in (row?.data ?? {})) },
            record: { status: single.status, formulas: formulaKeys.filter((key) => key in (single.body?.data?.record?.data ?? {})) },
            export: { status: csv.status, row: csv.text.includes('d14 relation row') },
            values: leakedIn(JSON.stringify(grid.body) + JSON.stringify(single.body) + csv.text),
          }
          expected[label] = {
            view: { status: 200, title: 'd14 relation row', formulas: [] },
            record: { status: 200, formulas: [] },
            export: { status: 200, row: true },
            values: [],
          }
        }
        expect(seen).toEqual(expected)
        // Control: the owning member reads both stored values.
        const own = await viewOf(RELATION, memberB.token)
        const ownRow = (own.body.data.rows as Array<{ id: string; data: Record<string, unknown> }>).find((r) => r.id === relationSheet.rowId)
        expect([ownRow?.data[relationSheet.relation], ownRow?.data[relationSheet.chained]]).toEqual([relationSheet.storedRelation, relationSheet.storedChained])
      }, 120_000)

      it('T-chain-recompute a write does not recompute the formula over the relation lookup of the mirror', async () => {
        const formulaKeys = [relationSheet.relation, relationSheet.chained]
        const edit = await http(`/api/multitable/records/${relationSheet.rowId}`, adminA.token, {
          method: 'PATCH', body: { sheetId: RELATION, data: { [relationSheet.title]: 'd14 relation retitled under enforcement' } }, headers: namingB(),
        })
        const after = await storedRow(relationSheet.rowId)
        expect({
          status: edit.status,
          echo: formulaKeys.filter((key) => key in (edit.body?.data?.record?.data ?? {})),
          echoValues: leakedIn(JSON.stringify(edit.body)),
          stored: { title: after[relationSheet.title], relation: after[relationSheet.relation], chained: after[relationSheet.chained] },
        }).toEqual({
          status: 200,
          echo: [],
          echoValues: [],
          stored: { title: 'd14 relation retitled under enforcement', relation: relationSheet.storedRelation, chained: relationSheet.storedChained },
        })
      }, 60_000)

      it('T-copy the owning organization\'s copy of the formula sheet keeps its formula values; another organization\'s copy stays refused', async () => {
        const name = 'd14 owner copy ' + randomBytes(3).toString('hex')
        const copy = await copyOf(adminB, name)
        const newSheetId = copy.body?.data?.sheet?.id as string | undefined
        expect({ status: copy.status, formulaRecompute: copy.body?.data?.formulaRecompute }, JSON.stringify(copy.body?.error))
          .toEqual({ status: 201, formulaRecompute: { attempted: 1, recomputed: 1, failed: false } })
        expect(await copiedFormulas(String(newSheetId), adminB)).toEqual({ stored: { formula: true, optOut: true }, view: { status: 200, formula: true } })
        const foreignName = 'd14 foreign copy ' + randomBytes(3).toString('hex')
        const foreign = await copyOf(adminA, foreignName, namingB())
        const created = (await query('SELECT COUNT(*)::int AS n FROM meta_sheets WHERE name = $1', [foreignName])).rows[0].n
        expect({ status: foreign.status, code: foreign.body?.error?.code, values: leakedIn(JSON.stringify(foreign.body)), created })
          .toEqual({ status: 403, code: 'COPY_SOURCE_NOT_FULLY_READABLE', values: [], created: 0 })
      }, 120_000)

      it('M a malformed registry row: a formula over a lookup of that sheet is dropped for everyone, and a job on it answers its creator as absent', async () => {
        expect(malformedReaders.map((reader) => reader.target)).toEqual(MALFORMED)
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const reader of malformedReaders) {
          for (const [label, actor] of [['adminA', adminA], ['memberA', memberA], ['memberB', memberB], ['memberC', memberC]] as const) {
            const grid = await viewOf(reader.sheetId, actor.token)
            const row = (grid.body?.data?.rows as Array<{ id: string; data: Record<string, unknown> }> | undefined)?.find((r) => r.id === reader.rowId)
            seen[`${reader.target} ${label}`] = { status: grid.status, row: !!row, formula: !!row && reader.formula in row.data }
            expected[`${reader.target} ${label}`] = { status: 200, row: true, formula: false }
          }
          const absentId = 'aibulkjob_aoi15_absent_' + randomBytes(6).toString('hex')
          for (const suffix of JOB_ROUTES) {
            const reply = await malformedJobCall(reader, reader.jobId, suffix)
            const absent = await malformedJobCall(reader, absentId, suffix)
            seen[`${reader.target} job ${suffix || 'poll'}`] = { status: reply.status, body: reply.body }
            expected[`${reader.target} job ${suffix || 'poll'}`] = { status: 404, body: JSON.parse(JSON.stringify(absent.body).split(absentId).join(reader.jobId)) }
          }
        }
        expect(seen).toEqual(expected)
      }, 120_000)
    })

    describe('switch off: what refused above was the fence', () => {
      beforeAll(async () => {
        await activate(false)
      }, 60_000)

      it('C1 the same exports carry the mirror values', async () => {
        const linker = await exportOf(LINKER, adminA.token)
        expect(linker.status).toBe(200)
        expect(leakedIn(linker.text).length).toBeGreaterThan(0)
        const mirror = await exportOf(mirrorB.records, adminA.token)
        expect(mirror.status).toBe(200)
        expect(leakedIn(mirror.text).length).toBeGreaterThan(0)
        const linkerMemberA = await exportOf(LINKER, memberA.token)
        expect(leakedIn(linkerMemberA.text).length).toBeGreaterThan(0)
      }, 60_000)

      it('C3 the foreign admin builds a batch push on the mirror and it carries row values; the YiDa source lets it read', async () => {
        pushId = randomUUID()
        const preview = await http(`/api/multitable/sheets/${mirrorB.records}/batch-pushes/preview`, adminA.token, {
          method: 'POST', body: { operationId: pushId, recordIds: [mirrorB.rowId], groupFieldIds: [] },
        })
        expect(preview.status, JSON.stringify(preview.body?.error)).toBe(200)
        expect(leakedIn(JSON.stringify(preview.body)).length).toBeGreaterThan(0)
        const yida = createYidaSheetSourceHostDependencies()
        const access = await yida.resolveAccess(fakeReq(adminA.userId, ['admin'], adminA.orgId), mirrorB.records)
        expect(access.canRead).toBe(true)
      }, 60_000)

      it('T-off the read sinks carry the stored formula values, and a write recomputes them', async () => {
        const grid = await viewOf(TAINTED, adminA.token)
        expect(grid.status).toBe(200)
        const row = (grid.body.data.rows as Array<{ id: string; data: Record<string, unknown> }>).find((r) => r.id === formulaSheet.rowId)
        expect([row?.data[formulaSheet.formula], row?.data[formulaSheet.formulaOptOut]]).toEqual([formulaSheet.stored, formulaSheet.storedOptOut])
        const csv = await exportOf(TAINTED, memberA.token)
        expect(csv.text.includes(formulaSheet.stored)).toBe(true)
        const edit = await http(`/api/multitable/records/${formulaSheet.rowId}`, adminA.token, {
          method: 'PATCH', body: { sheetId: TAINTED, data: { [formulaSheet.title]: 'd14 retitled with the switch off' } },
        })
        expect(edit.status, JSON.stringify(edit.body)).toBe(200)
        const after = await storedRow(formulaSheet.rowId)
        for (const key of [formulaSheet.formula, formulaSheet.formulaOptOut]) {
          expect(String(after[key]), key).toContain('d14 retitled with the switch off')
          expect(String(after[key]), key).toContain(employeeName)
        }
      }, 60_000)

      it('J-off each job reads for its creator again, values included, and the cancel is live', async () => {
        for (const [actor, jobId] of [[adminA, JOB_OF_ADMIN_A], [claimless, JOB_OF_MEMBER_B]] as const) {
          const poll = await jobCall(actor, jobId, '')
          expect({ status: poll.status, jobId: poll.body.jobId }).toEqual({ status: 200, jobId })
          const rows = await jobCall(actor, jobId, '/rows')
          expect(rows.status).toBe(200)
          expect(rows.body.rows.map((r: { currentValue: string }) => r.currentValue)).toEqual([employeeName])
          const commit = await jobCall(actor, jobId, '/commit')
          expect({ status: commit.status, code: commit.body.error?.code }).toEqual({ status: 409, code: 'BULK_JOB_NOT_COMMITTABLE' })
        }
        const cancel = await jobCall(adminA, JOB_OF_ADMIN_A, '/cancel')
        expect({ status: cancel.status, cancelled: cancel.body.cancelled }).toEqual({ status: 200, cancelled: true })
        expect(await jobStatus(JOB_OF_ADMIN_A)).toBe('rejected')
      }, 60_000)

      it('T-chain-off the relation lookup and the formula over it are read again, and a write recomputes the formula', async () => {
        const grid = await viewOf(RELATION, adminA.token)
        expect(grid.status).toBe(200)
        const row = (grid.body.data.rows as Array<{ id: string; data: Record<string, unknown> }>).find((r) => r.id === relationSheet.rowId)
        expect([row?.data[relationSheet.relation], row?.data[relationSheet.chained]]).toEqual([relationSheet.storedRelation, relationSheet.storedChained])
        const csv = await exportOf(RELATION, memberA.token)
        expect(csv.text.includes(relationSheet.storedChained)).toBe(true)
        const edit = await http(`/api/multitable/records/${relationSheet.rowId}`, adminA.token, {
          method: 'PATCH', body: { sheetId: RELATION, data: { [relationSheet.title]: 'd14 relation retitled with the switch off' } },
        })
        expect(edit.status, JSON.stringify(edit.body)).toBe(200)
        const chained = String((await storedRow(relationSheet.rowId))[relationSheet.chained])
        expect([chained.includes('d14 relation retitled with the switch off'), chained.includes(employeeName)]).toEqual([true, true])
      }, 60_000)

      it('T-copy-off another organization\'s copy goes through and keeps the formula values: what refused it was the fence', async () => {
        const copy = await copyOf(adminA, 'd14 foreign copy, switch off ' + randomBytes(3).toString('hex'))
        expect({ status: copy.status, formulaRecompute: copy.body?.data?.formulaRecompute }, JSON.stringify(copy.body?.error))
          .toEqual({ status: 201, formulaRecompute: { attempted: 1, recomputed: 1, failed: false } })
        expect(await copiedFormulas(String(copy.body.data.sheet.id), adminA)).toEqual({ stored: { formula: true, optOut: true }, view: { status: 200, formula: true } })
      }, 120_000)

      it('M-off the formulas over the sheets behind malformed rows are read again, and their jobs answer their creator', async () => {
        for (const reader of malformedReaders) {
          const grid = await viewOf(reader.sheetId, memberA.token)
          const row = (grid.body.data.rows as Array<{ id: string; data: Record<string, unknown> }>).find((r) => r.id === reader.rowId)
          expect(!!row && reader.formula in row.data, reader.target).toBe(true)
          const poll = await malformedJobCall(reader, reader.jobId, '')
          expect({ status: poll.status, jobId: poll.body.jobId }, reader.target).toEqual({ status: 200, jobId: reader.jobId })
        }
      }, 60_000)
    })

    describe('enforcement on again: the stored batch push', () => {
      beforeAll(async () => {
        await activate(true)
      }, 60_000)

      it('P4 the push the foreign admin stored with the switch off is not readable under enforcement', async () => {
        expect(pushId).not.toBe('')
        const detail = await http(`/api/multitable/batch-pushes/${pushId}`, adminA.token, { headers: namingB() })
        const refresh = await http(`/api/multitable/batch-pushes/${pushId}/groups/${randomUUID()}/refresh`, adminA.token, {
          method: 'POST', body: {}, headers: namingB(),
        })
        expect({ detail: detail.status, refresh: refresh.status, leaked: leakedIn(JSON.stringify(detail.body) + JSON.stringify(refresh.body)).length })
          .toEqual({ detail: 403, refresh: 403, leaked: 0 })
      }, 60_000)
    })
  })
})
