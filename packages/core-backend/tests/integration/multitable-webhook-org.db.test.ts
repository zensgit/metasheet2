import { createHash, randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../src/db/types'
import { EventBus } from '../../src/integration/events/event-bus'
import type { WebhookRetryScheduler } from '../../src/services/WebhookRetryScheduler'
import type { WebhookService } from '../../src/multitable/webhook-service'
import type { WebhookCreateInput } from '../../src/multitable/webhooks'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture } from '../helpers/multi-org-fixture'
import { WEBHOOK_DELIVERY_CASES } from '../org-isolation/manifests/matrix-expectations'
import { createSink } from './multitable-webhook-scoping-fixtures'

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
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

describe.skipIf(!url)('webhooks scoped to the acting organization', () => {
  let fx: MultiOrgFixture
  let service: WebhookService
  let scheduler: WebhookRetryScheduler
  const bus = new EventBus()
  const sink = createSink()
  const statements: string[] = []
  const root = '/api/multitable/webhooks'
  const input = (sheetId: string): WebhookCreateInput => ({
    name: 'event receiver', url: 'https://example.invalid/hook', events: ['record.updated'], sheetId,
  })
  const stored = async (id: string) => (await fx.db.query(
    'SELECT org_id, name, sheet_id, failure_count FROM multitable_webhooks WHERE id = $1', [id],
  )).rows[0]
  const list = async (actor: ActorKey) => {
    const reply = await fx.call(actor, 'GET', root)
    expect(reply.status).toBe(200)
    return reply.data.data.webhooks.map((wh: { id: string }) => wh.id) as string[]
  }
  const create = async (actor: ActorKey, sheetId: string) => {
    const reply = await fx.call(actor, 'POST', root, { body: { ...input(sheetId), orgId: fx.orgs.b } })
    expect(reply.status, reply.text).toBe(201)
    return reply.data.data.id as string
  }

  beforeAll(async () => {
    vi.stubEnv('WEBHOOK_RETRY_SCHEDULER_DISABLED', '1')
    fx = await createMultiOrgFixture(url!)
    const db = new Kysely<Database>({
      dialect: new PostgresDialect({ pool: fx.db }),
      log: ({ query }) => { statements.push(query.sql) },
    })
    const { WebhookService } = await import('../../src/multitable/webhook-service')
    service = new WebhookService(db, sink.fetchFn, sink.lookup)
    const { WebhookRetryScheduler } = await import('../../src/services/WebhookRetryScheduler')
    scheduler = new WebhookRetryScheduler({ service })
    const bridge = await import('../../src/multitable/webhook-event-bridge')
    bridge.resetWebhookEventBridgeForTests()
    bridge.initWebhookEventBridge({ eventBus: bus, webhookService: service })
  }, 600_000)

  afterAll(async () => {
    if (service) {
      const bridge = await import('../../src/multitable/webhook-event-bridge')
      bridge.resetWebhookEventBridgeForTests(bus)
    }
    await fx?.close()
    vi.unstubAllEnvs()
  }, 120_000)

  beforeEach(() => { sink.requests.length = 0 })

  // The event consumer returns before its first attempts finish.
  async function deliver(sheetId: string, viaBridge = false) {
    const events = vi.spyOn(service, 'deliverEvent')
    const attempts = vi.spyOn(service, 'executeDelivery')
    try {
      if (viaBridge) bus.emit('multitable.record.updated', { sheetId })
      else await service.deliverEvent('record.updated', { sheetId }, randomUUID())
      expect(events).toHaveBeenCalledTimes(1)
      const rows = await events.mock.results[0]!.value
      await Promise.all(attempts.mock.results.map(r => r.value))
      return rows
    } finally {
      events.mockRestore()
      attempts.mockRestore()
    }
  }

  async function enqueue(webhookId: string, sheetId: string) {
    const id = randomUUID()
    await fx.db.query(`INSERT INTO multitable_webhook_deliveries
      (id, webhook_id, event, payload, status, next_retry_at)
      VALUES ($1, $2, 'record.updated', $3, 'pending', now() - interval '1 minute')`, [id, webhookId, { sheetId }])
    return id
  }

  async function expectRefusal(id: string, sheetId: string, pending: string) {
    expect.soft(await deliver(sheetId, true)).toEqual([])
    await scheduler.tick()
    expect.soft(sink.requests).toEqual([])
    const rows = await fx.db.query('SELECT id, status, attempt_count FROM multitable_webhook_deliveries WHERE webhook_id = $1', [id])
    expect.soft(rows.rows).toEqual([{ id: pending, status: 'failed', attempt_count: 0 }])
    expect((await stored(id)).failure_count).toBe(0)
  }

  it('uses the verified organization for creation and update and refuses a sheet of another organization as a reference', async () => {
    const sheetId = fx.objects.a.ids.sheet!
    const id = await create('aAdmin', sheetId)
    expect.soft(await stored(id)).toMatchObject({ org_id: fx.orgs.a, sheet_id: sheetId })
    const updated = await fx.call('aAdmin', 'PATCH', root + '/' + id, { body: { name: 'new name', orgId: fx.orgs.b } })
    expect(updated.status).toBe(200)
    expect.soft(await stored(id)).toMatchObject({ org_id: fx.orgs.a, name: 'new name' })
    expect(await list('aAdmin')).toContain(id)
    await fx.db.query('UPDATE multitable_webhooks SET sheet_id = NULL WHERE id = $1', [id])
    for (const [method, route] of [['POST', root], ['PATCH', root + '/' + id]] as const) {
      const send = (sheet: string) => fx.call('aAdmin', method, route, { body: input(sheet) })
      const missing = await send(randomUUID())
      const other = await send(fx.objects.b.ids.sheet!)
      expect(missing).toMatchObject({ status: 422, code: 'CROSS_ORG_REFERENCE' })
      expect([other.status, other.text]).toEqual([missing.status, missing.text])
    }
    // The service asks again, for a sheet that moves between the check of the route and the write.
    for (const sheet of [randomUUID(), fx.objects.b.ids.sheet!]) {
      const refusal = { code: 'CROSS_ORG_REFERENCE', statusCode: 422 }
      await expect(service.createWebhook(fx.users.aAdmin, input(sheet), fx.orgs.a)).rejects.toMatchObject(refusal)
      await expect(service.updateWebhook(id, fx.users.aAdmin, { sheetId: sheet }, fx.orgs.a)).rejects.toMatchObject(refusal)
    }
    expect((await stored(id)).sheet_id).toBeNull()
    expect((await fx.call('aAdmin', 'PATCH', root + '/' + id, { body: { sheetId } })).status).toBe(200)
    expect.soft(await stored(id)).toMatchObject({ org_id: fx.orgs.a, sheet_id: sheetId })
    expect((await fx.call('aAdmin', 'DELETE', root + '/' + id)).status).toBe(204)
    expect(await stored(id)).toBeUndefined()
  })

  it('checks the sheet, the creator and the organization again where a webhook is written', async () => {
    const [own, foreign] = [fx.objects.a.ids.sheet!, fx.objects.b.ids.sheet!]
    const ids = async () => (await fx.db.query('SELECT id FROM multitable_webhooks ORDER BY id')).rows
    const { id } = await service.createWebhook(fx.users.aAdmin, input(own), fx.orgs.a)
    const before = await ids()
    for (const [user, sheetId, org, refusal] of [
      [fx.users.aAdmin, foreign, fx.orgs.a, { code: 'CROSS_ORG_REFERENCE' }],
      [fx.users.bAdmin, own, fx.orgs.a, { message: 'Not authorized' }],
      [fx.users.aAdmin, own, undefined, { message: 'Not authorized' }],
    ] as const) {
      await expect(service.createWebhook(user, input(sheetId), org)).rejects.toMatchObject(refusal)
    }
    expect(await ids()).toEqual(before)
    await fx.db.query('UPDATE multitable_webhooks SET sheet_id = NULL WHERE id = $1', [id])
    await expect(service.updateWebhook(id, fx.users.aAdmin, { sheetId: foreign }, fx.orgs.a))
      .rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE' })
    expect((await stored(id)).sheet_id).toBeNull()
  })

  it('hides a previous organization’s webhook and its log from its creator after a move and from the new administrator', async () => {
    const sheetId = fx.objects.mover.ids.sheet!
    const id = await create('moved', sheetId)
    expect(await list('moved')).toContain(id)
    const sent = await deliver(sheetId)
    expect(sent).toMatchObject([{ webhookId: id, status: 'success' }])
    const history = await fx.call('moved', 'GET', root + '/' + id + '/deliveries')
    expect(history.data.data.deliveries).toMatchObject([{ id: sent[0]!.id }])
    const pending = await enqueue(id, sheetId)
    await fx.moveMover()
    const next = await create('moved', fx.objects.b.ids.sheet!)
    expect.soft(await list('moved')).toEqual([next])
    sink.requests.length = 0
    expect.soft(await deliver(sheetId)).toEqual([])
    await scheduler.tick()
    expect.soft((await fx.db.query('SELECT status FROM multitable_webhook_deliveries WHERE id = $1', [pending])).rows)
      .toEqual([{ status: 'failed' }])
    expect.soft(sink.requests).toEqual([])
    for (const actor of ['bAdmin', 'moved'] as const) {
      for (const [method, suffix, body] of [['PATCH', '', { name: 'other' }], ['GET', '/deliveries'], ['DELETE', '']] as const) {
        const send = (key: string) => fx.call(actor, method, root + '/' + key + suffix, { body })
        const missing = await send(randomUUID())
        const other = await send(id)
        expect(missing.status).toBe(404)
        expect.soft([other.status, other.text], actor + ' ' + method).toEqual([missing.status, missing.text])
      }
    }
    expect(await stored(id)).toMatchObject({ org_id: fx.orgs.a, name: input(sheetId).name })
  })

  describe(WEBHOOK_DELIVERY_CASES.join(' / '), () => {
    it.each(['left', 'suspended', 'unattributed', 'foreign sheet'] as const)(
      'refuses both fan-out and a pending retry (%s)', async reason => {
        const sheetId = randomUUID()
        await fx.db.query('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, $1, $2)', [sheetId, fx.objects.b.ids.base])
        const id = await create('bAdmin', sheetId)
        const pending = await enqueue(id, sheetId)
        try {
          if (reason === 'left') await fx.db.query('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [fx.users.bAdmin])
          if (reason === 'suspended') {
            await fx.db.query("UPDATE orgs SET status = 'suspended' WHERE org_id = $1", [fx.orgs.b])
            expect.soft(await service.listWebhooks(fx.users.bAdmin, fx.orgs.b)).toEqual([])
          }
          if (reason === 'unattributed') {
            await fx.db.query('UPDATE multitable_webhooks SET org_id = NULL WHERE id = $1', [id])
            expect.soft(await list('bAdmin')).not.toContain(id)
          }
          if (reason === 'foreign sheet') {
            await fx.db.query('UPDATE meta_sheets SET base_id = $2 WHERE id = $1', [sheetId, fx.objects.a.ids.base])
            const patch = await fx.call('bAdmin', 'PATCH', root + '/' + id, { body: { name: 'other' } })
            expect.soft(patch.status).toBe(404)
            expect.soft((await stored(id)).name).toBe(input(sheetId).name)
          }
          await expectRefusal(id, sheetId, pending)
        } finally {
          if (reason === 'left') await fx.db.query('UPDATE user_orgs SET is_active = true WHERE user_id = $1', [fx.users.bAdmin])
          if (reason === 'suspended') await fx.db.query("UPDATE orgs SET status = 'active' WHERE org_id = $1", [fx.orgs.b])
        }
      },
    )
  })

  it('keeps the same address independent in each organization, including a retry', async () => {
    const sheets = [randomUUID(), randomUUID()]
    for (const [i, org] of (['a', 'b'] as const).entries()) {
      await fx.db.query('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, $1, $2)', [sheets[i], fx.objects[org].ids.base])
    }
    const a = await create('aMember', sheets[0]!)
    const b = await create('bMember', sheets[1]!)
    expect.soft(await service.getWebhookById(a, fx.orgs.b)).toBeUndefined()
    expect.soft(await service.getWebhookById(a)).toBeUndefined()
    expect(await deliver(sheets[0]!, true)).toMatchObject([{ webhookId: a, status: 'success' }])
    expect.soft(await service.listDeliveries(a, 50, fx.orgs.b)).toEqual([])
    await enqueue(b, sheets[1]!)
    await scheduler.tick()
    expect(sink.requests.map(r => JSON.parse(r.body))).toEqual(sheets.map(sheetId => ({ sheetId })))
  })

  it('keeps the exact compatibility statements for create, list and delivery', async () => {
    mode.strict = false
    try {
      const sheetId = randomUUID()
      await fx.db.query('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, $1, $2)', [sheetId, fx.objects.b.ids.base])
      statements.length = 0
      const hook = await service.createWebhook(fx.users.aAdmin, input(sheetId))
      const created = statements.splice(0)
      expect((await service.listWebhooks(fx.users.aAdmin)).map(row => row.id)).toContain(hook.id)
      const listed = statements.splice(0)
      expect(await deliver(sheetId)).toMatchObject([{ webhookId: hook.id, status: 'success' }])
      expect(sink.requests).toHaveLength(1)
      const digest = (sql: string[]) => [sql.length, createHash('sha256').update(JSON.stringify(sql)).digest('hex')]
      expect(digest(created)).toEqual([1, 'd51c728b70dcd6d4db51d215cd8f8332fca3c06e78dd286f901087eeb6c25644'])
      expect(digest(listed)).toEqual([1, '62d7e83edc0310dc860f37e9f256e5a04087eb24acb5f03ed21a1eac25ebcb60'])
      expect(digest(statements)).toEqual([23, '46e7a0b448bf41a76b7b790e99eaa51ed28945df10571c4bd67bbe41befc030f'])
    } finally {
      mode.strict = true
    }
  })
})
