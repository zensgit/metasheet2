import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import express from 'express'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../src/db/db'
import { poolManager } from '../../src/integration/db/connection-pool'
import { EventBus } from '../../src/integration/events/event-bus'
import { __resetDingTalkAppAccessTokenCacheForTests } from '../../src/integrations/dingtalk/client'
import type { AutomationAction } from '../../src/multitable/automation-actions'
import { AutomationBatchWorker } from '../../src/multitable/automation-batch-worker'
import { AutomationExecutor, type AutomationDeps, type AutomationRule } from '../../src/multitable/automation-executor'
import { AutomationLogService } from '../../src/multitable/automation-log-service'
import { AutomationService, toExecutorRule } from '../../src/multitable/automation-service'
import { loadAutomationBatchRows } from '../../src/multitable/batch-rows'
import { createMultitableBatchPushRoutes } from '../../src/routes/multitable-batch-push'
import { univerMetaRouter } from '../../src/routes/univer-meta'
import { ApprovalProductService } from '../../src/services/ApprovalProductService'
import { usePinnedServer } from '../utils/pinned-server'

if (process.env.EXPECT_DB === '1' && !process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')
const suite = process.env.DATABASE_URL ? describe.sequential : describe.skip

suite('自动化合并多行 · PostgreSQL', () => {
  const suffix = randomUUID().slice(0, 10)
  const sheetId = 'merge-sheet-' + suffix
  const viewId = 'merge-view-' + suffix
  const ruleId = 'merge-rule-' + suffix
  const integration = randomUUID()
  const [creator, alice, bob] = ['creator', 'alice', 'bob'].map(name => name + '-' + suffix)
  const people = [creator, alice, bob]
  const row = (i: number) => `merge-${suffix}-${i}`
  const mergeRows = { viewId, quietSeconds: 60, maxWaitSeconds: 300 }
  const inbox: AutomationAction = { type: 'send_notification', config: { userIds: [alice], message: '备料', mergeRows } }
  const ding: AutomationAction = {
    type: 'send_dingtalk_person_message',
    config: { userIdFieldPath: 'owner', titleTemplate: '备料', bodyTemplate: '不发送正文', mergeRows },
  }
  const rule = (action: AutomationAction): AutomationRule => ({
    id: ruleId, name: '待办', enabled: true, sheetId, trigger: { type: 'record.created', config: {} },
    actions: [action], createdBy: creator, createdAt: '2026-12-01T00:00:00Z',
  })
  const q = (sql: string, params?: unknown[]) => poolManager.get().query(sql, params)
  const events = new EventBus()
  const published = vi.fn()
  events.subscribe('automation.notification', published)
  const requests: string[] = []
  const attempted: string[] = []
  let reply: 'sent' | 'refused' | 'lost'
  const deps: AutomationDeps = {
    eventBus: events, queryFn: q,
    transaction: handler => poolManager.get().transaction(({ query }) => handler({ query })),
    fetchFn: async (url, init) => {
      if (String(url).includes('/gettoken')) return Response.json({ errcode: 0, access_token: 'synthetic', expires_in: 7200 })
      if (!String(url).includes('asyncsend_v2')) throw new Error('unexpected transport')
      requests.push(String(init?.body))
      // An independent checkout sees the committed attempt while the transport is still outstanding.
      const visible = await q(`SELECT status FROM meta_automation_batch_deliveries WHERE status='attempted'
        AND batch_id IN (SELECT id FROM meta_automation_batches WHERE sheet_id=$1)`, [sheetId])
      attempted.push(String(visible.rows[0]?.status))
      if (reply === 'lost') throw new Error('response lost')
      return Response.json(reply === 'sent' ? { errcode: 0, task_id: 123 } : { errcode: 400001, errmsg: 'refused' })
    },
  }
  const executor = new AutomationExecutor(deps)
  const worker = () => new AutomationBatchWorker(deps)
  const server = usePinnedServer()
  const api = () => request(server.url())
  const root = '/api/multitable'
  // Abort the selected preparation transaction in PostgreSQL, including any writes so far.
  const failQuery = (matches: (sql: string, params?: unknown[]) => boolean) => new AutomationBatchWorker({
    ...deps,
    transaction: work => poolManager.get().transaction(({ query }) => work({
      query: (sql, params) => matches(sql, params) ? query('SELECT 1/0') : query(sql, params),
    })),
  })
  const failTokenAfter = (sends: number, queryFn = q) => new AutomationBatchWorker({
    ...deps,
    queryFn,
    fetchFn: async (url, init) => {
      if (String(url).includes('/gettoken') && requests.length >= sends) return Response.json({ errcode: 400001 })
      // Force a fresh token lookup for the next recipient of the same app.
      if (String(url).includes('asyncsend_v2')) __resetDingTalkAppAccessTokenCacheForTests()
      return deps.fetchFn!(url, init)
    },
  })
  const logs = new AutomationLogService()
  const trigger = (n: number, eventId = randomUUID()) => ({
    sheetId, recordId: row(n), data: { state: 'ready' }, _eventId: eventId,
  })
  async function add(n: number, action = inbox, eventId = randomUUID(), root?: string, exec = executor) {
    const result = await exec.execute(rule(action), trigger(n, eventId), undefined, root)
    expect(result.steps[0]).toMatchObject({ status: 'success', output: { message: '已加入批次' } })
    return result
  }
  const due = () => q(`UPDATE meta_automation_batches SET due_at=statement_timestamp()-interval '1 second'
    WHERE sheet_id=$1 AND status='open'`, [sheetId])
  const retryDue = () => q(`UPDATE meta_automation_batches SET next_attempt_at=statement_timestamp()-interval '1 second'
    WHERE sheet_id=$1 AND next_attempt_at IS NOT NULL`, [sheetId])
  const expireLease = (attempts: number) => q(`UPDATE meta_automation_batches SET status='sending',
    attempt_count=$2,lease_token=$3,lease_until=now()-interval '1 second',next_attempt_at=NULL
    WHERE sheet_id=$1`, [sheetId, attempts, randomUUID()])
  const batches = async () => (await q('SELECT * FROM meta_automation_batches WHERE sheet_id=$1 ORDER BY opened_at', [sheetId])).rows
  const notifications = async () => (await q(`SELECT user_id,message,record_id FROM meta_record_subscription_notifications
    WHERE sheet_id=$1 ORDER BY user_id`, [sheetId])).rows
  const deliveries = async () => (await q(`SELECT d.* FROM meta_automation_batch_deliveries d JOIN meta_automation_batches b
    ON b.id=d.batch_id WHERE b.sheet_id=$1 ORDER BY d.recipient_id`, [sheetId])).rows
  const update = (action: AutomationAction) => q(`UPDATE automation_rules SET action_type=$2,action_config=$3,actions=$4
    WHERE id=$1`, [ruleId, action.type, JSON.stringify(action.config), JSON.stringify([action])])
  const deny = (user: string, n: number) => q(`INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level)
    VALUES($1,$2,'user',$3,'none')`, [sheetId, row(n), user])
  const read = (deliveryId: string, userId = alice, sheet = sheetId, view = viewId) =>
    loadAutomationBatchRows(q, { sheetId: sheet, viewId: view, userId, deliveryId })

  beforeAll(async () => {
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      const id = req.header('x-test-user')
      if (id) req.user = { id, role: 'user' } as typeof req.user
      next()
    })
    app.use(root, createMultitableBatchPushRoutes())
    app.use(root, univerMetaRouter())
    server.setApp(app)
    vi.stubEnv('RBAC_BYPASS', 'false')
    vi.stubEnv('RBAC_TOKEN_TRUST', 'false')
    vi.stubEnv('DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED', 'false')
    vi.stubEnv('DINGTALK_APP_KEY', suffix)
    vi.stubEnv('DINGTALK_APP_SECRET', 'synthetic')
    vi.stubEnv('DINGTALK_AGENT_ID', '123')
    vi.stubEnv('PUBLIC_APP_URL', 'https://example.invalid')
    vi.stubEnv('AUTOMATION_DURABLE_DELIVERY_ENABLED', 'false')
    await q("INSERT INTO permissions(code,name) VALUES('workflow:write','Workflow write') ON CONFLICT DO NOTHING")
    await q(`INSERT INTO directory_integrations(id,provider,name,corp_id,status,config)
      VALUES ($1,'dingtalk',$2,$2,'active',$3)`, [integration, sheetId, JSON.stringify({ appKey: suffix })])
    for (const id of people) {
      await q(`INSERT INTO users(id,email,name,password_hash,role,is_active,activation_status,must_change_password)
        VALUES($1,$2,$1,'fixture','user',true,'activated',false)`, [id, id + '@example.invalid'])
      await q('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES($1,$2,true)', [id, sheetId])
      for (const code of id === creator ? ['multitable:read', 'multitable:write', 'workflow:write'] : ['multitable:read']) {
        await q('INSERT INTO user_permissions(user_id,permission_code) VALUES($1,$2)', [id, code])
      }
      const account = await q(`INSERT INTO directory_accounts(integration_id,provider,corp_id,external_user_id,external_key,name,is_active)
        VALUES($1,'dingtalk',$2,$3,$3,$3,true) RETURNING id`, [integration, sheetId, 'dt-' + id])
      await q(`INSERT INTO directory_account_links(directory_account_id,local_user_id,link_status,match_strategy)
        VALUES($1,$2,'linked','manual')`, [account.rows[0].id, id])
    }
    await q('INSERT INTO meta_bases(id,name) VALUES($1,$1)', [sheetId])
    await q('INSERT INTO meta_sheets(id,base_id,name,row_level_read_permissions_enabled) VALUES($1,$1,$1,true)', [sheetId])
    await q("INSERT INTO meta_views(id,sheet_id,name,type,config) VALUES($1,$2,$1,'grid','{}')", [viewId, sheetId])
    await q("INSERT INTO meta_fields(id,sheet_id,name,type) VALUES($1,$2,$1,'string')", ['item-' + suffix, sheetId])
    await q(`INSERT INTO meta_records(id,sheet_id,version,data,created_by)
      SELECT $1::text || n,$2,1,jsonb_build_object('owner',CASE WHEN n=2 THEN $4::text ELSE $5::text END,
        'state','changed','description','cell value',$6::text,'Item ' || n),$3 FROM generate_series(1,501) n`,
    [row(1).slice(0, -1), sheetId, creator, bob, alice, 'item-' + suffix])
  })

  beforeEach(async () => {
    published.mockClear()
    requests.length = attempted.length = 0
    reply = 'sent'
    __resetDingTalkAppAccessTokenCacheForTests()
    // Exercise the single-action representation too. Edits below use the actions array.
    await q(`INSERT INTO automation_rules(id,sheet_id,name,trigger_type,action_type,action_config,enabled,created_by)
      VALUES($1,$2,'待办','record.created','send_notification',$3,true,$4)`, [ruleId, sheetId, JSON.stringify(inbox.config), creator])
  })

  afterEach(async () => {
    await q('DELETE FROM meta_automation_batches WHERE sheet_id=$1', [sheetId])
    await q('DELETE FROM meta_record_subscription_notifications WHERE sheet_id=$1', [sheetId])
    await q('DELETE FROM multitable_automation_jobs WHERE rule_id=$1', [ruleId])
    await q('DELETE FROM multitable_automation_executions WHERE rule_id=$1', [ruleId])
    await q('DELETE FROM automation_rules WHERE id=$1', [ruleId])
    await q('DELETE FROM record_permissions WHERE sheet_id=$1', [sheetId])
    await q('UPDATE meta_sheets SET deleted_at=NULL WHERE id=$1', [sheetId])
  })

  afterAll(async () => {
    vi.unstubAllEnvs()
    __resetDingTalkAppAccessTokenCacheForTests()
    await q('DELETE FROM meta_records WHERE sheet_id=$1', [sheetId])
    await q('DELETE FROM meta_views WHERE sheet_id=$1', [sheetId])
    await q('DELETE FROM meta_fields WHERE sheet_id=$1', [sheetId])
    await q('DELETE FROM meta_sheets WHERE id=$1', [sheetId])
    await q('DELETE FROM meta_bases WHERE id=$1', [sheetId])
    await q('DELETE FROM directory_account_links WHERE local_user_id=ANY($1::text[])', [people])
    await q('DELETE FROM directory_accounts WHERE integration_id=$1', [integration])
    await q('DELETE FROM directory_integrations WHERE id=$1', [integration])
    await q('DELETE FROM user_permissions WHERE user_id=ANY($1::text[])', [people])
    await q('DELETE FROM user_orgs WHERE user_id=ANY($1::text[])', [people])
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [people])
  })

  it('matches first, collapses 20 rows, resumes after close, commits one inbox item and enriches the rule log', async () => {
    const filtered = { ...rule(inbox), conditions: { conditions: [{ fieldId: 'state', operator: 'equals' as const, value: 'ready' }] } }
    await q('UPDATE automation_rules SET conditions=$2 WHERE id=$1', [ruleId, JSON.stringify(filtered.conditions)])
    expect((await executor.execute(filtered, { ...trigger(1), data: { state: 'not ready' } })).status).toBe('skipped')
    expect((await executor.execute(filtered, trigger(1), undefined, undefined, 'simulate')).steps[0].simulated).toBe(true)
    expect(await batches()).toEqual([])
    const first = await executor.execute(filtered, trigger(1))
    await logs.record(first)
    await Promise.all(Array.from({ length: 19 }, (_, i) => add(i + 2)))
    await worker().scan()
    expect(await notifications()).toEqual([])
    await due()
    await worker().closeDue()
    expect(await batches()).toMatchObject([{ status: 'sealed', row_count: 20 }])
    await Promise.all([worker().scan(), worker().scan()])
    const [delivery] = await deliveries()
    expect(await notifications()).toEqual([{
      user_id: alice, record_id: '', message: `备料：有 20 行待处理\n/multitable/${sheetId}/${viewId}?batchRows=a.${delivery.id}`,
    }])
    expect(published).toHaveBeenCalledTimes(1)
    expect((await read(delivery.id))?.ids).toHaveLength(20)
    expect((await logs.getByRule(ruleId))[0].steps[0].output).toMatchObject({
      message: '已加入批次', batchResult: { status: 'sent', rows: 20, sent: 1, failed: 0 },
    })
  })

  it('races independent collectors and closers on an overdue group and fences both replay identities', async () => {
    const event = randomUUID()
    const first = await add(1, inbox, event)
    await due()
    const child = fork(join(__dirname, '../utils/automation-batch-replica.ts'), [], {
      execArgv: ['--require', createRequire(__filename).resolve('tsx/cjs')],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      timeout: 20000,
    })
    const exited = once(child, 'exit')
    try {
      const [ready] = await Promise.race([once(child, 'message'), exited])
      expect(ready).toBe('ready')
      child.send({ rule: rule(inbox), event: trigger(3) })
      const [[code]] = await Promise.all([exited, worker().scan(), add(2)])
      expect(code).toBe(0)
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill()
    }
    await add(2) // a second matching event for the same row
    expect((await add(1, inbox, event)).steps[0].output).toEqual(first.steps[0].output)
    expect((await add(1, inbox, randomUUID(), first.id)).steps[0].output).toEqual(first.steps[0].output)
    await due()
    await Promise.all([worker().scan(), worker().scan()])
    expect(await batches()).toMatchObject([{ status: 'sent', row_count: 1 }, { status: 'sent', row_count: 2 }])
    expect(await notifications()).toHaveLength(2)
  })

  it('bounds the quiet deadline by opened_at and seals immediately at 500 distinct rows', async () => {
    await add(1)
    await q("UPDATE meta_automation_batches SET opened_at=statement_timestamp()-interval '295 seconds' WHERE sheet_id=$1", [sheetId])
    await add(1)
    const deadline = await q("SELECT due_at=opened_at+interval '300 seconds' AS capped FROM meta_automation_batches WHERE sheet_id=$1", [sheetId])
    expect(deadline.rows[0].capped).toBe(true)
    await q("UPDATE meta_automation_batches SET opened_at=statement_timestamp(),due_at=statement_timestamp()+interval '60 seconds' WHERE sheet_id=$1", [sheetId])
    for (let i = 2; i <= 500; i += 10) {
      await Promise.all(Array.from({ length: Math.min(10, 501 - i) }, (_, j) => add(i + j)))
    }
    await add(501)
    expect(await batches()).toMatchObject([{ status: 'sealed', row_count: 500 }, { status: 'open', row_count: 1 }])
    await worker().scan()
    expect(await notifications()).toMatchObject([{ message: expect.stringContaining('有 500 行待处理') }])
  }, 60000)

  it.each([
    ['rule_disabled', 'UPDATE automation_rules SET enabled=false WHERE id=$1'],
    ['rule_deleted', 'DELETE FROM automation_rules WHERE id=$1'],
    ['action_changed', "UPDATE automation_rules SET action_type='send_email' WHERE id=$1"],
    ['merge_disabled', "UPDATE automation_rules SET action_config=action_config-'mergeRows' WHERE id=$1"],
    ['view_unavailable', "UPDATE automation_rules SET action_config=jsonb_set(action_config,'{mergeRows,viewId}',to_jsonb('missing-view'::text)) WHERE id=$1"],
    ['sheet_deleted', 'UPDATE meta_sheets SET deleted_at=now() WHERE id=$1'],
  ])('cancels before dispatch for %s', async (reason, sql) => {
    await add(1)
    await q(sql, [reason === 'sheet_deleted' ? sheetId : ruleId])
    await due()
    await worker().scan()
    expect(await batches()).toMatchObject([{ status: 'cancelled', reason }])
    expect(await notifications()).toEqual([])
    expect(await deliveries()).toEqual([])
  })

  it('keeps top-level message actions separate and cancels only the one removed before dispatch', async () => {
    const result = await executor.execute({ ...rule(inbox), actions: [inbox, inbox] }, trigger(1))
    expect(result.steps.map(step => step.status)).toEqual(['success', 'success'])
    await update(inbox)
    await due()
    await worker().scan()
    const byAction = (await batches()).sort((a, b) => Number(a.action_key) - Number(b.action_key))
    expect(byAction).toMatchObject([
      { action_key: '0', status: 'sent' },
      { action_key: '1', status: 'cancelled', reason: 'action_removed' },
    ])
    expect(await notifications()).toHaveLength(1)
  })

  it('uses current recipients and title, drops deleted records, and never revives a link on restore', async () => {
    await add(1)
    await add(2)
    await add(3)
    await update({ ...inbox, config: { ...inbox.config, userIds: [bob], message: '入库' } })
    await q('DELETE FROM meta_records WHERE id=$1', [row(3)])
    try {
      await due()
      await worker().scan()
      expect(await notifications()).toMatchObject([{ user_id: bob, message: expect.stringContaining('入库：有 2 行待处理') }])
      const [delivery] = await deliveries()
      expect(await read(delivery.id, bob)).toMatchObject({ ids: [row(1), row(2)], partial: false })
      await q('DELETE FROM meta_records WHERE id=$1', [row(2)])
      await q('INSERT INTO meta_records(id,sheet_id,version,data,created_by) VALUES($1,$2,1,$3,$4)',
        [row(2), sheetId, JSON.stringify({ owner: bob }), creator])
      expect(await read(delivery.id, bob)).toMatchObject({ ids: [row(1)], partial: true })
    } finally {
      await q('INSERT INTO meta_records(id,sheet_id,version,data,created_by) VALUES($1,$2,1,$3,$4) ON CONFLICT DO NOTHING',
        [row(3), sheetId, JSON.stringify({ owner: alice }), creator])
    }
  })

  it('counts only accessible rows, logs an empty audience and refuses revoked and expired links', async () => {
    const two = { ...inbox, config: { ...inbox.config, userIds: [alice, bob] } }
    await update(two)
    for (const n of [1, 2, 3]) {
      await add(n, two)
      await deny(bob, n)
    }
    await deny(alice, 2)
    await due()
    await worker().scan()
    expect(await notifications()).toMatchObject([{ user_id: alice, message: expect.stringContaining('有 2 行待处理') }])
    expect(await batches()).toMatchObject([{ status: 'partly', sent_count: 1, skipped_count: 1, reason: 'no_readable_rows' }])
    const [personal, skipped] = await deliveries()
    expect(skipped).toMatchObject({ recipient_id: bob, status: 'skipped' })
    expect(await read(skipped.id, bob)).toBeNull()
    expect(await read(personal.id, bob)).toBeNull()
    expect(await read(personal.id, alice, 'other')).toBeNull()
    expect(await read(personal.id, alice, sheetId, 'other')).toBeNull()
    await q('DELETE FROM record_permissions WHERE sheet_id=$1', [sheetId])
    await deny(alice, 1)
    expect(await read(personal.id)).toMatchObject({ ids: [row(3)], partial: true })
    await deny(alice, 3)
    expect(await read(personal.id)).toMatchObject({ ids: [], partial: true })
    await q("DELETE FROM user_permissions WHERE user_id=$1 AND permission_code='multitable:read'", [alice])
    try {
      expect(await read(personal.id)).toBeNull()
    } finally {
      await q("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'multitable:read')", [alice])
    }
    await q("UPDATE meta_automation_batch_deliveries SET expires_at=now()-interval '1 second' WHERE batch_id=$1", [personal.batch_id])
    await q("UPDATE meta_automation_batches SET purge_at=now()-interval '1 second' WHERE id=$1", [personal.batch_id])
    expect(await read(personal.id)).toBeNull()
    await worker().scan()
    expect(await deliveries()).toEqual([])
    expect((await q('SELECT 1 FROM meta_automation_batch_delivery_rows WHERE delivery_id=$1', [personal.id])).rows).toEqual([])
    expect((await q('SELECT 1 FROM meta_automation_batch_rows WHERE batch_id=$1', [personal.batch_id])).rows).toEqual([])
  })

  it('checks the creator again after collection', async () => {
    await add(1)
    await due()
    await q("DELETE FROM user_permissions WHERE user_id=$1 AND permission_code='workflow:write'", [creator])
    try {
      await worker().scan()
      expect(await batches()).toMatchObject([{ status: 'failed', reason: 'creator_unauthorized' }])
      expect(await notifications()).toEqual([])
    } finally {
      await q("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'workflow:write')", [creator])
    }
  })

  it('deletes nothing on an ordinary scan and looks for expired data only once in a while', async () => {
    const seen: string[] = []
    const idle = new AutomationBatchWorker({
      ...deps, queryFn: (sql: string, params?: unknown[]) => { seen.push(sql.trim()); return deps.queryFn(sql, params) },
    })
    await idle.scan()
    await idle.scan()
    expect(seen.filter(sql => /\bDELETE FROM meta_automation_batch_rows\b|^DELETE\b/.test(sql))).toEqual([])
    expect(seen.filter(sql => /^SELECT\s+EXISTS/.test(sql))).toHaveLength(1)
  })

  it('retries an unavailable roster and uses the current rule and recipients', async () => {
    await add(1)
    await due()
    await failQuery(sql => sql.includes('WITH user_candidates AS')).scan()
    expect(await batches()).toMatchObject([{ status: 'sealed', reason: 'roster_unavailable', attempt_count: 1 }])
    expect(await notifications()).toEqual([])
    await update({ ...inbox, config: { ...inbox.config, userIds: [bob] } })
    await retryDue()
    await worker().scan()
    expect(await notifications()).toMatchObject([{ user_id: bob }])
    expect(await batches()).toMatchObject([{ status: 'sent', reason: null, attempt_count: 2 }])
  })

  it('isolates a broken batch, persists the five waits across restarts and stops after six attempts', async () => {
    await logs.record(await add(1))
    await due()
    await add(2)
    await due()
    const [broken] = await batches()
    const scan = () => failQuery((sql, params) => sql.includes('FROM meta_automation_batch_rows') && params?.[1] === broken.id).scan()
    for (const [i, delay] of [30, 120, 600, 1800, 3600].entries()) {
      await scan()
      expect(await batches()).toMatchObject([
        { status: 'sealed', reason: 'internal_error', attempt_count: i + 1, lease_token: null, finished_at: null },
        { status: 'sent', attempt_count: 1 },
      ])
      const remaining = await q(`SELECT extract(epoch FROM next_attempt_at-statement_timestamp())::int AS seconds
        FROM meta_automation_batches WHERE id=$1`, [broken.id])
      expect(remaining.rows[0].seconds).toBeGreaterThan(delay - 10)
      expect(remaining.rows[0].seconds).toBeLessThanOrEqual(delay)
      await retryDue()
    }
    await scan()
    await worker().scan()
    expect((await batches())[0]).toMatchObject({
      status: 'failed', reason: 'internal_error', attempt_count: 6, next_attempt_at: null,
    })
    expect((await logs.getByRule(ruleId))[0].steps[0].output).toMatchObject({
      batchResult: { label: '发送失败', reasonText: '系统出错，多次重试仍未成功' },
    })
    expect(await notifications()).toHaveLength(1)
  })

  it.each([
    [5, null, 'sent', null],
    [6, null, 'failed', 'internal_error'],
    [6, 'sent', 'failed', 'internal_error'],
    [6, 'attempted', 'unknown', 'dingtalk_unknown'],
  ] as const)('reclaims after %i attempts with receipt %s as %s', async (attempts, receipt, status, reason) => {
    await update(ding)
    await add(1, ding)
    await add(2, ding)
    await expireLease(attempts)
    if (receipt) {
      await q(`INSERT INTO meta_automation_batch_deliveries(id,batch_id,recipient_id,view_id,status)
        SELECT $2,id,$3,$4,$5 FROM meta_automation_batches WHERE sheet_id=$1`, [sheetId, randomUUID(), alice, viewId, receipt])
    }
    await worker().scan()
    expect(await batches()).toMatchObject([{ status, reason, attempt_count: 6, lease_token: null, next_attempt_at: null }])
    expect(requests).toHaveLength(attempts === 5 ? 2 : 0)
    if (receipt === 'attempted') expect(await deliveries()).toMatchObject([{ status: 'unknown', reason: 'dingtalk_unknown' }])
    if (receipt === 'sent') expect(await deliveries()).toMatchObject([{ status: 'sent' }])
  })

  it('cannot schedule a retry after another worker has taken the lease', async () => {
    await add(1)
    await due()
    const replacement = randomUUID()
    let first = true
    await new AutomationBatchWorker({
      ...deps,
      transaction: async work => {
        if (!first) return deps.transaction!(work)
        first = false
        await q('UPDATE meta_automation_batches SET lease_token=$2 WHERE sheet_id=$1', [sheetId, replacement])
        throw new Error('stale worker')
      },
    }).scan()
    expect(await batches()).toMatchObject([{ status: 'sending', lease_token: replacement, next_attempt_at: null }])
  })

  it('rolls back inbox, receipt and realtime and reclaims after ready work if recording also fails', async () => {
    await add(1)
    await due()
    const interrupted = new AutomationBatchWorker({
      ...deps,
      transaction: work => poolManager.get().transaction(async ({ query }) => {
        await work({ query })
        throw new Error('before commit')
      }),
    })
    await interrupted.scan()
    expect(await batches()).toMatchObject([{ status: 'sending', attempt_count: 1, next_attempt_at: null }])
    expect(await notifications()).toEqual([])
    expect(await deliveries()).toEqual([])
    expect(published).not.toHaveBeenCalled()
    await q("UPDATE meta_automation_batches SET lease_until=now()-interval '1 second' WHERE sheet_id=$1", [sheetId])
    await add(2)
    await add(3)
    await due()
    await worker().scan()
    expect(await notifications()).toHaveLength(2)
    expect(published.mock.calls.map(([note]) => note.message)).toEqual([
      expect.stringContaining('有 2 行待处理'), expect.stringContaining('有 1 行待处理'),
    ])
  })

  it('partitions DingTalk by current person fields with distinct, personal membership', async () => {
    await update(ding)
    for (const n of [1, 2, 3]) await add(n, ding)
    await due()
    await Promise.all([worker().scan(), worker().scan()])
    expect(attempted).toEqual(['attempted', 'attempted'])
    expect(requests).toHaveLength(2)
    const [a, b] = await deliveries()
    for (const [target, person, ids] of [[a, alice, [row(1), row(3)]], [b, bob, [row(2)]]] as const) {
      expect(target).toMatchObject({ status: 'sent', recipient_id: person })
      const request = requests.find(body => body.includes('dt-' + person))
      expect(request).toContain(`备料：有 ${ids.length} 行待处理`)
      expect(request).toContain(`/multitable/${sheetId}/${viewId}?batchRows=a.${target.id}`)
      expect(request).not.toContain('cell value')
      expect(request).not.toContain('不发送正文')
      expect(await read(target.id, person)).toMatchObject({ ids, partial: false })
    }
    expect(await read(a.id, bob)).toBeNull()
  })

  it.each([false, true])('sends once after token lookup fails across restarts (receipt write fails: %s)', async (failWrite) => {
    await update(ding)
    await logs.record(await add(1, ding))
    await due()
    await failTokenAfter(0, (sql, params) => {
      if (failWrite && sql.includes('WITH owned AS')) throw new Error('receipt unavailable')
      return q(sql, params)
    }).scan()
    await worker().scan()
    expect(requests).toEqual([])
    expect(await deliveries()).toMatchObject([{ status: 'failed', reason: 'dingtalk_unavailable' }])
    expect(await batches()).toMatchObject([{ status: 'sealed', attempt_count: 1, reason: 'dingtalk_unavailable' }])
    expect((await logs.getByRule(ruleId))[0].steps[0].output).toMatchObject({
      batchResult: { label: '等待重试', reason: 'dingtalk_unavailable', reasonText: '钉钉暂不可用' },
    })
    await retryDue()
    await Promise.all([worker().scan(), worker().scan()])
    expect(requests).toHaveLength(1)
    expect(await batches()).toMatchObject([{ status: 'sent', attempt_count: 2, sent_count: 1, next_attempt_at: null, reason: null }])
  })

  it.each([
    ['sent', 'sent', 'sent'],
    ['refused', 'failed', 'partly'],
    ['lost', 'unknown', 'unknown'],
  ] as const)('keeps a %s first delivery while retrying only the second with fresh rights', async (answer, first, status) => {
    const both = { ...ding, config: { ...ding.config, userIds: [alice, bob] } }
    await update(both)
    await add(1, both)
    await add(2, both)
    await due()
    reply = answer
    await failTokenAfter(1).scan()
    expect(requests).toHaveLength(1)
    expect(await batches()).toMatchObject([{ status: 'sealed', reason: 'dingtalk_unavailable' }])
    await deny(bob, 1)
    reply = 'sent'
    await retryDue()
    await worker().scan()
    expect(requests.map(body => JSON.parse(body).userid_list)).toEqual(['dt-' + alice, 'dt-' + bob])
    const [a, b] = await deliveries()
    expect(a.status).toBe(first)
    expect(b.status).toBe('sent')
    expect(await read(b.id, bob)).toMatchObject({ ids: [row(2)], partial: false })
    expect(await batches()).toMatchObject([{ status, attempt_count: 2 }])
  })

  it.each([
    ['refused', 'failed', 'dingtalk_refused'],
    ['lost', 'unknown', 'dingtalk_unknown'],
  ] as const)('records a %s DingTalk answer without resending', async (answer, status, reason) => {
    reply = answer
    await update(ding)
    await add(1, ding)
    await due()
    await worker().scan()
    await retryDue()
    await worker().scan()
    expect(attempted).toEqual(['attempted'])
    expect(await deliveries()).toMatchObject([{ status, reason }])
    expect(await batches()).toMatchObject([{ status, reason, attempt_count: 1, next_attempt_at: null }])
  })

  it('recovers a committed attempt with no saved answer as unknown even if its link has expired', async () => {
    await update(ding)
    await add(1, ding)
    await due()
    const crash = new AutomationBatchWorker({
      ...deps,
      queryFn: async (sql, params) => {
        if (sql.includes('WITH owned AS')) throw new Error('outcome not committed')
        return q(sql, params)
      },
    })
    await crash.scan()
    expect(await deliveries()).toMatchObject([{ status: 'unknown', reason: 'dingtalk_unknown' }])
    await retryDue()
    await q(`UPDATE meta_automation_batch_deliveries SET expires_at=now()-interval '1 second'
      WHERE batch_id IN (SELECT id FROM meta_automation_batches WHERE sheet_id=$1)`, [sheetId])
    await worker().scan()
    await worker().scan()
    expect(await batches()).toMatchObject([{ status: 'unknown', unknown_count: 1 }])
    expect(requests).toHaveLength(1)
  })

  describe('钉钉群合并消息', () => {
    const primary = 'group-a-' + suffix
    const secondary = 'group-b-' + suffix
    const group: AutomationAction = {
      type: 'send_dingtalk_group_message',
      config: { destinationIds: [primary, primary], titleTemplate: '备料', bodyTemplate: '不发送正文', mergeRows },
    }
    const calls: string[] = []
    type RobotReply = 'refused' | 'lost' | 'dns' | 'malformed'
    const send = (answers: Record<string, RobotReply> = {}) => new AutomationBatchWorker({
      ...deps,
      fetchFn: async (url, init) => {
        const robot = new URL(String(url)).searchParams.get('access_token')!
        calls.push(robot)
        requests.push(String(init?.body))
        // Check the intent on a separate connection before answering the simulated request.
        const receipt = (await deliveries()).find(d => d.destination_id === robot)
        attempted.push(receipt?.status)
        switch (answers[robot]) {
          case 'refused': return Response.json({ errcode: 400001, errmsg: 'refused' })
          case 'lost': throw new Error('lost response')
          case 'dns': throw Object.assign(new Error('not dispatched'), { code: 'ENOTFOUND' })
          case 'malformed': return Response.json({})
          default: return Response.json({ errcode: 0 })
        }
      },
    })

    beforeEach(async () => {
      calls.length = 0
      for (const id of [primary, secondary]) {
        await q(`INSERT INTO dingtalk_group_destinations(id,sheet_id,name,webhook_url,enabled,created_by)
          VALUES($1,$2,$1,$3,true,$4)`, [id, sheetId, 'https://oapi.dingtalk.com/robot/send?access_token=' + id, creator])
      }
    })
    afterEach(async () => {
      await q('DELETE FROM dingtalk_group_destinations WHERE id=ANY($1::text[])', [[primary, secondary]])
      await q('DELETE FROM meta_view_permissions WHERE view_id=$1', [viewId])
      await q("UPDATE meta_records SET data=data-'robots' WHERE sheet_id=$1 AND data ? 'robots'", [sheetId])
    })

    it('deduplicates destinations, freezes their sets and intersects both reads with each current session', async () => {
      const dynamic = { ...group, config: { ...group.config, destinationIdFieldPath: 'record.robots' } }
      await update(dynamic)
      for (const n of [1, 2, 3]) await add(n, dynamic)
      await q("UPDATE meta_records SET data=data || jsonb_build_object('robots',$2::jsonb) WHERE id=$1",
        [row(2), JSON.stringify([primary, secondary])])
      await due()
      await Promise.all([send().scan(), send().scan()])
      expect([...calls].sort()).toEqual([primary, secondary])
      expect(attempted).toEqual(['attempted', 'attempted'])
      expect(await batches()).toMatchObject([{ status: 'sent', sent_count: 2 }])
      const receipts = await deliveries()
      expect(receipts).toHaveLength(2)
      for (const receipt of receipts) {
        expect(receipt).toMatchObject({ recipient_id: null, status: 'sent' })
        const body = requests[calls.indexOf(receipt.destination_id)]
        expect(body).toContain(`/multitable/${sheetId}/${viewId}?batchRows=a.${receipt.id}`)
        expect(JSON.parse(body).markdown.title).toBe('备料：有一批记录待处理')
        expect(body).not.toMatch(/有 \d+ 行|不发送正文|cell value|recordId=|publicForm/)
      }
      const all = receipts.find(d => d.destination_id === primary)!
      const subset = receipts.find(d => d.destination_id === secondary)!
      expect((await read(subset.id, alice))?.ids).toEqual([row(2)])
      const both = (user: string, view = viewId) => {
        const query = { sheetId, viewId: view, batchRows: 'a.' + all.id, limit: 50 }
        return Promise.all([`${root}/view`, `${root}/sheets/${sheetId}/view-aggregate`].map(path =>
          api().get(path).query(query).set('x-test-user', user)))
      }
      const visible = async (user: string, ids: string[]) => {
        const [grid, footer] = await both(user)
        expect([grid.status, footer.status]).toEqual([200, 200])
        expect(grid.body.data.rows.map((item: { id: string }) => item.id).sort()).toEqual(ids)
        expect([grid.body.data.page.total, footer.body.data.total]).toEqual([ids.length, ids.length])
      }
      const refused = async (user: string, view = viewId) => {
        for (const response of await both(user, view)) {
          expect(response.status).toBe(404)
          expect(response.body).toEqual({
            ok: false, error: { code: 'BATCH_ROWS_UNAVAILABLE', message: '这批记录不存在，或当前不能查看' },
          })
        }
      }
      await visible(alice, [row(1), row(2), row(3)])
      await deny(bob, 2)
      await visible(bob, [row(1), row(3)])
      expect(await read(subset.id, bob)).toBeNull()
      await deny(bob, 1)
      await deny(bob, 3)
      await refused(bob)
      await refused('')
      await refused(alice, 'other')
      await q("INSERT INTO meta_view_permissions(view_id,subject_type,subject_id,permission) VALUES($1,'user',$2,'read')",
        [viewId, creator])
      await refused(alice)
      await q('DELETE FROM meta_view_permissions WHERE view_id=$1', [viewId])
      await q("DELETE FROM user_permissions WHERE user_id=$1 AND permission_code='multitable:read'", [alice])
      try { await refused(alice) }
      finally { await q("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'multitable:read')", [alice]) }
    }, 30000)

    it.each(['disabled', 'private'])('rechecks a %s destination before sending', async change => {
      await update(group)
      await add(1, group)
      if (change === 'disabled') {
        await q('UPDATE dingtalk_group_destinations SET enabled=false WHERE id=$1', [primary])
      } else {
        await q('UPDATE dingtalk_group_destinations SET sheet_id=NULL,created_by=$2 WHERE id=$1', [primary, bob])
      }
      await due()
      await send().scan()
      expect(calls).toEqual([])
      expect(await deliveries()).toMatchObject([{ status: 'failed', reason: 'dingtalk_refused' }])
      expect(await batches()).toMatchObject([{ status: 'failed', next_attempt_at: null }])
    })

    it('leaves a crashed group attempt readable and never resends it on takeover', async () => {
      await update(group)
      await add(1, group)
      await due()
      await send().scan()
      const [receipt] = await deliveries()
      // Reproduce the last committed state when the process dies before saving the robot reply.
      await q("UPDATE meta_automation_batch_deliveries SET status='attempted' WHERE id=$1", [receipt.id])
      await q(`UPDATE meta_automation_batches SET status='sending',lease_token=$2,lease_until=now()-interval '1 second',
        finished_at=NULL,purge_at=NULL,sent_count=0 WHERE sheet_id=$1`, [sheetId, randomUUID()])
      await Promise.all([send().scan(), send().scan()])
      expect(calls).toEqual([primary])
      expect(await deliveries()).toMatchObject([{ status: 'unknown', reason: 'dingtalk_unknown' }])
      expect((await read(receipt.id, bob))?.ids).toEqual([row(1)])
    })

    it('does not retry an explicit robot refusal or admit the refused link', async () => {
      await update(group)
      await add(1, group)
      await due()
      await send({ [primary]: 'refused' }).scan()
      await retryDue()
      await send().scan()
      expect(calls).toEqual([primary])
      expect(attempted).toEqual(['attempted'])
      const [receipt] = await deliveries()
      expect(receipt).toMatchObject({ status: 'failed', reason: 'dingtalk_refused' })
      expect(await read(receipt.id, bob)).toBeNull()
      expect(await batches()).toMatchObject([{ status: 'failed', next_attempt_at: null }])
    })

    it.each(['lost', 'malformed'] as const)('retries only the unsent robot after a %s reply from its sibling', async answer => {
      const multiple = { ...group, config: { ...group.config, destinationIds: [primary, secondary] } }
      await update(multiple)
      await logs.record(await add(1, multiple))
      await due()
      await send({ [primary]: answer, [secondary]: 'dns' }).scan()
      expect(await deliveries()).toEqual(expect.arrayContaining([
        expect.objectContaining({ destination_id: primary, status: 'unknown', reason: 'dingtalk_unknown' }),
        expect.objectContaining({ destination_id: secondary, status: 'failed', reason: 'dingtalk_unavailable' }),
      ]))
      expect(await batches()).toMatchObject([{ status: 'sealed', reason: 'dingtalk_unavailable' }])
      await retryDue()
      await Promise.all([send().scan(), send().scan()])
      expect(calls.sort()).toEqual([primary, secondary, secondary])
      expect(await batches()).toMatchObject([{ status: 'unknown', sent_count: 1, unknown_count: 1, next_attempt_at: null }])
      expect((await logs.getByRule(ruleId))[0].steps[0].output).toMatchObject({
        batchResult: { label: '发送结果待核实', reason: 'dingtalk_unknown' },
      })
    })
  })

  describe('整批发起一个审批', () => {
    const product = new ApprovalProductService()
    const service = new AutomationService(events, db, q, deps.fetchFn)
    let templateId: string
    let definitionId: string
    const approvalAction = (): AutomationAction => ({
      type: 'start_approval', config: { mergeRows: { templateId, quietSeconds: 60 } },
    })
    const save = (actions = [approvalAction()]) => service.updateRule(ruleId, sheetId, {
      actionType: actions[0].type, actionConfig: actions[0].config, actions, executionMode: 'workflow_job_v1',
    }, creator)
    const instances = async () => (await q(`SELECT id,requester_snapshot->>'id' AS actor,
      metadata->>'multitableBatchGroupId' AS group_id,published_definition_id FROM approval_instances WHERE template_id=$1`,
    [templateId])).rows
    const plans = async () => (await q(`SELECT p.id,p.actor_id,p.group_field_ids,p.workflow_config,
      g.id AS group_id,g.request,g.records,g.instance_id FROM multitable_batch_pushes p
      LEFT JOIN multitable_batch_push_groups g ON p.id=g.push_id WHERE p.sheet_id=$1`, [sheetId])).rows
    const collect = async (size = 1) => {
      const stored = await save()
      expect(stored?.actions?.[0].config.batchApprovalPin).toEqual(expect.any(String))
      const saved = toExecutorRule(stored!)
      for (let i = 1; i <= size; i++) {
        // The triggering user has no right to submit an approval. The requester must be the creator.
        const run = await service.executeRule(saved, { ...trigger(i), actorId: bob })
        expect(run.steps).toMatchObject([{ status: 'success', output: { message: '已加入批次' } }])
      }
      await due()
      const [batch] = await batches()
      expect(batch).toMatchObject({ row_count: size, approval_plan_id: expect.any(String) })
      return batch.approval_plan_id as string
    }
    const onceBound = async (planId: string) => {
      const approvals = await instances()
      expect(approvals).toHaveLength(1)
      const [instance] = approvals
      expect(instance).toMatchObject({ actor: creator, published_definition_id: definitionId })
      expect(await plans()).toMatchObject([{
        id: planId, actor_id: creator, group_field_ids: [], group_id: instance.group_id, instance_id: instance.id,
        request: { templateId, definitionId, formData: {} },
      }])
      expect(await batches()).toMatchObject([{
        status: 'sent', approval_plan_id: planId, approval_instance_id: instance.id, next_attempt_at: null,
      }])
      return instance
    }
    const race = async () => {
      await Promise.all([worker().scan(), worker().scan()])
    }

    beforeAll(async () => {
      for (const code of ['multitable:submit-approval', 'approvals:read', 'approvals:write']) {
        await q('INSERT INTO user_permissions(user_id,permission_code) VALUES($1,$2)', [creator, code])
      }
      await q("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'approvals:read'),($1,'approvals:act')", [alice])
    })
    beforeEach(async () => {
      const template = await product.createTemplate({
        key: 'merged-' + randomUUID(), name: '批量下推', visibilityScope: { type: 'all', ids: [] },
        formSchema: { fields: [] },
        approvalGraph: {
          nodes: [
            { key: 'start', type: 'start', name: 'Start', config: {} },
            { key: 'review', type: 'approval', name: 'Approve', config: {
              assigneeSources: [{ kind: 'static_user', userIds: [alice] }], approvalMode: 'single',
            } },
            { key: 'end', type: 'end', name: 'End', config: {} },
          ],
          edges: [
            { key: 'begin', source: 'start', target: 'review' },
            { key: 'finish', source: 'review', target: 'end' },
          ],
        },
      })
      templateId = template.id
      await product.publishTemplate(templateId, { policy: { allowRevoke: true } })
      definitionId = (await q('SELECT id FROM approval_published_definitions WHERE template_id=$1 AND is_active',
        [templateId])).rows[0].id
      await q(`INSERT INTO multitable_batch_workflow_links(sheet_id,version,links,updated_by)
        VALUES($1,1,$2,$3)`, [sheetId, JSON.stringify([{ templateId, definitionId, posts: [] }]), creator])
    })
    afterEach(async () => {
      vi.restoreAllMocks()
      await q('DELETE FROM meta_automation_batches WHERE sheet_id=$1', [sheetId])
      await q('DELETE FROM multitable_batch_workflow_links WHERE sheet_id=$1', [sheetId])
      await q('DELETE FROM multitable_batch_result_configs WHERE sheet_id=$1', [sheetId])
      await q('DELETE FROM multitable_batch_push_groups WHERE push_id IN (SELECT id FROM multitable_batch_pushes WHERE sheet_id=$1)', [sheetId])
      await q('DELETE FROM multitable_batch_pushes WHERE sheet_id=$1', [sheetId])
      for (const table of ['approval_records', 'approval_assignments']) {
        await q(`DELETE FROM ${table} WHERE instance_id IN (SELECT id FROM approval_instances WHERE template_id=$1)`, [templateId])
      }
      await q('DELETE FROM approval_instances WHERE template_id=$1', [templateId])
      await q('DELETE FROM approval_templates WHERE id=$1', [templateId])
      await q('DELETE FROM meta_record_subscription_notifications WHERE user_id=ANY($1::text[])', [people])
    })

    it('sends 20 matches as one native approval under two workers, visible on the existing batch page', async () => {
      const planId = await collect(20)
      expect(await plans()).toEqual([])
      expect(await instances()).toEqual([])
      await race()
      const instance = await onceBound(planId)
      expect((await plans())[0].workflow_config.templateLink).toEqual({ templateId, definitionId, version: 1 })
      const context = await api().get(`${root}/batch-push-context/${instance.id}`).set('x-test-user', alice)
      expect(context.status, context.text).toBe(200)
      expect(context.body.data).toMatchObject({ sheetId, viewId, groupId: instance.group_id, approvalStep: true })
      expect(context.body.data.rows.map((item: { id: string }) => item.id).sort())
        .toEqual(Array.from({ length: 20 }, (_, i) => row(i + 1)).sort())
      expect((await product.getApproval(instance.id, alice))?.multitableBatchGroupId).toBe(instance.group_id)
      const bridges = await q('SELECT 1 FROM multitable_automation_approval_bridges WHERE rule_id=$1', [ruleId])
      expect(bridges.rows).toEqual([])
      const runs = await logs.getByRule(ruleId, 20)
      expect(runs).toHaveLength(20)
      for (const run of runs) expect(run.steps[0].output).toMatchObject({
        batchResult: { label: '已发起审批', rows: 20, instanceId: instance.id },
      })
    }, 30000)

    it('uses the sheet default if no links exist and omits rows deleted before dispatch', async () => {
      await q('DELETE FROM multitable_batch_workflow_links WHERE sheet_id=$1', [sheetId])
      await q('INSERT INTO multitable_batch_result_configs(sheet_id,updated_by,workflow) VALUES($1,$2,$3)',
        [sheetId, creator, JSON.stringify({ templateId })])
      const planId = await collect(3)
      const removed = await q('DELETE FROM meta_records WHERE id=$1 RETURNING data', [row(2)])
      try {
        await worker().scan()
        await onceBound(planId)
        expect((await plans())[0].records).toEqual([{ id: row(1), version: 1 }, { id: row(3), version: 1 }])
      } finally {
        await q('INSERT INTO meta_records(id,sheet_id,version,data,created_by) VALUES($1,$2,1,$3,$4)',
          [row(2), sheetId, JSON.stringify(removed.rows[0].data), creator])
      }
    })

    it('simulates a whole batch without collecting, creating a plan or starting an approval', async () => {
      const stored = await save()
      const result = await executor.execute(toExecutorRule(stored!), trigger(1), undefined, undefined, 'simulate')
      expect(result.steps).toMatchObject([{
        simulated: true, output: { dispatched: false, plan: {
          wouldMerge: true, requester: 'rule_creator', description: expect.stringContaining('一次审批'),
        } },
      }])
      expect(await batches()).toEqual([])
      expect(await plans()).toEqual([])
      expect(await instances()).toEqual([])
    })

    it.each([
      'row', 'disabled account', 'workflow:write', 'multitable:submit-approval', 'approvals:write',
    ])('rejects the entire batch if the creator loses access before sending (%s)', async loss => {
      await collect(2)
      if (loss === 'row') await deny(creator, 2)
      else if (loss === 'disabled account') await q('UPDATE users SET is_active=false WHERE id=$1', [creator])
      else await q('DELETE FROM user_permissions WHERE user_id=$1 AND permission_code=$2', [creator, loss])
      try {
        await worker().scan()
        expect(await batches()).toMatchObject([{
          status: 'failed', reason: 'creator_unauthorized', next_attempt_at: null,
        }])
        expect((await logs.getByRule(ruleId))[0].steps[0].output).toMatchObject({
          batchResult: { reason: 'creator_unauthorized', reasonText: '规则创建人已无权限' },
        })
        expect(await plans()).toEqual([])
        expect(await instances()).toEqual([])
      } finally {
        if (loss === 'disabled account') await q('UPDATE users SET is_active=true WHERE id=$1', [creator])
        else if (loss !== 'row') await q('INSERT INTO user_permissions(user_id,permission_code) VALUES($1,$2)', [creator, loss])
      }
    })

    it('binds edits to the creator, allows disabling, and refuses re-enabling against a changed publication', async () => {
      const stored = await save()
      expect(stored?.action_config.batchApprovalPin).toEqual(stored?.actions?.[0].config.batchApprovalPin)
      await expect(service.updateRule(ruleId, sheetId, { name: 'changed' }, bob)).rejects.toThrow('规则创建人')
      await q('UPDATE multitable_batch_workflow_links SET version=version+1 WHERE sheet_id=$1', [sheetId])
      expect((await service.updateRule(ruleId, sheetId, { enabled: false }, bob))?.enabled).toBe(false)
      await expect(service.updateRule(ruleId, sheetId, { enabled: true }, creator)).rejects.toThrow('重新选择')
      await expect(service.updateRule(ruleId, sheetId, {
        enabled: true, actionConfig: stored!.action_config, actions: stored!.actions,
      }, creator)).rejects.toThrow('重新选择')
      expect((await service.getRule(ruleId))?.enabled).toBe(false)
      expect((await save())?.action_config.batchApprovalPin).not.toBe(stored!.action_config.batchApprovalPin)
      expect(await instances()).toEqual([])
    })

    it('does not submit an older batch using a new rule revision', async () => {
      await collect()
      await service.updateRule(ruleId, sheetId, { name: 'updated' }, creator)
      await worker().scan()
      expect(await batches()).toMatchObject([{ status: 'cancelled', reason: 'approval_rule_changed' }])
      expect(await plans()).toEqual([])
      expect(await instances()).toEqual([])
    })

    it('rechecks approval write authority during binding after a successful preview and requester lookup', async () => {
      await collect()
      const create = product.createApproval.bind(product)
      const called = vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockImplementationOnce(async (...args) => {
        await q("DELETE FROM user_permissions WHERE user_id=$1 AND permission_code='approvals:write'", [creator])
        return create(...args)
      })
      try {
        await worker().scan()
        expect(called).toHaveBeenCalledTimes(1)
        expect(await plans()).toEqual([])
        expect(await instances()).toEqual([])
        expect(await batches()).toMatchObject([{ status: 'failed', reason: 'creator_unauthorized', next_attempt_at: null }])
      } finally {
        await q("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'approvals:write') ON CONFLICT DO NOTHING", [creator])
      }
    })

    it.each(['version', 'unpublished', 'link'])('does not follow a changed workflow (%s)', async change => {
      await collect()
      if (change === 'unpublished') await product.archiveTemplate(templateId)
      if (change === 'version') {
        const current = await product.getTemplate(templateId)
        await product.updateTemplate(templateId, { approvalGraph: current!.approvalGraph })
        await product.publishTemplate(templateId, { policy: { allowRevoke: true } })
      }
      if (change === 'link') await q('UPDATE multitable_batch_workflow_links SET version=2 WHERE sheet_id=$1', [sheetId])
      await worker().scan()
      expect(await batches()).toMatchObject([{
        status: 'failed', reason: 'approval_template_changed', next_attempt_at: null,
      }])
      expect(await instances()).toEqual([])
    })

    it('refuses mappings, writeback, extra actions, posts, owner assignment and required input at save time', async () => {
      const action = approvalAction()
      const extra = (config: Record<string, unknown>) => save([{ ...action, config: { ...action.config, ...config } }])
      await expect(extra({ formDataMapping: { summary: '固定内容' } })).rejects.toThrow(/字段映射/)
      await expect(extra({ resultWriteback: { statusField: 'state' } })).rejects.toThrow(/回写/)
      await expect(save([action, inbox])).rejects.toThrow(/唯一/)
      await expect(extra({ mergeRows: { templateId: randomUUID() } })).rejects.toThrow(/关联/)
      const posts = [{ nodeKey: 'review', userId: alice, label: '采购', fields: [{ id: 'item-' + suffix, type: 'string', required: true }] }]
      await q('UPDATE multitable_batch_workflow_links SET links=$2 WHERE sheet_id=$1',
        [sheetId, JSON.stringify([{ templateId, definitionId, posts }])])
      await expect(save()).rejects.toThrow(/岗位/)
      await q('DELETE FROM multitable_batch_workflow_links WHERE sheet_id=$1', [sheetId])
      await q('INSERT INTO multitable_batch_result_configs(sheet_id,updated_by,workflow) VALUES($1,$2,$3)',
        [sheetId, creator, JSON.stringify({ templateId, ownerFieldId: 'owner' })])
      await expect(save()).rejects.toThrow(/负责人/)
      await q("UPDATE multitable_batch_result_configs SET workflow=workflow-'ownerFieldId' WHERE sheet_id=$1", [sheetId])
      await product.updateTemplate(templateId, { formSchema: {
        fields: [{ id: 'summary', type: 'text', label: '说明', required: true }],
      } })
      await product.publishTemplate(templateId, { policy: { allowRevoke: true } })
      await expect(save()).rejects.toThrow(/填写表单/)
      expect((await service.getRule(ruleId))?.action_type).toBe('send_notification')
      expect(await instances()).toEqual([])
    })

    it.each(['plan', 'request', 'binding'])('resumes the same plan after interruption at %s', async point => {
      const planId = await collect(2)
      const interrupted = Object.assign(new Error('rolled back'), { code: '40001' })
      let reached = false
      if (point === 'plan') {
        vi.spyOn(ApprovalProductService.prototype, 'previewApprovalRoute').mockImplementationOnce(async () => {
          reached = true
          throw interrupted
        })
      } else {
        const create = product.createApproval.bind(product)
        vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockImplementationOnce(async (request, actor, binding) => {
          if (point === 'request') {
            reached = true
            throw interrupted
          }
          // The approval INSERT and the group UPDATE must both roll back here.
          return create(request, actor, {
            ...binding!,
            async bind(query, created) {
              await binding!.bind(query, created)
              reached = true
              throw interrupted
            },
          })
        })
      }
      await worker().scan()
      expect(reached).toBe(true)
      expect(await instances()).toEqual([])
      const [saved] = await plans()
      expect(saved).toMatchObject({ id: planId, instance_id: null })
      if (point !== 'plan') expect(saved.request).toEqual({ templateId, definitionId, formData: {} })
      expect(await batches()).toMatchObject([{ status: 'sealed', attempt_count: 1 }])
      const url = `${root}/batch-pushes/${planId}/groups/${saved.group_id}`
      for (const operation of ['send', 'refresh']) {
        await api().post(url + '/' + operation).set('x-test-user', creator).send({ templateId, definitionId }).expect(404)
      }
      await retryDue()
      await race()
      const instance = await onceBound(planId)
      expect(instance.group_id).toBe(saved.group_id)
    })

    it('renews a short lease after preparation and at both preview and binding guards', async () => {
      const planId = await collect()
      const renewed: unknown[] = []
      const shorten = () => q("UPDATE meta_automation_batches SET lease_until=clock_timestamp()+interval '30 seconds' WHERE sheet_id=$1", [sheetId])
      const observe = async (query: AutomationDeps['queryFn']) => {
        const result = await query(`SELECT lease_until > clock_timestamp()+interval '75 seconds' AS fresh
          FROM meta_automation_batches WHERE sheet_id=$1`, [sheetId])
        renewed.push(result.rows[0])
      }
      const create = product.createApproval.bind(product)
      vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockImplementationOnce(async (request, actor, binding) => {
        await observe(q)
        await shorten()
        return create(request, actor, {
          ...binding!,
          async lock(query) {
            await binding!.lock(query)
            await observe(query)
          },
        })
      })
      let preparing = true
      await new AutomationBatchWorker({
        ...deps,
        transaction: async work => {
          if (!preparing) return deps.transaction!(work)
          preparing = false
          await shorten()
          const result = await deps.transaction!(work)
          await observe(q)
          await shorten()
          return result
        },
      }).scan()
      expect(renewed).toEqual([{ fresh: true }, { fresh: true }, { fresh: true }])
      await onceBound(planId)
    })

    it.each([1, 6])('recovers a commit after attempt %i expires even if the rule is disabled', async attempts => {
      const planId = await collect()
      await failQuery(sql => /UPDATE meta_automation_batches\s+SET[^;]*approval_instance_id\s*=/i.test(sql)).scan()
      const [committed] = await instances()
      expect(await plans()).toMatchObject([{ id: planId, instance_id: committed.id }])
      expect(await batches()).toMatchObject([{ status: 'sending', approval_instance_id: null }])
      await q('UPDATE automation_rules SET enabled=false WHERE id=$1', [ruleId])
      await expireLease(attempts)
      const create = vi.spyOn(ApprovalProductService.prototype, 'createApproval')
      await q('UPDATE meta_records SET version=version+1 WHERE id=$1', [row(1)])
      try {
        await race()
        expect(create).not.toHaveBeenCalled()
        expect((await onceBound(planId)).id).toBe(committed.id)
        expect((await plans())[0].records).toEqual([{ id: row(1), version: 1 }])
      } finally {
        await q('UPDATE meta_records SET version=1 WHERE id=$1', [row(1)])
      }
    })

    it('cannot renew a replacement lease or bind its draft with the old token', async () => {
      const planId = await collect()
      const replacement = randomUUID()
      const create = product.createApproval.bind(product)
      vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockImplementationOnce(async (...args) => {
        await q(`UPDATE meta_automation_batches SET lease_token=$2,lease_until=clock_timestamp()+interval '30 seconds'
          WHERE sheet_id=$1`, [sheetId, replacement])
        return create(...args)
      })
      await worker().scan()
      expect(await instances()).toEqual([])
      expect(await plans()).toMatchObject([{ id: planId, instance_id: null }])
      expect((await q(`SELECT status,lease_token,lease_until < clock_timestamp()+interval '60 seconds' AS short
        FROM meta_automation_batches WHERE sheet_id=$1`, [sheetId])).rows).toEqual([{
        status: 'sending', lease_token: replacement, short: true,
      }])
    })

    it('fences a stale worker that reaches the approval transaction after its replacement', async () => {
      const planId = await collect()
      const create = product.createApproval.bind(product)
      let replacementId: string | undefined
      vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockImplementationOnce(async (...args) => {
        // The group request is pinned and no approval transaction is open yet.
        await q("UPDATE meta_automation_batches SET lease_until=now()-interval '1 second' WHERE sheet_id=$1", [sheetId])
        await worker().scan()
        replacementId = (await instances())[0]?.id
        return create(...args)
      })
      await worker().scan()
      expect(replacementId).toBeTruthy()
      expect((await onceBound(planId)).id).toBe(replacementId)
      expect(await batches()).toMatchObject([{ attempt_count: 2 }])
    })

    it('drops a deletion after plan commit without reviving a restored id or replacing the group', async () => {
      const planId = await collect(2)
      vi.spyOn(ApprovalProductService.prototype, 'previewApprovalRoute')
        .mockRejectedValueOnce(Object.assign(new Error('interrupted'), { code: '40001' }))
      await worker().scan()
      const [before] = await plans()
      const removed = await q('DELETE FROM meta_records WHERE id=$1 RETURNING data', [row(2)])
      await q('INSERT INTO meta_records(id,sheet_id,version,data,created_by) VALUES($1,$2,1,$3,$4)',
        [row(2), sheetId, JSON.stringify(removed.rows[0].data), creator])
      await retryDue()
      await worker().scan()
      expect((await onceBound(planId)).group_id).toBe(before.group_id)
      expect((await plans())[0].records).toEqual([{ id: row(1), version: 1 }])
    })

    it('retries a deletion between preview and binding using the same operation and only the survivors', async () => {
      const planId = await collect(2)
      const create = product.createApproval.bind(product)
      const removed = (await q('SELECT data FROM meta_records WHERE id=$1', [row(2)])).rows[0]
      vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockImplementationOnce(async (...args) => {
        await q('DELETE FROM meta_records WHERE id=$1', [row(2)])
        return create(...args)
      })
      try {
        await worker().scan()
        expect(await instances()).toEqual([])
        expect(await batches()).toMatchObject([{ status: 'sealed', reason: 'approval_rows_changed' }])
        const [draft] = await plans()
        await retryDue()
        await race()
        expect((await onceBound(planId)).group_id).toBe(draft.group_id)
        expect((await plans())[0].records).toEqual([{ id: row(1), version: 1 }])
      } finally {
        await q('INSERT INTO meta_records(id,sheet_id,version,data,created_by) VALUES($1,$2,1,$3,$4) ON CONFLICT DO NOTHING',
          [row(2), sheetId, JSON.stringify(removed.data), creator])
      }
    })

    it.each(['40001', 'BATCH_BUSY'])('refreshes the same unbound group from current rows after %s', async code => {
      const planId = await collect()
      vi.spyOn(ApprovalProductService.prototype, 'createApproval')
        .mockRejectedValueOnce(Object.assign(new Error('interrupted'), { code }))
      await worker().scan()
      expect(await batches()).toMatchObject([{ status: 'sealed', attempt_count: 1 }])
      const [draft] = await plans()
      expect(draft).toMatchObject({ id: planId, instance_id: null, records: [{ id: row(1), version: 1 }] })
      await q('UPDATE meta_records SET version=version+1 WHERE id=$1', [row(1)])
      try {
        await retryDue()
        await race()
        expect((await onceBound(planId)).group_id).toBe(draft.group_id)
        expect(await plans()).toMatchObject([{ request: draft.request, records: [{ id: row(1), version: 2 }] }])
        expect(await batches()).toMatchObject([{ attempt_count: 2 }])
      } finally {
        await q('UPDATE meta_records SET version=1 WHERE id=$1', [row(1)])
      }
    })

    it.each(['creator_unauthorized', 'rule_disabled', 'internal_error'])('removes the draft on terminal %s', async reason => {
      const planId = await collect(2)
      vi.spyOn(ApprovalProductService.prototype, 'previewApprovalRoute')
        .mockRejectedValueOnce(Object.assign(new Error('interrupted'), { code: '40001' }))
      await worker().scan()
      expect(await plans()).toMatchObject([{ id: planId, instance_id: null }])
      if (reason === 'creator_unauthorized') await deny(creator, 2)
      if (reason === 'rule_disabled') await q('UPDATE automation_rules SET enabled=false WHERE id=$1', [ruleId])
      if (reason === 'internal_error') await expireLease(6)
      else await retryDue()
      await race()
      expect(await batches()).toMatchObject([{
        status: reason === 'rule_disabled' ? 'cancelled' : 'failed', reason, next_attempt_at: null, lease_token: null,
      }])
      expect(await plans()).toEqual([])
      expect(await instances()).toEqual([])
      if (reason === 'internal_error') {
        expect((await logs.getByRule(ruleId))[0].steps[0].output).toMatchObject({
          batchResult: { label: '审批发起失败', reasonText: '系统出错，多次重试仍未成功' },
        })
      }
    })

    describe('上一个审批还没结束', () => {
      const again = async (...rows: number[]) => {
        const saved = toExecutorRule((await service.getRule(ruleId))!)
        for (const n of rows) {
          const run = await service.executeRule(saved, { ...trigger(n), actorId: bob })
          expect(run.steps).toMatchObject([{ status: 'success', output: { message: '已加入批次' } }])
        }
        await due()
      }
      const end = () => q("UPDATE approval_instances SET status='approved' WHERE template_id=$1", [templateId])
      const sentRecords = async () => (await q(`SELECT g.records FROM multitable_batch_push_groups g
        JOIN approval_instances i ON i.id=g.instance_id WHERE i.template_id=$1 ORDER BY i.created_at`, [templateId])).rows
        .map((group: { records: Array<{ id: string }> }) => group.records.map(record => record.id))

      it('leaves waiting rows out, starts nothing when all wait, and starts again after the approval ended', async () => {
        await collect(2)
        await worker().scan()
        await again(1, 2, 3)
        await worker().scan()
        expect(await sentRecords()).toEqual([[row(1), row(2)], [row(3)]])
        await again(1)
        await worker().scan()
        expect(await instances()).toHaveLength(2)
        expect(await batches()).toMatchObject([
          { status: 'sent', skipped_count: 0 },
          { status: 'sent', row_count: 3, skipped_count: 2 },
          { status: 'cancelled', reason: 'approval_pending', skipped_count: 1, approval_instance_id: null, next_attempt_at: null },
        ])
        expect(await plans()).toHaveLength(2)
        const outputs = (await logs.getByRule(ruleId, 20)).map(run => run.steps[0].output)
        expect(outputs).toContainEqual(expect.objectContaining({ batchResult: expect.objectContaining({
          status: 'cancelled', reasonText: '上一个审批还没结束，已跳过', skipped: 1,
        }) }))
        await end()
        await again(1)
        await worker().scan()
        expect(await sentRecords()).toEqual([[row(1), row(2)], [row(3)], [row(1)]])
      }, 30000)

      it('refuses at binding when another batch commits first, then settles without a second approval', async () => {
        await collect()
        // Seal the first batch, so the same row opens a second one.
        await worker().closeDue()
        await again(1)
        const create = product.createApproval.bind(product)
        vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockImplementationOnce(async (...args) => {
          await worker().scan()
          return create(...args)
        })
        await worker().scan()
        expect(await instances()).toHaveLength(1)
        expect((await batches()).map(batch => [batch.status, batch.reason]).sort())
          .toEqual([['cancelled', 'approval_pending'], ['sent', null]])
        expect(await plans()).toHaveLength(1)
      }, 30000)

      it('sends the other rows even if the overlap appears at the last attempt', async () => {
        await collect(2)
        await worker().closeDue()
        await q('UPDATE meta_automation_batches SET attempt_count=5 WHERE sheet_id=$1', [sheetId])
        await again(1)
        const create = product.createApproval.bind(product)
        vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockImplementationOnce(async (...args) => {
          await worker().scan()
          return create(...args)
        })
        await worker().scan()
        expect((await batches())[0]).toMatchObject({ status: 'sealed', reason: 'approval_pending', attempt_count: 5, skipped_count: 1 })
        await retryDue()
        await worker().scan()
        expect(await sentRecords()).toEqual([[row(1)], [row(2)]])
        expect((await batches())[0]).toMatchObject({ status: 'sent', reason: null, attempt_count: 6, skipped_count: 1 })
      }, 30000)

      it.each(['one by hand', 'one by a rule'])('also waits for an approval of the single row, sent %s', async source => {
        await collect()
        await worker().scan()
        const [first] = await instances()
        const id = randomUUID()
        try {
          // The batch that sent it no longer names the row. Only the single link does.
          await q('UPDATE multitable_batch_push_groups SET records=$2::jsonb WHERE instance_id=$1',
            [first.id, JSON.stringify([{ id: row(9), version: 1 }])])
          if (source === 'one by hand') {
            await q(`INSERT INTO multitable_record_approval_submissions
              (id,sheet_id,record_id,template_id,approval_instance_id,status,submitted_by,record_version_at_submit)
              VALUES($1,$2,$3,$4,$5,'pending',$6,1)`, [id, sheetId, row(1), templateId, first.id, creator])
          } else {
            await q(`INSERT INTO multitable_automation_approval_bridges
              (id,execution_id,root_execution_id,rule_id,sheet_id,record_id,step_index,approval_instance_id,
                approval_template_id,idempotency_key,status,action_fingerprint)
              VALUES($1,$1,$1,$2,$3,$4,0,$5,$6,$1,'pending','{}')`, [id, ruleId, sheetId, row(1), first.id, templateId])
          }
          await again(1, 2)
          await worker().scan()
          expect((await batches())[1]).toMatchObject({ status: 'sent', skipped_count: 1 })
          expect((await sentRecords())[1]).toEqual([row(2)])
        } finally {
          await q('DELETE FROM multitable_record_approval_submissions WHERE id=$1', [id])
          await q('DELETE FROM multitable_automation_approval_bridges WHERE id=$1', [id])
        }
      }, 30000)

      it('does not bring a skipped row back into a saved plan on retry', async () => {
        await collect()
        await worker().scan()
        await again(1, 2)
        vi.spyOn(ApprovalProductService.prototype, 'createApproval')
          .mockRejectedValueOnce(Object.assign(new Error('interrupted'), { code: '40001' }))
        await worker().scan()
        await end()
        await retryDue()
        await worker().scan()
        expect(await sentRecords()).toEqual([[row(1)], [row(2)]])
        expect((await batches())[1]).toMatchObject({ status: 'sent', skipped_count: 1, attempt_count: 2 })
      }, 30000)

      it('is not held up by an open approval of another workflow', async () => {
        await collect()
        await worker().scan()
        const [first] = await instances()
        await q('UPDATE approval_instances SET template_id=NULL WHERE id=$1', [first.id])
        try {
          await again(1)
          await worker().scan()
          expect(await instances()).toHaveLength(1)
          expect((await batches())[1]).toMatchObject({ status: 'sent', skipped_count: 0 })
        } finally {
          await q('UPDATE approval_instances SET template_id=$2 WHERE id=$1', [first.id, templateId])
        }
      }, 30000)
    })

    it('leaves a manual draft with the reserved operation ID untouched on failure', async () => {
      const planId = await collect()
      await api().post(`${root}/sheets/${sheetId}/batch-pushes/preview`).set('x-test-user', creator)
        .send({ operationId: planId, recordIds: [row(1)], templateLink: { templateId, definitionId, version: 1 } }).expect(200)
      const manual = await plans()
      expect(manual).toMatchObject([{ id: planId, instance_id: null }])
      await worker().scan()
      expect(await batches()).toMatchObject([{ status: 'failed' }])
      expect(await plans()).toEqual(manual)
      expect(await instances()).toEqual([])
    })

    it('recovers a lost create response inside submit, before marking the batch', async () => {
      const planId = await collect()
      const create = product.createApproval.bind(product)
      const called = vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockImplementationOnce(async (...args) => {
        await create(...args)
        throw new Error('response lost after commit')
      })
      await worker().scan()
      expect(called).toHaveBeenCalledTimes(1)
      await onceBound(planId)
    })
  })

  it('fails the step if collection rolls back and preserves ordinary record notifications', async () => {
    const broken = new AutomationExecutor({
      ...deps,
      transaction: work => poolManager.get().transaction(async ({ query }) => {
        await work({ query })
        throw new Error('rollback')
      }),
    })
    const single: AutomationAction = { type: 'send_notification', config: { userIds: [alice], message: '普通通知' } }
    const failed = await broken.execute({ ...rule(inbox), actions: [inbox, single] }, trigger(1))
    expect(failed.steps.map(step => step.status)).toEqual(['failed', 'skipped'])
    expect(await batches()).toEqual([])
    expect(await notifications()).toEqual([])
    await update(single)
    const execution = await executor.execute(rule(single), trigger(1))
    expect(execution.status).toBe('success')
    expect(execution.steps[0].output).not.toHaveProperty('batchId')
    expect(await batches()).toEqual([])
    expect(await notifications()).toEqual([{ user_id: alice, message: '普通通知', record_id: row(1) }])
  })
})
