import { z } from 'zod'
import type { ResolvedRequestAccess } from './access'
import { EmptyTableError } from './business-assistant-empty-table'
import {
  assistantProcurementSourceSchema, loadProcurementViewRows, procurementPageSize, resolveAssistantProcurementContext,
} from './business-assistant-procurement-source'
import { resolveMultitableBusinessTimezone } from './business-timezone'
import { formatDateOnlyValue } from './date-time-wall-clock'
import { isCleanDisplayName } from './display-name-hygiene'
import { loadRecordCreatorMap, type QueryFn } from './permission-service'
import { resolvePlmRowDisplay } from './plm-row-delete-guard'

const calendarDay = z.string().date().refine(day => !day.startsWith('0000-'))
const fieldId = z.string().min(1).max(50)
const filters = z.object({
  supplier: z.string().refine(isCleanDisplayName).pipe(z.string().trim().min(1).max(120)).optional(),
  tier: z.enum(['urgent', 'attention', 'routine']).optional(),
  report: z.enum(['risk', 'suppliers', 'daily']).optional(),
  groupSupplier: z.literal(true).optional(),
  deliveryWindow: z.enum(['thisWeek', 'nextWeek', 'throughMonthEnd', 'monthEnd', 'overdue']).optional(),
  deliveryFrom: calendarDay.optional(),
  deliveryTo: calendarDay.optional(),
  sumCny: z.literal(true).optional(),
  replyDateFrom: calendarDay.optional(),
  replyDateTo: calendarDay.optional(),
}).strict().refine(f => !f.deliveryFrom || !f.deliveryTo || f.deliveryFrom <= f.deliveryTo)
  .refine(f => !f.replyDateFrom || !f.replyDateTo || f.replyDateFrom <= f.replyDateTo)

// Keep the broader query vocabulary separate from the follow-up and shared-view schemas.
export const assistantPurchaseQuerySchema = z.lazy(() => assistantProcurementSourceSchema.extend({
  intent: z.enum(['all_purchases', 'unanswered_purchases', 'unfinished_purchases', 'unanswered_unfinished_purchases']),
  fieldId, projectFieldId: fieldId, filters,
}).strict().refine(({ intent, filters: f }) => {
  if (!f.report) return !f.tier
  return intent === 'all_purchases' && (!f.tier || f.report === 'risk')
    && Object.keys(f).every(key => key === 'report' || key === 'tier')
}))
export type AssistantPurchaseQuery = z.infer<typeof assistantPurchaseQuerySchema>

const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null

// A stored line amount is already the full CNY amount. Never multiply by
// quantity or silently round a value with more than two decimal places.
function cents(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  const [whole, fraction = ''] = String(value).split('.')
  if (!/^\d+$/.test(whole) || !/^\d{0,2}$/.test(fraction)) return null
  const result = Number(whole + fraction.padEnd(2, '0'))
  return Number.isSafeInteger(result) ? result : null
}

// Arithmetic on calendar dates, independent of the server zone and DST.
export function deliveryBounds(period: AssistantPurchaseQuery['filters']['deliveryWindow'], today: string) {
  if (!period) return
  const date = new Date(today + 'T00:00:00Z')
  const shift = (days: number) => new Date(date.getTime() + days * 86400000).toISOString().slice(0, 10)
  if (period === 'overdue') return { from: undefined, to: shift(-1) }
  if (period === 'monthEnd' || period === 'throughMonthEnd') {
    const to = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).toISOString().slice(0, 10)
    return { from: period === 'monthEnd' ? to : today, to }
  }
  const monday = -(date.getUTCDay() + 6) % 7 + (period === 'nextWeek' ? 7 : 0)
  return { from: shift(monday), to: shift(monday + 6) }
}

function within(value: unknown, from: string | undefined, to: string | undefined, timeZone: string): boolean {
  if (!from && !to) return true
  // Stored dates can be instants. Compare the same business day as the grid, keeping request bounds strict.
  const day = formatDateOnlyValue(value, timeZone)
  return day !== null && calendarDay.safeParse(day).success
    && (!from || from <= day)
    && (!to || day <= to)
}

// Mirror the board's explicit status rules. Undetermined rows are evidence only.
function classify(
  source: AssistantPurchaseQuery, options: ReadonlySet<string>, value: unknown, reply: unknown, done: unknown,
) {
  const { intent, purchaseOption } = source
  if (intent === 'all_purchases') return value === purchaseOption ? 'purchased' : null
  if (intent === 'unanswered_unfinished_purchases' && (done === true || text(reply))) return null
  if (typeof value !== 'string' || !options.has(value)) return 'unknown_class'
  if (value !== purchaseOption) return null
  if (intent !== 'unanswered_purchases') {
    if (done === true) return null
    if (done !== false) return 'unknown_done'
  }
  if (reply != null && typeof reply !== 'string') return 'unknown_reply'
  if (intent === 'unanswered_purchases') return text(reply) ? null : 'unanswered'
  return text(reply) ? 'replied_unfinished' : 'unanswered_unfinished'
}

// Derive counts from the same authorized scan as the evidence, before pagination.
// A completion mark says nothing about the actual receipt date.
function emptyCounts() {
  return { total: 0, completed: 0, unknown: 0, overdue: 0, dueSoon: 0, undated: 0, awaiting: 0, unclearReply: 0 }
}

export function purchaseSignals(done: unknown, reply: unknown, date: unknown, today: string, through: string, zone: string) {
  const day = formatDateOnlyValue(date, zone)
  const due = day && calendarDay.safeParse(day).success ? day : null
  const state = done === true ? 'completed' : done !== false ? 'unknown'
    : !due ? 'undated' : due < today ? 'overdue' : due <= through ? 'dueSoon' : 'later'
  const response = done !== false ? null : reply != null && typeof reply !== 'string'
    ? 'unclearReply' : text(reply) ? 'replied' : 'awaiting'
  const tier = state === 'completed' ? null : state === 'overdue' || (state === 'dueSoon' && due === today)
    ? 'urgent' : state === 'later' && response === 'replied' ? 'routine' : 'attention'
  return { state, response, due, tier } as const
}

type Signals = ReturnType<typeof purchaseSignals>
function countSignals(counts: ReturnType<typeof emptyCounts>, signals: Signals) {
  counts.total++
  if (signals.state !== 'later') counts[signals.state]++
  if (signals.response && signals.response !== 'replied') counts[signals.response]++
}

function priority({ state, response }: Signals) {
  if (state === 'overdue') return 0
  if (state === 'dueSoon') return 1
  if (state === 'undated') return 2
  if (state === 'unknown') return 3
  if (state === 'completed') return 6
  return response === 'replied' ? 5 : 4
}

export async function queryAssistantPurchases(query: QueryFn, session: ResolvedRequestAccess, source: AssistantPurchaseQuery) {
  if (process.env.STOCK_PREP_BOARD_ASSISTANT_ENABLED !== 'true') {
    throw new EmptyTableError(403, 'BUSINESS_ASSISTANT_DISABLED', 'The project assistant is disabled')
  }
  const context = await resolveAssistantProcurementContext(query, session, source)
  const { view, bindings, display, viewPermission, fieldMap } = context
  const { sheetId, viewId, projectNo, intent, filters } = source
  const { rows, fitsDraftWindow } = await loadProcurementViewRows(query, session, context, source, 'aggregate')
  const timeZone = resolveMultitableBusinessTimezone()
  const today = formatDateOnlyValue(Date.now(), timeZone)
  if (!today) throw new EmptyTableError(422, 'PURCHASE_FILTER_UNAVAILABLE', 'Business date unavailable')
  const through = new Date(Date.parse(today + 'T00:00:00Z') + 6 * 86400000).toISOString().slice(0, 10)
  const totals = emptyCounts()
  const tiers = { urgent: 0, attention: 0, routine: 0 }
  const breakdown = new Map<string | null, ReturnType<typeof emptyCounts>>()
  const period = deliveryBounds(filters.deliveryWindow, today)
  const suppliers = new Map<string | null, { supplier: string | null; count: number; amountCnyCents?: number | null }>()
  const options = new Set(context.options)
  const visible = (id?: string) => id && display[id]?.visible ? id : undefined
  const materialId = visible(bindings.componentSourceId)
  const nameId = visible(bindings.componentName)
  const codeId = visible(bindings.componentCode)
  const materials = new Set<string>()
  let reliableMaterials = Boolean(materialId)
  let reviewed = 0
  let matched = 0
  let totalCents = 0
  let incomplete = false
  type Evidence = { signals?: Signals; row: typeof rows[number]; group: NonNullable<ReturnType<typeof classify>> }
  const confirmed: Evidence[] = []
  const uncertain: Evidence[] = []
  let evidenceCount = 0
  for (const row of rows) {
    const cell = (id?: string) => id ? row.data[id] : undefined
    if (cell(bindings.active) === false) continue
    reviewed++
    if (filters.supplier && text(cell(bindings.ext_supplier)) !== filters.supplier) continue
    if (!within(cell(bindings.procurementReplyDate), filters.replyDateFrom, filters.replyDateTo, timeZone)) continue
    if (!within(cell(bindings.ext_delivery_date), filters.deliveryFrom, filters.deliveryTo, timeZone)) continue
    if (period && !within(cell(bindings.ext_delivery_date), period.from, period.to, timeZone)) continue
    if (filters.deliveryWindow === 'overdue' && cell(bindings.procurementDone) !== false) continue
    const group = classify(source, options, cell(bindings.makeOrBuy), cell(bindings.procurementReply), cell(bindings.procurementDone))
    if (!group) continue
    const signals = filters.report ? purchaseSignals(cell(bindings.procurementDone), cell(bindings.procurementReply),
      cell(bindings.ext_delivery_date), today, through, timeZone) : undefined
    if (filters.tier && signals?.tier !== filters.tier) continue
    evidenceCount++
    if (group.startsWith('unknown_')) {
      if (uncertain.length < procurementPageSize) uncertain.push({ row, group })
    } else {
      matched++
      const amount = filters.sumCny ? cents(cell(bindings.ext_amount_cny)) : null
      if (filters.groupSupplier) {
        const supplier = text(cell(bindings.ext_supplier))
        const bucket = suppliers.get(supplier) ?? { supplier, count: 0, amountCnyCents: filters.sumCny ? 0 : undefined }
        bucket.count++
        if (filters.sumCny && bucket.amountCnyCents != null) {
          bucket.amountCnyCents = amount === null || !Number.isSafeInteger(bucket.amountCnyCents + amount)
            ? null : bucket.amountCnyCents + amount
        }
        suppliers.set(supplier, bucket)
      }
      if (filters.sumCny) {
        if (amount === null || !Number.isSafeInteger(totalCents + amount)) incomplete = true
        else totalCents += amount
      }
      if (signals) {
        if (signals.tier) tiers[signals.tier]++
        countSignals(totals, signals)
        if (filters.report === 'suppliers') {
          const name = text(cell(bindings.ext_supplier))
          const bucket = breakdown.get(name) ?? emptyCounts()
          countSignals(bucket, signals)
          breakdown.set(name, bucket)
        }
        confirmed.push({ row, group, signals })
      } else if (confirmed.length < procurementPageSize) confirmed.push({ row, group })
      const material = text(cell(materialId))
      if (material) materials.add(material)
      else reliableMaterials = false
    }
  }

  if (filters.report) {
    confirmed.sort((a, b) => priority(a.signals!) - priority(b.signals!)
      || (a.signals!.due ?? '').localeCompare(b.signals!.due ?? ''))
    confirmed.splice(procurementPageSize)
  }
  // An unresolved row must not displace the only confirmed match on a later page.
  const preview = confirmed.concat(uncertain.slice(0, procurementPageSize - confirmed.length))
  const truncated = evidenceCount > preview.length
  const { manualIds } = await resolvePlmRowDisplay(query, sheetId, [...fieldMap.values()], preview.map(item => item.row), {
    onlyManualMarks: true, loadCreators: ids => loadRecordCreatorMap(query, sheetId, ids),
  })
  const canCreateFollowUp = fitsDraftWindow && intent !== 'all_purchases' && Object.keys(filters).length === 0
  return {
    sheetId, viewId, projectNo, viewName: view.name, reviewed, matched, truncated,
    ...(filters.report ? { report: {
      kind: filters.report, today, through, timeZone, totals, tiers,
      suppliers: Array.from(breakdown, ([supplier, counts]) => ({ supplier, ...counts })),
    } } : {}),
    ...(period ? { deliveryPeriod: { ...period, today, timeZone } } : {}),
    ...(filters.groupSupplier ? { supplierGroups: Array.from(suppliers.values(), group =>
      evidenceCount !== matched && filters.sumCny ? { ...group, amountCnyCents: null } : group) } : {}),
    ...(filters.sumCny ? { amountCnyCents: incomplete || evidenceCount !== matched ? null : totalCents } : {}),
    distinctMaterials: reliableMaterials ? materials.size : null,
    canCreateFollowUp,
    canSaveView: canCreateFollowUp && intent !== 'unanswered_unfinished_purchases' && viewPermission.canConfigure === true,
    rows: preview.map(({ row, group, signals }) => {
      const name = nameId && text(row.data[nameId])
      const code = codeId && text(row.data[codeId])
      return {
        ...(signals ? { signals } : {}),
        ...(filters.report === 'suppliers' ? { supplier: text(row.data[bindings.ext_supplier!]) } : {}),
        id: row.id, group, label: name && code && name !== code ? `${name} · ${code}` : name ?? code ?? null,
        manual: manualIds.has(row.id),
        replyDate: intent === 'unfinished_purchases' ? formatDateOnlyValue(row.data[bindings.procurementReplyDate!], timeZone) : null,
      }
    }),
  }
}
