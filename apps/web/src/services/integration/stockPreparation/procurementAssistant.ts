import { multitableClient } from '../../../multitable/api/client'
import type { MetaField, MetaViewData } from '../../../multitable/types'
import type { AssistantPurchaseFollowUpSource } from '../../../multitable/api/businessAssistantDrafts'
import type { StockPreparationFillTarget } from './projectBoard'
import type { PurchaseFilters } from './purchaseQueryLanguage'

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
type RiskTier = NonNullable<PurchaseFilters['tier']>
export type PurchaseSignals = {
  tier: RiskTier | null
  state: 'completed' | 'unknown' | 'overdue' | 'dueSoon' | 'undated' | 'later'
  response: 'replied' | 'awaiting' | 'unclearReply' | null
  due: string | null
}
const countKeys = ['total', 'completed', 'unknown', 'overdue', 'dueSoon', 'undated', 'awaiting', 'unclearReply'] as const
type Counts = Record<typeof countKeys[number], number>
export type PurchaseReport = {
  kind: NonNullable<PurchaseFilters['report']>
  today: string
  through: string
  timeZone: string
  tiers: Record<RiskTier, number>
  totals: Counts
  suppliers: Array<Counts & { supplier: string | null }>
}
export interface FollowUpRow {
  supplier?: string | null
  signals?: PurchaseSignals
  id: string
  group: FollowUpGroup
  label: string | null
  manual: boolean
  replyDate: string | null
}

type SupplierGroup = { supplier: string | null; count: number; amountCnyCents?: number | null }
type DeliveryPeriod = { from?: string; to: string; today: string; timeZone: string }

type ProcurementResult =
  | { kind: 'unavailable' }
  | { kind: 'too_large' | 'filter_unavailable' }
  | { kind: 'missing'; fields: FieldKey[] }
  | { kind: 'dictionary' }
  | { kind: 'choose'; source: ProcurementSource; options: string[] }
  | {
    kind: 'answer'
    choice: PurchaseChoice
    canSaveView?: boolean
    canCreateFollowUp?: boolean
    projectTotal?: boolean
    truncated?: boolean
    windowMayBePartial?: boolean
    viewName: string
    reviewed: number
    report?: PurchaseReport
    supplierGroups?: SupplierGroup[]
    deliveryPeriod?: DeliveryPeriod
    amountCnyCents?: number | null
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

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const confirmedGroups: Record<PurchaseReadIntent, readonly string[]> = {
  all_purchases: ['purchased'],
  unanswered_purchases: ['unanswered'],
  unfinished_purchases: ['replied_unfinished', 'unanswered_unfinished'],
  unanswered_unfinished_purchases: ['unanswered_unfinished'],
}

function validCounts(c: Counts) {
  if (!c || !countKeys.every(key => isCount(c[key]))) return false
  const open = c.total - c.completed - c.unknown
  return c.overdue + c.dueSoon + c.undated <= open && c.awaiting + c.unclearReply <= open
}

function validDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value)
}

function validReport(r: PurchaseReport | undefined, kind: PurchaseReport['kind'], matched: number, rows: FollowUpRow[]) {
  if (!r || r.kind !== kind || !validDay(r.today) || !validDay(r.through)
    || Date.parse(r.through) - Date.parse(r.today) !== 6 * 86400000
    || !r.timeZone || typeof r.timeZone !== 'string' || !validCounts(r.totals) || r.totals.total !== matched
    || !Array.isArray(r.suppliers) || r.suppliers.length > matched) return false
  const tiers = r.tiers
  if (!tiers || ![tiers.urgent, tiers.attention, tiers.routine].every(isCount)
    || tiers.urgent + tiers.attention + tiers.routine !== matched - r.totals.completed) return false
  const remaining = { ...tiers }
  for (const row of rows) {
    const s = row.signals
    if (!s || (s.due !== null && !validDay(s.due))) return false
    const tier = s.state === 'completed' ? null : s.state === 'overdue' || (s.state === 'dueSoon' && s.due === r.today)
      ? 'urgent' : s.state === 'later' && s.response === 'replied' ? 'routine' : 'attention'
    if (s.tier !== tier || (tier && --remaining[tier] < 0)) return false
    if (s.state === 'completed' || s.state === 'unknown') {
      if (s.response !== null) return false
    } else if (s.state !== (!s.due ? 'undated' : s.due < r.today ? 'overdue' : s.due <= r.through ? 'dueSoon' : 'later')
      || !s.response || !['replied', 'awaiting', 'unclearReply'].includes(s.response)) return false
  }
  if (kind !== 'suppliers') return r.suppliers.length === 0 && rows.every(row => row.supplier === undefined)
  const names = new Set<string | null>()
  for (const g of r.suppliers) {
    if (!validCounts(g) || !g.total || (g.supplier !== null && typeof g.supplier !== 'string') || names.has(g.supplier)) return false
    names.add(g.supplier)
  }
  if (rows.some(row => row.supplier === undefined || !names.has(row.supplier))) return false
  return countKeys.every(key => r.suppliers.reduce((sum, g) => sum + g[key], 0) === r.totals[key])
}

function projectAnswer(
  result: unknown, projectNo: string, choice: PurchaseChoice, intent: PurchaseReadIntent, filters: PurchaseFilters,
): ProcurementResult {
  const unavailable = { kind: 'unavailable' } as const
  if (!result || typeof result !== 'object') return unavailable
  const data = result as Record<string, unknown>
  const filtered = Object.keys(filters).length > 0
  const amount = data.amountCnyCents
  if (filters.sumCny && amount !== null && !isCount(amount)) return unavailable
  const { reviewed, matched, distinctMaterials, truncated, viewName, rows } = data
  if (data.sheetId !== choice.sheetId || data.viewId !== choice.viewId || data.projectNo !== projectNo
    || typeof viewName !== 'string' || !isCount(reviewed) || !isCount(matched) || matched > reviewed
    || (distinctMaterials !== null && (!isCount(distinctMaterials) || distinctMaterials > matched))
    || !Array.isArray(rows) || rows.length > PROCUREMENT_PAGE_SIZE || rows.length > reviewed
    || typeof truncated !== 'boolean' || (truncated && (rows.length !== PROCUREMENT_PAGE_SIZE || reviewed <= rows.length))) return unavailable
  const supplierGroups: SupplierGroup[] = []
  if (filters.groupSupplier) {
    if (!Array.isArray(data.supplierGroups) || data.supplierGroups.length > matched) return unavailable
    const names = new Set<string | null>()
    for (const item of data.supplierGroups) {
      if (!item || (item.supplier !== null && typeof item.supplier !== 'string') || names.has(item.supplier)
        || !isCount(item.count) || item.count === 0
        || (filters.sumCny && item.amountCnyCents !== null && !isCount(item.amountCnyCents))) return unavailable
      names.add(item.supplier)
      supplierGroups.push({ supplier: item.supplier, count: item.count, amountCnyCents: filters.sumCny ? item.amountCnyCents : undefined })
    }
    if (supplierGroups.reduce((n, item) => n + item.count, 0) !== matched) return unavailable
  }
  let deliveryPeriod: DeliveryPeriod | undefined
  if (filters.deliveryWindow) {
    const period = data.deliveryPeriod as Partial<DeliveryPeriod> | undefined
    const day = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    if (!period || !day(period.today) || !day(period.to) || typeof period.timeZone !== 'string'
      || (filters.deliveryWindow === 'overdue' ? period.from !== undefined : !day(period.from))) return unavailable
    deliveryPeriod = { today: period.today, from: period.from, to: period.to, timeZone: period.timeZone }
  }
  const seen = new Set<string>()
  let confirmed = 0
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || !row.id.trim() || seen.has(row.id)
      || typeof row.group !== 'string' || !Object.prototype.hasOwnProperty.call(FOLLOW_UP_GROUPS, row.group)
      || (row.label !== null && typeof row.label !== 'string') || typeof row.manual !== 'boolean'
      || (row.replyDate !== null && typeof row.replyDate !== 'string')) return unavailable
    seen.add(row.id)
    if (confirmedGroups[intent].includes(row.group)) confirmed++
    else if (intent === 'all_purchases' || !row.group.startsWith('unknown_')) return unavailable
  }
  if (confirmed !== Math.min(matched, PROCUREMENT_PAGE_SIZE) || (!truncated && confirmed !== matched)) return unavailable
  const report = data.report as PurchaseReport | undefined
  if (filters.tier && (filters.report !== 'risk' || report?.tiers?.[filters.tier] !== matched)) return unavailable
  if (filters.report && (intent !== 'all_purchases' || !validReport(report, filters.report, matched, rows))) return unavailable
  // Drafts use the original, bounded source definition. They cannot represent
  // an extra condition or evidence that only exists on a later page.
  const canCreateFollowUp = !filtered && !truncated && reviewed <= PROCUREMENT_PAGE_SIZE
    && intent !== 'all_purchases' && data.canCreateFollowUp === true
  return {
    ...(filters.report ? { report } : {}),
    ...(filters.groupSupplier ? { supplierGroups } : {}),
    ...(deliveryPeriod ? { deliveryPeriod } : {}),
    ...(filters.sumCny ? { amountCnyCents: isCount(amount) ? amount : null } : {}),
    kind: 'answer', choice, projectTotal: true, truncated, viewName, reviewed, matched, distinctMaterials,
    rows, canCreateFollowUp, canSaveView: canCreateFollowUp && data.canSaveView === true,
  }
}

function failureCode(error: unknown) {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined
}

export async function readProcurementFollowUp(
  intent: PurchaseReadIntent,
  projectNo: string,
  target: StockPreparationFillTarget,
  choice: PurchaseChoice | undefined,
  isCurrent: () => boolean,
  filters: PurchaseFilters = {},
): Promise<ProcurementResult> {
  const { sheetId, viewId } = target
  if (!sheetId || !viewId || !projectNo || !isCurrent()) return { kind: 'unavailable' }
  const policy = await multitableClient.businessAssistantCapabilities(sheetId)
  if (!isCurrent() || policy.enabled !== true || policy.mode !== 'inherit') return { kind: 'unavailable' }

  const filtered = Object.keys(filters).length > 0
  if (filtered && policy.purchaseQuery !== true) return { kind: 'filter_unavailable' }
  if (policy.purchaseQuery === true && choice?.sheetId === sheetId && choice.viewId === viewId) {
    try {
      const result = await multitableClient.queryAssistantPurchases({
        sheetId, viewId, projectNo, intent, filters, fieldId: choice.fieldId,
        projectFieldId: choice.projectFieldId, purchaseOption: choice.value,
      })
      return isCurrent() ? projectAnswer(result, projectNo, choice, intent, filters) : { kind: 'unavailable' }
    } catch (error) {
      if (!isCurrent()) return { kind: 'unavailable' }
      const code = failureCode(error)
      if (code === 'ASSISTANT_VIEW_TOO_LARGE') return { kind: 'too_large' }
      if (code === 'PURCHASE_FILTER_UNAVAILABLE') return { kind: 'filter_unavailable' }
      if (code !== 'PURCHASE_CHOICE_CHANGED') return { kind: 'unavailable' }
      // Never retry a changed binding as a first-page answer. Ask for a fresh choice.
    }
  }
  const sameTarget = policy.purchaseQuery !== true && choice?.sheetId === sheetId && choice.viewId === viewId
  const view = await multitableClient.loadAssistantView({
    sheetId, viewId, offset: 0, limit: sameTarget ? PROCUREMENT_PAGE_SIZE : 1,
    ...(sameTarget ? { viewerFilter: JSON.stringify({
      conditions: [{ fieldId: choice.projectFieldId, operator: 'is', value: projectNo }],
    }) } : {}),
  }).catch((error: unknown) => {
    if (failureCode(error) === 'ASSISTANT_VIEW_TOO_LARGE') return null
    throw error
  })
  if (!view) return { kind: isCurrent() ? 'too_large' : 'unavailable' }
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
