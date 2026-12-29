/**
 * MO-S1 strict sessions: the ways around the gate that the attack round on this slice found (S1-RED-1a..4), on a real
 * database and a real server. Each case is red on the head that round reviewed. The sign-in module functions are called
 * directly here, so those calls name the strict server's mode themselves (`requireActiveOrg`).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import bcrypt from 'bcryptjs'
import { Client, Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome } from '../helpers/scratch-database'

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') {
  throw new Error('strict-session-bypasses.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
}
const suite = baseUrl ? describe : describe.skip
const backendDir = path.resolve(__dirname, '../..')
const scratchName = `ms2_s1_atk_${randomUUID().replace(/-/g, '').slice(0, 12)}`
const uid = () => randomUUID().slice(0, 8)
const ENV_KEYS = [
  'DATABASE_URL',
  'JWT_SECRET',
  'RBAC_BYPASS',
  'RBAC_TOKEN_TRUST',
  'DISABLE_EVENT_BUS',
  'MULTI_ORG_ENABLED',
  'EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED',
  'DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED',
  'ELEARNING_ENABLED',
  'EXTERNAL_LOGIN_STRICT_SESSION_MAX_AGE_SECONDS',
  'DINGTALK_CLIENT_ID',
  'DINGTALK_APP_KEY',
  'DINGTALK_CORP_ID',
  'DINGTALK_ALLOWED_CORP_IDS',
] as const

type ServerLike = { start(): Promise<void>; stop(reason?: string): Promise<void>; getAddress(): unknown }
type Reply = { status: number; code?: string; data: Record<string, any> }

const STRICT_MATERIAL = {
  appKey: 'atk7408-app-key',
  appSecret: 'atk7408-app-secret',
  baseUrl: 'https://directory.invalid/atk7408',
  workNotificationAgentId: 'atk7408-agent',
}

suite('MO-S1 strict sessions: the ways around the gate', () => {
  let admin: Pool
  let db: Pool
  let dbUrl = ''
  let strict: ServerLike
  const saved: Record<string, string | undefined> = {}

  const orgA = `s1a-a-${uid()}`
  const orgB = `s1a-b-${uid()}`
  const orgC = `s1a-c-${uid()}`
  const orgD = `s1a-d-${uid()}`
  const password = 'StrictAtk!2345'

  const people = {
    platform: `s1a_platform_${uid()}`,
    adminB: `s1a_admin_b_${uid()}`,
    twoOrgs: `s1a_two_${uid()}`,
    leaver: `s1a_leaver_${uid()}`,
    memberC: `s1a_member_c_${uid()}`,
    halfSuspended: `s1a_half_${uid()}`,
    strictDingTalkC: `s1a_dt_c_${uid()}`,
  }

  const privateSheet = {
    base: `s1a-base-a-${uid()}`,
    id: `s1a-sheet-a-${uid()}`,
    field: `s1a-field-a-${uid()}`,
    view: `s1a-view-priv-${uid()}`,
    record: `s1a-rec-a-${uid()}`,
    secretValue: `SECRET_ORG_A_${uid()}`,
  }

  const dingTalkForm = {
    view: `s1a-view-dt-${uid()}`,
    token: `s1a-dt-tok-${uid()}`,
  }

  let intAId = ''
  let intBId = ''
  let alertAId = ''

  async function call(
    server: ServerLike,
    method: string,
    route: string,
    token?: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Reply> {
    const { port } = server.getAddress() as { port: number }
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: {
        ...headers,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const text = await response.text()
    let data: Record<string, any> = {}
    try {
      data = text ? JSON.parse(text) : {}
    } catch {
      data = { text }
    }
    return { status: response.status, code: data.error?.code ?? data.code ?? (typeof data.error === 'string' ? data.error : undefined), data }
  }

  async function signIn(id: string): Promise<string> {
    const reply = await call(strict, 'POST', '/api/auth/login', undefined, { email: `${id}@s1atk.test`, password })
    expect(reply.status, JSON.stringify(reply.data)).toBe(200)
    return reply.data.data.token as string
  }

  const setOrg = (org: string, status: 'active' | 'suspended') => db.query('UPDATE orgs SET status = $2 WHERE org_id = $1', [org, status])

  /** A session signed while the organization is active, which is then suspended: a later sign-in names none. */
  async function signInThenSuspend(id: string, org: string): Promise<string> {
    await setOrg(org, 'active')
    const token = await signIn(id)
    await setOrg(org, 'suspended')
    return token
  }

  async function bypassing(sql: string, params?: unknown[]) {
    const client = new Client({ connectionString: dbUrl })
    await client.connect()
    try {
      await client.query('SET session_replication_role = replica')
      await client.query(sql, params)
    } finally {
      await client.query('SET session_replication_role = origin').catch(() => undefined)
      await client.end()
    }
  }

  beforeAll(async () => {
    assertSafeScratchDatabaseName(scratchName)
    admin = new Pool({ connectionString: baseUrl, max: 2 })
    await admin.query(`CREATE DATABASE ${scratchName}`)
    const parsed = new URL(baseUrl!)
    parsed.pathname = `/${scratchName}`
    dbUrl = parsed.toString()
    const env = { ...process.env, DATABASE_URL: dbUrl }
    delete env.MIGRATION_EXCLUDE
    const migrate = spawnSync('pnpm', ['run', '--silent', 'db:migrate'], { cwd: backendDir, env, encoding: 'utf8', timeout: 240_000 })
    if (migrate.status !== 0) throw new Error(`scratch migration failed: ${migrate.stderr.slice(-2000)}`)
    db = new Pool({ connectionString: dbUrl, max: 6 })

    for (const key of ENV_KEYS) saved[key] = process.env[key]
    for (const key of ['DINGTALK_CLIENT_ID', 'DINGTALK_APP_KEY', 'DINGTALK_CORP_ID', 'DINGTALK_ALLOWED_CORP_IDS']) delete process.env[key]
    process.env.DATABASE_URL = dbUrl
    process.env.JWT_SECRET = 'mo-s1-atk-secret-0123456789-abcdef-012345'
    process.env.RBAC_BYPASS = 'false'
    process.env.RBAC_TOKEN_TRUST = 'false'
    process.env.DISABLE_EVENT_BUS = 'true'
    process.env.MULTI_ORG_ENABLED = 'true'
    process.env.EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED = 'true'
    process.env.DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED = 'true'
    process.env.ELEARNING_ENABLED = 'true'
    process.env.EXTERNAL_LOGIN_STRICT_SESSION_MAX_AGE_SECONDS = '3600'

    const hash = await bcrypt.hash(password, 4)
    await db.query(`INSERT INTO roles (id, name) VALUES ('admin', 'Admin'), ('user', 'User') ON CONFLICT DO NOTHING`)
    const permCodes = ['multitable:read', 'multitable:write', 'elearning:admin', 'approvals:read']
    for (const code of permCodes) {
      await db.query(`INSERT INTO permissions (code, name) VALUES ($1, $1) ON CONFLICT DO NOTHING`, [code])
    }

    const accounts: Record<keyof typeof people, { orgs: string[]; role?: 'admin'; rbacRole?: 'admin'; permissions: string[] }> = {
      platform: { orgs: [], role: 'admin', rbacRole: 'admin', permissions: [] },
      adminB: { orgs: [orgB], role: 'admin', rbacRole: 'admin', permissions: ['multitable:read', 'multitable:write'] },
      twoOrgs: { orgs: [orgA, orgB], permissions: ['multitable:read', 'multitable:write'] },
      leaver: { orgs: [orgA], permissions: ['multitable:read', 'multitable:write'] },
      memberC: { orgs: [orgC], permissions: ['multitable:read', 'multitable:write', 'elearning:admin'] },
      halfSuspended: { orgs: [orgA, orgD], permissions: ['multitable:read'] },
      strictDingTalkC: { orgs: [orgC], permissions: [] },
    }
    for (const [who, id] of Object.entries(people) as Array<[keyof typeof people, string]>) {
      const account = accounts[who]
      await db.query(
        `INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status, local_password_set, must_change_password, access_generation)
         VALUES ($1, $1, $2, $1, $3, $4, $5, true, 'activated', true, false, 1)`,
        [id, `${id}@s1atk.test`, hash, account.role ?? 'user', account.role === 'admin'],
      )
      await db.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, account.rbacRole ?? 'user'])
      for (const org of account.orgs) {
        await db.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'auto', 'test') ON CONFLICT (org_id) DO NOTHING`, [org])
        await db.query(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [id, org])
      }
      for (const code of account.permissions) {
        await db.query(`INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, $2)`, [id, code])
      }
    }

    // 预置 orgA 私有表单视图与记录（未开启 publicForm）以及 dingtalk 受限表单视图
    await db.query(`INSERT INTO meta_bases (id, name) VALUES ($1, 'OrgA Base')`, [privateSheet.base])
    await db.query(`INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, 'OrgA Sheet')`, [privateSheet.id, privateSheet.base])
    await db.query(
      `INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, 'Secret', 'string', '{}'::jsonb, 0)`,
      [privateSheet.field, privateSheet.id],
    )
    await db.query(
      `INSERT INTO meta_views (id, sheet_id, name, type, config) VALUES ($1, $2, 'Private Form', 'form', '{}'::jsonb)`,
      [privateSheet.view, privateSheet.id],
    )
    await db.query(
      `INSERT INTO meta_views (id, sheet_id, name, type, config) VALUES ($1, $2, 'DingTalk Form', 'form', $3::jsonb)`,
      [dingTalkForm.view, privateSheet.id, JSON.stringify({ publicForm: { enabled: true, publicToken: dingTalkForm.token, accessMode: 'dingtalk' } })],
    )
    await db.query(
      `INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3::jsonb, 1)`,
      [privateSheet.record, privateSheet.id, JSON.stringify({ [privateSheet.field]: privateSheet.secretValue })],
    )

    // 预置 orgA / orgB 目录集成与告警，用于验证真实 MetaSheetServer 上目录管理路由器是否退回兼容模式
    intAId = String((await db.query(
      `INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled, config)
       VALUES ($1, 'dingtalk', 'OrgA-Int', $2, 'active', false, $3::jsonb) RETURNING id`,
      [orgA, `corp-a-${uid()}`, JSON.stringify({ workNotificationAgentId: '11111111' })],
    )).rows[0].id)
    intBId = String((await db.query(
      `INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled, config)
       VALUES ($1, 'dingtalk', 'OrgB-Int', $2, 'active', false, $3::jsonb) RETURNING id`,
      [orgB, `corp-b-${uid()}`, JSON.stringify({ workNotificationAgentId: '22222222' })],
    )).rows[0].id)
    const runA = randomUUID()
    alertAId = randomUUID()
    await db.query(
      `INSERT INTO directory_sync_runs (id, integration_id, status, triggered_by, trigger_source)
       VALUES ($1, $2, 'completed', 'test', 'manual')`,
      [runA, intAId],
    )
    await db.query(
      `INSERT INTO directory_sync_alerts (id, integration_id, run_id, level, code, message)
       VALUES ($1, $2, $3, 'error', 'ORGA_ALERT', 'orgA secret alert')`,
      [alertAId, intAId, runA],
    )

    // 预置 orgD 组织资料，验证 GET /api/org-profiles/mine 在 orgD 暂停后是否泄露
    await db.query(
      `INSERT INTO org_profiles (org_id, name, short_name, updated_by) VALUES ($1, 'Paused Org D Secret', 'OrgD', $2)`,
      [orgD, people.platform],
    )

    // 给 memberC / twoOrgs 写入钉钉绑定，用于测 dingtalk 受限表单绕过严格会话门
    for (const userId of [people.memberC, people.twoOrgs]) {
      await db.query(
        `INSERT INTO user_external_identities (id, provider, external_key, local_user_id, corp_id, provider_open_id, provider_union_id)
         VALUES ($1::uuid, 'dingtalk', $2, $3, $4, $5, $6)`,
        [randomUUID(), `ext-${uid()}`, userId, `corp-${uid()}`, `open-${uid()}`, `union-${uid()}`],
      )
    }

    // 暂停 orgD 与 orgC（先签发 memberC 会话再暂停，另有 orgC 停用后重签测试）
    await db.query(`UPDATE orgs SET status = 'suspended' WHERE org_id = $1`, [orgD])

    vi.resetModules()
    const { MetaSheetServer } = await import('../../src/index')
    strict = new MetaSheetServer({
      port: 0,
      host: '127.0.0.1',
      pluginDirs: [],
      manageProcessSignals: false,
      multiOrg: { buildCompleteOverride: true, pollMs: 60_000, exitOnLatch: () => undefined },
    }) as unknown as ServerLike
    await strict.start()
  }, 400_000)

  afterAll(async () => {
    await strict?.stop().catch(() => undefined)
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await db?.end()
    if (admin) {
      console.info(formatScratchDropOutcome('mo-s1-atk', await dropScratchDatabase(admin, scratchName)))
      await admin.end()
    }
  }, 60_000)

  it('S1-RED-1a: 伪造 publicToken 不得让受限会话绕过 strictSessionOrgMiddleware 读写改私有视图与记录', async () => {
    const platform = await signIn(people.platform)
    const twoOrgs = await signIn(people.twoOrgs)
    const leaver = await signIn(people.leaver)
    const memberC = await signIn(people.memberC)
    await db.query(`UPDATE user_orgs SET is_active = false WHERE user_id = $1`, [people.leaver])
    await db.query(`UPDATE orgs SET status = 'suspended' WHERE org_id = $1`, [orgC])

    const cases = [
      { label: 'platform', token: platform, expectedCode: 'SESSION_ORG_REQUIRED' },
      { label: 'twoOrgs', token: twoOrgs, expectedCode: 'SESSION_ORG_REQUIRED' },
      { label: 'leaver', token: leaver, expectedCode: 'SESSION_ORG_REQUIRED' },
      { label: 'memberC-suspended', token: memberC, expectedCode: 'ORG_NOT_ACTIVE' },
    ]

    for (const c of cases) {
      // 基线对照：不带 publicToken 时严格会话门确实拦截
      const baseline = await call(strict, 'GET', `/api/multitable/records?sheetId=${privateSheet.id}`, c.token)
      expect([c.label, 'baseline', baseline.status, baseline.code]).toEqual([c.label, 'baseline', 403, c.expectedCode])

      // 攻击路径 1：GET /form-context 带伪造 publicToken + recordId 读取私有记录
      const read = await call(
        strict,
        'GET',
        `/api/multitable/form-context?sheetId=${privateSheet.id}&viewId=${privateSheet.view}&recordId=${privateSheet.record}&publicToken=bogus`,
        c.token,
      )
      expect([c.label, 'read', read.status, read.code]).toEqual([c.label, 'read', 403, c.expectedCode])

      // 攻击路径 2：POST /views/:viewId/submit 带伪造 publicToken 在私有视图上新建记录
      const create = await call(
        strict,
        'POST',
        `/api/multitable/views/${privateSheet.view}/submit`,
        c.token,
        { publicToken: 'bogus', data: { [privateSheet.field]: `hijack-create-${c.label}` } },
      )
      expect([c.label, 'create', create.status, create.code]).toEqual([c.label, 'create', 403, c.expectedCode])

      // 攻击路径 3：POST /views/:viewId/submit 带伪造 publicToken + recordId 覆写私有记录
      const update = await call(
        strict,
        'POST',
        `/api/multitable/views/${privateSheet.view}/submit`,
        c.token,
        { publicToken: 'bogus', recordId: privateSheet.record, data: { [privateSheet.field]: `hijack-update-${c.label}` } },
      )
      expect([c.label, 'update', update.status, update.code]).toEqual([c.label, 'update', 403, c.expectedCode])
    }
  })

  it('S1-RED-1b: accessMode=dingtalk 登录表单不得放行无组织/已暂停组织会话绕过严格会话门', async () => {
    const twoOrgs = await signIn(people.twoOrgs)
    const memberC = await signInThenSuspend(people.memberC, orgC)

    for (const [label, token, expectedCode] of [
      ['twoOrgs', twoOrgs, 'SESSION_ORG_REQUIRED'],
      ['memberC-suspended', memberC, 'ORG_NOT_ACTIVE'],
    ] as const) {
      const read = await call(
        strict,
        'GET',
        `/api/multitable/form-context?sheetId=${privateSheet.id}&viewId=${dingTalkForm.view}&publicToken=${dingTalkForm.token}`,
        token,
      )
      expect([label, 'form-context', read.status]).toEqual([label, 'form-context', 403])
      expect([label, 'code', read.code]).toEqual([label, 'code', expectedCode])

      const submit = await call(
        strict,
        'POST',
        `/api/multitable/views/${dingTalkForm.view}/submit`,
        token,
        { publicToken: dingTalkForm.token, data: { [privateSheet.field]: `dt-hijack-${label}` } },
      )
      expect([label, 'submit', submit.status]).toEqual([label, 'submit', 403])
    }
  })

  it('S1-RED-2: 真实严格 MetaSheetServer 上目录管理路由不得退回 compat default 并穿透 orgA', async () => {
    const adminB = await signIn(people.adminB)

    const list = await call(strict, 'GET', '/api/admin/directory/integrations', adminB)
    expect(list.status, JSON.stringify(list.data)).toBe(200)
    const ids = (list.data.data.items as Array<{ id: string }>).map((row) => row.id)
    expect(ids).toEqual([intBId])

    const overwriteAgent = await call(strict, 'PUT', '/api/admin/directory/dingtalk/work-notification', adminB, {
      integrationId: intAId,
      agentId: '99999999',
    })
    expect([overwriteAgent.status, overwriteAgent.code]).toEqual([404, 'DIRECTORY_INTEGRATION_NOT_FOUND'])

    const ackAlert = await call(strict, 'POST', `/api/admin/directory/alerts/${alertAId}/ack`, adminB)
    expect([ackAlert.status, ackAlert.code]).toEqual([404, 'DIRECTORY_ALERT_NOT_FOUND'])

    const previewPolicy = await call(
      strict,
      'GET',
      `/api/admin/directory/routing-policy/approval_routing/preview?candidate=${intAId}`,
      adminB,
    )
    expect(previewPolicy.status).toBe(404)
    const ownPreview = await call(
      strict,
      'GET',
      `/api/admin/directory/routing-policy/approval_routing/preview?candidate=${intBId}`,
      adminB,
    )
    expect(ownPreview.code).not.toBe('ROUTING_POLICY_INTEGRATION_NOT_FOUND')
  })

  it('S1-RED-3: 暂停组织后，严格钉钉会话不得再带组织、续期、切换或重新签发，也不得穿透全局门前 elearning 安装路由', async () => {
    const { authService } = await import('../../src/auth/AuthService')
    const strictMod = await import('../../src/auth/strict-dingtalk-entry')
    const fingerprintMod = await import('../../src/auth/admin-grant-application-material')

    // 1) 对照：普通会话在 orgC 暂停后访问全局门前的 elearning 安装路由。该路由只认经核对的组织声明，声明已被丢弃。
    const memberCToken = await signInThenSuspend(people.memberC, orgC)
    const elRead = await call(strict, 'GET', '/api/elearning-app/installation', memberCToken)
    expect([elRead.status, elRead.code]).toEqual([403, 'ORG_CONTEXT_REQUIRED'])

    // 2) 在 orgC 仍为 active 时签出严格钉钉会话，之后再暂停
    await setOrg(orgC, 'active')
    const connC = randomUUID()
    const corpC = `corp-s1c-${uid()}`
    const identityId = randomUUID()
    const openId = `open-s1c-${uid()}`
    const unionId = `union-s1c-${uid()}`
    const extKey = `ext-s1c-${uid()}`
    const evidenceId = `ev-s1c-${uid()}`
    const subjectKey = `${corpC}:${openId}`
    const grantId = `slg.${createHash('sha256').update(randomBytes(16)).digest('hex')}`
    const cmdKey = createHash('sha256').update(`cmd-s1c-${uid()}`).digest('hex')
    const matEnc = STRICT_MATERIAL
    const fpEnc = fingerprintMod.adminGrantApplicationMaterialFingerprint(matEnc)
    const slot = {
      corpId: corpC,
      externalKey: extKey,
      localUserId: people.strictDingTalkC,
      provider: 'dingtalk',
      providerOpenId: openId,
      providerUnionId: unionId,
    }

    const privClient = new Client({ connectionString: dbUrl })
    await privClient.connect()
    let witness = ''
    try {
      await privClient.query('BEGIN')
      const assessed = await (await import('../../src/auth/security-action-privilege')).assessSecurityActionPrivilege(
        { query: (sql: string, params?: unknown[]) => privClient.query(sql, params) },
        people.strictDingTalkC,
      )
      witness = assessed.witness
      await privClient.query('COMMIT')
    } finally {
      await privClient.end()
    }

    await db.query(
      `INSERT INTO directory_integrations (id, org_id, provider, name, status, corp_id, config)
       VALUES ($1::uuid, $2, 'dingtalk', 'strict-c', 'active', $3, $4::jsonb)`,
      [connC, orgC, corpC, JSON.stringify(matEnc)],
    )
    await bypassing(
      `INSERT INTO directory_integration_capabilities
         (integration_id, bound_provider, bound_org_id, login_enabled, login_bound_tenant, login_bound_app_scope, revision, created_by, updated_by)
       VALUES ($1::uuid, 'dingtalk', $2, true, $3, 's1c-scope', 1, 'test', 'test')`,
      [connC, orgC, corpC],
    )
    await bypassing(
      `INSERT INTO directory_connection_application_pins (connection_id, application_revision, material_fingerprint, updated_by)
       VALUES ($1::uuid, '1', $2, 'test')`,
      [connC, fpEnc],
    )
    await bypassing(
      `INSERT INTO directory_connection_login_scope (connection_id, transitioned_at, command_id) VALUES ($1::uuid, now(), 's1c-scope-cmd')`,
      [connC],
    )
    await bypassing(
      `INSERT INTO user_external_identities (id, provider, external_key, local_user_id, corp_id, provider_open_id, provider_union_id)
       VALUES ($1::uuid, 'dingtalk', $2, $3, $4, $5, $6)`,
      [identityId, extKey, people.strictDingTalkC, corpC, openId, unionId],
    )
    await bypassing(
      `INSERT INTO user_external_identity_binding_pins (identity_id, binding_revision, provider, local_user_id, external_key, corp_id, provider_open_id, provider_union_id)
       VALUES ($1::uuid, 1, 'dingtalk', $2, $3, $4, $5, $6)`,
      [identityId, people.strictDingTalkC, extKey, corpC, openId, unionId],
    )
    await bypassing(
      `INSERT INTO user_external_identity_evidence
         (id, evidence_witness, identity_id, live_identity_id, binding_revision, producer_id,
          assurance, subject_key, app_scope, org_id, connection_id, capability_revision_seen,
          application_revision, material_fingerprint, evidence_revision, witnessed_at, fresh_until,
          revocation_generation, slot_snapshot, created_by)
       VALUES ($1, 'wit-s1c', $2::text, $2::uuid, 1, 'test',
               'self_authenticated', $3, 's1c-scope', $4, $5::uuid, 1, '1', $6,
               1, now() - interval '1 minute', now() + interval '1 hour',
               0, $7::jsonb, 'test')`,
      [evidenceId, identityId, subjectKey, orgC, connC, fpEnc, JSON.stringify(slot)],
    )
    await bypassing(
      `INSERT INTO user_external_identity_login_grants
         (id, command_key, target_ordinal, command_id, evidence_id, evidence_witness, identity_id, live_identity_id,
          local_user_id, connection_id, binding_revision, binding_revision_text, application_revision,
          access_generation_text, org_id, subject_key, app_scope, material_fingerprint, capability_revision_seen,
          privilege_witness, assurance, grant_method, enabled, granted_by, revocation_generation, created_at)
       VALUES ($1, $2, 1, 'cmd-s1c', $3, 'wit-s1c', $4::text, $4::uuid,
               $5, $6::uuid, 1, '1', '1',
               '1', $7, $8, 's1c-scope', $9, '1',
               $10, 'self_authenticated', 'admin_explicit', true, 'test', 0, now())`,
      [grantId, cmdKey, evidenceId, identityId, people.strictDingTalkC, connC, orgC, subjectKey, fpEnc, witness],
    )

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const json = (payload: unknown) => new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
      if (url === 'https://api.dingtalk.com/v1.0/oauth2/userAccessToken') return json({ accessToken: 'tok' })
      if (url === 'https://api.dingtalk.com/v1.0/contact/users/me') return json({ openId, unionId })
      return new Response('{}', { status: 500 })
    }

    const age = { EXTERNAL_LOGIN_STRICT_SESSION_MAX_AGE_SECONDS: '3600' }
    const mint = {
      createToken: (u: unknown, opts: { sid: string; externalAuth: true }) => authService.createToken(u as never, opts),
      readExp: (t: string) => authService.readTokenPayload(t)?.exp ?? null,
    }
    const signInWeb = () => strictMod.signInStrictDingTalkWeb({
      code: 'web-code-s1c',
      selector: { connectionId: connC, corpId: corpC },
      transport: { fetchFn: mockFetch },
      ...mint,
      readIssuedAt: (t) => authService.readTokenPayload(t)?.iat ?? null,
      env: age,
      requireActiveOrg: true,
    })
    const signedIn = await signInWeb()
    expect(signedIn.status).toBe('issued')
    if (signedIn.status !== 'issued') return
    const token = signedIn.token
    expect((await authService.verifyToken(token, { multiOrgStrict: true }))?.tenantId).toBe(orgC)
    await setOrg(orgC, 'suspended')

    const verified = await authService.verifyToken(token, { multiOrgStrict: true })
    const me = await call(strict, 'GET', '/api/auth/me', token)
    const elStrict = await call(strict, 'GET', '/api/elearning-app/installation', token)
    const payload = authService.readTokenPayload(token)
    // As the route does: renewing and switching each run on one client, in one READ COMMITTED transaction.
    type Caller = { query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }
    async function inTransaction<T>(work: (caller: Caller) => Promise<T>): Promise<T> {
      const client = await db.connect()
      try {
        await client.query('BEGIN ISOLATION LEVEL READ COMMITTED')
        const value = await work({ query: (sql, params) => client.query(sql, params) })
        await client.query('COMMIT')
        return value
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined)
        throw error
      } finally {
        client.release()
      }
    }
    const refreshed = await inTransaction((caller) => strictMod.refreshStrictSession({ caller, payload, ...mint, env: age, requireActiveOrg: true }))
    const refusalCode = (error: unknown) => String((error as { code?: unknown }).code)
    const switched = await inTransaction((caller) =>
      strictMod.switchStrictSessionOrg({ caller, payload, orgId: orgC, ...mint, env: age, requireActiveOrg: true }))
      .then((result) => (result === null ? 'none' : 'switched'), refusalCode)
    const signInAgain = await signInWeb().then((result) => result.status, refusalCode)

    expect({
      verifiedTenantId: verified?.tenantId ?? null,
      meStatus: me.status,
      meTenantId: me.data.data?.user?.tenantId ?? null,
      elStrictStatus: elStrict.status,
      refreshed: refreshed !== null,
      switched,
      signInAgain,
    }).toEqual({
      verifiedTenantId: null,
      meStatus: 200,
      meTenantId: null,
      elStrictStatus: 403,
      refreshed: false,
      switched: 'SESSION_ORG_NOT_MEMBER',
      signInAgain: 'STRICT_LOGIN_REFUSED',
    })
  })

  it('S1-RED-4: GET /api/org-profiles/mine 与插件宿主 auth.verifyToken 不得保留或泄露已暂停组织', async () => {
    const halfToken = await signIn(people.halfSuspended)
    const profiles = await call(strict, 'GET', '/api/org-profiles/mine', halfToken)
    expect(profiles.status, JSON.stringify(profiles.data)).toBe(200)
    const returnedOrgs = (profiles.data.data?.items ?? []).map((item: { orgId: string }) => item.orgId)
    expect(returnedOrgs).toEqual([orgA])

    // 插件宿主 context.api.auth.verifyToken 路径：令牌须在组织暂停前签出，才带着组织声明
    const suspendedToken = await signInThenSuspend(people.memberC, orgC)
    type Host = { createCoreAPI(): { auth: { verifyToken(token: string): Promise<{ tenantId?: string } | null> } } }
    const hosted = await (strict as unknown as Host).createCoreAPI().auth.verifyToken(suspendedToken)
    expect(hosted).not.toBeNull()
    expect(hosted?.tenantId).toBeUndefined()
  })
})
