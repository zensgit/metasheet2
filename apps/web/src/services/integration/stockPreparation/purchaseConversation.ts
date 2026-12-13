import type { PurchaseCommand } from './boardAssistant'
import type { PurchaseReadIntent } from './procurementAssistant'
import type { PurchaseFilterCommand, PurchaseFilters } from './purchaseQueryLanguage'

type Selection = { intent: PurchaseReadIntent; showCount: boolean; filters: PurchaseFilters }
export type PurchaseConversation = Selection & { history: readonly Selection[] }
type ReadCommand = Exclude<PurchaseCommand, 'reset' | 'table' | 'share'> | PurchaseFilterCommand

function changeFilter(
  { intent, showCount, filters, history }: PurchaseConversation,
  next: Selection,
): PurchaseConversation {
  const unchanged = intent === next.intent && filters.supplier === next.filters.supplier
    && filters.replyDateFrom === next.filters.replyDateFrom && filters.replyDateTo === next.filters.replyDateTo
  return { ...next, history: unchanged ? history : [...history, { intent, showCount, filters }] }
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
      } else {
        if (!filters.replyDateFrom && !filters.replyDateTo) return 'not_filtered'
        delete updated.replyDateFrom
        delete updated.replyDateTo
      }
    } else {
      if (command.status) next = command.replace ? command.status : addStatus(intent, command.status)
      const { supplier, replyDateFrom, replyDateTo } = command.filters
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
    return { intent, history, filters, showCount: command === 'count' || (command === 'refresh' && showCount) }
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
