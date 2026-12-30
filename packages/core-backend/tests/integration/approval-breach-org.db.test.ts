/**
 * Overdue reminders and the organization of the approval: which channel carries the text, and what counts as sent.
 */
import { randomUUID } from 'node:crypto'
import { Client, Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApprovalBreachNotifier } from '../../src/services/ApprovalBreachNotifier'
import type { ApprovalMetricsService } from '../../src/services/ApprovalMetricsService'
import type { ApprovalSlaScheduler } from '../../src/services/ApprovalSlaScheduler'
import { createMigratedScratchDatabase, type MigratedScratchDatabase } from '../helpers/migrated-scratch-database'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const mode = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return { ...mode, isMultiOrgStrict: mode.isMultiOrgEnabled }
})
vi.mock('../../src/integrations/dingtalk/robot', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/integrations/dingtalk/robot')>(),
  normalizeDingTalkRobotWebhookUrl: (value: string) => value,
}))

// The transport of every channel. It answers for these robots only, so no request leaves the machine.
const ROBOTS = 'https://robot.test/'
const sent: Array<{ to: string; text: string }> = []
const failing = new Set<string>()
vi.stubGlobal('fetch', async (input: unknown, init?: { body?: unknown }) => {
  if (!String(input).startsWith(ROBOTS)) throw new Error('No request may leave this test')
  const to = String(input).slice(ROBOTS.length)
  sent.push({ to, text: String(init?.body) })
  return Response.json(failing.has(to) ? { errcode: 310000, errmsg: 'refused' } : { errcode: 0 })
})

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

describe.skipIf(!baseUrl)('overdue reminders of several organizations', () => {
  const B = 'breach-b', C = 'breach-c'
  const CHANNELS = {
    APPROVAL_BREACH_DINGTALK_WEBHOOK: `${ROBOTS}environment`,
    APPROVAL_BREACH_DINGTALK_DESTINATIONS: 'group-b, private-b,group-c,missing,group-b',
  }
  let scratch: MigratedScratchDatabase
  let db: Pool
  let metrics: ApprovalMetricsService
  let notifier: ApprovalBreachNotifier
  let scheduler: ApprovalSlaScheduler
  const warnings: string[] = []

  /** The statements that are sent while this runs, with their white space folded. */
  const statementsOf = async (work: () => Promise<unknown>) => {
    const statements: string[] = []
    const send = Client.prototype.query as (...args: unknown[]) => unknown
    const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...args: unknown[]) {
      if (typeof args[0] === 'string') statements.push(args[0].replace(/\s+/g, ' ').trim())
      return send.apply(this, args) as never
    })
    try {
      await work()
    } finally {
      spy.mockRestore()
    }
    return statements
  }
  /** An overdue approval; its id is in the link of its reminder. */
  const overdue = async (orgId: string | null, startedAt = '2026-01-01T00:00:00Z') => {
    const id = randomUUID()
    await db.query(`INSERT INTO approval_instances (id, org_id, status, title, current_node_key)
      VALUES ($1, $2, 'pending', $3, 'approve')`, [id, orgId, `overdue ${id}`])
    await db.query('INSERT INTO approval_metrics (instance_id, started_at, sla_hours) VALUES ($1, $2, 1)', [id, startedAt])
    return id
  }
  const tick = () => scheduler.tick(new Date('2026-06-01T00:00:00Z'))
  /** Who received the reminder of which approval, in no order. */
  const received = (approvals: Record<string, string>) => sent.map(({ to, text }) =>
    `${to} <- ${Object.keys(approvals).filter(name => text.includes(approvals[name]!)).join('+')}`).sort()
  const marked = async () => (await db.query<{ instance_id: string }>(
    'SELECT instance_id FROM approval_metrics WHERE breach_notified_at IS NOT NULL')).rows.map(row => row.instance_id).sort()

  /** As the server wires them. */
  const wire = async () => {
    const { createApprovalBreachChannelsFromEnv } = await import('../../src/services/breach-channels')
    const { ApprovalBreachNotifier } = await import('../../src/services/ApprovalBreachNotifier')
    const { ApprovalMetricsService } = await import('../../src/services/ApprovalMetricsService')
    const { ApprovalSlaScheduler } = await import('../../src/services/ApprovalSlaScheduler')
    const { Logger } = await import('../../src/core/logger')
    const logger = new Logger('test')
    vi.spyOn(logger, 'warn').mockImplementation((message: string) => { warnings.push(message) })
    metrics = new ApprovalMetricsService()
    notifier = new ApprovalBreachNotifier({ channels: createApprovalBreachChannelsFromEnv(CHANNELS), metrics, logger })
    scheduler = new ApprovalSlaScheduler({
      metrics, onBreach: async (ids) => { await notifier.notifyBreaches(ids) }, reachableOrganizations: () => notifier.organizationsWithChannel(),
    })
  }

  beforeAll(async () => {
    scratch = await createMigratedScratchDatabase(baseUrl!, 'breach')
    db = new Pool({ connectionString: scratch.url, max: 2 })
    process.env.DATABASE_URL = scratch.url
    vi.resetModules()
    for (const org of [B, C]) await db.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'backfill', 'test')`, [org])
    const destination = (id: string, owner: string, orgId: string | null, enabled = true) => db.query(
      `INSERT INTO dingtalk_group_destinations (id, name, webhook_url, created_by, owner_org_id, org_id, enabled)
       VALUES ($1, $1, $2, 'operator', $3, $4, $5)`, [id, ROBOTS + id, owner, orgId, enabled])
    await destination('group-b', B, B)
    // Neither a member's own group nor one an administrator has turned off carries a message of the server.
    await destination('private-b', B, null)
    await destination('group-c', C, C, false)
    // Set up, but nobody named it for these reminders.
    await destination('unnamed-c', C, C)
  }, 300_000)

  beforeEach(async () => {
    sent.length = 0
    warnings.length = 0
    failing.clear()
    vi.stubEnv('MULTI_ORG_ENABLED', 'true')
    vi.stubEnv('PUBLIC_APP_URL', 'https://app.test')
    await wire()
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    await db.query('DELETE FROM approval_instances')
    await db.query('DELETE FROM dingtalk_group_deliveries')
    await db.query(`UPDATE dingtalk_group_destinations SET enabled = id <> 'group-c'`)
  })
  afterAll(async () => {
    process.env.DATABASE_URL = baseUrl
    await (await import('../../src/db/pg')).pool?.end()
    await db?.end()
    await scratch?.drop()
  }, 120_000)

  it('sends a reminder only to a channel of the organization of its approval', async () => {
    const approvals = { a: await overdue('default'), b: await overdue(B), c: await overdue(C), none: await overdue(null) }
    await tick()
    expect(received(approvals)).toEqual(['environment <- a', 'group-b <- b'])
    expect(await marked()).toEqual([approvals.a, approvals.b].sort())
    const deliveries = (await db.query('SELECT destination_id, source_type, success, content FROM dingtalk_group_deliveries')).rows
    expect(deliveries).toEqual([{ destination_id: 'group-b', source_type: 'automation', success: true, content: expect.any(String) }])
    await tick()
    expect(sent).toHaveLength(2)
  })

  it('records a reminder without a channel as skipped, and sends it once there is one', async () => {
    // What is left of the first one is a member's own group, and that is no channel.
    await db.query(`UPDATE dingtalk_group_destinations SET enabled = false WHERE id = 'group-b'`)
    const approvals = { b: await overdue(B), c: await overdue(C), none: await overdue(null) }
    await metrics.checkSlaBreaches(new Date('2026-06-01T00:00:00Z'))
    expect(await notifier.notifyBreaches(Object.values(approvals)))
      .toMatchObject({ requested: 3, notified: 0, skipped: 3, sent: 0, failed: 0 })
    expect(warnings).toEqual([expect.stringContaining('no channel configured')])
    expect(await marked()).toEqual([])
    await db.query(`UPDATE dingtalk_group_destinations SET enabled = true WHERE id = 'group-c'`)
    await tick()
    expect(received(approvals)).toEqual(['group-c <- c'])
    expect(await marked()).toEqual([approvals.c])
  })

  it('marks a reminder as sent only when a channel took it', async () => {
    const approvals = { a: await overdue('default'), b: await overdue(B) }
    failing.add('group-b')
    await tick()
    expect(received(approvals)).toEqual(['environment <- a', 'group-b <- b'])
    expect(await marked()).toEqual([approvals.a])
    failing.clear()
    await tick()
    expect(received(approvals)).toEqual(['environment <- a', 'group-b <- b', 'group-b <- b'])
    expect(await marked()).toEqual([approvals.a, approvals.b].sort())
  })

  it('sends nothing for an organization that is not active', async () => {
    const approvals = { b: await overdue(B) }
    await db.query(`UPDATE orgs SET status = 'suspended' WHERE org_id = $1`, [B])
    try {
      await tick()
      // No channel is asked, whatever it checks itself.
      expect(await metrics.listBreachContextByIds([approvals.b])).toEqual([expect.not.objectContaining({ orgId: B })])
    } finally {
      await db.query(`UPDATE orgs SET status = 'active' WHERE org_id = $1`, [B])
    }
    expect(received(approvals)).toEqual([])
    expect(await marked()).toEqual([])
  })

  it('does not let reminders that wait for a channel hold up the others', async () => {
    for (const day of ['01', '02', '03']) await overdue(C, `2025-01-${day}T00:00:00Z`)
    const own = await overdue('default')
    await metrics.checkSlaBreaches(new Date('2026-06-01T00:00:00Z'))
    expect(await notifier.organizationsWithChannel()).toEqual(['default', B])
    expect(await metrics.listBreachesPendingNotification(2, await notifier.organizationsWithChannel())).toEqual([own])
  })

  it('tries the reminders of every organization with a channel, whatever waits without one or fails', async () => {
    // More organizations without a channel than a list is long, each with an older breach than anybody else.
    await db.query(`INSERT INTO orgs (org_id, origin, created_by) SELECT 'crowd-' || n, 'backfill', 'test' FROM generate_series(1, 201) n`)
    await db.query(`INSERT INTO approval_instances (id, org_id, status, title) SELECT 'crowd-' || n, 'crowd-' || n, 'pending', 'waiting' FROM generate_series(1, 201) n`)
    await db.query(`INSERT INTO approval_metrics (instance_id, started_at, sla_hours) SELECT 'crowd-' || n, '2020-01-01', 1 FROM generate_series(1, 201) n`)
    const approvals = { a1: await overdue('default', '2025-01-01T00:00:00Z'), a2: await overdue('default', '2025-01-02T00:00:00Z'), b: await overdue(B) }
    failing.add('environment').add('group-b')
    await tick()
    sent.length = 0
    // What is tried now was found before, so it comes from the list of pending ones alone.
    await tick()
    expect(received(approvals)).toEqual(['environment <- a1', 'environment <- a2', 'group-b <- b'])
    // One place for each of them at least: neither the failing ones of 'default' nor a short list leaves anybody out.
    expect((await metrics.listBreachesPendingNotification(1, ['default', B])).sort()).toEqual([approvals.a1, approvals.b].sort())
    // Once an organization has a channel, its oldest reminder is tried like the others.
    await db.query(`INSERT INTO dingtalk_group_destinations (id, name, webhook_url, created_by, owner_org_id, org_id, enabled)
      VALUES ('missing', 'missing', $1, 'operator', 'crowd-201', 'crowd-201', true)`, [`${ROBOTS}missing`])
    try {
      sent.length = 0
      failing.clear()
      await tick()
      expect(received({ ...approvals, crowd: 'crowd-201' })).toEqual(
        ['environment <- a1', 'environment <- a2', 'group-b <- b', 'missing <- crowd'])
    } finally {
      await db.query('DELETE FROM dingtalk_group_deliveries')
      await db.query(`DELETE FROM dingtalk_group_destinations WHERE id = 'missing'`)
    }
  })

  it('reads whose the destinations are once for a batch, for any number of organizations and destinations', async () => {
    await db.query(`UPDATE dingtalk_group_destinations SET enabled = false WHERE id = 'group-b'`)
    const approvals = [await overdue(B), await overdue(C), await overdue(null)]
    const statements = await statementsOf(() => notifier.notifyBreaches(approvals))
    expect(statements.filter(text => text.includes('dingtalk_group_destinations'))).toHaveLength(1)
    expect(sent).toEqual([])
  })

  it('sends a reminder of a step the same way', async () => {
    const approvals = { a: await overdue('default'), b: await overdue(B), c: await overdue(C) }
    expect(await notifier.notifyNodeReminder(approvals.a, ['somebody'])).toMatchObject({ requested: 1, notified: 1, skipped: 0 })
    expect(await notifier.notifyNodeReminder(approvals.b, ['somebody'])).toMatchObject({ requested: 1, notified: 1, skipped: 0 })
    expect(await notifier.notifyNodeReminder(approvals.c, ['somebody'])).toMatchObject({ requested: 1, notified: 0, skipped: 1 })
    expect(received(approvals)).toEqual(['environment <- a', 'group-b <- b'])
  })

  it('keeps the one channel and the statements of a deployment with one organization', async () => {
    vi.stubEnv('MULTI_ORG_ENABLED', 'false')
    await wire()
    const approvals = { a: await overdue('default'), b: await overdue(B), none: await overdue(null) }
    const statements = await statementsOf(tick)
    expect(received(approvals)).toEqual(['environment <- a', 'environment <- b', 'environment <- none'])
    expect(await marked()).toEqual(Object.values(approvals).sort())
    expect(statements).toEqual([
      "UPDATE approval_metrics SET sla_breached = TRUE, sla_breached_at = $1 WHERE terminal_at IS NULL AND sla_hours IS NOT NULL AND sla_breached = FALSE AND started_at + (sla_hours * interval '1 hour') < $1 RETURNING instance_id",
      'UPDATE approval_metrics SET sla_breached = TRUE, sla_breached_at = $1 WHERE terminal_at IS NULL AND sla_due_at IS NOT NULL AND sla_breached = FALSE AND sla_due_at < $1 RETURNING instance_id',
      'SELECT instance_id FROM approval_metrics WHERE sla_breached = TRUE AND breach_notified_at IS NULL ORDER BY sla_breached_at NULLS FIRST, started_at ASC LIMIT $1',
      'SELECT m.instance_id, m.template_id, m.started_at, m.sla_hours, m.sla_breached_at, t.name AS template_name, i.title AS instance_title, i.current_node_key, i.requester_snapshot FROM approval_metrics m LEFT JOIN approval_instances i ON i.id = m.instance_id LEFT JOIN approval_templates t ON t.id = m.template_id WHERE m.instance_id = ANY($1::text[])',
      'UPDATE approval_metrics SET breach_notified_at = $2 WHERE instance_id = ANY($1::text[]) AND breach_notified_at IS NULL',
      'SELECT instance_id, current_node_timeout_effect FROM approval_metrics WHERE terminal_at IS NULL AND current_node_deadline_at IS NOT NULL AND current_node_deadline_at < $1',
    ])
  })
})
