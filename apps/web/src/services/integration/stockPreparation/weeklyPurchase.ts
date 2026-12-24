import { readProcurementFollowUp, type ProcurementFollowUp, type PurchaseChoice } from './procurementAssistant'
import type { StockPreparationFillTarget } from './projectBoard'
import type { WeeklyPurchase } from './purchaseQueryLanguage'

type Answer = Extract<ProcurementFollowUp, { kind: 'answer' }>

function matchesWeek(period: Answer['deliveryPeriod'], window: WeeklyPurchase['filters']['deliveryWindow']) {
  if (!period?.from || !period.timeZone) return false
  const monday = Date.parse(period.from)
  const offset = (Date.parse(period.today) - monday) / 86400000 + (window === 'nextWeek' ? 7 : 0)
  return new Date(monday).getUTCDay() === 1 && Date.parse(period.to) - monday === 6 * 86400000
    && offset >= 0 && offset < 7
}

// The two reads are separately authorized. Never combine a preview-only
// result with a full count, or show rows from visibly different revisions.
function sameSelection(week: Answer, all: Answer) {
  if (!all.projectTotal || all.reviewed !== week.reviewed || all.viewName !== week.viewName
    || week.matched > all.matched || all.choice.sheetId !== week.choice.sheetId || all.choice.viewId !== week.choice.viewId
    || all.choice.fieldId !== week.choice.fieldId || all.choice.projectFieldId !== week.choice.projectFieldId
    || all.choice.value !== week.choice.value) return false
  if (all.truncated) return true
  const rows = new Map(all.rows.map(row => [row.id, row.group]))
  return week.rows.every(row => rows.get(row.id) === row.group)
}

type Breakdown = { data: ProcurementFollowUp; total?: number } | 'unverified_supplier'

export async function readWeeklyPurchase(
  query: WeeklyPurchase, projectNo: string, target: StockPreparationFillTarget,
  choice: PurchaseChoice | undefined, isCurrent: () => boolean,
): Promise<Breakdown> {
  const unavailable = { data: { kind: 'unavailable' } } as const
  const { supplier, deliveryWindow } = query.filters
  const week = await readProcurementFollowUp('unfinished_purchases', projectNo, target, choice, isCurrent, query.filters)
  if (!isCurrent()) return unavailable
  if (week.kind !== 'answer') return { data: week }
  if (!week.projectTotal || !matchesWeek(week.deliveryPeriod, deliveryWindow)) return unavailable
  const all = await readProcurementFollowUp('unfinished_purchases', projectNo, target, week.choice, isCurrent, supplier ? { supplier } : {})
  if (!isCurrent()) return unavailable
  if (all.kind !== 'answer') return { data: all }
  if (!sameSelection(week, all)) return unavailable
  // An unquoted name inferred from the first clause has to resolve to a
  // visible row. A miss cannot establish that a supplier has no open orders.
  if (query.verifySupplier && !all.matched) return 'unverified_supplier'
  return { data: week, total: all.matched }
}
