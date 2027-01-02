/**
 * Whom and what an approval may name: people, roles, member groups, departments and sheets of its own organization.
 *
 * Two organizations share the server. `left` worked in the first one and works in the second one now; the templates that
 * name them were published before that. Requests go over HTTP. What no request starts, a time limit or somebody's
 * departure, runs on the service the way its timer starts it.
 */
import { CANCEL_ROUND_TEMPLATE_ID } from '../../src/db/seeds/approval-cancel-round-published-definition'
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'

const mode = vi.hoisted(() => ({ strict: true }))
vi.mock('../../src/org/multi-org-mode', async (original) => ({
  ...await original<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))
vi.mock('../../src/integrations/dingtalk/client', async (original) => {
  const actual = await original<typeof import('../../src/integrations/dingtalk/client')>()
  const { fakeDingTalkClient } = await import('../org-isolation/entry-points/fake-dingtalk')
  return { ...actual, ...fakeDingTalkClient(() => new actual.DingTalkBusinessError('test', null)) }
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('approval-principals-org.db.test.ts requires DATABASE_URL')

type Kind = 'person' | 'role' | 'member group' | 'department' | 'sheet'
/** What a template has besides the ordinary: the settings of its only step, or all its steps, and further form fields. */
interface Parts { config?: object; nodes?: object[]; fields?: object[]; visibilityScope?: object }

const TABLES = [
  'approval_templates', 'approval_template_versions', 'approval_published_definitions', 'approval_instances', 'approval_assignments',
  'approval_records', 'approval_rounds', 'approval_delegations', 'approval_form_drafts', 'multitable_record_approval_submissions', 'automation_rules',
]
const CODES: Record<Kind, string> = {
  person: 'PRINCIPAL_NOT_IN_ORG', role: 'PRINCIPAL_NOT_IN_ORG', 'member group': 'PRINCIPAL_NOT_IN_ORG',
  department: 'CROSS_ORG_REFERENCE', sheet: 'CROSS_ORG_REFERENCE',
}

const node = (config: object, key = 'approve', type = 'approval') => ({ key, type, name: key, config })
const people = (...userIds: string[]) => ({ assigneeSources: [{ kind: 'static_user', userIds }], approvalMode: 'all' })
const source = (kind: string, more: object = {}) => ({ assigneeSources: [{ kind, ...more }], approvalMode: 'all' })
const substitute = (fallback: object) => ({
  ...source('dept_head_at_level', { level: 9 }), emptyAssigneePolicy: 'designated', emptyAssigneeFallback: fallback,
})
const copy = (targetType: string, ...targetIds: string[]) => node({ targetType, targetIds }, `copy-${targetType}`, 'cc')
const graph = (nodes: object[]) => {
  const all = [node({}, 'start', 'start'), ...nodes, node({}, 'end', 'end')] as Array<{ key: string }>
  return { nodes: all, edges: all.slice(1).map((target, at) => ({ key: `e${at}`, source: all[at]!.key, target: target.key })) }
}

describe.skipIf(!url)('whom and what an approval of one of two organizations may name', () => {
  let fx: MultiOrgFixture
  const root = '/api/approval-templates'
  const tag = randomUUID().slice(0, 8)
  const [boss, head, top, left] = ['boss', 'head', 'top', 'left'].map(name => `apo-${name}-${tag}`) as [string, string, string, string]
  const made = () => `stock-prep_c_${randomUUID().slice(0, 8)}`
  /** One of each kind that belongs to the first organization, and one that belongs to the second. */
  const own: Record<Kind, string> = { person: boss, role: made(), 'member group': randomUUID(), department: randomUUID(), sheet: '' }
  const foreign: Record<Kind, string> = { person: '', role: made(), 'member group': randomUUID(), department: randomUUID(), sheet: '' }
  const nothing: Record<Kind, string> = {
    person: `apo-nobody-${tag}`, role: made(), 'member group': randomUUID(), department: randomUUID(), sheet: `sheet_${randomUUID()}`,
  }
  /** A role of the first organization that only `left` holds. */
  const vacant = made()
  /** A role that stands in an account only. */
  const trade = `apo-trade-${tag}`

  const q = async (sql: string, params?: unknown[]): Promise<any[]> => (await fx.db.query(sql, params)).rows
  const member = (user: string, org: string, active: boolean) => q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, $3)
    ON CONFLICT (user_id, org_id) DO UPDATE SET is_active = EXCLUDED.is_active`, [user, org, active])
  /** Runs while `left` is still, or again, a member of the first organization. */
  const whileHere = async <T>(run: () => Promise<T>): Promise<T> => {
    await member(left, fx.orgs.a, true)
    try { return await run() } finally { await member(left, fx.orgs.a, false) }
  }
  const inCompatibilityMode = async (run: () => Promise<void>) => {
    mode.strict = false
    try { await run() } finally { mode.strict = true }
  }

  /** Units of an organization with their heads, and people with the unit they lead and the one they belong to. */
  async function directory(org: 'a' | 'b', units: Array<[string, string, string | null, string?]>, staff: Array<[string, string, string | null]>) {
    const integration = fx.objects[org].ids.integration
    const ids = Object.fromEntries(units.map(([name, id]) => [name, id]))
    for (const [name, id, parent, leader] of units) {
      await q(`INSERT INTO directory_departments (id, integration_id, external_department_id, external_parent_department_id, name, is_active, raw)
        VALUES ($1, $2, $3, $4, $3, true, $5)`, [id, integration, name, parent, JSON.stringify({ dept_manager_userid_list: leader ? [leader] : [] })])
    }
    for (const [user, unit, leads] of staff) {
      const [{ id }] = await q(`INSERT INTO directory_accounts (integration_id, corp_id, external_user_id, external_key, name, raw)
        SELECT id, corp_id, $2, $2, $2, $3 FROM directory_integrations WHERE id = $1 RETURNING id`,
      [integration, user, JSON.stringify(leads ? { leader_in_dept: [{ dept_id: leads, leader: true }] } : {})])
      await q(`INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy) VALUES ($1, $2, 'linked', 'manual')`, [id, user])
      for (const name of new Set([unit, leads ?? unit])) {
        await q('INSERT INTO directory_account_departments (directory_account_id, directory_department_id, is_primary) VALUES ($1, $2, $3)', [id, ids[name], name === unit])
      }
    }
  }

  beforeAll(async () => {
    fx = await createMultiOrgFixture(url!)
    Object.assign(own, { sheet: fx.objects.a.ids.sheet })
    Object.assign(foreign, { person: fx.users.bMember, sheet: fx.objects.b.ids.sheet })
    for (const id of [boss, head, top, left]) {
      await q(`INSERT INTO users (id, username, email, name, password_hash, role, is_active, activation_status)
        VALUES ($1, $1, $1 || '@example.test', $1, 'x', 'user', true, 'activated')`, [id])
      await member(id, fx.orgs.a, id !== left)
    }
    await member(left, fx.orgs.b, true)
    for (const [id, org] of [[own.role, fx.orgs.a], [vacant, fx.orgs.a], [foreign.role, fx.orgs.b]]) {
      await q('INSERT INTO roles (id, name) VALUES ($1, $1)', [id])
      await q('INSERT INTO role_home_org (role_id, org_id) VALUES ($1, $2)', [id, org])
    }
    await q('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2), ($3, $4)', [boss, own.role, left, vacant])
    for (const [kinds, org, members] of [[own, fx.orgs.a, [boss, left, fx.users.bMember]], [foreign, fx.orgs.b, [fx.users.bMember]]] as const) {
      await q('INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, $2, $3)', [kinds['member group'], `approvers-${org}`, org])
      for (const id of members) await q('INSERT INTO platform_member_group_members (group_id, user_id) VALUES ($1, $2)', [kinds['member group'], id])
    }
    await usable(fx.orgs.a, own['member group'])
    await directory('a', [['high', randomUUID(), null, head], ['low', own.department, 'high', left]],
      [[fx.users.aMember, 'low', null], [boss, 'low', null], [left, 'high', 'low'], [top, 'high', 'high'], [head, 'high', null]])
    await directory('b', [['other', foreign.department, null]], [])
    await q('UPDATE users SET role = $2 WHERE id = $1', [top, trade])
  }, 600_000)
  afterEach(async () => {
    vi.unstubAllEnvs()
    await q('DELETE FROM approval_delegations')
  })
  afterAll(async () => { await fx?.close() }, 120_000)

  const usable = (org: string, group: string) =>
    q('INSERT INTO approval_usable_member_groups (org_id, group_id, created_by) VALUES ($1, $2, $3)', [org, group, boss])
  const ok = async (actor: ActorKey, method: string, route: string, body?: unknown) => {
    const reply = await fx.call(actor, method, route, { body })
    expect(reply.status, `${method} ${route}: ${reply.text}`).toBeLessThan(300)
    return reply.data
  }
  const fields = [
    { id: 'reason', type: 'text', label: 'reason', required: true },
    { id: 'person', type: 'user', label: 'person', required: true, props: { allowSelf: true } },
  ]
  const template = ({ config = people(boss), nodes = [node(config)], fields: more = [], visibilityScope }: Parts) => {
    const key = `apo-${randomUUID()}`
    return { key, name: key, formSchema: { fields: [...fields, ...more] }, approvalGraph: graph(nodes), visibilityScope }
  }
  const make = async (parts: Parts, actor: ActorKey = 'aMember') => (await ok(actor, 'POST', root, template(parts))).id as string
  const publish = (actor: ActorKey, id: string) => fx.call(actor, 'POST', `${root}/${id}/publish`, { body: { policy: { allowRevoke: true } } })
  const published = async (parts: Parts, actor: ActorKey = 'aMember') => {
    const id = await make(parts, actor)
    const reply = await publish(actor, id)
    expect(reply.status, reply.text).toBe(200)
    return id
  }
  const formData = { reason: 'x', person: boss }
  const begin = (templateId: string, more: object = {}, actor: ActorKey = 'aMember') =>
    fx.call(actor, 'POST', '/api/approvals', { body: { templateId, formData, ...more } })
  const started = async (templateId: string, more?: object, actor?: ActorKey) => {
    const reply = await begin(templateId, more, actor)
    expect(reply.status, reply.text).toBe(201)
    return reply.data.id as string
  }
  /** Whose turn it is. */
  const seats = async (id: string) => (await q(`SELECT assignee_id FROM approval_assignments WHERE instance_id = $1 AND is_active
    ORDER BY assignee_id COLLATE "C"`, [id])).map(row => row.assignee_id as string)
  const approval = async (id: string) => (await q('SELECT status, version, org_id FROM approval_instances WHERE id = $1', [id]))[0]
  const act = async (id: string, actor: ActorKey, body: object) =>
    fx.call(actor, 'POST', `/api/approvals/${id}/actions`, { body: { version: (await approval(id)).version, comment: 'c', ...body } })
  const done = async (id: string, actor: ActorKey, body: object) => {
    const reply = await act(id, actor, body)
    expect(reply.status, reply.text).toBe(200)
  }
  /** What is stored about approvals, one sum for each table. */
  const picture = async () => Object.fromEntries(await Promise.all(TABLES.map(async table =>
    [table, (await q(`SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) AS sum FROM ${table} t`))[0].sum])))
  /** An answer without the id the request named. */
  const plain = ({ status, code, text }: Reply, id: string) => ({ status, code, text: text.replaceAll(id, '<id>') })
  /**
   * The answer to a request that names somebody or something of the other organization. It is the one to a request that
   * names nothing there is, and neither leaves a trace.
   */
  const refusal = async (what: string, there: string, none: string, ask: (id: string) => Promise<Reply>) => {
    const before = await picture()
    const [theirs, unknown] = [plain(await ask(there), there), plain(await ask(none), none)]
    expect.soft(theirs, what).toEqual(unknown)
    expect.soft(await picture(), what).toEqual(before)
    return theirs
  }
  const service = async () => new (await import('../../src/services/ApprovalProductService')).ApprovalProductService()

  const step = 'Approval node approve'
  const references: Array<readonly [what: string, place: string, kind: Kind, parts: (id: string) => Parts]> = [
    ['an approver', step, 'person', id => ({ config: people(top, id) })],
    ['an approver of the older setting', step, 'person', id => ({ config: { assigneeType: 'user', assigneeIds: [id] } })],
    ['an approving role', step, 'role', id => ({ config: source('static_role', { roleIds: [id] }) })],
    ['an approving role of the older setting', step, 'role', id => ({ config: { assigneeType: 'role', assigneeIds: [id] } })],
    ['an approving member group', step, 'member group', id => ({ config: source('user_group', { groupIds: [id] }) })],
    ['somebody the requester may choose', step, 'person', id => ({ config: source('requester_choice', { mode: 'single', scope: { type: 'members', userIds: [top, id] } }) })],
    ['a role the requester may choose from', step, 'role', id => ({ config: source('requester_choice', { mode: 'single', scope: { type: 'role', roleIds: [id] } }) })],
    ['a substitute', step, 'person', id => ({ config: substitute({ userIds: [top, id] }) })],
    ['a substitute role', step, 'role', id => ({ config: substitute({ roleIds: [id] }) })],
    ['who takes over after a time limit', step, 'person', id => ({ config: { ...people(top), timeout: { afterMinutes: 5, effect: 'transfer', transferToUserId: id } } })],
    ['somebody who handles', 'Approval node handle', 'person', id => ({ nodes: [node(people(top)), node({ assigneeSources: people(id).assigneeSources }, 'handle', 'handler')] })],
    ['somebody who gets a copy', 'Approval node copy-user', 'person', id => ({ nodes: [copy('user', top, id), node(people(top))] })],
    ['a role that gets a copy', 'Approval node copy-role', 'role', id => ({ nodes: [copy('role', id), node(people(top))] })],
    ['a member group that gets a copy', 'Approval node copy-group', 'member group', id => ({ nodes: [copy('group', id), node(people(top))] })],
    ['somebody a contact field starts with', 'Form field contact', 'person', id => ({ config: people(top), fields: [{ id: 'contact', type: 'user', label: 'contact', props: { defaultMode: 'designated', defaultUserIds: [id] } }] })],
    ['the default value of a contact field', 'Form field contact', 'person', id => ({ config: people(top), fields: [{ id: 'contact', type: 'user', label: 'contact', defaultValue: id }] })],
    ['somebody a column of contacts starts with', 'Form field rows.contact', 'person', id => ({ config: people(top), fields: [{ id: 'rows', type: 'detail', label: 'rows', columns: [{ id: 'contact', type: 'user', label: 'contact', defaultValue: id }] }] })],
    ['the department a field starts with', 'Form field unit', 'department', id => ({ fields: [{ id: 'unit', type: 'department', label: 'unit', props: { selection: 'single', display: 'leaf_only', defaultMode: 'designated', defaultDepartmentIds: [id] } }] })],
    ['the default value of a department field', 'Form field unit', 'department', id => ({ fields: [{ id: 'unit', type: 'department', label: 'unit', props: { selection: 'single', display: 'leaf_only' }, defaultValue: id }] })],
    ['the sheet of a record field', 'Form field linked', 'sheet', id => ({ fields: [{ id: 'linked', type: 'record-link', label: 'linked', props: { baseId: fx.objects[id === foreign.sheet ? 'b' : 'a'].ids.base, sheetId: id } }] })],
  ]
  /** Names something else in every stored version of a template, as one from the time before the organizations were separated may. */
  const rename = (id: string, from: string, to: string) => q(`UPDATE approval_template_versions SET approval_graph = replace(approval_graph::text, $2, $3)::jsonb,
    form_schema = replace(form_schema::text, $2, $3)::jsonb WHERE template_id = $1`, [id, from, to])
  /** Two versions of a template that name something of the own organization, and a way to name something else in both. */
  async function versions(kind: Kind, parts: (id: string) => Parts) {
    const id = await make(parts(own[kind]))
    const [{ id: first }] = await q('SELECT id FROM approval_template_versions WHERE template_id = $1', [id])
    await ok('aMember', 'PATCH', `${root}/${id}`, { approvalGraph: template(parts(own[kind])).approvalGraph })
    const naming = async (named: string, run: () => Promise<Reply>) => {
      await rename(id, own[kind], named)
      const before = await picture()
      const reply = await run()
      expect.soft(await picture()).toEqual(before)
      await rename(id, named, own[kind])
      return plain(reply, named)
    }
    const restore = async (actor: ActorKey) => {
      const [{ latest }] = await q('SELECT latest_version_id AS latest FROM approval_templates WHERE id = $1', [id])
      return fx.call(actor, 'POST', `${root}/${id}/versions/${first}/restore`, { body: { expectedLatestVersionId: latest } })
    }
    const ways = (actor: ActorKey) => Object.entries({
      publish: () => publish(actor, id), restore: () => restore(actor), clone: () => fx.call(actor, 'POST', `${root}/${id}/clone`),
    })
    return { naming, ways }
  }

  /** What the readiness scan counts of what the stored versions of all templates name. Without JIT, as it runs itself. */
  const scanned = async () => {
    const { HARD_RULE_SPEC, readScanCatalog, runHardRuleCheck } = await import('../../src/org/hard-rule-scanner')
    const client = await fx.db.connect()
    try {
      await client.query('SET jit = off')
      const query = client.query.bind(client) as typeof fx.db.query
      const catalog = await readScanCatalog(query)
      const counts: Record<string, unknown> = {}
      for (const column of ['approval_graph', 'form_schema']) {
        const check = HARD_RULE_SPEC.checks.find(({ id }) => id === `json:approval_template_versions.${column}`)!
        const run = await runHardRuleCheck(query, HARD_RULE_SPEC, catalog, check)
        counts[column] = run.state === 'ran' ? run.counts : run
      }
      return counts
    } finally { client.release(true) }
  }
  /** The two requests that store a draft. */
  const drafting = (actor: ActorKey, id: string): Record<string, (parts: Parts) => Promise<Reply>> => ({
    create: parts => fx.call(actor, 'POST', root, { body: template(parts) }),
    change: (parts) => {
      const { formSchema, approvalGraph } = template(parts)
      return fx.call(actor, 'PATCH', `${root}/${id}`, { body: { formSchema, approvalGraph } })
    },
  })

  describe('a template', () => {
    it.each(references)('is not drafted with %s of the other organization, and the readiness scan finds none', async (_what, place, kind, parts) => {
      const id = await make({})
      const before = await scanned()
      for (const actor of ['aMember', 'aAdmin'] as const) {
        for (const [way, ask] of Object.entries(drafting(actor, id))) {
          const answer = await refusal(`${actor} ${way}`, foreign[kind], nothing[kind], named => ask(parts(named)))
          expect.soft([answer.status, answer.code], `${actor} ${way}`).toEqual([422, CODES[kind]])
          expect.soft(answer.text, `${actor} ${way}`).toContain(`${place} names a ${kind} that does not belong to this organization`)
        }
      }
      expect(await scanned()).toEqual(before)
      for (const ask of Object.values(drafting('aMember', id))) {
        const reply = await ask(parts(own[kind]))
        expect(reply.status, reply.text).toBeLessThan(300)
      }
    })

    it('is not drafted with a base of the other organization beside a sheet of its own', async () => {
      const id = await make({})
      const linked = (baseId: string): Parts => ({ fields: [{ id: 'linked', type: 'record-link', label: 'linked', props: { baseId, sheetId: own.sheet } }] })
      const before = await scanned()
      for (const [way, ask] of Object.entries(drafting('aMember', id))) {
        const answer = await refusal(way, fx.objects.b.ids.base!, `base_${randomUUID()}`, named => ask(linked(named)))
        expect.soft([answer.status, answer.code], way).toEqual([422, 'CROSS_ORG_REFERENCE'])
      }
      expect(await scanned()).toEqual(before)
      for (const ask of Object.values(drafting('aMember', id))) expect((await ask(linked(fx.objects.a.ids.base!))).status).toBeLessThan(300)
    })

    it('goes on naming in its draft who has left and what is gone, and is the only one that does', async () => {
      const sheet = `sheet_${randomUUID()}`
      await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [sheet, fx.objects.a.ids.base])
      const parts: Parts = {
        config: people(boss, left),
        fields: [{ id: 'linked', type: 'record-link', label: 'linked', props: { baseId: fx.objects.a.ids.base, sheetId: sheet } }],
      }
      const [id, unnamed] = [await whileHere(() => make(parts)), await make({})]
      await q('DELETE FROM meta_sheets WHERE id = $1', [sheet])
      const { formSchema, approvalGraph } = template(parts)
      for (const body of [{ formSchema, approvalGraph }, { formSchema }, { approvalGraph }]) await ok('aMember', 'PATCH', `${root}/${id}`, body)
      for (const named of [{ config: parts.config }, { fields: parts.fields }]) {
        for (const [way, ask] of Object.entries(drafting('aMember', unnamed))) {
          const before = await picture()
          const reply = await ask(named)
          expect.soft([reply.status, reply.code], way).toEqual([422, named.config ? 'PRINCIPAL_NOT_IN_ORG' : 'CROSS_ORG_REFERENCE'])
          expect.soft(await picture(), way).toEqual(before)
        }
      }
      // A draft does not vouch for anybody when it is published.
      await ok('aMember', 'PATCH', `${root}/${id}`, { formSchema: template({}).formSchema })
      const reply = await publish('aMember', id)
      expect([reply.status, reply.code]).toEqual([422, 'PRINCIPAL_NOT_IN_ORG'])
    })

    it('does not repeat in a new version what an older draft names of the other organization', async () => {
      const id = await make({})
      await rename(id, boss, foreign.person)
      const { formSchema, approvalGraph } = template({})
      const before = await picture()
      const reply = await fx.call('aMember', 'PATCH', `${root}/${id}`, { body: { formSchema } })
      expect([reply.status, reply.code], reply.text).toEqual([422, 'PRINCIPAL_NOT_IN_ORG'])
      expect(await picture()).toEqual(before)
      await ok('aMember', 'PATCH', `${root}/${id}`, { name: 'renamed' })
      await ok('aMember', 'PATCH', `${root}/${id}`, { formSchema, approvalGraph })
    })

    it.each(references)('is not published, restored or copied with %s of the other organization', async (_what, place, kind, parts) => {
      const { naming, ways } = await versions(kind, parts)
      const message = `${place} names a ${kind} that does not belong to this organization`
      for (const actor of ['aMember', 'aAdmin'] as const) {
        for (const [operation, run] of ways(actor)) {
          const theirs = await naming(foreign[kind], run)
          expect.soft(theirs, `${actor} ${operation}`).toEqual(await naming(nothing[kind], run))
          // A group had an answer of its own at publishing before. The sheet of a record field is refused there without its place.
          const [status, code] = operation === 'publish' && kind === 'member group' ? [400, 'APPROVAL_ASSIGNEE_GROUP_NOT_BOUND'] : [422, CODES[kind]]
          expect.soft([theirs.status, theirs.code], `${actor} ${operation}`).toEqual([status, code])
          if (status === 422 && (operation !== 'publish' || kind !== 'sheet')) expect.soft(JSON.parse(theirs.text).error.message).toBe(message)
        }
      }
      for (const [operation, run] of ways('aMember')) {
        const reply = await run()
        expect(reply.status, `${operation}: ${reply.text}`).toBeLessThan(300)
      }
      // A published version that names it, too, does not let it stay.
      for (const [operation, run] of ways('aMember')) {
        const { status } = await naming(foreign[kind], run)
        expect.soft(status, `${operation} after publishing`).toBe(operation === 'publish' && kind === 'member group' ? 400 : 422)
      }
    })

    it('gets the same answer to the letter for one id before and after the other organization has somebody or something with it', async () => {
      const bring: Partial<Record<Kind, (id: string) => Promise<unknown>>> = {
        person: async id => {
          await q(`INSERT INTO users (id, username, email, name, password_hash, role, is_active, activation_status)
            VALUES ($1, $1, $1 || '@example.test', $1, 'x', 'user', true, 'activated')`, [id])
          await member(id, fx.orgs.b, true)
        },
        role: async id => {
          await q('INSERT INTO roles (id, name) VALUES ($1, $1)', [id])
          await q('INSERT INTO role_home_org (role_id, org_id) VALUES ($1, $2)', [id, fx.orgs.b])
        },
        'member group': id => q('INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, $2, $3)', [id, `raw-${tag}`, fx.orgs.b]),
        sheet: id => q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [id, fx.objects.b.ids.base]),
      }
      for (const [what, kind, id] of [
        ['an approver', 'person', `apo-raw-${tag}`], ['an approving role', 'role', made()],
        ['an approving member group', 'member group', randomUUID()], ['the sheet of a record field', 'sheet', `sheet_${randomUUID()}`],
      ] as const) {
        const [, , , parts] = references.find(row => row[0] === what)!
        const draft = await make(parts(own[kind]))
        await rename(draft, own[kind], id)
        const answers = async () => {
          const replies = [await publish('aMember', draft), await fx.call('aMember', 'POST', root, { body: template(parts(id)) })]
          return replies.map(({ status, text }) => ({ status, text }))
        }
        const nobodys = await answers()
        expect.soft(nobodys.map(({ status }) => status), what).toEqual([kind === 'member group' ? 400 : 422, 422])
        await bring[kind]!(id)
        expect.soft(await answers(), what).toEqual(nobodys)
      }
    })

    it('is checked with as many statements however many steps and fields it has, and the first wrong place is named', async () => {
      const { assertApprovalTemplateNames, assertWrittenContacts } = await import('../../src/services/approval-org-principals')
      let statements = 0
      const query = async (sql: string, params?: unknown[]) => { statements += 1; return fx.db.query(sql, params) }
      const counted = async (run: () => Promise<void>): Promise<number> => { statements = 0; await run(); return statements }
      const everything = (at: number, kinds = own): object[] => [
        node({ assigneeSources: [
          { kind: 'static_user', userIds: [kinds.person] }, { kind: 'static_role', roleIds: [kinds.role] }, { kind: 'user_group', groupIds: [kinds['member group']] },
        ] }, `step-${at}`),
      ]
      const unit = (at: number): object => ({ id: `unit-${at}`, type: 'department', label: 'unit', defaultValue: own.department })
      const linked = (at: number): object => ({ id: `linked-${at}`, type: 'record-link', label: 'linked', props: { sheetId: own.sheet } })
      const parts = (steps: number, more: object[] = []) => {
        const places = Array.from({ length: steps }, (_, at) => at)
        return { graph: graph([...places.flatMap(at => everything(at)), ...more]), form: { fields: [...places.map(unit), ...places.map(linked)] } } as never
      }
      const check = (of: never) => () => assertApprovalTemplateNames(query, fx.orgs.a, of)
      const few = await counted(check(parts(1)))
      expect(few).toBeGreaterThan(0)
      expect(await counted(check(parts(20)))).toBe(few)
      await expect(check(parts(2, [...everything(7, foreign), ...everything(8, foreign)]))()).rejects
        .toMatchObject({ statusCode: 422, code: 'PRINCIPAL_NOT_IN_ORG', details: { nodeKey: 'step-7', kind: 'person' } })

      const columns = Array.from({ length: 10 }, (_, at) => ({ id: `c${at}`, type: 'user', label: 'contact' }))
      const rows = { id: 'rows', type: 'detail', label: 'rows', columns } as never
      const written = (of: typeof columns, id: string) =>
        [{ field: rows, value: [Object.fromEntries(of.map(column => [column.id, column === of.at(-1) ? id : boss]))], before: null }]
      const contacts = (of: typeof columns, id = boss) => () => assertWrittenContacts(query, fx.orgs.a, written(of, id))
      expect(await counted(contacts(columns))).toBe(await counted(contacts(columns.slice(0, 1))))
      await expect(contacts(columns, foreign.person)()).rejects
        .toMatchObject({ statusCode: 422, code: 'PRINCIPAL_NOT_IN_ORG', details: { fieldId: 'rows.c9' } })
    })

    it('does not take a member group for its own because an old entry lets the organization use it', async () => {
      await usable(fx.orgs.a, foreign['member group'])
      try {
        const id = await make({ config: source('user_group', { groupIds: [own['member group']] }) })
        await rename(id, own['member group'], foreign['member group'])
        const reply = await publish('aMember', id)
        expect([reply.status, reply.code]).toEqual([422, 'PRINCIPAL_NOT_IN_ORG'])
      } finally {
        await q('DELETE FROM approval_usable_member_groups WHERE org_id = $1 AND group_id = $2', [fx.orgs.a, foreign['member group']])
      }
    })

    it.each([
      ['user', 'person'], ['role', 'role'], ['dept', 'department'],
    ] as const)('is not shown to a %s of the other organization', async (type, kind) => {
      const scope = (id: string) => ({ visibilityScope: { type, ids: [id] } })
      const id = await make(scope(own[kind]))
      for (const actor of ['aMember', 'aAdmin'] as const) {
        const ways: Record<string, (named: string) => Promise<Reply>> = {
          create: named => fx.call(actor, 'POST', root, { body: { ...template(scope(named)), key: 'same', name: 'same' } }),
          change: named => fx.call(actor, 'PATCH', `${root}/${id}`, { body: scope(named) }),
        }
        for (const [way, ask] of Object.entries(ways)) {
          const before = await picture()
          const reply = await ask(foreign[kind])
          expect.soft([reply.status, reply.code], `${actor} ${way}`).toEqual([422, CODES[kind]])
          expect.soft(reply.data?.error?.message).toBe(`Visibility names a ${kind} that does not belong to this organization`)
          // The scope of departments holds names, too: one that is nobody's id is a name.
          if (kind !== 'department') expect.soft(plain(await ask(nothing[kind]), nothing[kind])).toEqual(plain(reply, foreign[kind]))
          expect.soft(await picture()).toEqual(before)
        }
      }
      await ok('aMember', 'PATCH', `${root}/${id}`, scope(own[kind]))
      if (kind === 'department') await ok('aMember', 'PATCH', `${root}/${id}`, scope('Assembly'))
      // Written before the organizations were separated.
      await q('UPDATE approval_templates SET visibility_scope = $2 WHERE id = $1', [id, JSON.stringify(scope(foreign[kind]).visibilityScope)])
      for (const reply of [await publish('aMember', id), await fx.call('aMember', 'POST', `${root}/${id}/clone`)]) {
        expect.soft([reply.status, reply.code]).toEqual([422, CODES[kind]])
      }
    })

    it.each<[who: string, parts: () => Parts]>([
      ['an approver', () => ({ config: people(boss, left) })],
      ['somebody it is shown to', () => ({ visibilityScope: { type: 'user', ids: [fx.users.aMember, left] } })],
    ])('goes on naming %s who has left, and is the only one that does', async (_who, naming) => {
      const parts = naming()
      const id = await whileHere(() => published(parts))
      const [{ id: first }] = await q('SELECT id FROM approval_template_versions WHERE template_id = $1', [id])
      await ok('aMember', 'PATCH', `${root}/${id}`, { visibilityScope: parts.visibilityScope, approvalGraph: template(parts).approvalGraph })
      const again = await publish('aMember', id)
      expect(again.status, again.text).toBe(200)
      await ok('aMember', 'PATCH', `${root}/${id}`, { approvalGraph: template({}).approvalGraph })
      const [{ latest }] = await q('SELECT latest_version_id AS latest FROM approval_templates WHERE id = $1', [id])
      await ok('aMember', 'POST', `${root}/${id}/versions/${first}/restore`, { expectedLatestVersionId: latest })
      await ok('aMember', 'POST', `${root}/${id}/clone`)

      const other = await make({})
      const reply = parts.config ? await drafting('aMember', other).change!(parts) : await fx.call('aMember', 'PATCH', `${root}/${other}`, { body: parts })
      expect(reply.code).toBe('PRINCIPAL_NOT_IN_ORG')
    })

    it('tests a condition against the roles of its own organization', async () => {
      await q('UPDATE roles SET approval_usable = true WHERE id = ANY($1)', [[own.role, foreign.role]])
      const condition = (role: string) => `requester.role in ["${role}"]`
      const dryRun = (role: string) => fx.call('aMember', 'POST', `${root}/formula-condition/dry-run`, {
        body: { expression: condition(role), formSchema: { fields }, formData, requester: { roles: [] } },
      })
      const branches = (role: string) => {
        const nodes = [node({}, 'start', 'start'), node({ branches: [{ edgeKey: 'yes', rules: [], formula: { expression: condition(role) } }], defaultEdgeKey: 'no' }, 'if', 'condition'),
          node(people(boss)), node(people(top), 'other'), node({}, 'end', 'end')]
        const edge = (key: string, from: string, target: string) => ({ key, source: from, target })
        return { nodes, edges: [edge('s', 'start', 'if'), edge('yes', 'if', 'approve'), edge('no', 'if', 'other'), edge('a', 'approve', 'end'), edge('b', 'other', 'end')] }
      }
      const publishing = async (role: string) => publish('aMember', (await ok('aMember', 'POST', root, { ...template({}), approvalGraph: branches(role) })).id)
      try {
        for (const [ask, status] of [[dryRun, 200], [publishing, 400]] as const) {
          const [theirs, unknown] = [plain(await ask(foreign.role), foreign.role), plain(await ask(nothing.role), nothing.role)]
          expect.soft(theirs).toEqual(unknown)
          const refused = 'APPROVAL_REQUESTER_ROLE_NOT_CURATED'
          expect.soft([theirs.status, theirs.text.includes(refused)]).toEqual([status, true])
          const ours = await ask(own.role)
          expect.soft([ours.status, ours.text.includes(refused)], ours.text).toEqual([200, false])
        }
      } finally {
        await q('UPDATE roles SET approval_usable = false WHERE id = ANY($1)', [[own.role, foreign.role]])
      }
    })
  })

  describe('a step', () => {
    const decidesInstead = { ...source('requester'), autoApprovalPolicy: { samePersonPolicy: 'transfer_direct_manager' } }
    const kinds: Array<readonly [what: string, config: () => object, expected: () => string[]]> = [
      ['named people', () => people(boss, left), () => [boss]],
      ['named people of the older setting', () => ({ assigneeType: 'user', assigneeIds: [boss, left] }), () => [boss]],
      ['only somebody who has left', () => people(left), () => []],
      ['the direct manager', () => source('direct_manager'), () => []],
      ['the managers up to the top', () => source('continuous_managers', { levels: 3 }), () => [top]],
      ['a manager by level', () => source('manager_at_level', { level: 1 }), () => []],
      ['the head of the department', () => source('dept_head'), () => []],
      ['the heads up to the top', () => source('continuous_dept_heads', { levels: 3 }), () => [head]],
      ['a head by level', () => source('dept_head_at_level', { level: 1 }), () => []],
      ['the manager of a contact', () => source('form_field_user_manager', { fieldId: 'person', level: 1 }), () => []],
      ['the head above a contact', () => source('form_field_user_dept_head', { fieldId: 'person', level: 2 }), () => [head]],
      ['a member group', () => source('user_group', { groupIds: [own['member group']] }), () => [boss]],
      ['substitutes', () => substitute({ userIds: [left, boss] }), () => [boss]],
      ['a role', () => source('static_role', { roleIds: [own.role] }), () => [own.role]],
      ['a role nobody here holds any more', () => source('static_role', { roleIds: [vacant] }), () => []],
      ['a role nobody here holds, in the older setting', () => ({ assigneeType: 'role', assigneeIds: [vacant] }), () => []],
      ['a substitute role nobody here holds', () => substitute({ userIds: [boss], roleIds: [vacant] }), () => [boss]],
      ['a role that stands in an account', () => source('static_role', { roleIds: [trade] }), () => [trade]],
      ['the manager who decides instead of the requester', () => decidesInstead, () => []],
    ]
    it.each(kinds)('goes to %s only as far as they are active members', async (_what, config, expected) => {
      const [strictly, freely] = await whileHere(async () => [
        await published({ config: config() }), await published({ config: { emptyAssigneePolicy: 'auto-approve', ...config() } }),
      ])
      if (expected().length) {
        const id = await started(strictly)
        expect(await seats(id)).toEqual(expected())
        const preview = await ok('aMember', 'POST', '/api/approvals/preview', { templateId: strictly, formData })
        expect(preview.route.map((row: any) => row.assignees.map((assignee: any) => assignee.id).sort())).toEqual([expected()])
        return
      }
      // Nobody is found: the template says what happens then.
      const before = await picture()
      const refused = await begin(strictly)
      expect([refused.status, refused.code]).toEqual([400, 'APPROVAL_ASSIGNEE_EMPTY'])
      expect(await picture()).toEqual(before)
      const id = await started(freely)
      expect([await seats(id), (await approval(id)).status]).toEqual([[], 'approved'])
    })

    it('goes to the requester, and to whoever leads them, while they are active members', async () => {
      await whileHere(async () => {
        for (const [config, expected] of [
          [source('requester'), fx.users.aMember], [source('direct_manager'), left], [source('dept_head'), left], [decidesInstead, left],
        ] as const) expect.soft(await seats(await started(await published({ config }))), JSON.stringify(config)).toEqual([expected])
      })
    })

    it('is found in the directory of the own organization for somebody who stands in two', async () => {
      const [requester, contact] = [
        await published({ config: source('continuous_managers', { levels: 3 }) }),
        await published({ config: source('form_field_user_dept_head', { fieldId: 'person', level: 2 }) }),
      ]
      // Entered there later than here.
      const theirs = [fx.users.bMember, fx.users.aMember, boss]
      await directory('b', [['theirs', randomUUID(), null, fx.users.bMember]], theirs.map(user => [user, 'theirs', user === fx.users.bMember ? 'theirs' : null]))
      try {
        expect([await seats(await started(requester)), await seats(await started(contact))]).toEqual([[top], [head]])
      } finally {
        await q('DELETE FROM directory_accounts WHERE integration_id = $1 AND external_user_id = ANY($2)', [fx.objects.b.ids.integration, theirs])
      }
    })

    it('has as many approvers as the page of the member groups says', async () => {
      const { groups } = await ok('aMember', 'GET', `${root}/directory/member-groups?orgId=${fx.orgs.a}`)
      expect(groups).toMatchObject([{ id: own['member group'], memberCount: 1 }])
    })

    // What is frozen when the approval starts was right then; who is still here is asked when the step is reached.
    it('leaves out who has left since the start, however it is reached', async () => {
      const chain = source('continuous_managers', { levels: 3 })
      const [forward, back, limited] = await whileHere(async () => [
        await published({ nodes: [node(people(fx.users.aAdmin), 'one'), node(chain, 'two')] }),
        await published({ nodes: [node({ ...people(fx.users.aAdmin, left), approvalMode: 'single' }, 'one'), node(people(fx.users.aAdmin), 'two')] }),
        await published({ nodes: [node({ ...people(fx.users.aAdmin), timeout: { afterMinutes: 5, effect: 'jump', jumpToNodeKey: 'two' } }, 'one'), node(people(boss, left), 'two')] }),
      ])
      const jump = async (id: string, targetNodeKey: string) =>
        ok('aAdmin', 'POST', `/api/approvals/${id}/jump`, { version: (await approval(id)).version, targetNodeKey, reason: 'r' })
      const [decided, jumped, returned, timed] = await whileHere(async () => {
        const control = await started(forward)
        await done(control, 'aAdmin', { action: 'approve' })
        expect(await seats(control)).toEqual([left, top])
        const ids = [await started(forward), await started(forward), await started(back), await started(limited)]
        expect(await seats(ids[2]!)).toEqual([left, fx.users.aAdmin])
        return ids as [string, string, string, string]
      })
      await done(decided, 'aAdmin', { action: 'approve' })
      expect.soft(await seats(decided), 'decision').toEqual([top])
      await jump(jumped, 'two')
      expect.soft(await seats(jumped), 'jump').toEqual([top])
      await done(returned, 'aAdmin', { action: 'approve' })
      await done(returned, 'aAdmin', { action: 'return', targetNodeKey: 'one' })
      expect.soft(await seats(returned), 'return').toEqual([fx.users.aAdmin])
      await q(`UPDATE approval_metrics SET current_node_deadline_at = now() - interval '1 minute', current_node_timeout_effect = 'jump' WHERE instance_id = $1`, [timed])
      await (await service()).applyNodeTimeoutEffect(timed, 'jump', { actingOrgId: fx.orgs.a })
      expect.soft(await seats(timed), 'time limit').toEqual([boss])
    })

    it.each(['person', 'role'] as const)('does not activate an unavailable queued %s, even with a later approver', async kind => {
      const expected = kind === 'person' ? left : vacant
      const id = await whileHere(async () => {
        const templateId = await published({ config: {
          approvalMode: 'sequential',
          assigneeSources: [
            { kind: 'static_user', userIds: [fx.users.aAdmin] },
            kind === 'person' ? { kind: 'static_user', userIds: [left] } : { kind: 'static_role', roleIds: [vacant] },
            { kind: 'static_user', userIds: [boss] },
          ],
        } })
        return started(templateId)
      })
      const before = await picture()
      expect(await seats(id)).toEqual([fx.users.aAdmin])
      const refused = await act(id, 'aAdmin', { action: 'approve' })
      expect([refused.status, refused.code]).toEqual([409, 'APPROVAL_SEQUENTIAL_QUEUE_INVALID'])
      expect(await picture()).toEqual(before)
      await whileHere(() => done(id, 'aAdmin', { action: 'approve' }))
      expect(await seats(id)).toEqual([expected])
    })

    it('requires the organization of a queued role even if its old holder is still a member', async () => {
      const id = await started(await published({ config: {
        approvalMode: 'sequential',
        assigneeSources: [
          { kind: 'static_user', userIds: [fx.users.aAdmin] },
          { kind: 'static_role', roleIds: [own.role] },
        ],
      } }))
      await q('DELETE FROM role_home_org WHERE role_id = $1', [own.role])
      try {
        const before = await picture()
        const refused = await act(id, 'aAdmin', { action: 'approve' })
        expect([refused.status, refused.code]).toEqual([409, 'APPROVAL_SEQUENTIAL_QUEUE_INVALID'])
        expect(await picture()).toEqual(before)
      } finally {
        await q('INSERT INTO role_home_org (role_id, org_id) VALUES ($1, $2)', [own.role, fx.orgs.a])
      }
      await done(id, 'aAdmin', { action: 'approve' })
      expect(await seats(id)).toEqual([own.role])
    })

    it('gives no seat to a role whose only holder has another home organization by now', async () => {
      const queued = await started(await published({ config: {
        approvalMode: 'sequential',
        assigneeSources: [{ kind: 'static_user', userIds: [fx.users.aAdmin] }, { kind: 'static_role', roleIds: [own.role] }],
      } }))
      const byRole = await published({ config: { ...source('static_role', { roleIds: [own.role] }), emptyAssigneePolicy: 'auto-approve' } })
      // The membership is still there, as one that was restored around the triggers.
      const home = async (rule: 'shadow' | 'enforcing', org: string) => {
        const client = await fx.db.connect()
        try {
          await client.query('BEGIN')
          await client.query('SET LOCAL session_replication_role = replica')
          await client.query(`UPDATE org_isolation_rules SET mode = $1, changed_by = 'test' WHERE rule = 'single_home'`, [rule])
          await client.query('UPDATE user_home_org SET org_id = $2 WHERE user_id = $1', [boss, org])
          await client.query('COMMIT')
        } finally { client.release(true) }
      }
      await home('enforcing', fx.orgs.b)
      try {
        const before = await picture()
        const refused = await act(queued, 'aAdmin', { action: 'approve' })
        expect.soft([refused.status, refused.code]).toEqual([409, 'APPROVAL_SEQUENTIAL_QUEUE_INVALID'])
        expect.soft(await picture()).toEqual(before)
        const id = await started(byRole, { formData: { reason: 'x', person: fx.users.aMember } })
        expect.soft([await seats(id), (await approval(id)).status]).toEqual([[], 'approved'])
      } finally {
        await home('shadow', fx.orgs.a)
      }
      expect(await seats(await started(byRole))).toEqual([own.role])
      await done(queued, 'aAdmin', { action: 'approve' })
      expect(await seats(queued)).toEqual([own.role])
    })

    it('does not advance to a manager in place of a requester who has since left', async () => {
      await whileHere(async () => {
        const id = await started(await published({ config: {
          ...people(fx.users.aAdmin, fx.users.aMember), approvalMode: 'sequential',
          autoApprovalPolicy: { samePersonPolicy: 'transfer_direct_manager' },
        } }))
        await member(fx.users.aMember, fx.orgs.a, false)
        try {
          const before = await picture()
          const refused = await act(id, 'aAdmin', { action: 'approve' })
          expect([refused.status, refused.code]).toEqual([409, 'APPROVAL_SEQUENTIAL_QUEUE_INVALID'])
          expect(await picture()).toEqual(before)
        } finally {
          await member(fx.users.aMember, fx.orgs.a, true)
        }
        await done(id, 'aAdmin', { action: 'approve' })
        expect(await seats(id)).toEqual([left])
      })
    })

    it('checks the next seat at the promotion, even if a membership ended after the initial resolution', async () => {
      const id = await whileHere(async () => started(await published({ config: {
        ...people(fx.users.aAdmin, left), approvalMode: 'sequential',
      } })))
      // Reproduce a departure between resolving the graph and promoting its first queued row.
      await whileHere(async () => {
        await q(`CREATE FUNCTION withdraw_queued_member() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            UPDATE user_orgs SET is_active = false
              WHERE user_id = TG_ARGV[0] AND org_id = TG_ARGV[1];
            RETURN NEW;
          END $$`)
        await q(`CREATE TRIGGER withdraw_queued_member AFTER UPDATE ON approval_assignments
          FOR EACH ROW WHEN (NEW.metadata->'sequentialQueue'->>'state' = 'completed')
          EXECUTE FUNCTION withdraw_queued_member('${left}', '${fx.orgs.a}')`)
        try {
          const before = await picture()
          const refused = await act(id, 'aAdmin', { action: 'approve' })
          expect([refused.status, refused.code]).toEqual([409, 'APPROVAL_SEQUENTIAL_QUEUE_INVALID'])
          expect(await picture()).toEqual(before)
        } finally {
          await q('DROP TRIGGER withdraw_queued_member ON approval_assignments')
          await q('DROP FUNCTION withdraw_queued_member()')
        }
        await done(id, 'aAdmin', { action: 'approve' })
        expect(await seats(id)).toEqual([left])
      })
    })

    it('does not go back to an earlier approver who has left', async () => {
      const id = await published({ nodes: [
        node(people(fx.users.moved), 'one'), node(people(fx.users.aAdmin), 'two'),
        node({ ...source('prior_node_approver', { nodeKey: 'one' }), emptyAssigneePolicy: 'auto-approve' }, 'three'),
      ] })
      const [stays, leaves] = [await started(id), await started(id)]
      for (const one of [stays, leaves]) await done(one, 'moved', { action: 'approve' })
      await done(stays, 'aAdmin', { action: 'approve' })
      expect(await seats(stays)).toEqual([fx.users.moved])
      await member(fx.users.moved, fx.orgs.a, false)
      await done(leaves, 'aAdmin', { action: 'approve' })
      await member(fx.users.moved, fx.orgs.a, true)
      expect([await seats(leaves), (await approval(leaves)).status]).toEqual([[], 'approved'])
    })

    it('refuses an approval that belongs to no organization instead of finding nobody for it', async () => {
      const template = await published({ nodes: [
        node({ ...people(fx.users.aAdmin), timeout: { afterMinutes: 5, effect: 'jump', jumpToNodeKey: 'two' } }, 'one'),
        node({ ...people(boss), emptyAssigneePolicy: 'auto-approve' }, 'two'),
      ] })
      const id = await started(template)
      await q('UPDATE approval_instances SET org_id = NULL WHERE id = $1', [id])
      await q(`UPDATE approval_metrics SET current_node_deadline_at = now() - interval '1 minute', current_node_timeout_effect = 'jump' WHERE instance_id = $1`, [id])
      const { version } = await approval(id)
      const reply = await fx.call('aAdmin', 'POST', `/api/approvals/${id}/jump`, { body: { version, targetNodeKey: 'two', reason: 'r' } })
      expect(reply.status, reply.text).toBe(404)
      // The timeout scanner cannot take a row lock or consume the deadline without the instance's organization.
      const scanner = await service()
      expect(await scanner.applyNodeTimeoutEffect(id, 'jump')).toBe('skipped_stale')
      expect(await scanner.applyNodeTimeoutEffect(id, 'jump', { actingOrgId: fx.orgs.a })).toBe('skipped_stale')
      const armed = await q('SELECT current_node_timeout_effect AS effect, current_node_deadline_at < now() AS due FROM approval_metrics WHERE instance_id = $1', [id])
      expect(armed).toEqual([{ effect: 'jump', due: true }])
      expect(await approval(id)).toMatchObject({ status: 'pending', version })
    })

    it('activates no queued seat of an approval that belongs to no organization', async () => {
      const id = await started(await published({ config: { ...people(fx.users.aAdmin, boss), approvalMode: 'sequential' } }))
      await q('UPDATE approval_instances SET org_id = NULL WHERE id = $1', [id])
      const before = await picture()
      const refused = await act(id, 'aAdmin', { action: 'approve' })
      expect(refused.status, refused.text).toBeGreaterThanOrEqual(400)
      expect(await picture()).toEqual(before)
      expect(await seats(id)).toEqual([fx.users.aAdmin])
      // A decision is refused before it comes to the queue. The seat asks as well, whoever activates it.
      const { queuedApprovalSeatCondition } = await import('../../src/services/approval-org-principals')
      for (const type of ['user', 'role'] as const) {
        for (const org of [null, undefined, '']) {
          expect(() => queuedApprovalSeatCondition(type, org, [])).toThrow(expect.objectContaining({ statusCode: 422, code: 'APPROVAL_ORG_UNRESOLVED' }))
        }
      }
    })
  })

  describe('the requester', () => {
    const choose = (templateId: string) => (id: string) => begin(templateId, { requesterChoices: { approve: [id] } })
    it.each([
      ['the whole company', { type: 'company' }], ['named members', { type: 'members', userIds: [boss, left] }],
    ])('chooses from %s only who is an active member', async (_what, scope) => {
      const id = await whileHere(() => published({ config: source('requester_choice', { mode: 'single', scope }) }))
      for (const person of [foreign.person, left]) {
        const answer = await refusal(person, person, nothing.person, choose(id))
        expect([answer.status, answer.code]).toEqual([422, 'PRINCIPAL_NOT_IN_ORG'])
      }
      expect(await seats(await started(id, { requesterChoices: { approve: [boss] } }))).toEqual([boss])
    })

    it('names a contact only who is an active member', async () => {
      const contacts = { id: 'rows', type: 'detail', label: 'rows', columns: [{ id: 'contact', type: 'user', label: 'contact' }] }
      const id = await published({ config: source('form_field_user', { fieldId: 'person' }), fields: [contacts] })
      for (const person of [foreign.person, left]) {
        for (const form of [(named: string) => ({ reason: 'x', person: named }), (named: string) => ({ ...formData, rows: [{ contact: named }] })]) {
          const answer = await refusal(person, person, nothing.person, named => begin(id, { formData: form(named) }))
          expect([answer.status, answer.code]).toEqual([422, 'PRINCIPAL_NOT_IN_ORG'])
        }
      }
      expect(await seats(await started(id))).toEqual([boss])
    })

    it('is an active member, too, when the author tries the route of a template', async () => {
      const id = await published({})
      const preview = (sampleRequesterId: string) =>
        fx.call('aMember', 'POST', `${root}/${id}/route-preview`, { body: { sampleFormData: formData, sampleRequesterId } })
      for (const person of [foreign.person, left]) {
        const answer = await refusal(person, person, nothing.person, preview)
        expect([answer.status, answer.code]).toEqual([422, 'PRINCIPAL_NOT_IN_ORG'])
      }
      expect((await preview(boss)).status).toBe(200)
    })
  })

  describe('somebody who stands in', () => {
    const list = '/api/approval-delegations'
    const window = { scope: 'all', startAt: '2020-01-01T00:00:00Z', endAt: '2099-01-01T00:00:00Z' }
    const delegate = (delegatorUserId: string, delegateeUserId: string) => ok('aMember', 'POST', list, { ...window, delegatorUserId, delegateeUserId })

    it('is an active member, and stands in for one', async () => {
      const [ofBoss, ofLeft] = await whileHere(async () => [
        await published({ config: people(boss) }), await published({ config: { ...people(left), emptyAssigneePolicy: 'auto-approve' } }),
      ])
      await whileHere(async () => {
        await delegate(boss, left)
        await delegate(left, top)
        expect([await seats(await started(ofBoss)), await seats(await started(ofLeft))]).toEqual([[left], [top]])
      })
      expect([await seats(await started(ofBoss)), await seats(await started(ofLeft))]).toEqual([[boss], []])
      await q('UPDATE approval_delegations SET delegatee_user_id = $1', [foreign.person])
      expect([await seats(await started(ofBoss)), await seats(await started(ofLeft))]).toEqual([[boss], []])
    })

    it('does not advance to a delegate after the queued delegator leaves', async () => {
      const id = await whileHere(async () => {
        await delegate(left, top)
        return started(await published({ config: { ...people(fx.users.aAdmin, left), approvalMode: 'sequential' } }))
      })
      const before = await picture()
      const refused = await act(id, 'aAdmin', { action: 'approve' })
      expect([refused.status, refused.code]).toEqual([409, 'APPROVAL_SEQUENTIAL_QUEUE_INVALID'])
      expect(await picture()).toEqual(before)
      await whileHere(() => done(id, 'aAdmin', { action: 'approve' }))
      expect(await seats(id)).toEqual([top])
    })

    it('leaves with the seat when the delegation was frozen before they left', async () => {
      const id = await published({ nodes: [node(people(fx.users.aAdmin), 'one'), node(people(boss), 'two')] })
      const run = await whileHere(async () => {
        await delegate(boss, left)
        return started(id)
      })
      await done(run, 'aAdmin', { action: 'approve' })
      expect(await seats(run)).toEqual([boss])
    })

    it('is entered only for people and templates of the organization', async () => {
      const mine = (await delegate(boss, top)).data.id
      const own = await published({})
      for (const actor of ['aMember', 'aAdmin'] as const) {
        const ways: Record<string, (id: string) => Promise<Reply>> = {
          'the delegate': id => fx.call(actor, 'POST', list, { body: { ...window, delegatorUserId: top, delegateeUserId: id } }),
          'the delegator': id => fx.call(actor, 'POST', list, { body: { ...window, delegatorUserId: id, delegateeUserId: top } }),
          'the own delegate': id => fx.call(actor, 'POST', `${list}/mine`, { body: { ...window, delegateeUserId: id } }),
          'another delegate': id => fx.call(actor, 'PATCH', `${list}/${mine}`, { body: { delegateeUserId: id } }),
        }
        for (const [way, ask] of Object.entries(ways)) {
          for (const person of [foreign.person, left]) {
            const answer = await refusal(`${actor} ${way}`, person, nothing.person, ask)
            expect.soft([answer.status, answer.code], `${actor} ${way}`).toEqual([422, 'PRINCIPAL_NOT_IN_ORG'])
          }
        }
        for (const [way, ask] of Object.entries({
          create: (id: string) => fx.call(actor, 'POST', list, { body: { ...window, scope: 'template', scopeTemplateId: id, delegatorUserId: top, delegateeUserId: head } }),
          change: (id: string) => fx.call(actor, 'PATCH', `${list}/${mine}`, { body: { scope: 'template', scopeTemplateId: id } }),
        })) {
          const answer = await refusal(`${actor} ${way}`, fx.objects.b.ids.approvalTemplate!, randomUUID(), ask)
          expect.soft([answer.status, answer.code], `${actor} ${way}`).toEqual([422, 'CROSS_ORG_REFERENCE'])
        }
      }
      await ok('aMember', 'POST', list, { ...window, scope: 'template', scopeTemplateId: own, delegatorUserId: top, delegateeUserId: head })
      await ok('aMember', 'PATCH', `${list}/${mine}`, { delegateeUserId: head, scope: 'template', scopeTemplateId: own })
      // One that names somebody who has left can still be ended.
      await q('UPDATE approval_delegations SET delegatee_user_id = $2 WHERE id = $1', [mine, left])
      await ok('aMember', 'PATCH', `${list}/${mine}`, { active: false })
    })
  })

  describe('a step that is handed over', () => {
    const outsiders = () => [foreign.person, left]
    it('goes to active members only', async () => {
      const id = await started(await published({ config: people(fx.users.aAdmin) }))
      const { version } = await approval(id)
      const action = (body: object) => fx.call('aAdmin', 'POST', `/api/approvals/${id}/actions`, { body: { version, comment: 'c', ...body } })
      const ways: Record<string, (to: string) => Promise<Reply>> = {
        transfer: to => action({ action: 'transfer', targetUserId: to }),
        ...Object.fromEntries(['before', 'parallel', 'after'].map(addSignMode =>
          [`add ${addSignMode}`, (to: string) => action({ action: 'add_sign', targetUserIds: [boss, to], addSignMode })])),
      }
      for (const [way, ask] of Object.entries(ways)) {
        for (const person of outsiders()) {
          const answer = await refusal(way, person, nothing.person, ask)
          expect.soft([answer.status, answer.code], way).toEqual([422, 'PRINCIPAL_NOT_IN_ORG'])
        }
      }
      for (const person of outsiders()) {
        for (const instanceIds of [undefined, [id]]) {
          const answer = await refusal('reassign', person, nothing.person, to =>
            fx.call('aAdmin', 'POST', '/api/approvals/admin/reassign', { body: { fromUserId: fx.users.aAdmin, toUserId: to, reason: 'r', instanceIds } }))
          expect.soft([answer.status, answer.code]).toEqual([422, 'PRINCIPAL_NOT_IN_ORG'])
        }
      }
      await done(id, 'aAdmin', { action: 'add_sign', targetUserIds: [boss], addSignMode: 'parallel' })
      expect(await seats(id)).toEqual([boss, fx.users.aAdmin])
      await done(id, 'aAdmin', { action: 'transfer', targetUserId: top })
      await ok('aAdmin', 'POST', '/api/approvals/admin/reassign', { fromUserId: top, toUserId: head, reason: 'r', instanceIds: [id] })
      expect(await seats(id)).toEqual([boss, head])
    })

    it('is taken from somebody in the acting organization only', async () => {
      const both = fx.users.delegate
      await member(both, fx.orgs.b, true)
      try {
        const [here, there] = [
          await started(await published({ config: people(both) })),
          await started(await published({ config: people(both) }, 'bMember'), { formData: { reason: 'x', person: fx.users.bAdmin } }, 'bMember'),
        ]
        const reassign = (instanceIds?: string[]) => fx.call('aAdmin', 'POST', '/api/approvals/admin/reassign', { body: { fromUserId: both, toUserId: boss, reason: 'r', instanceIds } })
        const [theirs, unknown] = [await reassign([there]), await reassign([nothing.sheet])]
        expect(plain(theirs, there).text).toBe(plain(unknown, nothing.sheet).text)
        const all = await reassign()
        expect(all.status, all.text).toBe(200)
        expect(all.text).not.toContain(there)
        expect([await seats(here), await seats(there)]).toEqual([[boss], [both]])
      } finally {
        await member(both, fx.orgs.b, false)
      }
    })

    it('stays where it is when the time limit would give it to somebody who has left', async () => {
      const passes = (to: string) => whileHere(() => published({ config: { ...people(fx.users.aAdmin), timeout: { afterMinutes: 5, effect: 'transfer', transferToUserId: to } } }))
      for (const [to, expected] of [[left, fx.users.aAdmin], [boss, boss]] as const) {
        const id = await started(await passes(to))
        await q(`UPDATE approval_metrics SET current_node_deadline_at = now() - interval '1 minute', current_node_timeout_effect = 'transfer' WHERE instance_id = $1`, [id])
        await (await service()).applyNodeTimeoutEffect(id, 'transfer', { actingOrgId: fx.orgs.a })
        expect.soft(await seats(id)).toEqual([expected])
      }
    })

    it('goes from somebody who leaves to a manager of the organization only', async () => {
      const id = await whileHere(async () => started(await published({ config: people(left) })))
      const approvals = await service()
      for (const orgId of [undefined, '', ` ${fx.orgs.a} `]) {
        await expect(approvals.applyApprovalDepartureTransfer(left, { orgId, resolvedManagerId: top }))
          .rejects.toMatchObject({ statusCode: 400, code: 'DEPARTURE_ORG_REQUIRED' })
        expect(await seats(id)).toEqual([left])
      }
      // A valid departure from the other organization cannot take this seat.
      await approvals.applyApprovalDepartureTransfer(left, { orgId: fx.orgs.b, resolvedManagerId: foreign.person })
      expect(await seats(id)).toEqual([left])
      for (const [resolvedManagerId, expected] of [[foreign.person, left], [nothing.person, left], [top, top]] as const) {
        await approvals.applyApprovalDepartureTransfer(left, { orgId: fx.orgs.a, resolvedManagerId })
        expect.soft(await seats(id), resolvedManagerId).toEqual([expected])
      }
    })
  })

  it('is cancelled by its former approvers only while they are active members', async () => {
    const { buildApprovalCancelRoundEntryPort } = await import('../../src/approvals/approval-cancel-round-entry-port')
    const id = await started(await published({ config: people(fx.users.moved) }))
    await done(id, 'moved', { action: 'approve' })
    // The attendance side starts it, and its request names the organization.
    await q(`INSERT INTO attendance_requests (id, org_id, user_id, work_date, request_type, status, approval_instance_id, approval_workflow_key)
      SELECT $1, $2, $3, CURRENT_DATE, 'leave', 'approved', id, workflow_key FROM approval_instances WHERE id = $4`, [randomUUID(), fx.orgs.a, fx.users.aMember, id])
    const cancel = () => buildApprovalCancelRoundEntryPort().launch(id, { userId: fx.users.aMember })
    await member(fx.users.moved, fx.orgs.a, false)
    const before = await picture()
    expect.soft(await cancel()).toMatchObject({ ok: false, status: 409, code: 'CANCEL_ROUND_SEAT_INELIGIBLE' })
    expect.soft(await picture()).toEqual(before)
    await member(fx.users.moved, fx.orgs.a, true)
    expect(await cancel()).toMatchObject({ ok: true })
    const [{ round }] = await q('SELECT engine_instance_id AS round FROM approval_rounds WHERE document_id = $1', [id])
    expect(await seats(round)).toEqual([fx.users.moved])
  })

  it('sends a copy to active members and to roles', async () => {
    const copies = [copy('user', boss, left), copy('group', own['member group']), copy('role', own.role)]
    const [first, later] = await whileHere(async () => [
      await published({ nodes: [...copies, node(people(fx.users.aAdmin))] }), await published({ nodes: [node(people(fx.users.aAdmin)), ...copies, node(people(top), 'last')] }),
    ])
    const copied = async (id: string) => (await q(`SELECT metadata->>'targetId' AS id FROM approval_records WHERE instance_id = $1 AND action = 'cc'
      ORDER BY metadata->>'targetId' COLLATE "C"`, [id])).map(row => row.id)
    expect.soft(await copied(await started(first)), 'at the start').toEqual([boss, boss, own.role])
    const id = await whileHere(() => started(later))
    await done(id, 'aAdmin', { action: 'approve' })
    expect.soft(await copied(id), 'after a decision').toEqual([boss, boss, own.role])
    expect(await seats(id)).toEqual([top])
  })

  it('takes from who handles it only contacts who are active members, and those a field named before', async () => {
    const contact = { id: 'contact', type: 'user', label: 'contact' }
    const rows = { id: 'rows', type: 'detail', label: 'rows', columns: [contact] }
    const handledBy = (more: object, ...ids: string[]): Parts => ({
      nodes: [node({ assigneeSources: people(...ids).assigneeSources, ...more }, 'handle', 'handler'), node(people(boss))], fields: [contact, rows],
    })
    const together = await published(handledBy({}, fx.users.aAdmin))
    const alone = await published(handledBy({ handlerWorkMode: 'independent' }, fx.users.aAdmin, fx.users.moved))
    const field = (id: string): object => ({ contact: id })
    const column = (id: string): object => ({ rows: [{ contact: id }] })
    const handle = (id: string, fieldWrites: object) => act(id, 'aAdmin', { action: 'handle', fieldWrites })
    for (const [template, form] of [[together, field], [together, column], [alone, field]] as const) {
      const id = await started(template)
      for (const person of [foreign.person, left]) {
        const answer = await refusal(person, person, nothing.person, named => handle(id, form(named)))
        expect.soft([answer.status, answer.code]).toEqual([422, 'PRINCIPAL_NOT_IN_ORG'])
      }
      await done(id, 'aAdmin', { action: 'handle', fieldWrites: form(boss) })
    }
    // A private response is a new record. A former contact in the original form is not an earlier private response.
    const privateId = await whileHere(() => started(alone, { formData: { ...formData, ...field(left) } }))
    const privateReply = await handle(privateId, field(left))
    expect([privateReply.status, privateReply.code]).toEqual([422, 'PRINCIPAL_NOT_IN_ORG'])
    await done(privateId, 'aAdmin', { action: 'handle', fieldWrites: field(boss) })

    // Somebody who never was a member is no earlier contact, although a form from before the organizations were separated names them.
    const older = await started(together, { formData: { ...formData, ...field(boss) } })
    await q(`UPDATE approval_instances SET form_snapshot = jsonb_set(form_snapshot, '{contact}', to_jsonb($2::text)) WHERE id = $1`, [older, foreign.person])
    const before = await picture()
    const again = await handle(older, field(foreign.person))
    expect([again.status, again.code], again.text).toEqual([422, 'PRINCIPAL_NOT_IN_ORG'])
    expect(await picture()).toEqual(before)
    await done(older, 'aAdmin', { action: 'handle', fieldWrites: field(boss) })

    const id = await whileHere(() => started(together, { formData: { ...formData, ...column(left) } }))
    const written = { contact: boss, rows: [{ contact: left }, { contact: boss }] }
    await done(id, 'aAdmin', { action: 'handle', fieldWrites: written })
    expect((await q('SELECT form_snapshot AS form FROM approval_instances WHERE id = $1', [id]))[0].form).toMatchObject(written)
  })

  it('keeps no draft for a template of the other organization', async () => {
    const drafts = '/api/approvals/form-drafts'
    const draft = { signature: 's', data: { reason: 'draft' } }
    const theirs = fx.objects.b.ids.approvalTemplate!
    // Kept from the time before the organizations were separated.
    for (const user of [fx.users.aMember, fx.users.aAdmin]) {
      await q(`INSERT INTO approval_form_drafts (id, user_id, template_id, signature, data) VALUES ($1, $2, $3, 's', '{}')`, [randomUUID(), user, theirs])
    }
    const mine = await published({})
    for (const actor of ['aMember', 'aAdmin'] as const) {
      for (const [method, body, headers] of [
        ['PUT', draft], ['GET'], ['DELETE'], ['POST', undefined, { 'x-http-method-override': 'DELETE' }],
      ] as Array<[string, object?, Record<string, string>?]>) {
        const answer = await refusal(`${actor} ${method}`, theirs, randomUUID(), id => fx.call(actor, method, `${drafts}/${id}`, { body, headers }))
        expect.soft([answer.status, answer.code], `${actor} ${method}`).toEqual([404, 'APPROVAL_TEMPLATE_NOT_FOUND'])
      }
      const listed = async () => (await fx.call(actor, 'GET', drafts)).text
      expect.soft(await listed()).not.toContain(theirs)
      await ok(actor, 'PUT', `${drafts}/${mine}`, draft)
      expect.soft((await fx.call(actor, 'GET', `${drafts}/${mine}`)).text).toContain('"reason":"draft"')
      expect.soft(await listed()).toContain(mine)
      await ok(actor, 'DELETE', `${drafts}/${mine}`)
      expect.soft(await listed()).not.toContain(mine)
    }
    await q('DELETE FROM approval_form_drafts')
  })

  it('offers the records of a sheet of the own organization only', async () => {
    const { a, b } = fx.objects
    const options = (actor: ActorKey, base: string, sheet: string) => fx.call(actor, 'GET', `/api/approvals/record-link-options?baseId=${base}&sheetId=${sheet}`)
    for (const actor of ['aMember', 'aAdmin'] as const) {
      const answer = await refusal(actor, b.ids.sheet!, nothing.sheet, sheet => options(actor, b.ids.base!, sheet))
      expect.soft([answer.status, answer.code], actor).toEqual([404, 'NOT_FOUND'])
      const ours = await options(actor, a.ids.base!, a.ids.sheet!)
      expect.soft([ours.status, ours.data.records?.map((record: any) => record.id)], actor).toEqual([200, expect.arrayContaining([a.ids.record])])
    }
  })

  it('starts an approval from a record with a template of the same organization only, and tells that record of its end', async () => {
    const mine = await published({ config: people(fx.users.aAdmin) })
    const [here, there] = [fx.objects.a.ids, fx.objects.b.ids]
    const route = (sheet: string, record: string) => `/api/multitable/sheets/${sheet}/records/${record}/approvals`
    for (const actor of ['aMember', 'aAdmin'] as const) {
      const answer = await refusal(actor, there.approvalTemplate!, randomUUID(), templateId =>
        fx.call(actor, 'POST', route(here.sheet!, here.record!), { body: { templateId, formData } }))
      expect.soft([answer.status, answer.code]).toEqual([422, 'CROSS_ORG_REFERENCE'])
      for (const method of ['GET', 'POST']) {
        const foreignSheet = await refusal(`${actor} ${method}`, there.sheet!, nothing.sheet, sheet =>
          fx.call(actor, method, route(sheet, there.record!), { body: method === 'POST' ? { templateId: mine, formData } : undefined }))
        expect.soft([foreignSheet.status, foreignSheet.code]).toEqual([404, 'RECORD_APPROVAL_RECORD_NOT_FOUND'])
      }

      const { data } = await ok(actor, 'POST', route(here.sheet!, here.record!), { templateId: mine, formData })
      const id = data.submission.approvalInstanceId as string
      expect(await approval(id)).toMatchObject({ org_id: fx.orgs.a, status: 'pending' })
      await done(id, 'aAdmin', { action: 'approve' })
      await vi.waitFor(async () => {
        const listed = await ok(actor, 'GET', route(here.sheet!, here.record!))
        expect(listed.data.submissions[0]).toMatchObject({ templateId: mine, templateName: expect.stringContaining('apo-'), status: 'approved' })
      }, { timeout: 15_000, interval: 100 })
      expect(await q("SELECT user_id FROM meta_record_subscription_notifications WHERE record_id = $1 AND event_type = 'notification.sent' AND user_id = $2",
        [here.record, fx.users[actor]])).toHaveLength(1)
    }
    // The service holds the wall by itself: a caller that asked nothing leaves no row either.
    const { submitRecordApproval } = await import('../../src/multitable/record-approval-submission-service')
    const before = await picture()
    await expect(submitRecordApproval(async (sql, params) => ({ rows: await q(sql, params) }) as never, {
      sheetId: here.sheet!, recordId: here.record!, templateId: there.approvalTemplate!, formData, submittedBy: fx.users.aMember, recordVersion: 1, recordSnapshot: {},
    }, { userId: fx.users.aMember, authenticatedTenantId: fx.orgs.a } as never, {
      createApproval: async () => { throw new Error('not reached') }, loadApprovalStatus: async () => null, completion: {},
    } as never)).rejects.toMatchObject({ status: 422, code: 'CROSS_ORG_REFERENCE' })
    expect(await picture()).toEqual(before)
  })

  describe('an automation', () => {
    const rules = () => `/api/multitable/sheets/${fx.objects.a.ids.sheet}/automations`
    const starts = (templateId: string) => ({
      name: 'starts', triggerType: 'record.created', actionType: 'start_approval', executionMode: 'workflow_job_v1',
      actionConfig: { templateId, formDataMapping: { reason: 'recordId', person: 'actorId' }, requester: { mode: 'rule_creator' } },
    })
    const waits = (triggerType: string, templateId: string, message = 'text') => ({
      name: 'waits', triggerType, triggerConfig: { templateId, ...(triggerType === 'approval.completed' ? { outcomes: ['approved'] } : {}) },
      actionType: 'send_notification', actionConfig: { message, userIds: [fx.users.aMember] },
    })
    const save = async (rule: object, actor: ActorKey = 'aAdmin') => {
      const { data } = await ok(actor, 'POST', rules(), rule)
      return data.rule.id as string
    }
    const runs = async (rule: string) => {
      await vi.waitFor(async () => expect(await q(`SELECT 1 FROM multitable_automation_executions WHERE rule_id = $1 AND status <> 'running'`, [rule])).not.toEqual([]), { timeout: 15_000, interval: 100 })
      return q('SELECT status, error, steps FROM multitable_automation_executions WHERE rule_id = $1', [rule])
    }
    const newRecord = () => ok('aMember', 'POST', '/api/multitable/records', { sheetId: fx.objects.a.ids.sheet, data: { [fx.objects.a.ids.field!]: 'x' } })
    /** Has a stored rule that starts approvals name another template. */
    const name = (rule: string, templateId: string) => q(`UPDATE automation_rules SET action_config = jsonb_set(action_config, '{templateId}', to_jsonb($2::text)),
      actions = replace(actions::text, action_config->>'templateId', $2)::jsonb WHERE id = $1`, [rule, templateId])
    afterEach(async () => {
      await q('UPDATE automation_rules SET enabled = false')
    })

    it('names templates of the organization of its sheet, and the system ones', async () => {
      const mine = await published({})
      const shapes: Record<string, (id: string) => object> = {
        starts, completed: id => waits('approval.completed', id), 'a new task': id => waits('approval.task_created', id),
      }
      for (const [what, shape] of Object.entries(shapes)) {
        for (const actor of ['aMember', 'aAdmin'] as const) {
          const rule = await save(shape(mine), actor)
          for (const ask of [(id: string) => fx.call(actor, 'POST', rules(), { body: shape(id) }), (id: string) => fx.call(actor, 'PATCH', `${rules()}/${rule}`, { body: shape(id) })]) {
            const answer = await refusal(`${actor} ${what}`, fx.objects.b.ids.approvalTemplate!, randomUUID(), ask)
            expect.soft([answer.status, answer.code], `${actor} ${what}`).toEqual([422, 'CROSS_ORG_REFERENCE'])
          }
        }
      }
      await save(waits('approval.task_created', CANCEL_ROUND_TEMPLATE_ID))
      // A rule that starts approvals may go on naming a template that is gone, but not one of the other organization.
      const rule = await save(starts(mine))
      const change = async (templateId: string) => {
        await name(rule, templateId)
        return fx.call('aAdmin', 'PATCH', `${rules()}/${rule}`, { body: { actionConfig: starts(templateId).actionConfig } })
      }
      const changed = await change(randomUUID())
      expect(changed.status, changed.text).toBe(200)
      expect((await change(fx.objects.b.ids.approvalTemplate!)).code).toBe('CROSS_ORG_REFERENCE')
    })

    it('starts an approval of the own organization, and with a foreign template fails as with none', async () => {
      const rule = await save(starts(await published({})))
      await newRecord()
      // The run waits for the approval.
      const approvals = () => q(`SELECT i.org_id, i.status FROM multitable_automation_approval_bridges b
        JOIN approval_instances i ON i.id = b.approval_instance_id WHERE b.rule_id = $1`, [rule])
      await vi.waitFor(async () => expect(await approvals()).toEqual([{ org_id: fx.orgs.a, status: 'pending' }]), { timeout: 15_000, interval: 100 })
        .catch(async (error) => { throw new Error(`${error}\n${JSON.stringify(await q('SELECT * FROM multitable_automation_executions WHERE rule_id = $1', [rule]))}`) })

      const failures = []
      for (const templateId of [fx.objects.b.ids.approvalTemplate!, randomUUID()]) {
        await q('UPDATE automation_rules SET enabled = false')
        const other = await save(starts(await published({})))
        await name(other, templateId)
        await newRecord()
        const [failed] = await runs(other)
        failures.push([failed.status, String(failed.error).replaceAll(templateId, '<id>')])
      }
      expect(failures).toEqual(Array(2).fill(['failed', 'The referenced object is not available in this organization']))
    })

    it('hears of the tasks and the end of approvals of the own organization', async () => {
      const template = await published({ config: people(fx.users.aAdmin) })
      const [task, end] = [await save(waits('approval.task_created', template, `task-${tag}`)), await save(waits('approval.completed', template, `end-${tag}`))]
      const id = await started(template)
      expect((await runs(task)).map(run => run.status)).toEqual(['success'])
      await done(id, 'aAdmin', { action: 'approve' })
      expect((await runs(end)).map(run => run.status)).toEqual(['success'])
    })

    it('writes the form of an approval into a sheet of the own organization', async () => {
      const template = await published({ config: people(fx.users.aAdmin) })
      const [{ version }] = await q('SELECT active_version_id AS version FROM approval_templates WHERE id = $1', [template])
      const [ofB] = await q('SELECT active_version_id AS version FROM approval_templates WHERE id = $1', [fx.objects.b.ids.approvalTemplate])
      const id = await started(template)
      await done(id, 'aAdmin', { action: 'approve' })
      vi.stubEnv('APPROVAL_FWB_WRITEBACK_ENABLED', 'true')
      vi.stubEnv('AUTOMATION_DURABLE_DELIVERY_ENABLED', 'true')
      const mappings = [{ formFieldId: 'reason', targetFieldId: fx.objects.a.ids.field, targetType: 'text' }]
      const confirm = (templateId: string, sourceTemplateVersionId = version) =>
        fx.call('aAdmin', 'POST', `${rules()}/fwb/confirm`, { body: { templateId, sourceTemplateVersionId, mappings } })
      const answer = await refusal('confirm', fx.objects.b.ids.approvalTemplate!, randomUUID(), templateId => confirm(templateId, ofB.version))
      expect.soft([answer.status, answer.code]).toEqual([404, 'FWB_SOURCE_UNAVAILABLE'])
      const confirmed = await confirm(template)
      expect(confirmed.status, confirmed.text).toBe(200)
      const confirmationHash = confirmed.data.data?.confirmationHash ?? confirmed.data.confirmationHash
      const rule = await save({
        name: 'writes back', triggerType: 'approval.completed', triggerConfig: { templateId: template, outcomes: ['approved'] },
        actionType: 'write_approval_form_values', actionConfig: { mappings, sourceTemplateVersionId: version, confirmationHash },
      })
      const count = async () => (await q('SELECT count(*)::int AS n FROM meta_records WHERE sheet_id = $1', [fx.objects.a.ids.sheet]))[0].n as number
      const before = await count()
      const { getAutomationServiceInstance } = await import('../../src/multitable/automation-service')
      await getAutomationServiceInstance()!.handleApprovalCompletionTrigger({
        version: 1, eventId: `approval:${id}:end`, eventType: 'approval.approved', occurredAt: new Date().toISOString(), source: 'approval-product',
        approval: { instanceId: id, requestNo: null, templateId: template, templateVersionId: version, publishedDefinitionId: null, businessKey: null, workflowKey: null, status: 'approved' },
        transition: { action: 'approve', fromStatus: 'pending', toStatus: 'approved', fromVersion: 0, toVersion: 1, nodeKey: 'approve' },
        actor: { id: fx.users.aAdmin, name: null }, requester: { id: fx.users.aMember },
      } as never)
      const [run] = await runs(rule)
      expect(run.steps[0].status, JSON.stringify(run)).toBe('success')
      expect(await count()).toBe(before + 1)
    })
  })

  it('changes nothing in compatibility mode', async () => {
    await usable(fx.orgs.a, foreign['member group'])
    await inCompatibilityMode(async () => {
      for (const [what, , kind, parts] of references) {
        // The author has no right on that sheet; publishing asks for one in every mode.
        const reply = await publish('aMember', await make(parts(foreign[kind])))
        expect.soft(reply.status, `${what}: ${reply.text}`).toBe(kind === 'sheet' ? 400 : 200)
      }
      const everybody = await published({ config: people(boss, left, foreign.person) })
      const id = await started(everybody)
      const all = [boss, left, foreign.person].sort()
      expect(await seats(id)).toEqual(all)
      expect(await seats(await started(await published({ config: source('user_group', { groupIds: [own['member group']] }) })))).toEqual(all)
      expect(await seats(await started(await published({ config: source('direct_manager') })))).toEqual([left])
      const list = '/api/approval-delegations'
      await ok('aMember', 'POST', list, { delegatorUserId: boss, delegateeUserId: nothing.person, scope: 'all', startAt: '2020-01-01T00:00:00Z', endAt: '2099-01-01T00:00:00Z' })
      expect(await seats(await started(await published({})))).toEqual([nothing.person])
      const mine = await started(await published({ config: people(fx.users.aAdmin) }))
      await done(mine, 'aAdmin', { action: 'transfer', targetUserId: foreign.person })
      expect(await seats(mine)).toEqual([foreign.person])
      await ok('aMember', 'PUT', `/api/approvals/form-drafts/${fx.objects.b.ids.approvalTemplate}`, { signature: 's', data: {} })
    })
  })
})
