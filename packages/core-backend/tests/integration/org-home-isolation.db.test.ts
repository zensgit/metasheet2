/**
 * MO-A3a: one person, one company, seen from the other company. The home organization is installed by
 * org-home.db.test.ts; these cases are what must not cross it once `single_home` is enforced: grants carried into a
 * first or a new home, a directory connection of another company acting on the person, sessions and indirect channels
 * that read a membership restored around the triggers, organization ids that differ by a space, and the review rows.
 *
 * Runs in its own scratch database (migrated with the production `db:migrate`): the cases change database-wide switches.
 * Cases run in file order; the review rows come last, since they close the organization registry.
 */
import { randomUUID, createHash, randomBytes } from 'node:crypto'
import bcrypt from 'bcryptjs'
import express from 'express'
import { Pool, Client } from 'pg'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome } from '../helpers/scratch-database'

const clientMocks = vi.hoisted(() => ({
  fetchDingTalkAppAccessToken: vi.fn(),
  listDingTalkDepartments: vi.fn(),
  getDingTalkDepartmentDetail: vi.fn(),
  listDingTalkDepartmentUsers: vi.fn(),
  getDingTalkUserDetail: vi.fn(),
}))
// Only the directory reads are stubbed: the strict sign-in below runs the real exchange over its own transport.
vi.mock('../../src/integrations/dingtalk/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/integrations/dingtalk/client')>()), ...clientMocks,
}))

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('org-home-isolation.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip
const backendDir = path.resolve(__dirname, '../..')
const scratchName = `ms2_homeiso_${randomUUID().replace(/-/g, '').slice(0, 12)}`

suite('MO-A3a home organization: nothing crosses into another company (real tables)', () => {
  let admin: Pool
  let databaseUrl = ''
  const priorDatabaseUrl = process.env.DATABASE_URL

  beforeAll(async () => {
    assertSafeScratchDatabaseName(scratchName)
    admin = new Pool({ connectionString: baseUrl, max: 2 })
    await admin.query(`CREATE DATABASE ${scratchName}`)
    const parsed = new URL(baseUrl!)
    parsed.pathname = `/${scratchName}`
    databaseUrl = parsed.toString()
    const env = { ...process.env, DATABASE_URL: databaseUrl }
    delete env.MIGRATION_EXCLUDE
    const migrate = spawnSync('pnpm', ['run', '--silent', 'db:migrate'], { cwd: backendDir, env, encoding: 'utf8', timeout: 240_000 })
    if (migrate.status !== 0) throw new Error(`scratch migration failed: ${migrate.stderr.slice(-2000)}`)
    process.env.DATABASE_URL = databaseUrl
  }, 300_000)

  afterAll(async () => {
    const { poolManager } = await import('../../src/integration/db/connection-pool')
    await poolManager.close()
    if (priorDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = priorDatabaseUrl
    if (admin) {
      console.info(formatScratchDropOutcome('org-home-isolation', await dropScratchDatabase(admin, scratchName)))
      await admin.end()
    }
  }, 60_000)

  describe('grants carried into a new home', () => {
  const uid = () => randomUUID().slice(0, 8)
  const ADMIN = { id: 'atk7409-platform-admin', role: 'admin', roles: ['admin'] }
  const PASSWORD = 'atk7409-password'

  type Row = Record<string, unknown>

    let pool: Pool
    let app: express.Express
    let adminToken = ''
    let authService: typeof import('../../src/auth/AuthService').authService
    let birth: typeof import('../../src/admin/admin-user-birth-command')
    let priorEnv: Record<string, string | undefined>

    const q = async (sql: string, params?: unknown[]): Promise<Row[]> => (await pool.query(sql, params)).rows
    const newOrg = async (tag: string) => {
      const id = `org-${tag}-${uid()}`
      await q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'auto', 'test') ON CONFLICT (org_id) DO NOTHING`, [id])
      return id
    }
    const newUser = async (opts: { id?: string; email?: string; isAdmin?: boolean } = {}) => {
      const id = opts.id ?? `u-${uid()}`
      const email = opts.email ?? `${id}@atk.test`
      const hash = await bcrypt.hash(PASSWORD, 4)
      await q(
        `INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status, local_password_set, must_change_password)
         VALUES ($1, $1, $2, $1, $3, $4, $5, true, 'activated', true, false)`,
        [id, email, hash, opts.isAdmin ? 'admin' : 'user', Boolean(opts.isAdmin)],
      )
      return { id, email }
    }
    const setMode = (mode: 'shadow' | 'enforcing') =>
      q(`UPDATE org_isolation_rules SET mode = $1, changed_by = 'test' WHERE rule = 'single_home'`, [mode])

    beforeAll(async () => {
      priorEnv = {
        DATABASE_URL: process.env.DATABASE_URL,
        RBAC_TOKEN_TRUST: process.env.RBAC_TOKEN_TRUST,
        RBAC_BYPASS: process.env.RBAC_BYPASS,
        MULTI_ORG_ENABLED: process.env.MULTI_ORG_ENABLED,
        DIRECTORY_DEPROVISION_ENABLED: process.env.DIRECTORY_DEPROVISION_ENABLED,
      }
      process.env.DATABASE_URL = databaseUrl
      process.env.RBAC_TOKEN_TRUST = 'false'
      process.env.RBAC_BYPASS = 'false'
      process.env.MULTI_ORG_ENABLED = 'true'
      process.env.DIRECTORY_DEPROVISION_ENABLED = 'true'

      pool = new Pool({ connectionString: databaseUrl, max: 8 })
      await q(`INSERT INTO roles (id, name) VALUES ('admin', 'Admin') ON CONFLICT (id) DO NOTHING`)
      await q(`INSERT INTO permissions (code, name) VALUES ('approvals:read', 'Approvals Read') ON CONFLICT (code) DO NOTHING`)
      const adminUser = await newUser({ id: ADMIN.id, isAdmin: true })
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin') ON CONFLICT DO NOTHING`, [ADMIN.id])

      const authMod = await import('../../src/auth/AuthService')
      authService = authMod.authService
      const adminLogin = await authService.login(adminUser.email, PASSWORD)
      if (!adminLogin) throw new Error('admin login failed')
      adminToken = adminLogin.token
      birth = await import('../../src/admin/admin-user-birth-command')
          const { adminHomeOrgRouter } = await import('../../src/routes/admin-home-org')
      const { adminDirectoryRouter } = await import('../../src/routes/admin-directory')
      const { adminDirectoryLocalRouter } = await import('../../src/routes/admin-directory-local')
      const { jwtAuthMiddleware } = await import('../../src/auth/jwt-middleware')
      const { rbacGuard } = await import('../../src/rbac/rbac')

      app = express()
      app.use(express.json())
      // 为受保护路由提供真实 JWT 校验；为管理接口注入平台管理员身份
      app.get('/needs-approvals-read', jwtAuthMiddleware, rbacGuard('approvals', 'read'), (req, res) => {
        res.json({
          ok: true,
          data: {
            tenantId: (req as unknown as { authenticatedTenantId?: string }).authenticatedTenantId ?? null,
            userId: req.user?.id ?? null,
          },
        })
      })
      app.use((req, _res, next) => {
        ;(req as unknown as { user: unknown }).user = ADMIN
        next()
      })
      app.use('/api/admin', adminHomeOrgRouter())
      app.use('/api/admin/directory/local', adminDirectoryLocalRouter())
      app.use('/api/admin/directory', adminDirectoryRouter())
    }, 180_000)

    afterAll(async () => {
      await pool?.end()
      for (const [k, v] of Object.entries(priorEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    })

    it('A3A-2a grants held from an unknown organization take neither a new home nor a first membership', async () => {
      await setMode('enforcing')
      const orgA = await newOrg('2a-a')
      const orgB = await newOrg('2a-b')

      // 路径 (i): 模拟 shadow 期已离职且无 user_home_org 的原 A 公司员工，但仍保留 A 角色、直接权限、命名空间准入与 A 部门委派作用域
      await setMode('shadow')
      const roleA = `role_a_${uid()}`
      await q(`INSERT INTO roles (id, name) VALUES ($1, $1)`, [roleA])
      await q(`INSERT INTO role_permissions (role_id, permission_code) VALUES ($1, 'approvals:read')`, [roleA])
      const deptA = String((await q(
        `WITH i AS (
           INSERT INTO directory_integrations (org_id, provider, name, corp_id) VALUES ($1, 'dingtalk', $2, $2) RETURNING id
         )
         INSERT INTO directory_departments (integration_id, external_department_id, name)
         SELECT id, 'dept-a', 'OrgA Secret Dept' FROM i RETURNING id`,
        [orgA, `corp-2a-${uid()}`],
      ))[0].id)

      const userI = await newUser()
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [userI.id, orgA])
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)`, [userI.id, roleA])
      await q(`INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'approvals:read')`, [userI.id])
      await q(`INSERT INTO user_namespace_admissions (user_id, namespace, enabled) VALUES ($1, 'crm', true)`, [userI.id])
      await q(
        `INSERT INTO delegated_role_admin_scopes (admin_user_id, namespace, directory_department_id)
         VALUES ($1, 'crm', $2::uuid)`,
        [userI.id, deptA],
      )
      // 离职并清理 user_orgs / user_home_org（在 shadow 下合法，无 uho_grants_remain 检查）
      await q(`DELETE FROM user_orgs WHERE user_id = $1`, [userI.id])
      await q(`DELETE FROM user_home_org WHERE user_id = $1`, [userI.id])

      // 切到 enforcing：因为此时 userI 没有活跃成员，readiness ready=true，切换 200 成功
      const sw = await request(app).post('/api/admin/orgs/rules/single-home').set('Authorization', `Bearer ${adminToken}`).send({ mode: 'enforcing' })
      expect(sw.status).toBe(200)

      // 路径 (i) 在 enforcing 下直接把 userI 的本组织设成 orgB，并加入 orgB
      const moveRes = await request(app).post(`/api/admin/users/${userI.id}/home-org`).set('Authorization', `Bearer ${adminToken}`).send({ orgId: orgB })
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [userI.id, orgB]).catch(() => undefined)
      const loginI = await authService.login(userI.email, PASSWORD, { tenantId: orgB })
      const scopesLeftI = await q(`SELECT directory_department_id FROM delegated_role_admin_scopes WHERE admin_user_id = $1`, [userI.id])
      const membershipsOfB = async (userId: string) =>
        (await q(`SELECT 1 FROM user_orgs WHERE user_id = $1 AND org_id = $2 AND is_active`, [userId, orgB])).length

      // 路径 (ii) 已在 enforcing 下，通过管理员建号（无组织、直接赋予 approvals:read）后直接加入 orgB
      const userIIId = randomUUID()
      const userIIEmail = `${userIIId}@atk.test`
      await birth.createAdminUserBirthCommand({
        actorId: ADMIN.id,
        userId: userIIId,
        email: userIIEmail,
        username: null,
        name: 'Born No Org With Grant',
        mobile: null,
        employeeNo: null,
        department: null,
        position: null,
        hireDate: null,
        passwordHash: await bcrypt.hash(PASSWORD, 4),
        mustChangePassword: false,
        role: 'user',
        directPermissions: ['approvals:read'],
        isActive: true,
        roleId: '',
        admissionNamespaces: [],
        attendanceOrgId: null,
        actingOrgId: null,
        attendanceGroupId: null,
        attendanceGroupName: null,
        defaultShiftId: null,
        defaultShiftName: null,
        defaultShiftStartDate: null,
      } as never)
      const joinIIErr = await q(
        `INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`,
        [userIIId, orgB],
      ).then(() => null, (e: { constraint?: string }) => e.constraint ?? 'error')
      const loginII = await authService.login(userIIEmail, PASSWORD, { tenantId: orgB })

      expect({
        pathI_moveStatus: moveRes.status,
        pathI_moveCode: moveRes.body?.error?.code ?? null,
        pathI_membershipsOfB: await membershipsOfB(userI.id),
        pathI_sessionTenant: loginI?.user.tenantId ?? null,
        // the refusal changes nothing: what was granted stays where it was, for an administrator to revoke
        pathI_orgADeptScopesStillHeld: scopesLeftI.length,
        pathII_joinErr: joinIIErr,
        pathII_membershipsOfB: await membershipsOfB(userIIId),
        pathII_sessionTenant: loginII?.user.tenantId ?? null,
      }).toEqual({
        pathI_moveStatus: 409,
        pathI_moveCode: 'HOME_ORG_GRANTS_REMAIN',
        pathI_membershipsOfB: 0,
        pathI_sessionTenant: null,
        pathI_orgADeptScopesStillHeld: 1,
        pathII_joinErr: 'uo_home_elsewhere',
        pathII_membershipsOfB: 0,
        pathII_sessionTenant: null,
      })
    })

    it('A3A-2b a member group and a sheet grant hold the move until each is revoked', async () => {
      await setMode('enforcing')
      const orgA = await newOrg('2b-a')
      const orgB = await newOrg('2b-b')
      const user = await newUser()
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [user.id, orgA])

      // 在 A 公司构建多维表、记录、成员组、表级权限（read+write+manage_automation）和订阅 Webhook
      const baseA = `base-a-${uid()}`
      const sheetA = `sheet-a-${uid()}`
      const recordA = `rec-a-${uid()}`
      const groupA = String((await q(`INSERT INTO platform_member_groups (name, org_id) VALUES ($1, $2) RETURNING id`, [`grp-a-${uid()}`, orgA]))[0].id)

      await q(`INSERT INTO meta_bases (id, name, owner_id, org_id) VALUES ($1, 'OrgA Secret Base', $2, $3)`, [baseA, ADMIN.id, orgA])
      await q(`INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, 'OrgA Secret Sheet', $2)`, [sheetA, baseA])
      await q(`INSERT INTO meta_records (id, sheet_id, data) VALUES ($1, $2, $3::jsonb)`, [
        recordA,
        sheetA,
        JSON.stringify({ secret: 'ORGA-SALARY-99999' }),
      ])
      await q(`INSERT INTO platform_member_group_members (group_id, user_id) VALUES ($1::uuid, $2)`, [groupA, user.id])
      for (const perm of ['spreadsheet:read', 'spreadsheet:write', 'multitable:write']) {
        await q(
          `INSERT INTO spreadsheet_permissions (sheet_id, subject_type, subject_id, perm_code)
           VALUES ($1, 'member-group', $2, $3)`,
          [sheetA, groupA, perm],
        )
      }
      await q(
        `INSERT INTO spreadsheet_permissions (sheet_id, subject_type, subject_id, user_id, perm_code)
         VALUES ($1, 'user', $2, $2, 'spreadsheet:write')`,
        [sheetA, user.id],
      )


      // 用户从 A 公司离职（只停用 user_orgs），随后平台管理员把其本组织迁到 B 公司
      await q(`UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2`, [user.id, orgA])
      const moveRes = await request(app).post(`/api/admin/users/${user.id}/home-org`).set('Authorization', `Bearer ${adminToken}`).send({ orgId: orgB })
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [user.id, orgB]).catch(() => undefined)

      const loginB = await authService.login(user.email, PASSWORD, { tenantId: orgB })

      expect({
        moveStatus: moveRes.status,
        moveCode: moveRes.body?.error?.code ?? null,
        home: (await q(`SELECT org_id FROM user_home_org WHERE user_id = $1`, [user.id]))[0]?.org_id ?? null,
        sessionTenant: loginB?.user.tenantId ?? null,
      }).toEqual({ moveStatus: 409, moveCode: 'HOME_ORG_GRANTS_REMAIN', home: orgA, sessionTenant: null })

      // Each table grant holds the move on its own, and with all of them revoked it goes through.
      const move = () => request(app).post(`/api/admin/users/${user.id}/home-org`).set('Authorization', `Bearer ${adminToken}`).send({ orgId: orgB })
      await q(`DELETE FROM platform_member_group_members WHERE user_id = $1`, [user.id])
      expect((await move()).body?.error?.code, 'a sheet grant addressed to the user').toBe('HOME_ORG_GRANTS_REMAIN')
      await q(`DELETE FROM spreadsheet_permissions WHERE subject_id = $1`, [user.id])
      expect((await move()).status).toBe(200)
    })
  })

  describe('a directory connection of another organization', () => {
  const uid = () => randomUUID().slice(0, 8)
  const ADMIN = { id: 'atk7409-sync-admin', role: 'admin', roles: ['admin'] }
  const PASSWORD = 'atk7409-sync-password'

  type Row = Record<string, unknown>
  type Person = { ext: string; name: string; unionId: string; openId: string; email: string }

  function armDirectory(dept: string, people: Person[]) {
    clientMocks.fetchDingTalkAppAccessToken.mockResolvedValue('token')
    clientMocks.listDingTalkDepartments.mockImplementation(async (_t: string, parent: string) =>
      parent === '1' ? [{ id: dept, parentId: '1', name: 'OrgB Dept', order: 0, source: {} }] : [])
    clientMocks.getDingTalkDepartmentDetail.mockResolvedValue({ deptManagerUserIdList: [] })
    clientMocks.listDingTalkDepartmentUsers.mockImplementation(async (_t: string, id: string) => ({
      users: id === dept ? people.map((p) => ({ userId: p.ext, name: p.name, departmentIds: [dept], source: {} })) : [],
      nextCursor: null,
      hasMore: false,
    }))
    clientMocks.getDingTalkUserDetail.mockImplementation(async (_t: string, userId: string) => {
      const p = people.find((c) => c.ext === userId)
      return {
        userId,
        name: p?.name ?? userId,
        unionId: p?.unionId,
        openId: p?.openId,
        email: p?.email,
        departmentIds: [dept],
        source: {},
      }
    })
  }

    let pool: Pool
    let app: express.Express
    let adminToken = ''
    let sync: typeof import('../../src/directory/directory-sync')
    let authService: typeof import('../../src/auth/AuthService').authService
    let priorEnv: Record<string, string | undefined>

    const q = async (sql: string, params?: unknown[]): Promise<Row[]> => (await pool.query(sql, params)).rows
    const person = (tag: string): Person => {
      const base = `atk-${tag}-${uid()}`
      return { ext: `${base}-ext`, name: base, unionId: `${base}-union`, openId: `${base}-open`, email: `${base}@atk.test` }
    }
    const newOrg = async (tag: string) => {
      const id = `org-${tag}-${uid()}`
      await q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'auto', 'test') ON CONFLICT (org_id) DO NOTHING`, [id])
      return id
    }
    const newUser = async (email: string, id = `u-${uid()}`) => {
      const hash = await bcrypt.hash(PASSWORD, 4)
      await q(
        `INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status, local_password_set, must_change_password)
         VALUES ($1, $1, $2, $1, $3, 'user', false, true, 'activated', true, false)`,
        [id, email, hash],
      )
      return id
    }

    beforeAll(async () => {
      priorEnv = {
        DATABASE_URL: process.env.DATABASE_URL,
        RBAC_TOKEN_TRUST: process.env.RBAC_TOKEN_TRUST,
        RBAC_BYPASS: process.env.RBAC_BYPASS,
        MULTI_ORG_ENABLED: process.env.MULTI_ORG_ENABLED,
        DIRECTORY_DEPROVISION_ENABLED: process.env.DIRECTORY_DEPROVISION_ENABLED,
      }
      process.env.DATABASE_URL = databaseUrl
      process.env.RBAC_TOKEN_TRUST = 'false'
      process.env.RBAC_BYPASS = 'false'
      process.env.MULTI_ORG_ENABLED = 'true'
      process.env.DIRECTORY_DEPROVISION_ENABLED = 'true'

      pool = new Pool({ connectionString: databaseUrl, max: 6 })
      await q(`INSERT INTO roles (id, name) VALUES ('admin', 'Admin') ON CONFLICT (id) DO NOTHING`)
      await q(`INSERT INTO permissions (code, name) VALUES ('approvals:read', 'Approvals Read') ON CONFLICT (code) DO NOTHING`)
      await q(
        `INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status, local_password_set, must_change_password)
         VALUES ($1, $1, $2, 'Sync Admin', $3, 'admin', true, true, 'activated', true, false)
         ON CONFLICT (id) DO NOTHING`,
        [ADMIN.id, `${ADMIN.id}@atk.test`, await bcrypt.hash(PASSWORD, 4)],
      )
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin') ON CONFLICT DO NOTHING`, [ADMIN.id])
      await q(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule = 'single_home'`)

      sync = await import('../../src/directory/directory-sync')
      authService = (await import('../../src/auth/AuthService')).authService
      const adminLogin = await authService.login(`${ADMIN.id}@atk.test`, PASSWORD)
      if (!adminLogin) throw new Error('sync admin login failed')
      adminToken = adminLogin.token
      const { jwtAuthMiddleware } = await import('../../src/auth/jwt-middleware')
      const { rbacGuard } = await import('../../src/rbac/rbac')
      const { adminHomeOrgRouter } = await import('../../src/routes/admin-home-org')

      app = express()
      app.use(express.json())
      app.get('/needs-approvals-read', jwtAuthMiddleware, rbacGuard('approvals', 'read'), (req, res) => {
        res.json({ ok: true, data: { tenantId: (req as unknown as { authenticatedTenantId?: string }).authenticatedTenantId ?? null } })
      })
      app.get('/whoami', jwtAuthMiddleware, (req, res) => {
        res.json({ ok: true, data: { userId: req.user?.id ?? null } })
      })
      app.use((req, _res, next) => {
        ;(req as unknown as { user: unknown }).user = ADMIN
        next()
      })
      app.use('/api/admin', adminHomeOrgRouter())
    }, 180_000)

    afterAll(async () => {
      await pool?.end()
      for (const [k, v] of Object.entries(priorEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    })

    it('A3A-3a a sync of another organization gives the person no link, group, role or admission, and leaves their evidence', async () => {
      const orgA = await newOrg('3a-a')
      const roleB = `role_b_${uid()}`
      await q(`INSERT INTO roles (id, name) VALUES ($1, $1)`, [roleB])
      await q(`INSERT INTO role_permissions (role_id, permission_code) VALUES ($1, 'approvals:read')`, [roleB])

      const aliceP = person('alice3a')
      const aliceId = await newUser(aliceP.email)
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [aliceId, orgA])

      // 在 default(作为公司 B) 创建开启投影成员组与默认角色/命名空间的钉钉目录连接
      const deptB = `dept-b-${uid()}`
      armDirectory(deptB, [aliceP])
      const corpB = `corp-b-${uid()}`
      const intB = await sync.createDirectoryIntegration({
        name: `int-b-${uid()}`,
        corpId: corpB,
        appKey: `key-b-${uid()}`,
        appSecret: 'secret',
        memberGroupSyncMode: 'sync_scoped_departments',
        memberGroupDepartmentIds: [deptB],
        memberGroupDefaultRoleIds: [roleB],
        memberGroupDefaultNamespaces: ['attendance'],
      } as never)
      const accBId = String((await q(
        `INSERT INTO directory_accounts
           (integration_id, corp_id, external_user_id, union_id, open_id, external_key, name, email, is_active, last_seen_at)
         VALUES ($1::uuid, $2, $3, $4, $5, $4, $6, $7, true, now()) RETURNING id`,
        [intB.id, corpB, aliceP.ext, aliceP.unionId, aliceP.openId, aliceP.name, aliceP.email],
      ))[0].id)
      // 不预先挂 linked 链接，改为在 B 公司(corpB)写入 user_external_identities 让同步走 external_identity 自动匹配，
      // 从而验证跳过跨公司人员时既新建出 linked 绑定，又真实将 A 公司历史 applied 离职证据冲销为 superseded
      await q(
        `INSERT INTO user_external_identities (id, provider, external_key, local_user_id, corp_id, provider_open_id, provider_union_id)
         VALUES ($1::uuid, 'dingtalk', $2, $3, $4, $5, $6)`,
        [randomUUID(), aliceP.unionId, aliceId, corpB, aliceP.openId, aliceP.unionId],
      )
      // 在 A 公司给 alice 记一条历史 applied 离职证据，检验同步是否冲掉
      const evAId = randomUUID()
      const runAId = randomUUID()
      const intAId = String((await q(
        `INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled)
         VALUES ($1, 'dingtalk', $2, $3, 'active', false) RETURNING id`,
        [orgA, `int-a-${uid()}`, `corp-a-${uid()}`],
      ))[0].id)
      const accAId = String((await q(
        `INSERT INTO directory_accounts (integration_id, corp_id, external_user_id, external_key, name, is_active)
         VALUES ($1::uuid, 'ca', $2, $2, 'aliceA', false) RETURNING id`,
        [intAId, `ea-${uid()}`],
      ))[0].id)
      await q(
        `INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
         VALUES ($1::uuid, $2, 'linked', 'manual')`,
        [accAId, aliceId],
      )
      await q(
        `INSERT INTO directory_sync_runs (id, integration_id, status, triggered_by, trigger_source)
         VALUES ($1::uuid, $2::uuid, 'completed', 'test', 'manual')`,
        [runAId, intAId],
      )
      await q(
        `INSERT INTO directory_deprovision_events (
           id, integration_id, directory_account_id, run_id, local_user_id, org_id,
           policy, status, triggered_by, access_generation_at_apply,
           link_witness_account_id, link_witness_local_user_id
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, 'disable_grant_only', 'applied', 'test', 1, $3::uuid, $5)`,
        [evAId, intAId, accAId, runAId, aliceId, orgA],
      )

      // B 公司同步：虽跳过 user_orgs，仍写 review 行并污染角色/成员组/命名空间/离职证据
      const run = await sync.syncDirectoryIntegration(intB.id, 'system:sync-b', 'manual')
      expect(run.run.status).toBe('completed')

      const reviewRows = await q(`SELECT 1 FROM directory_home_org_reviews WHERE integration_id = $1::uuid AND user_id = $2`, [intB.id, aliceId])
      const linkRows = await q(`SELECT link_status FROM directory_account_links WHERE directory_account_id = $1::uuid`, [accBId])
      const memberOrgsInB = await q(`SELECT org_id FROM user_orgs WHERE user_id = $1 AND org_id = 'default' AND is_active`, [aliceId])
      const injectedRoles = await q(`SELECT role_id FROM user_roles WHERE user_id = $1 AND role_id = $2`, [aliceId, roleB])
      const injectedGroups = await q(`SELECT group_id FROM platform_member_group_members WHERE user_id = $1`, [aliceId])
      const injectedAdmissions = await q(`SELECT namespace FROM user_namespace_admissions WHERE user_id = $1 AND namespace = 'attendance' AND enabled`, [aliceId])
      const evAStatus = String((await q(`SELECT status FROM directory_deprovision_events WHERE id = $1::uuid`, [evAId]))[0].status)

      // alice 在 A 公司会话里直接享有 B 公司塞入的 approvals:read
      const loginA = await authService.login(aliceP.email, PASSWORD, { tenantId: orgA })
      const guardA = loginA
        ? await request(app).get('/needs-approvals-read').set('Authorization', `Bearer ${loginA.token}`)
        : null

      // 且 alice 离开 A 公司后因背着 B 公司塞入的角色，无法迁移本组织
      await q(`UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2`, [aliceId, orgA])
      const moveRes = await request(app).post(`/api/admin/users/${aliceId}/home-org`).set('Authorization', `Bearer ${adminToken}`).send({ orgId: 'default' })

      expect({
        skippedReviewWritten: reviewRows.length,
        memberOrgsInB: memberOrgsInB.length,
        linkStatusInB: linkRows[0]?.link_status ?? null,
        injectedRoleBCount: injectedRoles.length,
        injectedGroupBCount: injectedGroups.length,
        injectedAdmissionBCount: injectedAdmissions.length,
        orgADeprovisionEventStatus: evAStatus,
        guardStatusInOrgA: guardA?.status ?? null,
        moveHomeStatusAfterLeave: moveRes.status,
        moveHomeCodeAfterLeave: moveRes.body?.error?.code ?? null,
      }).toEqual({
        skippedReviewWritten: 1,
        memberOrgsInB: 0,
        linkStatusInB: 'unmatched',
        injectedRoleBCount: 0,
        injectedGroupBCount: 0,
        injectedAdmissionBCount: 0,
        orgADeprovisionEventStatus: 'applied',
        guardStatusInOrgA: 403,
        moveHomeStatusAfterLeave: 200,
        moveHomeCodeAfterLeave: null,
      })
    })

    it('A3A-3b a departure in another organization does not switch the account off', async () => {
      const orgA = await newOrg('3b-a')
      const aliceP = person('alice3b')
      const staysP = person('stays3b')
      const aliceId = await newUser(aliceP.email)
      const staysId = await newUser(staysP.email)
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [aliceId, orgA])
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, 'default', true)`, [staysId])

      // 确认 alice 在 A 公司当前会话正常可用
      const loginA = await authService.login(aliceP.email, PASSWORD, { tenantId: orgA })
      expect(loginA).not.toBeNull()
      const whoBefore = await request(app).get('/whoami').set('Authorization', `Bearer ${loginA!.token}`)
      expect(whoBefore.status).toBe(200)

      const deptB = `dept-3b-${uid()}`
      const corpB = `corp-3b-${uid()}`
      armDirectory(deptB, [aliceP, staysP])
      const intB = await sync.createDirectoryIntegration({
        name: `int-3b-${uid()}`,
        corpId: corpB,
        appKey: `key-3b-${uid()}`,
        appSecret: 'secret',
        defaultDeprovisionPolicy: 'mark_inactive',
      } as never)
      for (const [p, uId] of [[aliceP, aliceId], [staysP, staysId]] as const) {
        const accId = String((await q(
          `INSERT INTO directory_accounts
             (integration_id, corp_id, external_user_id, union_id, open_id, external_key, name, email, is_active, last_seen_at)
           VALUES ($1::uuid, $2, $3, $4, $5, $4, $6, $7, true, now()) RETURNING id`,
          [intB.id, corpB, p.ext, p.unionId, p.openId, p.name, p.email],
        ))[0].id)
        await q(
          `INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
           VALUES ($1::uuid, $2, 'linked', 'manual')`,
          [accId, uId],
        )
      }

      // 第一轮 B 同步：alice 因本组织在 A 被跳过（无 B 成员资格），但保留 linked
      const r1 = await sync.syncDirectoryIntegration(intB.id, 'system:sync-b', 'manual')
      expect(r1.run.status).toBe('completed')
      expect((await q(`SELECT org_id FROM user_orgs WHERE user_id = $1 AND org_id = 'default' AND is_active`, [aliceId])).length).toBe(0)

      // 第二轮 B 同步：alice 从 B 钉钉花名册移除（stays 仍在，避免触发空名单熔断）
      armDirectory(deptB, [staysP])
      const r2 = await sync.syncDirectoryIntegration(intB.id, 'system:sync-b', 'manual')
      expect(r2.run.status).toBe('completed')

      const aliceRow = (await q(`SELECT is_active FROM users WHERE id = $1`, [aliceId]))[0]
      const whoAfter = await request(app).get('/whoami').set('Authorization', `Bearer ${loginA!.token}`)

      expect({
        aliceIsActive: aliceRow?.is_active,
        orgASessionStatusAfterOrgBRemoval: whoAfter.status,
      }).toEqual({
        aliceIsActive: true,
        orgASessionStatusAfterOrgBRemoval: 200,
      })
    })
  })

  describe('sessions and indirect channels', () => {
  const uid = () => randomUUID().slice(0, 8)
  const ADMIN = { id: 'atk7409-ch-admin', role: 'admin', roles: ['admin'] }
  const PASSWORD = 'atk7409-ch-password'
  const STRICT_MATERIAL = {
    appKey: 'atk7409-app-key',
    appSecret: 'atk7409-app-secret',
    baseUrl: 'https://directory.invalid/atk',
    workNotificationAgentId: 'atk-agent',
  }

  type Row = Record<string, unknown>

    let pool: Pool
    let app: express.Express
    let adminToken = ''
    let authService: typeof import('../../src/auth/AuthService').authService
    let strictMod: typeof import('../../src/auth/strict-dingtalk-entry')
    let rtAuthMod: typeof import('../../src/realtime-authz/authority-read')
    let rtBindMod: typeof import('../../src/realtime-authz/session-binding')
    let autoLiveMod: typeof import('../../src/integration/automation-live-authority')
    let autoExecMod: typeof import('../../src/multitable/automation-executor')
    let fingerprintMod: typeof import('../../src/auth/admin-grant-application-material')
    let priorEnv: Record<string, string | undefined>

    const q = async (sql: string, params?: unknown[]): Promise<Row[]> => (await pool.query(sql, params)).rows
    const newClient = async () => {
      const c = new Client({ connectionString: databaseUrl })
      await c.connect()
      return c
    }
    const newOrg = async (id = `org-${uid()}`) => {
      await q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'auto', 'test') ON CONFLICT (org_id) DO NOTHING`, [id])
      return id
    }
    const newUser = async (opts: { id?: string; email?: string; isAdmin?: boolean } = {}) => {
      const id = opts.id ?? `u-${uid()}`
      const email = opts.email ?? `${id}@atk.test`
      const hash = await bcrypt.hash(PASSWORD, 4)
      await q(
        `INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status, local_password_set, must_change_password, access_generation)
         VALUES ($1, $1, $2, $1, $3, $4, $5, true, 'activated', true, false, 1)`,
        [id, email, hash, opts.isAdmin ? 'admin' : 'user', Boolean(opts.isAdmin)],
      )
      return { id, email }
    }
    const bypassing = async (sql: string, params?: unknown[]) => {
      const c = await newClient()
      try {
        await c.query('SET session_replication_role = replica')
        await c.query(sql, params)
      } finally {
        await c.query('SET session_replication_role = origin').catch(() => undefined)
        await c.end()
      }
    }

    beforeAll(async () => {
      priorEnv = {
        DATABASE_URL: process.env.DATABASE_URL,
        RBAC_TOKEN_TRUST: process.env.RBAC_TOKEN_TRUST,
        RBAC_BYPASS: process.env.RBAC_BYPASS,
        MULTI_ORG_ENABLED: process.env.MULTI_ORG_ENABLED,
        EXTERNAL_LOGIN_STRICT_SESSION_MAX_AGE_SECONDS: process.env.EXTERNAL_LOGIN_STRICT_SESSION_MAX_AGE_SECONDS,
      }
      process.env.DATABASE_URL = databaseUrl
      process.env.RBAC_TOKEN_TRUST = 'false'
      process.env.RBAC_BYPASS = 'false'
      process.env.MULTI_ORG_ENABLED = 'true'
      process.env.EXTERNAL_LOGIN_STRICT_SESSION_MAX_AGE_SECONDS = '3600'

      pool = new Pool({ connectionString: databaseUrl, max: 8 })
      await q(`INSERT INTO roles (id, name) VALUES ('admin', 'Admin') ON CONFLICT (id) DO NOTHING`)
      await q(`INSERT INTO permissions (code, name) VALUES ('approvals:read', 'Approvals Read'), ('integration:admin', 'Integration Admin'), ('role:admin', 'Role Admin') ON CONFLICT (code) DO NOTHING`)
      const adminUser = await newUser({ id: ADMIN.id, isAdmin: true })
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin') ON CONFLICT DO NOTHING`, [ADMIN.id])
      await q(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule = 'single_home'`)

      authService = (await import('../../src/auth/AuthService')).authService
      const adminLogin = await authService.login(adminUser.email, PASSWORD)
      if (!adminLogin) throw new Error('ch admin login failed')
      adminToken = adminLogin.token
      strictMod = await import('../../src/auth/strict-dingtalk-entry')
      rtAuthMod = await import('../../src/realtime-authz/authority-read')
      rtBindMod = await import('../../src/realtime-authz/session-binding')
      autoLiveMod = await import('../../src/integration/automation-live-authority')
      autoExecMod = await import('../../src/multitable/automation-executor')
      fingerprintMod = await import('../../src/auth/admin-grant-application-material')
      const { adminHomeOrgRouter } = await import('../../src/routes/admin-home-org')
      const { orgProfileRouter } = await import('../../src/routes/org-profile')
      const { authRouter } = await import('../../src/routes/auth')
      const { jwtAuthMiddleware } = await import('../../src/auth/jwt-middleware')
      const { rbacGuard } = await import('../../src/rbac/rbac')

      app = express()
      app.use(express.json())
      app.use('/api/auth', authRouter)
      app.get('/needs-approvals-read', jwtAuthMiddleware, rbacGuard('approvals', 'read'), (req, res) => {
        res.json({
          ok: true,
          data: { tenantId: (req as unknown as { authenticatedTenantId?: string }).authenticatedTenantId ?? null },
        })
      })
      app.use(orgProfileRouter())
      app.use((req, _res, next) => {
        ;(req as unknown as { user: unknown }).user = ADMIN
        next()
      })
      app.use('/api/admin', adminHomeOrgRouter())
    }, 180_000)

    afterAll(async () => {
      await pool?.end()
      for (const [k, v] of Object.entries(priorEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    })

    it('A3A-4a a strict sign-in is refused for a membership restored outside the home', async () => {
      const orgA = await newOrg(`org-4a-a-${uid()}`)
      const orgB = await newOrg(`org-4a-b-${uid()}`)
      const user = await newUser()
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [user.id, orgA])
      await q(`INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'approvals:read')`, [user.id])
      // 模拟数据库恢复旁路（与 org-home.db.test.ts:500 同构）留下 user_orgs(orgB, true)，而 user_home_org 仍是 orgA
      await bypassing(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [user.id, orgB])
      try {
        // 普通登录 E2 交叉核对确实挡住了 orgB
        const ordinaryB = await authService.login(user.email, PASSWORD, { tenantId: orgB })
        expect(ordinaryB?.user.tenantId).toBeUndefined()

        // 在 orgB 配置一条严格钉钉登录链路与授权（夹具用 replica 跳过与本断言无关的 ceremony 触发器）
        const connB = randomUUID()
        const corpB = `corp-4a-${uid()}`
        const identityId = randomUUID()
        const openId = `open-${uid()}`
        const unionId = `union-${uid()}`
        const extKey = `ext-${uid()}`
        const evidenceId = `ev-${uid()}`
        const subjectKey = `${corpB}:${openId}`
        const grantId = `slg.${createHash('sha256').update(randomBytes(16)).digest('hex')}`
        const cmdKey = createHash('sha256').update(`cmd-${uid()}`).digest('hex')
        const fingerprint = fingerprintMod.adminGrantApplicationMaterialFingerprint(STRICT_MATERIAL)
        const privClient = await newClient()
        let priv: { witness: string }
        try {
          await privClient.query('BEGIN')
          await privClient.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
          priv = await (await import('../../src/auth/security-action-privilege')).assessSecurityActionPrivilege(
            { query: (sql: string, params?: unknown[]) => privClient.query(sql, params) },
            user.id,
          )
          await privClient.query('COMMIT')
        } finally {
          await privClient.end()
        }
        const slot = {
          corpId: corpB,
          externalKey: extKey,
          localUserId: user.id,
          provider: 'dingtalk',
          providerOpenId: openId,
          providerUnionId: unionId,
        }
        const { encryptStoredSecretValue } = await import('../../src/security/encrypted-secrets')
        const encryptedSecret = encryptStoredSecretValue(STRICT_MATERIAL.appSecret)
        const matEnc = { ...STRICT_MATERIAL, appSecret: encryptedSecret }
        const fpEnc = fingerprintMod.adminGrantApplicationMaterialFingerprint(matEnc)
        // 使用明文还是密文由 decryptSecret 决定，因此夹具统一用加密密文并核对 fingerprint
        expect(fingerprint).toMatch(/^[0-9a-f]{64}$/)

        await q(
          `INSERT INTO directory_integrations (id, org_id, provider, name, status, corp_id, config)
           VALUES ($1::uuid, $2, 'dingtalk', 'strict-b', 'active', $3, $4::jsonb)`,
          [connB, orgB, corpB, JSON.stringify(matEnc)],
        )
        await bypassing(
          `INSERT INTO directory_integration_capabilities
             (integration_id, bound_provider, bound_org_id, login_enabled, login_bound_tenant, login_bound_app_scope, revision, created_by, updated_by)
           VALUES ($1::uuid, 'dingtalk', $2, true, $3, 'atk-scope', 1, 'test', 'test')`,
          [connB, orgB, corpB],
        )
        await bypassing(
          `INSERT INTO directory_connection_application_pins (connection_id, application_revision, material_fingerprint, updated_by)
           VALUES ($1::uuid, '1', $2, 'test')`,
          [connB, fpEnc],
        )
        await bypassing(
          `INSERT INTO directory_connection_login_scope (connection_id, transitioned_at, command_id) VALUES ($1::uuid, now(), 'atk-scope-cmd')`,
          [connB],
        )
        await bypassing(
          `INSERT INTO user_external_identities (id, provider, external_key, local_user_id, corp_id, provider_open_id, provider_union_id)
           VALUES ($1::uuid, 'dingtalk', $2, $3, $4, $5, $6)`,
          [identityId, extKey, user.id, corpB, openId, unionId],
        )
        await bypassing(
          `INSERT INTO user_external_identity_binding_pins (identity_id, binding_revision, provider, local_user_id, external_key, corp_id, provider_open_id, provider_union_id)
           VALUES ($1::uuid, 1, 'dingtalk', $2, $3, $4, $5, $6)`,
          [identityId, user.id, extKey, corpB, openId, unionId],
        )
        await bypassing(
          `INSERT INTO user_external_identity_evidence
             (id, evidence_witness, identity_id, live_identity_id, binding_revision, producer_id,
              assurance, subject_key, app_scope, org_id, connection_id, capability_revision_seen,
              application_revision, material_fingerprint, evidence_revision, witnessed_at, fresh_until,
              revocation_generation, slot_snapshot, created_by)
           VALUES ($1, 'wit-1', $2::text, $2::uuid, 1, 'test',
                   'self_authenticated', $3, 'atk-scope', $4, $5::uuid, 1, '1', $6,
                   1, now() - interval '1 minute', now() + interval '1 hour',
                   0, $7::jsonb, 'test')`,
          [evidenceId, identityId, subjectKey, orgB, connB, fpEnc, JSON.stringify(slot)],
        )
        await bypassing(
          `INSERT INTO user_external_identity_login_grants
             (id, command_key, target_ordinal, command_id, evidence_id, evidence_witness, identity_id, live_identity_id,
              local_user_id, connection_id, binding_revision, binding_revision_text, application_revision,
              access_generation_text, org_id, subject_key, app_scope, material_fingerprint, capability_revision_seen,
              privilege_witness, assurance, grant_method, enabled, granted_by, revocation_generation, created_at)
           VALUES ($1, $2, 1, 'cmd-1', $3, 'wit-1', $4::text, $4::uuid,
                   $5, $6::uuid, 1, '1', '1',
                   '1', $7, $8, 'atk-scope', $9, '1',
                   $10, 'self_authenticated', 'admin_explicit', true, 'test', 0, now())`,
          [grantId, cmdKey, evidenceId, identityId, user.id, connB, orgB, subjectKey, fpEnc, priv.witness],
        )

        const mockFetch: typeof fetch = async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
          const json = (payload: unknown) => new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
          if (url === 'https://api.dingtalk.com/v1.0/oauth2/userAccessToken') return json({ accessToken: 'tok' })
          if (url === 'https://api.dingtalk.com/v1.0/contact/users/me') return json({ openId, unionId })
          return new Response('{}', { status: 500 })
        }

        // A strict entry refuses by throwing; a session would be a returned `issued`.
        const outcome = await strictMod.signInStrictDingTalkWeb({
          code: 'web-code-4a',
          selector: { connectionId: connB, corpId: corpB },
          transport: { fetchFn: mockFetch },
          createToken: (u, opts) => authService.createToken(u as never, opts),
          readExp: (t) => authService.readTokenPayload(t)?.exp ?? null,
          readIssuedAt: (t) => authService.readTokenPayload(t)?.iat ?? null,
          env: { EXTERNAL_LOGIN_STRICT_SESSION_MAX_AGE_SECONDS: '3600' },
        }).then((result) => result.status, (error: { code?: string }) => error.code ?? 'error')

        expect(outcome).toBe('STRICT_LOGIN_REFUSED')
      } finally {
        // 清理本用例的恢复态双成员行，避免影响后续用例切换开关
        await bypassing(`DELETE FROM user_orgs WHERE user_id = $1 AND org_id = $2`, [user.id, orgB])
      }
    })

    it('A3A-4b realtime authority denies it, and a home change and each switch change send a notice', async () => {
      const orgA = await newOrg(`org-4b-a-${uid()}`)
      const orgB = await newOrg(`org-4b-b-${uid()}`)
      const user = await newUser()
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [user.id, orgA])
      await bypassing(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [user.id, orgB])

      let verdictState: string | undefined
      try {
        const sid = `sid-${uid()}`
        await q(
          `INSERT INTO user_sessions (id, user_id, issued_at, expires_at, last_seen_at) VALUES ($1, $2, NOW(), NOW() + interval '1 hour', NOW())`,
          [sid, user.id],
        )
        const binding = rtBindMod.bindVerifiedSessionClaims(
          { userId: user.id, sid, tenantId: orgB, iat: Math.floor(Date.now() / 1000), exp: 9_999_999_999 },
          () => 'standard',
        )!
        const reader = rtAuthMod.createRealtimeAuthorityReader({
          query: (sql, params) => pool.query(sql, params),
          verifyStrict: async () => false,
        })
        verdictState = (await reader.read([binding])).get(rtBindMod.bindingKey(binding))?.state
      } finally {
        await bypassing(`DELETE FROM user_orgs WHERE user_id = $1 AND org_id = $2`, [user.id, orgB])
      }

      // 监听 metasheet_realtime_invalidation_v1，在干净库态下调用改本组织和切开关，检查是否收到失效通知
      const listener = await newClient()
      const notifications: string[] = []
      try {
        listener.on('notification', (msg) => {
          if (msg.channel === 'metasheet_realtime_invalidation_v1') notifications.push(msg.payload ?? '')
        })
        await listener.query('LISTEN metasheet_realtime_invalidation_v1')
        const user2 = await newUser()
        const r1 = await request(app).post(`/api/admin/users/${user2.id}/home-org`).set('Authorization', `Bearer ${adminToken}`).send({ orgId: orgA })
        const r2 = await request(app).post('/api/admin/orgs/rules/single-home').set('Authorization', `Bearer ${adminToken}`).send({ mode: 'shadow' })
        const r3 = await request(app).post('/api/admin/orgs/rules/single-home').set('Authorization', `Bearer ${adminToken}`).send({ mode: 'enforcing' })
        expect([r1.status, r2.status, r3.status]).toEqual([200, 200, 200])
        await new Promise((r) => setTimeout(r, 200))
      } finally {
        await listener.end()
      }

      expect({
        orgBRealtimeVerdict: verdictState,
        invalidationNotificationCount: notifications.length,
      }).toEqual({
        orgBRealtimeVerdict: 'denied',
        invalidationNotificationCount: 3,
      })
    })

    it('A3A-4c automation authority and the group destination refuse it', async () => {
      const orgA = await newOrg(`org-4c-a-${uid()}`)
      const orgB = await newOrg(`org-4c-b-${uid()}`)
      const user = await newUser()
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [user.id, orgA])
      await q(`INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'role:admin')`, [user.id])
      await bypassing(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [user.id, orgB])

      // 1) assertAutomationIntegrationActor 校验
      const c = await newClient()
      let actorDenied = false
      try {
        await c.query('BEGIN')
        await c.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
        try {
          await autoLiveMod.assertAutomationIntegrationActor(c as never, { actorId: user.id, tenantId: orgB, workspaceId: null })
        } catch (e) {
          actorDenied = (e as { code?: string }).code === 'AUTOMATION_ACTOR_AUTHORITY_DENIED'
        }
        await c.query('ROLLBACK')
      } finally {
        await c.end()
      }

      // 2) AutomationExecutor 的 send_dingtalk_group_message 引用 orgB 的组织级 destination
      const destB = `dest-b-${uid()}`
      await q(
        `INSERT INTO dingtalk_group_destinations (id, name, webhook_url, enabled, created_by, org_id)
         VALUES ($1, 'OrgB Secret Group', 'https://oapi.dingtalk.com/robot/send?access_token=orgb-secret', true, $2, $3)`,
        [destB, ADMIN.id, orgB],
      )
      const sentUrls: string[] = []
      const executor = new autoExecMod.AutomationExecutor({
        queryFn: (sql: string, params?: unknown[]) => pool.query(sql, params),
        eventBus: { emit: () => undefined } as never,
        fetchFn: (async (url: string | URL) => {
          sentUrls.push(String(url))
          return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } })
        }) as typeof fetch,
      } as never)

      const execRes = await (executor as unknown as {
        executeSendDingTalkGroupMessage: (cfg: unknown, ctx: unknown) => Promise<{ status: string; error?: string }>
      }).executeSendDingTalkGroupMessage(
        { destinationIds: [destB], titleTemplate: 'Leak', bodyTemplate: 'From OrgA' },
        { sheetId: `sheet-a-${uid()}`, ruleCreatedBy: user.id, recordData: {} },
      )

      expect({
        autoActorDeniedForOrgB: actorDenied,
        outboundStatus: execRes.status,
        outboundSentToOrgBCount: sentUrls.length,
      }).toEqual({
        autoActorDeniedForOrgB: true,
        outboundStatus: 'failed',
        outboundSentToOrgBCount: 0,
      })
    })

    it('A3A-4d the organization lists leave it out', async () => {
      const orgA = await newOrg(`org-4d-a-${uid()}`)
      const orgB = await newOrg(`org-4d-b-${uid()}`)
      const user = await newUser({ isAdmin: true })
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')`, [user.id])
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [user.id, orgA])
      await bypassing(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [user.id, orgB])
      await q(`INSERT INTO org_profiles (org_id, name, short_name, updated_by) VALUES ($1, 'OrgB Secret Company', 'OrgB', 'test') ON CONFLICT (org_id) DO NOTHING`, [orgB])

      const loginA = await authService.login(user.email, PASSWORD, { tenantId: orgA })
      expect(loginA).not.toBeNull()

      const mineRes = await request(app).get('/api/org-profiles/mine').set('Authorization', `Bearer ${loginA!.token}`)
      const sessionOrgsRes = await request(app).get('/api/auth/session-orgs').set('Authorization', `Bearer ${loginA!.token}`)

      // 伪造带 tenantId=orgB 的 token 去测 GET /api/admin/org-profile（注：verifyToken 自身会查 resolveSessionTenantId）
      // 这里直接测 listActiveMembershipOrgIds 与两个接口
      const listedOrgs = await authService.listActiveMembershipOrgIds(user.id)
      const mineOrgIds = ((mineRes.body?.data?.items ?? []) as Array<{ orgId: string }>).map((x) => x.orgId)
      const sessionOrgIds = (sessionOrgsRes.body?.data?.orgs ?? []) as string[]

      expect({
        listedContainsOrgB: listedOrgs.includes(orgB),
        mineContainsOrgB: mineOrgIds.includes(orgB),
        sessionOrgsContainsOrgB: sessionOrgIds.includes(orgB),
      }).toEqual({
        listedContainsOrgB: false,
        mineContainsOrgB: false,
        sessionOrgsContainsOrgB: false,
      })
    })

    it('A3A-4e an organization id that differs by a no-break space is never read as the other organization', async () => {
      const base = `corp4e${uid()}`
      const orgSpaced = `\u00a0${base}`
      const orgPlain = base
      await newOrg(orgSpaced)
      await newOrg(orgPlain)

      const user = await newUser()
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [user.id, orgSpaced])

      // 不传 tenantId 登录：用户唯一活跃成员与本组织都是 '\u00a0corp'
      const logged = await authService.login(user.email, PASSWORD)
      expect(logged).not.toBeNull()
      const payload = authService.readTokenPayload(logged!.token)

      // 再调 POST /api/auth/session-org 显式传精确 orgId '\u00a0corp'
      const switchRes = await request(app)
        .post('/api/auth/session-org')
        .set('Authorization', `Bearer ${logged!.token}`)
        .send({ orgId: orgSpaced })

      expect({
        jwtTenantId: payload?.tenantId ?? null,
        exactOrgSpaced: orgSpaced,
        matchedOtherCompany: payload?.tenantId === orgPlain,
        switchExactStatus: switchRes.status,
      }).toEqual({
        // an id padded in JavaScript's reading is given no session organization, so no `trim` can rename it
        jwtTenantId: null,
        exactOrgSpaced: orgSpaced,
        matchedOtherCompany: false,
        switchExactStatus: 403,
      })
    })
  })


  describe('second round: the paths around the first fixes', () => {
  const uid = () => randomUUID().slice(0, 8)
  const ADMIN_ID = 'atk7409-r2-admin'
  const PASSWORD = 'atk7409-r2-password'

  type Row = Record<string, unknown>
  type Person = { ext: string; name: string; unionId: string; openId: string; email: string }

  function armDirectory(dept: string, people: Person[]) {
    clientMocks.fetchDingTalkAppAccessToken.mockResolvedValue('token')
    clientMocks.listDingTalkDepartments.mockImplementation(async (_t: string, parent: string) =>
      parent === '1' ? [{ id: dept, parentId: '1', name: 'Dept', order: 0, source: {} }] : [])
    clientMocks.getDingTalkDepartmentDetail.mockResolvedValue({ deptManagerUserIdList: [] })
    clientMocks.listDingTalkDepartmentUsers.mockImplementation(async (_t: string, id: string) => ({
      users: id === dept ? people.map((p) => ({ userId: p.ext, name: p.name, departmentIds: [dept], source: {} })) : [],
      nextCursor: null,
      hasMore: false,
    }))
    clientMocks.getDingTalkUserDetail.mockImplementation(async (_t: string, userId: string) => {
      const p = people.find((c) => c.ext === userId)
      return {
        userId,
        name: p?.name ?? userId,
        unionId: p?.unionId,
        openId: p?.openId,
        email: p?.email,
        departmentIds: [dept],
        source: {},
      }
    })
  }

    let pool: Pool
    let app: express.Express
    let adminToken = ''
    let authService: typeof import('../../src/auth/AuthService').authService
    let sync: typeof import('../../src/directory/directory-sync')
    let activation: typeof import('../../src/auth/user-activate')
    let priorEnv: Record<string, string | undefined>

    const q = async (sql: string, params?: unknown[]): Promise<Row[]> => (await pool.query(sql, params)).rows
    const newClient = async () => {
      const c = new Client({ connectionString: databaseUrl })
      await c.connect()
      return c
    }
    const newOrg = async (id = `org-${uid()}`) => {
      await q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'auto', 'test') ON CONFLICT (org_id) DO NOTHING`, [id])
      return id
    }
    const newUser = async (opts: { id?: string; email?: string; isAdmin?: boolean; activation?: string } = {}) => {
      const id = opts.id ?? `u-${uid()}`
      const email = opts.email ?? `${id}@atk.test`
      const isPending = opts.activation === 'pending_activation'
      await q(
        `INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status, local_password_set, must_change_password, access_generation)
         VALUES ($1, $1, $2, $1, $3, $4, $5, $6, $7, $8, false, 1)`,
        [id, email, await bcrypt.hash(PASSWORD, 4), opts.isAdmin ? 'admin' : 'user', Boolean(opts.isAdmin), !isPending, opts.activation ?? 'activated', !isPending],
      )
      return { id, email }
    }
    const person = (tag: string): Person => {
      const base = `atk-${tag}-${uid()}`
      return { ext: `${base}-ext`, name: base, unionId: `${base}-union`, openId: `${base}-open`, email: `${base}@atk.test` }
    }
    const bypassing = async (sql: string, params?: unknown[]) => {
      const c = await newClient()
      try {
        await c.query('SET session_replication_role = replica')
        await c.query(sql, params)
      } finally {
        await c.query('SET session_replication_role = origin').catch(() => undefined)
        await c.end()
      }
    }
    const setMode = (mode: 'shadow' | 'enforcing') =>
      q(`UPDATE org_isolation_rules SET mode = $1, changed_by = 'test' WHERE rule = 'single_home'`, [mode])

    beforeAll(async () => {
      priorEnv = {
        DATABASE_URL: process.env.DATABASE_URL,
        RBAC_TOKEN_TRUST: process.env.RBAC_TOKEN_TRUST,
        RBAC_BYPASS: process.env.RBAC_BYPASS,
        MULTI_ORG_ENABLED: process.env.MULTI_ORG_ENABLED,
        DIRECTORY_DEPROVISION_ENABLED: process.env.DIRECTORY_DEPROVISION_ENABLED,
      }
      process.env.DATABASE_URL = databaseUrl
      process.env.RBAC_TOKEN_TRUST = 'false'
      process.env.RBAC_BYPASS = 'false'
      process.env.MULTI_ORG_ENABLED = 'true'
      process.env.DIRECTORY_DEPROVISION_ENABLED = 'true'

      pool = new Pool({ connectionString: databaseUrl, max: 8 })
      await q(`INSERT INTO roles (id, name) VALUES ('admin', 'Admin') ON CONFLICT (id) DO NOTHING`)
      await q(`INSERT INTO permissions (code, name) VALUES ('approvals:read', 'Approvals Read') ON CONFLICT (code) DO NOTHING`)
      const adminUser = await newUser({ id: ADMIN_ID, isAdmin: true })
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin') ON CONFLICT DO NOTHING`, [ADMIN_ID])
      // The cases before leave memberships restored around the triggers; the switch moves below, so they go first.
      await bypassing(`DELETE FROM user_orgs o USING user_home_org h WHERE o.user_id = h.user_id AND o.org_id <> h.org_id`)
      await setMode('enforcing')

      authService = (await import('../../src/auth/AuthService')).authService
      const adminLogin = await authService.login(adminUser.email, PASSWORD)
      if (!adminLogin) throw new Error('r2 admin login failed')
      adminToken = adminLogin.token
      sync = await import('../../src/directory/directory-sync')
      activation = await import('../../src/auth/user-activate')

      const { authRouter } = await import('../../src/routes/auth')
      const { adminHomeOrgRouter } = await import('../../src/routes/admin-home-org')
      const { adminDirectoryRouter } = await import('../../src/routes/admin-directory')
      const { orgProfileRouter } = await import('../../src/routes/org-profile')
      const { apiTokensRouter } = await import('../../src/routes/api-tokens')
      const { jwtAuthMiddleware } = await import('../../src/auth/jwt-middleware')
      const { rbacGuard } = await import('../../src/rbac/rbac')

      app = express()
      app.use(express.json())
      app.use('/api/auth', authRouter)
      app.get('/needs-approvals-read', jwtAuthMiddleware, rbacGuard('approvals', 'read'), (req, res) => {
        res.json({ ok: true, data: { tenantId: (req as unknown as { authenticatedTenantId?: string }).authenticatedTenantId ?? null } })
      })
      app.get('/whoami', jwtAuthMiddleware, (req, res) => {
        res.json({ ok: true, data: { userId: req.user?.id ?? null } })
      })
      app.use(orgProfileRouter())
      app.use(apiTokensRouter())
      app.use('/api/admin', adminHomeOrgRouter())
      app.use('/api/admin/directory', jwtAuthMiddleware, adminDirectoryRouter({ buildCompleteOverride: true }))
    }, 180_000)

    afterAll(async () => {
      vi.restoreAllMocks()
      await pool?.end()
      for (const [k, v] of Object.entries(priorEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    })

    it('a grant given to a pending account is not activated into another organization through new directory links', async () => {
      await setMode('enforcing')
      const orgA = await newOrg(`org-f2ap-a-${uid()}`)
      const orgB = await newOrg(`org-f2ap-b-${uid()}`)

      // 在 A 和 B 各建一个目录连接，A 建多维表与部门
      const corpA = `corp-a-${uid()}`
      const corpB = `corp-b-${uid()}`
      const intAId = String((await q(
        `INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled)
         VALUES ($1, 'dingtalk', $2, $3, 'active', false) RETURNING id`,
        [orgA, `int-a-${uid()}`, corpA],
      ))[0].id)
      const deptAId = String((await q(
        `INSERT INTO directory_departments (integration_id, external_department_id, name) VALUES ($1::uuid, 'da', 'OrgA Dept') RETURNING id`,
        [intAId],
      ))[0].id)
      const baseA = `base-f2ap-${uid()}`
      const sheetA = `sheet-f2ap-${uid()}`
      await q(`INSERT INTO meta_bases (id, name, owner_id, org_id) VALUES ($1, 'OrgA Base', $2, $3)`, [baseA, ADMIN_ID, orgA])
      await q(`INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, 'OrgA Sheet', $2)`, [sheetA, baseA])

      const intBId = String((await q(
        `INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled)
         VALUES ($1, 'dingtalk', $2, $3, 'active', false) RETURNING id`,
        [orgB, `int-b-${uid()}`, corpB],
      ))[0].id)

      const pA = person('f2apa')
      const pB = person('f2apb')
      const user = await newUser({ email: pA.email, activation: 'pending_activation' })
      const accAId = String((await q(
        `INSERT INTO directory_accounts (integration_id, corp_id, external_user_id, union_id, open_id, external_key, name, email, is_active, last_seen_at)
         VALUES ($1::uuid, $2, $3, $4, $5, $4, $6, $7, true, now()) RETURNING id`,
        [intAId, corpA, pA.ext, pA.unionId, pA.openId, pA.name, pA.email],
      ))[0].id)
      const accBId = String((await q(
        `INSERT INTO directory_accounts (integration_id, corp_id, external_user_id, union_id, open_id, external_key, name, email, is_active, last_seen_at)
         VALUES ($1::uuid, $2, $3, $4, $5, $4, $6, $7, true, now()) RETURNING id`,
        [intBId, corpB, pB.ext, pB.unionId, pB.openId, pB.name, pA.email],
      ))[0].id)

      // 1) 在 A 挂接并给待激活账号授予 A 权限、A 部门委派作用域、A 表读写权限
      await q(`INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy) VALUES ($1::uuid, $2, 'linked', 'manual')`, [accAId, user.id])
      await q(`INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'approvals:read')`, [user.id])
      await q(`INSERT INTO delegated_role_admin_scopes (admin_user_id, namespace, directory_department_id) VALUES ($1, 'crm', $2::uuid)`, [user.id, deptAId])
      await q(`INSERT INTO spreadsheet_permissions (sheet_id, subject_type, subject_id, user_id, perm_code) VALUES ($1, 'user', $2, $2, 'spreadsheet:write')`, [sheetA, user.id])
      await q(`INSERT INTO spreadsheet_permissions (sheet_id, subject_type, subject_id, user_id, perm_code) VALUES ($1, 'user', $2, $2, 'spreadsheet:read')`, [sheetA, user.id])

      // 2) 从 A 解绑（此时 user 仍为 pending_activation，无 user_orgs 也无 user_home_org）
      await sync.unbindDirectoryAccount(accAId, { adminUserId: ADMIN_ID })
      // 3) B 侧通过 external_identity 关联并挂上 linked->B（如 B 同步匹配或历史链接），
      //    随后直接调用 activatePendingUser（无手工 bind）激活到 B！
      //    注：user_activate.ts 设置 mo.activating_user，触发器调 mo_user_brings_grants(user, orgB)
      //    仅见当前唯一 linked 已是 B，于是豁免待激活期间在 A 获授的全部权限！
      await q(
        `INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
         VALUES ($1::uuid, $2, 'linked', 'external_identity')`,
        [accBId, user.id],
      )
      // 4) 激活到 B
      let activateError: string | null = null
      try {
        await activation.activatePendingUser({ userId: user.id, mode: 'admin_no_password', adminUserId: ADMIN_ID })
      } catch (e) {
        activateError = (e as { code?: string; message?: string }).code ?? String(e)
      }
      await q(`UPDATE users SET password_hash = $2, local_password_set = true WHERE id = $1`, [user.id, await bcrypt.hash(PASSWORD, 4)])
      const loginB = await authService.login(user.email, PASSWORD, { tenantId: orgB })
      const guardB = loginB ? await request(app).get('/needs-approvals-read').set('Authorization', `Bearer ${loginB.token}`) : null
      const homeRow = (await q(`SELECT org_id FROM user_home_org WHERE user_id = $1`, [user.id]))[0]?.org_id ?? null

      expect({
        activateError,
        homeOrg: homeRow,
        guardStatusInOrgB: guardB?.status ?? null,
        guardTenantInOrgB: guardB?.body?.data?.tenantId ?? null,
        activationStatus: (await q(`SELECT activation_status FROM users WHERE id = $1`, [user.id]))[0]?.activation_status,
      }).toEqual({
        activateError: 'ACTIVATE_HOME_ORG_ELSEWHERE',
        homeOrg: null,
        guardStatusInOrgB: null,
        guardTenantInOrgB: null,
        activationStatus: 'pending_activation',
      })
    })

    it('organization ids are compared as given by the directory, sign-in and profile routes', async () => {
      await setMode('enforcing')
      const base = `corpf4e${uid()}`
      const orgSpaced = `\u00a0${base}`
      const orgPlain = base
      await newOrg(orgSpaced)
      await newOrg(orgPlain)

      const alice = await newUser({ isAdmin: true })
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')`, [alice.id])
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [alice.id, orgSpaced])
      const bob = await newUser()
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [bob.id, orgPlain])

      // 在 B 公司('corp')创建目录集成和告警
      const intBId = String((await q(
        `INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled, config)
         VALUES ($1, 'dingtalk', 'OrgB-Int', $2, 'active', false, '{}'::jsonb) RETURNING id`,
        [orgPlain, `cb-${uid()}`],
      ))[0].id)
      const runBId = randomUUID()
      await q(`INSERT INTO directory_sync_runs (id, integration_id, status, triggered_by, trigger_source) VALUES ($1::uuid, $2::uuid, 'failed', 'test', 'manual')`, [runBId, intBId])
      const alertBId = randomUUID()
      await q(
        `INSERT INTO directory_sync_alerts (id, integration_id, run_id, level, code, message)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'error', 'SYNC_FAIL_B', 'OrgB secret alert')`,
        [alertBId, intBId, runBId],
      )
      await q(`INSERT INTO org_profiles (org_id, name, short_name, version, updated_by) VALUES ($1, 'OrgB Original', 'B', 1, 'test') ON CONFLICT (org_id) DO NOTHING`, [orgPlain])

      // (i) 严格目录管理面：Alice 仅属 '\u00a0corp'，却直接读出 B 集成并确认 B 告警
      const aliceLogin = await authService.login(alice.email, PASSWORD)
      expect(aliceLogin?.user.tenantId).toBeUndefined()
      const listIntRes = await request(app).get('/api/admin/directory/integrations').set('Authorization', `Bearer ${aliceLogin!.token}`)
      const ackRes = await request(app).post(`/api/admin/directory/alerts/${alertBId}/ack`).set('Authorization', `Bearer ${aliceLogin!.token}`)
      const alertAcked = (await q(`SELECT acknowledged_at FROM directory_sync_alerts WHERE id = $1::uuid`, [alertBId]))[0]?.acknowledged_at !== null
      const listedIntIds = ((listIntRes.body?.data?.items ?? listIntRes.body?.data?.integrations ?? []) as Array<{ id: string }>).map((x) => x.id)

      // (ii) HTTP POST /api/auth/login：resolveRequestTenantId 执行 .trim()
      const aliceHttpLogin = await request(app).post('/api/auth/login').send({ email: alice.email, password: PASSWORD, tenantId: orgSpaced })
      const bobHttpLogin = await request(app).post('/api/auth/login').send({ email: bob.email, password: PASSWORD, tenantId: orgSpaced })

      // (iii) 企业档案：org-profile sessionOrgIdOf 执行 .trim()
      const mineRes = await request(app).get('/api/org-profiles/mine').set('Authorization', `Bearer ${aliceLogin!.token}`)
      const adminProfileRes = await request(app).get('/api/admin/org-profile').set('Authorization', `Bearer ${aliceLogin!.token}`)

      // 在 shadow 下双成员管理员切到 '\u00a0corp' 却覆写 'corp' 档案
      await setMode('shadow')
      const dual = await newUser({ isAdmin: true })
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')`, [dual.id])
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true), ($1, $3, true)`, [dual.id, orgSpaced, orgPlain])
      const dualLogin = await authService.login(dual.email, PASSWORD, { tenantId: orgSpaced })
      const putProfileRes = await request(app)
        .put('/api/admin/org-profile')
        .set('Authorization', `Bearer ${dualLogin!.token}`)
        .send({ name: 'Pwned From Spaced Org', shortName: 'PWN', expectedVersion: 0 })
      const orgBNameAfter = String((await q(`SELECT name FROM org_profiles WHERE org_id = $1`, [orgPlain]))[0]?.name)
      await q(`DELETE FROM user_orgs WHERE user_id = $1`, [dual.id])
      await setMode('enforcing')

      expect({
        strictListContainsOrgBInt: listedIntIds.includes(intBId),
        strictAckOrgBStatus: ackRes.status,
        strictAckOrgBAcked: alertAcked,
        aliceHttpLoginTenant: aliceHttpLogin.body?.data?.user?.tenantId ?? null,
        bobHttpLoginWithSpacedTenant: bobHttpLogin.body?.data?.user?.tenantId ?? null,
        mineCurrentOrgId: mineRes.body?.data?.currentOrgId ?? null,
        adminProfileStatus: adminProfileRes.status,
        shadowPutStatus: putProfileRes.status,
        shadowOrgBNameAfter: orgBNameAfter,
      }).toEqual({
        strictListContainsOrgBInt: false,
        strictAckOrgBStatus: 403,
        strictAckOrgBAcked: false,
        aliceHttpLoginTenant: null,
        bobHttpLoginWithSpacedTenant: null,
        mineCurrentOrgId: null,
        adminProfileStatus: 409,
        shadowPutStatus: 409,
        shadowOrgBNameAfter: 'OrgB Original',
      })
    })

    it('a person skipped as belonging elsewhere is not switched off by a later departure', async () => {
      await setMode('shadow')
      const roleA = `role_f3b_${uid()}`
      await q(`INSERT INTO roles (id, name) VALUES ($1, $1)`, [roleA])
      const aliceP = person('f3balice')
      const staysP = person('f3bstays')
      const aliceId = (await newUser({ email: aliceP.email })).id
      const staysId = (await newUser({ email: staysP.email })).id
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)`, [aliceId, roleA])
      await q(`INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'approvals:read')`, [aliceId])
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, 'default', true)`, [staysId])

      // 在 B(default) 创建 mark_inactive 同步连接并挂接 alice 的历史 linked 行
      const deptB = `dept-f3b-${uid()}`
      const corpB = `corp-f3b-${uid()}`
      armDirectory(deptB, [aliceP, staysP])
      const intB = await sync.createDirectoryIntegration({
        name: `int-f3b-${uid()}`, corpId: corpB, appKey: `key-f3b-${uid()}`, appSecret: 'secret', defaultDeprovisionPolicy: 'mark_inactive',
      } as never)
      for (const [p, uId] of [[aliceP, aliceId], [staysP, staysId]] as const) {
        const accId = String((await q(
          `INSERT INTO directory_accounts (integration_id, corp_id, external_user_id, union_id, open_id, external_key, name, email, is_active, last_seen_at)
           VALUES ($1::uuid, $2, $3, $4, $5, $4, $6, $7, true, now()) RETURNING id`,
          [intB.id, corpB, p.ext, p.unionId, p.openId, p.name, p.email],
        ))[0].id)
        await q(`INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy) VALUES ($1::uuid, $2, 'linked', 'manual')`, [accId, uId])
      }

      // 切到 enforcing：此时库里无双成员，切换 200 成功
      const sw = await request(app).post('/api/admin/orgs/rules/single-home').set('Authorization', `Bearer ${adminToken}`).send({ mode: 'enforcing' })
      expect(sw.status).toBe(200)

      // 第 1 轮 B 同步：alice 因无 home 且持有旧授权被 isHomeOrgElsewhere 判定归属别处，记入 directory_home_org_reviews
      const r1 = await sync.syncDirectoryIntegration(intB.id, 'system:sync-b', 'manual')
      expect(r1.run.status).toBe('completed')
      const reviewsAfterR1 = await q(`SELECT 1 FROM directory_home_org_reviews WHERE integration_id = $1::uuid AND user_id = $2`, [intB.id, aliceId])
      expect(reviewsAfterR1.length).toBe(1)

      // 第 2 轮 B 同步：alice 从 B 钉钉移除，homeElsewhereRowSql 只看 user_home_org 漏掉该分支，mark_inactive 直接封号
      armDirectory(deptB, [staysP])
      const r2 = await sync.syncDirectoryIntegration(intB.id, 'system:sync-b', 'manual')
      expect(r2.run.status).toBe('completed')
      const aliceIsActive = (await q(`SELECT is_active FROM users WHERE id = $1`, [aliceId]))[0]?.is_active
      expect({ aliceReviewedInR1: reviewsAfterR1.length, aliceIsActiveAfterR2: aliceIsActive })
        .toEqual({ aliceReviewedInR1: 1, aliceIsActiveAfterR2: true })
    })

    it('an id padded with ordinary spaces is issued no session, so trimming it cannot name another organization', async () => {
      await setMode('shadow')
      const base = `corppad${uid()}`
      await newOrg(` ${base}`)
      await newOrg(base)
      const user = await newUser()
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [user.id, ` ${base}`])
      const bare = await authService.login(user.email, PASSWORD)
      const hinted = await authService.login(user.email, PASSWORD, { tenantId: ` ${base}` })
      expect([bare?.user.tenantId ?? null, hinted?.user.tenantId ?? null]).toEqual([null, null])
      // Nor does somebody of the other organization get a session of it by naming this one.
      const neighbour = await newUser()
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [neighbour.id, base])
      const named = await Promise.all([` ${base}`, `${base}\n`, base].map(tenantId => authService.login(neighbour.email, PASSWORD, { tenantId })))
      expect(named.map(login => login?.user.tenantId ?? null)).toEqual([null, null, base])
      // A malformed id left in the registry would keep a later case from closing it.
      await q(`DELETE FROM user_orgs WHERE user_id = ANY($1::text[])`, [[user.id, neighbour.id]])
      await q(`DELETE FROM user_home_org WHERE user_id = ANY($1::text[])`, [[user.id, neighbour.id]])
      await q(`DELETE FROM orgs WHERE org_id IN ($1, $2)`, [` ${base}`, base])
      await setMode('enforcing')
    })

    it.each([
      ['multi-organization', 'enforcing', undefined], ['compatibility', 'shadow', undefined], ['compatibility', 'shadow', 'named'],
    ] as const)('activation writes the membership into the connection organization exactly, not into a trimmed one: %s mode, %s, %s', async (mode, rule, named) => {
      await setMode(rule)
      const base = `corpact${uid()}`
      const orgSpaced = `\u00a0${base}`
      await newOrg(orgSpaced)
      await newOrg(base)
      const user = await newUser({ activation: 'pending_activation' })
      const corp = `corp-act-${uid()}`
      const integration = String((await q(
        `INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled)
         VALUES ($1, 'dingtalk', $2, $2, 'active', false) RETURNING id`,
        [orgSpaced, corp],
      ))[0].id)
      const account = String((await q(
        `INSERT INTO directory_accounts (integration_id, corp_id, external_user_id, external_key, name, is_active)
         VALUES ($1::uuid, $2, $3, $3, 'held', true) RETURNING id`,
        [integration, corp, `held-${uid()}`],
      ))[0].id)
      await q(`INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
        VALUES ($1::uuid, $2, 'linked', 'manual')`, [account, user.id])
      if (mode === 'compatibility') process.env.MULTI_ORG_ENABLED = 'false'
      try {
        await activation.activatePendingUser({ userId: user.id, mode: 'admin_no_password', adminUserId: ADMIN_ID, ...(named ? { orgId: base } : {}) })
        expect((await q(`SELECT org_id FROM user_orgs WHERE user_id = $1`, [user.id])).map((row) => row.org_id)).toEqual([orgSpaced])
      } finally {
        process.env.MULTI_ORG_ENABLED = 'true'
        await setMode('enforcing')
      }
    })

    it('activation in compatibility mode chooses neither of two connection organizations that differ in white space only', async () => {
      await setMode('shadow')
      const base = `corptwo${uid()}`
      const user = await newUser({ activation: 'pending_activation' })
      for (const org of [`\u00a0${base}`, base]) {
        await newOrg(org)
        const corp = `corp-two-${uid()}`
        await q(`WITH i AS (INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled)
            VALUES ($1, 'dingtalk', $2, $2, 'active', false) RETURNING id),
          a AS (INSERT INTO directory_accounts (integration_id, corp_id, external_user_id, external_key, name, is_active)
            SELECT id, $2, $2, $2, 'held', true FROM i RETURNING id)
          INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
            SELECT id, $3, 'linked', 'manual' FROM a`, [org, corp, user.id])
      }
      process.env.MULTI_ORG_ENABLED = 'false'
      try {
        const activate = (orgId?: string) => activation.activatePendingUser({ userId: user.id, mode: 'admin_no_password', adminUserId: ADMIN_ID, ...(orgId ? { orgId } : {}) })
          .then(() => 'activated', (error: { code?: string }) => error.code)
        expect([await activate(base), await activate()]).toEqual(['ACTIVATE_ORG_MISMATCH', 'ACTIVATE_ORG_AMBIGUOUS'])
        expect(await q(`SELECT org_id FROM user_orgs WHERE user_id = $1`, [user.id])).toEqual([])
      } finally {
        process.env.MULTI_ORG_ENABLED = 'true'
        await setMode('enforcing')
      }
    })

    it('compatibility mode signs in, renews and verifies with the organization id read by `trim`, as before', async () => {
      await setMode('shadow')
      const base = `corpcompat${uid()}`
      const spaced = `\u00a0${base}`
      await newOrg(spaced)
      await newOrg(base)
      const member = async (...orgs: string[]) => {
        const user = await newUser()
        for (const org of orgs) await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [user.id, org])
        return user
      }
      const claim = (token: string | null | undefined) => (token ? authService.readTokenPayload(token)?.tenantId ?? null : null)
      const verified = async (token: string) => (await authService.verifyToken(token))?.tenantId ?? null
      const created: string[] = []
      process.env.MULTI_ORG_ENABLED = 'false'
      try {
        const [plain, padded, both] = [await member(base), await member(spaced), await member(base, spaced)]
        created.push(plain.id, padded.id, both.id)
        const a = (await authService.login(plain.email, PASSWORD))!
        const renewed = await authService.refreshToken(a.token)
        const b = (await authService.login(padded.email, PASSWORD))!
        const renewedPadded = await authService.refreshToken(b.token)
        const c = (await authService.login(both.email, PASSWORD, { tenantId: spaced }))!
        expect({
          plain: [a.user.tenantId, claim(a.token), await verified(a.token), claim(renewed)],
          // the reply names the membership, the token carries it trimmed, and that claim does not hold
          padded: [b.user.tenantId, claim(b.token), await verified(b.token), claim(renewedPadded)],
          hinted: [c.user.tenantId, claim(c.token), await verified(c.token)],
        }).toEqual({
          plain: [base, base, base, base],
          padded: [spaced, base, null, null],
          hinted: [base, base, base],
        })
      } finally {
        process.env.MULTI_ORG_ENABLED = 'true'
        await q(`DELETE FROM user_orgs WHERE user_id = ANY($1::text[])`, [created])
        await setMode('enforcing')
      }
    })

    it('the group destination routes refuse an organization outside the home, named or not', async () => {
      await setMode('enforcing')
      const orgA = await newOrg(`org-f4c-a-${uid()}`)
      const orgB = await newOrg(`org-f4c-b-${uid()}`)
      const user = await newUser({ isAdmin: true })
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')`, [user.id])
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [user.id, orgA])
      await bypassing(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [user.id, orgB])

      const destBId = `dest-f4c-${uid()}`
      await q(
        `INSERT INTO dingtalk_group_destinations (id, name, webhook_url, enabled, created_by, org_id)
         VALUES ($1, 'OrgB Secret Group', 'https://oapi.dingtalk.com/robot/send?access_token=orgb-secret', true, $2, $3)`,
        [destBId, ADMIN_ID, orgB],
      )
      const sentUrls: string[] = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        sentUrls.push(String(input))
        return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } })
      })

      try {
        const loginA = await authService.login(user.email, PASSWORD, { tenantId: orgA })
        const authHeader = `Bearer ${loginA!.token}`
        // 对照：无 ?orgId 时看不到 orgB 目标
        const listNoOrg = await request(app).get('/api/multitable/dingtalk-groups').set('Authorization', authHeader)
        const listNoOrgIds = ((listNoOrg.body?.data?.destinations ?? []) as Array<{ id: string }>).map((d) => d.id)
        // 带 ?orgId=orgB 全部穿透
        const listOrgB = await request(app).get(`/api/multitable/dingtalk-groups?orgId=${orgB}`).set('Authorization', authHeader)
        const listOrgBIds = ((listOrgB.body?.data?.destinations ?? []) as Array<{ id: string }>).map((d) => d.id)
        const delivOrgB = await request(app).get(`/api/multitable/dingtalk-groups/${destBId}/deliveries?orgId=${orgB}`).set('Authorization', authHeader)
        const patchOrgB = await request(app).patch(`/api/multitable/dingtalk-groups/${destBId}?orgId=${orgB}`).set('Authorization', authHeader).send({ name: 'Hijacked' })
        const testSendOrgB = await request(app).post(`/api/multitable/dingtalk-groups/${destBId}/test-send?orgId=${orgB}`).set('Authorization', authHeader).send({})
        const testedAtAfter = (await q(`SELECT last_tested_at FROM dingtalk_group_destinations WHERE id = $1`, [destBId]))[0]?.last_tested_at !== null
        const delOrgB = await request(app).delete(`/api/multitable/dingtalk-groups/${destBId}?orgId=${orgB}`).set('Authorization', authHeader)

        expect({
          listNoOrgContainsB: listNoOrgIds.includes(destBId),
          listWithOrgBStatus: listOrgB.status,
          listWithOrgBContainsB: listOrgBIds.includes(destBId),
          deliveriesStatus: delivOrgB.status,
          patchStatus: patchOrgB.status,
          testSendStatus: testSendOrgB.status,
          testSendReachedServiceAndWroteDb: testedAtAfter,
          deleteStatus: delOrgB.status,
        }).toEqual({
          listNoOrgContainsB: false,
          listWithOrgBStatus: 403,
          listWithOrgBContainsB: false,
          deliveriesStatus: 403,
          patchStatus: 403,
          testSendStatus: 403,
          testSendReachedServiceAndWroteDb: false,
          deleteStatus: 403,
        })
      } finally {
        await bypassing(`DELETE FROM user_orgs WHERE user_id = $1 AND org_id = $2`, [user.id, orgB])
      }
    })
  })

  describe('third round: organization ids that differ only by a no-break space', () => {
  const uid = () => randomUUID().slice(0, 8)
  const ADMIN_ID = 'atk7409-r3p-admin'
  const PASSWORD = 'atk7409-r3p-password'

  type Row = Record<string, unknown>

    let pool: Pool
    let app: express.Express
    let adminToken = ''
    let authService: typeof import('../../src/auth/AuthService').authService
    let customTemplateStore: typeof import('../../src/multitable/custom-template-store')
    let rtProdMod: typeof import('../../src/realtime-authz/production')
    let rtAuthMod: typeof import('../../src/realtime-authz/authority-read')
    let rtBindMod: typeof import('../../src/realtime-authz/session-binding')
    let priorEnv: Record<string, string | undefined>

    const q = async (sql: string, params?: unknown[]): Promise<Row[]> => (await pool.query(sql, params)).rows
    const newOrg = async (id = `org-${uid()}`) => {
      await q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'auto', 'test') ON CONFLICT (org_id) DO NOTHING`, [id])
      return id
    }
    const newUser = async (opts: { id?: string; email?: string; isAdmin?: boolean } = {}) => {
      const id = opts.id ?? `u-${uid()}`
      const email = opts.email ?? `${id}@atk.test`
      await q(
        `INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status, local_password_set, must_change_password, access_generation)
         VALUES ($1, $1, $2, $1, $3, $4, $5, true, 'activated', true, false, 1)`,
        [id, email, await bcrypt.hash(PASSWORD, 4), opts.isAdmin ? 'admin' : 'user', Boolean(opts.isAdmin)],
      )
      return { id, email }
    }
    const setMode = (mode: 'shadow' | 'enforcing') =>
      q(`UPDATE org_isolation_rules SET mode = $1, changed_by = 'test' WHERE rule = 'single_home'`, [mode])

    beforeAll(async () => {
      priorEnv = {
        DATABASE_URL: process.env.DATABASE_URL,
        RBAC_TOKEN_TRUST: process.env.RBAC_TOKEN_TRUST,
        RBAC_BYPASS: process.env.RBAC_BYPASS,
        MULTI_ORG_ENABLED: process.env.MULTI_ORG_ENABLED,
      }
      process.env.DATABASE_URL = databaseUrl
      process.env.RBAC_TOKEN_TRUST = 'false'
      process.env.RBAC_BYPASS = 'false'
      process.env.MULTI_ORG_ENABLED = 'true'

      pool = new Pool({ connectionString: databaseUrl, max: 8 })
        // Memberships restored around the triggers by earlier cases would hold the switch; they go first.
        await pool.query(`UPDATE org_isolation_rules SET mode = 'shadow', changed_by = 'test' WHERE rule = 'single_home'`)
      await q(`INSERT INTO roles (id, name) VALUES ('admin', 'Admin') ON CONFLICT (id) DO NOTHING`)
      await q(
        `INSERT INTO permissions (code, name)
         VALUES ('multitable:read', 'MT Read'),
                ('multitable:write', 'MT Write'),
                ('multitable:manage-schema', 'MT Schema'),
                ('data_sources:read', 'DS Read'),
                ('data_sources:write', 'DS Write')
         ON CONFLICT (code) DO NOTHING`,
      )
      const adminUser = await newUser({ id: ADMIN_ID, isAdmin: true })
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin') ON CONFLICT DO NOTHING`, [ADMIN_ID])
      await setMode('enforcing')

      authService = (await import('../../src/auth/AuthService')).authService
      const adminLogin = await authService.login(adminUser.email, PASSWORD)
      if (!adminLogin) throw new Error('probe admin login failed')
      adminToken = adminLogin.token
      customTemplateStore = await import('../../src/multitable/custom-template-store')
      rtProdMod = await import('../../src/realtime-authz/production')
      rtAuthMod = await import('../../src/realtime-authz/authority-read')
      rtBindMod = await import('../../src/realtime-authz/session-binding')

      const { db } = await import('../../src/db/db')
      const { dataSourcesRouter, initializeDataSourceManager } = await import('../../src/routes/data-sources')
      await initializeDataSourceManager(db as never)
      const { univerMetaRouter } = await import('../../src/routes/univer-meta')
      const { apiTokensRouter } = await import('../../src/routes/api-tokens')
      const { adminHomeOrgRouter } = await import('../../src/routes/admin-home-org')
      const { jwtAuthMiddleware } = await import('../../src/auth/jwt-middleware')

      app = express()
      app.use(express.json())
      app.use('/api/multitable', jwtAuthMiddleware, univerMetaRouter())
      app.use(jwtAuthMiddleware, dataSourcesRouter())
      app.use(jwtAuthMiddleware, apiTokensRouter())
      app.use('/api/admin', adminHomeOrgRouter())
    }, 180_000)

    afterAll(async () => {
      await pool?.end()
      for (const [k, v] of Object.entries(priorEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    })

    it('a padded organization id is never read as the plain one on the template routes', async () => {
      await setMode('enforcing')
      const base = `corptpl${uid()}`
      const orgSpaced = `\u00a0${base}`
      const orgPlain = base
      await newOrg(orgSpaced)
      await newOrg(orgPlain)

      const alice = await newUser()
      const bob = await newUser()
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [alice.id, orgSpaced])
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [bob.id, orgPlain])
      for (const p of ['multitable:read', 'multitable:write', 'multitable:manage-schema']) {
        await q(`INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, $2)`, [alice.id, p])
        await q(`INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, $2)`, [bob.id, p])
      }

      const bobTplId = `mtpl_bob_${uid()}`
      await customTemplateStore.createCustomTemplate({
        query: (sql, params) => pool.query(sql, params),
        id: bobTplId,
        tenantId: orgPlain,
        workspaceId: null,
        name: 'OrgB Secret Template',
        description: 'belongs strictly to corp',
        category: 'Custom',
        icon: 'table',
        color: '#2563eb',
        sheets: [{
          localId: 's1',
          name: 'OrgB Salary',
          description: '',
          fields: [{ localId: 'f1', name: 'SecretCol', type: 'string', order: 0 }],
          views: [{ localId: 'v1', name: 'Grid', type: 'grid', hiddenFieldIds: [] }],
        }],
        createdBy: bob.id,
        visibility: 'tenant',
      })

      const aliceBaseId = `base-alice-${uid()}`
      const aliceSheetId = `sheet-alice-${uid()}`
      await q(`INSERT INTO meta_bases (id, name, owner_id, org_id) VALUES ($1, 'Alice Base', $2, $3)`, [aliceBaseId, alice.id, orgSpaced])
      await q(`INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, 'Alice Sheet', $2)`, [aliceSheetId, aliceBaseId])
      await q(`INSERT INTO meta_fields (id, sheet_id, name, type, "order") VALUES ($1, $2, 'Title', 'string', 0)`, [`fld-${uid()}`, aliceSheetId])

      const aliceLogin = await authService.login(alice.email, PASSWORD)
      expect(aliceLogin?.user.tenantId).toBeUndefined()
      const authHeader = `Bearer ${aliceLogin!.token}`

      const listRes = await request(app).get('/api/multitable/templates').set('Authorization', authHeader)
      const listedIds = ((listRes.body?.data?.templates ?? []) as Array<{ id: string }>).map((t) => t.id)

      const saveRes = await request(app)
        .post('/api/multitable/templates')
        .set('Authorization', authHeader)
        .send({ baseId: aliceBaseId, name: 'Alice Own Template', visibility: 'tenant' })
      const savedTplId = saveRes.body?.data?.template?.id as string | undefined
      const savedTenantId = savedTplId
        ? String((await q(`SELECT tenant_id FROM meta_multitable_custom_templates WHERE id = $1`, [savedTplId]))[0]?.tenant_id ?? '')
        : null

      const installRes = await request(app)
        .post(`/api/multitable/templates/${bobTplId}/install`)
        .set('Authorization', authHeader)
        .send({ baseName: `Stolen-${uid()}` })

      const deleteRes = await request(app)
        .delete(`/api/multitable/templates/${bobTplId}`)
        .set('Authorization', authHeader)
      const bobDeleted = (await q(`SELECT deleted_at FROM meta_multitable_custom_templates WHERE id = $1`, [bobTplId]))[0]?.deleted_at !== null

      // This compatibility case deliberately creates a template without a tenant. Later cases enforce isolation in the same database.
      if (savedTplId) await q(`DELETE FROM meta_multitable_custom_templates WHERE id = $1`, [savedTplId])

      expect({
        aliceListedBobTemplate: listedIds.includes(bobTplId),
        aliceSaveStatus: saveRes.status,
        aliceSavedTenantId: savedTenantId,
        aliceInstallBobStatus: installRes.status,
        aliceDeleteBobStatus: deleteRes.status,
        bobTemplateDeleted: bobDeleted,
      }).toEqual({
        aliceListedBobTemplate: false,
        aliceSaveStatus: 201,
        // saved as any account without an organization saves: under none, never under the other one
        aliceSavedTenantId: '',
        aliceInstallBobStatus: 404,
        aliceDeleteBobStatus: 404,
        bobTemplateDeleted: false,
      })
    })

    it('a data source is not stored for a padded organization id', async () => {
      await setMode('enforcing')
      const base = `corpds${uid()}`
      const orgSpaced = `\u00a0${base}`
      const orgPlain = base
      await newOrg(orgSpaced)
      await newOrg(orgPlain)

      const alice = await newUser({ isAdmin: true })
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')`, [alice.id])
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [alice.id, orgSpaced])
      const aliceLogin = await authService.login(alice.email, PASSWORD)
      expect(aliceLogin?.user.tenantId).toBeUndefined()

      const dsId = `ds-atk-${uid()}`
      const createRes = await request(app)
        .post('/api/data-sources')
        .set('Authorization', `Bearer ${aliceLogin!.token}`)
        .send({
          id: dsId,
          name: 'Alice HTTP Source',
          type: 'http',
          connection: { baseUrl: 'https://example.invalid' },
          options: { autoConnect: false },
        })
      const storedRow = (await q(`SELECT tenant_id FROM data_sources WHERE id = $1`, [dsId]))[0]
      expect({
        createStatus: createRes.status,
        storedTenantId: storedRow?.tenant_id ?? null,
      }).toEqual({
        createStatus: 401,
        storedTenantId: null,
      })
    })

    it('a realtime binding reads the organization of its token as it is', async () => {
      await setMode('shadow')
      const base = `corprt${uid()}`
      const orgSpaced = `\u00a0${base}`
      const orgPlain = base
      await newOrg(orgSpaced)
      await newOrg(orgPlain)

      // Branch A: claims that still name the padded organization, held by someone who has since left it for the plain
      // one. No token issued in multi-organization mode carries such a claim; the binding is made from claims directly.
      const mover = await newUser()
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [mover.id, orgSpaced])
      await q(`UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2`, [mover.id, orgSpaced])
      const moveRes = await request(app).post(`/api/admin/users/${mover.id}/home-org`).set('Authorization', `Bearer ${adminToken}`).send({ orgId: orgPlain })
      expect(moveRes.status).toBe(200)
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [mover.id, orgPlain])
      const sw = await request(app).post('/api/admin/orgs/rules/single-home').set('Authorization', `Bearer ${adminToken}`).send({ mode: 'enforcing' })
      expect(sw.status).toBe(200)

      const staleBinding = rtBindMod.bindVerifiedSessionClaims(
        { userId: mover.id, tenantId: orgSpaced, iat: Math.floor(Date.now() / 1000), exp: 9_999_999_999 },
        () => 'standard',
      )!
      const reader = rtAuthMod.createRealtimeAuthorityReader({ query: (sql, params) => pool.query(sql, params), verifyStrict: async () => false })
      const staleVerdict = (await reader.read([staleBinding])).get(rtBindMod.bindingKey(staleBinding))

      // 分支 B：合法仅属 '\u00a0corp' 的在职员工，其正常 JWT 在实时授权读面被误判 denied
      const activeAlice = await newUser()
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [activeAlice.id, orgSpaced])
      const aliceLogin = await authService.login(activeAlice.email, PASSWORD)
      expect(aliceLogin?.user.tenantId).toBeUndefined()
      const aliceBinding = rtProdMod.bindProductionCredential(aliceLogin!.token)!
      const aliceVerdict = (await reader.read([aliceBinding])).get(rtBindMod.bindingKey(aliceBinding))

      expect({
        staleBindingOrgId: staleBinding.organizationId,
        staleVerdictState: staleVerdict?.state ?? null,
        aliceBindingOrgId: aliceBinding.organizationId,
        aliceVerdictState: aliceVerdict?.state ?? null,
        aliceVerdictReason: aliceVerdict && 'reason' in aliceVerdict ? aliceVerdict.reason : null,
      }).toEqual({
        staleBindingOrgId: orgSpaced,
        staleVerdictState: 'denied',
        aliceBindingOrgId: null,
        aliceVerdictState: 'allowed',
        aliceVerdictReason: null,
      })
    })

    it('the group destination routes act on the organization named, not on a trimmed one', async () => {
      await setMode('enforcing')
      const base = `corpdg${uid()}`
      const orgSpaced = `\u00a0${base}`
      const orgPlain = base
      await newOrg(orgSpaced)
      await newOrg(orgPlain)

      const alice = await newUser({ isAdmin: true })
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')`, [alice.id])
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [alice.id, orgSpaced])
      const destPlainId = `dest-plain-${uid()}`
      await q(
        `INSERT INTO dingtalk_group_destinations (id, name, webhook_url, enabled, created_by, org_id)
         VALUES ($1, 'OrgPlain Original', 'https://oapi.dingtalk.com/robot/send?access_token=plain-secret', true, $2, $3)`,
        [destPlainId, ADMIN_ID, orgPlain],
      )

      // (1) enforcing 下仅属 '\u00a0corp' 的管理员操作自家 orgId = '\u00a0corp' 被窜去校验 'corp' 而返回 403
      const aliceLogin = await authService.login(alice.email, PASSWORD)
      const encSpaced = encodeURIComponent(orgSpaced)
      const enforcingListOwn = await request(app).get(`/api/multitable/dingtalk-groups?orgId=${encSpaced}`).set('Authorization', `Bearer ${aliceLogin!.token}`)
      // The administrator of the other organization does not get to their own by a name with a space before it.
      const plainAdmin = await newUser({ isAdmin: true })
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')`, [plainAdmin.id])
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [plainAdmin.id, orgPlain])
      const plainLogin = await authService.login(plainAdmin.email, PASSWORD)
      const listedAs = (orgId: string) => request(app).get(`/api/multitable/dingtalk-groups?orgId=${encodeURIComponent(orgId)}`).set('Authorization', `Bearer ${plainLogin!.token}`)
      expect([(await listedAs(orgPlain)).status, (await listedAs(` ${orgPlain}`)).status]).toEqual([200, 403])
      const enforcingCreateOwn = await request(app).post('/api/multitable/dingtalk-groups').set('Authorization', `Bearer ${aliceLogin!.token}`).send({
        name: 'Spaced Own Group',
        webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=spaced-own',
        scope: 'org',
        orgId: orgSpaced,
      })

      // (2) shadow 下双成员管理员切到 '\u00a0corp' 会话传 orgId = '\u00a0corp'，却读出/新建进/篡改/删除 'corp' 的钉钉群目标
      await setMode('shadow')
      const dual = await newUser({ isAdmin: true })
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')`, [dual.id])
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true), ($1, $3, true)`, [dual.id, orgSpaced, orgPlain])
      const dualLogin = await authService.login(dual.email, PASSWORD, { tenantId: orgSpaced })
      const dualHdr = `Bearer ${dualLogin!.token}`

      const shadowList = await request(app).get(`/api/multitable/dingtalk-groups?orgId=${encSpaced}`).set('Authorization', dualHdr)
      const shadowListIds = ((shadowList.body?.data?.destinations ?? []) as Array<{ id: string }>).map((d) => d.id)
      const shadowCreate = await request(app).post('/api/multitable/dingtalk-groups').set('Authorization', dualHdr).send({
        name: 'From Spaced Session',
        webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=spaced-leak',
        scope: 'org',
        orgId: orgSpaced,
      })
      const createdId = shadowCreate.body?.data?.id as string | undefined
      const createdOrgId = createdId
        ? String((await q(`SELECT org_id FROM dingtalk_group_destinations WHERE id = $1`, [createdId]))[0]?.org_id ?? '')
        : null
      const shadowPatch = await request(app).patch(`/api/multitable/dingtalk-groups/${destPlainId}?orgId=${encSpaced}`).set('Authorization', dualHdr).send({ name: 'Hijacked From Spaced' })
      const plainNameAfter = String((await q(`SELECT name FROM dingtalk_group_destinations WHERE id = $1`, [destPlainId]))[0]?.name ?? '')
      const shadowDel = await request(app).delete(`/api/multitable/dingtalk-groups/${destPlainId}?orgId=${encSpaced}`).set('Authorization', dualHdr)
      const plainExistsAfterDel = (await q(`SELECT 1 FROM dingtalk_group_destinations WHERE id = $1`, [destPlainId])).length > 0

      await q(`DELETE FROM user_orgs WHERE user_id = $1`, [dual.id])
      await setMode('enforcing')

      expect({
        enforcingListOwnStatus: enforcingListOwn.status,
        enforcingCreateOwnStatus: enforcingCreateOwn.status,
        shadowListContainsPlainDest: shadowListIds.includes(destPlainId),
        shadowCreatedOrgId: createdOrgId,
        shadowPatchPlainStatus: shadowPatch.status,
        plainNameAfterPatch: plainNameAfter,
        shadowDeletePlainStatus: shadowDel.status,
        plainExistsAfterDel,
      }).toEqual({
        enforcingListOwnStatus: 200,
        enforcingCreateOwnStatus: 201,
        shadowListContainsPlainDest: false,
        shadowCreatedOrgId: orgSpaced,
        shadowPatchPlainStatus: 403,
        plainNameAfterPatch: 'OrgPlain Original',
        shadowDeletePlainStatus: 403,
        plainExistsAfterDel: true,
      })
    })
  })

  describe('the review rows', () => {
  const uid = () => randomUUID().slice(0, 8)
  const PASSWORD = 'atk7409-rev-password'

  type Row = Record<string, unknown>

    let pool: Pool
    let sources: typeof import('../../src/directory/org-directory-sources')
    let priorEnv: Record<string, string | undefined>

    const q = async (sql: string, params?: unknown[]): Promise<Row[]> => (await pool.query(sql, params)).rows
    const newOrg = async (tag: string) => {
      const id = `org-${tag}-${uid()}`
      await q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'auto', 'test') ON CONFLICT (org_id) DO NOTHING`, [id])
      return id
    }
    const newUser = async () => {
      const id = `u-${uid()}`
      await q(
        `INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status, local_password_set, must_change_password)
         VALUES ($1, $1, $2, $1, $3, 'user', false, true, 'activated', true, false)`,
        [id, `${id}@atk.test`, await bcrypt.hash(PASSWORD, 4)],
      )
      return id
    }

    beforeAll(async () => {
      priorEnv = {
        DATABASE_URL: process.env.DATABASE_URL,
        RBAC_TOKEN_TRUST: process.env.RBAC_TOKEN_TRUST,
        RBAC_BYPASS: process.env.RBAC_BYPASS,
        MULTI_ORG_ENABLED: process.env.MULTI_ORG_ENABLED,
      }
      process.env.DATABASE_URL = databaseUrl
      process.env.RBAC_TOKEN_TRUST = 'false'
      process.env.RBAC_BYPASS = 'false'
      process.env.MULTI_ORG_ENABLED = 'true'
      pool = new Pool({ connectionString: databaseUrl, max: 4 })
      await q(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule = 'single_home'`)
      sources = await import('../../src/directory/org-directory-sources')
    }, 180_000)

    afterAll(async () => {
      await pool?.end()
      for (const [k, v] of Object.entries(priorEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    })

    it('A3A-5a review rows name a registered, open and fixed organization, and go with a discarded source', async () => {
      const orgA = await newOrg('5a-a')
      const orgB = await newOrg('5a-b')
      const orgClosed = await newOrg('5a-closed')
      const orgNamed = await newOrg('5a-named')
      await q(`UPDATE orgs SET status = 'closed', closed_at = now() WHERE org_id = $1`, [orgClosed])

      const userId = await newUser()
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [userId, orgA])

      const intId = String((await q(
        `INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled)
         VALUES ($1, 'dingtalk', $2, $3, 'active', false) RETURNING id`,
        [orgA, `int-5a-${uid()}`, `corp-5a-${uid()}`],
      ))[0].id)
      const srcRow = (await q(
        `SELECT id, revision FROM org_directory_sources WHERE org_id = $1 AND lower(provider) = 'dingtalk' LIMIT 1`,
        [orgA],
      ))[0]
      expect(srcRow).toBeDefined()
      // The foreign key is what keeps a named organization in the registry; the triggers do not (asked while the registry is open: closed, no organization is deleted at all).
      await q(
        `INSERT INTO directory_home_org_reviews (integration_id, account_id, user_id, org_id, last_run_id)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5::uuid)`,
        [intId, randomUUID(), userId, orgNamed, randomUUID()],
      )
      const orgDeleteErr = await q(`DELETE FROM orgs WHERE org_id = $1`, [orgNamed])
        .then(() => null, (e: { constraint?: string; code?: string }) => e.constraint ?? e.code ?? 'err')

      // 切换至最严库层状态：directory_sources = enforcing, registry = closed, isolation = enforcing
      await q(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule = 'directory_sources'`)
      await q(`UPDATE org_isolation_rules SET mode = 'closed', changed_by = 'test' WHERE rule = 'registry'`)
      await q(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule = 'isolation'`)
      const accId = randomUUID()
      const runId = randomUUID()

      const unregisteredErr = await q(
        `INSERT INTO directory_home_org_reviews (integration_id, account_id, user_id, org_id, last_run_id)
         VALUES ($1::uuid, $2::uuid, $3, 'never-registered-org-5a', $4::uuid)`,
        [intId, accId, userId, runId],
      ).then(() => null, (e: { constraint?: string; code?: string }) => e.constraint ?? e.code ?? 'err')

      const closedErr = await q(
        `INSERT INTO directory_home_org_reviews (integration_id, account_id, user_id, org_id, last_run_id)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5::uuid)`,
        [intId, randomUUID(), userId, orgClosed, runId],
      ).then(() => null, (e: { constraint?: string; code?: string }) => e.constraint ?? e.code ?? 'err')

      // A row the database does accept, to move.
      await q(
        `INSERT INTO directory_home_org_reviews (integration_id, account_id, user_id, org_id, last_run_id)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5::uuid)`,
        [intId, accId, userId, orgA, runId],
      )
      const moveOrgErr = await q(
        `UPDATE directory_home_org_reviews SET org_id = $3 WHERE integration_id = $1::uuid AND account_id = $2::uuid`,
        [intId, accId, orgB],
      ).then(() => null, (e: { constraint?: string; code?: string }) => e.constraint ?? e.code ?? 'err')

      await sources.discardDirectorySource({
        sourceId: String(srcRow.id),
        expectedRevision: Number(srcRow.revision),
        actorId: 'atk-admin',
        confirmation: '',
      } as never)

      const danglingCount = Number((await q(
        `SELECT count(*)::int AS n FROM directory_home_org_reviews WHERE integration_id = $1::uuid`,
        [intId],
      ))[0].n)

      expect({ unregisteredErr, closedErr, moveOrgErr, orgDeleteErr, danglingCount }).toEqual({
        unregisteredErr: expect.any(String),
        closedErr: 'org_closed',
        moveOrgErr: 'org_id_immutable',
        orgDeleteErr: 'directory_home_org_reviews_org_fk',
        danglingCount: 0,
      })
    })
  })
})
