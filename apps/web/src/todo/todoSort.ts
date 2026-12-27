import type { PendingItem } from './api'

// All-day due dates are calendar days in the viewer's zone. A derived UTC
// timestamp can land on a different local day, so compare at local end of day.
export function dueValue(item: Pick<PendingItem, 'source' | 'dueAt' | 'dueDate' | 'dueTime'>): number {
  if (item.source === 'task' && item.dueDate && !item.dueTime) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(item.dueDate)
    if (!match) return Infinity
    const year = Number(match[1])
    const month = Number(match[2]) - 1
    const day = Number(match[3])
    const end = new Date(year, month, day, 23, 59, 59, 999)
    if (end.getFullYear() !== year || end.getMonth() !== month || end.getDate() !== day) return Infinity
    return end.getTime()
  }
  const instant = Date.parse(item.dueAt ?? '')
  return Number.isFinite(instant) ? instant : Infinity
}

function updatedValue(item: PendingItem): number {
  const instant = Date.parse(item.updatedAt)
  return Number.isFinite(instant) ? instant : -Infinity
}

export function compareTodoItems(a: PendingItem, b: PendingItem, sort: 'updated' | 'due'): number {
  const due = sort === 'due' ? dueValue(a) - dueValue(b) : 0
  const updated = updatedValue(b) - updatedValue(a)
  // Keep the server's stable order for rows updated at the same instant.
  if (sort === 'updated') return updated || 0
  const source = a.source < b.source ? -1 : a.source > b.source ? 1 : 0
  const id = a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  return due || updated || source || id
}
