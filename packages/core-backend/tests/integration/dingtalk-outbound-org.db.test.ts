import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool, type PoolClient } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { backfillDingTalkPersonDeliveryOrgs } from '../../scripts/backfill-dingtalk-person-delivery-orgs'
import * as deliveryOrg from '../../src/db/migrations/zzzz20261229234000_dingtalk_person_delivery_org'
import type { Database } from '../../src/db/types'
import { DingTalkGroupDestinationService } from '../../src/multitable/dingtalk-group-destination-service'
import { EventBus } from '../../src/integration/events/event-bus'
import { readDingTalkApprovalCardDeliveryOrg } from '../../src/integrations/dingtalk/approval-card-deliveries'
import { __resetDingTalkAppAccessTokenCacheForTests, sendDingTalkWorkNotification } from '../../src/integrations/dingtalk/client'
import { notificationTupleFingerprint } from '../../src/integrations/dingtalk/notification-fingerprint'
import { AutomationBatchWorker } from '../../src/multitable/automation-batch-worker'
import { AutomationExecutor, type AutomationDeps, type AutomationRule } from '../../src/multitable/automation-executor'
import { listAutomationDingTalkPersonDeliveries } from '../../src/multitable/dingtalk-person-delivery-service'
import { readDingTalkPersonRecipientStatuses } from '../../src/multitable/dingtalk-person-recipient-status'
import { createRecipientResolver } from '../../src/notifications/recipient-resolver'
import { writeNotificationVerification } from '../../src/notifications/verification-evidence'
import {
  AttendanceNotificationDeliveryWorker, DINGTALK_WORK_NOTIFICATION_CHANNEL_NAME, DingTalkAttendanceDeliveryChannel,
  EMAIL_SMTP_CHANNEL_NAME, WECOM_WORK_NOTIFICATION_CHANNEL_NAME,
} from '../../src/services/AttendanceNotificationDeliveryWorker'
import { createDingTalkTodoMirrorSink, subscribeDingTalkTodoMirrorBus } from '../../src/services/dingtalk-todo-mirror-service'
import { enqueueApprovalNotice } from '../../src/services/approval-personal-enqueue'
import { startApprovalPersonalNoticeWorker } from '../../src/services/approval-personal-worker'
import { DingTalkTodoMirrorWorker } from '../../src/services/dingtalk-todo-mirror-worker'
import { DingTalkTaskDeliveryChannel } from '../../src/services/task-notification-dingtalk'
import { createMigratedScratchDatabase, type MigratedScratchDatabase } from '../helpers/migrated-scratch-database'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const mode = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return { ...mode, isMultiOrgStrict: mode.isMultiOrgEnabled }
})

vi.mock('../../src/integrations/dingtalk/robot', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/integrations/dingtalk/robot')>(),
  normalizeDingTalkRobotWebhookUrl: (value: string) => value,
}))

// The settings reader and the send transaction use the same scratch database as the executor.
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

// Every sender below gets its own fetch; whatever would use the global one fails instead of leaving the machine.
vi.stubGlobal('fetch', async () => { throw new Error('No request may leave this test') })

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

describe.skipIf(!baseUrl)('DingTalk delivery for the object organization', () => {
  let scratch: MigratedScratchDatabase
  const user = 'recipient'
  const orgA = 'outbound-a', orgB = 'outbound-b'
  const a = { id: randomUUID(), appKey: randomUUID(), appSecret: randomUUID(), org: orgA, account: 'a' }
  const b = { id: randomUUID(), appKey: randomUUID(), appSecret: randomUUID(), org: orgB, account: 'b' }
  const requests: string[] = []
  const accounts: string[] = []
  const deliveryInserts: string[] = []
  let refused = false
  /** Webhooks nobody answers at: nothing has left, and the batch tries again. */
  const silent = new Set<string>()
  const queryFn = async (sql: string, params?: unknown[]) => {
    if (sql.startsWith('INSERT INTO dingtalk_person_deliveries')) deliveryInserts.push(sql)
    const result = await query(sql, params)
    if (sql.includes('AS dingtalk_user_id')) {
      for (const row of result.rows) if (row.dingtalk_user_id) accounts.push(row.dingtalk_user_id)
    }
    return result
  }
  const fetchFn: typeof fetch = async (input, init) => {
    if (silent.has(String(input))) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
    if (input === 'test-group' || input === 'later-group') {
      requests.push('group')
      return Response.json({ errcode: 0 })
    }
    const url = new URL(String(input))
    if (url.pathname.endsWith('/gettoken')) {
      const owner = [a, b].find(app => app.appKey === url.searchParams.get('appkey') && app.appSecret === url.searchParams.get('appsecret'))
      requests.push('token-' + (owner?.account ?? 'other'))
      return Response.json({ errcode: 0, access_token: randomUUID() })
    }
    const body = JSON.parse(String(init?.body))
    if (body.userId) requests.push('interactive-' + body.userId)
    else requests.push('notice-' + body.userid_list)
    if (refused) return Response.json({ errcode: 1, errmsg: 'refused' })
    return Response.json({ errcode: 0, task_id: 1, success: true, result: { deliverResults: [{ success: true }] } })
  }

  beforeAll(async () => {
    scratch = await createMigratedScratchDatabase(baseUrl!, 'dtout')
    db = new Pool({ connectionString: scratch.url })
    await query("INSERT INTO users (id, username, password_hash, role, is_active, activation_status) VALUES ($1, $1, 'x', 'admin', true, 'activated')", [user])
    // A later link remains on the user after a move to B.
    for (const app of [b, a]) {
      await query("INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'auto', 'test')", [app.org])
      await query("INSERT INTO meta_bases (id, name, org_id, workspace_id) VALUES ($1, $1, $1, 'work')", [app.org])
      await query("INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)", ['sheet-' + app.account, app.org])
      await query(`INSERT INTO directory_integrations (id, org_id, provider, name, corp_id, status, config)
        VALUES ($1, $2, 'dingtalk', $2, upper($2), 'active', $3::jsonb)`,
      [app.id, app.org, JSON.stringify({ appKey: app.appKey, appSecret: app.appSecret, workNotificationAgentId: '1' })])
      const account = await query(`INSERT INTO directory_accounts
        (integration_id, provider, corp_id, external_user_id, union_id, external_key, name, is_active, updated_at)
        VALUES ($1, 'dingtalk', upper($2), $3, $3, $3, $3, true, now() + $4::interval) RETURNING id`,
      [app.id, app.org, app.account, app === a ? '1 hour' : '0'])
      await query(`INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status)
        VALUES ($1, $2, 'linked')`, [account.rows[0].id, user])
    }
    await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [user, orgB])
    await query(`INSERT INTO dingtalk_group_destinations (id, name, webhook_url, created_by, org_id, owner_org_id)
      VALUES ('group-b', 'group-b', 'test-group', $1, $2, $2)`, [user, orgB])
    await query(`INSERT INTO approval_instances (id, org_id, status, current_node_key)
      VALUES ('pending-a', $1, 'pending', 'approve'), ('pending-b', $2, 'pending', 'approve')`, [orgA, orgB])
  }, 300_000)

  beforeEach(() => {
    requests.length = 0
    accounts.length = 0
    deliveryInserts.length = 0
    refused = false
    silent.clear()
    __resetDingTalkAppAccessTokenCacheForTests()
    vi.stubEnv('MULTI_ORG_ENABLED', 'true')
    vi.stubEnv('RBAC_BYPASS', 'false')
    vi.stubEnv('AUTOMATION_CLASSB_OUTBOUND_ENABLED', 'false')
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'false')
    vi.stubEnv('ATTENDANCE_NOTIFICATION_DEEP_LINK_ENABLED', 'false')
    vi.stubEnv('DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED', 'true')
    vi.stubEnv('PUBLIC_APP_URL', 'https://example.invalid')
    vi.stubEnv('APPROVAL_CARD_LINK_SECRET', randomUUID())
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

  const person = 'send_dingtalk_person_message'
  const card = 'send_dingtalk_approval_card'
  const alert = 'send_dingtalk_group_message'
  function run(type: typeof person | typeof card | typeof alert, sheetId = 'sheet-b', { group = false, instanceId = 'pending-b', memberGroupIds }: { group?: boolean; instanceId?: string; memberGroupIds?: string[] } = {}) {
    const rule: AutomationRule = {
      id: 'outbound', name: 'outbound', createdAt: new Date().toISOString(), sheetId,
      trigger: { type: type === card ? 'approval.task_created' : 'record.created', config: {} }, enabled: true, createdBy: user,
      actions: [{ type, config: type === person ? { ...(memberGroupIds ? { memberGroupIds } : { userIds: [user] }), titleTemplate: 'T', bodyTemplate: 'B' }
        : group ? { destinationIds: ['group-b'], titleTemplate: 'T', bodyTemplate: 'B' } : {} }],
    }
    return new AutomationExecutor({ eventBus: new EventBus(), queryFn, fetchFn }).execute(rule, {
      eventType: 'approval.task_created', approval: { instanceId },
      task: { nodeKey: 'approve', entryEpoch: 1, assigneeUserId: user }, sheetId, actorId: user,
    })
  }

  it.each([person, alert, card] as const)('uses B’s older account and application for %s', async type => {
    const result = await run(type)
    expect.soft(accounts).toEqual(['b'])
    expect(requests, result.error).toEqual(['token-b', 'notice-b'])
    expect(result.status).toBe(type === alert ? 'failed' : 'success')
  })

  // Each place that records a personal message: the message itself, the notice about a failed alert, and the card.
  it.each([
    [person, 'sheet-b', 'success', orgB], [person, 'sheet-b', 'failed', orgB], [person, 'sheet-a', 'skipped', orgA],
    [alert, 'sheet-b', 'success', orgB], [alert, 'sheet-b', 'failed', orgB], [alert, 'sheet-a', 'skipped', orgA],
    [card, 'sheet-a', 'skipped', orgA],
  ] as const)('records the delivery of %s on %s as %s for %s', async (type, sheetId, status, orgId) => {
    refused = status === 'failed'
    await query('DELETE FROM dingtalk_person_deliveries')
    await run(type, sheetId, { instanceId: 'pending-a' })
    expect((await query('SELECT status, org_id FROM dingtalk_person_deliveries')).rows).toEqual([{ status, org_id: orgId }])
  })

  it('records a delivery without naming an organization in compatibility mode', async () => {
    vi.stubEnv('MULTI_ORG_ENABLED', 'false')
    await query('DELETE FROM dingtalk_person_deliveries')
    await run(person)
    expect(deliveryInserts).toHaveLength(1)
    expect(deliveryInserts[0]).not.toContain('org_id')
    expect((await query('SELECT status, org_id FROM dingtalk_person_deliveries')).rows).toEqual([{ status: 'success', org_id: null }])
  })

  it('lists the deliveries of the organization only: a former member by name, and somebody who never was one like an id of nobody', async () => {
    await query('DELETE FROM dingtalk_person_deliveries')
    const people = ['listed-former', 'listed-outsider']
    for (const id of people) {
      await query(`INSERT INTO users (id, username, name, email, password_hash, role, is_active, activation_status)
        VALUES ($1, $1, $1, $1 || '@example.invalid', 'x', 'user', true, 'activated')`, [id])
    }
    await query("INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ('listed-former', $1, false), ('listed-outsider', $2, true)", [orgB, orgA])
    try {
      const recipients = [user, ...people, 'listed-nobody']
      for (const [org, recipient] of [...recipients.map(id => [orgB, id]), [orgA, user]]) {
        await query(`INSERT INTO dingtalk_person_deliveries
          (id, local_user_id, dingtalk_user_id, source_type, subject, content, success, status, error_message, automation_rule_id, org_id)
          VALUES ($1::text || '-' || $2::text, $2::text, 'ding-' || $2::text, 'automation', 'T', 'B', false, 'failed', 'error of ' || $2::text, 'listed', $1::text)`, [org, recipient])
      }
      const list = async (sessionOrgId: string) => Object.fromEntries((await listAutomationDingTalkPersonDeliveries(queryFn, 'listed', 50, { sessionOrgId }))
        .map(({ id, localUserId, localUserLabel, localUserSubtitle, dingtalkUserId, errorMessage, localUserExists, localUserIsActive, localUserDingTalkLinked }) =>
          [id, { localUserId, localUserLabel, localUserSubtitle, dingtalkUserId, errorMessage, localUserExists, localUserIsActive, localUserDingTalkLinked }]))
      const ofB = await list(orgB)
      expect(Object.keys(ofB).sort()).toEqual(recipients.map(id => `${orgB}-${id}`).sort())
      expect(Object.keys(await list(orgA))).toEqual([`${orgA}-${user}`])
      const row = (id: string) => ofB[`${orgB}-${id}`]!
      expect(row(user)).toMatchObject({ dingtalkUserId: 'ding-' + user, errorMessage: 'error of ' + user })
      expect(row('listed-former')).toMatchObject({ localUserLabel: 'listed-former', dingtalkUserId: undefined, errorMessage: undefined })
      expect(JSON.stringify(row('listed-former'))).not.toMatch(/example\.invalid|ding-|error of/)
      const asNobody = JSON.parse(JSON.stringify(row('listed-outsider')).replaceAll('listed-outsider', 'listed-nobody'))
      expect(asNobody).toEqual(JSON.parse(JSON.stringify(row('listed-nobody'))))
      expect(JSON.stringify(row('listed-outsider'))).not.toMatch(/example\.invalid|ding-|error of/)
    } finally {
      await query('DELETE FROM dingtalk_person_deliveries')
      await query('DELETE FROM user_orgs WHERE user_id = ANY($1)', [people])
      await query('DELETE FROM users WHERE id = ANY($1)', [people])
    }
  })

  describe('the organization of deliveries already recorded', () => {
    const record = (id: string, rule: string | null = null, recordId: string | null = null, orgId: string | null = null) => query(
      `INSERT INTO dingtalk_person_deliveries (id, local_user_id, source_type, subject, content, automation_rule_id, record_id, org_id)
       VALUES ($1, $2, 'automation', 'T', 'B', $3, $4, $5)`, [id, user, rule, recordId, orgId])
    const recorded = async () => (await query('SELECT id, org_id FROM dingtalk_person_deliveries ORDER BY id')).rows
      .map(row => [row.id, row.org_id])

    beforeAll(async () => {
      await query("INSERT INTO automation_rules (id, sheet_id, name, trigger_type, action_type) VALUES ('rule-b', 'sheet-b', 'rule', 'record.created', 'notify')")
      await query("INSERT INTO meta_records (id, sheet_id, data) VALUES ('record-a', 'sheet-a', '{}'), ('record-b', 'sheet-b', '{}')")
    })
    beforeEach(async () => {
      await query('DELETE FROM dingtalk_person_deliveries')
      await query("DELETE FROM org_backfill_evidence WHERE table_name = 'dingtalk_person_deliveries'")
    })

    it('is filled from the rule and the record, or the one that is left, stays empty where they disagree or are gone, and is never changed', async () => {
      await record('1-rule', 'rule-b')
      await record('2-disputed', 'rule-b', 'record-a')
      await record('2-of-one-mind', 'rule-b', 'record-b')
      await record('3-record', 'deleted', 'record-a')
      await record('4-both-deleted', 'deleted', 'deleted')
      await record('5-neither')
      // Recorded while the base was in another organization.
      await record('6-other', 'rule-b', null, orgA)
      await record('7-settled', 'deleted', 'deleted', orgA)
      await record('8-decided', 'rule-b', 'record-a', orgA)
      const before = await recorded()
      expect(await backfillDingTalkPersonDeliveryOrgs(db, { batchSize: 2 })).toEqual({ eligible: 3, updated: 0, conflicting: 1, disputed: 1, unresolved: 2 })
      expect(await recorded()).toEqual(before)
      const command = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/backfill-dingtalk-person-delivery-orgs.ts', '--apply'],
        { cwd: path.resolve(__dirname, '../..'), env: { ...process.env, DATABASE_URL: scratch.url }, encoding: 'utf8' })
      expect(command.stdout.trim(), command.stderr).toBe('{"apply":true,"eligible":3,"updated":3,"conflicting":1,"disputed":1,"unresolved":2}')
      expect(await recorded()).toEqual([
        ['1-rule', orgB], ['2-disputed', null], ['2-of-one-mind', orgB], ['3-record', orgA], ['4-both-deleted', null], ['5-neither', null],
        // The message went out for the other organization, whatever its rule says today.
        ['6-other', orgA], ['7-settled', orgA], ['8-decided', orgA],
      ])
      expect(await backfillDingTalkPersonDeliveryOrgs(db, { batchSize: 2, apply: true })).toEqual({ eligible: 0, updated: 0, conflicting: 1, disputed: 1, unresolved: 2 })
      // What is left of them holds the readiness scan up in none of its checks: rules and records that are gone, moved or
      // in two organizations, and messages that say nobody.
      const { HARD_RULE_SPEC, readScanCatalog, runHardRuleCheck } = await import('../../src/org/hard-rule-scanner')
      const scan = (text: string, params?: unknown[]) => db.query(text, params)
      const catalog = await readScanCatalog(scan)
      const checks = HARD_RULE_SPEC.checks.filter(check => 'table' in check && check.table === 'dingtalk_person_deliveries')
      expect(checks.map(check => check.id).sort()).toEqual([
        'org:dingtalk_person_deliveries.org_id', 'x:dingtalk_person_deliveries.automation_rule_id', 'x:dingtalk_person_deliveries.record_id',
      ])
      const counts = await Promise.all(checks.map(async check => ({ id: check.id, ...await runHardRuleCheck(scan, HARD_RULE_SPEC, catalog, check) })))
      for (const { id, ...run } of counts) expect(run, id).toMatchObject({ state: 'ran', counts: { violations: 0, dangling: 0, unresolved: 0 } })
      expect(counts.map(run => 'counts' in run && run.counts.listed > 0).filter(Boolean)).toHaveLength(2)
    })

    const goesBack = async () => {
      const rollback = new Error('rollback')
      return new Kysely<unknown>({ dialect: new PostgresDialect({ pool: db }) }).transaction().execute(async trx => {
        await deliveryOrg.down(trx)
        await deliveryOrg.up(trx)
        throw rollback
      }).catch((error: Error & { code?: string }) => (error === rollback ? 'back and again' : `${error.code} ${error.message}`))
    }

    it.each([['the record', 'meta_records', 'record-gone'], ['the rule', 'automation_rules', 'rule-gone']])(
      'stays disputed once it was found so, also after %s is deleted, until somebody decides', async (_side, table, gone) => {
        const fill = (apply = true) => backfillDingTalkPersonDeliveryOrgs(db, { batchSize: 2, apply })
        const noted = async () => (await query(`SELECT row_id, source, org_id FROM org_backfill_evidence
          WHERE table_name = 'dingtalk_person_deliveries' ORDER BY row_id, source`)).rows
        await query("INSERT INTO automation_rules (id, sheet_id, name, trigger_type, action_type) VALUES ('rule-gone', 'sheet-b', 'rule', 'record.created', 'notify') ON CONFLICT DO NOTHING")
        await query("INSERT INTO meta_records (id, sheet_id, data) VALUES ('record-gone', 'sheet-a', '{}') ON CONFLICT DO NOTHING")
        const ids = ['1-open', '2-ruled', '3-by-hand']
        for (const id of ids) await record(id, 'rule-gone', 'record-gone')
        const disputed = { eligible: 0, updated: 0, conflicting: 0, disputed: 3, unresolved: 0 }
        expect(await fill(false)).toEqual(disputed)
        expect(await noted()).toEqual([])
        expect(await fill()).toEqual(disputed)
        const both = ids.flatMap(id => [{ row_id: id, source: 'record', org_id: orgA }, { row_id: id, source: 'rule', org_id: orgB }])
        expect(await noted()).toEqual(both)

        await query(`DELETE FROM ${table} WHERE id = $1`, [gone])
        expect(await fill()).toEqual(disputed)
        expect(await recorded()).toEqual(ids.map(id => [id, null]))
        expect(await noted()).toEqual(both)
        // Neither does taking the column off and putting it back forget the dispute.
        expect(await goesBack()).toBe('back and again')

        await query(`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by)
          VALUES ('dingtalk_person_deliveries', '2-ruled', $1, 'owner', 'disposition', 'test')`, [orgB])
        await query("UPDATE dingtalk_person_deliveries SET org_id = $1 WHERE id = '3-by-hand'", [orgA])
        expect(await fill()).toEqual({ ...disputed, eligible: 1, updated: 1, disputed: 1 })
        expect(await recorded()).toEqual([['1-open', null], ['2-ruled', orgB], ['3-by-hand', orgA]])
        // The fill could say the ruling again, but not what was written by hand.
        expect(await goesBack()).toMatch(/^55000 .*cannot be derived again$/)
        await query("DELETE FROM dingtalk_person_deliveries WHERE id = '3-by-hand'")
        expect(await goesBack()).toBe('back and again')
      })

    it('goes back only while the fill could say the same again', async () => {
      await record('1-rule', 'rule-b', null, orgB)
      await record('2-record', 'deleted', 'record-a', orgA)
      await record('3-nobodys', 'deleted', 'deleted')
      expect(await goesBack()).toBe('back and again')
      for (const [rule, about, org] of [['deleted', null, orgA], ['rule-b', null, orgA], ['rule-b', 'record-a', orgA], ['rule-b', 'record-a', orgB]] as const) {
        await record('4-lost', rule, about, org)
        expect(await goesBack()).toMatch(/^55000 .*cannot be derived again$/)
        await query("DELETE FROM dingtalk_person_deliveries WHERE id = '4-lost'")
      }
    })

    it('never holds up the switch, which freezes it and refuses a new delivery without one', async () => {
      await record('known', 'rule-b', null, orgB)
      const rollback = new Error('rollback')
      await new Kysely<unknown>({ dialect: new PostgresDialect({ pool: db }) }).transaction().execute(async trx => {
        const rows = async () => (await sql`SELECT to_jsonb(d) ->> 'org_id' AS org_id FROM dingtalk_person_deliveries d`.execute(trx)).rows
        const refusal = async (work: () => Promise<unknown>) => {
          await sql`SAVEPOINT attempt`.execute(trx)
          const error = await work().then(() => undefined, (failed: { code?: string; constraint?: string }) => failed)
          await sql`ROLLBACK TO attempt`.execute(trx)
          return error?.constraint ?? error?.code
        }
        await deliveryOrg.down(trx)
        await deliveryOrg.up(trx)
        // The row is still there; the fill can say again whose it is.
        expect(await rows()).toEqual([{ org_id: null }])
        await sql`UPDATE org_isolation_rules SET mode = 'closed' WHERE rule = 'registry'`.execute(trx)
        await sql`UPDATE org_isolation_rules SET mode = 'enforcing' WHERE rule IN ('single_home', 'directory_sources')`.execute(trx)
        await sql`UPDATE org_isolation_rules SET mode = 'enforcing' WHERE rule = 'isolation'`.execute(trx)
        expect.soft(await refusal(() => sql`UPDATE dingtalk_person_deliveries SET org_id = ${orgB}`.execute(trx))).toBe('org_id_immutable')
        const add = (orgId: string | null) => sql`INSERT INTO dingtalk_person_deliveries
          (id, local_user_id, source_type, subject, content, org_id) VALUES ('new', ${user}, 'automation', 'T', 'B', ${orgId})`.execute(trx)
        expect.soft(await refusal(() => add(null))).toBe('org_id_required')
        expect.soft(await refusal(() => add('unregistered'))).toBe('dingtalk_person_deliveries_org_id_fkey')
        expect.soft(await refusal(() => add(orgB))).toBeUndefined()
        expect.soft(await refusal(() => deliveryOrg.down(trx))).toBe('55000')
        throw rollback
      }).catch(error => { if (error !== rollback) throw error })
    })
  })

  it('refuses a card whose approval belongs to another organization before writing the delivery', async () => {
    const ledger = async () => (await query('SELECT id FROM dingtalk_approval_card_deliveries ORDER BY id')).rows
    const before = await ledger()
    // The assignee can be reached in the organization of the sheet; only the approval is foreign.
    const foreign = await run(card, 'sheet-b', { instanceId: 'pending-a' })
    expect.soft(requests).toEqual([])
    expect.soft(foreign.error).toBe((await run(card, 'sheet-b', { instanceId: 'absent' })).error)
    expect(await ledger()).toEqual(before)
  })

  it('uses the stored application for the matching Stream integration', async () => {
    vi.stubEnv('DINGTALK_INTERACTIVE_CARD_STREAM_ENABLED', 'true')
    vi.stubEnv('DINGTALK_INTERACTIVE_CARD_STREAM_INTEGRATION_ID', b.id)
    vi.stubEnv('DINGTALK_INTERACTIVE_CARD_CLIENT_ID', b.appKey)
    vi.stubEnv('DINGTALK_INTERACTIVE_CARD_CLIENT_SECRET', randomUUID())
    vi.stubEnv('DINGTALK_INTERACTIVE_CARD_TEMPLATE_ID', randomUUID())
    await run(card)
    expect(requests).toEqual(['token-b', 'interactive-b'])
    const delivery = await query("SELECT id FROM dingtalk_approval_card_deliveries WHERE delivery_kind = 'interactive_card'")
    const id = delivery.rows[0].id
    expect(await readDingTalkApprovalCardDeliveryOrg(query, id, b.id)).toBe(orgB)
    expect(await readDingTalkApprovalCardDeliveryOrg(query, id, a.id)).toBeNull()
    await query('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [user])
    try {
      expect(await readDingTalkApprovalCardDeliveryOrg(query, id, b.id)).toBeNull()
    } finally {
      await query('UPDATE user_orgs SET is_active = true WHERE user_id = $1', [user])
    }
  })

  it('refuses a nonmember even with a local account and admin privileges, and a sheet without an organization', async () => {
    await run(person, 'sheet-a')
    await run(alert, 'absent')
    expect.soft(accounts).toEqual([])
    expect(requests).toEqual([])
  })

  it('shows no usable link and sends nothing when only the foreign account is active', async () => {
    await query("UPDATE directory_integrations SET status = 'disabled', sync_enabled = false WHERE id = $1", [b.id])
    try {
      const status = await readDingTalkPersonRecipientStatuses(query, [user], { authenticatedTenantId: orgB })
      expect.soft(status).toEqual([{ userId: user, active: true, exists: true, dingtalkLinked: false }])
      await run(person)
      expect(requests).toEqual([])
    } finally {
      await query("UPDATE directory_integrations SET status = 'active' WHERE id = $1", [b.id])
    }
  })

  it('writes to nobody through an account of another enterprise or an enterprise that another organization holds', async () => {
    const setEnterprise = async (owner: string, ...tables: string[]) => {
      for (const table of tables) {
        await query(`UPDATE ${table} SET corp_id = upper($2) WHERE ${table === 'directory_accounts' ? 'integration_id' : 'id'} = $1`, [a.id, owner])
      }
    }
    const send = async () => {
      requests.length = 0
      await run(person, 'sheet-a')
      return [...requests]
    }
    await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [user, orgA])
    try {
      expect.soft(await send()).toEqual(['token-a', 'notice-a'])
      await setEnterprise(orgB, 'directory_accounts')
      expect.soft(await send()).toEqual([])
      // B bound this enterprise first, so the connection of A comes second for it.
      await setEnterprise(orgB, 'directory_integrations')
      expect.soft(await send()).toEqual([])
    } finally {
      await setEnterprise(orgA, 'directory_integrations', 'directory_accounts')
      await query('DELETE FROM user_orgs WHERE user_id = $1 AND org_id = $2', [user, orgA])
    }
  })

  it('withdraws the directory target and stops messages when the organization is suspended', async () => {
    const resolver = createRecipientResolver({ isActiveOrgMembers: async () => new Set([user]) })
    const resolve = () => resolver.deriveDefaultTarget(db, { orgId: orgB, userId: user, connectionId: b.id })
    expect((await resolve()).ok).toBe(true)
    await query("UPDATE orgs SET status = 'suspended' WHERE org_id = $1", [orgB])
    try {
      expect.soft((await resolve()).ok).toBe(false)
      await run(person)
      expect(requests).toEqual([])
    } finally {
      await query("UPDATE orgs SET status = 'active' WHERE org_id = $1", [orgB])
    }
  })

  it('treats a suspended organization like one without a connection, so its deliveries wait', async () => {
    const sent: unknown[] = []
    const accept = async (...call: unknown[]) => {
      const config = call.at(-1) as { orgId?: string; integrationId?: string }
      sent.push([config.orgId, config.integrationId])
      return { taskId: '1', raw: {} }
    }
    const attendance = new DingTalkAttendanceDeliveryChannel({ query, fetchAccessToken: async () => 'issued', sendWorkNotification: accept })
    const notice = () => attendance.send({
      id: 'delivery', orgId: orgB, recipientUserId: user, recipientRole: 'employee', sourceType: 'reminder', sourceKey: 'reminder',
      sourceId: null, channel: 'dingtalk', payload: {},
    })
    const task = () => new DingTalkTaskDeliveryChannel({ query }).prepare({ orgId: orgB, recipientUserId: user, deliveryId: 'delivery' })
    const todos = new DingTalkTodoMirrorWorker({
      query, fetchAccessToken: async () => 'issued', resolveOperatorUnionId: async () => 'operator', createTodoTask: accept,
    })
    await query(`INSERT INTO dingtalk_todo_mirrors (org_id, instance_id, node_key, recipient_user_id, source_key, next_attempt_at)
      VALUES ($1, 'pending-b', 'approve', $2, 'seat', now() - interval '1 minute')`, [orgB, user])
    await query("UPDATE orgs SET status = 'suspended' WHERE org_id = $1", [orgB])
    try {
      expect.soft(await notice()).toEqual({ ok: false, retryable: true, error: 'dingtalk_org_integration_inactive' })
      expect.soft(await task()).toMatchObject({ ok: false, result: { error: 'dingtalk_org_integration_inactive' } })
      expect.soft(await todos.runBatch()).toMatchObject({ claimed: 1, retrying: 1 })
    } finally {
      await query("UPDATE orgs SET status = 'active' WHERE org_id = $1", [orgB])
    }
    expect(sent).toEqual([])
    await query("UPDATE dingtalk_todo_mirrors SET next_attempt_at = now() - interval '1 minute'")
    expect(await notice()).toEqual({ ok: true })
    expect(await todos.runBatch()).toMatchObject({ claimed: 1, created: 1 })
    expect(sent).toEqual([[orgB, b.id], [orgB, b.id]])
  })

  const queueTodo = async (orgId: string, instanceId: string) => {
    await query('DELETE FROM dingtalk_todo_mirrors')
    await query(`INSERT INTO dingtalk_todo_mirrors (org_id, instance_id, node_key, recipient_user_id, source_key, next_attempt_at)
      VALUES ($1, $2, 'approve', $3, 'seat', now() - interval '1 minute')`, [orgId, instanceId, user])
  }
  it('re-reads the approval organization and template at enqueue and delivery, without trusting event or queued display fields', async () => {
    const own = randomUUID(), foreign = randomUUID()
    const sent: string[] = []
    const token = vi.fn(async () => 'issued')
    const todos = new DingTalkTodoMirrorWorker({
      query, fetchAccessToken: token, resolveOperatorUnionId: async () => 'operator',
      createTodoTask: async (_token, _operator, task) => { sent.push(task.subject); return { taskId: '1', raw: {} } },
      completeTodoTask: async () => { sent.push('completed') },
    })
    await query(`INSERT INTO approval_templates (id, name, key, org_id, org_attribution) VALUES
      ($1, 'Local template', 'local-todo', $2, 'org'), ($3, 'Foreign template', 'foreign-todo', $4, 'org')`, [own, orgB, foreign, orgA])
    await query(`INSERT INTO approval_instances (id, org_id, status, template_id, request_no)
      VALUES ('todo-owned', $1, 'pending', $2, 'LOCAL-REQUEST'), ('todo-bad-template', $1, 'pending', $3, NULL)`, [orgB, own, foreign])
    await query(`INSERT INTO approval_assignments (instance_id, assignment_type, assignee_id, node_key, is_active)
      VALUES ('todo-owned', 'user', $1, 'approve', true)`, [user])
    try {
      // A queue row for a different approval, a mismatched template on the instance, and a stale queue reference.
      for (const [id, template, completing] of [
        ['pending-a', null, false], ['pending-a', null, true], ['todo-bad-template', foreign, false], ['todo-owned', foreign, false],
      ] as const) {
        await queueTodo(orgB, id)
        await query(`UPDATE dingtalk_todo_mirrors SET template_id = $1, request_no = 'OTHER-REQUEST'`, [template])
        if (completing) await query(`UPDATE dingtalk_todo_mirrors SET status = 'completing', dingtalk_task_id = '1', integration_id = $1`, [b.id])
        expect(await todos.runBatch(), id).toMatchObject({ claimed: 1, skipped: 1 })
        expect(sent).toEqual([])
        expect(token).not.toHaveBeenCalled()
      }

      const bus = new EventBus()
      const failed = vi.fn()
      const subscription = subscribeDingTalkTodoMirrorBus(bus, createDingTalkTodoMirrorSink(query, {
        env: { DINGTALK_TODO_MIRROR_ENABLED: 'true' },
      }), failed)
      const enqueue = async (instanceId: string) => {
        bus.publish('approval.task_created', {
          version: 1, eventType: 'approval.task_created', eventId: 'seat-local', source: 'approval-product',
          occurredAt: '2026-09-16T00:00:00.000Z', requester: { id: 'requester' },
          approval: { instanceId, templateId: foreign, requestNo: 'OTHER-REQUEST', templateVersionId: null,
            publishedDefinitionId: null, businessKey: null, workflowKey: null },
          task: { nodeKey: 'approve', entryEpoch: null, assigneeUserId: user, sourceStep: 1 },
        })
        await subscription.drain()
        expect(failed).not.toHaveBeenCalled()
      }
      await query('DELETE FROM dingtalk_todo_mirrors')
      await enqueue('todo-bad-template')
      expect((await query('SELECT 1 FROM dingtalk_todo_mirrors')).rows).toEqual([])
      await enqueue('todo-owned')
      expect((await query('SELECT request_no, template_id, org_id FROM dingtalk_todo_mirrors')).rows)
        .toEqual([{ request_no: 'LOCAL-REQUEST', template_id: own, org_id: orgB }])
      await query(`UPDATE dingtalk_todo_mirrors SET request_no = 'STALE-REQUEST', next_attempt_at = now() - interval '1 minute'`)
      expect(await todos.runBatch()).toMatchObject({ claimed: 1, created: 1 })
      expect(sent).toEqual([expect.stringContaining('Local template LOCAL-REQUEST')])
      // Completion is routed by the approval, too. Keep a stale row from a different organization untouched.
      await query(`INSERT INTO dingtalk_todo_mirrors (org_id, instance_id, node_key, recipient_user_id, source_key)
        VALUES ($1, 'todo-owned', 'approve', $2, 'old-seat')`, [orgA, user])
      bus.publish('approval.approved', { eventType: 'approval.approved', approval: { instanceId: 'todo-owned' } })
      await subscription.drain()
      subscription.detach()
      expect(failed).not.toHaveBeenCalled()
      expect((await query('SELECT org_id, status FROM dingtalk_todo_mirrors ORDER BY org_id')).rows)
        .toEqual([{ org_id: orgA, status: 'pending' }, { org_id: orgB, status: 'completing' }])
    } finally {
      await query('DELETE FROM dingtalk_todo_mirrors')
      await query(`DELETE FROM approval_instances WHERE id IN ('todo-owned', 'todo-bad-template')`)
      await query(`DELETE FROM approval_templates WHERE id IN ($1, $2)`, [own, foreign])
    }
  })

  it('runs the scheduled reminder and digest only for active organization members and local sources', async () => {
    const { runTaskDailyDigestScan, runTaskReminderScan, startTaskScheduler, stopTaskScheduler } =
      await import('../../src/services/task-scheduler')
    const { insertTaskNotificationDeliveries } = await import('../../src/services/task-notification-producer')
    const { findActiveOrgMembers } = await import('../../src/services/task-org-members')
    const { planTaskReminderDeliveries, planTaskListEventDeliveries, planTaskDailyDigestDelivery } =
      await import('../../src/tasks/task-notifications')
    const flags = { TASKS_ENABLED: 'true', TASKS_SCHEDULER_ENABLED: 'true' }
    // Start the real timer with external channels off. Exercise the jobs separately on a fixed synthetic clock.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const scheduler = startTaskScheduler({ env: flags, pool: db as never })!
      const tick = vi.spyOn(scheduler, 'runTick')
      vi.advanceTimersToNextTimer()
      expect(tick).toHaveBeenCalledOnce()
      await tick.mock.results[0]!.value
    } finally {
      await stopTaskScheduler()
      vi.useRealTimers()
    }

    const env = { ...flags, TASKS_NOTIFICATION_DELIVERY_WORKER_ENABLED: 'true', TASKS_NOTIFICATION_DINGTALK_WORK_NOTIFICATION_ENABLED: 'true' }
    const now = new Date('2031-04-01T01:30:00.000Z'), due = new Date(now.getTime() - 600_000)
    const ctx = { now: () => now, stopping: () => false, leaderLost: () => false }
    const client = await db.connect()
    await client.query('BEGIN')
    try {
      const read = client.query.bind(client)
      for (const org of [orgA, orgB]) {
        const taskId = `task-${org}`
        await read(`INSERT INTO task_lists (id, org_id, name, created_by) VALUES ($1, $2, 'test', $3)`, [`list-${org}`, org, user])
        await read(`INSERT INTO tasks (id, org_id, title, created_by, remind_at) VALUES ($1, $2, 'test', $3, $4)`, [taskId, org, user, due])
        await read(`INSERT INTO task_events (id, task_id, actor_id, event_type, occurred_at)
          VALUES ($1, $2, $3, 'remind_changed', $4)`, [`event-${org}`, taskId, user, new Date(due.getTime() - 60_000)])
        await read(`INSERT INTO task_user_settings (user_id, org_id, daily_reminder_enabled, time_zone)
          VALUES ($1, $2, true, 'Asia/Shanghai')`, [user, org])
      }
      const scan = async () => {
        await read('DELETE FROM task_notification_deliveries')
        await runTaskReminderScan(ctx, { env, query: read })
        await runTaskDailyDigestScan(ctx, { env, query: read })
        return (await read('SELECT org_id, source_type, recipient_user_id FROM task_notification_deliveries ORDER BY source_type')).rows
      }
      const expected = ['task_daily', 'task_reminder'].map(source_type => ({ org_id: orgB, source_type, recipient_user_id: user }))
      expect(await scan()).toEqual(expected)
      const foreign = planTaskReminderDeliveries({
        orgId: orgB, taskId: `task-${orgA}`, creatorId: user, remindAt: due, assignees: [], channels: ['dingtalk_work_notification'],
      })
      expect(foreign).toHaveLength(1)
      expect(await insertTaskNotificationDeliveries(client, foreign)).toBe(0)
      const listPlans = (org: string) => planTaskListEventDeliveries({
        orgId: orgB, listId: `list-${org}`, listCreatorId: user, actorId: 'archiver', event: 'archived',
        eventId: 'planned-event', channels: ['dingtalk_work_notification'],
      })
      const daily = planTaskDailyDigestDelivery({
        orgId: orgB, userId: user, date: '2031-04-02', timeZone: 'Asia/Shanghai', channels: ['dingtalk_work_notification'],
      })
      expect(await insertTaskNotificationDeliveries(client, listPlans(orgA))).toBe(0)
      expect(await insertTaskNotificationDeliveries(client, daily.map(plan => ({ ...plan, sourceId: 'other' })))).toBe(0)
      // Retain the same plans through suspension, membership withdrawal and a move to another home.
      const delayed = () => insertTaskNotificationDeliveries(client, [...listPlans(orgB), ...daily])
      expect(await delayed()).toBe(2)
      await read("UPDATE orgs SET status = 'suspended' WHERE org_id = $1", [orgB])
      expect(await scan()).toEqual([])
      expect(await delayed()).toBe(0)
      await read("UPDATE orgs SET status = 'active' WHERE org_id = $1", [orgB])
      expect(await scan()).toEqual(expected)
      expect(await delayed()).toBe(2)
      await read('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [user])
      expect(await scan()).toEqual([])
      expect(await delayed()).toBe(0)
      await read('UPDATE user_orgs SET is_active = true WHERE user_id = $1', [user])
      // A stale active membership is not the user's home. Test with invalid historical data in this transaction only.
      await read('SET LOCAL session_replication_role = replica')
      await read("UPDATE org_isolation_rules SET mode = 'enforcing' WHERE rule = 'single_home'")
      await read('DELETE FROM user_home_org WHERE user_id = $1', [user])
      await read("INSERT INTO user_home_org (user_id, org_id, set_by) VALUES ($1, $2, 'test')", [user, orgA])
      await read('SET LOCAL session_replication_role = origin')
      expect(await findActiveOrgMembers(client, orgB, [user])).toEqual(new Set())
      expect(await scan()).toEqual([])
      expect(await delayed()).toBe(0)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  const queueNotices = async (orgId: string, channels: readonly string[]) => {
    await query('DELETE FROM attendance_notification_deliveries')
    await query(`INSERT INTO attendance_notification_deliveries
        (org_id, source_type, source_key, recipient_user_id, recipient_role, channel, next_attempt_at)
      SELECT $1, 'reminder', channel, $2, 'employee', channel, now() - interval '1 minute' FROM unnest($3::text[]) channel`,
    [orgId, user, channels])
  }

  // The accounts in both directories are linked and active; the person is a member of B only.
  it.each([
    [orgA, 'pending-a', { skipped: 1 }, { skipped: 2 }, []],
    [orgB, 'pending-b', { created: 1 }, { sent: 2 }, ['b', DINGTALK_WORK_NOTIFICATION_CHANNEL_NAME, WECOM_WORK_NOTIFICATION_CHANNEL_NAME]],
  ] as const)('sends a to-do and the attendance notices of %s to a member only', async (orgId, instanceId, todo, notice, expected) => {
    const sent: string[] = []
    const todos = new DingTalkTodoMirrorWorker({
      query, fetchAccessToken: async () => 'issued', resolveOperatorUnionId: async () => 'operator',
      createTodoTask: async (_token, _operator, task) => { sent.push(...task.executorUnionIds); return { taskId: '1', raw: {} } },
    })
    const channels = [DINGTALK_WORK_NOTIFICATION_CHANNEL_NAME, WECOM_WORK_NOTIFICATION_CHANNEL_NAME]
    const notices = new AttendanceNotificationDeliveryWorker({
      enforceSessionOrg: false, query, quietHours: null,
      channels: channels.map(name => ({ name, send: async () => { sent.push(name); return { ok: true as const } } })),
    })
    await queueTodo(orgId, instanceId)
    await queueNotices(orgId, channels)
    expect.soft(await todos.runBatch()).toMatchObject({ claimed: 1, ...todo })
    expect.soft(await notices.runBatch()).toMatchObject({ claimed: 2, ...notice })
    expect.soft([...sent].sort()).toEqual([...expected].sort())
    if (orgId !== orgA) return
    // Without the account the identity they signed in with in A would name them.
    await query('UPDATE directory_accounts SET is_active = false WHERE integration_id = $1', [a.id])
    await query(`INSERT INTO user_external_identities (provider, external_key, provider_union_id, corp_id, local_user_id)
      VALUES ('dingtalk', 'identity-a', 'identity-a', upper($1), $2)`, [orgA, user])
    try {
      await queueTodo(orgId, instanceId)
      expect.soft(await todos.runBatch()).toMatchObject({ claimed: 1, skipped: 1 })
      expect(sent).toEqual([])
    } finally {
      await query('DELETE FROM user_external_identities WHERE local_user_id = $1', [user])
      await query('UPDATE directory_accounts SET is_active = true WHERE integration_id = $1', [a.id])
    }
  })

  it('keeps the attendance notices of a suspended organization on every channel until it is active again', async () => {
    const sent: string[] = []
    const channels = [DINGTALK_WORK_NOTIFICATION_CHANNEL_NAME, WECOM_WORK_NOTIFICATION_CHANNEL_NAME, EMAIL_SMTP_CHANNEL_NAME]
    const worker = (maxAttempts?: number, run: typeof query = query) => new AttendanceNotificationDeliveryWorker({
      enforceSessionOrg: false, query: run, quietHours: null, maxAttempts,
      channels: channels.map(name => ({ name, send: async () => { sent.push(name); return { ok: true as const } } })),
    })
    const due = () => query("UPDATE attendance_notification_deliveries SET next_attempt_at = now() - interval '1 minute'")
    const outcomes = async () => (await query('SELECT DISTINCT status, last_error FROM attendance_notification_deliveries')).rows
    await queueNotices(orgB, channels)
    await query("UPDATE orgs SET status = 'suspended' WHERE org_id = $1", [orgB])
    try {
      expect.soft(await worker().runBatch()).toMatchObject({ claimed: 3, retrying: 3 })
      await due()
      expect.soft(await worker(2).runBatch()).toMatchObject({ claimed: 3, failed: 3 })
      expect.soft(await outcomes()).toEqual([{ status: 'failed', last_error: 'attendance_org_not_active' }])
    } finally {
      await query("UPDATE orgs SET status = 'active' WHERE org_id = $1", [orgB])
    }
    await queueNotices(orgB, channels)
    // An answer that does not come is no permission.
    const unanswered: typeof query = (text, params) => text.includes('FROM orgs') ? Promise.reject(new Error('unavailable')) : query(text, params)
    expect.soft(await worker(undefined, unanswered).runBatch()).toMatchObject({ claimed: 3, retrying: 3 })
    expect(sent).toEqual([])
    await due()
    expect(await worker().runBatch()).toMatchObject({ claimed: 3, sent: 3 })
    expect([...sent].sort()).toEqual([...channels].sort())
  })

  it.each([true, false])('names the connection of a to-do from its request on in strict mode only (%s)', async strict => {
    vi.stubEnv('MULTI_ORG_ENABLED', String(strict))
    await query('DELETE FROM dingtalk_todo_mirrors')
    await query(`INSERT INTO dingtalk_todo_mirrors (org_id, instance_id, node_key, recipient_user_id, source_key, next_attempt_at)
      VALUES ($1, 'pending-b', 'approve', $2, 'seat', now() - interval '1 minute')`, [orgB, user])
    const connection = async () => (await query('SELECT integration_id FROM dingtalk_todo_mirrors')).rows[0].integration_id
    const open: unknown[] = []
    const todos = new DingTalkTodoMirrorWorker({
      query, fetchAccessToken: async () => 'issued', resolveOperatorUnionId: async () => 'operator',
      createTodoTask: async () => {
        open.push(await connection())
        if (open.length === 1) throw new Error('busy')
        return { taskId: '1', raw: {} }
      },
    })
    expect(await todos.runBatch()).toMatchObject({ claimed: 1, retrying: 1 })
    // No to-do was made, so the row that waits for its next attempt holds no connection.
    expect(await connection()).toBeNull()
    await query("UPDATE dingtalk_todo_mirrors SET next_attempt_at = now() - interval '1 minute'")
    expect(await todos.runBatch()).toMatchObject({ claimed: 1, created: 1 })
    expect(open).toEqual(strict ? [b.id, b.id] : [null, null])
    expect(await connection()).toBe(b.id)
  })

  it('sends a group message only while the destination owner is active', async () => {
    const groups = new DingTalkGroupDestinationService(new Kysely<Database>({ dialect: new PostgresDialect({ pool: db }) }), fetchFn)
    const notify = () => groups.sendToDestination('group-b', { tenantId: orgB })
    const manual = () => groups.testSend('group-b', user, {}, undefined, orgB, orgB)
    await notify()
    await manual()
    await run(alert, 'sheet-b', { group: true })
    expect(requests).toEqual(['group', 'group', 'group'])
    requests.length = 0
    await query("UPDATE orgs SET status = 'suspended' WHERE org_id = $1", [orgB])
    try {
      await expect.soft(notify()).rejects.toThrow('Destination not found')
      await expect.soft(manual()).rejects.toThrow('Destination not found')
      const destination = await query("SELECT last_test_status FROM dingtalk_group_destinations WHERE id = 'group-b'")
      expect.soft(destination.rows[0].last_test_status).toBe('success')
      await run(alert, 'sheet-b', { group: true })
      expect(requests).toEqual([])
    } finally {
      await query("UPDATE orgs SET status = 'active' WHERE org_id = $1", [orgB])
    }
  })

  it('waits for a command on the connection without holding its enterprise source', async () => {
    const command = await db.connect()
    let sending: ReturnType<typeof run> | undefined
    try {
      await command.query('BEGIN')
      await command.query('SELECT id FROM directory_integrations WHERE id = $1 FOR UPDATE', [b.id])
      sending = run(person)
      await vi.waitFor(async () => {
        const waiting = await query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")
        expect(waiting.rows).toHaveLength(1)
      }, { timeout: 10_000 })
      const source = await command.query('SELECT id FROM org_directory_sources WHERE org_id = $1 FOR UPDATE NOWAIT', [orgB])
      expect(source.rows).toHaveLength(1)
    } finally {
      await command.query('ROLLBACK')
      command.release()
      await sending
    }
    expect(requests).toEqual(['token-b', 'notice-b'])
  })

  /** While this says so, the process that sends merged messages is gone: it reaches the database in no further transaction. */
  let gone: (() => boolean) | undefined

  /** One merged message of a rule on a sheet, collected from one record and sent: what left, and what is kept of it. */
  async function merged(sheetId: string, type: typeof person | typeof alert, sources: Record<string, unknown>, data: Record<string, unknown> = {}, then?: (again: (attempts?: number) => Promise<void>, outcome: () => Promise<object>) => Promise<void>) {
    const [ruleId, viewId, recordId] = [randomUUID(), randomUUID(), randomUUID()]
    const deps: AutomationDeps = {
      eventBus: new EventBus(), queryFn, fetchFn,
      transaction: async work => {
        if (gone?.()) throw new Error('the process is gone')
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
    }
    const config = { ...sources, mergeRows: { viewId, quietSeconds: 60, maxWaitSeconds: 300 } }
    await query("INSERT INTO meta_views (id, sheet_id, name, type, config) VALUES ($1, $2, $1, 'grid', '{}')", [viewId, sheetId])
    await query('INSERT INTO meta_records (id, sheet_id, version, data) VALUES ($1, $2, 1, $3)', [recordId, sheetId, data])
    await query(`INSERT INTO automation_rules (id, sheet_id, name, trigger_type, action_type, action_config, enabled, created_by)
      VALUES ($1, $2, 'merged', 'record.created', $3, $4, true, $5)`, [ruleId, sheetId, type, JSON.stringify(config), user])
    const collected = await new AutomationExecutor(deps).execute({
      id: ruleId, name: 'merged', enabled: true, sheetId, trigger: { type: 'record.created', config: {} },
      actions: [{ type, config }], createdBy: user, createdAt: new Date().toISOString(),
    }, { sheetId, recordId, data, _eventId: ruleId })
    expect(collected.steps[0], collected.error).toMatchObject({ status: 'success', output: { message: '已加入批次' } })
    const before = requests.length
    await query("UPDATE meta_automation_batches SET due_at = statement_timestamp() - interval '1 second' WHERE rule_id = $1", [ruleId])
    const worker = new AutomationBatchWorker(deps)
    await worker.scan()
    const outcome = async () => (await query('SELECT status, reason, sent_count, failed_count, skipped_count FROM meta_automation_batches WHERE rule_id = $1', [ruleId])).rows[0]
    await then?.(async (attempts) => {
      await query(`UPDATE meta_automation_batches SET next_attempt_at = now() - interval '1 second', attempt_count = coalesce($2, attempt_count),
        lease_until = CASE WHEN status = 'sending' THEN now() - interval '1 second' END WHERE rule_id = $1`, [ruleId, attempts ?? null])
      await worker.scan()
    }, outcome)
    const batch = await outcome()
    const deliveries = (await query(`SELECT coalesce(d.recipient_id, d.destination_id) AS target, d.status FROM meta_automation_batch_deliveries d
      JOIN meta_automation_batches b ON b.id = d.batch_id WHERE b.rule_id = $1 ORDER BY 1`, [ruleId])).rows
    return { sent: requests.slice(before), batch, deliveries }
  }

  it.each([['b', ['token-b', 'notice-b'], 'sent', null], ['a', [], 'failed', 'creator_unauthorized']] as const)(
    'sends the merged message of a rule on the sheet of %s only through the connection of its organization', async (sheet, expected, status, reason) => {
      const { sent, batch } = await merged('sheet-' + sheet, person, { userIds: [user] })
      expect(sent).toEqual(expected)
      expect(batch).toMatchObject({ status, reason })
    })

  it('takes a member group of another organization for one nobody has, in a merged message and in a single one', async () => {
    const [own, foreign, unknown, outsider] = [randomUUID(), randomUUID(), randomUUID(), 'group-outsider']
    await query("INSERT INTO users (id, username, password_hash, role, is_active, activation_status) VALUES ($1, $1, 'x', 'user', true, 'activated')", [outsider])
    await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [outsider, orgA])
    await query("INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, 'own', $3), ($2, 'foreign', $4)", [own, foreign, orgB, orgA])
    // Somebody of this organization and somebody of the other are in the group of the other one.
    await query('INSERT INTO platform_member_group_members (group_id, user_id) VALUES ($1, $3), ($2, $3), ($2, $4)', [own, foreign, user, outsider])
    try {
      const both = async (id: string) => [
        await merged('sheet-b', person, { memberGroupIds: [id] }),
        await merged('sheet-b', person, { memberGroupIdFieldPath: 'groups' }, { groups: id }),
      ]
      for (const { sent, batch } of await both(own)) {
        expect.soft(sent).toContain('notice-b')
        expect.soft(batch).toMatchObject({ status: 'sent', sent_count: 1 })
      }
      const missing = await both(unknown)
      expect(missing).toMatchObject(Array(2).fill({ sent: [], batch: { status: 'failed', reason: 'member_group_missing' }, deliveries: [] }))
      expect.soft(await both(foreign)).toEqual(missing)

      const single = async (id: string) => {
        const result = await run(person, 'sheet-b', { memberGroupIds: [id] })
        return { status: result.steps[0]?.status, error: result.steps[0]?.error?.replaceAll(id, 'the group') }
      }
      expect.soft(await single(own)).toMatchObject({ status: 'success' })
      requests.length = 0
      expect.soft(await single(foreign)).toEqual(await single(unknown))
      expect(requests).toEqual([])
    } finally {
      await query('DELETE FROM platform_member_groups WHERE id = ANY($1::uuid[])', [[own, foreign]])
      await query('DELETE FROM user_orgs WHERE user_id = $1', [outsider])
      await query('DELETE FROM users WHERE id = $1', [outsider])
    }
  })

  it('keeps nothing of a chat of another organization that a merged message names, and says that one was not reached', async () => {
    await query(`INSERT INTO dingtalk_group_destinations (id, name, webhook_url, created_by, org_id, owner_org_id)
      VALUES ('group-a', 'group-a', 'test-group', $1, $2, $2)`, [user, orgA])
    try {
      const send = (...destinationIds: string[]) => merged('sheet-b', alert, { destinationIds, titleTemplate: 'T', bodyTemplate: 'B' })
      const missing = await send('group-nobody')
      // The counts say how many were not reached; nothing says which.
      expect.soft(missing).toEqual({ sent: [], batch: { status: 'failed', reason: 'dingtalk_refused', sent_count: 0, failed_count: 1, skipped_count: 0 }, deliveries: [] })
      expect.soft(await send('group-a')).toEqual(missing)
      expect.soft(await send('group-a', 'group-nobody')).toMatchObject({ batch: { status: 'failed', sent_count: 0, failed_count: 2 }, deliveries: [] })
      expect.soft(await send('group-a', 'group-b')).toMatchObject({
        sent: ['group'], batch: { status: 'partly', reason: 'dingtalk_refused', sent_count: 1, failed_count: 1, skipped_count: 0 }, deliveries: [{ target: 'group-b', status: 'sent' }],
      })
      expect(await send('group-b')).toMatchObject({ sent: ['group'], batch: { status: 'sent', reason: null, sent_count: 1, failed_count: 0 } })
    } finally {
      await query("DELETE FROM dingtalk_group_destinations WHERE id = 'group-a'")
    }
  })

  // Of three chats one answers, one is silent for a while, and one was never there or goes while the batch waits.
  it('counts every chat of a merged message once, however often it is tried and whatever goes meanwhile', async () => {
    const ids = ['chat-now', 'chat-later']
    const send = (destinationIds: string[], then: Parameters<typeof merged>[4]) =>
      merged('sheet-b', alert, { destinationIds, titleTemplate: 'T', bodyTemplate: 'B' }, {}, then)
    const there = () => query(`INSERT INTO dingtalk_group_destinations (id, name, webhook_url, created_by, org_id, owner_org_id)
      VALUES ('chat-now', 'now', 'test-group', $1, $2, $2), ('chat-later', 'later', 'later-group', $1, $2, $2) ON CONFLICT (id) DO NOTHING`, [user, orgB])
    const gone = (...which: string[]) => query('DELETE FROM dingtalk_group_destinations WHERE id = ANY($1)', [which])
    try {
      await there()
      silent.add('later-group')
      // The attempts are used up: the one nobody answered at, and the one that is not there.
      const waiting = { status: 'sealed', reason: 'dingtalk_unavailable', sent_count: 0, failed_count: 2, skipped_count: 0 }
      expect.soft(await send(['chat-later', 'group-nobody'], async (again, outcome) => {
        expect.soft(await outcome()).toEqual(waiting)
        await again()
        expect.soft(await outcome()).toEqual(waiting)
        await again(5)
      })).toEqual({ sent: [], batch: { ...waiting, status: 'failed' }, deliveries: [{ target: 'chat-later', status: 'failed' }] })

      // Written to, and removed before the other one answers.
      expect.soft(await send(ids, async (again) => {
        await gone('chat-now')
        silent.clear()
        await again()
      })).toEqual({
        sent: ['group', 'group'], batch: { status: 'sent', reason: null, sent_count: 2, failed_count: 0, skipped_count: 0 },
        deliveries: [{ target: 'chat-later', status: 'sent' }, { target: 'chat-now', status: 'sent' }],
      })

      // Nobody is left to write to. One was written to, the other never was.
      await there()
      silent.add('later-group')
      expect.soft(await send(ids, async (again) => {
        await gone(...ids)
        await again()
      })).toEqual({
        sent: ['group'], batch: { status: 'partly', reason: 'dingtalk_refused', sent_count: 1, failed_count: 1, skipped_count: 0 },
        deliveries: [{ target: 'chat-now', status: 'sent' }],
      })
    } finally {
      await gone(...ids)
    }
  })

  // Four chats: two are silent at first, one is switched off, one was never there. The last attempt is interrupted after it was
  // claimed, or after one chat or both got the message. Nobody sends again; the counts are settled.
  it.each([
    ['before anything left', () => () => true, { sent: [], sent_count: 0, failed_count: 4, deliveries: [] }],
    ['after one chat was written to', () => { const before = requests.length; return () => requests.length > before },
      { sent: ['group'], sent_count: 1, failed_count: 3, deliveries: [{ target: 'chat-last', status: 'sent' }] }],
    ['after both were written to', () => { const before = requests.length; return () => requests.length > before + 1 },
      { sent: ['group', 'group'], sent_count: 2, failed_count: 2, deliveries: [{ target: 'chat-last', status: 'sent' }, { target: 'chat-next', status: 'sent' }] }],
  ] as Array<[string, () => () => boolean, { sent: string[]; sent_count: number; failed_count: number; deliveries: object[] }]>)(
    'counts the chats of a merged message that were not reached, also when its last attempt is interrupted %s', async (_, interrupted, left) => {
      const { sent, deliveries, ...counts } = left
      await query(`INSERT INTO dingtalk_group_destinations (id, name, webhook_url, created_by, org_id, owner_org_id, enabled)
        VALUES ('chat-last', 'last', 'later-group', $1, $2, $2, true), ('chat-next', 'next', 'later-group', $1, $2, $2, true),
          ('chat-off', 'off', 'test-group', $1, $2, $2, false)`, [user, orgB])
      silent.add('later-group')
      try {
        expect(await merged('sheet-b', alert, { destinationIds: ['chat-last', 'chat-next', 'chat-off', 'group-nobody'], titleTemplate: 'T', bodyTemplate: 'B' }, {}, async (again, outcome) => {
          expect(await outcome()).toMatchObject({ status: 'sealed', sent_count: 0, failed_count: 4 })
          silent.clear()
          gone = interrupted()
          await again(5)
          expect(await outcome()).toMatchObject({ status: 'sending' })
          gone = undefined
          await again()
        })).toEqual({ sent, deliveries: [...deliveries, { target: 'chat-off', status: 'failed' }], batch: { status: 'failed', reason: 'internal_error', skipped_count: 0, ...counts } })
      } finally {
        gone = undefined
        silent.clear()
        await query("DELETE FROM dingtalk_group_destinations WHERE id IN ('chat-last', 'chat-next', 'chat-off')")
      }
    })

  it('fetches the token of a learning notice for the connection of its organization', async () => {
    vi.stubGlobal('fetch', fetchFn)
    try {
      const { prepareElearningDingTalkNotification } = await import('../../src/services/elearning-notification-dingtalk')
      const prepare = (orgId: string) => prepareElearningDingTalkNotification(query, { orgId, recipientUserId: user, kind: 'assignment_reminder' })
      const prepared = await prepare(orgB)
      expect(prepared).toMatchObject({ outcome: 'prepared' })
      if (prepared.outcome === 'prepared') expect(await prepared.send()).toEqual({ outcome: 'sent' })
      expect(requests).toEqual(['token-b', 'notice-b'])
      expect(await prepare(orgA)).toMatchObject({ outcome: 'failed' })
      expect(requests).toEqual(['token-b', 'notice-b'])
    } finally {
      vi.stubGlobal('fetch', async () => { throw new Error('No request may leave this test') })
    }
  })

  it('sends the notice of an approval through the connection of its organization, and none to somebody who left it', async () => {
    for (const key of ['EXTERNAL_NOTIFICATION_DELIVERY_ENABLED', 'USER_NOTIFICATION_PREFERENCES_ENABLED',
      'DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED', 'APPROVAL_PERSONAL_DINGTALK_ENABLED']) vi.stubEnv(key, 'true')
    vi.stubGlobal('fetch', fetchFn)
    const { rows: before } = await query('SELECT id, config FROM directory_integrations')
    const identity = (corpId: string, appKey: string) => ({ appKey, corpId, corpName: corpId, appName: 'Approvals' })
    for (const app of [a, b]) {
      const corpId = app.org.toUpperCase()
      const config = {
        ...identity(corpId, app.appKey), appSecret: app.appSecret, workNotificationAgentId: '1',
        identityVerification: {
          ...identity(corpId, app.appKey), source: 'admin_console', appCorpId: corpId, appCorpName: corpId,
          checkedBy: user, checkedAt: new Date().toISOString(),
        },
      }
      await query('UPDATE directory_integrations SET config = $2 WHERE id = $1', [app.id, JSON.stringify(config)])
      await query(`INSERT INTO directory_integration_capabilities (integration_id, bound_provider, bound_org_id,
          notification_enabled, notification_bound_tenant, notification_bound_app_scope, revision, created_by, updated_by)
        VALUES ($1, 'dingtalk', $2, true, $3, $4, 1, $5, $5)`, [app.id, app.org, corpId, app.appKey, user])
      const fingerprint = notificationTupleFingerprint({ appKey: app.appKey, appSecret: app.appSecret, agentId: '1' })
      if (!fingerprint.ok) throw new Error('No fingerprint for the test application')
      await writeNotificationVerification(db, {
        connectionId: app.id, provider: 'dingtalk', verifiedBy: user, scope: { tenant: corpId, appScope: app.appKey },
        tupleFingerprint: fingerprint.value, report: { requestedLevel: 'send', reachedLevel: 'send', failure: null },
      })
      await query(`INSERT INTO approval_instances (id, org_id, status, version, source_system, workflow_key, requester_snapshot)
        VALUES ($1, $2, 'approved', 1, 'platform', 'native', $3)`, ['decided-' + app.account, app.org, JSON.stringify({ id: user })])
    }
    const enqueue = async (instanceId: string) => {
      const { rows } = await query(`INSERT INTO approval_records (instance_id, action, actor_id, from_status, to_status, to_version)
        VALUES ($1, 'approve', 'approver', 'pending', 'approved', 1) RETURNING id::text`, [instanceId])
      await enqueueApprovalNotice(db, instanceId, rows[0].id)
    }
    const notices = async () => (await query('SELECT instance_id, status, reason FROM approval_personal_notices')).rows
    try {
      // Still linked in A, whose application would answer, but no longer a member there.
      await enqueue('decided-a')
      expect(await notices()).toEqual([])
      await enqueue('decided-b')
      const onError = vi.fn()
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      const stop = startApprovalPersonalNoticeWorker(onError)
      try {
        vi.advanceTimersByTime(15_000)
        await vi.waitFor(async () => {
          expect(await notices()).toEqual([{ instance_id: 'decided-b', status: 'sent', reason: null }])
        }, { timeout: 10_000 })
      } finally {
        await stop?.()
        vi.useRealTimers()
      }
      expect(onError).not.toHaveBeenCalled()
      expect(requests).toEqual(['token-b', 'notice-b'])
    } finally {
      vi.stubGlobal('fetch', async () => { throw new Error('No request may leave this test') })
      await query('DELETE FROM approval_personal_notices')
      await query("DELETE FROM approval_records WHERE instance_id LIKE 'decided-%'")
      await query("DELETE FROM approval_instances WHERE id LIKE 'decided-%'")
      for (const row of before) await query('UPDATE directory_integrations SET config = $2 WHERE id = $1', [row.id, JSON.stringify(row.config)])
    }
  })

  it('asks whoever looks once more before a message leaves only on a connection of the named organization', async () => {
    const beforeWorkNotificationSend = vi.fn(async () => {})
    const send = (orgId?: string) => sendDingTalkWorkNotification('issued', { userIds: ['b'], title: 'T', content: 'C' },
      { appKey: b.appKey, appSecret: b.appSecret, agentId: '1', integrationId: b.id, orgId }, { fetchFn, beforeWorkNotificationSend })
    for (const orgId of [undefined, orgA]) {
      await expect(send(orgId)).rejects.toMatchObject({ code: 'DIRECTORY_CONNECTION_SCOPE_REQUIRED' })
    }
    expect(beforeWorkNotificationSend).not.toHaveBeenCalled()
    expect(requests).toEqual([])
    await send(orgB)
    expect(beforeWorkNotificationSend).toHaveBeenCalledTimes(1)
    expect(requests).toEqual(['notice-b'])
  })

  it('still picks the newest linked account in compatibility mode', async () => {
    await run(person)
    expect.soft(requests).toEqual(['token-b', 'notice-b'])
    requests.length = 0
    vi.stubEnv('MULTI_ORG_ENABLED', 'false')
    await run(person)
    expect(requests).toEqual(['token-a', 'notice-a'])
  })
})
