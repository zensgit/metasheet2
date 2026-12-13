import { multitableClient } from '../../../multitable/api/client'
import type { MetaField, MetaViewData } from '../../../multitable/types'
import type { AssistantPurchaseFollowUpSource } from '../../../multitable/api/businessAssistantDrafts'
import type { StockPreparationFillTarget } from './projectBoard'

export type PurchaseIntent = AssistantPurchaseFollowUpSource['intent']
export type PurchaseReadIntent = PurchaseIntent | 'all_purchases'
export const PURCHASE_CONDITIONS = {
  all_purchases: ['全部外购', 'All purchases'],
  unanswered_purchases: ['未回复', 'Awaiting reply'],
  unfinished_purchases: ['未完成', 'Unfinished'],
  unanswered_unfinished_purchases: ['未回复且未完成', 'Awaiting reply and unfinished'],
} as const satisfies Record<PurchaseReadIntent, readonly [string, string]>

export const PROCUREMENT_PAGE_SIZE = 200

export const PROCUREMENT_FIELDS = {
  projectNo: ['项目号', 'project number'],
  active: ['有效', 'active'],
  makeOrBuy: ['自制/外购及其字典', 'make-or-buy dictionary'],
  procurementReply: ['采购回复', 'procurement reply'],
  procurementDone: ['采购完成', 'procurement completion'],
  procurementReplyDate: ['采购回复日期', 'reply date'],
  componentName: ['名称', 'component name'],
  componentCode: ['图号', 'drawing number'],
  componentSourceId: ['PLM 物料ID', 'PLM material ID'],
} as const

type FieldKey = keyof typeof PROCUREMENT_FIELDS
type Bindings = Partial<Record<FieldKey, string>>
type ProcurementSource = StockPreparationFillTarget & { fieldId: string; projectFieldId: string }
export type PurchaseChoice = ProcurementSource & { value: string }

export const FOLLOW_UP_GROUPS = {
  purchased: ['外购', 'Purchased'],
  unanswered: ['未回复', 'Awaiting reply'],
  replied_unfinished: ['已回复未完成', 'Replied and unfinished'],
  unanswered_unfinished: ['未回复未完成', 'Awaiting reply and unfinished'],
  unknown_class: ['自制/外购未判定', 'Make-or-buy undetermined'],
  unknown_done: ['采购完成状态未判定', 'Completion undetermined'],
  unknown_reply: ['采购回复无法判定', 'Reply undetermined'],
} as const
export type FollowUpGroup = keyof typeof FOLLOW_UP_GROUPS
export interface FollowUpRow {
  id: string
  group: FollowUpGroup
  label: string | null
  manual: boolean
  replyDate: string | null
}

type ProcurementResult =
  | { kind: 'unavailable' }
  | { kind: 'missing'; fields: FieldKey[] }
  | { kind: 'dictionary' }
  | { kind: 'choose'; source: ProcurementSource; options: string[] }
  | {
    kind: 'answer'
    choice: PurchaseChoice
    canSaveView?: boolean
    windowMayBePartial?: boolean
    viewName: string
    reviewed: number
    matched: number
    distinctMaterials: number | null
    rows: FollowUpRow[]
  }

function visibleBindings(view: MetaViewData): Bindings {
  const bindings: Bindings = {}
  const issued = view.meta?.stockPreparationProcurementFields
  const permissions = view.meta?.permissions?.fieldPermissions
  for (const key of Object.keys(PROCUREMENT_FIELDS) as FieldKey[]) {
    const id = issued?.[key]
    if (typeof id !== 'string' || !id || !view.fields.some(field => field.id === id)) continue
    // The fill view hides its active flag for display. Only the host can bind this flag after
    // checking field read permission. Do not use display-hidden columns for evidence or text.
    if (key !== 'active' && permissions?.[id]?.visible !== true) continue
    bindings[key] = id
  }
  return bindings
}

function purchaseOptions(field: MetaField | undefined): string[] {
  const entries = field?.options ?? []
  const values = entries.map(option => option.value)
  if (values.some(value => typeof value !== 'string' || !value.trim()) || new Set(values).size !== values.length) return []
  return values
}

function textCell(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function classify(
  intent: PurchaseReadIntent, selected: string, options: ReadonlySet<string>, cell: (key: FieldKey) => unknown,
): FollowUpGroup | null {
  const value = cell('makeOrBuy')
  // The selected option was revalidated for this view. No status fields are needed for this read.
  if (intent === 'all_purchases') return value === selected ? 'purchased' : null
  const reply = cell('procurementReply')
  const done = cell('procurementDone')
  if (intent === 'unanswered_unfinished_purchases' && (done === true || textCell(reply) !== null)) return null
  if (typeof value !== 'string' || !options.has(value)) return 'unknown_class'
  if (value !== selected) return null
  if (intent !== 'unanswered_purchases') {
    if (done === true) return null
    if (done !== false) return 'unknown_done'
  }
  if (reply != null && typeof reply !== 'string') return 'unknown_reply'
  const replied = textCell(reply) !== null
  if (intent !== 'unanswered_purchases') return replied ? 'replied_unfinished' : 'unanswered_unfinished'
  return replied ? null : 'unanswered'
}

export async function readProcurementFollowUp(
  intent: PurchaseReadIntent,
  projectNo: string,
  target: StockPreparationFillTarget,
  choice: PurchaseChoice | undefined,
  isCurrent: () => boolean,
): Promise<ProcurementResult> {
  const { sheetId, viewId } = target
  if (!sheetId || !viewId || !projectNo || !isCurrent()) return { kind: 'unavailable' }
  const policy = await multitableClient.businessAssistantCapabilities(sheetId)
  if (!isCurrent() || policy.enabled !== true || policy.mode !== 'inherit') return { kind: 'unavailable' }

  const sameTarget = choice?.sheetId === sheetId && choice.viewId === viewId
  const view = await multitableClient.loadAssistantView({
    sheetId, viewId, offset: 0, limit: sameTarget ? PROCUREMENT_PAGE_SIZE : 1,
    ...(sameTarget ? { viewerFilter: JSON.stringify({
      conditions: [{ fieldId: choice.projectFieldId, operator: 'is', value: projectNo }],
    }) } : {}),
  })
  if (!isCurrent() || view.id !== sheetId || view.view?.sheetId !== sheetId || view.view.id !== viewId
    || view.meta?.permissions?.viewPermissions?.[viewId]?.canAccess !== true || view.meta.warnings?.length) {
    return { kind: 'unavailable' }
  }
  const fields = visibleBindings(view)
  const required: FieldKey[] = ['projectNo', 'active', 'makeOrBuy']
  if (intent !== 'all_purchases') {
    required.push('procurementReply')
    if (intent !== 'unanswered_purchases') required.push('procurementDone', 'procurementReplyDate')
  }
  const missing = required.filter(key => !fields[key])
  if (missing.length) return { kind: 'missing', fields: missing }
  const options = purchaseOptions(view.fields.find(field => field.id === fields.makeOrBuy))
  if (!options.length) return { kind: 'dictionary' }
  const source = { sheetId, viewId, fieldId: fields.makeOrBuy!, projectFieldId: fields.projectNo! }
  if (!sameTarget || choice.fieldId !== source.fieldId || choice.projectFieldId !== source.projectFieldId || !options.includes(choice.value)) {
    return { kind: 'choose', source, options }
  }

  const rows: FollowUpRow[] = []
  const optionSet = new Set(options)
  const materials = new Set<string>()
  let reviewed = 0
  let matched = 0
  let hasReliableIds = Boolean(fields.componentSourceId)
  for (const record of view.rows.slice(0, PROCUREMENT_PAGE_SIZE)) {
    const cell = (key: FieldKey): unknown => fields[key] ? record.data[fields[key]!] : undefined
    // Match the board's pull-target scan: only explicit false retires a row. The stored fill
    // view may further require true. Both tests apply to the current user's returned rows.
    if (textCell(cell('projectNo')) !== projectNo || cell('active') === false) continue
    reviewed++
    const group = classify(intent, choice.value, optionSet, cell)
    if (!group) continue
    if (group === 'purchased' || group === 'unanswered' || group === 'replied_unfinished' || group === 'unanswered_unfinished') {
      matched++
      const sourceId = textCell(cell('componentSourceId'))
      if (sourceId) materials.add(sourceId)
      else hasReliableIds = false
    }
    const name = textCell(cell('componentName'))
    const code = textCell(cell('componentCode'))
    rows.push({
      id: record.id, group, label: name && code && name !== code ? `${name} · ${code}` : name ?? code,
      manual: view.meta.permissions.rowActionOverrides?.[record.id]?.manualSupplement === true,
      replyDate: intent === 'unfinished_purchases' ? textCell(cell('procurementReplyDate')) : null,
    })
  }
  return {
    kind: 'answer', choice,
    canSaveView: (intent === 'unanswered_purchases' || intent === 'unfinished_purchases')
      && view.meta.permissions.viewPermissions?.[viewId]?.canConfigure === true,
    // Count the returned window before any local filtering. Native totals can precede permission filtering.
    windowMayBePartial: view.page?.hasMore === true || view.rows.length >= PROCUREMENT_PAGE_SIZE,
    viewName: view.view.name, reviewed, matched,
    distinctMaterials: hasReliableIds ? materials.size : null, rows,
  }
}

export type ProcurementFollowUp = Awaited<ReturnType<typeof readProcurementFollowUp>>
