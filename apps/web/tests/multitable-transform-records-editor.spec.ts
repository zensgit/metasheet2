/**
 * iPaaS S4-c — rule-editor support for transform_records (转换读到的数据) and the picked row
 * on the first 读取外部连接.
 *
 * One assertion group per task-card requirement. Synthetic rows only; the only host string is
 * example.test, and it must never be rendered. Byte parity with the server lives in
 * packages/core-backend/tests/unit/automation-transform-records-web-parity.test.ts.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive } from 'vue'
import ElementPlus from 'element-plus'

import MetaAutomationRuleEditor from '../src/multitable/components/MetaAutomationRuleEditor.vue'
import { buildAutomationFlow } from '../src/multitable/automationFlowView'
import { checkCallConnectionDraftReferences } from '../src/multitable/callConnectionAuthoring'
import {
  buildTransformRecordsConfig,
  literalToValue,
  transformRecordsDraftFromConfig,
  checkTransformColumns,
  parseTransformRecordsConfig,
} from '../src/multitable/transformRecordsAuthoring'
import { BRANCH_AUTHORABLE_ACTION_TYPES, CONDITION_BRANCH_AUTHORABLE_ACTION_TYPES } from '../src/multitable/utils/conditionBranchAuthoring'
import {
  automationActionTypeLabel,
  automationLabel,
  callConnectionBlockText,
  reshapeFunctionLabel,
  transformBlockText,
  transformRecordsSummaryText,
} from '../src/multitable/utils/meta-automation-labels'
import { normalizeReadSourceConfigRow } from '../src/services/integration/readSourceConfigs'
import { useLocale } from '../src/composables/useLocale'
import type { AutomationRule } from '../src/multitable/types'
import { epOptions, epSelectValue, epSetSelect } from './helpers/epControls'

const listReads = vi.hoisted(() => vi.fn())
const listSystems = vi.hoisted(() => vi.fn())
const flagState = vi.hoisted(() => ({
  integrationAutomationStepOnError: false,
  integrationAutomationStepConditions: false,
  integrationAutomationBranchSteps: false,
  integrationAutomationRowWriteBack: false,
  integrationAutomationCallConnection: false as boolean,
  automationStepOutputs: false as boolean,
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
    listReadSourceConfigs: async (...args: unknown[]) => (await listReads(...args) as unknown[]).flatMap((row) => actual.normalizeReadSourceConfigRow(row) ?? []),
  }
})

vi.mock('../src/services/integration/workbench', async () => {
  const actual = await vi.importActual<typeof import('../src/services/integration/workbench')>(
    '../src/services/integration/workbench',
  )
  return { ...actual, listAutomationConnections: listSystems }
})

const BANNED = /config|mapping|transform|fn|stepKey|payload/i

const FIELDS = [
  { id: 'fld_name', name: '名称', type: 'string' },
  { id: 'fld_flag', name: '是否加急', type: 'boolean' },
  { id: 'fld_user', name: '负责人', type: 'user' },
]

const ORDERS = {
  id: 'cfg_orders',
  systemId: 'sys_sql',
  object: '销售订单',
  mode: 'single_record',
  status: 'approved',
  workspaceId: 'ws_1',
  host: 'https://example.test/orders',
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

const SYSTEMS = [{ id: 'sys_sql', access: 'own' }]
const READS = [ORDERS]

function client() {
  return {
    listDingTalkGroups: vi.fn(async () => []),
    listApprovalTemplates: vi.fn(async () => ({ data: [], total: 0 })),
    listSheets: vi.fn(async () => ({ sheets: [] })),
    listFields: vi.fn(async () => ({ fields: FIELDS })),
    listFormShareCandidates: vi.fn(async () => ({ items: [], total: 0, limit: 8, query: '' })),
  }
}

function storedCall(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    operation: { kind: 'read_source_config', configId: 'cfg_orders', workspaceId: 'ws_1' },
    inputs: { key: 'SO-100' },
    output: { columns: ['orderNo', 'qty'] },
    stepKey: 'orders',
    ...over,
  }
}

function storedTransform(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    stepKey: 'tidy',
    source: { fromStep: 'orders' },
    mapping: {
      dialect: 'field_mappings_v1',
      fieldMappings: [{ sourceField: 'qty', targetField: 'qty', transform: [{ fn: 'trim' }] }],
    },
    output: { columns: ['qty'] },
    ...over,
  }
}

const EIGHT_MAPPING = {
  sourceField: 'qty',
  targetField: 'qty',
  defaultValue: 1,
  transform: [
    { fn: 'trim' },
    { fn: 'upper' },
    { fn: 'lower' },
    { fn: 'toNumber' },
    { fn: 'toDate', args: { format: 'datetime' } },
    { fn: 'defaultValue', args: { value: '1' } },
    { fn: 'concat', args: { fields: ['qty'], values: ['1', 1, true, false, null], separator: '-', includeCurrent: false } },
    { fn: 'dictMap', args: { map: { a: '1', b: 1 }, defaultValue: null } },
  ],
}

const EIGHT_CONFIG = {
  stepKey: 'tidy',
  source: { fromStep: 'orders' },
  mapping: { dialect: 'field_mappings_v1', fieldMappings: [EIGHT_MAPPING] },
}

function rule(overrides: Partial<AutomationRule> = {}): AutomationRule {
  const actions = overrides.actions ?? [
    { type: 'call_connection', config: storedCall() },
    { type: 'transform_records', config: storedTransform() },
  ]
  return {
    id: 'rule_tr',
    sheetId: 'sheet_1',
    name: '整理订单',
    triggerType: 'schedule.cron',
    triggerConfig: { cron: '0 * * * *', timezone: 'Asia/Shanghai' },
    actionType: actions[0]?.type ?? 'call_connection',
    actionConfig: actions[0]?.config ?? {},
    enabled: false,
    ...overrides,
    actions,
  } as AutomationRule
}

const mounted: Array<{ unmount: () => void }> = []

function mountEditor(props: Record<string, unknown>) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createApp({
    render: () => h(MetaAutomationRuleEditor, reactive({ visible: true, sheetId: 'sheet_1', fields: FIELDS, client: client(), ...props })),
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

function actionChoice(container: ParentNode, type: string, index = 0) {
  const select = row(container, index).querySelector('.meta-rule-editor__action-header .el-select')
  return epOptions(select).find((opt) => opt.value === type)
}

function blockText(container: ParentNode, key: string): string {
  return q(container, `[data-action="save-block-reason"][data-reason-key="${key}"]`)?.textContent?.trim() ?? ''
}

/** `done: false` is a name still being typed; a browser says `change` when the box is left. */
function setInput(root: ParentNode, selector: string, value: string, done = true) {
  const el = root.querySelector(`${selector} input, input${selector}`) as HTMLInputElement | null
  if (!el) throw new Error(`input ${selector} missing`)
  el.value = value
  el.dispatchEvent(new Event('input', { bubbles: true }))
  if (done) el.dispatchEvent(new Event('change', { bubbles: true }))
}

function ccPanel(container: ParentNode, index = 0): HTMLElement {
  const found = row(container, index).querySelector('[data-action-config="call_connection"]') as HTMLElement | null
  if (!found) throw new Error(`call panel ${index} missing`)
  return found
}

function trPanel(container: ParentNode, index = 0): HTMLElement {
  const found = row(container, index).querySelector('[data-action-config="transform_records"]') as HTMLElement | null
  if (!found) throw new Error(`reshape panel ${index} missing`)
  return found
}

function optionTexts(select: Element | null): string[] {
  return epOptions(select).map((opt) => opt.textContent?.replace(/\s+/g, ' ').trim() ?? '')
}

function valuesOf(root: ParentNode, field: string): string[] {
  return [...root.querySelectorAll(`[data-field="${field}"]`)].map((el) => {
    const input = el instanceof HTMLInputElement ? el : el.querySelector('input')
    return (input as HTMLInputElement | null)?.value ?? ''
  })
}

function setControl(el: Element, value: string) {
  const input = el instanceof HTMLInputElement ? el : el.querySelector('input')
  if (!(input instanceof HTMLInputElement)) throw new Error('input missing')
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

function clickBox(root: ParentNode, selector: string) {
  const input = root.querySelector(`${selector} input, input${selector}`) as HTMLInputElement | null
  if (!input) throw new Error(`checkbox ${selector} missing`)
  input.click()
}

async function addAction(container: ParentNode) {
  ;(q(container, '[data-action="add-action"]') as HTMLButtonElement).click()
  await flush()
}

async function save(container: ParentNode, saved: ReturnType<typeof vi.fn>) {
  const btn = q(container, '[data-action="save"]') as HTMLButtonElement
  expect(btn.disabled, q(container, '[data-field="saveBlockReasons"]')?.textContent ?? '').toBe(false)
  btn.click()
  await flush()
  expect(saved).toHaveBeenCalledTimes(1)
  return saved.mock.calls[0][0] as { actions: Array<{ type: string; config: Record<string, unknown> }> }
}

function bothOn() {
  flagState.integrationAutomationCallConnection = true
  flagState.automationStepOutputs = true
  listReads.mockResolvedValue(READS)
  listSystems.mockResolvedValue(SYSTEMS)
}

function flowMode(container: ParentNode) {
  ;(q(container, '[data-editor-mode="flow"]') as HTMLButtonElement).click()
}

function release(editor: { app: { unmount: () => void } }) {
  editor.app.unmount()
  const index = mounted.indexOf(editor.app)
  if (index >= 0) mounted.splice(index, 1)
}

function expectEightPanel(container: ParentNode, index: number) {
  const panel = trPanel(container, index)
  expect(fieldInput(panel, 'reshapeStepName').value).toBe('tidy')
  expect(epSelectValue(panel.querySelector('[data-field="reshapeFrom"]'))).toBe('orders')
  expect((panel.querySelector('[data-field="reshapeWithRow"] input') as HTMLInputElement).checked).toBe(false)
  const mapping = panel.querySelector('[data-reshape-row="0"]') as HTMLElement
  expect(epSelectValue(mapping.querySelector('[data-field="reshapeSource"]'))).toBe('qty')
  expect(fieldInput(mapping, 'reshapeTarget').value).toBe('qty')
  const fns = [...mapping.querySelectorAll('[data-reshape-fn]')]
  expect(fns.map((fn) => epSelectValue(fn.querySelector('[data-field="reshapeFn"]')))).toEqual([
    'trim', 'upper', 'lower', 'toNumber', 'toDate', 'defaultValue', 'concat', 'dictMap',
  ])
  expect(epSelectValue(fns[4].querySelector('[data-field="reshapeDateFormat"]'))).toBe('datetime')
  expect(epSelectValue(fns[5].querySelector('[data-field="reshapeLiteralKind"]'))).toBe('text')
  expect(fieldInput(fns[5], 'reshapeLiteralText').value).toBe('1')
  expect((fns[6].querySelector('[data-reshape-concat-field="qty"] input') as HTMLInputElement).checked).toBe(true)
  expect(fieldInput(fns[6], 'reshapeConcatSeparator').value).toBe('-')
  expect((fns[6].querySelector('[data-field="reshapeConcatCurrent"] input') as HTMLInputElement).checked).toBe(false)
  const values = [...fns[6].querySelectorAll('[data-reshape-concat-value]')]
  expect(values.map((value) => epSelectValue(value.querySelector('[data-field="reshapeLiteralKind"]')))).toEqual(['text', 'number', 'yes', 'no', 'empty'])
  expect(fieldInput(values[0], 'reshapeLiteralText').value).toBe('1')
  expect(fieldInput(values[1], 'reshapeLiteralNumber').value).toBe('1')
  const pairs = [...fns[7].querySelectorAll('[data-reshape-dict]')]
  expect(fieldInput(pairs[0], 'reshapeDictFrom').value).toBe('a')
  expect(epSelectValue(pairs[0].querySelector('[data-field="reshapeLiteralKind"]'))).toBe('text')
  expect(fieldInput(pairs[0], 'reshapeLiteralText').value).toBe('1')
  expect(fieldInput(pairs[1], 'reshapeDictFrom').value).toBe('b')
  expect(epSelectValue(pairs[1].querySelector('[data-field="reshapeLiteralKind"]'))).toBe('number')
  expect(fieldInput(pairs[1], 'reshapeLiteralNumber').value).toBe('1')
  expect(epSelectValue(fns[7].querySelector('[data-field="reshapeDictFallback"]'))).toBe('empty')
  expect(epSelectValue(mapping.querySelector('[data-field="reshapeDefaultKind"]'))).toBe('number')
  expect(fieldInput(mapping, 'reshapeDefaultNumber').value).toBe('1')
}

// Several cases mount the whole editor more than once.
vi.setConfig({ testTimeout: 20000 })

describe('transform_records rule editor', () => {
  beforeEach(() => {
    flagState.integrationAutomationCallConnection = false
    flagState.automationStepOutputs = false
    flagState.integrationAutomationRowWriteBack = false
    flagState.integrationAutomationStepOnError = false
    flagState.integrationAutomationStepConditions = false
    flagState.integrationAutomationBranchSteps = false
    listReads.mockReset()
    listSystems.mockReset()
    listReads.mockResolvedValue(READS)
    listSystems.mockResolvedValue(SYSTEMS)
    useLocale().setLocale('zh-CN')
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  })

  afterEach(() => {
    for (const app of mounted.splice(0)) app.unmount()
    document.body.innerHTML = ''
    useLocale().setLocale('en')
  })

  it('req 1: either switch off hides the action, and a loaded one stays whole, read-only, and unsavable', async () => {
    const loadedRule = () => rule({
      enabled: true,
      actions: [
        { type: 'call_connection', config: storedCall() },
        { type: 'transform_records', config: storedTransform() },
      ],
    })

    const callOff = mountEditor({ rule: loadedRule() })
    await flush()
    const callOffPanel = trPanel(callOff.container, 1)
    expect(callOffPanel.textContent).toContain('没有开启')
    expect(callOffPanel.textContent).toContain('去掉两端空白')
    expect(fieldInput(callOffPanel, 'reshapeTarget').disabled).toBe(true)
    expect(fieldInput(callOffPanel, 'reshapeTarget').value).toBe('qty')
    expect(epSelectValue(callOffPanel.querySelector('[data-field="reshapeFrom"]'))).toBe('orders')
    expect(blockText(callOff.container, 'reshape:disabled')).toContain('没有开启')
    flowMode(callOff.container)
    await flush()
    expect(q(callOff.container, '[data-library-entry="transform_records"]'), 'off: the library is as it was').toBeNull()
    expect(q(callOff.container, '[data-library-coming="field_transform"]')).not.toBeNull()
    await addAction(callOff.container)
    expect(actionTypeOptions(callOff.container, 2)).not.toContain('transform_records')
    expect(actionTypeOptions(callOff.container, 1)).toContain('transform_records')
    release(callOff)
    const callOffSaved = vi.fn()
    const callOffSave = mountEditor({ rule: loadedRule(), onSave: callOffSaved })
    await flush()
    expect((q(callOffSave.container, '[data-action="save"]') as HTMLButtonElement).disabled).toBe(true)
    ;(q(callOffSave.container, '[data-action="save"]') as HTMLButtonElement).click()
    await flush()
    expect(callOffSaved).not.toHaveBeenCalled()
    expect(fieldInput(trPanel(callOffSave.container, 1), 'reshapeTarget').value).toBe('qty')
    release(callOffSave)

    flagState.integrationAutomationCallConnection = true
    const stepsOff = mountEditor({ rule: loadedRule(), onSave: vi.fn() })
    await flush()
    await addAction(stepsOff.container)
    expect(actionTypeOptions(stepsOff.container, 2)).not.toContain('transform_records')
    const stepsPanel = trPanel(stepsOff.container, 1)
    expect(stepsPanel.textContent).toContain('没有开步骤结果')
    expect(fieldInput(stepsPanel, 'reshapeStepName').value).toBe('tidy')
    expect(fieldInput(stepsPanel, 'reshapeStepName').disabled).toBe(true)
    expect(epSelectValue(stepsPanel.querySelector('[data-field="reshapeFn"]'))).toBe('trim')
    expect(blockText(stepsOff.container, 'reshape:disabled')).toContain('没有开步骤结果')
    expect((q(stepsOff.container, '[data-action="save"]') as HTMLButtonElement).disabled).toBe(true)
    release(stepsOff)

    flagState.integrationAutomationCallConnection = false
    flagState.automationStepOutputs = true
    const onlySteps = mountEditor({ rule: loadedRule() })
    await flush()
    flowMode(onlySteps.container)
    await flush()
    expect(q(onlySteps.container, '[data-library-entry="transform_records"]'), 'off: the library is as it was').toBeNull()
    expect(q(onlySteps.container, '[data-library-coming="field_transform"]')).not.toBeNull()
    release(onlySteps)

    flagState.integrationAutomationCallConnection = true
    flagState.automationStepOutputs = false
    const onlyCall = mountEditor({ rule: loadedRule() })
    await flush()
    flowMode(onlyCall.container)
    await flush()
    expect(q(onlyCall.container, '[data-library-entry="transform_records"] [data-library-reason-text="true"]')?.textContent)
      .toContain('automationStepOutputs')
    expect(blockText(onlyCall.container, 'reshape:disabled')).toContain('没有开步骤结果')
  }, 20000)

  it('req 2: it can be picked only after a named read or reshape, never first or inside a parallel branch', async () => {
    bothOn()
    const named = mountEditor({ rule: rule({ actions: [{ type: 'call_connection', config: storedCall() }] }) })
    await flush()
    const blockedFirst = actionChoice(named.container, 'transform_records', 0)
    expect(blockedFirst?.disabled).toBe(true)
    expect(blockedFirst?.textContent).toContain('前面要有起了名的读取或转换')
    await addAction(named.container)
    expect(actionChoice(named.container, 'transform_records', 1)?.disabled).toBe(false)

    const unnamed = mountEditor({
      rule: rule({ actions: [{ type: 'call_connection', config: storedCall({ stepKey: undefined, inputs: { key: 'SO-1' } }) }] }),
    })
    await flush()
    await addAction(unnamed.container)
    const blockedUnnamed = actionChoice(unnamed.container, 'transform_records', 1)
    expect(blockedUnnamed?.disabled).toBe(true)
    expect(blockedUnnamed?.textContent).toContain('前面要有起了名的读取或转换')

    const notify = mountEditor({
      rule: rule({
        actions: [{ type: 'send_notification', config: { userIds: ['user_1'], message: 'hi' } }],
        actionType: 'send_notification',
        actionConfig: { userIds: ['user_1'], message: 'hi' },
      }),
    })
    await flush()
    flowMode(notify.container)
    await flush()
    const reason = q(notify.container, '[data-library-entry="transform_records"] [data-library-reason-text="true"]')?.textContent ?? ''
    expect(reason).toContain('不能是第一个')
    expect(reason).toContain('起了名')
    expect(reason).toContain('不能放进并行分支')
    expect(BRANCH_AUTHORABLE_ACTION_TYPES as readonly string[]).not.toContain('transform_records')
    expect(CONDITION_BRANCH_AUTHORABLE_ACTION_TYPES).toContain('transform_records')

    const first = mountEditor({
      rule: rule({ actions: [{ type: 'transform_records', config: storedTransform() }] }),
    })
    await flush()
    expect(blockText(first.container, 'reshape:transform_first')).toContain('不能是第一个动作')
    expect((q(first.container, '[data-action="save"]') as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows a read or conversion that cannot be chosen, greyed out, with the same reason as the library', async () => {
    bothOn()
    const notify = {
      type: 'send_notification' as const,
      config: { userIds: ['user_1'], message: 'hi' },
    }
    const created = mountEditor({
      rule: rule({
        triggerType: 'record.created',
        triggerConfig: {},
        actions: [notify],
        actionType: 'send_notification',
        actionConfig: notify.config,
      }),
    })
    await flush()
    const read = actionChoice(created.container, 'call_connection')
    expect(read?.disabled).toBe(true)
    expect(read?.textContent).toContain('只能用在按钟点或按间隔')
    const convert = actionChoice(created.container, 'transform_records')
    expect(convert?.disabled).toBe(true)
    expect(convert?.textContent).toContain('前面要有起了名的读取或转换')
    flowMode(created.container)
    await flush()
    expect(q(created.container, '[data-library-entry="call_connection"] [data-library-reason-text="true"]')?.textContent)
      .toContain('只能用在按钟点或按间隔')
    expect(q(created.container, '[data-library-entry="transform_records"] [data-library-reason-text="true"]')?.textContent)
      .toContain('前面要有起了名的读取或转换')
    release(created)

    flagState.integrationAutomationCallConnection = false
    const off = mountEditor({
      rule: rule({
        triggerType: 'record.created',
        triggerConfig: {},
        actions: [notify],
        actionType: 'send_notification',
        actionConfig: notify.config,
      }),
    })
    await flush()
    expect(actionTypeOptions(off.container)).not.toContain('call_connection')
    expect(actionTypeOptions(off.container)).not.toContain('transform_records')
    flowMode(off.container)
    await flush()
    expect(q(off.container, '[data-library-entry="call_connection"]')).toBeNull()
    expect(q(off.container, '[data-library-entry="transform_records"]')).toBeNull()
  })

  it('req 3: the panel picks an earlier named step and edits source, target, processing and the empty value', async () => {
    bothOn()
    const { container } = mountEditor({
      rule: rule({
        actions: [
          { type: 'call_connection', config: storedCall({ stepKey: undefined, inputs: { key: 'SO-1' }, rowInput: { columns: { bonus: 'fld_name', flag: 'fld_flag' } } }) },
          { type: 'call_connection', config: storedCall() },
          { type: 'transform_records', config: storedTransform({ stepKey: '', source: { fromStep: '' }, mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ targetField: '', defaultValue: null }] }, output: undefined }) },
        ],
      }),
    })
    await flush()
    const panel = trPanel(container, 2)
    const from = panel.querySelector('[data-field="reshapeFrom"]')
    expect(epOptions(from).map((opt) => opt.value)).toEqual(['orders'])
    epSetSelect(from, 'orders')
    await flush()
    const source = panel.querySelector('[data-field="reshapeSource"]')
    expect(optionTexts(source)).not.toContain('constructor')
    expect(optionTexts(source).join(' ')).not.toContain('bad-name')
    expect(epOptions(source).map((opt) => opt.value)).toEqual(['', 'orderNo', 'qty'])
    clickBox(panel, '[data-field="reshapeWithRow"]')
    await flush()
    const withRow = epOptions(panel.querySelector('[data-field="reshapeSource"]')).map((opt) => opt.value)
    expect(withRow).toEqual(['', 'orderNo', 'qty', 'bonus', 'flag'])
    expect(withRow.join(' ')).not.toContain('fld_flag')
    expect(withRow.join(' ')).not.toContain('fld_name')

    ;(panel.querySelector('[data-field="reshapeFnAdd"]') as HTMLButtonElement).click()
    ;(panel.querySelector('[data-field="reshapeFnAdd"]') as HTMLButtonElement).click()
    await flush()
    const second = panel.querySelector('[data-reshape-fn="1"]') as HTMLElement
    epSetSelect(second.querySelector('[data-field="reshapeFn"]'), 'upper')
    await flush()
    ;(panel.querySelector('[data-reshape-fn="1"] [data-field="reshapeFnUp"]') as HTMLButtonElement).click()
    await flush()
    expect(epSelectValue(panel.querySelector('[data-reshape-fn="0"] [data-field="reshapeFn"]'))).toBe('upper')
    expect(epSelectValue(panel.querySelector('[data-reshape-fn="1"] [data-field="reshapeFn"]'))).toBe('trim')
    ;(panel.querySelector('[data-reshape-fn="0"] [data-field="reshapeFnRemove"]') as HTMLButtonElement).click()
    await flush()
    expect(panel.querySelectorAll('[data-reshape-fn]')).toHaveLength(1)
    const kinds = optionTexts(panel.querySelector('[data-field="reshapeDefaultKind"]'))
    expect(kinds).toEqual(expect.arrayContaining(['不另填', '空', '文字', '数字', '是', '否']))
  })

  it('req 4: fill adds one row per source column and skips target names already present', async () => {
    bothOn()
    const { container } = mountEditor({
      rule: rule({
        actions: [
          { type: 'call_connection', config: storedCall({ rowInput: { columns: { bonus: 'fld_name' } } }) },
          {
            type: 'transform_records',
            config: storedTransform({
              source: { fromStep: 'orders', withRow: true },
              mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ sourceField: 'orderNo', targetField: 'orderNo' }] },
              output: { columns: ['orderNo'] },
            }),
          },
        ],
      }),
    })
    await flush()
    const panel = trPanel(container, 1)
    expect(epOptions(panel.querySelector('[data-field="reshapeSource"]')).map((opt) => opt.value)).toContain('bonus')
    expect(panel.querySelector('[data-field="reshapeFill"]')?.textContent).toContain('按源列填好')
    ;(panel.querySelector('[data-field="reshapeFill"]') as HTMLButtonElement).click()
    await flush()
    const targets = valuesOf(panel, 'reshapeTarget')
    expect(targets).toEqual(['orderNo', 'qty'])
    expect(targets).not.toContain('bonus')
    ;(panel.querySelector('[data-field="reshapeFill"]') as HTMLButtonElement).click()
    await flush()
    expect(panel.querySelectorAll('[data-reshape-row]')).toHaveLength(2)
  })

  it('req 5: all eight processing steps can be filled, and text 1 stays distinct from the number 1', async () => {
    bothOn()
    const saved = vi.fn()
    const { container } = mountEditor({
      rule: rule({ actions: [{ type: 'call_connection', config: storedCall() }] }),
      onSave: saved,
    })
    await flush()
    await addAction(container)
    epSetSelect(row(container, 1).querySelector('.meta-rule-editor__action-header .el-select'), 'transform_records')
    await flush()
    const panel = trPanel(container, 1)
    epSetSelect(panel.querySelector('[data-field="reshapeFrom"]'), 'orders')
    await flush()
    setInput(panel, '[data-field="reshapeStepName"]', 'tidy')
    const mapping = panel.querySelector('[data-reshape-row="0"]') as HTMLElement
    expect(epOptions(mapping.querySelector('[data-field="reshapeSource"]')).map((opt) => opt.value)).toContain('qty')
    epSetSelect(mapping.querySelector('[data-field="reshapeSource"]'), 'qty')
    setInput(mapping, '[data-field="reshapeTarget"]', 'qty')
    const names = ['trim', 'upper', 'lower', 'toNumber', 'toDate', 'defaultValue', 'concat', 'dictMap']
    for (let index = 0; index < names.length; index += 1) {
      ;(mapping.querySelector('[data-field="reshapeFnAdd"]') as HTMLButtonElement).click()
    }
    await flush()
    for (let index = 0; index < names.length; index += 1) {
      epSetSelect(mapping.querySelector(`[data-reshape-fn="${index}"] [data-field="reshapeFn"]`), names[index])
    }
    await flush()
    epSetSelect(mapping.querySelector('[data-reshape-fn="4"] [data-field="reshapeDateFormat"]'), 'datetime')
    setInput(mapping.querySelector('[data-reshape-fn="5"]') as HTMLElement, '[data-field="reshapeLiteralText"]', '1')
    const concat = mapping.querySelector('[data-reshape-fn="6"]') as HTMLElement
    ;(concat.querySelector('[data-reshape-concat-field="qty"] input') as HTMLInputElement).click()
    setInput(concat, '[data-field="reshapeConcatSeparator"]', '-')
    clickBox(concat, '[data-field="reshapeConcatCurrent"]')
    for (let index = 0; index < 5; index += 1) {
      ;(concat.querySelector('[data-field="reshapeConcatValueAdd"]') as HTMLButtonElement).click()
    }
    await flush()
    const valueKinds = ['text', 'number', 'yes', 'no', 'empty']
    for (let index = 0; index < valueKinds.length; index += 1) {
      const value = concat.querySelector(`[data-reshape-concat-value="${index}"]`) as HTMLElement
      epSetSelect(value.querySelector('[data-field="reshapeLiteralKind"]'), valueKinds[index])
    }
    await flush()
    setInput(concat.querySelector('[data-reshape-concat-value="0"]') as HTMLElement, '[data-field="reshapeLiteralText"]', '1')
    setInput(concat.querySelector('[data-reshape-concat-value="1"]') as HTMLElement, '[data-field="reshapeLiteralNumber"]', '1')
    const dict = mapping.querySelector('[data-reshape-fn="7"]') as HTMLElement
    ;(dict.querySelector('[data-field="reshapeDictAdd"]') as HTMLButtonElement).click()
    ;(dict.querySelector('[data-field="reshapeDictAdd"]') as HTMLButtonElement).click()
    await flush()
    setInput(dict.querySelector('[data-reshape-dict="0"]') as HTMLElement, '[data-field="reshapeDictFrom"]', 'a')
    setInput(dict.querySelector('[data-reshape-dict="0"]') as HTMLElement, '[data-field="reshapeLiteralText"]', '1')
    setInput(dict.querySelector('[data-reshape-dict="1"]') as HTMLElement, '[data-field="reshapeDictFrom"]', 'b')
    epSetSelect(dict.querySelector('[data-reshape-dict="1"] [data-field="reshapeLiteralKind"]'), 'number')
    await flush()
    setInput(dict.querySelector('[data-reshape-dict="1"]') as HTMLElement, '[data-field="reshapeLiteralNumber"]', '1')
    epSetSelect(dict.querySelector('[data-field="reshapeDictFallback"]'), 'empty')
    epSetSelect(mapping.querySelector('[data-field="reshapeDefaultKind"]'), 'number')
    await flush()
    setInput(mapping, '[data-field="reshapeDefaultNumber"]', '1')
    await flush()

    const payload = await save(container, saved)
    expect(payload.actions[1].config).toEqual(EIGHT_CONFIG)
    const fns = (payload.actions[1].config.mapping as { fieldMappings: Array<{ transform: Array<{ args?: { value?: unknown; values?: unknown[] } }> }> }).fieldMappings[0].transform
    expect(fns[5].args?.value).toBe('1')
    expect(fns[6].args?.values?.[0]).toBe('1')
    expect(fns[6].args?.values?.[1]).toBe(1)
    expect(payload.actions[1].config).not.toHaveProperty('output')
  })

  it('req 6: renaming a step follows later references; deleting or moving it does not, and a reshape step is a real producer', async () => {
    bothOn()
    expect(checkCallConnectionDraftReferences([
      { type: 'call_connection', stepKey: 'orders', columns: ['orderNo', 'qty'] },
      { type: 'transform_records', stepKey: 'tidy', fromStep: 'orders', columns: ['qty'] },
      { type: 'call_connection', key: '{{steps.tidy.output.first.qty}}', columns: null },
    ])).toBeNull()
    expect(checkCallConnectionDraftReferences([
      { type: 'call_connection', stepKey: 'orders', columns: ['qty'] },
      { type: 'transform_records', stepKey: 'tidy', fromStep: 'orders', columns: ['qty'] },
      { type: 'call_connection', key: '{{steps.tidy.output.count}}', columns: null },
    ])).toBeNull()
    expect(checkCallConnectionDraftReferences([{ type: 'update_record', stepKey: 'orders', columns: null }])?.code).toBe('foreign_step_key')

    const following = () => rule({
      actions: [
        { type: 'call_connection', config: storedCall({ inputs: { key: 'SO-1' } }) },
        { type: 'transform_records', config: storedTransform() },
        { type: 'call_connection', config: storedCall({ stepKey: 'next', inputs: { key: '{{steps.orders.output.count}}' } }) },
      ],
    })
    const renamed = mountEditor({ rule: following() })
    await flush()
    setInput(ccPanel(renamed.container, 0), '[data-field="callConnectionStepKey"]', 'sales')
    await flush()
    expect(epSelectValue(trPanel(renamed.container, 1).querySelector('[data-field="reshapeFrom"]'))).toBe('sales')
    expect(epSelectValue(ccPanel(renamed.container, 2).querySelector('[data-field="callConnectionKeyRef"]')))
      .toBe('{{steps.sales.output.count}}')
    ;(row(renamed.container, 0).querySelector('button[title="移除动作"]') as HTMLButtonElement).click()
    await flush()
    expect(epSelectValue(trPanel(renamed.container, 0).querySelector('[data-field="reshapeFrom"]'))).toBe('sales')
    expect(blockText(renamed.container, 'reshape:ref:ref_unknown:0')).toContain('sales')
    expect(blockText(renamed.container, 'reshape:ref:ref_unknown:0')).toContain('不存在')
    release(renamed)

    const columnRef = () => rule({
      actions: [
        { type: 'call_connection', config: storedCall({ inputs: { key: 'SO-1' } }) },
        { type: 'transform_records', config: storedTransform() },
        { type: 'call_connection', config: storedCall({ stepKey: 'next', inputs: { key: '{{steps.tidy.output.first.qty}}' } }) },
      ],
    })
    const linked = mountEditor({ rule: columnRef() })
    await flush()
    const choices = optionTexts(ccPanel(linked.container, 2).querySelector('[data-field="callConnectionKeyRef"]'))
    expect(choices).toContain('tidy 的「qty」')
    expect(choices).toContain('tidy 的行数')
    expect(choices).toContain('orders 的「orderNo」')
    setInput(trPanel(linked.container, 1), '[data-field="reshapeStepName"]', 'neat')
    await flush()
    expect(epSelectValue(ccPanel(linked.container, 2).querySelector('[data-field="callConnectionKeyRef"]')))
      .toBe('{{steps.neat.output.first.qty}}')
    release(linked)

    const removed = mountEditor({ rule: columnRef() })
    await flush()
    ;(row(removed.container, 1).querySelector('button[title="移除动作"]') as HTMLButtonElement).click()
    await flush()
    expect(epSelectValue(ccPanel(removed.container, 1).querySelector('[data-field="callConnectionKeyRef"]')))
      .toBe('{{steps.tidy.output.first.qty}}')
    expect(blockText(removed.container, 'callConnection:ref_unknown:1')).toContain('tidy')
    release(removed)

    const moved = mountEditor({ rule: columnRef() })
    await flush()
    ;(row(moved.container, 1).querySelector('button[title="下移"]') as HTMLButtonElement).click()
    await flush()
    expect(epSelectValue(ccPanel(moved.container, 1).querySelector('[data-field="callConnectionKeyRef"]')))
      .toBe('{{steps.tidy.output.first.qty}}')
    expect(blockText(moved.container, 'callConnection:forward:1')).toContain('tidy')
    release(moved)

    const shifted = mountEditor({ rule: following() })
    await flush()
    ;(row(shifted.container, 0).querySelector('button[title="下移"]') as HTMLButtonElement).click()
    await flush()
    expect(epSelectValue(trPanel(shifted.container, 0).querySelector('[data-field="reshapeFrom"]'))).toBe('orders')
    expect(blockText(shifted.container, 'reshape:ref:forward:0')).toContain('orders')
    expect(blockText(shifted.container, 'reshape:ref:forward:0')).toContain('后面')
  }, 20000)

  describe('reads and conversions in condition branches', () => {
    const outerRead = { type: 'call_connection' as const, config: storedCall() }
    const branchRead = { type: 'call_connection' as const, config: storedCall({ stepKey: 'local', inputs: { key: '{{steps.orders.output.count}}' } }) }
    const branchTransform = { type: 'transform_records' as const, config: storedTransform({ source: { fromStep: 'local' } }) }
    const alt = { type: 'transform_records' as const, config: storedTransform({ stepKey: 'alt' }) }
    const branchStep = {
      type: 'condition_branch' as const,
      config: {
        branches: [{ key: 'first', conditions: { conjunction: 'AND', conditions: [] }, actions: [branchRead, branchTransform] }],
        defaultBranch: { key: 'other', actions: [alt] },
      },
    }
    const options = (select: Element | null) => epOptions(select).map(({ value }) => value)
    const branchRow = (container: ParentNode, index: number) => q(container, `[data-branch-action-index="${index}"]`)!
    const fallback = (container: ParentNode) => q(container, '[data-default-branch-action-index="0"]')!
    const from = (root: ParentNode) => q(root, '[data-field="reshapeFrom"]')
    const hint = (container: ParentNode) => q(container, '[data-action-config="condition_branch"] .meta-rule-editor__hint').textContent ?? ''
    const updateOnly = {
      type: 'condition_branch' as const,
      config: { branches: [{ key: 'a', conditions: { conjunction: 'AND', conditions: [] }, actions: [{ type: 'update_record' as const, config: { fields: {} } }] }] },
    }

    it('claims branch reads and conversions only when their switches allow them', async () => {
      const off = mountEditor({ rule: rule({ actions: [updateOnly] }) })
      await flush()
      expect(hint(off.container)).toContain('按条件走不同动作链')
      expect(hint(off.container)).not.toContain('当前还可读取')
      release(off)

      flagState.integrationAutomationBranchSteps = true
      flagState.integrationAutomationCallConnection = true
      const readOnly = mountEditor({ rule: rule({ actions: [updateOnly] }) })
      await flush()
      expect(hint(readOnly.container)).toContain('当前还可读取外部连接')
      expect(hint(readOnly.container)).toContain('开启「步骤结果」后可转换数据')
      release(readOnly)

      flagState.automationStepOutputs = true
      const both = mountEditor({ rule: rule({ actions: [updateOnly] }) })
      await flush()
      expect(hint(both.container)).toContain('当前还可读取外部连接和转换数据')
      release(both)

      const waiting = mountEditor({ rule: rule({ actions: [updateOnly, { type: 'wait_for_callback', config: {} }] }) })
      await flush()
      expect(hint(waiting.container)).not.toContain('当前还可读取')
      release(waiting)

      const recordTrigger = mountEditor({ rule: rule({ triggerType: 'record.created', triggerConfig: {}, actions: [updateOnly] }) })
      await flush()
      expect(hint(recordTrigger.container)).not.toContain('当前还可读取')
    })

    it('edits both scopes, follows visible renames, and sends the client half of the config', async () => {
      bothOn()
      flagState.integrationAutomationBranchSteps = true
      flagState.integrationAutomationStepOnError = true
      const saved = vi.fn()
      const last = { type: 'transform_records' as const, config: storedTransform({ stepKey: 'tail' }) }
      const { container } = mountEditor({ rule: rule({ actions: [outerRead, branchStep, last] }), onSave: saved })
      await flush()
      expect(options(from(branchRow(container, 1)))).toEqual(['orders', 'local'])
      expect(options(from(fallback(container)))).toEqual(['orders'])
      expect(options(from(row(container, 2)))).toEqual(['orders'])
      expect(q(branchRow(container, 0), '[data-field="callConnectionRowInput"]')).toBeNull()
      setInput(ccPanel(container), '[data-field="callConnectionStepKey"]', 'sales')
      await flush()
      setInput(branchRow(container, 0), '[data-field="callConnectionStepKey"]', 'detail')
      await flush()
      expect(epSelectValue(from(branchRow(container, 1)))).toBe('detail')
      expect(epSelectValue(from(fallback(container)))).toBe('sales')
      expect(epSelectValue(from(row(container, 2)))).toBe('sales')
      clickBox(branchRow(container, 1), '[data-field="continueOnError"]')
      await flush()
      const sent = await save(container, saved)
      const config = sent.actions[1].config as { branches: Array<{ actions: Array<{ config: Record<string, unknown> }> }>; defaultBranch: { actions: Array<{ config: Record<string, unknown> }> } }
      const [read, convert] = config.branches[0].actions
      expect(read.config).toEqual({ stepKey: 'detail', operation: branchRead.config.operation, inputs: { key: '{{steps.sales.output.count}}' } })
      expect(convert.config).toEqual({ stepKey: 'tidy', source: { fromStep: 'detail' }, mapping: branchTransform.config.mapping, onError: 'continue' })
      expect(config.defaultBranch.actions[0].config.source).toEqual({ fromStep: 'sales' })
    })

    it('offers a branch-only read and a conversion only after a named step, never in a sibling', async () => {
      bothOn()
      flagState.integrationAutomationBranchSteps = true
      const update = { type: 'update_record', config: { fields: {} } }
      const config = { branches: [{ key: 'a', actions: [update, update] }], defaultBranch: { key: 'b', actions: [update] } }
      const { container } = mountEditor({ rule: rule({ actions: [{ type: 'condition_branch', config }] }) })
      await flush()
      const select = (root: ParentNode) => q(root, '.el-select')
      expect(options(select(branchRow(container, 0)))).toContain('call_connection')
      const blockedConvert = epOptions(select(branchRow(container, 0))).find((opt) => opt.value === 'transform_records')
      expect(blockedConvert?.disabled).toBe(true)
      expect(blockedConvert?.textContent).toContain('前面要有起了名的读取或转换')
      epSetSelect(select(branchRow(container, 0)), 'call_connection')
      await flush()
      setInput(branchRow(container, 0), '[data-field="callConnectionStepKey"]', 'first')
      await flush()
      expect(epOptions(select(branchRow(container, 1))).find((opt) => opt.value === 'transform_records')?.disabled).toBe(false)
      const siblingConvert = epOptions(select(fallback(container))).find((opt) => opt.value === 'transform_records')
      expect(siblingConvert?.disabled).toBe(true)
      expect(siblingConvert?.textContent).toContain('前面要有起了名的读取或转换')
      expect(options(select(fallback(container)))).not.toContain('wait_for_callback')
      epSetSelect(select(branchRow(container, 1)), 'transform_records')
      await flush()
      expect(options(from(branchRow(container, 1)))).toEqual(['first'])
      expect(blockText(container, 'callConnection:choose_read:1')).toContain('请选择')
    })

    it('saves a new rule that reads only in a branch switched off while scheduled reads are off, and clears its conditions', async () => {
      bothOn()
      flagState.integrationAutomationBranchSteps = true
      flagState.integrationAutomationCallConnectionSchedule = false
      const saved = vi.fn()
      const only = { type: 'condition_branch' as const, config: { branches: [{ key: 'a', conditions: { conjunction: 'AND', conditions: [] }, actions: [{ type: 'call_connection', config: storedCall() }] }] } }
      try {
        const { container } = mountEditor({ rule: { ...rule({ actions: [only] }), id: undefined } as never, onSave: saved })
        await flush()
        expect(await save(container, saved)).toMatchObject({ enabled: false, conditions: null })
      } finally {
        flagState.integrationAutomationCallConnectionSchedule = true
      }
    })

    it('blocks deletion or a cross-branch reference without changing the stored reference', async () => {
      bothOn()
      flagState.integrationAutomationBranchSteps = true
      const loaded = mountEditor({ rule: rule({ actions: [outerRead, branchStep] }) })
      await flush()
      q(branchRow(loaded.container, 0), '[data-action="remove-branch-action"]')!.click()
      await flush()
      expect(epSelectValue(from(branchRow(loaded.container, 0)))).toBe('local')
      expect(blockText(loaded.container, 'reshape:ref:ref_unknown:2')).toContain('local')
      release(loaded)
      const cross = { ...branchStep, config: { ...branchStep.config, defaultBranch: { key: 'b', actions: [{ ...alt, config: storedTransform({ stepKey: 'alt', source: { fromStep: 'local' } }) }] } } }
      const sibling = mountEditor({ rule: rule({ actions: [outerRead, cross] }) })
      await flush()
      expect(blockText(sibling.container, 'reshape:ref:ref_unknown:4')).toContain('local')
      setInput(branchRow(sibling.container, 0), '[data-field="callConnectionStepKey"]', 'detail')
      await flush()
      expect(epSelectValue(from(fallback(sibling.container)))).toBe('local')
    })

    it('keeps loaded steps visible with the switch off and refuses ambiguous write-back', async () => {
      bothOn()
      const off = mountEditor({ rule: rule({ actions: [outerRead, branchStep] }) })
      await flush()
      expect(fieldInput(branchRow(off.container, 0), 'callConnectionStepKey').disabled).toBe(true)
      expect(blockText(off.container, 'callConnection:branch_off')).toContain('本部署没有开启')
      expect(listReads, 'only the top-level panel asks for the read list').toHaveBeenCalledTimes(1)
      expect(options(q(fallback(off.container), '.el-select'))).not.toContain('call_connection')
      release(off)
      flagState.integrationAutomationBranchSteps = true
      flagState.integrationAutomationRowWriteBack = true
      const rowInput = { columns: { value: 'fld_name' }, writeBack: { fld_flag: 'qty' } }
      const first = { ...outerRead, config: storedCall({ rowInput }) }
      const ambiguous = mountEditor({ rule: rule({ actions: [first, branchStep] }) })
      await flush()
      expect(blockText(ambiguous.container, 'callConnection:placement:ambiguous_write_back')).toContain('写回结果取决于分支')
    })
  })

  describe('writing the result back to the picked row', () => {
    const byRow = (writeBack?: Record<string, string>) => rule({
      enabled: false,
      actions: [{ type: 'call_connection', config: storedCall({ rowInput: { columns: { item: 'fld_name' }, ...(writeBack ? { writeBack } : {}) }, inputs: { key: '{{row.item}}' } }) }],
    })
    const section = (root: ParentNode) => ccPanel(root).querySelector('[data-field="callConnectionWriteBack"]')

    it('is offered only where the deployment has it on, and saves field to result column', async () => {
      bothOn()
      const without = mountEditor({ rule: byRow() })
      await flush()
      expect(section(without.container)).toBeNull()
      release(without)

      flagState.integrationAutomationRowWriteBack = true
      const saved = vi.fn()
      const { container } = mountEditor({ rule: byRow(), onSave: saved })
      await flush()
      ;(section(container)!.querySelector('[data-field="callConnectionWriteBackAdd"]') as HTMLButtonElement).click()
      await flush()
      for (const name of ['callConnectionWriteBackColumn', 'callConnectionWriteBackField']) {
        expect(section(container)!.querySelector(`[data-field="${name}"] .el-select__placeholder`)?.textContent, name).toBe('请选择')
      }
      expect(epOptions(section(container)!.querySelector('[data-field="callConnectionWriteBackColumn"]')).map((opt) => opt.value)).toEqual(['orderNo', 'qty'])
      epSetSelect(section(container)!.querySelector('[data-field="callConnectionWriteBackColumn"]'), 'qty')
      epSetSelect(section(container)!.querySelector('[data-field="callConnectionWriteBackField"]'), 'fld_flag')
      await flush()
      ;(section(container)!.querySelector('[data-field="callConnectionWriteBackAdd"]') as HTMLButtonElement).click()
      await flush()
      const second = section(container)!.querySelectorAll('[data-field="callConnectionWriteBackField"]')[1]
      expect(epOptions(second).map((opt) => opt.value), 'a field takes one column').not.toContain('fld_flag')
      ;(section(container)!.querySelectorAll('[data-field="callConnectionWriteBackRemove"]')[1] as HTMLButtonElement).click()
      await flush()
      ;(container.querySelector('[data-action="save"]') as HTMLButtonElement).click()
      await flush()
      const sent = saved.mock.calls[0][0] as { actions: Array<{ config: { rowInput: unknown } }> }
      expect(sent.actions[0].config.rowInput).toEqual({ columns: { item: 'fld_name' }, writeBack: { fld_flag: 'qty' } })
    })

    it('an unfinished write-back row says so, and a column the last step lacks is named separately from a bad picked-row name', async () => {
      bothOn()
      flagState.integrationAutomationRowWriteBack = true
      const unfinished = mountEditor({ rule: byRow() })
      await flush()
      ;(section(unfinished.container)!.querySelector('[data-field="callConnectionWriteBackAdd"]') as HTMLButtonElement).click()
      await flush()
      expect(blockText(unfinished.container, 'callConnection:write_back_incomplete:0')).toContain('有一行写回还没填完。请补齐，或删掉这一行。')
      expect(blockText(unfinished.container, 'callConnection:row_input:0')).toBe('')
      release(unfinished)

      const missing = mountEditor({ rule: byRow({ fld_flag: 'gone' }) })
      await flush()
      expect(blockText(missing.container, 'callConnection:write_back_column:0')).toContain('写回用了最后一步没有的列。请重新选择写回的来源列。')
      expect(blockText(missing.container, 'callConnection:row_input:0')).toBe('')
      release(missing)

      const badName = mountEditor({
        rule: rule({
          enabled: false,
          actions: [{ type: 'call_connection', config: storedCall({ rowInput: { columns: { '1bad': 'fld_name' } }, inputs: { key: 'SO-1' } }) }],
        }),
      })
      await flush()
      expect(blockText(badName.container, 'callConnection:row_input:0')).toContain('点选行要有 1 到 16')
      expect(blockText(badName.container, 'callConnection:write_back_incomplete:0')).toBe('')
      release(badName)

      const both = mountEditor({
        rule: rule({
          enabled: false,
          actions: [{
            type: 'call_connection',
            config: storedCall({ rowInput: { columns: { '1bad': 'fld_name' }, writeBack: { '': 'qty' } }, inputs: { key: 'SO-1' } }),
          }],
        }),
      })
      await flush()
      expect(blockText(both.container, 'callConnection:row_input:0')).toContain('点选行要有 1 到 16')
      expect(blockText(both.container, 'callConnection:write_back_incomplete:0')).toContain('有一行写回还没填完')
      release(both)

      const afterConvert = mountEditor({
        rule: rule({
          enabled: false,
          actions: [
            { type: 'call_connection', config: storedCall({ rowInput: { columns: { item: 'fld_name' }, writeBack: { fld_flag: 'orderNo' } }, inputs: { key: '{{row.item}}' } }) },
            { type: 'transform_records', config: storedTransform() },
          ],
        }),
      })
      await flush()
      expect(blockText(afterConvert.container, 'callConnection:write_back_column:0')).toContain('写回用了最后一步没有的列')
      release(afterConvert)

      listReads.mockResolvedValue([])
      const unknown = mountEditor({
        rule: rule({
          enabled: false,
          actions: [{
            type: 'call_connection',
            config: storedCall({ output: undefined, rowInput: { columns: { item: 'fld_name' }, writeBack: { fld_flag: 'gone' } }, inputs: { key: '{{row.item}}' } }),
          }],
        }),
      })
      await flush()
      expect(blockText(unknown.container, 'callConnection:write_back_column:0')).toBe('')

      const later = mountEditor({
        rule: rule({
          enabled: false,
          actions: [
            { type: 'call_connection', config: storedCall({ rowInput: { columns: { item: 'fld_name' } }, inputs: { key: '{{row.item}}' } }) },
            { type: 'call_connection', config: storedCall({ stepKey: 'more', rowInput: { columns: { item: 'fld_name' }, writeBack: { '': 'qty' } }, inputs: { key: 'SO-2' } }) },
          ],
        }),
      })
      await flush()
      expect(blockText(later.container, 'callConnection:write_back_incomplete:0')).toBe('')
      expect(blockText(later.container, 'callConnection:write_back_incomplete:1'), 'the second read shows no write-back lines to complete').toBe('')
      expect(blockText(later.container, 'callConnection:row_input:1')).toBe('')
      expect(blockText(later.container, 'callConnection:row_late:1')).toContain('点选行只能设在第一个「读取外部连接」上')
      ;(ccPanel(later.container, 1).querySelector('[data-field="callConnectionRowRemove"]') as HTMLButtonElement).click()
      await flush()
      expect(blockText(later.container, 'callConnection:row_late:1')).toBe('')
    })

    it('leaves a field a person cannot write out of the write-back list, and keeps one already stored', async () => {
      bothOn()
      flagState.integrationAutomationRowWriteBack = true
      const fields = [
        ...FIELDS,
        { id: 'fld_plm', name: '物料号', type: 'string', property: { humanWriteLock: 'plm_system' } },
        { id: 'fld_fixed', name: '固定', type: 'string', property: { readOnly: true } },
      ]
      const fresh = mountEditor({ rule: byRow(), fields })
      await flush()
      ;(section(fresh.container)!.querySelector('[data-field="callConnectionWriteBackAdd"]') as HTMLButtonElement).click()
      await flush()
      const added = section(fresh.container)!.querySelector('[data-field="callConnectionWriteBackField"]')
      expect(epOptions(added).map((opt) => opt.value).filter((id) => id === 'fld_plm' || id === 'fld_fixed')).toEqual([])
      expect(epOptions(ccPanel(fresh.container).querySelector('[data-field="callConnectionRowField"]')).map((opt) => opt.value)).toContain('fld_plm')
      release(fresh)

      const stored = mountEditor({ rule: byRow({ fld_plm: 'qty' }), fields })
      await flush()
      const kept = epOptions(section(stored.container)!.querySelector('[data-field="callConnectionWriteBackField"]'))
        .find((opt) => opt.value === 'fld_plm')
      expect(kept?.textContent).toContain('物料号')
      expect(kept?.textContent).toContain('这个字段不能写')
      const refusal = (container: HTMLElement) => blockText(container, 'callConnection:write_back_field:0')
      expect(refusal(stored.container)).toBe('动作 1：「物料号」不能写回，请换一个字段。')
      const gone = mountEditor({ rule: byRow({ fld_gone: 'qty' }), fields })
      await flush()
      expect(refusal(gone.container)).toBe('动作 1：写回到的字段已不在本表，请换一个字段。')
      const fine = mountEditor({ rule: byRow({ fld_name: 'qty' }), fields })
      await flush()
      expect(refusal(fine.container)).toBe('')
    })

    it('a step can let the later reads run when it fails; off, only a loaded choice shows', async () => {
      bothOn()
      const boxes = (container: HTMLElement) => container.querySelectorAll('[data-field="continueOnError"] input[type="checkbox"]')
      const off = mountEditor({ rule: byRow() })
      await flush()
      expect(boxes(off.container)).toHaveLength(0)
      release(off)

      flagState.integrationAutomationStepOnError = true
      const saved = vi.fn()
      const { container } = mountEditor({ rule: byRow(), onSave: saved })
      await flush()
      ;(boxes(container)[0] as HTMLInputElement).click()
      await flush()
      ;(container.querySelector('[data-action="save"]') as HTMLButtonElement).click()
      await flush()
      const sent = saved.mock.calls[0][0] as { actions: Array<{ config: Record<string, unknown> }> }
      expect(sent.actions[0].config.onError).toBe('continue')
      expect(sent.actions[0].config).not.toHaveProperty('continueOnError')
    })

    describe('a branch after a read', () => {
      const COUNT = 'steps.orders.output.count'
      const asking = (fieldId: string, operator = 'greater_than', value: unknown = 0) => rule({
        executionMode: 'workflow_job_v1',
        actions: [
          { type: 'call_connection', config: storedCall() },
          { type: 'condition_branch', config: { branches: [{ key: 'some', conditions: { conjunction: 'AND', conditions: [{ fieldId, operator, value }] }, actions: [{ type: 'send_notification', config: { userIds: ['u1'], message: 'm' } }] }] } },
        ],
      } as Partial<AutomationRule>)
      const fieldSelect = (container: ParentNode) => row(container, 1).querySelector('[data-condition-field]')!
      const hint = (container: ParentNode) => row(container, 1).querySelector('[data-branch-condition-field-missing]')?.textContent ?? null

      it('can ask for the row count and for a column of the only row', async () => {
        bothOn()
        flagState.integrationAutomationStepConditions = true
        const saved = vi.fn()
        const { container } = mountEditor({ rule: asking('fld_name', 'equals', 'x'), onSave: saved })
        await flush()
        const offered = epOptions(fieldSelect(container)).map((opt) => opt.value).filter((value) => value.startsWith('steps.'))
        expect(offered).toEqual([COUNT, 'steps.orders.output.first.orderNo', 'steps.orders.output.first.qty'])
        epSetSelect(fieldSelect(container), COUNT)
        await flush()
        epSetSelect(row(container, 1).querySelector('[data-condition-operator]')!, 'greater_than')
        await flush()
        setControl(row(container, 1).querySelector('[data-branch-condition-index="0"] input[type="number"], [data-branch-condition-index="0"] .el-input-number input')!, '3')
        await flush()
        const sent = await save(container, saved)
        const [branch] = sent.actions[1].config.branches as Array<{ conditions: { conditions: unknown[] } }>
        expect(branch.conditions.conditions).toEqual([{ fieldId: COUNT, operator: 'greater_than', value: 3 }])
      })

      it('says so, and does not save, where it is off or the step is not there', async () => {
        bothOn()
        const off = mountEditor({ rule: asking(COUNT) })
        await flush()
        expect(epOptions(fieldSelect(off.container)).map((opt) => opt.value).filter((value) => value.startsWith('steps.'))).toEqual([COUNT])
        expect(hint(off.container)).toContain('本部署没有开启')
        expect((q(off.container, '[data-action="save"]') as HTMLButtonElement).disabled).toBe(true)
        release(off)

        flagState.integrationAutomationStepConditions = true
        for (const fieldId of ['steps.gone.output.count', 'steps.orders.output.first.price', 'steps.orders.count']) {
          const wrong = mountEditor({ rule: asking(fieldId) })
          await flush()
          expect(hint(wrong.container), fieldId).toContain('没有这一步')
          release(wrong)
        }
        const right = mountEditor({ rule: asking(COUNT) })
        await flush()
        expect(hint(right.container)).toBeNull()
        setInput(ccPanel(right.container), '[data-field="callConnectionStepKey"]', 'sales')
        await flush()
        expect(epSelectValue(fieldSelect(right.container)), 'follows a rename').toBe('steps.sales.output.count')
        expect(hint(right.container)).toBeNull()
      })
    })

    it('goes from the screen with the last picked-row column', async () => {
      bothOn()
      flagState.integrationAutomationRowWriteBack = true
      const { container } = mountEditor({ rule: byRow({ fld_flag: 'qty' }) })
      await flush()
      ;(ccPanel(container).querySelector('[data-field="callConnectionRowRemove"]') as HTMLButtonElement).click()
      await flush()
      expect(section(container)).toBeNull()
    })

    it('a loaded one is kept, and can be removed, while the deployment has it off', async () => {
      bothOn()
      const saved = vi.fn()
      const { container } = mountEditor({ rule: byRow({ fld_flag: 'qty' }), onSave: saved })
      await flush()
      expect(section(container)!.textContent).toContain('没有开启写回')
      expect(section(container)!.querySelector('[data-field="callConnectionWriteBackAdd"]')).toBeNull()
      ;(section(container)!.querySelector('[data-field="callConnectionWriteBackRemove"]') as HTMLButtonElement).click()
      await flush()
      ;(container.querySelector('[data-action="save"]') as HTMLButtonElement).click()
      await flush()
      expect((saved.mock.calls[0][0] as { actions: Array<{ config: { rowInput: unknown } }> }).actions[0].config.rowInput).toEqual({ columns: { item: 'fld_name' } })
    })
  })

  it('req 7: the first read names a picked row by field name, the number can use it, and a rename follows', async () => {
    bothOn()
    const { container } = mountEditor({
      rule: rule({ actions: [{ type: 'call_connection', config: storedCall({ inputs: { key: 'SO-1' } }) }] }),
    })
    await flush()
    const panel = ccPanel(container)
    expect(panel.querySelector('[data-field="callConnectionRowInput"]')?.textContent).toContain('预览时用点选的那一行')
    ;(panel.querySelector('[data-field="callConnectionRowAdd"]') as HTMLButtonElement).click()
    await flush()
    expect(panel.querySelector('[data-field="callConnectionRowField"] .el-select__placeholder')?.textContent).toBe('请选择')
    setInput(panel, '[data-field="callConnectionRowName"]', 'urgent')
    epSetSelect(panel.querySelector('[data-field="callConnectionRowField"]'), 'fld_flag')
    await flush()
    const fieldTexts = optionTexts(panel.querySelector('[data-field="callConnectionRowField"]'))
    expect(fieldTexts).toContain('名称')
    expect(fieldTexts).toContain('是否加急')
    expect(fieldTexts).not.toContain('负责人')
    expect(fieldTexts.join(' ')).not.toContain('fld_')
    expect(epOptions(panel.querySelector('[data-field="callConnectionRowField"]')).find((opt) => opt.textContent?.includes('名称'))?.value).toBe('fld_name')
    expect(epOptions(panel.querySelector('[data-field="callConnectionKeyMode"]')).map((opt) => opt.value)).not.toContain('row')
    ;(panel.querySelector('[data-field="callConnectionRowAdd"]') as HTMLButtonElement).click()
    await flush()
    const names = [...panel.querySelectorAll('[data-field="callConnectionRowName"]')]
    setControl(names[1], 'item')
    const fields = [...panel.querySelectorAll('[data-field="callConnectionRowField"]')]
    epSetSelect(fields[1], 'fld_name')
    await flush()
    expect(epOptions(panel.querySelector('[data-field="callConnectionKeyMode"]')).map((opt) => opt.value)).toContain('row')
    epSetSelect(panel.querySelector('[data-field="callConnectionKeyMode"]'), 'row')
    await flush()
    const keyValues = epOptions(panel.querySelector('[data-field="callConnectionKeyRow"]')).map((opt) => opt.value)
    expect(keyValues).toEqual(['{{row.item}}'])
    expect(optionTexts(panel.querySelector('[data-field="callConnectionKeyRow"]')).join(' ')).not.toContain('urgent')

    const renamed = mountEditor({
      rule: rule({
        actions: [
          { type: 'call_connection', config: storedCall({ rowInput: { columns: { item: 'fld_name' } }, inputs: { key: '{{row.item}}' } }) },
          {
            type: 'transform_records',
            config: storedTransform({
              source: { fromStep: 'orders', withRow: true },
              mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ sourceField: 'item', targetField: 'item', transform: [{ fn: 'concat', args: { fields: ['item'] } }] }] },
            }),
          },
          { type: 'transform_records', config: storedTransform({ stepKey: 'plain', source: { fromStep: 'orders' }, mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ sourceField: 'item', targetField: 'kept' }] } }) },
        ],
      }),
    })
    await flush()
    setInput(ccPanel(renamed.container), '[data-field="callConnectionRowName"]', 'sku')
    await flush()
    expect(epSelectValue(ccPanel(renamed.container).querySelector('[data-field="callConnectionKeyRow"]'))).toBe('{{row.sku}}')
    expect(epSelectValue(trPanel(renamed.container, 1).querySelector('[data-field="reshapeSource"]'))).toBe('sku')
    expect((trPanel(renamed.container, 1).querySelector('[data-reshape-concat-field="sku"] input') as HTMLInputElement).checked).toBe(true)
    expect(epSelectValue(trPanel(renamed.container, 2).querySelector('[data-field="reshapeSource"]'))).toBe('item')

    const unknown = mountEditor({
      rule: rule({
        enabled: true,
        actions: [{ type: 'call_connection', config: storedCall({ rowInput: { columns: { item: 'fld_gone' } }, inputs: { key: 'SO-1' } }) }],
      }),
    })
    await flush()
    const unknownText = optionTexts(ccPanel(unknown.container).querySelector('[data-field="callConnectionRowField"]')).join(' ')
    expect(unknownText).toContain('不可用的字段')
    expect(unknownText).not.toContain('fld_gone')
    expect(blockText(unknown.container, 'callConnection:row_field:0')).toContain('item')
    expect(blockText(unknown.container, 'callConnection:row_field:0')).not.toContain('fld_gone')

    const checked = mountEditor({
      rule: rule({
        actions: [{ type: 'call_connection', config: storedCall({ rowInput: { columns: { urgent: 'fld_flag' } }, inputs: { key: '{{row.urgent}}' } }) }],
      }),
    })
    await flush()
    expect(epSelectValue(ccPanel(checked.container).querySelector('[data-field="callConnectionKeyRow"]'))).toBe('{{row.urgent}}')
    expect(blockText(checked.container, 'callConnection:row_checkbox:0')).toContain('勾选框')
  })

  it('a later read can use a column of the picked row, and can drop a row it may not carry', async () => {
    bothOn()
    const { container } = mountEditor({
      rule: rule({
        actions: [
          { type: 'call_connection', config: storedCall({ rowInput: { columns: { item: 'fld_name', urgent: 'fld_flag' } }, inputs: { key: 'SO-1' } }) },
          { type: 'call_connection', config: storedCall({ stepKey: 'lines', rowInput: { columns: { late: 'fld_name' } }, inputs: { key: 'SO-2' } }) },
        ],
      }),
    })
    await flush()
    const second = ccPanel(container, 1)
    epSetSelect(second.querySelector('[data-field="callConnectionKeyMode"]'), 'row')
    await flush()
    expect(epOptions(second.querySelector('[data-field="callConnectionKeyRow"]')).map((opt) => opt.value)).toEqual(['{{row.item}}'])
    expect(epSelectValue(second.querySelector('[data-field="callConnectionKeyRow"]'))).toBe('{{row.item}}')
    expect(blockText(container, 'callConnection:row_late:1')).not.toBe('')
    ;(second.querySelector('[data-field="callConnectionRowRemove"]') as HTMLButtonElement).click()
    await flush()
    expect(q(container, '[data-action="save-block-reason"][data-reason-key="callConnection:row_late:1"]')).toBeNull()
    expect(second.querySelector('[data-field="callConnectionRowName"]')).toBeNull()
  }, 20000)

  it('names typed letter by letter past another one leave the uses of that one alone', async () => {
    bothOn()
    const { container } = mountEditor({
      rule: rule({
        actions: [
          { type: 'call_connection', config: storedCall({ stepKey: 'a', rowInput: { columns: { x: 'fld_name', xy: 'fld_name' } }, inputs: { key: '{{row.x}}' } }) },
          { type: 'transform_records', config: storedTransform({ stepKey: 'ab', source: { fromStep: 'a' } }) },
          { type: 'transform_records', config: storedTransform({ stepKey: 'c', source: { fromStep: 'a' } }) },
          { type: 'transform_records', config: storedTransform({ stepKey: 'e', source: { fromStep: 'ab' } }) },
          { type: 'call_connection', config: storedCall({ stepKey: 'f', inputs: { key: '{{row.xy}}' } }) },
        ],
      }),
    })
    await flush()
    const names = () => [...ccPanel(container).querySelectorAll('[data-field="callConnectionRowName"]')]
    for (const typed of ['x', 'xz']) {
      setControl(names()[1], typed)
      await flush()
    }
    const keyOf = (index: number) => epSelectValue(ccPanel(container, index).querySelector('[data-field="callConnectionKeyRow"]'))
    expect([keyOf(0), keyOf(4)]).toEqual(['{{row.x}}', '{{row.xz}}'])
    // The first line gives its name up, the second takes it: a use of it is the second line's from then on.
    for (const [line, name] of [[0, ''], [1, 'x'], [0, 'w']] as const) {
      setControl(names()[line], name)
      await flush()
    }
    expect([keyOf(0), keyOf(4)]).toEqual(['{{row.x}}', '{{row.x}}'])
    for (const typed of ['a', 'ad']) {
      setInput(trPanel(container, 1), '[data-field="reshapeStepName"]', typed)
      await flush()
    }
    expect(epSelectValue(trPanel(container, 2).querySelector('[data-field="reshapeFrom"]'))).toBe('a')
    expect(epSelectValue(trPanel(container, 3).querySelector('[data-field="reshapeFrom"]'))).toBe('ad')
  }, 20000)

  it('a picked-row name never takes over a column that was read, nor a step the name of another', async () => {
    bothOn()
    const mapping = (sourceField: string) => ({ dialect: 'field_mappings_v1', fieldMappings: [{ sourceField, targetField: 'result' }] })
    const { container } = mountEditor({
      rule: rule({
        actions: [
          { type: 'call_connection', config: storedCall({ rowInput: { columns: { qtyA: 'fld_name' } }, inputs: { key: 'SO-1' } }) },
          { type: 'transform_records', config: storedTransform({ stepKey: 'tidy', source: { fromStep: 'orders', withRow: true }, mapping: mapping('qty') }) },
          { type: 'transform_records', config: storedTransform({ stepKey: 'last', source: { fromStep: 'orders', withRow: true }, mapping: mapping('qtyA') }) },
        ],
      }),
    })
    await flush()
    const source = (index: number) => epSelectValue(trPanel(container, index).querySelector('[data-field="reshapeSource"]'))
    const rowName = () => ccPanel(container).querySelector('[data-field="callConnectionRowName"]') as Element
    for (const typed of ['qty', 'qtyB']) {
      setControl(rowName(), typed)
      await flush()
    }
    expect([source(1), source(2)]).toEqual(['qty', 'qtyB'])

    const from = () => epSelectValue(trPanel(container, 2).querySelector('[data-field="reshapeFrom"]'))
    setInput(trPanel(container, 1), '[data-field="reshapeStepName"]', '')
    await flush()
    setInput(ccPanel(container), '[data-field="callConnectionStepKey"]', 'tidy')
    await flush()
    setInput(trPanel(container, 1), '[data-field="reshapeStepName"]', 'other')
    await flush()
    expect(from()).toBe('tidy')
  }, 20000)

  it('a stored date step without a format keeps the time, and a join says what it will include', async () => {
    bothOn()
    const stored = storedTransform({ mapping: { dialect: 'field_mappings_v1', fieldMappings: [
      { sourceField: 'orderNo', targetField: 'day', transform: [{ fn: 'toDate' }] },
      { sourceField: 'orderNo', targetField: 'joined', transform: [{ fn: 'concat', args: { fields: ['gone'], separator: '-' } }] },
    ] } })
    const saved = vi.fn()
    const { container } = mountEditor({ rule: rule({ actions: [{ type: 'call_connection', config: storedCall() }, { type: 'transform_records', config: stored }] }), onSave: saved })
    await flush()
    const panel = trPanel(container, 1)
    expect(epSelectValue(panel.querySelector('[data-field="reshapeDateFormat"]'))).toBe('datetime')
    expect((panel.querySelector('[data-field="reshapeConcatCurrent"] input') as HTMLInputElement).checked).toBe(true)
    expect(blockText(container, 'reshape:column_missing:1')).toContain('gone')
    clickBox(panel, '[data-reshape-concat-field="gone"]')
    await flush()
    clickBox(panel, '[data-reshape-concat-field="qty"]')
    await flush()
    const payload = await save(container, saved)
    const mappings = (payload.actions as Array<{ config: { mapping: { fieldMappings: Array<{ transform: unknown }> } } }>)[1].config.mapping.fieldMappings
    expect(mappings[0].transform).toEqual([{ fn: 'toDate' }])
    expect(mappings[1].transform).toEqual([{ fn: 'concat', args: { fields: ['qty'], separator: '-' } }])
  }, 20000)

  it('a second line with the same row name counts as an edit', async () => {
    bothOn()
    const { container } = mountEditor({
      rule: rule({ actions: [{ type: 'call_connection', config: storedCall({ rowInput: { columns: { item: 'fld_name' } }, inputs: { key: 'SO-1' } }) }] }),
    })
    await flush()
    const testRun = () => q(container, '[data-action="test"]') as HTMLButtonElement
    expect(testRun().disabled).toBe(false)
    ;(ccPanel(container).querySelector('[data-field="callConnectionRowAdd"]') as HTMLButtonElement).click()
    await flush()
    setControl([...ccPanel(container).querySelectorAll('[data-field="callConnectionRowName"]')][1], 'item')
    epSetSelect([...ccPanel(container).querySelectorAll('[data-field="callConnectionRowField"]')][1], 'fld_name')
    await flush()
    expect(testRun().disabled).toBe(true)
  }, 20000)

  it('refuses numbers it would change, keeps every table entry, and counts named steps as the server does', () => {
    const number = (text: string) => literalToValue({ kind: 'number', text: '', number: text })
    for (const changed of ['9007199254740993', '-9007199254740993', '1e-400', '1e999']) expect(number(changed), changed).toEqual({ ok: false })
    for (const [text, value] of [['0', 0], ['-0.0', -0], ['0e5', 0], ['1.5', 1.5], ['9007199254740991', 9007199254740991]] as const) expect(number(text), text).toEqual({ ok: true, value })
    const table = storedTransform({ mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ sourceField: 'qty', targetField: 'qty', transform: [{ fn: 'dictMap', args: { map: Object.fromEntries([['__proto__', 'X']]) } }] }] } })
    expect(JSON.stringify(buildTransformRecordsConfig(transformRecordsDraftFromConfig(table)))).toContain('{"__proto__":"X"}')
    const named = (count: number) => Array.from({ length: count }, (_, index) => ({ type: index < 4 ? 'call_connection' : 'transform_records', stepKey: `s${index}`, columns: null }))
    expect(checkCallConnectionDraftReferences(named(8))).toBeNull()
    expect(checkCallConnectionDraftReferences(named(9))).toEqual({ code: 'step_key_many', index: 8 })
  })

  it('a new rule that reads a picked row is sent switched off; another new rule says nothing about it', async () => {
    bothOn()
    const seed = (config: Record<string, unknown>) => {
      const { id: _id, sheetId: _sheet, enabled: _enabled, ...rest } = rule({ actions: [{ type: 'call_connection', config }] })
      return rest
    }
    const picked = vi.fn()
    const first = mountEditor({ rule: null, seedRule: seed(storedCall({ rowInput: { columns: { item: 'fld_name' } }, inputs: { key: '{{row.item}}' } })), onSave: picked })
    await flush()
    expect((await save(first.container, picked)).enabled).toBe(false)
    release(first)
    const plain = vi.fn()
    const second = mountEditor({ rule: null, seedRule: seed(storedCall({ inputs: { key: 'SO-1' } })), onSave: plain })
    await flush()
    expect(await save(second.container, plain)).not.toHaveProperty('enabled')
    release(second)
    flagState.integrationAutomationCallConnectionSchedule = false
    try {
      const off = vi.fn()
      const third = mountEditor({ rule: null, seedRule: seed(storedCall({ inputs: { key: 'SO-1' } })), onSave: off })
      await flush()
      expect((await save(third.container, off)).enabled, 'scheduled reads are off').toBe(false)
    } finally {
      flagState.integrationAutomationCallConnectionSchedule = true
    }
  }, 20000)

  it('one value listed twice in a table blocks the save instead of losing a line', async () => {
    bothOn()
    const { container } = mountEditor({
      rule: rule({
        actions: [
          { type: 'call_connection', config: storedCall() },
          { type: 'transform_records', config: storedTransform({ mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ sourceField: 'qty', targetField: 'qty', transform: [{ fn: 'dictMap', args: { map: { 1: 'one', 2: 'two' } } }] }] } }) },
        ],
      }),
    })
    await flush()
    expect(q(container, '[data-action="save-block-reason"][data-reason-key^="reshape:"]')).toBeNull()
    setControl([...trPanel(container, 1).querySelectorAll('[data-field="reshapeDictFrom"]')][1], '1')
    await flush()
    expect(blockText(container, 'reshape:dict_duplicate:1')).toContain('「1」')
  }, 20000)

  it('while scheduled reads are off, a rule that reads is preview only: a new one is saved switched off, an enabled one is not saved', async () => {
    bothOn()
    const actions = [{ type: 'call_connection', config: storedCall({ inputs: { key: 'SO-1' } }) }]
    const note = (container: Element) => ccPanel(container).querySelector('[data-field="callConnectionScheduleOff"]')
    const on = mountEditor({ rule: rule({ enabled: true, actions }) })
    await flush()
    expect(note(on.container)).toBeNull()
    expect(q(on.container, '[data-reason-key="callConnection:schedule_off"]')).toBeNull()

    flagState.integrationAutomationCallConnectionSchedule = false
    try {
      const off = mountEditor({ rule: rule({ enabled: true, actions }) })
      await flush()
      expect(note(off.container)?.textContent).toContain('本部署没有开启定时读取')
      expect(note(off.container)?.textContent).toContain('请用预览来读取')
      expect(blockText(off.container, 'callConnection:schedule_off')).toContain('请先停用再保存')
      expect((q(off.container, '[data-action="save"]') as HTMLButtonElement).disabled).toBe(true)

      const stored = mountEditor({ rule: rule({ enabled: false, actions }) })
      await flush()
      expect(q(stored.container, '[data-reason-key="callConnection:schedule_off"]')).toBeNull()
    } finally {
      flagState.integrationAutomationCallConnectionSchedule = true
    }
  }, 20000)

  it('when step results are also off, the schedule note does not point at a preview that is not there', async () => {
    bothOn()
    flagState.integrationAutomationCallConnectionSchedule = false
    flagState.automationStepOutputs = false
    try {
      const off = mountEditor({
        rule: rule({ enabled: true, actions: [{ type: 'call_connection', config: storedCall({ inputs: { key: 'SO-1' } }) }] }),
      })
      await flush()
      const note = ccPanel(off.container).querySelector('[data-field="callConnectionScheduleOff"]')
      expect(note?.textContent).toContain('本部署没有开启定时读取，也没有开启预览要用的步骤结果。这条规则暂时既不能定时运行，也不能预览。请联系管理员。')
      expect(note?.textContent).not.toContain('请用预览来读取')
    } finally {
      flagState.integrationAutomationCallConnectionSchedule = true
    }
  })

  it('req 8: a rule that uses a picked row says it can only be previewed, and an enabled rule cannot be saved', async () => {
    bothOn()
    const preview = mountEditor({
      rule: rule({
        enabled: true,
        actions: [{ type: 'call_connection', config: storedCall({ rowInput: { columns: { item: 'fld_name' } }, inputs: { key: '{{row.item}}' } }) }],
      }),
      onSave: vi.fn(),
    })
    await flush()
    expect(ccPanel(preview.container).querySelector('[data-field="callConnectionRowPreviewOnly"]')?.textContent).toContain('这样的规则只能预览，不能启用')
    expect(blockText(preview.container, 'callConnection:preview_only')).toContain('只能预览')
    expect(blockText(preview.container, 'callConnection:preview_only')).toContain('请先关闭这里，在规则列表里停用它，再回来修改。')
    expect(callConnectionBlockText('preview_only', null, false)).toContain('switch it off in the rule list')
    expect(callConnectionBlockText('schedule_off', null, true)).toContain('请先停用再保存')
    expect((q(preview.container, '[data-action="save"]') as HTMLButtonElement).disabled).toBe(true)

    const bare = mountEditor({ rule: rule({ actions: [{ type: 'call_connection', config: storedCall({ inputs: { key: 'SO-1' } }) }] }) })
    await flush()
    expect(ccPanel(bare.container).querySelector('[data-field="callConnectionRowPreviewOnly"]')).toBeNull()

    const saved = vi.fn()
    const off = mountEditor({
      rule: rule({
        enabled: false,
        actions: [{ type: 'call_connection', config: storedCall({ rowInput: { columns: { item: 'fld_name' } }, inputs: { key: '{{row.item}}' } }) }],
      }),
      onSave: saved,
    })
    await flush()
    const payload = await save(off.container, saved)
    expect(payload.actions[0].config).toMatchObject({ rowInput: { columns: { item: 'fld_name' } }, inputs: { key: '{{row.item}}' } })
  })

  it('req 9: column and parse refusals match the server sentence, and the screen says it in everyday words', async () => {
    bothOn()
    const path = 'actions[1].config'
    const clashConfig = {
      ...storedTransform({ source: { fromStep: 'orders', withRow: true } }),
      output: { columns: ['qty'] },
    }
    const clashParsed = parseTransformRecordsConfig(clashConfig, path)
    expect(clashParsed).not.toHaveProperty('error')
    const clash = checkTransformColumns(path, (clashParsed as { config: never }).config, ['orderNo', 'qty'], ['orderNo'])
    expect(clash?.message).toBe('actions[1].config.source.withRow: the picked row and the source step both have a column orderNo')
    const badDate = parseTransformRecordsConfig({
      stepKey: 'tidy',
      source: { fromStep: 'orders' },
      mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ sourceField: 'qty', targetField: 'qty', transform: [{ fn: 'toDate', args: { format: 'time' } }] }] },
    }, path)
    expect(badDate).toEqual({ error: 'actions[1].config.mapping.fieldMappings[0].transform[0].args.format is not valid for toDate' })

    const clashing = mountEditor({
      rule: rule({
        actions: [
          { type: 'call_connection', config: storedCall({ rowInput: { columns: { orderNo: 'fld_name' } }, inputs: { key: 'SO-1' } }) },
          { type: 'transform_records', config: clashConfig },
        ],
      }),
    })
    await flush()
    expect(blockText(clashing.container, 'reshape:column_clash:1')).toContain('orderNo')
    expect(blockText(clashing.container, 'reshape:column_clash:1')).toContain('都有')
    expect(blockText(clashing.container, 'reshape:column_clash:1')).not.toContain('withRow')

    const missing = mountEditor({
      rule: rule({
        actions: [
          { type: 'call_connection', config: storedCall() },
          { type: 'transform_records', config: storedTransform({ mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ sourceField: 'ghost', targetField: 'qty' }] } }) },
        ],
      }),
    })
    await flush()
    expect(blockText(missing.container, 'reshape:column_missing:1')).toContain('ghost')
    expect(blockText(missing.container, 'reshape:column_missing:1')).not.toContain('sourceField')

    const duplicate = mountEditor({
      rule: rule({
        actions: [
          { type: 'call_connection', config: storedCall() },
          {
            type: 'transform_records',
            config: storedTransform({
              mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ sourceField: 'qty', targetField: 'qty' }, { sourceField: 'orderNo', targetField: 'qty' }] },
            }),
          },
        ],
      }),
    })
    await flush()
    expect(blockText(duplicate.container, 'reshape:duplicate_target:1')).toContain('用了两次')
    expect(blockText(duplicate.container, 'reshape:duplicate_target:1')).toContain('qty')
    expect(trPanel(duplicate.container, 1).textContent ?? '').not.toMatch(BANNED)
  })

  it('req 10: the flow view and the library can add the action and show how many columns it writes', async () => {
    bothOn()
    const five = ['c1', 'c2', 'c3', 'c4', 'c5'].map((name) => ({ targetField: name, defaultValue: null }))
    const flow = buildAutomationFlow(rule({
      actions: [
        { type: 'call_connection', config: storedCall() },
        { type: 'transform_records', config: { output: { columns: ['c1', 'c2', 'c3', 'c4', 'c5'] }, mapping: { fieldMappings: [{ targetField: 'only' }] } } },
      ],
    }), { isZh: true, fieldLabel: (id) => id })
    expect(flow.steps[1].summary).toBe('转换读到的数据：5 列')
    expect(flow.steps[1].category).toBe('integration')
    const english = buildAutomationFlow(rule({
      actions: [{ type: 'transform_records', config: { mapping: { fieldMappings: five } } }],
    }), { isZh: false, fieldLabel: (id) => id })
    expect(english.steps[0].summary).toBe('Reshape the rows that were read: 5 columns')
    expect(english.steps[0].summary).not.toMatch(/transform/i)

    const { container } = mountEditor({
      rule: rule({
        actions: [
          { type: 'call_connection', config: storedCall() },
          { type: 'transform_records', config: storedTransform({ mapping: { dialect: 'field_mappings_v1', fieldMappings: five }, output: { columns: five.map((row) => row.targetField) } }) },
        ],
      }),
    })
    await flush()
    expect(row(container, 1).querySelector('[data-field="actionSummary"]')?.textContent?.trim()).toBe('转换读到的数据：5 列')
    flowMode(container)
    await flush()
    const summaries = [...container.querySelectorAll('[data-flow-step="true"]')].map((el) => el.querySelector('[data-flow-step-summary="true"]')?.textContent?.trim())
    expect(summaries).toContain('转换读到的数据：5 列')

    const library = mountEditor({ rule: rule({ actions: [{ type: 'call_connection', config: storedCall() }] }) })
    await flush()
    flowMode(library.container)
    await flush()
    const entry = q(library.container, '[data-library-entry="transform_records"]') as HTMLButtonElement
    expect(entry.disabled).toBe(false)
    entry.click()
    await flush()
    const added = [...library.container.querySelectorAll('[data-flow-step="true"]')].map((el) => ({
      type: el.getAttribute('data-step-type'),
      summary: el.querySelector('[data-flow-step-summary="true"]')?.textContent?.trim(),
    }))
    expect(added[1]).toEqual({ type: 'transform_records', summary: '转换读到的数据：1 列' })
  })

  it('req 11: saving and reopening restores every processing step', async () => {
    bothOn()
    const saved = vi.fn()
    const first = mountEditor({
      rule: rule({
        actions: [
          { type: 'call_connection', config: storedCall() },
          { type: 'transform_records', config: { ...EIGHT_CONFIG, output: { columns: ['qty'] } } },
        ],
      }),
      onSave: saved,
    })
    await flush()
    expectEightPanel(first.container, 1)
    const payload = await save(first.container, saved)
    expect(payload.actions[1].config).toEqual(EIGHT_CONFIG)
    expect(JSON.stringify(payload.actions[1].config)).not.toMatch(/"output"|trStepKey|trFromStep|trMappings/)

    const second = mountEditor({
      rule: rule({ actions: payload.actions as AutomationRule['actions'] }),
      onSave: vi.fn(),
    })
    await flush()
    expectEightPanel(second.container, 1)
  })

  it('req 12: everyday wording, token colors, and the host string is never shown', () => {
    const poisoned = { ...ORDERS, host: 'https://example.test/orders' }
    expect(JSON.stringify(normalizeReadSourceConfigRow(poisoned))).not.toContain('example.test')
    const keys = [
      'editor.libraryDescTransformRecords',
      'editor.libraryLockTransformSwitchOff',
      'editor.libraryLockTransformStepOutputsOff',
      'editor.libraryLockTransformNeedsEarlier',
      'callConnection.rowSection',
      'callConnection.rowName',
      'callConnection.rowField',
      'callConnection.rowAdd',
      'callConnection.rowFieldUnavailable',
      'callConnection.rowPreviewOnly',
      'callConnection.keyModeRow',
      'reshape.disabledCall',
      'reshape.disabledStepOutputs',
      'reshape.fromLabel',
      'reshape.stepNameLabel',
      'reshape.withRow',
      'reshape.fill',
      'reshape.sourceLabel',
      'reshape.targetLabel',
      'reshape.fnAdd',
      'reshape.defaultLabel',
      'reshape.dateTime',
      'reshape.dictFrom',
      'reshape.dictFallback',
      'reshape.concatCurrent',
      'reshape.needsEarlier',
    ] as const
    for (const key of keys) {
      expect(automationLabel(key, true), key).not.toMatch(BANNED)
      expect(automationLabel(key, false), key).not.toMatch(BANNED)
    }
    for (const name of ['trim', 'upper', 'lower', 'toNumber', 'toDate', 'defaultValue', 'concat', 'dictMap']) {
      expect(reshapeFunctionLabel(name, true), name).not.toMatch(BANNED)
      expect(reshapeFunctionLabel(name, false), name).not.toMatch(BANNED)
    }
    expect(automationActionTypeLabel('transform_records', true)).toBe('转换读到的数据')
    expect(automationActionTypeLabel('transform_records', false)).not.toMatch(BANNED)
    expect(transformRecordsSummaryText(5, true)).toBe('转换读到的数据：5 列')
    for (const code of ['switch_off', 'column_missing', 'column_clash', 'duplicate_target', 'transform_first', 'with_row']) {
      expect(transformBlockText(code, 0, true), code).not.toMatch(BANNED)
      expect(transformBlockText(code, 0, false), code).not.toMatch(BANNED)
    }
    for (const code of ['preview_only', 'row_checkbox', 'row_field', 'row_undeclared']) {
      expect(callConnectionBlockText(code, 0, true), code).not.toMatch(BANNED)
    }
    const source = readFileSync(resolve(__dirname, '../src/multitable/components/MetaAutomationTransformRecordsConfig.vue'), 'utf8')
    const style = source.slice(source.lastIndexOf('<style'))
    expect(style).toContain('var(--ms-')
    expect(style).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(style).not.toMatch(/rgb\(|hsl\(/)
  })

  it('req 12b: a rendered reshape step never shows the host or the internal words', async () => {
    bothOn()
    const { container } = mountEditor({
      rule: rule({
        actions: [
          { type: 'call_connection', config: storedCall({ rowInput: { columns: { item: 'fld_name' } }, inputs: { key: 'SO-1' } }) },
          { type: 'transform_records', config: { ...EIGHT_CONFIG, output: { columns: ['qty'] } } },
        ],
      }),
    })
    await flush()
    const visible = `${trPanel(container, 1).textContent ?? ''}\n${ccPanel(container).textContent ?? ''}`
    expect(visible).not.toContain('example.test')
    expect(visible).not.toMatch(BANNED)
    expect(container.textContent).not.toContain('example.test')
  })
})
