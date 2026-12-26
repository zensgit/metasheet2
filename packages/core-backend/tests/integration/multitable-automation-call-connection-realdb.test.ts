/**
 * iPaaS S3-a1 / S3-a2 — saving and running `call_connection` rules on real tables: the action CHECK, the
 * live-authority predicate over real RBAC rows, two saves racing for one row, the retry refusal, and where the
 * values a run read can be found afterwards (nowhere). The port is a fake; no external system.
 * Two-point wired (plugin-tests.yml multitable real-DB step + vitest.config.ts exclude); EXPECT_DB sentinel.
 */
import { randomUUID } from 'node:crypto'
import express, { type Request } from 'express'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import supertest from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearConnectionCallPortForTest, registerConnectionCallPort } from '../../src/core/connection-call-port'
import { db } from '../../src/db/db'
import { registry } from '../../src/metrics/metrics'
import { CALL_CONNECTION_STEP_TIMEOUT_MS } from '../../src/multitable/automation-call-connection-run'
import { down, up } from '../../src/db/migrations/zzzz20261223120000_add_call_connection_automation_action'
import { down as transformDown, up as transformUp } from '../../src/db/migrations/zzzz20261223130000_add_transform_records_automation_action'
import { readPickedRow } from '../../src/integration/automation-picked-row'
import { createYidaSheetSourceHostDependencies } from '../../src/integration/yida-sheet-source-host'
import { poolManager } from '../../src/integration/db/connection-pool'
import { EventBus } from '../../src/integration/events/event-bus'
import { AutomationService, parseCreateRuleInput, parseUpdateRuleInput, toExecutorRule } from '../../src/multitable/automation-service'
import { createAutomationRoutes } from '../../src/routes/automation'
import { STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV } from '../../src/multitable/stock-preparation-manual-rows-gate'

const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip
const itIfExpectDb = process.env.EXPECT_DB === '1' ? it : it.skip
itIfExpectDb('sentinel: EXPECT_DB lane must have DATABASE_URL (a DB-expected run must never skip-green)', () => {
  expect(process.env.DATABASE_URL).toBeTruthy()
})

const RUN = randomUUID().slice(0, 8)
const TENANT = `tenant_cc_${RUN}`
const SHEET = `sheet_cc_${RUN}`
const OTHER_SHEET = `sheet_cc_other_${RUN}`
const CREATOR = `u_cc_creator_${RUN}`
const OWNER = `u_cc_owner_${RUN}`
const ADMIN_ELSEWHERE = `u_cc_admin_${RUN}`
const ROLE = `role_cc_${RUN}`
const ENV = [
  'INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED', 'INTEGRATION_AUTOMATION_CALL_CONNECTION_SCHEDULE_ENABLED',
  'INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED', 'INTEGRATION_AUTOMATION_ROW_FILL_ENABLED',
  'AUTOMATION_STEP_OUTPUTS_ENABLED', STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV,
]
const q = (sqlText: string, params?: unknown[]) => poolManager.get().query(sqlText, params)

/** The row's own workspace, whatever hint the client sent. */
const ROW_WORKSPACE = `ws_cc_${RUN}`
const call = (configId: string, extra: Record<string, unknown> = {}) => ({
  type: 'call_connection',
  config: { operation: { kind: 'read_source_config', configId, workspaceId: ROW_WORKSPACE, ...extra } },
})
// 1 January only; the scheduler is destroyed before any save, so nothing here ever fires.
const trigger = { triggerType: 'schedule.cron', triggerConfig: { cron: '0 6 1 1 *', timezone: 'UTC' } }

describeIfDatabase('call_connection rules on real tables', () => {
  const savedEnv = Object.fromEntries(ENV.map((key) => [key, process.env[key]]))
  let service: AutomationService
  /** Runs once, inside the next describe: how another save lands between this one's read and its write. */
  let duringDescribe: (() => Promise<unknown>) | null = null
  let described = 0
  /** What the read answers; the saving tests never get there. */
  const nothingMayRead = async (): Promise<unknown> => { throw new Error('nothing may read in this test') }
  let read: (input: { inputs: { key?: unknown } }) => Promise<unknown> = nothingMayRead
  let refusal: string | null = null
  let columns = ['code']

  beforeAll(async () => {
    for (const key of ENV) process.env[key] = 'true'
    const { rows } = await q(`SELECT to_regclass('integration_stock_prep_project_target') IS NOT NULL AS present`)
    if (!(rows[0] as { present: boolean }).present) {
      await q(readFileSync(path.join(__dirname, '..', '..', 'migrations', '087_create_integration_stock_prep_project_target.sql'), 'utf8'))
    }
    await q(
      `INSERT INTO integration_stock_prep_project_target (id, tenant_id, project_no, sheet_id, object_id, status, created_by) VALUES ($1, $2, $3, $4, $5, 'active', 'syn')`,
      [`pt_${SHEET}`, TENANT, `P-${RUN}`, SHEET, `obj_${SHEET}`],
    )
    await q(`INSERT INTO permissions (code, name) SELECT $1::varchar, $1::varchar WHERE NOT EXISTS (SELECT 1 FROM permissions WHERE code = $1::varchar)`, ['workflow:write'])
    await q(`INSERT INTO roles (id, name) VALUES ($1, $1)`, [ROLE])
    await q(`INSERT INTO role_permissions (role_id, permission_code) VALUES ($1, 'workflow:write')`, [ROLE])
    // The connection owner lends only a data identity and has no roles.
    for (const [user, tenant] of [[CREATOR, TENANT], [ADMIN_ELSEWHERE, `${TENANT}_other`], [OWNER, TENANT]]) {
      await q(`INSERT INTO users (id, email, name, password_hash, role, is_active) VALUES ($1, $2, $1, 'x', 'user', true)`, [user, `${user}@example.test`])
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [user, tenant])
      if (user !== OWNER) await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)`, [user, ROLE])
    }
    service = new AutomationService(new EventBus(), db as never, q as never)
    await (service as unknown as { scheduler: { destroy(): Promise<void> } }).scheduler.destroy()
    registerConnectionCallPort('plugin-integration-core', {
      async describeRead({ operation, acceptShared }) {
        described += 1
        const between = duringDescribe
        duringDescribe = null
        if (between) await between()
        if (refusal) return { ok: false, reason: refusal }
        const shared = operation.configId === 'cfg_shared'
        if (shared && !acceptShared) return { ok: false, reason: 'system_unavailable' }
        return {
          ...(shared ? { share: { grantId: 'grant_1', ownerId: OWNER } } : {}),
          ok: true, systemId: 'sys_1', requiredKind: 'data-source:sql-readonly', workspaceId: ROW_WORKSPACE,
          contentKey: `content-${operation.configId}`, mode: 'list_page', rowSource: 'adapter_records', requiredNamedInputs: operation.configId.startsWith('keyed') ? ['key'] : [], columns,
        }
      },
      callRead: (input) => read(input),
    })
  })
  beforeEach(() => { described = 0; duringDescribe = null; read = nothingMayRead; refusal = null; columns = ['code'] })
  afterAll(async () => {
    clearConnectionCallPortForTest()
    for (const key of ENV) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
    await q(`DELETE FROM multitable_automation_executions WHERE sheet_id = $1`, [SHEET])
    await q(`DELETE FROM automation_rules WHERE sheet_id = $1`, [SHEET])
    await q(`DELETE FROM meta_record_revisions WHERE sheet_id = $1`, [SHEET])
    await q(`DELETE FROM meta_records WHERE sheet_id = ANY($1)`, [[SHEET, OTHER_SHEET]])
    await q(`DELETE FROM meta_fields WHERE sheet_id = ANY($1)`, [[SHEET, OTHER_SHEET]])
    await q(`DELETE FROM meta_sheets WHERE id = ANY($1)`, [[SHEET, OTHER_SHEET]])
    await q(`DELETE FROM integration_stock_prep_project_target WHERE sheet_id = $1`, [SHEET])
    await q(`DELETE FROM user_roles WHERE role_id = $1`, [ROLE])
    await q(`DELETE FROM role_permissions WHERE role_id = $1`, [ROLE])
    await q(`DELETE FROM roles WHERE id = $1`, [ROLE])
    await q(`DELETE FROM user_orgs WHERE user_id = ANY($1)`, [[CREATOR, ADMIN_ELSEWHERE, OWNER]])
    await q(`DELETE FROM users WHERE id = ANY($1)`, [[CREATOR, ADMIN_ELSEWHERE, OWNER]])
  })

  const create = (actions: Array<{ type: string; config: unknown }>, extra: Record<string, unknown> = {}) => service.createRule(SHEET, parseCreateRuleInput({
    name: 'x', ...trigger, ...extra, actions, actionType: actions[0].type, actionConfig: actions[0].config,
  }, CREATOR))
  const patch = (id: string, body: Record<string, unknown>) => service.updateRule(id, SHEET, parseUpdateRuleInput(body)!, CREATOR)
  const stored = async (id: string) => (await q(`SELECT * FROM automation_rules WHERE id = $1`, [id])).rows[0] as Record<string, unknown>
  const binding = { principalId: CREATOR, tenantId: TENANT }

  it('stores the approved row\'s own workspace, content key and the creator\'s binding', async () => {
    const rule = await create([call('cfg_a')])
    expect((await stored(rule.id)).actions).toEqual([{
      type: 'call_connection',
      config: {
        operation: { kind: 'read_source_config', configId: 'cfg_a', workspaceId: ROW_WORKSPACE, contentKey: 'content-cfg_a' },
        inputs: {}, rowSource: 'adapter_records', connection: { systemId: 'sys_1' }, output: { columns: ['code'] }, binding,
      },
    }])
  })

  it('two saves racing for one row never leave a config without the server\'s stamp', async () => {
    const plain = { type: 'record_click', config: {} }
    const rule = await create([plain])
    // The held save turns the rule into a call; the other one, in between, renames it.
    duringDescribe = () => service.updateRule(rule.id, SHEET, { name: 'renamed meanwhile' }, CREATOR)
    await patch(rule.id, { actions: [call('cfg_b')], actionType: 'call_connection', actionConfig: call('cfg_b').config })
    expect(described, 'the save that lost the race was judged again').toBeGreaterThanOrEqual(3)
    const row = await stored(rule.id) as { name: string; action_config: { binding: unknown }; actions: Array<{ config: { binding: unknown } }> }
    expect(row.name).toBe('renamed meanwhile')
    expect([row.action_config.binding, row.actions[0].config.binding]).toEqual([binding, binding])
  })

  it('a trigger change that lands during a save is judged together with it', async () => {
    const rule = await create([{ type: 'record_click', config: {} }])
    duringDescribe = () => service.updateRule(rule.id, SHEET, { triggerType: 'record.created', triggerConfig: {} }, CREATOR)
    await expect(patch(rule.id, { actions: [call('cfg_c')], actionType: 'call_connection', actionConfig: call('cfg_c').config }))
      .rejects.toThrow('only allowed on a schedule.cron or schedule.interval trigger')
    expect(await stored(rule.id)).toMatchObject({ trigger_type: 'record.created', action_type: 'record_click' })
  })

  it('a retry by an administrator outside the rule\'s tenant is refused before the port and the one-time marker', async () => {
    const rule = await create([call('cfg_d')])
    const executionId = `axe_cc_${RUN}`
    await q(
      `INSERT INTO multitable_automation_executions (id, rule_id, sheet_id, triggered_by, triggered_at, status, steps, trigger_event)
       VALUES ($1, $2, $3, 'schedule', now(), 'failed', '[]'::jsonb, '{"_triggeredBy":"schedule"}'::jsonb)`,
      [executionId, rule.id, SHEET],
    )
    described = 0
    expect(await service.retryExecution(executionId, ADMIN_ELSEWHERE)).toMatchObject({ status: 409, code: 'CALL_CONNECTION_USER_UNAUTHORIZED' })
    expect(described).toBe(0)
    const { rows } = await q(`SELECT first_retry_attempted_at FROM multitable_automation_executions WHERE id = $1`, [executionId])
    expect(rows).toEqual([{ first_retry_attempted_at: null }])
  })

  const fire = async (id: string) => service.executeRule(toExecutorRule((await service.getRule(id))!), { _triggeredBy: 'schedule' })
  const verdicts = (execution: { steps: Array<{ status: string; error?: string }> }) => execution.steps.map(({ status, error }) => error ?? status)
  const answer = (code: string) => ({ outcome: 'completed', reason: 'ok', capReached: false, complete: true, durationMs: 1, data: { columns: ['code'], rows: [{ code }] } })

  it.each(['cfg_run', 'cfg_shared'])('%s releases authority locks before the read and stops after revocation', async (configId) => {
    const rule = await create([call(configId)])
    const shared = configId === 'cfg_shared'
    read = async () => {
      // Would wait for a lock the authority transaction still held.
      await poolManager.get().transaction(async ({ query }) => {
        await query(`SET LOCAL lock_timeout = '1s'`)
        await query(`UPDATE user_roles SET role_id = role_id WHERE user_id = $1`, [CREATOR])
        await query(`UPDATE users SET name = name WHERE id = $1`, [CREATOR])
        if (shared) {
          await query(`UPDATE users SET name = name WHERE id = $1`, [OWNER])
          await query(`UPDATE user_orgs SET is_active = is_active WHERE user_id = $1 AND org_id = $2`, [OWNER, TENANT])
        }
      })
      return answer('A')
    }
    expect(verdicts(await fire(rule.id))).toEqual(['success'])
    read = nothingMayRead
    if (shared) await q(`UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2`, [OWNER, TENANT])
    else await q(`DELETE FROM user_roles WHERE user_id = $1`, [CREATOR])
    try {
      expect(verdicts(await fire(rule.id))).toEqual(['skipped(principal_unauthorized)'])
    } finally {
      if (shared) await q(`UPDATE user_orgs SET is_active = true WHERE user_id = $1 AND org_id = $2`, [OWNER, TENANT])
      else await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)`, [CREATOR, ROLE])
    }
  })

  it('a read retired, gone or changed since the save is not made', async () => {
    const rule = await create([call('cfg_drift')])
    for (const reason of ['operation_not_approved', 'operation_not_found']) {
      refusal = reason
      expect(verdicts(await fire(rule.id))).toEqual([`skipped(${reason})`])
    }
    refusal = null
    columns = ['code', 'price']
    expect(verdicts(await fire(rule.id))).toEqual(['skipped(operation_changed)'])
  })

  it('no value a run read is stored in any table or written to the log, whether it succeeds, fails or never answers', async () => {
    const SENTINEL = `sentinel${RUN}`
    const logged: string[] = []
    const spies = [
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { logged.push(String(chunk)); return true }),
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { logged.push(String(chunk)); return true }),
      ...(['log', 'info', 'warn', 'error'] as const).map((method) => vi.spyOn(console, method).mockImplementation((...args) => { logged.push(args.map(String).join(' ')) })),
    ]
    const executions: string[] = []
    const keysAsked: unknown[] = []
    try {
      const list = call('cfg_list')
      const lookup = call('keyed_1')
      const rule = await create([
        { ...list, config: { ...list.config, stepKey: 'list' } },
        { type: 'transform_records', config: { stepKey: 'shaped', source: { fromStep: 'list' }, mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ sourceField: 'code', targetField: 'item', transform: [{ fn: 'trim' }] }] } } },
        { ...lookup, config: { ...lookup.config, inputs: { key: '{{steps.shaped.output.first.item}}' } } },
      ], { executionMode: 'workflow_job_v1' })
      const setTimer = globalThis.setTimeout
      // The database driver's own query limit is the same 30 seconds; shortening that one too made this fail on a slow runner.
      const fromDriver = () => /[\\/]pg[\\/]lib[\\/]/.test(new Error().stack ?? '')
      spies.push(vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number, ...args: unknown[]) => setTimer(run, ms === CALL_CONNECTION_STEP_TIMEOUT_MS && !fromDriver() ? 150 : ms, ...args)) as never) as never)
      let answerLate = () => {}
      const outcomes: Array<[() => Promise<unknown>, string]> = [
        [async () => answer(`${SENTINEL}-second`), 'success'],
        [async () => { throw Object.assign(new Error(`${SENTINEL}-message`), { cause: `${SENTINEL}-cause` }) }, 'failed(source_error)'],
        [async () => ({ reason: 'source_error', errorClass: `${SENTINEL}-class`, detail: `${SENTINEL}-detail` }), 'failed(source_error)'],
        // Really runs out of time; its answer comes after the step has ended.
        [() => new Promise((resolve) => { answerLate = () => resolve(answer(`${SENTINEL}-late`)) }), 'failed(timeout)'],
      ]
      for (const [second, verdict] of outcomes) {
        read = async ({ inputs }) => {
          if (inputs.key === undefined) return answer(SENTINEL)
          keysAsked.push(inputs.key)
          return second()
        }
        const execution = await fire(rule.id)
        executions.push(execution.id)
        expect(verdicts(execution)).toEqual(['success', 'success', verdict])
      }
      answerLate()
      await new Promise((resolve) => setTimer(resolve, 20))
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
    // The value did flow from one step to the next, so the searches below have something to miss.
    expect(keysAsked).toEqual([SENTINEL, SENTINEL, SENTINEL, SENTINEL])
    expect(logged.join('\n')).not.toContain(SENTINEL)
    expect(await registry.metrics()).not.toContain(SENTINEL)
    const { rows: jobs } = await q(`SELECT result FROM multitable_automation_jobs WHERE execution_id = ANY($1)`, [executions])
    expect(jobs, 'one job row per step').toHaveLength(12)

    const { rows: stepRows } = await q(`SELECT steps FROM multitable_automation_executions WHERE id = ANY($1)`, [executions])
    expect(stepRows).toHaveLength(4)
    const tables = (await q(`SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')`)).rows as Array<{ name: string }>
    const holding = async (text: string) => (await q(tables.map(({ name }) => `SELECT '${name}' AS name WHERE EXISTS (SELECT 1 FROM ${name} t WHERE t::text LIKE '%' || $1 || '%')`).join(' UNION ALL '), [text])).rows
    expect(await holding(SENTINEL)).toEqual([])
    expect(await holding(executions[0]), 'the search finds what is there').toContainEqual({ name: 'public.multitable_automation_executions' })
  })

  describe('the manual preview', () => {
    const FIELD = `fld_cc_${RUN}`
    const ITEM = `item${RUN}`
    const FOUND = `found${RUN}`
    const recordOf = (sheet: string) => `rec_${sheet}`
    const request = { user: { id: CREATOR }, authenticatedTenantId: TENANT } as unknown as Request
    const preview = (ruleId: string, recordId?: string, actorId = CREATOR) => service.previewSteps(
      { actorId, tenantId: TENANT, sheetId: SHEET, ruleId }, recordId === undefined ? {} : { recordId },
      { readRow: (id, wanted) => readPickedRow(request, { sheetId: SHEET, recordId: id, columns: wanted }, createYidaSheetSourceHostDependencies()) },
    )
    const refusalOf = (work: Promise<unknown>) => work.then(() => 'answered', (error: Error) => error.message)
    let ruleId = ''
    let calls: unknown[] = []

    beforeAll(async () => {
      await q(`INSERT INTO permissions (code, name) SELECT c, c FROM unnest($1::varchar[]) c WHERE NOT EXISTS (SELECT 1 FROM permissions p WHERE p.code = c)`, [['multitable:read', 'multitable:write']])
      await q(`INSERT INTO role_permissions (role_id, permission_code) SELECT $1, c FROM unnest($2::varchar[]) c`, [ROLE, ['multitable:read', 'multitable:write']])
      for (const sheet of [SHEET, OTHER_SHEET]) {
        await q(`INSERT INTO meta_sheets (id, name) VALUES ($1, $1)`, [sheet])
        await q(`INSERT INTO meta_records (id, sheet_id, data) VALUES ($1, $2, $3::jsonb)`, [recordOf(sheet), sheet, JSON.stringify({ [FIELD]: ITEM })])
      }
      await q(`INSERT INTO meta_fields (id, sheet_id, name, type, "order") VALUES ($1, $2, 'Item', 'string', 1)`, [FIELD, SHEET])
      const keyed = call('keyed_p')
      ruleId = (await create([
        { ...keyed, config: { ...keyed.config, stepKey: 'found', rowInput: { columns: { item: FIELD } }, inputs: { key: '{{row.item}}' } } },
        { type: 'transform_records', config: { stepKey: 'shaped', source: { fromStep: 'found', withRow: true }, mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ sourceField: 'item', targetField: 'asked' }, { sourceField: 'code', targetField: 'answer' }] } } },
      ], { enabled: false })).id
    })
    beforeEach(() => {
      calls = []
      read = async ({ inputs }) => { calls.push(inputs.key); return answer(FOUND) }
    })

    it('reads by the picked row, returns the rows, and leaves one summary without a value anywhere', async () => {
      const result = await preview(ruleId, recordOf(SHEET))
      expect(result).toMatchObject({ reason: 'ok', columns: ['asked', 'answer'], rows: [{ asked: ITEM, answer: FOUND }] })
      expect(calls).toEqual([ITEM])
      const { rows } = await q(`SELECT id, status, error, trigger_event, rule_snapshot, initiated_by, steps FROM multitable_automation_executions WHERE rule_id = $1 AND triggered_by = 'steps_preview'`, [ruleId])
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ status: 'success', error: null, trigger_event: null, rule_snapshot: null, initiated_by: CREATOR })
      expect((rows[0] as { steps: Array<{ actionType: string }> }).steps.map(({ actionType }) => actionType)).toEqual(['call_connection', 'transform_records'])
      const tables = (await q(`SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')`)).rows as Array<{ name: string }>
      const holding = async (text: string) => (await q(tables.map(({ name }) => `SELECT '${name}' AS name WHERE EXISTS (SELECT 1 FROM ${name} t WHERE t::text LIKE '%' || $1 || '%')`).join(' UNION ALL '), [text])).rows
      expect(await holding(FOUND)).toEqual([])
      expect(await holding(ITEM), 'only the record it was picked from').toEqual([{ name: 'public.meta_records' }])
      // Not a run of the rule: not counted, not listed, not retryable.
      expect((await service.logs.getStats(ruleId)).total).toBe(0)
      expect((await service.logs.getRecent(200)).some(({ ruleId: id }) => id === ruleId)).toBe(false)
      const { id } = rows[0] as { id: string }
      expect((await service.logs.getByRule(ruleId)).map((run) => run.id), 'not the last run of the rule either').not.toContain(id)
      expect((await service.logs.getById(id))?.id).toBe(id)
      expect(await service.retryExecution(id, CREATOR)).toMatchObject({ code: 'NOT_RETRYABLE' })
      await q(`UPDATE multitable_automation_executions SET status = 'failed' WHERE id = $1`, [id])
      expect(await service.retryExecution(id, CREATOR)).toMatchObject({ code: 'MISSING_TRIGGER_EVENT' })
      expect(calls).toHaveLength(1)
    })

    it('a record of another sheet, one that is gone, or one this person may not read sends nothing', async () => {
      for (const recordId of [recordOf(OTHER_SHEET), 'rec_gone']) expect(await preview(ruleId, recordId)).toMatchObject({ reason: 'row_unavailable' })
      await q(`DELETE FROM role_permissions WHERE role_id = $1 AND permission_code LIKE 'multitable:%'`, [ROLE])
      try {
        expect(await preview(ruleId, recordOf(SHEET))).toMatchObject({ reason: 'row_unavailable' })
      } finally {
        await q(`INSERT INTO role_permissions (role_id, permission_code) SELECT $1, c FROM unnest($2::varchar[]) c`, [ROLE, ['multitable:read', 'multitable:write']])
      }
      expect(calls).toEqual([])
    })

    it('only the owner may ask, and only on the rule\'s own live sheet', async () => {
      expect(await refusalOf(preview(ruleId, recordOf(SHEET), ADMIN_ELSEWHERE))).toBe('STEPS_PREVIEW_DENIED')
      await q(`UPDATE meta_sheets SET deleted_at = now() WHERE id = $1`, [SHEET])
      try {
        expect(await refusalOf(preview(ruleId, recordOf(SHEET)))).toBe('STEPS_PREVIEW_NOT_FOUND')
      } finally {
        await q(`UPDATE meta_sheets SET deleted_at = NULL WHERE id = $1`, [SHEET])
      }
      expect(calls).toEqual([])
    })

    it.each([
      ['membership', `UPDATE user_orgs SET is_active = false WHERE user_id = $1`, `UPDATE user_orgs SET is_active = true WHERE user_id = $1`],
      ['role', `DELETE FROM user_roles WHERE user_id = $1`, `INSERT INTO user_roles (user_id, role_id) VALUES ($1, '${ROLE}')`],
      ['ownership', `UPDATE automation_rules SET created_by = 'someone' WHERE created_by = $1 AND enabled = false`, `UPDATE automation_rules SET created_by = $1 WHERE created_by = 'someone'`],
    ])('%s taken away while the read is out: the rows are withheld', async (_name, revoke, restore) => {
      read = async () => { calls.push('sent'); await q(revoke, [CREATOR]); return answer(FOUND) }
      try {
        expect(await refusalOf(preview(ruleId, recordOf(SHEET)))).toBe('STEPS_PREVIEW_DENIED')
      } finally {
        await q(restore, [CREATOR])
      }
      expect(calls).toEqual(['sent'])
    })

    it('a confirmed write-back lands once, as the person\'s edit, and never over a row that moved on', async () => {
      const RESULT = `fld_wb_${RUN}`
      const RECORD = `rec_wb_${RUN}`
      await q(`INSERT INTO meta_fields (id, sheet_id, name, type, "order") VALUES ($1, $2, 'Result', 'string', 2)`, [RESULT, SHEET])
      await q(`INSERT INTO meta_records (id, sheet_id, data) VALUES ($1, $2, $3::jsonb)`, [RECORD, SHEET, JSON.stringify({ [FIELD]: ITEM, [RESULT]: 'before' })])
      const keyed = call('keyed_wb')
      const rule = await create([
        { ...keyed, config: { ...keyed.config, stepKey: 'found', rowInput: { columns: { item: FIELD }, writeBack: { [RESULT]: 'code' } }, inputs: { key: '{{row.item}}' } } },
      ], { enabled: false })
      const app = express()
      app.use(express.json())
      app.use((req, _res, next) => { Object.assign(req, { user: { id: CREATOR }, authenticatedTenantId: TENANT }); next() })
      app.use(createAutomationRoutes(service))
      const post = (tail: string, body: object) => supertest(app).post(`/sheets/${SHEET}/automations/${rule.id}/steps-preview${tail}`).send(body)
      const offer = async () => (await post('', { recordId: RECORD })).body.preview.writeBack as { ready: boolean; recordVersion: number; digest: string }
      const confirm = ({ recordVersion, digest }: { recordVersion: number; digest: string }) => post('/write-back', { recordId: RECORD, recordVersion, digest })
      const row = async () => (await q(`SELECT version, data FROM meta_records WHERE id = $1`, [RECORD])).rows[0] as { version: number; data: Record<string, unknown> }

      const privateRule = await supertest(app).post(`/sheets/${SHEET}/row-fills/${rule.id}`).send({ recordId: RECORD })
      expect([privateRule.status, privateRule.body.error?.code]).toEqual([404, 'ROW_FILL_NOT_FOUND'])
      const first = await offer()
      expect(first).toMatchObject({ ready: true, changes: [{ fieldId: RESULT, column: 'code', current: 'before', value: FOUND }] })
      expect((await row()).data[RESULT], 'a preview writes nothing').toBe('before')

      const [one, two] = await Promise.all([confirm(first), confirm(first)])
      expect([one.status, two.status].sort(), JSON.stringify([one.body, two.body])).toEqual([200, 409])
      const written = await row()
      expect([Number(written.version), written.data[RESULT], written.data[FIELD]]).toEqual([first.recordVersion + 1, FOUND, ITEM])
      const { rows: revisions } = await q(`SELECT actor_id, changed_field_ids FROM meta_record_revisions WHERE record_id = $1`, [RECORD])
      expect(revisions).toEqual([{ actor_id: CREATOR, changed_field_ids: [RESULT] }])

      const stale = await offer()
      await q(`UPDATE meta_records SET data = data || $2::jsonb, version = version + 1 WHERE id = $1`, [RECORD, JSON.stringify({ [RESULT]: 'by hand' })])
      expect((await confirm(stale)).body.error.code).toBe('ROW_WRITEBACK_CHANGED')
      expect((await row()).data[RESULT]).toBe('by hand')

      const fresh = await offer()
      await q(`DELETE FROM role_permissions WHERE role_id = $1 AND permission_code = 'multitable:write'`, [ROLE])
      try {
        expect((await confirm(fresh)).status).toBe(403)
      } finally {
        await q(`INSERT INTO role_permissions (role_id, permission_code) VALUES ($1, 'multitable:write')`, [ROLE])
      }
      expect((await row()).data[RESULT]).toBe('by hand')
    })
  })

  const constraintDef = async () => String(((await q(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'chk_automation_action_type'`)).rows[0] as { def: string }).def)

  it('the transform migration refuses to be undone while a rule uses it', async () => {
    const list = call('cfg_list')
    const rule = await create([
      { ...list, config: { ...list.config, stepKey: 'list' } },
      { type: 'transform_records', config: { stepKey: 'shaped', source: { fromStep: 'list' }, mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ sourceField: 'code', targetField: 'item' }] } } },
    ])
    await expect(db.transaction().execute((trx) => transformDown(trx as never))).rejects.toThrow('transform_records rules still exist')
    expect(await constraintDef()).toContain('transform_records')
    await q(`DELETE FROM automation_rules WHERE id = $1`, [rule.id])
  })

  it('neither migration is undone while a branch holds its step; json that is no step does not count', async () => {
    const undo = (migration: typeof down) => db.transaction().execute(async (trx) => {
      await migration(trx as never)
      throw new Error('undone') // rolls the narrower constraint back
    })
    for (const [type, migration] of [['call_connection', down], ['transform_records', transformDown]] as const) {
      const actions = [{ type, config: {} }]
      for (const [actionConfig, list, outcome] of [
        [{ branches: [{ key: 'a', actions }] }, null, `${type} rules still exist`],
        [{}, [{ type: 'record_click', config: {} }, { type: 'condition_branch', config: { branches: [], defaultBranch: { key: 'd', actions } } }], `${type} rules still exist`],
        [{ note: type }, type, 'undone'],
        [null, null, 'undone'],
      ] as const) {
        await q(`DELETE FROM automation_rules WHERE sheet_id = $1`, [SHEET])
        await q(
          `INSERT INTO automation_rules (id, sheet_id, trigger_type, action_type, action_config, actions) VALUES ($1, $2, 'record.created', 'condition_branch', $3::jsonb, $4::jsonb)`,
          [`rule_nested_${RUN}`, SHEET, JSON.stringify(actionConfig), list && JSON.stringify(list)],
        )
        await expect(undo(migration), JSON.stringify([actionConfig, list])).rejects.toThrow(outcome)
      }
    }
    await q(`DELETE FROM automation_rules WHERE sheet_id = $1`, [SHEET])
  })

  it('the migration admits the type, refuses to be undone while a rule uses it, and round-trips', async () => {
    // The later migration of the same CHECK is undone first and redone last, as the migrator would.
    await q(`DELETE FROM automation_rules WHERE sheet_id = $1`, [SHEET])
    await db.transaction().execute((trx) => transformDown(trx as never))
    expect(await constraintDef()).not.toContain('transform_records')
    const rule = await create([{ type: 'record_click', config: {} }, call('cfg_e')])
    await q(`DELETE FROM automation_rules WHERE sheet_id = $1 AND id <> $2`, [SHEET, rule.id])
    const constraint = constraintDef
    await expect(db.transaction().execute((trx) => down(trx as never))).rejects.toThrow('call_connection rules still exist')
    expect(await constraint(), 'the refused down changed nothing').toContain('call_connection')
    await q(`DELETE FROM automation_rules WHERE id = $1 OR (sheet_id = $2 AND action_type = 'call_connection')`, [rule.id, SHEET])
    await db.transaction().execute((trx) => down(trx as never))
    try {
      const def = await constraint()
      expect(def).not.toContain('call_connection')
      expect(def).toContain('run_integration_job')
    } finally {
      await up(db as never)
      await transformUp(db as never)
    }
    expect(await constraint()).toContain('call_connection')
    expect(await constraint()).toContain('transform_records')
  })
})
