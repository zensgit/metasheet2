/**
 * MO-A3a (ADR v5 B.1, the home organization) on real tables: a non-platform user is an active member of one
 * organization.
 *
 * Runs in its own scratch database, created from DATABASE_URL's server and migrated with the production `db:migrate`,
 * because enforcing `single_home` is a statement about every membership in the database. In order: the backfill
 * (through the migration's own down/up), the shadow switch (nothing refused), the switch command, the enforced rules,
 * the home command, two sessions, and the six membership write points.
 *
 * Red first: without this slice a second active membership is accepted while `single_home` says `enforcing`, so one
 * person's direct permission codes apply in both organizations; the routes do not exist.
 */
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import express from 'express'
import { Kysely, PostgresDialect } from 'kysely'
import { Client, Pool } from 'pg'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome } from '../helpers/scratch-database'
import { usePinnedServer } from '../utils/pinned-server'

const clientMocks = vi.hoisted(() => ({
  fetchDingTalkAppAccessToken: vi.fn(),
  listDingTalkDepartments: vi.fn(),
  getDingTalkDepartmentDetail: vi.fn(),
  listDingTalkDepartmentUsers: vi.fn(),
  getDingTalkUserDetail: vi.fn(),
}))
vi.mock('../../src/integrations/dingtalk/client', () => clientMocks)
vi.mock('../../src/middleware/auth', () => ({ authenticate: (_req: unknown, _res: unknown, next: () => void) => next() }))

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('org-home.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip

const backendDir = path.resolve(__dirname, '../..')
const scratchName = `ms2_home_${randomUUID().replace(/-/g, '').slice(0, 12)}`
const uid = () => randomUUID().slice(0, 8)
const ADMIN = { id: 'mo-a3a-platform-admin', role: 'admin' }
const SWITCH_ENV = 'MULTI_ORG_ENABLED'

type Row = Record<string, unknown>
type Answer = { status: number; body: { ok?: boolean; data?: Row; error?: { code?: string; message?: string } } }
type Runner = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Row[] }> }

suite('MO-A3a home organization (real tables)', () => {
  const pinned = usePinnedServer()
  let admin: Pool
  let pool: Pool
  let url: string
  let sync: typeof import('../../src/directory/directory-sync')
  let local: typeof import('../../src/directory/local-directory-org')
  let activation: typeof import('../../src/auth/user-activate')
  let restoreApi: typeof import('../../src/directory/deprovision-evidence-api')
  let birth: typeof import('../../src/admin/admin-user-birth-command')
  const priorEnv = {
    databaseUrl: process.env.DATABASE_URL,
    switchValue: process.env[SWITCH_ENV],
    deprovision: process.env.DIRECTORY_DEPROVISION_ENABLED,
    tokenTrust: process.env.RBAC_TOKEN_TRUST,
    bypass: process.env.RBAC_BYPASS,
  }

  const q = async (sql: string, params?: unknown[]): Promise<Row[]> => (await pool.query(sql, params)).rows
  const client = async (): Promise<Client> => { const c = new Client({ connectionString: url }); await c.connect(); return c }
  const sent = (test: request.Test): Promise<Answer> => test.then((res) => res as unknown as Answer)
  const api = () => request(pinned.url())
  const moveHome = (userId: string, orgId: string, extra: Row = {}) =>
    sent(api().post(`/api/admin/users/${userId}/home-org`).send({ orgId, ...extra }))
  const homeDetail = (userId: string) => sent(api().get(`/api/admin/users/${userId}/home-org`))
  const switchRule = (mode: string, extra: Row = {}) => sent(api().post('/api/admin/orgs/rules/single-home').send({ mode, ...extra }))

  async function newOrg(id = `org-${uid()}`): Promise<string> {
    await q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'auto', 'test') ON CONFLICT (org_id) DO NOTHING`, [id])
    return id
  }
  async function newUser(extra: { activation?: string; email?: string; id?: string } = {}): Promise<string> {
    const id = extra.id ?? `u-${uid()}`
    await q(`INSERT INTO users (id, email, name, password_hash, is_active, activation_status)
      VALUES ($1, $2, $1, 'x', $3, $4)`,
    [id, extra.email ?? `${id}@example.test`, extra.activation !== 'pending_activation', extra.activation ?? 'activated'])
    return id
  }
  const join = (userId: string, orgId: string, active = true, runner: Runner = pool) =>
    runner.query(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, $3)`, [userId, orgId, active])
  const leave = (userId: string, orgId: string) =>
    q(`UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2`, [userId, orgId])
  const homeOf = async (userId: string): Promise<string | null> =>
    ((await q(`SELECT org_id FROM user_home_org WHERE user_id = $1`, [userId]))[0]?.org_id as string | undefined) ?? null
  const activeOrgs = async (userId: string): Promise<string[]> =>
    (await q(`SELECT org_id FROM user_orgs WHERE user_id = $1 AND is_active ORDER BY org_id`, [userId])).map((r) => String(r.org_id))
  /** The raw switch row, for arranging a case; the command itself is exercised through the route. */
  const setMode = (mode: 'shadow' | 'enforcing') =>
    q(`UPDATE org_isolation_rules SET mode = $1, changed_by = 'test' WHERE rule = 'single_home'`, [mode])

  /** Writes past every trigger, to arrange a state the database itself would refuse (what a data restore can leave). */
  async function bypassing(sql: string, params?: unknown[]): Promise<void> {
    const c = await client()
    try {
      await c.query(`SET session_replication_role = replica`)
      await c.query(sql, params)
    } finally {
      await c.end()
    }
  }
  /** An active connection of `orgId` holding a linked account of the user; no membership is written. */
  async function heldBy(orgId: string, userId: string): Promise<string> {
    const corp = `corp-held-${uid()}`
    const integration = String((await q(
      `INSERT INTO directory_integrations (org_id, provider, name, corp_id, status) VALUES ($1, 'dingtalk', $2, $2, 'active') RETURNING id`,
      [orgId, corp],
    ))[0].id)
    const account = String((await q(
      `INSERT INTO directory_accounts (integration_id, corp_id, external_user_id, external_key, name, is_active)
       VALUES ($1::uuid, $2, $3, $3, 'held', true) RETURNING id`,
      [integration, corp, `held-${uid()}`],
    ))[0].id)
    await q(`INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
      VALUES ($1::uuid, $2, 'linked', 'manual')`, [account, userId])
    return account
  }
  /** A user with one active membership and no home organization. */
  async function homeless(orgId: string): Promise<string> {
    const user = await newUser()
    await join(user, orgId)
    await bypassing(`DELETE FROM user_home_org WHERE user_id = $1`, [user])
    return user
  }
  async function until(check: () => Promise<boolean>): Promise<void> {
    for (let i = 0; i < 200; i += 1) {
      if (await check()) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error('the expected database state never appeared')
  }

  async function refused(run: Promise<unknown>, constraint: string): Promise<void> {
    const error = await run.then(() => null, (failure: { constraint?: string; message?: string }) => failure)
    expect(error, `expected ${constraint}`).not.toBeNull()
    expect(error?.constraint, error?.message).toBe(constraint)
  }

  beforeAll(async () => {
    assertSafeScratchDatabaseName(scratchName)
    admin = new Pool({ connectionString: baseUrl, max: 2 })
    await admin.query(`CREATE DATABASE ${scratchName}`)
    const parsed = new URL(baseUrl!)
    parsed.pathname = `/${scratchName}`
    url = parsed.toString()
    const env = { ...process.env, DATABASE_URL: url }
    delete env.MIGRATION_EXCLUDE
    const migrate = spawnSync('pnpm', ['run', '--silent', 'db:migrate'], { cwd: backendDir, env, encoding: 'utf8', timeout: 240_000 })
    if (migrate.status !== 0) throw new Error(`scratch migration failed: ${migrate.stderr.slice(-2000)}`)
    pool = new Pool({ connectionString: url, max: 6 })
    // Every service module below binds its pool to DATABASE_URL when it is first imported.
    process.env.DATABASE_URL = url
    process.env.DIRECTORY_DEPROVISION_ENABLED = 'true'
    // The integration setup trusts token claims and bypasses checks; this suite measures the real permission read.
    // Set before the guard modules are imported: they read these once.
    process.env.RBAC_TOKEN_TRUST = 'false'
    process.env.RBAC_BYPASS = 'false'
    sync = await import('../../src/directory/directory-sync')
    local = await import('../../src/directory/local-directory-org')
    activation = await import('../../src/auth/user-activate')
    restoreApi = await import('../../src/directory/deprovision-evidence-api')
    birth = await import('../../src/admin/admin-user-birth-command')
    const { adminDirectoryRouter } = await import('../../src/routes/admin-directory')
    const homeRoutes = await import('../../src/routes/admin-home-org').catch(() => null)
    const { adminDirectoryLocalRouter } = await import('../../src/routes/admin-directory-local')
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => { (req as unknown as { user: unknown }).user = ADMIN; next() })
    if (homeRoutes) app.use('/api/admin', homeRoutes.adminHomeOrgRouter())
    // A route guarded as the server guards one: real token verification, then the real permission guard.
    const { jwtAuthMiddleware } = await import('../../src/auth/jwt-middleware')
    const { rbacGuard } = await import('../../src/rbac/rbac')
    app.get('/needs-approvals-read', jwtAuthMiddleware, rbacGuard('approvals', 'read'), (req, res) => {
      res.json({ ok: true, data: { tenantId: (req as unknown as { authenticatedTenantId?: string }).authenticatedTenantId ?? null } })
    })
    app.use('/api/admin/directory/local', adminDirectoryLocalRouter())
    app.use('/api/admin/directory', adminDirectoryRouter())
    pinned.setApp(app)
  }, 300_000)

  afterAll(async () => {
    process.env.DATABASE_URL = priorEnv.databaseUrl
    for (const [name, value] of [[SWITCH_ENV, priorEnv.switchValue], ['DIRECTORY_DEPROVISION_ENABLED', priorEnv.deprovision],
      ['RBAC_TOKEN_TRUST', priorEnv.tokenTrust], ['RBAC_BYPASS', priorEnv.bypass]] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    try {
      const { poolManager } = await import('../../src/integration/db/connection-pool')
      await poolManager.close()
    } catch { /* the service pool may not exist */ }
    await pool?.end()
    if (admin) {
      console.info(formatScratchDropOutcome('org-home', await dropScratchDatabase(admin, scratchName)))
      await admin.end()
    }
  }, 60_000)

  describe('the backfill, through the migration\'s own down and up', () => {
    it('gives a home to one active membership or one membership, none to a dual member; down is refused after a decision', async () => {
      const migration = await import('../../src/db/migrations/zzzz20261223220000_org_home_organization')
      const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: url, max: 2 }) }) })
      try {
        // As the migrator runs them: each inside a transaction.
        const down = () => db.transaction().execute((trx) => migration.down(trx))
        await down()
        const [a, b] = [await newOrg(), await newOrg()]
        const one = await newUser()
        const leftOne = await newUser()
        const activeAndLeft = await newUser()
        const dual = await newUser()
        const leftBoth = await newUser()
        await join(one, a)
        await join(leftOne, b, false)
        await join(activeAndLeft, a, false)
        await join(activeAndLeft, b)
        await join(dual, a)
        await join(dual, b)
        await join(leftBoth, a, false)
        await join(leftBoth, b, false)
        // A pending account has no membership: the migration leaves its home to activation, its connection notwithstanding.
        const awaiting = await newUser({ activation: 'pending_activation' })
        await heldBy(a, awaiting)
        // A membership written while the migration runs is waited for and backfilled, not missed.
        const late = await newUser()
        const writer = await client()
        try {
          await writer.query('BEGIN')
          await join(late, a, true, writer)
          const migrating = db.transaction().execute((trx) => migration.up(trx))
          await until(async () => (await q(`SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`)).length > 0)
          await writer.query('COMMIT')
          await migrating
        } finally {
          await writer.end()
        }
        expect(await homeOf(late)).toBe(a)
        expect(await homeOf(awaiting)).toBeNull()
        expect([await homeOf(one), await homeOf(leftOne), await homeOf(activeAndLeft), await homeOf(dual), await homeOf(leftBoth)])
          .toEqual([a, b, b, null, null])

        await setMode('enforcing').then(() => undefined, () => bypassing(
          `UPDATE org_isolation_rules SET mode = 'enforcing' WHERE rule = 'single_home'`))
        await expect(down()).rejects.toThrow(/single_home has left shadow/)
        await setMode('shadow')
        await bypassing(`UPDATE org_isolation_rules SET mode = 'latched' WHERE rule = 'multi_org_data'`)
        await expect(down()).rejects.toThrow(/multi-organization data is latched/)
        await bypassing(`UPDATE org_isolation_rules SET mode = 'absent' WHERE rule = 'multi_org_data'`)

        // The single-home guard is about its own switch: another switch moves while someone is in two organizations.
        const other = await client()
        try {
          const two = await newUser()
          await join(two, a, true, other)
          await join(two, b, true, other)
          await other.query('BEGIN')
          await other.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule = 'directory_sources'`)
          await other.query('ROLLBACK')
          await other.query(`DELETE FROM user_orgs WHERE user_id = $1`, [two])
        } finally {
          await other.end()
        }

        await q(`UPDATE user_home_org SET org_id = $2, set_by = 'a-person' WHERE user_id = $1`, [one, b])
        await expect(down()).rejects.toThrow(/administrator has set home organizations/)
        await q(`UPDATE user_home_org SET org_id = $2, set_by = 'migration:backfill' WHERE user_id = $1`, [one, a])
        await q(`DELETE FROM user_orgs WHERE user_id = ANY($1)`, [[dual, leftBoth]])
      } finally {
        await db.destroy()
      }
    }, 120_000)
  })

  describe('shadow: nothing that succeeded before is refused', () => {
    it('a first membership sets the home; a second organization is accepted and leaves the home; a home is corrected freely', async () => {
      const [a, b] = [await newOrg(), await newOrg()]
      const user = await newUser()
      await join(user, a)
      expect(await homeOf(user)).toBe(a)
      const first = (await q(`SELECT set_by, set_at FROM user_home_org WHERE user_id = $1`, [user]))[0]
      expect(first.set_by).toBe('system:first-membership')
      await join(user, b)
      expect(await activeOrgs(user)).toEqual([a, b].sort())
      expect(await homeOf(user)).toBe(a)
      await leave(user, b)
      await q(`UPDATE user_orgs SET is_active = true WHERE user_id = $1 AND org_id = $2`, [user, b])
      const moved = await moveHome(user, b)
      expect(moved.status).toBe(200)
      expect(moved.body.data).toMatchObject({ changed: true, home: { orgId: b, setBy: ADMIN.id, revision: 2 } })
      const after = (await q(`SELECT set_at FROM user_home_org WHERE user_id = $1`, [user]))[0]
      expect((after.set_at as Date).getTime()).toBeGreaterThan((first.set_at as Date).getTime())
      await q(`DELETE FROM user_orgs WHERE user_id = $1`, [user])
    })

    it('keeps the home while memberships exist', async () => {
      const a = await newOrg()
      const user = await newUser()
      await join(user, a)
      await refused(q(`DELETE FROM user_home_org WHERE user_id = $1`, [user]), 'uho_kept')
      await q(`DELETE FROM user_orgs WHERE user_id = $1`, [user])
      await q(`DELETE FROM user_home_org WHERE user_id = $1`, [user])
      expect(await homeOf(user)).toBeNull()
    })
  })

  describe('the switch command and the readiness report', () => {
    it('needs MULTI_ORG_ENABLED exactly "true", refuses dual members and mismatches, then enforces', async () => {
      const [a, b] = [await newOrg(), await newOrg()]
      const dual = await newUser()
      await join(dual, a)
      await join(dual, b)
      for (const value of [undefined, 'TRUE', '1']) {
        if (value === undefined) delete process.env[SWITCH_ENV]
        else process.env[SWITCH_ENV] = value
        const off = await switchRule('enforcing')
        expect([off.status, off.body.error?.code]).toEqual([409, 'MULTI_ORG_DISABLED'])
      }
      process.env[SWITCH_ENV] = 'true'
      const readiness = async () => ((await sent(api().get('/api/admin/directory/sources/readiness'))).body.data as Row).home
      expect(await readiness()).toEqual({
        mode: 'shadow', ready: false, blockers: { activeInSeveralOrganizations: 1, activeOutsideHome: 1 },
        usersWithoutHome: 0, usersWithRightsWithoutHome: expect.any(Number), syncMembersSkipped: 0,
      })
      expect((await switchRule('enforcing')).body.error?.code).toBe('SINGLE_HOME_DUAL_MEMBER')

      await leave(dual, a) // now active only in b, at home in a
      expect(await readiness()).toMatchObject({
        ready: false, blockers: { activeInSeveralOrganizations: 0, activeOutsideHome: 1 },
      })
      expect((await switchRule('enforcing')).body.error?.code).toBe('SINGLE_HOME_MISMATCH')
      expect((await switchRule('latched')).body.error?.code).toBe('SINGLE_HOME_MODE_INVALID')
      expect((await switchRule('enforcing', { expectedRevision: 99 })).body.error?.code).toBe('SINGLE_HOME_REVISION_CHANGED')

      expect((await moveHome(dual, b)).status).toBe(200)
      const on = await switchRule('enforcing')
      expect(on.status).toBe(200)
      expect(on.body.data).toMatchObject({ mode: 'enforcing', changed: true })
      expect(await readiness()).toMatchObject({ mode: 'enforcing', ready: true })
      expect((await switchRule('enforcing')).body.data).toMatchObject({ changed: false })
      expect((await switchRule('shadow')).body.data).toMatchObject({ mode: 'shadow', changed: true })
    })
  })

  describe('enforced', () => {
    beforeAll(() => setMode('enforcing'))

    it('refuses an active membership outside the home on insert, reactivation and move, so codes stay in one organization', async () => {
      const [a, b] = [await newOrg(), await newOrg()]
      const user = await newUser()
      await join(user, a)
      await q(`INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'approvals:read')`, [user])
      await refused(join(user, b), 'uo_home_elsewhere')
      await join(user, b, false)
      await refused(q(`UPDATE user_orgs SET is_active = true WHERE user_id = $1 AND org_id = $2`, [user, b]), 'uo_home_elsewhere')
      await refused(q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)
        ON CONFLICT (user_id, org_id) DO UPDATE SET is_active = true`, [user, b]), 'uo_home_elsewhere')
      await q(`DELETE FROM user_orgs WHERE user_id = $1 AND org_id = $2`, [user, b])
      await refused(q(`UPDATE user_orgs SET org_id = $2 WHERE user_id = $1`, [user, b]), 'uo_home_elsewhere')
      await leave(user, a) // leaving is never refused
      expect(await homeOf(user)).toBe(a)
    })

    it('two sessions giving a new user two organizations: one commits, the other is refused', async () => {
      const [a, b] = [await newOrg(), await newOrg()]
      const user = await newUser()
      const first = await client()
      const second = await client()
      try {
        await first.query('BEGIN')
        await join(user, a, true, first)
        const pending = join(user, b, true, second).then(() => null, (e: { constraint?: string }) => e)
        await new Promise((resolve) => setTimeout(resolve, 200))
        await first.query('COMMIT')
        expect((await pending)?.constraint).toBe('uo_home_elsewhere')
        expect(await activeOrgs(user)).toEqual([a])
      } finally {
        await first.end()
        await second.end()
      }
    })

    it('moves a home only with no active membership and nothing granted, reading every per-user input', async () => {
      const [a, b] = [await newOrg(), await newOrg()]
      const user = await newUser()
      await join(user, a)
      expect((await moveHome(user, b)).body.error?.code).toBe('HOME_ORG_ACTIVE_MEMBERSHIP')
      await leave(user, a)

      const roleId = `mo-a3a-role-${uid()}`
      await q(`INSERT INTO roles (id, name) VALUES ($1, $1)`, [roleId])
      await q(`INSERT INTO roles (id, name) VALUES ('admin', 'admin') ON CONFLICT (id) DO NOTHING`)
      const department = String((await q(`WITH i AS (
          INSERT INTO directory_integrations (org_id, provider, name, corp_id) VALUES ($1, 'dingtalk', $2, $2) RETURNING id)
        INSERT INTO directory_departments (integration_id, external_department_id, name)
        SELECT id, 'd', 'd' FROM i RETURNING id`, [a, `corp-${uid()}`]))[0].id)
      const group = String((await q(`INSERT INTO platform_member_groups (name) VALUES ($1) RETURNING id`, [`g-${uid()}`]))[0].id)
      const sheet = `sheet-${uid()}`
      await q(`INSERT INTO meta_sheets (id, name) VALUES ($1, 's')`, [sheet])
      const sources: Array<[string, string, unknown[], string]> = [
        ['user_roles', `INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)`, [user, roleId], `DELETE FROM user_roles WHERE user_id = $1`],
        ['user_permissions', `INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'approvals:read')`, [user], `DELETE FROM user_permissions WHERE user_id = $1`],
        ['users.permissions', `UPDATE users SET permissions = '["approvals:read"]' WHERE id = $1`, [user], `UPDATE users SET permissions = '[]' WHERE id = $1`],
        ['admissions', `INSERT INTO user_namespace_admissions (user_id, namespace, enabled) VALUES ($1, 'attendance', true)`, [user], `UPDATE user_namespace_admissions SET enabled = false WHERE user_id = $1`],
        ['department scopes', `INSERT INTO delegated_role_admin_scopes (admin_user_id, namespace, directory_department_id) VALUES ($1, 'crm', $2)`, [user, department], `DELETE FROM delegated_role_admin_scopes WHERE admin_user_id = $1`],
        ['group scopes', `INSERT INTO delegated_role_admin_member_groups (admin_user_id, namespace, group_id) VALUES ($1, 'crm', $2)`, [user, group], `DELETE FROM delegated_role_admin_member_groups WHERE admin_user_id = $1`],
        ['activation', `INSERT INTO delegated_role_admin_activation (admin_user_id, namespace, enabled, revision) VALUES ($1, 'crm', true, gen_random_uuid())`, [user], `DELETE FROM delegated_role_admin_activation WHERE admin_user_id = $1`],
        ['e-learning scope', `INSERT INTO elearning_admin_scopes (org_id, user_id, directory_integration_id, directory_provider, directory_department_id, include_children, granted_by)
          SELECT i.org_id, $1, i.id, i.provider, d.id, true, $1 FROM directory_departments d JOIN directory_integrations i ON i.id = d.integration_id WHERE d.id = $2`,
        [user, department], `UPDATE elearning_admin_scopes SET revoked_at = now(), revoked_by = $1, revocation_reason = 'test' WHERE user_id = $1`],
        ['member group', `INSERT INTO platform_member_group_members (user_id, group_id) VALUES ($1, $2)`, [user, group], `DELETE FROM platform_member_group_members WHERE user_id = $1`],
        ['sheet grant', `INSERT INTO spreadsheet_permissions (sheet_id, subject_type, subject_id, user_id, perm_code) VALUES ($2, 'user', $1, $1, 'spreadsheet:read')`, [user, sheet], `DELETE FROM spreadsheet_permissions WHERE subject_id = $1`],
        ['record grant', `INSERT INTO record_permissions (sheet_id, record_id, subject_type, subject_id, access_level) VALUES ($2, 'r', 'user', $1, 'read')`, [user, sheet], `DELETE FROM record_permissions WHERE subject_id = $1`],
        ['view grant', `INSERT INTO meta_view_permissions (view_id, subject_type, subject_id, permission) VALUES ($2, 'user', $1, 'read')`, [user, sheet], `DELETE FROM meta_view_permissions WHERE subject_id = $1`],
        ['history audit grant', `INSERT INTO meta_history_audit_grants (base_id, subject_type, subject_id, granted_by, is_standing) VALUES ($2, 'user', $1, 'test', true)`, [user, sheet], `UPDATE meta_history_audit_grants SET revoked_at = now() WHERE subject_id = $1`],
      ]
      for (const [name, grant, params, revoke] of sources) {
        await q(grant, params)
        const answer = await moveHome(user, b)
        expect([name, answer.status, answer.body.error?.code]).toEqual([name, 409, 'HOME_ORG_GRANTS_REMAIN'])
        await q(revoke, [user])
      }
      // The platform administrator role is global and does not count; neither does a disabled admission (left above),
      // nor the self-service role every account is given at sign-in.
      await q(`INSERT INTO roles (id, name) VALUES ('attendance_employee', 'e') ON CONFLICT (id) DO NOTHING`)
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin'), ($1, 'attendance_employee')`, [user])
      const moved = await moveHome(user, b, { expectedRevision: 1 })
      expect(moved.body.data).toMatchObject({ changed: true, home: { orgId: b, revision: 2 } })
      expect((await homeDetail(user)).body.data).toMatchObject({ home: { orgId: b }, skippedBySync: [] })
      expect((await moveHome(user, b)).body.data).toMatchObject({ changed: false })
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [user, b])
      await refused(q(`UPDATE user_orgs SET is_active = true WHERE user_id = $1 AND org_id = $2`, [user, a]), 'uo_home_elsewhere')
    })

    it('refuses the command with a fixed code: unknown user, unknown or closed organization, stale revision, bad body', async () => {
      const a = await newOrg()
      const closed = await newOrg()
      await q(`UPDATE orgs SET status = 'closed', closed_at = now() WHERE org_id = $1`, [closed])
      const user = await newUser()
      const code = async (answer: Promise<Answer>) => { const a = await answer; return [a.status, a.body.error?.code] }
      expect(await code(moveHome('nobody', a))).toEqual([404, 'USER_NOT_FOUND'])
      expect(await code(homeDetail('nobody'))).toEqual([404, 'USER_NOT_FOUND'])
      expect(await code(moveHome(user, 'never-registered'))).toEqual([422, 'ORG_NOT_REGISTERED'])
      expect(await code(moveHome(user, closed))).toEqual([409, 'ORG_CLOSED'])
      expect(await code(moveHome(user, ''))).toEqual([400, 'ORG_ID_INVALID'])
      expect(await code(moveHome(user, a, { expectedRevision: 3 }))).toEqual([409, 'HOME_ORG_REVISION_CHANGED'])
      expect(await code(moveHome(user, a, { expectedRevision: '0' }))).toEqual([400, 'EXPECTED_REVISION_INVALID'])
      expect((await moveHome(user, a, { expectedRevision: 0 })).status).toBe(200)
    })

    /** Whether `pending` answers while the other transaction is still open, or is waiting on its lock. */
    const answeredOrWaiting = (pending: Promise<unknown>): Promise<'answered' | 'waiting'> => Promise.race([
      pending.then(() => 'answered' as const, () => 'answered' as const),
      until(async () => (await q(`SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`)).length > 0).then(() => 'waiting' as const),
    ])

    it('a grant in flight makes the home command wait and then refuse', async () => {
      const [a, b] = [await newOrg(), await newOrg()]
      const user = await newUser()
      expect((await moveHome(user, a)).status).toBe(200)
      const granting = await client()
      try {
        await granting.query('BEGIN')
        await granting.query(`INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'approvals:read')`, [user])
        const pending = moveHome(user, b)
        expect(await answeredOrWaiting(pending)).toBe('waiting')
        await granting.query('COMMIT')
        expect((await pending).body.error?.code).toBe('HOME_ORG_GRANTS_REMAIN')
        expect(await homeOf(user)).toBe(a)
      } finally {
        await granting.end()
      }
    })

    // These writers lock nothing of the user's: only holding their tables makes the command see them.
    it('a grant in flight on a table whose writers do not lock the user is waited for too', async () => {
      const [a, b] = [await newOrg(), await newOrg()]
      const user = await newUser()
      await join(user, a)
      await leave(user, a)
      const department = String((await q(`WITH i AS (
          INSERT INTO directory_integrations (org_id, provider, name, corp_id) VALUES ($1, 'dingtalk', $2, $2) RETURNING id)
        INSERT INTO directory_departments (integration_id, external_department_id, name)
        SELECT id, 'd', 'd' FROM i RETURNING id`, [a, `corp-${uid()}`]))[0].id)
      const group = String((await q(`INSERT INTO platform_member_groups (name) VALUES ($1) RETURNING id`, [`g-${uid()}`]))[0].id)
      const sheet = `sheet-${uid()}`
      await q(`INSERT INTO meta_sheets (id, name) VALUES ($1, 's')`, [sheet])
      const writers: Array<[string, string, unknown[], string]> = [
        ['sheet grant', `INSERT INTO spreadsheet_permissions (sheet_id, subject_type, subject_id, user_id, perm_code) VALUES ($2, 'user', $1, $1, 'spreadsheet:read')`, [user, sheet], `DELETE FROM spreadsheet_permissions WHERE subject_id = $1`],
        ['record grant', `INSERT INTO record_permissions (sheet_id, record_id, subject_type, subject_id, access_level) VALUES ($2, 'r', 'user', $1, 'read')`, [user, sheet], `DELETE FROM record_permissions WHERE subject_id = $1`],
        ['view grant', `INSERT INTO meta_view_permissions (view_id, subject_type, subject_id, permission) VALUES ($2, 'user', $1, 'read')`, [user, sheet], `DELETE FROM meta_view_permissions WHERE subject_id = $1`],
        ['history audit grant', `INSERT INTO meta_history_audit_grants (base_id, subject_type, subject_id, granted_by, is_standing) VALUES ($2, 'user', $1, 'test', true)`, [user, sheet], `UPDATE meta_history_audit_grants SET revoked_at = now() WHERE subject_id = $1`],
        ['e-learning scope', `INSERT INTO elearning_admin_scopes (org_id, user_id, directory_integration_id, directory_provider, directory_department_id, include_children, granted_by)
          SELECT i.org_id, $1, i.id, i.provider, d.id, true, $1 FROM directory_departments d JOIN directory_integrations i ON i.id = d.integration_id WHERE d.id = $2`,
        [user, department], `UPDATE elearning_admin_scopes SET revoked_at = now(), revoked_by = $1, revocation_reason = 'test' WHERE user_id = $1`],
        ['department scopes', `INSERT INTO delegated_role_admin_scopes (admin_user_id, namespace, directory_department_id) VALUES ($1, 'crm', $2)`, [user, department], `DELETE FROM delegated_role_admin_scopes WHERE admin_user_id = $1`],
        ['group scopes', `INSERT INTO delegated_role_admin_member_groups (admin_user_id, namespace, group_id) VALUES ($1, 'crm', $2)`, [user, group], `DELETE FROM delegated_role_admin_member_groups WHERE admin_user_id = $1`],
        ['activation', `INSERT INTO delegated_role_admin_activation (admin_user_id, namespace, enabled, revision) VALUES ($1, 'crm', true, gen_random_uuid())`, [user], `DELETE FROM delegated_role_admin_activation WHERE admin_user_id = $1`],
      ]
      for (const [name, grant, params, revoke] of writers) {
        const granting = await client()
        try {
          await granting.query('BEGIN')
          await granting.query(grant, params)
          const pending = moveHome(user, b)
          expect([name, await answeredOrWaiting(pending)]).toEqual([name, 'waiting'])
          await granting.query('COMMIT')
          expect([name, (await pending).body.error?.code, await homeOf(user)]).toEqual([name, 'HOME_ORG_GRANTS_REMAIN', a])
        } finally {
          await granting.end()
        }
        await q(revoke, [user])
      }
      expect((await moveHome(user, b)).status).toBe(200)

      // The same for a first membership of a user with no home: it waits, then meets the grant.
      const homeless = await newUser()
      const granting = await client()
      try {
        await granting.query('BEGIN')
        await granting.query(`INSERT INTO record_permissions (sheet_id, record_id, subject_type, subject_id, access_level) VALUES ($1, 'r2', 'user', $2, 'read')`, [sheet, homeless])
        const pending = join(homeless, b).then(() => 'joined', (e: { constraint?: string }) => e.constraint)
        expect(await answeredOrWaiting(pending)).toBe('waiting')
        await granting.query('COMMIT')
        expect(await pending).toBe('uo_home_elsewhere')
      } finally {
        await granting.end()
      }
    })
  })

  describe('the three bypasses and the session (appendix X.8 E2)', () => {
    beforeAll(() => setMode('enforcing'))

    /** The ADR's red case: one person, direct permission codes given in A, a session in B where they apply. */
    async function sessionIn(userId: string, orgId: string): Promise<{ tenantId: string | undefined; permissions: string[] } | null> {
      const { AuthService } = await import('../../src/auth/AuthService')
      const service = new AuthService()
      const email = String((await q(`SELECT email FROM users WHERE id = $1`, [userId]))[0].email)
      const signedIn = await service.login(email, 'mo-a3a-password', { tenantId: orgId })
      if (!signedIn) return null
      const verified = await service.verifyToken(signedIn.token)
      return verified ? { tenantId: verified.tenantId, permissions: verified.permissions } : null
    }
    async function signer(): Promise<string> {
      const bcrypt = await import('bcryptjs')
      const user = await newUser()
      await q(`UPDATE users SET password_hash = $2 WHERE id = $1`, [user, await bcrypt.default.hash('mo-a3a-password', 4)])
      return user
    }

    /** Signs in asking for `orgId` and calls the guarded route with that token. */
    async function callGuarded(userId: string, orgId: string): Promise<{ status: number; tenantId: string | null }> {
      const { AuthService } = await import('../../src/auth/AuthService')
      const email = String((await q(`SELECT email FROM users WHERE id = $1`, [userId]))[0].email)
      const signedIn = await new AuthService().login(email, 'mo-a3a-password', { tenantId: orgId })
      expect(signedIn, 'sign-in').not.toBeNull()
      const answer = await sent(api().get('/needs-approvals-read').set('Authorization', `Bearer ${signedIn!.token}`))
      return { status: answer.status, tenantId: (answer.body.data?.tenantId as string | null | undefined) ?? null }
    }

    it('a permission code given for one organization does not take effect in a session of another', async () => {
      const [a, b] = [await newOrg(), await newOrg()]
      const user = await signer()
      await join(user, a)
      await q(`INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'approvals:read')`, [user])
      // The guard decides from the database: in A the code lets the request through, and without a code it does not.
      expect(await callGuarded(user, a)).toEqual({ status: 200, tenantId: a })
      const without = await signer()
      await join(without, a)
      expect((await callGuarded(without, a)).status).toBe(403)

      // Today's main accepts this membership, and the request below is then let through in B on A's code.
      await join(user, b).then(() => undefined, () => undefined)
      await q(`INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'multitable:read')`, [user])
      const inB = await callGuarded(user, b)
      expect(inB.status === 200 && inB.tenantId === b, "A's permission code took effect in a session of B").toBe(false)
      expect(inB.tenantId).toBeNull()
      expect(await activeOrgs(user)).toEqual([a])
    })

    it('a session is checked against the home even if a membership got past the database rules', async () => {
      const [a, b] = [await newOrg(), await newOrg()]
      const user = await signer()
      await join(user, a)
      const restore = await client()
      try {
        // A restore runs without triggers: the one way a row outside the home can appear once enforced.
        await restore.query(`SET session_replication_role = replica`)
        await join(user, b, true, restore)
      } finally {
        await restore.end()
      }
      expect((await sessionIn(user, b))?.tenantId).toBeUndefined()
      expect((await sessionIn(user, a))?.tenantId).toBe(a)
      await setMode('shadow') // in shadow issuance is as before
      try {
        expect((await sessionIn(user, b))?.tenantId).toBe(b)
      } finally {
        await q(`DELETE FROM user_orgs WHERE user_id = $1 AND org_id = $2`, [user, b])
        await setMode('enforcing')
      }
    })

    it('bypass 1: the user of a membership row cannot change', async () => {
      const [a, b] = [await newOrg(), await newOrg()]
      const holder = await newUser()
      const other = await newUser()
      await join(holder, a)
      await join(other, b, false)
      await refused(q(`UPDATE user_orgs SET user_id = $2 WHERE user_id = $1`, [holder, other]), 'uo_subject_immutable')
      await refused(q(`UPDATE user_orgs SET user_id = $2 WHERE user_id = $1`, [other, holder]), 'uo_subject_immutable')
    })

    it('bypass 2: deleting every membership and the home does not let grants move to another organization', async () => {
      const [a, b] = [await newOrg(), await newOrg()]
      const user = await newUser()
      await join(user, a)
      await q(`INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'approvals:read')`, [user])
      await q(`DELETE FROM user_orgs WHERE user_id = $1`, [user])
      await refused(q(`DELETE FROM user_home_org WHERE user_id = $1`, [user]), 'uho_grants_remain')
      await refused(q(`TRUNCATE user_home_org`), 'uho_kept')
      await refused(join(user, b), 'uo_home_elsewhere')
      expect(await homeOf(user)).toBe(a)
      await q(`DELETE FROM user_permissions WHERE user_id = $1`, [user])
      await q(`DELETE FROM user_home_org WHERE user_id = $1`, [user]) // nothing granted: nothing to carry over
      await join(user, b)
      expect(await homeOf(user)).toBe(b)
    })

    it('bypass 3: multi is reached only from enforcing and with per-organization grants', async () => {
      const c = await client()
      const toMulti = () => c.query(`UPDATE org_isolation_rules SET mode = 'multi', changed_by = 'test' WHERE rule = 'single_home'`)
      try {
        for (const from of ['shadow', 'enforcing'] as const) {
          await setMode(from)
          await refused(toMulti(), 'oir_home_multi_needs_per_org')
        }
        await c.query('BEGIN')
        await c.query(`INSERT INTO org_isolation_rules (rule, mode, changed_by) VALUES ('grant_scope', 'per_org', 'test')`)
        await toMulti()
        await c.query('ROLLBACK')
      } finally {
        await c.end()
        // Past the triggers: were the guard missing, `multi` is one-way and the reset would hide the failed assertion.
        await bypassing(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule = 'single_home'`)
      }
    })

    it('the holds-grants predicate is declared STABLE, so PostgreSQL refuses a write inside it', async () => {
      expect(await q(`SELECT p.provolatile FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'mo' AND p.proname = 'mo_user_holds_grants'`)).toEqual([{ provolatile: 's' }])
    })
  })

  describe('each check on its own (mutation run T-20)', () => {
    beforeAll(() => setMode('enforcing'))

    it('leaves a row without its ids to the table\'s own NOT NULL', async () => {
      const a = await newOrg()
      const failure = (run: Promise<unknown>) => run.then(() => null, (e: { code?: string; table?: string }) => ({ code: e.code, table: e.table }))
      expect(await failure(q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES (NULL, $1, true)`, [a])))
        .toEqual({ code: '23502', table: 'user_orgs' })
      expect(await failure(q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, NULL, true)`, [await newUser()])))
        .toEqual({ code: '23502', table: 'user_orgs' })
    })

    it('does not judge again an active membership whose organization does not change', async () => {
      const [a, b] = [await newOrg(), await newOrg()]
      const user = await newUser()
      await join(user, a)
      await bypassing(`UPDATE user_home_org SET org_id = $2 WHERE user_id = $1`, [user, b])
      await q(`UPDATE user_orgs SET is_active = true WHERE user_id = $1`, [user])
      await q(`UPDATE user_orgs SET org_id = org_id WHERE user_id = $1`, [user])
      await bypassing(`UPDATE user_home_org SET org_id = $2 WHERE user_id = $1`, [user, a])
    })

    it('keeps a home another session is writing: a first membership of the same organization goes through', async () => {
      const a = await newOrg()
      const user = await newUser()
      const first = await client()
      try {
        await first.query('BEGIN')
        await first.query(`INSERT INTO user_home_org (user_id, org_id, set_by) VALUES ($1, $2, 'test')`, [user, a])
        const pending = join(user, a).then(() => 'joined', (e: { constraint?: string }) => e.constraint)
        await new Promise((resolve) => setTimeout(resolve, 200))
        await first.query('COMMIT')
        expect(await pending).toBe('joined')
      } finally {
        await first.end()
      }
    })

    it('without a home, an active membership elsewhere still decides: trigger, command and the sync pre-read', async () => {
      const [a, b] = [await newOrg(), await newOrg()]
      const user = await homeless(a)
      await refused(join(user, b), 'uo_home_elsewhere')
      expect(await homeOf(user)).toBeNull()
      const { isHomeOrgElsewhere } = await import('../../src/org/home-org')
      const runner = { query: (sql: string, params?: unknown[]) => pool.query(sql, params) }
      expect(await isHomeOrgElsewhere(runner, { userId: user, orgId: b })).toBe(true)
      expect(await isHomeOrgElsewhere(runner, { userId: user, orgId: a })).toBe(false)
      expect((await moveHome(user, b)).body.error?.code).toBe('HOME_ORG_ACTIVE_MEMBERSHIP')
      expect((await moveHome(user, a)).status).toBe(200)
    })

    it('never changes whose home a row is', async () => {
      const a = await newOrg()
      const user = await newUser()
      await join(user, a)
      await refused(q(`UPDATE user_home_org SET user_id = $2 WHERE user_id = $1`, [user, await newUser()]), 'uho_user_immutable')
    })

    it('counts users without a home and skipped sync members in the readiness report', async () => {
      const home = async () => ((await sent(api().get('/api/admin/directory/sources/readiness'))).body.data as Row).home as
        { usersWithoutHome: number; syncMembersSkipped: number }
      const before = await home()
      const user = await homeless(await newOrg())
      const account = randomUUID()
      await q(`INSERT INTO directory_home_org_reviews (integration_id, account_id, user_id, org_id, last_run_id)
        VALUES ($1, $2, $3, 'default', $4)`, [randomUUID(), account, user, randomUUID()])
      const after = await home()
      expect([after.usersWithoutHome - before.usersWithoutHome, after.syncMembersSkipped - before.syncMembersSkipped]).toEqual([1, 1])
      await q(`DELETE FROM directory_home_org_reviews WHERE account_id = $1`, [account])
      await q(`DELETE FROM user_orgs WHERE user_id = $1`, [user])
    })

    it('reads the request strictly: revision, user id and organization id', async () => {
      const a = await newOrg()
      const user = await newUser()
      const code = async (answer: Promise<Answer>) => { const got = await answer; return [got.status, got.body.error?.code] }
      for (const expectedRevision of [-1, 1.5, '0']) {
        expect(await code(moveHome(user, a, { expectedRevision }))).toEqual([400, 'EXPECTED_REVISION_INVALID'])
        expect(await code(switchRule('enforcing', { expectedRevision }))).toEqual([400, 'EXPECTED_REVISION_INVALID'])
      }
      expect(await code(moveHome('u'.repeat(255), a))).toEqual([404, 'USER_NOT_FOUND'])
      expect(await code(moveHome('u'.repeat(256), a))).toEqual([400, 'USER_ID_INVALID'])
      expect(await code(moveHome(user, 'o'.repeat(512)))).toEqual([422, 'ORG_NOT_REGISTERED'])
      expect(await code(moveHome(user, 'o'.repeat(513)))).toEqual([400, 'ORG_ID_INVALID'])
      expect(await code(sent(api().post(`/api/admin/users/${user}/home-org`).send({ orgId: 5 })))).toEqual([400, 'ORG_ID_INVALID'])
      expect((await moveHome(encodeURIComponent(` ${user} `), a)).status).toBe(200)
      expect(await homeOf(user)).toBe(a)
    })

    it('answers 503 when the switch row is missing, and changes nothing', async () => {
      const row = (await q(`SELECT * FROM org_isolation_rules WHERE rule = 'single_home'`))[0]
      await bypassing(`DELETE FROM org_isolation_rules WHERE rule = 'single_home'`)
      try {
        const answer = await switchRule('shadow')
        expect([answer.status, answer.body.error?.code]).toEqual([503, 'SINGLE_HOME_RULE_MISSING'])
      } finally {
        await bypassing(`INSERT INTO org_isolation_rules (rule, mode, revision, changed_by, changed_at)
          VALUES ($1, $2, $3, $4, $5)`, [row.rule, row.mode, row.revision, row.changed_by, row.changed_at])
      }
    })

    it('waits for a change of the same home before it compares the expected revision', async () => {
      const [a, b, c] = [await newOrg(), await newOrg(), await newOrg()]
      const user = await newUser()
      expect((await moveHome(user, a)).status).toBe(200)
      const writer = await client()
      try {
        await writer.query('BEGIN')
        await writer.query(`UPDATE user_home_org SET org_id = $2 WHERE user_id = $1`, [user, b])
        const pending = moveHome(user, c, { expectedRevision: 1 })
        await new Promise((resolve) => setTimeout(resolve, 300))
        await writer.query('COMMIT')
        expect((await pending).body.error?.code).toBe('HOME_ORG_REVISION_CHANGED')
        expect(await homeOf(user)).toBe(b)
      } finally {
        await writer.end()
      }
    })

    it('answers 409 HOME_ORG_ELSEWHERE from the local member route', async () => {
      const user = await newUser()
      expect((await moveHome(user, await newOrg())).status).toBe(200)
      const answer = await sent(api().post('/api/admin/directory/local/accounts').send({ localUserId: user }))
      expect([answer.status, answer.body.error?.code]).toEqual([409, 'HOME_ORG_ELSEWHERE'])
    })
  })

  describe('the six membership write points, enforced', () => {
    type Person = { ext: string; name: string; unionId: string; openId: string; email: string }
    let elsewhere: string

    const person = (tag: string): Person => {
      const base = `home-${tag}-${uid()}`
      return { ext: `${base}-ext`, name: base, unionId: `${base}-union`, openId: `${base}-open`, email: `${base}@example.test` }
    }
    function armDirectory(dept: string, people: Person[]): void {
      clientMocks.fetchDingTalkAppAccessToken.mockResolvedValue('token')
      clientMocks.listDingTalkDepartments.mockImplementation(async (_t: string, parent: string) =>
        parent === '1' ? [{ id: dept, parentId: '1', name: 'Department', order: 0, source: {} }] : [])
      clientMocks.getDingTalkDepartmentDetail.mockResolvedValue({ deptManagerUserIdList: [] })
      clientMocks.listDingTalkDepartmentUsers.mockImplementation(async (_t: string, id: string) => ({
        users: id === dept ? people.map((p) => ({ userId: p.ext, name: p.name, departmentIds: [dept], source: {} })) : [],
        nextCursor: null,
        hasMore: false,
      }))
      clientMocks.getDingTalkUserDetail.mockImplementation(async (_t: string, userId: string) => {
        const p = people.find((candidate) => candidate.ext === userId)
        return { userId, name: p?.name ?? userId, unionId: p?.unionId, openId: p?.openId, email: p?.email, departmentIds: [dept], source: {} }
      })
    }
    /** A connection of `default` whose directory holds `people`. */
    async function connection(people: Person[], extra: Record<string, unknown> = {}) {
      const dept = `dept-${uid()}`
      armDirectory(dept, people)
      const corpId = `corp-${uid()}`
      const integration = await sync.createDirectoryIntegration({
        name: `home-${uid()}`, corpId, appKey: `key-${uid()}`, appSecret: 'secret', ...extra,
      } as never)
      return { id: integration.id, corpId, dept }
    }
    async function account(integration: { id: string; corpId: string }, p: Person, userId: string | null): Promise<string> {
      const id = String((await q(`INSERT INTO directory_accounts
          (integration_id, corp_id, external_user_id, union_id, open_id, external_key, name, is_active, last_seen_at)
        VALUES ($1, $2, $3, $4, $5, $4, $6, true, now()) RETURNING id`,
      [integration.id, integration.corpId, p.ext, p.unionId, p.openId, p.name]))[0].id)
      if (userId) {
        await q(`INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
          VALUES ($1, $2, 'linked', 'manual')`, [id, userId])
      }
      return id
    }
    /** A user at home in another organization, with no membership in `default`. */
    async function outsider(extra: { activation?: string; email?: string } = {}): Promise<string> {
      const id = await newUser(extra)
      await q(`INSERT INTO user_home_org (user_id, org_id, set_by) VALUES ($1, $2, 'test')`, [id, elsewhere])
      return id
    }

    beforeAll(async () => {
      await setMode('enforcing')
      elsewhere = await newOrg(`elsewhere-${uid()}`)
    })

    it('1 admin user creation: the new user is at home in the organization they are created in', async () => {
      const org = await newOrg()
      const actorId = `actor-${uid()}`
      await newUser({ id: actorId })
      await q(`UPDATE users SET is_admin = true, role = 'admin' WHERE id = $1`, [actorId])
      await q(`INSERT INTO roles (id, name) VALUES ('admin', 'admin') ON CONFLICT (id) DO NOTHING`)
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')`, [actorId])
      const userId = randomUUID()
      await birth.createAdminUserBirthCommand({
        actorId, userId, email: `${userId}@example.test`, username: null, name: 'Born', mobile: null, employeeNo: null,
        department: null, position: null, hireDate: null, passwordHash: 'unused', mustChangePassword: true, role: 'user',
        directPermissions: [], isActive: true, roleId: '', admissionNamespaces: [], attendanceOrgId: org, actingOrgId: null,
        attendanceGroupId: null, attendanceGroupName: null, defaultShiftId: null, defaultShiftName: null,
        defaultShiftStartDate: null,
      } as never)
      expect(await homeOf(userId)).toBe(org)
    })

    it('1b an account created with direct permissions and an organization in one command is admitted', async () => {
      const org = await newOrg()
      const actorId = `actor-${uid()}`
      await newUser({ id: actorId })
      await q(`UPDATE users SET is_admin = true, role = 'admin' WHERE id = $1`, [actorId])
      await q(`INSERT INTO roles (id, name) VALUES ('admin', 'admin') ON CONFLICT (id) DO NOTHING`)
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')`, [actorId])
      await q(`INSERT INTO permissions (code, name) VALUES ('approvals:read', 'r') ON CONFLICT (code) DO NOTHING`)
      const userId = randomUUID()
      await birth.createAdminUserBirthCommand({
        actorId, userId, email: `${userId}@example.test`, username: null, name: 'Born', mobile: null, employeeNo: null,
        department: null, position: null, hireDate: null, passwordHash: 'unused', mustChangePassword: true, role: 'user',
        directPermissions: ['approvals:read'], isActive: true, roleId: '', admissionNamespaces: [], attendanceOrgId: org, actingOrgId: null,
        attendanceGroupId: null, attendanceGroupName: null, defaultShiftId: null, defaultShiftName: null,
        defaultShiftStartDate: null,
      } as never)
      expect([await homeOf(userId), await activeOrgs(userId)]).toEqual([org, [org]])
    })

    it('1c once enforced, a pending admission is given nothing to carry; activation decides its home and the next run grants', async () => {
      const prior = process.env.DIRECTORY_PENDING_ACTIVATION_ENABLED
      process.env.DIRECTORY_PENDING_ACTIVATION_ENABLED = 'true'
      try {
        const p = person('pending')
        const roleId = `role_pending_${uid()}`
        await q(`INSERT INTO roles (id, name) VALUES ($1, $1)`, [roleId])
        const dept = `dept-${uid()}`
        armDirectory(dept, [p])
        const integration = await sync.createDirectoryIntegration({
          name: `home-${uid()}`, corpId: `corp-${uid()}`, appKey: `key-${uid()}`, appSecret: 'secret',
          admissionMode: 'auto_for_scoped_departments', admissionDepartmentIds: [dept],
          memberGroupSyncMode: 'sync_scoped_departments', memberGroupDepartmentIds: [dept], memberGroupDefaultRoleIds: [roleId],
        } as never)
        const given = async (userId: string) => [
          (await q(`SELECT 1 FROM user_roles WHERE user_id = $1 AND role_id = $2`, [userId, roleId])).length,
          (await q(`SELECT 1 FROM platform_member_group_members WHERE user_id = $1`, [userId])).length,
          (await q(`SELECT 1 FROM directory_home_org_reviews WHERE user_id = $1`, [userId])).length,
        ]
        const run = async () => (await sync.syncDirectoryIntegration(integration.id, 'system:home', 'manual')).run.status
        expect(await run()).toBe('completed')
        const userId = String((await q(`SELECT id FROM users WHERE email = $1 AND activation_status = 'pending_activation'`, [p.email]))[0].id)
        expect([await homeOf(userId), await activeOrgs(userId), await given(userId)]).toEqual([null, [], [0, 0, 0]])
        expect(await run()).toBe('completed')
        expect(await given(userId)).toEqual([0, 0, 0])
        await activation.activatePendingUser({ userId, mode: 'admin_no_password', adminUserId: ADMIN.id })
        expect([await homeOf(userId), await activeOrgs(userId)]).toEqual(['default', ['default']])
        expect(await run()).toBe('completed')
        expect(await given(userId)).toEqual([1, 1, 0])
      } finally {
        if (prior === undefined) delete process.env.DIRECTORY_PENDING_ACTIVATION_ENABLED
        else process.env.DIRECTORY_PENDING_ACTIVATION_ENABLED = prior
      }
    })

    /** A pending account with a permission of its own, held by a connection of each organization given. */
    async function awaitingWithGrant(...orgs: string[]): Promise<string> {
      await q(`INSERT INTO permissions (code, name) VALUES ('approvals:read', 'r') ON CONFLICT (code) DO NOTHING`)
      const userId = await newUser({ activation: 'pending_activation' })
      for (const org of orgs) await heldBy(org, userId)
      await q(`INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'approvals:read')`, [userId])
      return userId
    }

    it('1d a pending account that already holds a grant is activated nowhere until it is revoked', async () => {
      const [own, other] = [await newOrg(), await newOrg()]
      const userId = await awaitingWithGrant(own)
      for (const org of [own, other]) {
        expect((await moveHome(userId, org)).body.error?.code).toBe('HOME_ORG_GRANTS_REMAIN')
        await refused(join(userId, org), 'uo_home_elsewhere')
      }
      await expect(activation.activatePendingUser({ userId, mode: 'admin_no_password', adminUserId: ADMIN.id }))
        .rejects.toMatchObject({ code: 'ACTIVATE_HOME_ORG_ELSEWHERE' })
      expect([await homeOf(userId), await activeOrgs(userId)]).toEqual([null, []])
      await q(`DELETE FROM user_permissions WHERE user_id = $1`, [userId])
      await activation.activatePendingUser({ userId, mode: 'admin_no_password', adminUserId: ADMIN.id })
      expect([await homeOf(userId), await activeOrgs(userId)]).toEqual([own, [own]])
    })

    it('1e sync leaves alone a pending account that another organization holds, and one with grants from nowhere known', async () => {
      const own = await newOrg()
      const [held, unowned] = [person('held'), person('unowned')]
      const heldId = await newUser({ activation: 'pending_activation', email: held.email })
      await heldBy(own, heldId)
      // No home, no membership, not pending, and a permission of its own.
      const unownedId = await newUser({ email: unowned.email })
      await q(`INSERT INTO permissions (code, name) VALUES ('approvals:read', 'r') ON CONFLICT (code) DO NOTHING`)
      await q(`INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'approvals:read')`, [unownedId])

      const integration = await connection([held, unowned])
      const heldAccount = await account(integration, held, null)
      await account(integration, unowned, unownedId)
      await q(`INSERT INTO user_external_identities (id, provider, external_key, local_user_id, corp_id, provider_open_id, provider_union_id)
        VALUES ($1, 'dingtalk', $2, $3, $4, $5, $2)`, [randomUUID(), held.unionId, heldId, integration.corpId, held.openId])

      const run = await sync.syncDirectoryIntegration(integration.id, 'system:home', 'manual')
      expect(run.run.status).toBe('completed')
      expect((await q(`SELECT link_status FROM directory_account_links WHERE directory_account_id = $1`, [heldAccount]))[0]?.link_status).toBe('unmatched')
      expect([await activeOrgs(unownedId), await homeOf(unownedId), await homeOf(heldId)]).toEqual([[], null, null])
      expect((await q(`SELECT user_id FROM directory_home_org_reviews WHERE integration_id = $1`, [integration.id])).map((r) => r.user_id).sort())
        .toEqual([heldId, unownedId].sort())
    })

    it('1f activation compares a named organization with the source one as written, spaces around it included', async () => {
      const padded = await newOrg(` padded-${uid()}`)
      const userId = await newUser({ activation: 'pending_activation' })
      await heldBy(padded, userId)
      await activation.activatePendingUser({ userId, orgId: padded, mode: 'admin_no_password', adminUserId: ADMIN.id })
      expect(await activeOrgs(userId)).toEqual([padded])
    })

    it('2 activation: refused with its own code, the user stays pending and gets no membership', async () => {
      const p = person('activate')
      const userId = await outsider({ activation: 'pending_activation', email: p.email })
      const integration = await connection([p])
      await account(integration, p, userId)
      await expect(activation.activatePendingUser({ userId, mode: 'admin_no_password', adminUserId: ADMIN.id }))
        .rejects.toMatchObject({ code: 'ACTIVATE_HOME_ORG_ELSEWHERE' })
      expect((await q(`SELECT activation_status FROM users WHERE id = $1`, [userId]))[0].activation_status).toBe('pending_activation')
      expect(await activeOrgs(userId)).toEqual([])
    })

    it('3a sync: the run completes, only the person elsewhere is skipped, with a review row that a later run settles', async () => {
      const [away, here] = [person('away'), person('here')]
      const awayId = await outsider({ email: away.email })
      const hereId = await newUser({ email: here.email })
      const integration = await connection([away, here])
      const accountId = await account(integration, away, awayId)
      await account(integration, here, hereId)

      const run = await sync.syncDirectoryIntegration(integration.id, 'system:home', 'manual')
      expect(run.run.status).toBe('completed')
      expect(await activeOrgs(awayId)).toEqual([])
      expect(await activeOrgs(hereId)).toEqual(['default'])
      expect(await q(`SELECT account_id, user_id, org_id FROM directory_home_org_reviews WHERE integration_id = $1`, [integration.id]))
        .toEqual([{ account_id: accountId, user_id: awayId, org_id: 'default' }])
      expect((await homeDetail(awayId)).body.data).toMatchObject({
        home: { orgId: elsewhere }, skippedBySync: [{ integrationId: integration.id, accountId, orgId: 'default' }],
      })

      expect((await moveHome(awayId, 'default')).status).toBe(200)
      await sync.syncDirectoryIntegration(integration.id, 'system:home', 'manual')
      expect(await activeOrgs(awayId)).toEqual(['default'])
      expect(await q(`SELECT 1 FROM directory_home_org_reviews WHERE integration_id = $1`, [integration.id])).toEqual([])
    })

    it('3b manual bind: refused before any write; the route answers 409 HOME_ORG_ELSEWHERE', async () => {
      const p = person('bind')
      const userId = await outsider({ email: p.email })
      const integration = await connection([p])
      const accountId = await account(integration, p, null)
      const answer = await sent(api().post(`/api/admin/directory/accounts/${accountId}/bind`)
        .send({ localUserRef: userId, enableDingTalkGrant: false }))
      expect([answer.status, answer.body.error?.code]).toEqual([409, 'HOME_ORG_ELSEWHERE'])
      expect(await q(`SELECT 1 FROM directory_account_links WHERE directory_account_id = $1 AND link_status = 'linked'`, [accountId])).toEqual([])
      expect(await activeOrgs(userId)).toEqual([])
    })

    it('3c local member: refused and nothing is left behind', async () => {
      const userId = await outsider()
      await expect(local.createLocalAccount({ orgId: 'default', localUserId: userId, actorId: ADMIN.id }))
        .rejects.toMatchObject({ code: 'HOME_ORG_ELSEWHERE' })
      expect(await q(`SELECT 1 FROM directory_accounts WHERE external_user_id = $1`, [userId])).toEqual([])
      expect(await activeOrgs(userId)).toEqual([])
    })

    it('4 deactivation: an unbind is never refused and leaves the home', async () => {
      const p = person('unbind')
      const userId = await newUser({ email: p.email })
      const integration = await connection([p])
      const accountId = await account(integration, p, userId)
      await join(userId, 'default')
      await sync.unbindDirectoryAccount(accountId, { adminUserId: ADMIN.id })
      expect(await activeOrgs(userId)).toEqual([])
      expect(await homeOf(userId)).toBe('default')
    })

    it('5 offboarding and 6 restore: neither moves the home; a restore into another organization is refused', async () => {
      const [gone, stays] = [person('gone'), person('stays')]
      const userId = await newUser({ email: gone.email })
      const integration = await connection([stays], { defaultDeprovisionPolicy: 'disable_grant_only' })
      await account(integration, gone, userId)
      await join(userId, 'default')

      await sync.syncDirectoryIntegration(integration.id, 'system:home', 'manual')
      expect(await activeOrgs(userId)).toEqual([])
      expect(await homeOf(userId)).toBe('default')
      const eventId = String((await q(`SELECT id FROM directory_deprovision_events WHERE local_user_id = $1`, [userId]))[0].id)

      expect((await moveHome(userId, elsewhere)).status).toBe(200)
      armDirectory(integration.dept, [stays, gone])
      await sync.syncDirectoryIntegration(integration.id, 'system:home', 'manual')
      const refusedRestore = await sent(api().post(`/api/admin/directory/deprovision/events/${eventId}/restore`)
        .send({ mode: 'rehire' }))
      expect([refusedRestore.status, refusedRestore.body.error?.code]).toEqual([409, 'HOME_ORG_ELSEWHERE'])
      expect(await activeOrgs(userId)).toEqual([])
      expect(await homeOf(userId)).toBe(elsewhere)

      expect((await moveHome(userId, 'default')).status).toBe(200)
      await restoreApi.restoreDeprovisionEvent({ eventId, mode: 'rehire', adminUserId: ADMIN.id })
      expect(await activeOrgs(userId)).toEqual(['default'])
      expect(await homeOf(userId)).toBe('default')
    })
  })
})
