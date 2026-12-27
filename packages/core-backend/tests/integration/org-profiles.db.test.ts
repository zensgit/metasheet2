import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { lockSharedAccessSubjects } from '../../src/admin/platform-actor-authority'
import { AuditRepository } from '../../src/audit/AuditRepository'
import { authService, type User } from '../../src/auth/AuthService'
import { deriveUserAccessLockKey, USER_ACCESS_LOCK_NAMESPACE } from '../../src/auth/user-access-lock'
import { jwtAuthMiddleware } from '../../src/auth/jwt-middleware'
import { db } from '../../src/db/db'
import { runPackageMigration } from '../../src/db/package-migration-plan'
import * as orgProfilesMigration from '../../src/db/migrations/zzzz20261205140000_create_org_profiles'
import * as logosMigration from '../../src/db/migrations/zzzz20261208120000_create_org_profile_logos'
import { attendanceRosterRouter } from '../../src/routes/attendance-roster'
import { employeeDirectoryRouter } from '../../src/routes/employee-directory'
import { adminUsersRouter } from '../../src/routes/admin-users'
import { orgProfileRouter } from '../../src/routes/org-profile'
import { directoryPhoneGroups } from '../fixtures/directory-phone-groups'
import { LOGO_PNG, LOGO_JPEG } from '../fixtures/org-profile-logo'
import { usePinnedServer } from '../utils/pinned-server'

/**
 * Enterprise profile (org_profiles) — real PostgreSQL acceptance.
 *
 * The unit suites (tests/unit/org-profile-routes.test.ts, tests/unit/org-profile-text.test.ts) pin the
 * route logic against fakes. What only a real database can show is pinned here:
 *   - the migration: `up` preserves existing rows, `down` and a fresh `up` rebuild an empty table,
 *     and the CHECK constraints count characters as the application does. The rollback runs in a
 *     separate schema;
 *   - the membership SQL: `listActiveMembershipOrgIds` and the profile `ANY($1)` read return exactly the
 *     caller's active organizations, never another organization's profile; a disabled account has no
 *     active organization even where its membership rows are active;
 *   - the name suggestion: only an active DingTalk integration of the same organization is read, never a
 *     disabled one or another provider's, whatever names they carry;
 *   - the session organization: a token claim the user is not an active member of is dropped by the real
 *     `verifyToken`, and an `x-tenant-id` header never stands in for it (409, no default organization),
 *     also behind the global session gate, where authentication runs twice;
 *   - the write transaction: the account row and then the membership row are re-read `FOR SHARE` inside
 *     it. A deactivation or an account disable that is in flight when the write starts makes the write
 *     wait and then refuse (403, nothing written); an account disable that comes while the write is open
 *     waits for it. Two writers held at the same point with the same expected version produce exactly one
 *     success and one 409, for an update and for a create;
 *   - the audit row carries field names, never the texts.
 *
 * Tokens are real (`authService.createToken`) and are verified through the database path: they carry no
 * role or permission claims, so the development token-trust shortcut cannot apply, and it is switched off
 * here anyway. The administrator is one by the `users.role` claim; the `user_roles` path of the
 * administrator check is covered by the unit suites only. Synthetic identifiers only (org-alpha-*,
 * org-beta-*, org-gamma-*, org-delta-*, user-*-*), removed after the run; audit rows are append-only and
 * stay, and so do the per-user authorization version rows the users and user_orgs triggers write.
 *
 * Wiring: excluded from the no-DB default config (vitest.config.ts) and run as a whole file with
 * EXPECT_DB=1 by .github/workflows/org-profiles-realdb.yml.
 */
const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip

const itIfExpectDb = process.env.EXPECT_DB === '1' ? it : it.skip
itIfExpectDb('sentinel: EXPECT_DB lane must have DATABASE_URL (a DB-expected run must never skip-green)', () => {
  expect(process.env.DATABASE_URL).toBeTruthy()
})

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`
const ORG_A = `org-alpha-${RUN}`
const ORG_B = `org-beta-${RUN}`
const ORG_G = `org-gamma-${RUN}`
/** The organization of the account-lock cases, so that disabling their administrator touches no other case. */
const ORG_D = `org-delta-${RUN}`
const ORGS = [ORG_A, ORG_B, ORG_G, ORG_D]
const ADMIN = `user-admin-${RUN}`
const MEMBER = `user-member-${RUN}`
const OTHER = `user-other-${RUN}`
/** Administrator and only member of ORG_D; the account-lock cases disable and re-enable it. */
const ACCOUNT = `user-account-${RUN}`
/** A disabled account whose membership of ORG_A is active. */
const DISABLED = `user-disabled-${RUN}`
const USERS = [ADMIN, MEMBER, OTHER, ACCOUNT, DISABLED]
/** The schema the migration's `down` and repeated `up` run in. */
const MIGRATION_SCHEMA = `orgprof_migration_${RUN}`

type SessionClient = NonNullable<Parameters<typeof authService.resolveSessionTenantId>[2]>
type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>

const pinned = usePinnedServer()

let raw: Pool

function tokenFor(userId: string, role: string, tenantId?: string): string {
  const user = {
    id: userId,
    email: '',
    name: userId,
    role,
    permissions: [],
    created_at: new Date(),
    updated_at: new Date(),
    ...(tenantId ? { tenantId } : {}),
  } as User
  return authService.createToken(user)
}

/** `prefix` '' reaches the router directly; '/gated' reaches it behind the global session gate. */
function call(method: 'get' | 'put' | 'post' | 'delete', path: string, token: string, options: { headers?: Record<string, string>; body?: unknown; prefix?: string } = {}) {
  let pending = request(pinned.url())[method](`${options.prefix ?? ''}${path}`).set('Authorization', `Bearer ${token}`)
  for (const [name, value] of Object.entries(options.headers ?? {})) pending = pending.set(name, value)
  return options.body === undefined ? pending : pending.send(options.body as object)
}

async function storedProfile(orgId: string) {
  const result = await raw.query('SELECT name, short_name, version, updated_by FROM org_profiles WHERE org_id = $1', [orgId])
  return result.rows[0] ?? null
}

async function setMembership(userId: string, orgId: string, active: boolean) {
  await raw.query('UPDATE user_orgs SET is_active = $3 WHERE user_id = $1 AND org_id = $2', [userId, orgId, active])
}

/** The query surface of `client`, typed as the access-graph lock helpers and the membership function take it. */
function surfaceOf(client: PoolClient) {
  return { query: (text: string, params?: unknown[]) => client.query(text, params) }
}

/** Waits until at least `count` backends are blocked on a lock while running a statement containing `fragment`. */
async function waitForLockWaits(fragment: string, count = 1): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const result = await raw.query(
      `SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND position($1 in query) > 0`,
      [fragment],
    )
    if (result.rows[0].waiting >= count) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`fewer than ${count} backends waited on the expected lock`)
}

/**
 * Opens a transaction on a dedicated connection. `end` rolls back whatever is still open and releases the
 * connection; it may be called more than once, so a `finally` can always call it.
 */
async function sideTransaction(): Promise<{ client: PoolClient; end: () => Promise<void> }> {
  const client = await raw.connect()
  await client.query('BEGIN')
  let ended = false
  return {
    client,
    end: async () => {
      if (ended) return
      ended = true
      try {
        await client.query('ROLLBACK')
      } finally {
        client.release()
      }
    },
  }
}

/** The columns and every CHECK of org_profiles as `on` sees it, probed inside a transaction that is rolled back. */
async function expectTableShapeAndChecks(on: Pool): Promise<void> {
  const columns = await on.query(
    `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'org_profiles' ORDER BY ordinal_position`,
  )
  expect(columns.rows.map((c) => `${c.column_name}:${c.data_type}:${c.is_nullable}:${c.column_default ?? ''}`)).toEqual([
    'org_id:text:NO:', 'name:text:NO:', 'short_name:text:YES:', 'version:integer:NO:1',
    'created_at:timestamp with time zone:NO:now()', 'updated_at:timestamp with time zone:NO:now()', 'updated_by:text:YES:',
  ])
  const client = await on.connect()
  try {
    await client.query('BEGIN')
    const refused = async (q: Queryable, values: [string, string, string | null, number], constraint: string) => {
      await client.query('SAVEPOINT probe')
      await expect(
        q.query('INSERT INTO org_profiles (org_id, name, short_name, version) VALUES ($1, $2, $3, $4)', values),
      ).rejects.toMatchObject({ code: '23514', constraint })
      await client.query('ROLLBACK TO SAVEPOINT probe')
    }
    const probe = `org-check-${RUN}`
    await refused(client, ['', 'Org', null, 1], 'org_profiles_org_id_chk')
    await refused(client, [probe, '', null, 1], 'org_profiles_name_length_chk')
    await refused(client, [probe, 'a'.repeat(61), null, 1], 'org_profiles_name_length_chk')
    await refused(client, [probe, '\u{20000}'.repeat(61), null, 1], 'org_profiles_name_length_chk')
    await refused(client, [probe, 'Org', '', 1], 'org_profiles_short_name_length_chk')
    await refused(client, [probe, 'Org', 'b'.repeat(13), 1], 'org_profiles_short_name_length_chk')
    await refused(client, [probe, 'Org', null, 0], 'org_profiles_version_chk')
    // Sixty astral characters are 120 UTF-16 units and sixty characters: accepted, as by the application.
    await client.query(
      'INSERT INTO org_profiles (org_id, name, short_name, version) VALUES ($1, $2, $3, 1)',
      [probe, '\u{20000}'.repeat(60), '\u{1F600}'.repeat(12)],
    )
    await client.query('SAVEPOINT probe')
    await expect(
      client.query("INSERT INTO org_profiles (org_id, name) VALUES ($1, 'Org Duplicate')", [probe]),
    ).rejects.toMatchObject({ code: '23505', constraint: 'org_profiles_pkey' })
    await client.query('ROLLBACK TO SAVEPOINT probe')
  } finally {
    await client.query('ROLLBACK')
    client.release()
  }
}

describeIfDatabase('org_profiles on a real PostgreSQL', () => {
  beforeAll(async () => {
    vi.stubEnv('RBAC_TOKEN_TRUST', 'false')
    raw = new Pool({ connectionString: process.env.DATABASE_URL, max: 6 })
    // The audit table is partitioned by month; the running server creates the partitions, this suite does it
    // itself so the audit assertions below are not at the mercy of the calendar.
    expect(await new AuditRepository().ensurePartitionsForCurrentAndNextMonth()).toBe(true)
    const accounts = [[ADMIN, 'admin', true], [MEMBER, 'user', true], [OTHER, 'user', true], [ACCOUNT, 'admin', true], [DISABLED, 'user', false]] as const
    for (const [id, role, active] of accounts) {
      await raw.query(
        `INSERT INTO users (id, email, name, password_hash, role, is_active, activation_status, must_change_password, local_password_set)
         VALUES ($1, $2, $1, 'synthetic-not-a-hash', $3, $4, 'activated', false, true)`,
        [id, `${id}@example.invalid`, role, active],
      )
    }
    const memberships: Array<[string, string, boolean]> = [
      [ADMIN, ORG_A, true], [ADMIN, ORG_B, true],
      [MEMBER, ORG_A, true], [MEMBER, ORG_B, false],
      [OTHER, ORG_G, true],
      [ACCOUNT, ORG_D, true],
      [DISABLED, ORG_A, true],
    ]
    for (const [userId, orgId, active] of memberships) {
      await raw.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, $3)', [userId, orgId, active])
    }
    await raw.query("INSERT INTO org_profiles (org_id, name, short_name, updated_by) VALUES ($1, 'Org Gamma Ltd', 'Gamma', $2)", [ORG_G, OTHER])
    // ORG_A also has a disabled DingTalk integration and another provider's integration, each with a name of
    // its own: were either read, the names would disagree and no suggestion would be offered for ORG_A.
    const integrations: Array<[string, string, string, string, string]> = [
      [ORG_A, 'dingtalk', 'a', 'active', ' Org Alpha Corp '],
      [ORG_A, 'dingtalk', 'a-retired', 'disabled', 'Org Alpha Retired Corp'],
      [ORG_A, 'wecom', 'a-other', 'active', 'Org Alpha Other Provider'],
      [ORG_G, 'dingtalk', 'g', 'active', 'Org Gamma Corp'],
    ]
    for (const [orgId, provider, key, status, corpName] of integrations) {
      await raw.query(
        `INSERT INTO directory_integrations (org_id, provider, name, status, corp_id, config)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [orgId, provider, `synthetic-${RUN}-${key}`, status, `corp-${RUN}-${key}`, JSON.stringify({ corpName })],
      )
    }
    const app = express()
    app.use(express.json())
    // As in src/index.ts: the global session gate runs first, then the router's own authentication.
    app.use('/gated', jwtAuthMiddleware, orgProfileRouter())
    app.use('/api/attendance-admin/roster', attendanceRosterRouter())
    app.use(employeeDirectoryRouter(), adminUsersRouter(), orgProfileRouter())
    pinned.setApp(app)
  })

  afterAll(async () => {
    vi.unstubAllEnvs()
    if (!raw) return
    await raw.query(`DROP SCHEMA IF EXISTS ${MIGRATION_SCHEMA} CASCADE`)
    await raw.query('DELETE FROM directory_integrations WHERE org_id = ANY($1::text[])', [ORGS])
    await raw.query('DELETE FROM org_profiles WHERE org_id = ANY($1::text[])', [ORGS])
    await raw.query('DELETE FROM user_orgs WHERE user_id = ANY($1::text[])', [USERS])
    await raw.query('DELETE FROM users WHERE id = ANY($1::text[])', [USERS])
    await raw.end()
  })

  it('filters and counts roster members and applies a department edit to the shared profile', async () => {
    const path = '/api/attendance-admin/roster'
    const admin = tokenFor(ADMIN, 'admin', ORG_A)
    const member = tokenFor(MEMBER, 'user', ORG_A)
    const write = (token: string, id: string, expected: string | null, department: string | null) =>
      call('put', path + '/' + id + '/department', token, { body: { expected, department } })
    expect((await call('get', path, member)).status).toBe(403)
    expect((await call('get', path + '?unassigned=maybe', admin)).body.error.code).toBe('INVALID_ROSTER_QUERY')
    expect((await call('get', path + '?orgId=' + ORG_G, admin)).status).toBe(400)
    expect((await write(admin, MEMBER, null, ' ')).body.error.code).toBe('INVALID_DEPARTMENT')
    expect((await write(admin, MEMBER, '其他', '组\u007f别')).status).toBe(400)
    const first = await call('get', path + '?unassigned=true', admin)
    expect(first.status).toBe(200)
    expect(first.body.data.groups).toEqual([{ department: null, count: 2 }])
    expect(first.body.data.total).toBe(2)
    expect((await write(admin, OTHER, null, '设计部')).status).toBe(404)
    expect((await write(member, MEMBER, null, '设计部')).status).toBe(403)
    expect((await write(admin, MEMBER, null, '设计部')).status).toBe(200)
    expect((await write(admin, MEMBER, null, '其他')).status).toBe(409)
    const cards = await call('get', '/api/employee-directory?department=' + encodeURIComponent('设计部'), member)
    expect(cards.body.data.items.map((item: { id: string }) => item.id)).toEqual([MEMBER])
    const profile = await call('get', '/api/admin/users/' + MEMBER + '/access', admin)
    expect(profile.status).toBe(200)
    expect(profile.body.data.user.department).toBe('设计部')
    const filtered = await call('get', path + '?q=' + MEMBER, admin)
    expect(filtered.body.data.total).toBe(1)
    expect(filtered.body.data.groups).toEqual([{ department: null, count: 1 }, { department: '设计部', count: 1 }])
    expect(filtered.body.data.items[0].department).toBe('设计部')
    expect((await write(admin, MEMBER, '设计部', null)).status).toBe(200)
    const audit = await raw.query(
      `SELECT action_details FROM audit_logs WHERE resource_type='attendance-roster-department'
        AND resource_id=$1 AND action_details->>'adminUserId'=$2`,
      [MEMBER, ADMIN],
    )
    expect(audit.rows).toEqual([
      { action_details: { adminUserId: ADMIN, orgId: ORG_A } },
      { action_details: { adminUserId: ADMIN, orgId: ORG_A } },
    ])
    await raw.query("UPDATE users SET role='disabled' WHERE id=$1", [MEMBER])
    try {
      const hidden = await call('get', path + '?q=' + MEMBER, admin)
      expect(hidden.body.data.items).toEqual([])
      expect(hidden.body.data.groups).toEqual([{ department: null, count: 1 }])
      expect((await write(admin, MEMBER, null, '其他')).status).toBe(404)
    } finally {
      await raw.query("UPDATE users SET role='user' WHERE id=$1", [MEMBER])
    }
  })

  it('requires a separate live edit grant for a delegated roster maintainer', async () => {
    const path = '/api/attendance-admin/roster'
    const token = tokenFor(MEMBER, 'user', ORG_A)
    const role = 'roster-test-' + RUN
    const save = (id: string, expected: string | null, department: string | null) =>
      call('put', path + '/' + id + '/department', token, { body: { expected, department } })
    await raw.query('INSERT INTO roles(id,name) VALUES ($1,$1)', [role])
    try {
      await raw.query("INSERT INTO role_permissions(role_id,permission_code) VALUES ($1,'attendance:admin')", [role])
      await raw.query('INSERT INTO user_roles(user_id,role_id) VALUES ($1,$2)', [MEMBER,role])
      await raw.query("INSERT INTO user_namespace_admissions(user_id,namespace,enabled,source) VALUES ($1,'attendance',true,'platform_admin')", [MEMBER])
      expect((await call('get', path, token)).status).toBe(200)
      expect((await save(MEMBER, null, '维修')).status).toBe(403)
      await raw.query("INSERT INTO role_permissions(role_id,permission_code) VALUES ($1,'attendance:roster-edit')", [role])
      expect((await save(MEMBER, null, '维修')).status).toBe(200)
      expect((await save(ADMIN, null, '维修')).status).toBe(403)
      expect((await save(OTHER, null, '维修')).status).toBe(404)
      expect((await save(MEMBER, '维修', null)).status).toBe(200)

      // Neither a new organization nor a revoked permission can be missed while waiting.
      for (const change of ['membership', 'permission']) {
        const writer = await sideTransaction()
        try {
          await writer.client.query('SELECT pg_advisory_xact_lock($1::int4, $2::int4)', [
            USER_ACCESS_LOCK_NAMESPACE, deriveUserAccessLockKey(MEMBER),
          ])
          const pending = save(MEMBER, null, '质检').then(response => response.status)
          await waitForLockWaits('pg_advisory_xact_lock(')
          if (change === 'membership') {
            await writer.client.query('UPDATE user_orgs SET is_active = true WHERE user_id=$1 AND org_id=$2', [MEMBER, ORG_B])
          } else {
            await writer.client.query("DELETE FROM role_permissions WHERE role_id=$1 AND permission_code='attendance:admin'", [role])
          }
          await writer.client.query('COMMIT')
          expect(await pending, change).toBe(403)
          expect((await raw.query('SELECT department FROM users WHERE id=$1', [MEMBER])).rows).toEqual([{ department: null }])
        } finally {
          await writer.end()
          await setMembership(MEMBER, ORG_B, false)
        }
      }
    } finally {
      await raw.query("DELETE FROM user_namespace_admissions WHERE user_id=$1 AND namespace='attendance'", [MEMBER])
      await raw.query('DELETE FROM user_roles WHERE role_id=$1', [role])
      await raw.query('DELETE FROM role_permissions WHERE role_id=$1', [role])
      await raw.query('DELETE FROM roles WHERE id=$1', [role])
    }
  })

  it('lists a newly provisioned colleague only for active members of their organization', async () => {
    const dir = '/api/employee-directory'
    const admin = tokenFor(ADMIN, 'admin', ORG_A)
    const member = tokenFor(MEMBER, 'user', ORG_A)
    const outsider = tokenFor(OTHER, 'user', ORG_G)
    const label = '装配-' + RUN
    const created = await call('post', '/api/admin/users', admin, { body: {
      name: '测试同事', username: 'worker-' + RUN, position: '质检', department: label,
      attendanceOrgId: ORG_A, admissionNamespaces: [],
    } })
    expect(created.status).toBe(200)
    const id = created.body.data.user.id
    try {
      const read = (token: string) => call('get', dir + '?q=' + encodeURIComponent('质检') + '&department=' + encodeURIComponent(label), token)
      const card = { id, name: '测试同事', department: label, position: '质检', workEmail: null }
      const found = await read(member)
      expect(found.status).toBe(200)
      expect(found.headers['cache-control']).toContain('no-store')
      expect(found.body.data.items).toEqual([card])
      expect(found.body.data.canPublish).toBe(false)
      const foreign = await read(outsider)
      expect(foreign.body.data.items).toEqual([])
      expect(foreign.body.data.departments).not.toContain(label)
      const write = (token: string, expected: string | null, workEmail: string | null) =>
        call('put', dir + '/' + id + '/work-email', token, { body: { expected, workEmail } })
      const address = 'work@example.test'
      expect((await write(admin, null, 'invalid')).status).toBe(400)
      expect((await write(admin, address, 'work\u001f@example.test')).status).toBe(400)
      expect((await write(member, null, address)).status).toBe(403)
      expect((await write(tokenFor(ADMIN, 'admin', ORG_B), null, address)).status).toBe(404)
      expect((await write(admin, null, address)).status).toBe(200)
      expect((await read(member)).body.data.items).toEqual([{ ...card, workEmail: address }])
      // Membership in a second organization does not publish the first organization's address there.
      await raw.query('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES ($1,$2,true)', [id, ORG_B])
      expect((await read(tokenFor(ADMIN, 'admin', ORG_B))).body.data.items).toEqual([card])
      expect((await write(admin, null, 'other@example.test')).status).toBe(409)
      await raw.query("UPDATE users SET role='disabled' WHERE id=$1", [id])
      const hidden = await read(member)
      expect(hidden.body.data.items).toEqual([])
      expect(hidden.body.data.departments).not.toContain(label)
      expect((await write(admin, address, null)).status).toBe(404)
      await raw.query("UPDATE users SET role='user' WHERE id=$1", [id])
      expect((await write(admin, address, null)).status).toBe(200)
      const audit = await raw.query(
        "SELECT action_details FROM audit_logs WHERE resource_type='directory-work-email' AND resource_id=$1 ORDER BY id",
        [id],
      )
      expect(audit.rows).toEqual([
        { action_details: { adminUserId: ADMIN, orgId: ORG_A, published: true } },
        { action_details: { adminUserId: ADMIN, orgId: ORG_A, published: false } },
      ])
      expect((await read(member)).body.data.items).toEqual([card])
      await raw.query('UPDATE users SET is_active=false WHERE id=$1', [id])
      expect((await read(member)).body.data.items).toEqual([])
      await raw.query('UPDATE users SET is_active=true WHERE id=$1', [id])
      await raw.query('UPDATE user_orgs SET is_active=false WHERE user_id=$1 AND org_id=$2', [id, ORG_A])
      expect((await read(member)).body.data.items).toEqual([])
      expect((await call('get', dir + '?orgId=other', member)).status).toBe(400)
    } finally {
      await raw.query('DELETE FROM user_orgs WHERE user_id=$1', [id])
      await raw.query('DELETE FROM users WHERE id=$1', [id])
    }
  })

  describe('organization directory phone visibility', () => {
    const org = `org-phone-${RUN}`
    const flag = 'EMPLOYEE_DIRECTORY_PHONE_ENABLED'
    const dir = '/api/employee-directory'
    const path = dir + '/phone-settings'
    const phone = '+12025550177'
    const card = { id: ADMIN, name: ADMIN, department: null, position: null, workEmail: null }
    let admin: string
    let member: string

    beforeEach(async () => {
      vi.stubEnv(flag, 'true')
      await raw.query('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES ($1,$5,true),($2,$5,true),($3,$5,true),($4,$5,true)',
        [ADMIN, MEMBER, ACCOUNT, DISABLED, org])
      admin = tokenFor(ADMIN, 'admin', org)
      member = tokenFor(MEMBER, 'user', org)
    })

    afterEach(async () => {
      vi.stubEnv(flag, undefined)
      await raw.query('DELETE FROM user_orgs WHERE org_id=$1', [org])
      await raw.query('DELETE FROM directory_phone_changes WHERE org_id=$1', [org])
      await raw.query('DELETE FROM directory_phone_policies WHERE org_id=$1', [org])
      await raw.query('UPDATE users SET mobile=NULL WHERE id=$1', [ADMIN])
    })

    const read = async (token: string, q = ADMIN) =>
      (await call('get', dir + '?q=' + encodeURIComponent(q), token).expect(200)).body.data
    const settings = async (id?: string) =>
      (await call('get', id ? path + '?memberId=' + id : path, admin).expect(200)).body.data
    const preview = async (body: object, token = admin) => {
      const res = await call('post', path + '/preview', token, { body }).expect(200)
      expect(res.headers['cache-control']).toContain('no-store')
      expect(res.text).not.toContain(phone)
      expect(res.body.data.proof).toMatch(/^[a-f0-9]{64}$/)
      return res.body.data
    }
    const save = async (body: { version: number } & Record<string, unknown>) => {
      const result = await preview(body)
      const res = await call('put', path, admin, { body: { ...body, proof: result.proof } }).expect(200)
      expect(res.body.data).toEqual({ saved: true, version: body.version + 1 })
      return result
    }

    describe('department, role and manager visibility', () => {
      const fixture = directoryPhoneGroups(org)
      const all = { kind: 'all' }
      const sales = { kind: 'department', id: fixture.sales }
      const support = { kind: 'department', id: fixture.support }
      const role = (...members: string[]) => ({ kind: 'role', id: fixture.role, members })
      const full = { ...all, level: 'full' }
      const same = { kind: 'sameDepartment', level: 'full' }
      const group = (owner: object, ...viewers: object[]) => ({ owner, viewers, other: 'hidden' })
      const scope = path + '?scope=groups'
      const groups = async () => (await call('get', scope, admin).expect(200)).body.data
      const visible = { ...card, phone: { level: 'full', value: phone } }
      const masked = { ...card, phone: { level: 'masked', value: '*** **** 0177' } }
      let colleague: string

      beforeEach(async () => {
        await fixture.seed(raw, ADMIN, MEMBER, ACCOUNT, OTHER, DISABLED)
        colleague = tokenFor(ACCOUNT, 'admin', org)
        await save({ version: 0, memberId: ADMIN, phone, rule: null })
      })

      afterEach(async () => { await fixture.cleanup(raw) })

      it('scopes the catalogue to active local departments and current organization role holders', async () => {
        const data = await groups()
        // Earlier provisioning cases can legitimately add other roles to these same users.
        const roles = data.roles.filter((entry: { id: string }) => entry.id === fixture.role)
        expect({ ...data, roles }).toEqual({
          version: 1, groups: [], unresolved: expect.any(Number),
          departments: expect.arrayContaining([{ id: fixture.sales, name: 'Sales' }, { id: fixture.support, name: 'Support' }]),
          roles: [{ id: fixture.role, name: fixture.role, members: expect.arrayContaining(
            [ADMIN, MEMBER, ACCOUNT].map(id => ({ id, name: id })),
          ) }],
        })
        expect(data.departments).toHaveLength(2)
        expect(roles[0].members).toHaveLength(3)
        expect(JSON.stringify(data)).not.toContain(phone)
      })

      it('rejects forged scope, unknown enums, malformed selectors and foreign or inactive references', async () => {
        const body = { version: 1, groups: [group(sales, same)] }
        await call('get', scope, member).expect(403)
        await call('get', scope + '&memberId=' + ADMIN, admin).expect(400)
        await call('post', path + '/preview', member, { body }).expect(403)
        const { proof } = await preview(body)
        await call('put', path, member, { body: { ...body, proof } }).expect(403)
        await call('put', path, admin, { body: { ...body, proof, groups: [] } }).expect(409)
        for (const invalid of [
          [group({ kind: 'manager' }, full)], [group(all, { kind: 'job', level: 'full' })],
          [group({ ...sales, id: 'Sales' }, full)], [group({ kind: 'sameDepartment' }, full)],
          [group(all, { ...same, level: 'public' })], [{ ...group(all, full), other: 'public' }],
          [group({ ...sales, orgId: ORG_B }, full)], [group(all)], [group(all, ...Array(11).fill(full))],
          [group({ kind: 'role', id: fixture.role }, full)], [group(role(), full)],
          [group(role(MEMBER, MEMBER), full)], [group(role(...Array.from({ length: 101 }, (_, i) => 'u-' + i)), full)],
          Array(21).fill(group(all, full)),
        ]) {
          await call('post', path + '/preview', admin, { body: { version: 1, groups: invalid } }).expect(400)
        }
        const foreign = { ...sales, id: fixture.foreignSales }
        await raw.query('DELETE FROM user_roles WHERE role_id=$1 AND user_id=$2', [fixture.role, ACCOUNT])
        for (const invalid of [foreign, role(OTHER), role(DISABLED), role(ACCOUNT)]) {
          for (const rule of [group(invalid, full), group(all, { ...invalid, level: 'full' })]) {
            await call('post', path + '/preview', admin, { body: { version: 1, groups: [rule] } }).expect(404)
          }
        }
        expect((await groups()).groups).toEqual([])
      })

      it('uses current primary departments for both sides and drops withdrawn phones immediately', async () => {
        const rules = [group(sales, same, { ...support, level: 'masked' })]
        await save({ version: 1, groups: rules })
        expect((await groups()).groups).toEqual(rules)
        expect((await read(member)).items).toEqual([visible])
        expect((await read(colleague)).items).toEqual([masked])
        await fixture.assign(raw, MEMBER, fixture.sales, false)
        await fixture.assign(raw, MEMBER, fixture.support)
        expect((await read(member)).items).toEqual([masked])
        await fixture.assign(raw, ADMIN, fixture.sales, false)
        await fixture.assign(raw, ADMIN, fixture.support)
        expect((await read(member)).items).toEqual([card])
        await save({ version: 2, groups: [group(support, same)] })
        expect((await read(member)).items).toEqual([visible])
        await fixture.assign(raw, MEMBER, fixture.support, false)
        expect((await groups()).unresolved).toBeGreaterThan(0)
        await save({ version: 3, memberId: ADMIN, phone: null, rule: null })
        expect((await read(member)).items).toEqual([card])
        const audit = await raw.query('SELECT operation, member_id FROM directory_phone_changes WHERE org_id=$1 AND version=2', [org])
        expect(audit.rows).toEqual([{ operation: 'groups', member_id: null }])
      })

      it('binds the proof to actual relationships even when two viewers trade places with equal counts', async () => {
        const body = { version: 1, groups: [group(all, same)] }
        const initial = await preview(body)
        await fixture.assign(raw, MEMBER, fixture.sales, false)
        await fixture.assign(raw, MEMBER, fixture.support)
        await fixture.assign(raw, ACCOUNT, fixture.support, false)
        await fixture.assign(raw, ACCOUNT, fixture.sales, true, true)
        const replacement = await preview(body)
        expect(replacement).toEqual({ ...initial, proof: expect.any(String) })
        expect(replacement.proof).not.toEqual(initial.proof)
        await call('put', path, admin, { body: { ...body, proof: initial.proof } }).expect(409)
        expect(await groups()).toMatchObject({ version: 1, groups: [] })
        await call('put', path, admin, { body: { ...body, proof: replacement.proof } }).expect(200)
        expect((await read(member)).items).toEqual([card])
        expect((await read(colleague)).items).toEqual([visible])
      })

      it('requires one non-self manager whose own unique primary department matches the owner', async () => {
        await save({ version: 1, defaultLevel: 'full' })
        await save({ version: 2, groups: [group(all, { kind: 'manager', level: 'full' })] })
        // An unpublished manager without their own supervisor does not affect any card.
        expect((await groups()).unresolved).toBe(0)
        expect((await read(member)).items).toEqual([visible])
        await fixture.assign(raw, ACCOUNT, fixture.support, false)
        await fixture.assign(raw, ACCOUNT, fixture.sales, true, true)
        expect((await read(member)).items).toEqual([card])
        expect((await read(colleague)).items).toEqual([card])
        await fixture.assign(raw, MEMBER, fixture.sales, true, false)
        await fixture.assign(raw, ACCOUNT, fixture.sales, false, true)
        await fixture.assign(raw, ACCOUNT, fixture.support)
        expect((await read(colleague)).items).toEqual([card])
        await fixture.assign(raw, ACCOUNT, fixture.sales, false, false)
        await fixture.assign(raw, ADMIN, fixture.sales, true, true)
        expect((await read(admin)).items).toEqual([card])
        await fixture.assign(raw, ADMIN, fixture.sales, true, false)
        expect((await read(member)).items).toEqual([card])
        expect((await groups()).unresolved).toBeGreaterThan(0)
      })

      it('hides on ambiguous primary assignments, missing local authority or disabled directories despite a full default', async () => {
        await save({ version: 1, defaultLevel: 'full' })
        await save({ version: 2, groups: [group(sales, same)] })
        expect((await read(member)).items).toEqual([visible])
        await fixture.assign(raw, MEMBER, fixture.support)
        expect((await read(member)).items).toEqual([card])
        await fixture.assign(raw, MEMBER, fixture.support, false)
        await fixture.assign(raw, ADMIN, fixture.support)
        expect((await read(member)).items).toEqual([card])
        await fixture.assign(raw, ADMIN, fixture.support, false)
        await fixture.assign(raw, ADMIN, fixture.sales, false)
        expect((await read(member)).items).toEqual([card])
        expect((await groups()).unresolved).toBeGreaterThan(0)
        await fixture.assign(raw, ADMIN, fixture.sales)
        expect((await read(member)).items).toEqual([visible])
        await raw.query('UPDATE directory_accounts SET external_user_id=$3 WHERE integration_id=$1 AND external_user_id=$2',
          [fixture.local, MEMBER, OTHER])
        expect((await read(member)).items).toEqual([card])
        await raw.query('UPDATE directory_accounts SET external_user_id=$3 WHERE integration_id=$1 AND external_user_id=$2',
          [fixture.local, OTHER, MEMBER])
        expect((await read(member)).items).toEqual([visible])
        await raw.query("UPDATE directory_integrations SET status='disabled' WHERE id=$1", [fixture.local])
        expect((await read(member)).items).toEqual([card])
        expect((await groups()).unresolved).toBeGreaterThan(0)
      })

      it('checks explicit role selections for both sides and refuses stale grants or a departed colleague', async () => {
        await save({ version: 1, defaultLevel: 'full' })
        const rules = [group(role(ADMIN), { ...role(MEMBER), level: 'full' })]
        await save({ version: 2, groups: rules })
        expect((await read(member)).items).toEqual([visible])
        expect((await read(colleague)).items).toEqual([card])
        expect((await read(admin)).items).toEqual([card])
        const body = { version: 3, groups: rules }
        const { proof } = await preview(body)
        await raw.query('DELETE FROM user_roles WHERE role_id=$1 AND user_id=$2', [fixture.role, MEMBER])
        await call('put', path, admin, { body: { ...body, proof } }).expect(409)
        expect((await read(member)).items).toEqual([card])
        expect((await groups()).unresolved).toBeGreaterThan(0)
        await raw.query('INSERT INTO user_roles(user_id, role_id) VALUES ($1, $2)', [MEMBER, fixture.role])
        expect((await read(member)).items).toEqual([card])
        await call('put', path, admin, { body: { ...body, proof } }).expect(409)
        await save(body)
        expect((await read(member)).items).toEqual([visible])
        // The directory synchronizer can attempt an upsert even when enrollment stays active.
        await raw.query(`INSERT INTO user_orgs (user_id,org_id,is_active) VALUES ($1,$2,true)
          ON CONFLICT (user_id,org_id) DO UPDATE SET is_active=true WHERE user_orgs.is_active IS DISTINCT FROM true`,
        [MEMBER, org])
        expect((await read(member)).items).toEqual([visible])
        const next = { version: 4, groups: rules }
        const old = await preview(next)
        // Neither an unchanged status nor activity in another organization changes this grant.
        await setMembership(MEMBER, org, true)
        await setMembership(MEMBER, ORG_B, true)
        await setMembership(MEMBER, ORG_B, false)
        expect(await preview(next)).toEqual(old)
        expect((await read(member)).items).toEqual([visible])
        await setMembership(MEMBER, org, false)
        await call('get', dir, member).expect(409)
        await setMembership(MEMBER, org, true)
        expect((await read(member)).items).toEqual([card])
        await call('put', path, admin, { body: { ...next, proof: old.proof } }).expect(409)
        expect((await groups()).roles).toContainEqual(expect.objectContaining({
          id: fixture.role, members: expect.arrayContaining([{ id: MEMBER, name: MEMBER, needsReview: true }]),
        }))
        expect((await save(next)).reconfirm).toBe(1)
        expect((await read(member)).items).toEqual([visible])
      })

      it('does not treat a revoked owner role as a non-match that restores a broader organization default', async () => {
        await save({ version: 1, defaultLevel: 'full' })
        await save({ version: 2, groups: [group(role(ACCOUNT), { ...all, level: 'masked' })] })
        expect((await read(member)).items).toEqual([visible])
        await save({ version: 3, groups: [group(role(ADMIN), { ...all, level: 'masked' })] })
        // Older readers only know default_level. A rolling upgrade must not expose inherited numbers.
        const legacy = await raw.query('SELECT default_level FROM directory_phone_policies WHERE org_id=$1', [org])
        expect(legacy.rows).toEqual([{ default_level: 'hidden' }])
        expect((await settings()).defaultLevel).toBe('full')
        expect((await read(member)).items).toEqual([masked])
        await raw.query('DELETE FROM user_roles WHERE role_id=$1 AND user_id=$2', [fixture.role, ADMIN])
        expect((await read(member)).items).toEqual([card])
        expect((await groups()).unresolved).toBeGreaterThan(0)
      })

      it('takes the strictest overlapping row and rule, while personal exceptions override both', async () => {
        const rules = [group(role(ADMIN), { ...role(MEMBER), level: 'masked' }, full), group(sales, full)]
        const result = await save({ version: 1, groups: rules })
        expect(result.conflicts).toBeGreaterThan(0)
        expect((await read(member)).items).toEqual([masked])
        expect((await read(colleague)).items).toEqual([visible])
        await save({ version: 2, memberId: ADMIN, rule: { viewers: [], other: 'hidden' } })
        expect((await read(member)).items).toEqual([card])
        expect(await preview({ version: 3, groups: [] })).toMatchObject({ expanded: 0, reduced: 0, full: 0, masked: 0, hidden: 0 })
        const restored = await save({ version: 3, memberId: ADMIN, rule: null, viewerId: MEMBER })
        expect(restored.viewerLevel).toBe('masked')
        expect((await read(member)).items).toEqual([masked])
        await save({ version: 4, groups: [] })
        expect((await read(member)).items).toEqual([card])
      })

      it('reports an empty intersection of same-priority restrictions and hides the card number from everyone', async () => {
        const rules = [group(all, { ...sales, level: 'full' }), group(all, { ...support, level: 'full' })]
        await save({ version: 1, defaultLevel: 'full' })
        const result = await save({ version: 2, groups: rules })
        expect(result).toMatchObject({ empty: 1, reduced: 3, full: 0, masked: 0, hidden: 3 })
        for (const token of [admin, member, colleague]) expect((await read(token)).items).toEqual([card])
      })
    })

    it('never derives a directory phone from login and preserves the original response with the switch off', async () => {
      await raw.query("UPDATE users SET mobile='+12025550178' WHERE id=$1", [ADMIN])
      const { version } = await settings()
      expect(await settings(ADMIN)).toEqual({ version, defaultLevel: 'hidden', published: false, rule: null })
      expect((await read(admin)).canManagePhone).toBe(true)
      await save({ version, defaultLevel: 'full' })
      expect((await read(member)).items).toEqual([card])
      await save({ version: version + 1, memberId: ADMIN, phone, rule: null })
      expect((await read(member)).items).toEqual([{ ...card, phone: { level: 'full', value: phone } }])
      expect((await read(member, phone)).items).toEqual([])
      expect((await read(tokenFor(ADMIN, 'admin', ORG_B))).items).toEqual([card])
      for (const off of [undefined, 'TRUE', '1']) {
        vi.stubEnv(flag, off)
        expect(await read(admin)).toEqual({ canPublish: true, items: [card], departments: [], page: 1, pageSize: 30, total: 1 })
        await call('get', path, admin).expect(404)
        await call('post', path + '/preview', admin, { body: {} }).expect(404)
        await call('put', path, admin, { body: {} }).expect(404)
      }
    })

    it('applies the personal rule before the organization default, including to admins, and withdraws immediately', async () => {
      const { version } = await settings()
      const person = { memberId: ADMIN, viewerId: MEMBER }
      const rule = { other: 'hidden', viewers: [{ id: MEMBER, level: 'full' }, { id: ACCOUNT, level: 'masked' }] }
      await save({ version, ...person, phone, rule: null })
      expect((await read(admin)).items).toEqual([card])
      await save({ version: version + 1, defaultLevel: 'full' })
      const result = await save({ version: version + 2, ...person, rule })
      expect(result).toEqual({ proof: expect.any(String), expanded: 0, reduced: 2, full: 1, masked: 1, hidden: 1, viewerLevel: 'full' })
      expect(await settings(ADMIN)).toEqual({ version: version + 3, defaultLevel: 'full', published: true, rule })
      expect((await read(member)).items).toEqual([{ ...card, phone: { level: 'full', value: phone } }])
      expect((await read(tokenFor(ACCOUNT, 'admin', org))).items).toEqual([{ ...card, phone: { level: 'masked', value: '*** **** 0177' } }])
      expect((await read(admin)).items).toEqual([card])
      await setMembership(MEMBER, org, false)
      await call('get', dir, member).expect(409)
      const restored = await save({ version: version + 3, memberId: ADMIN, rule: null })
      expect(restored.expanded).toBe(2)
      expect((await read(admin)).items).toEqual([{ ...card, phone: { level: 'full', value: phone } }])
      await save({ version: version + 4, memberId: ADMIN, phone: null, rule: null })
      expect((await read(admin)).items).toEqual([card])
      expect(await settings(ADMIN)).toEqual({ version: version + 5, defaultLevel: 'full', published: false, rule: null })

      const changes = await raw.query('SELECT * FROM directory_phone_changes WHERE org_id=$1 ORDER BY version', [org])
      const audit = (offset: number, operation: string, expanded: number, reduced: number) => ({
        org_id: org, version: version + offset, actor_id: ADMIN, member_id: operation === 'default' ? null : ADMIN,
        operation, expanded, reduced, changed_at: expect.any(Date),
      })
      expect(changes.rows.map(row => ({ ...row, expanded: Number(row.expanded), reduced: Number(row.reduced) }))).toEqual([
        audit(1, 'publish', 0, 0), audit(2, 'default', 3, 0), audit(3, 'rule', 0, 2),
        audit(4, 'rule', 2, 0), audit(5, 'withdraw', 0, 2),
      ])
    })

    it('rejects foreign, disabled and malformed targets and prevents ordinary members from managing policy', async () => {
      const { version } = await settings()
      const body = { version, memberId: ADMIN, phone, rule: null }
      expect(await read(member)).not.toHaveProperty('canManagePhone')
      await call('get', path, tokenFor(ADMIN, 'admin'), { headers: { 'x-tenant-id': org } }).expect(409)
      await call('get', path, member).expect(403)
      await call('post', path + '/preview', member, { body }).expect(403)
      const { proof } = await preview(body)
      await call('put', path, member, { body: { ...body, proof } }).expect(403)
      await call('put', path, admin, { body: { ...body, proof, phone: null } }).expect(409)
      for (const id of [OTHER, DISABLED]) {
        await call('get', path + '?memberId=' + id, admin).expect(404)
        for (const patch of [{ memberId: id }, { viewerId: id }, { rule: { other: 'hidden', viewers: [{ id, level: 'full' }] } }]) {
          await call('post', path + '/preview', admin, { body: { ...body, ...patch } }).expect(404)
        }
      }
      const viewer = { id: MEMBER, level: 'full' }
      for (const invalid of [
        { version, defaultLevel: 'public' }, { ...body, orgId: ORG_B }, { ...body, phone: '1234' },
        { ...body, rule: { other: 'public', viewers: [] } },
        { ...body, rule: { other: 'hidden', viewers: [{ ...viewer, level: 'partial' }] } },
        { ...body, rule: { other: 'masked', viewers: [viewer, viewer] } },
      ]) {
        const res = await call('post', path + '/preview', admin, { body: invalid }).expect(400)
        expect(res.text).not.toContain(phone)
      }
      expect(await settings(ADMIN)).toEqual({ version, defaultLevel: 'hidden', published: false, rule: null })
    })

    it('hides the phone but keeps the card when the saved personal rule or policy is incomplete', async () => {
      const { version } = await settings()
      await save({ version, defaultLevel: 'full' })
      await save({ version: version + 1, memberId: ADMIN, phone, rule: { other: 'full', viewers: [] } })
      await raw.query('DELETE FROM directory_phone_policies WHERE org_id=$1', [org])
      expect((await read(member)).items).toEqual([card])
      await call('get', path, admin).expect(503)
      await raw.query("INSERT INTO directory_phone_policies(org_id,version,default_level) VALUES ($1,$2,'full')",
        [org, version + 2])
      await raw.query("UPDATE directory_member_contacts SET phone_rule='{}'::jsonb WHERE org_id=$1", [org])
      expect((await read(member)).items).toEqual([card])
      await call('get', path + '?memberId=' + ADMIN, admin).expect(503)
    })

    it('reports only nonempty personal lists with no active viewers, preserving the saved rule', async () => {
      const { version } = await settings()
      const empty = { other: 'hidden', viewers: [] }
      await save({ version, memberId: ADMIN, phone, rule: empty })
      const current = { version: version + 1, published: true, defaultLevel: 'hidden', rule: empty }
      expect(await settings(ADMIN)).toEqual(current)
      const rule = { other: 'hidden', viewers: [MEMBER, ACCOUNT].map(id => ({ id, level: 'full' })) }
      await save({ version: version + 1, memberId: ADMIN, rule })
      const expected = { ...current, version: version + 2, rule }
      await setMembership(MEMBER, org, false)
      expect(await settings(ADMIN)).toEqual(expected)
      await setMembership(ACCOUNT, org, false)
      expect(await settings(ADMIN)).toEqual({ ...expected, allViewersUnavailable: true })
      expect((await read(admin)).items).toEqual([card])
      await setMembership(ACCOUNT, org, true)
      expect(await settings(ADMIN)).toEqual(expected)
    })

    it('can withdraw a number after an allowed viewer has left without discarding the personal exception', async () => {
      const { version } = await settings()
      const rule = { other: 'masked', viewers: [{ id: MEMBER, level: 'full' }] }
      await save({ version, memberId: ADMIN, phone, rule })
      await setMembership(MEMBER, org, false)
      const withdraw = { version: version + 1, memberId: ADMIN, phone: null, rule }
      await save(withdraw)
      expect(await settings(ADMIN)).toMatchObject({ published: false, rule })
      expect((await read(admin)).items).toEqual([card])
      await call('post', path + '/preview', admin, { body: { ...withdraw, phone, version: version + 2 } }).expect(404)
    })

    it('accepts equivalent object keys in a different order and rejects a different personal rule', async () => {
      const { version } = await settings()
      const change = { version, memberId: ADMIN, phone, rule: { other: 'hidden', viewers: [{ id: MEMBER, level: 'full' }] } }
      const { proof } = await preview(change)
      await call('put', path, admin, { body: { ...change, proof, rule: null } }).expect(409)
      const rule = { viewers: [{ level: 'full', id: MEMBER }], other: 'hidden' }
      await call('put', path, admin, { body: { ...change, proof, rule } }).expect(200)
    })

    it('holds the member and named viewer during publication so a purge cannot precede the first contact insert', async () => {
      const { version } = await settings()
      await save({ version, defaultLevel: 'hidden' })
      const change = { version: version + 1, memberId: MEMBER, phone, rule: { other: 'hidden', viewers: [{ id: ACCOUNT, level: 'full' }] } }
      const { proof } = await preview(change)
      const blocker = await sideTransaction()
      try {
        await blocker.client.query('SELECT 1 FROM directory_phone_policies WHERE org_id=$1 FOR UPDATE', [org])
        const pending = call('put', path, admin, { body: { ...change, proof } }).then(res => res)
        try {
          await waitForLockWaits('INSERT INTO directory_phone_policies')
          for (const id of [MEMBER, ACCOUNT]) {
            await expect(raw.query('SELECT 1 FROM users WHERE id=$1 FOR UPDATE NOWAIT', [id])).rejects.toMatchObject({ code: '55P03' })
            await expect(raw.query('SELECT 1 FROM user_orgs WHERE org_id=$1 AND user_id=$2 FOR UPDATE NOWAIT', [org, id]))
              .rejects.toMatchObject({ code: '55P03' })
          }
        } finally {
          await blocker.end()
          expect((await pending).status).toBe(200)
        }
      } finally {
        await blocker.end()
      }
    })

    it('binds preview to the edit, actor, organization and audience and admits only one writer per version', async () => {
      const { version } = await settings()
      const change = { version, defaultLevel: 'full' }
      const { proof } = await preview(change)
      const body = { ...change, proof }
      const second = tokenFor(ACCOUNT, 'admin', org)
      await call('put', path, admin, { body: { ...body, defaultLevel: 'masked' } }).expect(409)
      await call('put', path, second, { body }).expect(409)
      await call('put', path, tokenFor(ADMIN, 'admin', ORG_B), { body }).expect(409)
      await setMembership(MEMBER, org, false)
      await call('put', path, admin, { body }).expect(409)
      expect(await settings()).toEqual({ version, defaultLevel: 'hidden', published: false, rule: null })
      const edits = await Promise.all([admin, second].map(async token => ({ token, proof: (await preview(change, token)).proof })))
      const results = await Promise.all(edits.map(edit => call('put', path, edit.token, { body: { ...change, proof: edit.proof } })))
      expect(results.map(r => r.status).sort()).toEqual([200, 409])
      expect(await settings()).toEqual({ version: version + 1, defaultLevel: 'full', published: false, rule: null })
    })
  })

  it('the migrated table: up is a no-op on it, and the CHECK constraints count characters, as the application does', async () => {
    await orgProfilesMigration.up(db as unknown as Kysely<unknown>)
    await expectTableShapeAndChecks(raw)
  })

  it('R1 lists exactly the caller\'s active organizations; another organization\'s profile and a deactivated membership never appear', async () => {
    const member = await call('get', '/api/org-profiles/mine', tokenFor(MEMBER, 'user', ORG_A))
    expect(member.status).toBe(200)
    expect(member.headers['cache-control']).toBe('private, no-store')
    expect(member.body.data).toEqual({ currentOrgId: ORG_A, items: [{ orgId: ORG_A, name: null, shortName: null, logo: null }] })

    const admin = await call('get', '/api/org-profiles/mine', tokenFor(ADMIN, 'admin', ORG_B))
    expect(admin.body.data).toEqual({
      currentOrgId: ORG_B,
      items: [{ orgId: ORG_A, name: null, shortName: null, logo: null }, { orgId: ORG_B, name: null, shortName: null, logo: null }],
    })
    expect(JSON.stringify([member.body, admin.body])).not.toContain('Gamma')
  })

  it('R1 behind the session gate returns an ordinary member only their active organization', async () => {
    const own = await call('get', '/api/org-profiles/mine', tokenFor(OTHER, 'user', ORG_G), {
      prefix: '/gated',
      headers: { 'x-tenant-id': ORG_A },
    })
    expect(own.status).toBe(200)
    expect(own.body.data).toEqual({
      currentOrgId: ORG_G,
      items: [{ orgId: ORG_G, name: 'Org Gamma Ltd', shortName: 'Gamma', logo: null }],
    })

    const other = await call('get', '/api/org-profiles/mine', tokenFor(MEMBER, 'user', ORG_A), {
      prefix: '/gated',
      headers: { 'x-tenant-id': ORG_G },
    })
    expect(other.status).toBe(200)
    expect(other.body.data).toEqual({
      currentOrgId: ORG_A,
      items: [{ orgId: ORG_A, name: null, shortName: null, logo: null }],
    })
  })

  it('W1 behind the session gate refuses an ordinary member even for their own organization', async () => {
    const response = await call('get', '/api/admin/org-profile', tokenFor(OTHER, 'user', ORG_G), {
      prefix: '/gated',
    })
    expect(response.status).toBe(403)
    expect(response.body.error.code).toBe('FORBIDDEN')
    expect(response.body).not.toHaveProperty('data')
    expect(response.headers['cache-control']).toBe('private, no-store')
  })

  it('a disabled account has no active organization: the membership functions the routes use leave it out, and its token is refused', async () => {
    // Its membership row is active; only the account decides.
    expect((await raw.query('SELECT is_active FROM user_orgs WHERE user_id = $1 AND org_id = $2', [DISABLED, ORG_A])).rows).toEqual([{ is_active: true }])
    expect(await authService.listActiveMembershipOrgIds(DISABLED)).toEqual([])
    expect(await authService.resolveSessionTenantId(DISABLED, ORG_A)).toBeUndefined()
    const held = await sideTransaction()
    try {
      expect(await authService.resolveSessionTenantId(DISABLED, ORG_A, surfaceOf(held.client) as unknown as SessionClient)).toBeUndefined()
    } finally {
      await held.end()
    }
    for (const path of ['/api/org-profiles/mine', '/api/admin/org-profile']) {
      expect((await call('get', path, tokenFor(DISABLED, 'user', ORG_A))).status, path).toBe(401)
    }
  })

  it('the suggestion reads only an active DingTalk integration of the organization; a disabled one and another provider\'s are left out', async () => {
    const seeded = await raw.query('SELECT provider, status FROM directory_integrations WHERE org_id = $1 ORDER BY provider, status', [ORG_A])
    expect(seeded.rows).toEqual([
      { provider: 'dingtalk', status: 'active' },
      { provider: 'dingtalk', status: 'disabled' },
      { provider: 'wecom', status: 'active' },
    ])
    const read = await call('get', '/api/admin/org-profile', tokenFor(ADMIN, 'admin', ORG_A))
    expect(read.status).toBe(200)
    expect(read.body.data.suggestedName).toBe('Org Alpha Corp')
  })

  it('a token claim the user is not an active member of is dropped by the real token check; x-tenant-id never stands in (409), behind the gate too', async () => {
    for (const prefix of ['', '/gated']) {
      const claimGamma = tokenFor(ADMIN, 'admin', ORG_G)
      const mine = await call('get', '/api/org-profiles/mine', claimGamma, { prefix, headers: { 'x-tenant-id': ORG_G } })
      expect(mine.status, prefix).toBe(200)
      expect(mine.body.data.currentOrgId, prefix).toBeNull()
      const read = await call('get', '/api/admin/org-profile', claimGamma, { prefix, headers: { 'x-tenant-id': ORG_G } })
      expect(read.status, prefix).toBe(409)
      expect(read.body.error.code).toBe('SESSION_ORG_REQUIRED')

      const noClaim = tokenFor(ADMIN, 'admin')
      for (const org of [ORG_A, ORG_G]) {
        const write = await call('put', '/api/admin/org-profile', noClaim, {
          prefix,
          headers: { 'x-tenant-id': org },
          body: { name: 'Org Header Ltd', shortName: null, expectedVersion: 0 },
        })
        expect(write.status, `${prefix} ${org}`).toBe(409)
        expect(write.body.error.code).toBe('SESSION_ORG_REQUIRED')
      }
    }
    expect(await storedProfile(ORG_A)).toBeNull()
    expect(await storedProfile('default')).toBeNull()
    expect(await storedProfile(ORG_G)).toMatchObject({ name: 'Org Gamma Ltd', version: 1 })
  })

  it('a member who is not a platform administrator is refused 403 and nothing is written', async () => {
    const token = tokenFor(MEMBER, 'user', ORG_A)
    expect((await call('get', '/api/admin/org-profile', token)).status).toBe(403)
    const write = await call('put', '/api/admin/org-profile', token, { body: { name: 'Org Alpha Ltd', shortName: null, expectedVersion: 0 } })
    expect(write.status).toBe(403)
    expect(write.body.error.code).toBe('FORBIDDEN')
    expect(await storedProfile(ORG_A)).toBeNull()
  })

  it('W1 offers the same organization\'s DingTalk enterprise name, trimmed; W2 creates, updates, refuses a stale version and leaves an unchanged profile alone', async () => {
    const token = tokenFor(ADMIN, 'admin', ORG_A)
    const empty = await call('get', '/api/admin/org-profile', token)
    expect(empty.body.data).toEqual({ orgId: ORG_A, name: null, shortName: null, version: 0, suggestedName: 'Org Alpha Corp', logo: null })

    const created = await call('put', '/api/admin/org-profile', token, { body: { name: ' Org Alpha Ltd ', shortName: 'Alpha', expectedVersion: 0 } })
    expect(created.status).toBe(200)
    expect(created.body.data).toEqual({ orgId: ORG_A, name: 'Org Alpha Ltd', shortName: 'Alpha', version: 1 })
    expect(await storedProfile(ORG_A)).toEqual({ name: 'Org Alpha Ltd', short_name: 'Alpha', version: 1, updated_by: ADMIN })

    const stale = await call('put', '/api/admin/org-profile', token, { body: { name: 'Org Alpha Two', shortName: 'Alpha', expectedVersion: 0 } })
    expect(stale.status).toBe(409)
    expect(stale.body.error.code).toBe('ORG_PROFILE_VERSION_CONFLICT')

    const updated = await call('put', '/api/admin/org-profile', token, { body: { name: 'Org Alpha Holdings', shortName: null, expectedVersion: 1 } })
    expect(updated.body.data).toEqual({ orgId: ORG_A, name: 'Org Alpha Holdings', shortName: null, version: 2 })
    const unchanged = await call('put', '/api/admin/org-profile', token, { body: { name: 'Org Alpha Holdings', shortName: null, expectedVersion: 2 } })
    expect(unchanged.body.data.version).toBe(2)
    expect(await storedProfile(ORG_A)).toMatchObject({ name: 'Org Alpha Holdings', short_name: null, version: 2 })

    const audit = await raw.query(
      `SELECT action, action_details, row_to_json(a)::text AS whole FROM audit_logs a
        WHERE resource_type = 'org-profile' AND resource_id = $1 ORDER BY id`,
      [ORG_A],
    )
    expect(audit.rows.map((row) => [row.action, row.action_details])).toEqual([
      ['create', { adminUserId: ADMIN, orgId: ORG_A, fields: ['name', 'shortName'], version: 1 }],
      ['update', { adminUserId: ADMIN, orgId: ORG_A, fields: ['name', 'shortName'], version: 2 }],
    ])
    for (const row of audit.rows) expect(row.whole).not.toMatch(/Org Alpha|"Alpha"/)

    const mine = await call('get', '/api/org-profiles/mine', token)
    expect(mine.body.data.items).toEqual([
      { orgId: ORG_A, name: 'Org Alpha Holdings', shortName: null, logo: null },
      { orgId: ORG_B, name: null, shortName: null, logo: null },
    ])
  })

  it('two writers held at the same point with the same expected version: exactly one succeeds, the other gets 409 (update)', async () => {
    const before = await storedProfile(ORG_A)
    expect(before).not.toBeNull()
    const token = tokenFor(ADMIN, 'admin', ORG_A)
    // A side transaction holds the profile row, so both writers are past the token check and the
    // membership re-check and waiting on the row before either of them can read the version.
    const side = await sideTransaction()
    try {
      await side.client.query('SELECT 1 FROM org_profiles WHERE org_id = $1 FOR UPDATE', [ORG_A])
      const writers = ['Org Alpha One', 'Org Alpha Two'].map((name) =>
        call('put', '/api/admin/org-profile', token, { body: { name, shortName: null, expectedVersion: before.version } }).then((res) => res))
      await waitForLockWaits('org_profiles', 2)
      await side.end()
      const statuses = (await Promise.all(writers)).map((res) => res.status).sort()
      expect(statuses).toEqual([200, 409])
    } finally {
      await side.end()
    }
    expect((await storedProfile(ORG_A))?.version).toBe(before.version + 1)
  })

  it('two writers held at the same point creating the same profile: exactly one succeeds, the other gets 409 (create)', async () => {
    expect(await storedProfile(ORG_B)).toBeNull()
    const token = tokenFor(ADMIN, 'admin', ORG_B)
    // A side transaction holds the key with an uncommitted insert: both writers find no row, pass the
    // version check (0) and wait on the key; the side insert is then rolled back.
    const side = await sideTransaction()
    try {
      await side.client.query("INSERT INTO org_profiles (org_id, name) VALUES ($1, 'Org Beta Side')", [ORG_B])
      const writers = ['Org Beta One', 'Org Beta Two'].map((name) =>
        call('put', '/api/admin/org-profile', token, { body: { name, shortName: null, expectedVersion: 0 } }).then((res) => res))
      await waitForLockWaits('INSERT INTO org_profiles', 2)
      await side.end()
      const statuses = (await Promise.all(writers)).map((res) => res.status).sort()
      expect(statuses).toEqual([200, 409])
    } finally {
      await side.end()
    }
    expect(await storedProfile(ORG_B)).toMatchObject({ version: 1 })
  })

  it('the membership read inside the write holds the row: a concurrent deactivation waits for it', async () => {
    const holder = await sideTransaction()
    const other = await raw.connect()
    try {
      const onClient = { query: (text: string, params?: unknown[]) => holder.client.query(text, params) } as unknown as SessionClient
      const held = await authService.resolveSessionTenantId(ADMIN, ORG_A, onClient)
      expect(held).toBe(ORG_A)
      await other.query("SET lock_timeout = '300ms'")
      await expect(
        other.query('UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2', [ADMIN, ORG_A]),
      ).rejects.toMatchObject({ code: '55P03' })
    } finally {
      await holder.end()
      await other.query('RESET lock_timeout').catch(() => undefined)
      other.release()
    }
  })

  it('a deactivation in flight when the write starts makes the write wait, then refuse 403 with nothing written', async () => {
    const token = tokenFor(ADMIN, 'admin', ORG_A)
    const before = await storedProfile(ORG_A)
    expect(before).not.toBeNull()
    const deactivation = await sideTransaction()
    try {
      await deactivation.client.query('UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2', [ADMIN, ORG_A])
      // The token check reads the committed membership (still active) and keeps the claim; the write
      // transaction's FOR SHARE read then waits on the uncommitted deactivation.
      const pending = call('put', '/api/admin/org-profile', token, {
        body: { name: 'Org Alpha Late', shortName: null, expectedVersion: before.version },
      }).then((res) => res)
      await waitForLockWaits('FOR SHARE OF uo')
      await deactivation.client.query('COMMIT')
      const res = await pending
      expect(res.status).toBe(403)
      expect(res.body.error.code).toBe('SESSION_ORG_NOT_MEMBER')
      expect(await storedProfile(ORG_A)).toEqual(before)
    } finally {
      await deactivation.end()
      await setMembership(ADMIN, ORG_A, true)
    }
  })

  it('the account row read inside the write is held: an account disable that comes while the write is open waits for it', async () => {
    expect(await storedProfile(ORG_D)).toBeNull()
    const token = tokenFor(ACCOUNT, 'admin', ORG_D)
    // A side transaction holds ORG_D's key with an uncommitted insert: the write takes the account and the
    // membership rows, finds no profile, and then waits on the key.
    const side = await sideTransaction()
    const disable = await sideTransaction()
    try {
      await side.client.query("INSERT INTO org_profiles (org_id, name) VALUES ($1, 'Org Delta Side')", [ORG_D])
      const pending = call('put', '/api/admin/org-profile', token, {
        body: { name: 'Org Delta Ltd', shortName: null, expectedVersion: 0 },
      }).then((res) => res)
      await waitForLockWaits('INSERT INTO org_profiles')
      // The disable takes its locks as PATCH /api/admin/users/:userId/status takes them (the access-graph
      // subject locks, users FOR UPDATE among them); it cannot get the account row while the write holds it.
      await disable.client.query("SET LOCAL lock_timeout = '300ms'")
      await expect(lockSharedAccessSubjects(surfaceOf(disable.client), [ACCOUNT])).rejects.toMatchObject({ code: '55P03' })
      await disable.end()
      await side.end()
      const res = await pending
      expect(res.status).toBe(200)
      expect(res.body.data).toEqual({ orgId: ORG_D, name: 'Org Delta Ltd', shortName: null, version: 1 })
    } finally {
      await disable.end()
      await side.end()
    }
    expect(await storedProfile(ORG_D)).toMatchObject({ name: 'Org Delta Ltd', version: 1 })
  })

  it('an account disable in flight when the write starts makes the write wait on the account row, then refuse 403 with nothing written', async () => {
    const token = tokenFor(ACCOUNT, 'admin', ORG_D)
    const before = await storedProfile(ORG_D)
    const disable = await sideTransaction()
    try {
      // As PATCH /api/admin/users/:userId/status disables an account: its locks, then the update.
      await lockSharedAccessSubjects(surfaceOf(disable.client), [ACCOUNT])
      await disable.client.query('UPDATE users SET is_active = false, updated_at = now() WHERE id = $1', [ACCOUNT])
      // The token check and the administrator check read the committed account (still active) and pass;
      // the write transaction's account read then waits on the uncommitted disable.
      const pending = call('put', '/api/admin/org-profile', token, {
        body: { name: 'Org Delta Late', shortName: null, expectedVersion: before?.version ?? 0 },
      }).then((res) => res)
      await waitForLockWaits('FROM users WHERE id = $1 FOR SHARE')
      await disable.client.query('COMMIT')
      const res = await pending
      expect(res.status).toBe(403)
      expect(res.body.error.code).toBe('SESSION_ORG_NOT_MEMBER')
      expect(await storedProfile(ORG_D)).toEqual(before)
    } finally {
      await disable.end()
      await raw.query('UPDATE users SET is_active = true, updated_at = now() WHERE id = $1', [ACCOUNT])
    }
  })

  it('a deactivated membership: the claim is dropped (409) and the organization leaves R1', async () => {
    await setMembership(ADMIN, ORG_B, false)
    try {
      const token = tokenFor(ADMIN, 'admin', ORG_B)
      expect((await call('get', '/api/admin/org-profile', token)).status).toBe(409)
      const mine = await call('get', '/api/org-profiles/mine', token)
      expect(mine.body.data).toEqual({ currentOrgId: null, items: [{ orgId: ORG_A, name: expect.any(String), shortName: null, logo: null }] })
    } finally {
      await setMembership(ADMIN, ORG_B, true)
    }
  })

  it('uploads and removes the session organization logo, reads only member logos, and audits only changed fields', async () => {
    const path = '/api/admin/org-profile/logo'
    const token = tokenFor(ADMIN, 'admin', ORG_A)
    const expectedVersion = Number((await storedProfile(ORG_A)).version)
    const save = (base64: string, version: number) => call('put', path, token, {
      prefix: '/gated', headers: { 'x-tenant-id': ORG_B }, body: { base64, expectedVersion: version },
    })
    const saved = await save(LOGO_PNG, expectedVersion)
    expect(saved.status).toBe(200)
    expect(saved.body.data).toEqual({ orgId: ORG_A, logo: 'data:image/png;base64,' + LOGO_PNG, version: expectedVersion + 1 })
    expect((await save(LOGO_PNG, expectedVersion + 1)).body.data.version).toBe(expectedVersion + 1)
    expect((await save(LOGO_JPEG, expectedVersion)).status).toBe(409)
    const second = await save(LOGO_JPEG, expectedVersion + 1)
    expect(second.body.data).toEqual({ orgId: ORG_A, logo: 'data:image/jpeg;base64,' + LOGO_JPEG, version: expectedVersion + 2 })
    expect((await raw.query('SELECT content_type, width, height, bytes, updated_by FROM org_profile_logos WHERE org_id = $1', [ORG_A])).rows).toEqual([
      { content_type: 'image/jpeg', width: 16, height: 16, bytes: Buffer.from(LOGO_JPEG, 'base64'), updated_by: ADMIN },
    ])
    const mine = await call('get', '/api/org-profiles/mine', tokenFor(MEMBER, 'user', ORG_A), { prefix: '/gated' })
    expect(mine.body.data.items).toHaveLength(1)
    expect(mine.body.data.items[0].logo).toBe(second.body.data.logo)
    const other = await call('get', '/api/org-profiles/mine', tokenFor(OTHER, 'user', ORG_G), { prefix: '/gated' })
    expect(other.body.data.items.map((row: { logo: string | null }) => row.logo)).toEqual([null])
    const beta = await call('get', '/api/admin/org-profile', tokenFor(ADMIN, 'admin', ORG_B))
    expect(beta.body.data.logo).toBeNull()
    const removed = await call('delete', path, token, { body: { expectedVersion: expectedVersion + 2 } })
    expect(removed.body.data).toEqual({ orgId: ORG_A, logo: null, version: expectedVersion + 3 })
    expect((await call('delete', path, token, { body: { expectedVersion: expectedVersion + 3 } })).body.data).toEqual(removed.body.data)
    const audits = await raw.query(
      `SELECT action_details FROM audit_logs WHERE resource_type = 'org-profile' AND resource_id = $1
        AND action_details->'fields' = '["logo"]'::jsonb ORDER BY id`, [ORG_A],
    )
    expect(audits.rows.map(row => row.action_details)).toEqual([1, 2, 3].map(offset => ({
      adminUserId: ADMIN, orgId: ORG_A, fields: ['logo'], version: expectedVersion + offset,
    })))
  })

  it('serializes a logo change against a simultaneous name change with the same shared version', async () => {
    const expectedVersion = Number((await storedProfile(ORG_A)).version)
    const token = tokenFor(ADMIN, 'admin', ORG_A)
    const side = await sideTransaction()
    try {
      await side.client.query('SELECT 1 FROM org_profiles WHERE org_id = $1 FOR UPDATE', [ORG_A])
      const writes = [
        call('put', '/api/admin/org-profile', token, { body: { name: 'Synthetic Renamed Org', shortName: null, expectedVersion } }),
        call('put', '/api/admin/org-profile/logo', token, { body: { base64: LOGO_PNG, expectedVersion } }),
      ].map(pending => pending.then(res => res))
      await waitForLockWaits('org_profiles', 2)
      await side.end()
      const [rename, upload] = await Promise.all(writes)
      expect([rename.status, upload.status].sort()).toEqual([200, 409])
      const current = (await call('get', '/api/admin/org-profile', token)).body.data
      expect(current.version).toBe(expectedVersion + 1)
      expect(current.logo).toBe(upload.status === 200 ? 'data:image/png;base64,' + LOGO_PNG : null)
    } finally {
      await side.end()
    }
  })

  it('in a schema of its own: up preserves existing profile rows, down drops the table, and up recreates it empty', async () => {
    await raw.query(`CREATE SCHEMA ${MIGRATION_SCHEMA}`)
    const scoped = new Pool({ connectionString: process.env.DATABASE_URL, max: 2, options: `-c search_path=${MIGRATION_SCHEMA}` })
    const scopedDb = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: scoped }) })
    try {
      const where = async () => (await scoped.query("SELECT to_regclass('org_profiles')::text AS t")).rows[0].t
      expect(await where()).toBeNull()
      await orgProfilesMigration.up(scopedDb)
      await scoped.query(
        'INSERT INTO org_profiles (org_id, name, short_name, version) VALUES ($1, $2, $3, $4)',
        [ORG_G, 'Scoped Org Ltd', 'Scoped', 2],
      )
      await orgProfilesMigration.up(scopedDb)
      expect(await where()).toBe('org_profiles')
      expect((await scoped.query('SELECT org_id, name, short_name, version FROM org_profiles')).rows).toEqual([
        { org_id: ORG_G, name: 'Scoped Org Ltd', short_name: 'Scoped', version: 2 },
      ])
      await expectTableShapeAndChecks(scoped)
      await logosMigration.up(scopedDb)
      const insertLogo = (orgId: string, type: string, bytes: Buffer, width: number) => scoped.query(
        'INSERT INTO org_profile_logos (org_id, content_type, bytes, sha256, width, height, updated_by) VALUES ($1,$2,$3,$4,$5,16,$6)',
        [orgId, type, bytes, 'a'.repeat(64), width, ADMIN],
      )
      const bytes = Buffer.from(LOGO_PNG, 'base64')
      await expect(insertLogo(ORG_A, 'image/png', bytes, 16)).rejects.toMatchObject({ code: '23503' })
      await expect(insertLogo(ORG_G, 'image/gif', bytes, 16)).rejects.toMatchObject({ code: '23514' })
      await expect(insertLogo(ORG_G, 'image/png', Buffer.alloc(65537), 16)).rejects.toMatchObject({ code: '23514' })
      await expect(insertLogo(ORG_G, 'image/png', bytes, 513)).rejects.toMatchObject({ code: '23514' })
      await insertLogo(ORG_G, 'image/png', bytes, 16)
      await logosMigration.up(scopedDb)
      expect((await scoped.query('SELECT bytes FROM org_profile_logos')).rows).toEqual([{ bytes }])
      await scoped.query('DELETE FROM org_profiles WHERE org_id = $1', [ORG_G])
      expect((await scoped.query('SELECT org_id FROM org_profile_logos')).rows).toEqual([])
      await logosMigration.down(scopedDb)
      await logosMigration.up(scopedDb)
      await logosMigration.down(scopedDb)
      await orgProfilesMigration.down(scopedDb)
      expect(await where()).toBeNull()
      await orgProfilesMigration.up(scopedDb)
      expect((await scoped.query('SELECT org_id FROM org_profiles')).rows).toEqual([])
      await expectTableShapeAndChecks(scoped)
      const constraints = await scoped.query(
        `SELECT conname FROM pg_constraint WHERE conrelid = 'org_profiles'::regclass ORDER BY conname`,
      )
      expect(constraints.rows.map((row) => row.conname)).toEqual([
        'org_profiles_name_length_chk', 'org_profiles_org_id_chk', 'org_profiles_pkey',
        'org_profiles_short_name_length_chk', 'org_profiles_version_chk',
      ])
    } finally {
      await scopedDb.destroy()
    }
    // The table the rest of the database uses was not touched.
    expect(await storedProfile(ORG_G)).toMatchObject({ name: 'Org Gamma Ltd', version: 1 })
  })

  it('applies only a plan for this PostgreSQL target and preserves logos on atomic rollback refusal', async () => {
    const fixtures = await mkdtemp(join(tmpdir(), 'ms2-migration-plan-'))
    const schemas = ['a', 'b'].map((suffix) => `${MIGRATION_SCHEMA}_${suffix}`)
    const connectionString = process.env.DATABASE_URL!
    const [a, b] = schemas.map((schema) => new Kysely<unknown>({ dialect: new PostgresDialect({
      pool: new Pool({ connectionString, max: 1, options: `-c search_path=${schema}` }),
    }) })) as [Kysely<unknown>, Kysely<unknown>]
    const names = {
      '01_profiles': orgProfilesMigration,
      '02_logos': logosMigration,
      '03_marker': {
        up: async (target: Kysely<unknown>) => { await sql`CREATE TABLE recovery_marker (id int PRIMARY KEY)`.execute(target) },
        down: async (target: Kysely<unknown>) => { await sql`DROP TABLE recovery_marker`.execute(target) },
      },
    }
    const baseline = { getMigrations: async () => ({ '01_profiles': orgProfilesMigration }) }
    const provider = { getMigrations: async () => names }
    const planFile = join(fixtures, 'approved.json')
    const writePlan = (value: unknown) => writeFile(planFile, JSON.stringify(value))
    const ledger = (target: typeof a) => runPackageMigration(target, provider, connectionString, { type: 'ledger' })
    const upgrade = (target: typeof a) => runPackageMigration(target, provider, connectionString, { type: 'plan', direction: 'up' })
    const apply = (target: typeof a, direction: 'up' | 'down') =>
      runPackageMigration(target, provider, connectionString, { type: 'apply', file: planFile, direction })
    try {
      for (const schema of schemas) await raw.query(`CREATE SCHEMA ${schema}`)
      for (const target of [a, b]) {
        await writePlan(await runPackageMigration(target, baseline, connectionString, { type: 'plan', direction: 'up' }))
        await runPackageMigration(target, baseline, connectionString, { type: 'apply', file: planFile, direction: 'up' })
      }
      const beforeA = String(await ledger(a))
      const beforeB = String(await ledger(b))
      expect(beforeA).not.toBe(beforeB)
      const approvedA = await upgrade(a)
      await writePlan(approvedA)
      await expect(apply(b, 'up')).rejects.toThrow('PACKAGE_MIGRATION_TARGET_MISMATCH')
      await expect(runPackageMigration(a, baseline, connectionString, { type: 'apply', file: planFile, direction: 'up' }))
        .rejects.toThrow('PACKAGE_MIGRATION_PLAN_CHANGED')
      // A different transaction applied only one of the two approved names while the plan was waiting.
      const mid = { getMigrations: async () => ({ '01_profiles': orgProfilesMigration, '02_logos': logosMigration }) }
      await writePlan(await runPackageMigration(a, mid, connectionString, { type: 'plan', direction: 'up' }))
      await runPackageMigration(a, mid, connectionString, { type: 'apply', file: planFile, direction: 'up' })
      await writePlan(approvedA)
      await expect(apply(a, 'up')).rejects.toThrow('PACKAGE_MIGRATION_PLAN_CHANGED')
      expect((await sql<{ relation: string | null }>`SELECT to_regclass('recovery_marker') AS relation`.execute(a)).rows[0]?.relation).toBeNull()
      await writePlan(await upgrade(a))
      await apply(a, 'up')
      await writePlan(await upgrade(b))
      await apply(b, 'up')

      await expect(runPackageMigration(b, provider, connectionString, { type: 'plan', direction: 'down', after: beforeA }))
        .rejects.toThrow('PACKAGE_MIGRATION_ROLLBACK_LEDGER_MISMATCH')
      await writePlan(await runPackageMigration(a, provider, connectionString, { type: 'plan', direction: 'down', after: beforeA }))
      await expect(apply(b, 'down')).rejects.toThrow('PACKAGE_MIGRATION_TARGET_MISMATCH')
      const upgradedA = await ledger(a)
      await sql`INSERT INTO org_profiles (org_id, name, version) VALUES ('test-org', 'Test Org', 1)`.execute(a)
      const logo = Buffer.from(LOGO_PNG, 'base64')
      await sql`INSERT INTO org_profile_logos (org_id, content_type, bytes, sha256, width, height, updated_by)
        VALUES ('test-org', 'image/png', ${logo}, ${'a'.repeat(64)}, 16, 16, 'tester')`.execute(a)
      await expect(apply(a, 'down')).rejects.toMatchObject({ code: '55000', message: 'ORG_PROFILE_LOGOS_DOWN_REFUSED' })
      expect(await ledger(a)).toBe(upgradedA)
      expect((await sql`SELECT 1 FROM recovery_marker`.execute(a)).rows).toEqual([])
      expect((await sql`SELECT bytes FROM org_profile_logos`.execute(a)).rows).toEqual([{ bytes: logo }])

      await writePlan(await runPackageMigration(b, provider, connectionString, { type: 'plan', direction: 'down', after: beforeB }))
      await apply(b, 'down')
      expect(await ledger(b)).toBe(beforeB)
    } finally {
      await Promise.all([a.destroy(), b.destroy()])
      for (const schema of schemas) await raw.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      await rm(fixtures, { recursive: true, force: true })
    }
  })
})
