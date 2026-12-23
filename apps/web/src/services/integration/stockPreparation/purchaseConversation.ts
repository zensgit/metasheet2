import type { PurchaseCommand } from './boardAssistant'
import type { PurchaseReadIntent } from './procurementAssistant'
import type { PurchaseFilterCommand, PurchaseFilters, WeeklyPurchase } from './purchaseQueryLanguage'

type Selection = { intent: PurchaseReadIntent; showCount: boolean; filters: PurchaseFilters; weekly?: WeeklyPurchase }
export type PurchaseConversation = Selection & { history: readonly Selection[] }
type ReadCommand = Exclude<PurchaseCommand, 'reset' | 'table' | 'share'> | PurchaseFilterCommand

function changeFilter(
  { intent, showCount, filters, weekly, history }: PurchaseConversation,
  next: Selection,
): PurchaseConversation {
  const unchanged = intent === next.intent && filters.supplier === next.filters.supplier
    && filters.deliveryFrom === next.filters.deliveryFrom && filters.deliveryTo === next.filters.deliveryTo
    && filters.deliveryWindow === next.filters.deliveryWindow && filters.groupSupplier === next.filters.groupSupplier
    && filters.sumCny === next.filters.sumCny
    && filters.replyDateFrom === next.filters.replyDateFrom && filters.replyDateTo === next.filters.replyDateTo
  // Preserve the two-read definition for undo, never a supplier's old count.
  // A narrower selection must not silently drop the extra filters to get a total.
  const { deliveryWindow } = next.filters
  const repeatWeekly = weekly && next.intent === 'unfinished_purchases'
    && next.filters.supplier === weekly.filters.supplier
    && (deliveryWindow === 'thisWeek' || deliveryWindow === 'nextWeek')
    && Object.keys(next.filters).every(key => key === 'supplier' || key === 'deliveryWindow')
  return {
    ...next,
    weekly: repeatWeekly ? { ...weekly, filters: { ...weekly.filters, deliveryWindow } } : undefined,
    history: unchanged ? history : [...history, { intent, showCount, filters, weekly }],
  }
}

function addStatus(intent: PurchaseReadIntent, status: Exclude<PurchaseReadIntent, 'all_purchases'>): PurchaseReadIntent {
  if (intent === 'all_purchases' || intent === status) return status
  return 'unanswered_unfinished_purchases'
}

// The history holds filter definitions only. Every result, including undo, must
// come from a new authorized read of the current project and view.
export function nextPurchaseRead(
  current: PurchaseConversation, command: ReadCommand, countRequested: boolean,
): PurchaseConversation | 'nothing_to_undo' | 'not_filtered' | 'no_overlap' {
  const { intent, showCount, history, filters } = current
  if (typeof command === 'object') {
    const updated = { ...filters }
    let next = intent
    if (command.kind === 'remove') {
      if (command.field === 'supplier') {
        if (!filters.supplier) return 'not_filtered'
        delete updated.supplier
      } else if (command.field === 'groupSupplier') {
        if (!filters.groupSupplier) return 'not_filtered'
        delete updated.groupSupplier
      } else if (command.field === 'delivery') {
        if (filters.deliveryWindow) {
          delete updated.deliveryWindow
        } else if (!filters.deliveryFrom && !filters.deliveryTo) return 'not_filtered'
        delete updated.deliveryFrom
        delete updated.deliveryTo
      } else {
        if (!filters.replyDateFrom && !filters.replyDateTo) return 'not_filtered'
        delete updated.replyDateFrom
        delete updated.replyDateTo
      }
    } else {
      if (command.status) next = command.replace ? command.status : addStatus(intent, command.status)
      const { supplier, replyDateFrom, replyDateTo, deliveryFrom, deliveryTo, sumCny } = command.filters
      if (command.filters.groupSupplier) updated.groupSupplier = true
      if (command.filters.deliveryWindow) {
        if (filters.deliveryWindow && filters.deliveryWindow !== command.filters.deliveryWindow && !command.replace) return 'no_overlap'
        if (command.replace) {
          delete updated.deliveryFrom
          delete updated.deliveryTo
        }
        updated.deliveryWindow = command.filters.deliveryWindow
      }
      if (sumCny) updated.sumCny = true
      if (deliveryFrom && deliveryTo) {
        if (command.replace) delete updated.deliveryWindow
        updated.deliveryFrom = !command.replace && filters.deliveryFrom && filters.deliveryFrom > deliveryFrom
          ? filters.deliveryFrom : deliveryFrom
        updated.deliveryTo = !command.replace && filters.deliveryTo && filters.deliveryTo < deliveryTo
          ? filters.deliveryTo : deliveryTo
        if (updated.deliveryFrom > updated.deliveryTo) return 'no_overlap'
      }
      if (supplier) {
        if (!command.replace && filters.supplier && filters.supplier !== supplier) return 'no_overlap'
        updated.supplier = supplier
      }
      if (replyDateFrom && replyDateTo) {
        updated.replyDateFrom = !command.replace && filters.replyDateFrom && filters.replyDateFrom > replyDateFrom
          ? filters.replyDateFrom : replyDateFrom
        updated.replyDateTo = !command.replace && filters.replyDateTo && filters.replyDateTo < replyDateTo
          ? filters.replyDateTo : replyDateTo
        if (updated.replyDateFrom > updated.replyDateTo) return 'no_overlap'
      }
    }
    return changeFilter(current, {
      intent: next, filters: updated, showCount: command.kind === 'refine' ? command.showCount : showCount,
    })
  }
  if (command === 'undo_filter') {
    const previous = history[history.length - 1]
    return previous ? { ...previous, history: history.slice(0, -1) } : 'nothing_to_undo'
  }
  if (command === 'refresh' || command === 'count' || command === 'deadline' || command === 'purchased') {
    return { intent, history, filters, weekly: current.weekly, showCount: command === 'count' || (command === 'refresh' && showCount) }
  }

  const unanswered = intent === 'unanswered_purchases' || intent === 'unanswered_unfinished_purchases'
  const unfinished = intent === 'unfinished_purchases' || intent === 'unanswered_unfinished_purchases'
  let next: PurchaseReadIntent
  switch (command) {
    case 'unanswered':
      next = addStatus(intent, 'unanswered_purchases')
      break
    case 'unfinished':
      next = addStatus(intent, 'unfinished_purchases')
      break
    case 'remove_unanswered':
      if (!unanswered) return 'not_filtered'
      next = unfinished ? 'unfinished_purchases' : 'all_purchases'
      break
    case 'remove_unfinished':
      if (!unfinished) return 'not_filtered'
      next = unanswered ? 'unanswered_purchases' : 'all_purchases'
      break
    case 'replace_unanswered':
      next = 'unanswered_purchases'
      break
    case 'replace_unfinished':
      next = 'unfinished_purchases'
      break
    case 'all_purchases':
      next = 'all_purchases'
      break
  }
  return changeFilter(current, {
    intent: next, showCount: countRequested, filters: command === 'all_purchases' ? {} : filters,
  })
}
