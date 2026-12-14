import type { FollowUpItem } from '../api/businessAssistantFollowUp'
import { dayKeyOrdinal } from './business-timezone'

export type FollowUpFilter = 'all' | 'open' | 'overdue' | 'today' | 'undated'

function isOpen(item: FollowUpItem) {
  return item.status === '待处理' || item.status === '跟进中'
}

/** Classify only readable values. Missing status cannot establish whether the work is open. */
export function followUpReminder(item: FollowUpItem, today: string) {
  if (!isOpen(item)) return null
  if (item.dueDate === null) return 'undated'
  if (!item.dueDate || dayKeyOrdinal(item.dueDate) === null) return null
  if (item.dueDate < today) return 'overdue'
  if (item.dueDate === today) return 'today'
  return null
}

export function matchesFollowUpFilter(item: FollowUpItem, filter: FollowUpFilter, today: string) {
  if (filter === 'all') return true
  if (filter === 'open') return isOpen(item)
  return followUpReminder(item, today) === filter
}
