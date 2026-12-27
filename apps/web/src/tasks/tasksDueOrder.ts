import { dueValue } from '../todo/todoSort'
import type { TaskListItem } from './tasksApi'

/** Earliest due first, undated last, in the to-do page's order. Rows due at the same moment, and undated ones, keep the order given. */
export function sortTasksByDue<T extends Pick<TaskListItem, 'due_at' | 'due_date' | 'due_time'>>(rows: readonly T[]): T[] {
  return rows
    .map((row) => ({ row, due: dueValue({ source: 'task', dueAt: row.due_at ?? undefined, dueDate: row.due_date ?? undefined, dueTime: row.due_time ?? undefined }) }))
    // Two undated rows are Infinity apart from nothing: subtracting them would give NaN.
    .sort((a, b) => (a.due === b.due ? 0 : a.due < b.due ? -1 : 1))
    .map(({ row }) => row)
}
