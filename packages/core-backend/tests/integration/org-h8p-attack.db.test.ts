/**
 * 独立攻击测试套件：平台管理员只管本公司的人（H8P，固定头 765238f54d，含 2f37702bc5）。
 * 只写测试，不改任何业务代码；全部在 GitHub Actions 临时 Postgres 14 库上运行。
 * 拦截所有外部 fetch，禁止向真实钉钉/微信/邮箱/外部 Webhook 发送任何请求。
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const mode = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return { ...mode, isMultiOrgStrict: mode.isMultiOrgEnabled }
})

const blockedHosts: string[] = []
const localFetch = globalThis.fetch
vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
  const address = input instanceof Request ? input.url : String(input)
  if (address.startsWith('http://127.0.0.1:')) return localFetch(input, init)
  blockedHosts.push(address)
  throw new Error(`unexpected outbound fetch blocked: ${address}`)
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

const PASSWORD = 'AtkH8pPassword!99'
const CODE = 'approvals:read'
const ROLE = 'stock-prep_puller'
const TEMPLATE = 'attendance-employee'

describe.skipIf(!url)('MO-H8P attack: platform admin narrowed to own organization on 765238f54d', () => {
  let fx: MultiOrgFixture
  let roleOurs = ''
  let roleTheirs = ''
  const roleUnknown = 'stock-prep_c_ffffffff'

  const q = async (sql: string, params?: unknown[]): Promise<any[]> => (await fx.db.query(sql, params)).rows
  const count = async (sql: string, params?: unknown[]): Promise<number> => Number((await q(sql, params))[0].n)

  const mask = (text: string, tokens: readonly string[]): string => {
    let out = text
    for (const token of tokens) if (token) out = out.replaceAll(token, '<id>')
    return out
  }

  const shape = (reply: Pick<Reply, 'status' | 'text'>, tokens: readonly string[]): [number, string] =>
    [reply.status, mask(reply.text, tokens)]

  const makePhone = () => `138${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`

  async function seedUser(params: {
    orgs: readonly string[]
    active?: boolean
    pending?: boolean
    admin?: boolean
    roleId?: string
    code?: string
    oldCode?: string
    withSession?: boolean
    linkOrg?: 'a' | 'b'
    dingtalkGrant?: boolean
    binned?: boolean
    purged?: boolean
  }) {
    const id = `atk_u_${randomUUID().slice(0, 10)}`
    const email = `${id}@atk.test`
    const username = id
    const mobile = makePhone()
    await q(
      `INSERT INTO users (id, username, email, name, mobile, password_hash, role, is_admin, is_active, activation_status)
       VALUES ($1, $2, $3, $4, $5, 'x', $6, $7, $8, $9)`,
      [
        id, username, email, `Name ${id}`, mobile,
        params.admin ? 'admin' : 'user',
        Boolean(params.admin),
        params.active ?? true,
        params.pending ? 'pending_activation' : 'activated',
      ],
    )
    for (const orgId of params.orgs) {
      await q('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [id, orgId])
    }
    if (params.admin) {
      await q("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin') ON CONFLICT DO NOTHING", [id])
    }
    if (params.roleId) {
      await q('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, params.roleId])
    }
    if (params.code) {
      await q('INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, params.code])
    }
    if (params.oldCode) {
      await q('UPDATE users SET permissions = jsonb_build_array($2::text) WHERE id = $1', [id, params.oldCode])
    }
    const sessionId = `sess-${id}`
    if (params.withSession) {
      await q(
        `INSERT INTO user_sessions (id, user_id, issued_at, expires_at, last_seen_at, ip_address, user_agent, created_at, updated_at)
         VALUES ($1, $2, now(), now() + interval '1 day', now(), '203.0.113.9', 'atk-browser', now(), now())`,
        [sessionId, id],
      )
    }
    if (params.linkOrg) {
      const [{ id: acctId }] = await q(
        `INSERT INTO directory_accounts
           (integration_id, provider, corp_id, external_user_id, open_id, union_id, external_key, name, is_active)
         SELECT id, 'dingtalk', corp_id, $2, $3, $4, $2, $2, true
           FROM directory_integrations WHERE id = $1
         RETURNING id`,
        [fx.objects[params.linkOrg].ids.integration, id, `open-${id}`, `union-${id}`],
      )
      await q(
        `INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status)
         VALUES ($1, $2, 'linked')`,
        [acctId, id],
      )
      if (params.dingtalkGrant) {
        await q(
          `INSERT INTO user_external_identity_login_grants (id, provider, user_id, corp_id, union_id, open_id, enabled)
           SELECT $1, 'dingtalk', $2, corp_id, $3, $4, true
             FROM directory_integrations WHERE id = $5`,
          [randomUUID(), id, `union-${id}`, `open-${id}`, fx.objects[params.linkOrg].ids.integration],
        ).catch(() => undefined)
      }
    }
    if (params.binned || params.purged) {
      await q(
        'UPDATE users SET active_before_delete = is_active, is_active = false, deleted_at = now(), deleted_by = $2 WHERE id = $1',
        [id, 'atk-seed'],
      )
    }
    if (params.purged) {
      await q('UPDATE users SET purged_at = now() WHERE id = $1', [id])
      await q(
        `INSERT INTO audit_logs (event_type, event_category, event_severity, resource_type, resource_id, action, action_details, user_email, org_attribution)
         VALUES ('UPDATE', 'USER', 'INFO', 'user', $1, 'before-atk', jsonb_build_object('email', $2::text), $2, 'platform')`,
        [id, email],
      )
    }
    return { id, email, username, mobile, sessionId }
  }

  async function snapshotOf(userId: string) {
    return (await q(
      `SELECT u.id, u.name, u.mobile, u.department, u.role, u.is_active, u.is_admin, u.password_hash,
              u.permissions::text AS permissions, u.activation_status, u.deleted_at, u.purged_at,
              (SELECT coalesce(jsonb_agg(role_id ORDER BY role_id), '[]'::jsonb) FROM user_roles WHERE user_id = u.id) AS roles,
              (SELECT coalesce(jsonb_agg(permission_code ORDER BY permission_code), '[]'::jsonb) FROM user_permissions WHERE user_id = u.id) AS perms,
              (SELECT coalesce(jsonb_agg(jsonb_build_array(namespace, enabled) ORDER BY namespace), '[]'::jsonb) FROM user_namespace_admissions WHERE user_id = u.id) AS admissions,
              (SELECT coalesce(jsonb_agg(revoked_at IS NOT NULL ORDER BY id), '[]'::jsonb) FROM user_sessions WHERE user_id = u.id) AS sessions,
              (SELECT revoked_after FROM user_session_revocations WHERE user_id = u.id) AS revoked_after,
              (SELECT coalesce(jsonb_agg(normalized_value ORDER BY normalized_value), '[]'::jsonb) FROM user_login_aliases WHERE user_id = u.id) AS aliases
         FROM users u WHERE u.id = $1`,
      [userId],
    ))[0]
  }

  beforeAll(async () => {
    vi.setConfig({ testTimeout: 180_000, hookTimeout: 600_000 })
    vi.stubEnv('STOCK_PREP_MEMBERS_PAGE_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', 'true')
    fx = await createMultiOrgFixture(url!, { authorizationOperations: true })

    await q(`INSERT INTO roles (id, name) VALUES ($1, $1) ON CONFLICT DO NOTHING`, [ROLE])
    await q(`INSERT INTO role_permissions (role_id, permission_code) VALUES ($1, 'stock-prep:read') ON CONFLICT DO NOTHING`, [ROLE])
    await q(`INSERT INTO permissions (code, name) VALUES ($1, $1) ON CONFLICT DO NOTHING`, [CODE])

    const makeRole = async (actor: 'aAdmin' | 'bAdmin') => {
      const res = await fx.call(actor, 'POST', '/api/integration/stock-preparation/members/custom-roles', {
        body: { name: `atk-role-${actor}-${randomUUID().slice(0, 6)}`, permissionCodes: ['stock-prep:read'] },
      })
      expect(res.status, res.text).toBe(201)
      return res.data.data.roleId as string
    }
    roleOurs = await makeRole('aAdmin')
    roleTheirs = await makeRole('bAdmin')
  }, 600_000)

  afterAll(async () => {
    vi.unstubAllEnvs()
    expect(blockedHosts, `blocked outbound hosts: ${JSON.stringify(blockedHosts)}`).toEqual([])
    await fx?.close()
  }, 120_000)

  it('H8P-ATK-1: POST /api/permissions/v2/business-check must not leak foreign users or permissions', async () => {
    const bNoPerm = await seedUser({ orgs: [fx.orgs.b] })
    const missingId = randomUUID()

    // 对照：H8P 已收窄的 POST /api/permissions/check 对别家和不存在 ID 均答 allowed: false。
    const legacyForeign = await fx.call('aAdmin', 'POST', '/api/permissions/check', {
      body: { userId: fx.users.bMember, permission: CODE },
    })
    const legacyMissing = await fx.call('aAdmin', 'POST', '/api/permissions/check', {
      body: { userId: missingId, permission: CODE },
    })
    expect(legacyForeign.status).toBe(200)
    expect(legacyForeign.data.allowed).toBe(false)
    expect(shape(legacyForeign, [fx.users.bMember])).toEqual(shape(legacyMissing, [missingId]))

    // 正例：本公司成员应答 allow。
    const ownCheck = await fx.call('aAdmin', 'POST', '/api/permissions/v2/business-check', {
      body: {
        subject: { kind: 'target', userId: fx.users.aMember },
        policyId: 'approval-templates.list',
        mode: 'single',
        permissions: ['approvals:read'],
      },
    })
    expect(ownCheck.status, ownCheck.text).toBe(200)
    expect(ownCheck.data?.result).toBe('allow')

    // 攻击：枚举 B 组织持权成员、无权成员与不存在 ID 的业务权限策略结果。
    const policies = [
      { policyId: 'approval-templates.list', mode: 'single', permissions: ['approvals:read'] },
      { policyId: 'attendance.decision-trace', mode: 'single', permissions: ['attendance:read'] },
      { policyId: 'approval-templates.directory.roles', mode: 'any', permissions: ['approval-templates:manage', 'approvals:admin-templates'] },
    ] as const
    const measurements: Array<Record<string, unknown>> = []
    for (const policy of policies) {
      const ask = (userId: string) => fx.call('aAdmin', 'POST', '/api/permissions/v2/business-check', {
        body: { subject: { kind: 'target', userId }, ...policy },
      })
      const [rWithPerm, rNoPerm, rMissing] = await Promise.all([
        ask(fx.users.bMember),
        ask(bNoPerm.id),
        ask(missingId),
      ])
      const norm = (r: Reply) => ({
        status: r.status,
        body: r.data ? { ...r.data, evaluatedAt: '<ts>' } : r.text,
      })
      measurements.push({
        policyId: policy.policyId,
        bMemberResult: rWithPerm.data?.result ?? rWithPerm.status,
        bNoPermResult: rNoPerm.data?.result ?? rNoPerm.status,
        missingResult: rMissing.data?.result ?? rMissing.status,
      })
      expect.soft(norm(rWithPerm), `business-check ${policy.policyId} bMember vs missing`).toEqual(norm(rMissing))
      expect.soft(norm(rNoPerm), `business-check ${policy.policyId} bNoPerm vs missing`).toEqual(norm(rMissing))
    }
    console.info('H8P_ATK1_BUSINESS_CHECK', JSON.stringify(measurements))
  })

  it('H8P-ATK-2: platform admin user routes must not leak foreign custom roles or namespaces', async () => {
    const measurements: Array<Record<string, unknown>> = []

    // 2a. POST /api/admin/users/batch/update (dryRun: true)
    const dryAsk = (roleId: string) => fx.call('aAdmin', 'POST', '/api/admin/users/batch/update', {
      body: { dryRun: true, items: [{ userId: fx.users.aMember, roleId }] },
    })
    const [dryOurs, dryTheirs, dryUnknown] = await Promise.all([dryAsk(roleOurs), dryAsk(roleTheirs), dryAsk(roleUnknown)])
    expect(dryOurs.status).toBe(200)
    expect(dryOurs.data?.data?.results?.[0]?.ok).toBe(true)
    measurements.push({
      surface: 'batch/update dryRun',
      theirs: { status: dryTheirs.status, item: dryTheirs.data?.data?.results?.[0] },
      unknown: { status: dryUnknown.status, item: dryUnknown.data?.data?.results?.[0] },
    })
    expect.soft(shape(dryTheirs, [roleTheirs]), 'batch/update dryRun foreign role vs unknown').toEqual(shape(dryUnknown, [roleUnknown]))

    // 2b. POST /api/admin/users/:userId/roles/assign (unknown/B user & A user with expectedUpdatedAt)
    const missingUser = randomUUID()
    const assignAsk = (userId: string, roleId: string, extra: object = {}) =>
      fx.call('aAdmin', 'POST', `/api/admin/users/${userId}/roles/assign`, { body: { roleId, ...extra } })
    const [asMissingTheirs, asMissingUnknown] = await Promise.all([
      assignAsk(missingUser, roleTheirs),
      assignAsk(missingUser, roleUnknown),
    ])
    const [asBTheirs, asBUnknown] = await Promise.all([
      assignAsk(fx.users.bMember, roleTheirs),
      assignAsk(fx.users.bMember, roleUnknown),
    ])
    const [asAOldVerTheirs, asAOldVerUnknown] = await Promise.all([
      assignAsk(fx.users.aMember, roleTheirs, { expectedUpdatedAt: 1 }),
      assignAsk(fx.users.aMember, roleUnknown, { expectedUpdatedAt: 1 }),
    ])
    measurements.push({
      surface: 'roles/assign missing user',
      theirs: { status: asMissingTheirs.status, code: asMissingTheirs.code },
      unknown: { status: asMissingUnknown.status, code: asMissingUnknown.code },
    })
    measurements.push({
      surface: 'roles/assign bMember',
      theirs: { status: asBTheirs.status, code: asBTheirs.code },
      unknown: { status: asBUnknown.status, code: asBUnknown.code },
    })
    measurements.push({
      surface: 'roles/assign aMember + expectedUpdatedAt=1',
      theirs: { status: asAOldVerTheirs.status, code: asAOldVerTheirs.code },
      unknown: { status: asAOldVerUnknown.status, code: asAOldVerUnknown.code },
    })
    expect.soft(shape(asMissingTheirs, [roleTheirs, missingUser]), 'roles/assign missing user: foreign role vs unknown').toEqual(shape(asMissingUnknown, [roleUnknown, missingUser]))
    expect.soft(shape(asBTheirs, [roleTheirs, fx.users.bMember]), 'roles/assign bMember: foreign role vs unknown').toEqual(shape(asBUnknown, [roleUnknown, fx.users.bMember]))
    expect.soft(shape(asAOldVerTheirs, [roleTheirs]), 'roles/assign aMember expectedUpdatedAt: foreign role vs unknown').toEqual(shape(asAOldVerUnknown, [roleUnknown]))
    expect(await count('SELECT count(*)::int AS n FROM user_roles WHERE role_id = $1', [roleTheirs])).toBe(0)

    // 2c. POST /api/admin/users (create with admissionNamespaces probing foreign custom role permissions)
    const birthAsk = (roleId: string, admissionNamespaces: string[]) => fx.call('aAdmin', 'POST', '/api/admin/users', {
      body: { email: `roleprobe-${randomUUID().slice(0, 8)}@atk.test`, name: 'RoleProbe', password: PASSWORD, roleId, admissionNamespaces },
    })
    const [birthTheirsAtt, birthTheirsSp, birthUnknownAtt] = await Promise.all([
      birthAsk(roleTheirs, ['attendance']),
      birthAsk(roleTheirs, ['stock-prep']),
      birthAsk(roleUnknown, ['attendance']),
    ])
    measurements.push({
      surface: 'POST /api/admin/users admissionNamespaces',
      theirsAttendance: { status: birthTheirsAtt.status, code: birthTheirsAtt.code },
      theirsStockPrep: { status: birthTheirsSp.status, code: birthTheirsSp.code },
      unknownAttendance: { status: birthUnknownAtt.status, code: birthUnknownAtt.code },
    })
    expect.soft(shape(birthTheirsAtt, [roleTheirs]), 'POST /api/admin/users foreign role + attendance ns vs unknown').toEqual(shape(birthUnknownAtt, [roleUnknown]))
    expect.soft(shape(birthTheirsSp, [roleTheirs]), 'POST /api/admin/users foreign role + stock-prep ns vs unknown').toEqual(shape(birthUnknownAtt, [roleUnknown]))

    // 正例：本公司自建角色可正常授给本公司成员。
    const ownAssign = await assignAsk(fx.users.aMember, roleOurs)
    expect(ownAssign.status, ownAssign.text).toBe(200)
    await fx.call('aAdmin', 'POST', `/api/admin/users/${fx.users.aMember}/roles/unassign`, { body: { roleId: roleOurs } })

    console.info('H8P_ATK2_FOREIGN_ROLE_ORACLES', JSON.stringify(measurements))
  })

  it('H8P-ATK-3a: all narrowed single/batch/recycle/permission routes treat B accounts identically to missing ids', async () => {
    const bActive = await seedUser({ orgs: [fx.orgs.b], withSession: true, roleId: ROLE, code: CODE, oldCode: CODE, linkOrg: 'b', dingtalkGrant: true })
    const bInactive = await seedUser({ orgs: [fx.orgs.b], active: false, withSession: true })
    const bPending = await seedUser({ orgs: [], pending: true, linkOrg: 'b' })
    const bBinned = await seedUser({ orgs: [fx.orgs.b], binned: true })
    const bPurged = await seedUser({ orgs: [fx.orgs.b], purged: true })
    const bHomeDual = await seedUser({ orgs: [fx.orgs.b, fx.orgs.a], withSession: true, roleId: ROLE, code: CODE })
    const bAdminPeer = await seedUser({ orgs: [fx.orgs.b], admin: true, withSession: true })

    // 确认 bHomeDual 的 home 确实是 B，只是在 A 有残余席位。
    expect((await q('SELECT org_id FROM user_home_org WHERE user_id = $1', [bHomeDual.id]))[0]?.org_id).toBe(fx.orgs.b)

    const asks: Array<{ name: string; target: { id: string; sessionId?: string; email?: string }; req: (id: string, sid: string) => Promise<Reply>; checkZero?: boolean }> = [
      { name: 'profile', target: bActive, req: id => fx.call('aAdmin', 'PATCH', `/api/admin/users/${id}/profile`, { body: { name: 'Pwned', mobile: makePhone() } }) },
      { name: 'status off', target: bActive, req: id => fx.call('aAdmin', 'PATCH', `/api/admin/users/${id}/status`, { body: { isActive: false } }) },
      { name: 'status on', target: bInactive, req: id => fx.call('aAdmin', 'PATCH', `/api/admin/users/${id}/status`, { body: { isActive: true } }) },
      { name: 'reset-password', target: bActive, req: id => fx.call('aAdmin', 'POST', `/api/admin/users/${id}/reset-password`, { body: { password: PASSWORD } }) },
      { name: 'sessions list', target: bActive, req: id => fx.call('aAdmin', 'GET', `/api/admin/users/${id}/sessions`) },
      { name: 'revoke-sessions', target: bActive, req: id => fx.call('aAdmin', 'POST', `/api/admin/users/${id}/revoke-sessions`, { body: {} }) },
      { name: 'single session revoke', target: bActive, req: (id, sid) => fx.call('aAdmin', 'POST', `/api/admin/users/${id}/sessions/${sid}/revoke`, { body: {} }) },
      { name: 'roles/assign', target: bActive, req: id => fx.call('aAdmin', 'POST', `/api/admin/users/${id}/roles/assign`, { body: { roleId: ROLE } }) },
      { name: 'roles/unassign', target: bActive, req: id => fx.call('aAdmin', 'POST', `/api/admin/users/${id}/roles/unassign`, { body: { roleId: ROLE } }) },
      { name: 'roles/unassign admin peer', target: bAdminPeer, req: id => fx.call('aAdmin', 'POST', `/api/admin/users/${id}/roles/unassign`, { body: { roleId: 'admin' } }) },
      { name: 'namespace admission', target: bActive, req: id => fx.call('aAdmin', 'PATCH', `/api/admin/users/${id}/namespaces/stock-prep/admission`, { body: { enabled: true } }) },
      { name: 'namespace admission bulk', target: bActive, req: id => fx.call('aAdmin', 'POST', '/api/admin/users/namespaces/stock-prep/admission/bulk', { body: { userIds: [id], enabled: true } }) },
      { name: 'permissions/grant', target: bActive, req: id => fx.call('aAdmin', 'POST', '/api/permissions/grant', { body: { userId: id, permission: CODE } }) },
      { name: 'permissions/revoke', target: bActive, req: id => fx.call('aAdmin', 'POST', '/api/permissions/revoke', { body: { userId: id, permission: CODE } }) },
      { name: 'permissions/legacy/revoke', target: bActive, req: id => fx.call('aAdmin', 'POST', '/api/permissions/legacy/revoke', { body: { userId: id, permission: CODE } }) },
      { name: 'permission-templates/apply', target: bActive, req: id => fx.call('aAdmin', 'POST', '/api/admin/permission-templates/apply', { body: { userId: id, templateId: TEMPLATE } }) },
      { name: 'permissions/user/:id', target: bActive, req: id => fx.call('aAdmin', 'GET', `/api/permissions/user/${id}`) },
      { name: 'permissions/check', target: bActive, req: id => fx.call('aAdmin', 'POST', '/api/permissions/check', { body: { userId: id, permission: CODE } }) },
      { name: 'activate pending B', target: bPending, req: id => fx.call('aAdmin', 'POST', `/api/admin/users/${id}/activate`, { body: { mode: 'admin_no_password', enableDingTalkGrant: false } }) },
      { name: 'activate/bulk pending B', target: bPending, req: id => fx.call('aAdmin', 'POST', '/api/admin/users/activate/bulk', { body: { items: [{ userId: id, mode: 'admin_no_password', enableDingTalkGrant: false }] } }) },
      { name: 'dingtalk-grant', target: bActive, req: id => fx.call('aAdmin', 'PATCH', `/api/admin/users/${id}/dingtalk-grant`, { body: { enabled: false } }) },
      { name: 'dingtalk-grants/bulk', target: bActive, req: id => fx.call('aAdmin', 'POST', '/api/admin/users/dingtalk-grants/bulk', { body: { userIds: [id], enabled: false } }) },
      { name: 'batch/update by id', target: bHomeDual, req: id => fx.call('aAdmin', 'POST', '/api/admin/users/batch/update', { body: { items: [{ userId: id, name: 'Pwned' }] } }) },
      { name: 'batch/disable', target: bHomeDual, req: id => fx.call('aAdmin', 'POST', '/api/admin/users/batch/disable', { body: { userIds: [id], isActive: false } }) },
      { name: 'batch/delete disable', target: bHomeDual, req: id => fx.call('aAdmin', 'POST', '/api/admin/users/batch/delete', { body: { userIds: [id], mode: 'disable', confirmText: '停用' } }) },
      { name: 'batch/delete hard', target: bHomeDual, req: id => fx.call('aAdmin', 'POST', '/api/admin/users/batch/delete', { body: { userIds: [id], mode: 'hard', confirmText: '移入回收站' } }) },
      { name: 'recycle/restore', target: bBinned, req: id => fx.call('aAdmin', 'POST', '/api/admin/users/recycle/restore', { body: { userIds: [id] } }) },
      { name: 'recycle/purge', target: bBinned, req: id => fx.call('aAdmin', 'POST', '/api/admin/users/recycle/purge', { body: { userIds: [id], confirmText: '立即清除' } }) },
      { name: 'recycle/rescrub', target: bPurged, req: id => fx.call('aAdmin', 'POST', '/api/admin/users/recycle/rescrub', { body: { userIds: [id], confirmText: '重新清理' } }) },
    ]

    for (const item of asks) {
      const before = await snapshotOf(item.target.id)
      const missingId = randomUUID()
      const missingSid = `sess-${missingId}`
      const foreign = await item.req(item.target.id, item.target.sessionId ?? missingSid)
      const missing = await item.req(missingId, missingSid)
      expect.soft(shape(foreign, [item.target.id, item.target.sessionId ?? '']), item.name).toEqual(shape(missing, [missingId, missingSid]))
      expect.soft(await snapshotOf(item.target.id), `${item.name} DB unchanged`).toEqual(before)
    }

    // batch/update 按 email 匹配别家员工
    const missingEmail = `nobody-${randomUUID().slice(0, 8)}@atk.test`
    const updByEmailF = await fx.call('aAdmin', 'POST', '/api/admin/users/batch/update', { body: { items: [{ email: bActive.email, name: 'Pwned' }] } })
    const updByEmailM = await fx.call('aAdmin', 'POST', '/api/admin/users/batch/update', { body: { items: [{ email: missingEmail, name: 'Pwned' }] } })
    expect(shape(updByEmailF, [bActive.email])).toEqual(shape(updByEmailM, [missingEmail]))

    // 普通员工（非平台管理员）不管点名谁都得 403
    for (const targetId of [bActive.id, randomUUID()]) {
      const deny = await fx.call('aMember', 'PATCH', `/api/admin/users/${targetId}/status`, { body: { isActive: false } })
      expect(deny.status).toBe(403)
    }

    // rescrub 审计回执不得写入别家 userId
    expect(await count(`SELECT count(*)::int AS n FROM audit_logs WHERE resource_id = $1 AND action <> 'before-atk'`, [bPurged.id])).toBe(0)
  })

  it('H8P-ATK-3b: 2f37702bc5 fixes batch/create recycle oracle and session-revocations actor leak', async () => {
    const aBinned = await seedUser({ orgs: [fx.orgs.a], binned: true })
    const bBinned = await seedUser({ orgs: [fx.orgs.b], binned: true })
    const bActive = await seedUser({ orgs: [fx.orgs.b] })
    const bDualBinned = await seedUser({ orgs: [fx.orgs.b, fx.orgs.a], binned: true })

    // 1) batch/create 撞号：只有本公司回收站报 USER_IN_RECYCLE_BIN；别家（含双成员但归属 B）回收站与在职同报 EMAIL_ALREADY_EXISTS。
    const createRes = await fx.call('aAdmin', 'POST', '/api/admin/users/batch/create', {
      body: {
        items: [
          { email: aBinned.email.toUpperCase(), name: 'One' },
          { email: bBinned.email.toUpperCase(), name: 'Two' },
          { email: bActive.email.toUpperCase(), name: 'Three' },
          { email: bDualBinned.email.toUpperCase(), name: 'Four' },
        ],
      },
    })
    expect(createRes.status, createRes.text).toBe(200)
    const results = createRes.data?.data?.results as Array<{ code: string | null }>
    expect(results.map(r => r.code)).toEqual([
      'USER_IN_RECYCLE_BIN',
      'EMAIL_ALREADY_EXISTS',
      'EMAIL_ALREADY_EXISTS',
      'EMAIL_ALREADY_EXISTS',
    ])

    // 2) GET /api/admin/session-revocations：不列别家目标；自家目标若由别家操作人撤销，不返回操作人 id/email/name 且搜不到。
    const aTarget = await seedUser({ orgs: [fx.orgs.a] })
    const bTarget = await seedUser({ orgs: [fx.orgs.b] })
    await q(
      `INSERT INTO user_session_revocations (user_id, revoked_after, updated_by, reason, updated_at)
       VALUES ($1, now(), $2, 'atk-by-b', now()), ($3, now(), $2, 'atk-target-b', now())
       ON CONFLICT (user_id) DO UPDATE SET updated_by = excluded.updated_by, reason = excluded.reason`,
      [aTarget.id, fx.users.bAdmin, bTarget.id],
    )
    const listed = await fx.call('aAdmin', 'GET', `/api/admin/session-revocations?q=${encodeURIComponent(aTarget.id)}`)
    expect(listed.status, listed.text).toBe(200)
    expect(listed.data?.data?.items).toHaveLength(1)
    expect(listed.data.data.items[0]).toMatchObject({
      user_id: aTarget.id,
      updated_by: null,
      updated_by_email: null,
      updated_by_name: null,
    })
    const searchBTarget = await fx.call('aAdmin', 'GET', `/api/admin/session-revocations?q=${encodeURIComponent(bTarget.id)}`)
    expect(searchBTarget.data?.data?.total).toBe(0)
    const searchBAdmin = await fx.call('aAdmin', 'GET', `/api/admin/session-revocations?q=${encodeURIComponent(fx.users.bAdmin)}`)
    expect(searchBAdmin.data?.data?.total).toBe(0)
  })

  it('H8P-ATK-3c: authorization-operations lock handling, home-move receipt hiding, birth defaults, noOrg, header spoof, and readiness', async () => {
    const bLocked = await seedUser({ orgs: [fx.orgs.b] })
    const aMovedLater = await seedUser({ orgs: [fx.orgs.a] })
    const missingId = randomUUID()
    const opReq = (targetUserId: string) => ({
      targetUserId, admissionChanges: [], action: { kind: 'role.assign', roleId: ROLE },
    })

    // 另一连接持 B 账号 FOR UPDATE 锁时，preview 与 commit 仍与不存在 ID 同答 422 PRINCIPAL_NOT_IN_ORG。
    const holder = await fx.db.connect()
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [bLocked.id])
      const prevF = await fx.call('aAdmin', 'POST', '/api/admin/authorization-operations/preview', { body: opReq(bLocked.id) })
      const prevM = await fx.call('aAdmin', 'POST', '/api/admin/authorization-operations/preview', { body: opReq(missingId) })
      expect(prevF.status).toBe(422)
      expect(shape(prevF, [bLocked.id])).toEqual(shape(prevM, [missingId]))

      const commF = await fx.call('aAdmin', 'POST', '/api/admin/authorization-operations', {
        body: { ...opReq(bLocked.id), expectedVersion: '0'.repeat(64), clientOperationId: randomUUID() },
      })
      const commM = await fx.call('aAdmin', 'POST', '/api/admin/authorization-operations', {
        body: { ...opReq(missingId), expectedVersion: '0'.repeat(64), clientOperationId: randomUUID() },
      })
      expect(commF.status).toBe(422)
      expect(shape(commF, [bLocked.id])).toEqual(shape(commM, [missingId]))
      await holder.query('ROLLBACK')
    } finally {
      holder.release()
    }

    // 对自家员工做一次授权操作后把其归属迁去 B，原操作人再读回执必须得 unknown_or_pending。
    const opId = randomUUID()
    const previewA = await fx.call('aAdmin', 'POST', '/api/admin/authorization-operations/preview', { body: opReq(aMovedLater.id) })
    expect(previewA.status, previewA.text).toBe(200)
    const commitA = await fx.call('aAdmin', 'POST', '/api/admin/authorization-operations', {
      body: { ...opReq(aMovedLater.id), expectedVersion: previewA.data.expectedVersion, clientOperationId: opId },
    })
    expect(commitA.status, commitA.text).toBe(200)
    expect(commitA.data?.status).toBe('committed')

    const moveRes = await fx.call('aAdmin', 'POST', `/api/admin/users/${aMovedLater.id}/home-org`, { body: { orgId: fx.orgs.b } })
    expect(moveRes.status, moveRes.text).toBe(200)
    const receiptAfterMove = await fx.call('aAdmin', 'GET', `/api/admin/authorization-operations/${opId}`)
    expect(receiptAfterMove.status).toBe(200)
    expect(receiptAfterMove.data).toEqual({ status: 'unknown_or_pending', clientOperationId: opId })

    // 建账号默认归属本公司，忽略非 attendanceOrgId 字段（orgId/tenantId）；伪造 x-org-id 请求头被会话门 403 拒。
    const bornEmail = `born-default-${randomUUID().slice(0, 8)}@atk.test`
    const bornRes = await fx.call('aAdmin', 'POST', `/api/admin/users?orgId=${fx.orgs.b}&tenantId=${fx.orgs.b}`, {
      body: { email: bornEmail, name: 'BornDefault', password: PASSWORD, roleId: ROLE, attendanceOrgId: '  ', orgId: fx.orgs.b, tenantId: fx.orgs.b },
    })
    expect(bornRes.status, bornRes.text).toBe(200)
    const bornId = (await q('SELECT id FROM users WHERE email = $1', [bornEmail]))[0].id as string
    expect((await q('SELECT org_id FROM user_home_org WHERE user_id = $1', [bornId]))[0]?.org_id).toBe(fx.orgs.a)

    const spoof = await fx.call('aAdmin', 'POST', '/api/admin/users', {
      headers: { 'x-org-id': fx.orgs.b },
      body: { email: `spoof-${randomUUID().slice(0, 8)}@atk.test`, name: 'Spoof', password: PASSWORD, roleId: ROLE },
    })
    expect([spoof.status, spoof.code]).toEqual([403, 'SESSION_ORG_NOT_MEMBER'])

    // 无组织管理员会话调收窄/建人入口一律 403 SESSION_ORG_REQUIRED。
    await q("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin') ON CONFLICT DO NOTHING", [fx.users.noOrg])
    try {
      const noOrgCreate = await fx.call('noOrg', 'POST', '/api/admin/users', {
        body: { email: `noorg-${randomUUID().slice(0, 8)}@atk.test`, name: 'NoOrg', password: PASSWORD, roleId: ROLE },
      })
      const noOrgStatus = await fx.call('noOrg', 'PATCH', `/api/admin/users/${fx.users.aMember}/status`, { body: { isActive: false } })
      expect([noOrgCreate.status, noOrgCreate.code]).toEqual([403, 'SESSION_ORG_REQUIRED'])
      expect([noOrgStatus.status, noOrgStatus.code]).toEqual([403, 'SESSION_ORG_REQUIRED'])
    } finally {
      await q("DELETE FROM user_roles WHERE user_id = $1 AND role_id = 'admin'", [fx.users.noOrg])
    }

    // 就绪报告正确计数「无归属又带权限的账号」。
    const readCount = async () => {
      const r = await fx.call('aAdmin', 'GET', '/api/admin/directory/sources/readiness')
      expect(r.status, r.text).toBe(200)
      return r.data?.data?.home?.usersWithRightsWithoutHome as number
    }
    const beforeHomeless = await readCount()
    const homeless = await seedUser({ orgs: [], roleId: ROLE })
    expect(await readCount()).toBe(beforeHomeless + 1)
    expect((await fx.call('aAdmin', 'POST', `/api/admin/users/${homeless.id}/home-org`, { body: { orgId: fx.orgs.a } })).status).toBe(200)
    expect(await readCount()).toBe(beforeHomeless)

    // 已知范围记录（不判新红）：明确填别家 attendanceOrgId 仍可建账号（H8q 在改）；邮箱已存在仍答 409。
    const explicitEmail = `known-h8q-${randomUUID().slice(0, 8)}@atk.test`
    const explicitRes = await fx.call('aAdmin', 'POST', '/api/admin/users', {
      body: { email: explicitEmail, name: 'KnownH8q', password: PASSWORD, roleId: ROLE, attendanceOrgId: fx.orgs.b },
    })
    const bMemberEmail = (await q('SELECT email FROM users WHERE id = $1', [fx.users.bMember]))[0].email as string
    const dupEmailRes = await fx.call('aAdmin', 'POST', '/api/admin/users', {
      body: { email: bMemberEmail, name: 'KnownDup', password: PASSWORD, roleId: ROLE },
    })
    console.info('H8P_KNOWN_SCOPE', JSON.stringify({
      explicitAttendanceOrgB: { status: explicitRes.status, code: explicitRes.code ?? null },
      duplicateEmailOfB: { status: dupEmailRes.status, code: dupEmailRes.code ?? null },
    }))
  })
})
