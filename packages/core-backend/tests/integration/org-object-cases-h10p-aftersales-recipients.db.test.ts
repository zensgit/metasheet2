/**
 * MO-H10-P (after-sales): whoever a sender names as a recipient is an active member of the organization the message is
 * for (ADR v5 A.3, rule P). A request that names anybody else is refused whole, in the same words for a person of the
 * other organization, one whose membership or account has ended here, and one who does not exist. An event has nobody to
 * refuse: the person is left out on sending, that is recorded, and everybody else is still told. Each entry also has the
 * same request naming an active member of its own, which gets through.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type MultiOrgFixture } from '../helpers/multi-org-fixture'
import { inOrg, install, projectOf } from '../org-isolation/object-cases/h10p-aftersales-setup'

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

const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 2_000))
const REFUSED = { ok: false, status: 422, code: 'PRINCIPAL_NOT_IN_ORG' }
const EVENTS = ['ticket.created', 'ticket.assigned', 'ticket.overdue', 'followup.due'] as const

interface Answer { ok: boolean; status?: number; code?: string; text: string }
type Fields = Record<string, unknown>
/** What an entry names: `x` is the person in question, `own` an active member of the asking organization. */
type Naming = (x: string, own: string) => Fields
interface Entry { key: string; ask: (named: Fields) => Promise<Answer>; named: Naming; elsewhere: Record<string, Naming> }

describe.skipIf(!url)('MO-H10-P object cases: after-sales recipients named by the sender', () => {
  let fx: MultiOrgFixture
  let plugin: any
  let send: any
  let warn: any
  const heard: string[] = []
  const listeners: string[] = []
  /** Active members of `b` who hold no role: they are told only when somebody names them. */
  let own = ''
  let second = ''
  let left = ''
  let disabled = ''

  const told = (): string[] => [...new Set<string>(send.mock.calls.flatMap(([n]: any[]) => n.recipients.map((r: any) => r.id)))]
  const leftOut = (): unknown[] => warn.mock.calls
    .filter(([message]: any[]) => String(message).includes('recipients left out'))
    .map(([, meta]: any[]) => meta.userIds)
  const reset = (): void => {
    send.mockClear()
    warn.mockClear()
    heard.length = 0
  }
  const outsidersOfB = (): Array<[who: string, id: string]> => [
    ['a person of a', fx.users.aMember], ['nobody', randomUUID()], ['a membership that ended', left], ['a disabled account', disabled],
  ]
  /** The tickets of both organizations. */
  const stored = async (): Promise<number> => (await fx.db.query(`SELECT count(*)::int AS n FROM meta_records r
    JOIN plugin_multitable_object_registry o ON o.sheet_id = r.sheet_id WHERE o.project_id = ANY($1::text[])`,
  [[projectOf(fx, 'a'), projectOf(fx, 'b')]])).rows[0].n

  beforeAll(async () => {
    fx = await createMultiOrgFixture(url!)
    plugin = fx.pluginContext('plugin-after-sales')
    send = vi.spyOn(plugin.services.notification, 'send').mockResolvedValue({ id: 'sent', status: 'sent' })
    const { Logger } = await import('../../src/core/logger')
    warn = vi.spyOn(Logger.prototype, 'warn')
    for (const event of EVENTS) {
      listeners.push(plugin.api.events.on(event, () => { heard.push(event) }) as unknown as string)
    }
    for (const side of ['a', 'b'] as const) await install(fx, side)

    const person = async (label: string, membership: boolean, account: boolean): Promise<string> => {
      const id = `h10p_${label}_${randomUUID().slice(0, 8)}`
      await fx.db.query(`INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status)
        VALUES ($1, $1, $2, $1, 'x', 'user', false, $3, 'activated')`, [id, `${id}@s2a.test`, account])
      await fx.db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, $3)', [id, fx.orgs.b, membership])
      return id
    }
    own = await person('own', true, true)
    second = await person('second', true, true)
    left = await person('left', false, true)
    disabled = await person('disabled', true, false)
    await fx.db.query(`INSERT INTO roles (id, name) VALUES ('supervisor', 'Supervisor') ON CONFLICT DO NOTHING`)
    for (const actor of ['aMember', 'bMember'] as const) {
      await fx.db.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'supervisor') ON CONFLICT DO NOTHING`, [fx.users[actor]])
    }
  }, 600_000)

  afterAll(async () => {
    for (const listener of listeners) plugin.api.events.off(listener)
    send?.mockRestore()
    warn?.mockRestore()
    await fx?.close()
  }, 120_000)

  // ── The entries that can answer the sender ───────────────────────────────────────────────────────────

  const ticket = (fields: Fields = {}): Fields => {
    const name = `h10p-${randomUUID().slice(0, 8)}`
    return { id: name, ticketNo: name, title: name, priority: 'normal', source: 'web', ...fields }
  }
  const post = (path: string, body: (named: Fields) => Fields) => async (named: Fields): Promise<Answer> => {
    const reply = await fx.call('bMember', 'POST', `/api/after-sales/${path}`, { body: body(named) })
    return { ok: reply.status < 300, status: reply.status, code: reply.code, text: reply.text }
  }
  const method = (name: string, args: (named: Fields) => Fields) => async (named: Fields): Promise<Answer> => {
    try {
      await inOrg(fx, 'b', () => plugin.communication.call('after-sales', name, args(named)))
      return { ok: true, text: '' }
    } catch (error: any) {
      return { ok: false, status: error?.statusCode, code: error?.code, text: `${error?.name}: ${error?.message}` }
    }
  }

  const withTicket = (named: Fields): Fields => ({ ticket: ticket(named) })
  const withFollowUp = ({ topLevel, ...followUp }: Fields): Fields =>
    ({ ticket: ticket(), followUp: { id: 'follow-up', ...followUp }, ...(topLevel as Fields | undefined) })

  /** Where a new ticket can name a person. Triage passes on a bare id, so a declared type does not excuse one. */
  const onNewTicket: Pick<Entry, 'named' | 'elsewhere'> = {
    named: x => ({ assignedTo: x }),
    elsewhere: {
      'the supervisor': (x, mine) => ({ assignedTo: mine, assignedSupervisor: x }),
      'a later candidate': (x, mine) => ({ assigneeCandidates: [mine, x] }),
      'a candidate\'s supervisor': (x, mine) => ({ technicianCandidates: [{ id: mine, supervisor: x }] }),
      'an assignee declared as an address': x => ({ assignedTo: { id: x, type: 'email' } }),
    },
  }
  const onOverdueTicket: Pick<Entry, 'named' | 'elsewhere'> = {
    named: x => ({ assignedTo: x }),
    elsewhere: {
      'the supervisor': (x, mine) => ({ assignedTo: mine, assignedSupervisor: x }),
      'a person given as the webhook': (x, mine) => ({ assignedTo: mine, overdueWebhook: x }),
    },
  }
  const onFollowUp: Pick<Entry, 'named' | 'elsewhere'> = {
    named: x => ({ owner: x }),
    elsewhere: {
      'the owner\'s name': x => ({ ownerName: x }),
      'the owner beside the follow-up': x => ({ topLevel: { followUpOwner: x } }),
    },
  }

  const ENTRIES: readonly Entry[] = [
    { key: 'POST /api/after-sales/tickets', ask: post('tickets', withTicket), ...onNewTicket },
    { key: 'POST /api/after-sales/events/ticket-created', ask: post('events/ticket-created', withTicket), ...onNewTicket },
    { key: 'POST /api/after-sales/events/ticket-overdue', ask: post('events/ticket-overdue', withTicket), ...onOverdueTicket },
    { key: 'POST /api/after-sales/events/followup-due', ask: post('events/followup-due', withFollowUp), ...onFollowUp },
    { key: 'plugin-api after-sales.createTicket', ask: method('createTicket', withTicket), ...onNewTicket },
    { key: 'plugin-api after-sales.emitTicketCreated', ask: method('emitTicketCreated', withTicket), ...onNewTicket },
    { key: 'plugin-api after-sales.emitTicketOverdue', ask: method('emitTicketOverdue', withTicket), ...onOverdueTicket },
    { key: 'plugin-api after-sales.emitFollowUpDue', ask: method('emitFollowUpDue', withFollowUp), ...onFollowUp },
    {
      key: 'plugin-api after-sales.sendNotificationTopic',
      ask: method('sendNotificationTopic', named => named),
      named: x => ({ topic: 'after-sales.followup.due', payload: { title: 'of b', followUpOwner: x }, roleRecipients: {} }),
      elsewhere: {
        'a role\'s recipients as the caller gives them': x => ({
          topic: 'after-sales.ticket.assigned', payload: { title: 'of b' }, roleRecipients: { supervisor: [{ id: x, type: 'user' }] },
        }),
      },
    },
  ]

  for (const entry of ENTRIES) {
    it(`${entry.key}: names only active members of the organization`, async () => {
      reset()
      const before = await stored()
      const refusals: string[] = []
      for (const [who, id] of outsidersOfB()) {
        const { text, ...verdict } = await entry.ask(entry.named(id, own))
        expect.soft(verdict, `${who}: ${text}`).toEqual(REFUSED)
        refusals.push(text)
      }
      for (const [where, named] of Object.entries(entry.elsewhere)) {
        const { text, ...verdict } = await entry.ask(named(fx.users.aMember, own))
        expect.soft(verdict, `a person of a as ${where}: ${text}`).toEqual(REFUSED)
      }
      await settle()
      expect.soft([...new Set(refusals)], 'the refusals tell people apart').toHaveLength(1)
      expect.soft(told(), 'somebody was told by a refused request').toEqual([])
      expect.soft(heard, 'a refused request sent an event').toEqual([])
      expect.soft(await stored(), 'a refused request wrote a ticket').toBe(before)

      for (const [where, named] of Object.entries(entry.elsewhere)) {
        const answer = await entry.ask(named(second, own))
        expect(answer.ok, `a member of b as ${where}: ${answer.status} ${answer.text}`).toBe(true)
      }
      await settle()
      reset()
      const accepted = await entry.ask(entry.named(own, own))
      expect(accepted.ok, `${accepted.status} ${accepted.text}`).toBe(true)
      await vi.waitFor(() => expect(told()).toContain(own), { timeout: 20_000, interval: 100 })
      await settle()
    }, 180_000)
  }

  it('leaves an address and a webhook address alone', async () => {
    reset()
    const answer = await ENTRIES[2]!.ask({
      assignedTo: { id: 'somebody@example.test', type: 'email' }, overdueWebhook: { id: 'https://example.invalid/hook', type: 'webhook' },
    })
    expect(answer.status, answer.text).toBe(202)
    await vi.waitFor(() => expect(told()).toEqual(expect.arrayContaining(['somebody@example.test', 'https://example.invalid/hook'])),
      { timeout: 20_000, interval: 100 })
    await settle()
  }, 60_000)

  // ── The events, which have nobody to answer ──────────────────────────────────────────────────────────

  /** `x` is the person in question; `bAdmin` is named beside them wherever the message names more than one. */
  const SUBSCRIPTIONS: ReadonlyArray<readonly [event: typeof EVENTS[number], beside: boolean, payload: (x: string) => Fields]> = [
    ['ticket.assigned', true, x => ({ ticketNo: 'TK', title: 'of b', assignedTo: x, assignedSupervisor: fx.users.bAdmin, ticket: ticket() })],
    ['ticket.overdue', true, x => ({
      ticketNo: 'TK', title: 'of b', ticket: ticket({ assignedTo: x, assignedSupervisor: fx.users.bAdmin }),
    })],
    ['ticket.created', true, x => ({ ticket: ticket({ assignedTo: x, assignedSupervisor: fx.users.bAdmin }) })],
    ['followup.due', false, x => ({ ticketNo: 'TK', title: 'of b', followUpOwner: x })],
  ]

  for (const [event, beside, payload] of SUBSCRIPTIONS) {
    it(`subscription ${event}: leaves out who is not an active member, records it and tells the rest`, async () => {
      const emit = (x: string): Promise<void> => inOrg(fx, 'b', async () => { plugin.api.events.emit(event, payload(x)) })
      for (const [who, id] of outsidersOfB()) {
        reset()
        await emit(id)
        if (beside) {
          await vi.waitFor(() => expect(told(), who).toContain(fx.users.bAdmin), { timeout: 20_000, interval: 100 })
        }
        await settle()
        expect.soft(told(), `${who} was told of ${event}`).not.toContain(id)
        expect.soft(leftOut(), `what was recorded of ${who}`).toContainEqual([id])
        if (beside) expect.soft(told(), 'the holder of the role').toContain(fx.users.bMember)
        else expect.soft(told(), who).toEqual([])
      }
      reset()
      await emit(own)
      await vi.waitFor(() => expect(told()).toContain(own), { timeout: 20_000, interval: 100 })
      await settle()
      expect(leftOut()).toEqual([])
    }, 180_000)
  }
})
