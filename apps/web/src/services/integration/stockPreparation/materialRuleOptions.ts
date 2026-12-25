import type { DispositionPlan, PresetId } from './materialDisposition'

// These describe suggestions only. A choice never grants permission or changes a PLM row.
export const actionChoices = {
  quantity_increase: ['choose', 'update', 'supplement', 'independent'],
  quantity_decrease: ['choose', 'update'],
  added: ['choose', 'append'],
  spec_changed: ['choose', 'update', 'independent'],
  material_changed: ['choose', 'update', 'independent'],
  designer_changed: ['must', 'warn', 'log'],
  remark_changed: ['must', 'warn', 'log'],
} as const
export const manualChoices = {
  lead_days: ['keep', 'clear', 'reconfirm'],
  purchase_reply: ['keep', 'clear', 'reconfirm'],
  arrival_date: ['keep', 'recalculate', 'reconfirm'],
  warehouse_status: ['keep', 'initialize', 'reconfirm'],
  owner: ['keep', 'reassign'],
} as const

type Options = Record<string, readonly string[]>
type Preferences<T extends Options> = { [K in keyof T]?: T[K][number] }
export type RuleActions = Preferences<typeof actionChoices>
export type ManualPolicies = Preferences<typeof manualChoices>

export function readPreferences<T extends Options>(input: unknown, choices: T): Preferences<T> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const proto = Object.getPrototypeOf(input)
  const entries = Object.entries(input)
  if ((proto !== Object.prototype && proto !== null) || !entries.length ||
    !entries.every(([key, value]) => Object.prototype.hasOwnProperty.call(choices, key)
      && typeof value === 'string' && choices[key].includes(value))) return null
  return Object.fromEntries(entries) as Preferences<T>
}

export function samePreferences(a: DispositionPlan, b: DispositionPlan) {
  return (Object.keys(actionChoices) as (keyof RuleActions)[]).every(k => a.actions?.[k] === b.actions?.[k])
    && (Object.keys(manualChoices) as (keyof ManualPolicies)[]).every(k => a.manual?.[k] === b.manual?.[k])
}

export function suggestedActions(preset: PresetId): Required<RuleActions> {
  return {
    quantity_increase: preset === 'std' ? 'supplement' : preset === 'spare' ? 'independent' : 'choose',
    quantity_decrease: 'choose',
    added: preset === 'custom' ? 'choose' : 'append',
    spec_changed: 'choose',
    material_changed: 'choose',
    designer_changed: 'log',
    remark_changed: preset === 'custom' ? 'warn' : 'log',
  }
}
export const suggestedManual: Required<ManualPolicies> = {
  lead_days: 'keep', purchase_reply: 'keep', arrival_date: 'reconfirm', warehouse_status: 'initialize', owner: 'keep',
}

type Labels = readonly [string, string]
export const optionNames: Record<keyof RuleActions | keyof ManualPolicies, Labels> = {
  quantity_increase: ['数量增加', 'Quantity increase'], quantity_decrease: ['数量减少', 'Quantity decrease'],
  added: ['新增物料', 'New material'], spec_changed: ['型号规格变化', 'Specification change'],
  material_changed: ['材质变化', 'Material change'], designer_changed: ['设计人员变化', 'Designer change'],
  remark_changed: ['备注变化', 'Remark change'], lead_days: ['备料天数', 'Preparation days'],
  purchase_reply: ['采购回复', 'Purchasing reply'], arrival_date: ['预计到货日期', 'Expected arrival'],
  warehouse_status: ['仓库完成状态', 'Warehouse completion'], owner: ['业务负责人', 'Business owner'],
}
export const choiceNames = {
  choose: ['每次人工选择', 'Decide each time'], update: ['建议改原行', 'Suggest updating the original'],
  supplement: ['建议补差额', 'Suggest adding the difference'], independent: ['建议新增独立需求', 'Suggest independent demand'],
  append: ['建议新增行', 'Suggest adding a row'], must: ['必须确认', 'Must confirm'],
  warn: ['提示变化', 'Flag change'], log: ['仅记录', 'Log only'],
  keep: ['沿用', 'Keep'], clear: ['清空', 'Clear'], reconfirm: ['重新确认', 'Reconfirm'],
  recalculate: ['重新计算', 'Recalculate'], initialize: ['新行初始化', 'Initialize new rows'],
  reassign: ['按流程重新分配', 'Reassign via workflow'],
} as const

export function preferenceDifferences(a: DispositionPlan, b: DispositionPlan) {
  const before = { ...suggestedActions(a.preset), ...a.actions, ...suggestedManual, ...a.manual }
  const after = { ...suggestedActions(b.preset), ...b.actions, ...suggestedManual, ...b.manual }
  return (Object.keys(before) as (keyof typeof before)[]).filter(k => before[k] !== after[k])
    .map(key => ({ key, before: before[key], after: after[key] }))
}
