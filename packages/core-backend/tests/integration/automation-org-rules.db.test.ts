/**
 * A rule belongs to the organization of the sheet it is saved on: what it may name, whom and what its runs reach, in whose
 * name they run, and what starts them.
 *
 * Saves go over HTTP. Runs are started on the service of the running server, the way its bus, its timers and its queue start
 * them. A rule that names something of another organization is written straight into the table, past the check of a save.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AutomationService } from '../../src/multitable/automation-service'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const mode = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return { ...mode, isMultiOrgStrict: mode.isMultiOrgEnabled }
})

vi.mock('../../src/integrations/dingtalk/robot', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/integrations/dingtalk/robot')>(),
  normalizeDingTalkRobotWebhookUrl: (value: string) => value,
}))

/** Whom a message reached: DingTalk accounts have the id of their user, group addresses the id of their destination. */
const sent: string[] = []
/**
 * Happens once, while a message is on its way: when its token is fetched, or when the address before it answers. What a send
 * holds until it is answered cannot change then, so nothing that is changed here may belong to the send that is answered.
 */
let meanwhile: (() => Promise<unknown>) | undefined
const passing = async (): Promise<void> => {
  const change = meanwhile
  meanwhile = undefined
  await change?.()
}
const localFetch = globalThis.fetch
vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
  const address = input instanceof Request ? input.url : String(input)
  if (address.startsWith('http://127.0.0.1:')) return localFetch(input, init)
  const body = String(init?.body ?? '')
  if (address.includes('/gettoken')) {
    await passing()
    return Response.json({ errcode: 0, access_token: 'token' })
  }
  if (address.startsWith('group-')) {
    sent.push(address)
    await passing()
  } else if (body.includes('userid_list')) sent.push(...String(JSON.parse(body).userid_list).split(','))
  else throw new Error('No request may leave this test')
  return Response.json({ errcode: 0, task_id: 1 })
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

type Org = 'a' | 'b'
type Named = Record<'base' | 'sheet' | 'field' | 'record' | 'template' | 'person' | 'group' | 'destination', string>
type Step = { type: string; config: Record<string, unknown> }
interface StoredRule { org?: Org; owner?: string | null; trigger?: string; when?: object; steps: Step[] }

const text = { titleTemplate: 'Title', bodyTemplate: 'Body' }
const OWNER = 'RULE_OWNER_NOT_IN_ORGANIZATION'
const FLOW = 'workflow_job_v1'
/** Columns of the sheet of the first organization whose values are ids: a link to the sheet itself, people, and who made the record. */
const COLUMNS = { link: 'link-' + randomUUID(), person: 'people-' + randomUUID(), createdBy: 'maker-' + randomUUID() }

describe.skipIf(!url)('automation rules stay inside the organization of their sheet', () => {
  let fx: MultiOrgFixture
  let service: AutomationService
  let named: Record<Org, Named>
  const q = async (sql: string, params?: unknown[]): Promise<any[]> => (await fx.db.query(sql, params)).rows
  const strangers = (): Named => ({
    base: randomUUID(), sheet: randomUUID(), field: randomUUID(), record: randomUUID(),
    template: randomUUID(), person: randomUUID(), group: randomUUID(), destination: randomUUID(),
  })

  /** An account with the permissions of the members of the fixture and a linked DingTalk account. */
  async function person(org: Org = 'a'): Promise<string> {
    const id = 'person-' + randomUUID()
    await q(`INSERT INTO users (id, username, email, name, password_hash, role, is_active, activation_status)
      VALUES ($1, $1, $1 || '@example.test', $1, 'x', 'user', true, 'activated')`, [id])
    await q("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'user'), ($1, 's2a_member')", [id])
    await q(`INSERT INTO user_namespace_admissions (user_id, namespace, enabled)
      SELECT $1, namespace, true FROM user_namespace_admissions WHERE user_id = $2`, [id, fx.users.aMember])
    await q('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [id, fx.orgs[org]])
    await link(id, org)
    return id
  }
  async function link(userId: string, org: Org): Promise<void> {
    const [{ id }] = await q(`INSERT INTO directory_accounts
        (integration_id, provider, corp_id, external_user_id, union_id, external_key, name, is_active)
      SELECT id, 'dingtalk', corp_id, $2, $2, $2, $2, true FROM directory_integrations WHERE id = $1 RETURNING id`,
    [fx.objects[org].ids.integration, userId])
    await q("INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status) VALUES ($1, $2, 'linked')", [id, userId])
  }
  const leave = (userId: string) => q('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [userId])
  const organization = (org: Org, status: string) => q('UPDATE orgs SET status = $2 WHERE org_id = $1', [fx.orgs[org], status])

  /**
   * `change` in a session of its own, when the server is about to make the first statement `at` names. The statement is made once the change is done or is seen to wait. Answers what `run` does, and whether the change had to wait.
   */
  async function against<T>(at: RegExp, change: () => Promise<unknown>, run: () => Promise<T>): Promise<{ value: T; waited: boolean }> {
    const { Client } = await import('pg')
    const query = Client.prototype.query
    let changed: Promise<unknown> | undefined
    let waited = false
    const settled = async () => {
      let done = false
      changed = change().finally(() => { done = true })
      for (const end = Date.now() + 5_000; !done && !waited && Date.now() < end; await new Promise(next => setTimeout(next, 20))) {
        waited = (await q("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ~ '^UPDATE (user_orgs|orgs|dingtalk_group_destinations) '")).length > 0
      }
    }
    const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(function (this: InstanceType<typeof Client>, ...args: any[]) {
      if (changed || !at.test(String(args[0]?.text ?? args[0]))) return (query as any).apply(this, args)
      changed = Promise.resolve()
      const made = settled().then(() => (query as any).apply(this, args))
      // A pool hands a callback over and looks at no answer.
      return typeof args.at(-1) === 'function' ? undefined : made
    } as never)
    try {
      const value = await run()
      expect(changed, `${at} was never made`).toBeDefined()
      await changed
      return { value, waited }
    } finally {
      spy.mockRestore()
    }
  }
  const comeBack = (userId: string) => q('UPDATE user_orgs SET is_active = true WHERE user_id = $1', [userId])

  beforeAll(async () => {
    fx = await createMultiOrgFixture(url!)
    service = (await import('../../src/multitable/automation-service')).getAutomationServiceInstance()!
    const groups = { a: randomUUID(), b: randomUUID() }
    for (const org of ['a', 'b'] as const) {
      const member = fx.users[`${org}Member`]
      await q(`UPDATE directory_integrations SET config = config || '{"workNotificationAgentId":"1"}' WHERE id = $1`, [fx.objects[org].ids.integration])
      await q(`INSERT INTO dingtalk_group_destinations (id, name, webhook_url, created_by, org_id, owner_org_id)
        VALUES ($1, $1, $1, $2, $3, $3)`, ['group-' + org, member, fx.orgs[org]])
      await q('INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, $2, $3)', [groups[org], 'receivers-' + org, fx.orgs[org]])
      await q('INSERT INTO platform_member_group_members (group_id, user_id) VALUES ($1, $2)', [groups[org], member])
      await link(member, org)
      await link(fx.users[`${org}Admin`], org)
    }
    const of = (org: Org): Named => {
      const { base, sheet, field, record, approvalTemplate } = fx.objects[org].ids as Record<string, string>
      return { base, sheet, field, record, template: approvalTemplate, person: fx.users[`${org}Admin`], group: groups[org], destination: 'group-' + org }
    }
    named = { a: of('a'), b: of('b') }
    for (const [type, id] of Object.entries(COLUMNS)) {
      await q('INSERT INTO meta_fields (id, sheet_id, name, type, property) VALUES ($1, $2, $1, $3, $4)',
        [id, named.a.sheet, type, type === 'link' ? { foreignSheetId: named.a.sheet } : {}])
    }
  }, 600_000)

  afterEach(async () => {
    vi.unstubAllEnvs()
    meanwhile = undefined
    sent.length = 0
    await q('UPDATE automation_rules SET enabled = false')
  })

  afterAll(async () => { await fx?.close() }, 120_000)

  /** A reply without the ids the request named. */
  function plain(reply: Pick<Reply, 'status' | 'text'>, names: Record<string, string>): [number, string] {
    return [reply.status, Object.entries(names).reduce((said, [key, id]) => said.replaceAll(id, `<${key}>`), reply.text)]
  }

  const target = (to: Pick<Named, 'base' | 'sheet' | 'record'>) => ({ targetBaseId: to.base, targetSheetId: to.sheet, targetRecordId: to.record })
  /** The record of the own organization, with one part of its address replaced. */
  const mixed = (part: Partial<Named>) => target({ ...named.a, ...part })
  const notify = (userIds: string[], message = 'Hello'): Step => ({ type: 'send_notification', config: { userIds, message } })
  const dingTalk = (config: Record<string, unknown>): Step => ({ type: 'send_dingtalk_person_message', config: { ...config, ...text } })
  const group = (config: Record<string, unknown>): Step => ({ type: 'send_dingtalk_group_message', config: { ...config, ...text } })
  const approval = (templateId: string, more: object = {}): Step => ({
    type: 'start_approval', config: { templateId, formDataMapping: { reason: 'For {{recordId}}' }, requester: { mode: 'trigger_actor' }, ...more },
  })
  const always = { logic: 'and', conditions: [] }

  describe('a save', () => {
    const body = (step: Step, more: object = {}) => ({ triggerType: 'record.created', actionType: step.type, actionConfig: step.config, ...more })
    const flow = (step: Step) => body(step, { executionMode: FLOW, actions: [step] })
    const fill = (fields: Record<string, unknown>): Step => ({ type: 'update_record', config: { fields } })
    const only = (fieldId: string, operator: string, value: unknown) => ({ logic: 'and', conditions: [{ fieldId, operator, value }] })
    const PEOPLE = [422, 'PRINCIPAL_NOT_IN_ORG'], OBJECT = [422, 'CROSS_ORG_REFERENCE']
    // Everything of another organization a rule can name, one name at a time.
    const kinds: Record<string, readonly [refusal: (number | string)[], make: (to: Named) => object]> = {
      'the sheet of a changed record': [OBJECT, to => body({ type: 'update_record', config: { ...target(to), fields: { [named.a.field]: 'x' } } })],
      'the sheet of a deleted record': [OBJECT, to => body({ type: 'delete_record', config: target(to) })],
      'the sheet of a locked record': [OBJECT, to => body({ type: 'lock_record', config: { ...target(to), locked: true } })],
      'the sheet of a new record': [OBJECT, to => body({ type: 'create_record', config: { sheetId: to.sheet, data: { [named.a.field]: 'x' } } })],
      'the receiver of a notification': [PEOPLE, to => body(notify([to.person]))],
      'the receiver of a DingTalk message': [PEOPLE, to => body(dingTalk({ userIds: [to.person] }))],
      'the group that receives a DingTalk message': [PEOPLE, to => body(dingTalk({ memberGroupIds: [to.group] }))],
      'DingTalk groups': [OBJECT, to => body(group({ destinationIds: [to.destination] }))],
      'one DingTalk group': [OBJECT, to => body(group({ destinationId: to.destination }))],
      'the template of an approval': [OBJECT, to => flow(approval(to.template))],
      'the sheet the result of an approval goes to': [OBJECT, to => flow(approval(named.a.template, { resultWriteback: { statusField: named.a.field, ...target(to) } }))],
      'the template whose approvals end': [OBJECT, to => body(notify([named.a.person]), { triggerType: 'approval.completed', triggerConfig: { templateId: to.template, outcomes: ['approved'] } })],
      'the template whose tasks arrive': [OBJECT, to => body(notify([named.a.person]), { triggerType: 'approval.task_created', triggerConfig: { templateId: to.template } })],
      'a receiver in a branch': [PEOPLE, to => flow({ type: 'condition_branch', config: { branches: [{ key: 'one', conditions: always, actions: [dingTalk({ userIds: [to.person] })] }] } })],
      'a DingTalk group in the other branch': [OBJECT, to => flow({ type: 'condition_branch', config: {
        branches: [{ key: 'one', conditions: always, actions: [notify([named.a.person])] }], defaultBranch: { key: 'other', actions: [group({ destinationIds: [to.destination] })] },
      } })],
      'a sheet in a parallel branch': [OBJECT, to => flow({ type: 'parallel_branch', config: {
        joinMode: 'all', branches: [{ key: 'one', actions: [{ type: 'update_record', config: { ...target(to), fields: { [named.a.field]: 'x' } } }] }],
      } })],
      'a notified person in a parallel branch': [PEOPLE, to => flow({ type: 'parallel_branch', config: {
        joinMode: 'all', branches: [{ key: 'one', actions: [notify([to.person])] }],
      } })],
      // What belongs together, with one part of it from elsewhere.
      'the record that is changed, alone': [OBJECT, to => body({ type: 'update_record', config: { ...mixed({ record: to.record }), fields: { [named.a.field]: 'x' } } })],
      'the record that is deleted, alone': [OBJECT, to => body({ type: 'delete_record', config: mixed({ record: to.record }) })],
      'the record that is locked, alone': [OBJECT, to => body({ type: 'lock_record', config: { ...mixed({ record: to.record }), locked: true } })],
      'the base of the record that is changed, alone': [OBJECT, to => body({ type: 'update_record', config: { ...mixed({ base: to.base }), fields: { [named.a.field]: 'x' } } })],
      'a column of the record that is changed, alone': [OBJECT, to => body({ type: 'update_record', config: { ...target(named.a), fields: { [named.a.field]: 'x', [to.field]: 'x' } } })],
      'the record a parallel branch changes, alone': [OBJECT, to => flow({ type: 'parallel_branch', config: {
        joinMode: 'all', branches: [{ key: 'one', actions: [{ type: 'update_record', config: { ...mixed({ record: to.record }), fields: { [named.a.field]: 'x' } } }] }],
      } })],
      'the record the result of an approval goes to, alone': [OBJECT, to => flow(approval(named.a.template, { resultWriteback: { statusField: named.a.field, ...mixed({ record: to.record }) } }))],
      ...Object.fromEntries((['statusField', 'approverField', 'completedAtField'] as const).map(key => [
        `the column of the result of an approval, alone (${key})`, [OBJECT, (to: Named) => flow(approval(named.a.template, { resultWriteback: { [key]: to.field, ...target(named.a) } }))],
      ] as const)),
      'the column of the result on the own sheet': [OBJECT, to => flow(approval(named.a.template, { resultWriteback: { statusField: to.field } }))],
      // Values: what is written into a column of links or of people, and what such a column is compared with.
      'a record that is linked': [OBJECT, to => body(fill({ [COLUMNS.link]: [to.record] }))],
      'a record that is linked besides one of ours': [OBJECT, to => body(fill({ [COLUMNS.link]: `${named.a.record},${to.record}` }))],
      'a record that a new one links to': [OBJECT, to => body({ type: 'create_record', config: { sheetId: named.a.sheet, data: { [COLUMNS.link]: to.record } } })],
      'a person in a cell': [PEOPLE, to => body(fill({ [COLUMNS.person]: [to.person] }))],
      'a person in a cell of a new record': [PEOPLE, to => body({ type: 'create_record', config: { data: { [COLUMNS.person]: to.person } } })],
      'a person in a cell of a later step': [PEOPLE, to => body(fill({ [named.a.field]: 'x' }), { actions: [fill({ [named.a.field]: 'x' }), fill({ [COLUMNS.person]: [to.person] })] })],
      'a linked record in a parallel branch': [OBJECT, to => flow({ type: 'parallel_branch', config: { joinMode: 'all', branches: [{ key: 'one', actions: [fill({ [COLUMNS.link]: [to.record] })] }] } })],
      'a linked record in a branch': [OBJECT, to => flow({ type: 'condition_branch', config: { branches: [{ key: 'one', conditions: always, actions: [fill({ [COLUMNS.link]: [to.record] })] }] } })],
      'a linked record a condition asks for': [OBJECT, to => body(fill({ [named.a.field]: 'x' }), { conditions: only(COLUMNS.link, 'in', [to.record]) })],
      'a linked record a condition in a group asks for': [OBJECT, to => body(fill({ [named.a.field]: 'x' }), { conditions: { logic: 'or', conditions: [only(named.a.field, 'equals', 'x'), only(COLUMNS.link, 'equals', to.record)] } })],
      'a person a condition asks for': [PEOPLE, to => body(fill({ [named.a.field]: 'x' }), { conditions: only(COLUMNS.person, 'not_in', [to.person]) })],
      'a maker a condition asks for': [PEOPLE, to => body(fill({ [named.a.field]: 'x' }), { conditions: only(COLUMNS.createdBy, 'equals', to.person) })],
      'a linked record a branch asks for': [OBJECT, to => flow({ type: 'condition_branch', config: { branches: [{ key: 'one', conditions: only(COLUMNS.link, 'in', [to.record]), actions: [fill({ [named.a.field]: 'x' })] }] } })],
      'the linked record that starts it': [OBJECT, to => body(fill({ [named.a.field]: 'x' }), { triggerType: 'field.value_changed', triggerConfig: { fieldId: COLUMNS.link, condition: 'equals', value: to.record } })],
      'the person who starts it': [PEOPLE, to => body(fill({ [named.a.field]: 'x' }), { triggerType: 'field.value_changed', triggerConfig: { fieldId: COLUMNS.person, condition: 'changed_to', value: [to.person] } })],
      'a receiver of a later step': [PEOPLE, to => body(notify([named.a.person]), { actions: [notify([named.a.person]), dingTalk({ userIds: [named.a.person, to.person] })] })],
    }
    const root = () => `/api/multitable/sheets/${named.a.sheet}/automations`
    const create = (rule: object, actor: ActorKey = 'aMember') => fx.call(actor, 'POST', root(), { body: { name: 'rule', enabled: false, ...rule } })
    const edit = (id: string, change: object, actor: ActorKey = 'aMember') => fx.call(actor, 'PATCH', `${root()}/${id}`, { body: change })
    const table = () => q('SELECT * FROM automation_rules WHERE sheet_id = $1 ORDER BY id', [named.a.sheet])

    describe.each(['aMember', 'aAdmin'] as const)('by %s', actor => {
      it.each(Object.keys(kinds))('refuses %s in another organization in the words for one that does not exist', async kind => {
        const [refusal, make] = kinds[kind]!
        const own = await create(make(named.a), actor)
        expect(own.status, own.text).toBe(200)
        const before = await table()
        for (const save of [(rule: object) => create(rule, actor), (rule: object) => edit(own.data.data.rule.id, rule, actor)]) {
          const nobody = strangers()
          const foreign = await save(make(named.b))
          expect.soft([foreign.status, foreign.code]).toEqual(refusal)
          expect.soft(plain(foreign, named.b)).toEqual(plain(await save(make(nobody)), nobody))
        }
        expect(await table()).toEqual(before)
      })
    })

    it('lets a rule keep what it named when that is gone, and adds nothing foreign to it', async () => {
      const gone = strangers()
      const keeps: Step[] = [
        dingTalk({ userIds: [gone.person], memberGroupIds: [gone.group] }), group({ destinationIds: [gone.destination] }), approval(gone.template),
      ]
      for (const step of keeps) {
        const id = await store({ steps: [step] })
        const changed = { ...step, config: { ...step.config, titleTemplate: 'Another title', formDataMapping: { reason: 'Again {{recordId}}' } } }
        const saved = await edit(id, flow(changed))
        expect.soft([step.type, saved.status, saved.text]).toEqual([step.type, 200, expect.any(String)])
      }
      const id = await store({ steps: [group({ destinationIds: [gone.destination] })] })
      expect((await edit(id, flow(group({ destinationIds: [gone.destination, named.b.destination] })))).code).toBe('CROSS_ORG_REFERENCE')
      const foreign = await store({ steps: [group({ destinationIds: [named.b.destination] })] })
      expect((await edit(foreign, { name: 'renamed' })).code).toBe('CROSS_ORG_REFERENCE')
      for (const step of [dingTalk({ userIds: [named.a.person, named.b.person] }), dingTalk({ memberGroupIds: [named.b.group] })]) {
        for (const steps of [[step], [notify([named.a.person]), step]]) {
          const old = await store({ steps })
          expect.soft((await edit(old, { name: 'renamed' })).code).toBe('PRINCIPAL_NOT_IN_ORG')
          expect.soft((await edit(old, { enabled: false })).status).toBe(200)
        }
      }
    })

    it('lets a rule keep a linked record that is gone and a person who left, and adds nobody and nothing foreign to them', async () => {
      const [record, left] = [randomUUID(), await person()]
      await q("INSERT INTO meta_records (id, sheet_id, data) VALUES ($1, $2, '{}')", [record, named.a.sheet])
      const values = (records: string[], people: string[]) => ({
        ...body(fill({ [COLUMNS.link]: records, [COLUMNS.person]: people })),
        conditions: { logic: 'and', conditions: [only(COLUMNS.link, 'in', records), only(COLUMNS.person, 'in', people)] },
      })
      const made = await create(values([record], [left]))
      expect(made.status, made.text).toBe(200)
      const id = made.data.data.rule.id
      await q('DELETE FROM meta_records WHERE id = $1', [record])
      await leave(left)
      for (const change of [{ name: 'renamed' }, values([record, named.a.record], [left, named.a.person]), { enabled: true }, { enabled: false }]) {
        const reply = await edit(id, change)
        expect.soft([reply.status, reply.code], JSON.stringify(change)).toEqual([200, undefined])
      }
      const before = await table()
      for (const one of [named.b.record, randomUUID()]) {
        expect.soft((await edit(id, values([record, one], [left]))).code).toBe('CROSS_ORG_REFERENCE')
        expect.soft((await edit(id, { conditions: only(COLUMNS.link, 'equals', one) })).code).toBe('CROSS_ORG_REFERENCE')
      }
      for (const one of [named.b.person, randomUUID()]) {
        expect.soft((await edit(id, values([record], [left, one]))).code).toBe('PRINCIPAL_NOT_IN_ORG')
        expect.soft((await edit(id, { conditions: only(COLUMNS.person, 'equals', one) })).code).toBe('PRINCIPAL_NOT_IN_ORG')
      }
      // A new rule starts without them.
      expect.soft((await create(values([record], [named.a.person]))).code).toBe('CROSS_ORG_REFERENCE')
      expect.soft((await create(values([named.a.record], [left]))).code).toBe('PRINCIPAL_NOT_IN_ORG')
      expect(await table()).toEqual(before)
      // What an old rule names elsewhere does not stay when it is changed. It can be switched off.
      for (const [step, code] of [[fill({ [COLUMNS.link]: [named.b.record] }), 'CROSS_ORG_REFERENCE'], [fill({ [COLUMNS.person]: [named.b.person] }), 'PRINCIPAL_NOT_IN_ORG']] as const) {
        const foreign = await store({ steps: [step] })
        expect.soft((await edit(foreign, { name: 'renamed' })).code).toBe(code)
        expect.soft((await edit(foreign, { enabled: false })).status).toBe(200)
      }
    })

    it('takes a linked record only from the sheet the link points to, and keeps the one it has when the link points elsewhere', async () => {
      const [sheet, record] = [randomUUID(), randomUUID()]
      await q('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, $1, $2)', [sheet, named.a.base])
      await q("INSERT INTO meta_records (id, sheet_id, data) VALUES ($1, $2, '{}')", [record, sheet])
      const uses: Record<string, (id: string) => object> = {
        'a written value': id => body(fill({ [COLUMNS.link]: [id] })),
        'a value of a new record': id => body({ type: 'create_record', config: { sheetId: named.a.sheet, data: { [COLUMNS.link]: [id] } } }),
        'a condition': id => ({ ...body(fill({ [named.a.field]: 'x' })), conditions: only(COLUMNS.link, 'in', [id]) }),
        'a trigger': id => body(fill({ [named.a.field]: 'x' }), { triggerType: 'field.value_changed', triggerConfig: { fieldId: COLUMNS.link, condition: 'equals', value: id } }),
      }
      for (const [use, make] of Object.entries(uses)) {
        const own = await create(make(named.a.record))
        expect(own.status, use).toBe(200)
        const before = await table()
        const ids = [record, randomUUID()]
        const replies = [...await Promise.all(ids.map(id => create(make(id)))), ...await Promise.all(ids.map(id => edit(own.data.data.rule.id, make(id))))]
        expect.soft(replies.map(reply => [reply.status, reply.code]), use).toEqual(Array(4).fill([422, 'CROSS_ORG_REFERENCE']))
        expect.soft(new Set(replies.map(reply => reply.text)).size, use).toBe(1)
        expect.soft(await table(), use).toEqual(before)
      }
      const kept = (await create(uses['a written value']!(named.a.record))).data.data.rule.id
      await q('UPDATE meta_fields SET property = $2 WHERE id = $1', [COLUMNS.link, { foreignSheetId: sheet }])
      try {
        expect.soft((await edit(kept, { name: 'renamed' })).status).toBe(200)
        expect.soft((await edit(kept, { ...uses['a written value']!(named.a.record), name: 'again' })).status).toBe(200)
        expect.soft((await edit(kept, uses['a written value']!(record))).status).toBe(200)
        expect.soft((await create(uses['a written value']!(named.a.record))).code).toBe('CROSS_ORG_REFERENCE')
      } finally {
        await q('UPDATE meta_fields SET property = $2 WHERE id = $1', [COLUMNS.link, { foreignSheetId: named.a.sheet }])
      }
    })

    it('keeps what is gone, moved or has left for the column that had it, and takes it for no other one', async () => {
      const [sheet, moved, gone, left] = [randomUUID(), randomUUID(), randomUUID(), await person()]
      const other = { link: 'link-' + randomUUID(), person: 'people-' + randomUUID() }
      await q('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, $1, $2)', [sheet, named.a.base])
      await q("INSERT INTO meta_records (id, sheet_id, data) VALUES ($1, $3, '{}'), ($2, $3, '{}')", [moved, gone, named.a.sheet])
      await q("INSERT INTO meta_fields (id, sheet_id, name, type, property) VALUES ($1, $3, $1, 'link', $4), ($2, $3, $2, 'person', '{}')",
        [other.link, other.person, named.a.sheet, { foreignSheetId: sheet }])
      const shapes: Record<string, (values: Record<string, unknown>) => object> = {
        'a changed record': values => body(fill(values)),
        'a new record': values => body({ type: 'create_record', config: { sheetId: named.a.sheet, data: values } }),
        'a condition': values => ({ ...body(fill({ [named.a.field]: 'x' })), conditions: { logic: 'and', conditions: Object.entries(values).map(([column, value]) => only(column, 'in', value)) } }),
      }
      const had = { [COLUMNS.link]: [moved, gone], [COLUMNS.person]: [left] }
      const rules: Record<string, string> = {}
      for (const [shape, make] of Object.entries(shapes)) {
        const made = await create(make(had))
        expect(made.status, made.text).toBe(200)
        rules[shape] = made.data.data.rule.id
      }
      await q('DELETE FROM meta_records WHERE id = $1', [gone])
      await leave(left)
      for (const [shape, make] of Object.entries(shapes)) {
        const answer = async (values: Record<string, unknown>) => (({ status, code }) => [status, code])(await edit(rules[shape]!, make(values)))
        expect.soft(await answer(had), shape).toEqual([200, undefined])
        for (const record of [moved, gone]) expect.soft(await answer({ ...had, [other.link]: [record] }), `${shape}: the record`).toEqual(OBJECT)
        expect.soft(await answer({ ...had, [other.person]: [left] }), `${shape}: the person`).toEqual(PEOPLE)
        expect.soft(await answer({ ...had, [other.person]: [named.a.person] }), `${shape}: somebody here`).toEqual([200, undefined])
      }
    })

    it('takes the value of any other column as it is written', async () => {
      const text = [named.b.record, named.b.person, randomUUID()]
      for (const value of text) {
        const reply = await create({ ...body(fill({ [named.a.field]: value })), conditions: only(named.a.field, 'equals', value) })
        expect.soft(reply.status, reply.text).toBe(200)
      }
    })

    it('switches a rule off although one of its receivers left', async () => {
      const receiver = await person()
      const id = await store({ steps: [notify([receiver])] })
      await leave(receiver)
      const off = await edit(id, { enabled: false })
      expect([off.status, off.data?.data?.rule?.enabled], off.text).toEqual([200, false])
      expect((await edit(id, { enabled: true })).code).toBe('PRINCIPAL_NOT_IN_ORG')
      expect(await q('SELECT enabled FROM automation_rules WHERE id = $1', [id])).toEqual([{ enabled: false }])
    })

    it('refuses a notification to a member who may not be picked for the sheet in other words than one to a stranger', async () => {
      const member = await person()
      await q('DELETE FROM user_roles WHERE user_id = $1', [member])
      expect(await create(body(notify([member])))).toMatchObject({ status: 400, code: 'RECIPIENT_NOT_AUTHORIZED' })
      expect(await create(body(notify([randomUUID()])))).toMatchObject({ status: 422, code: 'PRINCIPAL_NOT_IN_ORG' })
    })

    it('refuses a record or a column of another sheet than the one it is named with, in the own organization too', async () => {
      const [base, sheet, field, record] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
      await q('INSERT INTO meta_bases (id, name, org_id) VALUES ($1, $1, $2)', [base, fx.orgs.a])
      await q('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, $1, $2)', [sheet, base])
      await q("INSERT INTO meta_fields (id, sheet_id, name, type, property) VALUES ($1, $2, 'Other', 'string', '{}')", [field, sheet])
      await q("INSERT INTO meta_records (id, sheet_id, data) VALUES ($1, $2, '{}')", [record, sheet])
      const other = { ...named.a, base, sheet, field, record }
      const change = (to: object, column: string) => body({ type: 'update_record', config: { ...to, fields: { [column]: 'x' } } })
      const result = (to: object, column: string) => flow(approval(named.a.template, { resultWriteback: { statusField: column, ...to } }))
      const before = await table()
      for (const make of [change, result]) {
        for (const [to, column] of [
          [mixed({ record }), named.a.field], [mixed({ sheet }), named.a.field], [mixed({ base }), named.a.field], [target(named.a), field],
          [target({ ...other, record: named.a.record }), field], [target(other), named.a.field],
        ] as const) expect.soft((await create(make(to, column))).code, JSON.stringify([to, column])).toBe('CROSS_ORG_REFERENCE')
      }
      expect(await table()).toEqual(before)
      // All of it from one place is a target like any other, in another base as well.
      for (const make of [change, result]) expect((await create(make(target(other), field))).status).toBe(200)
      // A rule whose target went can be renamed and switched off, and pointed at nothing else.
      const id = (await create(change(target(other), field))).data.data.rule.id
      await q('DELETE FROM meta_records WHERE id = $1', [record])
      expect((await edit(id, { name: 'renamed' })).status).toBe(200)
      expect((await edit(id, change({ ...target(other), targetRecordId: randomUUID() }, field))).code).toBe('CROSS_ORG_REFERENCE')
    })

    it('does not let an old rule keep a target that is there and is not of the sheet it is named with', async () => {
      const [base, sheet, field, record] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
      await q('INSERT INTO meta_bases (id, name, org_id) VALUES ($1, $1, $2)', [base, fx.orgs.a])
      await q('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, $1, $2)', [sheet, named.a.base])
      await q("INSERT INTO meta_fields (id, sheet_id, name, type, property) VALUES ($1, $2, 'Other', 'string', '{}')", [field, sheet])
      await q("INSERT INTO meta_records (id, sheet_id, data) VALUES ($1, $2, '{}')", [record, sheet])
      const change = (to: object, column: string = named.a.field): Step => ({ type: 'update_record', config: { ...to, fields: { [column]: 'x' } } })
      const result = (to: object, column: string = named.a.field): Step => approval(named.a.template, { resultWriteback: { statusField: column, ...to } })
      const wrong: Record<string, Parameters<typeof change>> = {
        'a record of another organization': [mixed({ record: named.b.record })], 'a base of another organization': [mixed({ base: named.b.base })],
        'a sheet of another organization': [mixed({ sheet: named.b.sheet })], 'a record of another sheet': [mixed({ record })],
        'another sheet': [mixed({ sheet })], 'another base': [mixed({ base })], 'a column of another sheet': [target(named.a), field],
      }
      for (const [what, [to, column]] of Object.entries(wrong)) {
        for (const make of [change, result]) {
          const id = await store({ steps: [make(to, column)] })
          expect.soft((await edit(id, { name: 'renamed' })).code, `${what}: a name`).toBe('CROSS_ORG_REFERENCE')
          expect.soft((await edit(id, flow(make(to, column)))).code, `${what}: saved again`).toBe('CROSS_ORG_REFERENCE')
          expect.soft((await edit(id, { enabled: false })).status, `${what}: off`).toBe(200)
        }
      }
      const gone: Record<string, Parameters<typeof change>> = {
        'its record': [mixed({ record: randomUUID() })], 'its base': [mixed({ base: randomUUID() })], 'its column': [target(named.a), randomUUID()],
        'its sheet and all of it': [mixed({ sheet: randomUUID(), record: randomUUID() }), randomUUID()],
      }
      for (const [what, [to, column]] of Object.entries(gone)) {
        for (const make of [change, result]) {
          expect.soft((await edit(await store({ steps: [make(to, column)] }), { name: 'renamed' })).status, `without ${what}`).toBe(200)
        }
      }
    })

    it.each([
      ['somebody', (userIds: string[], _: string[]) => dingTalk({ userIds })], ['a group', (_: string[], memberGroupIds: string[]) => dingTalk({ memberGroupIds })],
    ] as const)('lets %s who is no longer there stay a receiver of a DingTalk message, and be one again only after coming back', async (_, step) => {
      const [receiver, members] = [await person(), randomUUID()]
      await q('INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, $2, $3)', [members, members, fx.orgs.a])
      const gone = () => step([receiver], [members])
      const id = await store({ steps: [gone()] })
      await leave(receiver)
      await q('DELETE FROM platform_member_groups WHERE id = $1', [members])
      const PRINCIPAL = [422, 'PRINCIPAL_NOT_IN_ORG']
      const answer = async (change: object) => {
        const reply = await edit(id, change)
        return [reply.status, reply.code]
      }
      // The same use of it: a new title, and the step moved behind another one.
      expect(await answer({ name: 'renamed' })).toEqual([200, undefined])
      expect(await answer({ ...flow(notify([named.a.person])), actions: [notify([named.a.person]), gone()] })).toEqual([200, undefined])
      // Another use of it, in another step or in a branch.
      const before = await q('SELECT * FROM automation_rules WHERE id = $1', [id])
      expect(await answer({ actions: [notify([named.a.person]), gone(), gone()] })).toEqual(PRINCIPAL)
      expect(await answer({ actions: [gone(), { type: 'condition_branch', config: { branches: [{ key: 'one', conditions: always, actions: [gone()] }] } }] })).toEqual(PRINCIPAL)
      expect(await q('SELECT * FROM automation_rules WHERE id = $1', [id])).toEqual(before)
      // Off is always possible, on again is a new use.
      expect(await answer({ enabled: false })).toEqual([200, undefined])
      expect(await answer({ name: 'renamed again' })).toEqual([200, undefined])
      expect(await answer({ enabled: true })).toEqual(PRINCIPAL)
      expect(await answer({ enabled: true, name: 'on again' })).toEqual(PRINCIPAL)
      expect(await q('SELECT enabled FROM automation_rules WHERE id = $1', [id])).toEqual([{ enabled: false }])
    })

    it.each([
      ['somebody', (id: string) => dingTalk({ userIds: [id] })], ['a group', (id: string) => dingTalk({ memberGroupIds: [id] })],
    ] as const)('takes the first step of a rule for one use of %s, though the rule has it twice', async (_, to) => {
      const gone = to(randomUUID()), here = notify([named.a.person])
      const branch = { type: 'condition_branch', config: { branches: [{ key: 'one', conditions: always, actions: [gone] }] } }
      const id = await store({ steps: [gone] })
      const row = () => q('SELECT * FROM automation_rules WHERE id = $1', [id])
      const before = await row()
      // Moved behind another step and named once more, in one change.
      for (const actions of [[here, gone, gone], [here, gone, branch], [gone, branch]]) {
        expect.soft((await edit(id, { ...flow(actions[0]!), actions })).code, JSON.stringify(actions)).toBe('PRINCIPAL_NOT_IN_ORG')
      }
      expect(await row()).toEqual(before)
      expect((await edit(id, { ...flow(here), actions: [here, gone] })).status).toBe(200)
      expect((await edit(id, { ...flow(here), actions: [here, branch] })).status).toBe(200)
      // The copy of the first step is not run, and names nobody the steps may not.
      const other = to(randomUUID())
      expect((await edit(id, { actionType: other.type, actionConfig: other.config })).code).toBe('PRINCIPAL_NOT_IN_ORG')
      expect((await create({ ...flow(other), actions: [here] })).code).toBe('PRINCIPAL_NOT_IN_ORG')
      expect((await edit(id, { actionType: gone.type, actionConfig: gone.config })).status).toBe(200)
    })

    it('binds integration work to the organization of the sheet, whatever else its creator belongs to', async () => {
      vi.stubEnv('INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED', 'true')
      const creator = await person()
      const input = () => ({
        name: 'finished', triggerType: 'integration.run_finished', triggerConfig: { job: { kind: 'pipeline', pipelineId: 'pipeline' }, statuses: ['failed'] },
        actionType: 'send_notification', actionConfig: notify([named.a.person]).config, createdBy: creator, enabled: false,
      })
      await q('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [creator, fx.orgs.b])
      const rule = await service.createRule(named.a.sheet, input())
      expect(rule.trigger_config.binding).toEqual({ principalId: creator, tenantId: fx.orgs.a })
      await q('UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2', [creator, fx.orgs.a])
      await expect(service.createRule(named.a.sheet, input())).rejects.toThrow('none found')
      const edited = await edit(rule.id, { triggerConfig: input().triggerConfig }, 'aAdmin')
      expect([edited.status, edited.text]).toEqual([400, expect.stringContaining('none found')])
      expect((await service.getRule(rule.id))!.trigger_config.binding).toEqual({ principalId: creator, tenantId: fx.orgs.a })
    })
  })

  /** Writes a rule into the table, on, and switches every other one off. */
  async function store({ org = 'a', owner = fx.users[`${org}Member`], trigger = 'record.created', when = {}, steps }: StoredRule): Promise<string> {
    const id = 'atr_' + randomUUID()
    await q('UPDATE automation_rules SET enabled = false')
    await q(`INSERT INTO automation_rules
        (id, sheet_id, name, trigger_type, trigger_config, action_type, action_config, actions, execution_mode, enabled, created_by, created_at)
      VALUES ($1, $2, $1, $3, $4::jsonb, $5, $6::jsonb, $7::jsonb, $8, true, $9, now() - interval '2 days')`,
    [id, named[org].sheet, trigger, JSON.stringify(when), steps[0]!.type, JSON.stringify(steps[0]!.config), JSON.stringify(steps), FLOW, owner])
    return id
  }
  const event = (org: Org, actorId = fx.users[`${org}Member`], eventId: string = randomUUID()) =>
    ({ sheetId: named[org].sheet, recordId: named[org].record, data: {}, actorId, _eventId: eventId, _automationDepth: 0 })
  const created = (payload: ReturnType<typeof event>) => service.handleEvent('multitable.record.created', payload)
  const runs = (rule: string) => q('SELECT id, status, error, steps FROM multitable_automation_executions WHERE rule_id = $1 ORDER BY created_at', [rule])
  async function run(rule: StoredRule, actorId?: string): Promise<any> {
    const id = await store(rule)
    await created(event(rule.org ?? 'a', actorId))
    const recorded = await runs(id)
    expect(recorded).toHaveLength(1)
    return recorded[0]
  }
  const notified = async (message: string) => (await q('SELECT user_id FROM meta_record_subscription_notifications WHERE message = $1 ORDER BY user_id', [message])).map(row => row.user_id)
  const tick = async (rule: string) => {
    const { toExecutorRule } = await import('../../src/multitable/automation-service')
    await (service as any).scheduler.callback(toExecutorRule((await service.getRule(rule))!))
  }
  const completion = (instanceId: string, templateId: string, toStatus: 'approved' | 'rejected' = 'approved'): any => ({
    version: 1, eventId: `approval:${instanceId}:1:approval.${toStatus}`, eventType: `approval.${toStatus}`, occurredAt: new Date().toISOString(), source: 'approval-product',
    approval: { instanceId, requestNo: null, templateId, templateVersionId: null, publishedDefinitionId: null, businessKey: null, workflowKey: null },
    transition: { action: 'approve', fromStatus: 'pending', toStatus, fromVersion: 0, toVersion: 1, nodeKey: 'approve' }, actor: { id: fx.users.aAdmin, name: null }, requester: { id: fx.users.aMember },
  })
  const task = (instanceId: string, templateId: string): any => ({
    version: 1, eventId: `task:${instanceId}`, eventType: 'approval.task_created', occurredAt: new Date().toISOString(), source: 'approval-product',
    approval: completion(instanceId, templateId).approval, task: { nodeKey: 'approve', entryEpoch: 1, assigneeUserId: fx.users.aAdmin, sourceStep: 1 }, requester: { id: fx.users.aMember },
  })
  const job = { kind: 'pipeline', pipelineId: 'pipeline' }
  /** What a rule waits for that hears of the integration runs of an organization. */
  const jobOf = (org: Org, principalId = fx.users[`${org}Member`]) => ({ job, statuses: ['failed'], binding: { tenantId: fx.orgs[org], principalId } })
  function finish(org: Org): () => Promise<void> {
    vi.stubEnv('INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED', 'true')
    const finished: any = {
      eventId: 'finished-' + randomUUID(), occurredAt: new Date().toISOString(), job, status: 'failed', canApply: false,
      counts: { read: 0, cleaned: 0, written: 0, failed: 1, add: 0, update: 0, skip: 0, inactive: 0, manual_confirm: 0 },
      durationMs: 1, attempts: 1, triggeredBy: 'schedule', _automationDepth: 0,
    }
    return () => service.dispatchIntegrationRunFinished(finished, { tenantId: fx.orgs[org] })
  }
  async function instance(org: Org): Promise<string> {
    const id = 'instance-' + randomUUID()
    await q("INSERT INTO approval_instances (id, org_id, status, current_node_key) VALUES ($1, $2, 'pending', 'approve')", [id, fx.orgs[org]])
    return id
  }

  /** An approval whose form links a record of `to`, and a rule that writes a value of the form there; `deliver` is its end. */
  async function formRule(to: Named, owner = fx.users.aMember): Promise<{ rule: string; deliver: () => Promise<void> }> {
    vi.stubEnv('APPROVAL_FWB_WRITEBACK_ENABLED', 'true')
    vi.stubEnv('AUTOMATION_DURABLE_DELIVERY_ENABLED', 'true')
    const [version, approved, template] = [randomUUID(), await instance('a'), named.a.template]
    const fields = [{ id: 'value', type: 'text', label: 'Value' }, { id: 'link', type: 'record-link', label: 'Record', props: { baseId: to.base, sheetId: to.sheet } }]
    await q(`INSERT INTO approval_template_versions (id, template_id, version, status, form_schema)
      SELECT $1, $2, max(version) + 1, 'published', $3 FROM approval_template_versions WHERE template_id = $2`, [version, template, JSON.stringify({ fields })])
    await q("UPDATE approval_instances SET status = 'approved', template_id = $2, template_version_id = $3, form_snapshot = $4 WHERE id = $1",
      [approved, template, version, JSON.stringify({ value: 'x', link: { recordId: to.record } })])
    const rule = await store({ owner, trigger: 'approval.completed', when: { templateId: template }, steps: [{ type: 'write_approval_form_values', config: {
      mode: 'update', recordLinkFieldId: 'link', sourceTemplateVersionId: version, confirmationHash: '0'.repeat(64),
      mappings: [{ formFieldId: 'value', targetFieldId: to.field, targetType: 'text' }],
    } }] })
    const end = completion(approved, template)
    end.approval.templateVersionId = version
    return { rule, deliver: () => service.handleApprovalCompletionTrigger(end) }
  }

  describe('a run', () => {
    it.each(['update_record', 'delete_record', 'lock_record', 'create_record'])('ends %s on a foreign sheet like one on a missing sheet', async type => {
      const records = () => q('SELECT * FROM meta_records WHERE sheet_id = $1 ORDER BY id', [named.b.sheet])
      const before = await records()
      const answers = []
      for (const to of [named.b, strangers()]) {
        const config = type === 'create_record' ? { sheetId: to.sheet, targetBaseId: to.base, data: { [to.field]: 'x' } }
          : { ...target(to), ...(type === 'update_record' ? { fields: { [to.field]: 'x' } } : { locked: true }) }
        const { status, error, steps } = await run({ owner: fx.users.aAdmin, steps: [{ type, config }, notify([named.a.person])] })
        expect.soft([status, steps.map((step: any) => step.status)]).toEqual(['failed', ['failed', 'skipped']])
        answers.push(plain({ status: 0, text: error }, to))
      }
      expect(answers[0]).toEqual(answers[1])
      expect(answers[0]![1]).toContain('<sheet> is missing')
      expect(await records()).toEqual(before)
    })

    it('leaves out receivers of a notification who are no active members, says how many, and goes on', async () => {
      const left = await person()
      await leave(left)
      const message = randomUUID()
      const heard: string[][] = []
      const { eventBus } = await import('../../src/integration/events/event-bus')
      const subscription = eventBus.subscribe<{ userIds: string[]; message: string }>('automation.notification', payload => {
        if (payload.message === message) heard.push(payload.userIds)
      })
      const { status, steps } = await run({ steps: [notify([left, named.a.person, named.b.person], message), group({ destinationIds: [named.a.destination] })] })
      eventBus.unsubscribe(subscription)
      expect([status, steps[0].output]).toEqual(['success', {
        notifiedUsers: 1, persisted: 1, skippedRecipientCount: 2, skippedReasonCounts: { notLinked: 0, inactive: 0, notFound: 2 },
      }])
      expect([await notified(message), heard, sent]).toEqual([[named.a.person], [[named.a.person]], [named.a.destination]])
    })

    it('skips a notification nobody is left for', async () => {
      const message = randomUUID()
      const { status, steps } = await run({ steps: [notify([named.b.person], message)] })
      expect([status, steps[0].status, steps[0].error]).toEqual(['skipped', 'skipped', expect.stringContaining('RECIPIENT_NOT_AUTHORIZED')])
      expect(steps[0].output).toMatchObject({ notifiedUsers: 0, persisted: 0, skippedRecipientCount: 1 })
      expect(await notified(message)).toEqual([])
    })

    it('counts who leaves between the check of the receivers and the insert like who had left before', async () => {
      const left = await person()
      const { deps } = (service as any).executor
      const { transaction } = deps
      const { eventBus } = await import('../../src/integration/events/event-bus')
      let heard: Array<[string, string[]]> = []
      const subscription = eventBus.subscribe<{ userIds: string[]; message: string }>('automation.notification', payload => {
        heard.push([payload.message, payload.userIds])
      })
      const spy = vi.spyOn(deps, 'transaction').mockImplementation(async (handler: any) => {
        await leave(left)
        return transaction(handler)
      })
      try {
        for (const [others, status] of [[[named.a.person], 'success'], [[], 'skipped']] as Array<[string[], string]>) {
          await comeBack(left)
          const message = randomUUID()
          const { steps } = await run({ steps: [notify([left, ...others], message)] })
          expect([steps[0].status, steps[0].output]).toEqual([status, {
            notifiedUsers: others.length, persisted: others.length, skippedRecipientCount: 1, skippedReasonCounts: { notLinked: 0, inactive: 0, notFound: 1 },
          }])
          expect(await notified(message)).toEqual(others)
          // Whoever listens hears of those it was written to, and of nobody else.
          expect(heard.filter(([text]) => text === message)).toEqual(others.length ? [[message, others]] : [])
          heard = []
        }
      } finally {
        spy.mockRestore()
        eventBus.unsubscribe(subscription)
      }
    })

    it('sends a DingTalk message to active members only, named themselves or by a group', async () => {
      const [left, here] = [await person(), await person()]
      for (const id of [left, here, fx.users.bMember]) {
        await q('INSERT INTO platform_member_group_members (group_id, user_id) VALUES ($1, $2)', [named.a.group, id])
      }
      await leave(left)
      const { status, steps } = await run({ steps: [dingTalk({ userIds: [named.a.person, named.b.person], memberGroupIds: [named.a.group] })] })
      expect(status, JSON.stringify(steps)).toBe('success')
      expect(steps[0].output).toMatchObject({ notifiedUsers: 3, skippedRecipientCount: 3, skippedReasonCounts: { notLinked: 0, inactive: 0, notFound: 3 } })
      expect([...sent].sort()).toEqual([fx.users.aMember, named.a.person, here].sort())
      // The place in the group outlives the membership.
      expect(await q('SELECT 1 FROM platform_member_group_members WHERE group_id = $1 AND user_id = $2', [named.a.group, left])).toHaveLength(1)
    })

    it.each([
      ['a group of receivers', 'group', (to: Named) => dingTalk({ userIds: [named.a.person], memberGroupIds: [to.group] })],
      ['a DingTalk group', 'destination', (to: Named) => group({ destinationIds: [named.a.destination, to.destination] })],
    ] as const)('sends nothing when %s belongs to another organization, as if it did not exist', async (_, name, step) => {
      const nobody = strangers()
      const foreign = await run({ steps: [step(named.b)] })
      const missing = await run({ steps: [step(nobody)] })
      expect(String(foreign.error)).toContain(`not found: ${named.b[name]}`)
      expect(plain({ status: 0, text: foreign.error }, named.b)).toEqual(plain({ status: 0, text: missing.error }, nobody))
      expect([foreign.status, missing.status, sent]).toEqual(['failed', 'failed', []])
    })

    it('starts no approval for somebody outside the organization, as for somebody unknown', async () => {
      const approvals = () => q('SELECT id FROM approval_instances ORDER BY id')
      const before = await approvals()
      const nobody = randomUUID()
      const answers = []
      for (const actor of [fx.users.bMember, nobody]) {
        const { status, error } = await run({ steps: [approval(named.a.template)] }, actor)
        answers.push(plain({ status: 0, text: `${status}: ${error}` }, { actor }))
      }
      expect(answers[0]).toEqual(answers[1])
      expect(answers[0]![1]).toMatch(/^failed: .*requester/)
      expect(await approvals()).toEqual(before)
      expect((await run({ steps: [approval(named.a.template)] })).status).toBe('running')
      expect(await approvals()).toHaveLength(before.length + 1)
    })

    it('writes the result of an approval into no foreign sheet, as into none that is missing', async () => {
      const record = () => q('SELECT * FROM meta_records WHERE id = $1', [named.b.record])
      const before = await record()
      const answers = []
      for (const to of [named.b, strangers()]) {
        const { id } = await run({ steps: [approval(named.a.template, { resultWriteback: { statusField: to.field, ...target(to) } })] })
        const [bridge] = await q('SELECT approval_instance_id AS instance FROM multitable_automation_approval_bridges WHERE execution_id = $1', [id])
        await service.handleApprovalCompletionEvent(completion(bridge.instance, named.a.template))
        const [{ steps }] = await q('SELECT steps FROM multitable_automation_executions WHERE id = $1', [id])
        answers.push(plain({ status: 0, text: steps[0].output.backwriteSkipped }, to))
      }
      expect(answers[0]).toEqual(answers[1])
      expect(await record()).toEqual(before)
    })

    it('writes the values of an approval form into no foreign sheet, as into none that is missing', async () => {
      const record = () => q('SELECT * FROM meta_records WHERE id = $1', [named.b.record])
      const before = await record()
      const errors = []
      for (const to of [named.b, strangers(), named.a]) {
        const { rule, deliver } = await formRule(to)
        await deliver()
        errors.push(...(await runs(rule)).map(row => row.error))
      }
      expect(errors).toEqual(['fwb_rejected:target_schema', 'fwb_rejected:target_schema', expect.stringMatching(/^fwb_rejected:(?!target_schema)/)])
      expect(await record()).toEqual(before)
    })

    it('calls no integration job and no connection in an organization that is not that of the sheet', async () => {
      const { checkRunIntegrationJobRuleSheet } = await import('../../src/multitable/automation-run-integration-job-rule-sheet')
      const env = { MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED: 'true' } as NodeJS.ProcessEnv
      const register = (tenant: string) => q(`INSERT INTO integration_stock_prep_project_target
          (id, tenant_id, project_no, sheet_id, object_id, status, created_by) VALUES ('rules', $1, 'P-1', $2, 'object', 'active', 'test')
        ON CONFLICT (id) DO UPDATE SET tenant_id = excluded.tenant_id`, [tenant, named.a.sheet])
      const check = (tenantId: string) => checkRunIntegrationJobRuleSheet((sql, params) => fx.db.query(sql, params), { sheetId: named.a.sheet, tenantId }, env)
      try {
        await register(fx.orgs.a)
        expect(await check(fx.orgs.a)).toEqual({ ok: true })
        // A job of another organization than the register names.
        expect(await check(fx.orgs.b)).toEqual({ ok: false, refusal: 'tenant_mismatch' })
        // A register that names another organization than the sheet has registers nothing (MO-H10).
        await register(fx.orgs.b)
        expect(await check(fx.orgs.b)).toEqual({ ok: false, refusal: 'unregistered' })
        vi.stubEnv('MULTI_ORG_ENABLED', 'false')
        expect(await check(fx.orgs.b)).toEqual({ ok: true })
      } finally {
        await q("DELETE FROM integration_stock_prep_project_target WHERE id = 'rules'")
      }
    })

    describe('reads from outside', () => {
      const asked: unknown[] = []
      let owner: string
      const registered = (tenant: string) => q(`INSERT INTO integration_stock_prep_project_target
          (id, tenant_id, project_no, sheet_id, object_id, status, created_by) VALUES ('read', $1, 'P-3', $2, 'read', 'active', 'test')
        ON CONFLICT (id) DO UPDATE SET tenant_id = excluded.tenant_id`, [tenant, named.a.sheet])

      beforeAll(async () => {
        // Somebody who may do this in either organization: nothing but the organization of the sheet tells them apart.
        owner = await person()
        await q('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [owner, fx.orgs.b])
        await q("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')", [owner])
        const { registerIntegrationRunPort } = await import('../../src/core/integration-run-port')
        const { registerConnectionCallPort } = await import('../../src/core/connection-call-port')
        registerIntegrationRunPort('reads-test', { async run({ context, job }) {
          asked.push([context.authenticatedTenantId, job])
          return { status: 'succeeded' }
        } })
        registerConnectionCallPort('reads-test', {
          describeRead: async () => ({ ok: true, systemId: 'system', requiredKind: 'data-source:sql-readonly', workspaceId: 'space', contentKey: 'content',
            mode: 'list_page', rowSource: 'adapter_records', requiredNamedInputs: [], columns: ['code'] }),
          async callRead({ context, operation }: any) {
            asked.push([context.authenticatedTenantId, operation.configId])
            return { outcome: 'completed', reason: 'ok', capReached: false, complete: true, durationMs: 1, data: { columns: ['code'], rows: [{ code: 'found' }] } }
          },
        } as never)
      })
      afterAll(async () => {
        const { unregisterIntegrationRunPortOwnedBy } = await import('../../src/core/integration-run-port')
        const { unregisterConnectionCallPortOwnedBy } = await import('../../src/core/connection-call-port')
        unregisterIntegrationRunPortOwnedBy('reads-test')
        unregisterConnectionCallPortOwnedBy('reads-test')
        await q("DELETE FROM integration_stock_prep_project_target WHERE id = 'read'")
      })

      it.each([
        ['an integration job', 'run_integration_job', { job: { kind: 'stock_prep_pull', projectNos: ['P-3'], applyMode: 'dry_run_only' } },
          { kind: 'stock_prep_pull', projectNo: 'P-3' }],
        ['a connection', 'call_connection', {
          operation: { kind: 'read_source_config', configId: 'listed', workspaceId: 'space', contentKey: 'content' },
          rowSource: 'adapter_records', connection: { systemId: 'system' }, output: { columns: ['code'] },
        }, 'listed'],
      ] as Array<[string, string, object, unknown]>)('asks %s once for the organization of the sheet, and not at all for the other one that rule and register name', async (_, type, config, what) => {
        for (const name of ['INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED', 'INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED',
          'INTEGRATION_AUTOMATION_CALL_CONNECTION_SCHEDULE_ENABLED', 'MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED']) vi.stubEnv(name, 'true')
        const timed = async (tenantId: string) => {
          await registered(tenantId)
          const id = await store({ owner, trigger: 'schedule.cron', when: { expression: '0 6 1 1 *', timezone: 'UTC' },
            steps: [{ type, config: { ...config, binding: { principalId: owner, tenantId } } }] })
          asked.length = 0
          await tick(id)
          const [{ status, steps }] = await runs(id)
          return { status, step: steps[0].status, asked: [...asked], said: JSON.stringify(steps[0].output) }
        }
        expect(await timed(fx.orgs.a)).toMatchObject({ status: 'success', step: 'success', asked: [[fx.orgs.a, what]] })
        const other = await timed(fx.orgs.b)
        expect([other.asked, other.step === 'success']).toEqual([[], false])
        expect(other.said).toMatch(/rule_sheet_(tenant_mismatch|unregistered)/)
      })
    })

    it.each(['approval.completed', 'approval.task_created'])('is started by %s of its own organization only, though the template is the same', async trigger => {
      const [mine, theirs] = await Promise.all(['a', 'b'].map(async org => {
        const id = await store({ org: org as Org, trigger, when: { templateId: named.a.template }, steps: [notify([named[org as Org].person])] })
        return id
      }))
      await q('UPDATE automation_rules SET enabled = true WHERE id = ANY($1)', [[mine, theirs]])
      const start = async (org: Org) => {
        const id = await instance(org)
        await (trigger === 'approval.completed'
          ? service.handleApprovalCompletionTrigger(completion(id, named.a.template))
          : service.handleApprovalTaskCreatedTrigger(task(id, named.a.template)))
      }
      await start('a')
      expect([(await runs(mine!)).length, (await runs(theirs!)).length]).toEqual([1, 0])
    })
  })

  /** A rule collects rows and its message leaves later: who is a member, and whether the organization is active, counts then. */
  describe('a merged message', () => {
    const kinds: Array<[string, (to: Named) => Step]> = [
      ['a notification', to => notify([to.person], randomUUID())],
      ['a DingTalk message', to => dingTalk({ userIds: [to.person] })],
      ['a message to a DingTalk group', to => group({ destinationIds: [to.destination] })],
    ]
    const move = async (userId: string) => {
      await leave(userId)
      await q('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [userId, fx.orgs.b])
    }
    /** What becomes of the one batch of a rule when `meanwhile` happens between the collected row and the delivery. */
    async function merged({ type, config }: Step, collected: () => Promise<unknown>,
      { org = 'a', owner, prepared }: { org?: Org; owner?: string; prepared?: () => Promise<unknown> } = {}) {
      vi.stubEnv('PUBLIC_APP_URL', 'https://example.invalid')
      const viewId = 'view_' + randomUUID()
      await q("INSERT INTO meta_views (id, sheet_id, name, type, config) VALUES ($1, $2, $1, 'grid', '{}')", [viewId, named[org].sheet])
      const rule = await store({ org, owner, steps: [{ type, config: { ...config, mergeRows: { viewId, quietSeconds: 60, maxWaitSeconds: 300 } } }] })
      await created(event(org))
      expect((await runs(rule)).map(row => row.steps[0].output?.message)).toEqual(['已加入批次'])
      await collected()
      await q("UPDATE meta_automation_batches SET due_at = now() - interval '1 second' WHERE rule_id = $1", [rule])
      const { batchWorker } = service as any
      const { deps } = batchWorker
      // The worker has read everything and written down that it sends; then `prepared` happens, and then it sends.
      if (prepared) batchWorker.deps = { ...deps, transaction: async (handler: any) => {
        const result = await deps.transaction(handler)
        const change = result?.done === false ? prepared : undefined
        if (change) prepared = undefined
        await change?.()
        return result
      } }
      const batch = await vi.waitFor(async () => {
        await batchWorker.scan()
        await q("UPDATE meta_automation_batches SET next_attempt_at = now() WHERE rule_id = $1 AND status = 'sealed'", [rule])
        const rows = await q('SELECT id, status, reason FROM meta_automation_batches WHERE rule_id = $1 AND finished_at IS NOT NULL', [rule])
        expect(rows).toHaveLength(1)
        return rows[0]
      }, { timeout: 20_000, interval: 200 }).finally(() => { batchWorker.deps = deps })
      expect(prepared, 'nothing was prepared').toBeUndefined()
      const reached = type === 'send_notification'
        ? (await q('SELECT user_id FROM meta_record_subscription_notifications WHERE message LIKE $1 ORDER BY user_id', [`%/${viewId}%`])).map(row => row.user_id)
        : [...sent].sort()
      sent.length = 0
      const deliveries = await q(`SELECT coalesce(recipient_id, destination_id) AS target, status FROM meta_automation_batch_deliveries
        WHERE batch_id = $1 ORDER BY 1`, [batch.id])
      return { batch: [batch.status, batch.reason], reached, deliveries: deliveries.map(row => [row.target, row.status]) }
    }
    const refused = { batch: ['failed', 'creator_unauthorized'], reached: [], deliveries: [] }

    it.each(kinds)('sends %s of a rule only while its owner is a member, not after the move to another organization', async (kind, step) => {
      const owner = await person()
      const to = kind === 'a message to a DingTalk group' ? named.a.destination : named.a.person
      expect(await merged(step(named.a), async () => {}, { owner })).toEqual({ batch: ['sent', null], reached: [to], deliveries: [[to, 'sent']] })
      expect(await merged(step(named.a), () => move(owner), { owner })).toEqual(refused)
    })

    it.each(kinds)('does not send %s for an organization that was suspended in the meantime', async (_, step) => {
      const status = (value: string) => q('UPDATE orgs SET status = $2 WHERE org_id = $1', [fx.orgs.b, value])
      try {
        expect(await merged(step(named.b), () => status('suspended'), { org: 'b' })).toEqual(refused)
      } finally {
        await status('active')
      }
    })

    it.each([
      ['a notification', (ids: string[]) => notify(ids, randomUUID())],
      ['a DingTalk message', (ids: string[]) => dingTalk({ userIds: ids })],
    ] as Array<[string, (ids: string[]) => Step]>)('sends %s to those who are still members, keeps nobody else, and says that somebody was not reached', async (_, step) => {
      const moved = await person()
      expect(await merged(step([moved, named.a.person]), () => move(moved))).toEqual({
        batch: ['partly', 'recipient_not_authorized'], reached: [named.a.person], deliveries: [[named.a.person, 'sent']],
      })
      expect(await merged(step([moved]), async () => {})).toEqual({ batch: ['failed', 'recipient_not_authorized'], reached: [], deliveries: [] })
      // The batch counts them as failed; no delivery names them.
      expect(await q('SELECT status, sent_count, failed_count FROM meta_automation_batches WHERE finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 2')).toEqual([
        { status: 'failed', sent_count: 0, failed_count: 1 }, { status: 'partly', sent_count: 1, failed_count: 1 },
      ])
    })

    describe('that is on its way', () => {
      const [, person_, group_] = kinds
      /** The attempt is on record as one that never left, and the batch as refused. */
      const withdrawn = (to: Named, reached = [to.person, to.destination]) => ({ ...refused, deliveries: [[expect.stringMatching(new RegExp(reached.join('|'))), 'failed']] })
      const destination = async () => {
        const id = 'group-' + randomUUID()
        await q(`INSERT INTO dingtalk_group_destinations (id, name, webhook_url, created_by, org_id, owner_org_id)
          VALUES ($1, $1, $1, $2, $3, $3)`, [id, fx.users.aMember, fx.orgs.a])
        return id
      }

      it.each([person_, group_])('does not leave any more when the owner of the rule moved: %s', async (_, step) => {
        const owner = await person()
        expect(await merged(step(named.a), async () => {}, { owner, prepared: () => move(owner) })).toEqual(withdrawn(named.a))
      })

      it.each([person_, group_])('does not leave any more when the organization was suspended: %s', async (_, step) => {
        try {
          expect(await merged(step(named.b), async () => {}, { org: 'b', prepared: () => organization('b', 'suspended') })).toEqual(withdrawn(named.b))
        } finally {
          await organization('b', 'active')
        }
      })

      it('does not reach a receiver who moved, and the others get theirs', async () => {
        const moved = await person()
        expect(await merged(dingTalk({ userIds: [moved, named.a.person] }), async () => {}, { prepared: () => move(moved) })).toEqual({
          batch: ['partly', 'recipient_not_authorized'], reached: [named.a.person], deliveries: [[named.a.person, 'sent']],
        })
      })

      it('does not reach a receiver under an account that is no longer theirs', async () => {
        const receiver = await person()
        const relink = () => q('UPDATE directory_accounts SET external_user_id = $2 WHERE external_user_id = $1', [receiver, 'other-' + receiver])
        expect(await merged(dingTalk({ userIds: [receiver] }), async () => {}, { prepared: relink })).toEqual({
          batch: ['sent', null], reached: ['other-' + receiver], deliveries: [[receiver, 'sent']],
        })
      })

      it('does not reach a group that was switched off', async () => {
        const id = await destination()
        const off = () => q('UPDATE dingtalk_group_destinations SET enabled = false WHERE id = $1', [id])
        expect(await merged(group({ destinationIds: [id] }), async () => {}, { prepared: off })).toEqual({
          batch: ['failed', 'dingtalk_refused'], reached: [], deliveries: [[id, 'failed']],
        })
      })
    })

    it.each([
      ['the owner', (owner: string, _receiver: string) => owner, refused],
      ['the receiver', (_owner: string, receiver: string) => receiver, { batch: ['failed', 'recipient_not_authorized'], reached: [], deliveries: [] }],
    ])('writes no notice for a membership that %s lost after the worker had read it', async (_, who, outcome) => {
      const [owner, receiver] = [await person(), await person()]
      const { value, waited } = await against(/SELECT coalesce\(recipient_id,destination_id\)/, () => leave(who(owner, receiver)),
        () => merged(notify([receiver], randomUUID()), async () => {}, { owner }))
      expect([waited, value]).toEqual([false, outcome])
    })

    it.each(['the owner leaves', 'the receiver leaves', 'the organization is suspended'])('has its notices written before %s, who then waits', async what => {
      const [owner, receiver] = [await person('b'), await person('b')]
      const change = { 'the owner leaves': () => leave(owner), 'the receiver leaves': () => leave(receiver),
        'the organization is suspended': () => organization('b', 'suspended') }[what]!
      try {
        const { value, waited } = await against(/INSERT INTO meta_record_subscription_notifications/, change,
          () => merged(notify([receiver], randomUUID()), async () => {}, { org: 'b', owner }))
        expect([waited, value]).toEqual([true, { batch: ['sent', null], reached: [receiver], deliveries: [[receiver, 'sent']] }])
      } finally {
        await organization('b', 'active')
      }
    })

    it('leaves out somebody who moved and is still in a group of receivers', async () => {
      const [moved, members, own] = [await person(), randomUUID(), await person()]
      await q("INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, 'merged-receivers', $2)", [members, fx.orgs.a])
      await q('INSERT INTO platform_member_group_members (group_id, user_id) VALUES ($1, $2), ($1, $3)', [members, moved, own])
      expect(await merged(dingTalk({ memberGroupIds: [members] }), () => move(moved))).toEqual({
        batch: ['partly', 'recipient_not_authorized'], reached: [own], deliveries: [[own, 'sent']],
      })
    })
  })

  /** Everything about a run is checked when it starts. Its later steps, and the later attempts of one, send for the rule too. */
  describe('a step that sends', () => {
    const MAY_NOT = expect.stringContaining('RULE_MAY_NOT_SEND')
    // A group is looked for with the rights of the owner when its step begins, so the step finds none.
    const MAY_NOT_OR_NONE = expect.stringMatching(/RULE_MAY_NOT_SEND|destinations not found/)
    /** What went out: a webhook, or the address an email was handed over for. */
    const outside: string[] = []
    let answers: number[] = []
    /** What happens while the address of a webhook is looked up, one entry per look. */
    let looks: Array<(() => Promise<unknown>) | undefined> = []
    /** The addresses whose email ends in an error of the mail server. */
    const broken = new Set<string>()
    let own: Record<string, unknown>
    let other: string

    beforeAll(async () => {
      const { deps } = (service as any).executor
      own = { ...deps }
      // The real service and its channel. Only the mail server is replaced: it answers when `passing` is over.
      const { EmailNotificationChannel, NotificationServiceImpl } = await import('../../src/services/NotificationService')
      const notificationService = new NotificationServiceImpl()
      notificationService.registerChannel(new EmailNotificationChannel({
        env: {
          MULTITABLE_EMAIL_TRANSPORT: 'smtp', MULTITABLE_EMAIL_SMTP_HOST: 'mail.example.test', MULTITABLE_EMAIL_SMTP_PORT: '587',
          MULTITABLE_EMAIL_SMTP_USER: 'sender', MULTITABLE_EMAIL_SMTP_PASSWORD: 'x', MULTITABLE_EMAIL_SMTP_FROM: 'sender@example.test',
        },
        smtpTransportFactory: { createTransport: () => ({ async sendMail({ to }: { to: string }) {
          outside.push(to)
          await passing()
          if (broken.has(to)) throw new Error('the connection was lost')
        } }) },
      }))
      Object.assign(deps, {
        async ssrfLookupFn() {
          await looks.shift()?.()
          return [{ address: '93.184.216.34', family: 4 }]
        },
        pinnedWebhookSendFn: async () => {
          outside.push('webhook')
          await passing()
          const status = answers.shift() ?? 200
          return { status, ok: status === 200 }
        },
        notificationService,
      })
      other = 'group-' + randomUUID()
      await q(`INSERT INTO dingtalk_group_destinations (id, name, webhook_url, created_by, org_id, owner_org_id)
        VALUES ($1, $1, $1, $2, $3, $3)`, [other, fx.users.aMember, fx.orgs.a])
    })
    afterAll(() => {
      const { deps } = (service as any).executor
      for (const key of Object.keys(deps)) if (!(key in own)) delete deps[key]
      Object.assign(deps, own)
    })
    afterEach(async () => {
      outside.length = 0
      answers = []
      looks = []
      broken.clear()
      await organization('b', 'active')
    })
    /** The next message fetches its token anew. */
    const fresh = async () => (await import('../../src/integrations/dingtalk/client')).__resetDingTalkAppAccessTokenCacheForTests()

    const webhook = (): Step => ({ type: 'send_webhook', config: { url: 'https://hook.example.test/in', method: 'POST' } })
    const later: Array<[kind: string, step: (message: string, to: Named) => Step]> = [
      ['a webhook', webhook],
      ['an email', () => ({ type: 'send_email', config: { recipients: ['somebody@example.test'], subjectTemplate: 'S', bodyTemplate: 'B' } })],
      ['a notification', (message, to) => notify([to.person], message)],
      ['a DingTalk message', (_, to) => dingTalk({ userIds: [to.person] })],
      ['a DingTalk group', (_, to) => group({ destinationIds: [to.destination] })],
    ]

    it.each(later)('sends %s in the same run while nothing changed', async (_, step) => {
      const message = randomUUID()
      const { status, steps } = await run({ owner: await person(), steps: [webhook(), step(message, named.a)] })
      expect([status, steps.map((one: any) => one.status)], JSON.stringify(steps)).toEqual(['success', ['success', 'success']])
      expect(outside.length - 1 + sent.length + (await notified(message)).length).toBe(1)
    })

    it.each(later.flatMap(([kind, step]) => ['false', 'true'].map(ledger => [kind, ledger, step] as const)))(
      'sends no %s after the owner left during the run, with the ledger of sends %s', async (_, ledger, step) => {
        vi.stubEnv('AUTOMATION_CLASSB_OUTBOUND_ENABLED', ledger)
        const [owner, message] = [await person(), randomUUID()]
        meanwhile = () => leave(owner)
        const { steps } = await run({ owner, steps: [webhook(), step(message, named.a)] })
        expect([steps[1].status, steps[1].error]).toEqual(['failed', MAY_NOT_OR_NONE])
        expect([outside, sent, await notified(message)]).toEqual([['webhook'], [], []])
      })

    it.each(later)('sends no %s after the organization was suspended during the run', async (_, step) => {
      const message = randomUUID()
      meanwhile = () => organization('b', 'suspended')
      const { steps } = await run({ org: 'b', owner: await person('b'), steps: [webhook(), step(message, named.b)] })
      expect(steps[1].status).not.toBe('success')
      expect([outside, sent, await notified(message)]).toEqual([['webhook'], [], []])
    })

    it('records a send that was called off as one that never left, so that a retry may send', async () => {
      vi.stubEnv('AUTOMATION_CLASSB_OUTBOUND_ENABLED', 'true')
      const owner = await person()
      meanwhile = () => leave(owner)
      const { id } = await run({ owner, steps: [webhook(), later[1]![1]('', named.a)] })
      expect(await q('SELECT * FROM meta_automation_outbound_intent WHERE root_execution_id = $1 ORDER BY status', [id])).toMatchObject([
        { status: 'failed', last_error: 'rule_may_not_send' }, { status: 'sent' },
      ])
    })

    it('does not repeat a webhook for an owner who left while it failed', async () => {
      const owner = await person()
      answers = [500, 200]
      meanwhile = () => leave(owner)
      const { status, error } = await run({ owner, steps: [webhook()] })
      expect([status, error, outside]).toEqual(['failed', MAY_NOT, ['webhook']])
    })

    const withdrawals: Array<[string, (owner: string) => Promise<unknown>]> = [
      ['its owner left', owner => leave(owner)], ['the organization was suspended', () => organization('b', 'suspended')],
    ]

    it.each(withdrawals.flatMap(([why, change]) => [['the first', 'false'], ['the first', 'true'], ['another', 'false']]
      .map(([attempt, ledger]) => [attempt!, why, ledger!, change] as const)))(
      'does not make %s attempt of a webhook when %s while its address was looked up, with the ledger of sends %s', async (attempt, _, ledger, change) => {
        vi.stubEnv('AUTOMATION_CLASSB_OUTBOUND_ENABLED', ledger)
        const owner = await person('b')
        const again = attempt === 'another'
        answers = [500, 200]
        looks = again ? [undefined, () => change(owner)] : [() => change(owner)]
        const { status, error, steps } = await run({ org: 'b', owner, steps: [webhook()] })
        expect([status, error, outside, looks]).toEqual(['failed', MAY_NOT, again ? ['webhook'] : [], []])
        // What went out before stays on record.
        if (again) expect(steps[0].output).toMatchObject({ dispatched: true, attempts: 1, failureClass: expect.any(String) })
      })

    describe('an email to several', () => {
      const to = ['one', 'two', 'three'].map(name => `${name}@example.test`)
      const email = (): Step => ({ type: 'send_email', config: { recipients: to, subjectTemplate: 'S', bodyTemplate: 'B' } })
      const inBranch = (step: Step): Step => ({ type: 'condition_branch', config: { branches: [{ key: 'one', conditions: always, actions: [step] }] } })
      const noted = (id: string) => q('SELECT status, last_error FROM meta_automation_outbound_intent WHERE root_execution_id = $1', [id])
      const retry = (id: string) => fx.call('bAdmin', 'POST', `/api/multitable/automation-executions/${id}/retry`, { body: { confirmSideEffects: true } })

      it.each(['false', 'true'])('goes to each of them while nothing changed, with the ledger of sends %s', async ledger => {
        vi.stubEnv('AUTOMATION_CLASSB_OUTBOUND_ENABLED', ledger)
        const { status, steps } = await run({ steps: [email()] })
        expect([status, steps[0].output.recipientCount, outside], JSON.stringify(steps)).toEqual(['success', 3, to])
      })

      it.each(withdrawals.flatMap(([why, change]) => ['false', 'true'].map(ledger => [why, ledger, change] as const)))(
        'ends when %s before the first was answered, and no retry sends that one again, with the ledger of sends %s', async (_, ledger, change) => {
          vi.stubEnv('AUTOMATION_CLASSB_OUTBOUND_ENABLED', ledger)
          const owner = await person('b')
          meanwhile = () => change(owner)
          const { id, status, error, steps } = await run({ org: 'b', owner, steps: [email()] })
          expect([status, error, outside]).toEqual(['failed', expect.stringContaining('email_partly_sent'), to.slice(0, 1)])
          expect(steps[0].output).toMatchObject({ outcome: 'outcome_unknown', reason: 'email_partly_sent', failedReason: MAY_NOT, recipientCount: 3, acceptedCount: 1, unknownCount: 0 })
          expect(await noted(id)).toEqual(ledger === 'true' ? [{ status: 'outcome_unknown', last_error: 'email_partly_sent' }] : [])
          await comeBack(owner)
          await organization('b', 'active')
          const { status: answered, code } = await retry(id)
          expect([answered, code]).toEqual(ledger === 'true' ? [200, undefined] : [409, 'RETRY_LEDGER_EVIDENCE_MISSING'])
          // Evidence that is there does not count while nobody looks at it.
          vi.stubEnv('AUTOMATION_CLASSB_OUTBOUND_ENABLED', 'false')
          expect((await retry(id)).code).toBe('RETRY_LEDGER_EVIDENCE_MISSING')
          expect(outside).toEqual(to.slice(0, 1))
        })

      it('ends at the one whose answer never came, and says that it may have arrived', async () => {
        broken.add(to[1]!)
        const { id, error, steps } = await run({ org: 'b', steps: [inBranch(email())] })
        expect([error, outside]).toEqual([expect.stringContaining('email_partly_sent'), to.slice(0, 2)])
        expect(steps[0].error).toContain('email_partly_sent')
        const [job] = await q("SELECT result FROM multitable_automation_jobs WHERE execution_id = $1 AND step_key LIKE '%.branch.%'", [id])
        expect(job.result).toMatchObject({ reason: 'email_partly_sent', recipientCount: 3, acceptedCount: 1, unknownCount: 1 })
        broken.clear()
        expect((await retry(id)).code).toBe('RETRY_LEDGER_EVIDENCE_MISSING')
        expect(outside).toEqual(to.slice(0, 2))
      })

      it('is tried again like any other send when none of them was accepted', async () => {
        const owner = await person('b')
        meanwhile = () => leave(owner)
        const { id, steps } = await run({ org: 'b', owner, steps: [webhook(), email()] })
        expect([steps[1].error, outside]).toEqual([MAY_NOT, ['webhook']])
        await comeBack(owner)
        expect((await retry(id)).status).toBe(200)
        expect(outside).toEqual(['webhook', 'webhook', ...to])
      })

      it('leaves in one piece in compatibility mode, and nobody asks for an organization', async () => {
        vi.stubEnv('MULTI_ORG_ENABLED', 'false')
        const { deps } = (service as any).executor
        const [send, asked] = [vi.spyOn(deps.notificationService, 'send'), vi.spyOn(deps, 'queryFn')]
        const owner = await person()
        meanwhile = () => leave(owner)
        try {
          const { status } = await run({ owner, steps: [email(), webhook()] })
          expect([status, outside, send.mock.calls.length]).toEqual(['success', [...to, 'webhook'], 1])
          expect(asked.mock.calls.filter(([sql]) => /\borgs\b/.test(String(sql)))).toEqual([])
        } finally {
          send.mockRestore()
          asked.mockRestore()
        }
      })
    })

    it('sends nothing to a group whose lock it waited for while the account of the owner was closed', async () => {
      const [owner, id] = [await person(), 'group-' + randomUUID()]
      await q(`INSERT INTO dingtalk_group_destinations (id, name, webhook_url, created_by, sheet_id, owner_org_id)
        VALUES ($1, $1, $1, $2, $3, $4)`, [id, fx.users.aMember, named.a.sheet, fx.orgs.a])
      const holder = await fx.db.connect()
      try {
        await holder.query('BEGIN')
        await holder.query('SELECT 1 FROM dingtalk_group_destinations WHERE id = $1 FOR UPDATE', [id])
        const running = run({ owner, steps: [group({ destinationIds: [id] })] })
        await vi.waitFor(async () => expect(await q(`SELECT 1 FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query LIKE 'SELECT 1 FROM dingtalk_group_destinations%'`)).toHaveLength(1), { timeout: 4_000, interval: 20 })
        await q('UPDATE users SET is_active = false WHERE id = $1', [owner])
        await holder.query('COMMIT')
        expect([(await running).steps[0].error, sent]).toEqual([MAY_NOT, []])
      } finally {
        holder.release(true)
      }
    })

    it('reaches those who are still there when a receiver leaves while the token is fetched, and nobody when nobody is left', async () => {
      const [moving, staying] = [await person(), await person()]
      await fresh()
      meanwhile = () => leave(moving)
      const some = await run({ steps: [dingTalk({ userIds: [moving, staying] })] })
      expect([some.status, sent], JSON.stringify(some.steps)).toEqual(['success', [staying]])
      expect(some.steps[0].output).toMatchObject({ notifiedUsers: 1, skippedRecipientCount: 1, skippedUserIds: [moving] })
      const last = async () => q('SELECT local_user_id AS who, status FROM dingtalk_person_deliveries WHERE local_user_id = ANY($1) ORDER BY created_at, status', [[moving, staying]])
      expect((await last()).sort((x, y) => x.status.localeCompare(y.status))).toEqual([{ who: moving, status: 'skipped' }, { who: staying, status: 'success' }])
      sent.length = 0
      await comeBack(moving)
      await fresh()
      meanwhile = () => leave(moving)
      const none = await run({ steps: [dingTalk({ userIds: [moving] })] })
      expect([none.steps[0].status, none.steps[0].output.notifiedUsers, sent]).toEqual(['skipped', 0, []])
    })

    it('does not reach a group that was switched off while the one before it got the message', async () => {
      meanwhile = () => q('UPDATE dingtalk_group_destinations SET enabled = false WHERE id = $1', [other])
      try {
        const { steps } = await run({ steps: [group({ destinationIds: [named.a.destination, other] })] })
        // The owner of the rule is told that one of them failed.
        expect([steps[0].status, steps[0].output.sentCount, steps[0].output.failedDestinationIds, sent])
          .toEqual(['failed', 1, [other], [named.a.destination, fx.users.aMember]])
      } finally {
        await q('UPDATE dingtalk_group_destinations SET enabled = true WHERE id = $1', [other])
      }
    })

    it.each(['the owner', 'the one who decides'])('sends no card of an approval after %s left while the token was fetched', async who => {
      vi.stubEnv('PUBLIC_APP_URL', 'https://example.invalid')
      vi.stubEnv('APPROVAL_CARD_LINK_SECRET', randomUUID())
      const [owner, decider] = [await person(), await person()]
      const rule = await store({ owner, trigger: 'approval.task_created', when: { templateId: named.a.template }, steps: [{ type: 'send_dingtalk_approval_card', config: {} }] })
      const card = async () => {
        const arrived = task(await instance('a'), named.a.template)
        arrived.task.assigneeUserId = decider
        await service.handleApprovalTaskCreatedTrigger(arrived)
        return (await runs(rule)).at(-1)
      }
      const good = await card()
      expect([good.status, sent], JSON.stringify(good.steps)).toEqual(['success', [decider]])
      sent.length = 0
      await fresh()
      meanwhile = () => leave(who === 'the owner' ? owner : decider)
      const withdrawn = await card()
      expect([withdrawn.status, withdrawn.error, sent]).toEqual(['failed', MAY_NOT, []])
    })

    it.each(['the owner leaves', 'the receiver leaves', 'the organization is suspended'])('has its notice written before %s, who then waits', async what => {
      const [owner, receiver, message] = [await person('b'), await person('b'), randomUUID()]
      const change = { 'the owner leaves': () => leave(owner), 'the receiver leaves': () => leave(receiver),
        'the organization is suspended': () => organization('b', 'suspended') }[what]!
      const { value, waited } = await against(/INSERT INTO meta_record_subscription_notifications/, change, () => run({ org: 'b', owner, steps: [notify([receiver], message)] }))
      expect([waited, value.status, await notified(message)]).toEqual([true, 'success', [receiver]])
    })
  })

  describe('an approval', () => {
    afterEach(async () => { await organization('b', 'active') })
    const changes: Array<[string, (requester: string) => Promise<unknown>]> = [
      ['its requester leaves', requester => leave(requester)], ['the organization is suspended', () => organization('b', 'suspended')],
    ]
    const made = (requester: string) => q("SELECT id FROM approval_instances WHERE requester_snapshot ->> 'id' = $1", [requester])
    /** A late look of the transaction that makes an approval, at what its requester may do, and its first write. */
    const LATE_LOOK = /^SELECT permissions FROM users WHERE id = \$1$/, FIRST_WRITE = /INSERT INTO approval_instances/
    const start = (requester: string) => run({ org: 'b', owner: requester, steps: [approval(named.b.template)] }, requester)

    it.each(changes)('is not made once %s, however late', async (_, change) => {
      const requester = await person('b')
      const { value, waited } = await against(LATE_LOOK, () => change(requester), () => start(requester))
      expect([waited, value.status, await made(requester)]).toEqual([false, 'failed', []])
    })

    it.each(changes)('is made before %s, who then waits', async (_, change) => {
      const requester = await person('b')
      const { value, waited } = await against(FIRST_WRITE, () => change(requester), () => start(requester))
      // It waits for the decision.
      expect([waited, value.status, (await made(requester)).length]).toEqual([true, 'running', 1])
    })
  })

  describe('the owner of a rule', () => {
    const refused = (recorded: any[]) => {
      expect(recorded).toEqual([expect.objectContaining({ status: 'failed', error: expect.stringContaining(OWNER) })])
      expect(recorded[0].steps.map((step: any) => step.status)).toEqual(['failed', ...recorded[0].steps.slice(1).map(() => 'skipped')])
    }

    it.each(['an event', 'a timer', 'an approval', 'an integration run', 'a test'])('who left the organization has no run started by %s', async lane => {
      const [owner, message] = [await person(), randomUUID()]
      await leave(owner)
      const triggers: Record<string, [string, object]> = {
        'a timer': ['schedule.cron', { expression: '0 3 * * *' }],
        'an approval': ['approval.completed', { templateId: named.a.template }],
        'an integration run': ['integration.run_finished', jobOf('a', owner)],
      }
      const [trigger, when] = triggers[lane] ?? ['record.created', {}]
      const id = await store({ owner, trigger, when, steps: [notify([named.a.person], message), group({ destinationIds: [named.a.destination] })] })
      if (lane === 'a timer') await tick(id)
      else if (lane === 'an approval') await service.handleApprovalCompletionTrigger(completion(await instance('a'), named.a.template))
      else if (lane === 'an integration run') await finish('a')()
      else if (lane === 'an event') await created(event('a'))
      // The stored row of a test says only that it failed; the editor gets the reason.
      else refused([await service.testRun(id, named.a.sheet, { mode: 'simulate', actorId: fx.users.aAdmin })])
      if (lane === 'a test') expect(await runs(id)).toMatchObject([{ status: 'failed', error: 'SIMULATION_FAILED' }])
      else refused(await runs(id))
      expect([await notified(message), sent]).toEqual([[], []])
    })

    it.each(['an approval that ended', 'a new task of an approval', 'an integration run'])('who left has a run refused and recorded for %s, also when nothing else would let them see it', async lane => {
      const owner = await person()
      const template = { templateId: named.a.template }
      const [trigger, when, deliver] = {
        'an approval that ended': ['approval.completed', template, async () => service.handleApprovalCompletionTrigger(completion(await instance('a'), named.a.template))],
        'a new task of an approval': ['approval.task_created', template, async () => service.handleApprovalTaskCreatedTrigger(task(await instance('a'), named.a.template))],
        'an integration run': ['integration.run_finished', jobOf('a', owner), async () => finish('a')()],
      }[lane]! as [string, object, () => Promise<void>]
      const id = await store({ owner, trigger, when, steps: [group({ destinationIds: [named.a.destination] })] })
      await leave(owner)
      await q('DELETE FROM user_roles WHERE user_id = $1', [owner])
      await deliver()
      refused(await runs(id))
      expect(sent).toEqual([])
    })

    it('who was found to have left has the run recorded as refused, though they are back before it is recorded', async () => {
      const owner = await person()
      const id = await store({ owner, trigger: 'integration.run_finished', when: jobOf('a', owner), steps: [group({ destinationIds: [named.a.destination] })] })
      await leave(owner)
      const ask = (service as any).runWithEventDedup.bind(service)
      const dedup = vi.spyOn(service as any, 'runWithEventDedup').mockImplementation(async (...args: unknown[]) => {
        await comeBack(owner)
        return ask(...args)
      })
      try { await finish('a')() } finally { dedup.mockRestore() }
      refused(await runs(id))
      expect(sent).toEqual([])
    })

    it('hears of no run of another organization, whatever pipeline the rule names', async () => {
      const id = await store({ trigger: 'integration.run_finished', when: jobOf('a'), steps: [group({ destinationIds: [named.a.destination] })] })
      await finish('b')()
      expect([await runs(id), sent]).toEqual([[], []])
    })

    it('is somebody: a rule without an owner has no runs', async () => {
      const id = await store({ owner: null, steps: [group({ destinationIds: [named.a.destination] })] })
      await created(event('a'))
      const recorded = await runs(id)
      refused(recorded)
      expect(sent).toEqual([])
    })

    it('who left has the end of an approval recorded once, and who could not be looked up has it delivered again', async () => {
      const owner = await person()
      const { rule, deliver } = await formRule(named.a, owner)
      const ask = (service as any).queryFn
      const lookup = vi.spyOn(service as any, 'queryFn').mockImplementation((sql: any, params: any) =>
        sql.includes('JOIN orgs o') ? Promise.reject(new Error('unavailable')) : ask(sql, params))
      try {
        await expect(deliver()).rejects.toThrow('retryable')
      } finally {
        lookup.mockRestore()
      }
      await leave(owner)
      await q("UPDATE meta_automation_event_fires SET lease_expires_at = now() - interval '1 minute' WHERE rule_id = $1", [rule])
      await deliver()
      await deliver()
      const errors = (await runs(rule)).map(row => row.error)
      expect(errors).toEqual([expect.stringContaining('RULE_OWNER_UNAVAILABLE'), expect.stringContaining(OWNER)])
    })

    it('who left has a failed run retried only after coming back, and the refusal uses nothing up', async () => {
      const owner = await person()
      const id = await store({ owner, steps: [group({ destinationIds: [randomUUID()] })] })
      await created(event('a'))
      const [failed] = await runs(id)
      const retry = () => fx.call('aAdmin', 'POST', `/api/multitable/automation-executions/${failed.id}/retry`, { body: { confirmSideEffects: true } })
      await leave(owner)
      const refusal = await retry()
      expect([refusal.status, refusal.code, refusal.text]).toEqual([409, 'RULE_MISSING_OR_DISABLED', expect.stringContaining(OWNER)])
      expect(await q('SELECT first_retry_attempted_at AS at FROM multitable_automation_executions WHERE rule_id = $1', [id])).toEqual([{ at: null }])
      await comeBack(owner)
      expect(await retry()).toMatchObject({ status: 200, data: { rerunOfExecutionId: failed.id } })
    })

    it('who left has a waiting run resumed only after coming back, and the token stays good', async () => {
      const [owner, message] = [await person(), randomUUID()]
      const id = await store({ owner, steps: [{ type: 'wait_for_callback', config: { reason: 'manual' } }, notify([named.a.person], message)] })
      await created(event('a'))
      const [{ token }] = await q('SELECT resume_token AS token FROM multitable_automation_suspensions WHERE rule_id = $1', [id])
      const resume = () => fx.call('aAdmin', 'POST', '/api/multitable/automation/resume', { body: { resumeToken: token, confirmSideEffects: true } })
      await leave(owner)
      const refusal = await resume()
      expect([refusal.status, refusal.code, refusal.text]).toEqual([409, 'RULE_MISSING_OR_DISABLED', expect.stringContaining(OWNER)])
      expect(await notified(message)).toEqual([])
      await comeBack(owner)
      expect((await resume()).status).toBe(200)
      expect(await notified(message)).toEqual([named.a.person])
    })

    it.each(['approved', 'rejected'] as const)('who left while an approval was pending gets no result of it written: %s', async outcome => {
      const [owner, message] = [await person(), randomUUID()]
      const { id } = await run({ owner, steps: [approval(named.a.template, { resultWriteback: { statusField: named.a.field, onNonApproved: true } }), notify([named.a.person], message)] })
      const [bridge] = await q('SELECT approval_instance_id AS instance FROM multitable_automation_approval_bridges WHERE execution_id = $1', [id])
      const record = () => q('SELECT data, version FROM meta_records WHERE id = $1', [named.a.record])
      const before = await record()
      await leave(owner)
      await service.handleApprovalCompletionEvent(completion(bridge.instance, named.a.template, outcome))
      const [after] = await q('SELECT status, error, steps FROM multitable_automation_executions WHERE id = $1', [id])
      expect([after.status, after.error]).toEqual(['failed', expect.stringContaining(OWNER)])
      expect(after.steps[0].output).toMatchObject({ approvalInstanceId: bridge.instance, outcome })
      expect([await record(), await notified(message)]).toEqual([before, []])
    })
  })

  describe('an organization that is not active', () => {
    const status = (value: string) => q('UPDATE orgs SET status = $2 WHERE org_id = $1', [fx.orgs.b, value])
    afterEach(async () => { await status('active') })
    const durable = (on: boolean) => vi.stubEnv('AUTOMATION_DURABLE_DELIVERY_ENABLED', String(on))
    const used = (rule: string) => q('SELECT dedup_key FROM meta_automation_event_fires WHERE rule_id = $1', [rule])
    const steps = () => [group({ destinationIds: [named.b.destination] })]

    it('has no timer run, and the next one after its return runs', async () => {
      const id = await store({ org: 'b', trigger: 'schedule.cron', when: { expression: '0 3 * * *' }, steps: steps() })
      await status('suspended')
      await tick(id)
      expect([await runs(id), sent]).toEqual([[], []])
      await status('active')
      await tick(id)
      expect([(await runs(id)).map(row => row.status), sent]).toEqual([['success'], [named.b.destination]])
    })

    /** The scheduler of the server with its own callback, whose waits are kept here and end when they are told to. */
    async function clock() {
      const { AutomationScheduler } = await import('../../src/multitable/automation-scheduler')
      const { toExecutorRule } = await import('../../src/multitable/automation-service')
      const scheduler = new AutomationScheduler((service as any).scheduler.callback) as any
      const waits: Array<{ until: number; end: () => void }> = []
      const arm = scheduler.armRuleTimer.bind(scheduler)
      vi.spyOn(scheduler, 'armRuleTimer').mockImplementation((...args: unknown[]) => {
        const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((end: () => void, wait: number) => {
          waits.push({ until: Date.now() + wait, end })
          return { unref() {} }
        }) as never)
        try { arm(...args) } finally { timer.mockRestore() }
      })
      return {
        waits,
        start: async (id: string) => scheduler.register(toExecutorRule((await service.getRule(id))!)),
        /** The time the last timer waits for has come. */
        async pass() {
          const { until, end } = waits.at(-1)!
          const now = vi.spyOn(Date, 'now').mockReturnValue(until)
          try { end() } finally { now.mockRestore() }
          await Promise.all(scheduler.inFlight)
        },
        stop: () => scheduler.destroy(),
      }
    }
    const hours = (ahead: number) => `0 ${(new Date().getUTCHours() + ahead) % 24} * * *`

    it.each([
      ['a daily rule', 'schedule.cron', () => ({ expression: hours(6) }), 1],
      // Longer than one timer can wait: the first one only waits on.
      ['a rule that runs every forty days', 'schedule.interval', () => ({ intervalMs: 40 * 86_400_000 }), 2],
    ] as const)('has no run of %s, whose timer goes on and runs it after its return', async (_, trigger, when, legs) => {
      const id = await store({ org: 'b', trigger, when: when(), steps: steps() })
      const { waits, start, pass, stop } = await clock()
      const due = async () => { for (let leg = 0; leg < legs; leg += 1) await pass() }
      try {
        await start(id)
        await status('suspended')
        await due()
        expect([await runs(id), sent, waits.length]).toEqual([[], [], legs + 1])
        await status('active')
        await due()
        expect([(await runs(id)).map(row => row.status), sent, waits.length]).toEqual([['success'], [named.b.destination], 2 * legs + 1])
      } finally {
        await stop()
      }
    })

    it('has no run of a rule that is tried again after its state could not be read, and its next time runs it after the return', async () => {
      const id = await store({ org: 'b', trigger: 'schedule.cron', when: { expression: hours(6) }, steps: steps() })
      const { waits, start, pass, stop } = await clock()
      const lookup = vi.spyOn(service as any, 'loadScheduledRuleEnabledState').mockRejectedValueOnce(new Error('unavailable'))
      try {
        await start(id)
        await pass()
        // The regular time was armed first, and then the earlier one that tries again.
        expect([await runs(id), waits.length]).toEqual([[], 3])
        await status('suspended')
        await pass()
        expect([await runs(id), sent]).toEqual([[], []])
        await status('active')
        await pass()
        expect([(await runs(id)).map(row => row.status), sent]).toEqual([['success'], [named.b.destination]])
      } finally {
        lookup.mockRestore()
        await stop()
      }
    })

    it('keeps the reminders of its records for its return', async () => {
      const due = 'due-' + randomUUID()
      await q("INSERT INTO meta_fields (id, sheet_id, name, type, property, \"order\") VALUES ($1, $2, 'due', 'date', '{}', 9)", [due, named.b.sheet])
      await q('UPDATE meta_records SET data = data || jsonb_build_object($2::text, $3::text) WHERE id = $1', [named.b.record, due, new Date().toISOString().slice(0, 10)])
      const id = await store({ org: 'b', trigger: 'schedule.date_field', when: { dateFieldId: due, offsetDays: 0, direction: 'before', timeOfDay: '00:00' }, steps: steps() })
      const claimed = () => q('SELECT record_id FROM meta_automation_date_reminder_fires WHERE rule_id = $1', [id])
      await status('suspended')
      await tick(id)
      expect([await runs(id), await claimed()]).toEqual([[], []])
      await status('active')
      await tick(id)
      expect([(await runs(id)).map(row => row.status), await claimed()]).toEqual([['success'], [{ record_id: named.b.record }]])
    })

    const lanes: Record<string, () => Promise<{ rule: string; deliver: () => Promise<void> }>> = {
      'an event of a record': async () => {
        const rule = await store({ org: 'b', steps: steps() })
        const payload = event('b')
        return { rule, deliver: () => created(payload) }
      },
      'an approval that ended': async () => {
        const rule = await store({ org: 'b', trigger: 'approval.completed', when: { templateId: named.b.template }, steps: steps() })
        const ended = completion(await instance('b'), named.b.template)
        return { rule, deliver: () => service.handleApprovalCompletionTrigger(ended) }
      },
      'a new task of an approval': async () => {
        const rule = await store({ org: 'b', trigger: 'approval.task_created', when: { templateId: named.b.template }, steps: steps() })
        const arrived = task(await instance('b'), named.b.template)
        return { rule, deliver: () => service.handleApprovalTaskCreatedTrigger(arrived) }
      },
      'an integration run': async () => {
        const rule = await store({ org: 'b', trigger: 'integration.run_finished', when: jobOf('b'), steps: steps() })
        return { rule, deliver: finish('b') }
      },
    }

    it.each(Object.keys(lanes))('has nothing of %s used up: the queue keeps it, and without a queue it passes', async lane => {
      const { rule, deliver } = await lanes[lane]!()
      await status('suspended')
      durable(false)
      await deliver()
      expect([await runs(rule), await used(rule), sent]).toEqual([[], [], []])
      durable(true)
      await expect(deliver()).rejects.toThrow('not active')
      expect([await runs(rule), await used(rule), sent]).toEqual([[], [], []])
      await status('active')
      await deliver()
      expect([(await runs(rule)).map(row => row.status), sent]).toEqual([['success'], [named.b.destination]])
    })

    it('lets the queue finish an event no rule waits for', async () => {
      await store({ org: 'b', trigger: 'record.deleted', steps: steps() })
      await status('suspended')
      durable(true)
      await created(event('b'))
    })

    it('leaves the event of a record in the queue, which delivers it after the return', async () => {
      const rule = await store({ org: 'b', trigger: 'record.updated', steps: steps() })
      durable(true)
      const change = await fx.call('bMember', 'PATCH', `/api/multitable/records/${named.b.record}`, { body: { sheetId: named.b.sheet, data: { [named.b.field]: 'changed' } } })
      expect(change.status, change.text).toBe(200)
      await status('suspended')
      const { bootDurableDelivery } = await import('../../src/multitable/automation-durable-activation')
      const { buildDurableConsumerHandlers } = await import('../../src/multitable/automation-durable-consumer-handlers')
      const nothing = async () => {}
      const handlers = buildDurableConsumerHandlers({
        automationService: service, projectionService: { reconcile: nothing }, webhookService: { deliverEvent: nothing },
        recordApprovalService: { handleApprovalCompletion: nothing }, todoMirrorService: { handleApprovalTaskCreated: nothing, handleApprovalCompletion: nothing },
      })
      const queued = () => q(`SELECT c.status, c.last_error FROM meta_automation_outbox_consumer c JOIN meta_automation_outbox o ON o.id = c.outbox_id
        WHERE c.consumer_key = 'automation-record-trigger' AND o.payload->>'sheetId' = $1`, [named.b.sheet])
      const loop = bootDurableDelivery(fx.db, handlers, {
        onUnknownConsumerKeys: nothing, onTickError: nothing, onHeartbeatError: nothing, onClaimTimePoison: nothing,
      }, { intervalMs: 50 })!
      try {
        await vi.waitFor(async () => expect(await queued()).toEqual([{ status: 'in_progress', last_error: 'adapter_error' }]), { timeout: 20_000, interval: 100 })
        expect([await runs(rule), await used(rule), sent]).toEqual([[], [], []])
        await status('active')
        await q("UPDATE meta_automation_outbox_consumer SET lease_expires_at = now() WHERE status = 'in_progress'")
        await vi.waitFor(async () => expect(await queued()).toMatchObject([{ status: 'done' }]), { timeout: 20_000, interval: 100 })
      } finally {
        await loop.stop()
      }
      expect([(await runs(rule)).map(row => row.status), sent]).toEqual([['success'], [named.b.destination]])
    })

    it('has a run that waits for an approval continued by the queue after its return, and without a queue recorded as failed', async () => {
      for (const on of [true, false]) {
        durable(on)
        const { id } = await run({ org: 'b', steps: [approval(named.b.template), ...steps()] })
        const [bridge] = await q('SELECT approval_instance_id AS instance FROM multitable_automation_approval_bridges WHERE execution_id = $1', [id])
        const deliver = () => service.handleApprovalCompletionEvent(completion(bridge.instance, named.b.template))
        const recorded = async () => (await q('SELECT status, error FROM multitable_automation_executions WHERE id = $1', [id]))[0]
        await status('suspended')
        if (on) await expect(deliver()).rejects.toThrow('not active')
        else await deliver()
        expect(await recorded()).toEqual(on ? { status: 'running', error: null } : { status: 'failed', error: expect.stringContaining(OWNER) })
        expect(sent).toEqual([])
        await status('active')
        if (!on) continue
        await q("UPDATE multitable_automation_approval_bridges SET lease_expires_at = now() - interval '1 minute' WHERE approval_instance_id = $1", [bridge.instance])
        await deliver()
        expect(await recorded()).toEqual({ status: 'success', error: null })
        expect(sent.splice(0)).toEqual([named.b.destination])
      }
    })
  })

  // The last column is what the owner of the rule gets for the same request.
  it.each([
    ['GET', 'sheets/:sheet/automations/integration-preview/catalog', undefined, [200]],
    ['POST', 'sheets/:sheet/automations/:rule/integration-preview',
      { planId: 'plm-material-to-yida-preview.v1', fixtureId: 'synthetic-materials.two-page.v1', mappingPresetId: 'yida-material-v3.original.v1' }, [200]],
    ['POST', 'sheets/:sheet/automations/:rule/steps-preview', {}, [400, 'STEPS_PREVIEW_NOT_PREVIEWABLE']],
    ['POST', 'sheets/:sheet/automations/:rule/steps-preview/write-back', { recordId: 'record', recordVersion: 1, digest: '0'.repeat(64) }, [400, 'STEPS_PREVIEW_NOT_PREVIEWABLE']],
    ['POST', 'sheets/:sheet/automations/:rule/test', { mode: 'simulate' }, [200]],
    ['POST', 'sheets/:sheet/automations/dingtalk-person-recipient-status', { userIds: ['somebody'] }, [200]],
    ['POST', 'sheets/:sheet/automations/fwb/confirm', {}, [400, 'FWB_CONFIRM_SUBJECT_REQUIRED']],
    ['POST', 'automation/webhooks/:rule', { hello: 'there' }, [202]],
  ] as const)('%s %s answers another organization as for a sheet and a rule that do not exist', async (method, path, body, own) => {
    for (const name of [
      'AUTOMATION_SYNTHETIC_INTEGRATION_PREVIEW_ENABLED', 'INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED', 'AUTOMATION_STEP_OUTPUTS_ENABLED',
      'INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED', 'APPROVAL_FWB_WRITEBACK_ENABLED',
    ]) vi.stubEnv(name, 'true')
    const secret = 'secret-' + randomUUID()
    const rule = await store({ org: 'b', owner: fx.users.bAdmin, trigger: 'webhook.received', when: { secret }, steps: [group({ destinationIds: [named.b.destination] })] })
    const { signInboundWebhookBody } = await import('../../src/multitable/automation-inbound-webhook')
    const time = String(Math.floor(Date.now() / 1000))
    const headers = { 'x-ms-webhook-timestamp': time, 'x-ms-webhook-signature': signInboundWebhookBody(JSON.stringify(body ?? {}), secret, time) }
    const ask = (actor: ActorKey, ids: { sheet: string; rule: string }) =>
      fx.call(actor, method, '/api/multitable/' + path.replace(':sheet', ids.sheet).replace(':rule', ids.rule), { body, headers })
    // The rule is asked for on its own sheet and on one of the person's organization.
    const sheets = path.includes(':sheet') && path.includes(':rule') ? [named.b.sheet, named.a.sheet] : [named.b.sheet]
    for (const actor of ['aMember', 'aAdmin'] as const) {
      for (const sheet of sheets) {
        const theirs = { sheet, rule }
        const nothing = { sheet: sheet === named.a.sheet ? sheet : randomUUID(), rule: randomUUID() }
        const foreign = await ask(actor, theirs)
        expect.soft([401, 403, 404]).toContain(foreign.status)
        expect.soft(plain(foreign, theirs)).toEqual(plain(await ask(actor, nothing), nothing))
      }
    }
    expect([await runs(rule), sent]).toEqual([[], []])
    const answer = await ask('bAdmin', { sheet: named.b.sheet, rule })
    expect([answer.status, ...(answer.code ? [answer.code] : [])], answer.text).toEqual(own)
  })

  describe('a row that editors fill from a connection', () => {
    const asked: unknown[] = []
    const item = 'item-' + randomUUID(), result = 'result-' + randomUUID(), rule = () => store({
      org: 'b', owner: fx.users.bAdmin, trigger: 'schedule.cron', when: { expression: '0 6 1 1 *' }, steps: [{ type: 'call_connection', config: {
        operation: { kind: 'read_source_config', configId: 'keyed', workspaceId: 'space', contentKey: 'content' }, inputs: { key: '{{row.item}}' },
        rowSource: 'adapter_records', connection: { systemId: 'system' }, output: { columns: ['code'] }, stepKey: 'found',
        binding: { principalId: fx.users.bAdmin, tenantId: fx.orgs.b }, rowInput: { columns: { item }, writeBack: { [result]: 'code' }, forEditors: true },
      } }],
    })
    const row = async () => (await q('SELECT version, data ->> $2 AS value FROM meta_records WHERE id = $1', [named.b.record, result]))[0]

    beforeAll(async () => {
      for (const [at, id] of [item, result].entries()) {
        await q("INSERT INTO meta_fields (id, sheet_id, name, type, property, \"order\") VALUES ($1, $2, $1, 'string', '{}', $3)", [id, named.b.sheet, 20 + at])
      }
      await q("UPDATE meta_records SET data = data || jsonb_build_object($2::text, 'one', $3::text, 'before') WHERE id = $1", [named.b.record, item, result])
      await q(`INSERT INTO integration_stock_prep_project_target (id, tenant_id, project_no, sheet_id, object_id, status, created_by)
        VALUES ('filled', $1, 'P-2', $2, 'filled', 'active', 'test')`, [fx.orgs.b, named.b.sheet])
      const { registerConnectionCallPort } = await import('../../src/core/connection-call-port')
      registerConnectionCallPort('rules-test', {
        async describeRead() {
          asked.push('describe')
          return { ok: true, systemId: 'system', requiredKind: 'data-source:sql-readonly', workspaceId: 'space', contentKey: 'content', mode: 'list_page',
            rowSource: 'adapter_records', requiredNamedInputs: ['key'], columns: ['code'] }
        },
        async callRead({ inputs }: { inputs: Record<string, unknown> }) {
          asked.push(inputs.key)
          return { outcome: 'completed', reason: 'ok', capReached: false, complete: true, durationMs: 1, data: { columns: ['code'], rows: [{ code: 'found' }] } }
        },
      } as never)
    })
    afterAll(async () => {
      const { unregisterConnectionCallPortOwnedBy } = await import('../../src/core/connection-call-port')
      unregisterConnectionCallPortOwnedBy('rules-test')
      await q("DELETE FROM integration_stock_prep_project_target WHERE id = 'filled'")
    })
    const on = () => {
      for (const name of ['INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED', 'INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED',
        'INTEGRATION_AUTOMATION_ROW_FILL_ENABLED', 'AUTOMATION_STEP_OUTPUTS_ENABLED', 'MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED']) vi.stubEnv(name, 'true')
    }
    const fills = (actor: ActorKey, sheet: string, tail = '', body?: object) =>
      fx.call(actor, body ? 'POST' : 'GET', `/api/multitable/sheets/${sheet}/row-fills${tail}`, { body })

    it('asks the connection for nobody of another organization, and answers as for a sheet and a rule that do not exist', async () => {
      on()
      const id = await rule()
      const before = await row()
      const [offered, confirmed] = [{ recordId: named.b.record }, { recordId: named.b.record, recordVersion: before.version, digest: '0'.repeat(64) }]
      const nobody = { sheet: randomUUID(), rule: randomUUID() }
      for (const actor of ['aMember', 'aAdmin'] as const) {
        for (const [tail, body] of [['', undefined], ['/:rule', offered], ['/:rule/confirm', confirmed]] as const) {
          for (const sheet of tail ? [named.b.sheet, named.a.sheet] : [named.b.sheet]) {
            const theirs = { sheet, rule: id }
            const nothing = { sheet: sheet === named.a.sheet ? sheet : nobody.sheet, rule: nobody.rule }
            const [foreign, missing] = [await fills(actor, theirs.sheet, tail.replace(':rule', theirs.rule), body), await fills(actor, nothing.sheet, tail.replace(':rule', nothing.rule), body)]
            expect.soft(foreign.status, `${actor} ${tail} ${foreign.text}`).toBe(404)
            expect.soft(plain(foreign, theirs)).toEqual(plain(missing, nothing))
          }
        }
        expect.soft((await fills(actor, named.a.sheet)).data).toEqual({ ok: true, rules: [] })
      }
      expect([asked, await row()]).toEqual([[], before])
    })

    it('asks it for an editor of the own organization, and writes what was confirmed', async () => {
      on()
      const id = await rule()
      const before = await row()
      const offered = async () => (await fills('bMember', named.b.sheet)).data.rules.filter((one: { id: string }) => one.id === id)
      expect(await offered()).toEqual([{ id, name: id }])
      expect(asked).toEqual([])
      const offer = (await fills('bMember', named.b.sheet, `/${id}`, { recordId: named.b.record })).data
      expect(offer.fill, JSON.stringify(offer)).toMatchObject({ ready: true, changes: [{ fieldId: result, value: 'found', current: 'before' }] })
      expect(asked).toContain('one')
      const { recordVersion, digest } = offer.fill
      const written = await fills('bMember', named.b.sheet, `/${id}/confirm`, { recordId: named.b.record, recordVersion, digest })
      expect(written.status, written.text).toBe(200)
      expect(await row()).toEqual({ version: before.version + 1, value: 'found' })
      asked.length = 0
      // A rule that is bound to another organization than its sheet is offered to nobody.
      await q(`UPDATE automation_rules SET actions = jsonb_set(actions, '{0,config,binding,tenantId}', to_jsonb($2::text)),
        action_config = jsonb_set(action_config, '{binding,tenantId}', to_jsonb($2::text)) WHERE id = $1`, [id, fx.orgs.a])
      expect(await offered()).toEqual([])
      expect([(await fills('bMember', named.b.sheet, `/${id}`, { recordId: named.b.record })).status, asked]).toEqual([404, []])
    })
  })

  it('answers an administrator of another organization as for a run that does not exist', async () => {
    const id = await store({ org: 'b', steps: [group({ destinationIds: [randomUUID()] })] })
    await created(event('b'))
    const [failed] = await runs(id)
    const waiting = await store({ org: 'b', steps: [{ type: 'wait_for_callback', config: { reason: 'manual' } }, group({ destinationIds: [named.b.destination] })] })
    await created(event('b'))
    const [{ token }] = await q('SELECT resume_token AS token FROM multitable_automation_suspensions WHERE rule_id = $1', [waiting])
    const confirmed = { confirmSideEffects: true }
    const requests: ((actor: ActorKey, id: string) => Promise<Reply>)[] = [
      (actor, run) => fx.call(actor, 'GET', `/api/multitable/automation-executions/${run}`),
      (actor, run) => fx.call(actor, 'POST', `/api/multitable/automation-executions/${run}/retry`, { body: confirmed }),
      (actor, run) => fx.call(actor, 'POST', '/api/multitable/automation/resume', { body: { resumeToken: run, ...confirmed } }),
    ]
    for (const [index, request] of requests.entries()) {
      const known = index === 2 ? token : failed.id
      await q('UPDATE automation_rules SET enabled = (id = ANY($1))', [[id, waiting]])
      const unknown = randomUUID()
      const foreign = await request('aAdmin', known)
      expect.soft(foreign.status).toBe(404)
      expect.soft(plain(foreign, { known })).toEqual(plain(await request('aAdmin', unknown), { known: unknown }))
      expect.soft((await request('bAdmin', known)).status).toBe(200)
    }
    expect((await runs(id)).length).toBe(2)
    expect(sent).toEqual([named.b.destination])
  })

  it('hands a run to nobody who does not say for which organization, and uses no token for them', async () => {
    const id = await store({ org: 'b', steps: [group({ destinationIds: [randomUUID()] })] })
    await created(event('b'))
    const [failed] = await runs(id)
    const waiting = await store({ org: 'b', steps: [{ type: 'wait_for_callback', config: { reason: 'manual' } }, group({ destinationIds: [named.b.destination] })] })
    await created(event('b'))
    const suspended = () => q('SELECT resume_token AS token, status FROM multitable_automation_suspensions WHERE rule_id = $1', [waiting])
    const [{ token }] = await suspended()
    await q('UPDATE automation_rules SET enabled = (id = ANY($1))', [[id, waiting]])
    const B = { authenticatedTenantId: fx.orgs.b }
    const nothing = { status: 404, code: 'NOT_FOUND' }
    for (const access of [undefined, {}, { authenticatedTenantId: fx.orgs.a }]) {
      expect.soft(await service.logs.getById(failed.id, access)).toBeUndefined()
      expect.soft(await service.retryExecution(failed.id, fx.users.bAdmin, undefined, access)).toMatchObject(nothing)
      expect.soft(await service.resumeExecution(token, fx.users.bAdmin, undefined, access)).toMatchObject(nothing)
    }
    expect([(await runs(id)).length, (await suspended())[0].status, sent]).toEqual([1, 'pending', []])
    expect((await service.logs.getById(failed.id, B))?.id).toBe(failed.id)
    // A run that is recorded for another sheet than the one it waits on belongs to neither.
    await q('UPDATE multitable_automation_executions SET sheet_id = $2 WHERE rule_id = $1', [waiting, named.a.sheet])
    for (const access of [B, { authenticatedTenantId: fx.orgs.a }]) expect.soft(await service.resumeExecution(token, fx.users.bAdmin, undefined, access)).toMatchObject(nothing)
    await q('UPDATE multitable_automation_executions SET sheet_id = $2 WHERE rule_id = $1', [waiting, named.b.sheet])
    expect((await suspended())[0].status).toBe('pending')
    expect(await service.retryExecution(failed.id, fx.users.bAdmin, undefined, B)).toMatchObject({ execution: { rerunOfExecutionId: failed.id } })
    expect(await service.resumeExecution(token, fx.users.bAdmin, undefined, B)).toMatchObject({ execution: { status: 'success' } })
    expect(sent).toEqual([named.b.destination])
  })

  it('knows no run whose rule is on a sheet of another organization by now, and refuses one whose rule is on another sheet of its own', async () => {
    const id = await store({ org: 'b', steps: [group({ destinationIds: [randomUUID()] })] })
    await created(event('b'))
    const [failed] = await runs(id)
    const waiting = await store({ org: 'b', steps: [{ type: 'wait_for_callback', config: { reason: 'manual' } }, group({ destinationIds: [named.b.destination] })] })
    await created(event('b'))
    const suspended = () => q('SELECT resume_token AS token, status FROM multitable_automation_suspensions WHERE rule_id = $1', [waiting])
    const [{ token }] = await suspended()
    const nearby = randomUUID()
    await q('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, $1, $2)', [nearby, named.b.base])
    const moved = (sheet: string) => q('UPDATE automation_rules SET sheet_id = $2, enabled = true WHERE id = ANY($1)', [[id, waiting], sheet])
    const confirmed = { confirmSideEffects: true }
    const ask = async (actor: ActorKey, run = failed.id, resumeToken = token) => {
      const answers = [
        await fx.call(actor, 'GET', `/api/multitable/automation-executions/${run}`),
        await fx.call(actor, 'POST', `/api/multitable/automation-executions/${run}/retry`, { body: confirmed }),
        await fx.call(actor, 'POST', '/api/multitable/automation/resume', { body: { resumeToken, ...confirmed } }),
      ]
      return answers.map(answer => plain(answer, { run, resumeToken }))
    }
    const listed = async () => (await fx.call('bAdmin', 'GET', `/api/multitable/automation-executions?ruleId=${id}`)).data.executions.map((one: { id: string }) => one.id)
    expect(await listed()).toEqual([failed.id])

    await moved(named.a.sheet)
    for (const actor of ['aAdmin', 'bAdmin'] as const) {
      const answers = await ask(actor)
      expect.soft(answers.map(([status]) => status), actor).toEqual([404, 404, 404])
      expect.soft(answers, actor).toEqual(await ask(actor, randomUUID(), randomUUID()))
    }
    expect.soft(await listed()).toEqual([])

    await moved(nearby)
    const refusals = await ask('bAdmin')
    expect.soft(refusals.map(([status]) => status)).toEqual([200, 409, 409])
    for (const [, text] of refusals.slice(1)) expect.soft(text).toContain('RULE_MISSING_OR_DISABLED')
    expect([(await suspended())[0].status, (await runs(id)).length, sent]).toEqual(['pending', 1, []])

    // What is left of a rule that is gone belongs to the organization of its sheet, as before.
    await q('DELETE FROM automation_rules WHERE id = $1', [id])
    expect((await ask('bAdmin'))[0]![0]).toBe(200)
    expect(await listed()).toEqual([failed.id])
  })

  it('changes nothing in compatibility mode', async () => {
    vi.stubEnv('MULTI_ORG_ENABLED', 'false')
    const [left, message] = [await person(), randomUUID()]
    await leave(left)
    const save = (step: Step, more: object = {}) => service.createRule(named.a.sheet, {
      name: 'rule', triggerType: 'record.created', triggerConfig: {}, actionType: step.type, actionConfig: step.config, createdBy: left, enabled: false, ...more,
    } as never)
    const saved = [
      await save(dingTalk({ userIds: [named.b.person], memberGroupIds: [named.b.group] })),
      await save(group({ destinationIds: [randomUUID()] })),
      await save(approval(randomUUID()), { executionMode: FLOW }),
      await save(notify([named.b.person, left], message)),
      await save({ type: 'update_record', config: { fields: { [COLUMNS.link]: [named.b.record], [COLUMNS.person]: [named.b.person] } } }),
    ]
    await expect(save(notify([named.a.person]), { triggerType: 'approval.completed', triggerConfig: { templateId: randomUUID() } }))
      .rejects.toThrow('must reference an existing approval template')
    await q('UPDATE automation_rules SET enabled = (id = ANY($1))', [[saved[0]!.id, saved[3]!.id]])
    await created(event('a'))
    expect((await runs(saved[0]!.id))[0]).toMatchObject({ status: 'success', steps: [{ output: { notifiedUsers: 2 } }] })
    expect([...sent].sort()).toEqual([fx.users.bMember, named.b.person].sort())
    expect((await runs(saved[3]!.id))[0]).toMatchObject({ status: 'success', steps: [{ output: { notifiedUsers: 2, persisted: 2 } }] })
    expect(await notified(message)).toEqual([named.b.person, left].sort())
  })
})
