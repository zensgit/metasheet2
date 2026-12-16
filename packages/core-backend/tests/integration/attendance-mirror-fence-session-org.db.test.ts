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
 *
 * Gates 3, 4 and 6 have no simple REST surface; they are called as functions, on the real pool, in the
 * server's process.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ResolvedRequestAccess } from '../../src/multitable/access'
import { resolveReadableSheetIds } from '../../src/multitable/permission-service'
import { getObjectFieldId, getObjectSheetId } from '../../src/multitable/provisioning'
import { resolveSheetCapabilitiesForUser } from '../../src/multitable/sheet-capabilities'
import {
  resolveRecordLinkTargetAuthOnQuery,
  resolveSheetCapabilitiesForUserOnQuery,
} from '../../src/services/approval-record-link-txn-auth'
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

async function mint(userId: string, orgId: string | null, role: 'viewer' | 'admin'): Promise<string> {
  const tenant = orgId === null ? '' : `&tenantId=${orgId}`
  const perms = role === 'admin' ? ADMIN_TOKEN_PERMS : MEMBER_TOKEN_PERMS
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
  })
})
