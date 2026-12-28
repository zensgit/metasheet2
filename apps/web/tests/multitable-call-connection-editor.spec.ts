/**
 * iPaaS S3-b1 — rule-editor support for call_connection (读取外部连接).
 *
 * One assertion group per task-card requirement. Synthetic rows only; the only host string is
 * example.test, and it must never be rendered. The byte parity with the server lives in
 * packages/core-backend/tests/unit/automation-call-connection-web-parity.test.ts.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive } from 'vue'
import ElementPlus from 'element-plus'

import MetaAutomationRuleEditor from '../src/multitable/components/MetaAutomationRuleEditor.vue'
import MetaAutomationCallConnectionConfig from '../src/multitable/components/MetaAutomationCallConnectionConfig.vue'
import { ReadSourceApiError } from '../src/services/integration/readSourceConfigs'
import { buildAutomationFlow } from '../src/multitable/automationFlowView'
import {
  CALL_CONNECTION_MAX_STEPS,
  validateCallConnectionConditions,
  validateCallConnectionPlacement,
} from '../src/multitable/callConnectionAuthoring'
import { BRANCH_AUTHORABLE_ACTION_TYPES, CONDITION_BRANCH_AUTHORABLE_ACTION_TYPES } from '../src/multitable/utils/conditionBranchAuthoring'
import { automationLabel, callConnectionBlockText } from '../src/multitable/utils/meta-automation-labels'
import { useLocale } from '../src/composables/useLocale'
import type { AutomationRule } from '../src/multitable/types'
import { epOptions, epSelectValue, epSetSelect } from './helpers/epControls'

const listReads = vi.hoisted(() => vi.fn())
const listSystems = vi.hoisted(() => vi.fn())
const listFullSystems = vi.hoisted(() => vi.fn())
const flagState = vi.hoisted(() => ({
  integrationAutomationCallConnection: false as boolean,
  automationStepOutputs: false as boolean,
  integrationAutomationRowWriteBack: false,
  integrationAutomationRowFill: false,
  integrationAutomationCallConnectionSchedule: true as boolean,
}))

vi.mock('../src/stores/featureFlags', () => ({
  useFeatureFlags: () => ({
    hasFeature: (feature: string) => flagState[feature as keyof typeof flagState] === true,
  }),
}))

vi.mock('../src/services/integration/readSourceConfigs', async () => {
  const actual = await vi.importActual<typeof import('../src/services/integration/readSourceConfigs')>(
    '../src/services/integration/readSourceConfigs',
  )
  return {
    ...actual,
    // Through the client's own row reader: a field it drops is one the panel never gets.
    listReadSourceConfigs: async (...args: unknown[]) => (await listReads(...args) as unknown[]).flatMap((row) => actual.normalizeReadSourceConfigRow(row) ?? []),
  }
})

vi.mock('../src/services/integration/workbench', async () => {
  const actual = await vi.importActual<typeof import('../src/services/integration/workbench')>(
    '../src/services/integration/workbench',
  )
  return {
    ...actual,
    listAutomationConnections: listSystems,
    listWorkbenchExternalSystems: listFullSystems,
  }
})

const fields = [{ id: 'fld_name', name: 'Name', type: 'string' }]

const ORDERS = {
  id: 'cfg_orders',
  systemId: 'sys_sql',
  object: '销售订单',
  mode: 'single_record',
  status: 'approved',
  workspaceId: 'ws_1',
  config: {
    keyField: 'orderNo',
    fieldMap: [
      { target: 'orderNo' },
      { target: 'qty' },
      { target: 'bad-name' },
      { target: 'constructor' },
    ],
  },
}
const LINES = {
  id: 'cfg_lines',
  systemId: 'sys_sql',
  object: '订单行',
  mode: 'list_page',
  status: 'approved',
  config: { keyField: null, fieldMap: [{ target: 'lineNo' }] },
}
const PAGES = {
  id: 'cfg_pages',
  systemId: 'sys_sql',
  object: '单据页',
  mode: 'list_page',
  status: 'approved',
  workspaceId: '',
  config: { keyField: 'billNo', fieldMap: [{ target: 'billNo' }] },
}
const SHARED = {
  id: 'cfg_shared',
  systemId: 'sys_shared',
  object: '共享订单',
  mode: 'single_record',
  status: 'approved',
  workspaceId: 'ws_1',
  config: { keyField: 'orderNo', fieldMap: [{ target: 'orderNo' }] },
}
const NONE = { id: 'cfg_none', systemId: 'sys_none', object: '未共享读取', mode: 'single_record', status: 'approved' }
const UNKNOWN_ACCESS = { id: 'cfg_unknown_access', systemId: 'sys_unknown_access', object: '未知权限读取', mode: 'single_record', status: 'approved' }
const UNKNOWN = { id: 'cfg_unknown', systemId: 'sys_missing', object: '未知来源', mode: 'single_record', status: 'approved' }
const PROBE = { id: 'cfg_probe', systemId: 'sys_sql', object: '探测读取', mode: 'probe', status: 'approved' }
const DRAFT = { id: 'cfg_draft', systemId: 'sys_sql', object: '草稿读取', mode: 'single_record', status: 'draft' }

const SYSTEMS = [
  { id: 'sys_sql', access: 'own' },
  { id: 'sys_shared', access: 'shared' },
  { id: 'sys_none', access: 'none' },
  { id: 'sys_unknown_access', access: 'future_access' },
]

const READS = [ORDERS, LINES, PAGES, SHARED, NONE, UNKNOWN_ACCESS, UNKNOWN, PROBE, DRAFT]

function client() {
  return {
    listDingTalkGroups: vi.fn(async () => []),
    listApprovalTemplates: vi.fn(async () => ({ data: [], total: 0 })),
    listSheets: vi.fn(async () => ({ sheets: [] })),
    listFields: vi.fn(async () => ({ fields })),
    listFormShareCandidates: vi.fn(async () => ({ items: [], total: 0, limit: 8, query: '' })),
  }
}

function storedCall(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    operation: { kind: 'read_source_config', configId: 'cfg_orders', workspaceId: 'ws_1' },
    inputs: { key: 'SO-100' },
    contentKey: 'ck_orders',
    rowSource: 'raw_containers',
    connection: { systemId: 'sys_sql' },
    output: { columns: ['orderNo', 'qty'] },
    binding: { principalId: 'principal_1', tenantId: 'tenant_1' },
    stepKey: 'orders',
    ...over,
  }
}

function rule(overrides: Partial<AutomationRule> = {}): AutomationRule {
  const actions = overrides.actions ?? [{ type: 'call_connection', config: storedCall() }]
  return {
    id: 'rule_cc',
    sheetId: 'sheet_1',
    name: '读取订单',
    triggerType: 'schedule.cron',
    triggerConfig: { cron: '0 * * * *', timezone: 'Asia/Shanghai' },
    actionType: actions[0]?.type ?? 'call_connection',
    actionConfig: actions[0]?.config ?? {},
    enabled: true,
    ...overrides,
    actions,
  } as AutomationRule
}

const mounted: Array<{ unmount: () => void }> = []

function closeEditor(app: { unmount: () => void }) {
  const index = mounted.indexOf(app)
  if (index >= 0) mounted.splice(index, 1)
  app.unmount()
}

function mountEditor(props: Record<string, unknown>) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createApp({
    render: () => h(MetaAutomationRuleEditor, reactive({ visible: true, sheetId: 'sheet_1', fields, client: client(), ...props })),
  })
  app.use(ElementPlus)
  app.mount(container)
  mounted.push(app)
  return { container, app }
}

function flush() {
  return new Promise<void>((done) => setTimeout(done, 0)).then(() => nextTick())
}

function q(root: ParentNode, selector: string): HTMLElement | null {
  return root.querySelector(selector) as HTMLElement | null
}

/** Element Plus puts fallthrough attrs on the native input, so the field may be the input itself. */
function fieldInput(root: ParentNode, field: string): HTMLInputElement {
  const found = root.querySelector(`[data-field="${field}"]`)
  if (found instanceof HTMLInputElement) return found
  const nested = found?.querySelector('input')
  if (nested instanceof HTMLInputElement) return nested
  throw new Error(`input ${field} missing`)
}

function row(container: ParentNode, index: number): HTMLElement {
  const found = q(container, `[data-action-index="${index}"]`)
  if (!found) throw new Error(`action row ${index} missing`)
  return found
}

function actionTypeOptions(container: ParentNode, index = 0): string[] {
  const select = row(container, index).querySelector('.meta-rule-editor__action-header .el-select')
  return select ? epOptions(select).map((opt) => opt.value) : []
}

function blockText(container: ParentNode, key: string): string {
  return q(container, `[data-action="save-block-reason"][data-reason-key="${key}"]`)?.textContent?.trim() ?? ''
}

function blockKeys(container: ParentNode): string[] {
  return [...container.querySelectorAll('[data-action="save-block-reason"]')].map((el) => el.getAttribute('data-reason-key') ?? '')
}

/** `done: false` is a name still being typed; a browser says `change` when the box is left. */
function setInput(root: ParentNode, selector: string, value: string, done = true) {
  const el = root.querySelector(`${selector} input, input${selector}`) as HTMLInputElement | null
  if (!el) throw new Error(`input ${selector} missing`)
  el.value = value
  el.dispatchEvent(new Event('input', { bubbles: true }))
  if (done) el.dispatchEvent(new Event('change', { bubbles: true }))
}

function panel(container: ParentNode, index = 0): HTMLElement {
  const found = row(container, index).querySelector('[data-action-config="call_connection"]') as HTMLElement | null
  if (!found) throw new Error(`call_connection panel ${index} missing`)
  return found
}

async function save(container: ParentNode, saved: ReturnType<typeof vi.fn>) {
  const btn = q(container, '[data-action="save"]') as HTMLButtonElement
  expect(btn.disabled, blockKeys(container).join(',') + (q(container, '[data-field="saveBlockReasons"]')?.textContent ?? '')).toBe(false)
  btn.click()
  await flush()
  expect(saved).toHaveBeenCalledTimes(1)
  return saved.mock.calls[0][0] as Record<string, unknown>
}

// Several cases mount the whole editor more than once.
vi.setConfig({ testTimeout: 20000 })

describe('call_connection rule editor', () => {
  beforeEach(() => {
    flagState.integrationAutomationCallConnection = false
    flagState.automationStepOutputs = false
    flagState.integrationAutomationRowWriteBack = false
    flagState.integrationAutomationRowFill = false
    listReads.mockReset()
    listSystems.mockReset()
    listFullSystems.mockReset()
    listReads.mockResolvedValue([])
    listSystems.mockResolvedValue([])
    useLocale().setLocale('zh-CN')
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  })

  afterEach(() => {
    for (const app of mounted.splice(0)) app.unmount()
    document.body.innerHTML = ''
    useLocale().setLocale('en')
  })

  it('req 1: switch off hides the action, and a loaded one stays whole, read-only, and unsavable', async () => {
    const fresh = mountEditor({
      rule: rule({
        actions: [{ type: 'send_notification', config: { userIds: ['user_1'], message: 'hi' } }],
        actionType: 'send_notification',
        actionConfig: { userIds: ['user_1'], message: 'hi' },
      }),
    })
    await flush()
    expect(actionTypeOptions(fresh.container)).not.toContain('call_connection')

    flagState.automationStepOutputs = true
    const saved = vi.fn()
    const loaded = mountEditor({ rule: rule(), onSave: saved })
    await flush()
    expect(actionTypeOptions(loaded.container)).toContain('call_connection')
    const box = panel(loaded.container)
    expect(box.querySelector('[data-field="callConnectionDisabled"]')?.getAttribute('role')).toBe('status')
    expect(box.querySelector('[data-field="callConnectionDisabled"]')?.textContent?.trim())
      .toBe('本部署没有开启「读取外部连接」。这条规则里的动作会原样显示，但不能保存。')
    expect(fieldInput(box, 'callConnectionKey').value).toBe('SO-100')
    expect(fieldInput(box, 'callConnectionStepKey').value).toBe('orders')
    const readSelect = box.querySelector('[data-field="callConnectionRead"]')
    expect(readSelect).not.toBeNull()
    expect(fieldInput(box, 'callConnectionKey').disabled).toBe(true)
    expect(fieldInput(box, 'callConnectionStepKey').disabled).toBe(true)
    const saveBtn = q(loaded.container, '[data-action="save"]') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)
    expect(blockText(loaded.container, 'callConnection:switch')).toContain('本部署没有开启「读取外部连接」')
    saveBtn.click()
    await flush()
    expect(saved).not.toHaveBeenCalled()
    expect(fieldInput(box, 'callConnectionKey').value).toBe('SO-100')
    expect(fieldInput(box, 'callConnectionStepKey').value).toBe('orders')
  })

  it('says first of all which sheets such a rule can be on', async () => {
    flagState.integrationAutomationCallConnection = true
    const { container } = mountEditor({ rule: rule({ actions: [{ type: 'call_connection', config: {} }] }) })
    await flush()
    const first = () => panel(container).firstElementChild?.textContent?.trim()
    expect(first()).toBe('带读取步骤的规则只能放在本组织已登记、在用的项目表上。')
    useLocale().setLocale('en')
    await flush()
    expect(first()).toBe('A rule with a read step can only be on a registered, active project sheet of this organization.')
  })

  it('req 2: groups own and shared reads and keeps only missing connections unmatched', async () => {
    listReads.mockResolvedValue(READS)
    listSystems.mockResolvedValue(SYSTEMS)
    const { container } = mountEditor({ rule: rule({ actions: [{ type: 'call_connection', config: storedCall({ stepKey: undefined, inputs: {} }) }] }) })
    await flush()
    expect(listFullSystems).not.toHaveBeenCalled()
    expect(listReads).toHaveBeenCalledWith({ workspaceId: null }, { status: 'approved', all: true })
    expect(listSystems).toHaveBeenCalledWith({ workspaceId: null })
    const options = epOptions(panel(container).querySelector('[data-field="callConnectionRead"]'))
    expect(options.map((opt) => ({
      value: opt.value,
      label: opt.textContent?.replace(/\s+/g, ' ').trim(),
      group: opt.el.closest('[data-access-group]')?.getAttribute('data-access-group'),
    }))).toEqual([
      { value: 'cfg_orders', label: '销售订单 · 单条', group: 'own' },
      { value: 'cfg_lines', label: '订单行 · 列表', group: 'own' },
      { value: 'cfg_pages', label: '单据页 · 列表', group: 'own' },
      { value: 'cfg_shared', label: '共享订单 · 单条', group: 'shared' },
    ])
    expect([
      options[0].el.closest('[data-access-group]')?.textContent?.includes('我的连接'),
      options[3].el.closest('[data-access-group]')?.textContent?.includes('他人共享'),
    ]).toEqual([true, true])
    const text = panel(container).textContent ?? ''
    for (const hidden of ['cfg_orders', 'cfg_lines', 'cfg_unknown', 'cfg_probe', 'cfg_draft', 'sys_sql', 'ws_1', '未知来源', '探测读取', '草稿读取']) {
      expect(text, hidden).not.toContain(hidden)
    }
    expect(q(container, '[data-field="callConnectionUnlisted"]')?.getAttribute('role')).toBe('status')
    expect(q(container, '[data-field="callConnectionUnlisted"]')?.textContent?.trim())
      .toBe('有 1 条已批准的读取找不到对应连接，没有列出来。')
  })

  it('tells reads of the same table apart by connection and version, leaving out what is not known', async () => {
    listReads.mockResolvedValue([
      { ...ORDERS, version: 1 },
      { ...ORDERS, id: 'cfg_orders_2', version: 2 },
      { ...SHARED, object: ORDERS.object, version: 1 },
      { ...LINES, systemId: 'sys_unnamed' },
    ])
    listSystems.mockResolvedValue([
      { id: 'sys_sql', access: 'own', name: '总部库' },
      { id: 'sys_unnamed', access: 'own' },
      { id: 'sys_shared', access: 'shared', name: '分厂库' },
    ])
    const { container } = mountEditor({ rule: rule() })
    await flush()
    expect(epOptions(panel(container).querySelector('[data-field="callConnectionRead"]')).map((opt) => opt.textContent)).toEqual([
      '总部库 · 销售订单 · 单条 · v1',
      '总部库 · 销售订单 · 单条 · v2',
      '订单行 · 列表',
      '分厂库 · 销售订单 · 单条 · v1',
    ])
  })

  it('none reads are not options, are counted, and do not hide the only non-empty group name', async () => {
    listReads.mockResolvedValue([ORDERS, NONE])
    listSystems.mockResolvedValue([{ id: 'sys_sql', access: 'own' }, { id: 'sys_none', access: 'none' }])
    const { container } = mountEditor({ rule: rule() })
    await flush()
    const options = epOptions(panel(container).querySelector('[data-field="callConnectionRead"]'))
    expect({
      values: options.map((opt) => opt.value),
      ownGroupNamed: options[0]?.el.closest('[data-access-group]')?.textContent?.includes('我的连接'),
      unshared: q(container, '[data-field="callConnectionUnshared"]')?.textContent?.trim(),
    }).toEqual({
      values: ['cfg_orders'],
      ownGroupNamed: true,
      unshared: '有 1 条读取用的是他人的连接，目前没有可用的共享，没有列出来。',
    })
  })

  it('an unrecognized access fails closed as an unshared read', async () => {
    listReads.mockResolvedValue([ORDERS, UNKNOWN_ACCESS])
    listSystems.mockResolvedValue([{ id: 'sys_sql', access: 'own' }, { id: 'sys_unknown_access', access: 'future_access' }])
    const { container } = mountEditor({ rule: rule() })
    await flush()
    const options = epOptions(panel(container).querySelector('[data-field="callConnectionRead"]'))
    expect({
      values: options.map((opt) => opt.value),
      unshared: q(container, '[data-field="callConnectionUnshared"]')?.textContent?.trim(),
    }).toEqual({
      values: ['cfg_orders'],
      unshared: '有 1 条读取用的是他人的连接，目前没有可用的共享，没有列出来。',
    })
  })

  it('shows the owner-account explanation only for a shared read, in both locales', async () => {
    flagState.integrationAutomationCallConnection = true
    listReads.mockResolvedValue([ORDERS, SHARED])
    listSystems.mockResolvedValue([{ id: 'sys_sql', access: 'own' }, { id: 'sys_shared', access: 'shared' }])
    const { container } = mountEditor({ rule: rule() })
    await flush()
    const box = panel(container)
    const ownNote = box.querySelector('[data-field="callConnectionSharedReadNote"]')?.textContent ?? null
    epSetSelect(box.querySelector('[data-field="callConnectionRead"]'), 'cfg_shared')
    await flush()
    const zhNote = box.querySelector('[data-field="callConnectionSharedReadNote"]')?.textContent?.trim()
    useLocale().setLocale('en')
    await flush()
    const enNote = box.querySelector('[data-field="callConnectionSharedReadNote"]')?.textContent?.trim()
    epSetSelect(box.querySelector('[data-field="callConnectionRead"]'), 'cfg_orders')
    await flush()
    expect({
      ownNote,
      zhNote,
      enNote,
      ownNoteAfterSwitchingBack: box.querySelector('[data-field="callConnectionSharedReadNote"]')?.textContent ?? null,
    }).toEqual({
      ownNote: null,
      zhNote: '读取时使用连接所有者的数据库账号。规则的创建人不是连接所有者时，对方取消共享后这条规则会停止。',
      enNote: 'Reads use the connection owner\'s database account. If the rule was created by someone else, it stops when the owner stops sharing the connection.',
      ownNoteAfterSwitchingBack: null,
    })
  })

  it('counts reads on a switched-off connection apart, and says nothing of kinds no step can read', async () => {
    flagState.integrationAutomationCallConnection = true
    listReads.mockResolvedValue([ORDERS, SHARED])
    listSystems.mockResolvedValue([{ id: 'sys_sql', access: 'inactive' }, { id: 'sys_shared', access: 'unsupported' }])
    const { container } = mountEditor({ rule: rule({ actions: [{ type: 'call_connection', config: storedCall({}) }] }) })
    await flush()
    const text = (field: string) => q(container, `[data-field="${field}"]`)?.textContent?.trim()
    expect(text('callConnectionInactive')).toBe('有 1 条读取的连接已停用，没有列出来。')
    expect(['callConnectionUnshared', 'callConnectionUnlisted', 'callConnectionListEmpty'].map(text)).toEqual([undefined, undefined, undefined])
    expect(epOptions(panel(container).querySelector('[data-field="callConnectionRead"]')).map((opt) => opt.value)).toEqual(['cfg_orders'])
  })

  it('keeps the saved read id and name when its connection becomes none', async () => {
    listReads.mockResolvedValue([{ ...ORDERS, version: 3 }])
    listSystems.mockResolvedValue([{ id: 'sys_sql', access: 'none' }])
    const config = reactive({
      ccConfigId: 'cfg_orders',
      ccWorkspaceId: 'ws_1',
      ccObjectLabel: '',
      ccMode: 'single_record',
      ccKeyMode: 'literal',
      ccKey: 'SO-100',
      ccStepKey: 'orders',
      ccStepKeyApplied: 'orders',
      ccNeedsKey: true,
      ccColumns: ['orderNo', 'qty'],
      ccRowColumns: [],
      ccColumnsKnown: true,
    })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp({
      render: () => h(MetaAutomationCallConnectionConfig, {
        config,
        readOnly: false,
        stepOutputsOn: true,
        scheduledReadsOn: true,
        takenNames: [],
        earlierSteps: [],
        isZh: true,
        fields,
        rowInputOn: true,
        isFirstRead: true,
        writeBackOn: false,
        rowFillOn: false,
        resultColumns: ['orderNo', 'qty'],
        mergedColumns: [],
        sharedRowColumns: [],
      }),
    })
    app.use(ElementPlus)
    app.mount(container)
    mounted.push(app)
    await flush()
    const select = container.querySelector('[data-field="callConnectionRead"]')
    expect({
      configId: config.ccConfigId,
      selected: epSelectValue(select),
      label: epOptions(select).find((opt) => opt.value === 'cfg_orders')?.textContent,
    }).toEqual({ configId: 'cfg_orders', selected: 'cfg_orders', label: '销售订单 · 单条 · v3' })
  })

  it('req 3: a 403 is a status sentence and keeps the selection; other failures can be retried', async () => {
    listReads.mockRejectedValue(new ReadSourceApiError(403, 'FORBIDDEN', 'not_allowed'))
    listSystems.mockRejectedValue(new Error('systems down.example.test'))
    const zh = mountEditor({ rule: rule() })
    await flush()
    const forbidden = panel(zh.container).querySelector('[data-field="callConnectionListForbidden"]')
    expect(forbidden?.getAttribute('role')).toBe('status')
    expect(forbidden?.textContent?.trim()).toBe('你看不到读取配置，请联系集成管理员。')
    expect(panel(zh.container).querySelector('[role="alert"]')).toBeNull()
    expect(panel(zh.container).textContent).not.toContain('cfg_orders')
    expect(panel(zh.container).textContent).not.toContain('读取源接口请求失败')
    expect(panel(zh.container).textContent).not.toContain('example.test')
    expect(fieldInput(panel(zh.container), 'callConnectionKey').value).toBe('SO-100')

    useLocale().setLocale('en')
    const en = mountEditor({ rule: rule() })
    await flush()
    expect(panel(en.container).querySelector('[data-field="callConnectionListForbidden"]')?.textContent?.trim())
      .toBe('You cannot see read configurations. Ask an integration administrator.')
    expect(panel(en.container).querySelector('[data-field="callConnectionListError"]')).toBeNull()

    useLocale().setLocale('zh-CN')
    listReads.mockRejectedValue(new Error('list down.example.test'))
    listSystems.mockResolvedValue(SYSTEMS)
    const failed = mountEditor({ rule: rule() })
    await flush()
    const alert = panel(failed.container).querySelector('[data-field="callConnectionListError"]')
    expect(alert?.getAttribute('role')).toBe('alert')
    expect(alert?.textContent).toContain('读取列表暂时没取到')
    expect(alert?.textContent).not.toContain('example.test')
    expect(panel(failed.container).querySelector('[data-field="callConnectionListForbidden"]')).toBeNull()
    expect(fieldInput(panel(failed.container), 'callConnectionKey').value).toBe('SO-100')

    listReads.mockResolvedValue([ORDERS])
    ;(panel(failed.container).querySelector('[data-field="callConnectionRetry"]') as HTMLButtonElement).click()
    await flush()
    expect(panel(failed.container).querySelector('[data-field="callConnectionListError"]')).toBeNull()
    expect(epOptions(panel(failed.container).querySelector('[data-field="callConnectionRead"]')).some((opt) => opt.textContent?.includes('销售订单'))).toBe(true)

    listReads.mockResolvedValue(READS)
    listSystems.mockRejectedValue(new Error('systems down.example.test'))
    const systemsDown = mountEditor({ rule: rule({ actions: [{ type: 'call_connection', config: storedCall({ inputs: {} }) }] }) })
    await flush()
    expect(panel(systemsDown.container).querySelector('[data-field="callConnectionListError"]')?.getAttribute('role')).toBe('alert')
    expect(panel(systemsDown.container).querySelector('[data-field="callConnectionUnlisted"]')).toBeNull()
    expect(panel(systemsDown.container).textContent).not.toContain('example.test')
  })

  it('a 503 from the automation connection view uses the existing error and retry', async () => {
    listReads.mockResolvedValue([ORDERS])
    listSystems.mockRejectedValueOnce(Object.assign(new Error('unavailable.example.test'), { status: 503 }))
    const { container } = mountEditor({ rule: rule() })
    await flush()
    const alert = panel(container).querySelector('[data-field="callConnectionListError"]')
    const failure = {
      role: alert?.getAttribute('role'),
      message: alert?.textContent?.includes('读取列表暂时没取到'),
      retry: Boolean(alert?.querySelector('[data-field="callConnectionRetry"]')),
      leakedHost: alert?.textContent?.includes('example.test'),
    }
    listSystems.mockResolvedValue([{ id: 'sys_sql', access: 'own' }])
    ;(alert?.querySelector('[data-field="callConnectionRetry"]') as HTMLButtonElement | null)?.click()
    await flush()
    expect({
      failure,
      errorAfterRetry: panel(container).querySelector('[data-field="callConnectionListError"]') !== null,
      loadedAfterRetry: epOptions(panel(container).querySelector('[data-field="callConnectionRead"]')).some((opt) => opt.el.closest('[data-access-group="own"]') !== null && opt.textContent?.includes('销售订单')),
      calls: listSystems.mock.calls.length,
    }).toEqual({
      failure: { role: 'alert', message: true, retry: true, leakedHost: false },
      errorAfterRetry: false,
      loadedAfterRetry: true,
      calls: 2,
    })
  })

  it('req 4: the listed row workspace hint is what the save sends, or null when the row has none', async () => {
    flagState.integrationAutomationCallConnection = true
    listReads.mockResolvedValue(READS)
    listSystems.mockResolvedValue(SYSTEMS)
    const savedOrders = vi.fn()
    const orders = mountEditor({
      rule: rule({
        actions: [{ type: 'call_connection', config: storedCall({ stepKey: undefined, inputs: { key: 'SO-9' } }) }],
      }),
      onSave: savedOrders,
    })
    await flush()
    epSetSelect(panel(orders.container).querySelector('[data-field="callConnectionRead"]'), 'cfg_orders')
    await flush()
    const ordersPayload = await save(orders.container, savedOrders)
    const ordersAction = (ordersPayload.actions as Array<{ config: Record<string, unknown> }>)[0].config
    expect((ordersAction.operation as { workspaceId: string | null }).workspaceId).toBe('ws_1')

    const savedLines = vi.fn()
    const lines = mountEditor({
      rule: rule({
        actions: [{ type: 'call_connection', config: storedCall({ stepKey: undefined, inputs: {}, operation: { kind: 'read_source_config', configId: 'cfg_lines', workspaceId: 'ws_stale' } }) }],
      }),
      onSave: savedLines,
    })
    await flush()
    epSetSelect(panel(lines.container).querySelector('[data-field="callConnectionRead"]'), 'cfg_lines')
    await flush()
    const linesPayload = await save(lines.container, savedLines)
    const linesAction = (linesPayload.actions as Array<{ config: Record<string, unknown> }>)[0].config
    expect((linesAction.operation as { workspaceId: string | null }).workspaceId).toBeNull()
    expect(linesAction.inputs).toEqual({})
  })

  it('req 5: single-record needs a number, a list without a number column hides it, and references are earlier named steps only', async () => {
    flagState.integrationAutomationCallConnection = true
    flagState.automationStepOutputs = true
    listReads.mockResolvedValue(READS)
    listSystems.mockResolvedValue(SYSTEMS)

    const emptyKey = mountEditor({
      rule: rule({ actions: [{ type: 'call_connection', config: storedCall({ stepKey: undefined, inputs: {} }) }] }),
    })
    await flush()
    epSetSelect(panel(emptyKey.container).querySelector('[data-field="callConnectionRead"]'), 'cfg_orders')
    await flush()
    expect(panel(emptyKey.container).querySelector('[data-field="callConnectionKey"]')).not.toBeNull()
    expect(blockText(emptyKey.container, 'callConnection:key_required:0')).toContain('动作 1')
    expect(blockText(emptyKey.container, 'callConnection:key_required:0')).toContain('编号')
    expect((q(emptyKey.container, '[data-action="save"]') as HTMLButtonElement).disabled).toBe(true)

    const listNoKey = mountEditor({
      rule: rule({ actions: [{ type: 'call_connection', config: storedCall({ stepKey: undefined, inputs: { key: 'should-clear' }, operation: { kind: 'read_source_config', configId: 'cfg_lines', workspaceId: null } }) }] }),
    })
    await flush()
    expect(panel(listNoKey.container).querySelector('[data-field="callConnectionKey"]')).toBeNull()
    expect(panel(listNoKey.container).querySelector('[data-field="callConnectionKeyMode"]')).toBeNull()

    const listWithKey = mountEditor({
      rule: rule({ actions: [{ type: 'call_connection', config: storedCall({ stepKey: undefined, inputs: {}, operation: { kind: 'read_source_config', configId: 'cfg_pages', workspaceId: null } }) }] }),
    })
    await flush()
    expect(panel(listWithKey.container).querySelector('[data-field="callConnectionKey"]')).not.toBeNull()

    const refRule = rule({
      actions: [
        { type: 'update_record', config: { fieldUpdates: [{ fieldId: 'fld_name', value: 'sentinel_other' }] } },
        { type: 'call_connection', config: storedCall({ stepKey: 'orders' }) },
        { type: 'call_connection', config: storedCall({ stepKey: undefined, inputs: { key: 'SO-2' } }) },
      ],
    })
    const refs = mountEditor({ rule: refRule })
    await flush()
    const consumer = panel(refs.container, 2)
    epSetSelect(consumer.querySelector('[data-field="callConnectionKeyMode"]'), 'reference')
    await flush()
    const choices = epOptions(consumer.querySelector('[data-field="callConnectionKeyRef"]'))
    expect(choices.map((opt) => opt.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'orders 的「orderNo」',
      'orders 的「qty」',
      'orders 的行数',
    ])
    expect(choices.map((opt) => opt.value)).toEqual([
      '{{steps.orders.output.first.orderNo}}',
      '{{steps.orders.output.first.qty}}',
      '{{steps.orders.output.count}}',
    ])
    const choiceText = choices.map((opt) => opt.textContent).join('\n')
    expect(choiceText).not.toContain('sentinel_other')
    expect(choiceText).not.toContain('constructor')
    expect(choiceText).not.toContain('bad-name')

    const later = mountEditor({
      rule: rule({
        actions: [
          { type: 'call_connection', config: storedCall({ stepKey: undefined, inputs: { key: 'SO-2' } }) },
          { type: 'call_connection', config: storedCall({ stepKey: 'later' }) },
        ],
      }),
    })
    await flush()
    const laterMode = panel(later.container, 0).querySelector('[data-field="callConnectionKeyMode"]')
    const laterModeOptions = epOptions(laterMode)
    expect(laterModeOptions.find((opt) => opt.value === 'reference')?.disabled).toBe(true)
    expect(panel(later.container, 0).querySelector('[data-field="callConnectionKeyRef"]')).toBeNull()
    expect(laterModeOptions.map((opt) => `${opt.value} ${opt.textContent}`).join(' ')).not.toContain('later')

    const unnamed = mountEditor({
      rule: rule({
        actions: [
          { type: 'call_connection', config: storedCall({ stepKey: undefined, inputs: { key: 'SO-1' } }) },
          { type: 'call_connection', config: storedCall({ stepKey: undefined, inputs: { key: 'SO-2' } }) },
        ],
      }),
    })
    await flush()
    const mode = panel(unnamed.container, 1).querySelector('[data-field="callConnectionKeyMode"]')
    expect(epOptions(mode).find((opt) => opt.value === 'reference')?.disabled).toBe(true)
  })

  it('req 6: renaming a step name rewrites references; moving or deleting the source does not', async () => {
    flagState.integrationAutomationCallConnection = true
    flagState.automationStepOutputs = true
    listReads.mockResolvedValue([ORDERS])
    listSystems.mockResolvedValue(SYSTEMS)
    const reference = '{{steps.orders.output.first.orderNo}}'
    const pair = () => rule({
      actions: [
        { type: 'call_connection', config: storedCall({ stepKey: 'orders', inputs: { key: 'SO-1' } }) },
        { type: 'call_connection', config: storedCall({ stepKey: 'lines', inputs: { key: reference } }) },
      ],
    })

    const renamed = mountEditor({ rule: pair() })
    await flush()
    setInput(panel(renamed.container, 0), '[data-field="callConnectionStepKey"]', 'sales')
    await flush()
    expect(epSelectValue(panel(renamed.container, 1).querySelector('[data-field="callConnectionKeyRef"]')))
      .toBe('{{steps.sales.output.first.orderNo}}')

    const moved = mountEditor({ rule: pair() })
    await flush()
    expect(row(moved.container, 0).querySelector('button[title="上移"]')).toBeNull()
    ;(row(moved.container, 0).querySelector('button[title="下移"]') as HTMLButtonElement).click()
    await flush()
    expect(epSelectValue(panel(moved.container, 0).querySelector('[data-field="callConnectionKeyRef"]'))).toBe(reference)
    expect(blockText(moved.container, 'callConnection:forward:0')).toBe('动作 1：编号只能用更前面步骤的结果（用到的步骤：orders）。')

    const removed = mountEditor({ rule: pair() })
    await flush()
    ;(row(removed.container, 0).querySelector('button[title="移除动作"]') as HTMLButtonElement).click()
    await flush()
    expect(epSelectValue(panel(removed.container, 0).querySelector('[data-field="callConnectionKeyRef"]'))).toBe(reference)
    expect(blockText(removed.container, 'callConnection:ref_unknown:0')).toBe('动作 1：编号用到的步骤或列不存在（用到的步骤：orders）。')
  })

  it('req 7: conditions are refused with the server sentence, and the editor blocks the save', async () => {
    const serverSentence = 'call_connection rules cannot carry conditions (a schedule trigger has no record)'
    expect(validateCallConnectionConditions({ conjunction: 'AND', conditions: [{ fieldId: 'fld_name', operator: 'is_empty' }] })).toBe(serverSentence)
    expect(validateCallConnectionConditions(null)).toBeNull()

    flagState.integrationAutomationCallConnection = true
    listReads.mockResolvedValue([LINES])
    listSystems.mockResolvedValue(SYSTEMS)
    const saved = vi.fn()
    const { container } = mountEditor({
      rule: rule({
        actions: [{ type: 'call_connection', config: storedCall({ stepKey: undefined, inputs: {}, operation: { kind: 'read_source_config', configId: 'cfg_lines', workspaceId: null } }) }],
        conditions: { conjunction: 'AND', conditions: [{ fieldId: 'fld_name', operator: 'is_empty' }] },
      }),
      onSave: saved,
    })
    await flush()
    expect(blockText(container, 'callConnection:conditions')).toContain('不能设置条件')
    expect((q(container, '[data-action="save"]') as HTMLButtonElement).disabled).toBe(true)
    ;(q(container, '[data-action="save"]') as HTMLButtonElement).click()
    await flush()
    expect(saved).not.toHaveBeenCalled()
    expect(blockText(container, 'callConnection:conditions')).not.toContain(serverSentence)
  })

  it('req 8: a 15 minute floor is shown and blocks a short interval and a 5-minute clock', async () => {
    flagState.integrationAutomationCallConnection = true
    listReads.mockResolvedValue([LINES])
    listSystems.mockResolvedValue(SYSTEMS)
    const linesAction = () => ({
      type: 'call_connection' as const,
      config: storedCall({
        stepKey: undefined,
        inputs: {},
        operation: { kind: 'read_source_config', configId: 'cfg_lines', workspaceId: null },
        output: { columns: ['lineNo'] },
      }),
    })

    const five = mountEditor({ rule: rule({ triggerConfig: { cron: '*/5 * * * *', timezone: 'Asia/Shanghai' }, actions: [linesAction()] }) })
    await flush()
    expect(q(five.container, '[data-field="callConnectionCronHint"]')?.textContent?.trim())
      .toBe('按钟点运行时，相邻两次至少隔 15 分钟。例如每小时一次可以，每 5 分钟一次不行。')
    expect(blockText(five.container, 'callConnection:trigger:too_often_cron')).toContain('15 分钟')
    expect((q(five.container, '[data-action="save"]') as HTMLButtonElement).disabled).toBe(true)
    closeEditor(five.app)

    const savedHourly = vi.fn()
    const hourly = mountEditor({
      rule: rule({ triggerConfig: { cron: '0 * * * *', timezone: 'Asia/Shanghai' }, actions: [linesAction()] }),
      onSave: savedHourly,
    })
    await flush()
    expect(blockText(hourly.container, 'callConnection:trigger:too_often_cron')).toBe('')
    await save(hourly.container, savedHourly)
    closeEditor(hourly.app)

    const savedInterval = vi.fn()
    const interval = mountEditor({
      rule: rule({
        triggerType: 'schedule.interval',
        triggerConfig: { intervalMs: 10 * 60_000, timezone: 'Asia/Shanghai' },
        actions: [linesAction()],
      }),
      onSave: savedInterval,
    })
    await flush()
    expect(q(interval.container, '[data-field="callConnectionIntervalHint"]')?.textContent?.trim())
      .toBe('读取外部连接两次运行至少隔 15 分钟。间隔更短时不能保存。')
    expect(blockText(interval.container, 'callConnection:trigger:too_often_interval')).toContain('15 分钟')
    expect((q(interval.container, '[data-action="save"]') as HTMLButtonElement).disabled).toBe(true)
    setInput(interval.container, '[data-field="intervalMinutes"]', '15')
    await flush()
    expect(blockText(interval.container, 'callConnection:trigger:too_often_interval')).toBe('')
    await save(interval.container, savedInterval)
  })

  it('req 9: the flow library can add the action, and the summary is the read name or the plain action name', async () => {
    flagState.integrationAutomationCallConnection = true
    listReads.mockResolvedValue([ORDERS])
    listSystems.mockResolvedValue(SYSTEMS)
    const { container } = mountEditor({
      rule: rule({
        actions: [{ type: 'send_notification', config: { userIds: ['user_1'], message: 'hi' } }],
        actionType: 'send_notification',
        actionConfig: { userIds: ['user_1'], message: 'hi' },
      }),
    })
    await flush()
    expect(actionTypeOptions(container)).toContain('call_connection')
    ;(q(container, '[data-editor-mode="flow"]') as HTMLButtonElement).click()
    await flush()
    const entry = q(container, '[data-library-entry="call_connection"]') as HTMLButtonElement
    expect(entry.disabled).toBe(false)
    entry.click()
    await flush()
    const summaries = [...document.querySelectorAll('[data-flow-step="true"]')].map((el) => ({
      type: el.getAttribute('data-step-type'),
      summary: el.querySelector('[data-flow-step-summary="true"]')?.textContent?.trim(),
    }))
    expect(summaries[1]).toEqual({ type: 'call_connection', summary: '读取外部连接' })
    expect(summaries[1].summary).not.toContain('cfg_orders')

    ;(q(container, '[data-editor-mode="form"]') as HTMLButtonElement).click()
    await flush()
    epSetSelect(panel(container, 1).querySelector('[data-field="callConnectionRead"]'), 'cfg_orders')
    await flush()
    const formSummary = row(container, 1).querySelector('[data-field="actionSummary"]')?.textContent?.trim()
    expect(formSummary).toBe('读取外部连接：销售订单')
    expect(formSummary).not.toContain('cfg_orders')
    expect(formSummary).not.toContain('ws_1')

    const flow = buildAutomationFlow(rule({
      actions: [{ type: 'call_connection', config: { operation: { kind: 'read_source_config', configId: 'cfg_orders', workspaceId: 'ws_1' }, inputs: {} } }],
    }), { isZh: true, fieldLabel: (id) => id })
    expect(flow.steps[0].summary).toBe('读取外部连接')
    expect(flow.steps[0].summary).not.toContain('cfg_orders')
    expect(flow.steps[0].category).toBe('integration')
  })

  it('req 10: saving and reopening restores the panel, and a second save matches the client half', async () => {
    flagState.integrationAutomationCallConnection = true
    flagState.automationStepOutputs = true
    listReads.mockResolvedValue([ORDERS])
    listSystems.mockResolvedValue(SYSTEMS)
    const saved = vi.fn()
    const first = mountEditor({
      rule: rule({
        actions: [{
          type: 'call_connection',
          config: storedCall({ inputs: { key: 'SO-1' } }),
        }],
      }),
      onSave: saved,
    })
    await flush()
    setInput(panel(first.container), '[data-field="callConnectionKey"]', 'SO-42')
    await flush()
    const payload = await save(first.container, saved)
    const config = (payload.actions as Array<{ config: Record<string, unknown> }>)[0].config
    expect(config).toEqual({
      stepKey: 'orders',
      operation: { kind: 'read_source_config', configId: 'cfg_orders', workspaceId: 'ws_1' },
      inputs: { key: 'SO-42' },
    })
    expect(payload.conditions).toBeNull()
    const serialized = JSON.stringify(payload)
    for (const banned of ['contentKey', 'rowSource', 'binding', 'ccConfigId', 'ccWorkspaceId', 'ccObjectLabel', 'ck_orders', 'principal_1', 'tenant_1']) {
      expect(serialized, banned).not.toContain(banned)
    }
    const payloadKeys: string[] = []
    const walkKeys = (value: unknown) => {
      if (Array.isArray(value)) {
        value.forEach(walkKeys)
        return
      }
      if (value && typeof value === 'object') {
        for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
          payloadKeys.push(key)
          walkKeys(child)
        }
      }
    }
    walkKeys(payload)
    expect(payloadKeys).not.toContain('connection')
    expect(payloadKeys).not.toContain('output')

    closeEditor(first.app)
    const again = vi.fn()
    const second = mountEditor({
      rule: rule({
        name: String(payload.name),
        triggerType: payload.triggerType as AutomationRule['triggerType'],
        triggerConfig: payload.triggerConfig as Record<string, unknown>,
        actionType: 'call_connection',
        actionConfig: config,
        actions: payload.actions as AutomationRule['actions'],
      }),
      onSave: again,
    })
    await flush()
    expect(fieldInput(panel(second.container), 'callConnectionKey').value).toBe('SO-42')
    expect(fieldInput(panel(second.container), 'callConnectionStepKey').value).toBe('orders')
    expect(epSelectValue(panel(second.container).querySelector('[data-field="callConnectionRead"]'))).toBe('cfg_orders')
    expect(panel(second.container).textContent).toContain('销售订单')
    expect(panel(second.container).textContent).not.toContain('cfg_orders')
    const secondPayload = await save(second.container, again)
    expect((secondPayload.actions as Array<{ config: unknown }>)[0].config).toEqual(config)

    const invalidPage = mountEditor({
      rule: rule({
        actions: [{ type: 'call_connection', config: storedCall({ stepKey: undefined, inputs: { key: 'SO-1', pageIndex: 0 } }) }],
      }),
    })
    await flush()
    expect((q(invalidPage.container, '[data-action="save"]') as HTMLButtonElement).disabled).toBe(true)
    expect(blockKeys(invalidPage.container).some((key) => key.startsWith('callConnection:'))).toBe(true)
  })

  it('a name typed letter by letter past another step\'s name leaves that step\'s references alone', async () => {
    flagState.integrationAutomationCallConnection = true
    flagState.automationStepOutputs = true
    listReads.mockResolvedValue([ORDERS])
    listSystems.mockResolvedValue(SYSTEMS)
    const step = (stepKey: string, key: string) => ({ type: 'call_connection' as const, config: storedCall({ stepKey, inputs: { key } }) })
    const { container } = mountEditor({ rule: rule({ actions: [step('a', 'SO-1'), step('ab', 'SO-2'), step('c', '{{steps.a.output.count}}'), step('d', '{{steps.ab.output.count}}')] }) })
    await flush()
    for (const typed of ['a', 'ac']) {
      setInput(panel(container, 1), '[data-field="callConnectionStepKey"]', typed)
      await flush()
    }
    expect(epSelectValue(panel(container, 2).querySelector('[data-field="callConnectionKeyRef"]'))).toBe('{{steps.a.output.count}}')
    expect(epSelectValue(panel(container, 3).querySelector('[data-field="callConnectionKeyRef"]'))).toBe('{{steps.ac.output.count}}')
  })

  it('references follow a finished name only, and stay with a step that has taken the earlier name', async () => {
    flagState.integrationAutomationCallConnection = true
    flagState.automationStepOutputs = true
    listReads.mockResolvedValue([ORDERS])
    listSystems.mockResolvedValue(SYSTEMS)
    const step = (stepKey: string, key: string) => ({ type: 'call_connection' as const, config: storedCall({ stepKey, inputs: { key } }) })
    const { container } = mountEditor({ rule: rule({ actions: [step('orders', 'SO-1'), step('lines', 'SO-2'), step('last', '{{steps.orders.output.count}}')] }) })
    await flush()
    const NAME = '[data-field="callConnectionStepKey"]'
    const used = () => epSelectValue(panel(container, 2).querySelector('[data-field="callConnectionKeyRef"]'))
    setInput(panel(container, 0), NAME, 'order', false)
    await flush()
    expect(used()).toBe('{{steps.orders.output.count}}')
    setInput(panel(container, 0), NAME, 'order')
    await flush()
    expect(used()).toBe('{{steps.order.output.count}}')
    setInput(panel(container, 1), NAME, '')
    await flush()
    setInput(panel(container, 0), NAME, 'lines')
    await flush()
    setInput(panel(container, 1), NAME, 'other')
    await flush()
    expect(used()).toBe('{{steps.lines.output.count}}')
  })

  it('says what to do when the workspace has no approved read, and nothing when it has one', async () => {
    flagState.integrationAutomationCallConnection = true
    listReads.mockResolvedValue([])
    listSystems.mockResolvedValue(SYSTEMS)
    const none = mountEditor({ rule: rule() })
    await flush()
    expect(panel(none.container).querySelector('[data-field="callConnectionListEmpty"]')?.textContent).toContain('还没有已批准的数据库读取')
    listReads.mockResolvedValue([ORDERS])
    const some = mountEditor({ rule: rule() })
    await flush()
    expect(panel(some.container).querySelector('[data-field="callConnectionListEmpty"]')).toBeNull()
  })

  it('a list chosen away from for a single record drops the page number', async () => {
    flagState.integrationAutomationCallConnection = true
    listReads.mockResolvedValue(READS)
    listSystems.mockResolvedValue(SYSTEMS)
    const saved = vi.fn()
    const { container } = mountEditor({
      rule: rule({ actions: [{ type: 'call_connection', config: storedCall({ stepKey: undefined, inputs: { pageIndex: 1 }, operation: { kind: 'read_source_config', configId: 'cfg_lines', workspaceId: null } }) }] }),
      onSave: saved,
    })
    await flush()
    epSetSelect(panel(container).querySelector('[data-field="callConnectionRead"]'), 'cfg_orders')
    await flush()
    setInput(panel(container), '[data-field="callConnectionKey"]', 'SO-7')
    await flush()
    const payload = await save(container, saved)
    expect((payload.actions as Array<{ config: Record<string, unknown> }>)[0].config.inputs).toEqual({ key: 'SO-7' })
  })

  it('a rule only opened is not an edited one, also after the list of reads has come', async () => {
    flagState.integrationAutomationCallConnection = true
    flagState.automationStepOutputs = true
    listReads.mockResolvedValue(READS)
    listSystems.mockResolvedValue(SYSTEMS)
    const { container } = mountEditor({ rule: rule(), onTest: vi.fn() })
    const testRun = () => q(container, '[data-action="test"]') as HTMLButtonElement
    await flush()
    await flush()
    expect(panel(container).textContent).toContain('销售订单')
    expect(testRun().disabled).toBe(false)
    setInput(panel(container), '[data-field="callConnectionKey"]', 'SO-8')
    await flush()
    expect(testRun().disabled).toBe(true)
  })

  it('asks for the reads of the workspace the workbench is on', async () => {
    flagState.integrationAutomationCallConnection = true
    localStorage.setItem('workspaceId', 'ws_7')
    try {
      mountEditor({ rule: rule() })
      await flush()
      expect(listReads).toHaveBeenCalledWith({ workspaceId: 'ws_7' }, { status: 'approved', all: true })
      expect(listSystems).toHaveBeenCalledWith({ workspaceId: 'ws_7' })
    } finally {
      localStorage.removeItem('workspaceId')
    }
  })

  it('while step results are off a stored name can be taken away, and then the rule saves', async () => {
    flagState.integrationAutomationCallConnection = true
    listReads.mockResolvedValue([ORDERS])
    listSystems.mockResolvedValue(SYSTEMS)
    const onSave = vi.fn()
    const { container } = mountEditor({ rule: rule({ actions: [{ type: 'call_connection', config: storedCall({ stepKey: 'orders', inputs: { key: 'SO-1' } }) }] }), onSave })
    await flush()
    expect((q(container, '[data-action="save"]') as HTMLButtonElement).disabled).toBe(true)
    expect(fieldInput(panel(container), 'callConnectionStepKey').disabled).toBe(true)
    const remove = q(panel(container), '[data-field="callConnectionStepNameRemove"]') as HTMLButtonElement
    expect(remove.textContent?.trim()).toBe('去掉名称')
    remove.click()
    await flush()
    expect(q(panel(container), '[data-field="callConnectionStepKey"]')).toBeNull()
    const saved = await save(container, onSave)
    expect(JSON.stringify(saved)).toContain('call_connection')
    expect(JSON.stringify(saved)).not.toContain('stepKey')
  })

  it('with step results on there is no such button', async () => {
    flagState.integrationAutomationCallConnection = true
    flagState.automationStepOutputs = true
    const { container } = mountEditor({ rule: rule({ actions: [{ type: 'call_connection', config: storedCall({ stepKey: 'orders', inputs: { key: 'SO-1' } }) }] }) })
    await flush()
    expect(fieldInput(panel(container), 'callConnectionStepKey').disabled).toBe(false)
    expect(q(container, '[data-field="callConnectionStepNameRemove"]')).toBeNull()
  })

  it('a chosen list that can no longer be offered keeps its name and still asks for no number', async () => {
    flagState.integrationAutomationCallConnection = true
    listReads.mockResolvedValue([LINES])
    listSystems.mockResolvedValue([])
    const list = { ...storedCall({ stepKey: undefined, inputs: {} }), operation: { kind: 'read_source_config', configId: 'cfg_lines' } }
    const { container } = mountEditor({ rule: rule({ actions: [{ type: 'call_connection', config: list }] }) })
    await flush()
    expect(epOptions(panel(container).querySelector('[data-field="callConnectionRead"]')).map((opt) => opt.value)).toEqual(['cfg_lines'])
    expect(row(container, 0).textContent).toContain('订单行')
    expect(q(panel(container), '[data-field="callConnectionKeyMode"]')).toBeNull()
    expect(q(panel(container), '[data-field="callConnectionKey"]')).toBeNull()
  })

  it('brings a refused save into view each time', async () => {
    const scrolled: string[] = []
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value(this: HTMLElement) { scrolled.push(this.dataset.field ?? '') } })
    const props = reactive<{ rule: unknown; saveError: string | null }>({ rule: rule(), saveError: null })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp({ render: () => h(MetaAutomationRuleEditor, { visible: true, sheetId: 'sheet_1', fields, client: client(), ...props } as never) })
    app.use(ElementPlus)
    app.mount(container)
    mounted.push(app)
    await flush()
    for (const saveError of ['refused', null, 'refused']) {
      props.saveError = saveError
      await flush()
    }
    expect(scrolled).toEqual(['saveError', 'saveError'])
  })

  it('choosing another read asks again whether it needs a number', async () => {
    flagState.integrationAutomationCallConnection = true
    listReads.mockResolvedValue(READS)
    listSystems.mockResolvedValue(SYSTEMS)
    const { container } = mountEditor({
      rule: rule({ actions: [{ type: 'call_connection', config: storedCall({ stepKey: undefined, inputs: {}, operation: { kind: 'read_source_config', configId: 'cfg_lines', workspaceId: null } }) }] }),
    })
    await flush()
    expect(panel(container).querySelector('[data-field="callConnectionKey"]')).toBeNull()
    epSetSelect(panel(container).querySelector('[data-field="callConnectionRead"]'), 'cfg_orders')
    await flush()
    expect(panel(container).querySelector('[data-field="callConnectionKey"]')).not.toBeNull()
    expect(blockText(container, 'callConnection:key_required:0')).toContain('必须填写编号')
  })

  it('a rule that waits for a picked row keeps saying so after a save', async () => {
    flagState.integrationAutomationCallConnection = true
    flagState.automationStepOutputs = true
    listReads.mockResolvedValue(READS)
    listSystems.mockResolvedValue(SYSTEMS)
    const saved = vi.fn()
    const rowInput = { columns: { item: 'fld_name' } }
    const { container } = mountEditor({
      rule: rule({
        enabled: false,
        actions: [{ type: 'call_connection', config: storedCall({ rowInput, inputs: { key: '{{row.item}}' } }) }],
      }),
      onSave: saved,
    })
    await flush()
    const payload = await save(container, saved)
    expect((payload.actions as Array<{ config: unknown }>)[0].config).toMatchObject({ rowInput, inputs: { key: '{{row.item}}' } })
  })

  describe('offering a row fill to editors', () => {
    const columns = { item: 'fld_name' }
    const writeBack = { fld_name: 'orderNo' }
    const offered = { columns, writeBack, forEditors: true }
    const checkbox = (container: HTMLElement) => fieldInput(panel(container), 'callConnectionForEditors')

    beforeEach(() => {
      flagState.integrationAutomationCallConnection = true
      flagState.automationStepOutputs = true
      flagState.integrationAutomationRowWriteBack = true
      flagState.integrationAutomationRowFill = true
      listReads.mockResolvedValue([ORDERS])
      listSystems.mockResolvedValue(SYSTEMS)
    })

    async function open(rowInput: Record<string, unknown>) {
      const saved = vi.fn()
      const { container, app } = mountEditor({
        rule: rule({
          enabled: false,
          actions: [{ type: 'call_connection', config: storedCall({ rowInput, inputs: { key: '{{row.item}}' } }) }],
        }),
        onSave: saved,
      })
      await flush()
      return { container, app, saved }
    }

    it('keeps a stored offer when the rule is opened and saved', async () => {
      const { container, saved } = await open(offered)
      expect(checkbox(container).checked).toBe(true)
      expect(panel(container).textContent).not.toContain('这样的规则只能预览')
      const payload = await save(container, saved)
      expect(payload.actions).toMatchObject([{ config: { rowInput: offered } }])
    })

    it('explains the choice before it is made and saves only an explicit opt-in', async () => {
      const { container, saved } = await open({ columns, writeBack })
      expect(checkbox(container).checked).toBe(false)
      expect(panel(container).textContent).toContain('让能改这张表的同事也能用')
      expect(panel(container).textContent).toContain('改了编号就能查到别的编号的这几列。规则显示为停用时也能用；要停止，由建规则的人取消勾选，或者删除规则。')
      checkbox(container).click()
      await flush()
      const payload = await save(container, saved)
      expect(payload.actions).toMatchObject([{ config: { rowInput: offered } }])
    })

    it('lets a stored offer be taken off while the switch is off', async () => {
      flagState.integrationAutomationRowFill = false
      const unshared = await open({ columns, writeBack })
      expect(q(panel(unshared.container), '[data-field="callConnectionForEditors"]')).toBeNull()
      closeEditor(unshared.app)

      const { container, saved } = await open(offered)
      expect(checkbox(container).checked).toBe(true)
      checkbox(container).click()
      await flush()
      const payload = await save(container, saved)
      expect((payload.actionConfig as Record<string, unknown>).rowInput).toEqual({ columns, writeBack })
    })

    it('clears the choice with the last write-back line and leaves it off when a new line is added', async () => {
      const { container } = await open(offered)
      const box = panel(container)
      q(box, '[data-field="callConnectionWriteBackRemove"]')!.click()
      await flush()
      expect(checkbox(container).checked).toBe(false)
      expect(checkbox(container).disabled).toBe(true)
      q(box, '[data-field="callConnectionWriteBackAdd"]')!.click()
      await flush()
      expect(checkbox(container).disabled).toBe(true)
      epSetSelect(q(box, '[data-field="callConnectionWriteBackColumn"]'), 'orderNo')
      epSetSelect(q(box, '[data-field="callConnectionWriteBackField"]'), 'fld_name')
      await flush()
      expect(checkbox(container).disabled).toBe(false)
      expect(checkbox(container).checked).toBe(false)
    })

    it('points to an unfinished extra mapping without blaming the picked row', async () => {
      const { container } = await open(offered)
      q(panel(container), '[data-field="callConnectionWriteBackAdd"]')!.click()
      await flush()
      expect(blockKeys(container)).toContain('callConnection:write_back_incomplete:0')
      expect(blockKeys(container)).not.toContain('callConnection:row_input:0')
      expect(checkbox(container).disabled).toBe(false)
    })
  })

  it.each([
    ['steps.v2.pdf is ready', true],
    ['steps.orders.output', true],
    ['steps.orders.output.count rows', true],
    ['steps.orders.output.count', false],
    [' steps.orders.output.first.orderNo\n', false],
    ['Hi {{ steps.v2.pdf }}', false],
  ])('another action may say %j: %s', (message, allowed) => {
    const actions = [{ type: 'call_connection', config: {} }, { type: 'send_notification', config: { message } }]
    expect(validateCallConnectionPlacement({ actionType: 'call_connection', actionConfig: {}, actions }) === null).toBe(allowed)
  })

  it.each([
    ['foreign_steps', '{{steps.orders.output.count}} rows', '动作 2：这里不能用前面步骤的结果，请去掉这种引用。只有「读取外部连接」的编号和分支的条件能用。'],
    ['foreign_row', 'about {{row.item}}', '动作 2：这里不能用点选的那一行，请去掉这种引用。只有「读取外部连接」的编号能用。'],
  ])('%s names the action to change and leads to it, not to the read', async (code, message, sentence) => {
    const { container } = mountEditor({
      rule: rule({ actions: [{ type: 'call_connection', config: storedCall() }, { type: 'send_notification', config: { userIds: ['user_1'], message } }] }),
    })
    await flush()
    expect(blockText(container, `callConnection:placement:${code}`)).toBe(sentence)
    const scrolled: Array<string | undefined> = []
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value(this: HTMLElement) { scrolled.push(this.dataset.actionIndex) } })
    q(container, `[data-reason-key="callConnection:placement:${code}"]`)?.click()
    await flush()
    expect(scrolled).toEqual(['1'])
  })

  it('req 11: everyday wording, and the panel styles use tokens', () => {
    const keys = [
      'editor.libraryDescCallConnection',
      'editor.libraryLockCallConnectionSwitchOff',
      'editor.libraryLockCallConnectionTrigger',
      'editor.libraryLockCallConnectionSuspending',
      'callConnection.sheetHint',
      'callConnection.disabled',
      'callConnection.stepOutputsOff',
      'callConnection.readLabel',
      'callConnection.readPlaceholder',
      'callConnection.listError',
      'callConnection.retry',
      'callConnection.selectedKept',
      'callConnection.groupOwn',
      'callConnection.groupShared',
      'callConnection.sharedReadNote',
      'callConnection.unnamedRead',
      'callConnection.keyLabel',
      'callConnection.keyModeLiteral',
      'callConnection.keyModeReference',
      'callConnection.stepNameLabel',
      'callConnection.stepNameHint',
      'callConnection.intervalHint',
      'callConnection.cronHint',
      'callConnection.modeSingle',
      'callConnection.modeList',
      'callConnection.rowCount',
    ] as const
    const banned = /config|payload|adapter|stepKey/i
    for (const key of keys) {
      expect(automationLabel(key, true), key).not.toMatch(banned)
      expect(automationLabel(key, false), key).not.toMatch(banned)
    }
    expect(automationLabel('callConnection.forbidden', true)).toBe('你看不到读取配置，请联系集成管理员。')
    expect(automationLabel('callConnection.forbidden', false)).toBe('You cannot see read configurations. Ask an integration administrator.')
    const sharingCopy = [
      automationLabel('callConnection.groupOwn', true),
      automationLabel('callConnection.groupShared', true),
      automationLabel('callConnection.sharedReadNote', true),
      automationLabel('callConnection.groupOwn', false),
      automationLabel('callConnection.groupShared', false),
      automationLabel('callConnection.sharedReadNote', false),
    ].join(' ')
    expect(sharingCopy).not.toMatch(/工作区成员|workspace members/i)
    for (const code of ['switch_off', 'key_required', 'forward', 'ref_unknown', 'choose_read', 'too_often_interval', 'conditions']) {
      expect(callConnectionBlockText(code, 0, true), code).not.toMatch(banned)
    }
    const source = readFileSync(resolve(__dirname, '../src/multitable/components/MetaAutomationCallConnectionConfig.vue'), 'utf8')
    const style = source.slice(source.lastIndexOf('<style'))
    expect(style).toContain('var(--ms-')
    expect(style).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(style).not.toMatch(/rgb\(|hsl\(/)
    expect(BRANCH_AUTHORABLE_ACTION_TYPES as readonly string[]).not.toContain('call_connection')
    expect(CONDITION_BRANCH_AUTHORABLE_ACTION_TYPES).toContain('call_connection')
    expect(CALL_CONNECTION_MAX_STEPS).toBe(8)
    const nine = Array.from({ length: 9 }, () => ({ type: 'call_connection', config: {} }))
    expect(validateCallConnectionPlacement({ actionType: 'call_connection', actionConfig: {}, actions: nine }))
      .toBe('a rule can have at most 8 call_connection actions')
  })

  it('req 11b: the add button is gone at the editor cap of 3', async () => {
    const notify = { type: 'send_notification' as const, config: { userIds: ['user_1'], message: 'hi' } }
    const { container } = mountEditor({ rule: rule({ actions: [notify, notify, notify], actionType: 'send_notification', actionConfig: notify.config }) })
    await flush()
    expect(q(container, '[data-action="add-action"]')).toBeNull()
  })
})
