/**
 * MO-H10-P findings (after-sales): a person that the sender names as a recipient is not held to the organization the
 * message is for (ADR v5 A.3, rule P). The recipients of a role are; the ones named outright are passed to the
 * notification service as they are. These cases assert the rule and are red until the plugin applies it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type MultiOrgFixture } from '../helpers/multi-org-fixture'
import { inOrg, install } from '../org-isolation/object-cases/h10p-aftersales-setup'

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

describe.skipIf(!url)('MO-H10-P findings: after-sales recipients named by the sender', () => {
  let fx: MultiOrgFixture
  let plugin: any
  let send: any
  const told = (): string[] => send.mock.calls.flatMap(([n]: any[]) => n.recipients.map((r: any) => r.id))

  beforeAll(async () => {
    fx = await createMultiOrgFixture(url!)
    plugin = fx.pluginContext('plugin-after-sales')
    send = vi.spyOn(plugin.services.notification, 'send').mockResolvedValue({ id: 'sent', status: 'sent' })
    for (const side of ['a', 'b'] as const) await install(fx, side)
  }, 600_000)

  afterAll(async () => {
    send?.mockRestore()
    await fx?.close()
  }, 120_000)

  beforeEach(() => send.mockClear())

  /** `b` names its own member (told) and then a member of `a` (not to be told). */
  async function onlyOwn(ask: (person: string) => Promise<unknown>): Promise<void> {
    await ask(fx.users.bMember)
    await vi.waitFor(() => expect(told()).toContain(fx.users.bMember), { timeout: 20_000, interval: 100 })
    await settle()
    send.mockClear()
    await ask(fx.users.aMember).catch(() => undefined)
    await settle()
    expect(told(), 'a person of a was told by b').not.toContain(fx.users.aMember)
  }
  const ticket = { id: 'ticket', ticketNo: 'TK', title: 'of b', priority: 'normal' }
  const emit = (event: string, payload: object): Promise<void> => inOrg(fx, 'b', async () => { plugin.api.events.emit(event, payload) })

  it('POST /api/after-sales/events/followup-due: the follow-up owner', async () => {
    await onlyOwn(person => fx.call('bMember', 'POST', '/api/after-sales/events/followup-due',
      { body: { ticket, followUp: { id: 'follow-up', owner: person } } }))
  }, 120_000)

  it('subscription followup.due: the follow-up owner', async () => {
    await onlyOwn(person => emit('followup.due', { ticketNo: 'TK', title: 'of b', followUpOwner: person }))
  }, 120_000)

  it('subscription ticket.assigned: the assignee', async () => {
    await onlyOwn(person => emit('ticket.assigned', { ticketNo: 'TK', title: 'of b', assignedTo: person, ticket }))
  }, 120_000)

  it('subscription ticket.overdue: the assignee', async () => {
    await onlyOwn(person => emit('ticket.overdue', { ticketNo: 'TK', title: 'of b', ticket: { ...ticket, assignedTo: person } }))
  }, 120_000)

  it('plugin-api after-sales.sendNotificationTopic: recipients of the caller\'s choosing', async () => {
    await onlyOwn(person => inOrg(fx, 'b', () => plugin.communication.call('after-sales', 'sendNotificationTopic', {
      topic: 'after-sales.followup.due', payload: { title: 'of b', followUpOwner: person }, roleRecipients: {},
    })))
  }, 120_000)
})
