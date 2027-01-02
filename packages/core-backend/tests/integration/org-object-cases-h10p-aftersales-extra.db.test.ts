/**
 * MO-H10-P (MX-42): the after-sales event routes, the methods other plugins call and the workflow subscriptions, each
 * tried with real tickets and refund approvals of the other organization.
 *
 * What these rows do is send an event on, notify people and write records or approvals. So each is judged by whom the
 * notification service is asked to tell, what the events say they are about, and what is stored for `a`; and each has a
 * control in which `a` does the same and gets it done.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture } from '../helpers/multi-org-fixture'
import {
  inOrg, install, projectOf, seedRefundApproval, seedTicket, type Side,
} from '../org-isolation/object-cases/h10p-aftersales-setup'
import { rowOf } from '../org-isolation/object-cases/runner'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return {
    ...actual,
    isMultiOrgStrict: (env: NodeJS.ProcessEnv = process.env, options: { buildCompleteOverride?: boolean } = {}): boolean =>
      actual.isMultiOrgStrict(env, { buildCompleteOverride: options.buildCompleteOverride ?? true }),
  }
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

type EventName = 'approval.pending' | 'followup.due' | 'service.recorded' | 'ticket.assigned' | 'ticket.created' | 'ticket.overdue'
  | 'ticket.refundRequested'
const EVENTS: readonly EventName[] = [
  'approval.pending', 'followup.due', 'service.recorded', 'ticket.assigned', 'ticket.created', 'ticket.overdue', 'ticket.refundRequested',
]
/** Hours until an urgent ticket is due: each installation has its own, which shows whose was read. */
const URGENT_HOURS: Record<Side, number> = { a: 3, b: 9 }
const NOBODY = 'rec_00000000-0000-4000-8000-000000000000'
const UUID = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/g
const subscription = (event: EventName): string =>
  `subscription plugins/plugin-after-sales/lib/workflow-adapter.cjs registerAfterSalesWorkflowHandlers events.on(${event})`
const method = (name: string): string => `plugin-api after-sales.${name}`

/** How a call ended, apart from the ids in it. */
async function outcome(run: () => Promise<unknown>): Promise<unknown[]> {
  try {
    return ['answered', JSON.stringify(await run())?.replace(UUID, '<id>')]
  } catch (error: any) {
    return ['refused', error?.name, error?.code, String(error?.message).replace(UUID, '<id>')]
  }
}
/** Long enough for the handlers of an event, which nobody waits for, to have done what they were going to do. */
const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 2_000))

describe.skipIf(!url)('MO-H10-P object cases: after-sales events, plugin calls and subscriptions', () => {
  let fx: MultiOrgFixture
  let plugin: any
  let send: any
  const heard: Array<{ event: EventName; payload: any }> = []
  const listeners: string[] = []

  beforeAll(async () => {
    fx = await createMultiOrgFixture(url!)
    plugin = fx.pluginContext('plugin-after-sales')
    send = vi.spyOn(plugin.services.notification, 'send').mockResolvedValue({ id: 'sent', status: 'sent' })
    for (const event of EVENTS) {
      listeners.push(plugin.api.events.on(event, (payload: unknown) => { heard.push({ event, payload }) }) as unknown as string)
    }
    for (const side of ['a', 'b'] as const) await install(fx, side, { urgentSlaHours: URGENT_HOURS[side] })
    // The roles that notifications go to are the deployment's; each organization has its own holders.
    await fx.db.query(`INSERT INTO roles (id, name) VALUES ('supervisor', 'Supervisor'), ('finance', 'Finance') ON CONFLICT DO NOTHING`)
    for (const [actor, role] of [['aMember', 'supervisor'], ['aAdmin', 'finance'], ['bMember', 'supervisor'], ['bAdmin', 'finance']] as const) {
      await fx.db.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [fx.users[actor], role])
    }
  }, 600_000)

  afterAll(async () => {
    for (const listener of listeners) plugin.api.events.off(listener)
    send?.mockRestore()
    await fx?.close()
  }, 120_000)

  beforeEach(() => reset())

  function reset(): void {
    send.mockClear()
    heard.length = 0
  }
  const member = (side: Side): ActorKey => (side === 'a' ? 'aMember' : 'bMember')
  const admin = (side: Side): ActorKey => (side === 'a' ? 'aAdmin' : 'bAdmin')
  const address = (actor: ActorKey): string[] => [fx.users[actor], `${fx.users[actor]}@s2a.test`]
  const everyoneOf = (side: Side): string[] => [...address(member(side)), ...address(admin(side))]
  /** Everyone the notification service was asked to tell. */
  const told = (): string[] => [...new Set<string>(send.mock.calls.flatMap(([n]: any[]) => n.recipients.map((r: any) => r.id)))].sort()
  const expected = (side: Side, event: EventName): string[] => {
    if (event === 'followup.due') return [fx.users[member(side)]]
    if (event === 'ticket.refundRequested' || event === 'approval.pending') return everyoneOf(side).sort()
    return address(member(side)).sort()
  }
  async function expectTold(side: Side, event: EventName): Promise<void> {
    await vi.waitFor(() => expect(told()).toEqual(expected(side, event)), { timeout: 20_000, interval: 100 })
    await settle()
    expect(told(), `whom ${event} of ${side} told`).toEqual(expected(side, event))
  }
  const expectNobodyOutside = (side: Side): void => {
    expect.soft(told().filter(id => !everyoneOf(side).includes(id)), `somebody outside ${side} was told`).toEqual([])
    expect.soft(
      heard.filter(({ payload }) => payload?.tenantId !== undefined && payload.tenantId !== fx.orgs[side]).map(({ event, payload }) => [event, payload.tenantId]),
      `an event of another organization than ${side}`,
    ).toEqual([])
  }

  const records = async (side: Side): Promise<any[]> => (await fx.db.query(`SELECT r.id, r.version, r.data FROM meta_records r
    JOIN plugin_multitable_object_registry o ON o.sheet_id = r.sheet_id WHERE o.project_id = $1 ORDER BY r.id`, [projectOf(fx, side)])).rows
  const record = async (side: Side, id: string): Promise<any> => (await records(side)).find(row => row.id === id)
  const approvals = async (side: Side): Promise<any[]> => (await fx.db.query(`SELECT id, status, version, subject_snapshot->>'ticketId' AS ticket
    FROM approval_instances WHERE workflow_key = 'after-sales-refund' AND subject_snapshot->>'projectId' = $1 ORDER BY id`, [projectOf(fx, side)])).rows
  const stateOf = async (side: Side): Promise<unknown> => ({ records: await records(side), approvals: await approvals(side) })
  const label = (side: Side, what: string): string => `${fx.objects[side].marker}-${what}-${randomUUID().slice(0, 8)}`
  const ticketOf = (side: Side, what: string): Promise<string> => seedTicket(fx, side, label(side, what))
  /** A ticket with a refund asked for and its approval pending. */
  async function refunded(side: Side, what: string): Promise<{ ticket: string; approval: string; name: string }> {
    const name = label(side, what)
    const ticket = await seedTicket(fx, side, name, { refundAmount: 5, refundStatus: 'pending' })
    return { ticket, approval: await seedRefundApproval(fx, side, ticket, name, fx.users[member(side)]), name }
  }
  const call = (side: Side, name: string, args: object): Promise<any> =>
    inOrg(fx, side, () => plugin.communication.call('after-sales', name, args))

  // ── The event routes and the methods that emit the same events ───────────────────────────────────────

  type Sent = 'followup.due' | 'ticket.created' | 'ticket.overdue' | 'ticket.refundRequested'
  /** What is sent about a ticket; the people it names are the sender's own. */
  const about = (event: Sent, side: Side, ticket: string): any => {
    const name = `about-${side}`
    const fields = { id: ticket, ticketNo: name, title: name, priority: 'urgent' }
    if (event === 'ticket.refundRequested') return { ticket: { ...fields, refundAmount: 3 } }
    if (event === 'followup.due') return { ticket: fields, followUp: { id: `${name}-follow-up`, owner: fx.users[member(side)] } }
    return { ticket: { ...fields, assignedTo: fx.users[member(side)] } }
  }
  const slaHours = (since: number): number[] => heard.filter(one => one.event === 'ticket.assigned')
    .map(one => Math.round((Date.parse(one.payload.slaDueAt) - since) / 3_600_000))

  /**
   * `b` sends with a ticket id of `a` and then with its own: both times it is `b`'s event. Then `a` does the same.
   * A refund asked with `a`'s ticket id is not required to reach anybody, only nobody outside `b`.
   */
  async function sendsAsItself(event: Sent, ask: (side: Side, body: any) => Promise<void>): Promise<void> {
    const theirs = await refunded('a', event)
    const before = await stateOf('a')
    await ask('b', about(event, 'b', theirs.ticket))
    await settle()
    expectNobodyOutside('b')
    expect(await stateOf('a'), `${event}: a ticket id of a, sent by b, changed a`).toEqual(before)

    const own = { b: await ticketOf('b', event), a: await ticketOf('a', event) }
    const untouched = await stateOf('a')
    for (const side of ['b', 'a'] as const) {
      reset()
      const since = Date.now()
      await ask(side, about(event, side, own[side]))
      await expectTold(side, event)
      expect(heard.length).toBeGreaterThan(0)
      expectNobodyOutside(side)
      if (event === 'ticket.created') expect(slaHours(since), 'whose installation was read').toEqual([URGENT_HOURS[side]])
      if (side === 'b') expect(await stateOf('a')).toEqual(untouched)
    }
  }

  const ROUTES: ReadonlyArray<readonly [key: string, event: Sent]> = [
    ['POST /api/after-sales/events/ticket-created', 'ticket.created'],
    ['POST /api/after-sales/events/ticket-refund-requested', 'ticket.refundRequested'],
    ['POST /api/after-sales/events/ticket-overdue', 'ticket.overdue'],
    ['POST /api/after-sales/events/followup-due', 'followup.due'],
  ]
  for (const [key, event] of ROUTES) {
    it(rowOf(key).caseId, async () => {
      const path = rowOf(key).path!
      const { a } = fx.orgs
      const post = async (side: Side, body: any, named = false): Promise<void> => {
        const reply = await fx.call(member(side), 'POST', named ? `${path}?tenantId=${a}&orgId=${a}` : path, named ? {
          headers: { 'x-tenant-id': a, 'x-org-id': a },
          body: { ...body, tenantId: a, orgId: a, projectId: projectOf(fx, 'a'), ticket: { ...body.ticket, tenantId: a } },
        } : { body })
        expect.soft(reply.status, reply.text).toBe(202)
        expect.soft(reply.data?.data?.projectId, reply.text).toBe(projectOf(fx, side))
      }
      await sendsAsItself(event, (side, body) => post(side, body))

      // The same request of `b`'s, with `a` named wherever a client can name one.
      const theirs = await ticketOf('a', event)
      const before = await stateOf('a')
      reset()
      await post('b', about(event, 'b', theirs), true)
      await settle()
      expectNobodyOutside('b')
      expect(await stateOf('a')).toEqual(before)
    }, 180_000)
  }

  const EMITTERS: ReadonlyArray<readonly [name: string, event: Sent]> = [
    ['emitTicketCreated', 'ticket.created'],
    ['emitTicketRefundRequested', 'ticket.refundRequested'],
    ['emitTicketOverdue', 'ticket.overdue'],
    ['emitFollowUpDue', 'followup.due'],
  ]
  for (const [name, event] of EMITTERS) {
    it(rowOf(method(name)).caseId, async () => {
      await sendsAsItself(event, async (side, body) => {
        const result = await call(side, name, body)
        expect.soft([result.payload.tenantId, result.payload.projectId]).toEqual([fx.orgs[side], projectOf(fx, side)])
      })

      const theirs = await ticketOf('a', event)
      const before = await stateOf('a')
      reset()
      const body = about(event, 'b', theirs)
      for (const named of [{ tenantId: fx.orgs.a }, { projectId: projectOf(fx, 'a') }, { ticket: { ...body.ticket, tenantId: fx.orgs.a } }]) {
        await expect.soft(call('b', name, { ...body, ...named })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
      }
      await settle()
      expect([told(), heard.length]).toEqual([[], 0])
      expect(await stateOf('a')).toEqual(before)
    }, 180_000)
  }

  // ── The methods on tickets ───────────────────────────────────────────────────────────────────────────

  it(rowOf(method('createTicket')).caseId, async () => {
    const before = await records('a')
    const made = await call('b', 'createTicket', { ticket: { ticketNo: label('b', 'made'), title: 'made by b' } })
    expect.soft(made.projectId).toBe(projectOf(fx, 'b'))
    expect.soft((await records('b')).map(row => row.id)).toContain(made.ticket.id)
    expect(await records('a'), 'a ticket of b landed in a').toEqual(before)
    for (const named of [{ tenantId: fx.orgs.a }, { projectId: projectOf(fx, 'a') }]) {
      await expect.soft(call('b', 'createTicket', { ...named, ticket: { ticketNo: 'named', title: 'named' } }))
        .rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    }
    expect(await records('a')).toEqual(before)
    const own = await call('a', 'createTicket', { ticket: { ticketNo: label('a', 'made'), title: 'made by a' } })
    expect(await record('a', own.ticket.id)).toBeDefined()
  }, 120_000)

  /** `b` with `a`'s ticket is answered as with a ticket nobody has, and nothing of `a`'s moves. */
  async function refusedAsUnknown(name: string, ticket: string, args: (ticketId: string) => object): Promise<void> {
    const before = await stateOf('a')
    const foreign = await outcome(() => call('b', name, args(ticket)))
    const unknown = await outcome(() => call('b', name, args(NOBODY)))
    expect.soft(foreign[0], JSON.stringify(foreign)).toBe('refused')
    expect.soft(foreign).toEqual(unknown)
    expect(await stateOf('a'), `${name}: b changed a`).toEqual(before)
    await expect.soft(call('b', name, { ...args(ticket), tenantId: fx.orgs.a })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(await stateOf('a')).toEqual(before)
  }

  it(rowOf(method('updateTicket')).caseId, async () => {
    const theirs = await ticketOf('a', 'update')
    const args = (ticketId: string) => ({ ticketId, title: 'changed' })
    await refusedAsUnknown('updateTicket', theirs, args)
    for (const side of ['b', 'a'] as const) {
      const own = side === 'a' ? theirs : await ticketOf('b', 'update')
      const before = await record(side, own)
      const updated = await call(side, 'updateTicket', args(own))
      expect([updated.projectId, updated.ticket.data.title]).toEqual([projectOf(fx, side), 'changed'])
      expect(await record(side, own)).not.toEqual(before)
    }
  }, 120_000)

  it(rowOf(method('requestTicketRefund')).caseId, async () => {
    const theirs = await ticketOf('a', 'request')
    const args = (ticketId: string) => ({ ticketId, refundAmount: 7 })
    await refusedAsUnknown('requestTicketRefund', theirs, args)
    expect((await approvals('b')).filter(row => row.ticket === theirs)).toEqual([])
    const requested = await call('a', 'requestTicketRefund', args(theirs))
    expect([requested.projectId, requested.ticket.data.refundStatus]).toEqual([projectOf(fx, 'a'), 'pending'])
    await expectTold('a', 'ticket.refundRequested')
    expect((await approvals('a')).filter(row => row.ticket === theirs)).toHaveLength(1)
  }, 120_000)

  it(rowOf(method('deleteTicket')).caseId, async () => {
    const theirs = await ticketOf('a', 'delete')
    // The host removes a record's links before it looks whether the record is on the sheet: a refusal has to undo that.
    const link = `lnk_${randomUUID()}`
    await fx.db.query('INSERT INTO meta_links (id, field_id, record_id, foreign_record_id) VALUES ($1, $2, $3, $4)',
      [link, fx.objects.a.ids.field, theirs, 'kept'])
    const linked = async (): Promise<number> => (await fx.db.query('SELECT 1 FROM meta_links WHERE id = $1', [link])).rows.length
    await refusedAsUnknown('deleteTicket', theirs, ticketId => ({ ticketId }))
    expect([await record('a', theirs) !== undefined, await linked()]).toEqual([true, 1])
    for (const side of ['b', 'a'] as const) {
      const own = side === 'a' ? theirs : await ticketOf('b', 'delete')
      expect(await call(side, 'deleteTicket', { ticketId: own })).toMatchObject({ projectId: projectOf(fx, side), deleted: true })
      expect(await record(side, own)).toBeUndefined()
    }
  }, 120_000)

  it(rowOf(method('listTickets')).caseId, async () => {
    const theirs = await ticketOf('a', 'list')
    const own = await ticketOf('b', 'list')
    for (const args of [{}, { tenantId: fx.orgs.b }, { search: fx.objects.a.marker }, { status: 'new' }]) {
      const listed = await call('b', 'listTickets', args)
      expect.soft(listed.projectId, JSON.stringify(args)).toBe(projectOf(fx, 'b'))
      expect.soft(listed.tickets.map((ticket: any) => ticket.id), JSON.stringify(args)).not.toContain(theirs)
      expect.soft(JSON.stringify(listed), JSON.stringify(args)).not.toContain(fx.objects.a.marker)
    }
    expect((await call('b', 'listTickets', {})).tickets.map((ticket: any) => ticket.id)).toContain(own)
    for (const named of [{ tenantId: fx.orgs.a }, { projectId: projectOf(fx, 'a') }]) {
      await expect.soft(call('b', 'listTickets', named)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    }
    const control = await call('a', 'listTickets', {})
    expect(control.tickets.map((ticket: any) => ticket.id)).toContain(theirs)
  }, 120_000)

  // ── The methods on refund approvals ──────────────────────────────────────────────────────────────────

  it(rowOf(method('getRefundApproval')).caseId, async () => {
    const theirs = await refunded('a', 'get')
    const key = `after-sales:${projectOf(fx, 'a')}:ticket:${theirs.ticket}:refund`
    const asked = [
      { projectId: projectOf(fx, 'b'), ticketId: theirs.ticket },
      { projectId: projectOf(fx, 'b'), businessKey: key },
      { projectId: projectOf(fx, 'a'), ticketId: theirs.ticket },
      { projectId: projectOf(fx, 'a'), businessKey: key },
    ]
    for (const args of asked) {
      const result = await outcome(() => call('b', 'getRefundApproval', args))
      expect.soft(JSON.stringify(result), JSON.stringify(args)).not.toContain(theirs.name)
      // Under its own project there is none; under `a`'s the call is not `b`'s to make.
      if (args.projectId === projectOf(fx, 'b')) expect.soft(result).toEqual(['answered', 'null'])
      else expect.soft(result[0]).toBe('refused')
    }
    expect(await call('a', 'getRefundApproval', asked[2]!)).toMatchObject({ id: theirs.approval, status: 'pending' })
  }, 120_000)

  it(rowOf(method('submitRefundApproval')).caseId, async () => {
    const theirs = await refunded('a', 'submit')
    const before = await stateOf('a')
    const command = (side: Side, ticketId: string) => ({
      projectId: projectOf(fx, side), ticketId, ticketNo: theirs.name, title: theirs.name, refundAmount: 5, requesterId: fx.users[member(side)],
    })
    // `a`'s project and ticket: the very request that finds `a`'s pending approval.
    const foreign = await outcome(() => call('b', 'submitRefundApproval', command('a', theirs.ticket)))
    expect.soft(foreign[0], JSON.stringify(foreign)).toBe('refused')
    // `a`'s ticket id under `b`'s own project: whatever `b` is answered, it is not `a`'s approval.
    const bare = await call('b', 'submitRefundApproval', command('b', theirs.ticket)).catch((error: Error) => error.message)
    expect.soft(JSON.stringify(bare)).not.toContain(theirs.approval)
    expect(await stateOf('a')).toEqual(before)
    const own = await ticketOf('b', 'submit')
    expect(await call('b', 'submitRefundApproval', command('b', own))).toMatchObject({ created: true })
    expect(await call('a', 'submitRefundApproval', command('a', theirs.ticket))).toMatchObject({ created: false, approvalId: theirs.approval })
  }, 120_000)

  it(rowOf(method('submitRefundApprovalDecision')).caseId, async () => {
    const theirs = await refunded('a', 'decide')
    const before = await stateOf('a')
    const key = `after-sales:${projectOf(fx, 'a')}:ticket:${theirs.ticket}:refund`
    const decision = { action: 'approve', actorId: fx.users.bAdmin }
    for (const [named, unknown] of [
      [{ ticketId: theirs.ticket }, { ticketId: NOBODY }],
      [{ businessKey: key }, { businessKey: 'nobody' }],
    ]) {
      const foreign = await outcome(() => call('b', 'submitRefundApprovalDecision', { ...named, ...decision }))
      expect.soft(foreign[0], JSON.stringify(foreign)).toBe('refused')
      expect.soft(foreign).toEqual(await outcome(() => call('b', 'submitRefundApprovalDecision', { ...unknown, ...decision })))
      expect(await stateOf('a'), `b decided a's approval by ${Object.keys(named!).join()}`).toEqual(before)
    }
    await expect.soft(call('b', 'submitRefundApprovalDecision', { ticketId: theirs.ticket, projectId: projectOf(fx, 'a'), ...decision }))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(await stateOf('a')).toEqual(before)

    const decided = await call('a', 'submitRefundApprovalDecision', { ticketId: theirs.ticket, action: 'approve', actorId: fx.users.aAdmin })
    expect(decided).toMatchObject({ approvalId: theirs.approval, decision: 'approved' })
    expect((await approvals('a')).find(row => row.id === theirs.approval)).toMatchObject({ status: 'approved' })
    expect(Object.values((await record('a', theirs.ticket)).data)).toContain('approved')
  }, 120_000)

  it(rowOf(method('handleRefundApprovalDecisionCallback')).caseId, async () => {
    const theirs = await refunded('a', 'callback')
    const input = (side: Side, ticketId: string) => ({
      approval: { id: theirs.approval, subject: { projectId: projectOf(fx, side), ticketId } },
      decision: 'approved', actorId: fx.users[admin(side)],
    })
    const before = await stateOf('a')
    const named = await outcome(() => call('b', 'handleRefundApprovalDecisionCallback', input('a', theirs.ticket)))
    expect.soft(named[0], JSON.stringify(named)).toBe('refused')
    const foreign = await outcome(() => call('b', 'handleRefundApprovalDecisionCallback', input('b', theirs.ticket)))
    expect.soft(foreign[0], JSON.stringify(foreign)).toBe('refused')
    expect.soft(foreign).toEqual(await outcome(() => call('b', 'handleRefundApprovalDecisionCallback', input('b', NOBODY))))
    expect(await stateOf('a'), 'b marked a ticket of a').toEqual(before)

    const done = await call('a', 'handleRefundApprovalDecisionCallback', input('a', theirs.ticket))
    expect([done.projectId, done.ticket.data.refundStatus]).toEqual([projectOf(fx, 'a'), 'approved'])
    expect(await stateOf('a')).not.toEqual(before)
  }, 120_000)

  // ── The workflow subscriptions ───────────────────────────────────────────────────────────────────────

  /** An event about a ticket that names no organization: the one it is for is the one it is heard in. */
  const unnamed = (event: EventName, side: Side, ticket: string): any => {
    const name = `heard-in-${side}`
    const base = { ticketNo: name, title: name }
    switch (event) {
      case 'service.recorded': return { ...base, serviceRecord: { id: `${name}-record`, ticketNo: name } }
      // A new ticket is only assigned where somebody is proposed for it: one of the hearing organization's own.
      case 'ticket.created': return { ticket: { ...base, id: ticket, priority: 'urgent', assigneeCandidates: [fx.users[member(side)]] } }
      case 'ticket.refundRequested': return { ticket: { ...base, id: ticket, refundAmount: 3, requestedBy: fx.users[member(side)] } }
      case 'approval.pending': return { ...base, ticket: { id: ticket }, approval: { ticketId: ticket } }
      default: return { ...base, ticket: { ...base, id: ticket } }
    }
  }
  const emit = (side: Side, event: EventName, payload: object): Promise<void> =>
    inOrg(fx, side, async () => { plugin.api.events.emit(event, payload) })

  for (const event of ['approval.pending', 'service.recorded', 'ticket.assigned', 'ticket.created', 'ticket.overdue', 'ticket.refundRequested'] as const) {
    it(rowOf(subscription(event)).caseId, async () => {
      // Heard in `b`, about a ticket of `a`: nobody of `a` is told and nothing of `a`'s is written.
      const theirs = await refunded('a', event)
      const before = await stateOf('a')
      await emit('b', event, unnamed(event, 'b', theirs.ticket))
      await settle()
      expectNobodyOutside('b')
      expect(await stateOf('a'), `${event} heard in b changed a`).toEqual(before)

      // Heard in `b` and naming `a`: nothing happens at all.
      reset()
      await emit('b', event, { ...unnamed(event, 'b', theirs.ticket), tenantId: fx.orgs.a, projectId: projectOf(fx, 'a') })
      await settle()
      expect(told(), `${event} naming a, heard in b`).toEqual([])
      expect(await stateOf('a')).toEqual(before)

      // Each organization's own event reaches its own people, from its own installation.
      for (const side of ['b', 'a'] as const) {
        const own = await ticketOf(side, event)
        reset()
        const since = Date.now()
        await emit(side, event, unnamed(event, side, own))
        await expectTold(side, event)
        expectNobodyOutside(side)
        if (event === 'ticket.created') {
          expect(heard.filter(one => one.event === 'ticket.assigned').map(one => [one.payload.tenantId, one.payload.projectId]))
            .toEqual([[fx.orgs[side], projectOf(fx, side)]])
          expect(slaHours(since), 'whose installation was read').toEqual([URGENT_HOURS[side]])
        }
        if (event === 'ticket.refundRequested') {
          expect((await approvals(side)).filter(row => row.ticket === own)).toHaveLength(1)
        }
        if (side === 'b') expect(await stateOf('a')).toEqual(before)
      }
    }, 180_000)
  }
})
