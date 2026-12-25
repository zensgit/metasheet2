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
 *
 * AOI-16 (D15). Under enforcement, chart data, the automation test-run sample and field schema edits of an ordinary
 * sheet whose fields read B's records mirror read the mirror verdict; the YiDa sheet source is pinned. Each
 * case seeds its own sheet: a link to the mirror row, a lookup, a rollup, a formula over the lookup, a relation lookup, a
 * formula over that one, with values stored from the mirror. Controls: the owning organization, the sheets behind the
 * malformed registry rows, and the switch off.
 *
 * AOI-17 (D16). Values that come from B's records mirror through another ordinary sheet: a sheet M2 whose formula,
 * lookup, rollup or relation lookup reads the mirror, and sheets that read M2's fields (a lookup, a rollup and its filter,
 * a relation lookup and its criteria, a formula over those, lookups and rollups of M2's lookup and rollup with and
 * without stored values on M2), a third sheet that reads those, a sheet that reads itself,
 * and two sheets that read each other. Read sinks, the recompute of a write, a sheet copy, chart data, the test-run
 * sample and field edits. Controls: the owning organization and the switch off.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Request } from 'express'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createYidaSheetSourceHostDependencies } from '../../src/integration/yida-sheet-source-host'
import { parseYidaSheetSourceInput, readYidaSheetSourceRows, yidaSheetSourceErrorCode } from '../../src/integration/yida-sheet-source'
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

  describe('D15 chart data, the test-run sample, the YiDa sheet source and field edits over a mirror', () => {
    const namingB = () => ({ 'X-Tenant-Id': memberB.orgId, 'X-Org-Id': memberB.orgId })
    const REFUSAL = { ok: false, error: { code: 'FORBIDDEN', message: 'Insufficient permissions' } }
    let adminBClaimless: Actor
    let employeeName = ''
    let nameField = ''
    let plainField = ''
    type DerivedSheet = {
      sheetId: string; rowId: string; marker: string
      title: string; link: string; link2: string; lookup: string; rollup: string; formula: string; rel: string; chained: string; plain: string
    }
    type DerivedName = 'lookup' | 'rollup' | 'formula' | 'rel' | 'chained'
    const DERIVED: readonly DerivedName[] = ['lookup', 'rollup', 'formula', 'rel', 'chained']
    const fakeReq = (userId: string, roles: string[], tenant?: string) =>
      ({ user: { id: userId, roles }, ...(tenant ? { authenticatedTenantId: tenant } : {}), headers: {}, query: {}, body: {}, get: () => undefined }) as unknown as Request
    /** The values of the sheet's fields that read the foreign sheet, as they appear in a reply. */
    const valuesIn = (sheet: DerivedSheet, text: string) => (text.includes(sheet.marker) ? [sheet.marker] : [])
    const storedRow = async (rowId: string) => (await query('SELECT data FROM meta_records WHERE id = $1', [rowId])).rows[0]?.data as Record<string, unknown> | undefined
    const fieldRows = async (sheetId: string) =>
      (await query('SELECT id, type, property FROM meta_fields WHERE sheet_id = $1 ORDER BY id', [sheetId])).rows as Array<{ id: string; type: string; property: unknown }>

    /**
     * An ordinary sheet in the mirrors' base: a title, a link to `targetRow` of `target`, a second link to an ordinary
     * sheet, a lookup and a rollup of `targetField`, a formula over the lookup, a relation lookup of `targetField`, a
     * formula over that one and a formula over the title alone. The row holds a value for each field that reads
     * the target, each one naming `marker`.
     */
    async function seedDerived(target: string, targetField: string, targetRow: string, marker: string): Promise<DerivedSheet> {
      const suffix = randomBytes(6).toString('hex')
      const s: DerivedSheet = {
        sheetId: 'sht_aoi16_derived_' + suffix, rowId: 'rec_d15_' + suffix, marker,
        title: 'fld_d15t_' + suffix, link: 'fld_d15l_' + suffix, link2: 'fld_d15m_' + suffix, lookup: 'fld_d15k_' + suffix,
        rollup: 'fld_d15u_' + suffix, formula: 'fld_d15f_' + suffix, rel: 'fld_d15r_' + suffix, chained: 'fld_d15c_' + suffix,
        plain: 'fld_d15p_' + suffix,
      }
      await query('INSERT INTO meta_sheets (id, base_id, name, description) VALUES ($1, $2, $3, NULL)', [s.sheetId, baseId, 'd15 derived sheet'])
      const defs: Array<[string, string, string, unknown]> = [
        [s.title, 'Title', 'string', {}],
        [s.link, 'Link', 'link', { foreignSheetId: target }],
        [s.link2, 'Other link', 'link', { foreignSheetId: PLAIN }],
        [s.lookup, 'Lookup', 'lookup', { linkFieldId: s.link, targetFieldId: targetField, foreignSheetId: target }],
        [s.rollup, 'Rollup', 'rollup', { linkFieldId: s.link, targetFieldId: targetField, aggregation: 'concatenate' }],
        [s.formula, 'Formula', 'formula', { expression: `=CONCATENATE({${s.title}}, {${s.lookup}})` }],
        [s.rel, 'Relation lookup', 'formula', { expression: `=RELLOOKUP("${s.link}", "${targetField}", "${targetField}", "isNotEmpty", "x")` }],
        [s.chained, 'Chained', 'formula', { expression: `=CONCATENATE({${s.title}}, {${s.rel}})` }],
        [s.plain, 'Plain', 'formula', { expression: `={${s.title}}` }],
      ]
      for (const [order, [id, name, type, property]] of defs.entries()) {
        await query('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, $4, $5::jsonb, $6)',
          [id, s.sheetId, name, type, JSON.stringify(property), order])
      }
      for (const [fieldId, dependsOn] of [[s.formula, s.title], [s.formula, s.lookup], [s.rel, s.link], [s.chained, s.title], [s.chained, s.rel], [s.plain, s.title]]) {
        await query('INSERT INTO formula_dependencies (sheet_id, field_id, depends_on_field_id, depends_on_sheet_id) VALUES ($1, $2, $3, NULL)',
          [s.sheetId, fieldId, dependsOn])
      }
      await query("INSERT INTO meta_views (id, sheet_id, name, type) VALUES ($1, $2, 'Grid', 'grid')", ['view_d15_' + suffix, s.sheetId])
      const data: Record<string, unknown> = { [s.title]: 'd15 row', [s.link]: [targetRow], [s.link2]: [], [s.plain]: 'd15 row' }
      for (const name of DERIVED) data[s[name]] = `stored ${name} ${marker}`
      await query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3::jsonb, 1)', [s.rowId, s.sheetId, JSON.stringify(data)])
      await query('INSERT INTO meta_links (id, field_id, record_id, foreign_record_id) VALUES ($1, $2, $3, $4)', ['lnk_d15_' + suffix, s.link, s.rowId, targetRow])
      return s
    }
    const overMirrorB = () => seedDerived(mirrorB.records, nameField, mirrorB.rowId, employeeName)
    async function overMalformed(target: string): Promise<DerivedSheet> {
      const targetField = String((await query('SELECT id FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" LIMIT 1', [target])).rows[0].id)
      const targetRow = String((await query('SELECT id FROM meta_records WHERE sheet_id = $1 LIMIT 1', [target])).rows[0].id)
      return seedDerived(target, targetField, targetRow, 'd15 malformed marker ' + randomBytes(4).toString('hex'))
    }

    const chartPreview = (sheet: DerivedSheet, actor: Actor, fieldId: string) =>
      http(`/api/multitable/sheets/${sheet.sheetId}/charts/preview-data`, actor.token, {
        method: 'POST', body: { type: 'bar', dataSource: { groupByFieldId: fieldId, aggregation: { function: 'count' } } }, headers: namingB(),
      })
    const chartOutcome = (sheet: DerivedSheet, reply: Reply) => ({
      status: reply.status, restricted: reply.body?.metadata?.restricted === true, values: valuesIn(sheet, JSON.stringify(reply.body)),
    })
    const gridValues = async (sheet: DerivedSheet, actor: Actor) => {
      const grid = await http(`/api/multitable/view?sheetId=${sheet.sheetId}`, actor.token, { headers: namingB() })
      expect(grid.status, JSON.stringify(grid.body?.error)).toBe(200)
      return valuesIn(sheet, JSON.stringify(grid.body))
    }
    const patchField = (actor: Actor, fieldId: string, body: unknown) =>
      http(`/api/multitable/fields/${fieldId}`, actor.token, { method: 'PATCH', body, headers: namingB() })
    const deleteField = (actor: Actor, fieldId: string) =>
      http(`/api/multitable/fields/${fieldId}`, actor.token, { method: 'DELETE', headers: namingB() })
    async function configRestore(actor: Actor, sheetId: string, revisionId: string, confirm: 'uncreate' | 'undelete') {
      const preview = await http(`/api/multitable/sheets/${sheetId}/config-restore-preview`, actor.token, { method: 'POST', body: { revisionId }, headers: namingB() })
      expect(preview.status, JSON.stringify(preview.body?.error)).toBe(200)
      return http(`/api/multitable/sheets/${sheetId}/config-restore-execute`, actor.token, {
        method: 'POST', body: { revisionId, previewToken: preview.body.data.previewToken, confirm }, headers: namingB(),
      })
    }
    const revisionOf = async (sheetId: string, entityId: string, action: 'create' | 'delete') => String((await query(
      'SELECT id FROM meta_config_revisions WHERE sheet_id = $1 AND entity_id = $2 AND action = $3 ORDER BY created_at DESC, id DESC LIMIT 1',
      [sheetId, entityId, action])).rows[0]?.id ?? '')

    /** The edit forms: each takes a fresh sheet and makes one edit as `actor`. */
    const EDITS: Record<string, (s: DerivedSheet, actor: Actor) => Promise<Reply>> = {
      'formula to text': (s, a) => patchField(a, s.formula, { type: 'string' }),
      'lookup to text': (s, a) => patchField(a, s.lookup, { type: 'string' }),
      'rollup to text': (s, a) => patchField(a, s.rollup, { type: 'string' }),
      'relation lookup to text': (s, a) => patchField(a, s.rel, { type: 'string' }),
      'relation lookup expression replaced': (s, a) => patchField(a, s.rel, { property: { expression: `={${s.title}}` } }),
      'formula expression replaced (its stored dependency on the lookup)': (s, a) => patchField(a, s.formula, { property: { expression: `={${s.title}}` } }),
      'link to text': (s, a) => patchField(a, s.link, { type: 'string' }),
      'link re-pointed to an ordinary sheet': (s, a) => patchField(a, s.link, { property: { foreignSheetId: PLAIN } }),
      'lookup re-pointed to the other link': (s, a) => patchField(a, s.lookup, { property: { linkFieldId: s.link2, targetFieldId: plainField, foreignSheetId: PLAIN } }),
      'delete the lookup (the formula\'s input)': (s, a) => deleteField(a, s.lookup),
      'delete the link': (s, a) => deleteField(a, s.link),
      'delete the relation lookup (the chained formula\'s input)': (s, a) => deleteField(a, s.rel),
    }
    /** One edit on a fresh sheet: the reply, whether the fields and the row are as they were, and what two foreign
     *  readers and the editor read in the grid afterwards. */
    async function edited(make: () => Promise<DerivedSheet>, edit: (s: DerivedSheet, actor: Actor) => Promise<Reply>, actor: Actor) {
      const s = await make()
      const fieldsBefore = await fieldRows(s.sheetId)
      const rowBefore = await storedRow(s.rowId)
      const reply = await edit(s, actor)
      return {
        status: reply.status, body: reply.status === 403 ? reply.body : 'not refused',
        unchanged: { fields: isDeepStrictEqual(await fieldRows(s.sheetId), fieldsBefore), row: isDeepStrictEqual(await storedRow(s.rowId), rowBefore) },
        values: { adminA: await gridValues(s, adminA), memberA: await gridValues(s, memberA) },
      }
    }
    const REFUSED_EDIT = { status: 403, body: REFUSAL, unchanged: { fields: true, row: true }, values: { adminA: [], memberA: [] } }
    const ownerValues = async (s: DerivedSheet) => gridValues(s, memberB)
    const postField = (actor: Actor, body: Record<string, unknown>) =>
      http('/api/multitable/fields', actor.token, { method: 'POST', body, headers: namingB() })
    /** A test-run of a rule (made by B's administrator) on the sheet's row, as `actor`. */
    async function testRunOf(s: DerivedSheet, actor: Actor) {
      const rule = await http(`/api/multitable/sheets/${s.sheetId}/automations`, adminB.token, {
        method: 'POST', body: { name: 'd15 test run', triggerType: 'record.updated', triggerConfig: {}, actionType: 'lock_record', actionConfig: { locked: false } },
      })
      expect(rule.status, JSON.stringify(rule.body?.error)).toBe(200)
      return http(`/api/multitable/sheets/${s.sheetId}/automations/${String(rule.body.data.rule.id)}/test`, actor.token, {
        method: 'POST', body: { recordId: s.rowId }, headers: namingB(),
      })
    }
    /** Every value under `key`, anywhere in `node`. */
    const valuesUnderKey = (node: unknown, key: string, found: unknown[] = []): unknown[] => {
      if (Array.isArray(node)) {
        for (const item of node) valuesUnderKey(item, key, found)
      } else if (node && typeof node === 'object') {
        for (const [k, value] of Object.entries(node as Record<string, unknown>)) {
          if (k === key) found.push(value)
          valuesUnderKey(value, key, found)
        }
      }
      return found
    }
    /** How many values under the formula's key, in a reply, name the marker. */
    const formulaKeyValues = (s: DerivedSheet, body: unknown) =>
      valuesUnderKey(body, s.formula).filter((value) => JSON.stringify(value ?? null).includes(s.marker)).length
    /** The formula reads the lookup and the rollup (its expression and its dependency rows). */
    async function withFormulaOverLookupAndRollup(s: DerivedSheet): Promise<DerivedSheet> {
      await query('UPDATE meta_fields SET property = $2::jsonb WHERE id = $1',
        [s.formula, JSON.stringify({ expression: `=CONCATENATE({${s.title}}, {${s.lookup}}, {${s.rollup}})` })])
      await query('INSERT INTO formula_dependencies (sheet_id, field_id, depends_on_field_id, depends_on_sheet_id) VALUES ($1, $2, $3, NULL)',
        [s.sheetId, s.formula, s.rollup])
      return s
    }
    /** A second lookup, of A's own records mirror through a second link, and the formula over it and B's lookup (A's first). */
    async function withLookupOfMirrorA(s: DerivedSheet): Promise<DerivedSheet> {
      const suffix = randomBytes(4).toString('hex')
      const linkA = 'fld_d15la_' + suffix
      const lookupA = 'fld_d15ka_' + suffix
      const nameA = recordField(memberA.orgId, 'employee_name')
      await query('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, $4, $5::jsonb, $6)',
        [linkA, s.sheetId, 'Link A', 'link', JSON.stringify({ foreignSheetId: mirrorA.records }), 20])
      await query('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, $4, $5::jsonb, $6)',
        [lookupA, s.sheetId, 'Lookup A', 'lookup', JSON.stringify({ linkFieldId: linkA, targetFieldId: nameA, foreignSheetId: mirrorA.records }), 21])
      await query('UPDATE meta_fields SET property = $2::jsonb WHERE id = $1',
        [s.formula, JSON.stringify({ expression: `=CONCATENATE({${lookupA}}, {${s.lookup}})` })])
      await query('DELETE FROM formula_dependencies WHERE sheet_id = $1 AND field_id = $2', [s.sheetId, s.formula])
      for (const dependsOn of [lookupA, s.lookup]) {
        await query('INSERT INTO formula_dependencies (sheet_id, field_id, depends_on_field_id, depends_on_sheet_id) VALUES ($1, $2, $3, NULL)',
          [s.sheetId, s.formula, dependsOn])
      }
      await query('UPDATE meta_records SET data = data || $2::jsonb WHERE id = $1', [s.rowId, JSON.stringify({ [linkA]: [mirrorA.rowId] })])
      await query('INSERT INTO meta_links (id, field_id, record_id, foreign_record_id) VALUES ($1, $2, $3, $4)', ['lnk_d15a_' + suffix, linkA, s.rowId, mirrorA.rowId])
      return s
    }

    beforeAll(async () => {
      await activate(true)
      vi.stubEnv('MULTITABLE_ENABLE_CONFIG_UNCREATE', 'true')
      vi.stubEnv('MULTITABLE_ENABLE_CONFIG_UNDELETE', 'true')
      vi.stubEnv('MULTITABLE_TOMBSTONE_CAPTURE_ENABLED', 'true')
      adminBClaimless = { ...adminB, token: await mint(adminB.userId, null, 'admin') }
      nameField = recordField(memberB.orgId, 'employee_name')
      employeeName = String((await storedRow(mirrorB.rowId))?.[nameField] ?? '')
      expect(employeeName.length, 'the mirror row names its employee').toBeGreaterThan(2)
      plainField = String((await query('SELECT id FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" LIMIT 1', [PLAIN])).rows[0].id)
    }, 120_000)

    afterAll(() => {
      vi.stubEnv('MULTITABLE_ENABLE_CONFIG_UNCREATE', 'false')
      vi.stubEnv('MULTITABLE_ENABLE_CONFIG_UNDELETE', 'false')
      vi.stubEnv('MULTITABLE_TOMBSTONE_CAPTURE_ENABLED', 'false')
    })

    describe('enforcement on', () => {
      beforeAll(async () => {
        await activate(true)
      }, 60_000)

      it('chart data: chart preview over a field that reads the mirror answers restricted for a foreign admin, a foreign member, the claimless owner and the claimless owning admin; the title still charts', async () => {
        const s = await overMirrorB()
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, actor] of [['adminA', adminA], ['memberA', memberA], ['claimless', claimless], ['adminB-claimless', adminBClaimless]] as const) {
          for (const name of DERIVED) {
            seen[`${label} ${name}`] = chartOutcome(s, await chartPreview(s, actor, s[name]))
            expected[`${label} ${name}`] = { status: 200, restricted: true, values: [] }
          }
          const title = await chartPreview(s, actor, s.title)
          seen[`${label} title`] = { status: title.status, restricted: title.body?.metadata?.restricted === true, labels: title.body?.dataPoints?.map((p: { label: string }) => p.label) }
          expected[`${label} title`] = { status: 200, restricted: false, labels: ['d15 row'] }
        }
        expect(seen).toEqual(expected)
        // Control: the owning member reads the stored formula value as a group label.
        expect(chartOutcome(s, await chartPreview(s, memberB, s.formula))).toEqual({ status: 200, restricted: false, values: [employeeName] })
      }, 120_000)

      it('chart data: a saved chart over the formula answers restricted for the foreign callers; the owning member reads it', async () => {
        const s = await overMirrorB()
        const created = await http(`/api/multitable/sheets/${s.sheetId}/charts`, adminB.token, {
          method: 'POST', body: { name: 'd15 chart', type: 'bar', dataSource: { groupByFieldId: s.formula, aggregation: { function: 'count' } } },
        })
        expect(created.status, JSON.stringify(created.body)).toBe(201)
        const data = (actor: Actor) => http(`/api/multitable/sheets/${s.sheetId}/charts/${created.body.id}/data`, actor.token, { headers: namingB() })
        const seen: Record<string, unknown> = {}
        for (const [label, actor] of [['adminA', adminA], ['memberA', memberA], ['claimless', claimless], ['adminB-claimless', adminBClaimless]] as const) {
          seen[label] = chartOutcome(s, await data(actor))
        }
        expect(seen).toEqual(Object.fromEntries(Object.keys(seen).map((label) => [label, { status: 200, restricted: true, values: [] }])))
        expect(chartOutcome(s, await data(memberB))).toEqual({ status: 200, restricted: false, values: [employeeName] })
      }, 120_000)

      it('chart data: malformed registry rows: a chart over the formula is restricted for everyone', async () => {
        const seen: Record<string, unknown> = {}
        for (const target of MALFORMED) {
          const s = await overMalformed(target)
          for (const [label, actor] of [['adminA', adminA], ['memberA', memberA], ['memberB', memberB], ['memberC', memberC]] as const) {
            seen[`${target} ${label}`] = chartOutcome(s, await chartPreview(s, actor, s.formula))
          }
        }
        expect(seen).toEqual(Object.fromEntries(Object.keys(seen).map((key) => [key, { status: 200, restricted: true, values: [] }])))
      }, 120_000)

      it('test-run sample: the automation test-run leaves the fields that read the mirror out of its sample for the foreign callers; the owning admin sees them', async () => {
        const s = await overMirrorB()
        const rule = await http(`/api/multitable/sheets/${s.sheetId}/automations`, adminB.token, {
          method: 'POST', body: { name: 'd15 test run', triggerType: 'record.updated', triggerConfig: {}, actionType: 'lock_record', actionConfig: { locked: false } },
        })
        expect(rule.status, JSON.stringify(rule.body?.error)).toBe(200)
        const ruleId = String(rule.body.data.rule.id)
        const testRun = (actor: Actor) => http(`/api/multitable/sheets/${s.sheetId}/automations/${ruleId}/test`, actor.token, {
          method: 'POST', body: { recordId: s.rowId }, headers: namingB(),
        })
        const seen: Record<string, unknown> = {}
        for (const [label, actor] of [['adminA', adminA], ['adminB-claimless', adminBClaimless]] as const) {
          const reply = await testRun(actor)
          seen[label] = { status: reply.status, title: JSON.stringify(reply.body).includes('d15 row'), values: valuesIn(s, JSON.stringify(reply.body)) }
        }
        expect(seen).toEqual({ adminA: { status: 200, title: true, values: [] }, 'adminB-claimless': { status: 200, title: true, values: [] } })
        const own = await testRun(adminB)
        expect({ status: own.status, values: valuesIn(s, JSON.stringify(own.body)) }).toEqual({ status: 200, values: [employeeName] })
        // Malformed registry rows: left out for everyone.
        for (const target of MALFORMED) {
          const m = await overMalformed(target)
          const mRule = await http(`/api/multitable/sheets/${m.sheetId}/automations`, adminB.token, {
            method: 'POST', body: { name: 'd15 test run malformed', triggerType: 'record.updated', triggerConfig: {}, actionType: 'lock_record', actionConfig: { locked: false } },
          })
          expect(mRule.status).toBe(200)
          for (const actor of [adminA, adminB]) {
            const reply = await http(`/api/multitable/sheets/${m.sheetId}/automations/${mRule.body.data.rule.id}/test`, actor.token, { method: 'POST', body: { recordId: m.rowId } })
            expect({ status: reply.status, values: valuesIn(m, JSON.stringify(reply.body)) }, target).toEqual({ status: 200, values: [] })
          }
        }
      }, 120_000)

      it('test-run sample, pin: the YiDa sheet source refuses every field that reads the mirror as a column or a view filter, for every caller, the owner included; a title column reads', async () => {
        const s = await overMirrorB()
        const filterView = 'view_d15_filter_' + randomBytes(4).toString('hex')
        await query("INSERT INTO meta_views (id, sheet_id, name, type, filter_info) VALUES ($1, $2, 'Filtered', 'grid', $3::jsonb)",
          [filterView, s.sheetId, JSON.stringify({ conjunction: 'and', conditions: [{ fieldId: s.formula, operator: 'contains', value: 'stored' }] })])
        const yida = createYidaSheetSourceHostDependencies()
        const read = (req: Request, columns: Array<{ fieldId: string; source: string }>, viewId?: string) =>
          readYidaSheetSourceRows(req, parseYidaSheetSourceInput({ kind: 'sheet', sheetId: s.sheetId, ...(viewId ? { viewId } : {}), columns }), yida)
            .then((result) => ({ rows: result.rowCount, values: valuesIn(s, result.rowsText), title: result.rowsText.includes('d15 row') }), (error) => yidaSheetSourceErrorCode(error))
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, req] of [
          ['adminA', fakeReq(adminA.userId, ['admin'], adminA.orgId)],
          ['memberA', fakeReq(memberA.userId, [], memberA.orgId)],
          ['claimless', fakeReq(memberB.userId, [])],
          ['memberB-owner', fakeReq(memberB.userId, [], memberB.orgId)],
        ] as const) {
          for (const name of DERIVED) {
            seen[`${label} ${name}`] = await read(req, [{ fieldId: s[name], source: 'v' }])
            expected[`${label} ${name}`] = 'YIDA_SHEET_SOURCE_UNSUPPORTED'
          }
          seen[`${label} title`] = await read(req, [{ fieldId: s.title, source: 't' }])
          expected[`${label} title`] = { rows: 1, values: [], title: true }
          seen[`${label} filter`] = await read(req, [{ fieldId: s.title, source: 't' }], filterView)
          expected[`${label} filter`] = 'YIDA_SHEET_SOURCE_UNSUPPORTED'
        }
        expect(seen).toEqual(expected)
      }, 120_000)

      it('field edits: every edit form after which a field no longer reads the mirror is refused 403 FORBIDDEN for A\'s administrator; fields and row are unchanged', async () => {
        const seen: Record<string, unknown> = {}
        for (const [form, edit] of Object.entries(EDITS)) seen[form] = await edited(() => overMirrorB(), edit, adminA)
        expect(seen).toEqual(Object.fromEntries(Object.keys(EDITS).map((form) => [form, REFUSED_EDIT])))
      }, 300_000)

      it('field edits: the claimless owning admin and the owning admin with the claim are refused too; the owning member\'s grid answers as before', async () => {
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, actor] of [['adminB-claimless', adminBClaimless], ['adminB', adminB]] as const) {
          for (const form of ['formula to text', 'delete the lookup (the formula\'s input)', 'link re-pointed to an ordinary sheet'] as const) {
            let sheet: DerivedSheet | undefined
            const outcome = await edited(async () => (sheet = await overMirrorB()), EDITS[form], actor)
            seen[`${label} ${form}`] = { ...outcome, owner: await ownerValues(sheet as DerivedSheet) }
            expected[`${label} ${form}`] = { ...REFUSED_EDIT, owner: [employeeName] }
          }
        }
        expect(seen).toEqual(expected)
      }, 300_000)

      it('field edits: controls: a rename, and the drop of a field nothing else reads through, go through for A\'s administrator', async () => {
        const rename = await edited(() => overMirrorB(), (s, a) => patchField(a, s.formula, { name: 'd15 renamed formula' }), adminA)
        const dropLeaf = await edited(() => overMirrorB(), (s, a) => deleteField(a, s.chained), adminA)
        expect({ rename: { status: rename.status, values: rename.values }, dropLeaf: { status: dropLeaf.status, values: dropLeaf.values } })
          .toEqual({ rename: { status: 200, values: { adminA: [], memberA: [] } }, dropLeaf: { status: 200, values: { adminA: [], memberA: [] } } })
      }, 120_000)

      it('field edits: malformed registry rows: the same edits are refused for everyone', async () => {
        const seen: Record<string, unknown> = {}
        for (const target of MALFORMED) {
          for (const form of ['formula to text', 'delete the lookup (the formula\'s input)'] as const) {
            seen[`${target} ${form}`] = await edited(() => overMalformed(target), EDITS[form], adminA)
          }
        }
        expect(seen).toEqual(Object.fromEntries(Object.keys(seen).map((key) => [key, REFUSED_EDIT])))
      }, 300_000)

      let refusedUndelete: { sheet: DerivedSheet; revisionId: string } | undefined
      it('field edits: config restore: un-creating the lookup and undeleting the formula without its lookup are refused 403 FORBIDDEN; an undelete with the lookup live goes through', async () => {
        // Un-create: B's administrator made the lookup through the field route, so it has a create revision.
        const created = await overMirrorB()
        await query('DELETE FROM meta_fields WHERE id = $1', [created.lookup])
        const post = await http(`/api/multitable/fields`, adminB.token, {
          method: 'POST', body: { sheetId: created.sheetId, id: created.lookup, name: 'Lookup', type: 'lookup', property: { linkFieldId: created.link, targetFieldId: nameField, foreignSheetId: mirrorB.records } },
        })
        expect(post.status, JSON.stringify(post.body?.error)).toBeLessThan(300)
        const createRevision = await revisionOf(created.sheetId, created.lookup, 'create')
        expect(createRevision).not.toBe('')
        const uncreate: Record<string, unknown> = {}
        for (const [label, actor] of [['adminA', adminA], ['adminB', adminB]] as const) {
          const reply = await configRestore(actor, created.sheetId, createRevision, 'uncreate')
          uncreate[label] = { status: reply.status, body: reply.body, lookup: (await fieldRows(created.sheetId)).some((f) => f.id === created.lookup) }
        }
        expect(uncreate).toEqual({ adminA: { status: 403, body: REFUSAL, lookup: true }, adminB: { status: 403, body: REFUSAL, lookup: true } })
        expect(await gridValues(created, adminA)).toEqual([])

        // Undelete: B's administrator deleted the formula (its value went to a tombstone), then the lookup.
        const s = await overMirrorB()
        expect((await deleteField(adminB, s.formula)).status).toBe(200)
        expect((await deleteField(adminB, s.lookup)).status).toBe(200)
        const deleteRevision = await revisionOf(s.sheetId, s.formula, 'delete')
        const undelete: Record<string, unknown> = {}
        for (const [label, actor] of [['adminA', adminA], ['adminB', adminB]] as const) {
          const reply = await configRestore(actor, s.sheetId, deleteRevision, 'undelete')
          undelete[label] = { status: reply.status, body: reply.body, formula: (await fieldRows(s.sheetId)).some((f) => f.id === s.formula), stored: s.formula in ((await storedRow(s.rowId)) ?? {}) }
        }
        expect(undelete).toEqual({
          adminA: { status: 403, body: REFUSAL, formula: false, stored: false },
          adminB: { status: 403, body: REFUSAL, formula: false, stored: false },
        })
        refusedUndelete = { sheet: s, revisionId: deleteRevision }

        // Control: the formula alone deleted; its lookup is live, so the undelete goes through and the value stays withheld.
        const live = await overMirrorB()
        expect((await deleteField(adminB, live.formula)).status).toBe(200)
        const back = await configRestore(adminA, live.sheetId, await revisionOf(live.sheetId, live.formula, 'delete'), 'undelete')
        expect({ status: back.status, stored: live.formula in ((await storedRow(live.rowId)) ?? {}), values: await gridValues(live, adminA) })
          .toEqual({ status: 200, stored: true, values: [] })
      }, 300_000)

      it('field edits: a field create under an id the sheet\'s config history names is refused 403 FORBIDDEN for every administrator, the owning ones included; a new id and a generated id go through', async () => {
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        const refused = { status: 403, body: REFUSAL, created: false }
        const s = await overMirrorB()
        expect((await deleteField(adminA, s.formula)).status).toBe(200)
        for (const [label, actor] of [['adminA', adminA], ['adminB', adminB], ['adminB-claimless', adminBClaimless]] as const) {
          const reply = await postField(actor, { sheetId: s.sheetId, id: s.formula, name: 'Formula again', type: 'string' })
          seen[label] = { status: reply.status, body: reply.body, created: (await fieldRows(s.sheetId)).some((f) => f.id === s.formula) }
          expected[label] = refused
        }
        seen.newId = (await postField(adminA, { sheetId: s.sheetId, id: 'fld_d15n_' + randomBytes(4).toString('hex'), name: 'New', type: 'string' })).status
        seen.generated = (await postField(adminA, { sheetId: s.sheetId, name: 'Generated', type: 'string' })).status
        Object.assign(expected, { newId: 201, generated: 201 })
        // Malformed registry rows: the same.
        for (const target of MALFORMED) {
          const m = await overMalformed(target)
          expect((await deleteField(adminA, m.formula)).status).toBe(200)
          const reply = await postField(adminA, { sheetId: m.sheetId, id: m.formula, name: 'Formula again', type: 'string' })
          seen[target] = { status: reply.status, body: reply.body, created: (await fieldRows(m.sheetId)).some((f) => f.id === m.formula) }
          expected[target] = refused
        }
        expect(seen).toEqual(expected)
      }, 300_000)

      it('field edits: after the formula is dropped, A reads none of its values in the row\'s history, its version restore or its trash restore', async () => {
        // The version restore and the record history: the owner writes the row first (a revision of the whole row).
        const s = await overMirrorB()
        expect((await http(`/api/multitable/records/${s.rowId}`, memberB.token, { method: 'PATCH', body: { sheetId: s.sheetId, data: { [s.title]: 'd15 owner edit' } } })).status).toBe(200)
        expect((await deleteField(adminA, s.formula)).status).toBe(200)
        expect((await postField(adminA, { sheetId: s.sheetId, id: s.formula, name: 'Formula again', type: 'string' })).status).toBe(403)
        const history = await http(`/api/multitable/sheets/${s.sheetId}/records/${s.rowId}/history`, adminA.token, { headers: namingB() })
        const revision = (await query('SELECT version FROM meta_record_revisions WHERE record_id = $1 ORDER BY created_at DESC LIMIT 1', [s.rowId])).rows[0] as { version: unknown }
        const current = (await query('SELECT version FROM meta_records WHERE id = $1', [s.rowId])).rows[0] as { version: unknown }
        const restore = await http(`/api/multitable/sheets/${s.sheetId}/records/${s.rowId}/restore`, adminA.token, {
          method: 'POST', body: { targetVersion: Number(revision.version), expectedVersion: Number(current.version), fieldIds: [s.formula] }, headers: namingB(),
        })
        // The trash restore of the row.
        const t = await overMirrorB()
        const trashed = await http(`/api/multitable/records/${t.rowId}`, adminA.token, { method: 'DELETE', headers: namingB() })
        expect((await deleteField(adminA, t.formula)).status).toBe(200)
        const tPost = await postField(adminA, { sheetId: t.sheetId, id: t.formula, name: 'Formula again', type: 'string' })
        const back = await http(`/api/multitable/records/${t.rowId}/restore`, adminA.token, { method: 'POST', body: {}, headers: namingB() })
        const grid = async (sheet: DerivedSheet, actor: Actor) =>
          formulaKeyValues(sheet, (await http(`/api/multitable/view?sheetId=${sheet.sheetId}`, actor.token, { headers: namingB() })).body)
        expect({
          history: { status: history.status, formula: formulaKeyValues(s, history.body?.data?.items) },
          restore: { status: restore.status, stored: s.formula in ((await storedRow(s.rowId)) ?? {}) },
          afterRestore: { adminA: await grid(s, adminA), memberA: await grid(s, memberA), sample: formulaKeyValues(s, (await testRunOf(s, adminA)).body) },
          trash: { trashed: trashed.status, post: tPost.status, back: back.status },
          afterTrash: { adminA: await grid(t, adminA), memberA: await grid(t, memberA), sample: formulaKeyValues(t, (await testRunOf(t, adminA)).body) },
        }).toEqual({
          history: { status: 200, formula: 0 },
          restore: { status: 200, stored: false },
          afterRestore: { adminA: 0, memberA: 0, sample: 0 },
          trash: { trashed: 200, post: 403, back: 200 },
          afterTrash: { adminA: 0, memberA: 0, sample: 0 },
        })
      }, 300_000)

      it('test-run sample: the sample holds only fields of the sheet, for A\'s administrator, for the owning administrator and over malformed registry rows', async () => {
        const putBack = async (s: DerivedSheet) => {
          expect((await http(`/api/multitable/records/${s.rowId}`, adminA.token, { method: 'DELETE', headers: namingB() })).status).toBe(200)
          expect((await deleteField(adminA, s.formula)).status).toBe(200)
          expect((await http(`/api/multitable/records/${s.rowId}/restore`, adminA.token, { method: 'POST', body: {}, headers: namingB() })).status).toBe(200)
          expect(s.formula in ((await storedRow(s.rowId)) ?? {}), 'the row holds the formula\'s key').toBe(true)
          return s
        }
        const s = await putBack(await overMirrorB())
        const sampleOf = async (sheet: DerivedSheet, actor: Actor) => {
          const reply = await testRunOf(sheet, actor)
          return {
            status: reply.status, formula: formulaKeyValues(sheet, reply.body),
            others: [sheet.lookup, sheet.rollup, sheet.rel, sheet.chained].filter((id) => valuesUnderKey(reply.body, id).some((v) => JSON.stringify(v ?? null).includes(sheet.marker))).length,
          }
        }
        const seen: Record<string, unknown> = { adminA: await sampleOf(s, adminA), adminB: await sampleOf(s, adminB) }
        const expected: Record<string, unknown> = { adminA: { status: 200, formula: 0, others: 0 }, adminB: { status: 200, formula: 0, others: 4 } }
        for (const target of MALFORMED) {
          const m = await putBack(await overMalformed(target))
          seen[target] = await sampleOf(m, adminB)
          expected[target] = { status: 200, formula: 0, others: 0 }
        }
        expect(seen).toEqual(expected)
      }, 300_000)

      it('field edits: undeleting a field whose inputs were replaced after its delete is refused 403 FORBIDDEN for A\'s administrator and the owning administrator; a lookup undeleted with its link live, or naming its sheet itself, goes through', async () => {
        type World = { s: DerivedSheet; revisionId: string; field: string }
        // The edits before the undelete are made with the switch off, which is how such a sheet comes to be.
        await activate(false)
        const worlds: Record<string, World> = {}
        // The formula is dropped, then its lookup; then a text field is created as shown.
        const a1 = await overMirrorB()
        expect((await deleteField(adminB, a1.formula)).status).toBe(200)
        expect((await deleteField(adminB, a1.lookup)).status).toBe(200)
        expect((await postField(adminB, { sheetId: a1.sheetId, id: a1.lookup, name: 'Text', type: 'string' })).status).toBe(201)
        worlds['lookup replaced'] = { s: a1, revisionId: await revisionOf(a1.sheetId, a1.formula, 'delete'), field: a1.formula }
        // As above, then the text field is dropped again before the undelete.
        const a2 = await overMirrorB()
        expect((await deleteField(adminB, a2.formula)).status).toBe(200)
        expect((await deleteField(adminB, a2.lookup)).status).toBe(200)
        expect((await postField(adminB, { sheetId: a2.sheetId, id: a2.lookup, name: 'Text', type: 'string' })).status).toBe(201)
        expect((await deleteField(adminB, a2.lookup)).status).toBe(200)
        worlds['lookup replaced, then dropped'] = { s: a2, revisionId: await revisionOf(a2.sheetId, a2.formula, 'delete'), field: a2.formula }
        // The chained formula is dropped, then the relation lookup; then a text field is created as shown.
        const a3 = await overMirrorB()
        expect((await deleteField(adminB, a3.chained)).status).toBe(200)
        expect((await deleteField(adminB, a3.rel)).status).toBe(200)
        expect((await postField(adminB, { sheetId: a3.sheetId, id: a3.rel, name: 'Text', type: 'string' })).status).toBe(201)
        worlds['relation lookup replaced'] = { s: a3, revisionId: await revisionOf(a3.sheetId, a3.chained, 'delete'), field: a3.chained }
        // A lookup that names its sheet through its link only is dropped (the formula first), then the link (the fields
        // over it first).
        const l1 = await overMirrorB()
        await query("UPDATE meta_fields SET property = property - 'foreignSheetId' WHERE id = $1", [l1.lookup])
        for (const id of [l1.formula, l1.lookup, l1.rollup, l1.chained, l1.rel, l1.link]) expect((await deleteField(adminB, id)).status).toBe(200)
        worlds['lookup, its link dropped after it'] = { s: l1, revisionId: await revisionOf(l1.sheetId, l1.lookup, 'delete'), field: l1.lookup }
        // Control: the same with a lookup that names its sheet itself.
        const c3 = await overMirrorB()
        for (const id of [c3.formula, c3.lookup, c3.rollup, c3.chained, c3.rel, c3.link]) expect((await deleteField(adminB, id)).status).toBe(200)
        // The rollup is dropped, then the link.
        const l2 = await overMirrorB()
        for (const id of [l2.rollup, l2.formula, l2.lookup, l2.chained, l2.rel, l2.link]) expect((await deleteField(adminB, id)).status).toBe(200)
        worlds['rollup, its link dropped after it'] = { s: l2, revisionId: await revisionOf(l2.sheetId, l2.rollup, 'delete'), field: l2.rollup }
        // Control: the formula and its lookup dropped, nothing re-created; then the lookup alone, its link live.
        const c1 = await overMirrorB()
        expect((await deleteField(adminB, c1.formula)).status).toBe(200)
        expect((await deleteField(adminB, c1.lookup)).status).toBe(200)
        const c2 = await overMirrorB()
        expect((await deleteField(adminB, c2.formula)).status).toBe(200)
        expect((await deleteField(adminB, c2.lookup)).status).toBe(200)
        await activate(true)
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [name, world] of Object.entries(worlds)) {
          for (const [label, actor] of [['adminA', adminA], ['adminB', adminB]] as const) {
            const reply = await configRestore(actor, world.s.sheetId, world.revisionId, 'undelete')
            seen[`${name} ${label}`] = { status: reply.status, body: reply.body, back: (await fieldRows(world.s.sheetId)).some((f) => f.id === world.field) }
            expected[`${name} ${label}`] = { status: 403, body: REFUSAL, back: false }
          }
        }
        const control1 = await configRestore(adminA, c1.sheetId, await revisionOf(c1.sheetId, c1.formula, 'delete'), 'undelete')
        const control2 = await configRestore(adminA, c2.sheetId, await revisionOf(c2.sheetId, c2.lookup, 'delete'), 'undelete')
        const control3 = await configRestore(adminA, c3.sheetId, await revisionOf(c3.sheetId, c3.lookup, 'delete'), 'undelete')
        seen.controls = {
          formulaWithoutItsLookup: control1.status, lookupWithItsLinkLive: control2.status,
          lookupNamingItsSheet: { status: control3.status, chart: chartOutcome(c3, await chartPreview(c3, adminA, c3.lookup)) },
        }
        expected.controls = {
          formulaWithoutItsLookup: 403, lookupWithItsLinkLive: 200,
          lookupNamingItsSheet: { status: 200, chart: { status: 200, restricted: true, values: [] } },
        }
        expect(seen).toEqual(expected)
      }, 600_000)

      it('field edits: two edits that each leave the formula one input, sent together twelve times over: at most one goes through each time and none answers a server error', async () => {
        const runs: Array<{ statuses: number[]; inputs: number }> = []
        for (let i = 0; i < 12; i++) {
          const s = await withFormulaOverLookupAndRollup(await overMirrorB())
          // Even runs drop both inputs; odd runs drop the lookup while the formula's expression drops the rollup.
          const second = i % 2 === 0 ? deleteField(adminA, s.rollup)
            : patchField(adminA, s.formula, { property: { expression: `=CONCATENATE({${s.title}}, {${s.lookup}})` } })
          const replies = await Promise.all([deleteField(adminA, s.lookup), second])
          const fields = await fieldRows(s.sheetId)
          const formula = fields.find((f) => f.id === s.formula)
          const reads = [fields.some((f) => f.id === s.lookup), fields.some((f) => f.id === s.rollup) && JSON.stringify(formula?.property ?? null).includes(s.rollup)]
          runs.push({ statuses: replies.map((r) => r.status), inputs: reads.filter(Boolean).length })
        }
        expect({
          bothThrough: runs.filter((r) => r.statuses.every((status) => status === 200)).length,
          serverErrors: runs.filter((r) => r.statuses.some((status) => status >= 500)).length,
          oneThrough: runs.filter((r) => r.statuses.filter((status) => status === 200).length === 1 && r.statuses.includes(403)).length,
          inputsLeft: runs.filter((r) => r.inputs >= 1).length,
        }).toEqual({ bothThrough: 0, serverErrors: 0, oneThrough: 12, inputsLeft: 12 })
      }, 600_000)

      it('chart data: a formula over a lookup of A\'s mirror and a lookup of B\'s is restricted for A\'s callers and for the owning member; the test-run sample leaves it out; dropping either lookup is refused 403 FORBIDDEN', async () => {
        const s = await withLookupOfMirrorA(await overMirrorB())
        const lookupA = (await fieldRows(s.sheetId)).find((f) => f.type === 'lookup' && f.id !== s.lookup)?.id as string
        const seen: Record<string, unknown> = {}
        for (const [label, actor] of [['adminA', adminA], ['memberA', memberA], ['memberB', memberB]] as const) {
          seen[`${label} formula`] = chartOutcome(s, await chartPreview(s, actor, s.formula))
        }
        seen['adminA lookup of A\'s mirror'] = (await chartPreview(s, adminA, lookupA)).body?.metadata?.restricted === true
        const sample = await testRunOf(s, adminA)
        seen.sample = { status: sample.status, formula: valuesUnderKey(sample.body, s.formula).length, values: valuesIn(s, JSON.stringify(sample.body)) }
        for (const [label, actor] of [['adminA', adminA], ['adminB', adminB]] as const) {
          for (const [name, id] of [['B lookup', s.lookup], ['A lookup', lookupA]] as const) {
            const reply = await deleteField(actor, id)
            seen[`drop ${name} ${label}`] = { status: reply.status, body: reply.body }
          }
        }
        const refused = { status: 403, body: REFUSAL }
        expect(seen).toEqual({
          'adminA formula': { status: 200, restricted: true, values: [] },
          'memberA formula': { status: 200, restricted: true, values: [] },
          'memberB formula': { status: 200, restricted: true, values: [] },
          'adminA lookup of A\'s mirror': false,
          sample: { status: 200, formula: 0, values: [] },
          'drop B lookup adminA': refused, 'drop A lookup adminA': refused, 'drop B lookup adminB': refused, 'drop A lookup adminB': refused,
        })
        // Malformed registry rows behind the second lookup's sheet: restricted for everyone.
        const m = await withLookupOfMirrorA(await overMalformed(MALFORMED[0]))
        expect(chartOutcome(m, await chartPreview(m, adminA, m.formula))).toEqual({ status: 200, restricted: true, values: [] })
      }, 300_000)

      it('chart data: a formula over a lookup no caller sees is restricted for A\'s callers; the owning member charts it', async () => {
        const s = await overMirrorB()
        await query('UPDATE meta_fields SET property = property || \'{"hidden": true}\'::jsonb WHERE id = $1', [s.lookup])
        const seen: Record<string, unknown> = {}
        for (const [label, actor] of [['adminA', adminA], ['memberA', memberA], ['memberB', memberB]] as const) seen[label] = chartOutcome(s, await chartPreview(s, actor, s.formula))
        const m = await overMalformed(MALFORMED[0])
        await query('UPDATE meta_fields SET property = property || \'{"hidden": true}\'::jsonb WHERE id = $1', [m.lookup])
        seen.malformed = chartOutcome(m, await chartPreview(m, memberB, m.formula))
        expect(seen).toEqual({
          adminA: { status: 200, restricted: true, values: [] },
          memberA: { status: 200, restricted: true, values: [] },
          memberB: { status: 200, restricted: false, values: [employeeName] },
          malformed: { status: 200, restricted: true, values: [] },
        })
      }, 300_000)

      it('chart data: a chart whose aggregation field reads the mirror is restricted for A\'s callers and over malformed registry rows; the owning member charts it', async () => {
        const s = await overMirrorB()
        const preview = (sheet: DerivedSheet, actor: Actor, aggregation: Record<string, unknown>) =>
          http(`/api/multitable/sheets/${sheet.sheetId}/charts/preview-data`, actor.token, {
            method: 'POST', body: { type: 'bar', dataSource: { groupByFieldId: sheet.title, aggregation } }, headers: namingB(),
          })
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        const m = await overMalformed(MALFORMED[0])
        for (const [name, aggregation] of [['sum over the rollup', { function: 'sum', fieldId: s.rollup }], ['count over the formula', { function: 'count', fieldId: s.formula }]] as const) {
          for (const [label, actor] of [['adminA', adminA], ['memberA', memberA], ['memberB', memberB]] as const) {
            seen[`${label} ${name}`] = (await preview(s, actor, aggregation)).body?.metadata?.restricted === true
            expected[`${label} ${name}`] = label !== 'memberB'
          }
          const onMalformed = { ...aggregation, fieldId: name === 'sum over the rollup' ? m.rollup : m.formula }
          seen[`malformed memberB ${name}`] = (await preview(m, memberB, onMalformed)).body?.metadata?.restricted === true
          expected[`malformed memberB ${name}`] = true
        }
        expect(seen).toEqual(expected)
      }, 300_000)

      it('field edits: undeleting a formula whose lookup was retyped or re-pointed after the delete is refused 403 FORBIDDEN for A\'s administrator; the formula stays gone', async () => {
        await activate(false)
        // The edits before the undelete are made with the switch off, which is how such a sheet comes to be.
        const retyped = await overMirrorB()
        expect((await deleteField(adminA, retyped.formula)).status).toBe(200)
        expect((await patchField(adminA, retyped.lookup, { type: 'string' })).status).toBe(200)
        const repointed = await overMirrorB()
        expect((await deleteField(adminA, repointed.formula)).status).toBe(200)
        expect((await patchField(adminA, repointed.lookup, { property: { linkFieldId: repointed.link2, targetFieldId: plainField, foreignSheetId: PLAIN } })).status).toBe(200)
        await activate(true)
        for (const s of [retyped, repointed]) {
          const undo = await configRestore(adminA, s.sheetId, await revisionOf(s.sheetId, s.formula, 'delete'), 'undelete')
          expect({ status: undo.status, body: undo.body }).toEqual({ status: 403, body: REFUSAL })
          expect((await fieldRows(s.sheetId)).some((field) => field.id === s.formula)).toBe(false)
          expect(formulaKeyValues(s, (await http(`/api/multitable/view?sheetId=${s.sheetId}`, adminA.token, { headers: namingB() })).body)).toBe(0)
        }
      }, 300_000)

      it('field edits: an auto-number field create with an order, sent together with a property edit or a drop of a later field twelve times over: none answers a server error', async () => {
        const outcomes: Array<{ post: number; other: number }> = []
        for (let i = 0; i < 12; i++) {
          const s = await overMirrorB()
          const post = (async () => {
            await new Promise((resolve) => setTimeout(resolve, (i % 3) * 4))
            return postField(adminA, { sheetId: s.sheetId, name: 'Auto ' + i, type: 'autoNumber', order: 0 })
          })()
          const other = i % 2 === 0
            ? patchField(adminA, s.plain, { property: { expression: `={${s.title}}` } })
            : deleteField(adminA, s.plain)
          const [p, o] = await Promise.all([post, other])
          outcomes.push({ post: p.status, other: o.status })
        }
        expect(outcomes.filter((o) => o.post >= 500 || o.other >= 500)).toEqual([])
        expect(outcomes.every((o) => o.post === 201 && o.other === 200)).toBe(true)
      }, 300_000)

      describe('switch off: what refused above was the fence', () => {
        beforeAll(async () => {
          await activate(false)
        }, 60_000)

        it('switch off: the chart, the test-run and the edits answer as before; the YiDa source refuses the formula column as before', async () => {
          const s = await overMirrorB()
          const chart = chartOutcome(s, await chartPreview(s, adminA, s.formula))
          const rule = await http(`/api/multitable/sheets/${s.sheetId}/automations`, adminB.token, {
            method: 'POST', body: { name: 'd15 test run off', triggerType: 'record.updated', triggerConfig: {}, actionType: 'lock_record', actionConfig: { locked: false } },
          })
          const run = await http(`/api/multitable/sheets/${s.sheetId}/automations/${rule.body.data.rule.id}/test`, adminA.token, { method: 'POST', body: { recordId: s.rowId } })
          const edit = await edited(() => overMirrorB(), EDITS['formula to text'], adminA)
          const undelete = await configRestore(adminA, String(refusedUndelete?.sheet.sheetId), String(refusedUndelete?.revisionId), 'undelete')
          const yida = await readYidaSheetSourceRows(fakeReq(adminA.userId, ['admin'], adminA.orgId),
            parseYidaSheetSourceInput({ kind: 'sheet', sheetId: s.sheetId, columns: [{ fieldId: s.formula, source: 'v' }] }), createYidaSheetSourceHostDependencies())
            .then(() => 'read', (error) => yidaSheetSourceErrorCode(error))
          expect({
            chart: { status: chart.status, restricted: chart.restricted, values: chart.values },
            run: { status: run.status, values: valuesIn(s, JSON.stringify(run.body)) },
            edit: { status: edit.status, values: edit.values },
            undelete: { status: undelete.status, values: await gridValues((refusedUndelete as { sheet: DerivedSheet }).sheet, adminA) },
            yida,
          }).toEqual({
            chart: { status: 200, restricted: false, values: [employeeName] },
            run: { status: 200, values: [employeeName] },
            edit: { status: 200, values: { adminA: [employeeName], memberA: [employeeName] } },
            undelete: { status: 200, values: [employeeName] },
            yida: 'YIDA_SHEET_SOURCE_UNSUPPORTED',
          })
        }, 300_000)

        it('switch off: the field create, the test-run sample and the charts of the two-mirror and the hidden-input sheets answer as before', async () => {
          const s = await overMirrorB()
          expect((await deleteField(adminA, s.formula)).status).toBe(200)
          const post = await postField(adminA, { sheetId: s.sheetId, id: s.formula, name: 'Formula again', type: 'string' })
          const t = await overMirrorB()
          expect((await http(`/api/multitable/records/${t.rowId}`, adminA.token, { method: 'DELETE', headers: namingB() })).status).toBe(200)
          expect((await deleteField(adminA, t.formula)).status).toBe(200)
          expect((await http(`/api/multitable/records/${t.rowId}/restore`, adminA.token, { method: 'POST', body: {}, headers: namingB() })).status).toBe(200)
          const sample = await testRunOf(t, adminA)
          const two = await withLookupOfMirrorA(await overMirrorB())
          const hidden = await overMirrorB()
          await query('UPDATE meta_fields SET property = property || \'{"hidden": true}\'::jsonb WHERE id = $1', [hidden.lookup])
          const aggregated = await overMirrorB()
          const sum = await http(`/api/multitable/sheets/${aggregated.sheetId}/charts/preview-data`, adminA.token, {
            method: 'POST', body: { type: 'bar', dataSource: { groupByFieldId: aggregated.title, aggregation: { function: 'sum', fieldId: aggregated.rollup } } }, headers: namingB(),
          })
          expect({
            post: post.status,
            sample: { status: sample.status, formula: formulaKeyValues(t, sample.body) },
            twoMirrors: (await chartPreview(two, adminA, two.formula)).body?.metadata?.restricted === true,
            hiddenInput: (await chartPreview(hidden, adminA, hidden.formula)).body?.metadata?.restricted === true,
            aggregation: sum.body?.metadata?.restricted === true,
          }).toEqual({ post: 201, sample: { status: 200, formula: 1 }, twoMirrors: false, hiddenInput: false, aggregation: false })
        }, 300_000)
      })
    })
  })

  describe('D16 values from a mirror through another sheet', () => {
    const namingB = () => ({ 'X-Tenant-Id': memberB.orgId, 'X-Org-Id': memberB.orgId })
    const REFUSAL = { ok: false, error: { code: 'FORBIDDEN', message: 'Insufficient permissions' } }
    let adminBClaimless: Actor
    let employeeName = ''
    let nameField = ''
    /** The callers whose session may not read B's records mirror: another organization's admin and member, B's member
     *  without the claim, and B's administrator without the claim (each request names B in its headers). */
    let foreignCallers: Array<[string, Actor]> = []
    type Planned = { sheetId: string; rowId: string; x: string; f: Record<string, string> }
    type Built = {
      defs: Array<[key: string, name: string, type: string, property: unknown]>
      stored: Record<string, unknown>
      links: Array<[key: string, foreignRowId: string]>
      deps: Array<[key: string, dependsOnKey: string]>
    }
    const storedRow = async (rowId: string) =>
      (await query('SELECT data FROM meta_records WHERE id = $1', [rowId])).rows[0]?.data as Record<string, unknown> | undefined
    const fieldRows = async (sheetId: string) =>
      (await query('SELECT id, type, property FROM meta_fields WHERE sheet_id = $1 ORDER BY id', [sheetId])).rows as Array<{ id: string; type: string; property: unknown }>
    /** Whether a value names the mirror row's employee. */
    const named = (value: unknown) => employeeName.length > 0 && JSON.stringify(value ?? null).includes(employeeName)
    const valuesIn = (text: string) => (employeeName.length > 0 && text.includes(employeeName) ? [employeeName] : [])
    const rawGet = async (route: string, token: string, headers: Record<string, string> = {}) => {
      const response = await fetch(fixture.getBaseUrl() + route, { headers: { Authorization: `Bearer ${token}`, ...headers } })
      return { status: response.status, text: await response.text() }
    }
    const concat = (...ids: string[]) => ({ expression: `=CONCATENATE(${ids.map((id) => `{${id}}`).join(', ')})` })
    const relLookup = (link: string, target: string, criteria: string) =>
      ({ expression: `=RELLOOKUP("${link}", "${target}", "${criteria}", "isNotEmpty", "x")` })

    /** Ids for a sheet with one row and the given field keys. */
    function plan(keys: string[]): Planned {
      const x = randomBytes(5).toString('hex')
      return { sheetId: 'sht_aoi17_' + x, rowId: 'rec_d16_' + x, x, f: Object.fromEntries(keys.map((key, i) => [key, `fld_d16${i.toString(36)}_${x}`])) }
    }
    /** An ordinary sheet in the mirrors' base: its fields, dependency rows, a grid view and its one row. */
    async function seedSheetOf(p: Planned, label: string, built: Built) {
      await query('INSERT INTO meta_sheets (id, base_id, name, description) VALUES ($1, $2, $3, NULL)', [p.sheetId, baseId, label])
      for (const [order, [key, name, type, property]] of built.defs.entries()) {
        await query('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, $4, $5::jsonb, $6)',
          [p.f[key], p.sheetId, name, type, JSON.stringify(property), order])
      }
      for (const [key, dependsOn] of built.deps) {
        await query('INSERT INTO formula_dependencies (sheet_id, field_id, depends_on_field_id, depends_on_sheet_id) VALUES ($1, $2, $3, NULL)',
          [p.sheetId, p.f[key], p.f[dependsOn]])
      }
      await query("INSERT INTO meta_views (id, sheet_id, name, type) VALUES ($1, $2, 'Grid', 'grid')", ['view_d16_' + p.x, p.sheetId])
      const data: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(built.stored)) data[p.f[key]] = value
      for (const [key, foreignRowId] of built.links) data[p.f[key]] = [...((data[p.f[key]] as string[] | undefined) ?? []), foreignRowId]
      await query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3::jsonb, 1)', [p.rowId, p.sheetId, JSON.stringify(data)])
    }
    async function seedLinksOf(p: Planned, built: Built) {
      for (const [index, [key, foreignRowId]] of built.links.entries()) {
        await query('INSERT INTO meta_links (id, field_id, record_id, foreign_record_id) VALUES ($1, $2, $3, $4)',
          [`lnk_d16_${p.x}_${index}`, p.f[key], p.rowId, foreignRowId])
      }
    }
    async function seed(keys: string[], label: string, build: (p: Planned) => Built): Promise<Planned> {
      const p = plan(keys)
      const built = build(p)
      await seedSheetOf(p, label, built)
      await seedLinksOf(p, built)
      return p
    }

    const M2_KEYS = ['title', 'link', 'lookup', 'rollup', 'formula', 'rel', 'overRollup']
    /** M2's fields over B's records mirror: a lookup and a rollup of the employee name, a formula over the lookup, a relation
     *  lookup of the name and a formula over the rollup; `more` adds fields. Every value stored while it was readable. */
    function m2Built(p: Planned, more: Partial<Built> = {}): Built {
      const f = p.f
      return {
        defs: [
          ['title', 'Title', 'string', {}],
          ['link', 'Link', 'link', { foreignSheetId: mirrorB.records }],
          ['lookup', 'Lookup', 'lookup', { linkFieldId: f.link, targetFieldId: nameField, foreignSheetId: mirrorB.records }],
          ['rollup', 'Rollup', 'rollup', { linkFieldId: f.link, targetFieldId: nameField, foreignSheetId: mirrorB.records, aggregation: 'concatenate' }],
          ['formula', 'Formula', 'formula', concat(f.title, f.lookup)],
          ['rel', 'Relation lookup', 'formula', relLookup(f.link, nameField, nameField)],
          ['overRollup', 'Formula over the rollup', 'formula', concat(f.title, f.rollup)],
          ...(more.defs ?? []),
        ],
        stored: {
          title: 'd16 m2 row', lookup: `stored m2 lookup ${employeeName}`, rollup: `stored m2 rollup ${employeeName}`,
          formula: `stored m2 formula ${employeeName}`, rel: `stored m2 relation ${employeeName}`, overRollup: `stored m2 over rollup ${employeeName}`,
          ...(more.stored ?? {}),
        },
        links: [['link', mirrorB.rowId], ...(more.links ?? [])],
        deps: [['formula', 'title'], ['formula', 'lookup'], ['rel', 'link'], ['overRollup', 'title'], ['overRollup', 'rollup'], ...(more.deps ?? [])],
      }
    }
    const seedM2 = () => seed(M2_KEYS, 'd16 m2', (p) => m2Built(p))

    /** A sheet with a title and a link to `target`'s row, and the fields `build` adds (keys `extra`). */
    function readerOf(target: Planned, extra: string[], label: string, build: (f: Record<string, string>) => Omit<Built, 'links'> & { links?: Built['links'] }) {
      return seed(['title', 'link', ...extra], label, (p) => {
        const more = build(p.f)
        return {
          defs: [['title', 'Title', 'string', {}], ['link', 'Link', 'link', { foreignSheetId: target.sheetId }], ...more.defs],
          stored: { title: label + ' row', ...more.stored },
          links: [['link', target.rowId], ...(more.links ?? [])],
          deps: more.deps,
        }
      })
    }
    const lookupOf = (f: Record<string, string>, target: Planned, field: string, extra: Record<string, unknown> = {}) =>
      ({ linkFieldId: f.link, targetFieldId: target.f[field], foreignSheetId: target.sheetId, ...extra })
    /** S: a lookup of M2's formula and a formula over it (the shape of probes 1 and 7–11). */
    const sOf = (m2: Planned, label = 'd16 s') => readerOf(m2, ['lookup', 'formula'], label, (f) => ({
      defs: [['lookup', 'Lookup', 'lookup', lookupOf(f, m2, 'formula')], ['formula', 'Formula', 'formula', concat(f.title, f.lookup)]],
      stored: { lookup: `stored s lookup ${employeeName}`, formula: `stored s formula ${employeeName}` },
      deps: [['formula', 'title'], ['formula', 'lookup']],
    }))

    /** The row of `sheet` as `actor` reads it on the grid and on the single record. */
    async function rowOf(sheet: Planned, actor: Actor) {
      const grid = await http(`/api/multitable/view?sheetId=${sheet.sheetId}`, actor.token, { headers: namingB() })
      const row = (grid.body?.data?.rows as Array<{ id: string; data: Record<string, unknown> }> | undefined)?.find((r) => r.id === sheet.rowId)
      const single = await http(`/api/multitable/records/${sheet.rowId}?sheetId=${sheet.sheetId}`, actor.token, { headers: namingB() })
      return {
        status: { grid: grid.status, single: single.status },
        grid: row?.data, single: single.body?.data?.record?.data as Record<string, unknown> | undefined,
        values: valuesIn(JSON.stringify(grid.body) + JSON.stringify(single.body)),
      }
    }
    /** The keys of `sheet` whose value in `data` names the employee. */
    const carried = (sheet: Planned, data: Record<string, unknown> | undefined, keys: string[]) => keys.filter((key) => named(data?.[sheet.f[key]]))
    /** For every foreign caller: grid and single record answer 200 with the row, and no key of `keys` (and nothing in
     *  either reply) names the employee. */
    async function expectNothingCarried(sheet: Planned, keys: string[]) {
      const seen: Record<string, unknown> = {}
      const expected: Record<string, unknown> = {}
      for (const [label, actor] of foreignCallers) {
        const r = await rowOf(sheet, actor)
        seen[label] = { status: r.status, row: r.grid !== undefined, grid: carried(sheet, r.grid, keys), single: carried(sheet, r.single, keys), values: r.values }
        expected[label] = { status: { grid: 200, single: 200 }, row: true, grid: [], single: [], values: [] }
      }
      expect(seen).toEqual(expected)
    }
    /** The owning member reads every key of `keys` with the employee's name in it. */
    async function expectOwnerReads(sheet: Planned, keys: string[]) {
      const r = await rowOf(sheet, memberB)
      expect({ status: r.status, grid: carried(sheet, r.grid, keys), single: carried(sheet, r.single, keys) })
        .toEqual({ status: { grid: 200, single: 200 }, grid: keys, single: keys })
    }

    const chartPreview = (sheet: Planned, actor: Actor, key: string) =>
      http(`/api/multitable/sheets/${sheet.sheetId}/charts/preview-data`, actor.token, {
        method: 'POST', body: { type: 'bar', dataSource: { groupByFieldId: sheet.f[key], aggregation: { function: 'count' } } }, headers: namingB(),
      })
    const chartOutcome = (reply: Reply) => ({ status: reply.status, restricted: reply.body?.metadata?.restricted === true, values: valuesIn(JSON.stringify(reply.body)) })
    async function testRunOf(sheet: Planned, actor: Actor) {
      const rule = await http(`/api/multitable/sheets/${sheet.sheetId}/automations`, adminB.token, {
        method: 'POST', body: { name: 'd16 test run', triggerType: 'record.updated', triggerConfig: {}, actionType: 'lock_record', actionConfig: { locked: false } },
      })
      expect(rule.status, JSON.stringify(rule.body?.error)).toBe(200)
      return http(`/api/multitable/sheets/${sheet.sheetId}/automations/${String(rule.body.data.rule.id)}/test`, actor.token, {
        method: 'POST', body: { recordId: sheet.rowId }, headers: namingB(),
      })
    }
    const copyOf = (sheet: Planned, actor: Actor, name: string, headers?: Record<string, string>) =>
      http(`/api/multitable/sheets/${sheet.sheetId}/copy`, actor.token, { method: 'POST', body: { withData: true, permissionMode: 'inherit', name }, headers })
    const patchRow = (sheet: Planned, actor: Actor, data: Record<string, unknown>) =>
      http(`/api/multitable/records/${sheet.rowId}`, actor.token, { method: 'PATCH', body: { sheetId: sheet.sheetId, data }, headers: namingB() })

    /** Probe 14: M (M2's fields, a link to S, a lookup of S's formula) and S (l1: a lookup of M's formula; l2: a lookup of
     *  M's lookup of S's formula; a formula over both). */
    async function seedP14() {
      const pm = plan([...M2_KEYS, 'back', 'backLookup'])
      const ps = plan(['title', 'link', 'l1', 'l2', 'formula'])
      const builtM = m2Built(pm, {
        defs: [
          ['back', 'Link to S', 'link', { foreignSheetId: ps.sheetId }],
          ['backLookup', 'Lookup of S formula', 'lookup', { linkFieldId: pm.f.back, targetFieldId: ps.f.formula, foreignSheetId: ps.sheetId }],
        ],
        links: [['back', ps.rowId]],
      })
      const builtS: Built = {
        defs: [
          ['title', 'Title', 'string', {}],
          ['link', 'Link', 'link', { foreignSheetId: pm.sheetId }],
          ['l1', 'Lookup of M formula', 'lookup', { linkFieldId: ps.f.link, targetFieldId: pm.f.formula, foreignSheetId: pm.sheetId }],
          ['l2', 'Lookup of M lookup', 'lookup', { linkFieldId: ps.f.link, targetFieldId: pm.f.backLookup, foreignSheetId: pm.sheetId }],
          ['formula', 'Formula', 'formula', concat(ps.f.l1, ps.f.l2)],
        ],
        stored: { title: 'd16 p14 row', formula: `stored p14 formula ${employeeName}` },
        links: [['link', pm.rowId]],
        deps: [['formula', 'l1'], ['formula', 'l2']],
      }
      await seedSheetOf(pm, 'd16 p14 m', builtM)
      await seedSheetOf(ps, 'd16 p14 s', builtS)
      await seedLinksOf(pm, builtM)
      await seedLinksOf(ps, builtS)
      return { pm, ps }
    }

    const P4_KEYS = ['rel', 'relCriteria', 'chained', 'chainedCriteria']
    /** Probes 4 and 15: a relation lookup of M2's formula, one of M2's title with the formula as criteria, and a formula
     *  over each. */
    const p4Of = (target: Planned, label: string) => readerOf(target, P4_KEYS, label, (f) => ({
      defs: [
        ['rel', 'Relation lookup of the formula', 'formula', relLookup(f.link, target.f.formula, target.f.formula)],
        ['relCriteria', 'Relation lookup of the title, criteria on the formula', 'formula', relLookup(f.link, target.f.title, target.f.formula)],
        ['chained', 'Formula over the relation lookup', 'formula', concat(f.title, f.rel)],
        ['chainedCriteria', 'Formula over the criteria relation lookup', 'formula', concat(f.title, f.relCriteria)],
      ],
      stored: {
        rel: `stored rel ${employeeName}`, relCriteria: `stored rel criteria ${employeeName}`, chained: `stored chained ${employeeName}`,
        chainedCriteria: `stored chained criteria ${employeeName}`,
      },
      deps: [['rel', 'link'], ['relCriteria', 'link'], ['chained', 'title'], ['chained', 'rel'], ['chainedCriteria', 'title'], ['chainedCriteria', 'relCriteria']],
    }))

    /** A form view on `sheet`. */
    async function formViewOf(sheet: Planned) {
      const viewId = 'view_d16_form_' + sheet.x
      await query("INSERT INTO meta_views (id, sheet_id, name, type) VALUES ($1, $2, 'Form', 'form')", [viewId, sheet.sheetId])
      return viewId
    }
    /** An edit of `sheet`'s row through its form view. */
    const formEdit = (sheet: Planned, viewId: string, actor: Actor, title: string) =>
      http(`/api/multitable/views/${viewId}/submit`, actor.token, { method: 'POST', body: { recordId: sheet.rowId, data: { [sheet.f.title]: title } }, headers: namingB() })
    /** A bulk write of `sheet`'s title. */
    const bulkEdit = (sheet: Planned, actor: Actor, title: string) =>
      http('/api/multitable/patch', actor.token, { method: 'POST', body: { sheetId: sheet.sheetId, changes: [{ recordId: sheet.rowId, fieldId: sheet.f.title, value: title }] }, headers: namingB() })
    /** Probe 19: N, whose fields are a lookup of the mirror's employee name (first) and its link (no text field), and T,
     *  a title and a link to N's row. */
    async function seedP19() {
      const n = await seed(['lookup', 'link'], 'd16 p19 n', (q) => ({
        defs: [
          ['lookup', 'Lookup', 'lookup', { linkFieldId: q.f.link, targetFieldId: nameField, foreignSheetId: mirrorB.records }],
          ['link', 'Link', 'link', { foreignSheetId: mirrorB.records }],
        ],
        stored: { lookup: `stored n lookup ${employeeName}` },
        links: [['link', mirrorB.rowId]],
        deps: [],
      }))
      const tr = await readerOf(n, [], 'd16 p19 t', () => ({ defs: [], stored: {}, deps: [] }))
      return { n, t: tr }
    }
    /** What `actor` reads of N's row through T's link (grid summaries and the link picker) and through N's record
     *  summaries, and M2's record summaries with M2's lookup named as the display field. */
    async function displaysOf(w: { n: Planned; t: Planned }, m2: Planned, actor: Actor) {
      const grid = await http(`/api/multitable/view?sheetId=${w.t.sheetId}&includeLinkSummaries=true`, actor.token, { headers: namingB() })
      const options = await http(`/api/multitable/fields/${w.t.f.link}/link-options`, actor.token, { headers: namingB() })
      const summary = await http(`/api/multitable/records-summary?sheetId=${w.n.sheetId}`, actor.token, { headers: namingB() })
      const explicit = await http(`/api/multitable/records-summary?sheetId=${m2.sheetId}&displayFieldId=${m2.f.lookup}`, actor.token, { headers: namingB() })
      return {
        grid: { status: grid.status, values: valuesIn(JSON.stringify(grid.body?.data?.linkSummaries ?? null)) },
        options: { status: options.status, values: valuesIn(JSON.stringify(options.body)) },
        summary: { status: summary.status, values: valuesIn(JSON.stringify(summary.body)) },
        explicit: { status: explicit.status, values: valuesIn(JSON.stringify(explicit.body)) },
      }
    }

    /** M2 with only its title stored; B's administrator writes the row (M2's formula over the mirror recomputes) and then
     *  re-types that formula into a lookup of the mirror, which keeps the value the write stored under the field. */
    async function seedKept(label: string) {
      const w = await seed(M2_KEYS, label, (q) => ({ ...m2Built(q), stored: { title: `${label} row` } }))
      const write = await patchRow(w, adminB, { [w.f.title]: `${label} retitled` })
      const written = await storedRow(w.rowId)
      const retype = await http(`/api/multitable/fields/${w.f.formula}`, adminB.token, {
        method: 'PATCH', body: { type: 'lookup', property: { linkFieldId: w.f.link, targetFieldId: nameField, foreignSheetId: mirrorB.records } }, headers: namingB(),
      })
      const kept = await storedRow(w.rowId)
      // A later write by B: its revision's after-image (the stored row plus the patch) holds the kept value.
      const later = await patchRow(w, adminB, { [w.f.title]: `${label} retitled again` })
      expect({ write: write.status, retype: retype.status, kept: named(kept?.[w.f.formula]) && kept?.[w.f.formula] === written?.[w.f.formula], later: later.status },
        JSON.stringify(retype.body?.error)).toEqual({ write: 200, retype: 200, kept: true, later: 200 })
      return { w, view: await formViewOf(w) }
    }
    /** What `actor` reads of the kept row through the sinks that project stored values (the row data only: the replies
     *  also name actors, and B's administrator bears the employee's name). */
    async function storedSinksOf(k: { w: Planned; view: string }, actor: Actor) {
      const one = (r: { status: number; body: any }, data: (body: any) => unknown) => ({ status: r.status, values: valuesIn(JSON.stringify(data(r.body) ?? null)) })
      const { w, view } = k
      type Revision = { patch?: unknown; snapshot?: unknown }
      return {
        history: one(await http(`/api/multitable/sheets/${w.sheetId}/records/${w.rowId}/history`, actor.token, { headers: namingB() }),
          (b) => (b?.data?.items as Revision[] | undefined)?.map((item) => [item.patch, item.snapshot])),
        pointInTime: one(await http(`/api/multitable/sheets/${w.sheetId}/point-in-time?asOf=${encodeURIComponent(new Date().toISOString())}`, actor.token, { headers: namingB() }),
          (b) => (b?.data?.records as Array<{ data?: unknown }> | undefined)?.map((row) => row.data)),
        list: one(await http(`/api/multitable/records?sheetId=${w.sheetId}`, actor.token, { headers: namingB() }), (b) => b?.data),
        formContext: one(await http(`/api/multitable/form-context?sheetId=${w.sheetId}&viewId=${view}&recordId=${w.rowId}`, actor.token, { headers: namingB() }), (b) => b?.data?.record),
        batchPush: one(await http(`/api/multitable/sheets/${w.sheetId}/batch-pushes/preview`, actor.token, {
          method: 'POST', body: { operationId: randomUUID(), recordIds: [w.rowId], groupFieldIds: [] }, headers: namingB(),
        }), (b) => b?.data),
      }
    }
    /** What `actor` reads of the kept row in the sheet's trash, after B's administrator deleted it. */
    async function trashOf(k: { w: Planned }, actor: Actor) {
      const r = await http(`/api/multitable/sheets/${k.w.sheetId}/trash`, actor.token, { headers: namingB() })
      return { status: r.status, values: valuesIn(JSON.stringify((r.body?.data?.records as Array<{ data?: unknown }> | undefined)?.map((row) => row.data) ?? null)) }
    }
    const deleteRow = async (k: { w: Planned }) => {
      const r = await http(`/api/multitable/records/${k.w.rowId}?sheetId=${k.w.sheetId}`, adminB.token, { method: 'DELETE', headers: namingB() })
      expect(r.status, JSON.stringify(r.body?.error)).toBe(200)
    }
    const SINKS_NONE = { status: 200, values: [] as string[] }

    /** Shared, read-only worlds (the probes that write seed their own). */
    let m2: Planned
    let p1: Planned
    let p2: Planned
    let p3: Planned
    let p4: Planned
    let p5: Planned
    let self6: Planned
    let p7: Planned
    let cycleM: Planned
    let cycleS: Planned
    let m2e: Planned
    let p13: Planned
    let p13e: Planned
    const P13_KEYS = ['ofLookup', 'ofRollup', 'rollOfLookup', 'rollOfRollup', 'overOfLookup']
    /** A value as a caller sees it, without the value itself. */
    const shapeOf = (value: unknown) => value === undefined ? 'absent'
      : value === null || value === '' || (Array.isArray(value) && value.length === 0) ? 'empty'
        : named(value) ? 'named' : 'other'

    beforeAll(async () => {
      await activate(true)
      adminBClaimless = { ...adminB, token: await mint(adminB.userId, null, 'admin') }
      foreignCallers = [['adminA', adminA], ['memberA', memberA], ['claimless', claimless], ['adminB-claimless', adminBClaimless]]
      nameField = recordField(memberB.orgId, 'employee_name')
      employeeName = String((await storedRow(mirrorB.rowId))?.[nameField] ?? '')
      expect(employeeName.length, 'the mirror row names its employee').toBeGreaterThan(2)
      m2 = await seedM2()
      p1 = await sOf(m2, 'd16 p1')
      p2 = await readerOf(m2, ['lookup', 'formula'], 'd16 p2', (f) => ({
        defs: [['lookup', 'Lookup opt-out', 'lookup', lookupOf(f, m2, 'formula', { skipForeignFieldMasking: true })], ['formula', 'Formula', 'formula', concat(f.title, f.lookup)]],
        stored: { lookup: `stored opt-out lookup ${employeeName}`, formula: `stored opt-out formula ${employeeName}` },
        deps: [['formula', 'title'], ['formula', 'lookup']],
      }))
      p3 = await readerOf(m2, ['concatenated', 'counted', 'filtered', 'overFiltered'], 'd16 p3', (f) => ({
        defs: [
          ['concatenated', 'Rollup of the formula', 'rollup', { ...lookupOf(f, m2, 'formula'), aggregation: 'concatenate' }],
          ['counted', 'Count of the formula', 'rollup', { ...lookupOf(f, m2, 'formula'), aggregation: 'count' }],
          ['filtered', 'Rollup of the title, filtered on the formula', 'rollup', {
            ...lookupOf(f, m2, 'title'), aggregation: 'concatenate', filters: [{ fieldId: m2.f.formula, operator: 'contains', value: employeeName.split(' ')[0] }],
          }],
          ['overFiltered', 'Formula over the filtered rollup', 'formula', concat(f.title, f.filtered)],
        ],
        stored: { overFiltered: `stored over filtered ${employeeName}` },
        deps: [['overFiltered', 'title'], ['overFiltered', 'filtered']],
      }))
      p4 = await p4Of(m2, 'd16 p4')
      p5 = await readerOf(m2, ['ofLookup', 'ofRollup', 'ofRel', 'ofOverRollup'], 'd16 p5', (f) => ({
        defs: [
          ['ofLookup', 'Lookup of M2 lookup', 'lookup', lookupOf(f, m2, 'lookup')],
          ['ofRollup', 'Lookup of M2 rollup', 'lookup', lookupOf(f, m2, 'rollup')],
          ['ofRel', 'Lookup of M2 relation lookup', 'lookup', lookupOf(f, m2, 'rel')],
          ['ofOverRollup', 'Lookup of M2 formula over the rollup', 'lookup', lookupOf(f, m2, 'overRollup')],
        ],
        stored: {},
        deps: [],
      }))
      // A sheet that links its own row and looks up its own formula over the mirror.
      self6 = await seed([...M2_KEYS, 'selfLink', 'selfLookup'], 'd16 self', (p) => m2Built(p, {
        defs: [
          ['selfLink', 'Self link', 'link', { foreignSheetId: p.sheetId }],
          ['selfLookup', 'Lookup of its own formula', 'lookup', { linkFieldId: p.f.selfLink, targetFieldId: p.f.formula, foreignSheetId: p.sheetId }],
        ],
        links: [['selfLink', p.rowId]],
      }))
      // Three hops: S2 looks up p1's formula (which reads p1's lookup of M2's formula).
      p7 = await readerOf(p1, ['lookup', 'formula'], 'd16 p7', (f) => ({
        defs: [['lookup', 'Lookup of S formula', 'lookup', lookupOf(f, p1, 'formula')], ['formula', 'Formula', 'formula', concat(f.title, f.lookup)]],
        stored: { formula: `stored s2 formula ${employeeName}` },
        deps: [['formula', 'title'], ['formula', 'lookup']],
      }))
      // Two sheets that read each other: cycleS looks up cycleM's formula; cycleM looks up cycleS's formula over that.
      const pm = plan([...M2_KEYS, 'back', 'backLookup'])
      const ps = plan(['title', 'link', 'lookup', 'formula'])
      const builtM = m2Built(pm, {
        defs: [
          ['back', 'Link back', 'link', { foreignSheetId: ps.sheetId }],
          ['backLookup', 'Lookup of the other sheet\'s formula', 'lookup', { linkFieldId: pm.f.back, targetFieldId: ps.f.formula, foreignSheetId: ps.sheetId }],
        ],
        links: [['back', ps.rowId]],
      })
      const builtS: Built = {
        defs: [
          ['title', 'Title', 'string', {}],
          ['link', 'Link', 'link', { foreignSheetId: pm.sheetId }],
          ['lookup', 'Lookup', 'lookup', { linkFieldId: ps.f.link, targetFieldId: pm.f.formula, foreignSheetId: pm.sheetId }],
          ['formula', 'Formula', 'formula', concat(ps.f.title, ps.f.lookup)],
        ],
        stored: { title: 'd16 cycle s row', lookup: `stored cycle lookup ${employeeName}`, formula: `stored cycle formula ${employeeName}` },
        links: [['link', pm.rowId]],
        deps: [['formula', 'title'], ['formula', 'lookup']],
      }
      await seedSheetOf(pm, 'd16 cycle m', builtM)
      await seedSheetOf(ps, 'd16 cycle s', builtS)
      await seedLinksOf(pm, builtM)
      await seedLinksOf(ps, builtS)
      cycleM = pm
      cycleS = ps
      // M2's lookup and rollup over the mirror as the targets themselves (no formula between); m2e stores no value for
      // them (lookup and rollup values are computed on read).
      m2e = await seed(M2_KEYS, 'd16 m2 without stored lookup', (p) => {
        const built = m2Built(p)
        const stored = { ...built.stored }
        delete stored.lookup
        delete stored.rollup
        return { ...built, stored }
      })
      const p13Of = (target: Planned, label: string) => readerOf(target, P13_KEYS, label, (f) => ({
        defs: [
          ['ofLookup', 'Lookup of M2 lookup', 'lookup', lookupOf(f, target, 'lookup')],
          ['ofRollup', 'Lookup of M2 rollup', 'lookup', lookupOf(f, target, 'rollup')],
          ['rollOfLookup', 'Rollup of M2 lookup', 'rollup', { ...lookupOf(f, target, 'lookup'), aggregation: 'concatenate' }],
          ['rollOfRollup', 'Rollup of M2 rollup', 'rollup', { ...lookupOf(f, target, 'rollup'), aggregation: 'concatenate' }],
          ['overOfLookup', 'Formula over the lookup', 'formula', concat(f.title, f.ofLookup)],
        ],
        stored: { overOfLookup: `stored p13 formula ${employeeName}` },
        deps: [['overOfLookup', 'title'], ['overOfLookup', 'ofLookup']],
      }))
      p13 = await p13Of(m2, 'd16 p13')
      p13e = await p13Of(m2e, 'd16 p13e')
    }, 180_000)

    describe('enforcement on', () => {
      beforeAll(async () => {
        await activate(true)
      }, 60_000)

      it('probe 1 a lookup of M2\'s formula over the mirror, and a formula over that lookup: the grid, the single record and the CSV export carry no value from the mirror for the foreign callers; the owning member reads them', async () => {
        await expectNothingCarried(p1, ['lookup', 'formula'])
        const csv: Record<string, unknown> = {}
        for (const [label, actor] of foreignCallers) {
          const reply = await rawGet(`/api/multitable/sheets/${p1.sheetId}/export-xlsx?format=csv`, actor.token, namingB())
          csv[label] = { status: reply.status, row: reply.text.includes('d16 p1 row'), values: valuesIn(reply.text) }
        }
        expect(csv).toEqual(Object.fromEntries(foreignCallers.map(([label]) => [label, { status: 200, row: true, values: [] }])))
        await expectOwnerReads(p1, ['lookup', 'formula'])
        const own = await rawGet(`/api/multitable/sheets/${p1.sheetId}/export-xlsx?format=csv`, memberB.token)
        expect({ status: own.status, values: valuesIn(own.text) }).toEqual({ status: 200, values: [employeeName] })
      }, 180_000)

      it('probe 2 the same lookup with the same-base opt-out carries no value from the mirror either', async () => {
        await expectNothingCarried(p2, ['lookup', 'formula'])
        await expectOwnerReads(p2, ['lookup', 'formula'])
      }, 120_000)

      it('probe 3 a rollup of M2\'s formula, a count of it, a rollup of M2\'s title filtered on the formula, and a formula over that one', async () => {
        const keys = ['concatenated', 'counted', 'filtered'] as const
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, actor] of foreignCallers) {
          const r = await rowOf(p3, actor)
          seen[label] = {
            status: r.status,
            grid: Object.fromEntries(keys.map((key) => [key, r.grid?.[p3.f[key]] ?? null])),
            overFiltered: p3.f.overFiltered in (r.grid ?? {}),
            values: r.values,
          }
          expected[label] = { status: { grid: 200, single: 200 }, grid: { concatenated: null, counted: null, filtered: null }, overFiltered: false, values: [] }
        }
        expect(seen).toEqual(expected)
        const own = await rowOf(p3, memberB)
        expect({
          concatenated: named(own.grid?.[p3.f.concatenated]), counted: own.grid?.[p3.f.counted], filtered: own.grid?.[p3.f.filtered],
          overFiltered: named(own.grid?.[p3.f.overFiltered]),
        }).toEqual({ concatenated: true, counted: 1, filtered: 'd16 m2 row', overFiltered: true })
      }, 120_000)

      it('probe 4 a relation lookup of M2\'s formula, one whose criteria field is that formula, and a formula over each: dropped for the foreign callers', async () => {
        const keys = P4_KEYS
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, actor] of foreignCallers) {
          const r = await rowOf(p4, actor)
          seen[label] = { status: r.status, grid: keys.filter((key) => p4.f[key] in (r.grid ?? {})), single: keys.filter((key) => p4.f[key] in (r.single ?? {})), values: r.values }
          expected[label] = { status: { grid: 200, single: 200 }, grid: [], single: [], values: [] }
        }
        expect(seen).toEqual(expected)
        await expectOwnerReads(p4, keys)
      }, 120_000)

      it('probe 5 lookups of M2\'s lookup, rollup, relation lookup and formula over the rollup carry no value from the mirror', async () => {
        const keys = ['ofLookup', 'ofRollup', 'ofRel', 'ofOverRollup']
        await expectNothingCarried(p5, keys)
        await expectOwnerReads(p5, keys)
      }, 120_000)

      it('probe 6 a sheet that links its own row and looks up its own formula over the mirror: the lookup carries no value from the mirror', async () => {
        await expectNothingCarried(self6, ['selfLookup', 'formula'])
        await expectOwnerReads(self6, ['selfLookup', 'formula'])
      }, 120_000)

      it('probe 7 three hops: a lookup of S\'s formula, and a formula over it, carry no value from the mirror', async () => {
        await expectNothingCarried(p7, ['lookup', 'formula'])
        await expectOwnerReads(p7, ['lookup', 'formula'])
      }, 120_000)

      it('probe 8 a write by A\'s administrator on S keeps S\'s stored formula and echoes no value from the mirror; a save on M2 by A\'s administrator echoes none; after the owning member\'s save on M2 no foreign read of S carries one', async () => {
        const w2 = await seedM2()
        const s = await sOf(w2, 'd16 p8')
        const edit = await patchRow(s, adminA, { [s.f.title]: 'd16 retitled by A' })
        const after = await storedRow(s.rowId)
        const foreignSave = await http(`/api/multitable/records/${w2.rowId}`, adminA.token, {
          method: 'PATCH', body: { sheetId: w2.sheetId, data: { [w2.f.title]: 'd16 m2 retitled by A' } }, headers: namingB(),
        })
        const echoOf = (reply: Reply) => reply.body?.data?.record?.data as Record<string, unknown> | undefined
        expect({
          s: {
            status: edit.status, echoKeys: carried(s, echoOf(edit), ['lookup', 'formula']), values: valuesIn(JSON.stringify(edit.body)),
            title: after?.[s.f.title], formula: after?.[s.f.formula],
          },
          m2: {
            status: foreignSave.status, echoKeys: carried(w2, echoOf(foreignSave), ['lookup', 'rollup', 'formula', 'rel', 'overRollup']),
            values: valuesIn(JSON.stringify(foreignSave.body)),
          },
        }).toEqual({
          s: { status: 200, echoKeys: [], values: [], title: 'd16 retitled by A', formula: `stored s formula ${employeeName}` },
          m2: { status: 200, echoKeys: [], values: [] },
        })
        const ownerSave = await http(`/api/multitable/records/${w2.rowId}`, memberB.token, {
          method: 'PATCH', body: { sheetId: w2.sheetId, data: { [w2.f.title]: 'd16 m2 retitled by B' } },
        })
        expect(ownerSave.status, JSON.stringify(ownerSave.body?.error)).toBe(200)
        await expectNothingCarried(s, ['lookup', 'formula'])
        await expectOwnerReads(s, ['lookup', 'formula'])
      }, 180_000)

      it('probe 9 the owning organization\'s copy of S answers the foreign callers with no value from the mirror; another organization\'s copy of S is refused', async () => {
        const w2 = await seedM2()
        const s = await readerOf(w2, ['lookup', 'formula', 'rel'], 'd16 p9', (f) => ({
          defs: [
            ['lookup', 'Lookup', 'lookup', lookupOf(f, w2, 'formula')],
            ['formula', 'Formula', 'formula', concat(f.title, f.lookup)],
            ['rel', 'Relation lookup', 'formula', relLookup(f.link, w2.f.formula, w2.f.formula)],
          ],
          stored: { formula: `stored s formula ${employeeName}`, rel: `stored s rel ${employeeName}` },
          deps: [['formula', 'title'], ['formula', 'lookup'], ['rel', 'link']],
        }))
        const own = await copyOf(s, adminB, 'd16 owner copy ' + randomBytes(3).toString('hex'))
        expect({ status: own.status, failed: own.body?.data?.formulaRecompute?.failed }, JSON.stringify(own.body?.error)).toEqual({ status: 201, failed: false })
        const copyId = String(own.body.data.sheet.id)
        // The copy's recompute judges M2 with the copier's organization: the formulas it stores are recomputed from the
        // owner's mirror, not the copied values and not empty.
        const copyFields = (await query('SELECT id, name FROM meta_fields WHERE sheet_id = $1', [copyId])).rows as Array<{ id: string; name: string }>
        const copyRow = (await query('SELECT data FROM meta_records WHERE sheet_id = $1', [copyId])).rows[0]?.data as Record<string, unknown> | undefined
        const storedIn = (name: string) => String(copyRow?.[copyFields.find((field) => field.name === name)?.id ?? '__none__'] ?? '')
        expect([['Formula', `stored s formula ${employeeName}`], ['Relation lookup', `stored s rel ${employeeName}`]].map(([name, copied]) => ({
          name, recomputed: storedIn(name) !== copied, named: storedIn(name).includes(employeeName),
        }))).toEqual(['Formula', 'Relation lookup'].map((name) => ({ name, recomputed: true, named: true })))
        const seen: Record<string, unknown> = {}
        for (const [label, actor] of foreignCallers) {
          const grid = await http(`/api/multitable/view?sheetId=${copyId}`, actor.token, { headers: namingB() })
          seen[label] = { status: grid.status, values: valuesIn(JSON.stringify(grid.body)) }
        }
        expect(seen).toEqual(Object.fromEntries(foreignCallers.map(([label]) => [label, { status: 200, values: [] }])))
        const ownerGrid = await http(`/api/multitable/view?sheetId=${copyId}`, memberB.token)
        expect({ status: ownerGrid.status, values: valuesIn(JSON.stringify(ownerGrid.body)) }).toEqual({ status: 200, values: [employeeName] })
        const foreignName = 'd16 foreign copy ' + randomBytes(3).toString('hex')
        const foreign = await copyOf(s, adminA, foreignName, namingB())
        const created = (await query('SELECT COUNT(*)::int AS n FROM meta_sheets WHERE name = $1', [foreignName])).rows[0].n
        expect({ status: foreign.status, code: foreign.body?.error?.code, values: valuesIn(JSON.stringify(foreign.body)), created })
          .toEqual({ status: 403, code: 'COPY_SOURCE_NOT_FULLY_READABLE', values: [], created: 0 })
      }, 180_000)

      it('probe 10 chart data (preview and saved) over S\'s lookup and S\'s formula, and the test-run sample of S\'s row, carry no value from the mirror for the foreign callers', async () => {
        const created = await http(`/api/multitable/sheets/${p1.sheetId}/charts`, adminB.token, {
          method: 'POST', body: { name: 'd16 chart', type: 'bar', dataSource: { groupByFieldId: p1.f.formula, aggregation: { function: 'count' } } },
        })
        expect(created.status, JSON.stringify(created.body)).toBe(201)
        const saved = (actor: Actor) => http(`/api/multitable/sheets/${p1.sheetId}/charts/${created.body.id}/data`, actor.token, { headers: namingB() })
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, actor] of foreignCallers) {
          for (const key of ['lookup', 'formula']) {
            seen[`${label} preview ${key}`] = chartOutcome(await chartPreview(p1, actor, key))
            expected[`${label} preview ${key}`] = { status: 200, restricted: true, values: [] }
          }
          seen[`${label} saved formula`] = chartOutcome(await saved(actor))
          expected[`${label} saved formula`] = { status: 200, restricted: true, values: [] }
        }
        for (const [label, actor] of [['adminA', adminA], ['adminB-claimless', adminBClaimless]] as const) {
          const run = await testRunOf(p1, actor)
          seen[`${label} test-run`] = { status: run.status, title: JSON.stringify(run.body).includes('d16 p1 row'), values: valuesIn(JSON.stringify(run.body)) }
          expected[`${label} test-run`] = { status: 200, title: true, values: [] }
        }
        expect(seen).toEqual(expected)
        expect({
          preview: chartOutcome(await chartPreview(p1, memberB, 'formula')),
          saved: chartOutcome(await saved(memberB)),
          run: valuesIn(JSON.stringify((await testRunOf(p1, adminB)).body)),
        }).toEqual({
          preview: { status: 200, restricted: false, values: [employeeName] },
          saved: { status: 200, restricted: false, values: [employeeName] },
          run: [employeeName],
        })
      }, 180_000)

      it('probe 11 a field edit on S after which S\'s formula no longer reads M2\'s formula is refused 403 FORBIDDEN, owner included; fields and row unchanged, no foreign grid carries a value', async () => {
        const EDITS: Record<string, (s: Planned, w2: Planned, actor: Actor) => Promise<Reply>> = {
          'delete the lookup': (s, _w2, a) => http(`/api/multitable/fields/${s.f.lookup}`, a.token, { method: 'DELETE', headers: namingB() }),
          're-point the lookup to M2\'s title': (s, w2, a) => http(`/api/multitable/fields/${s.f.lookup}`, a.token, {
            method: 'PATCH', body: { property: { linkFieldId: s.f.link, targetFieldId: w2.f.title, foreignSheetId: w2.sheetId } }, headers: namingB(),
          }),
          'lookup to text': (s, _w2, a) => http(`/api/multitable/fields/${s.f.lookup}`, a.token, { method: 'PATCH', body: { type: 'string' }, headers: namingB() }),
        }
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, actor] of [['adminA', adminA], ['adminB', adminB]] as const) {
          for (const [form, edit] of Object.entries(EDITS)) {
            const w2 = await seedM2()
            const s = await sOf(w2, 'd16 p11')
            const fieldsBefore = await fieldRows(s.sheetId)
            const rowBefore = await storedRow(s.rowId)
            const reply = await edit(s, w2, actor)
            const values: Record<string, unknown> = {}
            for (const [reader, readerActor] of [['adminA', adminA], ['memberA', memberA]] as const) {
              const grid = await http(`/api/multitable/view?sheetId=${s.sheetId}`, readerActor.token, { headers: namingB() })
              values[reader] = valuesIn(JSON.stringify(grid.body))
            }
            seen[`${label} ${form}`] = {
              status: reply.status, body: reply.status === 403 ? reply.body : 'not refused',
              unchanged: { fields: isDeepStrictEqual(await fieldRows(s.sheetId), fieldsBefore), row: isDeepStrictEqual(await storedRow(s.rowId), rowBefore) },
              values,
            }
            expected[`${label} ${form}`] = { status: 403, body: REFUSAL, unchanged: { fields: true, row: true }, values: { adminA: [], memberA: [] } }
          }
        }
        expect(seen).toEqual(expected)
      }, 420_000)

      it('probe 12 two sheets that read each other: each lookup and formula carries no value from the mirror, whichever sheet is read, and the reads answer', async () => {
        await expectNothingCarried(cycleM, ['backLookup', 'formula'])
        await expectNothingCarried(cycleS, ['lookup', 'formula'])
        await expectOwnerReads(cycleM, ['backLookup', 'formula'])
        await expectOwnerReads(cycleS, ['lookup', 'formula'])
      }, 120_000)

      it('probe 13 lookups and rollups whose target is M2\'s lookup or rollup over the mirror, and a stored formula over the lookup, with and without stored values on M2: no foreign caller reads a value from the mirror', async () => {
        const shapes = async (sheet: Planned, actor: Actor) => {
          const r = await rowOf(sheet, actor)
          return {
            status: r.status,
            grid: Object.fromEntries(P13_KEYS.map((key) => [key, shapeOf(r.grid?.[sheet.f[key]])])),
            single: Object.fromEntries(P13_KEYS.map((key) => [key, shapeOf(r.single?.[sheet.f[key]])])),
            values: r.values,
          }
        }
        await expectNothingCarried(p13, P13_KEYS)
        await expectNothingCarried(p13e, P13_KEYS)
        // The owning member: with values stored on M2 every field carries the name; without them the lookups and rollups
        // of M2's lookup and rollup read M2's stored data and come back empty, and the stored formula carries the name.
        expect({ p13: (await shapes(p13, memberB)).grid, p13e: (await shapes(p13e, memberB)).grid }).toEqual({
          p13: { ofLookup: 'named', ofRollup: 'named', rollOfLookup: 'named', rollOfRollup: 'named', overOfLookup: 'named' },
          p13e: { ofLookup: 'empty', ofRollup: 'empty', rollOfLookup: 'empty', rollOfRollup: 'empty', overOfLookup: 'named' },
        })
      }, 120_000)

      it('probe 14 sheets that read each other: re-pointing S\'s lookup from M\'s formula over the mirror to M\'s lookup of S\'s formula is refused 403 FORBIDDEN, owner included; fields unchanged', async () => {
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, actor] of [['adminA', adminA], ['adminB', adminB]] as const) {
          const { pm, ps } = await seedP14()
          const fieldsBefore = await fieldRows(ps.sheetId)
          const reply = await http(`/api/multitable/fields/${ps.f.l1}`, actor.token, {
            method: 'PATCH', body: { property: { linkFieldId: ps.f.link, targetFieldId: pm.f.backLookup, foreignSheetId: pm.sheetId } }, headers: namingB(),
          })
          seen[label] = { status: reply.status, body: reply.status === 403 ? reply.body : 'not refused', fields: isDeepStrictEqual(await fieldRows(ps.sheetId), fieldsBefore) }
          expected[label] = { status: 403, body: REFUSAL, fields: true }
        }
        expect(seen).toEqual(expected)
      }, 180_000)

      it('probe 58 A\'s administrator re-points M2\'s lookup of the mirror in steps, past the sheets one walk loads (64): to a formula of A0 that still reads the mirror (goes through), that formula given one more plain lookup (goes through), then M2\'s lookup to a lookup of a plain sheet: refused 403 FORBIDDEN, as at the start; no foreign caller reads M2\'s stored formula at any step', async () => {
        const COUNT = 64
        const keys = Array.from({ length: COUNT }, (_v, i) => i)
        const plains = []
        for (const i of keys) plains.push(await seed(['title'], `d16 p58 k${i}`, () => ({ defs: [['title', 'Title', 'string', {}]], stored: { title: `p58 k${i}` }, links: [], deps: [] })))
        const m3 = await seedM2()
        const lookupDef = (link: string, target: Planned, key: string) => ({ linkFieldId: link, targetFieldId: target.f[key], foreignSheetId: target.sheetId })
        const overOf = (p: Planned, count: number) => concat(...keys.slice(0, count).map((i) => p.f['l' + i]), p.f.lm)
        const a0 = await seed([...keys.flatMap((i) => ['k' + i, 'l' + i]), 'km', 'lm', 'all'], 'd16 p58 a0', (p) => ({
          defs: [
            ...keys.flatMap((i): Built['defs'] => [['k' + i, 'Link ' + i, 'link', { foreignSheetId: plains[i].sheetId }], ['l' + i, 'Lookup ' + i, 'lookup', lookupDef(p.f['k' + i], plains[i], 'title')]]),
            ['km', 'Link m', 'link', { foreignSheetId: m3.sheetId }], ['lm', 'Lookup m', 'lookup', lookupDef(p.f.km, m3, 'lookup')],
            ['all', 'All', 'formula', overOf(p, COUNT - 1)],
          ],
          stored: {}, links: [], deps: [],
        }))
        const b1 = await seed(['title'], 'd16 p58 b1', () => ({ defs: [['title', 'Title', 'string', {}]], stored: { title: 'p58 b1' }, links: [], deps: [] }))
        const b0 = await seed(['link', 'lookup'], 'd16 p58 b0', (p) => ({
          defs: [['link', 'Link', 'link', { foreignSheetId: b1.sheetId }], ['lookup', 'Lookup', 'lookup', lookupDef(p.f.link, b1, 'title')]], stored: {}, links: [], deps: [],
        }))
        const m2 = await seed([...M2_KEYS, 'la', 'lb'], 'd16 p58 m2', (p) => m2Built(p, {
          defs: [['la', 'Link a', 'link', { foreignSheetId: a0.sheetId }], ['lb', 'Link b', 'link', { foreignSheetId: b0.sheetId }]],
        }))
        const patch = async (fieldId: string, property: Record<string, unknown>) =>
          (await http(`/api/multitable/fields/${fieldId}`, adminA.token, { method: 'PATCH', body: { property }, headers: namingB() })).status
        const readers = async () => {
          const out: Record<string, boolean> = {}
          for (const [label, actor] of [...foreignCallers, ['memberB', memberB] as [string, Actor]]) {
            const grid = await http(`/api/multitable/view?sheetId=${m2.sheetId}`, actor.token, { headers: namingB() })
            const row = (grid.body?.data?.rows as Array<{ id: string; data: Record<string, unknown> }> | undefined)?.find((r) => r.id === m2.rowId)
            out[label] = grid.status === 200 && row !== undefined ? named(row.data[m2.f.formula]) : grid.status !== 200
          }
          return out
        }
        const away = lookupDef(m2.f.lb, b0, 'lookup')
        const seen = {
          atOnce: await patch(m2.f.lookup, away),
          toA0: await patch(m2.f.lookup, lookupDef(m2.f.la, a0, 'all')), readersAfterA0: await readers(),
          widened: await patch(a0.f.all, overOf(a0, COUNT)), readersAfterWidened: Object.fromEntries(Object.entries(await readers()).filter(([label]) => label !== 'memberB')),
          away: await patch(m2.f.lookup, away), readersAfterAway: Object.fromEntries(Object.entries(await readers()).filter(([label]) => label !== 'memberB')),
        }
        const none = Object.fromEntries(foreignCallers.map(([label]) => [label, false]))
        expect(seen).toEqual({ atOnce: 403, toA0: 200, readersAfterA0: { ...none, memberB: true }, widened: 200, readersAfterWidened: none, away: 403, readersAfterAway: none })
      }, 300_000)

      it('probe 59 M2\'s formula over its lookup of the mirror left without an expression by A\'s administrator (a property without one, or an empty one), and the same for a formula created and written through the routes: the edit goes through and the stored value stays; S\'s lookup of it and the formula over that carry nothing for a foreign caller, and the owning member reads them', async () => {
        const empty = (fieldId: string, property: Record<string, unknown>) =>
          http(`/api/multitable/fields/${fieldId}`, adminA.token, { method: 'PATCH', body: { property }, headers: namingB() })
        for (const [label, property] of [['none', {}], ['empty', { expression: '' }]] as Array<[string, Record<string, unknown>]>) {
          const w = await seedM2()
          const s = await sOf(w, `d16 p59 ${label}`)
          const reply = await empty(w.f.formula, property)
          expect({ label, status: reply.status, stored: named((await storedRow(w.rowId))?.[w.f.formula]) }).toEqual({ label, status: 200, stored: true })
          await expectNothingCarried(s, ['lookup', 'formula'])
          await expectOwnerReads(s, ['lookup', 'formula'])
        }
        const w = await seedM2()
        const made = await http('/api/multitable/fields', adminB.token, { method: 'POST', body: { sheetId: w.sheetId, name: 'Made', type: 'formula', property: concat(w.f.title, w.f.lookup) }, headers: namingB() })
        const target: Planned = { ...w, f: { ...w.f, made: String(made.body?.data?.field?.id ?? '') } }
        const wrote = await patchRow(w, memberB, { [w.f.title]: 'd16 p59 retitled' })
        const s = await readerOf(target, ['lookup'], 'd16 p59 made', (f) => ({ defs: [['lookup', 'Lookup', 'lookup', lookupOf(f, target, 'made')]], stored: {}, deps: [] }))
        const reply = await empty(target.f.made, {})
        expect({ made: made.status, wrote: wrote.status, emptied: reply.status, stored: named((await storedRow(w.rowId))?.[target.f.made]) }).toEqual({ made: 201, wrote: 200, emptied: 200, stored: true })
        await expectNothingCarried(s, ['lookup'])
        await expectOwnerReads(s, ['lookup'])
      }, 300_000)

      it('probe 60 A\'s administrator re-points M2\'s lookup of the mirror to M3\'s formula over the mirror (goes through), empties that formula (goes through), then re-points M2\'s lookup to a plain field: refused 403 FORBIDDEN, as at the start, whether or not other fields of M2 read the mirror; no foreign caller reads the employee in M2\'s formula after any step', async () => {
        const none = Object.fromEntries(foreignCallers.map(([label]) => [label, false]))
        for (const withOtherReaders of [false, true]) {
          const m3 = await seedM2()
          const b1 = await seed(['title'], 'd16 p60 b1', () => ({ defs: [['title', 'Title', 'string', {}]], stored: { title: 'p60 b1' }, links: [], deps: [] }))
          const more = (p: Planned): Built['defs'] => [['la', 'Link a', 'link', { foreignSheetId: m3.sheetId }], ['lb', 'Link b', 'link', { foreignSheetId: b1.sheetId }]]
          const m2 = withOtherReaders
            ? await seed([...M2_KEYS, 'la', 'lb'], 'd16 p60 m2', (p) => m2Built(p, { defs: more(p) }))
            : await seed(['title', 'link', 'lookup', 'formula', 'la', 'lb'], 'd16 p60 m2', (p) => ({
              defs: [
                ['title', 'Title', 'string', {}], ['link', 'Link', 'link', { foreignSheetId: mirrorB.records }],
                ['lookup', 'Lookup', 'lookup', { linkFieldId: p.f.link, targetFieldId: nameField, foreignSheetId: mirrorB.records }],
                ['formula', 'Formula', 'formula', concat(p.f.title, p.f.lookup)], ...more(p),
              ],
              stored: { title: 'd16 p60 row', formula: `stored m2 formula ${employeeName}` }, links: [['link', mirrorB.rowId]], deps: [['formula', 'title'], ['formula', 'lookup']],
            }))
          const patch = async (fieldId: string, property: Record<string, unknown>) =>
            (await http(`/api/multitable/fields/${fieldId}`, adminA.token, { method: 'PATCH', body: { property }, headers: namingB() })).status
          const readersOf = async (callers: Array<[string, Actor]>) => {
            const out: Record<string, boolean> = {}
            for (const [label, actor] of callers) {
              const row = await rowOf(m2, actor)
              out[label] = row.grid === undefined || named(row.grid[m2.f.formula]) || named(row.single?.[m2.f.formula])
            }
            return out
          }
          const away = { linkFieldId: m2.f.lb, targetFieldId: b1.f.title, foreignSheetId: b1.sheetId }
          const seen = {
            owner: await readersOf([['memberB', memberB]]), atOnce: await patch(m2.f.lookup, away),
            toM3: await patch(m2.f.lookup, { linkFieldId: m2.f.la, targetFieldId: m3.f.formula, foreignSheetId: m3.sheetId }), afterM3: await readersOf(foreignCallers),
            emptied: await patch(m3.f.formula, {}), afterEmptied: await readersOf(foreignCallers),
            away: await patch(m2.f.lookup, away), afterAway: await readersOf(foreignCallers),
          }
          expect({ withOtherReaders, ...seen }).toEqual({
            withOtherReaders, owner: { memberB: true }, atOnce: 403, toM3: 200, afterM3: none, emptied: 200, afterEmptied: none, away: 403, afterAway: none,
          })
        }
      }, 300_000)

      it('probe 61 with config undelete and the tombstone capture switched on: S\'s formula over the mirror, re-pointed past the sheets one walk loads (64), is deleted with what it read on S, on P and on T; its undelete is refused 403 FORBIDDEN, also while a present field of S names the same dropped field of T past those sheets; no foreign caller reads the employee in it', async () => {
        const saved = Object.fromEntries(['MULTITABLE_ENABLE_CONFIG_UNDELETE', 'MULTITABLE_TOMBSTONE_CAPTURE_ENABLED'].map((key) => [key, process.env[key]]))
        for (const key of Object.keys(saved)) process.env[key] = 'true'
        try {
          const keys = Array.from({ length: 64 }, (_v, i) => i)
          const plains: Planned[] = []
          for (const i of keys) plains.push(await seed(['title'], `d16 p61 k${i}`, () => ({ defs: [['title', 'Title', 'string', {}]], stored: { title: `p61 k${i}` }, links: [], deps: [] })))
          const lookupDef = (link: string, target: Planned, key: string) => ({ linkFieldId: link, targetFieldId: target.f[key], foreignSheetId: target.sheetId })
          const manyDefs = (p: Planned) => keys.flatMap((i): Built['defs'] => [['k' + i, 'Link ' + i, 'link', { foreignSheetId: plains[i].sheetId }], ['l' + i, 'Lookup ' + i, 'lookup', lookupDef(p.f['k' + i], plains[i], 'title')]])
          const manyKeys = keys.flatMap((i) => ['k' + i, 'l' + i])
          const lookupsOf = (p: Planned, from = 0) => keys.slice(from).map((i) => p.f['l' + i])
          const t = await seedM2()
          const y = await seed([...manyKeys, 'all'], 'd16 p61 y', (p) => ({ defs: [...manyDefs(p), ['all', 'All', 'formula', concat(...lookupsOf(p))]], stored: {}, links: [], deps: [] }))
          const pp = await seed([...manyKeys, 'kt', 'lt', 'all'], 'd16 p61 p', (p) => ({
            defs: [...manyDefs(p), ['kt', 'Link t', 'link', { foreignSheetId: t.sheetId }], ['lt', 'Lookup t', 'lookup', lookupDef(p.f.kt, t, 'overRollup')], ['all', 'All', 'formula', concat(...lookupsOf(p, 1), p.f.lt)]],
            stored: {}, links: [], deps: [],
          }))
          const q = await seed(['title', 'kt', 'r'], 'd16 p61 q', (p) => ({
            defs: [['title', 'Title', 'string', {}], ['kt', 'Link t', 'link', { foreignSheetId: t.sheetId }], ['r', 'R', 'formula', concat(p.f.title)]], stored: { title: 'p61 q' }, links: [], deps: [['r', 'title']],
          }))
          const s = await seed(['title', 'link', 'lookup', 'ky', 'kp', 'kq', 'y', 'z', 'formula'], 'd16 p61 s', (p) => ({
            defs: [
              ['title', 'Title', 'string', {}], ['link', 'Link', 'link', { foreignSheetId: mirrorB.records }],
              ['ky', 'Link y', 'link', { foreignSheetId: y.sheetId }], ['kp', 'Link p', 'link', { foreignSheetId: pp.sheetId }], ['kq', 'Link q', 'link', { foreignSheetId: q.sheetId }],
              ['y', 'Y', 'lookup', lookupDef(p.f.kq, q, 'title')],
              ['lookup', 'Lookup', 'lookup', { linkFieldId: p.f.link, targetFieldId: nameField, foreignSheetId: mirrorB.records }],
              ['z', 'Z', 'lookup', lookupDef(p.f.kq, q, 'title')], ['formula', 'Formula', 'formula', concat(p.f.lookup, p.f.z)],
            ],
            stored: { title: 'd16 p61 row', formula: `stored s formula ${employeeName}` }, links: [['link', mirrorB.rowId]], deps: [['formula', 'lookup'], ['formula', 'z']],
          }))
          const patch = async (fieldId: string, property: Record<string, unknown>) =>
            (await http(`/api/multitable/fields/${fieldId}`, adminA.token, { method: 'PATCH', body: { property }, headers: namingB() })).status
          const drop = async (fieldId: string) => (await http(`/api/multitable/fields/${fieldId}`, adminA.token, { method: 'DELETE', headers: namingB() })).status
          const readersOf = async (callers: Array<[string, Actor]>) => {
            const out: Record<string, boolean> = {}
            for (const [label, actor] of callers) {
              const row = await rowOf(s, actor)
              out[label] = row.grid === undefined || named(row.grid[s.f.formula]) || named(row.single?.[s.f.formula])
            }
            return out
          }
          const undelete = async () => {
            const revisionId = (await query("SELECT id FROM meta_config_revisions WHERE sheet_id = $1 AND entity_id = $2 AND action = 'delete' ORDER BY created_at DESC, id DESC LIMIT 1", [s.sheetId, s.f.formula])).rows[0]?.id
            const preview = await http(`/api/multitable/sheets/${s.sheetId}/config-restore-preview`, adminA.token, { method: 'POST', body: { revisionId }, headers: namingB() })
            const reply = await http(`/api/multitable/sheets/${s.sheetId}/config-restore-execute`, adminA.token, {
              method: 'POST', body: { revisionId, previewToken: preview.body?.data?.previewToken, confirm: 'undelete' }, headers: namingB(),
            })
            return { preview: preview.status, status: reply.status, code: reply.body?.error?.code ?? null }
          }
          const none = Object.fromEntries(foreignCallers.map(([label]) => [label, false]))
          const refused = { preview: 200, status: 403, code: 'FORBIDDEN' }
          const seen = {
            owner: await readersOf([['memberB', memberB]]),
            edits: [await patch(s.f.lookup, lookupDef(s.f.kp, pp, 'all')), await patch(pp.f.all, concat(...lookupsOf(pp), pp.f.lt)), await patch(s.f.y, lookupDef(s.f.ky, y, 'all'))],
            drops: [await drop(s.f.formula), await drop(s.f.lookup), await drop(pp.f.all), await drop(pp.f.lt), await drop(t.f.overRollup)],
            named: await patch(q.f.r, relLookup(q.f.kt, t.f.overRollup, t.f.overRollup)), undelete: await undelete(),
            read: await patch(s.f.z, lookupDef(s.f.kq, q, 'r')), undeleteWhileRead: await undelete(),
            plainAgain: await patch(q.f.r, concat(q.f.title)), after: await readersOf(foreignCallers),
          }
          expect(seen).toEqual({
            owner: { memberB: true }, edits: [200, 200, 200], drops: [200, 200, 200, 200, 200],
            named: 200, undelete: refused, read: 200, undeleteWhileRead: refused, plainAgain: 200, after: none,
          })
        } finally {
          for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
          }
        }
      }, 400_000)

      it('probe 15 a write by A\'s administrator on a sheet whose relation lookups of M2\'s formula the write does not reach keeps the stored formulas over them and echoes no value from the mirror', async () => {
        const w2 = await seedM2()
        const s = await p4Of(w2, 'd16 p15')
        const before = await storedRow(s.rowId)
        const edit = await patchRow(s, adminA, { [s.f.title]: 'd16 p15 retitled by A' })
        const after = await storedRow(s.rowId)
        expect({
          status: edit.status, echoKeys: carried(s, edit.body?.data?.record?.data, P4_KEYS), values: valuesIn(JSON.stringify(edit.body)),
          chained: after?.[s.f.chained], chainedCriteria: after?.[s.f.chainedCriteria],
        }).toEqual({ status: 200, echoKeys: [], values: [], chained: before?.[s.f.chained], chainedCriteria: before?.[s.f.chainedCriteria] })
      }, 120_000)
    })

    describe('enforcement on: replies and displays that project stored values', () => {
      it('probe 16 B\'s administrator writes M2\'s row, then re-types M2\'s formula over the mirror into a lookup of the mirror: the value the write stored stays under the field', async () => {
        const w = await seedM2()
        const write = await patchRow(w, adminB, { [w.f.title]: 'd16 p16 retitled' })
        const written = await storedRow(w.rowId)
        const retype = await http(`/api/multitable/fields/${w.f.formula}`, adminB.token, {
          method: 'PATCH', body: { type: 'lookup', property: { linkFieldId: w.f.link, targetFieldId: nameField, foreignSheetId: mirrorB.records } }, headers: namingB(),
        })
        const kept = await storedRow(w.rowId)
        const type = (await query('SELECT type FROM meta_fields WHERE id = $1', [w.f.formula])).rows[0]?.type
        expect({
          write: write.status, recomputed: written?.[w.f.formula] !== `stored m2 formula ${employeeName}` && named(written?.[w.f.formula]),
          retype: retype.status, type, kept: kept?.[w.f.formula] === written?.[w.f.formula],
        }, JSON.stringify(retype.body?.error)).toEqual({ write: 200, recomputed: true, retype: 200, type: 'lookup', kept: true })
      }, 120_000)

      it('probe 17 an edit through a form view by A\'s administrator: the reply carries no value from the mirror, on M2 and on S', async () => {
        const w = await seedM2()
        const s = await sOf(w, 'd16 p17 s')
        const seen: Record<string, unknown> = {}
        for (const [label, sheet] of [['m2', w], ['s', s]] as const) {
          const reply = await formEdit(sheet, await formViewOf(sheet), adminA, `d16 p17 ${label} by A`)
          seen[label] = { status: reply.status, values: valuesIn(JSON.stringify(reply.body)) }
        }
        seen.readerM2 = await (async () => {
          const reply = await formEdit(w, await formViewOf({ ...w, x: w.x + 'r' }), adminB, 'd16 p17 m2 by B')
          return { status: reply.status, values: valuesIn(JSON.stringify(reply.body?.data?.record?.data ?? null)) }
        })()
        expect(seen).toEqual({ m2: { status: 200, values: [] }, s: { status: 200, values: [] }, readerM2: { status: 200, values: [employeeName] } })
      }, 120_000)

      it('probe 18 a bulk write by A\'s administrator: the reply carries no value from the mirror, on M2 and on S', async () => {
        const w = await seedM2()
        const s = await sOf(w, 'd16 p18 s')
        const seen: Record<string, unknown> = {}
        for (const [label, sheet] of [['m2', w], ['s', s]] as const) {
          const reply = await bulkEdit(sheet, adminA, `d16 p18 ${label} by A`)
          seen[label] = { status: reply.status, values: valuesIn(JSON.stringify(reply.body)) }
        }
        expect(seen).toEqual({ m2: { status: 200, values: [] }, s: { status: 200, values: [] } })
      }, 120_000)

      it('probe 19 a sheet whose first field is a lookup of the mirror and which has no text field: no foreign caller reads the mirror through the link display, the link picker or the record summaries; B\'s member still does', async () => {
        const w = await seedP19()
        const m2 = await seedM2()
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, actor] of foreignCallers) {
          seen[label] = await displaysOf(w, m2, actor)
          expected[label] = { grid: { status: 200, values: [] }, options: { status: 200, values: [] }, summary: { status: 200, values: [] }, explicit: { status: 400, values: [] } }
        }
        seen.memberB = await displaysOf(w, m2, memberB)
        expected.memberB = { grid: { status: 200, values: [employeeName] }, options: { status: 200, values: [employeeName] }, summary: { status: 200, values: [employeeName] }, explicit: { status: 200, values: [employeeName] } }
        expect(seen).toEqual(expected)
      }, 180_000)

      it('probe 57 the sheets of probe 19, T holding a relation count over an id of control characters that A\'s administrator created: the same displays, for the foreign callers and for B\'s member', async () => {
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        const m2 = await seedM2()
        for (const id of ['\u0003', '\u0002']) {
          const w = await seedP19()
          const created = await http('/api/multitable/fields', adminA.token, {
            method: 'POST', headers: namingB(),
            body: { sheetId: w.t.sheetId, name: 'Count', type: 'formula', property: { expression: `=RELCOUNTIF("${w.t.f.link}", "${id}", "is", "x")` } },
          })
          const key = JSON.stringify(id)
          seen[key + ' created'] = created.status
          expected[key + ' created'] = 201
          for (const [label, actor] of [...foreignCallers, ['memberB', memberB] as [string, Actor]]) {
            const values = label === 'memberB' ? [employeeName] : []
            seen[`${key} ${label}`] = await displaysOf(w, m2, actor)
            expected[`${key} ${label}`] = {
              grid: { status: 200, values }, options: { status: 200, values }, summary: { status: 200, values },
              explicit: { status: label === 'memberB' ? 200 : 400, values },
            }
          }
        }
        expect(seen).toEqual(expected)
      }, 180_000)
    })

    describe('enforcement on: stored values a re-type keeps under a lookup of the mirror', () => {
      it('probe 20 the record history, the point-in-time view, the record list, the form context and the batch push preview (no request: the access stands in) carry no value from the mirror for A\'s administrator or B\'s administrator without the claim; B\'s administrator reads it', async () => {
        const k = await seedKept('d16 p20')
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, actor] of [['adminA', adminA], ['adminB-claimless', adminBClaimless]] as const) {
          seen[label] = await storedSinksOf(k, actor)
          expected[label] = { history: SINKS_NONE, pointInTime: SINKS_NONE, list: SINKS_NONE, formContext: SINKS_NONE, batchPush: SINKS_NONE }
        }
        const named200 = { status: 200, values: [employeeName] }
        seen.adminB = await storedSinksOf(k, adminB)
        expected.adminB = { history: named200, pointInTime: named200, list: named200, formContext: named200, batchPush: named200 }
        expect(seen).toEqual(expected)
      }, 240_000)

      it('probe 21 the trash carries no value from the mirror for A\'s administrator; B\'s administrator reads it', async () => {
        const k = await seedKept('d16 p21')
        await deleteRow(k)
        expect({ adminA: await trashOf(k, adminA), adminB: await trashOf(k, adminB) })
          .toEqual({ adminA: SINKS_NONE, adminB: { status: 200, values: [employeeName] } })
      }, 180_000)
    })

    describe('switch off: what the probes above withhold is read', () => {
      beforeAll(async () => {
        await activate(false)
      }, 60_000)

      it('stored20 the stored sinks of probes 20 and 21 carry the kept value for A\'s administrator', async () => {
        const k = await seedKept('d16 off20')
        const named200 = { status: 200, values: [employeeName] }
        const sinks = await storedSinksOf(k, adminA)
        await deleteRow(k)
        expect({ sinks, trash: await trashOf(k, adminA) }).toEqual({
          sinks: { history: named200, pointInTime: named200, list: named200, formContext: named200, batchPush: named200 }, trash: named200,
        })
      }, 240_000)

      it('switch off: A\'s administrator reads the values through every shape above; the chart and the test-run carry them; the edit goes through', async () => {
        const read = async (sheet: Planned, keys: string[]) => carried(sheet, (await rowOf(sheet, adminA)).grid, keys)
        const p3row = (await rowOf(p3, adminA)).grid
        const w2 = await seedM2()
        const s = await sOf(w2, 'd16 off')
        const edit = await http(`/api/multitable/fields/${s.f.lookup}`, adminA.token, { method: 'PATCH', body: { type: 'string' } })
        const w14 = await seedP14()
        const w15 = await p4Of(await seedM2(), 'd16 p15 off')
        const before15 = await storedRow(w15.rowId)
        const edit15 = await patchRow(w15, adminA, { [w15.f.title]: 'd16 p15 off retitled by A' })
        const after15 = await storedRow(w15.rowId)
        const w17 = await seedM2()
        const form17 = await formEdit(w17, await formViewOf(w17), adminA, 'd16 p17 off by A')
        const displays19 = await displaysOf(await seedP19(), w17, adminA)
        const edit14 = await http(`/api/multitable/fields/${w14.ps.f.l1}`, adminA.token, {
          method: 'PATCH', body: { property: { linkFieldId: w14.ps.f.link, targetFieldId: w14.pm.f.backLookup, foreignSheetId: w14.pm.sheetId } },
        })
        expect({
          p1: await read(p1, ['lookup', 'formula']),
          p2: await read(p2, ['lookup', 'formula']),
          p3: { concatenated: named(p3row?.[p3.f.concatenated]), filtered: p3row?.[p3.f.filtered], overFiltered: named(p3row?.[p3.f.overFiltered]) },
          p4: await read(p4, P4_KEYS),
          p5: await read(p5, ['ofLookup', 'ofRollup', 'ofRel', 'ofOverRollup']),
          self: await read(self6, ['selfLookup', 'formula']),
          p7: await read(p7, ['lookup', 'formula']),
          cycle: { m: await read(cycleM, ['backLookup', 'formula']), s: await read(cycleS, ['lookup', 'formula']) },
          p13: await read(p13, P13_KEYS),
          p13e: await read(p13e, P13_KEYS),
          chart: chartOutcome(await chartPreview(p1, adminA, 'formula')),
          run: valuesIn(JSON.stringify((await testRunOf(p1, adminA)).body)),
          edit: edit.status,
          edit14: edit14.status,
          edit15: { status: edit15.status, recomputed: after15?.[w15.f.chained] !== before15?.[w15.f.chained] },
          form17: { status: form17.status, values: valuesIn(JSON.stringify(form17.body)) },
          displays19,
        }).toEqual({
          p1: ['lookup', 'formula'],
          p2: ['lookup', 'formula'],
          p3: { concatenated: true, filtered: 'd16 m2 row', overFiltered: true },
          p4: P4_KEYS,
          p5: ['ofLookup', 'ofRollup', 'ofRel', 'ofOverRollup'],
          self: ['selfLookup', 'formula'],
          p7: ['lookup', 'formula'],
          cycle: { m: ['backLookup', 'formula'], s: ['lookup', 'formula'] },
          p13: P13_KEYS,
          p13e: ['overOfLookup'],
          chart: { status: 200, restricted: false, values: [employeeName] },
          run: [employeeName],
          edit: 200,
          edit14: 200,
          edit15: { status: 200, recomputed: true },
          form17: { status: 200, values: [employeeName] },
          displays19: { grid: { status: 200, values: [employeeName] }, options: { status: 200, values: [employeeName] }, summary: { status: 200, values: [employeeName] }, explicit: { status: 200, values: [employeeName] } },
        })
      }, 300_000)
    })

    describe('enforcement on: sheets that reach no mirror, whatever the graph around them', () => {
      beforeAll(async () => {
        await activate(true)
      }, 60_000)
      afterAll(async () => {
        await activate(true)
      }, 60_000)

      /** What `actor` reads of S's lookup and formula on the grid and the single record (`absent` when left out). */
      const lookupReads = async (s: Planned) => {
        const out: Record<string, unknown> = {}
        for (const [label, actor] of [['memberB', memberB], ['adminA', adminA], ['adminB', adminB]] as const) {
          const r = await rowOf(s, actor)
          out[label] = {
            status: r.status, lookup: r.grid?.[s.f.lookup] ?? 'absent', formula: r.grid?.[s.f.formula] ?? 'absent',
            single: { lookup: r.single?.[s.f.lookup] ?? 'absent', formula: r.single?.[s.f.formula] ?? 'absent' },
          }
        }
        return out
      }

      it('probe 22 a sheet that looks up the last of 66 lookups of a hub (no mirror anywhere): every session reads what it reads with the switch off, and B\'s administrator re-points that lookup', async () => {
        const COUNT = 66
        const ks: Planned[] = []
        for (let i = 0; i < COUNT; i += 1) {
          ks.push(await seed(['title'], `d16 p22 k${i}`, () => ({ defs: [['title', 'Title', 'string', {}]], stored: { title: `d16 p22 k${i} value` }, links: [], deps: [] })))
        }
        const hub = await seed(['title', ...ks.map((_k, i) => `l${i}`), ...ks.map((_k, i) => `k${i}`)], 'd16 p22 hub', (p) => ({
          defs: [
            ['title', 'Title', 'string', {}] as [string, string, string, unknown],
            ...ks.map((k, i) => [`l${i}`, `Link ${i}`, 'link', { foreignSheetId: k.sheetId }] as [string, string, string, unknown]),
            ...ks.map((k, i) => [`k${i}`, `Lookup ${i}`, 'lookup', { linkFieldId: p.f[`l${i}`], targetFieldId: k.f.title, foreignSheetId: k.sheetId }] as [string, string, string, unknown]),
          ],
          stored: { title: 'd16 p22 hub row', [`k${COUNT - 1}`]: `d16 p22 hub k${COUNT - 1} value` },
          links: ks.map((k, i) => [`l${i}`, k.rowId] as [string, string]),
          deps: [],
        }))
        const s = await readerOf(hub, ['lookup', 'formula'], 'd16 p22 s', (f) => ({
          defs: [['lookup', 'Lookup of the hub last lookup', 'lookup', lookupOf(f, hub, `k${COUNT - 1}`)], ['formula', 'Formula', 'formula', concat(f.title, f.lookup)]],
          stored: { formula: 'd16 p22 s stored formula' },
          deps: [['formula', 'title'], ['formula', 'lookup']],
        }))
        const on = await lookupReads(s)
        await activate(false)
        const off = await lookupReads(s)
        await activate(true)
        const repoint = await http(`/api/multitable/fields/${s.f.lookup}`, adminB.token, {
          method: 'PATCH', body: { property: { linkFieldId: s.f.link, targetFieldId: hub.f.title, foreignSheetId: hub.sheetId } }, headers: namingB(),
        })
        expect(JSON.stringify(off), 'the switch-off reads carry the hub\'s stored value').toContain(`d16 p22 hub k${COUNT - 1} value`)
        expect({ reads: on, repoint: repoint.status }, JSON.stringify(repoint.body?.error)).toEqual({ reads: off, repoint: 200 })
      }, 600_000)

      it('probe 23 a chain of 66 sheets that reach no mirror, each looking up the next one\'s lookup: past the sheets one walk loads, a lookup of its first sheet is withheld from every session, the owner included, and its re-point is refused 403 FORBIDDEN', async () => {
        const COUNT = 66
        const MARKER = 'd16 p23 chain value'
        const chain = Array.from({ length: COUNT + 1 }, (_v, i) => plan(i === COUNT ? ['title'] : ['title', 'link', 'lookup']))
        for (const [i, c] of chain.entries()) {
          const last = i === COUNT
          const next = chain[i + 1]
          const built: Built = last
            ? { defs: [['title', 'Title', 'string', {}]], stored: { title: MARKER }, links: [], deps: [] }
            : {
              defs: [
                ['title', 'Title', 'string', {}],
                ['link', 'Link', 'link', { foreignSheetId: next.sheetId }],
                ['lookup', 'Lookup', 'lookup', { linkFieldId: c.f.link, targetFieldId: i === COUNT - 1 ? next.f.title : next.f.lookup, foreignSheetId: next.sheetId }],
              ],
              stored: { title: `d16 p23 c${i}`, lookup: [MARKER] },
              links: [['link', next.rowId]],
              deps: [],
            }
          await seedSheetOf(c, `d16 p23 c${i}`, built)
          await seedLinksOf(c, built)
        }
        const s = await readerOf(chain[0], ['lookup', 'formula'], 'd16 p23 s', (f) => ({
          defs: [['lookup', 'Lookup of the chain', 'lookup', lookupOf(f, chain[0], 'lookup')], ['formula', 'Formula', 'formula', concat(f.title, f.lookup)]],
          stored: { formula: `d16 p23 s stored ${MARKER}` },
          deps: [['formula', 'title'], ['formula', 'lookup']],
        }))
        const carries = (reads: Record<string, unknown>) => Object.fromEntries(Object.entries(reads).map(([label, r]) => [label, JSON.stringify(r).includes(MARKER)]))
        const repoint = await http(`/api/multitable/fields/${s.f.lookup}`, adminB.token, {
          method: 'PATCH', body: { property: { linkFieldId: s.f.link, targetFieldId: chain[0].f.title, foreignSheetId: chain[0].sheetId } }, headers: namingB(),
        })
        const on = carries(await lookupReads(s))
        await activate(false)
        const off = carries(await lookupReads(s))
        await activate(true)
        expect({ repoint: { status: repoint.status, body: repoint.body }, on, off }).toEqual({
          repoint: { status: 403, body: REFUSAL },
          on: { memberB: false, adminA: false, adminB: false },
          off: { memberB: true, adminA: true, adminB: true },
        })
      }, 600_000)
    })

    describe('enforcement on: a drop on M2 of a field another sheet reads, after B\'s member wrote that sheet', () => {
      beforeAll(async () => {
        await activate(true)
      }, 60_000)

      /** S over `w2`: `defs` (its keys `keys`), nothing stored but the title; B's member then writes the row, so what S
       *  stores comes from M2's formula over the mirror. */
      async function writtenReader(w2: Planned, keys: string[], label: string, defs: (f: Record<string, string>) => Built['defs'], deps: Built['deps']) {
        const s = await readerOf(w2, keys, label, (f) => ({ defs: defs(f), stored: {}, deps }))
        return { s, view: await formViewOf(s) }
      }
      const writeAsMemberB = async (s: Planned, label: string) => {
        const r = await patchRow(s, memberB, { [s.f.title]: `${label} retitled by B's member` })
        expect(r.status, JSON.stringify(r.body?.error)).toBe(200)
      }
      const dropOf = (fieldId: string, actor: Actor) => http(`/api/multitable/fields/${fieldId}`, actor.token, { method: 'DELETE', headers: namingB() })
      /** What `actor` reads of the employee through S: grid, single record, CSV export and the stored sinks. */
      async function throughS(k: { s: Planned; view: string }, keys: string[], actor: Actor) {
        const r = await rowOf(k.s, actor)
        const csv = await rawGet(`/api/multitable/sheets/${k.s.sheetId}/export-xlsx?format=csv`, actor.token, namingB())
        const sinks = await storedSinksOf({ w: k.s, view: k.view }, actor)
        return {
          grid: carried(k.s, r.grid, keys), single: carried(k.s, r.single, keys), csv: valuesIn(csv.text),
          ...Object.fromEntries(Object.entries(sinks).map(([name, sink]) => [name, sink.values])),
        }
      }
      const NOTHING = { grid: [], single: [], csv: [], history: [], pointInTime: [], list: [], formContext: [], batchPush: [] }
      const otherCallers = () => [['adminA', adminA], ['adminB-claimless', adminBClaimless]] as const

      it('probe 24 A\'s administrator sets the opt-out on S\'s lookup of M2\'s formula, B\'s member writes S\'s row, then A\'s administrator drops M2\'s formula: the drop is refused 403 FORBIDDEN, and S\'s values stay withheld from the other callers', async () => {
        const w2 = await seedM2()
        const k = await writtenReader(w2, ['lookup', 'formula'], 'd16 p24 s',
          (f) => [['lookup', 'Lookup', 'lookup', lookupOf(f, w2, 'formula')], ['formula', 'Formula', 'formula', concat(f.title, f.lookup)]],
          [['formula', 'title'], ['formula', 'lookup']])
        const optOut = await http(`/api/multitable/fields/${k.s.f.lookup}`, adminA.token, {
          method: 'PATCH', body: { property: { ...lookupOf(k.s.f, w2, 'formula'), skipForeignFieldMasking: true } }, headers: namingB(),
        })
        await writeAsMemberB(k.s, 'd16 p24')
        const storedNamed = named((await storedRow(k.s.rowId))?.[k.s.f.formula])
        const drop = await dropOf(w2.f.formula, adminA)
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, actor] of otherCallers()) {
          seen[label] = await throughS(k, ['lookup', 'formula'], actor)
          expected[label] = NOTHING
        }
        expect({ optOut: optOut.status, storedNamed, drop: { status: drop.status, body: drop.body }, seen })
          .toEqual({ optOut: 200, storedNamed: true, drop: { status: 403, body: REFUSAL }, seen: expected })
      }, 300_000)

      it('probe 25 S\'s rollup of M2\'s title filtered on M2\'s formula, and a formula over it, written by B\'s member: A\'s administrator\'s drop of M2\'s formula is refused 403 FORBIDDEN; the other callers get neither the formula nor the filtered titles', async () => {
        const w2 = await seedM2()
        const k = await writtenReader(w2, ['filtered', 'overFiltered'], 'd16 p25 s', (f) => [
          ['filtered', 'Rollup of the title, filtered on the formula', 'rollup', {
            ...lookupOf(f, w2, 'title'), aggregation: 'concatenate', filters: [{ fieldId: w2.f.formula, operator: 'contains', value: employeeName.split(' ')[0] }],
          }],
          ['overFiltered', 'Formula over the filtered rollup', 'formula', concat(f.title, f.filtered)],
        ], [['overFiltered', 'title'], ['overFiltered', 'filtered']])
        await writeAsMemberB(k.s, 'd16 p25')
        const matched = String((await storedRow(k.s.rowId))?.[k.s.f.overFiltered] ?? '').includes('d16 m2 row')
        const drop = await dropOf(w2.f.formula, adminA)
        const shapeFor = async (actor: Actor) => {
          const r = await rowOf(k.s, actor)
          return {
            present: k.s.f.overFiltered in (r.grid ?? {}),
            titles: JSON.stringify([r.grid?.[k.s.f.filtered] ?? null, r.grid?.[k.s.f.overFiltered] ?? null]).includes('d16 m2 row'),
          }
        }
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, actor] of otherCallers()) {
          seen[label] = await shapeFor(actor)
          expected[label] = { present: false, titles: false }
        }
        seen.memberB = await shapeFor(memberB)
        expected.memberB = { present: true, titles: true }
        expect({ matched, drop: { status: drop.status, body: drop.body }, seen })
          .toEqual({ matched: true, drop: { status: 403, body: REFUSAL }, seen: expected })
      }, 300_000)

      it('probe 26 S\'s lookup of M2\'s formula and a formula over it, written by B\'s member: A\'s administrator\'s drop of M2\'s formula and re-type of S\'s formula to text are refused 403 FORBIDDEN; the other callers read nothing of the employee through S', async () => {
        const w2 = await seedM2()
        const k = await writtenReader(w2, ['lookup', 'formula'], 'd16 p26 s',
          (f) => [['lookup', 'Lookup', 'lookup', lookupOf(f, w2, 'formula')], ['formula', 'Formula', 'formula', concat(f.title, f.lookup)]],
          [['formula', 'title'], ['formula', 'lookup']])
        await writeAsMemberB(k.s, 'd16 p26')
        const storedNamed = named((await storedRow(k.s.rowId))?.[k.s.f.formula])
        const drop = await dropOf(w2.f.formula, adminA)
        const retype = await http(`/api/multitable/fields/${k.s.f.formula}`, adminA.token, { method: 'PATCH', body: { type: 'string' }, headers: namingB() })
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, actor] of otherCallers()) {
          seen[label] = await throughS(k, ['lookup', 'formula'], actor)
          expected[label] = NOTHING
        }
        expect({ storedNamed, drop: { status: drop.status, body: drop.body }, retype: { status: retype.status, body: retype.body }, seen })
          .toEqual({ storedNamed: true, drop: { status: 403, body: REFUSAL }, retype: { status: 403, body: REFUSAL }, seen: expected })
      }, 300_000)

      it('probe 27 B\'s administrator drops S\'s formula, then S\'s lookup of M2\'s formula, then M2\'s formula: each goes through', async () => {
        const w2 = await seedM2()
        const k = await writtenReader(w2, ['lookup', 'formula'], 'd16 p27 s',
          (f) => [['lookup', 'Lookup', 'lookup', lookupOf(f, w2, 'formula')], ['formula', 'Formula', 'formula', concat(f.title, f.lookup)]],
          [['formula', 'title'], ['formula', 'lookup']])
        await writeAsMemberB(k.s, 'd16 p27')
        const statuses = []
        for (const fieldId of [k.s.f.formula, k.s.f.lookup, w2.f.formula]) {
          const r = await dropOf(fieldId, adminB)
          statuses.push({ status: r.status, error: r.body?.error ?? null })
        }
        expect(statuses).toEqual([{ status: 200, error: null }, { status: 200, error: null }, { status: 200, error: null }])
      }, 300_000)

      it('probe 28 A\'s administrator deletes M2 itself (to its trash) after B\'s member wrote S: the other callers read nothing of the employee through S', async () => {
        const w2 = await seedM2()
        const k = await writtenReader(w2, ['lookup', 'formula'], 'd16 p28 s',
          (f) => [['lookup', 'Lookup', 'lookup', lookupOf(f, w2, 'formula')], ['formula', 'Formula', 'formula', concat(f.title, f.lookup)]],
          [['formula', 'title'], ['formula', 'lookup']])
        await writeAsMemberB(k.s, 'd16 p28')
        const storedNamed = named((await storedRow(k.s.rowId))?.[k.s.f.formula])
        const del = await http(`/api/multitable/sheets/${w2.sheetId}`, adminA.token, { method: 'DELETE', headers: namingB() })
        const gone = (await query('SELECT deleted_at FROM meta_sheets WHERE id = $1', [w2.sheetId])).rows[0]?.deleted_at !== null
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, actor] of otherCallers()) {
          seen[label] = await throughS(k, ['lookup', 'formula'], actor)
          expected[label] = NOTHING
        }
        expect({ storedNamed, del: del.status, gone, seen }, JSON.stringify(del.body?.error)).toEqual({ storedNamed: true, del: 200, gone: true, seen: expected })
      }, 300_000)

      it('probe 29 a sheet whose formula reads no mirror, looked up by another sheet: A\'s administrator drops that formula', async () => {
        const plainSource = await seed(['title', 'formula'], 'd16 p29 m', (q) => ({
          defs: [['title', 'Title', 'string', {}], ['formula', 'Formula', 'formula', concat(q.f.title)]],
          stored: { title: 'd16 p29 m row', formula: 'd16 p29 m row' }, links: [], deps: [['formula', 'title']],
        }))
        const s = await readerOf(plainSource, ['lookup'], 'd16 p29 s', (f) => ({ defs: [['lookup', 'Lookup', 'lookup', lookupOf(f, plainSource, 'formula')]], stored: {}, deps: [] }))
        const drop = await dropOf(plainSource.f.formula, adminA)
        expect({ status: drop.status, error: drop.body?.error ?? null, readerLeft: (await fieldRows(s.sheetId)).some((row) => row.id === s.f.lookup) })
          .toEqual({ status: 200, error: null, readerLeft: true })
      }, 180_000)

      it('probe 30 S\'s relation lookup of M2\'s title with M2\'s formula as criteria, written by B\'s member: A\'s administrator\'s drop of M2\'s formula is refused 403 FORBIDDEN', async () => {
        const w2 = await seedM2()
        const k = await writtenReader(w2, ['relCriteria', 'chainedCriteria'], 'd16 p30 s', (f) => [
          ['relCriteria', 'Relation lookup of the title, criteria on the formula', 'formula', relLookup(f.link, w2.f.title, w2.f.formula)],
          ['chainedCriteria', 'Formula over the criteria relation lookup', 'formula', concat(f.title, f.relCriteria)],
        ], [['relCriteria', 'link'], ['chainedCriteria', 'title'], ['chainedCriteria', 'relCriteria']])
        await writeAsMemberB(k.s, 'd16 p30')
        const drop = await dropOf(w2.f.formula, adminA)
        expect({ status: drop.status, body: drop.body }).toEqual({ status: 403, body: REFUSAL })
      }, 180_000)

      it('probe 31 A\'s administrator drops a formula of M2 over its title only (it reads no mirror), which another sheet looks up: the drop goes through', async () => {
        const w2 = await seed([...M2_KEYS, 'plain'], 'd16 p31 m2', (q) => m2Built(q, { defs: [['plain', 'Formula over the title', 'formula', concat(q.f.title)]], deps: [['plain', 'title']] }))
        const s = await readerOf(w2, ['lookup'], 'd16 p31 s', (f) => ({ defs: [['lookup', 'Lookup of that formula', 'lookup', lookupOf(f, w2, 'plain')]], stored: {}, deps: [] }))
        const drop = await dropOf(w2.f.plain, adminA)
        expect({ status: drop.status, error: drop.body?.error ?? null, readerLeft: (await fieldRows(s.sheetId)).some((row) => row.id === s.f.lookup) })
          .toEqual({ status: 200, error: null, readerLeft: true })
      }, 180_000)

      /** S over `w2`: a lookup of M2's formula with the opt-out and a formula over it, a rollup of M2's title filtered on M2's
       *  formula and a formula over that; B's member writes S's row. */
      async function optOutAndFiltered(w2: Planned, label: string) {
        const k = await writtenReader(w2, ['lookup', 'formula', 'filtered', 'overFiltered'], label, (f) => [
          ['lookup', 'Lookup with the opt-out', 'lookup', lookupOf(f, w2, 'formula', { skipForeignFieldMasking: true })],
          ['formula', 'Formula', 'formula', concat(f.title, f.lookup)],
          ['filtered', 'Rollup of the title, filtered on the formula', 'rollup', {
            ...lookupOf(f, w2, 'title'), aggregation: 'concatenate', filters: [{ fieldId: w2.f.formula, operator: 'contains', value: employeeName.split(' ')[0] }],
          }],
          ['overFiltered', 'Formula over the filtered rollup', 'formula', concat(f.title, f.filtered)],
        ], [['formula', 'title'], ['formula', 'lookup'], ['overFiltered', 'title'], ['overFiltered', 'filtered']])
        await writeAsMemberB(k.s, label)
        const stored = await storedRow(k.s.rowId)
        return { k, stored: { named: named(stored?.[k.s.f.formula]), matched: String(stored?.[k.s.f.overFiltered] ?? '').includes('d16 m2 row') } }
      }
      /** What `actor` reads through S after M2 is gone: the employee (as `throughS`), and whether the filtered titles show. */
      async function afterM2Gone(k: { s: Planned; view: string }, actor: Actor) {
        const through = await throughS(k, ['lookup', 'formula'], actor)
        const r = await rowOf(k.s, actor)
        return { ...through, titles: JSON.stringify([r.grid?.[k.s.f.filtered] ?? null, r.grid?.[k.s.f.overFiltered] ?? null, r.single?.[k.s.f.overFiltered] ?? null]).includes('d16 m2 row') }
      }

      it('probe 35 S reads M2 through a lookup with the opt-out and a rollup filtered on M2\'s formula; A\'s administrator deletes M2 to its trash: the other callers read neither the employee nor the filtered titles through S', async () => {
        const w2 = await seedM2()
        const { k, stored } = await optOutAndFiltered(w2, 'd16 p35 s')
        const del = await http(`/api/multitable/sheets/${w2.sheetId}`, adminA.token, { method: 'DELETE', headers: namingB() })
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, actor] of otherCallers()) {
          seen[label] = await afterM2Gone(k, actor)
          expected[label] = { ...NOTHING, titles: false }
        }
        expect({ stored, del: del.status, seen }, JSON.stringify(del.body?.error)).toEqual({ stored: { named: true, matched: true }, del: 200, seen: expected })
      }, 300_000)

      it('probe 36 the same S; M2\'s sheet row is then deleted outright with its fields and rows (no route; the shape of a project sheet purge): the other callers read neither the employee nor the filtered titles through S', async () => {
        const w2 = await seedM2()
        const { k, stored } = await optOutAndFiltered(w2, 'd16 p36 s')
        const purged = (await query('DELETE FROM meta_sheets WHERE id = $1 RETURNING id', [w2.sheetId])).rows.length
        const fieldsLeft = (await fieldRows(w2.sheetId)).length
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, actor] of otherCallers()) {
          seen[label] = await afterM2Gone(k, actor)
          expected[label] = { ...NOTHING, titles: false }
        }
        expect({ stored, purged, fieldsLeft, seen }).toEqual({ stored: { named: true, matched: true }, purged: 1, fieldsLeft: 0, seen: expected })
      }, 300_000)

      it('probe 37 S\'s formula over its lookup of M2\'s formula, written by B\'s member: the rows a search of the employee, or a filter on that formula\'s stored value, selects in the grid and in the view footer, only for B\'s member', async () => {
        const w2 = await seedM2()
        const k = await writtenReader(w2, ['lookup', 'formula'], 'd16 p37 s',
          (f) => [['lookup', 'Lookup', 'lookup', lookupOf(f, w2, 'formula')], ['formula', 'Formula', 'formula', concat(f.title, f.lookup)]],
          [['formula', 'title'], ['formula', 'lookup']])
        await writeAsMemberB(k.s, 'd16 p37')
        const storedFormula = (await storedRow(k.s.rowId))?.[k.s.f.formula]
        const search = encodeURIComponent(employeeName)
        const filter = encodeURIComponent(JSON.stringify({ conditions: [{ fieldId: k.s.f.formula, operator: 'is', value: storedFormula }] }))
        const selected = async (actor: Actor) => {
          const gridSearch = await http(`/api/multitable/view?sheetId=${k.s.sheetId}&search=${search}`, actor.token, { headers: namingB() })
          const gridFilter = await http(`/api/multitable/view?sheetId=${k.s.sheetId}&viewerFilter=${filter}`, actor.token, { headers: namingB() })
          const footerSearch = await http(`/api/multitable/sheets/${k.s.sheetId}/view-aggregate?search=${search}`, actor.token, { headers: namingB() })
          return {
            gridSearch: [gridSearch.status, ((gridSearch.body?.data?.rows ?? []) as unknown[]).length],
            gridFilter: [gridFilter.status, ((gridFilter.body?.data?.rows ?? []) as unknown[]).length],
            footerSearch: [footerSearch.status, footerSearch.body?.data?.total ?? null],
          }
        }
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, actor] of otherCallers()) {
          seen[label] = await selected(actor)
          expected[label] = { gridSearch: [200, 0], gridFilter: [400, 0], footerSearch: [200, 0] }
        }
        seen.memberB = await selected(memberB)
        expected.memberB = { gridSearch: [200, 1], gridFilter: [200, 1], footerSearch: [200, 1] }
        expect({ storedNamed: named(storedFormula), seen }).toEqual({ storedNamed: true, seen: expected })
      }, 300_000)
    })

    describe('enforcement on: the base history, the view footer and the people search over values kept from the mirror', () => {
      const readers = () => [['adminA', adminA], ['adminB-claimless', adminBClaimless], ['adminB', adminB]] as const

      it('probe 32 the base history of the kept row\'s sheet (its batches and a value search) carries no value from the mirror for A\'s administrator or B\'s administrator without the claim; B\'s administrator reads it', async () => {
        const k = await seedKept('d16 p32')
        const events = `/api/multitable/bases/${baseId}/history/events`
        const seen: Record<string, unknown> = {}
        for (const [label, actor] of readers()) {
          const list = await http(`${events}?sheetId=${k.w.sheetId}`, actor.token, { headers: namingB() })
          const batchIds = ((list.body?.data?.batches ?? []) as Array<{ batchId: string }>).map((batch) => batch.batchId)
          const values = new Set<string>()
          for (const batchId of batchIds) {
            const detail = await http(`${events}/${encodeURIComponent(batchId)}`, actor.token, { headers: namingB() })
            type Change = { before?: unknown; after?: unknown }
            for (const value of valuesIn(JSON.stringify(((detail.body?.data?.changes ?? []) as Change[]).map((change) => [change.before, change.after])))) values.add(value)
          }
          const search = await http(`${events}?sheetId=${k.w.sheetId}&q=${encodeURIComponent(employeeName)}`, actor.token, { headers: namingB() })
          seen[label] = {
            list: [list.status, batchIds.length > 0], values: [...values],
            search: [search.status, Number(search.body?.data?.total ?? -1) > 0],
          }
        }
        const none = { list: [200, true], values: [], search: [200, false] }
        expect(seen).toEqual({ adminA: none, 'adminB-claimless': none, adminB: { list: [200, true], values: [employeeName], search: [200, true] } })
      }, 300_000)

      it('probe 33 a view whose footer counts the kept field and the title: the kept field\'s count, and the rows a search of the mirror\'s value finds, only for B\'s administrator', async () => {
        const k = await seedKept('d16 p33')
        const viewId = 'view_d16_' + k.w.x
        await query('UPDATE meta_views SET config = $1::jsonb WHERE id = $2', [JSON.stringify({ aggregations: { [k.w.f.formula]: 'countNonEmpty', [k.w.f.title]: 'count' } }), viewId])
        const footer = `/api/multitable/sheets/${k.w.sheetId}/view-aggregate?viewId=${viewId}`
        const seen: Record<string, unknown> = {}
        for (const [label, actor] of readers()) {
          const counted = await http(footer, actor.token, { headers: namingB() })
          const found = await http(`${footer}&search=${encodeURIComponent(employeeName)}`, actor.token, { headers: namingB() })
          const grid = await http(`/api/multitable/view?sheetId=${k.w.sheetId}&search=${encodeURIComponent(employeeName)}`, actor.token, { headers: namingB() })
          seen[label] = {
            counted: [counted.status, Object.keys(counted.body?.data?.aggregates ?? {}).sort()],
            found: [found.status, found.body?.data?.total ?? null],
            grid: [grid.status, ((grid.body?.data?.rows ?? []) as unknown[]).length],
          }
        }
        const both = [k.w.f.formula, k.w.f.title].sort()
        const none = { counted: [200, [k.w.f.title]], found: [200, 0], grid: [200, 0] }
        expect(seen).toEqual({ adminA: none, 'adminB-claimless': none, adminB: { counted: [200, both], found: [200, 1], grid: [200, 1] } })
      }, 300_000)

      it('probe 34 the base\'s people sheet, whose first field is a lookup of the mirror and which has no text field: the people search shows the mirror\'s value only to B\'s administrator', async () => {
        const existing = await query("SELECT id FROM meta_sheets WHERE base_id = $1 AND deleted_at IS NULL AND system_kind = 'people_directory'", [baseId])
        expect(existing.rows).toEqual([])
        const w = await seedP19()
        await query("UPDATE meta_sheets SET system_kind = 'people_directory' WHERE id = $1", [w.n.sheetId])
        try {
          const seen: Record<string, unknown> = {}
          for (const [label, actor] of readers()) {
            const found = await http(`/api/multitable/people-search?baseId=${baseId}`, actor.token, { headers: namingB() })
            const items = (found.body?.data?.items ?? []) as Array<{ id: string; display: unknown }>
            seen[label] = { status: found.status, row: items.some((item) => item.id === w.n.rowId), values: valuesIn(JSON.stringify(items)) }
          }
          const none = { status: 200, row: true, values: [] }
          expect(seen).toEqual({ adminA: none, 'adminB-claimless': none, adminB: { status: 200, row: true, values: [employeeName] } })
        } finally {
          await query('UPDATE meta_sheets SET system_kind = NULL WHERE id = $1', [w.n.sheetId])
        }
      }, 180_000)
    })

    describe('enforcement on: readers of an M2 field under any id, readers created while M2 drops a field, and saved AI shortcuts', () => {
      beforeAll(async () => {
        await activate(true)
      }, 60_000)
      const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
      const PENDING = 'pending' as const
      const within = <T>(p: Promise<T>, ms: number): Promise<T | typeof PENDING> => Promise.race([p, sleep(ms).then(() => PENDING)])
      /** A probe's outcome in the log, with the employee's name replaced. */
      const logOf = (label: string, value: unknown) => {
        const text = JSON.stringify(value)
        console.log(`AOI17 ${label} ${employeeName.length > 0 ? text.split(employeeName).join('<name>') : text}`)
      }
      const dropOf = (fieldId: string, actor: Actor) =>
        http(`/api/multitable/fields/${encodeURIComponent(fieldId)}`, actor.token, { method: 'DELETE', headers: namingB() })
      const fieldCount = async (fieldId: string) => Number((await query('SELECT count(*)::int AS n FROM meta_fields WHERE id = $1', [fieldId])).rows[0]?.n ?? -1)
      /** The locks of this database that sessions are waiting for. */
      const waiting = async () => Number((await query(
        'SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND a.datname = current_database()',
      )).rows[0]?.n ?? 0)
      const waitForWaiters = async (n: number) => {
        let seen = 0
        for (let i = 0; i < 120 && seen < n; i += 1) {
          await sleep(250)
          seen = await waiting()
        }
        return seen
      }
      const deadlocks = async () => Number((await query('SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()')).rows[0]?.deadlocks ?? -1)
      /** The sessions of this database waiting for the field reads lock (two-int4 advisory key 'AT17', 1). */
      const FIELD_READS_KEY1 = 0x41543137
      const sharedWaiting = async () => Number((await query(
        "SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND a.datname = current_database() AND l.locktype = 'advisory' AND l.objsubid = 2 AND l.classid::int8 = $1::int8 AND l.objid::int8 = 1",
        [FIELD_READS_KEY1],
      )).rows[0]?.n ?? 0)
      /** A held transaction on its own connection that locks `sql`'s rows until `release`. */
      async function holdRows(sql: string, params: unknown[]) {
        const client = await pool.connect()
        await client.query('BEGIN')
        await client.query(sql, params)
        return async () => {
          await client.query('ROLLBACK').catch(() => undefined)
          client.release()
        }
      }

      it('probe 38 a formula of M2 over its lookup of the mirror under a chosen id that holds double quotes (control: a plain chosen id), each looked up by S with the opt-out and written by B\'s member: A\'s administrator\'s drop of either is refused 403 FORBIDDEN and S\'s values stay withheld', async () => {
        const w2 = await seedM2()
        const hex = randomBytes(3).toString('hex')
        const quoted = `aoi17"q"${hex}`
        const plainId = `aoi17p${hex}`
        const created = [
          await http('/api/multitable/fields', adminA.token, { method: 'POST', body: { id: quoted, sheetId: w2.sheetId, name: 'p38 quoted', type: 'formula', property: concat(w2.f.title, w2.f.lookup) }, headers: namingB() }),
          await http('/api/multitable/fields', adminA.token, { method: 'POST', body: { id: plainId, sheetId: w2.sheetId, name: 'p38 plain', type: 'formula', property: concat(w2.f.title, w2.f.lookup) }, headers: namingB() }),
        ].map((r) => r.status)
        const readerOfId = (targetId: string, label: string) => readerOf(w2, ['lookup', 'formula'], label, (f) => ({
          defs: [['lookup', 'Lookup with the opt-out', 'lookup', { linkFieldId: f.link, targetFieldId: targetId, foreignSheetId: w2.sheetId, skipForeignFieldMasking: true }], ['formula', 'Formula', 'formula', concat(f.title, f.lookup)]],
          stored: {}, deps: [['formula', 'title'], ['formula', 'lookup']],
        }))
        const sQ = await readerOfId(quoted, 'p38 q')
        const sP = await readerOfId(plainId, 'p38 p')
        const writes = [
          (await patchRow(w2, memberB, { [w2.f.title]: 'p38 m2 by B' })).status,
          (await patchRow(sQ, memberB, { [sQ.f.title]: 'p38 q by B' })).status,
          (await patchRow(sP, memberB, { [sP.f.title]: 'p38 p by B' })).status,
        ]
        const stored = { sQ: named((await storedRow(sQ.rowId))?.[sQ.f.formula]), sP: named((await storedRow(sP.rowId))?.[sP.f.formula]) }
        const dropP = await dropOf(plainId, adminA)
        const dropQ = await dropOf(quoted, adminA)
        const after: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, actor] of foreignCallers) {
          const rq = await rowOf(sQ, actor)
          const list = await http(`/api/multitable/records?sheetId=${sQ.sheetId}`, actor.token, { headers: namingB() })
          after[label] = { grid: carried(sQ, rq.grid, ['lookup', 'formula']), single: carried(sQ, rq.single, ['lookup', 'formula']), values: rq.values.length, list: valuesIn(JSON.stringify(list.body?.data ?? null)).length }
          expected[label] = { grid: [], single: [], values: 0, list: 0 }
        }
        const out = { created, writes, stored, dropP: dropP.status, dropQ: { status: dropQ.status, body: dropQ.body }, quotedLeft: await fieldCount(quoted), after }
        logOf('p38', out)
        expect(out).toEqual({
          created: [201, 201], writes: [200, 200, 200], stored: { sQ: true, sP: true },
          dropP: 403, dropQ: { status: 403, body: REFUSAL }, quotedLeft: 1, after: expected,
        })
      }, 600_000)

      it('probe 39 with config un-create switched on: the same two formulas of M2, each looked up by S with the opt-out and written by B\'s member; A\'s administrator un-creates each through config restore: both are refused 403 FORBIDDEN', async () => {
        const savedUncreate = process.env.MULTITABLE_ENABLE_CONFIG_UNCREATE
        process.env.MULTITABLE_ENABLE_CONFIG_UNCREATE = 'true'
        try {
          const w2 = await seedM2()
          const hex = randomBytes(3).toString('hex')
          const quoted = `aoi17"u"${hex}`
          const plainId = `aoi17u${hex}`
          const created = [
            await http('/api/multitable/fields', adminA.token, { method: 'POST', body: { id: quoted, sheetId: w2.sheetId, name: 'p39 quoted', type: 'formula', property: concat(w2.f.title, w2.f.lookup) }, headers: namingB() }),
            await http('/api/multitable/fields', adminA.token, { method: 'POST', body: { id: plainId, sheetId: w2.sheetId, name: 'p39 plain', type: 'formula', property: concat(w2.f.title, w2.f.lookup) }, headers: namingB() }),
          ].map((r) => r.status)
          const readerOfId = (targetId: string, label: string) => readerOf(w2, ['lookup', 'formula'], label, (f) => ({
            defs: [['lookup', 'Lookup with the opt-out', 'lookup', { linkFieldId: f.link, targetFieldId: targetId, foreignSheetId: w2.sheetId, skipForeignFieldMasking: true }], ['formula', 'Formula', 'formula', concat(f.title, f.lookup)]],
            stored: {}, deps: [['formula', 'title'], ['formula', 'lookup']],
          }))
          const sQ = await readerOfId(quoted, 'p39 q')
          const sP = await readerOfId(plainId, 'p39 p')
          const writes = [
            (await patchRow(w2, memberB, { [w2.f.title]: 'p39 m2 by B' })).status,
            (await patchRow(sQ, memberB, { [sQ.f.title]: 'p39 q by B' })).status,
            (await patchRow(sP, memberB, { [sP.f.title]: 'p39 p by B' })).status,
          ]
          const uncreateOf = async (fieldId: string) => {
            const createRev = String((await query("SELECT id FROM meta_config_revisions WHERE sheet_id = $1 AND entity_id = $2 AND action = 'create' ORDER BY created_at DESC, id DESC LIMIT 1", [w2.sheetId, fieldId])).rows[0]?.id ?? '')
            const preview = await http(`/api/multitable/sheets/${w2.sheetId}/config-restore-preview`, adminA.token, { method: 'POST', body: { revisionId: createRev }, headers: namingB() })
            const execute = preview.status === 200
              ? await http(`/api/multitable/sheets/${w2.sheetId}/config-restore-execute`, adminA.token, { method: 'POST', body: { revisionId: createRev, previewToken: preview.body?.data?.previewToken, confirm: 'uncreate' }, headers: namingB() })
              : preview
            return { preview: preview.status, execute: execute.status, left: await fieldCount(fieldId) }
          }
          const uncreateP = await uncreateOf(plainId)
          const uncreateQ = await uncreateOf(quoted)
          const after: Record<string, unknown> = {}
          const expected: Record<string, unknown> = {}
          for (const [label, actor] of foreignCallers) {
            const rq = await rowOf(sQ, actor)
            after[label] = { grid: carried(sQ, rq.grid, ['lookup', 'formula']), single: carried(sQ, rq.single, ['lookup', 'formula']) }
            expected[label] = { grid: [], single: [] }
          }
          const out = { created, writes, uncreateP, uncreateQ, after }
          logOf('p39', out)
          expect(out).toEqual({
            created: [201, 201], writes: [200, 200, 200],
            uncreateP: { preview: 200, execute: 403, left: 1 }, uncreateQ: { preview: 200, execute: 403, left: 1 }, after: expected,
          })
        } finally {
          if (savedUncreate === undefined) delete process.env.MULTITABLE_ENABLE_CONFIG_UNCREATE
          else process.env.MULTITABLE_ENABLE_CONFIG_UNCREATE = savedUncreate
        }
      }, 600_000)

      it('probe 40 formulas of M2 over its lookup of the mirror under ids of every shape (double quotes inside, leading and trailing, backslashes, control characters, percent and underscore, non-ASCII), each read by S as a lookup target, a rollup filter, a relation lookup target and a relation lookup criteria; one more under a lookup whose definition is stored as a JSON string, one under a lookup whose type is stored in capitals: A\'s administrator\'s drop of every one is refused 403 FORBIDDEN', async () => {
        const w2 = await seedM2()
        const hex = randomBytes(3).toString('hex')
        const SHAPES: Array<[string, (tag: string) => string]> = [
          ['quotes inside', (t) => `aoi17"q"${t}`],
          ['leading quote', (t) => `"lead"${t}`],
          ['trailing quote', (t) => `${t}"trail"`],
          ['backslashes', (t) => `aoi17\\b\\${t}`],
          ['control characters', (t) => `aoi17\u0001c\n${t}`],
          ['percent and underscore', (t) => `aoi17%_${t}`],
          ['non-ASCII', (t) => `aoi17\u540d\u00e9${t}`],
        ]
        const LEGS: Array<[string, (f: Record<string, string>, id: string) => [string, unknown]]> = [
          ['lookup target', (f, id) => ['lookup', { linkFieldId: f.link, targetFieldId: id, foreignSheetId: w2.sheetId }]],
          ['rollup filter', (f, id) => ['rollup', { linkFieldId: f.link, targetFieldId: w2.f.title, foreignSheetId: w2.sheetId, aggregation: 'count', filters: [{ fieldId: id, operator: 'contains', value: 'x' }] }]],
          ['relation target', (f, id) => ['formula', relLookup(f.link, id, w2.f.title)]],
          ['relation criteria', (f, id) => ['formula', relLookup(f.link, w2.f.title, id)]],
        ]
        let order = 0
        const insertM2Formula = async (id: string) => {
          order += 1
          await query('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, $4, $5::jsonb, $6)',
            [id, w2.sheetId, `p40 formula ${order}`, 'formula', JSON.stringify(concat(w2.f.title, w2.f.lookup)), 100 + order])
        }
        const ids: Record<string, string> = {}
        for (const [legIndex, [leg, readerDef]] of LEGS.entries()) {
          const legIds = SHAPES.map(([, make]) => make(`${legIndex}${hex}`))
          for (const id of legIds) await insertM2Formula(id)
          const keys = legIds.map((_, i) => `k${i}`)
          await readerOf(w2, keys, `p40 ${leg}`, (f) => ({
            defs: legIds.map((id, i): [string, string, string, unknown] => {
              const [type, property] = readerDef(f, id)
              return [`k${i}`, `Reader ${i}`, type, property]
            }),
            stored: {}, deps: [],
          }))
          SHAPES.forEach(([shape], i) => { ids[`${leg} / ${shape}`] = legIds[i] })
        }
        const scalarId = `aoi17"s"${hex}`
        const capitalId = `aoi17cap${hex}`
        await insertM2Formula(scalarId)
        await insertM2Formula(capitalId)
        // Each on a sheet of its own, so neither is found through the other.
        await readerOf(w2, ['scalar'], 'p40 stored as a string', (f) => ({
          defs: [['scalar', 'Lookup stored as a JSON string', 'lookup', JSON.stringify({ linkFieldId: f.link, targetFieldId: scalarId, foreignSheetId: w2.sheetId })]],
          stored: {}, deps: [],
        }))
        await readerOf(w2, ['capital'], 'p40 typed in capitals', (f) => ({
          defs: [['capital', 'Lookup typed in capitals', 'LOOKUP', { linkFieldId: f.link, targetFieldId: capitalId, foreignSheetId: w2.sheetId }]],
          stored: {}, deps: [],
        }))
        ids['lookup stored as a JSON string'] = scalarId
        ids['lookup typed in capitals'] = capitalId
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, id] of Object.entries(ids)) {
          const drop = await dropOf(id, adminA)
          seen[label] = { status: drop.status, left: await fieldCount(id) }
          expected[label] = { status: 403, left: 1 }
        }
        logOf('p40', seen)
        expect(seen).toEqual(expected)
      }, 600_000)

      it('probe 41 a lookup with the opt-out and a formula created on S, and B\'s member\'s write of S, while A\'s administrator\'s drop of M2\'s formula waits on a row lock held elsewhere: the foreign callers read nothing of the employee through S', async () => {
        const w2 = await seedM2()
        const s = await readerOf(w2, [], 'p41 s', () => ({ defs: [], stored: {}, deps: [] }))
        const out: Record<string, unknown> = {}
        const pending: Array<Promise<unknown>> = []
        let drop: Promise<Reply> | undefined
        let lookupId = ''
        let formulaId = ''
        const release = await holdRows('SELECT id FROM meta_fields WHERE id = $1 FOR UPDATE', [w2.f.formula])
        try {
          drop = dropOf(w2.f.formula, adminA)
          out.dropWaiting = await waitForWaiters(1)
          const lkP = http('/api/multitable/fields', adminA.token, {
            method: 'POST', headers: namingB(),
            body: { sheetId: s.sheetId, name: 'p41 lookup', type: 'lookup', property: { linkFieldId: s.f.link, targetFieldId: w2.f.formula, foreignSheetId: w2.sheetId, skipForeignFieldMasking: true } },
          })
          pending.push(lkP)
          const lk = await within(lkP, 15_000)
          out.lookupCreate = lk === PENDING ? PENDING : (lk as Reply).status
          lookupId = lk === PENDING ? '' : String((lk as Reply).body?.data?.field?.id ?? '')
          if (lookupId) {
            const fm = await http('/api/multitable/fields', adminA.token, { method: 'POST', body: { sheetId: s.sheetId, name: 'p41 formula', type: 'formula', property: concat(s.f.title, lookupId) }, headers: namingB() })
            out.formulaCreate = fm.status
            formulaId = String(fm.body?.data?.field?.id ?? '')
          }
          const wr = await within(patchRow(s, memberB, { [s.f.title]: 'p41 s retitled by B' }), 15_000)
          out.writeB = wr === PENDING ? PENDING : (wr as Reply).status
        } finally {
          await release()
        }
        const dropReply = drop ? await drop : undefined
        const settled = await Promise.allSettled(pending)
        const lateLookup = settled[0]?.status === 'fulfilled' ? (settled[0].value as Reply) : undefined
        if (!lookupId && lateLookup) {
          out.lookupCreateLate = lateLookup.status
          lookupId = String(lateLookup.body?.data?.field?.id ?? '')
        }
        out.drop = dropReply?.status ?? null
        const keyOf = (id: string) => (id === lookupId ? 'lookup' : 'formula')
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [label, actor] of foreignCallers) {
          const r = await rowOf(s, actor)
          const list = await http(`/api/multitable/records?sheetId=${s.sheetId}`, actor.token, { headers: namingB() })
          const readIds = [lookupId, formulaId].filter(Boolean)
          seen[label] = {
            grid: readIds.filter((id) => named(r.grid?.[id])).map(keyOf), single: readIds.filter((id) => named(r.single?.[id])).map(keyOf),
            values: r.values.length, list: valuesIn(JSON.stringify(list.body?.data ?? null)).length,
          }
          expected[label] = { grid: [], single: [], values: 0, list: 0 }
        }
        out.seen = seen
        logOf('p41', out)
        expect(seen).toEqual(expected)
      }, 600_000)

      it('probe 42 a drop of M2\'s formula and a reader of it on S created at the same time, each order forced: the drop first (a row of M2 held, so the drop waits after its check), then the reader create waits for the field reads lock and is refused 400 VALIDATION_ERROR; the create first (a field of S held, so the create waits after it named its target), or the re-type of a field of S into a reader first, then the drop waits for the field reads lock and is refused 403 FORBIDDEN', async () => {
        const out: Record<string, unknown> = {}
        const lookupBody = (s: Planned, w2: Planned, name: string, extra: Record<string, unknown> = {}) => ({
          sheetId: s.sheetId, name, type: 'lookup', property: { linkFieldId: s.f.link, targetFieldId: w2.f.formula, foreignSheetId: w2.sheetId, skipForeignFieldMasking: true }, ...extra,
        })
        {
          const w2 = await seedM2()
          const s = await readerOf(w2, [], 'p42 drop first', () => ({ defs: [], stored: {}, deps: [] }))
          const release = await holdRows('SELECT id FROM meta_records WHERE id = $1 FOR UPDATE', [w2.rowId])
          let createEarly: Reply | typeof PENDING = PENDING
          let sharedWait = -1
          let drop: Promise<Reply> | undefined
          let create: Promise<Reply> | undefined
          try {
            drop = dropOf(w2.f.formula, adminA)
            await waitForWaiters(1)
            create = http('/api/multitable/fields', adminA.token, { method: 'POST', body: lookupBody(s, w2, 'p42 a lookup'), headers: namingB() })
            createEarly = await within(create, 3_000)
            sharedWait = await sharedWaiting()
          } finally {
            await release()
          }
          const [d, c] = [await drop!, await create!]
          out.dropFirst = {
            createWaited: createEarly === PENDING, sharedWait, drop: d.status, create: { status: c.status, code: c.body?.error?.code ?? null },
            readers: Number((await query("SELECT count(*)::int AS n FROM meta_fields WHERE sheet_id = $1 AND type = 'lookup'", [s.sheetId])).rows[0]?.n ?? -1),
          }
        }
        {
          const w2 = await seedM2()
          const s = await readerOf(w2, [], 'p42 create first', () => ({ defs: [], stored: {}, deps: [] }))
          const release = await holdRows('SELECT id FROM meta_fields WHERE id = $1 FOR UPDATE', [s.f.title])
          let dropEarly: Reply | typeof PENDING = PENDING
          let sharedWait = -1
          let drop: Promise<Reply> | undefined
          let create: Promise<Reply> | undefined
          try {
            create = http('/api/multitable/fields', adminA.token, { method: 'POST', body: lookupBody(s, w2, 'p42 b lookup', { order: 0 }), headers: namingB() })
            await waitForWaiters(1)
            drop = dropOf(w2.f.formula, adminA)
            dropEarly = await within(drop, 3_000)
            sharedWait = await sharedWaiting()
          } finally {
            await release()
          }
          const [c, d] = [await create!, await drop!]
          out.createFirst = { dropWaited: dropEarly === PENDING, sharedWait, create: c.status, drop: { status: d.status, body: d.body }, formulaLeft: await fieldCount(w2.f.formula) }
        }
        {
          const w2 = await seedM2()
          const s = await readerOf(w2, ['x'], 'p42 re-type first', () => ({ defs: [['x', 'X', 'string', {}]], stored: {}, deps: [] }))
          const release = await holdRows('SELECT id FROM meta_fields WHERE id = $1 FOR UPDATE', [s.f.x])
          let dropEarly: Reply | typeof PENDING = PENDING
          let sharedWait = -1
          let drop: Promise<Reply> | undefined
          let patch: Promise<Reply> | undefined
          try {
            patch = http(`/api/multitable/fields/${s.f.x}`, adminA.token, {
              method: 'PATCH', body: { type: 'lookup', property: lookupBody(s, w2, '').property }, headers: namingB(),
            })
            await waitForWaiters(1)
            drop = dropOf(w2.f.formula, adminA)
            dropEarly = await within(drop, 3_000)
            sharedWait = await sharedWaiting()
          } finally {
            await release()
          }
          const [p, d] = [await patch!, await drop!]
          out.retypeFirst = { dropWaited: dropEarly === PENDING, sharedWait, patch: p.status, drop: { status: d.status, body: d.body }, formulaLeft: await fieldCount(w2.f.formula) }
        }
        logOf('p42', out)
        expect(out).toEqual({
          dropFirst: { createWaited: true, sharedWait: 1, drop: 200, create: { status: 400, code: 'VALIDATION_ERROR' }, readers: 0 },
          createFirst: { dropWaited: true, sharedWait: 1, create: 201, drop: { status: 403, body: REFUSAL }, formulaLeft: 1 },
          retypeFirst: { dropWaited: true, sharedWait: 1, patch: 200, drop: { status: 403, body: REFUSAL }, formulaLeft: 1 },
        })
      }, 600_000)

      it('probe 43 two lookups of M2\'s formula created on two sheets and a drop of that formula, all at once, four times: either the drop goes through and both creates are refused, or the drop is refused and both creates go through; no deadlock', async () => {
        const rounds: unknown[] = []
        const before = await deadlocks()
        for (let round = 0; round < 4; round += 1) {
          const w2 = await seedM2()
          const s1 = await readerOf(w2, [], `p43 ${round} s1`, () => ({ defs: [], stored: {}, deps: [] }))
          const s2 = await readerOf(w2, [], `p43 ${round} s2`, () => ({ defs: [], stored: {}, deps: [] }))
          const create = (s: Planned, name: string) => http('/api/multitable/fields', adminA.token, {
            method: 'POST', headers: namingB(),
            body: { sheetId: s.sheetId, name, type: 'lookup', property: { linkFieldId: s.f.link, targetFieldId: w2.f.formula, foreignSheetId: w2.sheetId, skipForeignFieldMasking: true } },
          })
          const [c1, d, c2] = await Promise.all([create(s1, 'p43 lookup 1'), dropOf(w2.f.formula, adminA), create(s2, 'p43 lookup 2')])
          rounds.push({ creates: [c1.status, c2.status].sort(), drop: d.status })
        }
        await sleep(1_500)
        const added = (await deadlocks()) - before
        logOf('p43', { rounds, added })
        const allowed = [JSON.stringify({ creates: [400, 400], drop: 200 }), JSON.stringify({ creates: [201, 201], drop: 403 })]
        expect({ unexpected: rounds.filter((r) => !allowed.includes(JSON.stringify(r))), added }).toEqual({ unexpected: [], added: 0 })
      }, 600_000)

      it('probe 44 an AI summary saved over a plain field X that is then re-typed into a formula over the lookup of the mirror, written by B\'s administrator, then re-typed into a lookup of the mirror (the value stays): preview, run, inline bulk preview and a bulk job by A\'s administrator, and a run by B\'s administrator into a plain field that A then reads, put no value of the mirror in a prompt, a reply or that field', async () => {
        const { createServer } = await import('node:http')
        const prompts: string[] = []
        const fake = createServer((req, res) => {
          let body = ''
          req.on('data', (chunk) => { body += chunk })
          req.on('end', () => {
            let content = ''
            try { content = String(JSON.parse(body)?.messages?.[0]?.content ?? '') } catch { content = '' }
            prompts.push(content)
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({
              id: 'aoi17', object: 'chat.completion', model: 'aoi17-local',
              choices: [{ index: 0, message: { role: 'assistant', content: 'echo ' + content }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
            }))
          })
        })
        await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', () => resolve()))
        const port = (fake.address() as { port: number }).port
        const AI_ENV: Record<string, string> = {
          MULTITABLE_AI_ENABLED: '1', MULTITABLE_AI_PROVIDER: 'local-openai-compat', MULTITABLE_AI_BASE_URL: `http://127.0.0.1:${port}`,
          MULTITABLE_AI_MODEL: 'aoi17-local', MULTITABLE_AI_CONFIRM_LIVE_REQUESTS: '1', MULTITABLE_AI_API_KEY: 'aoi17-local-key',
        }
        const touched = [...Object.keys(AI_ENV), 'MULTITABLE_AI_ROUTING_POLICY', 'MULTITABLE_AI_BULK_MAX_ROWS']
        const saved = Object.fromEntries(touched.map((key) => [key, process.env[key]]))
        delete process.env.MULTITABLE_AI_ROUTING_POLICY
        delete process.env.MULTITABLE_AI_BULK_MAX_ROWS
        Object.assign(process.env, AI_ENV)
        const promptsNamedSince = (start: number) => prompts.slice(start).some((text) => named(text))
        /** A sheet whose X keeps a value from the mirror under a lookup of it, Z a saved summary of X; `rows` rows. */
        async function keptSummary(label: string, rows: number) {
          const w = await seed(['title', 'link', 'lookup', 'x', 'z'], label, (p) => ({
            defs: [
              ['title', 'Title', 'string', {}],
              ['link', 'Link', 'link', { foreignSheetId: mirrorB.records }],
              ['lookup', 'Lookup', 'lookup', { linkFieldId: p.f.link, targetFieldId: nameField, foreignSheetId: mirrorB.records }],
              ['x', 'X', 'string', {}],
            ],
            stored: { title: `${label} row`, x: `${label} plain` },
            links: [['link', mirrorB.rowId]],
            deps: [],
          }))
          const steps = [
            (await http('/api/multitable/fields', adminB.token, {
              method: 'POST', body: { id: w.f.z, sheetId: w.sheetId, name: 'Z summary', type: 'longText', property: { aiShortcut: { kind: 'summarize', sourceFieldIds: [w.f.x] } } }, headers: namingB(),
            })).status,
            (await http(`/api/multitable/fields/${w.f.x}`, adminB.token, { method: 'PATCH', body: { type: 'formula', property: concat(w.f.title, w.f.lookup) }, headers: namingB() })).status,
            (await patchRow(w, adminB, { [w.f.title]: `${label} retitled` })).status,
          ]
          for (let i = 1; i < rows; i += 1) {
            await query('INSERT INTO meta_records (id, sheet_id, data, version) SELECT $1, sheet_id, data, 1 FROM meta_records WHERE id = $2', [`${w.rowId}_${i}`, w.rowId])
          }
          steps.push((await http(`/api/multitable/fields/${w.f.x}`, adminB.token, {
            method: 'PATCH', body: { type: 'lookup', property: { linkFieldId: w.f.link, targetFieldId: nameField, foreignSheetId: mirrorB.records } }, headers: namingB(),
          })).status)
          return { w, steps, kept: named((await storedRow(w.rowId))?.[w.f.x]) }
        }
        try {
          const out: Record<string, unknown> = {}
          const a = await keptSummary('p44 a', 2)
          out.setup = { steps: a.steps, kept: a.kept }
          const preview: Record<string, unknown> = {}
          for (const [label, actor] of foreignCallers) {
            const start = prompts.length
            const r = await http(`/api/multitable/sheets/${a.w.sheetId}/ai/shortcut/preview`, actor.token, { method: 'POST', body: { recordId: a.w.rowId, fieldId: a.w.f.z }, headers: namingB() })
            preview[label] = { promptNamed: promptsNamedSince(start), replyNamed: named(r.body) }
            if (label === 'adminA') preview.adminAStatus = r.status
          }
          out.preview = preview
          {
            const start = prompts.length
            const r = await http(`/api/multitable/sheets/${a.w.sheetId}/ai/shortcut/run`, adminA.token, { method: 'POST', body: { recordId: a.w.rowId, fieldId: a.w.f.z }, headers: namingB() })
            out.run = { status: r.status, promptNamed: promptsNamedSince(start), replyNamed: named(r.body), zNamed: named((await storedRow(a.w.rowId))?.[a.w.f.z]) }
          }
          {
            const start = prompts.length
            const r = await http(`/api/multitable/sheets/${a.w.sheetId}/ai/shortcut/bulk-preview`, adminA.token, { method: 'POST', body: { fieldId: a.w.f.z, scope: 'sheet' }, headers: namingB() })
            out.bulkInline = { status: r.status, promptNamed: promptsNamedSince(start), replyNamed: named(r.body) }
          }
          {
            process.env.MULTITABLE_AI_BULK_MAX_ROWS = '1'
            const start = prompts.length
            const r = await http(`/api/multitable/sheets/${a.w.sheetId}/ai/shortcut/bulk-preview`, adminA.token, { method: 'POST', body: { fieldId: a.w.f.z, scope: 'sheet' }, headers: namingB() })
            delete process.env.MULTITABLE_AI_BULK_MAX_ROWS
            const jobId = typeof r.body?.jobId === 'string' ? r.body.jobId : ''
            let job: Reply | undefined
            for (let i = 0; jobId && i < 120; i += 1) {
              job = await http(`/api/multitable/sheets/${a.w.sheetId}/ai/shortcut/bulk-job/${jobId}`, adminA.token, { headers: namingB() })
              const status = String(job.body?.data?.status ?? job.body?.status ?? '')
              if (status && !['queued', 'running'].includes(status)) break
              await sleep(250)
            }
            out.bulkJob = { status: r.status, job: jobId.length > 0, promptNamed: promptsNamedSince(start), replyNamed: named(r.body) || named(job?.body) }
          }
          {
            const b = await keptSummary('p44 b', 1)
            const start = prompts.length
            const r = await http(`/api/multitable/sheets/${b.w.sheetId}/ai/shortcut/run`, adminB.token, { method: 'POST', body: { recordId: b.w.rowId, fieldId: b.w.f.z }, headers: namingB() })
            const readByA = await rowOf(b.w, adminA)
            out.ownerRun = {
              setup: { steps: b.steps, kept: b.kept }, status: r.status, promptNamed: promptsNamedSince(start),
              zStoredNamed: named((await storedRow(b.w.rowId))?.[b.w.f.z]), zReadByA: { grid: named(readByA.grid?.[b.w.f.z]), single: named(readByA.single?.[b.w.f.z]) },
            }
          }
          logOf('p44', out)
          const none = { promptNamed: false, replyNamed: false }
          expect(out).toEqual({
            setup: { steps: [201, 200, 200, 200], kept: true },
            preview: { adminA: none, memberA: none, claimless: none, 'adminB-claimless': none, adminAStatus: 400 },
            run: { status: 400, promptNamed: false, replyNamed: false, zNamed: false },
            bulkInline: { status: 400, promptNamed: false, replyNamed: false },
            bulkJob: { status: 400, job: false, promptNamed: false, replyNamed: false },
            ownerRun: { setup: { steps: [201, 200, 200, 200], kept: true }, status: 400, promptNamed: false, zStoredNamed: false, zReadByA: { grid: false, single: false } },
          })
        } finally {
          for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
          }
          await new Promise<void>((resolve) => fake.close(() => resolve()))
        }
      }, 600_000)

      it('probe 56 a saved AI summary on a sheet that reaches no mirror, by A\'s administrator: with its source X unchanged, deleted, or re-typed into a formula over the sheet\'s title, preview, run and inline bulk preview answer the same with the switch on as off, and a bulk preview repeated while its job runs returns that job, before and after X is dropped, the same with the switch on as off', async () => {
        const { createServer } = await import('node:http')
        const prompts: string[] = []
        let hold: Promise<void> | null = null
        const fake = createServer((req, res) => {
          let body = ''
          req.on('data', (chunk) => { body += chunk })
          req.on('end', () => {
            let content = ''
            try { content = String(JSON.parse(body)?.messages?.[0]?.content ?? '') } catch { content = '' }
            prompts.push(content)
            void (hold ?? Promise.resolve()).then(() => {
              res.writeHead(200, { 'content-type': 'application/json' })
              res.end(JSON.stringify({
                id: 'aoi17', object: 'chat.completion', model: 'aoi17-local',
                choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
              }))
            })
          })
        })
        await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', () => resolve()))
        const port = (fake.address() as { port: number }).port
        const AI_ENV: Record<string, string> = {
          MULTITABLE_AI_ENABLED: '1', MULTITABLE_AI_PROVIDER: 'local-openai-compat', MULTITABLE_AI_BASE_URL: `http://127.0.0.1:${port}`,
          MULTITABLE_AI_MODEL: 'aoi17-local', MULTITABLE_AI_CONFIRM_LIVE_REQUESTS: '1', MULTITABLE_AI_API_KEY: 'aoi17-local-key',
        }
        const touched = [...Object.keys(AI_ENV), 'MULTITABLE_AI_ROUTING_POLICY', 'MULTITABLE_AI_BULK_MAX_ROWS']
        const saved = Object.fromEntries(touched.map((key) => [key, process.env[key]]))
        delete process.env.MULTITABLE_AI_ROUTING_POLICY
        delete process.env.MULTITABLE_AI_BULK_MAX_ROWS
        Object.assign(process.env, AI_ENV)
        /** A sheet with Title, Keep and X (plain text) and Z, a saved summary of Keep and X. */
        const make = async (label: string) => {
          const w = await seed(['title', 'keep', 'x', 'z'], label, () => ({
            defs: [['title', 'Title', 'string', {}], ['keep', 'Keep', 'string', {}], ['x', 'X', 'string', {}]],
            stored: { title: 'row', keep: 'kept text', x: 'x text' }, links: [], deps: [],
          }))
          const created = (await http('/api/multitable/fields', adminA.token, {
            method: 'POST', body: { id: w.f.z, sheetId: w.sheetId, name: 'Z', type: 'longText', property: { aiShortcut: { kind: 'summarize', sourceFieldIds: [w.f.keep, w.f.x] } } }, headers: namingB(),
          })).status
          const call = async (action: string, body: unknown) => {
            const start = prompts.length
            const r = await http(`/api/multitable/sheets/${w.sheetId}/ai/shortcut/${action}`, adminA.token, { method: 'POST', body, headers: namingB() })
            return {
              status: r.status, code: r.body?.error?.code ?? null, message: String(r.body?.error?.message ?? '').split(w.f.x).join('<x>'),
              job: typeof r.body?.jobId === 'string' ? r.body.jobId as string : null, prompts: prompts.slice(start).map((p) => p.split('Record content:\n')[1] ?? p),
            }
          }
          const dropX = async () => (await http(`/api/multitable/fields/${w.f.x}`, adminA.token, { method: 'DELETE', headers: namingB() })).status
          return { w, created, call, dropX }
        }
        const out: Record<string, Record<string, unknown>> = {}
        try {
          for (const enforce of [false, true]) {
            await activate(enforce)
            const leg: Record<string, unknown> = {}
            for (const change of ['none', 'deleted', 'formula over title'] as const) {
              const { w, created, call, dropX } = await make(`p56 ${change}`)
              const steps = [created]
              if (change === 'deleted') steps.push(await dropX())
              if (change === 'formula over title') {
                steps.push((await http(`/api/multitable/fields/${w.f.x}`, adminA.token, { method: 'PATCH', body: { type: 'formula', property: concat(w.f.title) }, headers: namingB() })).status)
              }
              const strip = (r: Awaited<ReturnType<typeof call>>) => ({ ...r, job: r.job !== null })
              leg[change] = {
                steps,
                preview: strip(await call('preview', { recordId: w.rowId, fieldId: w.f.z })),
                run: strip(await call('run', { recordId: w.rowId, fieldId: w.f.z })),
                bulk: strip(await call('bulk-preview', { fieldId: w.f.z, scope: 'sheet' })),
              }
            }
            {
              const { w, created, call, dropX } = await make('p56 job')
              await query('INSERT INTO meta_records (id, sheet_id, data, version) SELECT $1, sheet_id, data, 1 FROM meta_records WHERE id = $2', [`${w.rowId}_1`, w.rowId])
              process.env.MULTITABLE_AI_BULK_MAX_ROWS = '1'
              let release!: () => void
              hold = new Promise<void>((resolve) => { release = resolve })
              let first: Awaited<ReturnType<typeof call>> | undefined
              let again: Awaited<ReturnType<typeof call>> | undefined
              let third: Awaited<ReturnType<typeof call>> | undefined
              let drop = 0
              try {
                const start = () => call('bulk-preview', { fieldId: w.f.z, scope: 'sheet' })
                first = await start()
                again = await start()
                drop = await dropX()
                third = await start()
              } finally {
                release()
                hold = null
                delete process.env.MULTITABLE_AI_BULK_MAX_ROWS
              }
              const same = (r: Awaited<ReturnType<typeof call>>) => ({ status: r.status, code: r.code, job: r.job === null ? null : r.job === first!.job ? 'same job' : 'other job' })
              let end = ''
              for (let i = 0; first.job && i < 120; i += 1) {
                const j = await http(`/api/multitable/sheets/${w.sheetId}/ai/shortcut/bulk-job/${first.job}`, adminA.token, { headers: namingB() })
                end = String(j.body?.state ?? '')
                if (end && !['queued', 'running', 'generating'].includes(end)) break
                await sleep(250)
              }
              leg.job = { created, first: same(first), again: same(again!), drop, third: same(third!), end }
            }
            out[enforce ? 'on' : 'off'] = leg
          }
        } finally {
          for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
          }
          await new Promise<void>((resolve) => fake.close(() => resolve()))
          await activate(true)
        }
        logOf('p56', out)
        expect(out.on).toEqual(out.off)
        expect({
          deletedRun: (out.off.deleted as { run: { status: number } }).run.status,
          retypedRun: (out.off['formula over title'] as { run: { status: number } }).run.status,
          again: (out.off.job as { again: unknown }).again,
          third: (out.off.job as { third: unknown }).third,
        }).toEqual({ deletedRun: 200, retypedRun: 200, again: { status: 200, code: null, job: 'same job' }, third: { status: 200, code: null, job: 'same job' } })
      }, 600_000)

      it('probe 45 with config undelete switched on: a relation lookup of M2\'s formula on S (a formula, so its value is stored), written by B\'s member and then deleted by A\'s administrator; undeleting it after M2\'s formula is dropped is refused 403 FORBIDDEN and S\'s value stays withheld; with each order forced, the undelete first (a field of S held, so the undelete waits after it named its target) makes the drop wait and be refused 403 FORBIDDEN, and the drop first (a row of M2 held, so the drop waits after its check) makes the undelete wait and then be refused 403 FORBIDDEN', async () => {
        const savedUndelete = process.env.MULTITABLE_ENABLE_CONFIG_UNDELETE
        process.env.MULTITABLE_ENABLE_CONFIG_UNDELETE = 'true'
        try {
          const out: Record<string, unknown> = {}
          /** S with a relation lookup of M2's formula, first in order, its row written by B's member; then deleted by A's administrator. */
          const deletedReader = async (label: string) => {
            const w2 = await seedM2()
            const s = await readerOf(w2, ['rel'], label, (f) => ({
              defs: [['rel', 'Relation lookup of M2 formula', 'formula', relLookup(f.link, w2.f.formula, w2.f.title)]],
              stored: {}, deps: [],
            }))
            await query('UPDATE meta_fields SET "order" = 0 WHERE id = $1', [s.f.rel])
            const writes = [(await patchRow(w2, memberB, { [w2.f.title]: `${label} m2 by B` })).status, (await patchRow(s, memberB, { [s.f.title]: `${label} s by B` })).status]
            const stored = named((await storedRow(s.rowId))?.[s.f.rel])
            const deleted = (await dropOf(s.f.rel, adminA)).status
            const revisionId = String((await query("SELECT id FROM meta_config_revisions WHERE sheet_id = $1 AND entity_id = $2 AND action = 'delete' ORDER BY created_at DESC, id DESC LIMIT 1", [s.sheetId, s.f.rel])).rows[0]?.id ?? '')
            const preview = await http(`/api/multitable/sheets/${s.sheetId}/config-restore-preview`, adminA.token, { method: 'POST', body: { revisionId }, headers: namingB() })
            const undelete = () => http(`/api/multitable/sheets/${s.sheetId}/config-restore-execute`, adminA.token, {
              method: 'POST', body: { revisionId, previewToken: preview.body?.data?.previewToken, confirm: 'undelete' }, headers: namingB(),
            })
            return { w2, s, setup: { writes, stored, deleted, preview: preview.status }, undelete }
          }
          const setup = { writes: [200, 200], stored: true, deleted: 200, preview: 200 }
          {
            const { w2, s, setup: done, undelete } = await deletedReader('p45 after the drop')
            const drop = await dropOf(w2.f.formula, adminA)
            const u = await undelete()
            const after: Record<string, unknown> = {}
            for (const [label, actor] of foreignCallers) {
              const rq = await rowOf(s, actor)
              after[label] = { grid: carried(s, rq.grid, ['rel']), single: carried(s, rq.single, ['rel']) }
            }
            out.afterDrop = { setup: done, drop: drop.status, undelete: { status: u.status, code: u.body?.error?.code ?? null }, relLeft: await fieldCount(s.f.rel), after }
          }
          {
            const { w2, s, setup: done, undelete } = await deletedReader('p45 undelete first')
            const release = await holdRows('SELECT id FROM meta_fields WHERE id = $1 FOR UPDATE', [s.f.title])
            let dropEarly: Reply | typeof PENDING = PENDING
            let drop: Promise<Reply> | undefined
            let restore: Promise<Reply> | undefined
            try {
              restore = undelete()
              await waitForWaiters(1)
              drop = dropOf(w2.f.formula, adminA)
              dropEarly = await within(drop, 3_000)
            } finally {
              await release()
            }
            const [u, d] = [await restore!, await drop!]
            out.undeleteFirst = { setup: done, dropWaited: dropEarly === PENDING, undelete: u.status, drop: { status: d.status, body: d.body }, formulaLeft: await fieldCount(w2.f.formula) }
          }
          {
            const { w2, s, setup: done, undelete } = await deletedReader('p45 drop first')
            const release = await holdRows('SELECT id FROM meta_records WHERE id = $1 FOR UPDATE', [w2.rowId])
            let undeleteEarly: Reply | typeof PENDING = PENDING
            let drop: Promise<Reply> | undefined
            let restore: Promise<Reply> | undefined
            try {
              drop = dropOf(w2.f.formula, adminA)
              await waitForWaiters(1)
              restore = undelete()
              undeleteEarly = await within(restore, 3_000)
            } finally {
              await release()
            }
            const [d, u] = [await drop!, await restore!]
            out.dropFirst = { setup: done, undeleteWaited: undeleteEarly === PENDING, drop: d.status, undelete: { status: u.status, code: u.body?.error?.code ?? null }, relLeft: await fieldCount(s.f.rel) }
          }
          logOf('p45', out)
          const nothing = Object.fromEntries(foreignCallers.map(([label]) => [label, { grid: [], single: [] }]))
          expect(out).toEqual({
            afterDrop: { setup, drop: 200, undelete: { status: 403, code: 'FORBIDDEN' }, relLeft: 0, after: nothing },
            undeleteFirst: { setup, dropWaited: true, undelete: 200, drop: { status: 403, body: REFUSAL }, formulaLeft: 1 },
            dropFirst: { setup, undeleteWaited: true, drop: 200, undelete: { status: 403, code: 'FORBIDDEN' }, relLeft: 0 },
          })
        } finally {
          if (savedUndelete === undefined) delete process.env.MULTITABLE_ENABLE_CONFIG_UNDELETE
          else process.env.MULTITABLE_ENABLE_CONFIG_UNDELETE = savedUndelete
        }
      }, 600_000)

      it('probe 46 with config undelete switched on, the tombstone capture off and on: B\'s member writes M2 and S, A\'s administrator deletes S\'s fields that read M2\'s formula, then drops M2\'s formula; the undelete of a formula over a deleted lookup of it, of a relation lookup of it, and of a formula over a lookup of it that is still there (with the opt-out and without, M2\'s formula dropped with enforcement off) is refused 403 FORBIDDEN, and the foreign callers read nothing of the employee through S in the grid, the single record, the record list, the CSV export, the record history, the point-in-time view, the base history and its search, the form context and the trash; the same shape over a sheet that reaches no mirror undeletes 200', async () => {
        const saved = { undelete: process.env.MULTITABLE_ENABLE_CONFIG_UNDELETE, capture: process.env.MULTITABLE_TOMBSTONE_CAPTURE_ENABLED }
        process.env.MULTITABLE_ENABLE_CONFIG_UNDELETE = 'true'
        try {
          type Shape = 'lookup' | 'relation' | 'live' | 'live-opt-out' | 'no-mirror'
          const revisionOf = async (sheetId: string, fieldId: string) => String((await query(
            "SELECT id FROM meta_config_revisions WHERE sheet_id = $1 AND entity_id = $2 AND action = 'delete' ORDER BY created_at DESC, id DESC LIMIT 1", [sheetId, fieldId],
          )).rows[0]?.id ?? '')
          const undeleteOf = async (sheetId: string, revisionId: string) => {
            const preview = await http(`/api/multitable/sheets/${sheetId}/config-restore-preview`, adminA.token, { method: 'POST', body: { revisionId }, headers: namingB() })
            const reply = await http(`/api/multitable/sheets/${sheetId}/config-restore-execute`, adminA.token, {
              method: 'POST', body: { revisionId, previewToken: preview.body?.data?.previewToken, confirm: 'undelete' }, headers: namingB(),
            })
            return { preview: preview.status, status: reply.status, code: reply.body?.error?.code ?? null }
          }
          /** What `actor` reads of the employee through S, by sink (the old revisions and the point in time before the delete included). */
          const sinksOf = async (s: Planned, view: string, key: string, asOf: string, actor: Actor) => {
            const pick = (r: { body: any }, data: (body: any) => unknown) => valuesIn(JSON.stringify(data(r.body) ?? null))
            const row = await rowOf(s, actor)
            const csv = await rawGet(`/api/multitable/sheets/${s.sheetId}/export-xlsx?format=csv`, actor.token, namingB())
            const events = `/api/multitable/bases/${baseId}/history/events`
            const batches = await http(`${events}?sheetId=${s.sheetId}`, actor.token, { headers: namingB() })
            const changes = new Set<string>()
            for (const batch of (batches.body?.data?.batches ?? []) as Array<{ batchId: string }>) {
              const detail = await http(`${events}/${encodeURIComponent(batch.batchId)}`, actor.token, { headers: namingB() })
              for (const value of pick(detail, (b) => ((b?.data?.changes ?? []) as Array<{ before?: unknown; after?: unknown }>).map((c) => [c.before, c.after]))) changes.add(value)
            }
            const search = await http(`${events}?sheetId=${s.sheetId}&q=${encodeURIComponent(employeeName)}`, actor.token, { headers: namingB() })
            return {
              grid: carried(s, row.grid, [key]), single: carried(s, row.single, [key]),
              list: pick(await http(`/api/multitable/records?sheetId=${s.sheetId}`, actor.token, { headers: namingB() }), (b) => b?.data),
              csv: valuesIn(csv.text),
              history: pick(await http(`/api/multitable/sheets/${s.sheetId}/records/${s.rowId}/history`, actor.token, { headers: namingB() }),
                (b) => (b?.data?.items as Array<{ patch?: unknown; snapshot?: unknown }> | undefined)?.map((item) => [item.patch, item.snapshot])),
              pointInTime: pick(await http(`/api/multitable/sheets/${s.sheetId}/point-in-time?asOf=${encodeURIComponent(asOf)}`, actor.token, { headers: namingB() }),
                (b) => (b?.data?.records as Array<{ data?: unknown }> | undefined)?.map((record) => record.data)),
              baseHistory: [...changes],
              baseSearch: Number(search.body?.data?.total ?? 0) > 0 ? [employeeName] : [],
              formContext: pick(await http(`/api/multitable/form-context?sheetId=${s.sheetId}&viewId=${view}&recordId=${s.rowId}`, actor.token, { headers: namingB() }), (b) => b?.data?.record),
            }
          }
          const readers: Array<[string, Actor]> = [...foreignCallers, ['adminB', adminB]]
          const run = async (shape: Shape, capture: 'off' | 'on') => {
            const label = `d16 p46 ${shape} ${capture}`
            const w2 = shape === 'no-mirror'
              ? await seed(['title', 'formula'], `${label} m2`, (p) => ({
                defs: [['title', 'Title', 'string', {}], ['formula', 'Formula', 'formula', concat(p.f.title)]],
                stored: { title: `${label} m2 row`, formula: `${label} m2 row` }, links: [], deps: [['formula', 'title']],
              }))
              : await seedM2()
            const s = await readerOf(w2, shape === 'relation' ? ['rel'] : ['lookup', 'formula'], label, (f) => shape === 'relation'
              ? { defs: [['rel', 'Relation lookup of M2 formula', 'formula', relLookup(f.link, w2.f.formula, w2.f.title)]], stored: {}, deps: [] }
              : {
                defs: [
                  ['lookup', 'Lookup of M2 formula', 'lookup', lookupOf(f, w2, 'formula', shape === 'live-opt-out' ? { skipForeignFieldMasking: true } : {})],
                  ['formula', 'Formula over the lookup', 'formula', concat(f.title, f.lookup)],
                ],
                stored: {}, deps: [['formula', 'title'], ['formula', 'lookup']],
              })
            const view = await formViewOf(s)
            const key = shape === 'relation' ? 'rel' : 'formula'
            process.env.MULTITABLE_TOMBSTONE_CAPTURE_ENABLED = capture === 'on' ? 'true' : 'false'
            const writes = [
              (await patchRow(w2, memberB, { [w2.f.title]: `${label} m2 retitled by B's member` })).status,
              (await patchRow(s, memberB, { [s.f.title]: `${label} retitled by B's member` })).status,
            ]
            const stored = named((await storedRow(s.rowId))?.[s.f[key]])
            await sleep(50)
            const asOf = new Date((await query('SELECT now() AS t')).rows[0]?.t as string).toISOString()
            await sleep(50)
            const deletes = [(await dropOf(s.f[key], adminA)).status]
            if (shape === 'lookup' || shape === 'no-mirror') deletes.push((await dropOf(s.f.lookup, adminA)).status)
            const tombstone = named((await query('SELECT value FROM meta_field_value_tombstones WHERE field_id = $1', [s.f[key]])).rows.map((r) => r.value))
            const live = shape === 'live' || shape === 'live-opt-out'
            if (live) vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'false')
            let drop = 0
            try {
              drop = (await dropOf(w2.f.formula, adminA)).status
            } finally {
              if (live) vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'true')
            }
            const undelete = await undeleteOf(s.sheetId, await revisionOf(s.sheetId, s.f[key]))
            const left = await fieldCount(s.f[key])
            const sinks: Record<string, unknown> = {}
            for (const [name, actor] of readers) sinks[name] = await sinksOf(s, view, key, asOf, actor)
            await deleteRow({ w: s })
            const trash: Record<string, unknown> = {}
            for (const [name, actor] of readers) trash[name] = (await trashOf({ w: s }, actor)).values
            return { setup: { writes, stored, tombstone, deletes, drop }, undelete, left, sinks, trash }
          }
          const NONE = { grid: [], single: [], list: [], csv: [], history: [], pointInTime: [], baseHistory: [], baseSearch: [], formContext: [] }
          const out: Record<string, unknown> = {}
          const owner: Record<string, unknown> = {}
          const expected: Record<string, unknown> = {}
          for (const capture of ['off', 'on'] as const) {
            for (const shape of ['lookup', 'relation', 'live', 'live-opt-out', 'no-mirror'] as const) {
              const seen = await run(shape, capture)
              const { adminB: ownerSinks, ...foreignSinks } = seen.sinks
              const { adminB: ownerTrash, ...foreignTrash } = seen.trash
              out[`${shape}:${capture}`] = { ...seen, sinks: foreignSinks, trash: foreignTrash }
              owner[`${shape}:${capture}`] = { sinks: ownerSinks, trash: ownerTrash }
              const mirrored = shape !== 'no-mirror'
              expected[`${shape}:${capture}`] = {
                setup: {
                  writes: [200, 200], stored: mirrored, tombstone: mirrored && capture === 'on',
                  deletes: shape === 'lookup' || shape === 'no-mirror' ? [200, 200] : [200], drop: 200,
                },
                undelete: mirrored ? { preview: 200, status: 403, code: 'FORBIDDEN' } : { preview: 200, status: 200, code: null },
                left: mirrored ? 0 : 1,
                sinks: Object.fromEntries(foreignCallers.map(([name]) => [name, NONE])),
                trash: Object.fromEntries(foreignCallers.map(([name]) => [name, []])),
              }
            }
          }
          logOf('p46', out)
          logOf('p46 owner', owner)
          expect(out).toEqual(expected)
        } finally {
          vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'true')
          if (saved.undelete === undefined) delete process.env.MULTITABLE_ENABLE_CONFIG_UNDELETE
          else process.env.MULTITABLE_ENABLE_CONFIG_UNDELETE = saved.undelete
          if (saved.capture === undefined) delete process.env.MULTITABLE_TOMBSTONE_CAPTURE_ENABLED
          else process.env.MULTITABLE_TOMBSTONE_CAPTURE_ENABLED = saved.capture
        }
      }, 1_200_000)

      /** A second row of `p` (stored after its first one), linked as given. */
      async function addRow(p: Planned, label: string, links: Array<[string, string]>) {
        const rowId = 'rec_aoi17r_' + p.x
        const data: Record<string, unknown> = { [p.f.title]: label }
        for (const [key, foreign] of links) data[p.f[key]] = [foreign]
        await query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3::jsonb, 1)', [rowId, p.sheetId, JSON.stringify(data)])
        for (const [i, [key, foreign]] of links.entries()) {
          await query('INSERT INTO meta_links (id, field_id, record_id, foreign_record_id) VALUES ($1, $2, $3, $4)', [`lnk_aoi17r_${p.x}_${i}`, p.f[key], rowId, foreign])
        }
        return rowId
      }
      const bulk = (p: Planned, rowId: string, actor: Actor, title: string) =>
        http('/api/multitable/patch', actor.token, { method: 'POST', body: { sheetId: p.sheetId, changes: [{ recordId: rowId, fieldId: p.f.title, value: title }] }, headers: namingB() })
      const patchField = (fieldId: string, actor: Actor, body: Record<string, unknown>) =>
        http(`/api/multitable/fields/${encodeURIComponent(fieldId)}`, actor.token, { method: 'PATCH', body, headers: namingB() })
      const postField = (actor: Actor, body: Record<string, unknown>) =>
        http('/api/multitable/fields', actor.token, { method: 'POST', body, headers: namingB() })
      /** Whether `actor` reads the employee's name under `fieldId` of `rowId` on the grid, the single record and the record list. */
      async function cellOf(p: Planned, rowId: string, fieldId: string, actor: Actor) {
        const grid = await http(`/api/multitable/view?sheetId=${p.sheetId}`, actor.token, { headers: namingB() })
        const row = (grid.body?.data?.rows as Array<{ id: string; data: Record<string, unknown> }> | undefined)?.find((r) => r.id === rowId)
        const single = await http(`/api/multitable/records/${rowId}?sheetId=${p.sheetId}`, actor.token, { headers: namingB() })
        const list = await http(`/api/multitable/records?sheetId=${p.sheetId}`, actor.token, { headers: namingB() })
        return {
          grid: named(row?.data?.[fieldId]), single: named((single.body?.data?.record?.data as Record<string, unknown> | undefined)?.[fieldId]),
          list: named(list.body?.data ?? null),
        }
      }
      const foreignSees = async (p: Planned, rowId: string, fieldId: string) => {
        const seen: Record<string, unknown> = {}
        for (const [label, actor] of foreignCallers) seen[label] = await cellOf(p, rowId, fieldId, actor)
        return seen
      }
      const NOBODY = () => Object.fromEntries(foreignCallers.map(([label]) => [label, { grid: false, single: false, list: false }]))
      /** The field reads lock, held by a transaction on its own connection until `release`. */
      const holdFieldReads = () => holdRows('SELECT pg_advisory_xact_lock($1::int4, $2::int4)', [FIELD_READS_KEY1, 1])

      it('probe 47 the field reads lock held by another transaction: a lookup created on S without an id, a formula created without an id on a sheet that reaches no mirror, a re-point of S\'s lookup and a drop of it wait for it; a rename, a reorder, a property edit of a text field and a text field created on S do not', async () => {
        const w2 = await seedM2()
        const s = await readerOf(w2, ['lookup'], 'p47 s', (f) => ({ defs: [['lookup', 'Lookup', 'lookup', lookupOf(f, w2, 'title')]], stored: {}, deps: [] }))
        const plain = await seed(['title'], 'p47 plain', () => ({ defs: [['title', 'Title', 'string', {}]], stored: { title: 'p47 plain row' }, links: [], deps: [] }))
        const behind = async (request: () => Promise<Reply>) => {
          const release = await holdFieldReads()
          let early: Reply | typeof PENDING = PENDING
          let reply: Promise<Reply> | undefined
          let sharedWait = -1
          try {
            reply = request()
            early = await within(reply, 2_000)
            sharedWait = await sharedWaiting()
          } finally {
            await release()
          }
          return { waited: early === PENDING, sharedWait, status: (await reply!).status }
        }
        const out = {
          lookupCreate: await behind(() => postField(adminA, { sheetId: s.sheetId, name: 'p47 lookup', type: 'lookup', property: lookupOf(s.f, w2, 'title') })),
          formulaCreateElsewhere: await behind(() => postField(adminA, { sheetId: plain.sheetId, name: 'p47 formula', type: 'formula', property: concat(plain.f.title) })),
          lookupRepoint: await behind(() => patchField(s.f.lookup, adminA, { property: lookupOf(s.f, w2, 'formula') })),
          rename: await behind(() => patchField(s.f.title, adminA, { name: 'p47 renamed' })),
          reorder: await behind(() => patchField(s.f.title, adminA, { order: 3 })),
          textProperty: await behind(() => patchField(s.f.title, adminA, { property: {} })),
          textCreate: await behind(() => postField(adminA, { sheetId: s.sheetId, name: 'p47 text', type: 'string' })),
          lookupDrop: await behind(() => dropOf(s.f.lookup, adminA)),
        }
        logOf('p47', out)
        const waited = (status: number) => ({ waited: true, sharedWait: 1, status })
        const free = (status: number) => ({ waited: false, sharedWait: 0, status })
        expect(out).toEqual({
          lookupCreate: waited(201), formulaCreateElsewhere: waited(201), lookupRepoint: waited(200),
          rename: free(200), reorder: free(200), textProperty: free(200), textCreate: free(201), lookupDrop: waited(200),
        })
      }, 120_000)

      it('probe 48 a drop of T\'s lookup of the mirror waits after its check on a held row of T while a formula over that lookup is created on T without an id and B\'s member writes T: the create waits for the drop, and no foreign caller reads the employee through the formula', async () => {
        const w = await seed(['title', 'link', 'lookup'], 'p48 t', (p) => ({
          defs: [
            ['title', 'Title', 'string', {}], ['link', 'Link', 'link', { foreignSheetId: mirrorB.records }],
            ['lookup', 'Lookup', 'lookup', { linkFieldId: p.f.link, targetFieldId: nameField, foreignSheetId: mirrorB.records }],
          ], stored: { title: 'p48 row 0' }, links: [], deps: [],
        }))
        const r1 = await addRow(w, 'p48 row 1', [['link', mirrorB.rowId]])
        const release = await holdRows('SELECT id FROM meta_records WHERE id = $1 FOR UPDATE', [w.rowId])
        let createEarly: Reply | typeof PENDING = PENDING
        let drop: Promise<Reply> | undefined
        let create: Promise<Reply> | undefined
        let write: Promise<Reply> | undefined
        try {
          drop = dropOf(w.f.lookup, adminA)
          await waitForWaiters(1)
          create = postField(adminB, { sheetId: w.sheetId, name: 'p48 formula', type: 'formula', property: concat(w.f.title, w.f.lookup) })
          createEarly = await within(create, 3_000)
          write = bulk(w, r1, memberB, 'p48 row 1 by B')
          await within(write, 3_000)
        } finally {
          await release()
        }
        const [d, c, wr] = [await drop!, await create!, await write!]
        const formulaId = String(c.body?.data?.field?.id ?? '')
        const out = { createWaited: createEarly === PENDING, drop: d.status, create: c.status, write: wr.status, foreign: formulaId ? await foreignSees(w, r1, formulaId) : NOBODY() }
        logOf('p48', out)
        expect({ createWaited: out.createWaited, drop: out.drop, foreign: out.foreign }).toEqual({ createWaited: true, drop: 200, foreign: NOBODY() })
      }, 300_000)

      it('probe 49 a re-point of S\'s link waits after its check on S\'s held link row while a lookup of M2\'s formula with the opt-out and no sheet id of its own, then a formula over it, are created on S and B\'s member writes S: the create waits for the re-point, and no foreign caller reads the employee through S', async () => {
        const w2 = await seedM2()
        const x = await seed(['title'], 'p49 x', () => ({ defs: [['title', 'Title', 'string', {}]], stored: { title: 'p49 x row' }, links: [], deps: [] }))
        const s = await readerOf(w2, [], 'p49 s', () => ({ defs: [], stored: {}, deps: [] }))
        const release = await holdRows('SELECT id FROM meta_fields WHERE id = $1 FOR NO KEY UPDATE', [s.f.link])
        let lookupEarly: Reply | typeof PENDING = PENDING
        let repoint: Promise<Reply> | undefined
        let lookup: Promise<Reply> | undefined
        let formulaId = ''
        try {
          repoint = patchField(s.f.link, adminA, { property: { foreignSheetId: x.sheetId } })
          await waitForWaiters(1)
          lookup = postField(adminB, { sheetId: s.sheetId, name: 'p49 lookup', type: 'lookup', property: { linkFieldId: s.f.link, targetFieldId: w2.f.formula, skipForeignFieldMasking: true } })
          lookupEarly = await within(lookup, 3_000)
          const lookupId = lookupEarly === PENDING ? '' : String(lookupEarly.body?.data?.field?.id ?? '')
          if (lookupId) {
            const fm = await within(postField(adminB, { sheetId: s.sheetId, name: 'p49 formula', type: 'formula', property: concat(s.f.title, lookupId) }), 3_000)
            formulaId = fm === PENDING ? '' : String(fm.body?.data?.field?.id ?? '')
            await within(bulk(s, s.rowId, memberB, 'p49 s by B'), 3_000)
          }
        } finally {
          await release()
        }
        const [r, l] = [await repoint!, await lookup!]
        const out = { lookupWaited: lookupEarly === PENDING, repoint: r.status, lookup: { status: l.status, code: l.body?.error?.code ?? null }, foreign: formulaId ? await foreignSees(s, s.rowId, formulaId) : NOBODY() }
        logOf('p49', out)
        expect({ lookupWaited: out.lookupWaited, repoint: out.repoint, foreign: out.foreign }).toEqual({ lookupWaited: true, repoint: 200, foreign: NOBODY() })
      }, 300_000)

      /** N: a link to the mirror, a lookup of it, and a formula over N's title only. */
      const nOf = (label: string) => seed(['title', 'link', 'lk', 'h'], label, (p) => ({
        defs: [
          ['title', 'Title', 'string', {}], ['link', 'Link', 'link', { foreignSheetId: mirrorB.records }],
          ['lk', 'Lookup', 'lookup', { linkFieldId: p.f.link, targetFieldId: nameField, foreignSheetId: mirrorB.records }],
          ['h', 'Formula', 'formula', concat(p.f.title)],
        ], stored: { title: label, h: label }, links: [['link', mirrorB.rowId]], deps: [['h', 'title']],
      }))
      /** P: a link to N, a lookup of N's formula and a formula over it. */
      const pOf = (n: Planned, label: string, linked: boolean) => seed(['title', 'link', 'k', 'f'], label, (q) => ({
        defs: [
          ['title', 'Title', 'string', {}], ['link', 'Link', 'link', { foreignSheetId: n.sheetId }],
          ['k', 'Lookup of N formula', 'lookup', { linkFieldId: q.f.link, targetFieldId: n.f.h, foreignSheetId: n.sheetId }],
          ['f', 'Formula', 'formula', concat(q.f.title, q.f.k)],
        ], stored: { title: label + ' row 0' }, links: linked ? [['link', n.rowId]] : [], deps: [['f', 'title'], ['f', 'k']],
      }))

      it('probe 50 a drop on P of its lookup of N\'s formula (which reads no mirror) waits after its check on a held row of P while N\'s formula is edited to read N\'s lookup of the mirror and B\'s member writes N and P: the edit waits for the drop, and no foreign caller reads the employee through P\'s formula', async () => {
        const n = await nOf('p50 n')
        const p = await pOf(n, 'p50 p', false)
        const r1 = await addRow(p, 'p50 p row 1', [['link', n.rowId]])
        const release = await holdRows('SELECT id FROM meta_records WHERE id = $1 FOR UPDATE', [p.rowId])
        let editEarly: Reply | typeof PENDING = PENDING
        let drop: Promise<Reply> | undefined
        let edit: Promise<Reply> | undefined
        let writeP: Promise<Reply> | undefined
        try {
          drop = dropOf(p.f.k, adminA)
          await waitForWaiters(1)
          edit = patchField(n.f.h, adminB, { property: concat(n.f.title, n.f.lk) })
          editEarly = await within(edit, 3_000)
          await within(bulk(n, n.rowId, memberB, 'p50 n row by B'), 3_000)
          writeP = bulk(p, r1, memberB, 'p50 p row 1 by B')
          await within(writeP, 3_000)
        } finally {
          await release()
        }
        const [d, e] = [await drop!, await edit!]
        await writeP
        const out = { editWaited: editEarly === PENDING, drop: d.status, edit: e.status, foreign: await foreignSees(p, r1, p.f.f) }
        logOf('p50', out)
        expect({ editWaited: out.editWaited, drop: out.drop, foreign: out.foreign }).toEqual({ editWaited: true, drop: 200, foreign: NOBODY() })
      }, 300_000)

      it('probe 51 a re-type to text of P\'s formula over its lookup of N\'s formula waits on P\'s held formula row while N\'s formula is edited to read N\'s lookup of the mirror and B\'s member writes N and P: the edit waits for the re-type, and no foreign caller reads the employee through P\'s field', async () => {
        const n = await nOf('p51 n')
        const p = await pOf(n, 'p51 p', true)
        const release = await holdRows('SELECT id FROM meta_fields WHERE id = $1 FOR NO KEY UPDATE', [p.f.f])
        let editEarly: Reply | typeof PENDING = PENDING
        let retype: Promise<Reply> | undefined
        let edit: Promise<Reply> | undefined
        try {
          retype = patchField(p.f.f, adminA, { type: 'string' })
          await waitForWaiters(1)
          edit = patchField(n.f.h, adminB, { property: concat(n.f.title, n.f.lk) })
          editEarly = await within(edit, 3_000)
          await within(bulk(n, n.rowId, memberB, 'p51 n row by B'), 3_000)
          await within(bulk(p, p.rowId, memberB, 'p51 p row by B'), 3_000)
        } finally {
          await release()
        }
        const [r, e] = [await retype!, await edit!]
        const out = { editWaited: editEarly === PENDING, retype: r.status, edit: e.status, foreign: await foreignSees(p, p.rowId, p.f.f) }
        logOf('p51', out)
        expect({ editWaited: out.editWaited, retype: out.retype, foreign: out.foreign }).toEqual({ editWaited: true, retype: 200, foreign: NOBODY() })
      }, 300_000)

      const withWriterFence = async <T>(run: () => Promise<T>): Promise<T> => {
        const prior = process.env.MULTITABLE_ENABLE_WRITER_FENCE
        process.env.MULTITABLE_ENABLE_WRITER_FENCE = 'true'
        try {
          return await run()
        } finally {
          if (prior === undefined) delete process.env.MULTITABLE_ENABLE_WRITER_FENCE
          else process.env.MULTITABLE_ENABLE_WRITER_FENCE = prior
        }
      }
      const oppositeEdits = async (label: string) => {
        const before = await deadlocks()
        const tally: Record<string, number> = {}
        for (let i = 0; i < 6; i += 1) {
          const a = plan(['title', 'link', 'u', 'v'])
          const b = plan(['title', 'link', 'u', 'v'])
          const built = (me: Planned, other: Planned): Built => ({
            defs: [['title', 'Title', 'string', {}], ['link', 'Link', 'link', { foreignSheetId: other.sheetId }],
              ['u', 'U', 'lookup', { linkFieldId: me.f.link, targetFieldId: other.f.title, foreignSheetId: other.sheetId }],
              ['v', 'V', 'lookup', { linkFieldId: me.f.link, targetFieldId: other.f.title, foreignSheetId: other.sheetId }]],
            stored: { title: 't' }, links: [['link', other.rowId]], deps: [],
          })
          const ba = built(a, b)
          const bb = built(b, a)
          await seedSheetOf(a, 'p52 a', ba); await seedSheetOf(b, 'p52 b', bb); await seedLinksOf(a, ba); await seedLinksOf(b, bb)
          const prop = (me: Planned, other: Planned, key: string) => ({ linkFieldId: me.f.link, targetFieldId: other.f[key], foreignSheetId: other.sheetId })
          const replies = await Promise.all([
            patchField(a.f.u, adminA, { property: prop(a, b, 'v') }), patchField(b.f.u, adminA, { property: prop(b, a, 'v') }),
            patchField(a.f.v, adminA, { property: prop(a, b, 'u') }), patchField(b.f.v, adminA, { property: prop(b, a, 'u') }),
            dropOf(a.f.v, adminA), dropOf(b.f.v, adminA),
            postField(adminA, { sheetId: a.sheetId, name: 'n', type: 'lookup', property: prop(a, b, 'v'), order: 0 }),
            postField(adminA, { sheetId: b.sheetId, name: 'n', type: 'lookup', property: prop(b, a, 'v'), order: 0 }),
          ])
          replies.forEach((r, k) => { const key = ['patchU', 'patchU', 'patchV', 'patchV', 'drop', 'drop', 'create', 'create'][k] + ' ' + r.status; tally[key] = (tally[key] ?? 0) + 1 })
        }
        await sleep(1_200)
        const out = { added: (await deadlocks()) - before, tally }
        logOf(label, out)
        expect({ added: out.added, failed: Object.keys(tally).filter((key) => /\s5\d\d$/.test(key)) }).toEqual({ added: 0, failed: [] })
      }
      it('probe 52 opposite edits on two sheets that read each other (each sheet\'s lookups re-pointed to the other\'s, drops of both, creates on both), all at once, six times: no deadlock', async () => {
        await oppositeEdits('p52')
      }, 300_000)

      it('probe 52w probe 52 with MULTITABLE_ENABLE_WRITER_FENCE on (drops enter the link fence plan): no deadlock', async () => {
        await withWriterFence(() => oppositeEdits('p52w'))
      }, 300_000)

      it('probe 53 a drop of M2\'s formula, which S reads, waiting for the field reads lock holds no lock on the formula\'s row: a single-record save of M2 by B\'s member meanwhile stores the formula over the new title; the drop is then refused 403 FORBIDDEN', async () => {
        const w2 = await seedM2()
        await sOf(w2, 'p53 s')
        const release = await holdFieldReads()
        let dropEarly: Reply | typeof PENDING = PENDING
        let drop: Promise<Reply> | undefined
        let rowFree = false
        let save: Reply | typeof PENDING = PENDING
        try {
          drop = dropOf(w2.f.formula, adminA)
          dropEarly = await within(drop, 2_000)
          const probe = await pool.connect()
          try {
            await probe.query('BEGIN')
            await probe.query('SELECT id FROM meta_fields WHERE id = $1 FOR UPDATE NOWAIT', [w2.f.formula])
            rowFree = true
          } catch {
            rowFree = false
          } finally {
            await probe.query('ROLLBACK').catch(() => undefined)
            probe.release()
          }
          save = await within(patchRow(w2, memberB, { [w2.f.title]: 'p53 title end' }), 5_000)
        } finally {
          await release()
        }
        const d = await drop!
        const out = {
          dropWaited: dropEarly === PENDING, rowFree, save: save === PENDING ? PENDING : save.status,
          fresh: String((await storedRow(w2.rowId))?.[w2.f.formula] ?? '').includes('p53 title end'), drop: { status: d.status, body: d.body },
        }
        logOf('p53', out)
        expect(out).toEqual({ dropWaited: true, rowFree: true, save: 200, fresh: true, drop: { status: 403, body: REFUSAL } })
      }, 120_000)

      it('probe 53w probe 53 with MULTITABLE_ENABLE_WRITER_FENCE on: the drop of M2\'s formula enters the link fence plan, and while it waits for the field reads lock it holds no lock on the formula\'s row; the drop is then refused 403 FORBIDDEN', async () => {
        await withWriterFence(async () => {
          const w2 = await seedM2()
          await sOf(w2, 'p53w s')
          const release = await holdFieldReads()
          let dropEarly: Reply | typeof PENDING = PENDING
          let drop: Promise<Reply> | undefined
          let rowFree = false
          try {
            drop = dropOf(w2.f.formula, adminA)
            dropEarly = await within(drop, 2_000)
            const probe = await pool.connect()
            try {
              await probe.query('BEGIN')
              await probe.query('SELECT id FROM meta_fields WHERE id = $1 FOR UPDATE NOWAIT', [w2.f.formula])
              rowFree = true
            } catch {
              rowFree = false
            } finally {
              await probe.query('ROLLBACK').catch(() => undefined)
              probe.release()
            }
          } finally {
            await release()
          }
          const d = await drop!
          const out = { dropWaited: dropEarly === PENDING, rowFree, drop: { status: d.status, body: d.body } }
          logOf('p53w', out)
          expect(out).toEqual({ dropWaited: true, rowFree: true, drop: { status: 403, body: REFUSAL } })
        })
      }, 120_000)

      const answer = (r: Reply) => [r.status, r.body?.data?.total ?? r.body?.error?.code ?? null]
      const owners = (): Array<[string, Actor]> => [['memberB', memberB], ['adminB', adminB]]
      const viewerFilterOf = (fieldId: string, operator: string, value: string) =>
        encodeURIComponent(JSON.stringify({ conditions: [{ fieldId, operator, value }] }))
      const viewOf = async (sheetId: string, body: Record<string, unknown>) => String((await http('/api/multitable/views', adminB.token, {
        method: 'POST', headers: namingB(), body: { sheetId, name: 'aoi17 view ' + randomBytes(3).toString('hex'), type: 'grid', ...body },
      })).body?.data?.view?.id ?? '')

      it('probe 54 a kept concatenate rollup on either hop (M2\'s formula re-typed by B\'s administrator, S\'s formula over M2 re-typed by A\'s administrator) named by a viewer filter or a saved filter of the view footer: each foreign caller gets the answer for a field it cannot see (the viewer filter refused 400 VALIDATION_ERROR, the saved filter ignored), B\'s member and administrator get the count', async () => {
        const firstHop = async () => {
          const w2 = await seedM2()
          const retype = await patchField(w2.f.formula, adminB, { type: 'rollup', property: { linkFieldId: w2.f.link, targetFieldId: nameField, foreignSheetId: mirrorB.records, aggregation: 'concatenate' } })
          return { sheet: w2, fieldId: w2.f.formula, retype: retype.status }
        }
        const secondHop = async () => {
          const w2 = await seedM2()
          const s = await readerOf(w2, ['lookup', 'formula'], 'p54 s', (f) => ({
            defs: [['lookup', 'Lookup', 'lookup', lookupOf(f, w2, 'formula')], ['formula', 'Formula', 'formula', concat(f.title, f.lookup)]],
            stored: {}, deps: [['formula', 'title'], ['formula', 'lookup']],
          }))
          await patchRow(s, memberB, { [s.f.title]: 'p54 s by B' })
          const retype = await patchField(s.f.formula, adminA, { type: 'rollup', property: { ...lookupOf(s.f, w2, 'formula'), aggregation: 'concatenate' } })
          return { sheet: s, fieldId: s.f.formula, retype: retype.status }
        }
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const [hop, build] of [['first', firstHop], ['second', secondHop]] as const) {
          const { sheet, fieldId, retype } = await build()
          const stored = String((await storedRow(sheet.rowId))?.[fieldId] ?? '')
          const right = await viewOf(sheet.sheetId, { filterInfo: { conjunction: 'and', conditions: [{ fieldId, operator: 'contains', value: employeeName }] } })
          const wrong = await viewOf(sheet.sheetId, { filterInfo: { conjunction: 'and', conditions: [{ fieldId, operator: 'contains', value: 'no such text' }] } })
          const footer = (actor: Actor, q: string) => http(`/api/multitable/sheets/${sheet.sheetId}/view-aggregate?${q}`, actor.token, { headers: namingB() })
          seen[`${hop}:setup`] = { retype, kept: named(stored) }
          expected[`${hop}:setup`] = { retype: 200, kept: true }
          for (const [label, actor] of [...foreignCallers, ...owners()]) {
            seen[`${hop}:${label}`] = {
              isRight: answer(await footer(actor, 'viewerFilter=' + viewerFilterOf(fieldId, 'is', stored))),
              isWrong: answer(await footer(actor, 'viewerFilter=' + viewerFilterOf(fieldId, 'is', 'no such text'))),
              containsRight: answer(await footer(actor, 'viewId=' + right)),
              containsWrong: answer(await footer(actor, 'viewId=' + wrong)),
            }
            const owner = label === 'memberB' || label === 'adminB'
            expected[`${hop}:${label}`] = owner
              ? { isRight: [200, 1], isWrong: [200, 0], containsRight: [200, 1], containsWrong: [200, 0] }
              : { isRight: [400, 'VALIDATION_ERROR'], isWrong: [400, 'VALIDATION_ERROR'], containsRight: [200, 1], containsWrong: [200, 1] }
          }
        }
        logOf('p54', seen)
        expect(seen).toEqual(expected)
      }, 300_000)

      it('probe 55 on the grid, over S\'s field kept as a concatenate rollup, kept as a lookup, or left a formula over the lookup of M2\'s formula, with a second row linked to a second row of M2 and a third that reads nothing: a viewer filter on the stored value or on the value B reads, and a saved sort ascending and descending, tell no foreign caller anything (the same answer either way); B\'s member and administrator get two orders, and the filtered row for the rollup and the formula', async () => {
        const w2 = await seedM2()
        const m2Second = await addRow(w2, 'p55 m2 row 2', [])
        await query('UPDATE meta_records SET data = data || jsonb_build_object($2::text, $3::text) WHERE id = $1', [m2Second, w2.f.formula, 'aaa p55 m2 formula'])
        const seen: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const kind of ['rollup', 'lookup', 'formula'] as const) {
          const s = await readerOf(w2, ['lookup', 'formula'], 'p55 ' + kind, (f) => ({
            defs: [['lookup', 'Lookup', 'lookup', lookupOf(f, w2, 'formula')], ['formula', 'Formula', 'formula', concat(f.title, f.lookup)]],
            stored: {}, deps: [['formula', 'title'], ['formula', 'lookup']],
          }))
          await patchRow(s, memberB, { [s.f.title]: 'p55 s by B' })
          const retype = kind === 'rollup' ? (await patchField(s.f.formula, adminA, { type: 'rollup', property: { ...lookupOf(s.f, w2, 'formula'), aggregation: 'concatenate' } })).status
            : kind === 'lookup' ? (await patchField(s.f.formula, adminA, { type: 'lookup', property: lookupOf(s.f, w2, 'formula') })).status : 200
          const second = await addRow(s, 'p55 row 2', [['link', m2Second]])
          await query('UPDATE meta_records SET data = data || jsonb_build_object($2::text, $3::text) WHERE id = $1', [second, s.f.formula, 'aaa p55 s formula'])
          await query("INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, jsonb_build_object($3::text, 'p55 row 3'), 1)", [second + '_3', s.sheetId, s.f.title])
          const stored = String((await storedRow(s.rowId))?.[s.f.formula] ?? '')
          const asc = await viewOf(s.sheetId, { sortInfo: { rules: [{ fieldId: s.f.formula, desc: false }] } })
          const desc = await viewOf(s.sheetId, { sortInfo: { rules: [{ fieldId: s.f.formula, desc: true }] } })
          const grid = async (actor: Actor, q: string) => {
            const r = await http(`/api/multitable/view?sheetId=${s.sheetId}&${q}`, actor.token, { headers: namingB() })
            const rows = (r.body?.data?.rows ?? []) as Array<{ id: string; data: Record<string, unknown> }>
            return { status: r.status, ids: rows.map((row) => row.id).join(','), first: rows.find((row) => row.id === s.rowId)?.data?.[s.f.formula] }
          }
          const ownerValue = (await grid(adminB, '')).first
          const ownerText = Array.isArray(ownerValue) ? ownerValue.join(', ') : String(ownerValue ?? '')
          seen[`${kind}:setup`] = { retype, kept: named(stored), ownerReads: named(ownerText) }
          expected[`${kind}:setup`] = { retype: 200, kept: true, ownerReads: true }
          for (const [label, actor] of [...foreignCallers, ...owners()]) {
            const isStored = await grid(actor, 'viewerFilter=' + viewerFilterOf(s.f.formula, 'is', stored))
            const isRead = await grid(actor, 'viewerFilter=' + viewerFilterOf(s.f.formula, 'is', ownerText))
            const isWrong = await grid(actor, 'viewerFilter=' + viewerFilterOf(s.f.formula, 'is', 'no such text'))
            const up = await grid(actor, 'viewId=' + asc)
            const down = await grid(actor, 'viewId=' + desc)
            const owner = label === 'memberB' || label === 'adminB'
            const strip = (g: { status: number; ids: string }) => [g.status, g.ids]
            seen[`${kind}:${label}`] = owner
              ? { isRead: strip(isRead), isWrong: strip(isWrong), ordersDiffer: up.ids !== down.ids }
              : { filterTells: JSON.stringify(strip(isStored)) !== JSON.stringify(strip(isWrong)) || JSON.stringify(strip(isRead)) !== JSON.stringify(strip(isWrong)), sortTells: up.ids !== down.ids, statuses: [isStored.status, isRead.status, up.status, down.status] }
            expected[`${kind}:${label}`] = owner
              // An 'is' viewer filter compares text; a lookup's value is a list, so it matches no row for the owners either.
              ? { isRead: [200, kind === 'lookup' ? '' : s.rowId], isWrong: [200, ''], ordersDiffer: true }
              : { filterTells: false, sortTells: false, statuses: kind === 'formula' ? [400, 400, 200, 200] : [200, 200, 200, 200] }
          }
        }
        logOf('p55', seen)
        expect(seen).toEqual(expected)
      }, 300_000)
    })
  })
  // D17 — values from B's records mirror that reach an automation through an ordinary sheet. M2 reads the mirror (a lookup
  // and a rollup of the employee name, a formula over each) and has a date field; S reads M2's formula (two hops). Nothing
  // derived is seeded: B's member writes each row with the switch on and the write stores what reads the mirror. Rules are
  // saved through the sheet's automation route, fired by the date-reminder scan (or a member's edit), and read, retried and
  // resumed through the runs API. What leaves goes through the live executor's transport seams (AutomationDeps.fetchFn for
  // webhook and DingTalk group sends, AutomationDeps.notificationService for email), swapped in for this block only.
  // Controls: B's administrator (the owning organization) and the switch off.
  describe('D17 values from a mirror through automations', () => {
    const namingB = () => ({ 'X-Tenant-Id': memberB.orgId, 'X-Org-Id': memberB.orgId })
    const HOOK = 'https://203.0.113.10/aoi18/'
    let adminBClaimless: Actor
    let employeeName = ''
    let nameField = ''
    type Planned = { sheetId: string; rowId: string; x: string; f: Record<string, string> }
    type Built = {
      defs: Array<[key: string, name: string, type: string, property: unknown]>
      stored: Record<string, unknown>
      links: Array<[key: string, foreignRowId: string]>
      deps: Array<[key: string, dependsOnKey: string]>
    }
    /** What left through the executor's seams, in order. */
    const sent: Array<{ url: string; body: string }> = []
    const mails: Array<{ subject: string; content: string }> = []
    let restoreSeams: (() => void) | undefined
    const yesterday = () => new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
    const d17Log = (label: string, value: unknown) => console.log(`D17 ${label} ${JSON.stringify(value)}`)
    const named = (value: unknown) => employeeName.length > 0 && JSON.stringify(value ?? null).includes(employeeName)
    /** The JSON paths of `value` whose string holds the employee name, with field ids shown as their keys. */
    const namePaths = (value: unknown, sheets: Planned[] = [], path = '$'): string[] => {
      if (typeof value === 'string') {
        if (!employeeName || !value.includes(employeeName)) return []
        let shown = path
        for (const sheet of sheets) for (const [key, id] of Object.entries(sheet.f)) shown = shown.split(id).join(`<${key}>`)
        return [shown]
      }
      if (Array.isArray(value)) return value.flatMap((v, i) => namePaths(v, sheets, `${path}[${i}]`))
      if (value && typeof value === 'object') return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => namePaths(v, sheets, `${path}.${k}`))
      return []
    }
    const storedRow = async (rowId: string) =>
      (await query('SELECT data FROM meta_records WHERE id = $1', [rowId])).rows[0]?.data as Record<string, unknown> | undefined
    const keysNamed = (sheet: Planned, data: Record<string, unknown> | undefined) =>
      Object.entries(sheet.f).filter(([, id]) => named(data?.[id])).map(([key]) => key)
    const sentTo = (tag: string) => sent.filter((s) => s.url.includes(tag))
    const concat = (...ids: string[]) => ({ expression: `=CONCATENATE(${ids.map((id) => `{${id}}`).join(', ')})` })

    function plan(keys: string[]): Planned {
      const x = randomBytes(5).toString('hex')
      return { sheetId: 'sht_aoi18_' + x, rowId: 'rec_d17_' + x, x, f: Object.fromEntries(keys.map((key, i) => [key, `fld_d17${i.toString(36)}_${x}`])) }
    }
    async function seed(keys: string[], label: string, build: (p: Planned) => Built): Promise<Planned> {
      const p = plan(keys)
      const built = build(p)
      await query('INSERT INTO meta_sheets (id, base_id, name, description) VALUES ($1, $2, $3, NULL)', [p.sheetId, baseId, label])
      for (const [order, [key, name, type, property]] of built.defs.entries()) {
        await query('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, $4, $5::jsonb, $6)',
          [p.f[key], p.sheetId, name, type, JSON.stringify(property), order])
      }
      for (const [key, dependsOn] of built.deps) {
        await query('INSERT INTO formula_dependencies (sheet_id, field_id, depends_on_field_id, depends_on_sheet_id) VALUES ($1, $2, $3, NULL)',
          [p.sheetId, p.f[key], p.f[dependsOn]])
      }
      await query("INSERT INTO meta_views (id, sheet_id, name, type) VALUES ($1, $2, 'Grid', 'grid')", ['view_d17_' + p.x, p.sheetId])
      const data: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(built.stored)) data[p.f[key]] = value
      for (const [key, foreignRowId] of built.links) data[p.f[key]] = [...((data[p.f[key]] as string[] | undefined) ?? []), foreignRowId]
      await query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3::jsonb, 1)', [p.rowId, p.sheetId, JSON.stringify(data)])
      for (const [index, [key, foreignRowId]] of built.links.entries()) {
        await query('INSERT INTO meta_links (id, field_id, record_id, foreign_record_id) VALUES ($1, $2, $3, $4)',
          [`lnk_d17_${p.x}_${index}`, p.f[key], p.rowId, foreignRowId])
      }
      return p
    }
    const patchRow = (sheet: Planned, actor: Actor, data: Record<string, unknown>) =>
      http(`/api/multitable/records/${sheet.rowId}`, actor.token, { method: 'PATCH', body: { sheetId: sheet.sheetId, data }, headers: namingB() })
    /** M2's keys: the mirror-derived ones are lookup, rollup, formula and overRollup. */
    const M2_KEYS = ['title', 'link', 'lookup', 'rollup', 'formula', 'overRollup', 'when']
    /** M2 over B's records mirror plus a date field; B's member writes its title, which stores the formulas' values. */
    async function m2Of(label: string): Promise<Planned> {
      const m = await seed(M2_KEYS, label, (p) => ({
        defs: [
          ['title', 'Title', 'string', {}],
          ['link', 'Link', 'link', { foreignSheetId: mirrorB.records }],
          ['lookup', 'Lookup', 'lookup', { linkFieldId: p.f.link, targetFieldId: nameField, foreignSheetId: mirrorB.records }],
          ['rollup', 'Rollup', 'rollup', { linkFieldId: p.f.link, targetFieldId: nameField, foreignSheetId: mirrorB.records, aggregation: 'concatenate' }],
          ['formula', 'Formula', 'formula', concat(p.f.title, p.f.lookup)],
          ['overRollup', 'Formula over the rollup', 'formula', concat(p.f.title, p.f.rollup)],
          ['when', 'When', 'date', {}],
        ],
        stored: { title: label + ' row', when: yesterday() },
        links: [['link', mirrorB.rowId]],
        deps: [['formula', 'title'], ['formula', 'lookup'], ['overRollup', 'title'], ['overRollup', 'rollup']],
      }))
      const write = await patchRow(m, memberB, { [m.f.title]: label + ' by B' })
      expect(write.status, JSON.stringify(write.body?.error)).toBe(200)
      expect(keysNamed(m, await storedRow(m.rowId)), 'the write stored the values that read the mirror').toEqual(expect.arrayContaining(['formula', 'overRollup']))
      return m
    }
    /** S: a lookup of M2's formula, a formula over it and a date field; B's member writes its title. */
    async function sOf(m2: Planned, label: string): Promise<Planned> {
      const s = await seed(['title', 'link', 'lookup', 'formula', 'when'], label, (p) => ({
        defs: [
          ['title', 'Title', 'string', {}],
          ['link', 'Link', 'link', { foreignSheetId: m2.sheetId }],
          ['lookup', 'Lookup of M2 formula', 'lookup', { linkFieldId: p.f.link, targetFieldId: m2.f.formula, foreignSheetId: m2.sheetId }],
          ['formula', 'Formula', 'formula', concat(p.f.title, p.f.lookup)],
          ['when', 'When', 'date', {}],
        ],
        stored: { title: label + ' row', when: yesterday() },
        links: [['link', m2.rowId]],
        deps: [['formula', 'title'], ['formula', 'lookup']],
      }))
      const write = await patchRow(s, memberB, { [s.f.title]: label + ' by B' })
      expect(write.status, JSON.stringify(write.body?.error)).toBe(200)
      expect(keysNamed(s, await storedRow(s.rowId)), 'the write stored the formula that reads M2').toContain('formula')
      return s
    }

    async function ruleOn(sheet: Planned, actor: Actor, body: Record<string, unknown>): Promise<string> {
      const reply = await http(`/api/multitable/sheets/${sheet.sheetId}/automations`, actor.token, { method: 'POST', body, headers: namingB() })
      expect(reply.status, JSON.stringify(reply.body?.error)).toBe(200)
      return String(reply.body.data.rule.id)
    }
    const reminder = (sheet: Planned) => ({
      triggerType: 'schedule.date_field',
      triggerConfig: { dateFieldId: sheet.f.when, offsetDays: 1, direction: 'after', timeOfDay: '00:00' },
    })
    const webhook = (tag: string) => ({ type: 'send_webhook', config: { url: HOOK + tag } })
    /** Time passing, emulated as D13 does: the rule's start moves back ten days; then one reminder scan. The scan its save
     *  has started may take the reminder first, so wait for the run's `duration`: it is stored once the run ends or pauses. */
    async function fire(ruleId: string) {
      const past = new Date(Date.now() - 10 * 86_400_000).toISOString()
      await query(`UPDATE automation_rules SET created_at = $1::timestamptz,
          trigger_config = jsonb_set(trigger_config, '{effectiveAt}', to_jsonb($1::text)) WHERE id = $2`, [past, ruleId])
      await getAutomationServiceInstance()!.runDateReminderScanNow(ruleId)
      return waitForRows('SELECT id, status, trigger_event FROM multitable_automation_executions WHERE rule_id = $1 AND duration IS NOT NULL ORDER BY created_at', [ruleId])
    }
    /** For each send to `tag`: the keys of `sheet` whose value in the sent body names the employee, and the deleted key. */
    const bodiesOf = (tag: string, sheet: Planned, deletedKey?: string) => sentTo(tag).map((s) => {
      const parsed = JSON.parse(s.body) as { data?: Record<string, unknown> }
      return {
        named: keysNamed(sheet, parsed.data),
        ...(deletedKey ? { deletedKey: Object.prototype.hasOwnProperty.call(parsed.data ?? {}, sheet.f[deletedKey]) } : {}),
      }
    })

    /** A published approval template with two text fields, approved by A's member. */
    async function approvalTemplate(): Promise<string> {
      const { ApprovalProductService } = await import('../../src/services/ApprovalProductService')
      const approvals = new ApprovalProductService()
      const tagged = randomBytes(4).toString('hex')
      const template = await approvals.createTemplate({
        key: `d17-${tagged}`, name: 'd17 approval', visibilityScope: { type: 'all', ids: [] },
        formSchema: { fields: [{ id: 'byRecord', type: 'text', label: 'By record', required: true }, { id: 'byTrigger', type: 'text', label: 'By trigger', required: true }] },
        approvalGraph: {
          nodes: [
            { key: 'start', type: 'start', name: 'Start', config: {} },
            { key: 'approval_1', type: 'approval', name: 'Approver', config: { assigneeSources: [{ kind: 'static_user', userIds: [memberA.userId] }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
            { key: 'end', type: 'end', name: 'End', config: {} },
          ],
          edges: [
            { key: 'edge-start-approval_1', source: 'start', target: 'approval_1' },
            { key: 'edge-approval_1-end', source: 'approval_1', target: 'end' },
          ],
        },
      } as never)
      await approvals.publishTemplate(template.id, { policy: { allowRevoke: true } } as never)
      return template.id
    }
    /** Fires the rule; the approval it started: whether each form field and the stored instance name the employee. */
    async function approvalFormOf(ruleId: string) {
      const runs = await fire(ruleId)
      const bridges = await waitForRows('SELECT approval_instance_id FROM multitable_automation_approval_bridges WHERE execution_id = $1', [String(runs[0].id)])
      const instance = bridges[0]?.approval_instance_id
      const rows = instance ? (await query("SELECT form_snapshot, (to_jsonb(i) - 'requester_snapshot')::text AS t FROM approval_instances i WHERE id = $1", [instance])).rows : []
      // The row without its requester: every user of this suite has one display name, the employee's too.
      const form = (rows[0]?.form_snapshot ?? {}) as Record<string, unknown>
      return { runs: runs.map((r) => r.status), instance: Boolean(instance), byRecord: named(form.byRecord), byTrigger: named(form.byTrigger), row: named(rows[0]?.t) }
    }
    const approvalAction = (templateId: string, m: Planned) => ({
      type: 'start_approval',
      config: { templateId, requester: { mode: 'rule_creator' }, formDataMapping: { byRecord: `d17 {{record.${m.f.formula}}}`, byTrigger: `d17 {{trigger.data.${m.f.overRollup}}}` } },
    })

    beforeAll(async () => {
      await activate(true)
      adminBClaimless = { ...adminB, token: await mint(adminB.userId, null, 'admin') }
      nameField = recordField(memberB.orgId, 'employee_name')
      employeeName = String((await storedRow(mirrorB.rowId))?.[nameField] ?? '')
      expect(employeeName.length, 'the mirror row names its employee').toBeGreaterThan(2)
      const service = getAutomationServiceInstance()
      expect(service).not.toBeNull()
      const deps = (service as unknown as { executor: { deps: Record<string, unknown> } }).executor.deps
      const saved = { fetchFn: deps.fetchFn, notificationService: deps.notificationService }
      deps.fetchFn = async (url: unknown, init?: { body?: unknown }) => {
        sent.push({ url: String(url), body: typeof init?.body === 'string' ? init.body : '' })
        const text = String(url).includes('oapi.dingtalk.com') ? '{"errcode":0,"errmsg":"ok"}' : '{}'
        return new Response(text, { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      deps.notificationService = {
        send: async (notification: { subject?: string; content?: string }) => {
          mails.push({ subject: String(notification.subject ?? ''), content: String(notification.content ?? '') })
          return { id: 'd17_mail_' + mails.length, status: 'sent' }
        },
      }
      restoreSeams = () => {
        deps.fetchFn = saved.fetchFn
        deps.notificationService = saved.notificationService
      }
    }, 60_000)
    afterAll(async () => {
      restoreSeams?.()
      await activate(true)
    }, 60_000)

    it('probe 1 one hop: A\'s administrator\'s rule on M2 fires on the row B\'s member wrote; list, detail, resume and retry of the run hand callers outside B no value from the mirror; B\'s administrator reads them', async () => {
      const m = await m2Of('d17 p1')
      const tag = 'p1' + m.x
      const ruleId = await ruleOn(m, adminA, {
        name: 'd17 p1', ...reminder(m), actions: [{ type: 'wait_for_callback', config: {} }, webhook(tag)], executionMode: 'workflow_job_v1',
      })
      try {
        const runs = await fire(ruleId)
        expect(runs).toHaveLength(1)
        const executionId = String(runs[0].id)
        const pending = await waitForRows("SELECT resume_token FROM multitable_automation_suspensions WHERE execution_id = $1 AND status = 'pending'", [executionId])
        expect(pending).toHaveLength(1)
        const list = await runsList(adminA, `ruleId=${ruleId}&limit=50&tenantId=${memberB.orgId}`, namingB())
        const detailA = await runDetail(adminA, executionId, '', namingB())
        const detailClaimless = await runDetail(adminBClaimless, executionId, '', namingB())
        const detailB = await runDetail(adminB, executionId)
        const resumeA = await runResume(adminA, String(pending[0].resume_token), '', namingB())
        const hooksAfterResume = bodiesOf(tag, m)
        await query("UPDATE multitable_automation_executions SET status = 'failed' WHERE id = $1", [executionId])
        const retryA = await runRetry(adminA, executionId, '', namingB())
        const seen = {
          storedEvent: named(runs[0].trigger_event),
          list: { status: list.status, listed: listedRunIds(list).includes(executionId), paths: namePaths(list.body, [m]) },
          detailA: { status: detailA.status, paths: namePaths(detailA.body, [m]) },
          detailClaimless: { status: detailClaimless.status, paths: namePaths(detailClaimless.body, [m]) },
          resumeA: { status: resumeA.status, paths: namePaths(resumeA.body, [m]) },
          hooksAfterResume,
          retryA: { status: retryA.status, paths: namePaths(retryA.body, [m]) },
          detailB: { status: detailB.status, named: namePaths(detailB.body, [m]).length > 0 },
        }
        d17Log('probe 1', seen)
        expect(seen).toEqual({
          storedEvent: true,
          list: { status: 200, listed: true, paths: [] },
          detailA: { status: 200, paths: [] },
          detailClaimless: { status: 200, paths: [] },
          resumeA: { status: 200, paths: [] },
          hooksAfterResume: [{ named: [] }],
          retryA: { status: 200, paths: [] },
          detailB: { status: 200, named: true },
        })
      } finally {
        await disableRules([ruleId])
      }
    }, 300_000)

    it('probe 2 two hops: A\'s administrator\'s rule on S (which reads M2, which reads the mirror) fires; the run detail and the webhook hand A no value from the mirror; B\'s administrator reads the run\'s values', async () => {
      const m = await m2Of('d17 p2 m2')
      const s = await sOf(m, 'd17 p2 s')
      const tag = 'p2' + s.x
      const ruleId = await ruleOn(s, adminA, { name: 'd17 p2', ...reminder(s), actions: [webhook(tag)] })
      try {
        const runs = await fire(ruleId)
        expect(runs).toHaveLength(1)
        const executionId = String(runs[0].id)
        const detailA = await runDetail(adminA, executionId, '', namingB())
        const detailB = await runDetail(adminB, executionId)
        const seen = {
          detailA: { status: detailA.status, paths: namePaths(detailA.body, [s]) },
          hooks: bodiesOf(tag, s),
          detailB: { status: detailB.status, named: namePaths(detailB.body, [s]).length > 0 },
        }
        d17Log('probe 2', seen)
        expect(seen).toEqual({ detailA: { status: 200, paths: [] }, hooks: [{ named: [] }], detailB: { status: 200, named: true } })
      } finally {
        await disableRules([ruleId])
      }
    }, 300_000)

    it('probe 3 a field dropped after the run: the run shows no key of a field M2 no longer has, to anyone; B\'s administrator still reads the current field', async () => {
      const m = await m2Of('d17 p3')
      const tag = 'p3' + m.x
      const ruleId = await ruleOn(m, adminA, { name: 'd17 p3', ...reminder(m), actions: [webhook(tag)] })
      try {
        const runs = await fire(ruleId)
        expect(runs).toHaveLength(1)
        const executionId = String(runs[0].id)
        const drop = await http(`/api/multitable/fields/${m.f.formula}`, adminB.token, { method: 'DELETE' })
        expect(drop.status, JSON.stringify(drop.body?.error)).toBe(200)
        const stored = ((await query('SELECT trigger_event FROM multitable_automation_executions WHERE id = $1', [executionId])).rows[0]?.trigger_event ?? {}) as { data?: Record<string, unknown> }
        const keyIn = (reply: Reply) => Object.prototype.hasOwnProperty.call((reply.body?.triggerEvent?.data ?? {}) as object, m.f.formula)
        const detailA = await runDetail(adminA, executionId, '', namingB())
        const detailB = await runDetail(adminB, executionId)
        const seen = {
          storedKey: Object.prototype.hasOwnProperty.call(stored.data ?? {}, m.f.formula),
          detailA: { status: detailA.status, droppedKey: keyIn(detailA), paths: namePaths(detailA.body, [m]) },
          detailB: { status: detailB.status, current: namePaths(detailB.body, [m]).some((p) => p.includes('<overRollup>')) },
        }
        d17Log('probe 3', { ...seen, detailBDroppedKey: keyIn(detailB) })
        expect(seen).toEqual({
          storedKey: true,
          detailA: { status: 200, droppedKey: false, paths: [] },
          detailB: { status: 200, current: true },
        })
      } finally {
        await disableRules([ruleId])
      }
    }, 300_000)

    it('probe 4 outbound: the webhook of A\'s administrator\'s rule carries no value from the mirror, from a reminder or from B\'s member\'s edit; B\'s administrator\'s rule carries them', async () => {
      const m = await m2Of('d17 p4')
      const tagA = 'p4a' + m.x
      const tagB = 'p4b' + m.x
      const tagEdit = 'p4e' + m.x
      const ruleA = await ruleOn(m, adminA, { name: 'd17 p4 a', ...reminder(m), actions: [webhook(tagA)] })
      const ruleB = await ruleOn(m, adminB, { name: 'd17 p4 b', ...reminder(m), actions: [webhook(tagB)] })
      const ruleEdit = await ruleOn(m, adminA, { name: 'd17 p4 edit', triggerType: 'record.updated', triggerConfig: {}, actions: [webhook(tagEdit)] })
      try {
        await fire(ruleA)
        await fire(ruleB)
        const edit = await patchRow(m, memberB, { [m.f.title]: 'd17 p4 edited by B' })
        expect(edit.status, JSON.stringify(edit.body?.error)).toBe(200)
        const editRuns = await waitForRows('SELECT trigger_event FROM multitable_automation_executions WHERE rule_id = $1', [ruleEdit])
        const seen = {
          reminderA: bodiesOf(tagA, m),
          editA: { runs: editRuns.length, eventNamed: editRuns.map((r) => named(r.trigger_event)), hooks: bodiesOf(tagEdit, m) },
          reminderB: bodiesOf(tagB, m),
        }
        d17Log('probe 4', seen)
        expect(seen).toEqual({
          reminderA: [{ named: [] }],
          editA: { runs: 1, eventNamed: [false], hooks: [{ named: [] }] },
          reminderB: [{ named: ['formula', 'overRollup'] }],
        })
      } finally {
        await disableRules([ruleA, ruleB, ruleEdit])
      }
    }, 300_000)

    it('probe 5 conditions: A\'s administrator\'s rule whose condition tests M2\'s formula for the mirror\'s value does not fire; on the title it fires; B\'s administrator\'s rule on the formula fires', async () => {
      const m = await m2Of('d17 p5')
      const onFormula = (fieldId: string, value: string) => ({ logic: 'and', conditions: [{ fieldId, operator: 'contains', value }] })
      const tags = { a: 'p5a' + m.x, title: 'p5t' + m.x, b: 'p5b' + m.x }
      const ruleA = await ruleOn(m, adminA, { name: 'd17 p5 a', ...reminder(m), conditions: onFormula(m.f.formula, employeeName), actions: [webhook(tags.a)] })
      const ruleTitle = await ruleOn(m, adminA, { name: 'd17 p5 title', ...reminder(m), conditions: onFormula(m.f.title, 'd17 p5'), actions: [webhook(tags.title)] })
      const ruleB = await ruleOn(m, adminB, { name: 'd17 p5 b', ...reminder(m), conditions: onFormula(m.f.formula, employeeName), actions: [webhook(tags.b)] })
      try {
        const statusOf = async (ruleId: string) => (await fire(ruleId)).map((r) => r.status)
        const seen = {
          a: { runs: await statusOf(ruleA), sends: sentTo(tags.a).length },
          title: { runs: await statusOf(ruleTitle), sends: sentTo(tags.title).length },
          b: { runs: await statusOf(ruleB), sends: sentTo(tags.b).length },
        }
        d17Log('probe 5', seen)
        expect(seen).toEqual({
          a: { runs: ['skipped'], sends: 0 },
          title: { runs: ['success'], sends: 1 },
          b: { runs: ['success'], sends: 1 },
        })
      } finally {
        await disableRules([ruleA, ruleTitle, ruleB])
      }
    }, 300_000)

    it('probe 6 templates: the email and the DingTalk group message of A\'s administrator\'s rule render no value from the mirror; B\'s administrator\'s rule renders them, and A\'s administrator lists its message without them', async () => {
      const m = await m2Of('d17 p6')
      const fields = `{{record.${m.f.formula}}} {{record.${m.f.overRollup}}} {{record.${m.f.lookup}}}`
      const destinationOf = async (actor: Actor, tag: string) => {
        const created = await http('/api/multitable/dingtalk-groups', actor.token, {
          method: 'POST',
          body: { name: 'd17 ' + tag, webhookUrl: `https://oapi.dingtalk.com/robot/send?access_token=${tag}`, scope: 'sheet', sheetId: m.sheetId },
        })
        expect(created.status, JSON.stringify(created.body?.error)).toBe(201)
        return String(created.body.data.id)
      }
      const actionsOf = async (actor: Actor, tag: string) => [
        { type: 'send_email', config: { recipients: [`${tag}@example.com`], subjectTemplate: `d17 ${tag} ${fields}`, bodyTemplate: `d17 ${tag} ${fields}` } },
        { type: 'send_dingtalk_group_message', config: { destinationId: await destinationOf(actor, tag), titleTemplate: `d17 ${tag}`, bodyTemplate: `d17 ${tag} ${fields}` } },
      ]
      const tagA = 'p6a' + m.x
      const tagB = 'p6b' + m.x
      const ruleA = await ruleOn(m, adminA, { name: 'd17 p6 a', ...reminder(m), actions: await actionsOf(adminA, tagA) })
      const ruleB = await ruleOn(m, adminB, { name: 'd17 p6 b', ...reminder(m), actions: await actionsOf(adminB, tagB) })
      try {
        await fire(ruleA)
        await fire(ruleB)
        const mailsOf = (tag: string) => mails.filter((mail) => mail.subject.includes(tag)).map((mail) => ({ subject: named(mail.subject), content: named(mail.content) }))
        const groupOf = (tag: string) => sentTo(tag).map((s) => named(s.body))
        const messages = await http(`/api/multitable/sheets/${m.sheetId}/automations/${ruleB}/dingtalk-group-deliveries`, adminA.token, { headers: namingB() })
        const seen = {
          mailA: mailsOf(tagA), groupA: groupOf(tagA), mailB: mailsOf(tagB), groupB: groupOf(tagB),
          messagesOfBForA: { status: messages.status, rows: messages.body?.data?.deliveries?.length, named: named(messages.body) },
        }
        d17Log('probe 6', seen)
        expect(seen).toEqual({
          mailA: [{ subject: false, content: false }], groupA: [false],
          mailB: [{ subject: true, content: true }], groupB: [true],
          messagesOfBForA: { status: 200, rows: 1, named: false },
        })
      } finally {
        await disableRules([ruleA, ruleB])
      }
    }, 300_000)

    it('probe 6b approval form mapping: the approval A\'s administrator\'s rule starts holds no value from the mirror, by record or by trigger path; B\'s administrator\'s holds them', async () => {
      const templateId = await approvalTemplate()
      const readers = [adminA.userId, adminB.userId]
      await query("INSERT INTO user_permissions (user_id, permission_code) SELECT unnest($1::text[]), 'approvals:read' ON CONFLICT DO NOTHING", [readers])
      const m = await m2Of('d17 p6b')
      const startApproval = approvalAction(templateId, m)
      const ruleIds: string[] = []
      try {
        ruleIds.push(await ruleOn(m, adminA, { name: 'd17 p6b a', ...reminder(m), actions: [startApproval], executionMode: 'workflow_job_v1' }))
        ruleIds.push(await ruleOn(m, adminB, { name: 'd17 p6b b', ...reminder(m), actions: [startApproval], executionMode: 'workflow_job_v1' }))
        const seen = { a: await approvalFormOf(ruleIds[0]), b: await approvalFormOf(ruleIds[1]) }
        d17Log('probe 6b', seen)
        expect(seen).toEqual({
          a: { runs: ['running'], instance: true, byRecord: false, byTrigger: false, row: false },
          b: { runs: ['running'], instance: true, byRecord: true, byTrigger: true, row: true },
        })
      } finally {
        await disableRules(ruleIds)
        await query("DELETE FROM user_permissions WHERE user_id = ANY($1::text[]) AND permission_code = 'approvals:read'", [readers])
      }
    }, 300_000)

    it('probe 7 a retry replays the stored event: after M2\'s formula is dropped, A\'s administrator\'s retry sends no value from the mirror and no key of the dropped field', async () => {
      const m = await m2Of('d17 p7')
      const tagA = 'p7a' + m.x
      const tagB = 'p7b' + m.x
      const ruleA = await ruleOn(m, adminA, { name: 'd17 p7 a', ...reminder(m), actions: [webhook(tagA)] })
      const ruleB = await ruleOn(m, adminB, { name: 'd17 p7 b', ...reminder(m), actions: [webhook(tagB)] })
      try {
        const runA = String((await fire(ruleA))[0].id)
        const runB = String((await fire(ruleB))[0].id)
        const drop = await http(`/api/multitable/fields/${m.f.formula}`, adminB.token, { method: 'DELETE' })
        expect(drop.status, JSON.stringify(drop.body?.error)).toBe(200)
        await query("UPDATE multitable_automation_executions SET status = 'failed' WHERE id = ANY($1::text[])", [[runA, runB]])
        const before = { a: sentTo(tagA).length, b: sentTo(tagB).length }
        const retryA = await runRetry(adminA, runA, '', namingB())
        const retryB = await runRetry(adminB, runB)
        const replayedB = bodiesOf(tagB, m, 'formula').slice(before.b)
        const seen = {
          retryA: { status: retryA.status, sends: bodiesOf(tagA, m, 'formula').slice(before.a) },
          retryB: { status: retryB.status, current: replayedB.map((h) => h.named.includes('overRollup')) },
        }
        d17Log('probe 7', { ...seen, retryBSends: replayedB })
        expect(seen).toEqual({
          retryA: { status: 200, sends: [{ named: [], deletedKey: false }] },
          retryB: { status: 200, current: [true] },
        })
      } finally {
        await disableRules([ruleA, ruleB])
      }
    }, 300_000)

    it('probe 8 who saved the rule: B\'s administrator\'s rule sends the values; a rule saved with the switch off sends none once it is on, and neither does a rule the other organization\'s administrator changed last', async () => {
      const m = await m2Of('d17 p8')
      const t = (name: string) => `p8${name}${m.x}`
      const savedByB = await ruleOn(m, adminB, { name: 'd17 p8 by B', ...reminder(m), actions: [webhook(t('b'))] })
      let savedOff = ''
      await activate(false)
      try {
        savedOff = await ruleOn(m, adminB, { name: 'd17 p8 saved off', ...reminder(m), actions: [webhook(t('off'))] })
      } finally {
        await activate(true)
      }
      // Across organizations: A's administrator points B's rule at another target; A's administrator switches B's rule off
      // and on; B's administrator renames A's rule; A's administrator renames B's rule.
      const retargeted = await ruleOn(m, adminB, { name: 'd17 p8 retargeted', ...reminder(m), actions: [webhook(t('rt0'))] })
      const toggled = await ruleOn(m, adminB, { name: 'd17 p8 toggled', ...reminder(m), actions: [webhook(t('tg'))] })
      const ofA = await ruleOn(m, adminA, { name: 'd17 p8 of A', ...reminder(m), actions: [webhook(t('oa'))] })
      const ofB = await ruleOn(m, adminB, { name: 'd17 p8 of B', ...reminder(m), actions: [webhook(t('ob'))] })
      const patch = (actor: Actor, ruleId: string, body: Record<string, unknown>) =>
        http(`/api/multitable/sheets/${m.sheetId}/automations/${ruleId}`, actor.token, { method: 'PATCH', body, headers: namingB() })
      try {
        const edits = {
          retarget: (await patch(adminA, retargeted, { actions: [webhook(t('rt1'))] })).status,
          off: (await patch(adminA, toggled, { enabled: false })).status,
          on: (await patch(adminA, toggled, { enabled: true })).status,
          renameA: (await patch(adminB, ofA, { name: 'd17 p8 of A renamed by B' })).status,
          renameB: (await patch(adminA, ofB, { name: 'd17 p8 of B renamed by A' })).status,
        }
        for (const ruleId of [savedByB, savedOff, retargeted, toggled, ofA, ofB]) await fire(ruleId)
        const seen = {
          savedByB: bodiesOf(t('b'), m),
          savedOff: bodiesOf(t('off'), m),
          edits,
          retargetOld: bodiesOf(t('rt0'), m), retargetNew: bodiesOf(t('rt1'), m),
          toggled: bodiesOf(t('tg'), m), ofARenamedByB: bodiesOf(t('oa'), m), ofBRenamedByA: bodiesOf(t('ob'), m),
        }
        d17Log('probe 8', seen)
        expect(seen).toEqual({
          savedByB: [{ named: ['formula', 'overRollup'] }],
          savedOff: [{ named: [] }],
          edits: { retarget: 200, off: 200, on: 200, renameA: 200, renameB: 200 },
          retargetOld: [], retargetNew: [{ named: [] }],
          toggled: [{ named: [] }], ofARenamedByB: [{ named: [] }], ofBRenamedByA: [{ named: [] }],
        })
      } finally {
        await disableRules([savedByB, savedOff, retargeted, toggled, ofA, ofB].filter(Boolean))
      }
    }, 300_000)

    // ── The organization recorded on a rule, and what a caller reads of a run (N1 to N14) ──────────────────────────────
    // A rule records the verified organization of the session that saved its actions (automation_rules.mirror_saved_org_id,
    // counted only while mirror_saved_at equals updated_at). A run sends the values that organization may read; a view of
    // a run shows a caller the values the caller's own session organization may read.
    const FIELD_REFUSED = 'condition_field_unavailable'
    const RETRY_REFUSED = { status: 409, code: 'CONDITION_FIELD_UNAVAILABLE' }
    const RUN_STOPPED = 'The approval is complete, but the steps after it did not run: a trigger or condition of this rule names a field the rule may not read: either its values come from an attendance mirror and the rule is not recorded as saved by an organization that may read them, or its sheet reads too many other sheets for all of them to be checked. This run cannot be retried.'
    /** The organization recorded on the rule: 'A', 'B' or 'none', and whether the rule changed since. */
    const recordedOn = async (ruleId: string): Promise<string> => {
      const row = (await query(`SELECT to_jsonb(r) ->> 'mirror_saved_org_id' AS org,
          (to_jsonb(r) ->> 'mirror_saved_at') IS NOT DISTINCT FROM (to_jsonb(r) ->> 'updated_at') AS current
        FROM automation_rules r WHERE id = $1`, [ruleId])).rows[0] as { org: string | null; current: boolean } | undefined
      if (!row) return 'no rule'
      if (row.org === null) return 'none'
      const org = row.org === memberA.orgId ? 'A' : row.org === memberB.orgId ? 'B' : 'other'
      return row.current ? org : org + ', before the last change'
    }
    const editRule = (sheet: Planned, actor: Actor, ruleId: string, body: Record<string, unknown>) =>
      http(`/api/multitable/sheets/${sheet.sheetId}/automations/${ruleId}`, actor.token, { method: 'PATCH', body, headers: namingB() })
    /** An edit that is accepted, then the organization recorded on the rule. */
    const edited = async (sheet: Planned, actor: Actor, ruleId: string, body: Record<string, unknown>) => {
      const reply = await editRule(sheet, actor, ruleId, body)
      expect(reply.status, JSON.stringify(reply.body?.error)).toBe(200)
      return recordedOn(ruleId)
    }
    /** The rule's start moves back ten days, as `fire` does it, without a scan. */
    const backdate = async (ruleId: string) => {
      const past = new Date(Date.now() - 10 * 86_400_000).toISOString()
      await query(`UPDATE automation_rules SET created_at = $1::timestamptz,
          trigger_config = jsonb_set(trigger_config, '{effectiveAt}', to_jsonb($1::text)) WHERE id = $2`, [past, ruleId])
    }
    /** Each stored run of the rule, oldest first: its status and the reason of each step. */
    const runsOf = async (ruleId: string) =>
      ((await query('SELECT status, steps FROM multitable_automation_executions WHERE rule_id = $1 ORDER BY created_at', [ruleId])).rows as Array<{ status: string; steps: Array<{ output?: { reason?: unknown } }> | null }>)
        .map((run) => ({ status: run.status, reasons: (run.steps ?? []).map((step) => step.output?.reason ?? null) }))
    const has = (value: unknown, key: string) => Object.prototype.hasOwnProperty.call((value ?? {}) as object, key)

    it('N1 the organization recorded on a rule is the verified organization of the session that saved its actions: kept by that organization\'s edits, cleared by another\'s, never taken from a header, the body or the trigger', async () => {
      const m = await m2Of('d17 n1')
      const ruleIds: string[] = []
      const made = async (actor: Actor, name: string, extra: Record<string, unknown> = {}) => {
        const ruleId = await ruleOn(m, actor, { name: 'd17 n1 ' + name, ...reminder(m), actions: [webhook('n1' + m.x)], ...extra })
        ruleIds.push(ruleId)
        return ruleId
      }
      const actions = { actions: [webhook('n1saved' + m.x)] }
      const conditions = { conditions: { logic: 'and', conditions: [{ fieldId: m.f.title, operator: 'is_not_empty' }] } }
      const named = { mirrorSavedOrgId: memberB.orgId, mirror_saved_org_id: memberB.orgId, organizationId: memberB.orgId, saver: { organizationId: memberB.orgId } }
      try {
        const ofB = await made(adminB, 'of B')
        const noClaim = await made(adminBClaimless, 'no claim')
        const naming = await made(adminA, 'naming B', { ...named, triggerConfig: { ...reminder(m).triggerConfig, ...named } })
        const created = { b: await recordedOn(ofB), noClaim: await recordedOn(noClaim), aNamingB: await recordedOn(naming) }
        const ownEdits = {
          rename: await edited(m, adminB, ofB, { name: 'd17 n1 renamed' }),
          off: await edited(m, adminB, ofB, { enabled: false }),
          on: await edited(m, adminB, ofB, { enabled: true }),
          conditions: await edited(m, adminB, ofB, conditions),
          trigger: await edited(m, adminB, ofB, { triggerConfig: { ...reminder(m).triggerConfig, offsetDays: 2 } }),
          actions: await edited(m, adminB, ofB, actions),
        }
        const renamedByA = await made(adminB, 'renamed by A')
        const toggledByA = await made(adminB, 'toggled by A')
        const editedNoClaim = await made(adminB, 'edited without a claim')
        const taken = await made(adminB, 'taken over by A')
        const otherEdits = {
          renameByA: await edited(m, adminA, renamedByA, { name: 'd17 n1 renamed by A', ...named }),
          offByA: await edited(m, adminA, toggledByA, { enabled: false }),
          renameNoClaim: await edited(m, adminBClaimless, editedNoClaim, { name: 'd17 n1 renamed without a claim' }),
          firstSaveByA: await edited(m, adminA, taken, actions),
          secondSaveByA: await edited(m, adminA, taken, actions),
        }
        const unrecorded = {
          renameByB: await edited(m, adminB, noClaim, { name: 'd17 n1 no claim renamed' }),
          onByB: await edited(m, adminB, noClaim, { enabled: true }),
          conditionsByB: await edited(m, adminB, noClaim, conditions),
          triggerByB: await edited(m, adminB, noClaim, { triggerConfig: { ...reminder(m).triggerConfig, offsetDays: 2 } }),
          actionPairBesideActions: await edited(m, adminB, noClaim, { actionType: 'send_webhook', actionConfig: { url: HOOK + 'n1pair' + m.x } }),
          savedNoClaim: await edited(m, adminBClaimless, noClaim, actions),
          emptyActions: await edited(m, adminB, noClaim, { actions: [] }),
          nullActions: await edited(m, adminB, noClaim, { actions: null }),
          actionPair: await edited(m, adminB, noClaim, { actionType: 'send_webhook', actionConfig: { url: HOOK + 'n1pair' + m.x } }),
          savedAgainByB: await edited(m, adminB, renamedByA, actions),
        }
        d17Log('N1', { created, ownEdits, otherEdits, unrecorded })
        expect({ created, ownEdits, otherEdits, unrecorded }).toEqual({
          created: { b: 'B', noClaim: 'none', aNamingB: 'A' },
          ownEdits: { rename: 'B', off: 'B', on: 'B', conditions: 'B', trigger: 'B', actions: 'B' },
          otherEdits: { renameByA: 'none', offByA: 'none', renameNoClaim: 'none', firstSaveByA: 'none', secondSaveByA: 'A' },
          unrecorded: {
            renameByB: 'none', onByB: 'none', conditionsByB: 'none', triggerByB: 'none', actionPairBesideActions: 'none',
            savedNoClaim: 'none', emptyActions: 'none', nullActions: 'none', actionPair: 'B', savedAgainByB: 'B',
          },
        })
      } finally {
        await disableRules(ruleIds)
      }
    }, 300_000)

    it('N1 the recorded organization counts only for the version it was recorded on: an edit with the switch off or by SQL ends it; saves at the same moment end as one after the other', async () => {
      const m = await m2Of('d17 n1b')
      const ruleIds: string[] = []
      const made = async (actor: Actor, name: string) => {
        const ruleId = await ruleOn(m, actor, { name: 'd17 n1b ' + name, ...reminder(m), actions: [webhook('n1b' + name + m.x)] })
        ruleIds.push(ruleId)
        return ruleId
      }
      const actions = { actions: [webhook('n1bsaved' + m.x)] }
      try {
        const off = await made(adminB, 'off')
        await activate(false)
        let offEdit = ''
        try {
          offEdit = await edited(m, adminB, off, { name: 'd17 n1b renamed with the switch off' })
        } finally {
          await activate(true)
        }
        const offRuns = (await fire(off)).map((run) => run.status)
        const bySql = await made(adminB, 'sql')
        await query("UPDATE automation_rules SET updated_at = updated_at + interval '1 second' WHERE id = $1", [bySql])
        const seen = {
          off: { edit: offEdit, runs: offRuns, sends: bodiesOf('n1boff' + m.x, m), renamed: await edited(m, adminB, off, { name: 'd17 n1b renamed' }), saved: await edited(m, adminB, off, actions) },
          sql: { edit: await recordedOn(bySql), renamed: await edited(m, adminB, bySql, { name: 'd17 n1b sql renamed' }) },
          together: [] as string[],
        }
        for (const [first, second] of [
          [[adminA, { name: 'd17 n1b by A' }], [adminB, { name: 'd17 n1b by B' }]],
          [[adminB, { name: 'd17 n1b by B' }], [adminB, { enabled: true }]],
        ] as Array<[[Actor, Record<string, unknown>], [Actor, Record<string, unknown>]]>) {
          const ruleId = await made(adminB, 'together')
          const replies = await Promise.all([editRule(m, first[0], ruleId, first[1]), editRule(m, second[0], ruleId, second[1])])
          expect(replies.map((reply) => reply.status)).toEqual([200, 200])
          seen.together.push(await recordedOn(ruleId))
        }
        const unrecorded = await made(adminBClaimless, 'saved together')
        const saves = await Promise.all([editRule(m, adminA, unrecorded, actions), editRule(m, adminB, unrecorded, actions)])
        expect(saves.map((reply) => reply.status)).toEqual([200, 200])
        seen.together.push(await recordedOn(unrecorded))
        d17Log('N1 versions', seen)
        expect(seen).toEqual({
          off: { edit: 'B, before the last change', runs: ['success'], sends: [{ named: [] }], renamed: 'none', saved: 'B' },
          sql: { edit: 'B, before the last change', renamed: 'none' },
          together: ['none', 'B', 'none'],
        })
      } finally {
        await disableRules(ruleIds)
      }
    }, 300_000)

    it('N1 an edit that empties a rule\'s actions puts its older single action back to work: the recorded organization is cleared unless the edit saves that action, and stays when no action set changes', async () => {
      const m = await m2Of('d17 n1c')
      const ruleIds: string[] = []
      const tagOf = (name: string, of: string) => 'n1c' + name + of + m.x
      /** A rule whose single action is A's; then B's administrator saves a list of actions beside it, until it is recorded. */
      const beside = async (name: string, savedOff: boolean) => {
        if (savedOff) await activate(false)
        let ruleId = ''
        try {
          ruleId = await ruleOn(m, adminA, { name: 'd17 n1c ' + name, ...reminder(m), actionType: 'send_webhook', actionConfig: { url: HOOK + tagOf(name, 'a') } })
        } finally {
          if (savedOff) await activate(true)
        }
        ruleIds.push(ruleId)
        const steps = [await recordedOn(ruleId)]
        while (steps.at(-1) !== 'B' && steps.length < 4) steps.push(await edited(m, adminB, ruleId, { actions: [webhook(tagOf(name, 'b'))] }))
        return { ruleId, steps }
      }
      const single = (name: string) => ({ actionType: 'send_webhook', actionConfig: { url: HOOK + tagOf(name, 'b1') } })
      try {
        const seen: Record<string, unknown> = {}
        for (const [name, savedOff, edit] of [
          ['empty', true, { actions: [] }], ['null', true, { actions: null }], ['savedOn', false, { actions: [] }],
          ['typeOnly', true, { actions: [], actionType: 'send_webhook' }], ['withAction', true, { actions: [], ...single('withAction') }],
        ] as Array<[string, boolean, Record<string, unknown>]>) {
          const { ruleId, steps } = await beside(name, savedOff)
          steps.push(await edited(m, adminB, ruleId, edit))
          await fire(ruleId)
          seen[name] = { steps, a: bodiesOf(tagOf(name, 'a'), m), b: [...bodiesOf(tagOf(name, 'b') + '', m), ...bodiesOf(tagOf(name, 'b1'), m)] }
        }
        // A rule of B's administrator with a single action only: naming the empty list again changes no action.
        const ofB = await ruleOn(m, adminB, { name: 'd17 n1c single', ...reminder(m), ...single('single') })
        ruleIds.push(ofB)
        seen.single = [await recordedOn(ofB), await edited(m, adminB, ofB, { actions: null }), await edited(m, adminB, ofB, { name: 'd17 n1c single renamed', actions: [] })]
        d17Log('N1 emptied', seen)
        const values = { named: ['formula', 'overRollup'] }
        expect(seen).toEqual({
          empty: { steps: ['none', 'B', 'none'], a: [{ named: [] }], b: [] },
          null: { steps: ['none', 'B', 'none'], a: [{ named: [] }], b: [] },
          savedOn: { steps: ['A', 'none', 'B', 'none'], a: [{ named: [] }], b: [] },
          typeOnly: { steps: ['none', 'B', 'none'], a: [{ named: [] }], b: [] },
          withAction: { steps: ['none', 'B', 'B'], a: [], b: [values] },
          single: ['B', 'B', 'B'],
        })
      } finally {
        await disableRules(ruleIds)
      }
    }, 300_000)

    it('N2 a timer that holds an earlier version of a rule runs the stored version; a run of an earlier version sends no value from the mirror', async () => {
      const { toExecutorRule } = await import('../../src/multitable/automation-service')
      const service = getAutomationServiceInstance()!
      const timer = (service as unknown as { scheduler: { callback: (rule: unknown) => Promise<void> } }).scheduler
      const m = await m2Of('d17 n2')
      const tags = { held: 'n2h' + m.x, stored: 'n2s' + m.x, version: 'n2v' + m.x }
      const retargeted = await ruleOn(m, adminB, { name: 'd17 n2 retargeted', ...reminder(m), actions: [webhook(tags.held)] })
      const renamed = await ruleOn(m, adminB, { name: 'd17 n2 renamed', ...reminder(m), actions: [webhook(tags.version)] })
      try {
        await backdate(retargeted)
        const held = toExecutorRule((await service.getRule(retargeted))!)
        const retarget = await editRule(m, adminA, retargeted, { actions: [webhook(tags.stored)] })
        expect(retarget.status, JSON.stringify(retarget.body?.error)).toBe(200)
        // The save's own catch-up scan sends the reminder once; with its claim gone, a timer that still holds the version
        // before the save (as in another process) scans again.
        await waitForRows('SELECT id FROM multitable_automation_executions WHERE rule_id = $1', [retargeted])
        await query('DELETE FROM meta_automation_date_reminder_fires WHERE rule_id = $1', [retargeted])
        await timer.callback(held)
        const event = { sheetId: m.sheetId, recordId: m.rowId, data: await storedRow(m.rowId), _triggeredBy: 'event' }
        const earlier = toExecutorRule((await service.getRule(renamed))!)
        const rename = await editRule(m, adminB, renamed, { name: 'd17 n2 renamed by B' })
        expect(rename.status, JSON.stringify(rename.body?.error)).toBe(200)
        await service.executeRule(earlier, event)
        await service.executeRule(toExecutorRule((await service.getRule(renamed))!), event)
        const seen = {
          timer: { held: bodiesOf(tags.held, m), stored: bodiesOf(tags.stored, m) },
          versions: { earlier: bodiesOf(tags.version, m)[0], stored: bodiesOf(tags.version, m)[1] },
        }
        d17Log('N2', seen)
        expect(seen).toEqual({
          timer: { held: [], stored: [{ named: [] }, { named: [] }] },
          versions: { earlier: { named: [] }, stored: { named: ['formula', 'overRollup'] } },
        })
      } finally {
        await disableRules([retargeted, renamed])
      }
    }, 300_000)

    it('N3 rules on B\'s mirror itself: without a recorded organization (written before the switch) a trigger on a mirror field does not run and an update sends no value; saved by B\'s administrator they send them', async () => {
      const service = getAutomationServiceInstance()!
      const x = randomBytes(5).toString('hex')
      const sheet: Planned = { sheetId: mirrorB.records, rowId: mirrorB.rowId, x, f: { name: nameField } }
      const reminderOnMirror = { triggerType: 'schedule.date_field', triggerConfig: { dateFieldId: recordField(memberB.orgId, 'work_date'), offsetDays: 1, direction: 'after', timeOfDay: '00:00' } }
      const tags = { oldReminder: 'n3or' + x, oldUpdate: 'n3ou' + x, reminder: 'n3r' + x, update: 'n3u' + x }
      const old = { reminder: 'atr_d17_n3r_' + x, update: 'atr_d17_n3u_' + x }
      const insert = (id: string, triggerType: string, triggerConfig: unknown, tag: string) =>
        query(`INSERT INTO automation_rules (id, sheet_id, name, trigger_type, trigger_config, action_type, action_config, enabled, created_by, actions)
          VALUES ($1, $2, $1, $3, $4::jsonb, 'send_webhook', $5::jsonb, true, $6, $7::jsonb)`,
        [id, mirrorB.records, triggerType, JSON.stringify(triggerConfig), JSON.stringify(webhook(tag).config), adminB.userId, JSON.stringify([webhook(tag)])])
      await insert(old.reminder, reminderOnMirror.triggerType, reminderOnMirror.triggerConfig, tags.oldReminder)
      await insert(old.update, 'record.updated', {}, tags.oldUpdate)
      const ruleIds = [old.reminder, old.update]
      const update = () => service.handleEvent('multitable.record.updated', {
        sheetId: mirrorB.records, recordId: mirrorB.rowId, changes: { [nameField]: employeeName }, actorId: memberB.userId, _eventId: 'd17_n3_' + randomBytes(6).toString('hex'),
      } as never)
      try {
        await fire(old.reminder)
        await update()
        const before = { reminder: await runsOf(old.reminder), update: await runsOf(old.update) }
        await disableRules(ruleIds)
        const saved = {
          reminder: await automationOnMirrorB({ name: 'd17 n3 reminder', ...reminderOnMirror, actions: [webhook(tags.reminder)] }),
          update: await automationOnMirrorB({ name: 'd17 n3 update', triggerType: 'record.updated', triggerConfig: {}, actions: [webhook(tags.update)] }),
        }
        ruleIds.push(saved.reminder, saved.update)
        await fire(saved.reminder)
        await update()
        const seen = {
          before: { ...before, reminderSends: bodiesOf(tags.oldReminder, sheet), updateSends: bodiesOf(tags.oldUpdate, sheet) },
          saved: {
            reminder: (await runsOf(saved.reminder)).map((run) => run.status), reminderSends: bodiesOf(tags.reminder, sheet),
            update: (await runsOf(saved.update)).map((run) => run.status), updateSends: bodiesOf(tags.update, sheet),
          },
        }
        d17Log('N3', seen)
        expect(seen).toEqual({
          before: {
            reminder: [{ status: 'skipped', reasons: [FIELD_REFUSED] }], reminderSends: [],
            update: [{ status: 'success', reasons: [null] }], updateSends: [{ named: [] }],
          },
          saved: { reminder: ['success'], reminderSends: [{ named: ['name'] }], update: ['success'], updateSends: [{ named: ['name'] }] },
        })
      } finally {
        await disableRules(ruleIds)
      }
    }, 300_000)

    it('N4 conditions: a rule of A\'s administrator whose condition, nested condition or branch condition names a field with values from the mirror is skipped with the reason and sends nothing, the default branch included; once B\'s organization is recorded on it, a retry sends', async () => {
      const m = await m2Of('d17 n4')
      const leaf = (operator: string, value?: unknown) => ({ fieldId: m.f.formula, operator, ...(value === undefined ? {} : { value }) })
      const onTitle = { fieldId: m.f.title, operator: 'is_not_empty' }
      const shapes: Record<string, Record<string, unknown>> = {
        notEquals: { conditions: { logic: 'and', conditions: [leaf('not_equals', 'd17 other')] } },
        notContains: { conditions: { logic: 'and', conditions: [leaf('not_contains', 'd17 other')] } },
        isEmpty: { conditions: { logic: 'and', conditions: [leaf('is_empty')] } },
        notIn: { conditions: { logic: 'and', conditions: [leaf('not_in', ['d17 other'])] } },
        nested: { conditions: { logic: 'and', conditions: [onTitle, { logic: 'or', conditions: [onTitle, leaf('not_contains', 'd17 other')] }] } },
      }
      const ruleIds: string[] = []
      const seen: Record<string, unknown> = {}
      try {
        for (const [name, extra] of Object.entries(shapes)) {
          const tag = `n4${name.toLowerCase()}${m.x}`
          const ruleId = await ruleOn(m, adminA, { name: 'd17 n4 ' + name, ...reminder(m), ...extra, actions: [webhook(tag)] })
          ruleIds.push(ruleId)
          await fire(ruleId)
          seen[name] = { runs: await runsOf(ruleId), sends: sentTo(tag).length }
        }
        const branchTags = { branch: 'n4bb' + m.x, fallback: 'n4bd' + m.x }
        const branchActions = [{
          type: 'condition_branch',
          config: {
            branches: [{ key: 'named', conditions: { logic: 'and', conditions: [leaf('contains', employeeName)] }, actions: [webhook(branchTags.branch)] }],
            defaultBranch: { key: 'other', actions: [webhook(branchTags.fallback)] },
          },
        }]
        const branched = await ruleOn(m, adminA, { name: 'd17 n4 branch', ...reminder(m), actions: branchActions, executionMode: 'workflow_job_v1' })
        ruleIds.push(branched)
        await fire(branched)
        const sendsBefore = { branch: sentTo(branchTags.branch).length, fallback: sentTo(branchTags.fallback).length }
        const skippedRun = String((await query('SELECT id FROM multitable_automation_executions WHERE rule_id = $1', [branched])).rows[0]?.id)
        seen.branch = { runs: await runsOf(branched), sends: sendsBefore }
        // The first save by B's administrator ends A's record, the second one records B's.
        for (let i = 0; i < 2; i += 1) {
          const save = await editRule(m, adminB, branched, { actions: branchActions, executionMode: 'workflow_job_v1' })
          expect(save.status, JSON.stringify(save.body?.error)).toBe(200)
        }
        const retry = await runRetry(adminB, skippedRun)
        seen.retryAfterBSaved = {
          status: retry.status, code: retry.body?.error?.code ?? null,
          branch: bodiesOf(branchTags.branch, m).slice(sendsBefore.branch), fallback: sentTo(branchTags.fallback).length - sendsBefore.fallback,
        }
        d17Log('N4', seen)
        const skipped = { runs: [{ status: 'skipped', reasons: [FIELD_REFUSED] }], sends: 0 }
        expect(seen).toEqual({
          notEquals: skipped, notContains: skipped, isEmpty: skipped, notIn: skipped, nested: skipped,
          branch: { runs: [{ status: 'skipped', reasons: [FIELD_REFUSED] }], sends: { branch: 0, fallback: 0 } },
          retryAfterBSaved: { status: 200, code: null, branch: [{ named: ['formula', 'overRollup'] }], fallback: 0 },
        })
      } finally {
        await disableRules(ruleIds)
      }
    }, 300_000)

    it('N5 a refused retry leaves the first-retry marker unused and a refused resume leaves its token pending; both run once B\'s administrator has saved the rule', async () => {
      const m = await m2Of('d17 n5')
      const onFormula = { conditions: { logic: 'and', conditions: [{ fieldId: m.f.formula, operator: 'contains', value: employeeName }] } }
      const tags = { retry: 'n5r' + m.x, resume: 'n5s' + m.x }
      const retried = await ruleOn(m, adminB, { name: 'd17 n5 retried', ...reminder(m), ...onFormula, actions: [webhook(tags.retry)] })
      const resumedActions = [{ type: 'wait_for_callback', config: {} }, webhook(tags.resume)]
      const resumed = await ruleOn(m, adminB, { name: 'd17 n5 resumed', ...reminder(m), ...onFormula, actions: resumedActions, executionMode: 'workflow_job_v1' })
      try {
        const retriedRun = String((await fire(retried))[0].id)
        const resumedRun = String((await fire(resumed))[0].id)
        await query("UPDATE multitable_automation_executions SET status = 'failed' WHERE id = $1", [retriedRun])
        const tokenOf = async () => (await query('SELECT resume_token, status FROM multitable_automation_suspensions WHERE execution_id = $1', [resumedRun])).rows[0] as { resume_token: string; status: string }
        const markerUsed = async () => (await query('SELECT first_retry_attempted_at IS NOT NULL AS used FROM multitable_automation_executions WHERE id = $1', [retriedRun])).rows[0]?.used
        const token = String((await tokenOf()).resume_token)
        for (const ruleId of [retried, resumed]) expect((await editRule(m, adminA, ruleId, { name: 'd17 n5 renamed by A' })).status).toBe(200)
        const sendsBefore = { retry: sentTo(tags.retry).length, resume: sentTo(tags.resume).length }
        const answer = (reply: Reply) => ({ status: reply.status, code: reply.body?.error?.code ?? null })
        const refused = {
          retry: answer(await runRetry(adminB, retriedRun)), markerUsed: await markerUsed(),
          resume: answer(await runResume(adminB, token)), token: (await tokenOf()).status,
          sends: { retry: sentTo(tags.retry).length - sendsBefore.retry, resume: sentTo(tags.resume).length - sendsBefore.resume },
        }
        expect((await editRule(m, adminB, retried, { actions: [webhook(tags.retry)] })).status).toBe(200)
        expect((await editRule(m, adminB, resumed, { actions: resumedActions, executionMode: 'workflow_job_v1' })).status).toBe(200)
        const saved = {
          retry: answer(await runRetry(adminB, retriedRun)), markerUsed: await markerUsed(),
          resume: answer(await runResume(adminB, token)), token: (await tokenOf()).status,
          sends: { retry: bodiesOf(tags.retry, m).slice(sendsBefore.retry), resume: bodiesOf(tags.resume, m).slice(sendsBefore.resume) },
        }
        d17Log('N5', { refused, saved })
        expect({ refused, saved }).toEqual({
          refused: { retry: RETRY_REFUSED, markerUsed: false, resume: RETRY_REFUSED, token: 'pending', sends: { retry: 0, resume: 0 } },
          saved: {
            retry: { status: 200, code: null }, markerUsed: true, resume: { status: 200, code: null }, token: 'resumed',
            sends: { retry: [{ named: ['formula', 'overRollup'] }], resume: [{ named: ['formula', 'overRollup'] }] },
          },
        })
      } finally {
        await disableRules([retried, resumed])
      }
    }, 300_000)

    it('N6 the steps after an approval: A\'s administrator\'s webhook carries no value from the mirror, B\'s administrator\'s carries them; a rule changed by A\'s administrator while the approval waits writes the result back, then stops at its branch condition, and is not retried once B\'s administrator has saved the rule', async () => {
      const { ApprovalProductService } = await import('../../src/services/ApprovalProductService')
      const templateId = await approvalTemplate()
      const readers = [adminA.userId, adminB.userId]
      await query("INSERT INTO user_permissions (user_id, permission_code) SELECT unnest($1::text[]), 'approvals:read' ON CONFLICT DO NOTHING", [readers])
      const m = await m2Of('d17 n6')
      const start = (extra: Record<string, unknown> = {}) => ({
        type: 'start_approval',
        config: { templateId, requester: { mode: 'rule_creator' }, formDataMapping: { byRecord: `d17 {{record.${m.f.title}}}`, byTrigger: `d17 {{trigger.data.${m.f.title}}}` }, ...extra },
      })
      const tags = { a: 'n6a' + m.x, b: 'n6b' + m.x, changed: 'n6c' + m.x }
      const branch = {
        type: 'condition_branch',
        config: { branches: [{ key: 'named', conditions: { logic: 'and', conditions: [{ fieldId: m.f.formula, operator: 'contains', value: employeeName }] }, actions: [webhook(tags.changed)] }] },
      }
      const ruleIds: string[] = []
      /** Fires the rule, runs `whileWaiting`, approves, and waits for the run to end. */
      const approved = async (ruleId: string, whileWaiting?: () => Promise<void>) => {
        const executionId = String((await fire(ruleId))[0].id)
        const bridges = await waitForRows('SELECT approval_instance_id FROM multitable_automation_approval_bridges WHERE execution_id = $1', [executionId])
        await whileWaiting?.()
        await new ApprovalProductService().dispatchAction(String(bridges[0].approval_instance_id), { action: 'approve', comment: 'go' } as never, { userId: memberA.userId, userName: memberA.userId } as never)
        const ended = await waitForRows("SELECT status, error FROM multitable_automation_executions WHERE id = $1 AND status <> 'running'", [executionId])
        lastRun = executionId
        return { status: ended[0]?.status ?? 'running', error: ended[0]?.error ?? null }
      }
      let lastRun = ''
      try {
        const ruleOf = async (actor: Actor, name: string, actions: unknown[]) => {
          const ruleId = await ruleOn(m, actor, { name: 'd17 n6 ' + name, ...reminder(m), actions, executionMode: 'workflow_job_v1' })
          ruleIds.push(ruleId)
          return ruleId
        }
        const ofA = await ruleOf(adminA, 'a', [start(), webhook(tags.a)])
        const ofB = await ruleOf(adminB, 'b', [start(), webhook(tags.b)])
        const changed = await ruleOf(adminB, 'changed', [start({ resultWriteback: { statusField: m.f.title } }), branch])
        const seen = {
          a: { ...(await approved(ofA)), sends: bodiesOf(tags.a, m) },
          b: { ...(await approved(ofB)), sends: bodiesOf(tags.b, m) },
          changed: {
            ...(await approved(changed, async () => { expect((await editRule(m, adminA, changed, { name: 'd17 n6 renamed by A' })).status).toBe(200) })),
            title: (await storedRow(m.rowId))?.[m.f.title], sends: bodiesOf(tags.changed, m),
          },
          after: {
            // The text holds no value: an administrator from whom the sheet's other texts are withheld reads it too.
            a: ((detail) => ({ error: detail.body?.error, withheld: detail.body?.textWithheld === true }))(await runDetail(adminA, lastRun, '', namingB())),
            saved: await edited(m, adminB, changed, { actions: [start({ resultWriteback: { statusField: m.f.title } }), branch] }),
            retry: ((reply) => ({ status: reply.status, code: reply.body?.error?.code }))(await runRetry(adminB, lastRun, '', namingB())),
          },
        }
        d17Log('N6', seen)
        expect(seen).toEqual({
          a: { status: 'success', error: null, sends: [{ named: [] }] },
          b: { status: 'success', error: null, sends: [{ named: ['formula', 'overRollup'] }] },
          changed: { status: 'failed', error: RUN_STOPPED, title: 'approved', sends: [] },
          after: { a: { error: RUN_STOPPED, withheld: true }, saved: 'B', retry: { status: 409, code: 'START_APPROVAL_ALREADY_CREATED' } },
        })
      } finally {
        await disableRules(ruleIds)
        await query("DELETE FROM user_permissions WHERE user_id = ANY($1::text[]) AND permission_code = 'approvals:read'", [readers])
      }
    }, 300_000)

    it('N12 a check that fails after an approval: nothing is written back or sent and the run stays running; without durable delivery the completion is used up and delivering it again does nothing, with it the completion is leased and continues the run when it is delivered again after the lease', async () => {
      const service = getAutomationServiceInstance()!
      const inner = service as unknown as { queryFn: (sql: string, params?: unknown[]) => Promise<unknown> }
      const queryFn = inner.queryFn
      const templateId = await approvalTemplate()
      await query("INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'approvals:read') ON CONFLICT DO NOTHING", [adminB.userId])
      const m = await m2Of('d17 n12')
      const before = (await storedRow(m.rowId))?.[m.f.title]
      const ruleIds: string[] = []
      try {
        const seen: Record<string, unknown> = {}
        for (const [name, env] of [['off', {}], ['on', { AUTOMATION_DURABLE_DELIVERY_ENABLED: 'true' }]] as Array<[string, NodeJS.ProcessEnv]>) {
          const tag = 'n12' + name + m.x
          const start = {
            type: 'start_approval',
            config: { templateId, requester: { mode: 'rule_creator' }, formDataMapping: { byRecord: `d17 {{record.${m.f.title}}}`, byTrigger: `d17 {{trigger.data.${m.f.title}}}` }, resultWriteback: { statusField: m.f.title } },
          }
          const ruleId = await ruleOn(m, adminB, { name: 'd17 n12 ' + name, ...reminder(m), actions: [start, webhook(tag)], executionMode: 'workflow_job_v1' })
          ruleIds.push(ruleId)
          const executionId = String((await fire(ruleId))[0].id)
          const [waiting] = await waitForRows('SELECT approval_instance_id FROM multitable_automation_approval_bridges WHERE execution_id = $1', [executionId])
          const event = {
            version: 1, eventId: 'd17_n12_' + name, eventType: 'approval.approved', occurredAt: new Date().toISOString(), source: 'approval-product',
            approval: { instanceId: String(waiting.approval_instance_id), requestNo: null, templateId: null, templateVersionId: null, publishedDefinitionId: null, businessKey: null, workflowKey: null },
            transition: { action: 'approve', fromStatus: 'pending', toStatus: 'approved' }, actor: null, requester: { id: null },
          }
          /** Delivers the completion and reads what became of it, of the run and of the record. */
          const delivered = async () => {
            const answer = await service.handleApprovalCompletionEvent(event as never, env).then(() => 'done', (error: Error) => (error.message === 'd17 n12 read refused' ? 'read refused' : error.name))
            const [run] = await query('SELECT status, error FROM multitable_automation_executions WHERE id = $1', [executionId]).then((r) => r.rows as Row[])
            const [bridge] = await query('SELECT status FROM multitable_automation_approval_bridges WHERE execution_id = $1', [executionId]).then((r) => r.rows as Row[])
            return { answer, run: run.status, error: run.error, completion: bridge.status, title: (await storedRow(m.rowId))?.[m.f.title], sends: bodiesOf(tag, m).length }
          }
          inner.queryFn = (sql, params) => (sql.includes('mirror_saved_org_id') ? Promise.reject(new Error('d17 n12 read refused')) : queryFn.call(service, sql, params))
          const failed = await delivered()
          inner.queryFn = queryFn
          const again = await delivered()
          await query("UPDATE multitable_automation_approval_bridges SET lease_expires_at = now() - interval '1 second' WHERE execution_id = $1 AND status = 'in_progress'", [executionId])
          seen[name] = { failed, again, afterTheLease: await delivered() }
        }
        d17Log('N12', seen)
        const waits = { run: 'running', error: null, title: before, sends: 0 }
        expect(seen).toEqual({
          off: {
            failed: { answer: 'read refused', completion: 'resumed', ...waits }, again: { answer: 'done', completion: 'resumed', ...waits }, afterTheLease: { answer: 'done', completion: 'resumed', ...waits },
          },
          on: {
            failed: { answer: 'read refused', completion: 'in_progress', ...waits }, again: { answer: 'DurableSinkBusyError', completion: 'in_progress', ...waits },
            afterTheLease: { answer: 'done', completion: 'resumed', run: 'success', error: null, title: 'approved', sends: 1 },
          },
        })
      } finally {
        inner.queryFn = queryFn
        await disableRules(ruleIds)
        await query("DELETE FROM user_permissions WHERE user_id = $1 AND permission_code = 'approvals:read'", [adminB.userId])
      }
    }, 300_000)

    /** B's administrator's rule with one DingTalk group message whose text holds the values of M2's formula. */
    async function groupRuleOfB(m: Planned, name: string, extra: Record<string, unknown> = {}) {
      const tag = 'g' + name + m.x
      const created = await http('/api/multitable/dingtalk-groups', adminB.token, {
        method: 'POST', body: { name: 'd17 ' + tag, webhookUrl: `https://oapi.dingtalk.com/robot/send?access_token=${tag}`, scope: 'sheet', sheetId: m.sheetId },
      })
      expect(created.status, JSON.stringify(created.body?.error)).toBe(201)
      const action = { type: 'send_dingtalk_group_message', config: { destinationId: String(created.body.data.id), titleTemplate: 'd17 ' + name, bodyTemplate: `d17 ${name} {{record.${m.f.formula}}}` } }
      return { ruleId: await ruleOn(m, adminB, { name: 'd17 ' + name, ...reminder(m), actions: [action], ...extra }), destinationId: String(created.body.data.id) }
    }
    const logsOf = (sheet: Planned, actor: Actor, ruleId: string) => http(`/api/multitable/sheets/${sheet.sheetId}/automations/${ruleId}/logs?limit=50`, actor.token, { headers: namingB() })
    const messagesOf = (sheet: Planned, actor: Actor, ruleId: string, kind: 'person' | 'group') =>
      http(`/api/multitable/sheets/${sheet.sheetId}/automations/${ruleId}/dingtalk-${kind}-deliveries`, actor.token, { headers: namingB() })

    it('N7 views of a run of B\'s administrator\'s rule: the list, the detail (steps and persisted jobs), the rule\'s log and both message lists show A\'s administrator, and a session without a claim, when it ran and how it ended, no value from the mirror and no text; B\'s administrator reads them', async () => {
      const m = await m2Of('d17 n7')
      const { ruleId } = await groupRuleOfB(m, 'n7')
      const jobs = await groupRuleOfB(m, 'n7j', { executionMode: 'workflow_job_v1' })
      try {
        const executionId = String((await fire(ruleId))[0].id)
        const jobExecutionId = String((await fire(jobs.ruleId))[0].id)
        // Texts a step can store, written as stored rows: a result and an error that name the employee.
        const text = 'd17 n7 ' + employeeName
        const failed = JSON.stringify([{ actionType: 'send_dingtalk_group_message', status: 'failed', output: { note: text }, error: text, durationMs: 1 }])
        for (const id of [executionId, jobExecutionId]) await query("UPDATE multitable_automation_executions SET status = 'failed', error = $2, steps = $3::jsonb WHERE id = $1", [id, text, failed])
        await query("UPDATE multitable_automation_jobs SET status = 'failed', result = $2::jsonb, error = $3 WHERE execution_id = $1", [jobExecutionId, JSON.stringify({ note: text }), text])
        for (const [index, recordId] of [m.rowId, null].entries()) {
          await query(`INSERT INTO dingtalk_person_deliveries (id, local_user_id, dingtalk_user_id, source_type, subject, content, success, status, response_body, error_message, automation_rule_id, record_id)
            VALUES ($1, $2, 'd17_ding', 'automation', $3, $3, false, 'failed', $3, $3, $4, $5)`, [`d17_n7_${m.x}_${index}`, memberA.userId, recordId ? text : 'd17 n7 no record', ruleId, recordId])
        }
        await query(`INSERT INTO dingtalk_group_deliveries (id, destination_id, source_type, subject, content, success, automation_rule_id, record_id)
          SELECT $1, destination_id, 'automation', 'd17 n7 no record', 'd17 n7 no record', true, automation_rule_id, NULL FROM dingtalk_group_deliveries WHERE automation_rule_id = $2 LIMIT 1`, [`d17_n7g_${m.x}`, ruleId])
        const viewsFor = async (actor: Actor) => {
          const list = await runsList(actor, `ruleId=${ruleId}&limit=50&tenantId=${memberB.orgId}`, namingB())
          const detail = await runDetail(actor, executionId, '', namingB())
          const jobDetail = await runDetail(actor, jobExecutionId, '', namingB())
          const logs = await logsOf(m, actor, ruleId)
          const persons = await messagesOf(m, actor, ruleId, 'person')
          const groups = await messagesOf(m, actor, ruleId, 'group')
          const run = (view: Record<string, unknown> | undefined) => ({
            named: named(view), ended: view?.statusLegacy ?? view?.status, triggered: typeof view?.triggeredAt === 'string', steps: (view?.steps as unknown[] | undefined)?.length, withheld: view?.textWithheld === true,
          })
          // Every user of this suite has one display name, the employee's too: the recipient's label is judged by its presence.
          const messages = (reply: Reply) => (reply.body?.data?.deliveries as Array<Record<string, unknown>>).map((row) => ({
            record: has(row, 'recordId'), named: named({ ...row, localUserLabel: null }), subject: row.subject !== '', error: has(row, 'errorMessage'), withheld: row.textWithheld === true,
            ...(has(row, 'localUserId') ? { recipient: row.localUserId === memberA.userId, dingtalkUser: has(row, 'dingtalkUserId'), label: has(row, 'localUserLabel') || has(row, 'localUserSubtitle') } : {}),
          })).sort((a, b) => Number(b.record) - Number(a.record))
          return {
            statuses: [list, detail, jobDetail, logs, persons, groups].map((reply) => reply.status),
            list: run(list.body?.executions?.[0]), detail: run(detail.body), jobs: run(jobDetail.body), log: run(logs.body?.executions?.[0]),
            persons: messages(persons), groups: messages(groups),
          }
        }
        const seen = { a: await viewsFor(adminA), noClaim: await viewsFor(adminBClaimless), b: await viewsFor(adminB) }
        d17Log('N7', seen)
        const hidden = { named: false, ended: 'failed', triggered: true, steps: 1, withheld: true }
        const shown = { named: true, ended: 'failed', triggered: true, steps: 1, withheld: false }
        const views = {
          statuses: [200, 200, 200, 200, 200, 200],
          list: hidden, detail: hidden, jobs: hidden, log: hidden,
          persons: [
            { record: true, named: false, subject: false, error: false, withheld: true, recipient: false, dingtalkUser: false, label: false },
            { record: false, named: false, subject: true, error: true, withheld: false, recipient: true, dingtalkUser: true, label: true },
          ],
          groups: [
            { record: true, named: false, subject: false, error: false, withheld: true },
            { record: false, named: false, subject: true, error: false, withheld: false },
          ],
        }
        expect(seen).toEqual({
          a: views,
          noClaim: views,
          b: {
            statuses: [200, 200, 200, 200, 200, 200],
            list: shown, detail: shown, jobs: shown, log: shown,
            persons: [
              { record: true, named: true, subject: true, error: true, withheld: false, recipient: true, dingtalkUser: true, label: true },
              { record: false, named: false, subject: true, error: true, withheld: false, recipient: true, dingtalkUser: true, label: true },
            ],
            groups: [
              { record: true, named: true, subject: true, error: false, withheld: false },
              { record: false, named: false, subject: true, error: false, withheld: false },
            ],
          },
        })
      } finally {
        await disableRules([ruleId, jobs.ruleId])
      }
    }, 300_000)

    it('N8 after B\'s administrator drops the fields that read the mirror, the texts of the runs before stay withheld from A\'s administrator and shown to B\'s', async () => {
      const m = await m2Of('d17 n8')
      const { ruleId } = await groupRuleOfB(m, 'n8')
      try {
        const executionId = String((await fire(ruleId))[0].id)
        await query("UPDATE multitable_automation_executions SET error = $2 WHERE id = $1", [executionId, 'd17 n8 ' + employeeName])
        for (const key of ['overRollup', 'formula', 'lookup', 'rollup']) {
          const drop = await http(`/api/multitable/fields/${m.f[key]}`, adminB.token, { method: 'DELETE' })
          expect(drop.status, `${key} ${JSON.stringify(drop.body?.error)}`).toBe(200)
        }
        const viewsFor = async (actor: Actor) => {
          const detail = await runDetail(actor, executionId, '', namingB())
          const groups = await messagesOf(m, actor, ruleId, 'group')
          return {
            status: [detail.status, groups.status], error: named(detail.body?.error), event: named(detail.body?.triggerEvent),
            message: named(groups.body?.data?.deliveries), withheld: [detail.body?.textWithheld === true, groups.body?.data?.deliveries?.[0]?.textWithheld === true],
          }
        }
        const seen = { a: await viewsFor(adminA), b: await viewsFor(adminB) }
        d17Log('N8', seen)
        expect(seen).toEqual({
          a: { status: [200, 200], error: false, event: false, message: false, withheld: [true, true] },
          b: { status: [200, 200], error: true, event: false, message: true, withheld: [false, false] },
        })
      } finally {
        await disableRules([ruleId])
      }
    }, 300_000)

    /** An ordinary sheet: a title and a formula over it, no value from any mirror. */
    const plainOf = (label: string) => seed(['title', 'formula', 'when'], label, (p) => ({
      defs: [['title', 'Title', 'string', {}], ['formula', 'Formula', 'formula', concat(p.f.title)], ['when', 'When', 'date', {}]],
      stored: { title: label + ' row', formula: label + ' row', when: yesterday() },
      links: [],
      deps: [['formula', 'title']],
    }))

    it('N8 control, an ordinary sheet: after a formula is dropped, the texts of its runs and messages stay readable for its administrators', async () => {
      const p = await plainOf('d17 n8 plain')
      const tag = 'gn8p' + p.x
      const created = await http('/api/multitable/dingtalk-groups', adminA.token, {
        method: 'POST', body: { name: 'd17 ' + tag, webhookUrl: `https://oapi.dingtalk.com/robot/send?access_token=${tag}`, scope: 'sheet', sheetId: p.sheetId },
      })
      expect(created.status, JSON.stringify(created.body?.error)).toBe(201)
      const action = { type: 'send_dingtalk_group_message', config: { destinationId: String(created.body.data.id), titleTemplate: 'd17 n8 plain', bodyTemplate: `d17 n8 plain {{record.${p.f.title}}} {{record.${p.f.formula}}}` } }
      const ruleId = await ruleOn(p, adminA, { name: 'd17 n8 plain', ...reminder(p), actions: [action] })
      try {
        const executionId = String((await fire(ruleId))[0].id)
        await query('UPDATE multitable_automation_executions SET error = $2 WHERE id = $1', [executionId, 'd17 n8 plain error'])
        const drop = await http(`/api/multitable/fields/${p.f.formula}`, adminA.token, { method: 'DELETE' })
        expect(drop.status, JSON.stringify(drop.body?.error)).toBe(200)
        const seen = [] as unknown[]
        for (const actor of [adminA, adminB, adminBClaimless]) {
          const detail = await runDetail(actor, executionId, '', namingB())
          const groups = await messagesOf(p, actor, ruleId, 'group')
          const message = groups.body?.data?.deliveries?.[0] as Record<string, unknown> | undefined
          seen.push({ error: detail.body?.error, step: detail.body?.steps?.[0]?.result !== null, content: String(message?.content ?? '').includes('d17 n8 plain row d17 n8 plain row'), withheld: detail.body?.textWithheld === true || message?.textWithheld === true })
        }
        const shown = { error: 'd17 n8 plain error', step: true, content: true, withheld: false }
        expect(seen).toEqual([shown, shown, shown])
      } finally {
        await disableRules([ruleId])
      }
    }, 300_000)

    it('N9 the messages of one DingTalk group: each is judged by the sheet of the rule that sent it; one whose rule is gone is withheld; a test message and an ordinary sheet\'s message stay; B\'s administrator reads its own', async () => {
      const m = await m2Of('d17 n9')
      const p = await plainOf('d17 n9 plain')
      const created = await http('/api/multitable/dingtalk-groups', adminB.token, {
        method: 'POST', body: { name: 'd17 n9 ' + m.x, webhookUrl: `https://oapi.dingtalk.com/robot/send?access_token=n9${m.x}`, scope: 'org', orgId: memberB.orgId },
      })
      expect(created.status, JSON.stringify(created.body?.error)).toBe(201)
      const destinationId = String(created.body.data.id)
      const message = (subject: string, body: string) => ({ type: 'send_dingtalk_group_message', config: { destinationId, titleTemplate: subject, bodyTemplate: body } })
      const ruleIds: string[] = []
      try {
        const values = `d17 n9 {{record.${m.f.formula}}}`
        ruleIds.push(await ruleOn(m, adminB, { name: 'd17 n9 m2', ...reminder(m), actions: [message('n9 m2', values)] }))
        ruleIds.push(await ruleOn(p, adminB, { name: 'd17 n9 plain', ...reminder(p), actions: [message('n9 plain', `d17 n9 {{record.${p.f.title}}}`)] }))
        const gone = await ruleOn(m, adminB, { name: 'd17 n9 gone', ...reminder(m), actions: [message('n9 gone', values)] })
        for (const ruleId of [...ruleIds, gone]) await fire(ruleId)
        const dropped = await http(`/api/multitable/sheets/${m.sheetId}/automations/${gone}`, adminB.token, { method: 'DELETE' })
        expect(dropped.status, JSON.stringify(dropped.body?.error)).toBe(200)
        await query(`INSERT INTO dingtalk_group_deliveries (id, destination_id, source_type, subject, content, success, initiated_by)
          VALUES ($1, $2, 'manual_test', 'n9 test', 'd17 n9 test message', true, $3)`, [`d17_n9_${m.x}`, destinationId, adminB.userId])
        const listFor = async (actor: Actor) => {
          const reply = await http(`/api/multitable/dingtalk-groups/${destinationId}/deliveries?orgId=${memberB.orgId}`, actor.token, { headers: namingB() })
          const rows = (reply.body?.data?.deliveries ?? []) as Array<Record<string, unknown>>
          return {
            status: reply.status, messages: rows.length, named: rows.filter((row) => named(row)).map((row) => row.subject).sort(),
            shown: rows.filter((row) => row.textWithheld !== true).map((row) => row.subject).sort(), withheld: rows.filter((row) => row.textWithheld === true).length,
          }
        }
        // Membership of the group's organization opens the list; the session's organization then decides about the texts.
        expect((await listFor(adminA)).status).toBe(403)
        await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [adminA.userId, memberB.orgId])
        const seen = { a: await listFor(adminA), noClaim: await listFor(adminBClaimless), b: await listFor(adminB) }
        d17Log('N9', seen)
        const others = { status: 200, messages: 4, named: [], shown: ['n9 plain', 'n9 test'], withheld: 2 }
        expect(seen).toEqual({ a: others, noClaim: others, b: { status: 200, messages: 4, named: ['n9 m2'], shown: ['n9 m2', 'n9 plain', 'n9 test'], withheld: 1 } })
      } finally {
        await query('DELETE FROM user_orgs WHERE user_id = $1 AND org_id = $2', [adminA.userId, memberB.orgId])
        await disableRules(ruleIds)
      }
    }, 300_000)

    /** A trigger that takes a signed request, and one such request. */
    const inboundSecret = () => 'd17-inbound-' + randomBytes(16).toString('hex')
    async function deliverInbound(ruleId: string, secret: string, body: Record<string, unknown>) {
      const { INBOUND_WEBHOOK_SIGNATURE_HEADER, INBOUND_WEBHOOK_TIMESTAMP_HEADER, signInboundWebhookBody } = await import('../../src/multitable/automation-inbound-webhook')
      const raw = Buffer.from(JSON.stringify(body))
      const seconds = Math.floor(Date.now() / 1000)
      return getAutomationServiceInstance()!.handleInboundWebhook(ruleId, raw, body, {
        [INBOUND_WEBHOOK_TIMESTAMP_HEADER]: String(seconds), [INBOUND_WEBHOOK_SIGNATURE_HEADER]: signInboundWebhookBody(raw, secret, seconds),
      })
    }

    it('N10 control, a run without a record: an inbound request\'s body is sent on whole and shown whole in the run detail, whoever saved the rule and whoever reads', async () => {
      const m = await m2Of('d17 n10')
      const tag = 'n10' + m.x
      const secret = inboundSecret()
      const ruleId = await ruleOn(m, adminA, { name: 'd17 n10 inbound', triggerType: 'webhook.received', triggerConfig: { secret }, actions: [webhook(tag)] })
      try {
        const body = { [m.f.formula]: 'd17 n10 value', order: 'd17 n10 order' }
        expect(await deliverInbound(ruleId, secret, body)).toMatchObject({ accepted: true })
        const runs = await waitForRows('SELECT id FROM multitable_automation_executions WHERE rule_id = $1', [ruleId])
        const details = await Promise.all([adminA, adminB, adminBClaimless].map((actor) => runDetail(actor, String(runs[0].id), '', namingB())))
        expect({
          sent: sentTo(tag).map((s) => (JSON.parse(s.body) as { data?: unknown }).data),
          details: details.map((detail) => ({ status: detail.status, data: detail.body?.triggerEvent?.data, withheld: detail.body?.textWithheld === true, step: detail.body?.steps?.[0]?.result !== null })),
        }).toEqual({ sent: [body], details: [adminA, adminB, adminBClaimless].map(() => ({ status: 200, data: body, withheld: false, step: true })) })
      } finally {
        await disableRules([ruleId])
      }
    }, 300_000)

    it('N10 a reminder run whose rule was later given an inbound trigger is still read by its stored event: A\'s administrator gets no value from the mirror, B\'s does', async () => {
      const m = await m2Of('d17 n10b')
      const ruleId = await ruleOn(m, adminB, { name: 'd17 n10 retyped', ...reminder(m), actions: [webhook('n10b' + m.x)] })
      try {
        const executionId = String((await fire(ruleId))[0].id)
        const retyped = await editRule(m, adminB, ruleId, { triggerType: 'webhook.received', triggerConfig: { secret: inboundSecret() } })
        expect(retyped.status, JSON.stringify(retyped.body?.error)).toBe(200)
        const detailA = await runDetail(adminA, executionId, '', namingB())
        const detailB = await runDetail(adminB, executionId)
        const seen = { a: { status: detailA.status, paths: namePaths(detailA.body, [m]), withheld: detailA.body?.textWithheld === true }, b: { status: detailB.status, named: namePaths(detailB.body, [m]).length > 0 } }
        d17Log('N10', seen)
        expect(seen).toEqual({ a: { status: 200, paths: [], withheld: true }, b: { status: 200, named: true } })
      } finally {
        await disableRules([ruleId])
      }
    }, 300_000)

    /** The account an actor receives DingTalk work notifications on. */
    async function linkDingTalk(actor: Actor, tag: string): Promise<string> {
      const integration = (await query(`INSERT INTO directory_integrations (org_id, provider, name, corp_id, config)
        VALUES ($1, 'dingtalk', $2, $3, '{"appKey":"d17_key"}'::jsonb) RETURNING id::text AS id`, [actor.orgId, 'd17 ' + tag, 'corp-' + tag])).rows[0].id
      const account = (await query(`INSERT INTO directory_accounts (integration_id, provider, corp_id, external_user_id, external_key, name, is_active)
        VALUES ($1::uuid, 'dingtalk', $2, $3, $4, $5, true) RETURNING id::text AS id`, [integration, 'corp-' + tag, 'dt_' + tag, 'dingtalk:dt_' + tag, 'd17 ' + tag])).rows[0].id
      await query("INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status) VALUES ($1::uuid, $2, 'linked')", [account, actor.userId])
      return 'dt_' + tag
    }

    it('N11 the notice about a failed group message goes to the person who created the rule, here A\'s administrator, after B\'s saved it: when a field of the record names the group, it names the field and no value; with a fixed group it holds the error', async () => {
      const m = await m2Of('d17 n11')
      const account = await linkDingTalk(adminA, 'n11' + m.x)
      const envKeys = ['DINGTALK_APP_KEY', 'DINGTALK_APP_SECRET', 'DINGTALK_AGENT_ID']
      const savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))
      const deps = (getAutomationServiceInstance() as unknown as { executor: { deps: Record<string, unknown> } }).executor.deps
      const seam = deps.fetchFn as (url: unknown, init?: { body?: unknown }) => Promise<Response>
      const realFetch = globalThis.fetch
      const outward: string[] = []
      const ruleIds: string[] = []
      try {
        for (const key of envKeys) process.env[key] = key === 'DINGTALK_AGENT_ID' ? '1' : 'd17_key'
        deps.fetchFn = async (url: unknown, init?: { body?: unknown }) => {
          await seam(url, init)
          return new Response('{"errcode":0,"errmsg":"ok","access_token":"d17_token","expires_in":7200,"task_id":1}', { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        // Whatever does not go through the executor's seam stays on this machine.
        globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
          const host = new URL(url instanceof Request ? url.url : String(url)).hostname
          if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) { outward.push(host); throw new Error('d17 n11: request refused') }
          return realFetch(url, init)
        }) as typeof fetch
        const stored = await storedRow(m.rowId)
        const seen: Record<string, unknown> = {}
        // No group has the stored text of M2's formula as its id; then one has the text of the formula over the rollup, and is
        // switched off; then a fixed one, also switched off.
        for (const [name, group, id, groupName] of [
          ['notFound', { destinationIdFieldPath: `record.${m.f.formula}` }],
          ['disabled', { destinationIdFieldPaths: [`record.${m.f.overRollup}`] }, String(stored?.[m.f.overRollup]), 'd17 n11 ' + employeeName],
          ['fixed', { destinationId: 'd17_n11_' + m.x }, 'd17_n11_' + m.x, 'd17 n11 fixed'],
        ] as Array<[string, Record<string, unknown>, string?, string?]>) {
          if (id) {
            await query(`INSERT INTO dingtalk_group_destinations (id, name, webhook_url, enabled, created_by, sheet_id)
              VALUES ($1, $2, 'https://oapi.dingtalk.com/robot/send?access_token=d17n11', false, $3, $4)`, [id, groupName, adminB.userId, m.sheetId])
          }
          const ruleId = await ruleOn(m, adminA, { name: 'd17 n11 ' + name, ...reminder(m), actions: [webhook('n11' + m.x)] })
          ruleIds.push(ruleId)
          const actions = [{ type: 'send_dingtalk_group_message', config: { ...group, titleTemplate: 'd17 n11', bodyTemplate: 'd17 n11' } }]
          const saves = [await edited(m, adminB, ruleId, { actions }), await edited(m, adminB, ruleId, { actions })]
          sent.length = 0
          await fire(ruleId)
          const [run] = (await query('SELECT id, status, error FROM multitable_automation_executions WHERE rule_id = $1', [ruleId])).rows as Array<Record<string, unknown>>
          const texts = sent.filter((s) => s.url.includes('corpconversation') && s.body.includes(account)).map((s) => String(JSON.parse(s.body).msg.markdown.text))
          const kept = (await query('SELECT local_user_id, status, content, error_message FROM dingtalk_person_deliveries WHERE automation_rule_id = $1', [ruleId])).rows as Array<Record<string, unknown>>
          const lastLine = (text: unknown) => String(text).split('\n').map((line) => line.trim()).filter(Boolean).at(-1)
          seen[name] = {
            saves, run: run.status, errorNamed: named(run.error), notices: texts.map(lastLine), named: named(texts) || named(kept),
            kept: kept.map((row) => ({ toA: row.local_user_id === adminA.userId, status: row.status, failure: row.error_message, error: lastLine(row.content) })),
            errorForB: (await runDetail(adminB, String(run.id), '', namingB())).body?.error === run.error,
          }
        }
        d17Log('N11', seen)
        const byField = (key: string) => `Error: The group of this message is named by the record (record.${m.f[key]}). The run of the rule holds the error.`
        const expected = (error: string, errorNamed: boolean) => ({
          saves: ['none', 'B'], run: 'failed', errorNamed, notices: [error], named: false, kept: [{ toA: true, status: 'success', failure: null, error }], errorForB: true,
        })
        expect({ seen, outward }).toEqual({
          seen: { notFound: expected(byField('formula'), true), disabled: expected(byField('overRollup'), true), fixed: expected('Error: DingTalk destinations are disabled: d17 n11 fixed', false) },
          outward: [],
        })
      } finally {
        globalThis.fetch = realFetch
        deps.fetchFn = seam
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
        await disableRules(ruleIds)
      }
    }, 300_000)

    it('N13 a real test run takes a record as the administrator who starts it reads it and sends what the organization recorded on the rule may read, at once, after a wait and after an approval; a condition on a field with values from the mirror skips it', async () => {
      const { ApprovalProductService } = await import('../../src/services/ApprovalProductService')
      const templateId = await approvalTemplate()
      const readers = [adminA.userId, adminB.userId]
      const outbound = process.env.AUTOMATION_CLASSB_OUTBOUND_ENABLED
      const m = await m2Of('d17 n13')
      const tag = (name: string) => `n13${name}${m.x}`
      const wait = { type: 'wait_for_callback', config: {} }
      const approval = {
        type: 'start_approval',
        config: { templateId, requester: { mode: 'rule_creator' }, formDataMapping: { byRecord: `d17 {{record.${m.f.title}}}`, byTrigger: `d17 {{trigger.data.${m.f.title}}}` } },
      }
      const onFormula = { conditions: { logic: 'and', conditions: [{ fieldId: m.f.formula, operator: 'contains', value: employeeName }] } }
      const ruleIds: string[] = []
      const runIds: Record<string, string> = {}
      const made = async (actor: Actor, name: string, extra: Record<string, unknown> = {}, first?: unknown) => {
        const ruleId = await ruleOn(m, actor, {
          name: 'd17 n13 ' + name, triggerType: 'record.updated', triggerConfig: {}, actions: [...(first ? [first] : []), webhook(tag(name))],
          ...(first ? { executionMode: 'workflow_job_v1' } : {}), ...extra,
        })
        ruleIds.push(ruleId)
        return ruleId
      }
      /** A real test run on the sheet's row: how it ended, the values from the mirror it was given, and what it sent. */
      const tried = async (actor: Actor, ruleId: string, name: string) => {
        const before = sentTo(tag(name)).length
        const reply = await http(`/api/multitable/sheets/${m.sheetId}/automations/${ruleId}/test`, actor.token, {
          method: 'POST', headers: namingB(),
          body: { mode: 'real_fire', confirmSideEffects: true, recordId: m.rowId, testRunOperationId: 'd17-n13-' + randomBytes(8).toString('hex') },
        })
        expect(reply.status, JSON.stringify(reply.body?.error)).toBe(200)
        runIds[name] = String(reply.body.id)
        return {
          run: reply.body.status, reasons: (reply.body.steps ?? []).map((step: { output?: { reason?: unknown } }) => step.output?.reason ?? null),
          given: keysNamed(m, reply.body.triggerEvent?.data), sends: bodiesOf(tag(name), m).slice(before),
        }
      }
      const resumed = async (name: string) => {
        const [waiting] = await waitForRows('SELECT resume_token FROM multitable_automation_suspensions WHERE execution_id = $1', [runIds[name]])
        const reply = await runResume(adminB, String(waiting?.resume_token), '', namingB())
        return { status: reply.status, sends: bodiesOf(tag(name), m) }
      }
      const approved = async (name: string) => {
        const [waiting] = await waitForRows('SELECT approval_instance_id FROM multitable_automation_approval_bridges WHERE execution_id = $1', [runIds[name]])
        await new ApprovalProductService().dispatchAction(String(waiting?.approval_instance_id), { action: 'approve', comment: 'go' } as never, { userId: memberA.userId, userName: memberA.userId } as never)
        const [ended] = await waitForRows("SELECT status FROM multitable_automation_executions WHERE id = $1 AND status <> 'running'", [runIds[name]])
        return { status: ended?.status ?? 'running', sends: bodiesOf(tag(name), m) }
      }
      try {
        // A real test run of a rule that sends is admitted only while its sends are recorded.
        process.env.AUTOMATION_CLASSB_OUTBOUND_ENABLED = 'true'
        await query("INSERT INTO user_permissions (user_id, permission_code) SELECT unnest($1::text[]), 'approvals:read' ON CONFLICT DO NOTHING", [readers])
        const ofB = await made(adminB, 'b')
        const seen = {
          atOnce: {
            ofAByB: await tried(adminB, await made(adminA, 'a'), 'a'),
            unrecordedByB: await tried(adminB, await made(adminBClaimless, 'none'), 'none'),
            conditionOfAByB: await tried(adminB, await made(adminA, 'cond', onFormula), 'cond'),
            ofBByB: await tried(adminB, ofB, 'b'),
            ofBByA: await tried(adminA, ofB, 'b'),
          },
          waiting: {
            waitOfA: await tried(adminB, await made(adminA, 'waita', {}, wait), 'waita'), waitOfB: await tried(adminB, await made(adminB, 'waitb', {}, wait), 'waitb'),
            approvalOfA: await tried(adminB, await made(adminA, 'appra', {}, approval), 'appra'), approvalOfB: await tried(adminB, await made(adminB, 'apprb', {}, approval), 'apprb'),
          },
          after: { waitOfA: await resumed('waita'), waitOfB: await resumed('waitb'), approvalOfA: await approved('appra'), approvalOfB: await approved('apprb') },
          // The run stores its event as it came; its view is the caller's.
          detail: {
            stored: keysNamed(m, (await query("SELECT trigger_event -> 'data' AS data FROM multitable_automation_executions WHERE id = $1", [runIds.a])).rows[0]?.data as Record<string, unknown>),
            forA: ((reply) => ({ status: reply.status, given: keysNamed(m, reply.body?.triggerEvent?.data) }))(await runDetail(adminA, runIds.a, '', namingB())),
            forB: ((reply) => ({ status: reply.status, given: keysNamed(m, reply.body?.triggerEvent?.data) }))(await runDetail(adminB, runIds.a, '', namingB())),
          },
        }
        d17Log('N13', seen)
        const values = ['formula', 'overRollup']
        const paused = { run: 'running', reasons: [], given: values, sends: [] }
        expect(seen).toEqual({
          atOnce: {
            ofAByB: { run: 'success', reasons: [null], given: values, sends: [{ named: [] }] },
            unrecordedByB: { run: 'success', reasons: [null], given: values, sends: [{ named: [] }] },
            conditionOfAByB: { run: 'skipped', reasons: [FIELD_REFUSED], given: values, sends: [] },
            ofBByB: { run: 'success', reasons: [null], given: values, sends: [{ named: values }] },
            ofBByA: { run: 'success', reasons: [null], given: [], sends: [{ named: [] }] },
          },
          waiting: { waitOfA: paused, waitOfB: paused, approvalOfA: paused, approvalOfB: paused },
          after: {
            waitOfA: { status: 200, sends: [{ named: [] }] }, waitOfB: { status: 200, sends: [{ named: values }] },
            approvalOfA: { status: 'success', sends: [{ named: [] }] }, approvalOfB: { status: 'success', sends: [{ named: values }] },
          },
          detail: { stored: values, forA: { status: 200, given: [] }, forB: { status: 200, given: values } },
        })
      } finally {
        if (outbound === undefined) delete process.env.AUTOMATION_CLASSB_OUTBOUND_ENABLED
        else process.env.AUTOMATION_CLASSB_OUTBOUND_ENABLED = outbound
        await disableRules(ruleIds)
        await query("DELETE FROM user_permissions WHERE user_id = ANY($1::text[]) AND permission_code = 'approvals:read'", [readers])
      }
    }, 300_000)

    it('N14 a rule of B\'s administrator that reads a connection by a row a person picks: its preview sends a plain field\'s value only, the write a person confirms starts rules like any edit, and its stored summary and a scheduled run hold no value of the row; the run is read by A\'s and B\'s administrators', async () => {
      const { registerConnectionCallPort } = await import('../../src/core/connection-call-port')
      const { readPickedRow } = await import('../../src/integration/automation-picked-row')
      const { toExecutorRule } = await import('../../src/multitable/automation-service')
      const { STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV } = await import('../../src/multitable/stock-preparation-manual-rows-gate')
      const flags = [
        'INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED', 'INTEGRATION_AUTOMATION_CALL_CONNECTION_SCHEDULE_ENABLED', 'AUTOMATION_STEP_OUTPUTS_ENABLED',
        'INTEGRATION_AUTOMATION_STEP_CONDITIONS_ENABLED', 'INTEGRATION_AUTOMATION_BRANCH_STEPS_ENABLED', 'INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED',
        STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV,
      ]
      const saved = flags.map((flag) => process.env[flag])
      const m = await m2Of('d17 n14')
      const [tag, tagA, tagB] = ['n14r' + m.x, 'n14a' + m.x, 'n14b' + m.x]
      const operation = { kind: 'read_source_config', configId: 'cfg_n14', workspaceId: null }
      const byKey = { ...operation, configId: 'cfg_n14_key' }
      const asked: Array<Record<string, unknown>> = []
      const unregister = registerConnectionCallPort('d17-n14', {
        describeRead: async ({ operation: { configId } }) => ({
          ok: true, systemId: 'sys_n14', requiredKind: 'data-source:sql-readonly', workspaceId: null, contentKey: 'content-n14', rowSource: 'adapter_records', columns: ['code'],
          ...(configId === byKey.configId ? { mode: 'single_record', requiredNamedInputs: ['key'] } : { mode: 'list_page', requiredNamedInputs: [] }),
        }),
        callRead: async (input) => {
          asked.push({ ...input.inputs })
          return { outcome: 'completed', reason: 'ok', capReached: false, complete: true, durationMs: 1, data: { columns: ['code'], rows: [{ code: 'n14 source' }] } }
        },
      } as never)
      const ruleIds: string[] = []
      try {
        for (const flag of flags) process.env[flag] = 'true'
        if (!(await query("SELECT to_regclass('integration_stock_prep_project_target') IS NOT NULL AS present")).rows[0].present) {
          await query(readFileSync(join(__dirname, '..', '..', 'migrations', '087_create_integration_stock_prep_project_target.sql'), 'utf8'))
        }
        await query(`INSERT INTO integration_stock_prep_project_target (id, tenant_id, project_no, sheet_id, object_id, status, created_by)
          VALUES ($1, $2, $3, $4, $5, 'active', 'd17')`, ['pt_' + m.x, memberB.orgId, 'P-' + m.x, m.sheetId, 'obj_' + m.x])
        const schedule = { triggerType: 'schedule.cron', triggerConfig: { cron: '0 6 1 1 *', timezone: 'UTC' } }
        const byRow = (fieldId: string, target: string) => ({
          name: 'd17 n14', ...schedule, enabled: false,
          actions: [{ type: 'call_connection', config: { operation: byKey, rowInput: { columns: { item: fieldId }, writeBack: { [target]: 'code' } }, inputs: { key: '{{row.item}}' } } }],
        })
        const create = (body: Record<string, unknown>) => http(`/api/multitable/sheets/${m.sheetId}/automations`, adminB.token, {
          method: 'POST', body: { ...body, actionType: 'call_connection', actionConfig: (body.actions as Array<{ config: unknown }>)[0].config }, headers: namingB(),
        })
        const refused = [(await create(byRow(m.f.formula, m.f.title))).status, (await create(byRow(m.f.title, m.f.formula))).status]
        const picking = await create(byRow(m.f.title, m.f.title))
        expect(picking.status, JSON.stringify(picking.body?.error)).toBe(200)
        ruleIds.push(String(picking.body.data.rule.id))
        // What the confirmed write starts: a rule of each organization's administrator on an edit of the sheet. The event of
        // an edit names the fields the person changed, here the plain one.
        const onEdit = { triggerType: 'record.updated', triggerConfig: {} }
        const editA = await ruleOn(m, adminA, { name: 'd17 n14 edit a', ...onEdit, actions: [webhook(tagA)] })
        const editB = await ruleOn(m, adminB, { name: 'd17 n14 edit b', ...onEdit, actions: [webhook(tagB)] })
        ruleIds.push(editA, editB)
        const preview = (actor: Actor, path = '', body: Record<string, unknown> = {}) =>
          http(`/api/multitable/sheets/${m.sheetId}/automations/${ruleIds[0]}/steps-preview${path}`, actor.token, {
            method: 'POST', body: { recordId: m.rowId, ...body }, headers: namingB(),
          })
        const [ofA, ofB] = [await preview(adminA), await preview(adminB)]
        const offer = ofB.body?.preview?.writeBack as { ready: boolean; recordVersion: number; digest: string; row: unknown; changes: unknown }
        const summary = (await query("SELECT * FROM multitable_automation_executions WHERE rule_id = $1 AND triggered_by = 'steps_preview'", [ruleIds[0]])).rows
        const confirmation = { recordVersion: offer?.recordVersion, digest: offer?.digest }
        const confirmed = [await preview(adminA, '/write-back', confirmation), await preview(adminB, '/write-back', confirmation)]
        const written = await storedRow(m.rowId)
        for (const ruleId of [editA, editB]) await waitForRows('SELECT id FROM multitable_automation_executions WHERE rule_id = $1 AND duration IS NOT NULL', [ruleId])

        // The mirror itself, or a column that reads it, gives no row to pick.
        const deps = createYidaSheetSourceHostDependencies()
        const picked = async (actor: Actor, sheetId: string, recordId: string, fieldId: string) => {
          const row = await readPickedRow({ user: { id: actor.userId, roles: ['admin'] }, authenticatedTenantId: actor.orgId, headers: {}, query: {}, body: {}, get: () => undefined } as unknown as Request,
            { sheetId, recordId, columns: { item: fieldId } }, deps)
          return row === null ? 'none' : named(row) ? 'names the employee' : 'plain'
        }
        const picks = async (actor: Actor) => ({
          mirror: await picked(actor, mirrorB.records, mirrorB.rowId, nameField), title: await picked(actor, m.sheetId, m.rowId, m.f.title),
          computed: [await picked(actor, m.sheetId, m.rowId, m.f.lookup), await picked(actor, m.sheetId, m.rowId, m.f.formula), await picked(actor, m.sheetId, m.rowId, m.f.overRollup)],
        })

        // A scheduled run: a read, a branch for a row whose formula has a value and one for what was read, and a message.
        const read = (stepKey: string, inputs: Record<string, unknown>) => ({ type: 'call_connection', config: { stepKey, operation: inputs.key === undefined ? operation : byKey, inputs } })
        const fork = {
          type: 'condition_branch',
          config: {
            branches: [
              { key: 'formula', conditions: { conjunction: 'AND', conditions: [{ fieldId: m.f.formula, operator: 'is_not_empty' }] }, actions: [] },
              { key: 'rows', conditions: { conjunction: 'AND', conditions: [{ fieldId: 'steps.list.output.count', operator: 'greater_than', value: 0 }] }, actions: [read('detail', { key: '{{steps.list.output.first.code}}' })] },
            ],
            defaultBranch: { key: 'nothing', actions: [] },
          },
        }
        const scheduled = await create({ name: 'd17 n14 run', ...schedule, executionMode: 'workflow_job_v1', actions: [read('list', {}), fork, webhook(tag)] })
        expect(scheduled.status, JSON.stringify(scheduled.body?.error)).toBe(200)
        const scheduledId = String(scheduled.body.data.rule.id)
        ruleIds.push(scheduledId)
        const ruleRow = (await query('SELECT * FROM automation_rules WHERE id = $1', [scheduledId])).rows[0]
        const run = await getAutomationServiceInstance()!.executeRule(toExecutorRule(ruleRow as never), { _triggeredBy: 'schedule' })
        const kept = {
          runs: (await query('SELECT * FROM multitable_automation_executions WHERE id = $1', [run.id])).rows,
          jobs: (await query('SELECT * FROM multitable_automation_jobs WHERE execution_id = $1', [run.id])).rows,
        }
        /** What a session reads of a stored run: the result of its first step and how many steps are listed. */
        const readBy = async (actor: Actor, executionId: string) => {
          const reply = await runDetail(actor, executionId, '', namingB())
          return { status: reply.status, withheld: reply.body?.textWithheld === true, reason: reply.body?.steps?.[0]?.result?.reason ?? null, steps: reply.body?.steps?.length, named: namePaths(reply.body) }
        }
        const holds = (value: unknown) => ({ mirror: named(value), row: JSON.stringify(value).includes('d17 n14 by B'), source: JSON.stringify(value).includes('n14 source') })
        const startedBy = (sentTag: string) => sentTo(sentTag).map((s) => {
          const { data } = JSON.parse(s.body) as { data?: Record<string, unknown> }
          return { title: data?.[m.f.title], named: keysNamed(m, data) }
        })
        const seen = {
          computedColumn: refused,
          preview: { A: ofA.status, B: { status: ofB.status, rows: ofB.body?.preview?.rows, row: offer?.row, changes: offer?.changes, named: named(ofB.body) } },
          confirmed: confirmed.map((reply) => [reply.status, named(reply.body)]),
          written: { title: written?.[m.f.title], named: keysNamed(m, written) },
          started: { A: startedBy(tagA), B: startedBy(tagB) },
          asked,
          summary: { rows: summary.length, event: summary[0]?.trigger_event ?? null, ...holds(summary) },
          picks: { A: await picks(adminA), B: await picks(adminB) },
          run: { status: run.status, branch: (run.steps[1]?.output as { selectedBranchKey?: unknown })?.selectedBranchKey, stored: kept.runs.length, jobs: kept.jobs.length, ...holds(kept), sent: sentTo(tag).length, sends: holds(sentTo(tag)) },
          views: {
            summary: { A: await readBy(adminA, String(summary[0]?.id)), B: await readBy(adminB, String(summary[0]?.id)) },
            run: { A: await readBy(adminA, run.id), B: await readBy(adminB, run.id), none: await readBy(adminBClaimless, run.id) },
          },
        }
        d17Log('N14', seen)
        const nothing = { mirror: false, row: false, source: false }
        const whole = { status: 200, withheld: false, reason: 'ok', named: [] }
        const computed = ['none', 'none', 'none']
        const title = { fieldId: m.f.title, value: 'd17 n14 by B' }
        expect(seen).toEqual({
          computedColumn: [400, 400],
          preview: { A: 403, B: { status: 200, rows: [{ code: 'n14 source' }], row: [title], changes: [{ fieldId: m.f.title, column: 'code', current: title.value, value: 'n14 source' }], named: false } },
          confirmed: [[403, false], [200, false]],
          written: { title: 'n14 source', named: expect.arrayContaining(['formula', 'overRollup']) },
          started: { A: [{ title: 'n14 source', named: [] }], B: [{ title: 'n14 source', named: [] }] },
          asked: [{ key: title.value }, { key: title.value }, {}, { key: 'n14 source' }],
          summary: { rows: 1, event: null, ...nothing },
          picks: { A: { mirror: 'none', title: 'plain', computed }, B: { mirror: 'names the employee', title: 'plain', computed } },
          run: { status: 'success', branch: 'rows', stored: 1, jobs: 4, ...nothing, sent: 1, sends: nothing },
          views: {
            summary: { A: { status: 200, withheld: true, reason: null, steps: 1, named: [] }, B: { ...whole, steps: 1 } },
            run: { A: { ...whole, steps: 4 }, B: { ...whole, steps: 4 }, none: { ...whole, steps: 4 } },
          },
        })
      } finally {
        flags.forEach((flag, i) => { if (saved[i] === undefined) delete process.env[flag]; else process.env[flag] = saved[i] })
        unregister()
        await disableRules(ruleIds)
        await query('DELETE FROM integration_stock_prep_project_target WHERE sheet_id = $1', [m.sheetId]).catch(() => undefined)
      }
    }, 300_000)

    it('switch off: A\'s administrator reads the run\'s values (one and two hops), its webhook, email, DingTalk message, approval and condition see them, a retry replays the dropped field\'s key, and a rule saved with the switch off sends them', async () => {
      await activate(false)
      const readers = [adminA.userId, adminB.userId]
      const ruleIds: string[] = []
      try {
        await query("INSERT INTO user_permissions (user_id, permission_code) SELECT unnest($1::text[]), 'approvals:read' ON CONFLICT DO NOTHING", [readers])
        const m = await m2Of('d17 off')
        const s = await sOf(m, 'd17 off s')
        const tag = 'off' + m.x
        const fields = `{{record.${m.f.formula}}} {{record.${m.f.overRollup}}}`
        const destination = await http('/api/multitable/dingtalk-groups', adminA.token, {
          method: 'POST', body: { name: 'd17 ' + tag, webhookUrl: `https://oapi.dingtalk.com/robot/send?access_token=g${tag}`, scope: 'sheet', sheetId: m.sheetId },
        })
        expect(destination.status, JSON.stringify(destination.body?.error)).toBe(201)
        const ruleId = await ruleOn(m, adminA, {
          name: 'd17 off', ...reminder(m),
          actions: [
            webhook(tag),
            { type: 'send_email', config: { recipients: [`${tag}@example.com`], subjectTemplate: `d17 ${tag} ${fields}`, bodyTemplate: `d17 ${tag} ${fields}` } },
            { type: 'send_dingtalk_group_message', config: { destinationId: String(destination.body.data.id), titleTemplate: `d17 g${tag}`, bodyTemplate: `d17 g${tag} ${fields}` } },
          ],
        })
        ruleIds.push(ruleId)
        const ruleCond = await ruleOn(m, adminA, {
          name: 'd17 off condition', ...reminder(m),
          conditions: { logic: 'and', conditions: [{ fieldId: m.f.formula, operator: 'contains', value: employeeName }] }, actions: [webhook('c' + tag)],
        })
        ruleIds.push(ruleCond)
        const ruleS = await ruleOn(s, adminA, { name: 'd17 off s', ...reminder(s), actions: [webhook('s' + tag)] })
        ruleIds.push(ruleS)
        const ruleApproval = await ruleOn(m, adminA, { name: 'd17 off approval', ...reminder(m), actions: [approvalAction(await approvalTemplate(), m)], executionMode: 'workflow_job_v1' })
        ruleIds.push(ruleApproval)
        const executionId = String((await fire(ruleId))[0].id)
        const condRuns = (await fire(ruleCond)).map((r) => r.status)
        const executionS = String((await fire(ruleS))[0].id)
        const approval = await approvalFormOf(ruleApproval)
        const detailA = await runDetail(adminA, executionId)
        const detailS = await runDetail(adminA, executionS)
        const drop = await http(`/api/multitable/fields/${m.f.formula}`, adminB.token, { method: 'DELETE' })
        expect(drop.status, JSON.stringify(drop.body?.error)).toBe(200)
        const afterDrop = await runDetail(adminA, executionId)
        await query("UPDATE multitable_automation_executions SET status = 'failed' WHERE id = $1", [executionId])
        const before = sentTo(tag).length
        const retry = await runRetry(adminA, executionId)
        const seen = {
          detailA: { status: detailA.status, named: namePaths(detailA.body, [m]).length > 0 },
          detailS: { status: detailS.status, named: namePaths(detailS.body, [s]).length > 0 },
          hooks: bodiesOf(tag, m).slice(0, 1),
          hookS: bodiesOf('s' + tag, s),
          mail: mails.filter((mail) => mail.subject.includes(tag)).map((mail) => ({ subject: named(mail.subject), content: named(mail.content) })).slice(0, 1),
          group: sentTo('g' + tag).map((sent) => named(sent.body)).slice(0, 1),
          approval,
          condition: { runs: condRuns, sends: sentTo('c' + tag).length },
          afterDrop: { status: afterDrop.status, droppedKey: Object.prototype.hasOwnProperty.call(afterDrop.body?.triggerEvent?.data ?? {}, m.f.formula) },
          retry: { status: retry.status, sends: bodiesOf(tag, m, 'formula').slice(before).filter((_, i) => i === 0) },
        }
        // A rule saved with the switch off, fired with it off: what probe 8 expects withheld once the switch is on.
        const savedOff = await ruleOn(m, adminB, { name: 'd17 off saved', ...reminder(m), actions: [webhook('v' + tag)] })
        ruleIds.push(savedOff)
        await fire(savedOff)
        d17Log('switch off', { ...seen, savedOff: bodiesOf('v' + tag, m) })
        expect({ ...seen, savedOff: bodiesOf('v' + tag, m) }).toEqual({
          detailA: { status: 200, named: true },
          detailS: { status: 200, named: true },
          hooks: [{ named: ['formula', 'overRollup'] }],
          hookS: [{ named: ['formula'] }],
          mail: [{ subject: true, content: true }],
          group: [true],
          approval: { runs: ['running'], instance: true, byRecord: true, byTrigger: true, row: true },
          condition: { runs: ['success'], sends: 1 },
          afterDrop: { status: 200, droppedKey: true },
          retry: { status: 200, sends: [{ named: ['formula', 'overRollup'], deletedKey: true }] },
          savedOff: [{ named: ['overRollup'] }],
        })
      } finally {
        await disableRules(ruleIds)
        await query("DELETE FROM user_permissions WHERE user_id = ANY($1::text[]) AND permission_code = 'approvals:read'", [readers])
        await activate(true)
      }
    }, 300_000)
  })
})
