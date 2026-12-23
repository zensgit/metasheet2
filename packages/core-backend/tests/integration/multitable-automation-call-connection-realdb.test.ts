/**
 * iPaaS S3-a1 — saving `call_connection` rules on real tables: the action CHECK, the live-authority predicate over
 * real RBAC rows, two saves racing for one row, and the retry refusal. The port is a fake; no external system.
 * Two-point wired (plugin-tests.yml multitable real-DB step + vitest.config.ts exclude); EXPECT_DB sentinel.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { clearConnectionCallPortForTest, registerConnectionCallPort } from '../../src/core/connection-call-port'
import { db } from '../../src/db/db'
import { down, up } from '../../src/db/migrations/zzzz20261223120000_add_call_connection_automation_action'
import { poolManager } from '../../src/integration/db/connection-pool'
import { EventBus } from '../../src/integration/events/event-bus'
import { AutomationService, parseCreateRuleInput, parseUpdateRuleInput } from '../../src/multitable/automation-service'
import { STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV } from '../../src/multitable/stock-preparation-manual-rows-gate'

const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip
const itIfExpectDb = process.env.EXPECT_DB === '1' ? it : it.skip
itIfExpectDb('sentinel: EXPECT_DB lane must have DATABASE_URL (a DB-expected run must never skip-green)', () => {
  expect(process.env.DATABASE_URL).toBeTruthy()
})

const RUN = randomUUID().slice(0, 8)
const TENANT = `tenant_cc_${RUN}`
const SHEET = `sheet_cc_${RUN}`
const CREATOR = `u_cc_creator_${RUN}`
const ADMIN_ELSEWHERE = `u_cc_admin_${RUN}`
const ROLE = `role_cc_${RUN}`
const ENV = ['INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED', STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV]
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
    // Both may manage automations; only the creator is a member of the rule's tenant.
    for (const [user, tenant] of [[CREATOR, TENANT], [ADMIN_ELSEWHERE, `${TENANT}_other`]]) {
      await q(`INSERT INTO users (id, email, name, password_hash, role, is_active) VALUES ($1, $2, $1, 'x', 'user', true)`, [user, `${user}@example.test`])
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [user, tenant])
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)`, [user, ROLE])
    }
    service = new AutomationService(new EventBus(), db as never, q as never)
    await (service as unknown as { scheduler: { destroy(): Promise<void> } }).scheduler.destroy()
    registerConnectionCallPort('plugin-integration-core', {
      async describeRead({ operation }) {
        described += 1
        const between = duringDescribe
        duringDescribe = null
        if (between) await between()
        return {
          ok: true, systemId: 'sys_1', requiredKind: 'data-source:sql-readonly', workspaceId: ROW_WORKSPACE,
          contentKey: `content-${operation.configId}`, mode: 'list_page', rowSource: 'adapter_records', requiredNamedInputs: [], columns: ['code'],
        }
      },
      async callRead() { throw new Error('nothing may read in this file') },
    })
  })
  beforeEach(() => { described = 0; duringDescribe = null })
  afterAll(async () => {
    clearConnectionCallPortForTest()
    for (const key of ENV) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
    await q(`DELETE FROM multitable_automation_executions WHERE sheet_id = $1`, [SHEET])
    await q(`DELETE FROM automation_rules WHERE sheet_id = $1`, [SHEET])
    await q(`DELETE FROM integration_stock_prep_project_target WHERE sheet_id = $1`, [SHEET])
    await q(`DELETE FROM user_roles WHERE role_id = $1`, [ROLE])
    await q(`DELETE FROM role_permissions WHERE role_id = $1`, [ROLE])
    await q(`DELETE FROM roles WHERE id = $1`, [ROLE])
    await q(`DELETE FROM user_orgs WHERE user_id = ANY($1)`, [[CREATOR, ADMIN_ELSEWHERE]])
    await q(`DELETE FROM users WHERE id = ANY($1)`, [[CREATOR, ADMIN_ELSEWHERE]])
  })

  const create = (actions: Array<{ type: string; config: unknown }>) => service.createRule(SHEET, parseCreateRuleInput({
    name: 'x', ...trigger, actions, actionType: actions[0].type, actionConfig: actions[0].config,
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

  it('the migration admits the type, refuses to be undone while a rule uses it, and round-trips', async () => {
    const rule = await create([{ type: 'record_click', config: {} }, call('cfg_e')])
    await q(`DELETE FROM automation_rules WHERE sheet_id = $1 AND id <> $2`, [SHEET, rule.id])
    const constraint = async () => String(((await q(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'chk_automation_action_type'`)).rows[0] as { def: string }).def)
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
    }
    expect(await constraint()).toContain('call_connection')
  })
})
