import { localTodayIso } from '../shared/date/calendarDate'
import { matchesTodoDue } from '../todo/todoDue'
import type { CreateDueKeys } from './tasksDraft'
import type { TaskDueFilter, TaskListQuery, TaskSort } from './tasksApi'
import type { TasksText } from './labels'

/**
 * The list page's due filter and order. Both stay for as long as the page is open and are not
 * remembered per browser, so a fresh page never starts out narrowed by a date.
 */
export type TaskSortChoice = TaskSort | 'default'

export const TASK_DUE_FILTERS: ReadonlyArray<{ value: TaskDueFilter; labelKey: keyof TasksText }> = [
  { value: 'any', labelKey: 'dueFilterAny' },
  { value: 'overdue', labelKey: 'rowOverdue' },
  { value: 'today', labelKey: 'dueGroupToday' },
  { value: 'tomorrow', labelKey: 'dueGroupTomorrow' },
  { value: 'week', labelKey: 'dueFilterWeek' },
  { value: 'none', labelKey: 'noDueDate' },
]

export const TASK_SORTS: ReadonlyArray<{ value: TaskSortChoice; labelKey: keyof TasksText }> = [
  { value: 'default', labelKey: 'sortDefault' },
  { value: 'updated_desc', labelKey: 'sortUpdated' },
  { value: 'created_desc', labelKey: 'sortCreated' },
  { value: 'due_asc', labelKey: 'sortDue' },
]

/** The due filter and order to send, or `undefined` when neither is chosen: such a list is read
 *  exactly as it was before the two existed. */
export function taskListQuery(due: TaskDueFilter, sort: TaskSortChoice): TaskListQuery | undefined {
  if (due === 'any' && sort === 'default') return undefined
  return { due, sort: sort === 'default' ? null : sort }
}

/** Whether the rows under `due` depend on the time and the viewer's zone. */
export function isRelativeDueFilter(due: TaskDueFilter): boolean {
  return due !== 'any' && due !== 'none'
}

/** Whether `due` leaves out a task just made with these due keys. Decided from what was sent, not
 *  from the reloaded rows, like the status and search answers. The keys are in the browser's zone,
 *  which is the zone the list is read in. */
export function dueFilterHidesNewTask(due: TaskDueFilter, keys: CreateDueKeys, now: Date): boolean {
  if (due === 'any') return false
  if (due === 'none') return keys.dueDate !== undefined
  const item = {
    source: 'task' as const,
    dueDate: keys.dueDate ?? null,
    dueTime: keys.dueTime ?? null,
    dueAt: keys.dueDate && keys.dueTime ? new Date(`${keys.dueDate}T${keys.dueTime}`).toISOString() : null,
  }
  return !matchesTodoDue(item, due, now, null)
}

/** Changes when the viewer's day or zone does. */
export function viewerDayKey(timeZone: string): string {
  return `${timeZone} ${localTodayIso()}`
}
