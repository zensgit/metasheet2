/**
 * MO-S1 strict sessions (ADR v5 I-06), on a real database and a real server. Strict mode is reached the only way tests
 * may: the switch plus the server factory's build override. One server without the override, on the same database,
 * shows what compatibility mode still does. Sessions are issued, listed, switched and refreshed over HTTP, so the
 * server's mode reaches those paths the way it reaches the gate.
 *
 * The database is a scratch database of its own, migrated with the production `db:migrate`; the server is imported
 * after DATABASE_URL points there.
 */
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import bcrypt from 'bcryptjs'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { readSessionOrgState } from '../../src/org/org-membership'
import { assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome } from '../helpers/scratch-database'

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('strict-session.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip
const backendDir = path.resolve(__dirname, '../..')
const scratchName = `ms2_strict_${randomUUID().replace(/-/g, '').slice(0, 12)}`
const uid = () => randomUUID().slice(0, 8)
const ENV_KEYS = [
  'DATABASE_URL', 'JWT_SECRET', 'RBAC_BYPASS', 'RBAC_TOKEN_TRUST', 'DISABLE_EVENT_BUS', 'MULTI_ORG_ENABLED',
  'EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED',
  'DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED',
  'DINGTALK_CLIENT_ID', 'DINGTALK_APP_KEY', 'DINGTALK_CORP_ID', 'DINGTALK_ALLOWED_CORP_IDS',
] as const

type ServerLike = { start(): Promise<void>; stop(reason?: string): Promise<void>; getAddress(): unknown }
type Reply = { status: number; code?: string; data: Record<string, any> }

suite('MO-S1 strict sessions: one verified, active organization per session request', () => {
  let admin: Pool
  let db: Pool
  let strict: ServerLike
  let compat: ServerLike
  const saved: Record<string, string | undefined> = {}
  const orgA = `ss-a-${uid()}`, orgB = `ss-b-${uid()}`, orgC = `ss-c-${uid()}`, orgD = `ss-d-${uid()}`
  const password = 'StrictSession!2345'
  const people = {
    platform: `ss_platform_${uid()}`, rbacAdmin: `ss_rbac_admin_${uid()}`, wildcard: `ss_wildcard_${uid()}`,
    roleWildcard: `ss_role_wildcard_${uid()}`, legacyWildcard: `ss_legacy_wildcard_${uid()}`, flagOnly: `ss_flag_only_${uid()}`, memberB: `ss_member_b_${uid()}`, twoOrgs: `ss_two_${uid()}`,
    leaver: `ss_leaver_${uid()}`, memberC: `ss_member_c_${uid()}`, halfSuspended: `ss_half_${uid()}`, adminB: `ss_admin_b_${uid()}`,
    newcomer: `ss_newcomer_${uid()}`,
  }
  const GROUPS = '/api/approval-template-groups'
  /** A data route with no organization check of its own: whatever refuses a session here is the strict gate. */
  const TEMPLATES = '/api/approval-templates'
  const sheet = { base: `ss-base-${uid()}`, id: `ss-sheet-${uid()}`, field: `ss-field-${uid()}`, view: `ss-view-${uid()}`, token: `ss-public-${uid()}` }
  const SEEDED = 'seeded-value'

  async function call(server: ServerLike, method: string, route: string, token?: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    const { port } = server.getAddress() as { port: number }
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
    const text = await response.text()
    let data: Record<string, any> = {}
    try { data = text ? JSON.parse(text) : {} } catch { data = { text } }
    return { status: response.status, code: data.error?.code ?? data.code, data }
  }

  async function signIn(id: string, server: ServerLike = strict): Promise<string> {
    const reply = await call(server, 'POST', '/api/auth/login', undefined, { email: `${id}@strict.test`, password })
    expect(reply.status, JSON.stringify(reply.data)).toBe(200)
    return reply.data.data.token as string
  }

  /** The organization the signed token names. */
  const claimOf = (token: string): string | undefined =>
    (JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as { tenantId?: string }).tenantId

  const offeredOrgs = async (server: ServerLike, token: string): Promise<string[]> => {
    const reply = await call(server, 'GET', '/api/auth/session-orgs', token)
    expect(reply.status, JSON.stringify(reply.data)).toBe(200)
    return reply.data.data.orgs as string[]
  }

  const groupNames = (reply: Reply): string[] => (reply.data.groups ?? []).map((group: { name: string }) => group.name)

  beforeAll(async () => {
    assertSafeScratchDatabaseName(scratchName)
    admin = new Pool({ connectionString: baseUrl, max: 2 })
    await admin.query(`CREATE DATABASE ${scratchName}`)
    const parsed = new URL(baseUrl!)
    parsed.pathname = `/${scratchName}`
    const url = parsed.toString()
    const env = { ...process.env, DATABASE_URL: url }
    delete env.MIGRATION_EXCLUDE
    const migrate = spawnSync('pnpm', ['run', '--silent', 'db:migrate'], { cwd: backendDir, env, encoding: 'utf8', timeout: 240_000 })
    if (migrate.status !== 0) throw new Error(`scratch migration failed: ${migrate.stderr.slice(-2000)}`)
    db = new Pool({ connectionString: url, max: 4 })

    for (const key of ENV_KEYS) saved[key] = process.env[key]
    for (const key of ['DINGTALK_CLIENT_ID', 'DINGTALK_APP_KEY', 'DINGTALK_CORP_ID', 'DINGTALK_ALLOWED_CORP_IDS']) delete process.env[key]
    process.env.DATABASE_URL = url
    process.env.JWT_SECRET = 'mo-s1-strict-session-secret-0123456789-abc'
    process.env.RBAC_BYPASS = 'false'
    process.env.RBAC_TOKEN_TRUST = 'false'
    process.env.DISABLE_EVENT_BUS = 'true'
    process.env.MULTI_ORG_ENABLED = 'true'
    process.env.EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED = 'true'
    process.env.DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED = 'true'

    const hash = await bcrypt.hash(password, 4)
    await db.query(`INSERT INTO roles (id, name) VALUES ('admin', 'Admin'), ('user', 'User') ON CONFLICT DO NOTHING`)
    const accounts: Record<keyof typeof people, { orgs: string[]; role?: 'admin'; isAdmin?: boolean; rbacRole?: 'admin'; permissions: string[] }> = {
      platform: { orgs: [], role: 'admin', isAdmin: true, rbacRole: 'admin', permissions: [] },
      rbacAdmin: { orgs: [], rbacRole: 'admin', permissions: [] },
      wildcard: { orgs: [], permissions: ['*:*'] },
      roleWildcard: { orgs: [], permissions: [] },
      legacyWildcard: { orgs: [], permissions: [] },
      flagOnly: { orgs: [], isAdmin: true, permissions: [] },
      memberB: { orgs: [orgB], permissions: ['approvals:read', 'multitable:read'] },
      twoOrgs: { orgs: [orgA, orgB], permissions: ['approvals:read'] },
      leaver: { orgs: [orgB], permissions: ['approvals:read'] },
      memberC: { orgs: [orgC], permissions: ['approvals:read'] },
      halfSuspended: { orgs: [orgA, orgD], permissions: ['approvals:read'] },
      adminB: { orgs: [orgB], role: 'admin', isAdmin: true, rbacRole: 'admin', permissions: [] },
      newcomer: { orgs: [orgC], permissions: [] },
    }
    for (const [who, id] of Object.entries(people) as Array<[keyof typeof people, string]>) {
      const account = accounts[who]
      await db.query(`INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status)
        VALUES ($1, $1, $2, $1, $3, $4, $5, true, 'activated')`,
        [id, `${id}@strict.test`, hash, account.role ?? 'user', account.isAdmin === true])
      await db.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, account.rbacRole ?? 'user'])
      for (const org of account.orgs) await db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [id, org])
      for (const code of account.permissions) {
        await db.query('INSERT INTO permissions (code, name) VALUES ($1, $1) ON CONFLICT DO NOTHING', [code])
        await db.query('INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, $2)', [id, code])
      }
    }
    // The other two ways the '*:*' permission is granted: through a role, and on the account row itself.
    await db.query(`INSERT INTO permissions (code, name) VALUES ('*:*', '*:*') ON CONFLICT DO NOTHING`)
    await db.query(`INSERT INTO roles (id, name) VALUES ('ss-operations', 'Operations')`)
    await db.query(`INSERT INTO role_permissions (role_id, permission_code) VALUES ('ss-operations', '*:*')`)
    await db.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'ss-operations')`, [people.roleWildcard])
    await db.query(`UPDATE users SET permissions = '["*:*"]'::jsonb WHERE id = $1`, [people.legacyWildcard])
    for (const [org, name] of [[orgA, 'A-group'], [orgB, 'B-group'], [orgC, 'C-group']] as const) {
      await db.query(`INSERT INTO approval_template_groups (id, org_id, name, sort_order, created_by) VALUES ($1, $2, $3, 1, $4)`,
        [`g-${org}`, org, name, people.platform])
    }
    await db.query('INSERT INTO meta_bases (id, name) VALUES ($1, $2)', [sheet.base, 'Strict base'])
    await db.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $3)', [sheet.id, sheet.base, 'Strict sheet'])
    await db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, 'Name', 'string', '{}'::jsonb, 0)`,
      [sheet.field, sheet.id])
    await db.query(`INSERT INTO meta_views (id, sheet_id, name, type, config) VALUES ($1, $2, 'Form', 'form', $3::jsonb)`,
      [sheet.view, sheet.id, JSON.stringify({ publicForm: { enabled: true, publicToken: sheet.token, accessMode: 'public' } })])
    await db.query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3::jsonb, 1)',
      [`ss-record-${uid()}`, sheet.id, JSON.stringify({ [sheet.field]: SEEDED })])

    vi.resetModules()
    const { MetaSheetServer } = await import('../../src/index')
    const options = { port: 0, host: '127.0.0.1', pluginDirs: [], manageProcessSignals: false }
    strict = new MetaSheetServer({ ...options, multiOrg: { buildCompleteOverride: true, pollMs: 60_000, exitOnLatch: () => undefined } }) as unknown as ServerLike
    compat = new MetaSheetServer({ ...options, multiOrg: { pollMs: 60_000, exitOnLatch: () => undefined } }) as unknown as ServerLike
    await strict.start()
    await compat.start()
  }, 400_000)

  afterAll(async () => {
    for (const server of [strict, compat]) await server?.stop().catch(() => undefined)
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    await db?.end()
    if (admin) {
      console.info(formatScratchDropOutcome('strict-session', await dropScratchDatabase(admin, scratchName)))
      await admin.end()
    }
  }, 60_000)

  it('a session in B with headers naming A still reads B', async () => {
    const token = await signIn(people.memberB)
    const reply = await call(strict, 'GET', GROUPS, token, undefined, { 'x-tenant-id': orgA, 'x-org-id': orgA })
    expect(reply.status, JSON.stringify(reply.data)).toBe(200)
    expect(groupNames(reply)).toEqual(['B-group'])
  })

  it('a session without an organization is refused on data routes, a header notwithstanding, and can choose one', async () => {
    const token = await signIn(people.twoOrgs)
    for (const headers of [{}, { 'x-tenant-id': orgA }] as Array<Record<string, string>>) {
      for (const route of [TEMPLATES, GROUPS]) {
        const refused = await call(strict, 'GET', route, token, undefined, headers)
        expect([route, refused.status, refused.code]).toEqual([route, 403, 'SESSION_ORG_REQUIRED'])
      }
    }
    expect((await call(compat, 'GET', TEMPLATES, token)).status).toBe(200)
    expect((await call(strict, 'GET', '/api/auth/me', token)).status).toBe(200)
    expect(await offeredOrgs(strict, token)).toEqual([orgA, orgB].sort())
    const switched = await call(strict, 'POST', '/api/auth/session-org', token, { orgId: orgB })
    expect(switched.status, JSON.stringify(switched.data)).toBe(200)
    const chosen = await call(strict, 'GET', GROUPS, switched.data.data.token)
    expect([chosen.status, groupNames(chosen)]).toEqual([200, ['B-group']])
  })

  it('a platform administrator without a membership runs the platform commands and nothing else, and the report counts exactly those the platform gate admits', async () => {
    const token = await signIn(people.platform)
    const data = await call(strict, 'GET', TEMPLATES, token)
    expect([data.status, data.code]).toEqual([403, 'SESSION_ORG_REQUIRED'])
    const admitted = [people.platform, people.rbacAdmin, people.wildcard, people.roleWildcard, people.legacyWildcard]
    for (const who of admitted) {
      expect((await call(strict, 'GET', '/api/admin/orgs', await signIn(who))).status, who).toBe(200)
    }
    // `users.is_admin` alone is not a platform administrator, at the gate or in the count.
    expect((await call(strict, 'GET', '/api/admin/orgs', await signIn(people.flagOnly))).status).toBe(403)
    const report = await call(strict, 'GET', '/api/admin/directory/sources/readiness', token)
    expect(report.status, JSON.stringify(report.data)).toBe(200)
    expect(report.data.data.strictMode.platformAdministratorsWithoutOrganization).toBe(admitted.length)
    expect(report.data.data.strictMode.ready).toBe(false)
    expect(JSON.stringify(report.data.data.strictMode)).not.toContain(people.platform)
  })

  it('a membership disabled after sign-in refuses the next request', async () => {
    const token = await signIn(people.leaver)
    expect((await call(strict, 'GET', TEMPLATES, token)).status).toBe(200)
    await db.query('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [people.leaver])
    const after = await call(strict, 'GET', TEMPLATES, token)
    expect([after.status, after.code]).toEqual([403, 'SESSION_ORG_REQUIRED'])
  })

  it('a suspended organization refuses the next request and is not signed, listed, switched to or renewed until it is resumed', async () => {
    const before = await signIn(people.memberC)
    expect(claimOf(before)).toBe(orgC)
    const platform = await signIn(people.platform)
    expect((await call(strict, 'GET', GROUPS, before)).status).toBe(200)
    expect((await call(strict, 'POST', `/api/admin/orgs/${orgC}/suspend`, platform)).status).toBe(200)

    const after = await call(strict, 'GET', GROUPS, before)
    expect([after.status, after.code]).toEqual([403, 'ORG_NOT_ACTIVE'])

    // Signed: no organization in the token. Listed: nothing. Switched to: refused. Renewed: the claim is dropped.
    const signed = await signIn(people.memberC)
    expect(claimOf(signed)).toBeUndefined()
    const data = await call(strict, 'GET', GROUPS, signed)
    expect([data.status, data.code]).toEqual([403, 'SESSION_ORG_REQUIRED'])
    expect(await offeredOrgs(strict, signed)).toEqual([])
    const refused = await call(strict, 'POST', '/api/auth/session-org', signed, { orgId: orgC })
    expect([refused.status, refused.code]).toEqual([403, 'SESSION_ORG_NOT_MEMBER'])
    const renewed = await call(strict, 'POST', '/api/auth/refresh-token', undefined, { token: before })
    expect(renewed.status, JSON.stringify(renewed.data)).toBe(200)
    expect(claimOf(renewed.data.data.token)).toBeUndefined()

    // The same database without the build override behaves as before.
    const compatToken = await signIn(people.memberC, compat)
    expect(claimOf(compatToken)).toBe(orgC)
    expect(await offeredOrgs(compat, compatToken)).toEqual([orgC])
    expect((await call(compat, 'POST', '/api/auth/session-org', compatToken, { orgId: orgC })).status).toBe(200)
    const compatRenewed = await call(compat, 'POST', '/api/auth/refresh-token', undefined, { token: await signIn(people.memberC, compat) })
    expect(claimOf(compatRenewed.data.data.token)).toBe(orgC)

    expect((await call(strict, 'POST', `/api/admin/orgs/${orgC}/resume`, platform)).status).toBe(200)
    const resumed = await signIn(people.memberC)
    expect(claimOf(resumed)).toBe(orgC)
    expect((await call(strict, 'GET', GROUPS, resumed)).status).toBe(200)
  })

  it('with one of two organizations suspended, a strict sign-in takes the other one and offers only it', async () => {
    const platform = await signIn(people.platform)
    expect((await call(strict, 'POST', `/api/admin/orgs/${orgD}/suspend`, platform)).status).toBe(200)

    const token = await signIn(people.halfSuspended)
    expect(claimOf(token)).toBe(orgA)
    expect(await offeredOrgs(strict, token)).toEqual([orgA])
    const read = await call(strict, 'GET', GROUPS, token)
    expect([read.status, groupNames(read)]).toEqual([200, ['A-group']])
    const refused = await call(strict, 'POST', '/api/auth/session-org', token, { orgId: orgD })
    expect([refused.status, refused.code]).toEqual([403, 'SESSION_ORG_NOT_MEMBER'])

    const compatToken = await signIn(people.halfSuspended, compat)
    expect(claimOf(compatToken)).toBeUndefined()
    expect(await offeredOrgs(compat, compatToken)).toEqual([orgA, orgD].sort())
  })

  it('leaves a public form and an API token to their own checks: both read and write what they are for', async () => {
    const claimless = await signIn(people.twoOrgs)
    const context = `/api/multitable/form-context?sheetId=${sheet.id}&viewId=${sheet.view}&publicToken=${sheet.token}`
    for (const token of [undefined, claimless]) {
      const form = await call(strict, 'GET', context, token)
      expect(form.status, JSON.stringify(form.data)).toBe(200)
      expect(form.data.data.fields.map((field: { name: string }) => field.name)).toEqual(['Name'])
      const marker = `submitted-${uid()}`
      const submitted = await call(strict, 'POST', `/api/multitable/views/${sheet.view}/submit`, token,
        { publicToken: sheet.token, data: { [sheet.field]: marker } })
      expect(submitted.status, JSON.stringify(submitted.data)).toBe(200)
      expect((await db.query('SELECT 1 FROM meta_records WHERE sheet_id = $1 AND data ->> $2 = $3', [sheet.id, sheet.field, marker])).rows).toHaveLength(1)
    }
    // A wrong public token is refused, so the answers above are the form's, not an open route.
    expect((await call(strict, 'GET', context.replace(sheet.token, 'not-the-token'))).status).toBe(401)

    const created = await call(strict, 'POST', '/api/multitable/api-tokens', await signIn(people.memberB), { name: `ss-${uid()}`, scopes: ['records:read'] })
    expect(created.status, JSON.stringify(created.data)).toBe(201)
    const read = await call(strict, 'GET', `/api/multitable/records?sheetId=${sheet.id}`, created.data.data.plaintext as string)
    expect(read.status, JSON.stringify(read.data)).toBe(200)
    expect(read.data.data.records.map((record: { data: Record<string, unknown> }) => record.data[sheet.field])).toContain(SEEDED)
  })

  /** The sign-in part of the readiness report, as a platform administrator reads it. */
  async function loginSource(): Promise<Record<string, any>> {
    const report = await call(strict, 'GET', '/api/admin/directory/sources/readiness', await signIn(people.platform))
    expect(report.status, JSON.stringify(report.data)).toBe(200)
    return report.data.data.strictMode.loginSource
  }

  /** A DingTalk connection; its directory source row is created by the database, keyed in lower case. */
  async function connect(org: string, name: string, corp: string, appKey: string): Promise<string> {
    return String((await db.query(`INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled, config)
      VALUES ($1, 'dingtalk', $2, $3, 'active', false, $4::jsonb) RETURNING id`,
      [org, name, corp, JSON.stringify({ appKey, appSecret: 'not-a-real-secret' })])).rows[0].id)
  }

  const none = { configured: false, resolvesToOneBoundSource: false }
  const resolved = { configured: true, resolvesToOneBoundSource: true }
  const unresolved = { configured: true, resolvesToOneBoundSource: false }

  it('readiness finds the bound source of a mixed-case enterprise id: the source key is folded to lower case', async () => {
    const corp = `Corp-Env-${uid()}`, appKey = `env-app-${uid()}`
    await connect(orgA, 'mixed-case', corp, appKey)
    expect((await db.query(`SELECT state, tenant_key FROM org_directory_sources WHERE org_id = $1 AND tenant_key = lower($2)`, [orgA, corp])).rows)
      .toEqual([{ state: 'bound', tenant_key: corp.toLowerCase() }])
    process.env.DINGTALK_APP_KEY = appKey
    try {
      const report = await loginSource()
      expect(report.met).toBe(true)
      expect(report).toEqual({ webSelection: none, environment: resolved, met: true })
    } finally {
      delete process.env.DINGTALK_APP_KEY
    }
  })

  it('readiness checks the application web sign-in actually uses: the one saved in the directory, by the same selection', async () => {
    const corp = `corp-web-${uid()}`, appKey = `web-app-${uid()}`
    const first = await connect(orgB, 'web', corp, appKey)
    await db.query(`INSERT INTO directory_web_login (integration_id, org_id, corp_id, app_key, redirect_uri, updated_by)
      VALUES ($1, $2, $3, $4, 'https://forms.example.test/login/dingtalk/callback', $5)`, [first, orgB, corp, appKey, people.platform])
    const single = await loginSource()
    expect(single.met).toBe(true)

    // A second connection of the same application and enterprise: sign-in can no longer select one of them.
    await connect(orgC, 'web-duplicate', corp, appKey)
    const duplicated = await loginSource()
    expect(duplicated.met).toBe(false)
    expect(single).toEqual({ webSelection: resolved, environment: none, met: true })
    expect(duplicated).toEqual({ webSelection: unresolved, environment: none, met: false })

    // The environment's application is still what in-app sign-in uses, so it is checked beside the saved one.
    process.env.DINGTALK_APP_KEY = `env-app-${uid()}`
    try {
      const both = await loginSource()
      expect(both).toEqual({ webSelection: unresolved, environment: unresolved, met: false })
      expect(JSON.stringify(both)).not.toContain(corp)
    } finally {
      delete process.env.DINGTALK_APP_KEY
    }
  })

  it('the gate takes a membership outside the home organization as none once single_home is enforced (MO-A3a)', async () => {
    // As a restore that went around the triggers would leave it: enforced, with a membership outside the home. All of it
    // is rolled back.
    const client = await db.connect()
    try {
      await client.query('BEGIN')
      await client.query('SET LOCAL session_replication_role = replica')
      const read = (org: string) => readSessionOrgState((sql, params) => client.query(sql, params), people.twoOrgs, org)
      await client.query(`INSERT INTO user_home_org (user_id, org_id, set_by) VALUES ($1, $2, 'test')
        ON CONFLICT (user_id) DO UPDATE SET org_id = EXCLUDED.org_id`, [people.twoOrgs, orgA])
      await client.query(`UPDATE org_isolation_rules SET mode = 'shadow' WHERE rule = 'single_home'`)
      expect([await read(orgA), await read(orgB)]).toEqual(['active', 'active'])
      await client.query(`UPDATE org_isolation_rules SET mode = 'enforcing' WHERE rule = 'single_home'`)
      expect([await read(orgA), await read(orgB)]).toEqual(['active', 'not_member'])
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      client.release()
    }
  })

  /** Runs `work` with the organization suspended, then puts it back. */
  async function whileSuspended(org: string, work: () => Promise<void>): Promise<void> {
    const before = String((await db.query('SELECT status FROM orgs WHERE org_id = $1', [org])).rows[0].status)
    await db.query(`UPDATE orgs SET status = 'suspended' WHERE org_id = $1`, [org])
    try { await work() } finally { await db.query('UPDATE orgs SET status = $2 WHERE org_id = $1', [org, before]) }
  }

  /** A DingTalk binding, which signed-in public forms ask for. */
  async function bind(userId: string): Promise<void> {
    const key = uid()
    await db.query(`INSERT INTO user_external_identities (provider, external_key, local_user_id, corp_id, provider_open_id)
      VALUES ('dingtalk', $1, $2, $3, $4)`, [`ss-ext-${key}`, userId, `ss-corp-${key}`, `ss-open-${key}`])
  }

  it('a public-form request with a wrong token gets nothing through a session that has no usable organization', async () => {
    // A platform administrator may do anything on a sheet: only the gate stands between this session and the data.
    const platform = await signIn(people.platform)
    const record = (await db.query('SELECT id, data FROM meta_records WHERE sheet_id = $1 AND data ->> $2 = $3',
      [sheet.id, sheet.field, SEEDED])).rows[0] as { id: string; data: unknown }
    const wrong = `/api/multitable/form-context?sheetId=${sheet.id}&viewId=${sheet.view}&publicToken=not-the-token`
    const submit = `/api/multitable/views/${sheet.view}/submit`
    // Compatibility mode falls back to the session's own permissions here, which is what the strict server must not do.
    expect((await call(compat, 'GET', `${wrong}&recordId=${record.id}`, platform)).status).toBe(200)

    const read = await call(strict, 'GET', `${wrong}&recordId=${record.id}`, platform)
    const created = await call(strict, 'POST', submit, platform, { publicToken: 'not-the-token', data: { [sheet.field]: 'taken-create' } })
    const updated = await call(strict, 'POST', submit, platform,
      { publicToken: 'not-the-token', recordId: record.id, data: { [sheet.field]: 'taken-update' } })
    for (const [label, reply] of [['read', read], ['create', created], ['update', updated]] as const) {
      expect([label, reply.status, reply.code]).toEqual([label, 403, 'SESSION_ORG_REQUIRED'])
    }
    expect((await db.query('SELECT data FROM meta_records WHERE id = $1', [record.id])).rows[0].data).toEqual(record.data)
    expect((await db.query(`SELECT 1 FROM meta_records WHERE sheet_id = $1 AND data ->> $2 LIKE 'taken-%'`, [sheet.id, sheet.field])).rows)
      .toHaveLength(0)

    const member = await signIn(people.memberC)
    await whileSuspended(orgC, async () => {
      const reply = await call(strict, 'GET', wrong, member)
      expect([reply.status, reply.code]).toEqual([403, 'ORG_NOT_ACTIVE'])
    })
  })

  it('a signed-in public form is not open to a session that has no usable organization', async () => {
    const view = `ss-dt-view-${uid()}`, token = `ss-dt-${uid()}`
    await db.query(`INSERT INTO meta_views (id, sheet_id, name, type, config) VALUES ($1, $2, 'Signed-in form', 'form', $3::jsonb)`,
      [view, sheet.id, JSON.stringify({ publicForm: { enabled: true, publicToken: token, accessMode: 'dingtalk' } })])
    await bind(people.platform)
    await bind(people.memberB)
    const context = `/api/multitable/form-context?sheetId=${sheet.id}&viewId=${view}&publicToken=${token}`
    const platform = await signIn(people.platform)
    expect((await call(compat, 'GET', context, platform)).status).toBe(200)
    expect((await call(strict, 'GET', context, await signIn(people.memberB))).status).toBe(200)

    const read = await call(strict, 'GET', context, platform)
    expect([read.status, read.code]).toEqual([403, 'SESSION_ORG_REQUIRED'])
    const submitted = await call(strict, 'POST', `/api/multitable/views/${view}/submit`, platform,
      { publicToken: token, data: { [sheet.field]: 'signed-in-without-org' } })
    expect([submitted.status, submitted.code]).toEqual([403, 'SESSION_ORG_REQUIRED'])
    expect((await db.query('SELECT 1 FROM meta_records WHERE sheet_id = $1 AND data ->> $2 = $3',
      [sheet.id, sheet.field, 'signed-in-without-org'])).rows).toHaveLength(0)
  })

  it('the session a strict server signs after a password change names no suspended organization', async () => {
    await db.query('UPDATE users SET must_change_password = true WHERE id = $1', [people.newcomer])
    const token = await signIn(people.newcomer)
    expect(claimOf(token)).toBe(orgC)
    await whileSuspended(orgC, async () => {
      const changed = await call(strict, 'POST', '/api/auth/password/change', token, { password: `${password}-Changed9` })
      expect(changed.status, JSON.stringify(changed.data)).toBe(200)
      expect(claimOf(changed.data.data.token)).toBeUndefined()
    })
  })

  it('the directory administration routes of a strict server act in the session organization', async () => {
    const own = await connect(orgB, 'directory-own', `corp-do-${uid()}`, `do-${uid()}`)
    const other = await connect(orgA, 'directory-other', `corp-dx-${uid()}`, `dx-${uid()}`)
    const token = await signIn(people.adminB)
    const list = await call(strict, 'GET', '/api/admin/directory/integrations', token)
    expect(list.status, JSON.stringify(list.data)).toBe(200)
    const items = list.data.data.items as Array<{ id: string; orgId: string }>
    expect([...new Set(items.map(item => item.orgId))]).toEqual([orgB])
    expect(items.map(item => item.id)).toContain(own)

    const overwrite = await call(strict, 'PUT', '/api/admin/directory/dingtalk/work-notification', token,
      { integrationId: other, agentId: '99999999' })
    expect([overwrite.status, overwrite.code]).toEqual([404, 'DIRECTORY_INTEGRATION_NOT_FOUND'])
  })

  it('a suspended organization shows nothing of itself: not its profile, not its claim to the plugin host', async () => {
    await whileSuspended(orgD, async () => {
      await db.query(`INSERT INTO org_profiles (org_id, name, version, updated_by) VALUES ($1, 'Suspended company', 1, $2)`,
        [orgD, people.platform])
      const token = await signIn(people.halfSuspended)
      const mine = await call(strict, 'GET', '/api/org-profiles/mine', token)
      expect(mine.status, JSON.stringify(mine.data)).toBe(200)
      expect((mine.data.data.items as Array<{ orgId: string }>).map(item => item.orgId)).toEqual([orgA])
      expect(JSON.stringify(mine.data)).not.toContain('Suspended company')
      const before = await call(compat, 'GET', '/api/org-profiles/mine', token)
      expect((before.data.data.items as Array<{ orgId: string }>).map(item => item.orgId)).toEqual([orgA, orgD].sort())
    })

    const member = await signIn(people.memberC)
    type Host = { createCoreAPI(): { auth: { verifyToken(token: string): Promise<{ tenantId?: string } | null> } } }
    const seenBy = (server: ServerLike) => (server as unknown as Host).createCoreAPI().auth.verifyToken(member)
    await whileSuspended(orgC, async () => {
      expect((await seenBy(compat))?.tenantId).toBe(orgC)
      const hosted = await seenBy(strict)
      expect(hosted).not.toBeNull()
      expect(hosted?.tenantId).toBeUndefined()
    })
  })

  it('a profile write is refused when its organization is suspended while it waits for the account row', async () => {
    const token = await signIn(people.adminB)
    const holder = await db.connect()
    const status = String((await db.query('SELECT status FROM orgs WHERE org_id = $1', [orgB])).rows[0].status)
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [people.adminB])
      const write = call(strict, 'PUT', '/api/admin/org-profile', token, { name: 'Written while suspended', shortName: null, expectedVersion: 0 })
      // The write is past the gate once it waits for the row held above.
      await vi.waitFor(async () => {
        const waiting = await db.query(`SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FROM users WHERE id = $1 FOR SHARE%'`)
        expect(waiting.rows).toHaveLength(1)
      }, { timeout: 10_000, interval: 50 })
      await db.query(`UPDATE orgs SET status = 'suspended' WHERE org_id = $1`, [orgB])
      await holder.query('COMMIT')
      const reply = await write
      expect([reply.status, reply.code]).toEqual([403, 'SESSION_ORG_NOT_MEMBER'])
      expect((await db.query('SELECT 1 FROM org_profiles WHERE org_id = $1', [orgB])).rows).toHaveLength(0)
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined)
      holder.release()
      await db.query('UPDATE orgs SET status = $2 WHERE org_id = $1', [orgB, status])
    }
  })

  it('readiness does not count a suspended organization: neither its administrators as placed nor its source as usable', async () => {
    const corp = `corp-sus-${uid()}`, appKey = `sus-app-${uid()}`
    await connect(orgB, 'suspended-source', corp, appKey)
    await db.query('DELETE FROM directory_web_login')
    const token = await signIn(people.platform)
    const readiness = async () => {
      const report = await call(strict, 'GET', '/api/admin/directory/sources/readiness', token)
      expect(report.status, JSON.stringify(report.data)).toBe(200)
      return report.data.data.strictMode as { platformAdministratorsWithoutOrganization: number; loginSource: unknown }
    }
    process.env.DINGTALK_APP_KEY = appKey
    try {
      const active = await readiness()
      expect(active.loginSource).toEqual({ webSelection: none, environment: resolved, met: true })
      await whileSuspended(orgB, async () => {
        const suspended = await readiness()
        expect(suspended.loginSource).toEqual({ webSelection: none, environment: unresolved, met: false })
        expect(suspended.platformAdministratorsWithoutOrganization).toBe(active.platformAdministratorsWithoutOrganization + 1)
      })
    } finally {
      delete process.env.DINGTALK_APP_KEY
    }
  })
})
