import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { poolManager } from '../../src/integration/db/connection-pool'
import { EventBus } from '../../src/integration/events/event-bus'
import { __resetDingTalkAppAccessTokenCacheForTests } from '../../src/integrations/dingtalk/client'
import type { AutomationAction } from '../../src/multitable/automation-actions'
import { AutomationBatchWorker } from '../../src/multitable/automation-batch-worker'
import { AutomationExecutor, type AutomationDeps, type AutomationRule } from '../../src/multitable/automation-executor'
import { AutomationLogService } from '../../src/multitable/automation-log-service'
import { loadAutomationBatchRows } from '../../src/multitable/batch-rows'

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
    vi.stubEnv('RBAC_BYPASS', 'false')
    vi.stubEnv('RBAC_TOKEN_TRUST', 'false')
    vi.stubEnv('DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED', 'false')
    vi.stubEnv('DINGTALK_APP_KEY', suffix)
    vi.stubEnv('DINGTALK_APP_SECRET', 'synthetic')
    vi.stubEnv('DINGTALK_AGENT_ID', '123')
    vi.stubEnv('PUBLIC_APP_URL', 'https://example.invalid')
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
    await q(`INSERT INTO meta_records(id,sheet_id,version,data,created_by)
      SELECT $1::text || n,$2,1,jsonb_build_object('owner',CASE WHEN n=2 THEN $4::text ELSE $5::text END,
        'state','changed','description','cell value'),$3 FROM generate_series(1,501) n`,
    [row(1).slice(0, -1), sheetId, creator, bob, alice])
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
