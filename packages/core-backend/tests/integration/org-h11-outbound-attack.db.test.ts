/**
 * MO-H11 negative probe (attack tests, independent of the slice's own suites).
 *
 * The slice sends every DingTalk message for the organization of its object and keeps the
 * delivery rows, the queue rows and the views it reads consistent with that. The slice's own
 * suite covers the send-side fence and the backfill. This file attacks what it did not:
 *
 *  - the delivery list (「查看钉钉个人消息投递记录」): asked for a rule of another organization,
 *    for a delivery that says no organization, without a session organization, and after the
 *    recipient left — the view must show nothing of another organization and no address of
 *    somebody who left;
 *  - the to-do mirror and attendance queues: a delivery that waits while its recipient leaves
 *    the organization must go out to nobody when it is picked up, and must not come back;
 *  - the application token cache: two organizations that share an app key with different
 *    secrets — the second organization's send must fetch its own token, not reuse the first's.
 */
import { randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { listAutomationDingTalkPersonDeliveries } from '../../src/multitable/dingtalk-person-delivery-service'
import { AutomationExecutor, type AutomationRule } from '../../src/multitable/automation-executor'
import { DingTalkTodoMirrorWorker } from '../../src/services/dingtalk-todo-mirror-worker'
import {
  AttendanceNotificationDeliveryWorker, DINGTALK_WORK_NOTIFICATION_CHANNEL_NAME,
} from '../../src/services/AttendanceNotificationDeliveryWorker'
import { EventBus } from '../../src/integration/events/event-bus'
import { __resetDingTalkAppAccessTokenCacheForTests } from '../../src/integrations/dingtalk/client'
import { createMigratedScratchDatabase, type MigratedScratchDatabase } from '../helpers/migrated-scratch-database'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const mode = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return { ...mode, isMultiOrgStrict: mode.isMultiOrgEnabled }
})

// The delivery list and the senders below use the same scratch database.
let db: Pool
const query = (sql: string, params?: unknown[]) => db.query(sql, params)
vi.mock('../../src/db/pg', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/db/pg')>(),
  query: (sql: string, params?: unknown[]) => query(sql, params),
  transaction: async (work: (client: PoolClient) => Promise<unknown>) => {
    const client = await db.connect()
    try {
      await client.query('BEGIN')
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  },
}))

// Nothing reaches the network from this file: every sender gets its own fetch.
vi.stubGlobal('fetch', async () => { throw new Error('No request may leave this test') })

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

describe.skipIf(!baseUrl)('MO-H11 attack: the delivery views, the waiting queues and the token cache', () => {
  let scratch: MigratedScratchDatabase
  const user = 'h11-recipient'
  const orgA = 'h11-attack-a', orgB = 'h11-attack-b'
  const a = { id: randomUUID(), appKey: randomUUID(), appSecret: randomUUID() }
  const b = { id: randomUUID(), appKey: randomUUID(), appSecret: randomUUID() }
  const sent: string[] = []

  beforeAll(async () => {
    scratch = await createMigratedScratchDatabase(baseUrl!, 'h11atk')
    db = new Pool({ connectionString: scratch.url })
    await query(`INSERT INTO users (id, username, email, name, password_hash, role, is_active, activation_status)
      VALUES ($1, $1, $2, $3, 'x', 'admin', true, 'activated')`, [user, `${user}@h11.test`, 'Recipient Of H11'])
    for (const app of [a, b]) {
      const org = app === a ? orgA : orgB
      await query("INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'auto', 'test')", [org])
      await query("INSERT INTO meta_bases (id, name, org_id, workspace_id) VALUES ($1, $1, $1, 'work')", [org])
      await query("INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)", [`sheet-${org}`, org])
      await query(`INSERT INTO directory_integrations (id, org_id, provider, name, corp_id, status, config)
        VALUES ($1, $2, 'dingtalk', $2, upper($2), 'active', $3::jsonb)`,
        [app.id, org, JSON.stringify({ appKey: app.appKey, appSecret: app.appSecret, workNotificationAgentId: '1' })])
      const account = await query(`INSERT INTO directory_accounts
        (integration_id, provider, corp_id, external_user_id, union_id, external_key, name, is_active, updated_at)
        VALUES ($1, 'dingtalk', upper($2), $3, $3, $3, $3, true, now()) RETURNING id`,
        [app.id, org, `ext-${org}`])
      await query("INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status) VALUES ($1, $2, 'linked')", [account.rows[0].id, user])
    }
    await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true), ($1, $3, true)', [user, orgA, orgB])
  }, 300_000)

  beforeEach(() => {
    sent.length = 0
    __resetDingTalkAppAccessTokenCacheForTests()
    vi.stubEnv('MULTI_ORG_ENABLED', 'true')
    vi.stubEnv('RBAC_BYPASS', 'false')
    vi.stubEnv('AUTOMATION_CLASSB_OUTBOUND_ENABLED', 'false')
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'false')
    vi.stubEnv('ATTENDANCE_NOTIFICATION_DEEP_LINK_ENABLED', 'false')
    vi.stubEnv('DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED', 'true')
    vi.stubEnv('PUBLIC_APP_URL', 'https://example.invalid')
    vi.stubEnv('DINGTALK_INTERACTIVE_CARD_STREAM_ENABLED', 'false')
    for (const key of ['APP_KEY', 'APP_SECRET', 'AGENT_ID', 'BASE_URL', 'CLIENT_ID', 'CLIENT_SECRET', 'NOTIFY_AGENT_ID']) {
      vi.stubEnv('DINGTALK_' + key, '')
    }
  })
  afterEach(() => { vi.unstubAllEnvs() })
  afterAll(async () => {
    await db?.end()
    await scratch?.drop()
  }, 60_000)

  const record = (id: string, rule: string, orgId: string | null, extra: Partial<{ error: string; response: string }> = {}) =>
    query(`INSERT INTO dingtalk_person_deliveries
      (id, local_user_id, dingtalk_user_id, source_type, subject, content, success, status, error_message, response_body, automation_rule_id, org_id)
      VALUES ($1, $2, $3, 'automation', 'T', 'B', $4, $5, $6, $7, $8, $9)`,
      [id, user, `ext-${orgId ?? 'none'}`, !extra.error, extra.error ? 'failed' : 'success', extra.error ?? null, extra.response ?? null, rule, orgId])
  const listOf = (rule: string, sessionOrgId?: string) =>
    listAutomationDingTalkPersonDeliveries(query, rule, 50, sessionOrgId ? { sessionOrgId } : {})

  describe('the delivery list (the view the run log opens)', () => {
    beforeEach(async () => {
      await query('DELETE FROM dingtalk_person_deliveries')
      await record('row-a', 'rule-a', orgA, { error: 'boom-a', response: 'raw-a' })
      await record('row-b', 'rule-b', orgB, { error: 'boom-b', response: 'raw-b' })
      await record('row-none', 'rule-b', null)
    })

    it('shows a rule of another organization to nobody who asks from the other side', async () => {
      expect(await listOf('rule-b', orgA)).toEqual([])
      expect(await listOf('rule-a', orgB)).toEqual([])
    })

    it('shows a delivery that says no organization to neither organization', async () => {
      const fromB = await listOf('rule-b', orgB)
      expect(fromB.map(row => row.id)).toEqual(['row-b'])
      expect(await listOf('rule-none', orgA)).toEqual([])
      expect(await listOf('rule-none', orgB)).toEqual([])
    })

    it('keeps DingTalk\'s reply from everyone and reaches an active member\'s address', async () => {
      const rows = await listOf('rule-b', orgB)
      expect(rows).toHaveLength(1)
      const row = rows[0]!
      // An active member of B: the address is usable, but DingTalk's reply is nobody's to read.
      expect(row.dingtalkUserId).toBe(`ext-${orgB}`)
      expect(row.localUserSubtitle).toBe(`${user}@h11.test`)
      expect(row.errorMessage).toBe('boom-b')
      expect(row.responseBody ?? null).toBe(null)
    })

    it('masks the address and the error of a recipient who left, and keeps the name', async () => {
      await query('UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2', [user, orgB])
      try {
        const rows = await listOf('rule-b', orgB)
        expect(rows).toHaveLength(1)
        const row = rows[0]!
        expect(row.id).toBe('row-b')
        expect(row.dingtalkUserId ?? null).toBe(null)
        expect(row.localUserSubtitle ?? null).toBe(null)
        expect(row.errorMessage ?? null).toBe(null)
        expect(row.responseBody ?? null).toBe(null)
        expect(row.localUserLabel).toBe('Recipient Of H11')
      } finally {
        await query('UPDATE user_orgs SET is_active = true WHERE user_id = $1 AND org_id = $2', [user, orgB])
      }
    })

    it('shows nothing of the recipient once the membership row is gone', async () => {
      await query('DELETE FROM user_orgs WHERE user_id = $1 AND org_id = $2', [user, orgB])
      try {
        const rows = await listOf('rule-b', orgB)
        expect(rows).toHaveLength(1)
        const row = rows[0]!
        expect(row.localUserLabel ?? null).toBe(null)
        expect(row.dingtalkUserId ?? null).toBe(null)
      } finally {
        await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [user, orgB])
      }
    })

    it('shows nothing at all without a session organization in strict mode', async () => {
      expect(await listOf('rule-b')).toEqual([])
      expect(await listOf('rule-a')).toEqual([])
    })

    it('keeps the compatibility view exactly as it was', async () => {
      vi.stubEnv('MULTI_ORG_ENABLED', 'false')
      const rows = await listOf('rule-b')
      const byId: Record<string, string | null> = {}
      for (const row of rows) byId[row.id] = row.responseBody ?? null
      expect(byId).toEqual({ 'row-b': 'raw-b', 'row-none': null })
    })
  })

  describe('a delivery that waits in a queue while its recipient leaves', () => {
    const queueTodo = async (orgId: string) => {
      await query('DELETE FROM dingtalk_todo_mirrors')
      await query(`INSERT INTO dingtalk_todo_mirrors (org_id, instance_id, node_key, recipient_user_id, source_key, next_attempt_at)
        VALUES ($1, $2, 'approve', $3, 'seat', now() - interval '1 minute')`, [orgId, `pending-${orgId}`, user])
    }
    const todoWorker = () => new DingTalkTodoMirrorWorker({
      query,
      fetchAccessToken: async () => 'issued',
      resolveOperatorUnionId: async () => 'operator',
      createTodoTask: async (...call: unknown[]) => {
        sent.push(`todo:${(call.at(-1) as { orgId?: string })?.orgId ?? ''}`)
        return { taskId: '1', raw: {} }
      },
    })
    const noticeWorker = () => new AttendanceNotificationDeliveryWorker({
      enforceSessionOrg: false, query, quietHours: null,
      channels: [{
        name: DINGTALK_WORK_NOTIFICATION_CHANNEL_NAME,
        send: async (...call: unknown[]) => {
          sent.push(`notice:${(call.at(-1) as { orgId?: string })?.orgId ?? ''}`)
          return { ok: true as const }
        },
      }],
    })
    const queueNotice = async (orgId: string) => {
      await query('DELETE FROM attendance_notification_deliveries')
      await query(`INSERT INTO attendance_notification_deliveries
          (org_id, source_type, source_key, recipient_user_id, recipient_role, channel, next_attempt_at)
        VALUES ($1, 'reminder', $2, $3, 'employee', $4, now() - interval '1 minute')`,
        [orgId, DINGTALK_WORK_NOTIFICATION_CHANNEL_NAME, user, DINGTALK_WORK_NOTIFICATION_CHANNEL_NAME])
    }

    it('sends the queued to-do to nobody and does not come back', async () => {
      await queueTodo(orgB)
      await query('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [user])
      try {
        expect(await todoWorker().runBatch()).toMatchObject({ claimed: 1 })
        expect(sent).toEqual([])
        const row = (await query('SELECT status, last_error FROM dingtalk_todo_mirrors')).rows[0]!
        expect([row.status, row.last_error]).toEqual(['skipped', 'todo_recipient_not_member'])
      } finally {
        await query('UPDATE user_orgs SET is_active = true WHERE user_id = $1', [user])
      }
    })

    it('sends the queued attendance notice to nobody', async () => {
      await queueNotice(orgB)
      await query('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [user])
      try {
        expect(await noticeWorker().runBatch()).toMatchObject({ claimed: 1 })
        expect(sent).toEqual([])
        const rows = (await query('SELECT status, last_error FROM attendance_notification_deliveries')).rows
        expect(rows).toEqual([{ status: 'skipped', last_error: 'recipient_inactive_or_missing' }])
      } finally {
        await query('UPDATE user_orgs SET is_active = true WHERE user_id = $1', [user])
      }
    })
  })

  describe('two organizations that share an application key with different secrets', () => {
    it('fetches each organization its own token and sends with it', async () => {
      const shared = randomUUID()
      const a2 = { id: randomUUID(), secret: randomUUID(), org: orgA }
      const b2 = { id: randomUUID(), secret: randomUUID(), org: orgB }
      for (const app of [a2, b2]) {
        // A distinct name: (org_id, provider, name) is unique and the fixture's own integration of
        // this organization already occupies the org's name.
        await query(`INSERT INTO directory_integrations (id, org_id, provider, name, corp_id, status, config)
          VALUES ($1, $2, 'dingtalk', $2 || '-shared', upper($2), 'active', $3::jsonb)`,
          [app.id, app.org, JSON.stringify({ appKey: shared, appSecret: app.secret, workNotificationAgentId: '1' })])
        const account = await query(`INSERT INTO directory_accounts
          (integration_id, provider, corp_id, external_user_id, union_id, external_key, name, is_active, updated_at)
          VALUES ($1, 'dingtalk', upper($2), $3, $3, $3, $3, true, now() + interval '2 hours') RETURNING id`,
          [app.id, app.org, `ext2-${app.org}`])
        await query("INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status) VALUES ($1, $2, 'linked')", [account.rows[0].id, user])
      }
      const tokenOf = new Map([[a2.secret, `tok-${randomUUID()}`], [b2.secret, `tok-${randomUUID()}`]])
      const requests: string[] = []
      const fetchFn: typeof fetch = async (input) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith('/gettoken')) {
          const secret = url.searchParams.get('appsecret')!
          requests.push(`token:${secret === a2.secret ? 'a2' : secret === b2.secret ? 'b2' : 'other'}`)
          return Response.json({ errcode: 0, access_token: tokenOf.get(secret) })
        }
        const token = url.searchParams.get('access_token')
        requests.push(`notice:${token === tokenOf.get(a2.secret) ? 'a2' : token === tokenOf.get(b2.secret) ? 'b2' : 'other'}`)
        return Response.json({ errcode: 0, task_id: 1, success: true, result: { deliverResults: [{ success: true }] } })
      }
      const run = (sheetId: string) => {
        const rule: AutomationRule = {
          id: 'h11-attack', name: 'h11-attack', createdAt: new Date().toISOString(), sheetId,
          trigger: { type: 'record.created', config: {} }, enabled: true, createdBy: user,
          actions: [{ type: 'send_dingtalk_person_message', config: { userIds: [user], titleTemplate: 'T', bodyTemplate: 'B' } }],
        }
        return new AutomationExecutor({ eventBus: new EventBus(), queryFn: query, fetchFn }).execute(rule, {
          eventType: 'approval.task_created', approval: { instanceId: `pending-${orgA}` },
          task: { nodeKey: 'approve', entryEpoch: 1, assigneeUserId: user }, sheetId, actorId: user,
        })
      }
      const fromA = await run(`sheet-${orgA}`)
      const fromB = await run(`sheet-${orgB}`)
      expect(fromA.status, String(fromA.error)).toBe('success')
      expect(fromB.status, String(fromB.error)).toBe('success')
      // Isolation expectation: organization B's message leaves with a token fetched for B's own
      // secret, not the one organization A's send left in the cache under the same app key.
      expect(requests).toEqual(['token:a2', 'notice:a2', 'token:b2', 'notice:b2'])
    })
  })
})
