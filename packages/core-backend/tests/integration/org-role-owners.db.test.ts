import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql, type CompiledQuery } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as migration from '../../src/db/migrations/zzzz20261229236000_role_home_org'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'

const mode = vi.hoisted(() => ({ strict: true }))
vi.mock('../../src/org/multi-org-mode', async (original) => ({
  ...await original<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
  isRequestStrict: () => mode.strict,
}))

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

async function compatibility<T>(work: () => Promise<T>): Promise<T> {
  mode.strict = false
  try {
    return await work()
  } finally {
    mode.strict = true
  }
}

const MEMBERS = '/api/integration/stock-preparation/members'
const HISTORY_CODE = 'multitable:history-field-audit:grant'
const PASSWORD = 'Zz9!birthSecret'
/** What a refusal says, as far as it matters who refused. */
const said = (reply: Reply) => ({ status: reply.status, code: reply.code })

describe.skipIf(!url)('a role the stock preparation makes belongs to the organization that made it', () => {
  let fx: MultiOrgFixture
  let historySession = ''
  const suffix = randomUUID().slice(0, 8)
  const [member, department] = [`role_member_${suffix}`, randomUUID()]
  /** Nobody holds any of them. `nobodys` was made before the organization was stored; `unknown` does not exist. */
  const roles = { ours: '', theirs: '', nobodys: `stock-prep_c_${suffix}`, unknown: 'stock-prep_c_ffffffff' }

  const q = async (statement: string, params?: unknown[]): Promise<any[]> => (await fx.db.query(statement, params)).rows
  const inTransaction = async <T>(work: (run: (statement: string, params?: unknown[]) => Promise<any>) => Promise<T>, end: 'COMMIT' | 'ROLLBACK' = 'ROLLBACK'): Promise<T> => {
    const client = await fx.db.connect()
    try {
      await client.query('BEGIN')
      return await work((statement, params) => client.query(statement, params))
    } finally {
      await client.query(end)
      client.release()
    }
  }
  const admin = (method: string, path: string, body?: unknown) => fx.call('aAdmin', method, path, { body })
  const create = (actor: ActorKey) => fx.call(actor, 'POST', `${MEMBERS}/custom-roles`,
    { body: { name: `made ${randomUUID().slice(0, 8)}`, permissionCodes: ['stock-prep:read'] } })
  const make = async (actor: ActorKey): Promise<string> => {
    const reply = await create(actor)
    expect(reply.status, reply.text).toBe(201)
    return reply.data.data.roleId
  }
  const orgOf = async (roleId: string) => (await q('SELECT org_id FROM role_home_org WHERE role_id = $1', [roleId]))[0]?.org_id
  const attached: string[] = []

  /** Everything stored about a role: its name and codes, who holds it and what it opens. */
  const stored = async (roleId: string): Promise<Record<string, unknown>> => ({
    attached: attached.filter(id => id === roleId).length,
    ...(await q(`SELECT
      (SELECT name FROM roles WHERE id = $1) AS name,
      (SELECT jsonb_agg(permission_code ORDER BY permission_code) FROM role_permissions WHERE role_id = $1) AS codes,
      (SELECT count(*)::int FROM user_roles WHERE role_id = $1) AS holders,
      (SELECT count(*)::int FROM spreadsheet_permissions WHERE subject_type = 'role' AND subject_id = $1) AS sheets,
      (SELECT count(*)::int FROM meta_view_permissions WHERE subject_type = 'role' AND subject_id = $1) AS views,
      (SELECT count(*)::int FROM field_permissions WHERE subject_type = 'role' AND subject_id = $1) AS fields,
      (SELECT count(*)::int FROM record_permissions WHERE subject_type = 'role' AND subject_id = $1) AS records,
      (SELECT count(*)::int FROM meta_history_audit_grants WHERE subject_type = 'role' AND subject_id = $1) AS history`, [roleId]))[0],
  })
  const reset = async (roleId: string): Promise<void> => {
    for (const statement of [
      'DELETE FROM user_roles WHERE role_id = $1', "DELETE FROM spreadsheet_permissions WHERE subject_type = 'role' AND subject_id = $1",
      "DELETE FROM meta_view_permissions WHERE subject_type = 'role' AND subject_id = $1", "DELETE FROM field_permissions WHERE subject_type = 'role' AND subject_id = $1",
      "DELETE FROM record_permissions WHERE subject_type = 'role' AND subject_id = $1", "DELETE FROM meta_history_audit_grants WHERE subject_type = 'role' AND subject_id = $1",
      "DELETE FROM role_permissions WHERE role_id = $1 AND permission_code <> 'stock-prep:read'", "UPDATE roles SET name = 'made' WHERE id = $1",
    ]) await q(statement, [roleId])
    await q('DELETE FROM user_namespace_admissions WHERE user_id = $1', [member])
  }

  interface Use { name: string; actor: ActorKey; send: (roleId: string) => Promise<Reply>; refusal: { status: number; code: string } }
  const change = (actor: ActorKey, roleId: string, body: Record<string, unknown>) => fx.call(actor, 'PATCH', `${MEMBERS}/custom-roles/${roleId}`, { body })
  const UNKNOWN_CUSTOM = { status: 404, code: 'STOCK_PREP_CUSTOM_ROLE_NOT_FOUND' }
  /** The role is named in the body. */
  const NOT_HERE = { status: 422, code: 'PRINCIPAL_NOT_IN_ORG' }
  /** The role stands in the path, as the subject of a multitable permission. */
  const NOT_FOUND = { status: 404, code: 'NOT_FOUND' }

  const managed = (actor: ActorKey): Use[] => [
    { name: 'a new name', actor, refusal: UNKNOWN_CUSTOM, send: role => change(actor, role, { name: `renamed ${randomUUID().slice(0, 8)}` }) },
    { name: 'other codes', actor, refusal: UNKNOWN_CUSTOM, send: role => change(actor, role, { permissionCodes: ['stock-prep:read', 'stock-prep:pull'], expectedPermissionCodes: ['stock-prep:read'] }) },
    { name: 'a project sheet', actor, refusal: UNKNOWN_CUSTOM, send: async (role) => {
      const { createStockPrepMembersHostPort } = await import('../../src/services/stock-preparation-members-host')
      const work = createStockPrepMembersHostPort().grantCustomRoleProjectSheets({
        actorId: fx.users[actor], authenticatedTenantId: fx.orgs.a, roleId: role,
        resolveTargets: async () => [{ sheetId: fx.objects.a.ids.sheet, grant: async () => { attached.push(role); return { granted: true } } }],
      })
      return work.then(data => ({ status: 200, text: JSON.stringify(data), data }), error => ({ status: error.status, code: error.code, text: error.message, data: undefined }))
    } },
    { name: 'a person', actor, refusal: NOT_HERE,
      send: role => fx.call(actor, 'POST', `/api/admin/role-delegation/users/${member}/roles/assign`, { body: { roleId: role } }) },
    { name: 'a person, as an authorization operation', actor, refusal: NOT_HERE, send: async (role) => {
      const request = { targetUserId: member, admissionChanges: [], action: { kind: 'role.assign', roleId: role } }
      const preview = await fx.call(actor, 'POST', '/api/admin/authorization-operations/preview', { body: request })
      if (preview.status !== 200) return preview
      return fx.call(actor, 'POST', '/api/admin/authorization-operations', { body: { ...request, expectedVersion: preview.data.expectedVersion, clientOperationId: randomUUID() } })
    } },
  ]
  const shared = (actor: ActorKey): Use[] => {
    const put = (path: string, body: Record<string, unknown>) => fx.call(actor, 'PUT', `/api/multitable/${path}`, { body })
    const ids = () => fx.objects.a.ids
    return [
      { name: 'a sheet', actor, refusal: NOT_FOUND, send: role => put(`sheets/${ids().sheet}/permissions/role/${role}`, { accessLevel: 'read' }) },
      { name: 'a field', actor, refusal: NOT_FOUND, send: role => put(`sheets/${ids().sheet}/field-permissions/${ids().field}/role/${role}`, { readOnly: true }) },
      { name: 'a view', actor, refusal: NOT_FOUND, send: role => put(`views/${ids().view}/permissions/role/${role}`, { permission: 'read' }) },
      { name: 'a record', actor, refusal: NOT_HERE,
        send: role => put(`sheets/${ids().sheet}/records/${ids().record}/permissions`, { subjectType: 'role', subjectId: role, accessLevel: 'read' }) },
    ]
  }
  const uses: Use[] = [
    ...managed('delegate'), ...managed('aAdmin'), ...shared('aMember'), ...shared('aAdmin'),
    { name: 'the history of a base', actor: 'aAdmin', refusal: NOT_HERE, send: role => fx.call('aAdmin', 'POST',
      `/api/multitable/bases/${fx.objects.a.ids.base}/history-audit-grants`,
      { body: { subjectType: 'role', subjectId: role }, headers: { authorization: historySession } }) },
    { name: 'a person, on the platform\'s own page', actor: 'aAdmin', refusal: NOT_HERE,
      send: role => admin('POST', `/api/admin/users/${member}/roles/assign`, { roleId: role }) },
  ]

  beforeAll(async () => {
    vi.stubEnv('STOCK_PREP_MEMBERS_PAGE_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', 'true')
    fx = await createMultiOrgFixture(url!, { authorizationOperations: true })
    await q(`INSERT INTO directory_departments (id, integration_id, provider, external_department_id, name)
      VALUES ($1, $2, 'dingtalk', $3, 'Delegated')`, [department, fx.objects.a.ids.integration, `role-${suffix}`])
    await q(`INSERT INTO delegated_role_admin_scopes (admin_user_id, namespace, directory_department_id)
      VALUES ($1, 'stock-prep', $2)`, [fx.users.delegate, department])
    await q(`INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status)
      VALUES ($1, $1, $2, $1, 'x', 'user', false, true, 'activated')`, [member, `${member}@s2a.test`])
    await q('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [member, fx.orgs.a])
    await q(`WITH account AS (
        INSERT INTO directory_accounts (integration_id, provider, corp_id, external_user_id, external_key, name, is_active)
        SELECT id, 'dingtalk', corp_id, $2, $2, $2, true FROM directory_integrations WHERE id = $1 RETURNING id
      ), linked AS (
        INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
        SELECT id, $2, 'linked', 'manual' FROM account
      ) INSERT INTO directory_account_departments (directory_account_id, directory_department_id) SELECT id, $3 FROM account`,
    [fx.objects.a.ids.integration, member, department])
    await q('INSERT INTO permissions (code, name) VALUES ($1, $1) ON CONFLICT DO NOTHING', [HISTORY_CODE])
    await q("INSERT INTO role_permissions (role_id, permission_code) VALUES ('admin', $1) ON CONFLICT DO NOTHING", [HISTORY_CODE])
    historySession = `Bearer ${await fx.freshSession('aAdmin')}`

    roles.ours = await make('delegate')
    roles.theirs = await make('bAdmin')
    await q("INSERT INTO roles (id, name) VALUES ($1, 'made')", [roles.nobodys])
    await q("INSERT INTO role_permissions (role_id, permission_code) VALUES ($1, 'stock-prep:read')", [roles.nobodys])
  }, 600_000)

  afterAll(async () => {
    await fx?.close()
    vi.unstubAllEnvs()
  }, 120_000)

  it('is stored with its organization, in both modes', async () => {
    expect([await orgOf(roles.ours), await orgOf(roles.theirs), await orgOf(roles.nobodys)]).toEqual([fx.orgs.a, fx.orgs.b, undefined])
    expect(await orgOf(await compatibility(() => make('aAdmin')))).toBe(fx.orgs.a)
    expect(await orgOf(await compatibility(() => make('bAdmin')))).toBe(fx.orgs.b)
  })

  it('is made in a session of an organization; compatibility mode takes the home of the maker instead', async () => {
    const { createStockPrepMembersHostPort } = await import('../../src/services/stock-preparation-members-host')
    const without = (actor: ActorKey, name: string) => createStockPrepMembersHostPort()
      .createCustomRole({ actorId: fx.users[actor], name, permissionCodes: ['stock-prep:read'] }) as Promise<{ roleId: string }>
    const name = `without ${suffix}`
    await expect(without('bAdmin', name)).rejects.toMatchObject({ status: 403, code: 'SESSION_ORG_REQUIRED' })
    expect(await q('SELECT id FROM roles WHERE name = $1', [name])).toEqual([])
    const home = await compatibility(() => without('bAdmin', name))
    expect(await orgOf(home.roleId)).toBe(fx.orgs.b)
    await q("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')", [fx.users.noOrg])
    try {
      const homeless = await compatibility(() => without('noOrg', `${name} and home`))
      expect(await orgOf(homeless.roleId)).toBeUndefined()
    } finally {
      await q("DELETE FROM user_roles WHERE user_id = $1 AND role_id = 'admin'", [fx.users.noOrg])
    }
  })

  it('is not made for an organization that closed after the request began', async () => {
    const { createStockPrepMembersHostPort } = await import('../../src/services/stock-preparation-members-host')
    const [closed, name] = [`closed-${suffix}`, `closed ${suffix}`]
    await q("INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'auto', 'test')", [closed])
    await q("UPDATE orgs SET status = 'closed', closed_at = now() WHERE org_id = $1", [closed])
    await expect(createStockPrepMembersHostPort().createCustomRole({
      actorId: fx.users.bAdmin, authenticatedTenantId: closed, name, permissionCodes: ['stock-prep:read'],
    })).rejects.toMatchObject({ status: 403, code: 'SESSION_ORG_REQUIRED' })
    expect(await q('SELECT id FROM roles WHERE name = $1', [name])).toEqual([])
  })

  it.each(uses)('$actor gives it $name only when it belongs here, also while nobody holds it', async (use) => {
    const refusals = new Set<string>()
    for (const [kind, role] of Object.entries(roles)) {
      await reset(role)
      const before = await stored(role)
      expect(before.holders).toBe(0)
      const reply = await use.send(role)
      if (kind === 'ours' || (kind === 'nobodys' && use.actor === 'aAdmin')) {
        expect.soft([200, 201], `${kind} ${reply.text.slice(0, 300)}`).toContain(reply.status)
        expect.soft(await stored(role), kind).not.toEqual(before)
      } else {
        expect.soft(said(reply), `${kind} ${reply.text.slice(0, 300)}`).toEqual(use.refusal)
        expect.soft(await stored(role), kind).toEqual(before)
        refusals.add(reply.text.replaceAll(role, 'the role'))
      }
    }
    // Another organization's, one without an organization and one that does not exist: the same words.
    expect(refusals.size).toBe(1)
    await reset(roles.theirs)
    const before = await stored(roles.theirs)
    const reply = await compatibility(() => use.send(roles.theirs))
    expect([200, 201], reply.text).toContain(reply.status)
    expect(await stored(roles.theirs)).not.toEqual(before)
  })

  it('the page attaches it by project only when it belongs here', async () => {
    const attach = (actor: ActorKey, role: string) => fx.call(actor, 'POST', `${MEMBERS}/custom-roles/${role}/project-targets`,
      { body: { projectNos: ['ABSENT-1'], expectedTargetIds: { 'ABSENT-1': randomUUID() } } })
    for (const role of [roles.theirs, roles.nobodys, roles.unknown]) expect(said(await attach('delegate', role))).toEqual(UNKNOWN_CUSTOM)
    // Its own role is found: the refusal is about the project.
    expect(said(await attach('delegate', roles.ours))).toEqual({ status: 409, code: 'STOCK_PREPARATION_PROJECT_ABSENT' })
  })

  it('answers another organization the same while people there hold it, and while they are changing it', async () => {
    const send = async (role: string) => {
      const reply = await change('delegate', role, { permissionCodes: ['stock-prep:read', 'stock-prep:pull'], expectedPermissionCodes: ['stock-prep:read'] })
      return { ...said(reply), text: reply.text.replaceAll(role, 'the role') }
    }
    const unknown = await send(roles.unknown)
    expect(unknown).toMatchObject(UNKNOWN_CUSTOM)
    await reset(roles.theirs)
    await q('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [fx.users.bMember, roles.theirs])
    const before = await stored(roles.theirs)
    expect(await send(roles.theirs)).toEqual(unknown)
    await inTransaction(async (run) => {
      await run('SELECT id FROM roles WHERE id = $1 FOR UPDATE', [roles.theirs])
      expect(await send(roles.theirs)).toEqual(unknown)
    })
    expect(await stored(roles.theirs)).toEqual(before)
    await reset(roles.theirs)
  })

  it('is taken on the delegation page only when it belongs here', async () => {
    for (const actor of ['delegate', 'aAdmin'] as const) {
      const take = async (role: string) => {
        const reply = await fx.call(actor, 'POST', `/api/admin/role-delegation/users/${member}/roles/unassign`, { body: { roleId: role } })
        return { ...said(reply), text: reply.text.replaceAll(role, 'the role') }
      }
      const held = [roles.ours, roles.theirs]
      for (const role of held) {
        await reset(role)
        await q('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [member, role])
      }
      const unknown = await take(roles.unknown)
      expect(unknown).toMatchObject(NOT_HERE)
      expect(await take(roles.theirs)).toEqual(unknown)
      expect((await take(roles.ours)).status).toBe(200)
      expect(await Promise.all(held.map(async role => (await stored(role)).holders))).toEqual([0, 1])
      await reset(roles.theirs)
    }
  })

  it('is listed only where it belongs', async () => {
    for (const role of Object.values(roles)) await reset(role)
    await q('UPDATE roles SET approval_usable = true WHERE id = ANY($1::text[])', [Object.values(roles)])
    const lists = async (paths: ReadonlyArray<[actor: ActorKey, path: string, strict: ReadonlyArray<keyof typeof roles>]>): Promise<void> => {
      for (const [actor, path, expected] of paths) {
        const listed = async (): Promise<string[]> => {
          const reply = await fx.call(actor, 'GET', path)
          expect(reply.status, reply.text).toBe(200)
          return Object.entries(roles).filter(([, role]) => reply.text.includes(role)).map(([kind]) => kind)
        }
        expect.soft(await listed(), `${actor} ${path}`).toEqual(expected)
        expect.soft(await compatibility(listed), `compatibility ${actor} ${path}`).toEqual(['ours', 'theirs', 'nobodys'])
      }
    }
    await lists([
      ['delegate', MEMBERS, ['ours']], ['aAdmin', MEMBERS, ['ours', 'nobodys']],
      ['aMember', '/api/roles?pageSize=200', ['ours']], ['aAdmin', '/api/roles?pageSize=200', ['ours', 'nobodys']], ['aAdmin', '/api/admin/roles', ['ours', 'nobodys']],
      ['delegate', '/api/admin/role-delegation/summary', ['ours']], ['aAdmin', '/api/admin/role-delegation/summary', ['ours', 'nobodys']],
      ['delegate', `/api/admin/role-delegation/users/${member}/access`, ['ours']],
      ['aAdmin', `/api/admin/role-delegation/users/${member}/access`, ['ours', 'nobodys']],
      ['aMember', '/api/approval-templates/directory/roles', ['ours']], ['aMember', '/api/approval-templates/directory/formula-roles', ['ours']],
    ])
    // A sheet is offered only to roles that open the tables at all.
    await q("INSERT INTO role_permissions (role_id, permission_code) SELECT id, 'multitable:read' FROM roles WHERE id = ANY($1::text[])", [Object.values(roles)])
    const candidates = `/api/multitable/sheets/${fx.objects.a.ids.sheet}/permission-candidates?q=stock-prep_c_&limit=50`
    await lists([['aMember', candidates, ['ours']], ['aAdmin', candidates, ['ours', 'nobodys']]])
    // The page is the same for the organization as before, the number of roles included.
    const [page, before] = [await fx.call('aMember', 'GET', '/api/roles'), await compatibility(() => fx.call('aMember', 'GET', '/api/roles'))]
    const others = await q("SELECT count(*)::int AS n FROM roles r LEFT JOIN role_home_org o ON o.role_id = r.id WHERE r.id LIKE 'stock-prep\\_c\\_%' AND o.org_id IS DISTINCT FROM $1", [fx.orgs.a])
    expect(before.data.data.total - page.data.data.total).toBe(others[0].n)
    for (const role of Object.values(roles)) await reset(role)
  })

  it('is named in the preview of an approval only where it belongs', async () => {
    const used = [roles.ours, roles.theirs]
    for (const role of used) await reset(role)
    await q('UPDATE roles SET approval_usable = true WHERE id = ANY($1::text[])', [used])
    // The member holds both roles, including an old grant from the other organization.
    // A role nobody holds would be skipped before the owner check, so could not prove it.
    await q('INSERT INTO user_roles (user_id, role_id) SELECT $1, unnest($2::text[])', [member, used])
    for (const role of used) {
      const template = await fx.call('aMember', 'POST', '/api/approval-templates', { body: {
        key: `preview-${randomUUID()}`, name: 'Preview',
        formSchema: { fields: [{ id: 'summary', type: 'text', label: 'Summary', required: true }] },
        approvalGraph: {
          nodes: [
            { key: 'start', type: 'start', name: 'Start', config: {} },
            { key: 'step', type: 'approval', name: 'Step', config: { mode: 'any', assigneeSources: [{ kind: 'static_role', roleIds: [roles.ours] }] } },
            { key: 'end', type: 'end', name: 'End', config: {} },
          ],
          edges: [{ key: 'first', source: 'start', target: 'step' }, { key: 'last', source: 'step', target: 'end' }],
        },
      } })
      expect(template.status, template.text).toBe(201)
      // Which roles one may name when a template is saved is asked elsewhere; this one names it already.
      await q('UPDATE approval_template_versions SET approval_graph = replace(approval_graph::text, $2, $3)::jsonb WHERE template_id = $1',
        [template.data.id, roles.ours, role])
      const preview = () => fx.call('aMember', 'POST', `/api/approval-templates/${template.data.id}/route-preview`, { body: { sampleFormData: { summary: 'x' } } })
      const replies = [await preview(), await compatibility(preview)]
      for (const reply of replies) expect(reply.status, reply.text).toBe(200)
      const seat = { id: role, name: 'made', assignmentType: 'role' }
      expect(replies[1].data.route[0].assignees).toEqual([seat])
      if (role === roles.ours) expect(replies[0].data.route[0].assignees).toEqual([seat])
      else expect(replies[0].data).toEqual({ route: [], truncated: true })
    }
    for (const role of used) await reset(role)
  })

  it('leaves the changes of another organization out of the recent changes of the page', async () => {
    const given = await fx.call('bAdmin', 'POST', `/api/admin/users/${fx.users.bMember}/roles/assign`, { body: { roleId: 'stock-prep_puller' } })
    expect(given.status, given.text).toBe(200)
    const entries = async (): Promise<any[]> => (await admin('GET', MEMBERS)).data.data.audit.entries
    const about = (list: any[]) => ({
      ours: list.some(entry => entry.roleId === roles.ours), theirs: list.some(entry => entry.roleId === roles.theirs),
      person: list.some(entry => entry.userId === fx.users.bMember),
    })
    expect(about(await entries())).toEqual({ ours: true, theirs: false, person: false })
    expect(about(await compatibility(entries))).toEqual({ ours: true, theirs: true, person: true })
  })

  it('counts towards the limit of its organization only', async () => {
    const filler = Array.from({ length: 100 }, (_, index) => `stock-prep_c_${(0xa0000000 + index).toString(16)}`)
    await q('INSERT INTO roles (id, name) SELECT id, id FROM unnest($1::text[]) id', [filler])
    await q('INSERT INTO role_home_org (role_id, org_id) SELECT id, $2 FROM unnest($1::text[]) id', [filler, fx.orgs.b])
    try {
      expect((await create('delegate')).status).toBe(201)
      expect(said(await create('bAdmin'))).toEqual({ status: 409, code: 'STOCK_PREP_CUSTOM_ROLE_LIMIT' })
      expect(said(await compatibility(() => create('delegate')))).toEqual({ status: 409, code: 'STOCK_PREP_CUSTOM_ROLE_LIMIT' })
    } finally {
      await q('DELETE FROM role_home_org WHERE role_id = ANY($1::text[])', [filler])
      await q('DELETE FROM roles WHERE id = ANY($1::text[])', [filler])
    }
  })

  it('is given by a platform administrator only to the people of its organization, and taken from them whoever made it', async () => {
    const send = (user: string, role: string, action: string, by: ActorKey = 'aAdmin') =>
      fx.call(by, 'POST', `/api/admin/users/${user}/roles/${action}`, { body: { roleId: role } })
    for (const role of Object.values(roles)) await reset(role)
    // The role is asked about first, so that whoever it is for, one of theirs is as unknown as one nobody has.
    expect(said(await send(fx.users.bMember, roles.theirs, 'assign'))).toEqual(NOT_HERE)
    expect(said(await send(fx.users.bMember, roles.ours, 'assign'))).toEqual(NOT_FOUND)
    expect(said(await send(fx.users.bMember, roles.ours, 'assign', 'bAdmin'))).toEqual(NOT_HERE)
    expect((await send(fx.users.bMember, roles.theirs, 'assign', 'bAdmin')).status).toBe(200)
    await q('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [member, roles.theirs])
    expect((await send(member, roles.theirs, 'unassign')).status).toBe(200)
    expect((await stored(roles.theirs)).holders).toBe(1)
    await reset(roles.theirs)
    const several = (role: string) => admin('POST', '/api/admin/users/batch/update', { items: [{ userId: member, roleId: role }] })
    for (const role of [roles.theirs, roles.unknown]) {
      expect((await several(role)).data.data.results[0]).toMatchObject({ ok: false, code: 'ROLE_NOT_FOUND', message: '角色不存在' })
    }
    expect((await stored(roles.theirs)).holders).toBe(0)
    expect((await several(roles.ours)).data.data.results[0]).toMatchObject({ ok: true })
    expect((await stored(roles.ours)).holders).toBe(1)
  })

  describe('in the role catalogue', () => {
    const catalogue = (method: string, role: string, body?: object, actor: ActorKey = 'aAdmin') => method === 'POST'
      ? fx.call(actor, 'POST', '/api/roles', { body: { id: role, ...body } }) : fx.call(actor, method, `/api/roles/${role}`, { body })
    const trail = async (role: string) => (await q(`SELECT action, action_details, org_id, org_attribution FROM audit_logs
      WHERE resource_type = 'role' AND resource_id = $1 ORDER BY created_at, id`, [role])).map(row => JSON.stringify(row).replaceAll(role, '<role>'))
    /** What the page says it read of the role: a change of the codes of a role of the stock preparation has to. */
    const READ = { expectedPermissions: ['stock-prep:read'] }
    const changes: Record<string, { ask: (role: string) => Promise<Reply>; refusal: { status: number; code?: string } }> = {
      'another name': { ask: role => catalogue('PUT', role, { name: 'Renamed' }), refusal: NOT_FOUND },
      'other codes': { ask: role => catalogue('PUT', role, { permissions: ['approvals:read'], ...READ }), refusal: NOT_FOUND },
      'the codes it had when it was read': { ask: role => catalogue('PUT', role, { permissions: [], ...READ, expectedUpdatedAt: '2020-01-01T00:00:00.000Z' }), refusal: NOT_FOUND },
      'a code nobody knows': { ask: role => catalogue('PUT', role, { permissions: ['no:such'], ...READ }), refusal: NOT_FOUND },
      'codes, without those it had': { ask: role => catalogue('PUT', role, { permissions: [] }), refusal: { status: 409, code: 'ROLE_MODIFIED' } },
      'one code more': { ask: role => catalogue('POST', role, { permissions: ['approvals:read'] }), refusal: { status: 409, code: 'ROLE_ID_RESERVED' } },
      'nothing at all': { ask: role => catalogue('POST', role), refusal: { status: 409, code: 'ROLE_ID_RESERVED' } },
      'a deletion': { ask: role => catalogue('DELETE', role), refusal: { status: 200, code: undefined } },
      'a list of who holds it': { ask: role => admin('GET', `/api/admin/roles/${role}/members`), refusal: { status: 404, code: 'ROLE_NOT_FOUND' } },
    }
    const held = async (role: string) => {
      await reset(role)
      await q('DELETE FROM audit_logs WHERE resource_type = $1 AND resource_id = $2', ['role', role])
      if (role !== roles.unknown) await q('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [fx.users.bMember, role])
    }

    it.each(Object.keys(changes))('one of another organization is asked for %s like one nobody has', async (what) => {
      const { ask, refusal } = changes[what]!
      for (const role of [roles.theirs, roles.unknown]) await held(role)
      const before = await stored(roles.theirs)
      const [theirs, unknown] = [await ask(roles.theirs), await ask(roles.unknown)]
      expect(said(theirs), theirs.text).toEqual(refusal)
      expect(theirs.text.replaceAll(roles.theirs, '<role>')).toBe(unknown.text.replaceAll(roles.unknown, '<role>'))
      expect(await stored(roles.theirs)).toEqual(before)
      expect(await trail(roles.theirs)).toEqual(await trail(roles.unknown))
      expect(await q('SELECT id FROM roles WHERE id = $1', [roles.unknown])).toEqual([])
    })

    it('one of theirs is not waited for while it is changed there', async () => {
      await held(roles.theirs)
      const other = await fx.db.connect()
      try {
        await other.query('BEGIN')
        await other.query('SELECT id FROM roles WHERE id = $1 FOR UPDATE', [roles.theirs])
        for (const [what, { ask, refusal }] of Object.entries(changes)) {
          const answer = await Promise.race([ask(roles.theirs), new Promise<undefined>(done => setTimeout(done, 3_000, undefined))])
          expect.soft(answer && said(answer), what).toEqual(refusal)
        }
      } finally {
        await other.query('ROLLBACK')
        other.release()
      }
    })

    it.each(['another name', 'other codes', 'one code more', 'a deletion'])('one that turns out to be theirs while the request waits for it is asked for %s in vain', async (what) => {
      const { ask, refusal } = changes[what]!
      const role = `stock-prep_c_${randomUUID().slice(0, 8)}`
      await q("INSERT INTO roles (id, name) VALUES ($1, 'made')", [role])
      await held(role)
      const other = await fx.db.connect()
      try {
        await other.query('BEGIN')
        await other.query('SELECT id FROM roles WHERE id = $1 FOR UPDATE', [role])
        await other.query('INSERT INTO role_home_org (role_id, org_id) VALUES ($1, $2)', [role, fx.orgs.b])
        const before = await stored(role)
        const asked = ask(role)
        for (let i = 0; i < 300 && (await q("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).length === 0; i++) {
          await new Promise(done => setTimeout(done, 20))
        }
        await other.query('COMMIT')
        expect(said(await asked)).toEqual(refusal)
        expect(await stored(role)).toEqual(before)
      } finally {
        await other.query('ROLLBACK')
        other.release()
      }
    })

    it('ours, one nobody made and one of the deployment are changed as before, and all of them in compatibility mode', async () => {
      const common = `catalogue_${suffix}`
      const change = async (role: string, actor: ActorKey) => {
        const more = await catalogue('POST', role, { name: 'Made', permissions: ['approvals:read'] }, actor)
        const replies = [more, await catalogue('PUT', role, { name: 'Changed', permissions: ['approvals:write'], expectedPermissions: (await stored(role)).codes }, actor)]
        return [replies.map(reply => reply.status), (({ name, codes }) => ({ name, codes }))(await stored(role))]
      }
      const changed = [[200, 200], { name: 'Changed', codes: ['approvals:write'] }]
      for (const role of [common, roles.ours, roles.nobodys]) expect.soft(await change(role, 'aAdmin'), role).toEqual(changed)
      expect((await admin('GET', `/api/admin/roles/${roles.ours}/members`)).status).toBe(200)
      expect.soft(await change(roles.theirs, 'bAdmin')).toEqual(changed)
      const made = `stock-prep_c_${randomUUID().slice(0, 8)}`
      for (const role of [made, roles.theirs]) expect.soft(await compatibility(() => change(role, 'aAdmin')), role).toEqual(changed)
      for (const role of [made, common]) expect.soft((await compatibility(() => catalogue('DELETE', role))).status).toBe(200)
      for (const role of [roles.ours, roles.nobodys, roles.theirs]) {
        await reset(role)
        await q("INSERT INTO role_permissions (role_id, permission_code) VALUES ($1, 'stock-prep:read') ON CONFLICT DO NOTHING", [role])
      }
    })
  })

  it('is told from one nobody has by no way a platform administrator can name it', async () => {
    for (const role of Object.values(roles)) await reset(role)
    const assign = (user: string, more: object = {}) => (role: string) => admin('POST', `/api/admin/users/${user}/roles/assign`, { roleId: role, ...more })
    const several = (item: object, dryRun: boolean) => (role: string) => admin('POST', '/api/admin/users/batch/update', { items: [{ ...item, roleId: role }], dryRun })
    const born = (more: object) => (role: string) => admin('POST', '/api/admin/users', { name: 'Born', email: `${suffix}-never@s2a.test`, password: PASSWORD, roleId: role, ...more })
    const ways: Record<string, (role: string) => Promise<Reply>> = {
      'given to one of ours': assign(member), 'given to one of theirs': assign(fx.users.bMember), 'given to nobody': assign(randomUUID()),
      // The time of the last change of a role is compared only for a role one may name.
      'given to one of ours, as it was last seen': assign(member, { expectedUpdatedAt: '2020-01-01T00:00:00.000Z' }),
      'given in a batch': several({ userId: member }, false), 'given in a batch that only looks': several({ userId: member }, true),
      'given in a batch with a name, which only looks': several({ userId: member, name: 'Renamed' }, true),
      'for a new account': born({}), 'for a new account with the namespace of the role': born({ admissionNamespaces: ['stock-prep'] }),
      // What does not follow from the codes of a role is refused in words that would say which codes those are.
      'for a new account with another namespace': born({ admissionNamespaces: ['attendance'] }),
    }
    const told: string[] = []
    for (const [way, ask] of Object.entries(ways)) {
      const [theirs, unknown] = [await ask(roles.theirs), await ask(roles.unknown)]
      const words = (reply: Reply, role: string) => [reply.status, reply.text.replaceAll(role, '<role>')]
      if (JSON.stringify(words(theirs, roles.theirs)) !== JSON.stringify(words(unknown, roles.unknown))) told.push(`${way}: ${theirs.status} ${theirs.code ?? theirs.text.slice(0, 200)}`)
    }
    expect(told).toEqual([])
    expect((await stored(roles.theirs)).holders).toBe(0)
    // Ours is known in each of them.
    expect((await several({ userId: member }, true)(roles.ours)).data.data.results[0]).toMatchObject({ ok: true, code: 'DRY_RUN' })
    expect(said(await assign(member, { expectedUpdatedAt: '2020-01-01T00:00:00.000Z' })(roles.ours))).toEqual({ status: 409, code: 'ROLE_MODIFIED' })
    expect(said(await born({ admissionNamespaces: ['attendance'] })(roles.ours)).status).toBe(400)
  })

  it('is no role for a new account of another organization', async () => {
    const born = async (role: string, extra: Record<string, unknown> = {}, actor: 'aAdmin' | 'bAdmin' = 'aAdmin') => {
      const email = `${randomUUID()}@s2a.test`
      const reply = await fx.call(actor, 'POST', '/api/admin/users', { body: { name: 'Born', email, password: PASSWORD, roleId: role, ...extra } })
      return { ...said(reply), accounts: (await q('SELECT id FROM users WHERE email = $1', [email])).length, text: reply.text }
    }
    const unknown = await born(roles.unknown, { attendanceOrgId: fx.orgs.a })
    expect(unknown).toMatchObject({ ...NOT_HERE, accounts: 0 })
    expect(await born(roles.theirs, { attendanceOrgId: fx.orgs.a })).toEqual(unknown)
    // Without an organization named it is the one of the session.
    expect(await born(roles.theirs)).toEqual(unknown)
    expect(await born(roles.ours)).toMatchObject({ status: 200, accounts: 1 })
    // The other organization has an administrator in use: its accounts are made there, and named from here nobody has it. That
    // is said before the role is looked up, whichever role it is, or the role would tell the two apart.
    const nowhere = `nowhere-${suffix}`
    for (const role of [...Object.values(roles), 'stock-prep_puller']) {
      for (const more of [{}, { admissionNamespaces: ['attendance'] }]) {
        const answers = [await born(role, { attendanceOrgId: fx.orgs.b, ...more }), await born(role, { attendanceOrgId: nowhere, ...more })]
        expect.soft(answers[0], role).toMatchObject({ status: 404, code: 'ATTENDANCE_ORG_NOT_FOUND', accounts: 0 })
        expect.soft(answers[1], role).toEqual(answers[0])
      }
    }
    expect(await born(roles.theirs, {}, 'bAdmin')).toMatchObject({ status: 200, accounts: 1 })
    expect(await compatibility(() => born(roles.theirs))).toMatchObject({ status: 200, accounts: 1 })

    const several = async (role: string) => {
      const email = `${randomUUID()}@s2a.test`
      const reply = await admin('POST', '/api/admin/users/batch/create', { items: [{ name: 'Born', email, roleId: role }] })
      const { ok, code, message } = reply.data.data.results[0]
      return { ok, code, message, accounts: (await q('SELECT id FROM users WHERE email = $1', [email])).length }
    }
    // A batch names no organization: its accounts are of the session's.
    for (const role of [roles.theirs, roles.unknown]) {
      expect(await several(role)).toEqual({ ok: false, code: 'ROLE_NOT_FOUND', message: '角色不存在', accounts: 0 })
    }
    expect(await several(roles.ours)).toMatchObject({ ok: true, accounts: 1 })
    expect(await compatibility(() => several(roles.theirs))).toMatchObject({ ok: true, accounts: 1 })
  })

  it('is not given by the synchronisation of another organization', async () => {
    const { __directorySyncInternalsForTests: sync } = await import('../../src/directory/directory-sync')
    const given = () => inTransaction(async (run) => {
      await sync.syncProjectedDepartmentMemberGroupsInTransaction({ query: run } as never,
        [{ externalDepartmentId: suffix, name: `Projected ${suffix}`, marker: `dingtalk-sync-group:${suffix}`, memberUserIds: [member] }],
        { orgId: fx.orgs.a, defaultRoleIds: [roles.ours, roles.theirs, roles.nobodys, 'stock-prep_puller'], defaultNamespaces: ['stock-prep'], heldUserIds: new Set([member]) }, 'system:test')
      return (await run('SELECT role_id FROM user_roles WHERE user_id = $1 ORDER BY role_id', [member])).rows.map((row: { role_id: string }) => row.role_id)
    })
    for (const role of Object.values(roles)) await reset(role)
    expect(await given()).toEqual([roles.ours, 'stock-prep_puller'].sort())
    expect(await compatibility(given)).toEqual([roles.ours, roles.theirs, roles.nobodys, 'stock-prep_puller'].sort())

    const { createDirectoryIntegration } = await import('../../src/directory/directory-sync')
    const configured = (role: string) => createDirectoryIntegration({
      name: `Other ${suffix}`, corpId: `corp-${suffix}`, appKey: 'key', appSecret: 'secret', rootDepartmentId: '1', status: 'inactive',
      memberGroupDefaultRoleIds: [role], memberGroupDefaultNamespaces: ['stock-prep'],
    } as never, { orgId: fx.orgs.a }).then(() => 'created', (error: Error) => error.message.replaceAll(role, 'the role'))
    const refused = await configured(roles.unknown)
    expect(refused).toContain('the role')
    expect(await configured(roles.theirs)).toBe(refused)
  })

  it('is not attached to a sheet of another organization by the server either', async () => {
    const { grantStockPreparationProjectSheetRoleWrite } = await import('../../src/services/stock-preparation-project-sheet-grants')
    const { grantStockPreparationOverviewRoleRead } = await import('../../src/services/stock-preparation-overview-grants')
    const { StockPreparationFieldPermissionsService } = await import('../../src/services/stock-preparation-field-permissions')
    const { STOCK_PREPARATION_PROJECT_OVERVIEW_SYSTEM_KIND } = await import('../../src/multitable/stock-preparation-overview-contract')
    const { tenantContext } = await import('../../src/db/sharding/tenant-context')
    const { sheet: sheetId, field: fieldId } = fx.objects.a.ids
    const asked = new StockPreparationFieldPermissionsService({
      pool: { transaction: (work: (tx: { query: unknown }) => Promise<unknown>) => inTransaction(run => work({ query: run })) } as never,
    })
    const ports: Record<string, (role: string) => Promise<unknown>> = {
      'a project sheet': role => inTransaction(run => grantStockPreparationProjectSheetRoleWrite(run, { sheetId, roleIds: [role], actorId: null })),
      'the overview': role => inTransaction(async (run) => {
        await run('UPDATE meta_sheets SET system_kind = $2 WHERE id = $1', [sheetId, STOCK_PREPARATION_PROJECT_OVERVIEW_SYSTEM_KIND])
        return grantStockPreparationOverviewRoleRead(run, { sheetId, roleIds: [role], actorId: null })
      }),
      'the columns': role => tenantContext.run(fx.orgs.a, () => asked.applyRoleWriteScopes({ sheetId, entries: [{ fieldId, roleId: role }] })),
      'the check before': async (role) => {
        const { missing } = await tenantContext.run(fx.orgs.a, () => asked.findMissingRoleIds({ roleIds: [role] }))
        if (missing.length > 0) throw Object.assign(new Error(missing.join()), { code: 'MISSING' })
      },
    }
    for (const [port, attach] of Object.entries(ports)) {
      const answer = (role: string) => attach(role).then(() => 'attached', (error: { code?: string; reason?: string }) => String(error.code ?? error.reason))
      const refused = await answer(roles.unknown)
      expect.soft(refused, port).toMatch(/ROLE_NOT_FOUND|MISSING/)
      expect.soft(await answer(roles.theirs), port).toBe(refused)
      for (const role of [roles.ours, roles.nobodys]) expect.soft(await answer(role), port).toBe('attached')
      expect.soft(await compatibility(() => answer(roles.theirs)), port).toBe('attached')
    }
  })

  it('does not reach a copy of a sheet another organization\'s role is attached to', async () => {
    const source = fx.objects.mover.ids.sheet
    for (const [role, status] of [[roles.theirs, 422], [roles.ours, 201]] as const) {
      const name = `copy ${randomUUID()}`
      await q(`INSERT INTO spreadsheet_permissions (sheet_id, subject_type, subject_id, perm_code) VALUES ($1, 'role', $2, 'spreadsheet:read')`, [source, role])
      try {
        const reply = await admin('POST', `/api/multitable/sheets/${source}/copy`, { name, withData: false, permissionMode: 'inherit' })
        expect(reply.status, reply.text).toBe(status)
        expect(await q('SELECT id FROM meta_sheets WHERE name = $1', [name])).toHaveLength(status === 201 ? 1 : 0)
      } finally {
        await reset(role)
      }
    }
  })

  it('is refused among the rights a copy finds only while it exists and is not this organization\'s', async () => {
    const { assertPermissionSubjects } = await import('../../src/multitable/permission-principals')
    const answer = (roleId: string, platformAdmin: boolean, stored: boolean) => inTransaction(run =>
      assertPermissionSubjects(run, { sheetId: fx.objects.a.ids.sheet }, [{ subjectType: 'role', subjectId: roleId }], platformAdmin, stored))
      .then(() => 'taken', (error: { code?: string }) => String(error.code))
    const no = 'PRINCIPAL_NOT_IN_ORG'
    // Named now: by a platform administrator, by somebody else. Found by a copy: the same two.
    const answers = {
      [roles.ours]: ['taken', 'taken', 'taken', 'taken'],
      [roles.theirs]: [no, no, no, no],
      [roles.nobodys]: ['taken', no, 'taken', no],
      [roles.unknown]: [no, no, 'taken', 'taken'],
      'stock-prep_puller': ['taken', 'taken', 'taken', 'taken'],
    }
    for (const [roleId, expected] of Object.entries(answers)) {
      const all = async () => [await answer(roleId, true, false), await answer(roleId, false, false), await answer(roleId, true, true), await answer(roleId, false, true)]
      expect.soft(await all(), roleId).toEqual(expected)
      expect.soft(await compatibility(all), roleId).toEqual(['taken', 'taken', 'taken', 'taken'])
    }
  })

  describe('the migration', () => {
    /** Every made role of the scratch database is replaced; nothing is kept. `ran` is what has been run. */
    const attempt = async (work: (trx: any, ran: CompiledQuery[]) => Promise<void>): Promise<void> => {
      const ran: CompiledQuery[] = []
      const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: fx.db }), log: (event) => { ran.push(event.query) } })
      const undone = new Error('undone')
      await expect(db.transaction().execute(async (trx) => {
        await sql`DELETE FROM role_home_org`.execute(trx)
        await sql`DELETE FROM roles WHERE id LIKE 'stock-prep\\_c\\_%'`.execute(trx)
        await work(trx, ran)
        throw undone
      })).rejects.toBe(undone)
    }
    const asReplica = async (trx: any, work: () => Promise<unknown>): Promise<void> => {
      await sql`SET LOCAL session_replication_role = replica`.execute(trx)
      await work()
      await sql`SET LOCAL session_replication_role = origin`.execute(trx)
    }
    /** The organization stored for each made role, by the last digit of its id. */
    const filled = async (trx: any): Promise<Record<string, string>> => Object.fromEntries(
      (await sql<{ role_id: string; org_id: string }>`SELECT role_id, org_id FROM role_home_org`.execute(trx)).rows
        .map((row) => [row.role_id.replace('stock-prep_c_0000000', ''), row.org_id]))
    const role = async (trx: any, id: string, holders: string[], maker?: string): Promise<void> => {
      await sql`INSERT INTO roles (id, name) VALUES (${id}, ${id})`.execute(trx)
      for (const holder of holders) await sql`INSERT INTO user_roles (user_id, role_id) VALUES (${holder}, ${id})`.execute(trx)
      if (maker) await sql`INSERT INTO audit_logs (event_type, event_category, event_severity, action, resource_type, resource_id, action_details)
        VALUES ('CREATE', 'test', 'info', 'create', 'role', ${id}, ${JSON.stringify({ adminUserId: maker })}::jsonb)`.execute(trx)
    }

    it('takes the home of the maker while no holder has another one or none, else nothing; and can be taken back', () => attempt(async (trx) => {
      await migration.down(trx)
      const { aMember, bMember, bAdmin, aAdmin, noOrg } = fx.users
      await role(trx, 'stock-prep_c_00000001', [aMember, aAdmin], aAdmin)
      await role(trx, 'stock-prep_c_00000002', [aMember, bMember], bAdmin)
      await role(trx, 'stock-prep_c_00000003', [aMember])
      await role(trx, 'stock-prep_c_00000004', [], aAdmin)
      await role(trx, 'stock-prep_c_00000005', [])
      await role(trx, 'stock-prep_c_00000006', [aMember, noOrg], aAdmin)
      await role(trx, 'stock-prep_c_00000007', [aMember], bAdmin)
      await role(trx, 'stock-prep_c_00000008', [aMember], noOrg)
      await role(trx, `stock-prep_${suffix}`, [aMember], aAdmin)
      const expected = { 1: fx.orgs.a, 4: fx.orgs.a }
      await migration.up(trx)
      expect(await filled(trx)).toEqual(expected)
      await migration.down(trx)
      await migration.up(trx)
      expect(await filled(trx)).toEqual(expected)
    }))

    it('takes nothing from the home of somebody who was in another organization too', () => attempt(async (trx) => {
      await migration.down(trx)
      const { aMember, aAdmin, bMember, bAdmin } = fx.users
      for (const user of [aMember, aAdmin]) {
        await sql`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES (${user}, ${fx.orgs.b}, FALSE)`.execute(trx)
      }
      await role(trx, 'stock-prep_c_00000001', [], aAdmin)
      await role(trx, 'stock-prep_c_00000002', [aMember], bAdmin)
      await role(trx, 'stock-prep_c_00000003', [bMember], bAdmin)
      await migration.up(trx)
      expect(await filled(trx)).toEqual({ 3: fx.orgs.b })
    }))

    it('takes the only organization there is, also for a role nobody holds', () => attempt(async (trx) => {
      await migration.down(trx)
      await role(trx, 'stock-prep_c_00000001', [])
      await asReplica(trx, () => sql`DELETE FROM orgs WHERE org_id <> ${fx.orgs.a}`.execute(trx))
      await migration.up(trx)
      expect(await filled(trx)).toEqual({ 1: fx.orgs.a })
    }))

    // The audit log may be the largest table of a deployment, and every pending migration waits for this one.
    it('does not ask the audit log while there is one organization', () => attempt(async (trx) => {
      await migration.down(trx)
      const reads = async (): Promise<number> => Number((await sql<{ n: string }>`
        SELECT sum(s.seq_scan + COALESCE(s.idx_scan, 0)) AS n FROM pg_stat_xact_user_tables s
          JOIN pg_inherits i ON i.inhrelid = s.relid WHERE i.inhparent = 'audit_logs'::regclass`.execute(trx)).rows[0].n)
      const readsOf = async (step: (trx: any) => Promise<void>): Promise<number> => {
        const before = await reads()
        await step(trx)
        return await reads() - before
      }
      await role(trx, 'stock-prep_c_00000001', [fx.users.aMember], fx.users.aAdmin)
      expect(await readsOf(migration.up)).toBeGreaterThan(0)
      await migration.down(trx)
      await asReplica(trx, () => sql`DELETE FROM orgs WHERE org_id <> ${fx.orgs.a}`.execute(trx))
      expect([await readsOf(migration.up), await readsOf(migration.down)]).toEqual([0, 0])
    }))

    it('runs within the bounds of a migration and puts back the ones it found', () => attempt(async (trx, ran) => {
      await sql`SELECT set_config('lock_timeout', '3s', true), set_config('statement_timeout', '42s', true)`.execute(trx)
      for (const step of [migration.down, migration.up]) {
        ran.length = 0
        await step(trx)
        const set = ran.flatMap((query, at) => query.sql.includes('set_config') ? [[at, ...query.parameters]] : [])
        expect(set).toEqual([[1, '5s', '5min'], [ran.length - 1, '3s', '42s']])
      }
    }))

    it.each([
      ['an organization could not be told again', async (trx: any) => {
        await role(trx, 'stock-prep_c_00000006', [])
        await sql`INSERT INTO role_home_org (role_id, org_id) VALUES ('stock-prep_c_00000006', ${fx.orgs.b})`.execute(trx)
      }],
      ['a role was deleted that has an organization stored', async (trx: any) => {
        await role(trx, 'stock-prep_c_00000006', [], fx.users.aAdmin)
        await sql`INSERT INTO role_home_org (role_id, org_id) VALUES ('stock-prep_c_00000006', ${fx.orgs.a})`.execute(trx)
        await sql`DELETE FROM roles WHERE id = 'stock-prep_c_00000006'`.execute(trx)
      }],
      ['isolation is in force', (trx: any) => asReplica(trx,
        () => sql`UPDATE org_isolation_rules SET mode = 'enforcing' WHERE rule = 'isolation'`.execute(trx))],
    ])('is not taken back when %s', (_when, arrange) => attempt(async (trx) => {
      await arrange(trx)
      await sql`SAVEPOINT before`.execute(trx)
      await expect(migration.down(trx)).rejects.toMatchObject({ code: '55000' })
      await sql`ROLLBACK TO before`.execute(trx)
    }))
  })
})
