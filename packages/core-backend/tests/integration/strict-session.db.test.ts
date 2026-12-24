/**
 * MO-S1 strict sessions (ADR v5 I-06), on a real database and a real server. Strict mode is reached the only way tests
 * may: the switch plus the server factory's build override. One server without the override, on the same database,
 * shows what compatibility mode still does.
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
import { assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome } from '../helpers/scratch-database'

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('strict-session.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip
const backendDir = path.resolve(__dirname, '../..')
const scratchName = `ms2_strict_${randomUUID().replace(/-/g, '').slice(0, 12)}`
const uid = () => randomUUID().slice(0, 8)
const ENV_KEYS = ['DATABASE_URL', 'JWT_SECRET', 'RBAC_BYPASS', 'RBAC_TOKEN_TRUST', 'DISABLE_EVENT_BUS', 'MULTI_ORG_ENABLED'] as const

type ServerLike = { start(): Promise<void>; stop(reason?: string): Promise<void>; getAddress(): unknown }
type AuthServiceLike = {
  resolveSessionTenantId(userId: string, requested?: string, client?: undefined, strict?: boolean): Promise<string | undefined>
  listActiveMembershipOrgIds(userId: string, strict?: boolean): Promise<string[]>
}
type Reply = { status: number; code?: string; data: Record<string, any> }

suite('MO-S1 strict sessions: one verified, active organization per session request', () => {
  let admin: Pool
  let db: Pool
  let strict: ServerLike
  let compat: ServerLike
  let authService: AuthServiceLike
  const saved: Record<string, string | undefined> = {}
  const orgA = `ss-a-${uid()}`, orgB = `ss-b-${uid()}`, orgC = `ss-c-${uid()}`
  const password = 'StrictSession!2345'
  const people = {
    platform: `ss_platform_${uid()}`, memberB: `ss_member_b_${uid()}`, twoOrgs: `ss_two_${uid()}`,
    leaver: `ss_leaver_${uid()}`, memberC: `ss_member_c_${uid()}`,
  }
  const GROUPS = '/api/approval-template-groups'
  /** A data route with no organization check of its own: whatever refuses a session here is the strict gate. */
  const TEMPLATES = '/api/approval-templates'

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
    process.env.DATABASE_URL = url
    process.env.JWT_SECRET = 'mo-s1-strict-session-secret-0123456789-abc'
    process.env.RBAC_BYPASS = 'false'
    process.env.RBAC_TOKEN_TRUST = 'false'
    process.env.DISABLE_EVENT_BUS = 'true'
    process.env.MULTI_ORG_ENABLED = 'true'

    const hash = await bcrypt.hash(password, 4)
    await db.query(`INSERT INTO roles (id, name) VALUES ('admin', 'Admin'), ('user', 'User') ON CONFLICT DO NOTHING`)
    const memberships: Record<keyof typeof people, string[]> = {
      platform: [], memberB: [orgB], twoOrgs: [orgA, orgB], leaver: [orgB], memberC: [orgC],
    }
    for (const [who, id] of Object.entries(people) as Array<[keyof typeof people, string]>) {
      const role = who === 'platform' ? 'admin' : 'user'
      await db.query(`INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status)
        VALUES ($1, $1, $2, $1, $3, $4, $5, true, 'activated')`, [id, `${id}@strict.test`, hash, role, role === 'admin'])
      await db.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, role])
      for (const org of memberships[who]) await db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [id, org])
      if (who !== 'platform') await db.query(`INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'approvals:read')`, [id])
    }
    for (const [org, name] of [[orgA, 'A-group'], [orgB, 'B-group'], [orgC, 'C-group']] as const) {
      await db.query(`INSERT INTO approval_template_groups (id, org_id, name, sort_order, created_by) VALUES ($1, $2, $3, 1, $4)`,
        [`g-${org}`, org, name, people.platform])
    }

    vi.resetModules()
    const { MetaSheetServer } = await import('../../src/index')
    authService = (await import('../../src/auth/AuthService')).authService as unknown as AuthServiceLike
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
    const offered = await call(strict, 'GET', '/api/auth/session-orgs', token)
    expect(offered.data.data.orgs).toEqual([orgA, orgB].sort())
    const switched = await call(strict, 'POST', '/api/auth/session-org', token, { orgId: orgB })
    expect(switched.status, JSON.stringify(switched.data)).toBe(200)
    const chosen = await call(strict, 'GET', GROUPS, switched.data.data.token)
    expect([chosen.status, groupNames(chosen)]).toEqual([200, ['B-group']])
  })

  it('a platform administrator without a membership runs the platform commands and nothing else', async () => {
    const token = await signIn(people.platform)
    const data = await call(strict, 'GET', TEMPLATES, token)
    expect([data.status, data.code]).toEqual([403, 'SESSION_ORG_REQUIRED'])
    expect((await call(strict, 'GET', '/api/admin/orgs', token)).status).toBe(200)
    const report = await call(strict, 'GET', '/api/admin/directory/sources/readiness', token)
    expect(report.status, JSON.stringify(report.data)).toBe(200)
    expect(report.data.data.strictMode.platformAdministratorsWithoutOrganization).toBe(1)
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

  it('a suspended organization refuses the next request and is not issued again until it is resumed', async () => {
    const token = await signIn(people.memberC)
    const platform = await signIn(people.platform)
    expect((await call(strict, 'GET', GROUPS, token)).status).toBe(200)
    expect((await call(strict, 'POST', `/api/admin/orgs/${orgC}/suspend`, platform)).status).toBe(200)

    const after = await call(strict, 'GET', GROUPS, token)
    expect([after.status, after.code]).toEqual([403, 'ORG_NOT_ACTIVE'])
    expect(await authService.resolveSessionTenantId(people.memberC, orgC, undefined, true)).toBeUndefined()
    expect(await authService.resolveSessionTenantId(people.memberC, undefined, undefined, true)).toBeUndefined()
    expect(await authService.listActiveMembershipOrgIds(people.memberC, true)).toEqual([])
    // Compatibility mode (the same database, no build override) behaves as before: the claim is kept.
    expect(await authService.resolveSessionTenantId(people.memberC, orgC, undefined, false)).toBe(orgC)
    const before = await call(compat, 'GET', GROUPS, token)
    expect([before.status, groupNames(before)]).toEqual([200, ['C-group']])

    expect((await call(strict, 'POST', `/api/admin/orgs/${orgC}/resume`, platform)).status).toBe(200)
    expect((await call(strict, 'GET', GROUPS, token)).status).toBe(200)
  })

  it('leaves requests that did not come in on a session token to their own checks', async () => {
    const claimless = await signIn(people.twoOrgs)
    for (const token of [undefined, claimless]) {
      const form = await call(strict, 'GET', '/api/multitable/form-context?publicToken=not-a-token&viewId=missing', token)
      expect(form.code).not.toBe('SESSION_ORG_REQUIRED')
      expect(form.status).not.toBe(503)
    }
    const created = await call(strict, 'POST', '/api/multitable/api-tokens', await signIn(people.memberB), { name: `ss-${uid()}`, scopes: ['records:read'] })
    expect(created.status, JSON.stringify(created.data)).toBe(201)
    const apiToken = created.data.data.plaintext as string
    const read = await call(strict, 'GET', '/api/multitable/fields?sheetId=missing', apiToken)
    expect(read.status, JSON.stringify(read.data)).not.toBe(401)
    expect(read.code).not.toBe('SESSION_ORG_REQUIRED')
    expect(read.code).not.toBe('ORG_NOT_ACTIVE')
  })
})
