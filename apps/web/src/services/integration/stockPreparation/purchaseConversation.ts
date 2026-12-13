import type { PurchaseCommand } from './boardAssistant'
import type { PurchaseReadIntent } from './procurementAssistant'

type Selection = { intent: PurchaseReadIntent; showCount: boolean }
export type PurchaseConversation = Selection & { history: readonly Selection[] }
type ReadCommand = Exclude<PurchaseCommand, 'reset' | 'table' | 'share'>

// The history holds filter definitions only. Every result, including undo, must
// come from a new authorized read of the current project and view.
export function nextPurchaseRead(
  current: PurchaseConversation, command: ReadCommand, countRequested: boolean,
): PurchaseConversation | 'nothing_to_undo' | 'not_filtered' {
  const { intent, showCount, history } = current
  if (command === 'undo_filter') {
    const previous = history[history.length - 1]
    return previous ? { ...previous, history: history.slice(0, -1) } : 'nothing_to_undo'
  }
  if (command === 'refresh' || command === 'count' || command === 'deadline' || command === 'purchased') {
    return { intent, history, showCount: command === 'count' || (command === 'refresh' && showCount) }
  }

  const unanswered = intent === 'unanswered_purchases' || intent === 'unanswered_unfinished_purchases'
  const unfinished = intent === 'unfinished_purchases' || intent === 'unanswered_unfinished_purchases'
  let next: PurchaseReadIntent
  switch (command) {
    case 'unanswered':
      next = unfinished ? 'unanswered_unfinished_purchases' : 'unanswered_purchases'
      break
    case 'unfinished':
      next = unanswered ? 'unanswered_unfinished_purchases' : 'unfinished_purchases'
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
  return {
    intent: next, showCount: countRequested,
    history: next === intent ? history : [...history, { intent, showCount }],
  }
}
