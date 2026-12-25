/**
 * AOI-18 (attendance org isolation) — values that come from an attendance mirror and reach automation runs and outbound
 * actions: byte identity with a capture while the enforcement switch is off.
 *
 * Each case drives the REAL code over a recording query function (the main pool, its transactions and the Kysely
 * instance the automation services use all write to one ordered statement list) and records the result: the runs API
 * (list, detail, retry, resume) over the real automation routes and a real AutomationService; rule saves (create with and
 * without a session organization, rename, switch off, new action target) over the sheet's automation routes; the
 * date-reminder scan; a simulated test run (the action payloads the executor plans, an approval form mapping included).
 * The executor's transports are recording seams (AutomationDeps.fetchFn for webhook and DingTalk group sends,
 * AutomationDeps.notificationService for email); what they were handed is part of the result. Random ids and timestamps
 * are replaced by numbered placeholders; the clock is fixed (Date only). Compared, as canonical JSON, with
 * tests/fixtures/attendance-mirror-fence-off-aoi18.json.
 *
 * PROVENANCE. The fixture was captured with `AOI18_CAPTURE_BASELINE=<path>` on the commit that adds this file, whose
 * packages/core-backend/src is the src of its parent (no file under src edited). It was captured twice there; the two
 * captures were byte-identical. The sha256 of the fixture is in that commit message.
 *
 *   E1  enforcement switch off, in every spelling that is not the exact literal: equal to the capture.
 *
 * Mock query, no database.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import express from 'express'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { usePinnedServer } from '../utils/pinned-server'

const rbacState = vi.hoisted(() => ({ admin: {} as Record<string, boolean>, perms: {} as Record<string, string[]> }))
vi.mock('../../src/rbac/service', () => ({
  isAdmin: vi.fn(async (userId: string) => rbacState.admin[userId] === true),
  userHasPermission: vi.fn(async () => false),
  listUserPermissions: vi.fn(async (userId: string) => rbacState.perms[userId] ?? []),
  invalidateUserPerms: vi.fn(),
  getPermCacheStatus: vi.fn(),
}))

/** Every statement of a case, from the pool, its transactions and the Kysely instance, in one list. */
const recorder = vi.hoisted(() => ({
  statements: [] as Array<{ sql: string; params: unknown[] }>,
  answer: (_sql: string, _params: unknown[]): unknown[] => [],
  record(sql: string, params: unknown[] | readonly unknown[] = []): unknown[] {
    const text = sql.replace(/\s+/g, ' ').trim()
    const copy = JSON.parse(JSON.stringify(params ?? [], (_k, v) => (typeof v === 'bigint' ? String(v) : v))) as unknown[]
    this.statements.push({ sql: text, params: copy })
    return this.answer(text, copy)
  },
}))
vi.mock('../../src/integration/db/connection-pool', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/integration/db/connection-pool')>()
  const query = async (sql: string, params: unknown[] = []) => {
    const rows = recorder.record(sql, params)
    return { rows, rowCount: rows.length }
  }
  const transaction = async (handler: (client: { query: typeof query }) => Promise<unknown>) => handler({ query })
  const delegate = <T extends object>(target: T, override: Record<PropertyKey, unknown>): T => new Proxy(target, {
    get(object, property) {
      if (Object.prototype.hasOwnProperty.call(override, property)) return override[property]
      const value = Reflect.get(object, property, object)
      return typeof value === 'function' ? value.bind(object) : value
    },
  })
  const pool = delegate(actual.poolManager.get(), { query, transaction })
  return { ...actual, poolManager: delegate(actual.poolManager, { get: () => pool }) }
})
/** The Kysely instance the automation services import: Postgres SQL compiled as in production, run by the recorder. */
vi.mock('../../src/db/db', async () => {
  const kysely = await import('kysely')
  const connection = {
    async executeQuery(compiled: { sql: string; parameters: readonly unknown[] }) {
      const rows = recorder.record(compiled.sql, compiled.parameters)
      return { rows, numAffectedRows: BigInt(rows.length) }
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() { throw new Error('streaming is not recorded') },
  }
  const driver = {
    init: async () => undefined,
    acquireConnection: async () => connection,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  }
  const db = new kysely.Kysely({
    dialect: {
      createAdapter: () => new kysely.PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance: unknown) => new kysely.PostgresIntrospector(instance as never),
      createQueryCompiler: () => new kysely.PostgresQueryCompiler(),
    },
  })
  return { db }
})

const SWITCH = 'ATTENDANCE_SESSION_ORG_ENFORCE_V1'
const CAPTURE_TARGET = process.env.AOI18_CAPTURE_BASELINE
const BASELINE_PATH = join(__dirname, '..', 'fixtures', 'attendance-mirror-fence-off-aoi18.json')
const NOW = '2026-06-15T08:00:00.000Z'
const PAST = '2026-01-01T00:00:00.000Z'
/** When the stored runs were triggered: inside the retry window. */
const TRIGGERED = '2026-06-15T07:00:00.000Z'

const BASE_ID = 'base_aoi18_identity'
const ORG = 'org-aoi18-identity'
const SHEET = 'sht_aoi18_identity_m2'
const REC = 'rec_aoi18_identity_m2'
const F = { title: 'fld_aoi18_title', formula: 'fld_aoi18_formula', overRollup: 'fld_aoi18_over_rollup', when: 'fld_aoi18_when' } as const
/** The value M2's row stored from the source it reads, and a value of a field M2 no longer has. */
const STORED = 'aoi18 stored value'
const DROPPED_KEY = 'fld_aoi18_dropped'
const ROW_DATA = { [F.title]: 'aoi18 row', [F.formula]: `${STORED} formula`, [F.overRollup]: `${STORED} over rollup`, [F.when]: '2026-06-14' }
const HOOK = 'https://203.0.113.10/aoi18-identity'
const DESTINATION = 'dtg_aoi18_identity'
const TEMPLATE_ID = '00000000-0000-4000-8000-0000000a0118'
const TEMPLATE = `{{record.${F.formula}}} {{record.${F.overRollup}}}`

const USERS = {
  admin: { id: 'u_aoi18_admin', admin: true, perms: [] as string[] },
  creator: { id: 'u_aoi18_creator', admin: true, perms: [] as string[] },
} as const
type UserKey = keyof typeof USERS

type RuleRow = {
  id: string; sheet_id: string; name: string; trigger_type: string; trigger_config: Record<string, unknown>
  action_type: string; action_config: Record<string, unknown>; enabled: boolean; created_at: string; updated_at: string
  created_by: string; conditions: unknown; actions: Array<{ type: string; config: Record<string, unknown> }>; execution_mode: string | null
}
const reminderConfig = { dateFieldId: F.when, offsetDays: 1, direction: 'after', timeOfDay: '00:00', effectiveAt: PAST }
const OUTBOUND = [
  { type: 'send_webhook', config: { url: HOOK } },
  { type: 'send_email', config: { recipients: ['aoi18-identity@example.com'], subjectTemplate: `aoi18 ${TEMPLATE}`, bodyTemplate: `aoi18 ${TEMPLATE}` } },
  { type: 'send_dingtalk_group_message', config: { destinationId: DESTINATION, titleTemplate: 'aoi18', bodyTemplate: `aoi18 ${TEMPLATE}` } },
]
function ruleRow(id: string, actions: RuleRow['actions'], extra: Partial<RuleRow> = {}): RuleRow {
  return {
    id, sheet_id: SHEET, name: id, trigger_type: 'schedule.date_field', trigger_config: { ...reminderConfig },
    action_type: actions[0].type, action_config: actions[0].config, enabled: true, created_at: PAST, updated_at: PAST,
    created_by: USERS.creator.id, conditions: null, actions, execution_mode: null, ...extra,
  }
}
const RULES: Record<string, RuleRow> = {
  hook: ruleRow('atr_aoi18_hook', OUTBOUND),
  condition: ruleRow('atr_aoi18_condition', [OUTBOUND[0]], { conditions: { logic: 'and', conditions: [{ fieldId: F.formula, operator: 'contains', value: STORED }] } }),
  wait: ruleRow('atr_aoi18_wait', [{ type: 'wait_for_callback', config: {} }, OUTBOUND[0]], { execution_mode: 'workflow_job_v1' }),
  approval: ruleRow('atr_aoi18_approval', [{
    type: 'start_approval',
    config: { templateId: TEMPLATE_ID, requester: { mode: 'rule_creator' }, formDataMapping: { byRecord: `{{record.${F.formula}}}`, byTrigger: `{{trigger.data.${F.overRollup}}}` } },
  }], { execution_mode: 'workflow_job_v1' }),
}
const STORED_EVENT = {
  recordId: REC, sheetId: SHEET, occurrenceTs: '2026-06-15T00:00:00.000Z', _triggeredBy: 'date_reminder',
  data: { ...ROW_DATA, [DROPPED_KEY]: `${STORED} dropped` },
}
const EXECUTIONS: Record<string, Record<string, unknown>> = {
  failed: {
    id: 'axe_aoi18_failed', rule_id: RULES.hook.id, triggered_by: 'date_reminder', triggered_at: TRIGGERED, status: 'failed',
    steps: [{ actionType: 'send_webhook', status: 'failed', error: 'aoi18', durationMs: 1 }], error: 'aoi18', duration: 1,
    sheet_id: SHEET, trigger_event: STORED_EVENT, rule_snapshot: { id: RULES.hook.id, sheetId: SHEET, actions: OUTBOUND },
    finished_at: PAST, schema_version: 1, rule_action_fingerprint: null, rerun_of_execution_id: null, initiated_by: null,
  },
  suspended: {
    id: 'axe_aoi18_suspended', rule_id: RULES.wait.id, triggered_by: 'date_reminder', triggered_at: TRIGGERED, status: 'running',
    steps: [], error: null, duration: 1, sheet_id: SHEET, trigger_event: STORED_EVENT,
    rule_snapshot: { id: RULES.wait.id, sheetId: SHEET, actions: RULES.wait.actions }, finished_at: null, schema_version: 1,
    rule_action_fingerprint: null, rerun_of_execution_id: null, initiated_by: null,
  },
}
const RESUME_TOKEN = 'aoi18-identity-resume-token-0000000000000001'

let fingerprintOfWait: { count: number; hash: string } = { count: 0, hash: '' }

/** Statements the fake does not know, by text, for diagnosing it (never asserted). */
const unknownStatements = new Set<string>()

function answer(sql: string, params: unknown[]): unknown[] {
  const p0 = params[0]
  const lower = sql.toLowerCase()
  if (lower.includes('from "automation_rules"') && lower.includes('where "id" = $1')) {
    const rule = Object.values(RULES).find((r) => r.id === p0)
    return rule ? [JSON.parse(JSON.stringify(rule))] : []
  }
  if (lower.startsWith('update "automation_rules"')) {
    const id = params[params.length - 3] ?? params.find((p) => typeof p === 'string' && p.startsWith('atr_'))
    const rule = Object.values(RULES).find((r) => r.id === id || params.includes(r.id))
    return rule ? [{ ...JSON.parse(JSON.stringify(rule)), updated_at: NOW }] : []
  }
  if (lower.startsWith('insert into "automation_rules"')) return []
  if (lower.startsWith('select * from "multitable_automation_executions" where "id" = $1')) {
    const row = Object.values(EXECUTIONS).find((e) => e.id === p0)
    return row ? [JSON.parse(JSON.stringify(row))] : []
  }
  if (lower.startsWith('select * from "multitable_automation_executions"')) return [JSON.parse(JSON.stringify(EXECUTIONS.failed))]
  if (lower.includes('from "multitable_automation_suspensions"') && params.includes(RESUME_TOKEN)) {
    return [{
      id: 'sus_aoi18', execution_id: EXECUTIONS.suspended.id, root_execution_id: EXECUTIONS.suspended.id, ledger_kind: 'execution',
      rule_id: RULES.wait.id, sheet_id: SHEET, record_id: REC, step_index: 0, resume_token: RESUME_TOKEN, reason: 'wait_for_callback',
      action_fingerprint: fingerprintOfWait, trigger_event: STORED_EVENT, resume_cursor: null, status: 'pending', created_at: PAST,
    }]
  }
  if (lower.startsWith('update "multitable_automation_suspensions"')) return [{ id: 'sus_aoi18' }]
  if (sql === 'SELECT deleted_at FROM meta_sheets WHERE id = $1') return p0 === SHEET ? [{ deleted_at: null }] : []
  if (sql === 'SELECT id, base_id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') return p0 === SHEET ? [{ id: SHEET, base_id: BASE_ID }] : []
  if (sql === 'SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') {
    return p0 === SHEET ? [{ id: SHEET, base_id: BASE_ID, name: 'aoi18 m2', description: null }] : []
  }
  if (sql === 'SELECT owner_id FROM meta_bases WHERE id = $1 AND deleted_at IS NULL') return p0 === BASE_ID ? [{ owner_id: null }] : []
  if (sql === 'SELECT type FROM meta_fields WHERE sheet_id = $1 AND id = $2') {
    return p0 === SHEET && params[1] === F.when ? [{ type: 'date' }] : []
  }
  if (sql === 'SELECT id, type, property FROM meta_fields WHERE sheet_id = $1' || sql.startsWith('SELECT id, name, type, property')) {
    return p0 === SHEET ? [
      { id: F.title, name: 'Title', type: 'string', property: {}, order: 0 },
      { id: F.formula, name: 'Formula', type: 'formula', property: { expression: `=CONCATENATE({${F.title}})` }, order: 1 },
      { id: F.overRollup, name: 'Over rollup', type: 'formula', property: { expression: `=CONCATENATE({${F.title}})` }, order: 2 },
      { id: F.when, name: 'When', type: 'date', property: {}, order: 3 },
    ] : []
  }
  if (sql === 'SELECT data FROM meta_records WHERE id = $1 AND sheet_id = $2') return p0 === REC && params[1] === SHEET ? [{ data: { ...ROW_DATA } }] : []
  if (lower.includes('from meta_records') && lower.includes('where sheet_id = $1') && lower.includes('->>')) {
    return p0 === SHEET ? [{ id: REC, data: { ...ROW_DATA } }] : []
  }
  if (lower.startsWith('insert into meta_automation_date_reminder_fires')) return [{ record_id: params[1] }]
  if (lower.includes('from dingtalk_group_destinations')) {
    return Array.isArray(p0) && p0.includes(DESTINATION)
      ? [{ id: DESTINATION, name: 'aoi18', webhook_url: 'https://oapi.dingtalk.com/robot/send?access_token=aoi18identity', secret: null, enabled: true }]
      : []
  }
  unknownStatements.add(sql)
  return []
}

/** Stable placeholders for random ids and timestamps, numbered in order of appearance. */
function stabilize(value: unknown): unknown {
  const seen = new Map<string, string>()
  const replace = (text: string) => text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, (m) => {
      if (m === TEMPLATE_ID) return m
      if (!seen.has(m)) seen.set(m, `<uuid#${seen.size + 1}>`)
      return seen.get(m)!
    })
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, (m) => (m === NOW || m === PAST || m === TRIGGERED ? m : '<ts>'))
  return JSON.parse(replace(JSON.stringify(value ?? null)))
}

/** Canonical JSON: object keys sorted, so the comparison is about content and key presence, not insertion order. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) out[key] = canonical((value as Record<string, unknown>)[key])
    return out
  }
  return value
}

type Session = { user: UserKey; org: string | undefined }
const ORG_SESSION: Session = { user: 'admin', org: ORG }
const NO_ORG_SESSION: Session = { user: 'admin', org: undefined }

/** What the executor's transports were handed during a case. */
const transports: Array<Record<string, unknown>> = []

const pinned = usePinnedServer()
let service: import('../../src/multitable/automation-service').AutomationService
/** A fresh AutomationService per case: its due-throttled sweeps and caches start cold every time. */
let buildService: () => void = () => undefined
let automationRoutes: typeof import('../../src/routes/automation')
let univerMeta: typeof import('../../src/routes/univer-meta')

function appFor(session: Session) {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    const user = USERS[session.user]
    const r = req as unknown as { user: unknown; authenticatedTenantId?: string }
    r.user = { id: user.id, roles: user.admin ? ['admin'] : [], perms: [...user.perms] }
    if (session.org !== undefined) r.authenticatedTenantId = session.org
    next()
  })
  app.use('/api/multitable', automationRoutes.createAutomationRoutes(() => service))
  app.use('/api/multitable', univerMeta.univerMetaRouter())
  return app
}

async function http(session: Session, method: 'get' | 'post' | 'patch', path: string, body?: unknown) {
  pinned.setApp(appFor(session))
  const agent = request(pinned.url())
  const call = method === 'get' ? agent.get(path) : method === 'patch' ? agent.patch(path) : agent.post(path)
  const res = body === undefined ? await call : await call.send(body as object)
  return { status: res.status, body: res.text }
}

type Case = { key: string; run: () => Promise<unknown> }
const ruleBody = (actions: unknown[]) => ({ name: 'aoi18 saved', triggerType: 'schedule.date_field', triggerConfig: { dateFieldId: F.when, offsetDays: 1, direction: 'after', timeOfDay: '00:00' }, actions })
const ruleRoute = (ruleId?: string) => `/api/multitable/sheets/${SHEET}/automations${ruleId ? `/${ruleId}` : ''}`
const CASES: Case[] = [
  { key: 'runs:list', run: () => http(ORG_SESSION, 'get', '/api/multitable/automation-executions?limit=50') },
  { key: 'runs:list-of-sheet', run: () => http(ORG_SESSION, 'get', `/api/multitable/automation-executions?limit=50&sheetId=${SHEET}`) },
  { key: 'runs:detail', run: () => http(ORG_SESSION, 'get', `/api/multitable/automation-executions/${EXECUTIONS.failed.id}`) },
  { key: 'runs:detail-no-org', run: () => http(NO_ORG_SESSION, 'get', `/api/multitable/automation-executions/${EXECUTIONS.failed.id}`) },
  { key: 'runs:retry', run: () => http(ORG_SESSION, 'post', `/api/multitable/automation-executions/${EXECUTIONS.failed.id}/retry`, { confirmSideEffects: true }) },
  { key: 'runs:resume', run: () => http(ORG_SESSION, 'post', '/api/multitable/automation/resume', { resumeToken: RESUME_TOKEN, confirmSideEffects: true }) },
  { key: 'rule:create', run: () => http(ORG_SESSION, 'post', ruleRoute(), ruleBody([OUTBOUND[0]])) },
  { key: 'rule:create-no-org', run: () => http(NO_ORG_SESSION, 'post', ruleRoute(), ruleBody([OUTBOUND[0]])) },
  { key: 'rule:rename', run: () => http(ORG_SESSION, 'patch', ruleRoute(RULES.hook.id), { name: 'aoi18 renamed' }) },
  { key: 'rule:switch-off', run: () => http(ORG_SESSION, 'patch', ruleRoute(RULES.hook.id), { enabled: false }) },
  { key: 'rule:retarget', run: () => http(ORG_SESSION, 'patch', ruleRoute(RULES.hook.id), { actions: [{ type: 'send_webhook', config: { url: `${HOOK}-other` } }] }) },
  { key: 'scan:reminder', run: () => service.runDateReminderScanNow(RULES.hook.id) },
  { key: 'scan:condition', run: () => service.runDateReminderScanNow(RULES.condition.id) },
  {
    key: 'test-run:approval-simulate',
    run: () => service.testRun(RULES.approval.id, SHEET, { mode: 'simulate', sampleRecord: { recordId: REC, data: { ...ROW_DATA }, actorId: USERS.admin.id } }),
  },
  {
    key: 'test-run:outbound-simulate',
    run: () => service.testRun(RULES.hook.id, SHEET, { mode: 'simulate', sampleRecord: { recordId: REC, data: { ...ROW_DATA }, actorId: USERS.admin.id } }),
  },
]

type Observation = { result: unknown; statements: Array<{ sql: string; params: unknown[] }>; transports: unknown[] }

async function observe(testCase: Case): Promise<Observation> {
  buildService()
  recorder.statements = []
  recorder.answer = answer
  transports.length = 0
  try {
    let result: unknown
    try {
      result = await testCase.run()
    } catch (err) {
      result = { threw: err instanceof Error ? `${err.name}: ${err.message}` : String(err) }
    }
    return canonical(stabilize({ result, statements: recorder.statements, transports: [...transports] })) as Observation
  } finally {
    recorder.statements = []
    transports.length = 0
  }
}

const priorSwitch = process.env[SWITCH]
function setSwitch(value: string | undefined): void {
  if (value === undefined) delete process.env[SWITCH]
  else process.env[SWITCH] = value
}

const captured: Record<string, Observation> = {}
let baseline: Record<string, Observation> = {}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) })
  for (const user of Object.values(USERS)) {
    rbacState.admin[user.id] = user.admin
    rbacState.perms[user.id] = [...user.perms]
  }
  const { AutomationService, setAutomationServiceInstance } = await import('../../src/multitable/automation-service')
  const { computeActionFingerprint } = await import('../../src/multitable/automation-suspension-service')
  const { EventBus } = await import('../../src/integration/events/event-bus')
  const { db } = await import('../../src/db/db')
  const { poolManager } = await import('../../src/integration/db/connection-pool')
  fingerprintOfWait = computeActionFingerprint(RULES.wait.actions)
  const fetchFn = async (url: unknown, init?: { method?: string; body?: unknown; headers?: Record<string, string> }) => {
    transports.push({ via: 'fetch', url: String(url), method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : null })
    const text = String(url).includes('oapi.dingtalk.com') ? '{"errcode":0,"errmsg":"ok"}' : '{}'
    return new Response(text, { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const notificationService = {
    send: async (notification: Record<string, unknown>) => {
      transports.push({ via: 'notification', notification: JSON.parse(JSON.stringify(notification)) })
      return { id: 'aoi18-notification', status: 'sent' }
    },
  }
  const pool = poolManager.get()
  buildService = () => {
    service = new AutomationService(
      new EventBus() as never, db as never, (sql: string, params?: unknown[]) => pool.query(sql, params) as never,
      fetchFn as never, null, {}, notificationService as never,
    )
    setAutomationServiceInstance(service)
  }
  automationRoutes = await import('../../src/routes/automation')
  univerMeta = await import('../../src/routes/univer-meta')
  if (!CAPTURE_TARGET) baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Record<string, Observation>
}, 180_000)

afterEach(() => {
  setSwitch(priorSwitch)
})

afterAll(() => {
  setSwitch(priorSwitch)
  vi.useRealTimers()
  if (CAPTURE_TARGET) writeFileSync(CAPTURE_TARGET, `${JSON.stringify(canonical(captured), null, 2)}\n`, 'utf8')
  if (process.env.AOI18_DEBUG_UNKNOWN) writeFileSync(process.env.AOI18_DEBUG_UNKNOWN, [...unknownStatements].sort().join('\n') + '\n', 'utf8')
})

/** Non-vacuous: the stored value reaches the run views and every transport the capture records. */
const carries = (entry: Observation) => JSON.stringify(entry).includes(STORED)
const REACHES = ['runs:detail', 'runs:retry', 'runs:resume', 'scan:reminder', 'scan:condition', 'test-run:approval-simulate', 'test-run:outbound-simulate']

describe('AOI-18 mirror fence — automation runs and outbound actions with the switch off', () => {
  it.runIf(Boolean(CAPTURE_TARGET))('capture: records every case with the switch unset', async () => {
    setSwitch(undefined)
    for (const testCase of CASES) captured[testCase.key] = await observe(testCase)
    expect(Object.keys(captured)).toHaveLength(CASES.length)
    for (const key of REACHES) expect(carries(captured[key]), key).toBe(true)
  }, 600_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('the capture holds exactly the cases this file runs, and the stored value reaches the run views and the transports', () => {
    expect(Object.keys(baseline).sort()).toEqual(CASES.map((testCase) => testCase.key).sort())
    for (const key of REACHES) expect(carries(baseline[key]), key).toBe(true)
  })

  for (const spelling of [undefined, 'false', '0', 'TRUE', 'True', ' true', 'true ', '1', 'yes', 'on', '']) {
    it.skipIf(Boolean(CAPTURE_TARGET))(`E1 switch ${spelling === undefined ? 'unset' : JSON.stringify(spelling)}: every case equals the capture`, async () => {
      setSwitch(spelling)
      const seen: Record<string, Observation> = {}
      for (const testCase of CASES) seen[testCase.key] = await observe(testCase)
      expect(seen).toEqual(baseline)
    }, 600_000)
  }
})
