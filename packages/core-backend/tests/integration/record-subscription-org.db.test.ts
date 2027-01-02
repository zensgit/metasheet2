import { createHash, randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect } from 'kysely'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  countUnreadRecordSubscriptionNotifications,
  insertRecordSubscriptionNotifications,
  listRecordSubscriptionNotifications,
  markAllRecordSubscriptionNotificationsRead,
  markRecordSubscriptionNotificationsRead,
  notifyRecordSubscribers,
  notifyRecordSubscribersWithKysely,
  subscribeRecord,
} from '../../src/multitable/record-subscription-service'
import { batchPostPath, notifyBatchPostInbox } from '../../src/services/approval-batch-inbox'
import { buildApprovalRemindNotificationMessage } from '../../src/services/approval-remind-notification'
import { createMultiOrgFixture, type MultiOrgFixture } from '../helpers/multi-org-fixture'
import { publishTrainingCourse } from '../org-isolation/entry-points/onboarding-course'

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

describe.skipIf(!url)('record subscriptions and notifications by organization', () => {
  let fx: MultiOrgFixture
  let watched: { sheetId: string; recordId: string }
  let local: { sheetId: string; recordId: string }
  const query = (statement: string, params?: unknown[]) => fx.db.query(statement, params)
  const inbox = '/api/multitable/record-subscription-notifications'
  const subscription = (sheet: string, record: string) => `/api/multitable/sheets/${sheet}/records/${record}/subscriptions`

  beforeAll(async () => {
    fx = await createMultiOrgFixture(url!)
    watched = { sheetId: fx.objects.mover.ids.sheet!, recordId: fx.objects.mover.ids.record! }
    local = { sheetId: fx.objects.b.ids.sheet!, recordId: fx.objects.b.ids.record! }
    const route = subscription(watched.sheetId, watched.recordId)
    expect((await fx.call('moved', 'PUT', route + '/me')).data.data.subscribed).toBe(true)
    expect((await fx.call('moved', 'GET', route)).data.data.subscribed).toBe(true)
    await notifyRecordSubscribers(query, { ...watched, eventType: 'record.updated' })
    expect((await fx.call('moved', 'GET', inbox)).data.data.items).toMatchObject([watched])
    for (const userId of [fx.users.aAdmin, fx.users.delegate]) await subscribeRecord(query, { ...watched, userId })
    await query('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [fx.users.delegate])
    await fx.moveMover()
  }, 600_000)

  // Each case takes back what it wrote, and nothing of what was there before it.
  let earlier: string[]
  beforeEach(async () => { earlier = (await query('SELECT id FROM meta_record_subscription_notifications')).rows.map(row => row.id) })
  afterEach(() => query('DELETE FROM meta_record_subscription_notifications WHERE NOT (id = ANY($1::uuid[]))', [earlier]))

  afterAll(async () => {
    await fx?.close()
  }, 120_000)

  it.each(['record.updated', 'comment.created'] as const)('delivers %s only to watchers still active on the original sheet', async eventType => {
    const revisionId = eventType === 'record.updated' ? randomUUID() : null
    const commentId = eventType === 'comment.created' ? fx.objects.mover.ids.comment! : null
    const input = { ...watched, eventType, revisionId, commentId }
    const result = eventType === 'record.updated'
      ? await notifyRecordSubscribers(query, input)
      : await notifyRecordSubscribersWithKysely(new Kysely({ dialect: new PostgresDialect({ pool: fx.db }) }), input)
    expect.soft(result).toEqual({ inserted: 1, userIds: [fx.users.aAdmin] })
    const rows = await query(`SELECT user_id FROM meta_record_subscription_notifications
      WHERE revision_id = $1 OR comment_id = $2`, [revisionId, commentId])
    expect(rows.rows).toEqual([{ user_id: fx.users.aAdmin }])
  })

  it('checks all explicit recipients in the insert and counts only new rows', async () => {
    const run = vi.fn(query)
    const input = {
      ...watched, eventType: 'notification.sent' as const, idempotencyKey: randomUUID(), message: 'Review',
      userIds: [fx.users.moved, fx.users.noOrg, fx.users.delegate, fx.users.bAdmin, fx.users.aMember],
    }
    expect.soft((await insertRecordSubscriptionNotifications(run, input)).inserted).toBe(1)
    expect(run).toHaveBeenCalledTimes(1)
    expect((await insertRecordSubscriptionNotifications(run, input)).inserted).toBe(0)
    const rows = await query('SELECT user_id FROM meta_record_subscription_notifications WHERE message = $1', [input.message])
    expect(rows.rows).toEqual([{ user_id: fx.users.aMember }])
  })

  it('keeps sheetless approval notices tied to the approval organization', async () => {
    const approvalInstanceId = randomUUID()
    await query("INSERT INTO approval_instances (id, status, org_id) VALUES ($1, 'pending', $2)", [approvalInstanceId, fx.orgs.a])
    const input = {
      userIds: [fx.users.aMember, fx.users.moved], sheetId: '', recordId: '', eventType: 'notification.sent' as const,
      message: `Review\n/approvals/${approvalInstanceId}`, approvalInstanceId,
    }
    const run = vi.fn(query)
    expect.soft((await insertRecordSubscriptionNotifications(run, input)).inserted).toBe(1)
    expect(run).toHaveBeenCalledTimes(1)
    expect((await insertRecordSubscriptionNotifications(run, { ...input, approvalInstanceId: randomUUID() })).inserted).toBe(0)
    const rows = await query('SELECT sheet_id, record_id, user_id FROM meta_record_subscription_notifications WHERE message = $1', [input.message])
    expect(rows.rows).toEqual([{ sheet_id: '', record_id: '', user_id: fx.users.aMember }])
    // A notice about a sheet stays with the organization of the sheet, whatever approval it names.
    expect((await insertRecordSubscriptionNotifications(query, { ...input, sheetId: local.sheetId, userIds: [fx.users.aMember] })).inserted).toBe(0)
  })

  it('lists, counts and marks notices about an approval in the organization of the approval', async () => {
    const userId = fx.users.aMember
    const add = async (message: string, row: { sheet_id?: string; record_id?: string; event_type?: string } = {}) => (await query(
      `INSERT INTO meta_record_subscription_notifications (user_id, sheet_id, record_id, event_type, message)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [userId, row.sheet_id ?? '', row.record_id ?? '', row.event_type ?? 'notification.sent', message])).rows[0].id as string
    const approval = async (orgId: string | null, id: string = randomUUID()) => {
      await query("INSERT INTO approval_instances (id, status, org_id) VALUES ($1, 'pending', $2)", [id, orgId])
      return id
    }
    const detail = (instanceId: string) =>
      buildApprovalRemindNotificationMessage({ instanceId, title: 'Review', requestNo: null, actorName: null })
    const batch = (instanceId: string) => `Review\n${batchPostPath('a sheet', instanceId)}`
    const own = await approval(fx.orgs.a)
    const foreign = await approval(fx.orgs.b)
    const visible = [
      await add(detail(own)),
      await add(batch(own)),
      await add(detail(await approval(fx.orgs.a, `afs:${randomUUID()}`))),
    ]
    const hidden = [
      await add(detail(foreign)),
      await add(batch(foreign)),
      await add(detail(await approval(null, `plm:${randomUUID()}`))),
      await add(detail(randomUUID())),
      // Only the last line names the approval, and only of a notice that names no sheet and no record.
      await add(`${detail(own)}\nMore`),
      await add(detail(own), { sheet_id: local.sheetId }),
      await add(detail(own), { record_id: watched.recordId }),
      await add(detail(own), { event_type: 'record.updated' }),
    ]
    const items = (await fx.call('aMember', 'GET', inbox)).data.data.items as Array<{ id: string }>
    expect(items.map(item => item.id).sort()).toEqual([...visible].sort())
    expect((await fx.call('aMember', 'GET', inbox + '/unread-count')).data.data.count).toBe(visible.length)
    const mark = async (action: string, ids?: string[]) => (await fx.call('aMember', 'POST', `${inbox}/${action}`, { body: { ids } })).data.data.updated
    expect(await mark('mark-read', [visible[0]!, ...hidden])).toBe(1)
    expect(await mark('mark-all-read')).toBe(visible.length - 1)
    const unread = await query('SELECT id FROM meta_record_subscription_notifications WHERE user_id = $1 AND read_at IS NULL', [userId])
    expect(unread.rows.map(row => row.id).sort()).toEqual([...hidden].sort())
  })

  it('writes, lists, counts and marks the notices of a course in the organization of the course', async () => {
    const task = '你有新的学习任务，请前往学习中心查看。\n/learn'
    const rule = '新人培训规则执行异常，请检查课程及规则设置。\n/admin/elearning'
    const course = async (orgId: string, actorId: string) => {
      const client = await fx.db.connect()
      try {
        await client.query('BEGIN')
        const version = await publishTrainingCourse(client, orgId, actorId, `notice-${randomUUID()}`)
        const assignment = randomUUID()
        await client.query(`INSERT INTO elearning_assignments (id, org_id, course_version_id, assigned_by, source_key, request_hash, request_hash_version)
          VALUES ($1, $2, $3, $4, $5, repeat('d', 64), 1)`, [assignment, orgId, version, actorId, randomUUID()])
        await client.query('COMMIT')
        return { version, assignment }
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    }
    const own = await course(fx.orgs.a, fx.users.aAdmin)
    const foreign = await course(fx.orgs.b, fx.users.bAdmin)
    const suspended = await course(fx.orgs.c, fx.users.suspended)
    const { aMember, moved, suspended: waiting } = fx.users

    const write = async (recordId: string, message: string) => (await insertRecordSubscriptionNotifications(query, {
      userIds: [aMember, moved, waiting], sheetId: '', recordId, eventType: 'notification.sent', message,
    })).userIds
    expect.soft(await write(own.assignment, task)).toEqual([aMember])
    expect.soft(await write(own.version, rule)).toEqual([aMember])
    expect.soft(await write(foreign.assignment, task)).toEqual([moved])
    expect.soft(await write(foreign.version, rule)).toEqual([moved])
    // Nobody is found for a suspended organization, an id of the other kind, nothing at all, or a message of no course.
    for (const [recordId, message] of [[suspended.assignment, task], [suspended.version, rule], [own.version, task], [own.assignment, rule],
      [randomUUID(), task], ['not-a-uuid', task], [own.assignment, 'Review']]) {
      expect.soft(await write(recordId!, message!), `${recordId} ${message}`).toEqual([])
    }

    const add = async (recordId: string, message: string) => (await query(`INSERT INTO meta_record_subscription_notifications
      (user_id, sheet_id, record_id, event_type, message) VALUES ($1, '', $2, 'notification.sent', $3) RETURNING id`, [aMember, recordId, message])).rows[0].id as string
    const hidden = [
      await add(foreign.assignment, task), await add(foreign.version, rule), await add(suspended.assignment, task), await add(own.version, task),
      await add(randomUUID(), task), await add('not-a-uuid', task), await add(own.assignment, 'Review'),
    ]
    const items = (await fx.call('aMember', 'GET', inbox)).data.data.items as Array<{ id: string; recordId: string; message: string }>
    expect.soft(items.map(({ recordId, message }) => [recordId, message]).sort()).toEqual([[own.assignment, task], [own.version, rule]].sort())
    expect.soft((await fx.call('aMember', 'GET', inbox + '/unread-count')).data.data.count).toBe(2)
    const mark = async (action: string, ids?: string[]) => (await fx.call('aMember', 'POST', `${inbox}/${action}`, { body: { ids } })).data.data.updated
    expect.soft(await mark('mark-read', hidden)).toBe(0)
    expect.soft(await mark('mark-all-read')).toBe(2)
    const unread = await query('SELECT id FROM meta_record_subscription_notifications WHERE user_id = $1 AND read_at IS NULL', [aMember])
    expect(unread.rows.map(row => row.id).sort()).toEqual([...hidden].sort())
  })

  it.each([1, 2])('writes the notices of a batch with %i seats in one statement, and each recipient finds theirs in the inbox', async seats => {
    const instanceId = randomUUID()
    const sheetId = fx.objects.a.ids.sheet!
    const recipients = [fx.users.aMember, fx.users.aAdmin].slice(0, seats)
    const posts = recipients.map((userId, index) => ({ nodeKey: `post-${index}`, userId, label: `Post ${index}` }))
    await query("INSERT INTO approval_instances (id, status, org_id) VALUES ($1, 'pending', $2)", [instanceId, fx.orgs.a])
    await query(`WITH push AS (
      INSERT INTO multitable_batch_pushes (id, sheet_id, actor_id, selection_hash, group_field_ids)
      VALUES (gen_random_uuid(), $1, $2, 'selection', '[]') RETURNING id
    ) INSERT INTO multitable_batch_push_groups (id, push_id, position, group_values, records, instance_id, handler_results)
      SELECT gen_random_uuid(), id, 0, '[]', '[{"id":"deleted"}]', $3, $4::jsonb FROM push`,
    [sheetId, fx.users.aAdmin, instanceId, JSON.stringify({ posts })])
    for (const post of posts) {
      await query(`INSERT INTO approval_assignments (instance_id, assignment_type, assignee_id, node_key, entry_epoch)
        VALUES ($1, 'user', $2, $3, 1)`, [instanceId, post.userId, post.nodeKey])
    }
    const run = vi.fn(query)
    await notifyBatchPostInbox(run, instanceId, 'pending')
    // The seats, the organization of the sheet, the notices.
    expect.soft(run).toHaveBeenCalledTimes(3)
    await notifyBatchPostInbox(query, instanceId, 'pending')
    const written = await query('SELECT user_id, message FROM meta_record_subscription_notifications WHERE message LIKE $1 ORDER BY message',
      ['%' + batchPostPath(sheetId, instanceId)])
    expect(written.rows).toEqual(posts.map(post => ({ user_id: post.userId, message: expect.stringContaining(`【${post.label}待填写】`) })))
    const items = (await fx.call('aMember', 'GET', inbox)).data.data.items as Array<{ message: string | null }>
    expect(items.filter(item => item.message?.endsWith(batchPostPath(sheetId, instanceId)))).toHaveLength(1)
  })

  it('sends a button notice to the recipients who belong to the organization', async () => {
    const field = randomUUID()
    const route = `/api/multitable/sheets/${watched.sheetId}/records/${watched.recordId}/fields/${field}/button/run`
    await query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, 'Notify', 'button', $3, 10)`,
      [field, watched.sheetId, { actionType: 'send_notification', actionConfig: { userIds: [fx.users.aAdmin, fx.users.bAdmin], message: field } }])
    expect((await fx.call('aAdmin', 'POST', route, { body: { requestId: randomUUID() } })).status).toBe(200)
    expect((await query('SELECT user_id FROM meta_record_subscription_notifications WHERE message = $1', [field])).rows)
      .toEqual([{ user_id: fx.users.aAdmin }])
  })

  it('refuses writes and hides historical notifications on suspended or missing organizations', async () => {
    const sheetId = randomUUID()
    await query('INSERT INTO meta_bases (id, name, org_id) VALUES ($1, $1, $2)', [sheetId, fx.orgs.c])
    await query('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, $1, $1)', [sheetId])
    const userId = fx.users.suspended
    for (const id of [sheetId, 'missing', '']) {
      const written = await insertRecordSubscriptionNotifications(query, { userIds: [userId], sheetId: id, eventType: 'notification.sent' })
      expect.soft(written.inserted).toBe(0)
    }
    const approval = randomUUID()
    await query("INSERT INTO approval_instances (id, status, org_id) VALUES ($1, 'pending', $2)", [approval, fx.orgs.c])
    await query(`INSERT INTO meta_record_subscription_notifications (user_id, sheet_id, record_id, event_type, message)
      VALUES ($1, $2, '', 'notification.sent', NULL), ($1, '', '', 'notification.sent', $3)`,
      [userId, sheetId, `Review\n/approvals/${approval}`])
    for (const access of [{ authenticatedTenantId: fx.orgs.c }, {}]) {
      const input = { userId, access }
      expect.soft(await listRecordSubscriptionNotifications(query, input)).toEqual([])
      expect.soft(await countUnreadRecordSubscriptionNotifications(query, input)).toBe(0)
      expect.soft(await markAllRecordSubscriptionNotificationsRead(query, input)).toBe(0)
    }
  })

  it('stops and hides the notices of an organization while it is suspended', async () => {
    const approvalInstanceId = randomUUID()
    await query("INSERT INTO approval_instances (id, status, org_id) VALUES ($1, 'pending', $2)", [approvalInstanceId, fx.orgs.b])
    const userId = fx.users.bAdmin
    const message = `Review\n/approvals/${approvalInstanceId}`
    const notices = [local, { sheetId: '', approvalInstanceId }]
      .map(target => ({ ...target, userIds: [userId], eventType: 'notification.sent' as const, message }))
    const send = async () => {
      const results = []
      for (const notice of notices) results.push((await insertRecordSubscriptionNotifications(query, notice)).inserted)
      return results
    }
    const inboxOf = { userId, access: { authenticatedTenantId: fx.orgs.b } }
    expect(await send()).toEqual([1, 1])
    expect(await listRecordSubscriptionNotifications(query, inboxOf)).toHaveLength(2)
    await query("UPDATE orgs SET status = 'suspended' WHERE org_id = $1", [fx.orgs.b])
    try {
      expect.soft(await send()).toEqual([0, 0])
      expect.soft(await listRecordSubscriptionNotifications(query, inboxOf)).toEqual([])
    } finally {
      await query("UPDATE orgs SET status = 'active' WHERE org_id = $1", [fx.orgs.b])
      await query('DELETE FROM meta_record_subscription_notifications WHERE message = $1', [message])
    }
  })

  it.each(['moved', 'bAdmin'] as const)('limits subscription management and the inbox to the current organization for %s', async actor => {
    const foreign = subscription(watched.sheetId, watched.recordId)
    const missing = subscription(randomUUID(), watched.recordId)
    const own = subscription(local.sheetId, local.recordId)
    for (const method of ['PUT', 'GET', 'DELETE']) {
      const suffix = method === 'GET' ? '' : '/me'
      const absent = await fx.call(actor, method, missing + suffix)
      const denied = await fx.call(actor, method, foreign + suffix)
      expect([denied.status, denied.text]).toEqual([absent.status, absent.text])
      expect(denied.status).toBeGreaterThanOrEqual(400)
      expect(denied.status).toBeLessThan(500)
      const allowed = await fx.call(actor, method, own + suffix)
      expect(allowed.data.data.subscribed).toBe(method !== 'DELETE')
    }
    const userId = fx.users[actor]
    const add = async (sheet: string, record: string) => (await query(`INSERT INTO meta_record_subscription_notifications
      (user_id, sheet_id, record_id, event_type) VALUES ($1, $2, $3, 'record.updated') RETURNING id`, [userId, sheet, record])).rows[0].id
    await add(watched.sheetId, watched.recordId)
    const ownId = await add(local.sheetId, local.recordId)
    await add(local.sheetId, local.recordId)
    const history = () => query('SELECT id, read_at FROM meta_record_subscription_notifications WHERE sheet_id = $1 AND user_id = $2',
      [watched.sheetId, userId])
    const other = (await history()).rows
    expect(other.length).toBeGreaterThan(0)
    const list = (filters = '') => fx.call(actor, 'GET', inbox + filters)
    expect((await list()).data.data.items).toMatchObject([local, local])
    expect((await list('?recordId=' + local.recordId + '&sheetId=' + local.sheetId)).data.data.items).toHaveLength(2)
    expect((await fx.call(actor, 'GET', inbox + '/unread-count')).data.data.count).toBe(2)
    const mark = async (action: string, ids?: string[]) => (await fx.call(actor, 'POST', inbox + '/' + action, { body: { ids } })).data.data.updated
    expect(await mark('mark-read', [other[0].id])).toBe(0)
    expect(await mark('mark-read', [ownId])).toBe(1)
    expect(await mark('mark-all-read')).toBe(1)
    expect((await history()).rows).toEqual(other)
    // Historical pointers can disagree: the notification table has no composite record/sheet key.
    await add(local.sheetId, watched.recordId)
    for (const [key, id] of Object.entries(watched)) {
      expect.soft((await list(`?${key}=${id}`)).text).toBe((await list(`?${key}=missing`)).text)
    }
  })

  it('preserves the compatibility statement text and order for fan-out and the inbox', async () => {
    const statements: string[] = []
    const record = (statement: string) => statements.push(statement.trim().split(/\s+/, 1)[0] + ' ' +
      createHash('sha256').update(statement).digest('hex').slice(0, 16))
    const run = (statement: string, params?: unknown[]) => {
      record(statement)
      return query(statement, params)
    }
    const db = new Kysely({ dialect: new PostgresDialect({ pool: fx.db }), log: ({ query }) => { record(query.sql) } })
    mode.strict = false
    try {
      const input = { ...watched, userId: fx.users.moved, access: { authenticatedTenantId: fx.orgs.b } }
      expect((await notifyRecordSubscribers(run, { ...watched, eventType: 'record.updated' })).inserted).toBe(3)
      expect((await notifyRecordSubscribersWithKysely(db, { ...watched, eventType: 'comment.created' })).inserted).toBe(3)
      const rows = await listRecordSubscriptionNotifications(run, input)
      expect(rows.length).toBeGreaterThan(0)
      expect(await countUnreadRecordSubscriptionNotifications(run, input)).toBeGreaterThan(0)
      expect(await markRecordSubscriptionNotificationsRead(run, { ...input, ids: [rows[0]!.id] })).toBe(1)
      expect(await markAllRecordSubscriptionNotificationsRead(run, input)).toBeGreaterThan(0)
      expect(statements).toEqual([
        'SELECT 72e568cfbc05c7c5', 'INSERT 565d99071104c5cd',
        'SELECT 6ecaec7fa1a6edeb', 'INSERT 10f9a02fd1c2520c',
        'SELECT 78e782ef0b2af1d8', 'SELECT 938f71887298d934',
        'UPDATE b64cb03dec382d5c', 'UPDATE 15f225c0a53af371',
      ])
    } finally {
      mode.strict = true
    }
  })
})
