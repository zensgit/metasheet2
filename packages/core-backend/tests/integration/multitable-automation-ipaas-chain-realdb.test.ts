/**
 * iPaaS, end to end on real PostgreSQL: the REAL plugin port, registry, share store and SQL adapter under the real
 * automation service. A throwaway schema of the same database plays the external source. One owner registers and
 * shares a connection; a colleague saves a rule that reads a list, converts it, branches on what was read and reads
 * once more by key; then the share, the owner and each switch are taken away in turn.
 * Synthetic data only. Two-point wired (plugin-tests.yml multitable real-DB step + vitest.config.ts exclude).
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import express from 'express'
import supertest from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { clearConnectionCallPortForTest, getConnectionCallPort, registerConnectionCallPort } from '../../src/core/connection-call-port'
import { createDataSourcePluginFacade } from '../../src/data-adapters/data-source-plugin-facade'
import { PostgresAdapter } from '../../src/data-adapters/PostgresAdapter'
import { db } from '../../src/db/db'
import { poolManager } from '../../src/integration/db/connection-pool'
import { EventBus } from '../../src/integration/events/event-bus'
import { registry } from '../../src/metrics/metrics'
import { AutomationService, parseCreateRuleInput, parseUpdateRuleInput, toExecutorRule } from '../../src/multitable/automation-service'
import { STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV } from '../../src/multitable/stock-preparation-manual-rows-gate'
import { createAutomationRoutes } from '../../src/routes/automation'
import { dataSourcesRouter, getDataSourceManager, initializeDataSourceManager } from '../../src/routes/data-sources'
import { expectReadStopped } from './data-source-read-deadline'

// The level production logs at, set before the loggers are built: the last case searches what they wrote.
vi.hoisted(() => { process.env.LOG_LEVEL = 'info' })

const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip
const itIfExpectDb = process.env.EXPECT_DB === '1' ? it : it.skip
itIfExpectDb('sentinel: EXPECT_DB lane must have DATABASE_URL (a DB-expected run must never skip-green)', () => {
  expect(process.env.DATABASE_URL).toBeTruthy()
})

const RUN = randomUUID().slice(0, 8)
const TENANT = `tenant_e2e_${RUN}`
const SHEET = `sheet_e2e_${RUN}`
const OWNER = `u_e2e_owner_${RUN}`
const COLLEAGUE = `u_e2e_colleague_${RUN}`
const EDITOR = `u_e2e_editor_${RUN}`
const READER = `u_e2e_reader_${RUN}`
const OUTSIDER = `u_e2e_outsider_${RUN}`
const OTHER_TENANT = `tenant_other_${RUN}`
const OWNER_ROLE = `role_e2e_owner_${RUN}`
const PEOPLE = [
  [OWNER, OWNER_ROLE, ['workflow:write', 'integration:read', 'integration:write', 'data_sources:read', 'data_sources:write', 'multitable:write']],
  [COLLEAGUE, `role_e2e_colleague_${RUN}`, ['workflow:write', 'integration:read', 'multitable:read', 'multitable:write']],
  // As a member of a project sheet: the role holds a grant on the sheet and no platform code.
  [EDITOR, `role_e2e_editor_${RUN}`, []],
  [READER, `role_e2e_reader_${RUN}`, ['multitable:write']],
  [OUTSIDER, `role_e2e_outsider_${RUN}`, ['multitable:write']],
] as const
const EXTERNAL = `ext_e2e_${RUN}`
const SOURCE = `ds_e2e_${RUN}`
const FIELD_ITEM = `fld_e2e_item_${RUN}`
const FIELD_NOTE = `fld_e2e_note_${RUN}`
const FIELD_DAY = `fld_e2e_day_${RUN}`
const RECORD = `rec_e2e_${RUN}`
// What the external tables hold. None of it may be found anywhere else afterwards.
const CODE = `code${RUN}`
const NOTE = `note${RUN}`
const NAME = `name${RUN}`
// The one value a person confirms into the picked row.
const WB_KEY = `picked${RUN}`
const WB_NOTE = `written${RUN}`

const SWITCHES = {
  action: 'INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED',
  schedule: 'INTEGRATION_AUTOMATION_CALL_CONNECTION_SCHEDULE_ENABLED',
  outputs: 'AUTOMATION_STEP_OUTPUTS_ENABLED',
  conditions: 'INTEGRATION_AUTOMATION_STEP_CONDITIONS_ENABLED',
  branches: 'INTEGRATION_AUTOMATION_BRANCH_STEPS_ENABLED',
  writeBack: 'INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED',
  rowFill: 'INTEGRATION_AUTOMATION_ROW_FILL_ENABLED',
  sharing: 'INTEGRATION_CONNECTION_SHARING_ENABLED',
  projectSheets: STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV,
} as const
const ENV = Object.values(SWITCHES)

const q = (sqlText: string, params?: unknown[]) => poolManager.get().query(sqlText, params)

type Handler = (req: unknown, res: unknown) => Promise<unknown>
type PluginUser = { id: string; tenantId: string; permissions: string[] }

describeIfDatabase.sequential('iPaaS chain: shared connection, rule, preview, schedule, write-back — real PostgreSQL', () => {
  const savedEnv = Object.fromEntries(ENV.map((key) => [key, process.env[key]]))
  const routes = new Map<string, Handler>()
  const pluginLog: string[] = []
  let service: AutomationService
  let plugin: { activate(context: unknown): Promise<void>; deactivate(): Promise<void> }
  let app: express.Express
  let systemId = ''
  let listConfig = ''
  let keyedConfig = ''
  let ruleId = ''
  /** The last hop in core before the driver: every statement the external schema is asked passes here. */
  let selects: ReturnType<typeof vi.spyOn>
  /** Everything written to the process's output while this file runs; the spies pass it on. */
  let logSpies: Array<ReturnType<typeof vi.spyOn>> = []
  /** Every refusal a person was shown. */
  const refusals: string[] = []
  const said = <T extends { status: number; body: unknown }>(answer: T): T => { if (answer.status >= 400) refusals.push(JSON.stringify(answer.body)); return answer }
  const told = (error: Error & { code?: string }): never => { refusals.push(`${error.code} ${error.message}`); throw error }
  const otherHost = () => (new URL(process.env.DATABASE_URL!).hostname === 'localhost' ? '127.0.0.1' : 'localhost')

  const owner: PluginUser = { id: OWNER, tenantId: TENANT, permissions: ['integration:write', 'integration:read'] }

  /** A plugin route, called as the host would after authentication. */
  const route = async (method: string, routePath: string, user: PluginUser, extra: { params?: object; body?: object; query?: object } = {}) => {
    const handler = routes.get(`${method} ${routePath}`)
    if (!handler) throw new Error(`route ${method} ${routePath} is not registered`)
    const answer = { status: 200, body: undefined as unknown as { ok: boolean; data?: Record<string, unknown>; error?: { code: string } } }
    const res = {
      status(code: number) { answer.status = code; return res },
      json(body: never) { answer.body = body; return res },
      set() { return res },
      setHeader() { return res },
    }
    await handler({ user, authenticatedTenantId: user.tenantId, headers: {}, params: {}, body: {}, query: {}, ...extra }, res)
    return answer
  }
  const share = () => route('POST', '/api/integration/external-systems/:id/share', owner, { params: { id: systemId }, body: { shared: true } })
  const revoke = () => route('DELETE', '/api/integration/external-systems/:id/share', owner, { params: { id: systemId } })
  const grants = async () => (await q(`SELECT id, revoked_at IS NULL AS live FROM integration_connection_shares WHERE system_id = $1 ORDER BY created_at`, [systemId])).rows as Array<{ id: string; live: boolean }>

  const as = (user: string) => ({ 'x-e2e-user': user })
  const call = (configId: string, extra: Record<string, unknown> = {}) => ({
    type: 'call_connection', config: { operation: { kind: 'read_source_config', configId, workspaceId: null }, ...extra },
  })
  const chain = () => [
    call(listConfig, { stepKey: 'list' }),
    {
      type: 'transform_records',
      config: { stepKey: 'shaped', source: { fromStep: 'list' }, mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ sourceField: 'code', targetField: 'item', transform: [{ fn: 'trim' }] }] } },
    },
    {
      type: 'condition_branch',
      config: {
        branches: [{
          key: 'found',
          conditions: { conjunction: 'AND', conditions: [{ fieldId: 'steps.list.output.count', operator: 'greater_than', value: 0 }] },
          actions: [call(keyedConfig, { stepKey: 'detail', inputs: { key: '{{steps.shaped.output.first.item}}' } })],
        }],
        defaultBranch: { key: 'nothing', actions: [] },
      },
    },
  ]
  // 1 January only, and the scheduler is stopped: a fire happens only when a test asks for one.
  const trigger = { triggerType: 'schedule.cron', triggerConfig: { cron: '0 6 1 1 *', timezone: 'UTC' } }
  const saveAgain = (actor = COLLEAGUE) => service.updateRule(ruleId, SHEET, parseUpdateRuleInput({ actions: chain(), actionType: 'call_connection', actionConfig: chain()[0].config })!, actor)
  /** The schedule's own callback: stored switch, sheet liveness, then the run. */
  const fire = async () => {
    const before = new Set(((await q(`SELECT id FROM multitable_automation_executions WHERE rule_id = $1`, [ruleId])).rows as Array<{ id: string }>).map(({ id }) => id))
    const rule = toExecutorRule((await service.getRule(ruleId))!)
    await (service as unknown as { scheduler: { callback(rule: unknown): Promise<void> } }).scheduler.callback(rule)
    const { rows } = await q(`SELECT id, status, error, steps FROM multitable_automation_executions WHERE rule_id = $1 ORDER BY triggered_at`, [ruleId])
    const fresh = (rows as Array<{ id: string; status: string; error: string | null; steps: Array<{ actionType: string; status: string; error?: string; output?: Record<string, unknown> }> }>).filter(({ id }) => !before.has(id))
    expect(fresh, 'one fire, one execution').toHaveLength(1)
    return fresh[0]
  }
  const jobsOf = async (executionId: string) => ((await q(`SELECT step_key, status FROM multitable_automation_jobs WHERE execution_id = $1 ORDER BY created_at, step_key`, [executionId])).rows as Array<{ step_key: string; status: string }>).map(({ step_key, status }) => [step_key, status])
  const approvedRead = async (config: object) => {
    const saved = await route('POST', '/api/integration/read-source-configs', owner, { body: { config: { version: 1, systemId, requiredKind: 'data-source:sql-readonly', operations: ['read'], ...config } } })
    expect(saved.status, JSON.stringify(saved.body)).toBe(201)
    const id = String(saved.body.data!.id)
    const approved = await route('POST', '/api/integration/read-source-configs/:id/approve', owner, { params: { id } })
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    return id
  }
  const verdicts = (execution: Awaited<ReturnType<typeof fire>>) => execution.steps.map(({ status, error }) => error ?? status)
  const preview = (user = COLLEAGUE, rule = ruleId, body: object = {}) => supertest(app).post(`/sheets/${SHEET}/automations/${rule}/steps-preview`).set(as(user)).send(body)

  /** The host's routes behind a session that is already authenticated. A fresh mount starts the preview's 20-a-minute count again. */
  const mount = () => {
    const host = express()
    host.use(express.json())
    host.use((req, _res, next) => {
      const id = String(req.headers['x-e2e-user'] ?? '')
      Object.assign(req, { user: { id }, authenticatedTenantId: id === OUTSIDER ? OTHER_TENANT : TENANT })
      next()
    })
    host.use(dataSourcesRouter())
    host.use(createAutomationRoutes(service))
    return host
  }

  beforeAll(async () => {
    logSpies = [
      vi.spyOn(process.stdout, 'write'), vi.spyOn(process.stderr, 'write'),
      ...(['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method)),
    ]
    for (const key of ENV) process.env[key] = 'true'
    const { rows } = await q(`SELECT to_regclass('integration_stock_prep_project_target') IS NOT NULL AS present`)
    if (!(rows[0] as { present: boolean }).present) {
      await q(readFileSync(path.join(__dirname, '..', '..', 'migrations', '087_create_integration_stock_prep_project_target.sql'), 'utf8'))
    }

    // The external system: two tables another team owns.
    await q(`CREATE SCHEMA ${EXTERNAL}`)
    await q(`CREATE TABLE ${EXTERNAL}.items (code text PRIMARY KEY, name text NOT NULL, qty integer NOT NULL)`)
    // Two tables, and two columns, that differ only in case: PostgreSQL reads a bare name in lower case.
    await q(`CREATE TABLE ${EXTERNAL}.details ("Code" text, code text, note text, weight integer)`)
    await q(`CREATE TABLE ${EXTERNAL}."Details" (
      "Code" text NOT NULL, code text, note text NOT NULL, weight integer NOT NULL,
      made_on date DEFAULT '2026-12-25', made_at timestamp DEFAULT '2026-12-25 23:30:05', kind char(8) DEFAULT 'A-1', ratio real DEFAULT 2.3
    )`)
    await q(`INSERT INTO ${EXTERNAL}.items VALUES ($1, $2, 3)`, [`  ${CODE}  `, NAME])
    await q(`INSERT INTO ${EXTERNAL}."Details" VALUES ($1, 'other', $2, 7), ($3, 'other', $4, 1)`, [CODE, NOTE, WB_KEY, WB_NOTE])

    await q(
      `INSERT INTO integration_stock_prep_project_target (id, tenant_id, project_no, sheet_id, object_id, status, created_by) VALUES ($1, $2, $3, $4, $5, 'active', 'syn')`,
      [`pt_${SHEET}`, TENANT, `P-${RUN}`, SHEET, `obj_${SHEET}`],
    )
    await q(`INSERT INTO meta_sheets (id, name) VALUES ($1, $1)`, [SHEET])
    await q(`INSERT INTO meta_fields (id, sheet_id, name, type, "order") VALUES ($1, $4, 'Item', 'string', 1), ($2, $4, 'Note', 'string', 2), ($3, $4, 'Day', 'date', 3)`, [FIELD_ITEM, FIELD_NOTE, FIELD_DAY, SHEET])
    await q(`INSERT INTO meta_records (id, sheet_id, data) VALUES ($1, $2, $3::jsonb)`, [RECORD, SHEET, JSON.stringify({ [FIELD_ITEM]: WB_KEY, [FIELD_NOTE]: 'before' })])

    const codes = ['workflow:write', 'integration:read', 'integration:write', 'multitable:read', 'multitable:write', 'data_sources:read', 'data_sources:write']
    await q(`INSERT INTO permissions (code, name) SELECT c, c FROM unnest($1::varchar[]) c WHERE NOT EXISTS (SELECT 1 FROM permissions p WHERE p.code = c)`, [codes])
    for (const [user, role, granted] of PEOPLE) {
      await q(`INSERT INTO roles (id, name) VALUES ($1, $1)`, [role])
      await q(`INSERT INTO role_permissions (role_id, permission_code) SELECT $1, c FROM unnest($2::varchar[]) c`, [role, granted])
      await q(`INSERT INTO users (id, email, name, password_hash, role, is_active) VALUES ($1, $2, $1, 'x', 'user', true)`, [user, `${user}@example.test`])
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`, [user, user === OUTSIDER ? OTHER_TENANT : TENANT])
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)`, [user, role])
      // Both namespaces are admitted per user; without the row the codes above are dropped.
      if (user === OWNER || user === COLLEAGUE) {
        await q(`INSERT INTO user_namespace_admissions (user_id, namespace, enabled) SELECT $1, n, true FROM unnest($2::text[]) n`, [user, ['integration', 'data_sources']])
      }
    }
    await q(`INSERT INTO spreadsheet_permissions (sheet_id, user_id, subject_type, subject_id, perm_code) VALUES ($1, $2, 'user', $2, 'spreadsheet:read'), ($1, NULL, 'role', $3, 'spreadsheet:write')`, [SHEET, READER, `role_e2e_editor_${RUN}`])

    await initializeDataSourceManager(db)
    selects = vi.spyOn(getDataSourceManager(), 'select')
    const record = (level: string) => (...args: unknown[]) => { pluginLog.push(`${level} ${args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')}`) }
    const pool = poolManager.get()
    plugin = createRequire(__filename)(path.join(__dirname, '..', '..', '..', '..', 'plugins', 'plugin-integration-core', 'index.cjs'))
    await plugin.activate({
      api: {
        http: { addRoute: (method: string, routePath: string, handler: Handler) => { routes.set(`${method} ${routePath}`, handler) } },
        database: {
          query: async (sqlText: string, params?: unknown[]) => (await pool.query(sqlText, params)).rows,
          transaction: <T>(work: (trx: { query(sqlText: string, params?: unknown[]): Promise<unknown[]> }) => Promise<T>) => pool.transaction(
            (client) => work({ query: async (sqlText, params) => (await client.query(sqlText, params)).rows }),
          ),
        },
        dataSources: createDataSourcePluginFacade(getDataSourceManager),
      },
      communication: { register() {}, call: async () => { throw new Error('not in this test') }, on() {}, emit() {} },
      logger: { info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') },
      services: {
        security: {
          encrypt: async (value: string) => `enc:${Buffer.from(value, 'utf8').toString('base64')}`,
          decrypt: async (value: string) => Buffer.from(value.slice(4), 'base64').toString('utf8'),
          hash: async (value: string) => `hash:${value}`,
        },
        connectionCall: { register: (port: never) => registerConnectionCallPort('plugin-integration-core', port) },
      },
      config: {},
    })
    expect(getConnectionCallPort(), 'the plugin bound its own port').toBeDefined()

    service = new AutomationService(new EventBus(), db as never, q as never)
    await (service as unknown as { scheduler: { destroy(): Promise<void> } }).scheduler.destroy()
    app = mount()
  }, 60_000)

  afterAll(async () => {
    for (const spy of logSpies) spy.mockRestore()
    selects?.mockRestore()
    await plugin?.deactivate().catch(() => {})
    clearConnectionCallPortForTest()
    await getDataSourceManager().disconnectDataSource(SOURCE).catch(() => {})
    for (const key of ENV) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
    await q(`DELETE FROM multitable_automation_jobs WHERE execution_id IN (SELECT id FROM multitable_automation_executions WHERE sheet_id = $1)`, [SHEET])
    await q(`DELETE FROM multitable_automation_executions WHERE sheet_id = $1`, [SHEET])
    await q(`DELETE FROM automation_rules WHERE sheet_id = $1`, [SHEET])
    await q(`DELETE FROM meta_record_revisions WHERE sheet_id = $1`, [SHEET])
    await q(`DELETE FROM meta_records WHERE sheet_id = $1`, [SHEET])
    await q(`DELETE FROM meta_fields WHERE sheet_id = $1`, [SHEET])
    await q(`DELETE FROM spreadsheet_permissions WHERE sheet_id = $1`, [SHEET])
    await q(`DELETE FROM meta_sheets WHERE id = $1`, [SHEET])
    await q(`DELETE FROM integration_stock_prep_project_target WHERE sheet_id = $1`, [SHEET])
    await q(`DELETE FROM integration_connection_shares WHERE tenant_id = $1`, [TENANT])
    await q(`DELETE FROM integration_read_source_configs WHERE tenant_id = $1`, [TENANT])
    await q(`DELETE FROM integration_external_systems WHERE tenant_id = $1`, [TENANT])
    await q(`DELETE FROM data_sources WHERE id = $1`, [SOURCE])
    const users = PEOPLE.map(([user]) => user)
    const roles = PEOPLE.map(([, role]) => role)
    await q(`DELETE FROM user_namespace_admissions WHERE user_id = ANY($1)`, [users])
    await q(`DELETE FROM user_roles WHERE role_id = ANY($1)`, [roles])
    await q(`DELETE FROM role_permissions WHERE role_id = ANY($1)`, [roles])
    await q(`DELETE FROM roles WHERE id = ANY($1)`, [roles])
    await q(`DELETE FROM user_orgs WHERE user_id = ANY($1)`, [users])
    await q(`DELETE FROM users WHERE id = ANY($1)`, [users])
    await q(`DROP SCHEMA IF EXISTS ${EXTERNAL} CASCADE`)
  })

  it('the owner registers the source, the system and two approved reads', async () => {
    const url = new URL(process.env.DATABASE_URL!)
    const created = await supertest(app).post('/api/data-sources').set(as(OWNER)).send({
      id: SOURCE, name: `source ${RUN}`, type: 'postgres',
      connection: { host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1) },
      credentials: { username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) },
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)

    const system = await route('POST', '/api/integration/external-systems', owner, {
      body: { name: `system ${RUN}`, kind: 'data-source:sql-readonly', role: 'source', status: 'active', connectionId: SOURCE, config: {} },
    })
    expect(system.status, JSON.stringify(system.body)).toBe(201)
    systemId = String(system.body.data!.id)
    const tested = await route('POST', '/api/integration/external-systems/:id/test', owner, { params: { id: systemId } })
    expect(tested.body, JSON.stringify(tested.body)).toMatchObject({ ok: true, data: { ok: true, connected: true, system: { status: 'active' } } })

    listConfig = await approvedRead({ object: `${EXTERNAL}.items`, mode: 'list_page', fieldMap: [{ source: 'code', target: 'code' }, { source: 'name', target: 'name' }] })
    keyedConfig = await approvedRead({ object: `${EXTERNAL}.Details`, mode: 'single_record', keyField: 'Code', fieldMap: ['Code', 'note', 'made_on', 'made_at', 'kind', 'ratio'].map((column) => ({ source: column, target: column.toLowerCase() })) })
  })

  it('stops a slow PostgreSQL read and leaves the one-client pool ready for another read', async () => {
    const config = getDataSourceManager().getDataSource(SOURCE).getConfig()
    const reader = new PostgresAdapter({ ...config, poolConfig: { max: 1 } })
    const view = `slow_read_${RUN}`
    await q(`CREATE VIEW ${EXTERNAL}.${view} AS SELECT 1 AS id FROM pg_sleep(20)`)
    try {
      await reader.connect()
      const before = await reader.query('SHOW statement_timeout')
      expect(before.data).toHaveLength(1)
      await expectReadStopped(
        deadlineMs => reader.select(`${EXTERNAL}.${view}`, { deadlineMs, limit: 1001, select: ['id'], exactNames: true }),
        async () => (await q(`SELECT 1 FROM pg_stat_activity
          WHERE pid <> pg_backend_pid() AND state = 'active' AND strpos(query, $1) > 0`, [view])).rows.length > 0,
      )
      expect((await reader.query('SHOW statement_timeout')).data).toEqual(before.data)
      expect((await reader.select(`${EXTERNAL}.items`, { select: ['qty'] })).data).toEqual([{ qty: 3 }])
    } finally {
      await reader.disconnect()
      await q(`DROP VIEW ${EXTERNAL}.${view}`)
    }
  })

  it('before it is shared the colleague cannot save a rule on it', async () => {
    await expect(service.createRule(SHEET, parseCreateRuleInput({ name: 'chain', ...trigger, executionMode: 'workflow_job_v1', actions: chain(), actionType: 'call_connection', actionConfig: chain()[0].config }, COLLEAGUE)))
      .rejects.toMatchObject({ code: 'CALL_CONNECTION_OPERATION_UNAVAILABLE', message: expect.stringContaining('(system_unavailable)') })
    expect(selects.mock.calls).toHaveLength(0)
  })

  it('shared, the colleague saves the rule: list, convert, branch on the count, read by key inside the branch', async () => {
    expect((await share()).body).toEqual({ ok: true, data: { shared: true } })
    const [grant] = await grants()
    const rule = await service.createRule(SHEET, parseCreateRuleInput({ name: 'chain', ...trigger, executionMode: 'workflow_job_v1', actions: chain(), actionType: 'call_connection', actionConfig: chain()[0].config }, COLLEAGUE))
    ruleId = rule.id
    const stored = (await q(`SELECT actions, enabled, created_by FROM automation_rules WHERE id = $1`, [ruleId])).rows[0] as { actions: Array<{ config: Record<string, unknown> }>; enabled: boolean; created_by: string }
    expect(stored).toMatchObject({ enabled: true, created_by: COLLEAGUE })
    const inBranch = (stored.actions[2].config as { branches: Array<{ actions: Array<{ config: Record<string, unknown> }> }> }).branches[0].actions[0].config
    for (const config of [stored.actions[0].config, inBranch]) {
      expect(config).toMatchObject({ connection: { systemId, grantId: grant.id }, binding: { principalId: COLLEAGUE, tenantId: TENANT }, rowSource: 'adapter_records' })
    }
  })

  it('the colleague previews it: the branch taken and the row read by key', async () => {
    const before = selects.mock.calls.length
    const answer = await preview()
    expect(answer.status, JSON.stringify(answer.body)).toBe(200)
    expect(answer.body.preview).toMatchObject({
      reason: 'ok', branches: [{ index: 2, key: 'found' }], columns: ['code', 'note', 'made_on', 'made_at', 'kind', 'ratio'],
      // As the database itself shows them: no zone guessed, no padding, no stray digits.
      rows: [{ code: CODE, note: NOTE, made_on: '2026-12-25', made_at: '2026-12-25 23:30:05', kind: 'A-1', ratio: 2.3 }],
    })
    // The key is the list's first code after the convert step trimmed it.
    expect(selects.mock.calls.slice(before).map(([, table, options]) => [table, (options as { where?: unknown }).where])).toEqual([
      [`${EXTERNAL}.items`, undefined],
      [`${EXTERNAL}.Details`, { Code: CODE }],
    ])
    expect(said(await preview(OWNER)).status, 'the owner of the connection is not the owner of the rule').toBe(403)
  })

  it('the scheduled run succeeds, reading as the owner of the connection', async () => {
    const access = vi.spyOn(getDataSourceManager(), 'assertAccess')
    const before = selects.mock.calls.length
    try {
      const execution = await fire()
      expect(verdicts(execution)).toEqual(['success', 'success', 'success'])
      expect(execution.status).toBe('success')
      expect(execution.steps[2].output).toMatchObject({ matched: true, selectedBranchKey: 'found' })
      expect(await jobsOf(execution.id)).toEqual([['0', 'resolved'], ['1', 'resolved'], ['2', 'resolved'], ['2.branch.found.0', 'resolved']])
      expect(selects.mock.calls.length - before).toBe(2)
      expect(access.mock.calls.length).toBeGreaterThanOrEqual(2)
      for (const asked of access.mock.calls) expect(asked, 'the colleague asked; the data source saw its owner').toEqual([SOURCE, OWNER])
    } finally {
      access.mockRestore()
    }
  })

  it('an empty list takes the other branch and the keyed read is not made', async () => {
    await q(`DELETE FROM ${EXTERNAL}.items`)
    try {
      const before = selects.mock.calls.length
      const execution = await fire()
      expect(verdicts(execution)).toEqual(['success', 'success', 'success'])
      expect(execution.steps[2].output).toMatchObject({ matched: false, selectedBranchKey: 'nothing' })
      expect(selects.mock.calls.length - before).toBe(1)
    } finally {
      await q(`INSERT INTO ${EXTERNAL}.items VALUES ($1, $2, 3)`, [`  ${CODE}  `, NAME])
    }
  })

  it('while it is shared the owner cannot point the source elsewhere, but can rename it', async () => {
    const moved = said(await supertest(app).put(`/api/data-sources/${SOURCE}`).set(as(OWNER)).send({ connection: { host: otherHost() } }))
    expect([moved.status, moved.body.error?.code]).toEqual([409, 'DATA_SOURCE_SHARED'])
    const renamed = await supertest(app).put(`/api/data-sources/${SOURCE}`).set(as(OWNER)).send({ name: `renamed ${RUN}` })
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200)
    expect((await q(`SELECT name, config->'connection'->>'host' AS host FROM data_sources WHERE id = $1`, [SOURCE])).rows).toEqual([{ name: `renamed ${RUN}`, host: new URL(process.env.DATABASE_URL!).hostname }])
    expect(verdicts(await fire()), 'the rename swapped the adapter; the rule still runs').toEqual(['success', 'success', 'success'])
  })

  it('revoked: the next run, the preview and a new save all stop, and nothing is sent', async () => {
    expect((await revoke()).body).toEqual({ ok: true, data: { shared: false } })
    const before = selects.mock.calls.length
    expect(verdicts(await fire())).toEqual(['skipped(system_unavailable)', 'skipped', 'skipped'])
    expect((await preview()).body).toEqual({ ok: true, preview: { outcome: 'skipped', reason: 'system_unavailable', steps: [] } })
    await expect(saveAgain().catch(told)).rejects.toMatchObject({ code: 'CALL_CONNECTION_OPERATION_UNAVAILABLE' })
    expect(selects.mock.calls.length - before).toBe(0)
    // No longer shared, so the owner may move it. The other loopback name reaches the same server.
    const moved = await supertest(app).put(`/api/data-sources/${SOURCE}`).set(as(OWNER)).send({ connection: { host: otherHost() } })
    expect(moved.status, JSON.stringify(moved.body)).toBe(200)
  })

  it('shared again: the old rule still stops until the colleague saves it again', async () => {
    expect((await share()).body).toEqual({ ok: true, data: { shared: true } })
    const [old, current] = await grants()
    expect([old.live, current.live]).toEqual([false, true])
    const before = selects.mock.calls.length
    const stopped = await fire()
    expect(verdicts(stopped)).toEqual(['skipped(operation_changed)', 'skipped', 'skipped'])
    expect((await preview()).body.preview).toMatchObject({ outcome: 'skipped', reason: 'operation_changed' })
    expect(await service.retryExecution(stopped.id, COLLEAGUE)).toMatchObject({ status: 409, code: 'CALL_CONNECTION_RULE_NOT_RUNNABLE', message: expect.stringContaining('save it again') })
    expect(selects.mock.calls.length - before).toBe(0)

    await saveAgain()
    const stored = (await q(`SELECT actions FROM automation_rules WHERE id = $1`, [ruleId])).rows[0] as { actions: Array<{ config: { connection: unknown } }> }
    expect(stored.actions[0].config.connection).toEqual({ systemId, grantId: current.id })
    expect(verdicts(await fire())).toEqual(['success', 'success', 'success'])
    expect(selects.mock.calls.length - before, 'through the address the owner moved it to').toBe(2)
  })

  it('the owner leaves the tenant: the shared read stops; back again, a retry of that run reads', async () => {
    await q(`UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2`, [OWNER, TENANT])
    const before = selects.mock.calls.length
    let stopped: Awaited<ReturnType<typeof fire>>
    try {
      stopped = await fire()
      expect(verdicts(stopped)).toEqual(['skipped(principal_unauthorized)', 'skipped', 'skipped'])
      expect((await preview()).body.preview).toMatchObject({ outcome: 'skipped', reason: 'principal_unauthorized' })
      await expect(saveAgain().catch(told)).rejects.toMatchObject({ code: 'CALL_CONNECTION_OPERATION_UNAVAILABLE' })
      expect(selects.mock.calls.length - before).toBe(0)
    } finally {
      await q(`UPDATE user_orgs SET is_active = true WHERE user_id = $1 AND org_id = $2`, [OWNER, TENANT])
    }
    const retried = await service.retryExecution(stopped.id, COLLEAGUE)
    expect('execution' in retried && retried.execution.status, JSON.stringify(retried).slice(0, 300)).toBe('success')
    expect(selects.mock.calls.length - before).toBe(2)
  })

  // What the schedule's run, the preview and a save answer while one switch is off. The preview of a rule is what the
  // schedule switch leaves on, so it is not asked there.
  it.each([
    ['action', 'skipped(action_disabled)', 'STEPS_PREVIEW_DISABLED', 'CALL_CONNECTION_DISABLED'],
    ['schedule', 'skipped(schedule_disabled)', null, 'CALL_CONNECTION_SCHEDULE_DISABLED'],
    ['outputs', 'skipped(action_disabled)', 'STEPS_PREVIEW_DISABLED', 'STEP_OUTPUTS_DISABLED'],
    ['conditions', 'skipped(action_disabled)', 'action_disabled', 'STEP_CONDITIONS_DISABLED'],
    ['branches', 'skipped(action_disabled)', 'action_disabled', 'BRANCH_STEPS_DISABLED'],
    ['sharing', 'skipped(system_unavailable)', 'system_unavailable', 'CALL_CONNECTION_OPERATION_UNAVAILABLE'],
    ['projectSheets', 'skipped(rule_sheet_unregistered)', 'rule_sheet_unregistered', 'PROJECT_SHEETS_DISABLED'],
  ] as const)('switch %s off: refused, and nothing is read', async (name, verdict, previewed, saveCode) => {
    const before = selects.mock.calls.length
    process.env[SWITCHES[name]] = 'false'
    try {
      const execution = await fire()
      expect(verdicts(execution)).toEqual([verdict, 'skipped', 'skipped'])
      expect(execution.status).toBe('failed')
      if (previewed !== null) {
        const { body } = said(await preview())
        expect(body.error?.code ?? body.preview?.reason).toBe(previewed)
        expect(body.preview?.rows).toBeUndefined()
      }
      await expect(saveAgain().catch(told)).rejects.toMatchObject({ code: saveCode })
      expect(selects.mock.calls.length - before).toBe(0)
    } finally {
      process.env[SWITCHES[name]] = 'true'
    }
    expect(verdicts(await fire()), 'on again, the stored rule runs as it is').toEqual(['success', 'success', 'success'])
  })

  describe('a result written back to the picked row', () => {
    let rowRule = ''
    const picked = (forEditors = false) => [call(keyedConfig, {
      stepKey: 'detail', inputs: { key: '{{row.item}}' },
      rowInput: { columns: { item: FIELD_ITEM }, writeBack: { [FIELD_NOTE]: 'note', [FIELD_DAY]: 'made_at' }, ...(forEditors ? { forEditors: true } : {}) },
    })]
    const savePicked = () => service.updateRule(rowRule, SHEET, parseUpdateRuleInput({ actions: picked(), actionType: 'call_connection', actionConfig: picked()[0].config })!, COLLEAGUE)
    const offer = async () => (await preview(COLLEAGUE, rowRule, { recordId: RECORD })).body.preview as { reason: string; writeBack?: { ready: boolean; recordVersion: number; digest: string } }
    const confirm = ({ recordVersion, digest }: { recordVersion: number; digest: string }) => supertest(app)
      .post(`/sheets/${SHEET}/automations/${rowRule}/steps-preview/write-back`).set(as(COLLEAGUE)).send({ recordId: RECORD, recordVersion, digest })
    const row = async () => (await q(`SELECT version, data FROM meta_records WHERE id = $1`, [RECORD])).rows[0] as { version: number; data: Record<string, unknown> }

    it('such a rule cannot run on a schedule: it is saved switched off and only previewed', async () => {
      app = mount()
      const input = { name: 'picked', ...trigger, actions: picked(), actionType: 'call_connection', actionConfig: picked()[0].config }
      await expect(service.createRule(SHEET, parseCreateRuleInput(input, COLLEAGUE)).catch(told)).rejects.toMatchObject({ code: 'ROW_INPUT_PREVIEW_ONLY' })
      rowRule = (await service.createRule(SHEET, parseCreateRuleInput({ ...input, enabled: false }, COLLEAGUE))).id
      await expect(service.updateRule(rowRule, SHEET, parseUpdateRuleInput({ enabled: true })!, COLLEAGUE).catch(told)).rejects.toMatchObject({ code: 'ROW_INPUT_PREVIEW_ONLY' })
    })

    it('the preview offers the write and writes nothing; a share revoked or re-opened in between refuses the confirmation', async () => {
      const first = await offer()
      expect(first.writeBack).toMatchObject({ ready: true, changes: [{ fieldId: FIELD_DAY, column: 'made_at', current: null, value: '2026-12-25' }, { fieldId: FIELD_NOTE, column: 'note', current: 'before', value: WB_NOTE }] })
      expect((await row()).data[FIELD_NOTE]).toBe('before')

      await revoke()
      expect([(await confirm(first.writeBack!)).body.error?.code, (await offer()).reason]).toEqual(['ROW_WRITEBACK_CHANGED', 'system_unavailable'])
      await share()
      expect([(await confirm(first.writeBack!)).body.error?.code, (await offer()).reason]).toEqual(['ROW_WRITEBACK_CHANGED', 'operation_changed'])
      expect(await row()).toMatchObject({ version: 1, data: { [FIELD_NOTE]: 'before' } })
    })

    it('saved again and confirmed, it lands once, as the colleague\'s own edit; with the switch off it is not offered or taken', async () => {
      await savePicked()
      await saveAgain()
      process.env[SWITCHES.writeBack] = 'false'
      const live = await (async () => {
        try {
          const withheld = await offer()
          expect([withheld.reason, withheld.writeBack]).toEqual(['ok', undefined])
          const refused = await confirm({ recordVersion: 1, digest: '0'.repeat(64) })
          expect([refused.status, refused.body.error?.code]).toEqual([404, 'ROW_WRITEBACK_DISABLED'])
          await expect(savePicked().catch(told)).rejects.toMatchObject({ code: 'ROW_WRITEBACK_DISABLED' })
        } finally {
          process.env[SWITCHES.writeBack] = 'true'
        }
        return offer()
      })()
      const [one, two] = await Promise.all([confirm(live.writeBack!), confirm(live.writeBack!)])
      expect([one.status, two.status].sort(), JSON.stringify([one.body, two.body])).toEqual([200, 409])
      expect(await row()).toMatchObject({ version: 2, data: { [FIELD_ITEM]: WB_KEY, [FIELD_NOTE]: WB_NOTE, [FIELD_DAY]: '2026-12-25' } })
      expect((await q(`SELECT actor_id, changed_field_ids FROM meta_record_revisions WHERE record_id = $1`, [RECORD])).rows).toEqual([{ actor_id: COLLEAGUE, changed_field_ids: [FIELD_DAY, FIELD_NOTE] }])
    })

    it('reads as the creator and records both runs and the row change as the editor', async () => {
      const recordId = `rec_fill_${RUN}`
      await q(`INSERT INTO meta_records (id, sheet_id, data) VALUES ($1, $2, $3::jsonb)`, [recordId, SHEET, JSON.stringify({ [FIELD_ITEM]: WB_KEY })])
      const actions = picked(true)
      const create = (name: string | null) => service.createRule(SHEET, parseCreateRuleInput({
        name, ...trigger, enabled: false, actions, actionType: 'call_connection', actionConfig: actions[0].config,
      }, OWNER))
      const rule = await create('fill')
      const sameName = await create('fill')
      const unnamed = await create(null)
      const fills = `/sheets/${SHEET}/row-fills`
      const list = (user: string) => supertest(app).get(fills).set(as(user))
      const fill = (user: string) => supertest(app).post(`${fills}/${rule.id}`).set(as(user)).send({ recordId })
      const before = selects.mock.calls.length
      const named = [rule.id, sameName.id].sort().map((id) => ({ id, name: 'fill' }))
      expect((await list(EDITOR)).body).toEqual({ ok: true, rules: [{ id: unnamed.id, name: '' }, ...named] })
      expect(selects.mock.calls).toHaveLength(before)
      expect(said(await preview(EDITOR, rule.id, { recordId })).status).toBe(403)

      const access = vi.spyOn(getDataSourceManager(), 'assertAccess')
      try {
        const offered = await fill(EDITOR)
        expect(offered.body).toEqual({
          ok: true,
          fill: {
            ready: true, recordVersion: 1, digest: expect.stringMatching(/^[0-9a-f]{64}$/),
            row: [{ fieldId: FIELD_ITEM, value: WB_KEY }],
            changes: [{ fieldId: FIELD_DAY, value: '2026-12-25', current: null }, { fieldId: FIELD_NOTE, value: WB_NOTE, current: null }],
          },
        })
        const { recordVersion, digest } = offered.body.fill
        const written = await supertest(app).post(`${fills}/${rule.id}/confirm`).set(as(EDITOR)).send({ recordId, recordVersion, digest })
        expect(written.body).toEqual({ ok: true, written: { recordVersion: 2 } })
        expect(selects.mock.calls.slice(before).map(([, , options]) => (options as { where?: unknown }).where)).toEqual([{ Code: WB_KEY }, { Code: WB_KEY }])
        expect(access.mock.calls.length).toBeGreaterThanOrEqual(2)
        for (const asked of access.mock.calls) expect(asked).toEqual([SOURCE, OWNER])
      } finally {
        access.mockRestore()
      }
      expect((await q(`SELECT data FROM meta_records WHERE id = $1`, [recordId])).rows).toEqual([{ data: { [FIELD_ITEM]: WB_KEY, [FIELD_DAY]: '2026-12-25', [FIELD_NOTE]: WB_NOTE } }])
      expect((await q(`SELECT actor_id, changed_field_ids FROM meta_record_revisions WHERE record_id = $1`, [recordId])).rows).toEqual([{ actor_id: EDITOR, changed_field_ids: [FIELD_DAY, FIELD_NOTE] }])
      const logs = (await q(`SELECT * FROM multitable_automation_executions WHERE rule_id = $1`, [rule.id])).rows
      expect(logs).toMatchObject([{ initiated_by: EDITOR }, { initiated_by: EDITOR }])
      for (const value of [WB_KEY, WB_NOTE]) expect(JSON.stringify(logs)).not.toContain(value)

      // No such record outside, and two of them: one answer, from the reading and from a confirmation.
      await q(`INSERT INTO ${EXTERNAL}."Details" VALUES ($1, 'other', 'one', 1), ($1, 'other', 'two', 1)`, [`twice${RUN}`])
      for (const key of [`none${RUN}`, `twice${RUN}`]) {
        await q(`INSERT INTO meta_records (id, sheet_id, data) VALUES ($1, $2, $3::jsonb)`, [`rec_${key}`, SHEET, JSON.stringify({ [FIELD_ITEM]: key })])
        const target = { recordId: `rec_${key}` }
        const read = await supertest(app).post(`${fills}/${rule.id}`).set(as(EDITOR)).send(target)
        expect(read.body, key).toEqual({ ok: true, fill: { ready: false, reason: 'nothing_found' } })
        const blind = said(await supertest(app).post(`${fills}/${rule.id}/confirm`).set(as(EDITOR)).send({ ...target, recordVersion: 1, digest: '0'.repeat(64) }))
        expect([blind.status, blind.body.error?.code], key).toEqual([409, 'ROW_WRITEBACK_NOT_ONE_ROW'])
      }

      // A directory sync locks the same people one by one, in its own order: the fill and the list give way, it goes on.
      await poolManager.get().transaction(async (sync) => {
        await sync.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [OWNER])
        const filling = fill(EDITOR).then((answer) => answer)
        await vi.waitFor(async () => {
          expect((await q(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FROM users%FOR SHARE'`)).rows).toHaveLength(1)
        }, { timeout: 5_000, interval: 10 })
        await sync.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [EDITOR])
        for (const answer of [await filling, await list(EDITOR)]) {
          expect([said(answer).status, answer.body.error?.code]).toEqual([503, 'ROW_FILL_UNAVAILABLE'])
        }
      })

      expect((await list(OUTSIDER)).body).toEqual({ ok: true, rules: [] })
      const outside = said(await fill(OUTSIDER))
      expect([outside.status, outside.body.error?.code]).toEqual([404, 'ROW_FILL_NOT_FOUND'])
      const readOnly = said(await fill(READER))
      expect([readOnly.status, readOnly.body.error?.code]).toEqual([403, 'ROW_FILL_DENIED'])

      await q(`DELETE FROM role_permissions WHERE role_id = $1 AND permission_code LIKE 'integration:%'`, [OWNER_ROLE])
      try {
        expect((await fill(EDITOR)).body).toEqual({ ok: true, fill: { ready: false, reason: 'unavailable' } })
      } finally {
        await q(`INSERT INTO role_permissions (role_id, permission_code) VALUES ($1, 'integration:read'), ($1, 'integration:write')`, [OWNER_ROLE])
      }
      await service.updateRule(rule.id, SHEET, parseUpdateRuleInput({ actions: picked(), actionType: 'call_connection', actionConfig: picked()[0].config })!, OWNER)
      expect((await list(EDITOR)).body).toEqual({ ok: true, rules: [{ id: unnamed.id, name: '' }, { id: sameName.id, name: 'fill' }] })
      const unticked = said(await fill(EDITOR))
      expect([unticked.status, unticked.body.error?.code]).toEqual([404, 'ROW_FILL_NOT_FOUND'])
      expect(selects.mock.calls).toHaveLength(before + 6)
    })
  })

  it('nothing that was read is kept: not in a table, a log line, a metric or a refusal', async () => {
    // A read that fails AT the source with the value in the driver's own message: a text key against an integer column.
    await q(`CREATE TABLE ${EXTERNAL}.numbered (id integer PRIMARY KEY, note text NOT NULL)`)
    const numbered = await approvedRead({ object: `${EXTERNAL}.numbered`, mode: 'single_record', keyField: 'id', fieldMap: [{ source: 'id', target: 'id' }, { source: 'note', target: 'note' }] })
    const actions = [call(listConfig, { stepKey: 'list' }), call(numbered, { inputs: { key: '{{steps.list.output.first.name}}' } })]
    const failing = await service.createRule(SHEET, parseCreateRuleInput({ name: 'text for a number', ...trigger, actions, actionType: 'call_connection', actionConfig: actions[0].config }, COLLEAGUE))
    const before = selects.mock.calls.length
    const execution = await service.executeRule(toExecutorRule((await service.getRule(failing.id))!), { _triggeredBy: 'schedule' })
    expect(execution.steps.map(({ error, status }) => error ?? status)).toEqual(['success', 'failed(source_error)'])
    expect(selects.mock.calls.slice(before).map(([, , options]) => (options as { where?: unknown }).where), 'the value did reach the source').toEqual([undefined, { id: NAME }])
    // Winston writes on the next tick.
    await new Promise((resolve) => setTimeout(resolve, 200))

    const values = [CODE, NOTE, NAME]
    const everywhere = (await q(`SELECT format('%I.%I', schemaname, tablename) AS name, schemaname FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')`)).rows as Array<{ name: string; schemaname: string }>
    const holding = async (text: string, tables = everywhere.filter(({ schemaname }) => schemaname !== EXTERNAL)) => (
      await q(tables.map(({ name }) => `SELECT '${name}' AS name WHERE EXISTS (SELECT 1 FROM ${name} t WHERE t::text LIKE '%' || $1 || '%')`).join(' UNION ALL '), [text])
    ).rows.map((found) => (found as { name: string }).name).sort()
    for (const value of values) expect(await holding(value), value).toEqual([])
    expect(await holding(CODE, everywhere), 'the search finds what is there').toEqual([`${EXTERNAL}."Details"`, `${EXTERNAL}.items`])
    expect(await holding(execution.id)).toContain('public.multitable_automation_executions')
    // The one value a person confirmed is in the row it was written to and in that edit's history.
    expect(await holding(WB_NOTE)).toEqual(['public.meta_record_revisions', 'public.meta_records'])

    const logged = logSpies.flatMap((spy) => spy.mock.calls.map((args) => args.map((arg) => (arg instanceof Error ? String(arg.stack) : typeof arg === 'string' || Buffer.isBuffer(arg) ? String(arg) : JSON.stringify(arg))).join(' '))).join('\n')
    expect(logged.length, 'the log was listened to').toBeGreaterThan(0)
    const metrics = await registry.metrics()
    for (const value of [...values, WB_NOTE]) {
      expect(logged.includes(value), `log: ${value}`).toBe(false)
      expect(pluginLog.join('\n').includes(value), `plugin log: ${value}`).toBe(false)
      expect(metrics.includes(value), `metrics: ${value}`).toBe(false)
      expect(refusals.join('\n').includes(value), `refusals: ${value}`).toBe(false)
    }
    expect(refusals.length).toBeGreaterThan(10)
  })
})
