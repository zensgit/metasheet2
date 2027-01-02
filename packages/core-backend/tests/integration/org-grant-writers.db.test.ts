import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'

const mode = vi.hoisted(() => ({ strict: true }))
vi.mock('../../src/org/multi-org-mode', async (original) => ({
  ...await original<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
  isRequestStrict: () => mode.strict,
}))
// Every dropped permission cache entry, in order: a refused write drops none.
const dropped = vi.hoisted(() => [] as string[])
vi.mock('../../src/rbac/service', async (original) => {
  const actual = await original<typeof import('../../src/rbac/service')>()
  return { ...actual, invalidateUserPerms: (userId: string) => { dropped.push(userId); actual.invalidateUserPerms(userId) } }
})
vi.mock('../../src/integrations/dingtalk/client', async (original) => {
  const actual = await original<typeof import('../../src/integrations/dingtalk/client')>()
  const { fakeDingTalkClient } = await import('../org-isolation/entry-points/fake-dingtalk')
  return { ...actual, ...fakeDingTalkClient(() => new actual.DingTalkBusinessError('Not an issued code', null)) }
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

/** The person is named in the path, or in the body. */
const NOT_FOUND = { status: 404, code: 'NOT_FOUND' }
const NOT_HERE = { status: 422, code: 'PRINCIPAL_NOT_IN_ORG' }
const PULLER = 'stock-prep_puller'
const PASSWORD = 'Zz9!grantSecret'

async function compatibility<T>(work: () => Promise<T>): Promise<T> {
  const { strict } = mode
  mode.strict = false
  try {
    return await work()
  } finally {
    mode.strict = strict
  }
}

describe.skipIf(!url)('rights are given inside the acting organization', () => {
  let fx: MultiOrgFixture
  const suffix = randomUUID().slice(0, 8)
  /**
   * `local` has its home in `a`, `foreign` in `b`, `homeless` nowhere; `guest` has it in `b` and is an active member of
   * `a` as well; `unknown` is nobody.
   */
  const people = {
    local: `grant_local_${suffix}`, foreign: `grant_foreign_${suffix}`, guest: `grant_guest_${suffix}`,
    homeless: `grant_homeless_${suffix}`, unknown: `grant_unknown_${suffix}`,
  }
  const OUTSIDE = [people.foreign, people.guest, people.homeless, people.unknown]
  const [department, second, group, template] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]

  const q = async (sql: string, params?: unknown[]): Promise<any[]> => (await fx.db.query(sql, params)).rows

  /** Every stored right of a person, the version of their rights and the audit rows that name them. */
  const stored = async (userId: string): Promise<Record<string, unknown>> => (await q(`SELECT
    (SELECT jsonb_agg(role_id ORDER BY role_id) FROM user_roles WHERE user_id = $1) AS roles,
    (SELECT jsonb_agg(permission_code ORDER BY permission_code) FROM user_permissions WHERE user_id = $1) AS direct,
    (SELECT permissions FROM users WHERE id = $1) AS old,
    (SELECT jsonb_agg(jsonb_build_array(namespace, enabled) ORDER BY namespace) FROM user_namespace_admissions WHERE user_id = $1) AS admissions,
    (SELECT jsonb_agg(jsonb_build_array(namespace, directory_department_id)) FROM delegated_role_admin_scopes WHERE admin_user_id = $1) AS departments,
    (SELECT jsonb_agg(jsonb_build_array(namespace, group_id)) FROM delegated_role_admin_member_groups WHERE admin_user_id = $1) AS groups,
    (SELECT jsonb_agg(jsonb_build_array(namespace, enabled)) FROM delegated_role_admin_activation WHERE admin_user_id = $1) AS activations,
    (SELECT jsonb_agg(group_id) FROM platform_member_group_members WHERE user_id = $1) AS member_of,
    (SELECT version FROM subject_authorization_versions WHERE subject_id = $1) AS version,
    (SELECT count(*)::int FROM audit_logs WHERE resource_id LIKE '%' || $1 || '%' OR action_details::text LIKE '%' || $1 || '%') AS audits`,
  [userId]))[0]

  const reset = async (userId: string): Promise<void> => {
    for (const statement of [
      'DELETE FROM user_roles WHERE user_id = $1', 'DELETE FROM user_permissions WHERE user_id = $1',
      'DELETE FROM user_namespace_admissions WHERE user_id = $1', 'DELETE FROM delegated_role_admin_scopes WHERE admin_user_id = $1',
      'DELETE FROM delegated_role_admin_activation WHERE admin_user_id = $1', 'DELETE FROM delegated_role_admin_member_groups WHERE admin_user_id = $1',
      'DELETE FROM platform_member_group_members WHERE user_id = $1', `UPDATE users SET permissions = '[]'::jsonb WHERE id = $1`,
    ]) await q(statement, [userId])
  }
  const holds = (userId: string, roleId: string) => q('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [userId, roleId])
  const admitted = (userId: string) => q(`INSERT INTO user_namespace_admissions (user_id, namespace, enabled) VALUES ($1, 'stock-prep', true)`, [userId])
  /** Two, because the last one of a delegation in force cannot be taken. */
  const scoped = (userId: string) => q(`INSERT INTO delegated_role_admin_scopes (admin_user_id, namespace, directory_department_id)
    VALUES ($1, 'stock-prep', $2), ($1, 'stock-prep', $3)`, [userId, department, second])
  const delegated = async (userId: string) => { await holds(userId, 'stock-prep_admin'); await scoped(userId) }

  /** Returns once the request waits for a lock another session holds, or has its answer without. */
  const untilItWaits = async (request: Promise<unknown>): Promise<void> => {
    let answered = false
    void request.then(() => { answered = true })
    for (let i = 0; i < 500; i++) {
      if (answered || (await q("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).length > 0) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error('the request waits for no lock')
  }

  interface Writer {
    name: string
    actor: ActorKey
    /** What the person holds before the write. */
    before?: (userId: string) => Promise<unknown>
    send: (actor: ActorKey, userId: string) => Promise<Reply>
    /** This write leaves the permission cache as it is, for everybody. */
    keepsCache?: true
    /** The body names the person, not the path. */
    inBody?: true
  }
  const refusalOf = (writer: Writer) => writer.inBody ? NOT_HERE : NOT_FOUND
  const delegation = (actor: ActorKey, method: string, userId: string, path: string, body: Record<string, unknown>) =>
    fx.call(actor, method, `/api/admin/role-delegation/users/${userId}/${path}`, { body })
  const operation = async (actor: ActorKey, userId: string, change: Record<string, unknown>): Promise<Reply> => {
    const request = { targetUserId: userId, admissionChanges: [], ...change }
    const root = '/api/admin/authorization-operations'
    const preview = await fx.call(actor, 'POST', `${root}/preview`, { body: request })
    const expectedVersion = preview.data?.expectedVersion ?? `opaque-v1:${'0'.repeat(64)}`
    const reply = await fx.call(actor, 'POST', root, { body: { ...request, expectedVersion, clientOperationId: randomUUID() } })
    // Both answers in one: the preview says no more than the operation itself.
    return preview.status === reply.status ? reply : { ...reply, status: preview.status, code: `preview ${preview.code}` }
  }

  const personal = (actor: ActorKey): Writer[] => [
    { name: 'role delegation: give a role', actor, send: (by, user) => delegation(by, 'POST', user, 'roles/assign', { roleId: PULLER }) },
    { name: 'role delegation: take a role', actor, before: user => holds(user, PULLER),
      send: (by, user) => delegation(by, 'POST', user, 'roles/unassign', { roleId: PULLER }) },
    { name: 'role delegation: open a namespace', actor,
      send: (by, user) => delegation(by, 'PATCH', user, 'namespaces/stock-prep/admission', { enabled: true }) },
    { name: 'role delegation: close a namespace', actor, before: admitted,
      send: (by, user) => delegation(by, 'PATCH', user, 'namespaces/stock-prep/admission', { enabled: false }) },
  ]
  const attendance = (path: string, userIds: string[], single: boolean): Promise<Reply> => fx.call('aAdmin', 'POST',
    `/api/attendance-admin/users/${single ? userIds[0] : 'batch'}/roles/${path}`,
    { body: { scope: 'global', roleId: 'attendance_approver', ...(single ? {} : { userIds }) } })

  const checked: Writer[] = [
    { name: 'authorization operation: give a role', inBody: true, actor: 'delegate',
      send: (by, user) => operation(by, user, { action: { kind: 'role.assign', roleId: PULLER } }) },
    { name: 'authorization operation: take a role', inBody: true, actor: 'delegate', before: user => holds(user, PULLER),
      send: (by, user) => operation(by, user, { action: { kind: 'role.revoke', roleId: PULLER } }) },
    { name: 'authorization operation: open a namespace', inBody: true, actor: 'delegate',
      send: (by, user) => operation(by, user, { action: { kind: 'admission.set' }, admissionChanges: [{ namespace: 'stock-prep', enabled: true }] }) },
    { name: 'attendance administration: give a role', actor: 'aAdmin', keepsCache: true, send: (_by, user) => attendance('assign', [user], true) },
    { name: 'attendance administration: take a role', actor: 'aAdmin', keepsCache: true, before: user => holds(user, 'attendance_approver'),
      send: (_by, user) => attendance('unassign', [user], true) },
    { name: 'attendance administration: give a role to several', inBody: true, actor: 'aAdmin', keepsCache: true,
      send: (_by, user) => attendance('assign', [user], false) },
    { name: 'attendance administration: take a role from several', inBody: true, actor: 'aAdmin', keepsCache: true,
      before: user => holds(user, 'attendance_approver'),
      send: (_by, user) => attendance('unassign', [user], false) },
  ]

  /**
   * The pages of role delegation show the people of the organization. Everybody else is answered there like somebody who
   * does not exist, also to a platform administrator: the surface acts for the organization of the session, whoever asks.
   */
  const listed: Writer[] = [
    ...personal('delegate'),
    ...personal('aAdmin'),
    { name: 'role delegation: give a department scope', actor: 'aAdmin', keepsCache: true, before: user => holds(user, 'stock-prep_admin'),
      send: (by, user) => delegation(by, 'POST', user, 'scopes/assign', { namespace: 'stock-prep', directoryDepartmentId: department }) },
    { name: 'role delegation: take a department scope', actor: 'aAdmin', keepsCache: true, before: delegated,
      send: (by, user) => delegation(by, 'POST', user, 'scopes/unassign', { namespace: 'stock-prep', directoryDepartmentId: department }) },
    { name: 'role delegation: switch a delegation off', actor: 'aAdmin', keepsCache: true, before: delegated,
      send: async (by, user) => {
        const { readDelegationActivations } = await import('../../src/admin/delegated-scope-activation')
        const [current] = await readDelegationActivations((sql, params) => fx.db.query(sql, params), fx.users[by], user, ['stock-prep'], mode.strict ? fx.orgs.a : undefined)
        return delegation(by, 'POST', user, 'scopes/activation', { namespace: 'stock-prep', enabled: false, expectedVersion: current!.version })
      } },
  ]

  /** The same, and the membership is asked for once more under the locks. */
  const grouped: Writer[] = [
    { name: 'role delegation: give a member group as a scope', actor: 'aAdmin', before: user => holds(user, 'stock-prep_admin'),
      send: (by, user) => delegation(by, 'POST', user, 'scope-groups/assign', { namespace: 'stock-prep', groupId: group }) },
    { name: 'role delegation: apply a scope template', actor: 'aAdmin', before: user => holds(user, 'stock-prep_admin'),
      send: (by, user) => delegation(by, 'POST', user, 'scope-templates/apply', { namespace: 'stock-prep', templateId: template }) },
    { name: 'role delegation: put into a member group', actor: 'aAdmin',
      send: (by, user) => delegation(by, 'POST', user, 'member-groups/assign', { groupId: group }) },
  ]

  interface Taken extends Writer {
    before: (userId: string, groupId?: string) => Promise<unknown>
    send: (actor: ActorKey, userId: string, groupId?: string) => Promise<Reply>
  }
  /** To take one of these it is enough that the group is the organization's and the person belongs to it, by any membership. */
  const taken: Taken[] = [
    { name: 'role delegation: take somebody out of a member group', actor: 'aAdmin',
      before: async (user, groupId = group) => {
        await holds(user, PULLER)
        await q('INSERT INTO platform_member_group_members (group_id, user_id) VALUES ($1, $2)', [groupId, user])
      },
      send: (by, user, groupId = group) => delegation(by, 'POST', user, 'member-groups/unassign', { groupId }) },
    { name: 'role delegation: take a member group from a delegated administrator', actor: 'aAdmin',
      before: async (user, groupId = group) => {
        await delegated(user)
        await q("INSERT INTO delegated_role_admin_member_groups (admin_user_id, namespace, group_id) VALUES ($1, 'stock-prep', $2)", [user, groupId])
      },
      send: (by, user, groupId = group) => delegation(by, 'POST', user, 'scope-groups/unassign', { namespace: 'stock-prep', groupId }) },
  ]

  const admin = (method: string, path: string, body?: Record<string, unknown>) => fx.call('aAdmin', method, path, { body })
  const holdsOld = (user: string) => q(`UPDATE users SET permissions = '["approvals:read"]'::jsonb WHERE id = $1`, [user])
  /** What only a platform administrator decides in an authorization operation, and what a delegate decides as well. */
  const decided: Writer[] = [
    { name: 'authorization operation: give a role', inBody: true, actor: 'aAdmin',
      send: (by, user) => operation(by, user, { action: { kind: 'role.assign', roleId: PULLER } }) },
    { name: 'authorization operation: take a role', inBody: true, actor: 'aAdmin', before: user => holds(user, PULLER),
      send: (by, user) => operation(by, user, { action: { kind: 'role.revoke', roleId: PULLER } }) },
    { name: 'authorization operation: open a namespace', inBody: true, actor: 'aAdmin',
      send: (by, user) => operation(by, user, { action: { kind: 'admission.set' }, admissionChanges: [{ namespace: 'stock-prep', enabled: true }] }) },
    { name: 'authorization operation: give a code', inBody: true, actor: 'aAdmin',
      send: (by, user) => operation(by, user, { action: { kind: 'direct.grant', code: 'approvals:read' }, reason: 'test' }) },
    { name: 'authorization operation: take a code', inBody: true, actor: 'aAdmin',
      before: user => q(`INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'approvals:read')`, [user]),
      send: (by, user) => operation(by, user, { action: { kind: 'direct.revoke', code: 'approvals:read' } }) },
    { name: 'authorization operation: take a code of old', inBody: true, actor: 'aAdmin', before: holdsOld,
      send: (by, user) => operation(by, user, { action: { kind: 'legacy.revoke', code: 'approvals:read' } }) },
    { name: 'authorization operation: apply a template', inBody: true, actor: 'aAdmin',
      send: (by, user) => operation(by, user, { action: { kind: 'template.apply', templateId: 'attendance-employee' }, reason: 'test' }) },
  ]
  const platform: Writer[] = [
    { name: 'accounts: change several', actor: 'aAdmin',
      send: (_by, user) => admin('POST', '/api/admin/users/batch/update', { items: [{ userId: user, roleId: PULLER }] }) },
    { name: 'accounts: give a role', actor: 'aAdmin', send: (_by, user) => admin('POST', `/api/admin/users/${user}/roles/assign`, { roleId: PULLER }) },
    { name: 'accounts: take a role', actor: 'aAdmin', before: user => holds(user, PULLER),
      send: (_by, user) => admin('POST', `/api/admin/users/${user}/roles/unassign`, { roleId: PULLER }) },
    { name: 'accounts: open a namespace', actor: 'aAdmin',
      send: (_by, user) => admin('PATCH', `/api/admin/users/${user}/namespaces/stock-prep/admission`, { enabled: true }) },
    { name: 'accounts: open a namespace for several', actor: 'aAdmin',
      send: (_by, user) => admin('POST', '/api/admin/users/namespaces/stock-prep/admission/bulk', { userIds: [user], enabled: true }) },
    { name: 'permissions: give a code', actor: 'aAdmin',
      send: (_by, user) => admin('POST', '/api/permissions/grant', { userId: user, permission: 'approvals:read', reason: 'test' }) },
    { name: 'permissions: take a code', actor: 'aAdmin',
      before: user => q(`INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'approvals:read')`, [user]),
      send: (_by, user) => admin('POST', '/api/permissions/revoke', { userId: user, permission: 'approvals:read', reason: 'test' }) },
    { name: 'permissions: take a code of old', actor: 'aAdmin', before: holdsOld,
      send: (_by, user) => admin('POST', '/api/permissions/legacy/revoke', { userId: user, permission: 'approvals:read', reason: 'test' }) },
    { name: 'permissions: apply a template', actor: 'aAdmin',
      send: (_by, user) => admin('POST', '/api/admin/permission-templates/apply', { userId: user, templateId: 'attendance-employee', reason: 'test' }) },
    ...decided,
  ]

  beforeAll(async () => {
    vi.stubEnv('DELEGATED_SCOPE_ACTIVATION_ENABLED', 'true')
    vi.stubEnv('AUTH_SELF_REGISTRATION_ENABLED', 'true')
    fx = await createMultiOrgFixture(url!, { authorizationOperations: true })
    await q(`INSERT INTO directory_departments (id, integration_id, provider, external_department_id, name)
      VALUES ($1, $2, 'dingtalk', $3, 'Delegated'), ($4, $2, 'dingtalk', $3 || '-2', 'Second')`,
    [department, fx.objects.a.ids.integration, `grant-${suffix}`, second])
    await q('INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, $2, $3)', [group, `grant-group-${suffix}`, fx.orgs.a])
    await q('INSERT INTO delegated_role_scope_templates (id, name) VALUES ($1, $2)', [template, `grant-template-${suffix}`])
    await q('INSERT INTO delegated_role_scope_template_member_groups (template_id, group_id) VALUES ($1, $2)', [template, group])
    await q(`INSERT INTO delegated_role_admin_scopes (admin_user_id, namespace, directory_department_id)
      VALUES ($1, 'stock-prep', $2)`, [fx.users.delegate, department])
    // All of them are in the department the delegate of `a` looks after: only their home tells them apart.
    const { hash } = await import('bcryptjs')
    const password = await hash(PASSWORD, 4)
    const memberships: ReadonlyArray<[id: string, orgs: string[]]> = [
      [people.local, [fx.orgs.a]], [people.foreign, [fx.orgs.b]], [people.guest, [fx.orgs.b, fx.orgs.a]], [people.homeless, []],
    ]
    for (const [id, orgs] of memberships) {
      await q(`INSERT INTO users (id, username, email, name, password_hash, local_password_set, role, is_admin, is_active, activation_status)
        VALUES ($1, $1, $2, $1, $3, true, 'user', false, true, 'activated')`, [id, `${id}@s2a.test`, password])
      for (const org of orgs) await q('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [id, org])
      await q(`WITH account AS (
          INSERT INTO directory_accounts (integration_id, provider, corp_id, external_user_id, external_key, name, is_active)
          SELECT id, 'dingtalk', corp_id, $2, $2, $2, true FROM directory_integrations WHERE id = $1 RETURNING id
        ), linked AS (
          INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
          SELECT id, $2, 'linked', 'manual' FROM account
        ) INSERT INTO directory_account_departments (directory_account_id, directory_department_id) SELECT id, $3 FROM account`,
      [fx.objects.a.ids.integration, id, department])
    }
  }, 600_000)

  afterAll(async () => {
    await fx?.close()
    vi.unstubAllEnvs()
  }, 120_000)

  it.each(checked)('$actor – $name: nobody outside the organization', async (writer) => {
    const bodies = new Set<string>()
    for (const user of OUTSIDE) {
      await reset(user)
      if (user !== people.unknown) await writer.before?.(user)
      const before = await stored(user)
      dropped.length = 0
      const reply = await writer.send(writer.actor, user)
      expect.soft({ status: reply.status, code: reply.code }, `${user} ${reply.text.slice(0, 200)}`).toEqual(refusalOf(writer))
      expect.soft(await stored(user), user).toEqual(before)
      expect.soft(dropped, user).toEqual([])
      bodies.add(reply.text)
    }
    expect(bodies.size).toBe(1)

    await reset(people.local)
    await writer.before?.(people.local)
    const before = await stored(people.local)
    dropped.length = 0
    const reply = await writer.send(writer.actor, people.local)
    expect(reply.status, reply.text).toBe(200)
    const after = await stored(people.local)
    expect({ ...after, audits: 0, version: 0 }).not.toEqual({ ...before, audits: 0, version: 0 })
    if (!writer.keepsCache) expect(dropped).toContain(people.local)
  })

  it.each([...checked, ...listed, ...grouped, ...taken, ...platform])('$actor – $name: compatibility mode reaches the same people as before', async (writer) => {
    await reset(people.foreign)
    await writer.before?.(people.foreign)
    const before = await stored(people.foreign)
    const sent = vi.spyOn(Client.prototype, 'query')
    try {
      const reply = await compatibility(() => writer.send(writer.actor, people.foreign))
      expect(reply.status, reply.text).toBe(200)
      const statements = sent.mock.calls.map(([query]: unknown[]) => typeof query === 'string' ? query : String((query as { text?: unknown }).text))
      expect(statements.length).toBeGreaterThan(5)
      // Only the membership a session is read from is held against the home organization, as before.
      expect(statements.filter(statement => /home_org/.test(statement) && !/home_rule/.test(statement))).toEqual([])
    } finally {
      sent.mockRestore()
    }
    expect({ ...await stored(people.foreign), audits: 0, version: 0 }).not.toEqual({ ...before, audits: 0, version: 0 })
  })

  it.each([...listed, ...grouped])('$actor – $name: only for a member at home here', async (writer) => {
    const bodies = new Set<string>()
    for (const user of OUTSIDE) {
      await reset(user)
      if (user !== people.unknown) await writer.before?.(user)
      const before = await stored(user)
      dropped.length = 0
      const reply = await writer.send(writer.actor, user)
      expect.soft({ status: reply.status, code: reply.code }, `${user} ${reply.text.slice(0, 200)}`).toEqual(NOT_FOUND)
      expect.soft(await stored(user), user).toEqual(before)
      expect.soft(dropped, user).toEqual([])
      bodies.add(reply.text)
    }
    expect(bodies.size).toBe(1)
    await reset(people.local)
    await writer.before?.(people.local)
    const before = await stored(people.local)
    dropped.length = 0
    const reply = await writer.send(writer.actor, people.local)
    expect(reply.status, reply.text).toBe(200)
    const after = await stored(people.local)
    expect({ ...after, audits: 0, version: 0 }).not.toEqual({ ...before, audits: 0, version: 0 })
    if (!listed.includes(writer)) return
    expect(after.audits).toBeGreaterThan(before.audits as number)
    if (!writer.keepsCache) expect(dropped).toContain(people.local)
  })

  describe.each(taken)('$name', (writer) => {
    const without = { groups: null, member_of: null }

    it.each([
      ['the account is switched off', 'UPDATE users SET is_active = $2 WHERE id = $1'],
      ['the membership has ended', 'UPDATE user_orgs SET is_active = $2 WHERE user_id = $1'],
    ])('also when %s', async (_what, change) => {
      await reset(people.local)
      await writer.before(people.local)
      await q(change, [people.local, false])
      try {
        const { audits } = await stored(people.local)
        // Who may ask stays the same: a delegated administrator is refused in both modes.
        expect((await writer.send('delegate', people.local)).status).toBe(403)
        expect((await compatibility(() => writer.send('delegate', people.local))).status).toBe(403)
        const reply = await writer.send('aAdmin', people.local)
        expect(reply.status, reply.text).toBe(200)
        expect(reply.text).toContain('stock-prep')
        expect(await stored(people.local)).toMatchObject({ ...without, audits: audits as number + 1 })
      } finally {
        await q(change, [people.local, true])
      }
    })

    it('also from a member at home elsewhere, of whom the answer says nothing', async () => {
      const membership = (active: boolean) => q('UPDATE user_orgs SET is_active = $3 WHERE user_id = $1 AND org_id = $2', [people.guest, fx.orgs.a, active])
      try {
        for (const active of [true, false]) {
          await reset(people.guest)
          await writer.before(people.guest)
          await membership(active)
          const reply = await writer.send('aAdmin', people.guest)
          expect.soft(reply.status, reply.text).toBe(200)
          expect.soft(reply.data?.data?.user).toEqual({ id: people.guest })
          expect.soft(reply.text).not.toContain('stock-prep')
          expect.soft(await stored(people.guest)).toMatchObject(without)
        }
      } finally {
        await membership(true)
      }
    })

    it('somebody without any membership here is an unknown person, whatever they have', async () => {
      const theirs = randomUUID()
      await q('INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, $2, $3)', [theirs, `grant-theirs-${theirs}`, fx.orgs.b])
      const unknown = await writer.send('aAdmin', people.unknown, randomUUID())
      expect({ status: unknown.status, code: unknown.code }).toEqual({ status: 404, code: 'NOT_FOUND' })
      for (const [user, has] of [[people.foreign, group], [people.foreign, theirs], [people.homeless, group]] as const) {
        await reset(user)
        await writer.before(user, has)
        const before = await stored(user)
        for (const asked of [group, theirs]) {
          const reply = await writer.send('aAdmin', user, asked)
          expect.soft({ status: reply.status, text: reply.text }, user).toEqual({ status: 404, text: unknown.text })
        }
        expect.soft(await stored(user), user).toEqual(before)
      }
      // Taking it twice is no error for a colleague, as before.
      await reset(people.local)
      expect((await writer.send('aAdmin', people.local)).status).toBe(200)
    })
  })

  it.each([...checked, ...listed, ...grouped, ...decided])('$actor – $name: refused when the home moves while the write waits for the person', async (writer) => {
    await reset(people.local)
    await writer.before?.(people.local)
    const before = await stored(people.local)
    dropped.length = 0
    const other = await fx.db.connect()
    const moveHome = (org: string) => other.query('UPDATE user_home_org SET org_id = $2 WHERE user_id = $1', [people.local, org])
    try {
      await other.query('BEGIN')
      await other.query('SET LOCAL session_replication_role = replica')
      await other.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [people.local])
      await moveHome(fx.orgs.b)
      const waiting = writer.send(writer.actor, people.local)
      await untilItWaits(waiting)
      await other.query('COMMIT')
      const reply = await waiting
      // An authorization operation takes its locks at once or not at all.
      const code = writer.name.startsWith('authorization') ? 'AUTHORIZATION_INPUT_BUSY' : refusalOf(writer).code
      expect(reply.data, reply.text).toMatchObject({ error: { code } })
      expect(await stored(people.local)).toEqual(before)
      expect(dropped).toEqual([])
    } finally {
      await other.query('ROLLBACK')
      await other.query('BEGIN')
      await other.query('SET LOCAL session_replication_role = replica')
      await moveHome(fx.orgs.a)
      await other.query('COMMIT')
      other.release()
    }
  })

  it.each([...checked.filter(({ name }) => name.startsWith('authorization')), ...decided])('$actor – $name: an account in use elsewhere is answered like one nobody has', async (writer) => {
    // The key of the account and not its row: with any row of the table held an operation is busy whomever it names.
    const { deriveUserAccessLockKey, USER_ACCESS_LOCK_NAMESPACE } = await import('../../src/auth/user-access-lock')
    const other = await fx.db.connect()
    try {
      for (const user of [people.foreign, people.homeless]) {
        await reset(user)
        await writer.before?.(user)
        await other.query('BEGIN')
        await other.query('SELECT pg_advisory_xact_lock($1::int4, $2::int4)', [USER_ACCESS_LOCK_NAMESPACE, deriveUserAccessLockKey(user)])
        const reply = await writer.send(writer.actor, user)
        expect.soft({ status: reply.status, text: reply.text }, user).toEqual({ status: 422, text: (await writer.send(writer.actor, people.unknown)).text })
        await other.query('ROLLBACK')
      }
    } finally {
      await other.query('ROLLBACK')
      other.release()
    }
  })

  it.each(decided)('$name: whoever gives no rights is refused first, whomever they name', async (writer) => {
    const bodies = new Set<string>()
    for (const user of [people.local, people.foreign, people.unknown]) {
      await reset(user)
      const reply = await writer.send('aMember', user)
      expect.soft({ status: reply.status, code: reply.code }, user).toEqual({ status: 403, code: 'FORBIDDEN' })
      bodies.add(reply.text)
    }
    expect(bodies.size).toBe(1)
  })

  it.each(grouped)('$actor – $name: refused when the membership ends while the write waits for the person', async (writer) => {
    await reset(people.local)
    await writer.before?.(people.local)
    const before = await stored(people.local)
    const member = 'UPDATE user_orgs SET is_active = $2 WHERE user_id = $1'
    const other = await fx.db.connect()
    try {
      await other.query('BEGIN')
      await other.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [people.local])
      await other.query(member, [people.local, false])
      const waiting = writer.send(writer.actor, people.local)
      await untilItWaits(waiting)
      await other.query('COMMIT')
      const reply = await waiting
      expect({ status: reply.status, code: reply.code }, reply.text).toEqual({ status: 404, code: 'NOT_FOUND' })
      expect({ ...await stored(people.local), version: 0 }).toEqual({ ...before, version: 0 })
    } finally {
      await other.query('ROLLBACK')
      other.release()
      await q(member, [people.local, true])
    }
  })

  it.each([...checked, ...listed, ...grouped].filter(({ before }) => before))('$actor – $name: the refusal does not say what a member at home elsewhere holds', async (writer) => {
    await reset(people.guest)
    const reply = await writer.send(writer.actor, people.guest)
    expect({ status: reply.status, code: reply.code }, reply.text).toEqual(refusalOf(writer))
  })

  it('without an organization nobody is given a right', async () => {
    const { assertGrantTargets, keepGrantTargets } = await import('../../src/org/grant-target')
    const query = (sql: string, params?: unknown[]) => fx.db.query(sql, params)
    for (const org of [undefined, null, '']) {
      expect(await keepGrantTargets(query, org, [people.local, people.homeless])).toEqual([])
      await expect(assertGrantTargets(query, org, [people.local])).rejects.toMatchObject({ name: 'GrantTargetOutsideOrgError' })
    }
  })

  it('refuses a batch as a whole when one person is of another organization', async () => {
    for (const path of ['assign', 'unassign']) {
      for (const user of [people.local, people.foreign]) {
        await reset(user)
        if (path === 'unassign') await holds(user, 'attendance_approver')
      }
      const before = [await stored(people.local), await stored(people.foreign)]
      const reply = await attendance(path, [people.local, people.foreign], false)
      expect.soft({ status: reply.status, code: reply.code }, reply.text).toEqual(NOT_HERE)
      expect.soft([await stored(people.local), await stored(people.foreign)]).toEqual(before)
    }
  })

  it('the receipt of an operation on somebody who has left is not there any more, whoever made it', async () => {
    const root = '/api/admin/authorization-operations'
    const read = async (actor: ActorKey, id: string) => {
      const { status, text } = await fx.call(actor, 'GET', `${root}/${id}`)
      return { status, text: text.replaceAll(id, 'the operation') }
    }
    const decide = async (actor: ActorKey, kind: string) => {
      const request = { targetUserId: people.local, admissionChanges: [], action: { kind, roleId: PULLER } }
      const { data: { expectedVersion } } = await fx.call(actor, 'POST', `${root}/preview`, { body: request })
      const clientOperationId = randomUUID()
      const done = await fx.call(actor, 'POST', root, { body: { ...request, expectedVersion, clientOperationId } })
      expect(done.status, done.text).toBe(200)
      return clientOperationId
    }
    const moveHome = async (org: string): Promise<void> => {
      const client = await fx.db.connect()
      try {
        await client.query('BEGIN')
        await client.query('SET LOCAL session_replication_role = replica')
        await client.query('UPDATE user_home_org SET org_id = $2 WHERE user_id = $1', [people.local, org])
        await client.query('COMMIT')
      } finally {
        client.release()
      }
    }
    await reset(people.local)
    const given = await decide('delegate', 'role.assign')
    const taken = await decide('aAdmin', 'role.revoke')
    const before = [await read('delegate', given), await read('aAdmin', taken)]
    for (const { text } of before) expect(JSON.parse(text)).toMatchObject({ status: 'committed' })
    await moveHome(fx.orgs.b)
    try {
      const answer = await read('delegate', given)
      expect(JSON.parse(answer.text)).toEqual({ status: 'unknown_or_pending', clientOperationId: 'the operation' })
      // The whole answer: of an operation nobody made, and of one somebody else made. It stays 200 on purpose, although the
      // id stands in the path: this asks whether the outcome is known, and an operation still under way is answered so, too.
      expect(answer.status).toBe(200)
      for (const id of [randomUUID(), taken]) expect(await read('delegate', id)).toEqual(answer)
      expect(await read('aAdmin', taken)).toEqual(answer)
      for (const [actor, id] of [['delegate', given], ['aAdmin', taken]] as const) {
        expect(JSON.parse((await compatibility(() => read(actor, id))).text)).toMatchObject({ status: 'committed' })
      }
    } finally {
      await moveHome(fx.orgs.a)
    }
    expect([await read('delegate', given), await read('aAdmin', taken)]).toEqual(before)
  })

  it('a scope names a department of the organization, one of another organization is an unknown department', async () => {
    const theirs = randomUUID()
    await q(`INSERT INTO directory_departments (id, integration_id, provider, external_department_id, name) VALUES ($1, $2, 'dingtalk', $3, 'Theirs')`,
      [theirs, fx.objects.b.ids.integration, `grant-theirs-${suffix}`])
    const assign = (directoryDepartmentId: string) =>
      delegation('aAdmin', 'POST', people.local, 'scopes/assign', { namespace: 'stock-prep', directoryDepartmentId })
    await reset(people.local)
    await holds(people.local, 'stock-prep_admin')
    const before = await stored(people.local)
    const unknown = await assign(randomUUID())
    expect({ status: unknown.status, code: unknown.code }).toEqual({ status: 404, code: 'DIRECTORY_DEPARTMENT_NOT_FOUND' })
    const foreign = await assign(theirs)
    expect({ status: foreign.status, text: foreign.text }).toEqual({ status: 404, text: unknown.text })
    expect(await stored(people.local)).toEqual(before)
    expect((await compatibility(() => assign(theirs))).status).toBe(200)
  })

  it.each(platform)('the platform administrator – $name: only for the people of the own organization', async (writer) => {
    const answers = new Set<string>()
    for (const user of OUTSIDE) {
      await reset(user)
      if (user !== people.unknown) await writer.before?.(user)
      const before = await stored(user)
      dropped.length = 0
      const reply = await writer.send(writer.actor, user)
      answers.add(`${reply.status} ${reply.text.replaceAll(user, 'the person')}`)
      expect.soft(await stored(user), user).toEqual(before)
      expect.soft(dropped, user).toEqual([])
    }
    expect([...answers]).toEqual([expect.stringMatching(/NOT_FOUND|PRINCIPAL_NOT_IN_ORG/)])

    await reset(people.local)
    await writer.before?.(people.local)
    const before = await stored(people.local)
    const reply = await writer.send(writer.actor, people.local)
    expect(reply.status, reply.text).toBe(200)
    expect({ ...await stored(people.local), audits: 0, version: 0 }).not.toEqual({ ...before, audits: 0, version: 0 })
  })

  it('gives the rights of the first sign-in only to somebody with a home organization', async () => {
    const signIn = (user: string) => fx.call(null, 'POST', '/api/auth/login', { body: { email: `${user}@s2a.test`, password: PASSWORD } })
    for (const user of [people.local, people.homeless]) await reset(user)
    for (const user of [people.local, people.homeless]) expect((await signIn(user)).status).toBe(200)
    expect((await stored(people.local)).roles).toEqual(['attendance_employee'])
    expect((await stored(people.homeless)).roles).toBeNull()
    await compatibility(() => signIn(people.homeless))
    expect((await stored(people.homeless)).roles).toEqual(['attendance_employee'])

    const register = async (): Promise<Record<string, unknown>> => {
      const reply = await fx.call(null, 'POST', '/api/auth/register', { body: { email: `${randomUUID()}@s2a.test`, password: PASSWORD, name: 'Registered' } })
      expect(reply.status, reply.text).toBe(201)
      return stored(reply.data.data.user.id)
    }
    expect(await register()).toMatchObject({ roles: null, direct: null })
    expect(await compatibility(register)).toMatchObject({ roles: ['attendance_employee'], direct: expect.arrayContaining(['spreadsheet:read']) })
  })

  it('synchronises rights only to people of the organization of the connection', async () => {
    const { __directorySyncInternalsForTests: sync } = await import('../../src/directory/directory-sync')
    const members = [people.local, people.foreign, people.guest, people.homeless]
    const project = async (): Promise<string[]> => {
      for (const user of members) await reset(user)
      const client = await fx.db.connect()
      try {
        await client.query('BEGIN')
        await sync.syncProjectedDepartmentMemberGroupsInTransaction(client as never,
          [{ externalDepartmentId: suffix, name: `Projected ${suffix}`, marker: `dingtalk-sync-group:${suffix}`, memberUserIds: members }],
          { orgId: fx.orgs.a, defaultRoleIds: [PULLER], defaultNamespaces: ['stock-prep'], heldUserIds: new Set(members) }, 'system:test')
        await client.query('COMMIT')
      } finally {
        client.release()
      }
      const rights = await Promise.all(members.map(user => stored(user)))
      return members.filter((_, index) => rights[index]!.roles && rights[index]!.admissions)
    }
    expect(await project()).toEqual([people.local])
    expect(await compatibility(project)).toEqual(members)
  })

  it('a stored admission counts in the home organization of its person and nowhere else', async () => {
    const enter = (authorization: string) => fx.call(null, 'GET', '/api/integration/stock-preparation/preflight', { headers: { authorization } })
    const signIn = async (org: string): Promise<string> => {
      const reply = await fx.call(null, 'POST', '/api/auth/login', { body: { email: `${people.guest}@s2a.test`, password: PASSWORD, tenantId: org } })
      expect(reply.status, reply.text).toBe(200)
      return `Bearer ${reply.data.data.token}`
    }
    /** Past every trigger: with the rule in force the database itself refuses a membership outside the home. */
    const rule = async (value: 'shadow' | 'enforcing'): Promise<void> => {
      const client = await fx.db.connect()
      try {
        await client.query('BEGIN')
        await client.query('SET LOCAL session_replication_role = replica')
        await client.query("UPDATE org_isolation_rules SET mode = $1 WHERE rule = 'single_home'", [value])
        await client.query('COMMIT')
      } finally {
        client.release()
      }
    }
    await reset(people.guest)
    await holds(people.guest, PULLER)
    await admitted(people.guest)
    const [home, elsewhere] = [await signIn(fx.orgs.b), await signIn(fx.orgs.a)]
    await rule('enforcing')
    try {
      expect((await enter(home)).status).toBe(200)
      const refused = await enter(elsewhere)
      expect({ status: refused.status, code: refused.code }, refused.text).toEqual({ status: 403, code: 'SESSION_ORG_REQUIRED' })
      // It is the stored row that opens the namespace, and nobody closes it from here, only from the home of the person.
      const closed = `/api/admin/users/${people.guest}/namespaces/stock-prep/admission`
      expect((await delegation('aAdmin', 'PATCH', people.guest, 'namespaces/stock-prep/admission', { enabled: false })).code).toBe(NOT_FOUND.code)
      expect((await admin('PATCH', closed, { enabled: false })).code).toBe(NOT_FOUND.code)
      expect((await enter(home)).status).toBe(200)
      expect((await fx.call('bAdmin', 'PATCH', closed, { body: { enabled: false } })).status).toBe(200)
      expect((await enter(home)).status).toBe(403)
    } finally {
      await rule('shadow')
    }
  })

  describe('people found by the role they hold', () => {
    const role = `grant_reader_${suffix}`
    const graph = (config: Record<string, unknown>) => ({
      nodes: [
        { key: 'start', type: 'start', config: {} },
        { key: 'step', type: 'approval', name: 'Step', config: { approvalMode: 'single', ...config } },
        { key: 'end', type: 'end', config: {} },
      ],
      edges: [{ key: 'first', source: 'start', target: 'step' }, { key: 'last', source: 'step', target: 'end' }],
    })
    const start = async (config: Record<string, unknown>, requesterChoices?: Record<string, string[]>): Promise<Reply> => {
      const template = await fx.call('aMember', 'POST', '/api/approval-templates', { body: {
        key: `grant-${randomUUID()}`, name: 'Reader', description: 'Reader',
        formSchema: { fields: [{ id: 'reason', type: 'text', label: 'Reason', required: true }] },
        approvalGraph: graph({ assigneeType: 'user', assigneeIds: [fx.users.aMember] }),
      } })
      expect(template.status, template.text).toBe(201)
      // As one that was written and published before the organizations were separated: it may name anybody.
      await q('UPDATE approval_template_versions SET approval_graph = $2 WHERE template_id = $1', [template.data.id, JSON.stringify(graph(config))])
      const published = await compatibility(() => fx.call('aMember', 'POST', `/api/approval-templates/${template.data.id}/publish`, { body: { policy: { allowRevoke: true } } }))
      expect(published.status, published.text).toBe(200)
      return fx.call('aMember', 'POST', '/api/approvals', { body: { templateId: template.data.id, formData: { reason: 'r' }, ...(requesterChoices ? { requesterChoices } : {}) } })
    }
    beforeAll(() => q('INSERT INTO roles (id, name) VALUES ($1, $1)', [role]))

    it('the requester chooses among the holders of the organization', async () => {
      for (const user of [people.local, people.foreign]) { await reset(user); await holds(user, role) }
      const choose = (user: string) => start(
        { assigneeSources: [{ kind: 'requester_choice', mode: 'single', scope: { type: 'role', roleIds: [role] } }], emptyAssigneePolicy: 'error' }, { step: [user] })
      const refused = await choose(people.foreign)
      expect({ status: refused.status, code: refused.code }, refused.text).toEqual({ status: 422, code: 'PRINCIPAL_NOT_IN_ORG' })
      expect((await choose(people.unknown)).text).toBe(refused.text)
      expect((await choose(people.local)).status).toBe(201)
      expect((await compatibility(() => choose(people.foreign))).status).toBe(201)
    })

    it('an empty step falls back to the holders of the organization', async () => {
      const step = (fallback: Record<string, string[]>) =>
        start({ assigneeType: 'user', assigneeIds: [], emptyAssigneePolicy: 'designated', emptyAssigneeFallback: fallback })
      for (const user of [people.local, people.foreign]) await reset(user)
      await holds(people.foreign, role)
      for (const fallback of [{ roleIds: [role] }, { userIds: [people.foreign] }]) {
        const refused = await step(fallback)
        expect({ status: refused.status, code: refused.code }, refused.text).toEqual({ status: 400, code: 'APPROVAL_ASSIGNEE_EMPTY' })
        expect((await compatibility(() => step(fallback))).status).toBe(201)
      }
      await holds(people.local, role)
      expect((await step({ roleIds: [role] })).status).toBe(201)
      expect((await step({ userIds: [people.local] })).status).toBe(201)
    })
  })

  describe('the role catalogue', () => {
    const role = `grant_role_${suffix}`
    const entry = async (id: string) => (await q(`SELECT
      (SELECT jsonb_build_array(name, updated_at) FROM roles WHERE id = $1) AS role,
      (SELECT jsonb_agg(permission_code ORDER BY permission_code) FROM role_permissions WHERE role_id = $1) AS codes,
      (SELECT jsonb_agg(DISTINCT action) FROM audit_logs WHERE resource_type = 'role' AND resource_id = $1) AS audits`, [id]))[0]
    const seeded = async () => {
      await q('DELETE FROM audit_logs WHERE resource_id = $1', [role])
      await q('INSERT INTO roles (id, name) VALUES ($1, $1) ON CONFLICT (id) DO UPDATE SET name = $1', [role])
      await q('DELETE FROM role_permissions WHERE role_id = $1', [role])
      await q("INSERT INTO role_permissions (role_id, permission_code) VALUES ($1, 'approvals:read')", [role])
      await holds(people.local, role)
    }
    const changes: ReadonlyArray<[what: string, method: string, id: string, body?: Record<string, unknown>]> = [
      ['a new role', 'POST', `${role}_new`, { name: 'New', permissions: ['approvals:read'] }],
      ['a code for a stored role', 'POST', role, { permissions: ['approvals:write'] }],
      ['an id nobody may use', 'POST', ' padded '],
      ['a new name', 'PUT', role, { name: 'Renamed' }],
      ['other codes', 'PUT', role, { permissions: [] }],
      ['codes that are no list', 'PUT', role, { permissions: 'all' }],
      ['an unknown role', 'PUT', `${role}_unknown`, { name: 'Renamed' }],
      ['a deletion', 'DELETE', role],
      ['the deletion of an unknown role', 'DELETE', `${role}_unknown`],
      ['the deletion of the administrators', 'DELETE', 'admin'],
    ]
    const change = (actor: ActorKey, method: string, id: string, body: Record<string, unknown> = {}) => method === 'POST'
      ? fx.call(actor, method, '/api/roles', { body: { id, ...body } })
      : fx.call(actor, method, `/api/roles/${id}`, { body })

    it.each(changes)('is changed by a platform administrator only: %s', async (_what, method, id, body) => {
      await seeded()
      const before = await entry(role)
      dropped.length = 0
      // This member holds the codes that change the catalogue in compatibility mode.
      const reply = await change('aMember', method, id, body)
      expect(reply.status, reply.text).toBe(403)
      expect(reply.data).toEqual({ ok: false, error: { code: 'ROLE_CATALOG_PLATFORM_ONLY', message: 'Only a platform administrator may change the role catalogue' } })
      expect({ ...await entry(role), audits: null }).toEqual({ ...before, audits: null })
      expect(await entry(`${role}_new`)).toMatchObject({ role: null, codes: null })
      expect(dropped).toEqual([])
      const [trace] = await q('SELECT action, action_details FROM audit_logs WHERE resource_type = $1 AND resource_id = $2 ORDER BY id DESC LIMIT 1', ['role', id])
      expect(trace).toMatchObject({ action: expect.stringMatching(/_denied$/), action_details: { refusalCode: 'ROLE_CATALOG_PLATFORM_ONLY' } })
    })

    it.each(['strict mode, a platform administrator', 'compatibility mode, a member with the codes'])('is changed as before: %s', async (who) => {
      const strict = who.startsWith('strict')
      const run = <T>(work: () => Promise<T>): Promise<T> => strict ? work() : compatibility(work)
      const actor = strict ? 'aAdmin' : 'aMember'
      const id = `${role}_${actor.toLowerCase()}`
      const sent = vi.spyOn(Client.prototype, 'query')
      try {
        for (const [method, body] of [['POST', { name: 'Made', permissions: ['approvals:read'] }], ['PUT', { name: 'Changed', permissions: ['approvals:write'] }]] as const) {
          const reply = await run(() => change(actor, method, id, body))
          expect(reply.status, reply.text).toBe(200)
        }
        expect(await entry(id)).toMatchObject({ role: ['Changed', expect.any(String)], codes: ['approvals:write'], audits: ['create', 'update'] })
        expect((await run(() => change(actor, 'DELETE', id))).status).toBe(200)
        if (!strict) expect(sent.mock.calls.filter(([query]: unknown[]) => /role_home_org/.test(String((query as { text?: unknown }).text ?? query)))).toEqual([])
      } finally {
        sent.mockRestore()
      }
      expect(await entry(id)).toMatchObject({ role: null, codes: null })
    })

    it('asks again under the locks: somebody who stops being a platform administrator meanwhile changes nothing', async () => {
      await seeded()
      const before = await entry(role)
      for (const [method, body] of [['POST', { permissions: ['approvals:write'] }], ['PUT', { name: 'Renamed' }], ['DELETE', undefined]] as const) {
        const other = await fx.db.connect()
        try {
          await other.query('BEGIN')
          await other.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [fx.users.bAdmin])
          await other.query("DELETE FROM user_roles WHERE user_id = $1 AND role_id = 'admin'", [fx.users.bAdmin])
          const waiting = change('bAdmin', method, role, body)
          await untilItWaits(waiting)
          await other.query('COMMIT')
          const reply = await waiting
          expect({ status: reply.status, code: reply.code }, reply.text).toEqual({ status: 403, code: 'ROLE_CATALOG_PLATFORM_ONLY' })
          expect({ ...await entry(role), audits: null }).toEqual({ ...before, audits: null })
        } finally {
          await other.query('ROLLBACK')
          other.release()
          await q("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin') ON CONFLICT DO NOTHING", [fx.users.bAdmin])
        }
      }
    })
  })

  // Who is asked about everybody a role reaches, and what goes wrong if one of another organization is left out.
  describe('sees every holder of a role', () => {
    const role = `stock-prep_c_${suffix}`
    const custom = (actor: ActorKey) => fx.call(actor, 'PATCH', `/api/integration/stock-preparation/members/custom-roles/${role}`,
      { body: { permissionCodes: ['stock-prep:read', 'stock-prep:pull'], expectedPermissionCodes: ['stock-prep:read'] } })
    beforeAll(async () => {
      vi.stubEnv('STOCK_PREP_MEMBERS_PAGE_ENABLED', 'true')
      await q('INSERT INTO roles (id, name) VALUES ($1, $1)', [role])
      await q('INSERT INTO role_home_org (role_id, org_id) VALUES ($1, $2)', [role, fx.orgs.a])
    })
    const seeded = async () => {
      for (const user of Object.values(people)) await reset(user)
      await q('DELETE FROM role_permissions WHERE role_id = $1', [role])
      await q("INSERT INTO role_permissions (role_id, permission_code) VALUES ($1, 'stock-prep:read')", [role])
      await holds(people.foreign, role)
      dropped.length = 0
    }

    it('the scope check of the stock preparation members: their rights would change too', async () => {
      await seeded()
      await holds(fx.users.bMember, role)
      try {
        const reply = await custom('delegate')
        expect({ status: reply.status, code: reply.code }, reply.text).toEqual({ status: 403, code: 'STOCK_PREP_CUSTOM_ROLE_MEMBERS_OUT_OF_SCOPE' })
      } finally {
        await q('DELETE FROM user_roles WHERE role_id = $1 AND user_id = $2', [role, fx.users.bMember])
      }
    })

    it('the cache of the stock preparation members: a stale right would stay in force', async () => {
      await seeded()
      const reply = await custom('aAdmin')
      expect(reply.status, reply.text).toBe(200)
      expect(dropped).toEqual([people.foreign])
    })

    it('the cache of the role catalogue: a stale right would stay in force', async () => {
      await seeded()
      const reply = await fx.call('aAdmin', 'PUT', `/api/roles/${role}`, { body: { permissions: [], expectedPermissions: ['stock-prep:read'] } })
      expect(reply.status, reply.text).toBe(200)
      expect(dropped).toEqual([people.foreign])
    })

    it('the lock plan of a role change: an account it changes would not be locked', async () => {
      await seeded()
      const { withAuthorizationInputTransaction } = await import('../../src/rbac/authorization-input-lock')
      await expect(withAuthorizationInputTransaction({ intent: 'DELETE_ROLE', roleIds: [role] }, async () => undefined))
        .rejects.toMatchObject({ code: 'AUTHORIZATION_INPUT_FANOUT_LIMIT' })
      await reset(people.foreign)
      await withAuthorizationInputTransaction({ intent: 'DELETE_ROLE', roleIds: [role] }, async () => undefined)
    })

    it('the members of a task: whoever may sign in through the administrators is a member like at sign-in', async () => {
      const { findActiveOrgMembers } = await import('../../src/services/task-org-members')
      await reset(people.guest)
      await q("UPDATE users SET role = 'disabled' WHERE id = $1", [people.guest])
      try {
        expect([...await findActiveOrgMembers(fx.db as never, fx.orgs.a, [people.guest])]).toEqual([])
        await holds(people.guest, 'admin')
        expect([...await findActiveOrgMembers(fx.db as never, fx.orgs.a, [people.guest])]).toEqual([people.guest])
      } finally {
        await q("UPDATE users SET role = 'user' WHERE id = $1", [people.guest])
        await reset(people.guest)
      }
    })
  })

  // Last: another server object replaces the listeners of the one the requests above go to.
  it('the host keeps the members of the organization an after-sales project belongs to, whatever the message says', async () => {
    const { MetaSheetServer } = await import('../../src/index')
    const host = new MetaSheetServer({ port: 0, host: '127.0.0.1' }) as any
    const { keepOrgMembers } = host.createPluginContext({ manifest: { name: 'plugin-after-sales', version: '0.0.0' }, path: '/nonexistent/plugin-after-sales' }).services
    const { getObjectSheetId } = await import('../../src/multitable/provisioning')
    const named = [people.local, people.foreign, people.homeless]
    const project = `${fx.orgs.a}:after-sales`
    expect(await keepOrgMembers(project, fx.orgs.a, named)).toBeNull()
    const sheet = getObjectSheetId(project, 'serviceTicket')
    await fx.db.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [sheet, fx.objects.a.ids.base])
    try {
      expect(await keepOrgMembers(project, fx.orgs.a, named)).toEqual([people.local])
      expect(await keepOrgMembers(project, fx.orgs.b, named)).toBeNull()
      expect(await keepOrgMembers(project, '', named)).toBeNull()
      await fx.db.query('UPDATE meta_sheets SET base_id = $2 WHERE id = $1', [sheet, fx.objects.b.ids.base])
      expect(await keepOrgMembers(project, fx.orgs.a, named)).toBeNull()
      expect(await compatibility(() => keepOrgMembers(project, 'another', named))).toEqual(named)
    } finally {
      await fx.db.query('DELETE FROM meta_sheets WHERE id = $1', [sheet])
    }
  })
})
