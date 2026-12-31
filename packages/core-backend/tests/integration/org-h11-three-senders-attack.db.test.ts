/**
 * Attack suite for the three DingTalk sending paths merged from main into MO-H3+H13+H11 (7bf5c7b12a):
 *  1. Merged automation messages (personal & group) — AutomationExecutor + AutomationBatchWorker
 *  2. Approval personal notices — enqueueApprovalNotice + runApprovalPersonalNotices
 *  3. E-learning notification recheck — prepareElearningDingTalkNotification + dispatchElearningNotification
 *
 * Uses a fake fetchFn only; global fetch is hard-blocked so zero real requests can ever leave the test.
 */
import { createHash, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventBus } from '../../src/integration/events/event-bus'
import { __resetDingTalkAppAccessTokenCacheForTests, fetchDingTalkAppAccessToken } from '../../src/integrations/dingtalk/client'
import { notificationTupleFingerprint } from '../../src/integrations/dingtalk/notification-fingerprint'
import { AutomationBatchWorker } from '../../src/multitable/automation-batch-worker'
import { AutomationExecutor, type AutomationDeps } from '../../src/multitable/automation-executor'
import { writeNotificationVerification } from '../../src/notifications/verification-evidence'
import { enqueueApprovalNotice } from '../../src/services/approval-personal-enqueue'
import { runApprovalPersonalNotices } from '../../src/services/approval-personal-worker'
import { dispatchElearningNotification } from '../../src/services/elearning-notification-dispatch'
import { prepareElearningDingTalkNotification } from '../../src/services/elearning-notification-dingtalk'
import { createMigratedScratchDatabase, type MigratedScratchDatabase } from '../helpers/migrated-scratch-database'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const mode = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return { ...mode, isMultiOrgStrict: mode.isMultiOrgEnabled }
})

vi.mock('../../src/integrations/dingtalk/robot', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/integrations/dingtalk/robot')>(),
  normalizeDingTalkRobotWebhookUrl: (value: string) => value,
}))

let db: Pool
const query = (sql: string, params?: unknown[]) => db.query(sql, params)
vi.mock('../../src/db/pg', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/db/pg')>(),
  get pool() { return db },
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

// Default global fetch fails closed; only explicit fake senders or controlled stubs run.
vi.stubGlobal('fetch', async () => { throw new Error('No request may leave this test') })

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

describe.skipIf(!baseUrl)('MO-H11 three merged DingTalk senders attack suite', () => {
  let scratch: MigratedScratchDatabase
  const orgA = 'h11-3s-a'
  const orgB = 'h11-3s-b'
  const dualUser = `dual-${randomUUID().slice(0, 8)}`
  const bOnlyUser = `bonly-${randomUUID().slice(0, 8)}`
  const creatorUser = `creator-${randomUUID().slice(0, 8)}`
  const approverA = `approver-a-${randomUUID().slice(0, 8)}`
  const sheetA = 'sheet-3s-a'
  const sheetB = 'sheet-3s-b'
  const viewA = 'view-3s-a'
  const viewB = 'view-3s-b'
  const fieldA = 'fld-3s-a'
  const fieldB = 'fld-3s-b'
  const appA = { id: randomUUID(), appKey: randomUUID(), appSecret: randomUUID(), org: orgA, account: 'ext-a' }
  const appB = { id: randomUUID(), appKey: randomUUID(), appSecret: randomUUID(), org: orgB, account: 'ext-b' }
  const groupBDest = `grp-dest-b-${randomUUID().slice(0, 8)}`
  const groupBShared = randomUUID()
  const groupBPure = randomUUID()

  let requests: string[] = []
  let onTokenIssued: (() => Promise<void>) | null = null
  const secretLabels = new Map<string, string>()
  const tokenLabels = new Map<string, string>()

  const makeFetch = (): typeof fetch => async (input, init) => {
    const rawUrl = String(input)
    if (rawUrl.startsWith('fake-group://')) {
      requests.push(`group:${rawUrl}`)
      return Response.json({ errcode: 0 })
    }
    const url = new URL(rawUrl)
    if (url.pathname.endsWith('/gettoken')) {
      const secret = url.searchParams.get('appsecret') ?? ''
      const label = secretLabels.get(secret) ?? 'unknown-secret'
      const token = `tok-${label}-${randomUUID().slice(0, 8)}`
      tokenLabels.set(token, label)
      requests.push(`token:${label}`)
      if (onTokenIssued) {
        const hook = onTokenIssued
        onTokenIssued = null
        await hook()
      }
      return Response.json({ errcode: 0, access_token: token })
    }
    const token = url.searchParams.get('access_token') ?? ''
    const label = tokenLabels.get(token) ?? 'unknown-token'
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
    requests.push(`notice:${label}:${String(body.userid_list ?? '')}`)
    return Response.json({ errcode: 0, task_id: 1, success: true, result: { deliverResults: [{ success: true }] } })
  }

  const makeDeps = (fetchFn: typeof fetch): AutomationDeps => ({
    eventBus: new EventBus(),
    queryFn: query,
    fetchFn,
    transaction: async work => {
      const client = await db.connect()
      try {
        await client.query('BEGIN')
        const result = await work({ query: (text, params) => client.query(text, params) })
        await client.query('COMMIT')
        return result
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    },
  })

  const verifiedConfig = (org: string, appKey: string, appSecret: string) => {
    const corpId = org.toUpperCase()
    return {
      appKey,
      appSecret,
      corpId,
      corpName: corpId,
      appName: 'ThreeSenders',
      workNotificationAgentId: '1',
      identityVerification: {
        appKey,
        corpId,
        corpName: corpId,
        appName: 'ThreeSenders',
        source: 'admin_console',
        appCorpId: corpId,
        appCorpName: corpId,
        checkedBy: approverA,
        checkedAt: new Date().toISOString(),
      },
    }
  }

  const linkAccount = async (integrationId: string, org: string, externalId: string, userId: string) => {
    const account = await query(
      `INSERT INTO directory_accounts
         (integration_id, provider, corp_id, external_user_id, union_id, external_key, name, is_active, updated_at)
       VALUES ($1, 'dingtalk', upper($2), $3, $3, $3, $3, true, now())
       RETURNING id`,
      [integrationId, org, externalId],
    )
    await query(
      `INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status)
       VALUES ($1, $2, 'linked')`,
      [account.rows[0].id, userId],
    )
  }

  const resetEnv = () => {
    vi.stubEnv('MULTI_ORG_ENABLED', 'true')
    vi.stubEnv('RBAC_BYPASS', 'false')
    vi.stubEnv('AUTOMATION_CLASSB_OUTBOUND_ENABLED', 'false')
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'false')
    vi.stubEnv('ATTENDANCE_NOTIFICATION_DEEP_LINK_ENABLED', 'false')
    vi.stubEnv('DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED', 'true')
    vi.stubEnv('PUBLIC_APP_URL', 'https://example.invalid')
    vi.stubEnv('DINGTALK_INTERACTIVE_CARD_STREAM_ENABLED', 'false')
    vi.stubEnv('EXTERNAL_NOTIFICATION_DELIVERY_ENABLED', 'true')
    vi.stubEnv('USER_NOTIFICATION_PREFERENCES_ENABLED', 'true')
    vi.stubEnv('DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED', 'true')
    vi.stubEnv('APPROVAL_PERSONAL_DINGTALK_ENABLED', 'true')
    vi.stubEnv('APPROVAL_S1_ORG_PIN_ENABLED', 'true')
    vi.stubEnv('ELEARNING_ENABLED', 'true')
    vi.stubEnv('ELEARNING_CONTENT_ENABLED', 'true')
    vi.stubEnv('ELEARNING_NOTIFICATIONS_ENABLED', 'true')
    vi.stubEnv('ELEARNING_ASSIGNMENT_ENABLED', 'true')
    vi.stubEnv('ELEARNING_ENROLLMENT_ENABLED', 'true')
    vi.stubEnv('ELEARNING_ASSESSMENT_ENABLED', 'true')
    vi.stubEnv('ELEARNING_ONBOARDING_ENABLED', 'true')
    vi.stubEnv('ELEARNING_NOTIFICATIONS_SINCE', '2026-01-01T00:00:00.000Z')
    for (const key of ['APP_KEY', 'APP_SECRET', 'AGENT_ID', 'BASE_URL', 'CLIENT_ID', 'CLIENT_SECRET', 'NOTIFY_AGENT_ID']) {
      vi.stubEnv('DINGTALK_' + key, '')
    }
  }

  const restoreIntegrations = async () => {
    for (const app of [appA, appB]) {
      await query(
        `UPDATE directory_integrations SET status = 'active', config = $2::jsonb WHERE id = $1`,
        [app.id, JSON.stringify(verifiedConfig(app.org, app.appKey, app.appSecret))],
      )
      const corpId = app.org.toUpperCase()
      await query(
        `INSERT INTO directory_integration_capabilities
           (integration_id, bound_provider, bound_org_id, notification_enabled, notification_bound_tenant, notification_bound_app_scope, revision, created_by, updated_by)
         VALUES ($1, 'dingtalk', $2, true, $3, $4, 1, $5, $5)
         ON CONFLICT (integration_id) DO UPDATE SET
           notification_enabled = true,
           notification_bound_tenant = EXCLUDED.notification_bound_tenant,
           notification_bound_app_scope = EXCLUDED.notification_bound_app_scope,
           revision = directory_integration_capabilities.revision + 1,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
        [app.id, app.org, corpId, app.appKey, approverA],
      )
      const fp = notificationTupleFingerprint({ appKey: app.appKey, appSecret: app.appSecret, agentId: '1' })
      if (!fp.ok) throw new Error('Failed to build notification fingerprint')
      await writeNotificationVerification(db, {
        connectionId: app.id,
        provider: 'dingtalk',
        verifiedBy: approverA,
        scope: { tenant: corpId, appScope: app.appKey },
        tupleFingerprint: fp.value,
        report: { requestedLevel: 'send', reachedLevel: 'send', failure: null },
      })
    }
  }

  beforeAll(async () => {
    scratch = await createMigratedScratchDatabase(baseUrl!, 'h11three')
    db = new Pool({ connectionString: scratch.url, max: 6 })
    secretLabels.set(appA.appSecret, 'a')
    secretLabels.set(appB.appSecret, 'b')

    await query(
      `INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status)
       VALUES
         ($1, $1, $1 || '@h11.test', 'Dual User', 'x', 'user', false, true, 'activated'),
         ($2, $2, $2 || '@h11.test', 'B Only User', 'x', 'user', false, true, 'activated'),
         ($3, $3, $3 || '@h11.test', 'Creator Admin', 'x', 'admin', true, true, 'activated'),
         ($4, $4, $4 || '@h11.test', 'Approver A', 'x', 'admin', true, true, 'activated')`,
      [dualUser, bOnlyUser, creatorUser, approverA],
    )
    await query(`INSERT INTO roles (id, name) VALUES ('admin', 'Admin') ON CONFLICT DO NOTHING`)
    await query(
      `INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin'), ($2, 'admin') ON CONFLICT DO NOTHING`,
      [creatorUser, approverA],
    )
    await query(
      `INSERT INTO permissions (code, name) VALUES ('approvals:read', 'approvals:read'), ('approvals:act', 'approvals:act'), ('elearning:read', 'elearning:read'), ('multitable:read', 'multitable:read') ON CONFLICT DO NOTHING`,
    )
    await query(
      `INSERT INTO user_permissions (user_id, permission_code) VALUES
         ($1, 'approvals:read'), ($1, 'approvals:act'), ($1, 'elearning:read'), ($1, 'multitable:read'),
         ($2, 'approvals:read'), ($2, 'approvals:act'), ($2, 'elearning:read')
       ON CONFLICT DO NOTHING`,
      [dualUser, bOnlyUser],
    )

    for (const app of [appA, appB]) {
      const sheet = app === appA ? sheetA : sheetB
      const view = app === appA ? viewA : viewB
      const field = app === appA ? fieldA : fieldB
      await query(`INSERT INTO orgs (org_id, origin, status, created_by) VALUES ($1, 'auto', 'active', 'test')`, [app.org])
      await query(`INSERT INTO meta_bases (id, name, org_id, workspace_id) VALUES ($1, $1, $1, 'work')`, [app.org])
      await query(`INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)`, [sheet, app.org])
      await query(`INSERT INTO meta_views (id, sheet_id, name, type, config) VALUES ($1, $2, $1, 'grid', '{}')`, [view, sheet])
      await query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, 'Target', 'string', '{}', 1)`, [field, sheet])
      await query(
        `INSERT INTO directory_integrations (id, org_id, provider, name, corp_id, status, config)
         VALUES ($1, $2, 'dingtalk', $2, upper($2), 'active', $3::jsonb)`,
        [app.id, app.org, JSON.stringify(verifiedConfig(app.org, app.appKey, app.appSecret))],
      )
      await linkAccount(app.id, app.org, app.account, dualUser)
    }

    await query(
      `INSERT INTO user_orgs (user_id, org_id, is_active) VALUES
         ($1, $5, true), ($1, $6, true),
         ($2, $6, true),
         ($3, $5, true), ($3, $6, true),
         ($4, $5, true)`,
      [dualUser, bOnlyUser, creatorUser, approverA, orgA, orgB],
    )
    // Creator's home org is B so membershipAtHomeSql allows B destinations if owner_org_id were missed.
    await query(
      `INSERT INTO user_home_org (user_id, org_id, set_by)
       VALUES ($1, $2, 'test')
       ON CONFLICT (user_id) DO UPDATE SET org_id = EXCLUDED.org_id`,
      [creatorUser, orgB],
    )
    await query(
      `INSERT INTO dingtalk_group_destinations (id, name, webhook_url, created_by, org_id, owner_org_id, enabled)
       VALUES ($1, 'B group', $2, $3, $4, $4, true)`,
      [groupBDest, `fake-group://${groupBDest}`, creatorUser, orgB],
    )
    await query(
      `INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, 'B-shared-group', $3), ($2, 'B-pure-group', $3)`,
      [groupBShared, groupBPure, orgB],
    )
    await query(
      `INSERT INTO platform_member_group_members (group_id, user_id) VALUES ($1, $3), ($2, $4)`,
      [groupBShared, groupBPure, dualUser, bOnlyUser],
    )
    await query(
      `INSERT INTO platform_app_instances (tenant_id, workspace_id, app_id, plugin_id, instance_key, project_id, status, config_json)
       VALUES
         ($1, $1, 'elearning', 'plugin-elearning', 'primary', 'Learn A', 'active', '{"notificationsEnabled":true}'::jsonb),
         ($2, $2, 'elearning', 'plugin-elearning', 'primary', 'Learn B', 'active', '{"notificationsEnabled":true}'::jsonb)`,
      [orgA, orgB],
    )
  }, 300_000)

  beforeEach(async () => {
    requests = []
    tokenLabels.clear()
    onTokenIssued = null
    __resetDingTalkAppAccessTokenCacheForTests()
    resetEnv()
    vi.stubGlobal('fetch', async () => { throw new Error('No request may leave this test') })
    await query(`UPDATE orgs SET status = 'active' WHERE org_id IN ($1, $2)`, [orgA, orgB])
    await query(`UPDATE user_orgs SET is_active = true WHERE user_id = $1 AND org_id IN ($2, $3)`, [dualUser, orgA, orgB])
    await query(`UPDATE directory_accounts SET is_active = true WHERE integration_id IN ($1, $2)`, [appA.id, appB.id])
    await query(`UPDATE directory_account_links SET link_status = 'linked' WHERE local_user_id = $1`, [dualUser])
    await query(`DELETE FROM meta_automation_batch_delivery_rows`)
    await query(`DELETE FROM meta_automation_batch_deliveries`)
    await query(`DELETE FROM meta_automation_batch_rows`)
    await query(`DELETE FROM meta_automation_batches`)
    await query(`DELETE FROM approval_personal_notices`)
    await query(`DELETE FROM approval_assignments WHERE instance_id LIKE 'atk3s-%'`)
    await query(`DELETE FROM approval_records WHERE instance_id LIKE 'atk3s-%'`)
    await query(`DELETE FROM approval_instances WHERE id LIKE 'atk3s-%'`)
    await restoreIntegrations()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.stubGlobal('fetch', async () => { throw new Error('No request may leave this test') })
  })

  afterAll(async () => {
    await db?.end()
    await scratch?.drop()
  }, 60_000)

  const runMergedRule = async (
    sheetId: string,
    viewId: string,
    actionType: 'send_dingtalk_person_message' | 'send_dingtalk_group_message',
    config: Record<string, unknown>,
    recordData: Record<string, unknown> = {},
  ) => {
    const ruleId = randomUUID()
    const recordId = randomUUID()
    const fetchFn = makeFetch()
    const deps = makeDeps(fetchFn)
    const fullConfig = { ...config, mergeRows: { viewId, quietSeconds: 60, maxWaitSeconds: 300 } }
    await query(`INSERT INTO meta_records (id, sheet_id, version, data) VALUES ($1, $2, 1, $3::jsonb)`,
      [recordId, sheetId, JSON.stringify(recordData)])
    await query(
      `INSERT INTO automation_rules (id, sheet_id, name, trigger_type, action_type, action_config, enabled, created_by)
       VALUES ($1, $2, 'merged-atk', 'record.created', $3, $4::jsonb, true, $5)`,
      [ruleId, sheetId, actionType, JSON.stringify(fullConfig), creatorUser],
    )
    const collected = await new AutomationExecutor(deps).execute(
      {
        id: ruleId, name: 'merged-atk', enabled: true, sheetId,
        trigger: { type: 'record.created', config: {} },
        actions: [{ type: actionType, config: fullConfig }],
        createdBy: creatorUser, createdAt: new Date().toISOString(),
      },
      { sheetId, recordId, data: recordData, _eventId: ruleId },
    )
    expect(collected.steps[0], collected.error).toMatchObject({ status: 'success', output: { message: '已加入批次' } })
    await query(`UPDATE meta_automation_batches SET due_at = statement_timestamp() - interval '1 second' WHERE rule_id = $1`, [ruleId])
    await new AutomationBatchWorker(deps).scan()
    const batch = (await query(`SELECT id, status, reason, sent_count, failed_count, skipped_count FROM meta_automation_batches WHERE rule_id = $1`, [ruleId])).rows[0]
    const deliveries = (await query(`SELECT id, recipient_id, destination_id, status, reason FROM meta_automation_batch_deliveries WHERE batch_id = $1`, [batch.id])).rows
    return { ruleId, recordId, batch, deliveries }
  }

  describe('1. merged automation messages', () => {
    it('M1: fetches separate tokens per org secret when two orgs share an appKey', async () => {
      const sharedKey = randomUUID()
      for (const app of [appA, appB]) {
        await query(`UPDATE directory_integrations SET config = $2::jsonb WHERE id = $1`,
          [app.id, JSON.stringify(verifiedConfig(app.org, sharedKey, app.appSecret))])
      }
      const resA = await runMergedRule(sheetA, viewA, 'send_dingtalk_person_message', { userIds: [dualUser] })
      const resB = await runMergedRule(sheetB, viewB, 'send_dingtalk_person_message', { userIds: [dualUser] })
      expect(resA.batch.status).toBe('sent')
      expect(resB.batch.status).toBe('sent')
      expect(requests).toEqual(['token:a', 'notice:a:ext-a', 'token:b', 'notice:b:ext-b'])
    })

    it('M2: sends nothing on sheet A when recipient is linked only in B or leaves A before batch scan', async () => {
      await query(`UPDATE directory_accounts SET is_active = false WHERE integration_id = $1`, [appA.id])
      const unlinked = await runMergedRule(sheetA, viewA, 'send_dingtalk_person_message', { userIds: [dualUser] })
      expect(requests).toEqual([])
      expect(unlinked.batch).toMatchObject({ status: 'cancelled', reason: 'dingtalk_not_linked' })

      await query(`UPDATE directory_accounts SET is_active = true WHERE integration_id = $1`, [appA.id])
      const ruleId = randomUUID()
      const recordId = randomUUID()
      const fetchFn = makeFetch()
      const deps = makeDeps(fetchFn)
      const config = { userIds: [dualUser], mergeRows: { viewId: viewA, quietSeconds: 60, maxWaitSeconds: 300 } }
      await query(`INSERT INTO meta_records (id, sheet_id, version, data) VALUES ($1, $2, 1, '{}')`, [recordId, sheetA])
      await query(
        `INSERT INTO automation_rules (id, sheet_id, name, trigger_type, action_type, action_config, enabled, created_by)
         VALUES ($1, $2, 'merged-leave', 'record.created', 'send_dingtalk_person_message', $3::jsonb, true, $4)`,
        [ruleId, sheetA, JSON.stringify(config), creatorUser],
      )
      await new AutomationExecutor(deps).execute(
        {
          id: ruleId, name: 'merged-leave', enabled: true, sheetId: sheetA,
          trigger: { type: 'record.created', config: {} },
          actions: [{ type: 'send_dingtalk_person_message', config }],
          createdBy: creatorUser, createdAt: new Date().toISOString(),
        },
        { sheetId: sheetA, recordId, data: {}, _eventId: ruleId },
      )
      await query(`UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2`, [dualUser, orgA])
      await query(`UPDATE meta_automation_batches SET due_at = statement_timestamp() - interval '1 second' WHERE rule_id = $1`, [ruleId])
      await new AutomationBatchWorker(deps).scan()
      expect(requests).toEqual([])
    })

    it('M3a: blocks merged group sends from sheet A to a group destination owned by org B (static and field path)', async () => {
      const staticRes = await runMergedRule(sheetA, viewA, 'send_dingtalk_group_message', { destinationIds: [groupBDest] })
      const fieldRes = await runMergedRule(
        sheetA, viewA, 'send_dingtalk_group_message',
        { destinationIdFieldPath: fieldA },
        { [fieldA]: groupBDest },
      )
      expect(requests).toEqual([])
      expect(staticRes.batch.status).toBe('failed')
      expect(fieldRes.batch.status).toBe('failed')
    })

    it('M3b: does not persist foreign org B destination_id into org A meta_automation_batch_deliveries', async () => {
      const res = await runMergedRule(sheetA, viewA, 'send_dingtalk_group_message', { destinationIds: [groupBDest] })
      expect(requests).toEqual([])
      expect(res.deliveries.map(row => row.destination_id)).not.toContain(groupBDest)
    })

    it('M4a: does not expand org B member group in a sheet A merged personal message rule', async () => {
      const res = await runMergedRule(
        sheetA, viewA, 'send_dingtalk_person_message',
        { memberGroupIdFieldPath: fieldA },
        { [fieldA]: groupBShared },
      )
      const staticRes = await runMergedRule(
        sheetA, viewA, 'send_dingtalk_person_message',
        { memberGroupIds: [groupBShared] },
      )
      expect(requests, `fieldPath=${JSON.stringify(res.batch)} static=${JSON.stringify(staticRes.batch)}`).toEqual([])
    })

    it('M4b: refuses a pure org B member group the same way as an unknown UUID and writes no B recipient_id', async () => {
      const unknown = await runMergedRule(sheetA, viewA, 'send_dingtalk_person_message', { memberGroupIds: [randomUUID()] })
      const foreign = await runMergedRule(sheetA, viewA, 'send_dingtalk_person_message', { memberGroupIds: [groupBPure] })
      expect(requests).toEqual([])
      expect([foreign.batch.status, foreign.batch.reason, foreign.batch.skipped_count])
        .toEqual([unknown.batch.status, unknown.batch.reason, unknown.batch.skipped_count])
      expect(foreign.deliveries.map(row => row.recipient_id)).not.toContain(bOnlyUser)
    })
  })

  describe('2. approval personal notices', () => {
    const createInstanceAndRecord = async (instanceId: string, orgId: string, requesterId: string, action = 'approve') => {
      const fromStatus = action === 'remind' ? 'pending' : 'pending'
      const toStatus = action === 'remind' ? 'pending' : 'approved'
      const version = action === 'remind' ? 1 : 1
      await query(
        `INSERT INTO approval_instances (id, org_id, status, version, source_system, workflow_key, requester_snapshot)
         VALUES ($1, $2, $3, $4, 'platform', 'native', $5::jsonb)`,
        [instanceId, orgId, toStatus, version, JSON.stringify({ id: requesterId })],
      )
      const rec = await query(
        `INSERT INTO approval_records (instance_id, action, actor_id, from_status, to_status, to_version)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id::text`,
        [instanceId, action, action === 'remind' ? approverA : approverA, fromStatus, toStatus, version],
      )
      return rec.rows[0].id as string
    }

    it('A1: never falls back to org B credentials or env DingTalk creds when org A notification capability is disabled', async () => {
      vi.stubGlobal('fetch', makeFetch())
      // Positive control: before disabling org A capability, the notice sends with org A credentials.
      const ctrlId = `atk3s-a1-ctrl-${randomUUID().slice(0, 8)}`
      const ctrlRec = await createInstanceAndRecord(ctrlId, orgA, dualUser)
      await enqueueApprovalNotice(db, ctrlId, ctrlRec)
      await runApprovalPersonalNotices(db)
      expect(requests).toEqual(['token:a', 'notice:a:ext-a'])
      expect((await query(`SELECT status, reason FROM approval_personal_notices WHERE instance_id = $1`, [ctrlId])).rows)
        .toEqual([{ status: 'sent', reason: null }])
      requests = []

      vi.stubEnv('DINGTALK_APP_KEY', appB.appKey)
      vi.stubEnv('DINGTALK_APP_SECRET', appB.appSecret)
      vi.stubEnv('DINGTALK_AGENT_ID', '1')
      await query(
        `UPDATE directory_integration_capabilities
            SET notification_enabled = false,
                notification_bound_tenant = NULL,
                notification_bound_app_scope = NULL,
                revision = revision + 1,
                updated_at = now()
          WHERE integration_id = $1`,
        [appA.id],
      )
      const instanceId = `atk3s-a1-${randomUUID().slice(0, 8)}`
      const recordId = await createInstanceAndRecord(instanceId, orgA, dualUser)
      await enqueueApprovalNotice(db, instanceId, recordId)
      await runApprovalPersonalNotices(db)
      expect(requests).toEqual([])
      const rows = (await query(`SELECT status, reason FROM approval_personal_notices WHERE instance_id = $1`, [instanceId])).rows
      expect(rows).toEqual([{ status: 'skipped', reason: 'unavailable' }])
    })

    it('A2: blocks send when org A and org B active integrations share the same appKey', async () => {
      vi.stubGlobal('fetch', makeFetch())
      const sharedKey = randomUUID()
      for (const app of [appA, appB]) {
        const cfg = verifiedConfig(app.org, sharedKey, app.appSecret)
        await query(`UPDATE directory_integrations SET config = $2::jsonb WHERE id = $1`, [app.id, JSON.stringify(cfg)])
        const corpId = app.org.toUpperCase()
        await query(
          `UPDATE directory_integration_capabilities
              SET notification_bound_app_scope = $2,
                  revision = revision + 1,
                  updated_at = now()
            WHERE integration_id = $1`,
          [app.id, sharedKey],
        )
        const fp = notificationTupleFingerprint({ appKey: sharedKey, appSecret: app.appSecret, agentId: '1' })
        if (!fp.ok) throw new Error('Failed to build fingerprint')
        await writeNotificationVerification(db, {
          connectionId: app.id, provider: 'dingtalk', verifiedBy: approverA,
          scope: { tenant: corpId, appScope: sharedKey },
          tupleFingerprint: fp.value,
          report: { requestedLevel: 'send', reachedLevel: 'send', failure: null },
        })
      }
      const instanceId = `atk3s-a2-${randomUUID().slice(0, 8)}`
      const recordId = await createInstanceAndRecord(instanceId, orgA, dualUser)
      await enqueueApprovalNotice(db, instanceId, recordId)
      await runApprovalPersonalNotices(db)
      expect(requests).toEqual([])
      const rows = (await query(`SELECT status, reason FROM approval_personal_notices WHERE instance_id = $1`, [instanceId])).rows
      expect(rows).toEqual([{ status: 'skipped', reason: 'unavailable' }])
    })

    it('A3: enqueues zero notices for a pure org B requester, assignee or reminder actor on an org A instance', async () => {
      vi.stubGlobal('fetch', makeFetch())
      const i1 = `atk3s-a3-req-${randomUUID().slice(0, 8)}`
      const r1 = await createInstanceAndRecord(i1, orgA, bOnlyUser)
      await enqueueApprovalNotice(db, i1, r1)

      const i2 = `atk3s-a3-rem-${randomUUID().slice(0, 8)}`
      await query(
        `INSERT INTO approval_instances (id, org_id, status, version, source_system, workflow_key, requester_snapshot)
         VALUES ($1, $2, 'pending', 1, 'platform', 'native', $3::jsonb)`,
        [i2, orgA, JSON.stringify({ id: approverA })],
      )
      await query(
        `INSERT INTO approval_assignments (id, instance_id, assignment_type, assignee_id, is_active)
         VALUES ($1, $2, 'user', $3, true)`,
        [randomUUID(), i2, bOnlyUser],
      )
      const r2 = (await query(
        `INSERT INTO approval_records (instance_id, action, actor_id, from_status, to_status, to_version)
         VALUES ($1, 'remind', $2, 'pending', 'pending', 1) RETURNING id::text`,
        [i2, approverA],
      )).rows[0].id as string
      await enqueueApprovalNotice(db, i2, r2)

      const i3 = `atk3s-a3-act-${randomUUID().slice(0, 8)}`
      await query(
        `INSERT INTO approval_instances (id, org_id, status, version, source_system, workflow_key, requester_snapshot)
         VALUES ($1, $2, 'pending', 1, 'platform', 'native', $3::jsonb)`,
        [i3, orgA, JSON.stringify({ id: approverA })],
      )
      await query(
        `INSERT INTO approval_assignments (id, instance_id, assignment_type, assignee_id, is_active)
         VALUES ($1, $2, 'user', $3, true)`,
        [randomUUID(), i3, dualUser],
      )
      const r3 = (await query(
        `INSERT INTO approval_records (instance_id, action, actor_id, from_status, to_status, to_version)
         VALUES ($1, 'remind', $2, 'pending', 'pending', 1) RETURNING id::text`,
        [i3, bOnlyUser],
      )).rows[0].id as string
      await enqueueApprovalNotice(db, i3, r3)

      const queued = (await query(`SELECT instance_id FROM approval_personal_notices WHERE instance_id IN ($1, $2, $3)`, [i1, i2, i3])).rows
      expect(queued).toEqual([])
      await runApprovalPersonalNotices(db)
      expect(requests).toEqual([])
    })

    it('A4: skips queued org A approval notice if recipient leaves org A or org A is suspended before send', async () => {
      vi.stubGlobal('fetch', makeFetch())
      const i1 = `atk3s-a4-leave-${randomUUID().slice(0, 8)}`
      const r1 = await createInstanceAndRecord(i1, orgA, dualUser)
      await enqueueApprovalNotice(db, i1, r1)
      await query(`UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2`, [dualUser, orgA])
      await runApprovalPersonalNotices(db)
      expect((await query(`SELECT status, reason FROM approval_personal_notices WHERE instance_id = $1`, [i1])).rows)
        .toEqual([{ status: 'skipped', reason: 'ineligible' }])

      await query(`UPDATE user_orgs SET is_active = true WHERE user_id = $1 AND org_id = $2`, [dualUser, orgA])
      const i2 = `atk3s-a4-susp-${randomUUID().slice(0, 8)}`
      const r2 = await createInstanceAndRecord(i2, orgA, dualUser)
      await enqueueApprovalNotice(db, i2, r2)
      await query(`UPDATE orgs SET status = 'suspended' WHERE org_id = $1`, [orgA])
      await runApprovalPersonalNotices(db)
      expect((await query(`SELECT status, reason FROM approval_personal_notices WHERE instance_id = $1`, [i2])).rows)
        .toEqual([{ status: 'skipped', reason: 'ineligible' }])
      expect(requests).toEqual([])
    })
  })

  describe('3. e-learning notification recheck', () => {
    const seedCourseAndAssignment = async (orgId: string, learnerId: string) => {
      const [courseId, versionId, mediaId, questionId, revisionId, examId, videoItemId, examItemId, assignmentId, memberId] =
        Array.from({ length: 10 }, () => randomUUID())
      await query(`INSERT INTO elearning_courses (id, org_id, title, status, created_by) VALUES ($1, $2, 'C', 'active', $3)`,
        [courseId, orgId, approverA])
      await query(`INSERT INTO elearning_course_versions (id, org_id, course_id, version, status, title, created_by) VALUES ($1, $2, $3, 1, 'draft', 'V1', $4)`,
        [versionId, orgId, courseId, approverA])
      await query(
        `INSERT INTO elearning_media (id, org_id, storage_key, mime_type, magic_mime_type, size_bytes, sha256, duration_ms, status, created_by)
         VALUES ($1, $2, $3, 'video/mp4', 'video/mp4', 1024, $4, 10000, 'ready', $5)`,
        [mediaId, orgId, `h11-3s/${mediaId}`, 'a'.repeat(64), approverA],
      )
      await query(`INSERT INTO elearning_questions (id, org_id, created_by) VALUES ($1, $2, $3)`, [questionId, orgId, approverA])
      await query(
        `INSERT INTO elearning_question_revisions (id, org_id, question_id, revision, question_type, prompt, options, answer_key, points, created_by)
         VALUES ($1, $2, $3, 1, 'single_choice', 'Q', '[{"id":"a","text":"y"}]'::jsonb, '{"correct":["a"]}'::jsonb, 10, $4)`,
        [revisionId, orgId, questionId, approverA],
      )
      await query(`INSERT INTO elearning_exams (id, org_id, title, status, pass_score, max_attempts, created_by) VALUES ($1, $2, 'E', 'draft', 10, 3, $3)`,
        [examId, orgId, approverA])
      await query(`INSERT INTO elearning_exam_questions (org_id, exam_id, question_revision_id, position, points) VALUES ($1, $2, $3, 1, 10)`,
        [orgId, examId, revisionId])
      await query(
        `INSERT INTO elearning_course_version_items (id, org_id, course_version_id, item_type, position, media_id, exam_id, completion_policy_version, completion_threshold_bps)
         VALUES ($1, $2, $3, 'video', 1, $4, NULL, 'video-v1-90pct', 9000), ($5, $2, $3, 'exam', 2, NULL, $6, NULL, NULL)`,
        [videoItemId, orgId, versionId, mediaId, examItemId, examId],
      )
      await query(`UPDATE elearning_exams SET status = 'published', updated_at = clock_timestamp() WHERE org_id = $1 AND id = $2`, [orgId, examId])
      await query(`UPDATE elearning_course_versions SET status = 'published', updated_at = clock_timestamp() WHERE org_id = $1 AND id = $2`, [orgId, versionId])
      await query(
        `INSERT INTO elearning_assignments (id, org_id, course_version_id, source_key, request_hash, request_hash_version, deadline, assigned_by)
         VALUES ($1, $2, $3, $4, $5, 1, '2027-01-01T00:00:00.000Z', $6)`,
        [assignmentId, orgId, versionId, `h11-3s:${assignmentId}`, createHash('sha256').update(assignmentId).digest('hex'), approverA],
      )
      await query(
        `INSERT INTO elearning_assignment_members (id, org_id, assignment_id, course_version_id, user_id, source)
         VALUES ($1, $2, $3, $4, $5, 'manual')`,
        [memberId, orgId, assignmentId, versionId, learnerId],
      )
      return { courseId, versionId, assignmentId, memberId }
    }

    const strictTokenDeps = {
      fetchAccessToken: (cfg: Parameters<typeof fetchDingTalkAppAccessToken>[0]) =>
        fetchDingTalkAppAccessToken(cfg, {
          connectionAppKey: cfg.appKey,
          connectionIntegrationId: cfg.integrationId,
          connectionOrgId: cfg.orgId,
          logUpstreamMessage: false,
        }),
    }

    it('E0: default strict-mode prepareElearningDingTalkNotification fetches token with connectionOrgId', async () => {
      vi.stubGlobal('fetch', makeFetch())
      const prep = await prepareElearningDingTalkNotification(query, {
        orgId: orgA,
        recipientUserId: dualUser,
        kind: 'assignment_reminder',
      })
      expect(prep.outcome).toBe('prepared')
    })

    it('E1: isolates token cache and refuses org A sends when recipient is linked only in org B', async () => {
      const fetchFn = makeFetch()
      vi.stubGlobal('fetch', fetchFn)
      const sharedKey = randomUUID()
      for (const app of [appA, appB]) {
        await query(`UPDATE directory_integrations SET config = $2::jsonb WHERE id = $1`,
          [app.id, JSON.stringify(verifiedConfig(app.org, sharedKey, app.appSecret))])
      }
      const prepA = await prepareElearningDingTalkNotification(query, { orgId: orgA, recipientUserId: dualUser, kind: 'assignment_reminder' }, strictTokenDeps)
      expect(prepA.outcome).toBe('prepared')
      if (prepA.outcome === 'prepared') expect(await prepA.send()).toEqual({ outcome: 'sent' })

      const prepB = await prepareElearningDingTalkNotification(query, { orgId: orgB, recipientUserId: dualUser, kind: 'assignment_reminder' }, strictTokenDeps)
      expect(prepB.outcome).toBe('prepared')
      if (prepB.outcome === 'prepared') expect(await prepB.send()).toEqual({ outcome: 'sent' })

      expect(requests).toEqual(['token:a', 'notice:a:ext-a', 'token:b', 'notice:b:ext-b'])

      requests = []
      await query(`UPDATE directory_accounts SET is_active = false WHERE integration_id = $1`, [appA.id])
      const unlinked = await prepareElearningDingTalkNotification(query, { orgId: orgA, recipientUserId: dualUser, kind: 'assignment_reminder' }, strictTokenDeps)
      expect(unlinked).toEqual({ outcome: 'failed', code: 'RECIPIENT_IDENTITY_UNAVAILABLE' })
      expect(requests).toEqual([])
    })

    it('E2: beforeWorkNotificationSend blocks send after token fetch when recipient leaves A or A is suspended, and rejects B-only queued row', async () => {
      vi.stubGlobal('fetch', makeFetch())
      // (a) Leave org A right after token fetch completes (still active & linked in org B).
      onTokenIssued = async () => {
        await query(`UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2`, [dualUser, orgA])
      }
      const prepLeave = await prepareElearningDingTalkNotification(query, { orgId: orgA, recipientUserId: dualUser, kind: 'assignment_reminder' }, strictTokenDeps)
      expect(prepLeave).toEqual({ outcome: 'failed', code: 'RECIPIENT_IDENTITY_CHANGED' })
      expect(requests).toEqual(['token:a'])

      // (b) Suspend org A right after token fetch completes.
      requests = []
      await query(`UPDATE user_orgs SET is_active = true WHERE user_id = $1 AND org_id = $2`, [dualUser, orgA])
      onTokenIssued = async () => {
        await query(`UPDATE orgs SET status = 'suspended' WHERE org_id = $1`, [orgA])
      }
      const prepSusp = await prepareElearningDingTalkNotification(query, { orgId: orgA, recipientUserId: dualUser, kind: 'assignment_reminder' }, strictTokenDeps)
      expect(prepSusp).toEqual({ outcome: 'failed', code: 'ELEARNING_ORG_SUSPENDED' })
      expect(requests).toEqual(['token:a'])

      // (b2) Recipient leaves org A between prepare() and send(): beforeWorkNotificationSend blocks egress.
      requests = []
      await query(`UPDATE orgs SET status = 'active' WHERE org_id = $1`, [orgA])
      await query(`UPDATE user_orgs SET is_active = true WHERE user_id = $1 AND org_id = $2`, [dualUser, orgA])
      const prepLate = await prepareElearningDingTalkNotification(query, { orgId: orgA, recipientUserId: dualUser, kind: 'assignment_reminder' }, strictTokenDeps)
      expect(prepLate.outcome).toBe('prepared')
      await query(`UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2`, [dualUser, orgA])
      if (prepLate.outcome === 'prepared') {
        expect(await prepLate.send()).toEqual({ outcome: 'failed', code: 'RECIPIENT_IDENTITY_CHANGED' })
      }
      expect(requests).toEqual(['token:a'])

      // (c) Dispatch a queued org A delivery row pointing to bOnlyUser.
      requests = []
      await query(`UPDATE orgs SET status = 'active' WHERE org_id = $1`, [orgA])
      await query(`UPDATE user_orgs SET is_active = true WHERE user_id = $1 AND org_id = $2`, [dualUser, orgA])
      const seeded = await seedCourseAndAssignment(orgA, dualUser)
      const deliveryId = randomUUID()
      const workerId = 'atk-worker-1'
      await query(
        `INSERT INTO elearning_notification_deliveries (
           id, org_id, assignment_member_id, kind, source_key, request_hash, request_hash_version,
           recipient_role, recipient_user_id, channel, payload, due_at, next_attempt_at,
           status, attempt_count, claim_worker_id, claimed_at, claim_expires_at
         ) VALUES (
           $1, $2, $3, 'assignment_reminder', $4, $5, 1,
           'learner', $6, 'platform', '{}'::jsonb, now(), now(),
           'sending', 1, $7, now(), now() + interval '5 minutes'
         )`,
        [deliveryId, orgA, seeded.memberId, `assignment_reminder:${deliveryId}`, createHash('sha256').update(deliveryId).digest('hex'), bOnlyUser, workerId],
      )
      const dispatchDb = {
        query: (sql: string, params?: unknown[]) => query(sql, params),
        transaction: async <T>(work: (tx: { query: typeof query }) => Promise<T>): Promise<T> => {
          const client = await db.connect()
          try {
            await client.query('BEGIN')
            const out = await work({ query: (s, p) => client.query(s, p) })
            await client.query('COMMIT')
            return out
          } catch (error) {
            await client.query('ROLLBACK')
            throw error
          } finally {
            client.release()
          }
        },
      }
      const outcome = await dispatchElearningNotification(dispatchDb, {
        orgId: orgA,
        deliveryId,
        workerId,
        claimAttempt: 1,
        idempotencyKey: `delivery:${deliveryId}`,
        assignmentMemberId: seeded.memberId,
        recipientUserId: bOnlyUser,
        kind: 'assignment_reminder',
        payload: {},
      })
      expect(outcome).toEqual({ outcome: 'failed', code: 'NOTIFICATION_INELIGIBLE' })
      expect(requests).toEqual([])
    })
  })
})
