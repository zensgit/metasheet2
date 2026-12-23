/**
 * AOI-18 (attendance org isolation) — values that come from an attendance mirror in automation runs. A run hands on the
 * values the organization recorded on its rule may read; a view of a run or of a sent message shows the values the
 * caller's own session organization may read. The enforcement switch off: nothing is read, nothing is filtered.
 *
 *   U1  the filters: a record event's `data` and `changes`, a run's texts, a message's texts; the stored run stays raw.
 *   U2  the check whether a trigger or a condition names a withheld field.
 *   U3  the statements each path adds.
 *   U4  a read of that check that fails, path by path: nothing is sent or written, no view shows a value, and no reminder,
 *       retry marker or resume token is used up. After an approval the completion has been taken by then: see the case.
 *   U5  the recorded organization is in no listed rule and no stored run; the switch off leaves the message lists, the
 *       rule's log, the steps after an approval and the notice about a failed group message as they were.
 *   U6  census: every place that builds an event for a rule or the context of a run, and the keys that hold values; every
 *       place that runs a connection or a transform step, writes a stored run or reads a row's values for one of these.
 *   U7  a rule that reads a connection: its runs have no record and store codes and counts; the preview by hand reads one
 *       picked row as the person who asks may read it.
 *
 * Mock query, no database. The organization's life on the rule row and the runs over real rows are cases N1 to N14 of
 * tests/integration/attendance-mirror-fence-session-org.db.test.ts.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import express from 'express'
import request from 'supertest'
import ts from 'typescript'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ATTENDANCE_MIRROR_REGISTRY_SQL, deriveAttendanceMirrorSheetId } from '../../src/multitable/attendance-mirror-access'
import { usePinnedServer } from '../utils/pinned-server'

const rbacState = vi.hoisted(() => ({ admin: {} as Record<string, boolean> }))
vi.mock('../../src/rbac/service', () => ({
  isAdmin: vi.fn(async (userId: string) => rbacState.admin[userId] === true),
  userHasPermission: vi.fn(async () => false),
  listUserPermissions: vi.fn(async () => []),
  invalidateUserPerms: vi.fn(),
  getPermCacheStatus: vi.fn(),
}))
/** The group destination routes carry their own session check; here the test app has set the session. */
vi.mock('../../src/middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/middleware/auth')>()),
  authenticate: (_req: unknown, _res: unknown, next: () => void) => next(),
}))

/** Every statement, from the pool, its transactions and the Kysely instance, in one list. */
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

const SRC = join(__dirname, '..', '..', 'src')
/** The module under test, loaded inside each case that uses it. */
const VALUES_MODULE = join(SRC, 'multitable', 'automation-mirror-values.ts')
const mirrorValues = () => import(/* @vite-ignore */ VALUES_MODULE) as Promise<typeof import('../../src/multitable/automation-mirror-values')>

const SWITCH = 'ATTENDANCE_SESSION_ORG_ENFORCE_V1'
const NOW = '2026-06-15T08:00:00.000Z'
const PAST = '2026-01-01T00:00:00.000Z'
/** When the stored runs were triggered: inside the retry window. */
const TRIGGERED = '2026-06-15T07:00:00.000Z'
/** The version of every stored rule: microseconds, as the database keeps them. */
const SAVED = '2026-06-01T08:00:00.123456Z'

const ORG_A = 'org-aoi18-scope-a'
const ORG_B = 'org-aoi18-scope-b'
const BASE_ID = 'base_aoi18_scope'
/** B's report records mirror; M2, a sheet that looks values up in it; an ordinary sheet. */
const MIRROR = deriveAttendanceMirrorSheetId(`${ORG_B}:attendance`, 'attendance_report_records')
const M2 = 'sht_aoi18_scope_m2'
const PLAIN = 'sht_aoi18_scope_plain'
const NAME = 'fld_aoi18_scope_name'
const F = { title: 'fld_aoi18_scope_title', link: 'fld_aoi18_scope_link', lookup: 'fld_aoi18_scope_lookup', formula: 'fld_aoi18_scope_formula', when: 'fld_aoi18_scope_when' } as const
/** A key M2's row and its stored events still hold for a field M2 no longer has. */
const DROPPED = 'fld_aoi18_scope_dropped'
const REC = 'rec_aoi18_scope'
/** The employee name of the mirror's row; every value that came from it contains it. */
const EMPLOYEE = 'aoi18 employee'
const M2_ROW = { [F.title]: 'aoi18 title', [F.link]: ['rec_aoi18_mirror'], [F.lookup]: `${EMPLOYEE} lookup`, [F.formula]: `${EMPLOYEE} formula`, [F.when]: '2026-06-14', [DROPPED]: `${EMPLOYEE} dropped` }
const PLAIN_ROW = { [F.title]: 'aoi18 plain title', [F.when]: '2026-06-14' }
const MIRROR_ROW = { [NAME]: EMPLOYEE, [F.when]: '2026-06-14' }
type FieldRow = { id: string; name: string; type: string; property: Record<string, unknown> }
/** Sheets with one computed field each, which reads B's mirror through the sheet's link. */
const ONLY = { lookup: 'sht_aoi18_scope_lookup', rollup: 'sht_aoi18_scope_rollup', formula: 'sht_aoi18_scope_formula' } as const
const COMPUTED = 'fld_aoi18_scope_computed'
const onlyOf = (type: keyof typeof ONLY): FieldRow[] => [
  { id: F.title, name: 'Title', type: 'string', property: {} },
  { id: F.link, name: 'Link', type: 'link', property: { foreignSheetId: MIRROR } },
  {
    id: COMPUTED, name: 'Computed', type,
    property: type === 'formula' ? { expression: `=RELLOOKUP("${F.link}", "${NAME}", "${NAME}", "isNotEmpty", "x")` }
      : { linkFieldId: F.link, targetFieldId: NAME, foreignSheetId: MIRROR, ...(type === 'rollup' ? { aggregation: 'max' } : {}) },
  },
]
const FIELDS: Record<string, FieldRow[]> = {
  [ONLY.lookup]: onlyOf('lookup'), [ONLY.rollup]: onlyOf('rollup'), [ONLY.formula]: onlyOf('formula'),
  [MIRROR]: [{ id: NAME, name: 'Name', type: 'string', property: {} }, { id: F.when, name: 'When', type: 'date', property: {} }],
  [M2]: [
    { id: F.title, name: 'Title', type: 'string', property: {} },
    { id: F.link, name: 'Link', type: 'link', property: { foreignSheetId: MIRROR } },
    { id: F.lookup, name: 'Lookup', type: 'lookup', property: { linkFieldId: F.link, targetFieldId: NAME, foreignSheetId: MIRROR } },
    { id: F.formula, name: 'Formula', type: 'formula', property: { expression: `=CONCATENATE({${F.title}}, {${F.lookup}})` } },
    { id: F.when, name: 'When', type: 'date', property: {} },
  ],
  [PLAIN]: [{ id: F.title, name: 'Title', type: 'string', property: {} }, { id: F.when, name: 'When', type: 'date', property: {} }],
}
const ROWS: Record<string, Record<string, unknown>> = { [M2]: M2_ROW, [PLAIN]: PLAIN_ROW, [MIRROR]: MIRROR_ROW }
/** An ordinary sheet with a lookup of each of 70 ordinary sheets: more than one walk loads. */
const WIDE = 'sht_aoi18_scope_wide'
const WIDE_LOOKUPS = Array.from({ length: 70 }, (_v, i) => ({ id: `fld_aoi18_wide_${i}`, sheet: `sht_aoi18_wide_${i}` }))
FIELDS[WIDE] = [
  { id: F.title, name: 'Title', type: 'string', property: {} },
  ...WIDE_LOOKUPS.flatMap(({ id, sheet }, i) => [
    { id: `${id}_link`, name: `Link ${i}`, type: 'link', property: { foreignSheetId: sheet } },
    { id, name: `Lookup ${i}`, type: 'lookup', property: { linkFieldId: `${id}_link`, targetFieldId: F.title, foreignSheetId: sheet } },
  ]),
]
for (const { sheet } of WIDE_LOOKUPS) FIELDS[sheet] = [{ id: F.title, name: 'Title', type: 'string', property: {} }]
/** The fields a case has dropped from a sheet, oldest first, each with its definition; a type of its own may be missing. */
type Dropped = { sheetId: string; id: string; def: { name: string; type?: string; property: Record<string, unknown> } }
let dropped: Dropped[] = []
/** The fields of M2 a run or a view keeps for an organization that may not read B's mirror. */
const OPEN_IDS = [F.title, F.link, F.when]

const HOOK = 'https://203.0.113.10/aoi18-scope'
const DESTINATION = 'dtg_aoi18_scope'
const TEMPLATE_ID = '00000000-0000-4000-8000-0000000a0180'
const USER = { id: 'u_aoi18_scope_admin' }

type Action = { type: string; config: Record<string, unknown> }
type RuleRow = {
  id: string; sheet_id: string; name: string; trigger_type: string; trigger_config: Record<string, unknown>
  action_type: string; action_config: Record<string, unknown>; enabled: boolean; created_at: string; updated_at: string
  created_by: string; conditions: unknown; actions: Action[]; execution_mode: string | null
  mirror_saved_org_id: string | null; mirror_saved_at: string | null
}
const SEND: Action = { type: 'send_webhook', config: { url: HOOK } }
/** A rule on `sheetId`, saved by `org`'s session (null: no organization recorded). */
function ruleRow(id: string, sheetId: string, org: string | null, extra: Partial<RuleRow> = {}): RuleRow {
  const actions = extra.actions ?? [SEND]
  return {
    id: `atr_aoi18_scope_${id}`, sheet_id: sheetId, name: id, trigger_type: 'schedule.date_field',
    trigger_config: { dateFieldId: F.when, offsetDays: 1, direction: 'after', timeOfDay: '00:00', effectiveAt: PAST },
    action_type: actions[0].type, action_config: actions[0].config, enabled: true, created_at: PAST, updated_at: SAVED,
    created_by: USER.id, conditions: null, execution_mode: null, mirror_saved_org_id: org, mirror_saved_at: org === null ? null : SAVED,
    ...extra, actions,
  }
}
const onUpdate = { trigger_type: 'record.updated', trigger_config: {} }
const onFormula = { logic: 'and', conditions: [{ fieldId: F.formula, operator: 'contains', value: EMPLOYEE }] }
const onNoRecord = { logic: 'and', conditions: [{ fieldId: F.formula, operator: 'not_contains', value: EMPLOYEE }] }
const WAIT: Action = { type: 'wait_for_callback', config: {} }
const APPROVAL: Action = { type: 'start_approval', config: { templateId: TEMPLATE_ID, requester: { mode: 'rule_creator' }, formDataMapping: {}, resultWriteback: { statusField: F.title } } }
const groupMessage = (group: Record<string, unknown>): Action => ({ type: 'send_dingtalk_group_message', config: { ...group, titleTemplate: 'aoi18', bodyTemplate: 'aoi18' } })
const RULES = {
  scanA: ruleRow('scan_a', M2, ORG_A), scanB: ruleRow('scan_b', M2, ORG_B), scanPlain: ruleRow('scan_plain', PLAIN, ORG_A),
  eventA: ruleRow('event_a', M2, ORG_A, onUpdate), eventB: ruleRow('event_b', M2, ORG_B, onUpdate), eventNone: ruleRow('event_none', M2, null, onUpdate),
  eventPlain: ruleRow('event_plain', PLAIN, ORG_A, onUpdate), eventMirror: ruleRow('event_mirror', MIRROR, ORG_B, onUpdate),
  conditionA: ruleRow('condition_a', M2, ORG_A, { ...onUpdate, conditions: onFormula, actions: [SEND, SEND] }),
  twoStepsB: ruleRow('two_steps_b', M2, ORG_B, { ...onUpdate, actions: [SEND, SEND, SEND] }),
  // One group message: the group named by M2's formula, and a fixed group.
  groupByFieldB: ruleRow('group_by_field_b', M2, ORG_B, { ...onUpdate, actions: [groupMessage({ destinationIdFieldPath: `record.${F.formula}` })] }),
  groupByFieldsB: ruleRow('group_by_fields_b', M2, ORG_B, { ...onUpdate, actions: [groupMessage({ destinationId: DESTINATION, destinationIdFieldPaths: [`record.${F.title}`, F.lookup] })] }),
  groupFixedB: ruleRow('group_fixed_b', M2, ORG_B, { ...onUpdate, actions: [groupMessage({ destinationId: DESTINATION })] }),
  waitA: ruleRow('wait_a', M2, ORG_A, { actions: [WAIT, SEND], execution_mode: 'workflow_job_v1' }),
  waitB: ruleRow('wait_b', M2, ORG_B, { actions: [WAIT, SEND], execution_mode: 'workflow_job_v1' }),
  waitTwiceA: ruleRow('wait_twice_a', M2, ORG_A, { actions: [WAIT, WAIT, SEND], execution_mode: 'workflow_job_v1' }),
  approvalWaitA: ruleRow('approval_wait_a', M2, ORG_A, { actions: [APPROVAL, WAIT, SEND], execution_mode: 'workflow_job_v1' }),
  approvalA: ruleRow('approval_a', M2, ORG_A, { actions: [APPROVAL, SEND], execution_mode: 'workflow_job_v1' }),
  approvalB: ruleRow('approval_b', M2, ORG_B, { actions: [APPROVAL, SEND], execution_mode: 'workflow_job_v1' }),
  // Their conditions name a field A may not read; the runs of these three have no record.
  tick: ruleRow('tick', M2, ORG_A, { conditions: onNoRecord }),
  tickWait: ruleRow('tick_wait', M2, ORG_A, { conditions: onNoRecord, actions: [WAIT, SEND], execution_mode: 'workflow_job_v1' }),
  tickApproval: ruleRow('tick_approval', M2, ORG_A, { conditions: onNoRecord, actions: [APPROVAL, SEND], execution_mode: 'workflow_job_v1' }),
} satisfies Record<string, RuleRow>
type RuleKey = keyof typeof RULES
const EVENT = { recordId: REC, sheetId: M2, occurrenceTs: '2026-06-15T00:00:00.000Z', _triggeredBy: 'date_reminder', data: M2_ROW }
const TICK = { _triggeredBy: 'schedule' }
/** The event and the record of a rule's stored runs. */
const eventOf = (key: RuleKey): Record<string, unknown> => (key.startsWith('tick') ? TICK : EVENT)
const recordOf = (key: RuleKey) => (key.startsWith('tick') ? null : REC)
/** A stored run of a rule: `failed_<rule>` can be retried, `waiting_<rule>` is suspended. */
const executionOf = (key: RuleKey, kind: 'failed' | 'waiting') => ({
  id: `axe_aoi18_${kind}_${key}`, rule_id: RULES[key].id, triggered_by: 'date_reminder', triggered_at: TRIGGERED,
  status: kind === 'failed' ? 'failed' : 'running',
  steps: kind === 'failed' ? [{ actionType: 'send_webhook', status: 'failed', output: { note: `${EMPLOYEE} output` }, error: `${EMPLOYEE} error`, durationMs: 1 }] : [],
  error: kind === 'failed' ? `${EMPLOYEE} error` : null, duration: 1, sheet_id: RULES[key].sheet_id, trigger_event: eventOf(key),
  rule_snapshot: { id: RULES[key].id, sheetId: RULES[key].sheet_id, actions: RULES[key].actions }, finished_at: kind === 'failed' ? PAST : null,
  schema_version: 1, rule_action_fingerprint: null, rerun_of_execution_id: null, initiated_by: null,
})
const fingerprints: Record<string, { count: number; hash: string }> = {}
const tokenOf = (key: RuleKey) => `aoi18-scope-token-${key}-000000000000000001`
const RECORDLESS_MESSAGE = 'aoi18 message without a record'
/** Two messages of the rule: one about M2's record, one without a record. */
let messagesOfRecords = true
/** The rule that sent them. */
let messageRuleId: string = RULES.scanA.id
const messageRows = (kind: 'person' | 'group') => (messagesOfRecords ? [REC, null] : [null]).map((recordId, i) => ({
  id: `dlv_aoi18_${kind}_${i}`, destination_id: DESTINATION, destination_name: 'aoi18', source_type: 'automation',
  subject: recordId ? `${EMPLOYEE} subject` : RECORDLESS_MESSAGE, content: recordId ? `${EMPLOYEE} content` : RECORDLESS_MESSAGE, success: true, status: 'success',
  http_status: 200, response_body: recordId ? `${EMPLOYEE} response` : null, error_message: null, automation_rule_id: messageRuleId, record_id: recordId,
  initiated_by: null, created_at: PAST, delivered_at: PAST,
  ...(kind === 'person' ? { local_user_id: 'u_aoi18_recipient', dingtalk_user_id: 'ding_aoi18', local_user_name: `${EMPLOYEE} label`, local_user_email: 'aoi18@example.com', local_user_is_active: true, local_user_exists: true, local_user_dingtalk_linked: true } : {}),
}))

/** The sheet the one group belongs to; null: it is the organization's. */
let groupSheet: string | null = null
/** The groups a group message finds, by the ids it asks for. */
let groupsFound: (ids: string[]) => Array<Record<string, unknown>> = () => []
/** How many records of a sheet are due in a scan. */
let dueRecords = 1
/** A read that fails, optionally only once something has been sent. */
let failing: { pattern: RegExp; when?: () => boolean } | null = null
const copyOf = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const milliseconds = (value: unknown) => new Date(String(value)).getTime()

function answer(sql: string, params: unknown[]): unknown[] {
  if (failing && failing.pattern.test(sql) && (failing.when?.() ?? true)) throw new Error('aoi18 read refused')
  const p0 = params[0]
  const lower = sql.toLowerCase()
  const rules = Object.values(RULES) as RuleRow[]
  if (sql === ATTENDANCE_MIRROR_REGISTRY_SQL) {
    return (p0 as string[]).includes(MIRROR) ? [{ sheet_id: MIRROR, project_id: `${ORG_B}:attendance`, object_id: 'attendance_report_records' }] : []
  }
  if (KINDS.stamp.test(sql)) {
    return rules.filter((r) => r.id === p0 && r.mirror_saved_at !== null && r.mirror_saved_at === r.updated_at && milliseconds(r.updated_at) === milliseconds(params[1]))
      .map((r) => ({ mirror_saved_org_id: r.mirror_saved_org_id }))
  }
  if (KINDS.goneFields.test(sql)) return dropped.filter((d) => d.sheetId === p0).map((d) => ({ entity_id: d.id, type: d.def.type ?? null }))
  if (KINDS.revisions.test(sql)) return dropped.filter((d) => d.sheetId === p0).map((d, i) => ({ id: `rev_aoi18_${i}`, entity_id: d.id, action: 'delete', before: copyOf(d.def) }))
  if (sql.startsWith('SELECT id, name, webhook_url, secret, enabled FROM dingtalk_group_destinations dg')) return groupsFound(p0 as string[])
  // The callers of the group lists are members of the group's organization; the session's organization is what these cases vary.
  if (/^SELECT 1\s+FROM user_orgs uo\s+JOIN users u ON u\.id = uo\.user_id/.test(sql)) return [{ '?column?': 1 }]
  if (KINDS.dependencies.test(sql)) return p0 === M2 ? [[F.formula, F.title], [F.formula, F.lookup]].map(([field_id, on]) => ({ field_id, depends_on_field_id: on })) : []
  if (sql.startsWith('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) return copyOf(FIELDS[String(p0)] ?? []).map((field, order) => ({ ...field, order }))
  if (sql === 'SELECT id, type, property FROM meta_fields WHERE sheet_id = $1') return copyOf(FIELDS[String(p0)] ?? [])
  if (sql === 'SELECT id, type, property FROM meta_fields WHERE sheet_id = $1 AND id = ANY($2::text[])') return copyOf(FIELDS[String(p0)] ?? []).filter((f) => (params[1] as string[]).includes(f.id))
  if (sql === 'SELECT type FROM meta_fields WHERE sheet_id = $1 AND id = $2') return (FIELDS[String(p0)] ?? []).filter((f) => f.id === params[1]).map((f) => ({ type: f.type }))
  if (lower.startsWith('select * from "automation_rules" where "id" = $1')) return copyOf(rules.filter((r) => r.id === p0))
  if (lower.startsWith('select * from "automation_rules" where "sheet_id" = $1')) return copyOf(enabledRules().filter((r) => r.sheet_id === p0))
  if (sql === 'SELECT id, sheet_id FROM automation_rules WHERE id = ANY($1::text[])') return rules.filter((r) => (p0 as string[]).includes(r.id)).map((r) => ({ id: r.id, sheet_id: r.sheet_id }))
  if (lower.startsWith('select * from "multitable_automation_executions" where "id" = $1')) {
    // A run this case has written is read back as a stored run with texts.
    const written = recorder.statements.some((s) => s.sql.startsWith('insert into "multitable_automation_executions"') && s.params.includes(p0))
    return copyOf(written ? [{ ...executionOf('scanB', 'failed'), id: p0 }] : EXECUTIONS.filter((e) => e.id === p0))
  }
  if (lower.startsWith('select * from "multitable_automation_executions"')) {
    const listed = ['axe_aoi18_failed_scanA', 'axe_aoi18_failed_scanB', ...(lower.includes('"rule_id" = $1') ? ['axe_aoi18_old'] : [])]
    return copyOf(EXECUTIONS.filter((e) => listed.includes(e.id)))
  }
  if (lower.startsWith('select * from "multitable_automation_suspensions" where "resume_token" = $1')) {
    const key = (Object.keys(RULES) as RuleKey[]).find((k) => tokenOf(k) === p0)
    return key ? [{
      id: `sus_aoi18_${key}`, execution_id: `axe_aoi18_waiting_${key}`, root_execution_id: `axe_aoi18_waiting_${key}`, ledger_kind: 'execution', rule_id: RULES[key].id,
      sheet_id: RULES[key].sheet_id, record_id: recordOf(key), step_index: 0, resume_token: p0, reason: 'wait_for_callback', action_fingerprint: fingerprints[key],
      trigger_event: copyOf(eventOf(key)), resume_cursor: null, status: 'pending', created_at: PAST,
    }] : []
  }
  if (lower.startsWith('update "multitable_automation_suspensions"')) return [{ id: 'sus_aoi18' }]
  if (KINDS.completionTaken.test(sql) || KINDS.completionLeased.test(sql)) return completed ? [bridgeRowOf(completed)] : []
  if (KINDS.completionEnded.test(sql)) return [{ id: 'brg_aoi18' }]
  if (sql.includes('SET first_retry_attempted_at')) return [{ first_retry_attempt: true }]
  if (sql === 'SELECT enabled FROM automation_rules WHERE id = $1') return rules.filter((r) => r.id === p0).map((r) => ({ enabled: r.enabled }))
  if (sql === 'SELECT deleted_at FROM meta_sheets WHERE id = $1') return FIELDS[String(p0)] ? [{ deleted_at: null }] : []
  if (sql === 'SELECT id, base_id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') return FIELDS[String(p0)] ? [{ id: p0, base_id: BASE_ID }] : []
  if (sql === 'SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') return FIELDS[String(p0)] ? [{ id: p0, base_id: BASE_ID, name: 'aoi18', description: null }] : []
  if (sql === 'SELECT data FROM meta_records WHERE id = $1 AND sheet_id = $2') return p0 === REC && ROWS[String(params[1])] ? [{ data: copyOf(ROWS[String(params[1])]) }] : []
  if (lower.includes('from meta_records') && lower.includes('->>')) return Array.from({ length: dueRecords }, (_v, i) => ({ id: i === 0 ? REC : `${REC}_${i}`, data: copyOf(ROWS[String(p0)] ?? {}) }))
  if (KINDS.recordWrite.test(sql)) return [{ version: 2, data: {}, locked: false, locked_by: null, created_by: USER.id }]
  if (KINDS.reminderClaim.test(sql)) return [{ record_id: params[1] }]
  if (KINDS.eventClaim.test(sql)) return [{ dedup_key: params[1] }]
  if (lower.includes('from dingtalk_person_deliveries')) return messageRows('person')
  if (lower.includes('from dingtalk_group_deliveries') || lower.startsWith('select * from "dingtalk_group_deliveries"')) return messageRows('group')
  if (lower.startsWith('select * from "dingtalk_group_destinations" where "id" = $1')) {
    return p0 === DESTINATION ? [{
      id: DESTINATION, name: 'aoi18', webhook_url: 'https://oapi.dingtalk.com/robot/send?access_token=aoi18scope', secret: null, enabled: true, created_by: USER.id,
      sheet_id: groupSheet, org_id: groupSheet ? null : ORG_B, created_at: PAST, updated_at: PAST, last_tested_at: null, last_test_status: null, last_test_error: null,
    }] : []
  }
  return []
}
/** The rules an event of a sheet starts; a case picks one. */
let eventRules: RuleKey[] = []
const enabledRules = () => eventRules.map((key) => RULES[key] as RuleRow)
const EXECUTIONS = [
  executionOf('scanA', 'failed'), executionOf('scanB', 'failed'), executionOf('waitA', 'waiting'), executionOf('waitB', 'waiting'), executionOf('waitTwiceA', 'waiting'),
  executionOf('approvalA', 'waiting'), executionOf('approvalB', 'waiting'), executionOf('approvalWaitA', 'waiting'),
  executionOf('tick', 'failed'), executionOf('tickWait', 'waiting'), executionOf('tickApproval', 'waiting'),
  // Two runs stored before runs kept their event: one with its sheet, one without.
  { ...executionOf('scanB', 'failed'), id: 'axe_aoi18_old_sheet', trigger_event: null }, { ...executionOf('scanB', 'failed'), id: 'axe_aoi18_old', trigger_event: null, sheet_id: null },
]

/** The statements this slice reads, and the ones that use something up. */
const KINDS = {
  fields: /^SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = \$1 ORDER BY/,
  registry: /FROM plugin_multitable_object_registry WHERE sheet_id = ANY/,
  stamp: /^SELECT mirror_saved_org_id FROM automation_rules/,
  dependencies: /^SELECT field_id, depends_on_field_id FROM formula_dependencies/,
  goneFields: /^SELECT DISTINCT entity_id, before->>'type' AS type FROM meta_config_revisions/,
  ruleSheets: /^SELECT id, sheet_id FROM automation_rules WHERE id = ANY/,
  reminderClaim: /^INSERT INTO meta_automation_date_reminder_fires/,
  eventClaim: /^INSERT INTO meta_automation_event_fires/,
  retryMarker: /SET first_retry_attempted_at/,
  tokenClaim: /^update "multitable_automation_suspensions"/,
  recordWrite: /^(UPDATE|SELECT locked, locked_by, created_by FROM) meta_records/,
  revisions: /^SELECT id, entity_id, action, before FROM meta_config_revisions/,
  // The completion of an approval: taken for good, or leased and then ended (durable delivery).
  completionTaken: /^update "multitable_automation_approval_bridges" set "status" = \$1, "outcome"/,
  completionLeased: /^UPDATE multitable_automation_approval_bridges SET status = 'in_progress'/,
  completionEnded: /^UPDATE multitable_automation_approval_bridges SET status = 'resumed', lease_expires_at = NULL/,
} as const
type Kind = keyof typeof KINDS
const count = (kind: Kind) => recorder.statements.filter((s) => KINDS[kind].test(s.sql)).length
const READ_KINDS: Kind[] = ['fields', 'registry', 'stamp', 'dependencies', 'goneFields', 'ruleSheets']
const reads = () => Object.fromEntries(READ_KINDS.map((kind) => [kind, count(kind)]))
const NONE = { fields: 0, registry: 0, stamp: 0, dependencies: 0, goneFields: 0, ruleSheets: 0 }

/** What the outbound transport was handed. */
const sent: Array<{ url: string; body: string }> = []
const named = (value: unknown) => JSON.stringify(value ?? null).includes(EMPLOYEE)
/** Per send: the keys of the record it carries. */
const sentKeys = () => sent.map((s) => Object.keys((JSON.parse(s.body) as { data?: Record<string, unknown> }).data ?? {}))

type Session = { org: string | undefined }
const A: Session = { org: ORG_A }
const B: Session = { org: ORG_B }
const pinned = usePinnedServer()
type Service = import('../../src/multitable/automation-service').AutomationService
let service: Service
let buildService: () => void = () => undefined
let app: (session: Session) => express.Express

async function http(session: Session, method: 'get' | 'post', path: string, body?: unknown): Promise<{ status: number; body: Record<string, any>; text: string }> {
  pinned.setApp(app(session))
  const agent = request(pinned.url())
  const res = method === 'get' ? await agent.get(path) : await agent.post(path).send(body as object)
  return { status: res.status, body: res.body as Record<string, any>, text: res.text }
}
const updated = (sheetId: string, changes: Record<string, unknown> = ROWS[sheetId]) =>
  service.handleEvent('multitable.record.updated', { sheetId, recordId: REC, changes: copyOf(changes), actorId: USER.id, _eventId: 'evt_aoi18_scope' } as never)
const retryOf = (key: RuleKey, session: Session = A) => http(session, 'post', `/api/multitable/automation-executions/axe_aoi18_failed_${key}/retry`, { confirmSideEffects: true })
const resumeOf = (key: RuleKey, session: Session = A) => http(session, 'post', '/api/multitable/automation/resume', { resumeToken: tokenOf(key), confirmSideEffects: true })
/** The waiting row of the rule whose approval ended, as the service's own claim of the completion gets it. */
let completed: RuleKey | null = null
const bridgeRowOf = (key: RuleKey) => ({
  id: `brg_aoi18_${key}`, execution_id: `axe_aoi18_waiting_${key}`, root_execution_id: `axe_aoi18_waiting_${key}`, ledger_kind: 'execution', rule_id: RULES[key].id,
  sheet_id: M2, record_id: recordOf(key), step_index: 0, approval_instance_id: 'apv_aoi18', approval_request_no: null, approval_template_id: TEMPLATE_ID, approval_published_definition_id: null,
  idempotency_key: 'aoi18', status: 'resumed', outcome: 'approved', fence: '1', action_fingerprint: fingerprints[key], trigger_event: copyOf(eventOf(key)),
})
/** The steps after an approval, driven from its completion event. */
async function approvedFor(key: RuleKey): Promise<void> {
  completed = key
  await service.handleApprovalCompletionEvent({
    version: 1, source: 'approval-product', eventId: 'evt_aoi18_approval', eventType: 'approval.approved', occurredAt: NOW,
    approval: { instanceId: 'apv_aoi18', requestNo: null, templateId: TEMPLATE_ID, templateVersionId: null, publishedDefinitionId: null, businessKey: null, workflowKey: null },
    transition: { toStatus: 'approved' }, actor: { id: USER.id, name: null }, requester: { id: USER.id },
  } as never)
}
/** The views of a run and of the messages of a rule on M2, over their routes. */
const VIEWS: Record<string, (session: Session) => ReturnType<typeof http>> = {
  list: (session) => http(session, 'get', '/api/multitable/automation-executions?limit=50'),
  detail: (session) => http(session, 'get', '/api/multitable/automation-executions/axe_aoi18_failed_scanA'),
  'rule log': (session) => http(session, 'get', `/api/multitable/sheets/${M2}/automations/${RULES.scanA.id}/logs`),
  'person messages': (session) => http(session, 'get', `/api/multitable/sheets/${M2}/automations/${RULES.scanA.id}/dingtalk-person-deliveries`),
  'group messages': (session) => http(session, 'get', `/api/multitable/sheets/${M2}/automations/${RULES.scanA.id}/dingtalk-group-deliveries`),
  'messages of one group': (session) => http(session, 'get', `/api/multitable/dingtalk-groups/${DESTINATION}/deliveries?${groupSheet ? `sheetId=${groupSheet}` : `orgId=${ORG_B}`}`),
}

const priorSwitch = process.env[SWITCH]
const setSwitch = (value: string | undefined) => {
  if (value === undefined) delete process.env[SWITCH]
  else process.env[SWITCH] = value
}
/** A cold service, no statement recorded, nothing sent. */
const fresh = () => {
  buildService()
  recorder.statements = []
  sent.length = 0
}
/** The value an insert of a run gives to its `finished_at`. */
const finishedAt = (statement: { sql: string; params: unknown[] }) => {
  const columns = /^insert into "multitable_automation_executions" \(([^)]*)\)/.exec(statement.sql)?.[1].split(', ') ?? []
  return statement.params[columns.indexOf('"finished_at"')]
}
/** The rows written for runs: status, error, steps and the stored event, by statement. */
const storedRuns = () => recorder.statements.filter((s) => /^(insert into|update) "multitable_automation_executions"/.test(s.sql))

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) })
  rbacState.admin[USER.id] = true
  const { AutomationService, setAutomationServiceInstance, toExecutorRule } = await import('../../src/multitable/automation-service')
  const { computeActionFingerprint } = await import('../../src/multitable/automation-suspension-service')
  const { EventBus } = await import('../../src/integration/events/event-bus')
  const { db } = await import('../../src/db/db')
  const { poolManager } = await import('../../src/integration/db/connection-pool')
  for (const key of Object.keys(RULES) as RuleKey[]) fingerprints[key] = computeActionFingerprint(toExecutorRule(RULES[key] as never).actions)
  const fetchFn = async (url: unknown, init?: { body?: unknown }) => {
    sent.push({ url: String(url), body: typeof init?.body === 'string' ? init.body : '{}' })
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const pool = poolManager.get()
  buildService = () => {
    service = new AutomationService(new EventBus() as never, db as never, (sql: string, params?: unknown[]) => pool.query(sql, params) as never, fetchFn as never)
    setAutomationServiceInstance(service)
  }
  const automationRoutes = await import('../../src/routes/automation')
  const univerMeta = await import('../../src/routes/univer-meta')
  const apiTokens = await import('../../src/routes/api-tokens')
  app = (session) => {
    const instance = express()
    instance.use(express.json())
    instance.use((req, _res, next) => {
      const r = req as unknown as { user: unknown; authenticatedTenantId?: string }
      r.user = { id: USER.id, roles: ['admin'], perms: [] }
      if (session.org !== undefined) r.authenticatedTenantId = session.org
      next()
    })
    instance.use('/api/multitable', automationRoutes.createAutomationRoutes(() => service))
    instance.use('/api/multitable', univerMeta.univerMetaRouter())
    instance.use(apiTokens.apiTokensRouter())
    return instance
  }
}, 180_000)

beforeEach(() => {
  recorder.answer = answer
  dueRecords = 1
  messagesOfRecords = true
  failing = null
  eventRules = []
  completed = null
  dropped = []
  groupSheet = null
  groupsFound = () => []
  messageRuleId = RULES.scanA.id
  fresh()
  setSwitch('true')
})
afterEach(() => {
  setSwitch(priorSwitch)
  vi.restoreAllMocks()
})
afterAll(() => {
  setSwitch(priorSwitch)
  vi.useRealTimers()
})

describe('AOI-18 automation runs and values from an attendance mirror (switch on, mock query)', () => {
  it('U1 a record event\'s data and changes keep the allowed fields only, every other key stays, the event handed in is not changed; an event without a record is handed on as it is', async () => {
    const { scopeRecordData, scopeRuleEvent } = await mirrorValues()
    const allowed = new Set<string>(OPEN_IDS)
    const open = { [F.title]: M2_ROW[F.title], [F.link]: M2_ROW[F.link], [F.when]: M2_ROW[F.when] }
    const event = { ...EVENT, changes: { [F.formula]: `${EMPLOYEE} formula`, [F.title]: 'aoi18 title' }, actorId: USER.id, _automationDepth: 1, _eventId: 'evt' }
    const before = copyOf(event)
    expect(scopeRecordData(M2_ROW, allowed)).toEqual(open)
    expect(scopeRuleEvent(event, allowed)).toEqual({ ...event, data: open, changes: { [F.title]: 'aoi18 title' } })
    expect(event).toEqual(before)
    expect(scopeRuleEvent({ recordId: REC, data: [EMPLOYEE], changes: null }, allowed)).toEqual({ recordId: REC, data: {}, changes: null })
    for (const recordless of [{ _triggeredBy: 'schedule' }, { recordId: '', data: { [F.formula]: EMPLOYEE }, webhook: { body: {} } }, null, undefined, 'event', [EVENT]]) {
      expect(scopeRuleEvent(recordless, allowed)).toBe(recordless)
    }
  })

  it('U1 a run\'s texts: errors and step results go, how it ended and the two reasons of a skipped step stay, and so do the three fixed texts of this check', async () => {
    const { CONDITION_FIELD_UNAVAILABLE_AFTER_APPROVAL_MESSAGE, CONDITION_FIELD_UNAVAILABLE_MESSAGE, FIELD_SCOPE_UNAVAILABLE_MESSAGE, withholdRunText } = await mirrorValues()
    const view = {
      id: 'axe', status: 'errored', error: `${EMPLOYEE} error`, triggeredAt: TRIGGERED,
      steps: [
        { id: 'axe:step:0', status: 'errored', result: { note: EMPLOYEE }, error: `${EMPLOYEE} error` },
        { id: 'axe:step:1', status: 'skipped', result: { reason: 'condition_field_unavailable', note: EMPLOYEE } },
        { id: 'axe:step:2', status: 'skipped', result: { reason: 'target_record_missing', recordId: REC } },
        { id: 'axe:step:3', status: 'skipped', result: { reason: `${EMPLOYEE} reason` } },
      ],
    }
    const before = copyOf(view)
    expect(withholdRunText(view)).toEqual({
      id: 'axe', status: 'errored', error: null, triggeredAt: TRIGGERED, textWithheld: true,
      steps: [
        { id: 'axe:step:0', status: 'errored', result: null },
        { id: 'axe:step:1', status: 'skipped', result: { reason: 'condition_field_unavailable' } },
        { id: 'axe:step:2', status: 'skipped', result: { reason: 'target_record_missing' } },
        { id: 'axe:step:3', status: 'skipped', result: null },
      ],
    })
    expect(view).toEqual(before)
    for (const message of [CONDITION_FIELD_UNAVAILABLE_MESSAGE, CONDITION_FIELD_UNAVAILABLE_AFTER_APPROVAL_MESSAGE, FIELD_SCOPE_UNAVAILABLE_MESSAGE]) {
      expect(typeof message).toBe('string')
      expect(withholdRunText({ error: message, steps: [{ status: 'failed', error: message }] })).toMatchObject({ error: message, steps: [{ status: 'failed', error: message }], textWithheld: true })
    }
    // The rule's log hands on the stored shape: `output` for `result`, an absent key for an absent text.
    const log = { id: 'axe', status: 'failed', error: `${EMPLOYEE} error`, steps: [{ actionType: 'send_webhook', status: 'failed', output: { note: EMPLOYEE }, error: `${EMPLOYEE} error`, durationMs: 1 }, { actionType: 'send_email', status: 'skipped', durationMs: 0 }] }
    expect(JSON.parse(JSON.stringify(withholdRunText(log, 'log')))).toEqual({
      id: 'axe', status: 'failed', textWithheld: true, steps: [{ actionType: 'send_webhook', status: 'failed', durationMs: 1 }, { actionType: 'send_email', status: 'skipped', durationMs: 0 }],
    })
  })

  it('U1 a rule saved by A sends M2\'s own fields, one saved by B every current field; the run stores its event as it came, a dropped field\'s value is never sent', async () => {
    for (const [key, keys] of [['eventA', OPEN_IDS], ['eventNone', OPEN_IDS], ['eventB', [F.title, F.link, F.lookup, F.formula, F.when]]] as Array<[RuleKey, string[]]>) {
      fresh()
      eventRules = [key]
      await updated(M2)
      expect({ key, sent: sentKeys().map((k) => k.sort()) }).toEqual({ key, sent: [[...keys].sort()] })
      const stored = storedRuns()
      expect(stored).toHaveLength(1)
      const event = stored[0].params.map(String).find((p) => p.includes('evt_aoi18_scope'))
      expect((JSON.parse(String(event)) as { changes: unknown }).changes).toEqual(M2_ROW)
    }
  })

  it('U1 a run that waits stores its event as it came, not cut to what the rule may read at that time', async () => {
    await service.runDateReminderScanNow(RULES.waitA.id)
    const waiting = recorder.statements.filter((s) => s.sql.startsWith('insert into "multitable_automation_suspensions"'))
    expect({ sends: sent.length, waiting: waiting.length }).toEqual({ sends: 0, waiting: 1 })
    const event = waiting[0].params.map(String).find((p) => p.includes('occurrenceTs'))
    expect((JSON.parse(String(event)) as { data: unknown }).data).toEqual(M2_ROW)
  })

  it('U1 a run that waits again, after a resume or after its approval, stores its event as it came, too', async () => {
    const again: Record<string, () => Promise<unknown>> = { 'a resume': async () => expect((await resumeOf('waitTwiceA')).status).toBe(200), 'an approval': () => approvedFor('approvalWaitA') }
    for (const [name, run] of Object.entries(again)) {
      fresh()
      await run()
      const waiting = recorder.statements.filter((s) => s.sql.startsWith('insert into "multitable_automation_suspensions"'))
      expect({ name, sends: sent.length, waiting: waiting.length }).toEqual({ name, sends: 0, waiting: 1 })
      const event = waiting[0].params.map(String).find((p) => p.includes('occurrenceTs'))
      expect({ name, data: (JSON.parse(String(event)) as { data: unknown }).data }).toEqual({ name, data: M2_ROW })
    }
  })

  it('U1 the steps after a wait and after an approval are handed the allowed fields only, of the record as it is now and of the stored event; the result of the approval is on the record they get', async () => {
    const handed = async (run: () => Promise<unknown>) => {
      fresh()
      const executor = (service as unknown as { executor: { continueExecution: (...args: unknown[]) => Promise<unknown> } }).executor
      const spy = vi.spyOn(executor, 'continueExecution')
      await run()
      const contexts = spy.mock.calls.map((call) => call[2] as { recordData: Record<string, unknown>; triggerEvent: { data: Record<string, unknown> } })
      return contexts.map((context) => ({ record: Object.keys(context.recordData).sort(), event: Object.keys(context.triggerEvent.data).sort(), title: context.recordData[F.title] }))
    }
    const open = { record: [...OPEN_IDS].sort(), event: [...OPEN_IDS].sort() }
    const every = { record: FIELDS[M2].map((field) => field.id).sort(), event: FIELDS[M2].map((field) => field.id).sort() }
    expect({
      waitA: await handed(() => resumeOf('waitA')), waitB: await handed(() => resumeOf('waitB', B)),
      approvalA: await handed(() => approvedFor('approvalA')), approvalB: await handed(() => approvedFor('approvalB')),
    }).toEqual({
      waitA: [{ ...open, title: M2_ROW[F.title] }], waitB: [{ ...every, title: M2_ROW[F.title] }],
      approvalA: [{ ...open, title: 'approved' }], approvalB: [{ ...every, title: 'approved' }],
    })
  })

  it('U1 a stored run without an event is judged by its sheet; one without an event and a sheet keeps no text for any organization', async () => {
    const seen = async (id: string, session: Session) => {
      const reply = await http(session, 'get', `/api/multitable/automation-executions/${id}`)
      return { status: reply.status, named: named(reply.text), withheld: reply.body.textWithheld === true }
    }
    const withheld = { status: 200, named: false, withheld: true }
    expect({
      sheet: { A: await seen('axe_aoi18_old_sheet', A), B: await seen('axe_aoi18_old_sheet', B) },
      neither: { A: await seen('axe_aoi18_old', A), B: await seen('axe_aoi18_old', B) },
    }).toEqual({
      sheet: { A: withheld, B: { status: 200, named: true, withheld: false } },
      neither: { A: withheld, B: withheld },
    })
    // A rule's log is asked for by its sheet, so the last of its runs, stored without one, is judged by that sheet.
    const logged = async (session: Session) => {
      const run = ((await VIEWS['rule log'](session)).body.executions as Array<Record<string, unknown>>).find((row) => row.id === 'axe_aoi18_old')
      return { named: named(run), withheld: run?.textWithheld === true }
    }
    expect({ A: await logged(A), B: await logged(B) }).toEqual({ A: { named: false, withheld: true }, B: { named: true, withheld: false } })
  })

  it('U1 what an organization reads of the runs and messages of a sheet: nothing of a mirror it may not read or of a sheet without fields; texts only when no field is withheld from it', async () => {
    const { resolveAttendanceMirrorCallerView } = await import('../../src/routes/univer-meta')
    const query = async (sql: string, params?: unknown[]) => ({ rows: recorder.record(sql, params) })
    const seen: Record<string, unknown> = {}
    for (const [name, sheetId] of Object.entries({ mirror: MIRROR, M2, plain: PLAIN, noFields: 'sht_aoi18_scope_gone', ...ONLY })) {
      for (const [who, org] of [['A', ORG_A], ['B', ORG_B], ['none', undefined]] as const) {
        const view = await resolveAttendanceMirrorCallerView(query as never, sheetId, org)
        seen[`${name}, ${who}`] = { fields: [...view.allowed], texts: view.texts }
      }
    }
    const every = (sheetId: string) => ({ fields: FIELDS[sheetId].map((field) => field.id), texts: true })
    const nothing = { fields: [], texts: false }
    const open = { fields: [F.title, F.link], texts: false }
    expect(seen).toEqual({
      'mirror, A': nothing, 'mirror, B': every(MIRROR), 'mirror, none': nothing,
      'M2, A': { fields: OPEN_IDS, texts: false }, 'M2, B': every(M2), 'M2, none': { fields: OPEN_IDS, texts: false },
      'plain, A': every(PLAIN), 'plain, B': every(PLAIN), 'plain, none': every(PLAIN),
      'noFields, A': nothing, 'noFields, B': nothing, 'noFields, none': nothing,
      ...Object.fromEntries((Object.keys(ONLY) as Array<keyof typeof ONLY>).flatMap((type) => [[`${type}, A`, open], [`${type}, B`, every(ONLY[type])], [`${type}, none`, open]])),
    })
  })

  it('U1 the texts of a sheet after fields were dropped: every dropped lookup, rollup and formula field is judged by what it read, one whose type is not recorded too; a field that is back is not judged as a dropped one', async () => {
    const { resolveAttendanceMirrorCallerView } = await import('../../src/routes/univer-meta')
    const query = async (sql: string, params?: unknown[]) => ({ rows: recorder.record(sql, params) })
    const constant = (id: string): Dropped => ({ sheetId: PLAIN, id, def: { name: id, type: 'formula', property: { expression: '=1+1' } } })
    const link: Dropped = { sheetId: PLAIN, id: F.link, def: { name: 'Link', type: 'link', property: { foreignSheetId: MIRROR } } }
    const overMirror: Dropped = { sheetId: PLAIN, id: F.lookup, def: { name: 'Lookup', type: 'lookup', property: { linkFieldId: F.link, targetFieldId: NAME, foreignSheetId: MIRROR } } }
    const plainText: Dropped = { sheetId: PLAIN, id: 'fld_aoi18_text', def: { name: 'Text', type: 'string', property: {} } }
    const untyped: Dropped = { sheetId: PLAIN, id: 'fld_aoi18_untyped', def: { name: 'Untyped', property: {} } }
    const cases: Record<string, Dropped[]> = {
      'ordinary formulas': [constant('fld_aoi18_g0'), constant('fld_aoi18_g1')],
      'an ordinary formula, then a lookup of the mirror': [constant('fld_aoi18_g0'), overMirror, link],
      'a lookup of the mirror, then an ordinary formula': [overMirror, link, constant('fld_aoi18_g0')],
      'a text field': [plainText],
      'one without a type': [plainText, untyped],
      'a field that is back': [{ sheetId: PLAIN, id: F.title, def: { name: 'Title', property: {} } }],
    }
    const seen: Record<string, unknown> = {}
    for (const [name, fields] of Object.entries(cases)) {
      dropped = fields
      recorder.statements = []
      const texts: boolean[] = []
      for (const org of [ORG_A, ORG_B, undefined]) texts.push((await resolveAttendanceMirrorCallerView(query as never, PLAIN, org)).texts)
      seen[name] = { texts, resolved: count('revisions') / 3 }
    }
    expect(seen).toEqual({
      'ordinary formulas': { texts: [true, true, true], resolved: 2 },
      'an ordinary formula, then a lookup of the mirror': { texts: [false, true, false], resolved: 2 },
      'a lookup of the mirror, then an ordinary formula': { texts: [false, true, false], resolved: 2 },
      'a text field': { texts: [true, true, true], resolved: 0 },
      'one without a type': { texts: [false, false, false], resolved: 1 },
      'a field that is back': { texts: [true, true, true], resolved: 0 },
    })
  })

  it('U1 a sheet that reads more other sheets than one walk loads: the fields past them count as withheld for every organization, and the refusal of a retry names that cause and does not promise that saving again helps', async () => {
    const { CONDITION_FIELD_UNAVAILABLE_AFTER_APPROVAL_MESSAGE, CONDITION_FIELD_UNAVAILABLE_MESSAGE, resolveRuleMirrorScope, ruleNamesWithheldField } = await mirrorValues()
    const query = async (sql: string, params?: unknown[]) => ({ rows: recorder.record(sql, params) })
    const last = WIDE_LOOKUPS.at(-1)!.id
    for (const key of ['eventA', 'eventB', 'eventNone'] as const) {
      const scope = await resolveRuleMirrorScope(query as never, { id: RULES[key].id, sheetId: WIDE, updatedAt: RULES[key].updated_at })
      expect({ key, withheld: scope.withheld.size, first: scope.withheld.has(WIDE_LOOKUPS[0].id) }).toEqual({ key, withheld: 6, first: false })
      expect(ruleNamesWithheldField({ trigger: { type: 'record.updated', config: {} }, conditions: { logic: 'and', conditions: [{ fieldId: last, operator: 'is_not_empty' }] }, actions: [SEND] } as never, scope.withheld)).toBe(true)
    }
    for (const message of [CONDITION_FIELD_UNAVAILABLE_MESSAGE, CONDITION_FIELD_UNAVAILABLE_AFTER_APPROVAL_MESSAGE]) {
      expect(message).toContain('its values come from an attendance mirror')
      expect(message).toContain('its sheet reads too many other sheets')
    }
    // Only the first cause has a remedy, and only for a request that can be made again.
    expect(CONDITION_FIELD_UNAVAILABLE_MESSAGE).toContain('This request ran nothing. In the first case an administrator of such an organization can save the rule again')
    // The first save after another organization's only ends that one's record (N1), the second one records.
    expect(CONDITION_FIELD_UNAVAILABLE_MESSAGE).toContain('(twice if another organization changed it last)')
    expect(CONDITION_FIELD_UNAVAILABLE_AFTER_APPROVAL_MESSAGE).toContain('This run cannot be retried.')
    expect(CONDITION_FIELD_UNAVAILABLE_AFTER_APPROVAL_MESSAGE).not.toMatch(/nothing was run|ran nothing|then try again/i)
  })

  it('U1 what a rule may hand on of a sheet, for the organization recorded on it: a single lookup, rollup or formula field is enough to be checked', async () => {
    const { resolveRuleMirrorScope } = await mirrorValues()
    const query = async (sql: string, params?: unknown[]) => ({ rows: recorder.record(sql, params) })
    const seen: Record<string, string[]> = {}
    for (const sheetId of [PLAIN, ...Object.values(ONLY)]) {
      for (const key of ['eventA', 'eventB', 'eventNone'] as const) {
        const scope = await resolveRuleMirrorScope(query as never, { id: RULES[key].id, sheetId, updatedAt: RULES[key].updated_at })
        expect([...scope.allowed, ...scope.withheld].sort()).toEqual(FIELDS[sheetId].map((field) => field.id).sort())
        seen[`${sheetId}, ${key}`] = [...scope.withheld]
      }
    }
    expect(seen).toEqual(Object.fromEntries([PLAIN, ...Object.values(ONLY)].flatMap((sheetId) => [
      [`${sheetId}, eventA`, sheetId === PLAIN ? [] : [COMPUTED]], [`${sheetId}, eventB`, []], [`${sheetId}, eventNone`, sheetId === PLAIN ? [] : [COMPUTED]],
    ])))
  })

  it('U1 the messages of a rule and of one group: another organization gets no text, no provider reply and no recipient of a message about a record; one without a record stays, and the owning organization reads both', async () => {
    for (const name of ['person messages', 'group messages', 'messages of one group']) {
      const [withheld, stays] = (await VIEWS[name](A)).body.data.deliveries as Array<Record<string, unknown>>
      const [full, second] = (await VIEWS[name](B)).body.data.deliveries as Array<Record<string, unknown>>
      // When, to which group and how it ended stays.
      const { responseBody: _reply, errorMessage: _error, dingtalkUserId: _ding, localUserLabel: _label, localUserSubtitle: _subtitle, ...rest } = full
      expect(withheld, name).toEqual({ ...rest, subject: '', content: '', textWithheld: true, ...(name === 'person messages' ? { localUserId: '' } : {}) })
      expect({ name, recordId: withheld.recordId, httpStatus: withheld.httpStatus }).toEqual({ name, recordId: REC, httpStatus: 200 })
      expect(stays).toEqual(second)
      expect({ subject: stays.subject, withheld: 'textWithheld' in stays }).toEqual({ subject: RECORDLESS_MESSAGE, withheld: false })
      expect({ subject: full.subject, content: full.content, reply: full.responseBody, withheld: 'textWithheld' in full }).toEqual({ subject: `${EMPLOYEE} subject`, content: `${EMPLOYEE} content`, reply: `${EMPLOYEE} response`, withheld: false })
    }
  })

  it('U1 the messages of a group that belongs to a sheet are judged by that sheet, whatever became of the rule that sent them', async () => {
    const texts = async (session: Session) => {
      fresh()
      const rows = (await VIEWS['messages of one group'](session)).body.data.deliveries as Array<Record<string, unknown>>
      return { content: rows[0].content, withheld: 'textWithheld' in rows[0], ruleSheets: count('ruleSheets') }
    }
    const seen: Record<string, unknown> = {}
    for (const [name, sheet, rule] of [['the sheet, rule there', M2, true], ['the sheet, rule gone', M2, false], ['no sheet, rule gone', null, false]] as const) {
      groupSheet = sheet
      messageRuleId = rule ? RULES.scanA.id : 'atr_aoi18_scope_gone'
      seen[name] = { A: await texts(A), B: await texts(B) }
    }
    const shown = (ruleSheets: number) => ({ content: `${EMPLOYEE} content`, withheld: false, ruleSheets })
    const hidden = (ruleSheets: number) => ({ content: '', withheld: true, ruleSheets })
    expect(seen).toEqual({
      'the sheet, rule there': { A: hidden(0), B: shown(0) },
      'the sheet, rule gone': { A: hidden(0), B: shown(0) },
      'no sheet, rule gone': { A: hidden(1), B: hidden(1) },
    })
  })

  /** Runs the rule's failing group message and gives the notice to the rule's creator, as the message log stores it. */
  const noticeOf = async (key: RuleKey) => {
    fresh()
    eventRules = [key]
    await updated(M2)
    eventRules = []
    const notices = recorder.statements.flatMap((s) => (/dingtalk_person_deliveries/.test(s.sql) ? s.params.filter((p): p is string => typeof p === 'string' && p.startsWith('A DingTalk group automation message failed.')) : []))
    const run = storedRuns().at(-1)
    return { notices, stepError: String(JSON.parse(String(run?.params.map(String).find((p) => p.startsWith('[{"actionType"'))))[0].error) }
  }
  const noticeText = (key: RuleKey, error: string) => ['A DingTalk group automation message failed.', `Rule: ${RULES[key].id}`, `Sheet: ${M2}`, `Record: ${REC}`, `Error: ${error}`].join('\n')
  const BY_FIELDS = (...fieldIds: string[]) => `The group of this message is named by the record (${fieldIds.map((id) => `record.${id}`).join(', ')}). The run of the rule holds the error.`
  const group = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: `${EMPLOYEE} group`, webhook_url: 'https://oapi.dingtalk.com/robot/send?access_token=aoi18scope', secret: null, enabled: true, ...extra })
  /** Each way a group message fails, by the groups it finds. */
  const GROUP_FAILURES: Record<string, (ids: string[]) => Array<Record<string, unknown>>> = {
    'not found': () => [],
    disabled: (ids) => ids.map((id) => group(id, { enabled: false })),
    'an address that is none': (ids) => ids.map((id) => group(id, { webhook_url: 'https://example.com/aoi18' })),
    'refused by the provider': (ids) => ids.map((id) => group(id)),
    'the read of the groups fails': (ids) => { throw new Error(`aoi18 no group ${ids.join(', ')}`) },
  }

  it('U1 the notice about a failed group message, which goes to the person who created the rule: when the record names the group, it names the fields and not the error, whatever the failure; with a fixed group it holds the error', async () => {
    for (const [failure, find] of Object.entries(GROUP_FAILURES)) {
      groupsFound = find
      const byField = await noticeOf('groupByFieldB')
      const byFields = await noticeOf('groupByFieldsB')
      const fixed = await noticeOf('groupFixedB')
      expect({ failure, notices: byField.notices, stepNamed: named(byField.stepError) }).toEqual({ failure, notices: [noticeText('groupByFieldB', BY_FIELDS(F.formula))], stepNamed: true })
      expect({ failure, notices: byFields.notices }).toEqual({ failure, notices: [noticeText('groupByFieldsB', BY_FIELDS(F.title, F.lookup))] })
      expect({ failure, notices: fixed.notices }).toEqual({ failure, notices: [noticeText('groupFixedB', fixed.stepError)] })
    }
  })

  for (const spelling of [undefined, 'TRUE', '1']) {
    it(`U5 control, switch ${spelling === undefined ? 'unset' : JSON.stringify(spelling)}: the notice about a failed group message holds the step's error, whoever names the group`, async () => {
      setSwitch(spelling)
      for (const find of Object.values(GROUP_FAILURES)) {
        groupsFound = find
        for (const key of ['groupByFieldB', 'groupByFieldsB', 'groupFixedB'] as const) {
          const { notices, stepError } = await noticeOf(key)
          expect({ key, notices }).toEqual({ key, notices: [noticeText(key, stepError)] })
        }
      }
    })
  }

  it('U2 a rule names a withheld field when its trigger, a condition at any depth or a branch condition does; a template, an action target and an allowed field do not count', async () => {
    const { ruleNamesWithheldField } = await mirrorValues()
    const withheld = new Set<string>([F.formula, F.lookup])
    const leaf = (fieldId: string) => ({ fieldId, operator: 'is_not_empty' })
    const rule = (extra: Record<string, unknown>) => ({ id: 'r', sheetId: M2, trigger: { type: 'record.updated', config: {} }, actions: [SEND], ...extra }) as never
    const branch = (fieldId: string, type = 'condition_branch') => ({ type, config: { branches: [{ key: 'a', conditions: { logic: 'and', conditions: [leaf(F.title)] }, actions: [SEND] }, { key: 'b', conditions: { conjunction: 'OR', conditions: [leaf(fieldId)] }, actions: [SEND] }], defaultBranch: { key: 'c', actions: [SEND] } } })
    const seen = {
      triggerField: ruleNamesWithheldField(rule({ trigger: { type: 'field.changed', config: { fieldId: ` ${F.formula} ` } } }), withheld),
      dateField: ruleNamesWithheldField(rule({ trigger: { type: 'schedule.date_field', config: { dateFieldId: `${F.lookup} ` } } }), withheld),
      condition: ruleNamesWithheldField(rule({ conditions: { logic: 'and', conditions: [leaf(F.title), leaf(F.formula)] } }), withheld),
      nested: ruleNamesWithheldField(rule({ conditions: { logic: 'and', conditions: [leaf(F.title), { logic: 'or', conditions: [leaf(F.when), { conditions: [leaf(F.lookup)] }] }] } }), withheld),
      branch: ruleNamesWithheldField(rule({ actions: [SEND, branch(F.formula)] }), withheld),
      allowed: ruleNamesWithheldField(rule({ trigger: { type: 'field.changed', config: { fieldId: F.title } }, conditions: { conditions: [leaf(F.when)] }, actions: [branch(F.title)] }), withheld),
      template: ruleNamesWithheldField(rule({ actions: [{ type: 'send_email', config: { bodyTemplate: `{{record.${F.formula}}}`, fieldId: F.formula } }] }), withheld),
      nothingWithheld: ruleNamesWithheldField(rule({ conditions: { conditions: [leaf(F.formula)] } }), new Set()),
      malformed: ruleNamesWithheldField(rule({ trigger: { type: 'record.updated', config: null }, conditions: { conditions: 'x' }, actions: [{ type: 'condition_branch', config: { branches: 'x' } }, null] }), withheld),
    }
    expect(seen).toEqual({ triggerField: true, dateField: true, condition: true, nested: true, branch: true, allowed: false, template: false, nothingWithheld: false, malformed: false })
  })

  it('U2 a rule that names a withheld field runs nothing: the run is skipped, each action a step with the reason, and nothing is sent', async () => {
    eventRules = ['conditionA']
    await updated(M2)
    expect(sent).toEqual([])
    const stored = storedRuns()
    expect(stored).toHaveLength(1)
    const steps = stored[0].params.map(String).find((p) => p.startsWith('[{"actionType"'))
    expect(stored[0].params).toContain('skipped')
    expect(finishedAt(stored[0])).toBe(NOW)
    expect(JSON.parse(String(steps))).toEqual([SEND, SEND].map((action) => ({ actionType: action.type, status: 'skipped', durationMs: 0, output: { reason: 'condition_field_unavailable' } })))
  })

  it('U3 the statements each run and each view adds with the switch on: one field list for an ordinary sheet, one check per run, per scan and per request and sheet', async () => {
    const seen: Record<string, unknown> = {}
    const measure = async (name: string, run: () => Promise<unknown>) => {
      setSwitch(undefined)
      fresh()
      await run()
      const off = { total: recorder.statements.length, reads: reads() }
      setSwitch('true')
      fresh()
      await run()
      const on = reads()
      const added = recorder.statements.length - off.total
      seen[name] = on
      // Nothing with the switch off; on, the reads listed here and no other statement.
      expect({ name, off: off.reads, added }).toEqual({ name, off: NONE, added: Object.values(on).reduce((a, b) => a + b, 0) })
    }
    const event = (key: RuleKey, sheetId: string) => async () => { eventRules = [key]; await updated(sheetId); eventRules = [] }
    await measure('event, ordinary sheet', event('eventPlain', PLAIN))
    await measure('event, M2', event('eventA', M2))
    await measure('event, the mirror itself', event('eventMirror', MIRROR))
    dueRecords = 3
    await measure('scan, ordinary sheet, three due records', () => service.runDateReminderScanNow(RULES.scanPlain.id))
    await measure('scan, M2, three due records', () => service.runDateReminderScanNow(RULES.scanA.id))
    expect({ sends: sent.length, claims: count('reminderClaim') }).toEqual({ sends: 3, claims: 3 })
    dueRecords = 0
    await measure('scan, M2, nothing due', () => service.runDateReminderScanNow(RULES.scanA.id))
    await measure('steps after an approval, M2', () => approvedFor('approvalA'))
    await measure('retry and its answer, M2', () => retryOf('scanA'))
    await measure('resume and its answer, M2', () => resumeOf('waitA'))
    for (const [name, view] of Object.entries(VIEWS)) {
      await measure(`${name}, A`, () => view(A))
      await measure(`${name}, B`, () => view(B))
    }
    const run = { ...NONE, fields: 2, registry: 1, stamp: 1, dependencies: 1 }
    const viewA = { ...NONE, fields: 2, registry: 1, dependencies: 1 }
    const viewB = { ...viewA, goneFields: 1 }
    // A group that is no sheet's own: the sheets of the rules that wrote to it, in one read.
    const ofGroup = (name: string) => (name === 'messages of one group' ? { ruleSheets: 1 } : {})
    expect(seen).toEqual({
      'event, ordinary sheet': { ...NONE, fields: 1 },
      'event, M2': run,
      'event, the mirror itself': { ...NONE, fields: 1, registry: 1, stamp: 1 },
      'scan, ordinary sheet, three due records': { ...NONE, fields: 1 },
      'scan, M2, three due records': run,
      'scan, M2, nothing due': NONE,
      'steps after an approval, M2': run,
      'retry and its answer, M2': { ...NONE, fields: 4, registry: 2, stamp: 1, dependencies: 2 },
      'resume and its answer, M2': { ...NONE, fields: 4, registry: 2, stamp: 1, dependencies: 2 },
      ...Object.fromEntries(Object.keys(VIEWS).flatMap((name) => [[`${name}, A`, { ...viewA, ...ofGroup(name) }], [`${name}, B`, { ...viewB, ...ofGroup(name) }]])),
    })
  }, 120_000)

  // ── A read of the check fails ──────────────────────────────────────────────────────────────────────────────────
  const RUN_READS: Kind[] = ['fields', 'registry', 'stamp', 'dependencies']
  const eachRead = async (kinds: readonly Kind[], check: (kind: Kind) => Promise<void>) => {
    for (const kind of kinds) {
      failing = null
      fresh()
      failing = { pattern: KINDS[kind] }
      await check(kind)
      expect(count(kind), `${kind}: the read was tried`).toBeGreaterThan(0)
    }
  }
  /** What a run left behind. */
  const effects = () => ({ sends: sent.length, reminderClaims: count('reminderClaim'), retryMarkers: count('retryMarker'), tokenClaims: count('tokenClaim'), recordWrites: count('recordWrite') })
  const CHECK_FAILED = 'FIELD_SCOPE_UNAVAILABLE: the fields this rule may send could not be checked. Nothing was sent or written.'
  const NOTHING = { sends: 0, reminderClaims: 0, retryMarkers: 0, tokenClaims: 0, recordWrites: 0 }

  it('U4 an event: a failed check records a failed run with the fixed text, its first step failed and the others skipped, and sends nothing', async () => {
    await eachRead(RUN_READS, async (kind) => {
      eventRules = ['twoStepsB']
      await updated(M2)
      const stored = storedRuns()
      expect({ kind, ...effects(), runs: stored.length }).toEqual({ kind, ...NOTHING, runs: 1 })
      expect(stored[0].params).toEqual(expect.arrayContaining(['failed', CHECK_FAILED]))
      expect(finishedAt(stored[0])).toBe(NOW)
      const skipped = { actionType: 'send_webhook', status: 'skipped', durationMs: 0 }
      expect(JSON.parse(String(stored[0].params.map(String).find((p) => p.startsWith('[{"actionType"'))))).toEqual([{ actionType: 'send_webhook', status: 'failed', error: CHECK_FAILED, durationMs: 0 }, skipped, skipped])
    })
  })

  it('U4 a reminder scan: a failed check ends the scan before any reminder is used up; the next scan sends it', async () => {
    await eachRead(RUN_READS, async (kind) => {
      await expect(service.runDateReminderScanNow(RULES.scanB.id), kind).rejects.toThrow('aoi18 read refused')
      expect({ kind, ...effects(), runs: storedRuns().length }).toEqual({ kind, ...NOTHING, runs: 0 })
      failing = null
      await service.runDateReminderScanNow(RULES.scanB.id)
      expect({ kind, ...effects() }).toEqual({ kind, ...NOTHING, sends: 1, reminderClaims: 1 })
    })
  })

  it('U4 a retry: a failed check answers 500, leaves the first-retry marker unused and sends nothing', async () => {
    await eachRead(RUN_READS, async (kind) => {
      const reply = await retryOf('scanB', B)
      expect({ kind, status: reply.status, named: named(reply.text), ...effects(), runs: storedRuns().length }).toEqual({ kind, status: 500, named: false, ...NOTHING, runs: 0 })
    })
  })

  it('U4 a resume: a failed check answers 500, leaves the token pending and sends nothing', async () => {
    await eachRead(RUN_READS, async (kind) => {
      const reply = await resumeOf('waitB', B)
      expect({ kind, status: reply.status, named: named(reply.text), ...effects() }).toEqual({ kind, status: 500, named: false, ...NOTHING })
    })
  })

  /** What became of the approval's completion and of the waiting run. */
  const completion = () => ({ taken: count('completionTaken'), leased: count('completionLeased'), ended: count('completionEnded'), runWrites: storedRuns().length })

  it('U4 the steps after an approval: a failed check writes no result back, sends nothing and passes the error on; the completion is taken before the check, so the waiting run is left as it is, and only durable delivery, which leases the completion, takes it up again', async () => {
    const priorDurable = process.env.AUTOMATION_DURABLE_DELIVERY_ENABLED
    try {
      for (const durable of [false, true]) {
        if (durable) process.env.AUTOMATION_DURABLE_DELIVERY_ENABLED = 'true'
        else delete process.env.AUTOMATION_DURABLE_DELIVERY_ENABLED
        await eachRead(RUN_READS, async (kind) => {
          await expect(approvedFor('approvalB'), kind).rejects.toThrow('aoi18 read refused')
          expect({ kind, durable, ...effects(), ...completion() }).toEqual({ kind, durable, ...NOTHING, taken: durable ? 0 : 1, leased: durable ? 1 : 0, ended: 0, runWrites: 0 })
        })
      }
      delete process.env.AUTOMATION_DURABLE_DELIVERY_ENABLED
      // The same completion with every read answered: the result is on the record (its lock check and the write), then the step sends.
      failing = null
      fresh()
      await approvedFor('approvalB')
      expect({ ...effects(), ...completion() }).toEqual({ ...NOTHING, sends: 1, recordWrites: 2, taken: 1, leased: 0, ended: 0, runWrites: 1 })
    } finally {
      if (priorDurable === undefined) delete process.env.AUTOMATION_DURABLE_DELIVERY_ENABLED
      else process.env.AUTOMATION_DURABLE_DELIVERY_ENABLED = priorDurable
    }
  })

  for (const [name, view] of Object.entries(VIEWS)) {
    it(`U4 the view "${name}": a failed check answers an error, no row and no value`, async () => {
      await eachRead(['fields', 'registry', 'dependencies', 'goneFields'], async (kind) => {
        const reply = await view(B)
        expect({ kind, status: reply.status, named: named(reply.text), rows: reply.text.includes(RECORDLESS_MESSAGE) || reply.text.includes('axe_aoi18') }).toEqual({ kind, status: 500, named: false, rows: false })
      })
    })
  }

  it('U4 the answer of a retry or a resume: when only the check of the view fails, the run has happened and the answer is 200 with ids and status, no event, no step and no text', async () => {
    for (const [name, call] of [['retry', () => retryOf('scanB', B)], ['resume', () => resumeOf('waitB', B)]] as const) {
      for (const kind of ['fields', 'registry', 'dependencies', 'goneFields'] as Kind[]) {
        failing = null
        fresh()
        failing = { pattern: KINDS[kind], when: () => sent.length > 0 }
        const reply = await call()
        expect({ name, kind, status: reply.status, sends: sent.length, keys: Object.keys(reply.body).filter((k) => ['steps', 'triggerEvent', 'ruleSnapshot', 'error'].includes(k)), named: named(reply.text), id: typeof reply.body.id }).toEqual({
          name, kind, status: 200, sends: 1, keys: [], named: false, id: 'string',
        })
      }
    }
  })

  // ── What stays as it was ───────────────────────────────────────────────────────────────────────────────────────
  it('U5 a listed rule and a stored run hold no recorded organization', async () => {
    eventRules = ['eventB']
    const listed = await http(B, 'get', `/api/multitable/sheets/${M2}/automations`)
    expect({ status: listed.status, rules: listed.body.data.rules.length, recorded: /mirror_?saved/i.test(listed.text), org: listed.text.includes(ORG_B) }).toEqual({ status: 200, rules: 1, recorded: false, org: false })
    await updated(M2)
    const stored = JSON.stringify(storedRuns())
    expect({ runs: storedRuns().length, recorded: /mirror_?saved/i.test(stored), org: stored.includes(ORG_B) }).toEqual({ runs: 1, recorded: false, org: false })
  })

  for (const spelling of [undefined, 'TRUE', '1']) {
    it(`U5 control, switch ${spelling === undefined ? 'unset' : JSON.stringify(spelling)}: an event, the steps after an approval, the rule's log and the message lists take none of these reads and hand on every value`, async () => {
      setSwitch(spelling)
      failing = { pattern: /^SELECT mirror_saved_org_id|FROM plugin_multitable_object_registry|FROM formula_dependencies|FROM meta_config_revisions/ }
      eventRules = ['eventA']
      await updated(M2)
      await approvedFor('approvalA')
      expect({ sent: sentKeys().map((keys) => keys.sort()), reads: reads() }).toEqual({ sent: [Object.keys(M2_ROW).sort(), Object.keys(M2_ROW).sort()], reads: NONE })
      for (const [name, view] of Object.entries(VIEWS)) {
        const reply = await view(A)
        expect({ name, status: reply.status, named: named(reply.text), withheld: reply.text.includes('textWithheld'), reads: reads() }).toEqual({ name, status: 200, named: true, withheld: false, reads: NONE })
      }
    })
  }

  it('U5 a run without a record stays as before with the switch on, whatever field its rule names: a timer, an inbound request, a retry, a resume and the steps after an approval; a simulated run and messages without a record read nothing', async () => {
    const { toExecutorRule } = await import('../../src/multitable/automation-service')
    const rule = toExecutorRule(RULES.tick as never)
    const body = { [F.formula]: 'from the request' }
    const paths: Record<string, () => Promise<unknown>> = {
      timer: () => service.executeRule(rule, TICK),
      'inbound request': () => service.executeRule(rule, { sheetId: M2, recordId: '', data: body, actorId: null, _triggeredBy: 'webhook', webhook: { body } }),
      retry: () => service.retryExecution('axe_aoi18_failed_tick', USER.id),
      resume: () => service.resumeExecution(tokenOf('tickWait'), USER.id),
      'steps after an approval': () => approvedFor('tickApproval'),
    }
    const seen: Record<string, unknown> = {}
    for (const [name, run] of Object.entries(paths)) {
      fresh()
      await run()
      seen[name] = { sent: sentKeys(), reads: reads() }
    }
    expect(seen).toEqual(Object.fromEntries(Object.keys(paths).map((name) => [name, { sent: [name === 'inbound request' ? [F.formula] : []], reads: NONE }])))
    fresh()
    const simulated = await service.executeRule(toExecutorRule(RULES.conditionA as never), copyOf(EVENT), undefined, 'simulate')
    expect({ dryRun: simulated.dryRun, sends: sent.length, reads: reads() }).toEqual({ dryRun: true, sends: 0, reads: NONE })
    messagesOfRecords = false
    for (const name of ['person messages', 'group messages', 'messages of one group']) {
      fresh()
      const reply = await VIEWS[name](A)
      expect({ name, subjects: (reply.body.data.deliveries as Array<{ subject: string }>).map((message) => message.subject), reads: reads() }).toEqual({ name, subjects: [RECORDLESS_MESSAGE], reads: NONE })
    }
  })

  it('U5 a timer that holds an earlier version of a reminder rule: with the switch off it runs that version, as before; with it on, the stored one', async () => {
    const { toExecutorRule } = await import('../../src/multitable/automation-service')
    const held = { ...copyOf(RULES.scanB), actions: [{ type: 'send_webhook', config: { url: `${HOOK}/held` } }] }
    const seen: Record<string, unknown> = {}
    for (const spelling of [undefined, 'TRUE', 'true']) {
      setSwitch(spelling)
      fresh()
      await (service as unknown as { scheduler: { callback: (rule: unknown) => Promise<void> } }).scheduler.callback(toExecutorRule(held as never))
      seen[String(spelling)] = { sent: sent.map((s) => s.url), ruleReads: recorder.statements.filter((s) => s.sql.startsWith('select * from "automation_rules"')).length }
    }
    expect(seen).toEqual({
      undefined: { sent: [`${HOOK}/held`], ruleReads: 0 }, TRUE: { sent: [`${HOOK}/held`], ruleReads: 0 }, true: { sent: [HOOK], ruleReads: 1 },
    })
  })
})

/** What another system answers to a connection step. */
const SOURCE = 'aoi18 source'

describe('AOI-18 a rule that reads a connection, and its preview by hand (switch on, mock query)', () => {
  type Read = Parameters<import('../../src/core/connection-call-port').ConnectionCallPort['callRead']>[0]
  const call = (stepKey: string, key?: string): Action => ({
    type: 'call_connection',
    config: {
      stepKey, operation: { kind: 'read_source_config', configId: 'cfg_aoi18', workspaceId: null, contentKey: 'c1' }, inputs: key === undefined ? {} : { key },
      rowSource: 'adapter_records', connection: { systemId: 'sys_aoi18' }, output: { columns: ['code', 'qty'] }, binding: { principalId: USER.id, tenantId: ORG_B },
    },
  })
  const SHAPED: Action = {
    type: 'transform_records',
    config: { stepKey: 'shaped', source: { fromStep: 'found' }, mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ sourceField: 'code', targetField: 'out' }] }, output: { columns: ['out'] } },
  }
  /** The first branch is for a row whose formula has a value, the second for a row of the first read: it reads once more. */
  const FORK: Action = {
    type: 'condition_branch',
    config: {
      branches: [
        { key: 'mirror', conditions: { logic: 'and', conditions: [{ fieldId: F.formula, operator: 'is_not_empty' }] }, actions: [] },
        { key: 'rows', conditions: { logic: 'and', conditions: [{ fieldId: 'steps.list.output.count', operator: 'greater_than', value: 0 }] }, actions: [call('inner', '{{steps.found.output.first.code}}')] },
      ],
      defaultBranch: { key: 'nothing', actions: [] },
    },
  }
  /** Two reads, the second by a value the first one read, a transform, a branch that reads and a message; on M2, which is registered as a project sheet. */
  const connected = (org: string | null) => ruleRow('connected', M2, org, {
    trigger_type: 'schedule.cron', trigger_config: { expression: '0 8 * * *', timezone: 'UTC' },
    execution_mode: 'workflow_job_v1',
    actions: [call('list'), call('found', '{{steps.list.output.first.code}}'), SHAPED, FORK, SEND],
  })
  /** The step results a run may store: codes and counts. */
  const read = { outcome: 'completed', reason: 'ok', operation: { kind: 'read_source_config', configId: 'cfg_aoi18' }, counts: { rows: 1, columns: 2, bytes: expect.any(Number) }, capReached: false, complete: true, durationMs: expect.any(Number) }
  const turned = { outcome: 'completed', reason: 'ok', counts: { rows: 1, columns: 1, bytes: expect.any(Number) }, capReached: false, complete: true, durationMs: expect.any(Number) }
  /** The branch step tells how each step of its branch ended; what a read puts out is codes and counts. */
  const forked = { selectedBranchKey: 'rows', matched: true, branchSteps: [{ actionType: 'call_connection', status: 'success', output: read }] }
  let asked: Read[] = []
  let stored: Array<Record<string, unknown>> = []

  beforeEach(async () => {
    const { MANUAL_ROWS_PROJECT_TARGET_SQL, STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV } = await import('../../src/multitable/stock-preparation-manual-rows-gate')
    for (const flag of [
      'INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED', 'INTEGRATION_AUTOMATION_CALL_CONNECTION_SCHEDULE_ENABLED', 'AUTOMATION_STEP_OUTPUTS_ENABLED',
      'INTEGRATION_AUTOMATION_STEP_CONDITIONS_ENABLED', 'INTEGRATION_AUTOMATION_BRANCH_STEPS_ENABLED', STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV,
    ]) vi.stubEnv(flag, 'true')
    asked = []
    stored = []
    recorder.answer = (sql, params) => {
      if (sql === MANUAL_ROWS_PROJECT_TARGET_SQL) return [{ sheet_id: params[0], project_no: 'P-1', status: 'active', object_id: 'obj_aoi18', tenant_id: ORG_B }]
      if (sql === 'SELECT id, data FROM meta_records WHERE sheet_id = $1 AND id = $2') return params[1] === REC && ROWS[String(params[0])] ? [{ id: REC, data: copyOf(ROWS[String(params[0])]) }] : []
      if (sql.startsWith('select * from "multitable_automation_executions" where "id" = $1')) return copyOf(stored.filter((row) => row.id === params[0]))
      return answer(sql, params)
    }
    const deps = (service as unknown as { executor: { deps: Record<string, unknown> } }).executor.deps
    deps.resolveIntegrationRunPrincipal = async () => ({ ok: true, user: { id: USER.id, permissions: [], roles: ['admin'], role: 'admin', tenantId: ORG_B } })
    deps.connectionCallPort = () => ({
      describeRead: async () => ({ ok: true, systemId: 'sys_aoi18', requiredKind: 'data-source:sql-readonly', workspaceId: null, contentKey: 'c1', mode: 'list_page', rowSource: 'adapter_records', requiredNamedInputs: [], columns: ['code', 'qty'] }),
      callRead: async (input: Read) => {
        asked.push(input)
        return { outcome: 'completed', reason: 'ok', capReached: false, complete: true, durationMs: 1, data: { columns: ['code', 'qty'], rows: [{ code: `${SOURCE} ${asked.length}`, qty: 1 }] } }
      },
    })
  })
  afterEach(() => { vi.unstubAllEnvs() })

  /** What a session reads of a stored run. */
  const detail = async (id: unknown, session: Session) => {
    const reply = await http(session, 'get', `/api/multitable/automation-executions/${String(id)}`)
    const steps = (reply.body.steps ?? []) as Array<{ result?: unknown }>
    return { status: reply.status, withheld: reply.body.textWithheld === true, results: steps.map((step) => step.result) }
  }
  const NOBODY: Session = { org: undefined }
  /** The columns an insert or an update of a run writes, as a later read of the run gives them back. */
  const rowOf = ({ sql, params }: { sql: string; params: unknown[] }): Record<string, unknown> => {
    const set = [...(/^update .*? set (.*?) where /i.exec(sql)?.[1] ?? '').matchAll(/"(\w+)" = \$(\d+)/g)]
    const columns = set.length > 0 ? set.map(([, column]) => column)
      : /^insert into "?multitable_automation_executions"? \(([^)]*)\)/i.exec(sql)![1].split(',').map((column) => column.replace(/"/g, '').trim())
    const values = set.length > 0 ? set.map(([, , at]) => at)
      : /\bvalues \((.*?)\)(?: returning|$)/i.exec(sql)![1].split(',').map((value) => /\$(\d+)/.exec(value)?.[1])
    return Object.fromEntries(columns.map((column, i) => {
      const value = values[i] === undefined ? column === 'triggered_by' ? 'steps_preview' : null : params[Number(values[i]) - 1]
      return [column, ['steps', 'trigger_event', 'rule_snapshot'].includes(column) && typeof value === 'string' ? JSON.parse(value) : value]
    }))
  }

  it('U7 a scheduled run: its steps and branches take the text of the rule and what an earlier step read, never a value of the rule\'s sheet; the message after them and the stored run hold no value of either, so every organization reads the run whole', async () => {
    const { toExecutorRule } = await import('../../src/multitable/automation-service')
    for (const org of [ORG_A, ORG_B, null]) {
      asked = []
      sent.length = 0
      recorder.statements = []
      const run = await service.executeRule(toExecutorRule(connected(org) as never), TICK)
      expect(run.steps.map((step) => [step.actionType, step.status, step.output])).toEqual([
        ['call_connection', 'success', read], ['call_connection', 'success', read], ['transform_records', 'success', turned],
        ['condition_branch', 'success', forked], ['send_webhook', 'success', expect.anything()],
      ])
      expect(asked.map((input) => input.inputs)).toEqual([{}, { key: `${SOURCE} 1` }, { key: `${SOURCE} 2` }])
      const values = (value: unknown) => ({ source: JSON.stringify(value).includes(SOURCE), mirror: named(value) })
      expect({
        org, reads: reads(), rows: recorder.statements.filter((s) => /\bmeta_records\b/.test(s.sql)).length,
        jobs: recorder.statements.some((s) => s.sql.startsWith('insert into "multitable_automation_jobs"')),
        asked: named(asked), sent: { keys: sentKeys(), ...values(sent) }, written: values(recorder.statements.map((s) => s.params)),
      }).toEqual({ org, reads: NONE, rows: 0, jobs: true, asked: false, sent: { keys: [[]], source: false, mirror: false }, written: { source: false, mirror: false } })

      // Stored when it starts, then with its results; the row of each step's job is among the statements above.
      const written = storedRuns()
      expect(written.map((s) => s.sql.slice(0, 6))).toEqual(['insert', 'update'])
      stored = [Object.assign({}, ...written.map(rowOf))]
      expect(stored[0]).toMatchObject({ id: run.id, trigger_event: TICK })
      const results = [read, read, turned, forked, expect.anything()]
      for (const session of [A, B, NOBODY]) expect(await detail(run.id, session)).toEqual({ status: 200, withheld: false, results })
    }
  })

  it('U7 the stored summary of a preview names no event; its steps hold codes and counts, and the run views judge it by its sheet', async () => {
    const entry = (sheetId: string) => ({
      executionId: 'atp_aoi18', ruleId: RULES.scanB.id, sheetId, actorId: USER.id, triggeredAt: PAST, finishedAt: PAST, durationMs: 1, error: null,
      steps: [{ index: 0, type: 'call_connection', output: { ...copyOf(read), counts: { rows: 1, columns: 2, bytes: 9 }, durationMs: 1 } }],
    })
    const seen: Record<string, unknown> = {}
    for (const sheetId of [M2, PLAIN]) {
      await service.logs.recordStepsPreviewSummary(async (sql, params) => ({ rows: recorder.record(sql, params) }), entry(sheetId) as never)
      stored = [rowOf(recorder.statements.at(-1)!)]
      expect(Object.keys(stored[0]).filter((column) => column === 'trigger_event' || column === 'rule_snapshot')).toEqual([])
      seen[sheetId] = { A: await detail('atp_aoi18', A), B: await detail('atp_aoi18', B) }
    }
    const whole = { status: 200, withheld: false, results: [{ ...read, counts: { rows: 1, columns: 2, bytes: 9 } }] }
    expect(seen).toEqual({ [M2]: { A: { status: 200, withheld: true, results: [null] }, B: whole }, [PLAIN]: { A: whole, B: whole } })
  })

  it('U7 the row a person picks for a preview: of the mirror itself only its own organization\'s session gets one; a lookup, rollup, formula or link column gives none to anybody; the switch off, as before', async () => {
    const { readPickedRow } = await import('../../src/integration/automation-picked-row')
    const { createYidaSheetSourceHostDependencies } = await import('../../src/integration/yida-sheet-source-host')
    const pick = (session: Session, sheetId: string, ...fieldIds: string[]) => readPickedRow(
      { user: { id: USER.id, roles: ['admin'], perms: [] }, authenticatedTenantId: session.org } as never,
      { sheetId, recordId: REC, columns: Object.fromEntries(fieldIds.map((id, i) => [`c${i}`, id])) }, createYidaSheetSourceHostDependencies(),
    )
    ROWS[ONLY.rollup] = { [F.title]: 'aoi18 title', [COMPUTED]: `${EMPLOYEE} rollup` }
    try {
      const seen: Record<string, unknown> = {}
      for (const [who, session] of [['A', A], ['B', B], ['none', NOBODY]] as const) {
        seen[who] = {
          mirror: await pick(session, MIRROR, NAME), title: await pick(session, M2, F.title),
          computed: [await pick(session, M2, F.lookup), await pick(session, M2, F.formula), await pick(session, ONLY.rollup, COMPUTED), await pick(session, M2, F.link), await pick(session, M2, F.title, F.formula)],
        }
      }
      const others = { mirror: null, title: { c0: M2_ROW[F.title] }, computed: [null, null, null, null, null] }
      expect(seen).toEqual({ A: others, B: { ...others, mirror: { c0: EMPLOYEE } }, none: others })
      setSwitch(undefined)
      expect(await pick(A, MIRROR, NAME)).toEqual({ c0: EMPLOYEE })
    } finally {
      delete ROWS[ONLY.rollup]
    }
  })

  it('U7 the route of the preview: on the mirror itself only its own organization\'s session reaches the service', async () => {
    vi.stubEnv('INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED', 'false')
    const seen: Record<string, unknown> = {}
    for (const [sheet, sheetId] of [['mirror', MIRROR], ['M2', M2]] as const) {
      for (const [who, session] of [['A', A], ['B', B], ['none', NOBODY]] as const) {
        const reply = await http(session, 'post', `/api/multitable/sheets/${sheetId}/automations/atr_aoi18_none/steps-preview`, {})
        seen[`${sheet}, ${who}`] = [reply.status, reply.body.error?.code]
      }
    }
    const reached = [404, 'STEPS_PREVIEW_DISABLED']
    expect(seen).toEqual({
      'mirror, A': [403, 'FORBIDDEN'], 'mirror, B': reached, 'mirror, none': [403, 'FORBIDDEN'],
      'M2, A': reached, 'M2, B': reached, 'M2, none': [403, 'STEPS_PREVIEW_DENIED'],
    })
  })

  it('U7 a rule with a connection step starts on a clock and has no conditions, so none of its runs has a record; no other step takes a value of a connection step or of a picked row', async () => {
    const { ALL_TRIGGER_TYPES } = await import('../../src/multitable/automation-triggers')
    const { validateCallConnectionConditions, validateCallConnectionPlacement, validateCallConnectionTrigger } = await import('../../src/multitable/automation-call-connection')
    const config = { expression: '0 8 * * *', timezone: 'UTC', intervalMs: 3_600_000, dateFieldId: F.when, fieldId: F.formula }
    expect(ALL_TRIGGER_TYPES.filter((type) => validateCallConnectionTrigger(type, config) === null)).toEqual(['schedule.cron', 'schedule.interval'])
    expect([null, { logic: 'and', conditions: [] }, onFormula, onNoRecord].map((conditions) => validateCallConnectionConditions(conditions) === null)).toEqual([true, true, false, false])
    const placed = (text: string) => {
      const actions = [call('list'), { type: 'send_webhook', config: { url: HOOK, note: text } }]
      return validateCallConnectionPlacement({ actionType: actions[0].type, actionConfig: actions[0].config, actions } as never) === null
    }
    expect([placed('aoi18'), placed('{{steps.list.output.first.code}}'), placed('{{row.item}}')]).toEqual([true, false, false])
  })
})

// ── U6: the census ─────────────────────────────────────────────────────────────────────────────────────────────────

const EVENT_NAMES = ['multitable.record.created', 'multitable.record.updated', 'multitable.record.deleted', 'multitable.form.submitted']

/** Every source file under src (TypeScript) and under plugins (JavaScript and TypeScript), path from its root. */
function sourceFiles(): Array<{ rel: string; text: string }> {
  const out: Array<{ rel: string; text: string }> = []
  const walk = (root: string, prefix: string, dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '__tests__', 'dist'].includes(entry.name) || entry.name.startsWith('.')) continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(root, prefix, path)
      else if (/\.(ts|js|cjs|mjs)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push({ rel: prefix + relative(root, path).split('\\').join('/'), text: readFileSync(path, 'utf8') })
    }
  }
  walk(SRC, '', SRC)
  const plugins = join(SRC, '..', '..', '..', 'plugins')
  walk(plugins, 'plugins/', plugins)
  return out
}

/** The name of the function, method or route a node is in. */
function enclosing(node: ts.Node, source: ts.SourceFile): string {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return n.name.getText(source)
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression) && n.expression.expression.text === 'router'
      && n.arguments[0] && ts.isStringLiteral(n.arguments[0])) return `${n.expression.name.text} ${n.arguments[0].text}`
  }
  return '(top)'
}

/** The keys of an object literal; a conditional spread of a literal counts its keys with a question mark. */
function keysOf(literal: ts.ObjectLiteralExpression, source: ts.SourceFile): string[] {
  const keys: string[] = []
  for (const property of literal.properties) {
    if (ts.isSpreadAssignment(property)) {
      const literals: ts.ObjectLiteralExpression[] = []
      const visit = (node: ts.Node) => { if (ts.isObjectLiteralExpression(node)) literals.push(node); else ts.forEachChild(node, visit) }
      visit(property.expression)
      keys.push(...(literals.length > 0 ? literals.flatMap((l) => keysOf(l, source).map((key) => key + '?')) : [`...${property.expression.getText(source)}`]))
    } else if (property.name) keys.push(property.name.getText(source).replace(/^['"]|['"]$/g, ''))
  }
  return keys
}

describe('AOI-18 census of the events a rule runs on and of the contexts a run is built from', () => {
  const files = sourceFiles()
  const parse = (file: { rel: string; text: string }) => ts.createSourceFile(file.rel, file.text, ts.ScriptTarget.Latest, true)
  const numbered = () => {
    const seen = new Map<string, number>()
    return (key: string) => {
      const n = (seen.get(key) ?? 0) + 1
      seen.set(key, n)
      return n === 1 ? key : `${key}#${n}`
    }
  }

  it('U6 every record and form event is built in one of these places, and `data` and `changes` are the only keys that hold a record\'s values', () => {
    // `withAutomationEventId({ … })` adds `_eventId` to the literal it is handed; the outbox enqueues the literal as it is.
    const EVENTS: Record<string, string> = {
      'multitable/approval-fwb-decision-values.ts::executeWriteDecisionValues': 'recordId, sheetId, nodeKey, entryEpoch',
      'multitable/approval-fwb-record-link.ts::executeUpdateBoundRecord': 'recordId, sheetId',
      'multitable/approval-fwb-write-action.ts::executeWriteApprovalFormValues': 'recordId, sheetId',
      'multitable/automation-executor.ts::executeUpdateRecord': 'sheetId, recordId, changes, actorId, _automationDepth',
      'multitable/automation-executor.ts::executeDeleteRecord': 'sheetId, recordId, actorId, _automationDepth',
      'multitable/automation-executor.ts::executeCreateRecord': 'sheetId, recordId, data, actorId, _automationDepth',
      'multitable/automation-service.ts::applyResultWritebackPatch': 'sheetId, recordId, changes, actorId, _automationDepth',
      'multitable/record-service.ts::createRecord': 'sheetId, recordId, data, actorId',
      'multitable/record-service.ts::deleteRecord': 'sheetId, recordId, actorId',
      'multitable/record-service.ts::restoreRecord': 'sheetId, recordId, actorId',
      'multitable/record-service.ts::patchRecord': 'sheetId, recordId, data, actorId',
      'multitable/record-write-service.ts::patchRecords': 'sheetId, recordId, changes, actorId',
      'multitable/recovery-mutation-events.ts::enqueueRecoveryMutationEvent': 'sheetId, recordId, changes?, actorId',
      'routes/univer-meta.ts::post /views/:viewId/submit': 'sheetId, recordId, actorId, mode',
    }
    const found: Record<string, string> = {}
    const number = numbered()
    for (const file of files.filter((f) => f.text.includes('withAutomationEventId(') || (f.text.includes('eventType:') && EVENT_NAMES.some((name) => f.text.includes(name))))) {
      const source = parse(file)
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'withAutomationEventId') {
          const argument = node.arguments[0]
          found[number(`${file.rel}::${enclosing(node, source)}`)] = argument && ts.isObjectLiteralExpression(argument) ? keysOf(argument, source).join(', ') : `not a literal: ${argument?.getText(source)}`
        }
        if (ts.isObjectLiteralExpression(node)) {
          const property = (name: string) => node.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText(source) === name)?.initializer
          const type = property('eventType')
          const payload = property('payload')
          if (type && payload && ts.isStringLiteral(type) && EVENT_NAMES.includes(type.text)) {
            found[number(`${file.rel}::${enclosing(node, source)}`)] = ts.isObjectLiteralExpression(payload) ? keysOf(payload, source).join(', ') : `not a literal: ${payload.getText(source)}`
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    expect(found).toEqual(EVENTS)
    // `data` and `changes` hold values and are filtered (U1); the others name a record, a sheet, a user, a depth, a form's
    // mode or an approval's node.
    const keys = new Set(Object.values(found).flatMap((list) => list.split(', ').map((key) => key.replace('?', ''))))
    expect([...keys].filter((key) => key !== 'data' && key !== 'changes').sort()).toEqual(['_automationDepth', 'actorId', 'entryEpoch', 'mode', 'nodeKey', 'recordId', 'sheetId'])
  })

  it('U6 every line that names one of the four events: the places above send it, the rest route it or listen to it; no plugin names one', () => {
    const MENTIONS: Record<string, string> = {
      'multitable/approval-fwb-decision-values.ts': '1 sends',
      'multitable/approval-fwb-record-link.ts': '1 sends',
      'multitable/approval-fwb-write-action.ts': '1 sends',
      'multitable/automation-executor.ts': '6 sends',
      'multitable/automation-routing-manifest.ts': '20 routes',
      'multitable/automation-service.ts': '6 listens (init) and sends (the approval result)',
      'multitable/automation-triggers.ts': '4 trigger types',
      'multitable/record-service.ts': '8 sends',
      'multitable/record-write-service.ts': '2 sends',
      'multitable/recovery-mutation-events.ts': '4 sends',
      'multitable/webhook-event-bridge.ts': '3 listens: record webhooks, judged by their owner at delivery',
      'routes/univer-meta.ts': '5 sends',
    }
    const found: Record<string, number> = {}
    for (const file of files.filter((f) => EVENT_NAMES.some((name) => f.text.includes(name)))) {
      const source = parse(file)
      let mentions = 0
      const visit = (node: ts.Node) => {
        if (ts.isStringLiteralLike(node) && EVENT_NAMES.includes(node.text)) mentions += 1
        ts.forEachChild(node, visit)
      }
      visit(source)
      if (mentions > 0) found[file.rel] = mentions
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(MENTIONS).map(([file, text]) => [file, Number(text.split(' ')[0])])))
  })

  it('U6 every rule run starts from one of these events; those built here either carry a record\'s row under `data` or no record at all', () => {
    // `webhook.body` is what an outside caller posted; `run`, `approval`, `transition`, `task` and `requester` are ids,
    // states and times of an integration run or an approval. None of them is read from a record.
    const RUNS: Record<string, string> = {
      'multitable/automation-service.ts::constructor': '_triggeredBy | no record', // a schedule without a date field
      'multitable/automation-service.ts::evaluateDateReminders': 'recordId, data, sheetId, occurrenceTs, _triggeredBy | the due record',
      'multitable/automation-service.ts::dispatchIntegrationRunFinished': 'sheetId, recordId, data, actorId, _automationDepth, eventId, eventType, occurredAt, run | no record',
      'multitable/automation-service.ts::handleInboundWebhook': 'sheetId, recordId, data, actorId, _triggeredBy, webhook | no record',
      'multitable/automation-service.ts::handleEvent': 'payload', // an event of the lists above
      'multitable/automation-service.ts::handleEvent#2': 'payload',
      'multitable/automation-service.ts::retryExecution': 'original.triggerEvent', // the event as stored
      'multitable/automation-service.ts::handleApprovalCompletionTrigger': 'sheetId, recordId, data, actorId, _automationDepth, eventId, eventType, occurredAt, approval, transition, requester | no record',
      'multitable/automation-service.ts::handleApprovalTaskCreatedTrigger': 'sheetId, recordId, data, actorId, _automationDepth, eventId, eventType, occurredAt, approval, task, requester | no record',
      'multitable/automation-service.ts::testRun': 'sheetId, recordId, data, actorId, _triggeredBy | the sample of a test run',
    }
    const RECORDS: Record<string, string> = { "''": 'no record', 'rec.id': 'the due record', "options.sampleRecord?.recordId ?? 'test_record'": 'the sample of a test run' }
    const found: Record<string, string> = {}
    const number = numbered()
    for (const file of files.filter((f) => f.text.includes('.executeRule('))) {
      const source = parse(file)
      const literalOf = (name: string, from: ts.Node): ts.ObjectLiteralExpression | null => {
        for (let n: ts.Node | undefined = from; n; n = n.parent) {
          if (!ts.isBlock(n) && !ts.isSourceFile(n)) continue
          for (const statement of n.statements) {
            if (!ts.isVariableStatement(statement)) continue
            for (const declaration of statement.declarationList.declarations) {
              if (ts.isIdentifier(declaration.name) && declaration.name.text === name && declaration.initializer && ts.isObjectLiteralExpression(declaration.initializer)) return declaration.initializer
            }
          }
        }
        return null
      }
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'executeRule') {
          const event = node.arguments[1]
          const literal = event && ts.isObjectLiteralExpression(event) ? event : event && ts.isIdentifier(event) ? literalOf(event.text, node) : null
          const record = literal?.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText(source) === 'recordId')?.initializer.getText(source) ?? "''"
          const where = enclosing(node, source)
          found[number(`${file.rel}::${where === '(top)' ? 'constructor' : where}`)] = literal ? `${keysOf(literal, source).join(', ')} | ${RECORDS[record] ?? record}` : String(event?.getText(source))
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    expect(found).toEqual(RUNS)
  })

  it('U6 every context a run is built from carries no record, or takes the record\'s values through the filters', () => {
    const CONTEXTS: Record<string, 'filtered' | 'no record'> = {
      'multitable/automation-executor.ts::execute': 'filtered', // the event executeRule filtered
      'multitable/automation-service.ts::resumeExecution': 'filtered',
      'multitable/automation-service.ts::resumeApprovalBridgeContinuation': 'filtered',
      'routes/multitable-button.ts::post /sheets/:sheetId/records/:recordId/fields/:fieldId/button/run': 'no record',
      'routes/multitable-button.ts::post /sheets/:sheetId/records/:recordId/fields/:fieldId/button/run#2': 'no record',
    }
    /** What a filtered builder's function names. */
    const FILTERS: Record<string, RegExp[]> = {
      'multitable/automation-executor.ts::execute': [/scoped\?*\.?.*contextEvent/],
      'multitable/automation-service.ts::resumeExecution': [/resolveRuleMirrorScope\(/, /ruleNamesWithheldField\(/, /scopeRecordData\(/, /scopeRuleEvent\(/],
      'multitable/automation-service.ts::resumeApprovalBridgeContinuation': [/resolveRuleMirrorScope\(/, /ruleNamesWithheldField\(/, /scopeRecordData\(/, /scopeRuleEvent\(/],
    }
    const found: Record<string, string> = {}
    const missing: string[] = []
    const number = numbered()
    for (const file of files.filter((f) => /\brecordData\b/.test(f.text) && /\bexecutionId\b/.test(f.text))) {
      const source = parse(file)
      const visit = (node: ts.Node) => {
        if (ts.isObjectLiteralExpression(node)) {
          const names = node.properties.map((p) => p.name?.getText(source))
          if (names.includes('recordData') && names.includes('executionId')) {
            const key = number(`${file.rel}::${enclosing(node, source)}`)
            const data = node.properties.find((p) => p.name?.getText(source) === 'recordData')!
            const empty = ts.isPropertyAssignment(data) && ts.isObjectLiteralExpression(data.initializer) && data.initializer.properties.length === 0
            found[key] = empty ? 'no record' : 'filtered'
            if (!empty) {
              let owner: ts.Node = node
              while (owner.parent && !ts.isMethodDeclaration(owner) && !ts.isFunctionDeclaration(owner)) owner = owner.parent
              const body = owner.getText(source)
              for (const filter of FILTERS[key] ?? [/^$/]) if (!filter.test(body)) missing.push(`${key}: ${filter}`)
            }
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    expect({ found, missing }).toEqual({ found: CONTEXTS, missing: [] })
  })

  it('U6 the field types that send a rule\'s sheet to the source walk are the types a caller\'s view sends there', () => {
    const typesOf = (rel: string, name: string) => new RegExp(`const ${name}: ReadonlySet<string> = new Set\\(\\[([^\\]]*)\\]\\)`)
      .exec(files.find((file) => file.rel === rel)?.text ?? '')?.[1].split(',').map((type) => type.trim()).sort()
    const view = typesOf('routes/univer-meta.ts', 'ATTENDANCE_MIRROR_RECREATE_CHECKED_TYPES')
    expect(view).toEqual(["'formula'", "'lookup'", "'rollup'"])
    expect(typesOf('multitable/automation-mirror-values.ts', 'COMPUTED_FIELD_TYPES')).toEqual(view)
  })

  it('U6 every place that runs a connection or a transform step: the executor hands it the rule\'s own config and ids, no record; only the preview by hand hands it a row, the one its reader may read', () => {
    const NAMES = ['withCallConnectionOutputs', 'runCallConnectionStep', 'recheckCallConnectionStep', 'runTransformRecordsStep', 'runStepsPreview', 'readPickedRow']
    const PLACES: Record<string, string> = {
      // A run: the actions of the rule, and no fourth argument, so there is no row for `{{row.*}}` or `withRow` to read.
      'multitable/automation-executor.ts::execute::withCallConnectionOutputs': "executionId | dispatchMode === 'simulate' ? [] : rule.actions | () =>",
      'multitable/automation-executor.ts::executeCallConnection::runCallConnectionStep': '{ config, executionId: context.executionId, sheetId: context.sheetId, ruleCreatedBy: context.ruleCreatedBy, stepPath: identity?.structuralPath, }',
      'multitable/automation-executor.ts::executeSingleAction::runTransformRecordsStep': '{ config: action.config, executionId: context.executionId, stepPath: identity?.structuralPath, }',
      // The preview by hand: `row` is what readPickedRow gives the person who asks; it goes back to that person only.
      'multitable/automation-service.ts::previewSteps::runStepsPreview': 'scope',
      'integration/automation-steps-preview.ts::runStepsPreview::withCallConnectionOutputs': 'executionId | all | runSteps | row',
      'integration/automation-steps-preview.ts::runStepsPreview::runCallConnectionStep': 'input',
      'integration/automation-steps-preview.ts::runStepsPreview::recheckCallConnectionStep': 'input',
      'integration/automation-steps-preview.ts::runStepsPreview::runTransformRecordsStep': '{ config, executionId, stepPath, deliver: runDeps.deliver }',
      'routes/automation.ts::answerWithStepsPreview::readPickedRow': 'req',
      // The present values a write-back to the picked row would replace: read as the row itself is.
      'routes/automation.ts::createAutomationRoutes::readPickedRow': 'req',
    }
    const found: Record<string, string> = {}
    const number = numbered()
    for (const file of files.filter((f) => NAMES.some((name) => f.text.includes(`${name}(`)))) {
      const source = parse(file)
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && NAMES.includes(node.expression.text)) {
          const name = node.expression.text
          const args = name === 'withCallConnectionOutputs' ? node.arguments : node.arguments.slice(0, 1)
          found[number(`${file.rel}::${enclosing(node, source)}::${name}`)] = args.map((a) => (ts.isArrowFunction(a) ? '() =>' : a.getText(source).replace(/\s+/g, ' '))).join(' | ')
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    expect(found).toEqual(PLACES)
  })

  it('U6 every place that judges the conditions of a rule or a branch: a run on the record values of its filtered context, a preview by hand on an empty record', () => {
    const PLACES: Record<string, string> = {
      'multitable/automation-executor.ts::execute::evaluateConditions': 'context.recordData',
      'multitable/automation-executor.ts::executeConditionBranch::matchBranch': 'context.recordData',
      'integration/automation-steps-preview.ts::runStepsPreview::matchBranch': '{}',
      // The evaluators themselves: what they are handed, with the values of earlier read steps laid over it.
      'multitable/automation-step-condition-values.ts::matchBranch::evaluateConditions': 'recordData',
      'multitable/automation-conditions.ts::evaluateConditionNode::evaluateConditions': 'recordData',
      'multitable/automation-conditions.ts::evaluateConditionNode::evaluateCondition': 'recordData',
    }
    const NAMES = ['evaluateConditions', 'evaluateCondition', 'matchBranch']
    const found: Record<string, string> = {}
    const number = numbered()
    for (const file of files.filter((f) => NAMES.some((name) => f.text.includes(`${name}(`)))) {
      const source = parse(file)
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && NAMES.includes(node.expression.text)) {
          found[number(`${file.rel}::${enclosing(node, source)}::${node.expression.text}`)] = node.arguments[1]?.getText(source) ?? ''
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    expect(found).toEqual(PLACES)
  })

  it('U6 every place that writes a stored run, and whether it writes an event with it', () => {
    const WRITERS: Record<string, 'event' | 'no event'> = {
      'multitable/automation-log-service.ts::record': 'event',
      'multitable/automation-log-service.ts::recordWithQuery': 'event',
      'multitable/automation-log-service.ts::updateRecordedExecution': 'event',
      // The two previews: codes, ids and counts, no event; the run views judge them by their sheet (U7).
      'multitable/automation-log-service.ts::recordStepsPreviewSummary': 'no event',
      'multitable/automation-log-service.ts::recordSyntheticPreviewSummary': 'no event',
      'multitable/automation-retry-eligibility.ts::claimFirstAutomationRetryAttempt': 'no event', // the first-retry marker of a stored run
    }
    const found: Record<string, string> = {}
    for (const file of files.filter((f) => f.text.includes('multitable_automation_executions') && !f.rel.startsWith('db/'))) {
      const source = parse(file)
      const visit = (node: ts.Node) => {
        const text = ts.isStringLiteralLike(node) ? node.text : ts.isTemplateExpression(node) ? node.getText(source) : ''
        const builder = ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^(insertInto|updateTable)$/.test(node.expression.name.text)
          && /^['"`]multitable_automation_executions\b/.test(node.arguments[0]?.getText(source) ?? '')
        if (builder || /\b(INSERT INTO|UPDATE)\s+multitable_automation_executions\b/i.test(text)) {
          let owner: ts.Node = node
          while (owner.parent && !ts.isMethodDeclaration(owner) && !ts.isFunctionDeclaration(owner)) owner = owner.parent
          found[`${file.rel}::${enclosing(node, source)}`] = /\btriggerEvent/.test(owner.getText(source)) ? 'event' : 'no event'
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    expect(found).toEqual(WRITERS)
  })

  it('U6 every read of a stored row\'s values in the automation files is listed: three are filtered, four are read as the person who asks may read them, the others keep the row in the record\'s own history', () => {
    /** The lines that name the values of a row a write gave back or a deletion locked; for the filtered reads see the contexts above. */
    const READS: Record<string, string[]> = {
      'multitable/automation-service.ts::evaluateDateReminders': [], // the due record of a reminder, filtered in executeRule
      'multitable/automation-service.ts::resumeExecution': [],
      'multitable/automation-service.ts::resumeApprovalBridgeContinuation': [],
      // Answered to the person who asks, by the capabilities of that session: the sample of a test run, without the fields
      // withheld from it; the picked row of a preview (loadRecord) and the rows of the sheet source, plain field types only.
      'routes/automation-test-run-sample.ts::loadReadableAutomationSampleRecord': [],
      'integration/yida-sheet-source-host.ts::loadRecord': [],
      'integration/yida-sheet-source-host.ts::loadSelectedRecords': [],
      'integration/yida-sheet-source-host.ts::loadRecords': [],
      'multitable/automation-executor.ts::executeUpdateRecord': ['snapshot: normalizeJson(updatedRow.data),'],
      'multitable/automation-executor.ts::executeWriteApprovalFormValuesUpdateAction': ['snapshot: normalizeJson(updatedRow.data),'],
      'multitable/automation-service.ts::applyResultWritebackPatch': ['snapshot: normalizeJson(updatedRow.data),'],
      // The check of a stock-preparation row, the revision, the recycle bin.
      'multitable/automation-executor.ts::executeDeleteRecord': ['normalizeJson(lockRow.data),', 'snapshot: normalizeJson(lockRow.data),', 'snapshot: normalizeJson(lockRow.data),'],
    }
    /** SQL that gives back the values of a stored row: `data` or `*` in what it selects or returns. */
    const givesValues = (text: string) => [/\bSELECT\b([\s\S]*?)\b(?:FROM|JOIN)\s+meta_records\b/.exec(text), /\bmeta_records\b[\s\S]*\bRETURNING\b([\s\S]*)$/.exec(text)]
      .some((match) => match !== null && /\bdata\b|(^|[\s,.])\*/.test(match[1]))
    const found: Record<string, string[]> = {}
    for (const file of files.filter((f) => /^(multitable|integration|routes)\/(automation|yida-sheet)/.test(f.rel))) {
      const source = parse(file)
      const visit = (node: ts.Node) => {
        const text = ts.isStringLiteralLike(node) ? node.text : ts.isTemplateExpression(node) ? node.getText(source) : null
        const builder = ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^(selectFrom|innerJoin|leftJoin)$/.test(node.expression.name.text)
          && /^['"`]meta_records\b/.test(node.arguments[0]?.getText(source) ?? '')
        if (builder || (text !== null && givesValues(text))) {
          let owner: ts.Node = node
          while (owner.parent && !ts.isMethodDeclaration(owner) && !ts.isFunctionDeclaration(owner)) owner = owner.parent
          found[`${file.rel}::${enclosing(node, source)}`] = (owner.getText(source).match(/^.*\b(?:updatedRow|lockRow)\??\.data\b.*$/gm) ?? []).map((line) => line.trim())
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    expect(found).toEqual(READS)
  })
})
