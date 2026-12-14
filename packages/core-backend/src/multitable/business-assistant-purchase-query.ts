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
  replyDateFrom: calendarDay.optional(),
  replyDateTo: calendarDay.optional(),
}).strict().refine(f => !f.replyDateFrom || !f.replyDateTo || f.replyDateFrom <= f.replyDateTo)

// Keep the broader query vocabulary separate from the follow-up and shared-view schemas.
export const assistantPurchaseQuerySchema = z.lazy(() => assistantProcurementSourceSchema.extend({
  intent: z.enum(['all_purchases', 'unanswered_purchases', 'unfinished_purchases', 'unanswered_unfinished_purchases']),
  fieldId, projectFieldId: fieldId, filters,
}).strict())
export type AssistantPurchaseQuery = z.infer<typeof assistantPurchaseQuerySchema>

const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null

function matchesFilters(filter: AssistantPurchaseQuery['filters'], supplier: unknown, replyDate: unknown, timeZone: string): boolean {
  if (filter.supplier && text(supplier) !== filter.supplier) return false
  if (!filter.replyDateFrom && !filter.replyDateTo) return true
  // Stored dates can be instants. Compare the same business day as the grid, keeping request bounds strict.
  const day = formatDateOnlyValue(replyDate, timeZone)
  return day !== null && calendarDay.safeParse(day).success
    && (!filter.replyDateFrom || filter.replyDateFrom <= day)
    && (!filter.replyDateTo || day <= filter.replyDateTo)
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

export async function queryAssistantPurchases(query: QueryFn, session: ResolvedRequestAccess, source: AssistantPurchaseQuery) {
  if (process.env.STOCK_PREP_BOARD_ASSISTANT_ENABLED !== 'true') {
    throw new EmptyTableError(403, 'BUSINESS_ASSISTANT_DISABLED', 'The project assistant is disabled')
  }
  const context = await resolveAssistantProcurementContext(query, session, source)
  const { view, bindings, display, viewPermission, fieldMap } = context
  const { sheetId, viewId, projectNo, intent, filters } = source
  const { rows, fitsDraftWindow } = await loadProcurementViewRows(query, session, context, source, 'aggregate')
  const timeZone = resolveMultitableBusinessTimezone()
  const options = new Set(context.options)
  const visible = (id?: string) => id && display[id]?.visible ? id : undefined
  const materialId = visible(bindings.componentSourceId)
  const nameId = visible(bindings.componentName)
  const codeId = visible(bindings.componentCode)
  const materials = new Set<string>()
  let reliableMaterials = Boolean(materialId)
  let reviewed = 0
  let matched = 0
  type Evidence = { row: typeof rows[number]; group: NonNullable<ReturnType<typeof classify>> }
  const confirmed: Evidence[] = []
  const uncertain: Evidence[] = []
  let evidenceCount = 0
  for (const row of rows) {
    const cell = (id?: string) => id ? row.data[id] : undefined
    if (cell(bindings.active) === false) continue
    reviewed++
    if (!matchesFilters(filters, cell(bindings.ext_supplier), cell(bindings.procurementReplyDate), timeZone)) continue
    const group = classify(source, options, cell(bindings.makeOrBuy), cell(bindings.procurementReply), cell(bindings.procurementDone))
    if (!group) continue
    evidenceCount++
    if (group.startsWith('unknown_')) {
      if (uncertain.length < procurementPageSize) uncertain.push({ row, group })
    } else {
      matched++
      if (confirmed.length < procurementPageSize) confirmed.push({ row, group })
      const material = text(cell(materialId))
      if (material) materials.add(material)
      else reliableMaterials = false
    }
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
    distinctMaterials: reliableMaterials ? materials.size : null,
    canCreateFollowUp,
    canSaveView: canCreateFollowUp && intent !== 'unanswered_unfinished_purchases' && viewPermission.canConfigure === true,
    rows: preview.map(({ row, group }) => {
      const name = nameId && text(row.data[nameId])
      const code = codeId && text(row.data[codeId])
      return {
        id: row.id, group, label: name && code && name !== code ? `${name} · ${code}` : name ?? code ?? null,
        manual: manualIds.has(row.id),
        replyDate: intent === 'unfinished_purchases' ? formatDateOnlyValue(row.data[bindings.procurementReplyDate!], timeZone) : null,
      }
    }),
  }
}
