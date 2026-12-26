/**
 * iPaaS S3-b1 — server ⟷ web parity for the call_connection save checks the editor can make.
 *
 * The rule editor (apps/web/src/multitable/callConnectionAuthoring.ts) mirrors the pure validators in
 * src/multitable/automation-call-connection.ts so a refusal is an inline save-block instead of an opaque
 * 400. BOTH sides are imported live. Every case must produce the byte-identical answer. A change on
 * either side that is not made on the other turns this red.
 *
 * The editor cannot stamp a read (describeRead, binding, rule sheet). Those sentences are not mirrored.
 * Key-use is compared to the live stamp. Plan sentences are compared to deriveCallConnectionPlan's code,
 * prefixed the way gateCallConnectionSave writes them. The switch sentences are pinned by reading
 * automation-call-connection-save.ts, where they are not exported.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  CALL_CONNECTION_ACTION_TYPE as SERVER_ACTION_TYPE,
  CALL_CONNECTION_MAX_STEPS as SERVER_MAX_STEPS,
  CALL_CONNECTION_MIN_INTERVAL_MINUTES as SERVER_MIN_INTERVAL,
  deriveCallConnectionPlan,
  parseCallConnectionRequest as parseServer,
  stampCallConnectionConfig,
  validateCallConnectionConditions as conditionsServer,
  validateCallConnectionPlacement as placementServer,
  validateCallConnectionTrigger as triggerServer,
} from '../../src/multitable/automation-call-connection'
import { parseCronExpression } from '../../src/multitable/automation-scheduler'
import { stepConditionField as stepConditionServer } from '../../src/multitable/automation-step-condition-values'
import { isRunValueStoreError } from '../../src/multitable/automation-run-values'
import type { ConnectionCallDescription } from '../../src/core/connection-call-port'
// LIVE import of the web module across the package boundary (apps/web is not a dependency).
// eslint-disable-next-line import/no-relative-packages
import {
  BRANCH_STEPS_DISABLED_MESSAGE,
  CALL_CONNECTION_ACTION_TYPE as WEB_ACTION_TYPE,
  CALL_CONNECTION_DISABLED_MESSAGE,
  CALL_CONNECTION_MAX_STEPS as WEB_MAX_STEPS,
  CALL_CONNECTION_MIN_INTERVAL_MINUTES as WEB_MIN_INTERVAL,
  CALL_CONNECTION_STEP_OUTPUTS_DISABLED_MESSAGE,
  callConnectionKeyUseMessage,
  callConnectionPlanMessage,
  checkCallConnectionDraftReferences,
  parseCallConnectionRequest as parseWeb,
  smallestCallConnectionCronGapMinutes,
  validateCallConnectionConditions as conditionsWeb,
  stepConditionField as stepConditionWeb,
  validateCallConnectionPlacement as placementWeb,
  validateCallConnectionTrigger as triggerWeb,
} from '../../../../apps/web/src/multitable/callConnectionAuthoring'

const DAY_MINUTES = 1440
const PLAN_SENTENCES: Readonly<Record<string, string>> = {
  RUN_VALUE_STEP_KEY_INVALID: 'only a call_connection or transform_records step can carry a stepKey',
  RUN_VALUE_STEP_KEY_DUPLICATE: 'two steps of the rule use the same stepKey',
  RUN_VALUE_REF_UNKNOWN: 'a steps.* value names a step or a column that does not exist',
  RUN_VALUE_REF_SELF: 'a step cannot use its own output',
  RUN_VALUE_FORWARD_REF: 'a step can only use the output of an earlier step',
  RUN_VALUE_PLAN_TOO_LARGE: 'a rule can have at most 8 named steps',
}

function serverGap(expression: string): number | null {
  const parsed = parseCronExpression(expression)
  if (!parsed) return null
  const fires = [...parsed.hour].flatMap((hour) => [...parsed.minute].map((minute) => hour * 60 + minute)).sort((a, b) => a - b)
  if (fires.length === 0) return null
  return Math.min(...fires.map((fire, index) => (index + 1 < fires.length ? fires[index + 1] : fires[0] + DAY_MINUTES) - fire))
}

function serverPlanMessage(steps: ReadonlyArray<{ type: string; config: unknown }>): string | null {
  try {
    deriveCallConnectionPlan(steps)
    return null
  } catch (error) {
    if (!isRunValueStoreError(error)) throw error
    return `call_connection: ${PLAN_SENTENCES[error.code] ?? error.code}`
  }
}

type Shape = {
  actionType: string
  actionConfig: Record<string, unknown> | null
  actions: Array<{ type: string; config?: unknown }> | null
}

const call = (config: Record<string, unknown> = {}) => ({ type: 'call_connection', config })

function shape(actions: Array<{ type: string; config?: unknown }>, actionType = actions[0]?.type ?? 'call_connection'): Shape {
  return { actionType, actionConfig: (actions[0]?.config as Record<string, unknown>) ?? {}, actions }
}

const stored = (extra: Record<string, unknown> = {}) => ({
  stepKey: 'orders',
  operation: { kind: 'read_source_config', configId: 'cfg_orders', workspaceId: 'ws_1', contentKey: 'ck_orders' },
  inputs: { key: 'SO-1', pageIndex: 2 },
  rowSource: 'raw_containers',
  connection: { systemId: 'sys_sql' },
  output: { columns: ['orderNo', 'qty'] },
  binding: { principalId: 'principal_1', tenantId: 'tenant_1' },
  ...extra,
})

const clientRequest = {
  stepKey: 'orders',
  operation: { kind: 'read_source_config', configId: 'cfg_orders', workspaceId: 'ws_1' },
  inputs: { key: 'SO-1', pageIndex: 2 },
}

function described(needsKey: boolean): Extract<ConnectionCallDescription, { ok: true }> {
  return {
    ok: true,
    systemId: 'sys_sql',
    requiredKind: 'data-source:sql-readonly',
    workspaceId: 'ws_1',
    contentKey: 'ck_orders',
    mode: needsKey ? 'single_record' : 'list_page',
    rowSource: 'raw_containers',
    requiredNamedInputs: needsKey ? ['key'] : [],
    columns: ['orderNo'],
  }
}

const PARSE_CASES: Array<[string, unknown, boolean]> = [
  ['stored config keeps the client half and drops the server half', stored(), true],
  ['null', null, false],
  ['array', [], false],
  ['unknown client key', stored({ ccConfigId: 'x' }), false],
  ['stepKey 32 letters', stored({ stepKey: `a${'b'.repeat(31)}` }), true],
  ['stepKey 33 letters', stored({ stepKey: `a${'b'.repeat(32)}` }), false],
  ['stepKey starts with a digit', stored({ stepKey: '1bad' }), false],
  ['constructor is a grammatical stepKey', stored({ stepKey: 'constructor' }), true],
  ['operation missing', { inputs: {} }, false],
  ['write kind', stored({ operation: { kind: 'write_target_config', configId: 'cfg_orders', workspaceId: null } }), false],
  ['kind not a read', stored({ operation: { kind: 'other', configId: 'cfg_orders', workspaceId: null } }), false],
  ['configId missing', stored({ operation: { kind: 'read_source_config', workspaceId: null } }), false],
  ['workspace empty', stored({ operation: { kind: 'read_source_config', configId: 'cfg_orders', workspaceId: '' } }), false],
  ['workspace null', stored({ operation: { kind: 'read_source_config', configId: 'cfg_orders', workspaceId: null } }), true],
  ['workspace omitted becomes null', { operation: { kind: 'read_source_config', configId: 'cfg_orders' }, inputs: {} }, true],
  ['inputs not an object', stored({ inputs: [] }), false],
  ['unknown input', stored({ inputs: { key: 'SO-1', extra: 1 } }), false],
  ['key not text', stored({ inputs: { key: 12 } }), false],
  ['key is not one whole reference', stored({ inputs: { key: 'SO {{steps.orders.output.count}}' } }), false],
  ['key 128 characters', stored({ inputs: { key: 'k'.repeat(128) } }), true],
  ['key 129 characters', stored({ inputs: { key: 'k'.repeat(129) } }), false],
  ['key with a control character', stored({ inputs: { key: 'a\nb' } }), false],
  ['exact column reference', stored({ inputs: { key: '{{steps.orders.output.first.orderNo}}' } }), true],
  ['exact count reference', stored({ inputs: { key: '{{steps.orders.output.count}}' } }), true],
  ['a picked row', stored({ rowInput: { columns: { item: 'fld_1' } }, inputs: { key: '{{row.item}}' } }), true],
  ['a picked row that is written back to', stored({ rowInput: { columns: { item: 'fld_1' }, writeBack: { fld_2: 'code' } } }), true],
  ['a failure that lets the later reads run', stored({ onError: 'continue' }), true],
  ['a failure that stops, spelled out', stored({ onError: 'stop' }), true],
  ['an unknown failure rule', stored({ onError: 'ignore' }), false],
  ['a write-back to nothing', stored({ rowInput: { columns: { item: 'fld_1' }, writeBack: {} } }), false],
  ['a write-back of no column name', stored({ rowInput: { columns: { item: 'fld_1' }, writeBack: { fld_2: 'a b' } } }), false],
  ['a write-back as a list', stored({ rowInput: { columns: { item: 'fld_1' }, writeBack: ['fld_2'] } }), false],
  ['17 fields to write', stored({ rowInput: { columns: { item: 'fld_1' }, writeBack: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`f${i}`, 'code'])) } }), false],
  ['a picked row with more than columns', stored({ rowInput: { columns: { item: 'fld_1' }, recordId: 'rec_1' } }), false],
  ['a picked row without a column', stored({ rowInput: { columns: {} } }), false],
  ['17 picked columns', stored({ rowInput: { columns: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`c${i}`, 'f'])) } }), false],
  ['a picked column with a dot', stored({ rowInput: { columns: { 'a.b': 'f' } } }), false],
  ['a picked column with a reserved name', stored({ rowInput: { columns: { constructor: 'f' } } }), false],
  ['a row value inside other text', stored({ inputs: { key: 'x {{row.item}}' } }), false],
  ['pageIndex 0', stored({ inputs: { pageIndex: 0 } }), false],
  ['pageIndex 1', stored({ inputs: { pageIndex: 1 } }), true],
  ['pageIndex 10', stored({ inputs: { pageIndex: 10 } }), true],
  ['pageIndex 11', stored({ inputs: { pageIndex: 11 } }), false],
  ['pageIndex 1.5', stored({ inputs: { pageIndex: 1.5 } }), false],
]

type Action = { type: string; config: unknown }
const branch = (actions: Action[], fallback: Action[] = [], key = 'yes') => ({
  type: 'condition_branch',
  config: { branches: [{ key, actions }], defaultBranch: { key: 'other', actions: fallback } },
})
const read = (stepKey: string, fromStep?: string) => call(stored({
  stepKey,
  inputs: fromStep ? { key: `{{steps.${fromStep}.output.first.qty}}` } : {},
}))
const convert = (stepKey: string, fromStep: string) => ({
  type: 'transform_records',
  config: { stepKey, source: { fromStep }, output: { columns: ['qty'] } },
})
const picked = call({ rowInput: { columns: { item: 'fld_1' }, writeBack: { fld_2: 'qty' } } })

const PLACEMENT_CASES: Array<[string, Shape, boolean]> = [
  ['one top-level step', shape([call()]), true],
  ['eight steps', shape(Array.from({ length: 8 }, () => call())), true],
  ['nine steps', shape(Array.from({ length: 9 }, () => call())), false],
  ['read in a branch with no key', shape([{
    type: 'condition_branch',
    config: { branches: [{ actions: [{ type: 'call_connection', config: {} }] }] },
  }], 'condition_branch'), false],
  ['pair does not match the first action', shape([call()], 'send_notification'), false],
  ['beside start_approval', shape([call(), { type: 'start_approval', config: {} }]), false],
  ['beside wait_for_callback', shape([call(), { type: 'wait_for_callback', config: {} }]), false],
  ['another action carries a steps template', shape([call(), { type: 'notify', config: { message: '{{steps.orders.output.count}}' } }]), false],
  ['a transform in a branch with no key', shape([call(), { type: 'condition_branch', config: { branches: [{ actions: [{ type: 'transform_records', config: {} }] }] } }]), false],
  ['a branch can hold the only read', shape([branch([call()])]), true],
  ['default branch uses a top-level output', shape([read('a'), branch([], [read('b', 'a')])]), true],
  ['a branch uses a row column', shape([picked, branch([call({ inputs: { key: '{{row.item}}' } })]), call()]), true],
  ['a branch cannot declare the row', shape([branch([], [picked])]), false],
  ['ambiguous write-back', shape([picked, branch([call()])]), false],
  ['write-back has a fixed final step', shape([branch([call()]), picked]), true],
  ['a safe branch key', shape([branch([call()], [], 'A_-1')]), true],
  ['a branch key with a slash', shape([branch([call()], [], 'bad/key')]), false],
  ['a path longer than 128 characters', shape([branch([call()], [], 'x'.repeat(118))]), false],
  ['same key as the default branch', shape([branch([call()], [call()], 'other')]), false],
  ['eight reads across branches', shape([call(), branch(Array(4).fill(call()), Array(3).fill(call()))]), true],
  ['nine reads across branches', shape([call(), branch(Array(4).fill(call()), Array(4).fill(call()))]), false],
  ['a parallel branch', shape([{ ...branch([call()]), type: 'parallel_branch' }]), false],
  ['a nested condition branch', shape([branch([branch([call()])])]), false],
  ['a branch read beside a wait', shape([branch([call()], [{ type: 'wait_for_callback', config: {} }])]), false],
  ['a branch action uses step data', shape([branch([read('orders'), { type: 'notify', config: { text: '{{steps.orders.output.count}}' } }])]), false],
  ['a transform first', shape([{ type: 'transform_records', config: {} }, call()]), false],
  ['a transform after a read', shape([call(), { type: 'transform_records', config: { source: { fromStep: 'orders' } } }]), true],
  ['another action carries a row template', shape([call(), { type: 'notify', config: { message: '{{ row.item }}' } }]), false],
  ['another action carries a bare steps path', shape([call(), { type: 'notify', config: { message: 'steps.orders.output.count' } }]), false],
  ['a bare steps path between blanks', shape([call(), { type: 'notify', config: { message: ' steps.orders.output.first.orderNo\n' } }]), false],
  ['any steps template', shape([call(), { type: 'notify', config: { message: 'Hi {{ steps.v2.pdf }}' } }]), false],
  ['a text that only begins like a steps path', shape([call(), { type: 'notify', config: { message: 'steps.v2.pdf is ready' } }]), true],
  ['a steps path that is not complete', shape([call(), { type: 'notify', config: { message: 'steps.orders.output' } }]), true],
  ['a bare steps path with more text', shape([call(), { type: 'notify', config: { message: 'steps.orders.output.count rows' } }]), true],
]

const TRIGGER_CASES: Array<[string, string, Record<string, unknown> | null | undefined, boolean]> = [
  ['interval exactly 15 minutes', 'schedule.interval', { intervalMs: 15 * 60_000 }, true],
  ['interval one millisecond under', 'schedule.interval', { intervalMs: 15 * 60_000 - 1 }, false],
  ['interval missing', 'schedule.interval', {}, false],
  ['interval is a string', 'schedule.interval', { intervalMs: '900000' }, false],
  ['minutes only, no intervalMs', 'schedule.interval', { intervalMinutes: 15 }, false],
  ['every 15 minutes', 'schedule.cron', { cron: '*/15 * * * *', timezone: 'Asia/Shanghai' }, true],
  ['every 10 minutes', 'schedule.cron', { cron: '*/10 * * * *', timezone: 'Asia/Shanghai' }, false],
  ['minutes 0 and 14', 'schedule.cron', { cron: '0,14 * * * *', timezone: 'Asia/Shanghai' }, false],
  ['minutes 0 and 15', 'schedule.cron', { cron: '0,15 * * * *', timezone: 'Asia/Shanghai' }, true],
  ['daily', 'schedule.cron', { cron: '0 0 * * *', timezone: 'Asia/Shanghai' }, true],
  ['weekly preset still a one-day gap', 'schedule.cron', { cron: '0 0 * * 1', timezone: 'Asia/Shanghai' }, true],
  ['single fire', 'schedule.cron', { cron: '59 23 * * *', timezone: 'Asia/Shanghai' }, true],
  ['two hours', 'schedule.cron', { cron: '0 1,2 * * *', timezone: 'Asia/Shanghai' }, true],
  ['hourly', 'schedule.cron', { cron: '0 * * * *', timezone: 'Asia/Shanghai' }, true],
  ['every 5 minutes', 'schedule.cron', { cron: '*/5 * * * *', timezone: 'Asia/Shanghai' }, false],
  ['not five fields', 'schedule.cron', { cron: '* * *', timezone: 'Asia/Shanghai' }, false],
  ['expression wins over a safe cron', 'schedule.cron', { expression: '*/5 * * * *', cron: '0 * * * *', timezone: 'Asia/Shanghai' }, false],
  ['a safe expression wins over a tight cron', 'schedule.cron', { expression: '0 * * * *', cron: '*/5 * * * *', timezone: 'Asia/Shanghai' }, true],
  ['timezone trimmed', 'schedule.cron', { cron: '0 * * * *', timezone: ' Asia/Shanghai ' }, true],
  ['timezone missing', 'schedule.cron', { cron: '0 * * * *' }, false],
  ['timezone invalid', 'schedule.cron', { cron: '0 * * * *', timezone: 'Mars/Olympus' }, false],
  ['record trigger', 'record.created', {}, false],
  ['null config on a cron rule', 'schedule.cron', null, false],
]

const GAP_CASES: Array<[string, number | null]> = [
  ['*/15 * * * *', 15],
  ['*/10 * * * *', 10],
  ['*/5 * * * *', 5],
  ['0 * * * *', 60],
  ['0 0 * * *', 1440],
  ['0 0 * * 1', 1440],
  ['0,14 * * * *', 14],
  ['0,15 * * * *', 15],
  ['59 23 * * *', 1440],
  ['0 1,2 * * *', 60],
  ['* * *', null],
  ['0 6 * * *', 1440],
]

const PLAN_CASES: Array<[string, Array<{ type: string; config: unknown }>, boolean]> = [
  ['a branch can read a top-level and then a local result', [read('a'), branch([read('b', 'a'), convert('c', 'b'), read('d', 'c')])], true],
  ['the default branch can convert a top-level and then a local result', [read('a'), branch([], [convert('b', 'a'), convert('c', 'b')])], true],
  ['the default branch cannot use another branch', [branch([read('a')], [read('b', 'a')])], false],
  ['a branch cannot convert the default branch result', [branch([convert('b', 'a')], [read('a')])], false],
  ['branch outputs do not escape', [branch([read('a')]), read('b', 'a')], false],
  ['a later condition cannot ask about a branch output', [branch([read('a')]), {
    type: 'condition_branch', config: { branches: [{ key: 'yes', conditions: { conditions: [{ fieldId: 'steps.a.output.count' }] } }] },
  }], false],
  ['branches with the same key at different positions are separate', [branch([read('a')]), branch([read('b', 'a')])], false],
  ['a forward reference in a branch', [branch([read('a', 'b'), read('b')])], false],
  ['a self reference in a branch', [branch([read('a', 'a')])], false],
  ['the same name across branches', [branch([read('a')], [read('a')])], false],
  ['eight names across branches', [read('a'), branch(Array.from({ length: 4 }, (_, i) => convert(`b${i}`, 'a')), Array.from({ length: 3 }, (_, i) => convert(`c${i}`, 'a')))], true],
  ['nine names across branches', [read('a'), branch(Array.from({ length: 4 }, (_, i) => convert(`b${i}`, 'a')), Array.from({ length: 4 }, (_, i) => convert(`c${i}`, 'a')))], false],
  ['a later step reads an earlier column', [
    { type: 'call_connection', config: stored({ inputs: { key: 'SO-1' } }) },
    { type: 'call_connection', config: stored({ stepKey: 'lines', inputs: { key: '{{steps.orders.output.first.qty}}' } }) },
  ], true],
  ['duplicate stepKey', [
    { type: 'call_connection', config: stored() },
    { type: 'call_connection', config: stored() },
  ], false],
  ['forward reference', [
    { type: 'call_connection', config: stored({ stepKey: 'second', inputs: { key: '{{steps.first.output.first.orderNo}}' } }) },
    { type: 'call_connection', config: stored({ stepKey: 'first', inputs: { key: 'SO-1' } }) },
  ], false],
  ['unknown column', [
    { type: 'call_connection', config: stored({ inputs: { key: 'SO-1' }, output: { columns: ['orderNo'] } }) },
    { type: 'call_connection', config: stored({ stepKey: 'lines', inputs: { key: '{{steps.orders.output.first.missing}}' } }) },
  ], false],
  ['self reference', [
    { type: 'call_connection', config: stored({ inputs: { key: '{{steps.orders.output.count}}' } }) },
  ], false],
  ['unknown step', [
    { type: 'call_connection', config: stored({ inputs: { key: '{{steps.missing.output.count}}' } }) },
  ], false],
  ['stepKey on a notify step', [
    { type: 'call_connection', config: stored({ inputs: { key: 'SO-1' } }) },
    { type: 'notify', config: { stepKey: 'hello' } },
  ], false],
  ['a transform of an earlier step, used by a later one', [
    { type: 'call_connection', config: stored({ inputs: { key: '{{row.item}}' } }) },
    { type: 'transform_records', config: { stepKey: 'shaped', source: { fromStep: 'orders' }, output: { columns: ['n'] } } },
    { type: 'call_connection', config: stored({ stepKey: 'lines', inputs: { key: '{{steps.shaped.output.first.n}}' } }) },
  ], true],
  ['a transform of a later step', [
    { type: 'transform_records', config: { stepKey: 'shaped', source: { fromStep: 'orders' }, output: { columns: ['n'] } } },
    { type: 'call_connection', config: stored({ inputs: { key: 'SO-1' } }) },
  ], false],
  ['nine named steps', Array.from({ length: 9 }, (_, i) => ({ type: i === 0 ? 'call_connection' : 'transform_records', config: i === 0 ? stored({ stepKey: 's0', inputs: {} }) : { stepKey: `s${i}`, source: { fromStep: 's0' }, output: { columns: ['n'] } } })), false],
  ['constructor is reserved', [
    { type: 'call_connection', config: stored({ stepKey: 'constructor', inputs: { key: 'SO-1' } }) },
  ], false],
]

describe('call_connection save checks — server/web byte parity', () => {
  it('canary: both sides loaded live', () => {
    expect(typeof parseServer).toBe('function')
    expect(typeof parseWeb).toBe('function')
    expect(parseServer(null, 'actions[0].config')).toEqual({ error: 'actions[0].config must be an object' })
    expect(WEB_ACTION_TYPE).toBe(SERVER_ACTION_TYPE)
    expect(WEB_MAX_STEPS).toBe(SERVER_MAX_STEPS)
    expect(WEB_MIN_INTERVAL).toBe(SERVER_MIN_INTERVAL)
    expect(WEB_MIN_INTERVAL).toBe(15)
  })

  it('the switch sentences are the save module\'s own constants', () => {
    const src = readFileSync(resolve(__dirname, '../../src/multitable/automation-call-connection-save.ts'), 'utf8')
    expect(src).toContain(CALL_CONNECTION_DISABLED_MESSAGE)
    expect(src).toContain(CALL_CONNECTION_STEP_OUTPUTS_DISABLED_MESSAGE)
    expect(src).toContain(BRANCH_STEPS_DISABLED_MESSAGE)
    for (const sentence of Object.values(PLAN_SENTENCES)) expect(src).toContain(sentence)
  })

  describe('parse', () => {
    it.each(PARSE_CASES)('%s', (_name, config, expectAccept) => {
      const server = parseServer(config, 'actions[0].config')
      const web = parseWeb(config, 'actions[0].config')
      expect(web).toEqual(server)
      expect(!('error' in server)).toBe(expectAccept)
    })

    it('a stored config parses to the client half only', () => {
      expect(parseServer(stored(), 'actions[0].config')).toEqual({ request: clientRequest })
      expect(parseWeb(stored(), 'actions[1].config')).toEqual({
        request: { ...clientRequest },
      })
      const web = parseWeb(stored(), 'actions[1].config')
      expect(JSON.stringify(web)).not.toContain('contentKey')
      expect(JSON.stringify(web)).not.toContain('rowSource')
      expect(JSON.stringify(web)).not.toContain('ck_orders')
    })
  })

  describe('a branch that asks about a step', () => {
    const asks = (fieldId: string, value: unknown = 1) => {
      const list = [{ type: 'call_connection', config: stored() }, { type: 'condition_branch', config: { branches: [{ key: 'a', actions: [], conditions: { conditions: [{ conditions: [{ fieldId, operator: 'equals', value }] }] } }] } }]
      return { actionType: 'call_connection', actionConfig: list[0].config, actions: list }
    }
    it.each<[string, unknown, boolean]>([
      ['steps.orders.output.count', 1, true],
      ['steps.orders.output.first.orderNo', 'A', true],
      ['steps.orders.output.first.constructor', 'A', false],
      ['steps.constructor.output.count', 1, false],
      ['steps.orders.count', 1, false],
      [' steps.orders.output.count', 1, false],
      ['fld_1', '{{steps.orders.output.count}}', false],
      ['fld_1', 'x', true],
    ])('%s against %j', (fieldId, value, expectAccept) => {
      const server = placementServer(asks(fieldId, value))
      expect(placementWeb(asks(fieldId, value))).toBe(server)
      expect(server === null).toBe(expectAccept)
      const known = stepConditionServer(fieldId)
      expect(stepConditionWeb(fieldId)?.type).toBe(known?.type)
    })
  })

  describe('placement', () => {
    it.each(PLACEMENT_CASES)('%s', (_name, input, expectAccept) => {
      const server = placementServer(input)
      const web = placementWeb(input)
      expect(web).toBe(server)
      expect(server === null).toBe(expectAccept)
    })
  })

  describe('trigger and cron gap', () => {
    it.each(TRIGGER_CASES)('%s', (_name, triggerType, triggerConfig, expectAccept) => {
      const server = triggerServer(triggerType, triggerConfig)
      const web = triggerWeb(triggerType, triggerConfig)
      expect(web).toBe(server)
      expect(server === null).toBe(expectAccept)
    })

    it.each(GAP_CASES)('gap of %s', (expression, expected) => {
      expect(serverGap(expression)).toBe(expected)
      expect(smallestCallConnectionCronGapMinutes(expression)).toBe(serverGap(expression))
    })
  })

  describe('conditions', () => {
    it.each<[string, unknown, boolean]>([
      ['null', null, true],
      ['undefined', undefined, true],
      ['empty group', { conditions: [] }, true],
      ['a leaf', { conjunction: 'AND', conditions: [{ fieldId: 'fld_name', operator: 'is_empty' }] }, false],
      ['a bare array', [], false],
    ])('%s', (_name, conditions, expectAccept) => {
      const server = conditionsServer(conditions)
      const web = conditionsWeb(conditions)
      expect(web).toBe(server)
      expect(server === null).toBe(expectAccept)
    })

    it('the refusal is the schedule sentence', () => {
      expect(conditionsServer({ conditions: [{}] })).toBe('call_connection rules cannot carry conditions (a schedule trigger has no record)')
    })
  })

  describe('key use matches the live stamp', () => {
    const path = 'actions[0].config'
    const request = (key?: string) => ({
      operation: { kind: 'read_source_config' as const, configId: 'cfg_orders', workspaceId: null as string | null },
      inputs: key === undefined ? {} : { key },
    })

    it('required when the read names a number and the request has none', () => {
      const stamped = stampCallConnectionConfig(request(), described(true), { principalId: 'principal_1', tenantId: 'tenant_1' }, path)
      expect('error' in stamped).toBe(true)
      if (!('error' in stamped)) return
      expect(callConnectionKeyUseMessage(path, true, false)).toBe(stamped.error)
      expect(stamped.error).toBe(`${path}.inputs.key is required by this operation`)
    })

    it('unused when the read has no number and the request sends one', () => {
      const stamped = stampCallConnectionConfig(request('SO-1'), described(false), { principalId: 'principal_1', tenantId: 'tenant_1' }, path)
      expect('error' in stamped).toBe(true)
      if (!('error' in stamped)) return
      expect(callConnectionKeyUseMessage(path, false, true)).toBe(stamped.error)
      expect(stamped.error).toBe(`${path}.inputs.key is not used by this operation`)
    })

    it('accepts a matching pair', () => {
      const stamped = stampCallConnectionConfig(request('SO-1'), described(true), { principalId: 'principal_1', tenantId: 'tenant_1' }, path)
      expect('error' in stamped).toBe(false)
      expect(callConnectionKeyUseMessage(path, true, true)).toBeNull()
      expect(callConnectionKeyUseMessage(path, false, false)).toBeNull()
    })
  })

  describe('plan sentences', () => {
    it.each(PLAN_CASES)('%s', (_name, steps, expectAccept) => {
      const server = serverPlanMessage(steps)
      const web = callConnectionPlanMessage(steps)
      expect(web).toBe(server)
      expect(server === null).toBe(expectAccept)
    })
  })

  it('the editor checks draft references within a branch and names across the rule', () => {
    const top = { type: 'call_connection', columns: ['qty'], stepKey: 'a' }
    const local = { type: 'transform_records', columns: ['qty'], stepKey: 'b', fromStep: 'a', scope: '1.branch.yes' }
    const next = { ...top, stepKey: 'c', key: '{{steps.b.output.first.qty}}' }
    expect(checkCallConnectionDraftReferences([top, local, { ...next, scope: local.scope }])).toBeNull()
    expect(checkCallConnectionDraftReferences([top, local, next])?.code).toBe('ref_unknown')
    expect(checkCallConnectionDraftReferences([top, local, { ...local, stepKey: 'c', fromStep: 'b', scope: '1.branch.no' }])?.code).toBe('ref_unknown')
    expect(checkCallConnectionDraftReferences([top, local, { ...local, scope: '1.branch.no' }])?.code).toBe('step_key_duplicate')
  })
})
