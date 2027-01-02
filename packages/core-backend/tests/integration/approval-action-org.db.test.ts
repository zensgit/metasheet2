/**
 * Approvals are acted on by the organization of the session: every verb, reminder, move by an administrator and card,
 * through the running server; timers, departures, cards without a session and cancellation rounds act for the
 * organization of what started them.
 *
 * Somebody of `b` holds the seats of the approvals of `a` (by id and by the role's name), started them where that
 * matters, and has every permission; a platform administrator of `b` asks the same. Both are told what an unknown id is
 * told, and nothing changes. A member of `a` with the same seats acts as before, and in compatibility mode everybody.
 */
import { createHmac, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const mode = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return { ...mode, isMultiOrgStrict: mode.isMultiOrgEnabled }
})

const adapter = vi.hoisted(() => ({ calls: [] as string[] }))
vi.mock('../../src/data-adapters/PLMAdapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/data-adapters/PLMAdapter')>()
  const offline = (name: string) => async () => {
    adapter.calls.push(name)
    throw new Error('Offline adapter')
  }
  return { ...actual, PLMAdapter: class extends actual.PLMAdapter {
    connect = offline('connect')
    getApprovals = offline('getApprovals')
    getApprovalById = offline('getApprovalById')
    getApprovalHistory = offline('getApprovalHistory')
    approveApproval = offline('approveApproval')
    rejectApproval = offline('rejectApproval')
  } }
})

/** The stream over which the platform reports clicks on cards: what the server registered on it when it started. */
const CARD_CLICKS = '/v1.0/card/instances/callback'
const stream = vi.hoisted(() => ({ open: 0, listeners: new Map<string, (frame: object) => void>(), acknowledged: [] as string[] }))
vi.mock('dingtalk-stream', () => ({
  TOPIC_CARD: '/v1.0/card/instances/callback',
  DWClient: class {
    config = { subscriptions: [{ type: 'EVENT', topic: '*' }] }
    registerCallbackListener(topic: string, listener: (frame: object) => void) { stream.listeners.set(topic, listener) }
    async connect() { stream.open += 1 }
    disconnect() { stream.open -= 1 }
    socketCallBackResponse(messageId: string) { stream.acknowledged.push(messageId) }
  },
}))

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

const SECRET = 'approval-action-org-card-secret'
const PAST = '2026-01-01'
const suffix = randomUUID().slice(0, 8)
const UNKNOWN = `act-${suffix}-unknown`
const PEOPLE = ['bMember', 'bAdmin'] as const

type Ask = readonly [method: string, route: string, body?: unknown]
type Seat = readonly [type: 'user' | 'role', id: string, metadata?: object]
interface Kind {
  /** Its id, when the case says it. */
  id?: string
  org?: 'a' | 'b' | 'c' | null
  /** Put before the id, as other systems do. */
  prefix?: string
  source?: string
  workflow?: string
  status?: string
  node?: 'first' | 'second' | 'work'
  /** Made without a published template. */
  plain?: boolean
  /** Who holds the seats; the outsider when it is not said. */
  holder?: ActorKey
  /** The holder also started it. */
  started?: boolean
  /** With a second approver the first one added. */
  cosigned?: boolean
  seats?: readonly Seat[]
}

describe.skipIf(!url)('approvals are acted on by the organization of the session', () => {
  let fx: MultiOrgFixture
  let files: string
  let sessionC = ''
  let modules: {
    approvals: InstanceType<typeof import('../../src/services/ApprovalProductService').ApprovalProductService>
    rounds: ReturnType<typeof import('../../src/approvals/approval-cancel-round-entry-port').buildApprovalCancelRoundEntryPort>
    callback: typeof import('../../src/integrations/dingtalk/interactive-card-callback').executeDingTalkApprovalCardCallback
    pool: ReturnType<typeof import('../../src/integration/db/connection-pool').poolManager.get>
    runTimers: () => Promise<unknown>
  }
  const templates: Partial<Record<'a' | 'b' | 'c', { version: string; definition: string; id: string }>> = {}
  /** Every push to a person and every event. */
  const told: string[] = []
  /** Where the after-sales plugin keeps the tickets of an organization, as it provisions them, and what it was told. */
  const tickets: Partial<Record<'a' | 'b', { projectId: string; sheet: string; fields: Record<string, string> }>> = {}
  const decisions: Array<{ approval: string; ticket?: string; decision: string }> = []

  beforeAll(async () => {
    files = mkdtempSync(path.join(tmpdir(), 'approval-action-org-'))
    vi.stubEnv('APPROVAL_ATTACHMENT_STORAGE_DIR', files)
    vi.stubEnv('APPROVAL_CARD_LINK_SECRET', SECRET)
    for (const [name, value] of Object.entries({ STREAM_ENABLED: 'true', CLIENT_ID: 'app', CLIENT_SECRET: 'secret', TEMPLATE_ID: 'template' })) {
      vi.stubEnv(`DINGTALK_INTERACTIVE_CARD_${name}`, value)
    }
    fx = await createMultiOrgFixture(url!)
    // The module the server runs in: the fixture loads the modules anew.
    const { MetaSheetServer } = await import('../../src/index')
    const host = MetaSheetServer.prototype as unknown as {
      handleAfterSalesApprovalDecisionCallback(approval: { id: string; subject?: { ticketId?: string } | null }, decision: { action: string }): Promise<void>
    }
    const pass = host.handleAfterSalesApprovalDecisionCallback
    vi.spyOn(host, 'handleAfterSalesApprovalDecisionCallback').mockImplementation(function (this: never, approval, decision) {
      decisions.push({ approval: approval.id, ticket: approval.subject?.ticketId, decision: decision.action })
      return pass.call(this, approval, decision)
    })
    for (const org of ['a', 'b'] as const) {
      const projectId = `${fx.orgs[org]}:after-sales`
      const { sheet, fields } = await fx.pluginContext('plugin-after-sales').api.multitable.provisioning.ensureObject({
        projectId, baseId: fx.objects[org].ids.base,
        descriptor: { id: 'serviceTicket', name: 'Tickets', fields: [
          { id: 'ticketNo', name: 'Ticket No', type: 'string' }, { id: 'title', name: 'Title', type: 'string' },
          { id: 'refundAmount', name: 'Refund Amount', type: 'number' },
          { id: 'refundStatus', name: 'Refund Status', type: 'select', options: ['pending', 'approved', 'rejected'] },
        ] },
      })
      tickets[org] = { projectId, sheet: sheet.id, fields: Object.fromEntries(fields.map((field: { id: string; name: string }) => [field.name, field.id])) }
    }
    // The stream is open now. Off again, so that a decided card is not updated at the platform.
    vi.stubEnv('DINGTALK_INTERACTIVE_CARD_STREAM_ENABLED', 'false')
    await fx.db.query(`INSERT INTO permissions (code, name) VALUES ('approvals:admin', 'approvals:admin') ON CONFLICT DO NOTHING`)
    for (const person of ['aMember', 'bMember', 'suspended'] as const) {
      await fx.db.query(`INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'approvals:admin') ON CONFLICT DO NOTHING`, [fx.users[person]])
    }
    templates.a = await template(ask => send('aMember', ask), fx.users.aMember, fx.users.aAdmin)
    templates.b = await template(ask => send('bMember', ask), fx.users.bMember, fx.users.bAdmin)
    await turnC('resume')
    templates.c = await template(asC, fx.users.suspended, fx.users.suspended)

    const [product, rounds, callback, pools, scheduler, collab, events] = await Promise.all([
      import('../../src/services/ApprovalProductService'), import('../../src/approvals/approval-cancel-round-entry-port'),
      import('../../src/integrations/dingtalk/interactive-card-callback'), import('../../src/integration/db/connection-pool'),
      import('../../src/services/ApprovalSlaScheduler'), import('../../src/services/CollabService'), import('../../src/integration/events/event-bus'),
    ])
    modules = {
      approvals: new product.ApprovalProductService(), rounds: rounds.buildApprovalCancelRoundEntryPort(),
      callback: callback.executeDingTalkApprovalCardCallback, pool: pools.poolManager.get(),
      // The scheduler the server started, with what the server gave it.
      runTimers: () => scheduler.startApprovalSlaScheduler()!.tick(),
    }
    const push = collab.CollabService.prototype.sendTo
    vi.spyOn(collab.CollabService.prototype, 'sendTo').mockImplementation(function (this: never, ...args) {
      told.push(`push ${args[1]} to ${args[0]}`)
      return push.apply(this, args)
    })
    const emit = events.eventBus.emit.bind(events.eventBus)
    vi.spyOn(events.eventBus, 'emit').mockImplementation((...args: Parameters<typeof emit>) => {
      // The sample plugin says this once, some time after the server has started.
      if (args[0] !== 'demo:event') told.push(`event ${args[0]}`)
      return emit(...args)
    })
  }, 600_000)

  afterAll(async () => {
    vi.restoreAllMocks()
    await fx?.close()
    vi.unstubAllEnvs()
    if (files) rmSync(files, { recursive: true, force: true })
  }, 120_000)

  const send = (person: ActorKey, [method, route, body]: Ask): Promise<Reply> => fx.call(person, method, route, { body })
  const asC = ([method, route, body]: Ask): Promise<Reply> => fx.call(null, method, route, { body, headers: { authorization: `Bearer ${sessionC}` } })
  /** The third organization, by the routes of the administrators. The fixture leaves it suspended. */
  async function turnC(verb: 'suspend' | 'resume'): Promise<void> {
    expect((await fx.call('aAdmin', 'POST', `/api/admin/orgs/${fx.orgs.c}/${verb}`)).status).toBe(200)
    if (verb === 'resume') sessionC = await fx.freshSession('suspended')
  }
  async function compatible<T>(run: () => Promise<T>): Promise<T> {
    vi.stubEnv('MULTI_ORG_ENABLED', 'false')
    try { return await run() } finally { vi.stubEnv('MULTI_ORG_ENABLED', 'true') }
  }
  /** What is told while `run` runs and shortly after it: pushes and events go out beside the answer. */
  async function listen<T>(run: () => Promise<T>): Promise<[result: T, told: string[]]> {
    const pause = () => new Promise(done => setTimeout(done, 50))
    await pause()
    told.length = 0
    const result = await run()
    await pause()
    return [result, [...told]]
  }
  /** Until a statement with `text` waits for a lock. */
  const waiting = (text: string) => vi.waitFor(async () => {
    const { rows } = await fx.db.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE $1`, [`%${text}%`])
    expect(rows.length, text).toBeGreaterThan(0)
  }, { timeout: 10_000, interval: 50 })
  async function holding<T>(statement: string, params: unknown[], run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await fx.db.connect()
    try {
      await client.query('BEGIN')
      await client.query(statement, params)
      return await run(client)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  }
  /** What the asker sees, without the id they asked for. */
  const answer = (reply: Reply, id: string): [number, string] => [reply.status, reply.text.replaceAll(id, '<id>')]
  const link = (delivery: string): string => createHmac('sha256', SECRET).update(delivery).digest('hex').slice(0, 32)

  async function template(ask: (ask: Ask) => Promise<Reply>, approver: string, successor: string) {
    const seat = { assigneeType: 'user', assigneeIds: [approver] }
    const step = (key: string, type: string, config: object = {}) => ({ key, type, config })
    const nodes = [
      step('start', 'start'),
      step('first', 'approval', { ...seat, timeout: { afterMinutes: 60, effect: 'transfer', transferToUserId: successor } }),
      step('second', 'approval', { ...seat, timeout: { afterMinutes: 60, effect: 'jump', jumpToNodeKey: 'first' } }),
      step('work', 'handler', { assigneeSources: [{ kind: 'static_user', userIds: [approver] }] }),
      step('end', 'end'),
    ]
    const made = await ask(['POST', '/api/approval-templates', {
      key: `act-${randomUUID()}`, name: 'Approval actions', formSchema: { fields: [{ id: 'reason', type: 'text', label: 'Reason', required: true }] },
      approvalGraph: { nodes, edges: nodes.slice(1).map((node, at) => ({ key: `e${at}`, source: nodes[at]!.key, target: node.key })) },
    }])
    expect(made.status, made.text).toBeLessThan(300)
    const published = await ask(['POST', `/api/approval-templates/${made.data.id}/publish`, { policy: { allowRevoke: true } }])
    expect(published.status, published.text).toBe(200)
    const { rows: [row] } = await fx.db.query('SELECT id, template_version_id FROM approval_published_definitions WHERE template_id = $1 AND is_active', [made.data.id])
    return { id: made.data.id as string, version: row.template_version_id as string, definition: row.id as string }
  }

  async function ticket(org: 'a' | 'b'): Promise<{ projectId: string; ticketId: string }> {
    const { projectId, sheet, fields } = tickets[org]!
    const ticketId = `rec_${randomUUID()}`
    const cells = { [fields['Ticket No']!]: 'T-1', [fields.Title!]: 'Broken', [fields['Refund Amount']!]: 10 }
    await fx.db.query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3, 1)', [ticketId, sheet, cells])
    return { projectId, ticketId }
  }

  let count = 0
  /** A pending approval with its seats, and a card for the holder. */
  async function make(kind: Kind = {}): Promise<string> {
    const { org = 'a', node = 'first' } = kind
    const id = kind.id ?? `${kind.prefix ?? ''}act-${suffix}-${count += 1}`
    const holder = fx.users[kind.holder ?? 'bMember']
    const from = kind.plain ? undefined : templates[org ?? 'a']
    const seats: readonly Seat[] = kind.seats ?? [['user', holder], ['role', 's2a_member'], ...(kind.cosigned ? [['user', 'cosigner', { addSign: true }] as const] : [])]
    await fx.db.query(
      `INSERT INTO approval_instances (id, status, version, source_system, workflow_key, title, requester_snapshot, subject_snapshot, current_node_key, org_id,
         template_id, template_version_id, published_definition_id, form_snapshot, current_step, total_steps, node_activation_seq, created_at, updated_at)
       VALUES ($1, $2, 1, $3, $4, 'Approval action', $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, '{"reason":"x"}', 1, 3, 1, $12, $12)`,
      [id, kind.status ?? 'pending', kind.source ?? 'platform', kind.workflow ?? 'approval-product-template',
        JSON.stringify({ id: kind.started ? holder : 'somebody', name: 'somebody' }),
        JSON.stringify(kind.source === 'after-sales' ? await ticket(org === 'b' ? 'b' : 'a') : {}),
        node, org && fx.orgs[org], from?.id, from?.version, from?.definition, PAST])
    for (const [type, assignee, metadata] of seats) {
      await fx.db.query(
        `INSERT INTO approval_assignments (instance_id, assignment_type, assignee_id, node_key, entry_epoch, source_step, metadata, created_at)
         VALUES ($1, $2, $3, $4, 1, 1, $5::jsonb, $6)`, [id, type, assignee, node, JSON.stringify(metadata ?? {}), PAST])
    }
    await card(`card-${id}`, id, node, holder)
    return id
  }
  async function card(id: string, instance: string, node: string, holder: string, integration: string | null = null): Promise<void> {
    await fx.db.query(
      `INSERT INTO dingtalk_approval_card_deliveries (id, instance_id, node_key, recipient_user_id, recipient_dingtalk_user_id, delivery_kind, send_status, entry_epoch, integration_id)
       VALUES ($1, $2, $3, $4, 'operator', $5, 'sent', 1, $6)`,
      [id, instance, node, holder, integration ? 'interactive_card' : 'work_notice_action_card', integration])
  }
  /** Everything that is stored about an approval. */
  async function stateOf(id: string): Promise<Record<string, string[]>> {
    const state: Record<string, string[]> = {}
    for (const [table, key] of [['approval_instances', 'id'], ...['approval_assignments', 'approval_records', 'approval_metrics', 'approval_comments',
      'approval_attachments', 'dingtalk_approval_card_deliveries'].map(name => [name, 'instance_id'])]) {
      const { rows } = await fx.db.query(`SELECT to_jsonb(t)::text AS row FROM ${table} t WHERE ${key} = $1 ORDER BY 1`, [id])
      state[table!] = rows.map(({ row }) => row)
    }
    return state
  }

  const act = (body: () => object) => (id: string): Ask => ['POST', `/api/approvals/${id}/actions`, body()]
  const old = (verb: 'approve' | 'reject') => (id: string): Ask => ['POST', `/api/approvals/${id}/${verb}`, { version: 1, comment: 'x' }]
  const press = (decision: string) => (id: string): Ask =>
    ['POST', `/api/approval-card-deliveries/card-${id}/actions`, { t: link(`card-${id}`), decision, comment: 'x' }]
  const target = () => fx.users.delegate
  const refund: Kind = { prefix: 'afs:', source: 'after-sales', workflow: 'after-sales-refund', plain: true }
  /** With `refused`, the code for an approval that is not there, where it is not the usual one. */
  const ENTRIES: ReadonlyArray<{ name: string; ask: (id: string) => Ask; kind?: Kind; refused?: string }> = [
    { name: 'approve', ask: act(() => ({ action: 'approve' })) },
    { name: 'reject', ask: act(() => ({ action: 'reject', comment: 'x' })) },
    { name: 'transfer', ask: act(() => ({ action: 'transfer', targetUserId: target() })) },
    { name: 'revoke', ask: act(() => ({ action: 'revoke' })), kind: { started: true } },
    { name: 'comment', ask: act(() => ({ action: 'comment', comment: 'x' })) },
    { name: 'return', ask: act(() => ({ action: 'return', targetNodeKey: 'first' })), kind: { node: 'second' } },
    { name: 'add_sign', ask: act(() => ({ action: 'add_sign', targetUserIds: [target()] })) },
    { name: 'reduce_sign', ask: act(() => ({ action: 'reduce_sign', targetAssignmentUserId: 'cosigner' })), kind: { cosigned: true } },
    { name: 'handle', ask: act(() => ({ action: 'handle' })), kind: { node: 'work' } },
    { name: 'approve without a template', ask: act(() => ({ action: 'approve' })), kind: { plain: true } },
    { name: 'reject without a template', ask: act(() => ({ action: 'reject', comment: 'x' })), kind: { plain: true } },
    { name: 'approve a refund', ask: act(() => ({ action: 'approve' })), kind: refund },
    { name: 'reject a refund', ask: act(() => ({ action: 'reject', comment: 'x' })), kind: refund },
    { name: 'the older approve', ask: old('approve') },
    { name: 'the older reject', ask: old('reject') },
    { name: 'the older approve without a template', ask: old('approve'), kind: { plain: true } },
    { name: 'the older reject without a template', ask: old('reject'), kind: { plain: true } },
    { name: 'jump', ask: id => ['POST', `/api/approvals/${id}/jump`, { version: 1, targetNodeKey: 'second', reason: 'x' }] },
    { name: 'remind', ask: id => ['POST', `/api/approvals/${id}/remind`, {}], kind: { started: true } },
    { name: 'approve on a card', ask: press('approve'), refused: 'APPROVAL_CARD_DELIVERY_NOT_FOUND' },
    { name: 'reject on a card', ask: press('reject'), refused: 'APPROVAL_CARD_DELIVERY_NOT_FOUND' },
  ]

  describe('requests', () => {
    it.each(ENTRIES)('$name: a foreign approval is answered like an unknown id and stays as it was', async ({ ask, kind, refused = 'APPROVAL_NOT_FOUND' }) => {
      const unknown = `${kind?.prefix ?? ''}${UNKNOWN}`
      for (const person of PEOPLE) {
        const id = await make(kind)
        const before = await stateOf(id)
        const refusal = await send(person, ask(unknown))
        expect([refusal.status, refusal.code], person).toEqual([404, refused])
        const expected = answer(refusal, unknown)
        const [reply, notices] = await listen(() => send(person, ask(id)))
        expect.soft(answer(reply, id), person).toEqual(expected)
        expect.soft(notices, person).toEqual([])
        expect.soft(await stateOf(id), person).toEqual(before)
      }
    })

    it.each(ENTRIES)('$name: the same answer to the letter for one id before and after the other organization has it', async ({ ask, kind, refused = 'APPROVAL_NOT_FOUND' }) => {
      for (const person of PEOPLE) {
        const id = `${kind?.prefix ?? ''}once-${randomUUID()}`
        const say = async () => { const { status, code, text } = await send(person, ask(id)); return { status, code, text } }
        const nobodys = await say()
        expect(nobodys, person).toMatchObject({ status: 404, code: refused })
        await make({ ...kind, id })
        expect(await say(), person).toEqual(nobodys)
      }
    })

    it.each(ENTRIES)('$name: works in the own organization, and in compatibility mode in every one', async ({ ask, kind }) => {
      const own = await make({ ...kind, holder: 'aMember' })
      const before = await stateOf(own)
      const reply = await send('aMember', ask(own))
      expect.soft(reply.status, reply.text).toBe(200)
      expect.soft(await stateOf(own)).not.toEqual(before)
      for (const org of ['a', null] as const) {
        const other = await make({ ...kind, org })
        const today = await compatible(() => send('bMember', ask(other)))
        expect.soft(today.status, `${org} ${today.text}`).toBe(200)
      }
    })

    it.each([['approve', 'approved', 'refund.settled'], ['reject', 'rejected', 'refund.rejected']] as const)(
      'a refund, %s: the plugin is told once, its ticket says so and it passes it on; of a foreign or an unknown approval it hears nothing', async (action, status, passedOn) => {
        const ask = act(() => ({ action, comment: 'x' }))
        const ticketOf = async (id: string) => (await fx.db.query(
          `SELECT r.id, r.version, r.data ->> $2 AS refund FROM meta_records r JOIN approval_instances i ON r.id = i.subject_snapshot ->> 'ticketId' WHERE i.id = $1`,
          [id, tickets.a!.fields['Refund Status']])).rows[0]
        const foreign = await make(refund)
        decisions.length = 0
        for (const person of PEOPLE) {
          for (const id of [foreign, `${refund.prefix}${UNKNOWN}`]) {
            const reply = await send(person, ask(id))
            expect([reply.status, reply.code], `${person} ${id}`).toEqual([404, 'APPROVAL_NOT_FOUND'])
          }
        }
        expect(decisions).toEqual([])
        expect(await ticketOf(foreign)).toMatchObject({ version: 1, refund: null })

        const own = await make({ ...refund, holder: 'aMember' })
        const [reply, notices] = await listen(() => send('aMember', ask(own)))
        expect(reply.status, reply.text).toBe(200)
        const after = await ticketOf(own)
        expect(notices.filter(notice => notice.startsWith('event refund.'))).toEqual([`event ${passedOn}`])
        expect(decisions).toEqual([{ approval: own, ticket: after.id, decision: action }])
        expect(after).toMatchObject({ version: 2, refund: status })
      })

    /** The approvals above have a seat for the person and one for the role. Here one of them is the whole claim. */
    it.each(['user', 'role'] as const)('a seat of the kind %s alone decides in the own organization only', async (type) => {
      const deciding = ['approve', 'reject', 'handle', 'the older approve', 'the older reject']
      for (const { name, ask, kind } of ENTRIES.filter(entry => deciding.includes(entry.name))) {
        const seated = (holder: 'aMember' | 'bMember') => make({ ...kind, holder, seats: [[type, type === 'user' ? fx.users[holder] : 's2a_member']] })
        const foreign = await seated('bMember')
        const before = await stateOf(foreign)
        const refused = await send('bMember', ask(foreign))
        expect.soft([refused.status, refused.code], name).toEqual([404, 'APPROVAL_NOT_FOUND'])
        expect.soft(await stateOf(foreign), name).toEqual(before)
        const today = await compatible(() => send('bMember', ask(foreign)))
        expect.soft(today.status, `${name} ${today.text}`).toBe(200)
        const own = await seated('aMember')
        const reply = await send('aMember', ask(own))
        expect.soft(reply.status, `${name} ${reply.text}`).toBe(200)
      }
    })

    it('tells nothing about a foreign approval, whatever it is and whatever is asked', async () => {
      const kinds: Record<string, Kind> = {
        running: { started: true }, handling: { node: 'work' }, finished: { status: 'approved' }, plain: { plain: true }, unowned: { org: null },
        round: { workflow: 'approval.cancel-round' }, attendance: { workflow: 'attendance.request', plain: true },
        refund, source: { prefix: 'plm:', source: 'plm', plain: true },
      }
      const bodies: Record<string, unknown[]> = {
        actions: [{}, { action: 'nothing' }, { action: 'approve', expectedVersion: 99 }, { action: 'approve', comment: 5 }, { action: 'reject' }, { action: 'transfer' },
          { action: 'add_sign' }, { action: 'add_sign', addSignMode: 'x' }, { action: 'reduce_sign' }, { action: 'return' }, { action: 'revoke' },
          { action: 'handle', expectedVersion: 99 }, { action: 'handle', fieldWrites: 5 }, { action: 'comment', attachmentIds: 'x' }],
        approve: [{}, { version: 99 }, { version: 'x' }, { version: 1, metadata: 5 }],
        reject: [{}, { version: 1 }, { version: 99, comment: 'x' }, { version: 'x', comment: 'x' }],
        jump: [{}, { version: 1 }, { version: 1, targetNodeKey: 'second' }, { version: 99, targetNodeKey: 'second', reason: 'x' }, { version: 1, targetNodeKey: 'x', reason: 'x' }],
        remind: [{}, { comment: 5 }],
        'inbox-decision': [{}, { action: 'approve' },
          { action: 'approve', expected: { version: 1, definitionId: templates.a!.definition, nodeKey: 'first', entryEpoch: 1, assignmentId: randomUUID() } }],
      }
      const asks = PEOPLE.flatMap(person => Object.entries(bodies).flatMap(([tail, all]) => all.map(body => ({ person, tail, body }))))
      const ask = async (id: string, { person, tail, body }: typeof asks[number]) => answer(await send(person, ['POST', `/api/approvals/${id}/${tail}`, body]), id).join(' ')
      const unknown = new Map<string, string[]>()
      const different: Record<string, [seen: string, expected: string]> = {}
      for (const [name, kind] of Object.entries(kinds)) {
        const prefix = kind.prefix ?? ''
        if (!unknown.has(prefix)) unknown.set(prefix, await Promise.all(asks.map(one => ask(`${prefix}${UNKNOWN}`, one))))
        const id = await make(kind)
        const before = await stateOf(id)
        for (const [at, one] of asks.entries()) {
          const seen = await ask(id, one)
          const expected = unknown.get(prefix)![at]!
          if (seen !== expected) different[`${name} ${one.person} ${one.tail} ${JSON.stringify(one.body)}`] = [seen, expected]
        }
        expect.soft(await stateOf(id), name).toEqual(before)
      }
      expect(different).toEqual({})
      expect(adapter.calls).toEqual([])
    })

    it('decides from the inbox in the own organization only', async () => {
      const made = await send('aMember', ['POST', '/api/approvals', { templateId: fx.objects.a.ids.approvalTemplate, formData: { reason: 'x' } }])
      const route = (id: string): string => `/api/approvals/${id}/inbox-decision`
      const { expected } = (await send('aAdmin', ['GET', route(made.data.id)])).data
      const decide = (id: string): Ask => ['POST', route(id), { action: 'approve', expected }]
      const before = await stateOf(made.data.id)
      for (const person of PEOPLE) {
        const unknown = await send(person, decide(UNKNOWN))
        expect([unknown.status, unknown.code], person).toEqual([404, 'APPROVAL_DECISION_UNAVAILABLE'])
        expect.soft(answer(await send(person, decide(made.data.id)), made.data.id)).toEqual(answer(unknown, UNKNOWN))
      }
      expect.soft(await stateOf(made.data.id)).toEqual(before)
      expect((await send('aAdmin', decide(made.data.id))).status).toBe(200)
    })

    it('hands over the seats of the own approvals only', async () => {
      const seats: Kind = { seats: [['user', 'leaving']] }
      const ids = [await make(seats), await make(seats), await make({ ...seats, org: 'b' }), await make({ ...seats, org: null })]
      const [own, later, foreign, unowned] = ids as [string, string, string, string]
      const ask = (instanceIds?: string[]) => send('aMember', ['POST', '/api/approvals/admin/reassign',
        { fromUserId: 'leaving', toUserId: target(), reason: 'x', ...(instanceIds ? { instanceIds } : {}) }])
      const move = async (instanceIds?: string[]) => (await ask(instanceIds)).data.data
      const before = await Promise.all(ids.map(stateOf))
      const unknown = await ask([UNKNOWN])
      expect([unknown.status, unknown.code]).toEqual([422, 'CROSS_ORG_REFERENCE'])
      // One of them refuses the whole request, in the same words.
      for (const named of [[foreign], [unowned], [own, foreign], [own, unowned], [own, UNKNOWN]]) {
        const [refused, notices] = await listen(() => ask(named))
        expect.soft([refused.status, refused.text], String(named)).toEqual([unknown.status, unknown.text])
        expect.soft(notices, String(named)).toEqual([])
      }
      expect.soft(await Promise.all(ids.map(stateOf))).toEqual(before)
      expect.soft(await move([own])).toMatchObject({ succeeded: [own], skipped: [] })
      // Without ids the server looks for them itself.
      expect.soft(await move()).toMatchObject({ succeeded: [later], skipped: [] })
      expect.soft([await stateOf(foreign), await stateOf(unowned)]).toEqual(before.slice(2))
      expect.soft(await compatible(() => move([foreign, UNKNOWN]))).toMatchObject({ succeeded: [foreign], skipped: [{ id: UNKNOWN, reason: 'not-found' }] })
      expect.soft((await compatible(() => move())).succeeded).toEqual([unowned])
    })
  })

  describe('what an action stores', () => {
    it('names in a comment only people of the organization of the approval', async () => {
      const id = await make({ org: 'b' })
      const { bAdmin, bMember, aMember, suspended } = fx.users
      const ask = (method: string, tail: string, body: object) => send('bMember', [method, `/api/approvals/${id}/comments${tail}`, body])
      const write = async (method: string, tail: string, body: object): Promise<{ id: string; mentions: string[] }> => {
        const reply = await ask(method, tail, body)
        expect(reply.status, reply.text).toBeLessThan(300)
        const { rows: [{ mentions }] } = await fx.db.query('SELECT mentions FROM approval_comments WHERE id = $1', [reply.data.data.comment.id])
        return { id: reply.data.data.comment.id, mentions }
      }
      const made = await write('POST', '', { body: 'x', mentions: [bAdmin] })
      expect.soft(made.mentions).toEqual([bAdmin])
      // People found in the text are kept or left out; a list of people is taken whole or refused.
      expect.soft((await write('POST', '', { body: `@[a](${aMember}) @[b](${bAdmin})` })).mentions).toEqual([bAdmin])
      // A change is asked about the people it adds. Somebody who has left since stays where they were named.
      await fx.db.query('UPDATE approval_comments SET mentions = $2 WHERE id = $1', [made.id, JSON.stringify(['former', bAdmin])])
      expect.soft((await write('PATCH', `/${made.id}`, { body: 'y', mentions: ['former', bMember] })).mentions).toEqual(['former', bMember])
      const before = await stateOf(id)
      const unknown = await ask('POST', '', { body: 'x', mentions: ['nobody'] })
      expect([unknown.status, unknown.code]).toEqual([422, 'PRINCIPAL_NOT_IN_ORG'])
      for (const [method, tail] of [['POST', ''], ['PATCH', `/${made.id}`]] as const) {
        for (const mentions of [['nobody'], [aMember], [suspended], [bAdmin, aMember], ['former', bMember, aMember]]) {
          const [refused, notices] = await listen(() => ask(method, tail, { body: 'z', mentions }))
          expect.soft([refused.status, refused.text], `${method} ${mentions}`).toEqual([unknown.status, unknown.text])
          expect.soft(notices, `${method} ${mentions}`).toEqual([])
        }
      }
      expect.soft(await stateOf(id)).toEqual(before)
      expect.soft((await compatible(() => write('POST', '', { body: 'x', mentions: [aMember, 'nobody'] }))).mentions).toEqual([aMember, 'nobody'])
    })

    it('binds a file of a comment for the organization of the approval', async () => {
      const id = await make({ org: 'b' })
      const body = new FormData()
      body.set('stagedInstanceId', id)
      body.set('file', new Blob(['text'], { type: 'text/plain' }), 'note.txt')
      const file = await fx.call('bMember', 'POST', '/api/approval/attachments/process', { body })
      expect(file.status, file.text).toBe(201)
      const reply = await send('bMember', act(() => ({ action: 'comment', comment: 'x', attachmentIds: [file.data.id] }))(id))
      expect(reply.status, reply.text).toBe(200)
      const { rows } = await fx.db.query('SELECT org_id, instance_id, status FROM approval_attachments WHERE id = $1', [file.data.id])
      expect(rows).toEqual([{ org_id: fx.orgs.b, instance_id: id, status: 'bound' }])
    })

    it('saves the results of a batch for a handler of the own organization only', async () => {
      const { sheet, record, field } = fx.objects.b.ids
      const push = randomUUID()
      await fx.db.query(`INSERT INTO multitable_batch_pushes (id, sheet_id, actor_id, selection_hash, group_field_ids) VALUES ($1, $2, $3, 'selection', '[]')`,
        [push, sheet, fx.users.bMember])
      const group = async (position: number, org: 'a' | 'b'): Promise<string> => {
        const id = await make({ org, node: 'work' })
        await fx.db.query(`UPDATE approval_instances SET metadata = '{"multitableBatchGroupId":"group"}' WHERE id = $1`, [id])
        await fx.db.query(`INSERT INTO multitable_batch_push_groups (id, push_id, position, group_values, records, instance_id, result_fields)
          VALUES ($1, $2, $3, '[]', $4::jsonb, $5, $6::jsonb)`, [randomUUID(), push, position, JSON.stringify([{ id: record, version: 1 }]), id,
          JSON.stringify([{ id: field, type: 'string', required: false }])])
        return id
      }
      const valueOf = async () => (await fx.db.query('SELECT version, data->>$2 AS value FROM meta_records WHERE id = $1', [record, field])).rows[0]
      const ask = async (id: string, value: string): Promise<Reply> => send('bMember', ['POST', `/api/multitable/batch-push-context/${id}/results`,
        { operationId: randomUUID(), nodeKey: 'work', entryEpoch: 1, rows: [{ id: record, version: (await valueOf()).version, data: { [field!]: value } }] }])
      const save = async (id: string, value: string) => {
        const { data: { data } } = await ask(id, value)
        return [data?.updated, data?.failed.map((row: { code: string }) => row.code), (await valueOf()).value]
      }
      const [foreign, own, value] = [await group(0, 'a'), await group(1, 'b'), (await valueOf()).value]
      expect.soft(answer(await ask(foreign, 'foreign'), foreign)).toEqual(answer(await ask(UNKNOWN, 'foreign'), UNKNOWN))
      expect.soft((await valueOf()).value).toBe(value)
      // The round is read before the records are written, and again with the lock.
      for (const lock of [false, true]) {
        await expect.soft(modules.pool.transaction(client => modules.approvals.batchResultHandler(client.query as never, foreign, fx.users.bMember, lock,
          { authenticatedTenantId: fx.orgs.b })), `lock ${lock}`).rejects.toMatchObject({ code: 'BATCH_HANDLER_INACTIVE' })
      }
      const page = await send('bMember', ['GET', `/api/multitable/batch-push-context/${own}`])
      expect.soft(page.data.data?.handling?.round, page.text.slice(0, 300)).toEqual({ nodeKey: 'work', entryEpoch: 1 })
      expect.soft(await save(own, 'own')).toEqual([[record], [], 'own'])
      expect.soft(await compatible(() => save(foreign, 'today'))).toEqual([[record], [], 'today'])
    })
  })

  /** A card that came through an integration of `org`, and what the platform reports when the person clicks it. */
  async function clicked(org: 'a' | 'b' | 'c', instance: string, person: ActorKey): Promise<{ delivery: string; report: object }> {
    const [integration, account, delivery] = [randomUUID(), randomUUID(), randomUUID()]
    const corp = `corp-${integration}`
    await fx.db.query(`INSERT INTO directory_integrations (id, name, provider, status, corp_id, config, org_id) VALUES ($1, $2, 'dingtalk', 'active', $2, '{}', $3)`,
      [integration, corp, fx.orgs[org]])
    await fx.db.query(`INSERT INTO directory_accounts (id, integration_id, provider, corp_id, external_user_id, external_key, name, is_active)
      VALUES ($1, $2, 'dingtalk', $3, 'operator', $4, 'operator', true)`, [account, integration, corp, `operator-${account}`])
    await fx.db.query(`INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status) VALUES ($1, $2, 'linked')`, [account, fx.users[person]])
    await card(delivery, instance, 'first', fx.users[person], integration)
    return { delivery, report: {
      outTrackId: delivery, userId: 'operator', userIdType: 1, corpId: corp, content: JSON.stringify({ cardPrivateData: { actionIds: ['approve'], params: {} } }),
    } }
  }
  /** The person clicks it, and the server is handed the report. */
  async function click(org: 'a' | 'b' | 'c', instance: string, person: ActorKey) {
    const { report } = await clicked(org, instance, person)
    const query = (sql: string, params?: unknown[]) => modules.pool.query(sql, params)
    return async (): Promise<string> => (await modules.callback(
      { query, transaction: work => modules.pool.transaction(work), approvals: modules.approvals } as Parameters<typeof modules.callback>[0], report,
    )).outcome
  }

  describe('without a session', () => {
    it('decides on a card for the organization of the integration it came through', async () => {
      for (const org of ['a', null] as const) {
        const id = await make({ org })
        const press = await click('b', id, 'bMember')
        const before = await stateOf(id)
        const [outcome, notices] = await listen(press)
        expect.soft(outcome).toBe('wrapper_not_found')
        expect.soft(notices).toEqual([])
        expect.soft(await stateOf(id)).toEqual(before)
        expect.soft(await compatible(press)).toBe('executed')
      }
      const own = await make({ org: 'b' })
      expect(await (await click('b', own, 'bMember'))()).toBe('executed')
    })

    it('decides on a card reported over the stream the server opened, for the organization of the integration', async () => {
      // One connection, and on it clicks on cards only.
      expect([stream.open, [...stream.listeners.keys()]]).toEqual([1, [CARD_CLICKS]])
      const { Logger } = await import('../../src/core/logger')
      const info = vi.spyOn(Logger.prototype, 'info')
      /** The stream takes no answer but the receipt, so the outcome is read where the worker notes it. */
      const press = async (instance: string): Promise<string> => {
        const { delivery, report } = await clicked('b', instance, 'bMember')
        stream.listeners.get(CARD_CLICKS)!({ type: 'CALLBACK', headers: { messageId: delivery, topic: CARD_CLICKS }, data: JSON.stringify(report) })
        expect(stream.acknowledged).toContain(delivery)
        return vi.waitFor(() => {
          const outcome = info.mock.calls.map(([text]) => /callback handled \((\S+) delivery=(\S+)\)/.exec(text)).find(noted => noted?.[2] === delivery)
          expect(outcome).toBeTruthy()
          return outcome![1]!
        }, { timeout: 10_000, interval: 50 })
      }
      const nodeOf = async (id: string) => (await fx.db.query('SELECT current_node_key FROM approval_instances WHERE id = $1', [id])).rows[0].current_node_key
      try {
        for (const org of ['a', null] as const) {
          const id = await make({ org })
          expect.soft([await press(id), await nodeOf(id)], String(org)).toEqual(['wrapper_not_found', 'first'])
          expect.soft([await compatible(() => press(id)), await nodeOf(id)], `${org}, compatibility`).toEqual(['executed', 'second'])
        }
        const own = await make({ org: 'b' })
        expect([await press(own), await nodeOf(own)]).toEqual(['executed', 'second'])
      } finally {
        info.mockRestore()
      }
    })

    it('does not decide for somebody who left the organization of the integration', async () => {
      const id = await make({ holder: 'moved' })
      const press = await click('a', id, 'moved')
      await fx.moveMover()
      const before = await stateOf(id)
      const [outcome, notices] = await listen(press)
      expect.soft(outcome).toBe('operator_unresolved')
      expect.soft(notices).toEqual([])
      expect.soft(await stateOf(id)).toEqual(before)
      expect.soft(await compatible(press)).toBe('executed')
    })

    it('starts and decides a cancellation for the organization of the request', async () => {
      const { bMember, bAdmin } = fx.users
      /** A finished document of `b`, and a request of `org` that names it. */
      const document = async (org: 'a' | 'b' | null): Promise<string> => {
        const made = await send('bMember', ['POST', '/api/approvals', { templateId: fx.objects.b.ids.approvalTemplate, formData: { reason: 'x' } }])
        const decided = await send('bAdmin', act(() => ({ action: 'approve' }))(made.data.id))
        expect(decided.status, decided.text).toBe(200)
        if (org) {
          await fx.db.query(`INSERT INTO attendance_requests (id, org_id, user_id, work_date, request_type, status, approval_instance_id, approval_workflow_key)
            SELECT $1, $2, $3, CURRENT_DATE, 'leave', 'approved', id, workflow_key FROM approval_instances WHERE id = $4`, [randomUUID(), fx.orgs[org], bMember, made.data.id])
        }
        return made.data.id
      }
      const { rounds } = modules
      const launch = (id: string) => rounds.launch(id, { userId: bMember } as Parameters<typeof rounds.launch>[1])
      const decide = (id: string, action: 'approve' | 'reject') =>
        rounds.decide(id, { userId: bAdmin } as Parameters<typeof rounds.decide>[1], { action, comment: 'x' } as Parameters<typeof rounds.decide>[2])
      const unknown = await launch(UNKNOWN)
      const [foreign, unnamed, own] = [await document('a'), await document(null), await document('b')]
      expect.soft(await launch(foreign)).toEqual(unknown)
      expect.soft(await launch(unnamed)).toEqual(unknown)
      expect.soft((await compatible(() => launch(foreign))).ok).toBe(true)
      // The round is of the organization of its document, so the request of another one does not reach it either.
      expect.soft(await decide(foreign, 'reject')).toMatchObject({ ok: false, status: 404, code: 'APPROVAL_NOT_FOUND' })

      expect(await launch(own)).toMatchObject({ ok: true })
      expect(await decide(own, 'reject')).toMatchObject({ ok: true, round: { outcome: 'rejected' } })
      // The last decision reads the document again: the one of the round's organization.
      expect(await launch(own)).toMatchObject({ ok: true })
      await fx.db.query('UPDATE approval_instances SET org_id = $2 WHERE id = $1', [own, fx.orgs.a])
      expect.soft(await decide(own, 'approve')).toMatchObject({ ok: false, status: 409, code: 'CANCEL_ROUND_INVARIANT_VIOLATION' })
    })
  })

  it('takes no lock of another organization for a cancellation of its request', async () => {
    const [round, document] = [await make({ workflow: 'approval.cancel-round' }), await make({ workflow: 'attendance.request', plain: true })]
    await fx.db.query(`INSERT INTO attendance_requests (id, org_id, user_id, work_date, request_type, status, approval_instance_id, approval_workflow_key)
      VALUES ($1, $2, $3, CURRENT_DATE, 'leave', 'approved', $4, 'attendance.request')`, [randomUUID(), fx.orgs.a, fx.users.aMember, document])
    await fx.db.query(`INSERT INTO approval_rounds (id, document_id, kind, engine_instance_id, requested_by, policy_snapshot_at_create)
      VALUES ($1, $2, 'cancel', $3, 'somebody', '{}')`, [randomUUID(), document, round])
    const identity = await import('../../src/attendance/w4c0-identity')
    const key = identity.buildAttendanceCalculationRolloutAdvisoryKey(identity.parseCanonicalAttendanceRolloutOrgKeyV1(fx.orgs.a))
    // The routes refuse a foreign round before the service is asked.
    const approve = (org: 'a' | 'b') => modules.approvals.dispatchAction(round, { action: 'approve' },
      { userId: fx.users[`${org}Member`], roles: [], authenticatedTenantId: fx.orgs[org] }).then(() => 'approved', (error: { code?: string }) => error.code)
    const [foreign, waited] = await holding('SELECT pg_advisory_xact_lock($1::bigint)', [key.toString()], async (client) => {
      const refused = await approve('b')
      const asked = approve('a')
      const seen = await waiting('pg_advisory_xact_lock_shared').then(() => true, () => false)
      await client.query('COMMIT')
      await asked
      return [refused, seen] as const
    })
    expect.soft(foreign).toBe('APPROVAL_NOT_FOUND')
    // A member of its organization waits for that lock.
    expect.soft(waited).toBe(true)
  })

  it('tells nothing of a card whose approval left the organization while the decision was refused for another reason', async () => {
    const { executeApprovalActionFromCardDelivery } = await import('../../src/services/ApprovalCardDeliveryAction')
    const refusedOnce = async (to: 'a' | 'b') => {
      const id = await make({ org: 'b' })
      const dispatchAction = async (): Promise<never> => {
        await fx.db.query('UPDATE approval_instances SET org_id = $2 WHERE id = $1', [id, fx.orgs[to]])
        throw Object.assign(new Error('changed'), { statusCode: 409, code: 'APPROVAL_VERSION_CONFLICT' })
      }
      return executeApprovalActionFromCardDelivery({ query: (sql, params) => fx.db.query(sql, params), approvals: { dispatchAction } }, {
        deliveryId: `card-${id}`, token: link(`card-${id}`), decision: 'approve',
        actor: { userId: fx.users.bMember, userName: 'somebody', authenticatedTenantId: fx.orgs.b },
      })
    }
    expect.soft(await refusedOnce('a')).toEqual({ status: 'not_found' })
    expect.soft(await refusedOnce('b')).toMatchObject({ status: 'engine_rejected', code: 'APPROVAL_VERSION_CONFLICT', summary: { approval: { title: 'Approval action' } } })
    expect.soft(await compatible(() => refusedOnce('a'))).toMatchObject({ status: 'engine_rejected', summary: { approval: { title: 'Approval action' } } })
  })

  /** Last: the third organization is suspended and resumed. */
  describe('while the organization is suspended', () => {
    const approve = ENTRIES[0]!.ask

    /** One entry for each function that locks. */
    const LOCKING = ['approve', 'approve without a template', 'the older approve without a template', 'the older reject without a template', 'jump', 'remind', 'approve on a card', 'reject on a card']
    it.each(ENTRIES.filter(({ name }) => LOCKING.includes(name)))('$name: is refused when it waited while the organization was suspended', async ({ ask, kind }) => {
      const id = await make({ ...kind, org: 'c', holder: 'suspended' })
      const before = await stateOf(id)
      const unknown = answer(await asC(ask(UNKNOWN)), UNKNOWN)
      const [reply, notices] = await listen(() => holding('SELECT 1 FROM approval_instances WHERE id = $1 FOR UPDATE', [id], async (client) => {
        const asked = asC(ask(id))
        await waiting('approval_instances')
        await turnC('suspend')
        await client.query('COMMIT')
        return asked
      }))
      await turnC('resume')
      expect.soft(answer(reply, id)).toEqual(unknown)
      expect.soft(notices.filter(notice => notice.includes('approval'))).toEqual([])
      expect.soft(await stateOf(id)).toEqual(before)
    })

    it('waits for a suspension that has begun, and is refused after it', async () => {
      const id = await make({ org: 'c', holder: 'suspended' })
      const before = await stateOf(id)
      const [decision, waited] = await holding(`UPDATE orgs SET status = 'suspended' WHERE org_id = $1`, [fx.orgs.c], async (client) => {
        const asked = asC(approve(id))
        const seen = await waiting('orgs').then(() => true, () => false)
        await client.query('COMMIT')
        return [await asked, seen] as const
      })
      await turnC('resume')
      expect.soft([waited, decision.status, decision.code]).toEqual([true, 404, 'APPROVAL_NOT_FOUND'])
      expect.soft(await stateOf(id)).toEqual(before)
    })

    it('lets a decision that has begun finish before the organization is suspended', async () => {
      const id = await make({ org: 'c', holder: 'suspended' })
      const [decision, suspension, waited] = await holding('SELECT 1 FROM approval_assignments WHERE instance_id = $1 FOR UPDATE', [id], async (client) => {
        const asked = asC(approve(id))
        await waiting('approval_assignments')
        const suspended = fx.call('aAdmin', 'POST', `/api/admin/orgs/${fx.orgs.c}/suspend`)
        const seen = await waiting('orgs').then(() => true, () => false)
        await client.query('COMMIT')
        return [await asked, await suspended, seen] as const
      })
      await turnC('resume')
      expect.soft([decision.status, suspension.status, waited]).toEqual([200, 200, true])
      expect.soft((await fx.db.query('SELECT current_node_key FROM approval_instances WHERE id = $1', [id])).rows).toEqual([{ current_node_key: 'second' }])
    })

    it('leaves the timeouts of its approvals for later', async () => {
      const [running, resting]: [string[], string[]] = [[], []]
      for (const [effect, node] of [['transfer', 'first'], ['jump', 'second'], ['remind', 'first']] as const) {
        for (const [org, list] of [['a', running], ['c', resting]] as const) {
          const id = await make({ org, node, holder: org === 'a' ? 'aMember' : 'suspended' })
          await fx.db.query(`INSERT INTO approval_metrics (instance_id, tenant_id, started_at, current_node_deadline_at, current_node_timeout_effect)
            VALUES ($1, 'default', $2, $2, $3)`, [id, PAST, effect])
          list.push(id)
        }
      }
      const done = async (ids: string[]) => {
        const { rows: [{ due }] } = await fx.db.query('SELECT count(*)::int AS due FROM approval_metrics WHERE instance_id = ANY($1) AND current_node_deadline_at = $2', [ids, PAST])
        const { rows } = await fx.db.query('SELECT action FROM approval_records WHERE instance_id = ANY($1) ORDER BY action', [ids])
        return { due, records: rows.map(row => row.action) }
      }
      await turnC('suspend')
      const before = await Promise.all(resting.map(stateOf))
      await modules.runTimers()
      // Found before the suspension, done after it.
      expect.soft(await modules.approvals.applyNodeTimeoutEffect(resting[0]!, 'transfer', { actingOrgId: fx.orgs.c })).toBe('skipped_stale')
      expect.soft(await done(running)).toEqual({ due: 0, records: ['jump', 'transfer'] })
      expect.soft(await Promise.all(resting.map(stateOf))).toEqual(before)
      await turnC('resume')
      await modules.runTimers()
      expect.soft(await done(resting)).toEqual({ due: 0, records: ['jump', 'transfer'] })
    })

    it('leaves the seats of somebody who left', async () => {
      const candidate = await make({ seats: [['user', 'other-departed']] })
      // Check the first read too. The later principal check can independently refuse a foreign manager.
      const { pool } = await import('../../src/db/pg')
      const reads = vi.spyOn(pool!, 'query')
      try {
        const foreign = await modules.approvals.applyApprovalDepartureTransfer('other-departed',
          { resolvedManagerId: fx.users.bAdmin, orgId: fx.orgs.a })
        expect(foreign).toEqual({ transferred: [], noManagerResolved: [candidate], skipped: [] })
        const check = reads.mock.calls.findIndex(([sql]) => typeof sql === 'string' && sql.startsWith('SELECT id FROM users WHERE id = $1'))
        expect(check).toBeGreaterThanOrEqual(0)
        expect(await reads.mock.results[check]!.value).toMatchObject({ rows: [] })
      } finally {
        reads.mockRestore()
      }
      const seats: Kind = { seats: [['user', 'departed']] }
      const [own, resting] = [await make(seats), await make({ ...seats, org: 'c' })]
      await turnC('suspend')
      const before = await stateOf(resting)
      const beforeOwn = await stateOf(own)
      const manager = { resolvedManagerId: fx.users.aAdmin }
      for (const options of [undefined, manager, { ...manager, orgId: ' ' }, { ...manager, orgId: ` ${fx.orgs.a}` }]) {
        await expect(modules.approvals.applyApprovalDepartureTransfer('departed', options)).rejects.toMatchObject({ code: 'DEPARTURE_ORG_REQUIRED' })
      }
      expect(await stateOf(own)).toEqual(beforeOwn)
      const suspended = await modules.approvals.applyApprovalDepartureTransfer('departed', { ...manager, orgId: fx.orgs.c })
      expect(suspended).toEqual({ transferred: [], noManagerResolved: [], skipped: [{ id: resting, reason: 'error' }] })
      await turnC('resume')
      // The other organization is live again. It must not occur even in the list of skipped rows for this departure.
      const result = await modules.approvals.applyApprovalDepartureTransfer('departed', { ...manager, orgId: fx.orgs.a })
      expect.soft(result).toEqual({ transferred: [own], noManagerResolved: [], skipped: [] })
      expect.soft(await stateOf(resting)).toEqual(before)
    })

    it('does not decide on a card', async () => {
      const id = await make({ org: 'c', holder: 'suspended' })
      const press = await click('c', id, 'suspended')
      const before = await stateOf(id)
      await turnC('suspend')
      expect.soft(await press()).toBe('wrapper_not_found')
      await turnC('resume')
      expect.soft(await stateOf(id)).toEqual(before)
      expect.soft(await press()).toBe('executed')
    })
  })
})
