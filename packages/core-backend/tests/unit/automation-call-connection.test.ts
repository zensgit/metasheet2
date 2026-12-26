/**
 * iPaaS S3-a1 — saving, enabling and retrying a `call_connection` rule (ADR adr-ipaas-steps-s1-s4-20261116 §4.1,
 * §4.4, §4.5, §5.1, §5.2). Synthetic: the rule store is in memory, the live-authority predicate answers by
 * (principal, tenant), and the port is a fake that counts every call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const authority = vi.hoisted(() => ({ authorized: new Set<string>(), unavailable: false, asked: [] as string[], owner: 'active' }))

vi.mock('../../src/integration/db/connection-pool', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/integration/db/connection-pool')>()
  const get = () => Object.assign(Object.create(original.poolManager.get()) as object, {
    transaction: async <T>(handler: (client: { query: typeof transactionQuery }) => Promise<T>) =>
      handler({ query: transactionQuery }),
  })
  return { ...original, poolManager: Object.assign(Object.create(original.poolManager) as object, { get }) }
})
vi.mock('../../src/integration/automation-run-authority', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/integration/automation-run-authority')>(),
  resolveIntegrationRunPrincipalOnTransaction: async (_trx: unknown, { principalId, tenantId }: { principalId: string; tenantId: string }) => {
    authority.asked.push(principalId)
    if (authority.unavailable) return { ok: false, reason: 'authority_unavailable' }
    return authority.authorized.has(`${principalId}@${tenantId}`)
      ? { ok: true, user: { id: principalId, permissions: ['integration:read'], roles: [], role: 'user', tenantId } }
      : { ok: false, reason: 'principal_unauthorized' }
  },
}))

import { clearConnectionCallPortForTest, registerConnectionCallPort } from '../../src/core/connection-call-port'
import { CALL_CONNECTION_FORBIDDEN_CODES } from '../../src/multitable/automation-call-connection-save'
import { EventBus } from '../../src/integration/events/event-bus'
import { parsePersistedCallConnectionConfig } from '../../src/multitable/automation-call-connection'
import { realFireTestRunEligibility } from '../../src/multitable/automation-retry-eligibility'
import {
  AutomationRuleValidationError,
  AutomationService,
  parseCreateRuleInput,
  parseUpdateRuleInput,
  serializeAutomationRule,
} from '../../src/multitable/automation-service'
import { STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV } from '../../src/multitable/stock-preparation-manual-rows-gate'

const BRANCH_FLAG = 'INTEGRATION_AUTOMATION_BRANCH_STEPS_ENABLED'
const CALL_FLAG = 'INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED'
const SCHEDULE_FLAG = 'INTEGRATION_AUTOMATION_CALL_CONNECTION_SCHEDULE_ENABLED'
const WRITE_FLAG = 'INTEGRATION_AUTOMATION_CALL_CONNECTION_WRITE_ENABLED'
const OUTPUTS_FLAG = 'AUTOMATION_STEP_OUTPUTS_ENABLED'
const SHEET = 'sheet_1'
const TENANT = 'tenant_1'
const CREATOR = 'u_creator'
const COLLEAGUE = 'u_colleague'
const OUTSIDER = 'u_outsider'
const SHARE = { grantId: 'grant_1', ownerId: 'u_private_owner' }
const CRON = { cron: '0 6 * * *', timezone: 'Asia/Shanghai' }

type Action = { type: string; config: Record<string, unknown> }
type Row = Record<string, unknown>

async function transactionQuery(sql: string, params: unknown[] = []) {
  let rows: Row[] = []
  if (params[0] === SHARE.ownerId) {
    if (authority.owner === 'unavailable') throw new Error(SHARE.ownerId)
    if (sql.includes('FROM users ')) rows = [{ id: SHARE.ownerId, is_active: authority.owner === 'active', activation_status: 'activated' }]
    if (sql.includes('FROM user_orgs ') && params[1] === TENANT) rows = [{ user_id: SHARE.ownerId, org_id: TENANT, is_active: true }]
  }
  return { rows, rowCount: rows.length }
}

/** Approved operations the fake port knows; `keyed` needs a key. */
const COLUMNS: Record<string, string[]> = { cfg_list: ['itemCode', 'qty'], cfg_keyed: ['name'] }
const port = {
  described: [] as Array<{ user: string; configId: string; workspaceId: unknown }>,
  reads: 0,
  refuse: null as string | null,
  denyKeyedFor: null as string | null,
  share: undefined as unknown,
  sharedConfigId: undefined as string | undefined,
  ownerId: undefined as string | undefined,
}

const call = (configId = 'cfg_list', extra: Record<string, unknown> = {}): Action => ({
  type: 'call_connection', config: { operation: { kind: 'read_source_config', configId }, ...extra },
})
const notify = (config: Record<string, unknown> = {}): Action => ({ type: 'record_click', config })
const stamped = (configId = 'cfg_list', extra: Record<string, unknown> = {}) => ({
  operation: { kind: 'read_source_config', configId, workspaceId: 'ws_row', contentKey: `content-${configId}` },
  inputs: {},
  rowSource: 'adapter_records',
  connection: { systemId: 'sys_1' },
  output: { columns: COLUMNS[configId] },
  binding: { principalId: CREATOR, tenantId: TENANT },
  ...extra,
})
const body = (actions: Action[], extra: Record<string, unknown> = {}) => JSON.parse(JSON.stringify({
  name: 'Nightly read', triggerType: 'schedule.cron', triggerConfig: CRON,
  actions, actionType: actions[0].type, actionConfig: actions[0].config, ...extra,
})) as Record<string, unknown>
const storedRule = (extra: Row = {}): Row => ({
  id: 'atr_1', sheet_id: SHEET, created_by: CREATOR, name: 'stored', enabled: true, conditions: null, execution_mode: null,
  created_at: '2026-12-23T00:00:00.000Z', updated_at: '2026-12-23T00:00:00.000Z',
  trigger_type: 'schedule.cron', trigger_config: CRON,
  action_type: 'call_connection', action_config: stamped(), actions: [{ type: 'call_connection', config: stamped() }],
  ...extra,
})

function makeService(options: { memberships?: string[]; registeredTenant?: string | null; unreadable?: RegExp } = {}) {
  const rules = new Map<string, Row>()
  let writes = 0
  const parsed = (values: Row) => Object.fromEntries(Object.entries(values).map(([key, value]) => [
    key, typeof value === 'string' && /^[[{]/.test(value) ? JSON.parse(value) as unknown : value,
  ]))
  const builder = (op: 'insert' | 'select' | 'update', table: string) => {
    const wheres: Array<[string, unknown]> = []
    let values: Row = {}
    const self: Record<string, unknown> = {}
    for (const method of ['selectAll', 'select', 'orderBy', 'limit', 'offset', 'returningAll', 'onConflict', 'groupBy', 'leftJoin']) self[method] = () => self
    self.values = self.set = (next: Row) => { values = next; return self }
    self.where = (column: unknown, _operator: unknown, value: unknown) => { if (typeof column === 'string') wheres.push([column, value]); return self }
    const matching = () => (table === 'automation_rules' ? [...rules.values()].filter((row) => wheres.every(([column, value]) => row[column] === value)) : [])
    self.execute = async () => {
      if (table !== 'automation_rules') return []
      if (op === 'insert') { rules.set(String(values.id), parsed(values)); writes += 1; return [] }
      const hit = matching()
      if (op === 'update') { writes += 1; for (const row of hit) Object.assign(row, parsed(values), { updated_at: '2026-12-23T00:00:01.000Z' }) }
      return hit.map((row) => ({ ...row }))
    }
    self.executeTakeFirst = async () => (matching()[0] ? { ...matching()[0] } : undefined)
    return self
  }
  const db = {
    insertInto: (table: string) => builder('insert', table),
    selectFrom: (table: string) => builder('select', table),
    updateTable: (table: string) => builder('update', table),
  }
  const { memberships = [TENANT], registeredTenant = TENANT, unreadable } = options
  const queryFn = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (unreadable?.test(sql)) throw new Error('unreadable')
    if (/FROM user_orgs/i.test(sql)) return { rows: memberships.map((org_id) => ({ org_id })), rowCount: memberships.length }
    if (/FROM meta_fields WHERE sheet_id = \$1 AND id = ANY/.test(sql) && params[0] === SHEET) {
      const known: Record<string, string> = { fld_item: 'string', fld_done: 'boolean', fld_files: 'attachment', fld_plm: 'string', fld_fixed: 'number' }
      const properties: Record<string, unknown> = { fld_plm: { humanWriteLock: 'plm_system' }, fld_fixed: { readOnly: true } }
      const property = (id: string) => (/^SELECT [^*]*\bproperty\b/.test(sql) ? { property: properties[id] ?? {} } : {})
      return { rows: (params[1] as string[]).flatMap((id) => (known[id] ? [{ id, type: known[id], ...property(id) }] : [])), rowCount: 0 }
    }
    if (/FROM integration_stock_prep_project_target WHERE sheet_id = \$1/.test(sql) && params[0] === SHEET && registeredTenant) {
      return { rows: [{ sheet_id: SHEET, tenant_id: registeredTenant, project_no: 'P-1', status: 'active', object_id: 'obj_1' }], rowCount: 1 }
    }
    return { rows: [], rowCount: 0 }
  })
  const service = new AutomationService(new EventBus(), db as never, queryFn as never)
  vi.spyOn(service.logs, 'record').mockResolvedValue(undefined)
  const h = {
    service,
    rules,
    writes: () => writes,
    seed: (extra: Row = {}) => { rules.set('atr_1', storedRule(extra)) },
    create: (request: Record<string, unknown>, actor: string | null = CREATOR) => service.createRule(SHEET, parseCreateRuleInput(request, actor)),
    patch: (request: Record<string, unknown>, actor: string | null = CREATOR) => service.updateRule('atr_1', SHEET, parseUpdateRuleInput(request)!, actor),
  }
  harnesses.push(h)
  return h
}
let harnesses: Array<{ service: AutomationService; rules: Map<string, Row> }> = []

/** The refusal of a save: its code and message, with nothing written. */
async function refusal(h: { writes: () => number }, work: Promise<unknown>): Promise<string> {
  const before = h.writes()
  const error = await work.then(() => null, (thrown: unknown) => thrown)
  expect(error, 'the save must be refused').toBeInstanceOf(AutomationRuleValidationError)
  expect(h.writes()).toBe(before)
  const { code, message } = error as AutomationRuleValidationError
  return `${code}: ${message}`
}

beforeEach(() => {
  vi.stubEnv(CALL_FLAG, 'true')
  vi.stubEnv(SCHEDULE_FLAG, 'true')
  vi.stubEnv(OUTPUTS_FLAG, 'true')
  vi.stubEnv(STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV, 'true')
  authority.authorized = new Set([`${CREATOR}@${TENANT}`, `${COLLEAGUE}@${TENANT}`])
  authority.unavailable = false
  authority.asked = []
  authority.owner = 'active'
  Object.assign(port, { described: [], reads: 0, refuse: null, denyKeyedFor: null, share: undefined, sharedConfigId: undefined, ownerId: undefined })
  registerConnectionCallPort('plugin-integration-core', {
    async describeRead({ context, operation, acceptShared }) {
      const user = context.user.id
      port.described.push({ user, configId: operation.configId, workspaceId: operation.workspaceId })
      if (port.denyKeyedFor === user && operation.configId === 'cfg_keyed') return { ok: false, reason: 'principal_unauthorized' }
      if (port.refuse) return { ok: false, reason: port.refuse }
      const share = !port.sharedConfigId || port.sharedConfigId === operation.configId ? port.share : undefined
      if (share && !acceptShared) return { ok: false, reason: 'system_unavailable' }
      if (!COLUMNS[operation.configId]) return { ok: false, reason: 'operation_not_found' }
      return {
        ok: true, systemId: 'sys_1', requiredKind: 'data-source:sql-readonly', workspaceId: 'ws_row',
        contentKey: `content-${operation.configId}`, mode: 'list_page', rowSource: 'adapter_records',
        requiredNamedInputs: operation.configId === 'cfg_keyed' ? ['key'] : [], columns: COLUMNS[operation.configId],
        ...(share && port.ownerId !== user ? { share } : {}),
      }
    },
    async callRead() { port.reads += 1; return {} },
  })
})
afterEach(() => {
  for (const { service, rules } of harnesses) for (const id of rules.keys()) service.unregisterSchedule(id)
  harnesses = []
  clearConnectionCallPortForTest()
  vi.unstubAllEnvs()
})

describe('what is stored', () => {
  const forgedGrant = call('cfg_list', { connection: { systemId: 'sys_1', grantId: 'client', ownerId: 'forged' } })

  it('ignores a client grant and keeps the unshared config byte for byte', async () => {
    const h = makeService()
    const rule = await h.create(body([forgedGrant]))
    expect(JSON.stringify(h.rules.get(rule.id)!.action_config)).toBe(JSON.stringify(stamped()))
  })

  it('reads a missing stored grant as null', () => {
    expect(parsePersistedCallConnectionConfig(stamped())?.connection.grantId).toBeNull()
  })

  it('stamps only the described grant in both columns and the public rule', async () => {
    port.share = SHARE
    const h = makeService()
    const rule = await h.create(body([forgedGrant]))
    const row = h.rules.get(rule.id)!
    const view = serializeAutomationRule(rule)
    const config = stamped('cfg_list', { connection: { systemId: 'sys_1', grantId: SHARE.grantId } })
    const actions = [{ type: 'call_connection', config }]
    expect([row.action_config, row.actions, view.actionConfig, view.actions]).toStrictEqual([config, actions, config, actions])
  })

  it.each([
    ['inactive', SHARE, 'principal_unauthorized'],
    ['unavailable', SHARE, 'authority_unavailable'],
    ['active', { ownerId: SHARE.ownerId }, 'source_error'],
  ] as const)('refuses a shared save with a closed reason #%#', async (state, share, reason) => {
    port.share = share
    authority.owner = state
    const h = makeService()
    expect(await refusal(h, h.create(body([forgedGrant])))).toBe(
      `CALL_CONNECTION_OPERATION_UNAVAILABLE: actions[0].config.operation cannot be used by the rule's creator (${reason}); the rule was not saved`,
    )
  })

  it('stamps every server-owned key in both columns and drops what the client sent for them', async () => {
    const h = makeService()
    const forged = call('cfg_list', {
      operation: { kind: 'read_source_config', configId: 'cfg_list', workspaceId: 'ws_hint', contentKey: 'forged' },
      rowSource: 'raw_containers', connection: { systemId: 'forged' }, output: { columns: ['forged'] },
      binding: { principalId: 'admin', tenantId: 'other' },
    })
    const rule = await h.create(body([forged, notify()]))
    const row = h.rules.get(rule.id)!
    expect(row.action_config).toEqual(stamped())
    expect(row.actions).toEqual([{ type: 'call_connection', config: stamped() }, notify()])
    expect(port.described).toEqual([{ user: CREATOR, configId: 'cfg_list', workspaceId: 'ws_hint' }])
  })

  it('works for a rule that has only the action pair', async () => {
    const h = makeService()
    const rule = await h.create({ name: 'pair', triggerType: 'schedule.interval', triggerConfig: { intervalMinutes: 15 }, actionType: 'call_connection', actionConfig: call().config })
    expect(h.rules.get(rule.id)!.action_config).toEqual(stamped())
  })

  it('an edit by someone else is stamped with the CREATOR as reader, and keeps both columns in step', async () => {
    const h = makeService()
    h.seed()
    await h.patch({ actions: [call('cfg_keyed', { inputs: { key: 'A-1' } })] }, COLLEAGUE)
    const next = stamped('cfg_keyed', { inputs: { key: 'A-1' } })
    expect(h.rules.get('atr_1')).toMatchObject({ action_config: next, actions: [{ type: 'call_connection', config: next }] })
  })
})

describe('the switches', () => {
  it.each([undefined, '', '1', 'TRUE', ' true'])('call_connection is refused with 403 while its switch is %j', async (value) => {
    vi.stubEnv(CALL_FLAG, value)
    const h = makeService()
    expect(await refusal(h, h.create(body([call()])))).toMatch(/^CALL_CONNECTION_DISABLED: /)
    expect(port.described).toEqual([])
  })

  it('step names and references need the step-output switch; a plain call does not', async () => {
    vi.stubEnv(OUTPUTS_FLAG, 'false')
    const h = makeService()
    expect(await refusal(h, h.create(body([call('cfg_list', { stepKey: 'items' })])))).toMatch(/^STEP_OUTPUTS_DISABLED: /)
    expect(await refusal(h, h.create(body([call('cfg_keyed', { inputs: { key: '{{steps.a.output.count}}' } })])))).toMatch(/^STEP_OUTPUTS_DISABLED: /)
    await h.create(body([call()]))
  })

  it.each(['true', undefined])('a write operation is refused with the write switch %j', async (value) => {
    vi.stubEnv(WRITE_FLAG, value)
    const h = makeService()
    const write = call('cfg_list', { operation: { kind: 'write_target_config', configId: 'cfg_list' } })
    expect(await refusal(h, h.create(body([write])))).toMatch(/^VALIDATION_ERROR: .*write_target_config is not available/)
  })
})

describe('the closed config', () => {
  it.each(['url', 'baseUrl', 'host', 'path', 'method', 'headers', 'body', 'query', 'timeoutMs', 'credentials', 'rowCap', 'limit'])('refuses %s anywhere', async (key) => {
    const h = makeService()
    for (const action of [
      call('cfg_list', { [key]: 'x' }),
      call('cfg_list', { inputs: { [key]: 'x' } }),
      call('cfg_list', { operation: { kind: 'read_source_config', configId: 'cfg_list', [key]: 'x' } }),
    ]) expect(await refusal(h, h.create(body([action])))).toContain(`.${key} is not an accepted key`)
  })

  it.each([
    ['a stepKey that is not a name', { stepKey: '1st' }, 'stepKey'],
    ['a config id with a space', { operation: { kind: 'read_source_config', configId: 'a b' } }, 'configId'],
    ['page 0', { inputs: { pageIndex: 0 } }, 'pageIndex'],
    ['page 11', { inputs: { pageIndex: 11 } }, 'pageIndex'],
    ['a key that is part text, part reference', { inputs: { key: 'A-{{steps.a.output.count}}' } }, 'inputs.key must be exactly one'],
    ['a record template as key', { inputs: { key: '{{record.code}}' } }, 'inputs.key must be exactly one'],
    ['a blank key', { inputs: { key: '  ' } }, 'inputs.key must be 1 to 128'],
    ['a key where the read takes none', { inputs: { key: 'A-1' } }, 'inputs.key is not used'],
  ])('refuses %s', async (_label, extra, needle) => {
    const h = makeService()
    expect(await refusal(h, h.create(body([call('cfg_list', extra)])))).toContain(needle)
  })

  it('refuses a missing key where the read needs one', async () => {
    const h = makeService()
    expect(await refusal(h, h.create(body([call('cfg_keyed')])))).toContain('inputs.key is required')
  })
})

describe('the reference graph', () => {
  const uses = (reference: string, extra: Record<string, unknown> = {}) => call('cfg_keyed', { inputs: { key: reference }, ...extra })
  const items = call('cfg_list', { stepKey: 'items' })

  it('accepts a declared column of an earlier step, and its count', async () => {
    const h = makeService()
    await h.create(body([items, uses('{{steps.items.output.first.itemCode}}'), uses('{{steps.items.output.count}}')]))
  })

  it.each([
    ['a later step', [uses('{{steps.items.output.count}}'), items], 'earlier step'],
    ['itself', [uses('{{steps.me.output.count}}', { stepKey: 'me' })], 'its own output'],
    ['an unknown step', [items, uses('{{steps.other.output.count}}')], 'does not exist'],
    ['an undeclared column', [items, uses('{{steps.items.output.first.secret}}')], 'does not exist'],
    ['a stepKey used twice', [items, items], 'same stepKey'],
  ])('refuses %s', async (_label, actions, needle) => {
    const h = makeService()
    expect(await refusal(h, h.create(body(actions)))).toContain(needle)
  })

  it.each([
    'Hello {{steps.items.output.count}}', '{{ steps.items.output.count }}', 'Hi {{ steps.v2.pdf }}',
    'steps.items.output.count', ' steps.items.output.first.itemCode\n',
  ])('refuses %j in an action that would render it blank', async (text) => {
    const h = makeService()
    expect(await refusal(h, h.create(body([items, notify({ nested: [{ text }] })])))).toContain('only call_connection inputs')
    // Also once the call itself is gone.
    expect(await refusal(h, h.create(body([notify({ text })])))).toContain('only call_connection inputs')
  })

  it.each(['steps.v2.pdf is ready', 'steps.items.output', 'steps.items.output.count rows'])('takes %j for ordinary text', async (text) => {
    const h = makeService()
    await h.create(body([items, notify({ nested: [{ text }] })]))
    await h.create(body([notify({ text })]))
  })

  it('leaves such text alone in ordinary rules while step outputs are off', async () => {
    vi.stubEnv(OUTPUTS_FLAG, 'false')
    await makeService().create(body([notify({ text: 'steps.items.output.count' })]))
  })
})

describe('a transform behind a read', () => {
  const items = call('cfg_list', { stepKey: 'items' })
  const shape = (extra: Record<string, unknown> = {}, mapping: Record<string, unknown> = {}): Action => ({
    type: 'transform_records',
    config: {
      stepKey: 'shaped', source: { fromStep: 'items' },
      mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ sourceField: 'itemCode', targetField: 'code', ...mapping }] }, ...extra,
    },
  })

  it('is stored with its columns, and a later call can use them', async () => {
    const h = makeService()
    const rule = await h.create(body([items, shape({ output: { columns: ['forged'] } }), call('cfg_keyed', { inputs: { key: '{{steps.shaped.output.first.code}}' } })]))
    expect((h.rules.get(rule.id)!.actions as Action[])[1]).toEqual({ type: 'transform_records', config: { ...shape().config, output: { columns: ['code'] } } })
  })

  it.each([
    ['a column the source does not have', [items, shape({}, { sourceField: 'price' })], 'fieldMappings[0].sourceField names a column the source step does not have'],
    ['such a column inside concat', [items, shape({}, { transform: [{ fn: 'concat', args: { fields: ['price'] } }] })], 'transform[0].args.fields names a column'],
    ['a source that comes later', [call('cfg_list'), shape(), items], 'earlier step'],
    ['a source that does not exist', [items, shape({ source: { fromStep: 'other' } })], 'does not exist'],
    ['itself as source', [items, shape({ source: { fromStep: 'shaped' } })], 'its own output'],
    ['the first place in the rule', [shape(), items], 'transform_records cannot be the first action'],
    ['no read in the rule', [notify(), shape()], 'needs an earlier call_connection'],
    ['a malformed config', [items, shape({ url: 'x' })], 'actions[1].config.url is not an accepted key'],
  ])('refuses %s', async (_label, actions, needle) => {
    const h = makeService()
    expect(await refusal(h, h.create(body(actions as Action[], { executionMode: 'workflow_job_v1' })))).toContain(needle)
  })

  it('needs both switches', async () => {
    vi.stubEnv(OUTPUTS_FLAG, 'false')
    const h = makeService()
    expect(await refusal(h, h.create(body([call(), shape()])))).toMatch(/^STEP_OUTPUTS_DISABLED: /)
    vi.stubEnv(CALL_FLAG, 'false')
    expect(await refusal(h, h.create(body([call(), shape()])))).toMatch(/^CALL_CONNECTION_DISABLED: /)
  })
})

describe('a rule that reads from a picked row', () => {
  const rowInput = { columns: { item: 'fld_item' } }
  const byRow = (extra: Record<string, unknown> = {}) => call('cfg_keyed', { stepKey: 'found', rowInput, inputs: { key: '{{row.item}}' }, ...extra })
  const shape = (source: Record<string, unknown>, sourceField: string) => ({
    type: 'transform_records', config: { stepKey: 'shaped', source, mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ sourceField, targetField: 'out' }] } },
  })
  const off = { enabled: false }

  it('is stored switched off, and its row columns can join a transform', async () => {
    const h = makeService()
    const rule = await h.create(body([byRow(), shape({ fromStep: 'found', withRow: true }, 'item')], off))
    const stored = h.rules.get(rule.id)!
    expect(stored).toMatchObject({ enabled: false, action_config: { rowInput, inputs: { key: '{{row.item}}' } } })
    expect((stored.actions as Action[])[1].config.source).toEqual({ fromStep: 'found', withRow: true })
  })

  it('is never switched on: not when created, not later, not together with an edit', async () => {
    const h = makeService()
    expect(await refusal(h, h.create(body([byRow()])))).toMatch(/^ROW_INPUT_PREVIEW_ONLY: /)
    expect(await refusal(h, h.create(body([byRow()], { enabled: true })))).toMatch(/^ROW_INPUT_PREVIEW_ONLY: /)
    const config = stamped('cfg_keyed', { rowInput, inputs: { key: '{{row.item}}' } })
    h.seed({ enabled: false, action_config: config, actions: [{ type: 'call_connection', config }] })
    expect(await refusal(h, h.patch({ enabled: true }))).toMatch(/^ROW_INPUT_PREVIEW_ONLY: /)
    expect(await refusal(h, h.patch({ enabled: true, actions: [byRow()] }))).toMatch(/^ROW_INPUT_PREVIEW_ONLY: /)
    h.seed()
    expect(await refusal(h, h.patch({ actions: [byRow()] })), 'an enabled rule cannot become one').toMatch(/^ROW_INPUT_PREVIEW_ONLY: /)
    h.seed({ enabled: false, action_config: config, actions: [{ type: 'call_connection', config }] })
    await h.patch({ name: 'renamed' })
  })

  it.each([
    ['an undeclared row column', [byRow({ inputs: { key: '{{row.other}}' } })], 'does not declare'],
    ['an inherited name', [byRow({ inputs: { key: '{{row.toString}}' } })], 'does not declare'],
    ['a row value without a declaration', [call('cfg_keyed', { inputs: { key: '{{row.item}}' } })], 'does not declare'],
    ['part text, part row value', [byRow({ inputs: { key: 'A-{{row.item}}' } })], 'must be exactly one'],
    ['a declaration on a later read', [call('cfg_list'), byRow()], 'belongs on the first call_connection'],
    ['a field of another sheet', [byRow({ rowInput: { columns: { item: 'fld_other' } } })], 'field of this sheet'],
    ['a field of the wrong kind', [byRow({ rowInput: { columns: { item: 'fld_files' } } })], 'field of this sheet'],
    ['a checkbox as the key', [byRow({ rowInput: { columns: { item: 'fld_done' } } })], 'cannot use a checkbox field'],
    ['17 columns', [byRow({ rowInput: { columns: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`c${i}`, 'fld_item'])) } })], '1 to 16'],
    ['a column name with a dot', [byRow({ rowInput: { columns: { 'a.b': 'fld_item' } } })], 'must map names'],
    ['more than columns', [byRow({ rowInput: { ...rowInput, recordId: 'rec_1' } })], '.rowInput must be'],
    ['withRow without a declaration', [call('cfg_list', { stepKey: 'found' }), shape({ fromStep: 'found', withRow: true }, 'qty')], 'needs a rowInput'],
    ['a row column that is also read', [byRow({ rowInput: { columns: { item: 'fld_item', name: 'fld_item' } } }), shape({ fromStep: 'found', withRow: true }, 'name')], 'both have a column name'],
    ['a row column without withRow', [byRow(), shape({ fromStep: 'found' }, 'item')], 'names a column the source step does not have'],
    ['a row value in another action', [byRow(), notify({ text: 'Hi {{ row.item }}' })], 'only call_connection inputs can use a row.* value'],
  ])('refuses %s', async (_label, actions, needle) => {
    const h = makeService()
    expect(await refusal(h, h.create(body(actions as Action[], off)))).toContain(needle)
  })

  describe('and is written back to', () => {
    const back = (writeBack: Record<string, string>) => byRow({ rowInput: { ...rowInput, writeBack } })
    beforeEach(() => { vi.stubEnv('INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED', 'true') })

    it('keeps which column goes to which field; the columns are the last step\'s', async () => {
      const h = makeService()
      const rule = await h.create(body([back({ fld_item: 'out' }), shape({ fromStep: 'found' }, 'name')], off))
      expect(h.rules.get(rule.id)).toMatchObject({ enabled: false, action_config: { rowInput: { ...rowInput, writeBack: { fld_item: 'out' } } } })
    })

    it('may read a field only the PLM pull writes', async () => {
      const h = makeService()
      await h.create(body([byRow({ rowInput: { columns: { item: 'fld_plm' }, writeBack: { fld_item: 'name' } } })], off))
    })

    it('is still never switched on', async () => {
      const h = makeService()
      expect(await refusal(h, h.create(body([back({ fld_item: 'name' })])))).toMatch(/^ROW_INPUT_PREVIEW_ONLY: /)
    })

    it.each([
      ['a column only the first step has', [back({ fld_item: 'name' }), shape({ fromStep: 'found' }, 'name')], 'names a column the last'],
      ['a field of another sheet', [back({ fld_other: 'name' })], 'field of this sheet'],
      ['a field of the wrong kind', [back({ fld_files: 'name' })], 'field of this sheet'],
      ['a field only the PLM pull writes', [back({ fld_item: 'name', fld_plm: 'name' })], 'rowInput.writeBack.fld_plm must be a field people may edit'],
      ['a read-only field', [back({ fld_fixed: 'name' })], 'rowInput.writeBack.fld_fixed must be a field people may edit'],
    ])('refuses %s', async (_label, actions, needle) => {
      const h = makeService()
      expect(await refusal(h, h.create(body(actions as Action[], off)))).toContain(needle)
    })

    it.each(['', 'TRUE', '1'])('is refused while its switch is %j', async (value) => {
      vi.stubEnv('INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED', value)
      const h = makeService()
      expect(await refusal(h, h.create(body([back({ fld_item: 'name' })], off)))).toMatch(/^ROW_WRITEBACK_DISABLED: /)
    })

    describe('row fill', () => {
      const flag = 'INTEGRATION_AUTOMATION_ROW_FILL_ENABLED'
      const input = { ...rowInput, writeBack: { fld_item: 'name' }, forEditors: true }
      const fill = byRow({ rowInput: input })
      beforeEach(() => { vi.stubEnv(flag, 'true') })

      it('keeps the opt-in through save, reload and serialization', async () => {
        const h = makeService()
        const { id } = await h.create(body([fill], off))
        const rule = serializeAutomationRule((await h.service.getRule(id))!)
        expect(rule.actionConfig.rowInput).toEqual(input)
        expect(parsePersistedCallConnectionConfig(rule.actions?.[0].config)?.rowInput).toEqual(input)
      })

      it.each([
        ...[false, 'true', 1, null].map((forEditors) => ({ ...input, forEditors })),
        { ...rowInput, forEditors: true },
        { ...input, writeBack: {} },
      ])('refuses %j both on save and on reload', async (rowInput) => {
        const h = makeService()
        expect(await refusal(h, h.create(body([byRow({ rowInput })], off)))).toMatch(/^VALIDATION_ERROR: .*rowInput\./)
        expect(parsePersistedCallConnectionConfig(stamped('cfg_keyed', { rowInput }))).toBeNull()
      })

      it.each([undefined, 'false', 'TRUE', '1', ' true'])('refuses an opt-in while its switch is %j', async (value) => {
        vi.stubEnv(flag, value)
        const h = makeService()
        expect(await refusal(h, h.create(body([fill], off)))).toMatch(/^ROW_FILL_DISABLED: /)
        expect(port.described).toHaveLength(0)
        await h.create(body([back(input.writeBack)], off))
      })

      it('refuses a share on a later read even when the first is private', async () => {
        const h = makeService()
        port.share = SHARE
        port.sharedConfigId = 'cfg_list'
        const first = byRow({ rowInput: { ...input, writeBack: { fld_item: 'qty' } } })
        expect(await refusal(h, h.create(body([first, call()], off)))).toMatch(/^ROW_FILL_SHARED_CONNECTION: /)
        expect(port.described.map(({ configId }) => configId)).toEqual(['cfg_keyed', 'cfg_list'])
      })

      it.each([COLLEAGUE, null])('only the creator may opt in or edit any step while opted in (actor %j)', async (actor) => {
        const h = makeService()
        h.seed(off)
        expect(await refusal(h, h.patch({ actions: [fill] }, actor))).toMatch(/^ROW_FILL_CREATOR_ONLY: /)
        await h.patch({ actions: [fill] })
        expect(await refusal(h, h.patch({ actions: [fill, notify()] }, actor))).toMatch(/^ROW_FILL_CREATOR_ONLY: /)
      })

      it('compares a pair-only edit to the first snapshot even if the trigger check sees the requested actions', async () => {
        const h = makeService()
        h.seed({ ...off, actions: null })
        const before = await h.service.getRule('atr_1')
        await h.patch({ actionConfig: fill.config })
        vi.spyOn(h.service, 'getRule').mockResolvedValueOnce(before)
        expect(await refusal(h, h.patch({ actionConfig: fill.config, triggerConfig: CRON }, COLLEAGUE))).toMatch(/^ROW_FILL_CREATOR_ONLY: /)
      })

      it('lets a colleague rename, resave unchanged actions or remove the opt-in', async () => {
        const h = makeService()
        h.seed(off)
        await h.patch({ actions: [fill] })
        expect(await h.patch({ actions: [fill] }, COLLEAGUE)).toMatchObject({ action_config: { rowInput: input } })
        vi.stubEnv(flag, 'false')
        expect(await refusal(h, h.patch({ enabled: true }))).toMatch(/^ROW_FILL_DISABLED: /)
        expect(await h.patch({ name: 'renamed' }, COLLEAGUE)).toMatchObject({ name: 'renamed' })
        const rule = await h.patch({ actions: [back(input.writeBack)] }, COLLEAGUE)
        expect(rule?.action_config?.rowInput).toEqual({ ...rowInput, writeBack: input.writeBack })
      })
    })
  })

  describe('with a step that keeps reading after a failure', () => {
    beforeEach(() => { vi.stubEnv('INTEGRATION_AUTOMATION_STEP_ON_ERROR_ENABLED', 'true') })
    const onError = (value: unknown) => call('cfg_list', { onError: value })

    it('keeps the choice', async () => {
      const h = makeService()
      const rule = await h.create(body([onError('continue')], off))
      expect(h.rules.get(rule.id)).toMatchObject({ action_config: { onError: 'continue' } })
    })

    it.each(['ignore', true, null, ''])('refuses %j', async (value) => {
      const h = makeService()
      expect(await refusal(h, h.create(body([onError(value)], off)))).toMatch(/onError must be stop or continue/)
    })

    it('refuses it on any other action of the rule', async () => {
      const h = makeService()
      expect(await refusal(h, h.create(body([call('cfg_list'), { type: 'send_notification', config: { userIds: ['u1'], message: 'm', onError: 'continue' } }], off)))).toMatch(/onError is only for a read or convert step/)
    })

    it.each(['', 'TRUE', '1'])('is refused while its switch is %j', async (value) => {
      vi.stubEnv('INTEGRATION_AUTOMATION_STEP_ON_ERROR_ENABLED', value)
      const h = makeService()
      expect(await refusal(h, h.create(body([onError('continue')], off)))).toMatch(/^STEP_ON_ERROR_DISABLED: /)
      const rule = await h.create(body([onError('stop')], off))
      expect(JSON.stringify(h.rules.get(rule.id)), 'an explicit stop is what every rule says already').not.toContain('onError')
      const convert = shape({ fromStep: 'found' }, 'name') as { type: string; config: Record<string, unknown> }
      expect(await refusal(h, h.create(body([call('cfg_list', { stepKey: 'found' }), { ...convert, config: { ...convert.config, onError: 'continue' } }] as Action[], off)))).toMatch(/^STEP_ON_ERROR_DISABLED: /)
    })
  })

  describe('with a branch that asks what a step read', () => {
    beforeEach(() => { vi.stubEnv('INTEGRATION_AUTOMATION_STEP_CONDITIONS_ENABLED', 'true') })
    const jobs = { ...off, executionMode: 'workflow_job_v1' }
    const branch = (fieldId: string, extra: Record<string, unknown> = {}): Action => ({ type: 'condition_branch', config: { branches: [{ key: 'some', conditions: { conjunction: 'AND', conditions: [{ fieldId, operator: 'equals', value: '1', ...extra }] }, actions: [notify()] }] } })
    const named = () => call('cfg_list', { stepKey: 'found' })

    it.each(['steps.found.output.count', 'steps.found.output.first.itemCode'])('keeps %s', async (fieldId) => {
      const h = makeService()
      const rule = await h.create(body([named(), branch(fieldId)], jobs))
      expect(JSON.stringify(h.rules.get(rule.id)?.actions)).toContain(`"fieldId":"${fieldId}"`)
    })

    it.each([
      ['a step after it', [branch('steps.found.output.count'), named()], /earlier step/],
      ['no such step', [named(), branch('steps.gone.output.count')], /does not exist/],
      ['no such column', [named(), branch('steps.found.output.first.price')], /does not exist/],
      ['another spelling', [named(), branch('steps.found.count')], /the wrong way/],
      ['a step in the value compared with', [named(), branch('fld_item', { value: '{{steps.found.output.count}}' })], /condition_branch conditions can use/],
    ])('refuses %s', async (_label, actions, message) => {
      const h = makeService()
      expect(await refusal(h, h.create(body(actions as Action[], jobs)))).toMatch(message)
    })

    it('refuses a step value in an action of the branch', async () => {
      const h = makeService()
      const action = branch('steps.found.output.count')
      ;(action.config.branches as Array<{ actions: Action[] }>)[0].actions = [notify({ text: '{{steps.found.output.count}}' })]
      expect(await refusal(h, h.create(body([named(), action], jobs)))).toMatch(/condition_branch conditions can use/)
    })

    it.each(['', 'TRUE', '1'])('is refused while its switch is %j', async (value) => {
      vi.stubEnv('INTEGRATION_AUTOMATION_STEP_CONDITIONS_ENABLED', value)
      const h = makeService()
      expect(await refusal(h, h.create(body([named(), branch('steps.found.output.count')], jobs)))).toMatch(/^STEP_CONDITIONS_DISABLED: /)
      await h.create(body([named(), branch('fld_item')], jobs))
      const stored = makeService()
      const read = { type: 'call_connection', config: stamped('cfg_list', { stepKey: 'found' }) }
      stored.rules.set('atr_1', storedRule({ enabled: false, execution_mode: 'workflow_job_v1', action_config: read.config, actions: [read, branch('steps.found.output.count')] }))
      expect(await refusal(stored, stored.patch({ enabled: true }))).toMatch(/^STEP_CONDITIONS_DISABLED: /)
    })
  })

  it('needs the step-output switch', async () => {
    vi.stubEnv(OUTPUTS_FLAG, 'false')
    const h = makeService()
    expect(await refusal(h, h.create(body([call('cfg_list', { rowInput })], off)))).toMatch(/^STEP_OUTPUTS_DISABLED: /)
  })
})

describe('where the action may stand', () => {
  const branch = (actions: Action[]): Action => ({
    type: 'condition_branch',
    config: { branches: [{ key: 'a', conditions: { conjunction: 'AND', conditions: [{ fieldId: 'f', operator: 'equals', value: 'x' }] }, actions }] },
  })

  it('refuses a read and a conversion in a parallel branch', async () => {
    vi.stubEnv(BRANCH_FLAG, 'true')
    const h = makeService()
    for (const type of ['call_connection', 'transform_records']) {
      const parallel = { type: 'parallel_branch', config: { joinMode: 'all', branches: [{ key: 'a', actions: [{ type, config: {} }] }, { key: 'b', actions: [notify()] }] } }
      expect(await refusal(h, h.create(body([call(), parallel], { executionMode: 'workflow_job_v1' })))).toContain(`cannot contain ${type}`)
    }
  })

  describe('reads and conversions in condition branches', () => {
    const jobs = { executionMode: 'workflow_job_v1' }
    const named = (stepKey: string) => call('cfg_list', { stepKey })
    const use = (name: string) => call('cfg_keyed', { inputs: { key: `{{steps.${name}.output.count}}` } })
    const convert = (stepKey: string, fromStep: string): Action => ({
      type: 'transform_records', config: {
        stepKey, source: { fromStep }, mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ sourceField: 'itemCode', targetField: 'code' }] },
      },
    })
    const split = (left: Action[], right: Action[]): Action => ({
      type: 'condition_branch', config: { ...branch(left).config, defaultBranch: { key: 'other', actions: right } },
    })
    const saved = (extra: Row = {}) => {
      const action = split([notify()], [{ type: 'call_connection', config: stamped('cfg_list', extra) }])
      return { execution_mode: 'workflow_job_v1', action_type: action.type, action_config: action.config, actions: [action] }
    }
    beforeEach(() => { vi.stubEnv(BRANCH_FLAG, 'true') })

    it('stamps the list and legacy pair, including the default, and derives local transform columns', async () => {
      const h = makeService()
      const forged = call('cfg_list', { stepKey: 'local', binding: { principalId: OUTSIDER, tenantId: 'wrong' }, output: { columns: ['wrong'] } })
      const action = split([forged, convert('clean', 'local'), use('clean')], [call()])
      for (const extra of [{}, { actions: null }]) {
        const rule = await h.create(body([action], { ...jobs, ...extra }))
        const row = h.rules.get(rule.id)!
        expect(row.action_config).toMatchObject({
          branches: [{ actions: [{ config: stamped('cfg_list', { stepKey: 'local' }) }, { config: { output: { columns: ['code'] } } }, { config: { binding: stamped().binding } }] }],
          defaultBranch: { actions: [{ config: stamped() }] },
        })
        if (row.actions) expect((row.actions as Action[])[0].config).toEqual(row.action_config)
      }
      expect(port.described).toHaveLength(6)
      expect(port.reads).toBe(0)
    })

    it('accepts an earlier top-level source in both branches, including a local source after it', async () => {
      await makeService().create(body([named('head'), split([convert('left', 'head'), use('left')], [use('head')]), use('head')], jobs))
    })

    it.each([
      ['after the branch', [branch([named('local')]), use('local')], /does not exist/],
      ['from another branch', [split([named('local')], [use('local')])], /does not exist/],
      ['from the default branch', [split([convert('left', 'local')], [named('local')])], /does not exist/],
      ['in a transform after the branch', [branch([named('local')]), convert('after', 'local')], /does not exist/],
      ['before its local source', [branch([use('next'), named('next')])], /earlier step/],
      ['before its top-level source', [branch([use('next')]), named('next')], /earlier step/],
      ['a duplicate in different branches', [split([named('x')], [named('x')])], /same stepKey/],
      ['a duplicate in an outer step', [named('x'), branch([named('x')])], /same stepKey/],
      ['a wait beside a branch read', [split([call()], [{ type: 'wait_for_callback', config: {} }])], /cannot share a rule/],
      ['a reference inside a notification', [branch([named('x'), notify({ text: '{{steps.x.output.count}}' })])], /only call_connection inputs/],
    ] as Array<[string, Action[], RegExp]>)('refuses %s before saving', async (_label, actions, why) => {
      const h = makeService()
      const error = await refusal(h, h.create(body(actions, jobs)))
      expect(error).toMatch(/^VALIDATION_ERROR: /)
      expect(error).toMatch(why)
      expect(CALL_CONNECTION_FORBIDDEN_CODES.has('VALIDATION_ERROR')).toBe(false)
    })

    it('rejects an invalid path in the default branch before describing the operation', async () => {
      const h = makeService()
      const invalid = { ...branch([notify()]).config, defaultBranch: { key: 'bad/key', actions: [call()] } }
      expect(await refusal(h, h.create(body([{ type: 'condition_branch', config: invalid }], jobs)))).toMatch(/^VALIDATION_ERROR: .*defaultBranch.key/)
      expect(port.described).toHaveLength(0)
    })

    it('counts the top, alternatives and default once for each of the two caps', async () => {
      const h = makeService()
      const reads = Array.from({ length: 6 }, () => call())
      const turns = Array.from({ length: 6 }, (_, i) => convert(`step${i}`, 'head'))
      await h.create(body([call(), split(reads, [call()])], jobs))
      await h.create(body([named('head'), split(turns, [named('tail')])], jobs))
      expect(await refusal(h, h.create(body([call(), split(reads, [call(), call()])], jobs)))).toContain('at most 8 call_connection')
      expect(await refusal(h, h.create(body([named('head'), split(turns, [named('tail'), named('extra')])], jobs)))).toContain('at most 8 named')
    })

    it('only accepts rowInput on the first top-level read and requires a predictable last producer for write-back', async () => {
      vi.stubEnv('INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED', 'true')
      const h = makeService()
      const picked = call('cfg_list', { rowInput: { columns: { n: 'fld_item' }, writeBack: { fld_item: 'name' } } })
      const off = { ...jobs, enabled: false }
      expect(await refusal(h, h.create(body([branch([picked])], off)))).toContain('first top-level')
      expect(await refusal(h, h.create(body([picked, split([notify()], [call()])], off)))).toContain('final top-level')
      expect(await refusal(h, h.create(body([picked, branch([call()]), call()], off)))).toContain('last read or convert step')
      await h.create(body([branch([call()]), picked, branch([call()]), call('cfg_keyed', { inputs: { key: '{{row.n}}' } })], off))
    })

    it.each([undefined, 'TRUE', ' true', '1', 'false'])('blocks save and enable with the switch %s, but permits disabling', async (value) => {
      vi.stubEnv(BRANCH_FLAG, value)
      const h = makeService()
      h.seed(saved())
      expect(CALL_CONNECTION_FORBIDDEN_CODES.has('BRANCH_STEPS_DISABLED')).toBe(true)
      expect(await refusal(h, h.create(body([branch([call()])], jobs)))).toMatch(/^BRANCH_STEPS_DISABLED: /)
      await h.patch({ enabled: false }, OUTSIDER)
      expect(await refusal(h, h.patch({ enabled: true }))).toMatch(/^BRANCH_STEPS_DISABLED: /)
      expect(port.described).toHaveLength(0)
    })

    it('rechecks switches, tenant, operation stamp and project sheet for reads only in the default branch', async () => {
      const h = makeService()
      const enable = () => refusal(h, h.patch({ enabled: true }))
      for (const extra of [{ binding: undefined }, { binding: { tenantId: TENANT, principalId: OUTSIDER } }]) {
        h.seed({ ...saved(extra), enabled: false })
        expect(await enable()).toMatch(/^CALL_CONNECTION_USER_UNAUTHORIZED: /)
      }
      h.seed({ ...saved({ output: { columns: ['old'] } }), enabled: false })
      expect(await enable()).toMatch(/^CALL_CONNECTION_RULE_OUTDATED: /)
      expect(await refusal(h, h.patch({ enabled: true }, OUTSIDER)), 'not told to someone without the read').toMatch(/^CALL_CONNECTION_USER_UNAUTHORIZED: /)
      expect(h.rules.get('atr_1')!.enabled).toBe(false)
      h.seed({ ...saved({ stepKey: 's' }), enabled: false })
      vi.stubEnv(OUTPUTS_FLAG, 'false')
      expect(await enable()).toMatch(/^STEP_OUTPUTS_DISABLED: /)
      vi.stubEnv(OUTPUTS_FLAG, 'true')
      vi.stubEnv(SCHEDULE_FLAG, 'false')
      expect(await enable()).toMatch(/^CALL_CONNECTION_SCHEDULE_DISABLED: /)
      vi.stubEnv(SCHEDULE_FLAG, 'true')
      const archived = makeService({ registeredTenant: null })
      archived.seed({ ...saved(), enabled: false })
      expect(await refusal(archived, archived.patch({ enabled: true }))).toContain('active registered project sheet')
      const foreign = { type: 'call_connection', config: stamped('cfg_list', { binding: { principalId: CREATOR, tenantId: 'tenant_2' } }) }
      h.seed({ ...saved(), actions: [...saved().actions, foreign] })
      expect(await enable()).toMatch(/^CALL_CONNECTION_USER_UNAUTHORIZED: /)
    })

    it.each([CREATOR, COLLEAGUE])('checks the default operation even when %s may read the top-level operation', async (denied) => {
      const h = makeService()
      const read = { type: 'call_connection', config: stamped() }
      const keyed = { type: 'call_connection', config: stamped('cfg_keyed', { inputs: { key: 'A' } }) }
      h.seed({ enabled: false, execution_mode: 'workflow_job_v1', actions: [read, split([notify()], [keyed])] })
      port.denyKeyedFor = denied
      const outdated = { ...read, config: stamped('cfg_list', { output: { columns: ['old'] } }) }
      h.seed({ enabled: false, execution_mode: 'workflow_job_v1', actions: [outdated, split([notify()], [keyed])] })
      expect(await refusal(h, h.patch({ enabled: true }, COLLEAGUE)), 'a missing right comes before an outdated read').toContain('CALL_CONNECTION_USER_UNAUTHORIZED')
      port.described.length = 0
      h.seed({ enabled: false, execution_mode: 'workflow_job_v1', actions: [read, split([notify()], [keyed])] })
      expect(await refusal(h, h.patch({ enabled: true }, COLLEAGUE))).toContain('CALL_CONNECTION_USER_UNAUTHORIZED')
      expect(port.described.filter(({ user }) => user === denied).map(({ configId }) => configId)).toEqual(['cfg_list', 'cfg_keyed'])
      expect(await refusal(h, h.patch({ actions: [read, split([notify()], [keyed])] }, COLLEAGUE))).toMatch(/UNAUTHORIZED|OPERATION_UNAVAILABLE/)
      expect(port.reads).toBe(0)
    })

    it('names a branch read that cannot be used to the creator alone', async () => {
      const h = makeService()
      h.seed({ ...saved(), enabled: false })
      port.refuse = 'system_inactive'
      expect(await refusal(h, h.patch({ enabled: true }))).toMatch(/^CALL_CONNECTION_OPERATION_UNAVAILABLE: actions\[0\]\.config\.defaultBranch\.actions\[0\]\.config\.operation .*\(system_inactive\)/)
      expect(await refusal(h, h.patch({ enabled: true }, COLLEAGUE))).toMatch(/^CALL_CONNECTION_USER_UNAUTHORIZED: /)
    })

    it('checks the onError switch for a branch-only read both at save and at enable', async () => {
      vi.stubEnv('INTEGRATION_AUTOMATION_STEP_ON_ERROR_ENABLED', 'false')
      const h = makeService()
      const keep = { onError: 'continue' }
      h.seed({ ...saved(keep), enabled: false })
      expect(await refusal(h, h.create(body([branch([call('cfg_list', keep)])], jobs)))).toContain('STEP_ON_ERROR_DISABLED')
      expect(await refusal(h, h.patch({ enabled: true }))).toContain('STEP_ON_ERROR_DISABLED')
    })

    it.each([CREATOR, COLLEAGUE])('denies an action edit, enable and retry if %s cannot read a branch operation', async (denied) => {
      const h = makeService()
      h.seed({ ...saved(), enabled: false })
      authority.authorized.delete(`${denied}@${TENANT}`)
      const edit = { ...jobs, actions: [split([notify()], [call()])] }
      expect(await refusal(h, h.patch(edit, COLLEAGUE))).toMatch(denied === CREATOR ? /principal_unauthorized/ : /CALL_CONNECTION_USER_UNAUTHORIZED/)
      expect(await refusal(h, h.patch({ enabled: true }, COLLEAGUE))).toMatch(/^CALL_CONNECTION_USER_UNAUTHORIZED: /)
      h.seed(saved())
      const service = h.service as unknown as { logService: { getById: () => Promise<unknown> }; queryFn: ReturnType<typeof vi.fn>; approvalBridgeService: unknown; executeRule: ReturnType<typeof vi.fn> }
      service.logService.getById = async () => ({
        id: 'axe_1', ruleId: 'atr_1', sheetId: SHEET, status: 'failed', triggeredBy: 'schedule', steps: [],
        triggeredAt: new Date().toISOString(), triggerEvent: { _triggeredBy: 'schedule' },
      })
      service.approvalBridgeService = { hasCreatedApprovalForAnyExecution: async () => false }
      service.executeRule = vi.fn(async () => ({ id: 'axe_2' }))
      const retry = () => h.service.retryExecution('axe_1', COLLEAGUE)
      expect(await retry()).toMatchObject({ status: 409, code: 'CALL_CONNECTION_USER_UNAUTHORIZED' })
      authority.authorized.add(`${denied}@${TENANT}`)
      vi.stubEnv(BRANCH_FLAG, 'false')
      expect(await retry()).toMatchObject({ status: 409, code: 'CALL_CONNECTION_RULE_NOT_RUNNABLE', message: expect.stringContaining('INTEGRATION_AUTOMATION_BRANCH_STEPS_ENABLED') })
      expect(service.executeRule).not.toHaveBeenCalled()
      expect(service.queryFn.mock.calls.some(([sql]) => /first_retry_attempted_at = NOW/.test(String(sql)))).toBe(false)
      vi.stubEnv(BRANCH_FLAG, 'true')
      await h.patch({ enabled: true }, COLLEAGUE)
      h.seed(saved({ onError: 'continue' }))
      vi.stubEnv('INTEGRATION_AUTOMATION_STEP_ON_ERROR_ENABLED', 'false')
      expect(await retry()).toMatchObject({ status: 409, code: 'CALL_CONNECTION_RULE_NOT_RUNNABLE', message: expect.stringContaining('INTEGRATION_AUTOMATION_STEP_ON_ERROR_ENABLED') })
      h.seed(saved())
      vi.stubEnv(STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV, 'false')
      expect(await retry()).toMatchObject({ status: 409, code: 'CALL_CONNECTION_RULE_NOT_RUNNABLE', message: expect.stringContaining('project-sheet registry') })
      vi.stubEnv(STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV, 'true')
      expect(await retry()).toMatchObject({ execution: { id: 'axe_2' } })
    })

    it('a shared read in a branch needs the grant it was saved with, but only from the rule creator', async () => {
      const h = makeService()
      const connection = { systemId: 'sys_1', grantId: SHARE.grantId }
      authority.authorized.add(`${SHARE.ownerId}@${TENANT}`)
      port.ownerId = SHARE.ownerId
      port.share = SHARE
      h.seed({ ...saved({ connection }), enabled: false })
      await h.patch({ enabled: true }, SHARE.ownerId)
      port.share = { ...SHARE, grantId: 'grant_2' }
      h.seed({ ...saved({ connection }), enabled: false })
      expect(await refusal(h, h.patch({ enabled: true }, SHARE.ownerId))).toMatch(/^CALL_CONNECTION_RULE_OUTDATED: /)
      const { actions } = h.rules.get('atr_1') as unknown as { actions: unknown }
      await h.patch({ enabled: true, actions } as never, SHARE.ownerId)
      expect(h.rules.get('atr_1')!.enabled, 'saving the steps again takes the new share').toBe(true)
      const stored = JSON.stringify(h.rules.get('atr_1'))
      expect(stored).toContain('grant_2')
      expect(stored).not.toContain(SHARE.grantId)
    })

    it('a rule that stays off can be renamed by anyone who may edit it, like one with a top-level read', async () => {
      const h = makeService()
      h.seed({ ...saved(), enabled: false })
      await h.patch({ name: 'renamed' }, OUTSIDER)
      expect(await refusal(h, h.patch({ enabled: true }, OUTSIDER))).toMatch(/^CALL_CONNECTION_USER_UNAUTHORIZED: /)
    })
  })

  it('not beside a step that suspends, at the top or in a branch', async () => {
    const h = makeService()
    const wait = { type: 'wait_for_callback', config: {} }
    for (const actions of [[call(), wait], [call(), branch([wait])]]) {
      expect(await refusal(h, h.create(body(actions, { executionMode: 'workflow_job_v1' })))).toContain('cannot share a rule')
    }
  })

  it('at most eight times', async () => {
    const h = makeService()
    await h.create(body(Array.from({ length: 8 }, () => call())))
    expect(await refusal(h, h.create(body(Array.from({ length: 9 }, () => call()))))).toContain('at most 8')
  })

  it('not with an action pair that names another kind than the list', async () => {
    const h = makeService()
    expect(await refusal(h, h.create(body([call()], { actionType: 'record_click', actionConfig: {} })))).toContain('must match the first action')
    expect(await refusal(h, h.create(body([notify()], { actionType: 'call_connection', actionConfig: call().config })))).toContain('must match the first action')
  })

  it.each([
    ['record.created', {}, 'only allowed on'],
    ['approval.completed', { templateId: 't' }, 'only allowed on'],
    ['approval.task_created', {}, 'only allowed on'],
    ['integration.run_finished', {}, 'only allowed on'],
    ['schedule.cron', { cron: '0 6 * * *' }, 'IANA'],
    ['schedule.cron', { cron: '* * * * *', timezone: 'UTC' }, '15 minutes'],
    ['schedule.cron', { cron: '0,14 6 * * *', timezone: 'UTC' }, '15 minutes'],
    ['schedule.cron', { cron: '0,50 0,23 * * *', timezone: 'UTC' }, '15 minutes'],
    ['schedule.interval', { intervalMs: 14 * 60_000 }, '15 minutes'],
  ])('not on %s %j', async (triggerType, triggerConfig, needle) => {
    const h = makeService()
    expect(await refusal(h, h.create(body([call()], { triggerType, triggerConfig })))).toContain(needle)
  })

  it.each([
    ['schedule.cron', { cron: '*/15 * * * *', timezone: 'UTC' }],
    ['schedule.cron', { expression: '0,45 0,23 * * *', timezone: 'UTC' }],
    ['schedule.interval', { intervalMinutes: 15 }],
  ])('on %s %j', async (triggerType, triggerConfig) => {
    await makeService().create(body([call()], { triggerType, triggerConfig }))
  })

  it('not with conditions; an empty group is none', async () => {
    const h = makeService()
    const conditions = { conjunction: 'AND', conditions: [{ fieldId: 'f', operator: 'equals', value: 'x' }] }
    expect(await refusal(h, h.create(body([call()], { conditions })))).toContain('cannot carry conditions')
    await h.create(body([call()], { conditions: { conjunction: 'AND', conditions: [] } }))
  })

  it('a trigger-only or conditions-only edit is held to the same rules', async () => {
    const h = makeService()
    h.seed()
    expect(await refusal(h, h.patch({ triggerConfig: { cron: '* * * * *', timezone: 'UTC' } }))).toContain('15 minutes')
    expect(await refusal(h, h.patch({ triggerType: 'schedule.interval', triggerConfig: { intervalMinutes: 5 } }))).toContain('15 minutes')
    expect(await refusal(h, h.patch({ conditions: { conjunction: 'AND', conditions: [{ fieldId: 'f', operator: 'equals', value: 'x' }] } }))).toContain('cannot carry conditions')
    await h.patch({ triggerType: 'schedule.interval', triggerConfig: { intervalMinutes: 20 } })
  })
})

describe('whose authority', () => {
  it.each([
    ['no tenant', { memberships: [] }, /^CALL_CONNECTION_CREATOR_ORG: .*none found/],
    ['two tenants', { memberships: [TENANT, 'tenant_2'] }, /^CALL_CONNECTION_CREATOR_ORG: .*several found/],
    ['a creator whose tenants cannot be read', { unreadable: /FROM user_orgs/ }, /^CALL_CONNECTION_CHECK_UNAVAILABLE: .*membership could not be read/],
    ['a sheet of another tenant', { registeredTenant: 'tenant_2' }, /^CALL_CONNECTION_SHEET_NOT_PROJECT: .*registered to the creator's tenant/],
    ['an ordinary sheet', { registeredTenant: null }, /^CALL_CONNECTION_SHEET_NOT_PROJECT: .*active registered project sheet/],
    ['a sheet whose registration cannot be read', { unreadable: /FROM integration_stock_prep_project_target/ }, /^CALL_CONNECTION_CHECK_UNAVAILABLE: .*registration could not be read/],
  ])('refuses %s', async (_label, options, refused) => {
    const h = makeService(options)
    expect(await refusal(h, h.create(body([call()])))).toMatch(refused)
    expect(port.described).toEqual([])
  })

  it('refuses a rule without a creator, and every sheet while there are no project sheets', async () => {
    const h = makeService()
    expect(await refusal(h, h.create(body([call()]), null))).toMatch(/^CALL_CONNECTION_CREATOR_ORG: /)
    vi.stubEnv(STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV, 'false')
    expect(await refusal(h, h.create(body([call()])))).toMatch(/^PROJECT_SHEETS_DISABLED: /)
  })

  it('refuses a creator the port refuses, naming only the closed reason', async () => {
    port.refuse = 'operation_not_approved'
    const h = makeService()
    expect(await refusal(h, h.create(body([call()])))).toMatch(/^CALL_CONNECTION_OPERATION_UNAVAILABLE: .*\(operation_not_approved\)/)
    clearConnectionCallPortForTest()
    expect(await refusal(h, h.create(body([call()])))).toContain('(port_inactive)')
  })

  it('refuses a creator without live authority before the port is asked', async () => {
    authority.authorized.clear()
    const h = makeService()
    expect(await refusal(h, h.create(body([call()])))).toContain('(principal_unauthorized)')
    authority.unavailable = true
    expect(await refusal(h, h.create(body([call()])))).toContain('(authority_unavailable)')
    expect(port.described).toEqual([])
  })

  it.each([
    ['switching on', { enabled: true }, { enabled: false }],
    ['a rename', { name: 'renamed' }, {}],
    ['a trigger edit', { triggerConfig: { cron: '0 7 * * *', timezone: 'UTC' } }, {}],
    ['an action edit', { actions: [call('cfg_keyed', { inputs: { key: 'A' } })], actionType: 'call_connection' }, {}],
  ])('%s of a rule left enabled needs the ACTING user to hold the read too', async (_label, request, seed) => {
    const h = makeService()
    h.seed(seed)
    for (const actor of [OUTSIDER, null]) {
      expect(await refusal(h, h.patch(request, actor))).toMatch(/^CALL_CONNECTION_USER_UNAUTHORIZED: /)
    }
    await h.patch(request, COLLEAGUE)
    expect(port.described.at(-1)!.user).toBe(COLLEAGUE)
  })

  it('tells the creator alone why a read of the stored rule cannot be used', async () => {
    const h = makeService()
    const enable = (actor: string) => refusal(h, h.patch({ enabled: true }, actor))
    port.refuse = 'system_inactive'
    h.seed({ enabled: false })
    expect(await enable(CREATOR)).toBe("CALL_CONNECTION_OPERATION_UNAVAILABLE: actions[0].config.operation cannot be used by the rule's creator (system_inactive); the rule was not saved")
    expect(await enable(COLLEAGUE)).toBe("CALL_CONNECTION_USER_UNAUTHORIZED: you cannot use one of this rule's connection operations yourself, or that could not be checked; nothing was saved or run")
    h.seed({ enabled: false, actions: null })
    expect(await enable(CREATOR)).toContain(': actionConfig.operation cannot be used')
    port.refuse = null
    port.denyKeyedFor = CREATOR
    h.seed({ enabled: false, actions: [stamped('cfg_list'), stamped('cfg_keyed', { inputs: { key: 'A' } })].map((config) => ({ type: 'call_connection', config })) })
    expect(await enable(CREATOR)).toContain(': actions[1].config.operation cannot be used')
    authority.unavailable = true
    expect(await enable(CREATOR)).toMatch(/^CALL_CONNECTION_OPERATION_UNAVAILABLE: .*\(authority_unavailable\)/)
    expect(await enable(COLLEAGUE)).toMatch(/^CALL_CONNECTION_USER_UNAUTHORIZED: /)
  })

  it('a rule can always be switched off, by anyone who may edit it, with everything else gone', async () => {
    authority.authorized.clear()
    clearConnectionCallPortForTest()
    vi.stubEnv(CALL_FLAG, 'false')
    const h = makeService()
    h.seed()
    await h.patch({ enabled: false }, OUTSIDER)
    expect(h.rules.get('atr_1')!.enabled).toBe(false)
    expect(await refusal(h, h.patch({ enabled: true }))).toMatch(/^CALL_CONNECTION_DISABLED: /)
  })

  it('switching off in the same request does not let an outsider rewrite the actions', async () => {
    const h = makeService()
    h.seed()
    const edit = { enabled: false, actions: [call('cfg_keyed', { inputs: { key: 'A' } })], actionType: 'call_connection' }
    expect(await refusal(h, h.patch(edit, OUTSIDER))).toMatch(/^CALL_CONNECTION_USER_UNAUTHORIZED: /)
    await h.patch(edit, COLLEAGUE)
    expect(h.rules.get('atr_1')!.enabled).toBe(false)
  })

  it('switching on asks again what may have changed since the save', async () => {
    const named = stamped('cfg_list', { stepKey: 'orders' })
    const seed = { enabled: false, action_config: named, actions: [{ type: 'call_connection', config: named }] }
    const h = makeService()
    h.seed(seed)
    vi.stubEnv(OUTPUTS_FLAG, 'false')
    expect(await refusal(h, h.patch({ enabled: true }))).toMatch(/^STEP_OUTPUTS_DISABLED: /)
    vi.stubEnv(OUTPUTS_FLAG, 'true')
    await h.patch({ enabled: true })
    const archived = makeService({ registeredTenant: null })
    archived.seed(seed)
    expect(await refusal(archived, archived.patch({ enabled: true }))).toMatch(/^CALL_CONNECTION_SHEET_NOT_PROJECT: .*active registered project sheet/)
    const unreadable = makeService({ unreadable: /FROM integration_stock_prep_project_target/ })
    unreadable.seed(seed)
    expect(await refusal(unreadable, unreadable.patch({ enabled: true }))).toMatch(/^CALL_CONNECTION_CHECK_UNAVAILABLE: /)
  })

  it.each([undefined, 'TRUE', ' true', '1'])('while scheduled reads are off (%s), such a rule is stored switched off only', async (value) => {
    vi.stubEnv(SCHEDULE_FLAG, value)
    const h = makeService()
    expect(await refusal(h, h.create(body([call()])))).toMatch(/^CALL_CONNECTION_SCHEDULE_DISABLED: /)
    expect(await refusal(h, h.create(body([call()], { enabled: true })))).toMatch(/^CALL_CONNECTION_SCHEDULE_DISABLED: /)
    const rule = await h.create(body([call()], { enabled: false }))
    expect(h.rules.get(rule.id)!.enabled).toBe(false)
    await h.create(body([notify({})]))
    h.seed({ action_type: 'record_click', action_config: {}, actions: [notify({})] })
    await h.patch({ name: 'a rule that reads nothing stays on' })
    h.seed({ enabled: false })
    await h.patch({ name: 'renamed' })
    expect(await refusal(h, h.patch({ enabled: true }))).toMatch(/^CALL_CONNECTION_SCHEDULE_DISABLED: /)
    h.seed()
    expect(await refusal(h, h.patch({ name: 'renamed' })), 'a rule already on').toMatch(/^CALL_CONNECTION_SCHEDULE_DISABLED: /)
    await h.patch({ enabled: false })
    expect(h.rules.get('atr_1')!.enabled).toBe(false)
  })

  it('a new pair without the list is refused, not dropped', async () => {
    const h = makeService()
    h.seed()
    expect(await refusal(h, h.patch({ actionConfig: call('cfg_keyed', { inputs: { key: 'A' } }).config }))).toContain('send actions together')
    h.seed({ actions: null })
    await h.patch({ actionConfig: call('cfg_keyed', { inputs: { key: 'A' } }).config })
    expect(h.rules.get('atr_1')!.action_config).toEqual(stamped('cfg_keyed', { inputs: { key: 'A' } }))
  })

  it('only a call_connection step can carry a stepKey', async () => {
    const h = makeService()
    expect(await refusal(h, h.create(body([call('cfg_list', { stepKey: 'a' }), notify({ stepKey: 'a' })])))).toContain('only a call_connection or transform_records step can carry a stepKey')
  })

  it('a workspace id may hold spaces and non-ASCII letters, not control characters', async () => {
    const h = makeService()
    const at = (workspaceId: string) => call('cfg_list', { operation: { kind: 'read_source_config', configId: 'cfg_list', workspaceId } })
    await h.create(body([at('\u4e00\u53f7 \u5de5\u4f5c\u533a')]))
    expect(port.described[0].workspaceId).toBe('\u4e00\u53f7 \u5de5\u4f5c\u533a')
    for (const bad of ['a\nb', '', ' a']) expect(await refusal(h, h.create(body([at(bad)])))).toContain('workspaceId must be an identifier')
  })

  it('a stored config without its binding cannot be left enabled', async () => {
    const h = makeService()
    const { binding: _binding, ...unbound } = stamped()
    h.seed({ actions: [{ type: 'call_connection', config: unbound }], action_config: unbound })
    expect(await refusal(h, h.patch({ name: 'renamed' }))).toMatch(/^CALL_CONNECTION_USER_UNAUTHORIZED: /)
  })

  it('a retry needs the retrying administrator to hold the read, before the one-time marker is spent', async () => {
    const h = makeService()
    h.seed()
    const internals = h.service as unknown as { logService: { getById: (id: string) => Promise<unknown> }; queryFn: ReturnType<typeof vi.fn>; approvalBridgeService: unknown; executeRule: ReturnType<typeof vi.fn> }
    internals.logService.getById = async () => ({
      id: 'axe_1', ruleId: 'atr_1', sheetId: SHEET, status: 'failed', triggeredBy: 'schedule', steps: [],
      triggeredAt: new Date().toISOString(), triggerEvent: { _triggeredBy: 'schedule' },
    })
    internals.approvalBridgeService = { hasCreatedApprovalForAnyExecution: async () => false }
    internals.executeRule = vi.fn(async () => ({ id: 'axe_2' }))
    const spent = () => internals.queryFn.mock.calls.filter(([sql]) => /first_retry_attempted_at = NOW/.test(String(sql))).length
    const unauthorized = { status: 409, code: 'CALL_CONNECTION_USER_UNAUTHORIZED', message: "you cannot use one of this rule's connection operations yourself, or that could not be checked; nothing was saved or run" }
    expect(await h.service.retryExecution('axe_1', OUTSIDER)).toEqual(unauthorized)
    port.refuse = 'system_inactive'
    expect(await h.service.retryExecution('axe_1', CREATOR), 'a save tells the creator more').toEqual(unauthorized)
    port.refuse = null
    vi.stubEnv(CALL_FLAG, 'false')
    expect(await h.service.retryExecution('axe_1', COLLEAGUE)).toMatchObject({ status: 409, code: 'CALL_CONNECTION_DISABLED' })
    vi.stubEnv(CALL_FLAG, 'true')
    vi.stubEnv(SCHEDULE_FLAG, 'false')
    expect(await h.service.retryExecution('axe_1', COLLEAGUE)).toMatchObject({ status: 409, code: 'CALL_CONNECTION_SCHEDULE_DISABLED' })
    vi.stubEnv(SCHEDULE_FLAG, 'true')
    expect(spent()).toBe(0)
    expect(internals.executeRule).not.toHaveBeenCalled()
    expect(await h.service.retryExecution('axe_1', COLLEAGUE)).toMatchObject({ execution: { id: 'axe_2' } })
    expect(spent()).toBe(1)
  })
})

describe('running it', () => {
  it('a saved rule whose right to read cannot be checked fails at the step and runs nothing after it', async () => {
    const h = makeService()
    const rule = await h.create(body([call(), notify()]))
    port.described = []
    authority.authorized.clear()
    const { toExecutorRule } = await import('../../src/multitable/automation-service')
    const execution = await h.service.executeRule(toExecutorRule((await h.service.getRule(rule.id))!), { _triggeredBy: 'schedule' })
    expect(execution.steps.map(({ actionType, status, error }) => [actionType, status, error])).toEqual([
      ['call_connection', 'failed', 'skipped(principal_unauthorized)'], ['record_click', 'skipped', undefined],
    ])
    expect(port).toMatchObject({ described: [], reads: 0 })
  })

  it('a test run cannot fire it for real', () => {
    expect(realFireTestRunEligibility([call()])).toEqual({ ok: false, code: 'TEST_RUN_ACTION_UNSUPPORTED' })
  })
})
