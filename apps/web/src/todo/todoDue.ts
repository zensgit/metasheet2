import { onMounted, onUnmounted, ref, watch, type Ref } from 'vue'
import type { PendingItem } from './api'
import { addCivilDays, civilIso, civilWeekday, formatCivilDate, localTodayIso } from '../shared/date/calendarDate'

const TODO_DUE_FILTERS = ['all', 'today', 'tomorrow', 'week', 'overdue', 'due_now', 'date'] as const
export type TodoDueFilter = typeof TODO_DUE_FILTERS[number]

/** The fields the due rules read, so a task that is not a to-do row can be put to the same rules. */
type DueFields = Pick<PendingItem, 'source' | 'dueAt' | 'dueDate' | 'dueTime'>

export function isTodoDueFilter(value: string): value is TodoDueFilter {
  return (TODO_DUE_FILTERS as readonly string[]).includes(value)
}

/** All-day tasks keep their stored calendar day. A derived dueAt must not move that day. */
export function isAllDayTodo(item: DueFields): boolean {
  return item.source === 'task' && Boolean(item.dueDate) && !item.dueTime
}

function timedDueInstant(item: DueFields): number | null {
  if (isAllDayTodo(item) || !item.dueAt) return null
  const instant = Date.parse(item.dueAt)
  return Number.isFinite(instant) ? instant : null
}

/** All-day: stored date. Timed: the viewer's local day of dueAt. Never updatedAt. */
function todoDueDay(item: DueFields): string | null {
  if (isAllDayTodo(item)) return civilIso(item.dueDate ?? '')
  const instant = timedDueInstant(item)
  if (instant === null) return null
  const date = new Date(instant)
  return formatCivilDate(date.getFullYear(), date.getMonth() + 1, date.getDate())
}

function mondayOf(today: string): string | null {
  const weekday = civilWeekday(today)
  if (weekday === null) return null
  return addCivilDays(today, weekday === 0 ? -6 : 1 - weekday)
}

/**
 * Overdue follows the task rules: a timed instant is strictly before now, and an all-day
 * date is strictly before the viewer's local day. Items with no due information never match.
 */
export function matchesTodoDue(item: DueFields, filter: TodoDueFilter, now: Date, selected: string | null): boolean {
  if (filter === 'all') return true
  // A missing specific day matches nothing. Callers must not fall back to the previous day.
  if (filter === 'date') return !!selected && todoDueDay(item) === selected
  // The same set the task badge counts as overdue or due today: earlier today has passed, so both parts are needed.
  if (filter === 'due_now') return matchesTodoDue(item, 'overdue', now, null) || matchesTodoDue(item, 'today', now, null)
  if (filter === 'overdue') {
    if (isAllDayTodo(item)) {
      const day = civilIso(item.dueDate ?? '')
      return !!day && day < localTodayIso(now)
    }
    const instant = timedDueInstant(item)
    return instant !== null && instant < now.getTime()
  }
  const day = todoDueDay(item)
  if (!day) return false
  const today = localTodayIso(now)
  if (filter === 'today') return day === today
  if (filter === 'tomorrow') return day === addCivilDays(today, 1)
  const monday = mondayOf(today)
  const nextMonday = monday ? addCivilDays(monday, 7) : null
  return !!monday && !!nextMonday && day >= monday && day < nextMonday
}

/** Next local midnight, or 1ms after the next not-yet-overdue timed due, whichever is sooner. */
function nextDueRefreshAt(items: readonly PendingItem[], now: Date): number {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime()
  let target = midnight
  const nowMs = now.getTime()
  for (const item of items) {
    const instant = timedDueInstant(item)
    if (instant === null || instant < nowMs) continue
    const wake = instant + 1
    if (wake < target) target = wake
  }
  return target
}

/** Local clock only. Visibility, midnight, and overdue instants refresh the filter without a read. */
export function useTodoDueClock(readItems: () => readonly PendingItem[]): Ref<number> {
  const nowMs = ref(Date.now())
  let timer: ReturnType<typeof setTimeout> | undefined

  function refresh(): void {
    clearTimeout(timer)
    const now = Date.now()
    nowMs.value = now
    const target = nextDueRefreshAt(readItems(), new Date(now))
    timer = setTimeout(refresh, target - now)
  }

  function onVisibility(): void {
    if (document.visibilityState === 'visible') refresh()
  }

  // Newly arrived tasks may already be overdue. Update before counting them.
  watch(readItems, refresh, { flush: 'sync' })
  onMounted(() => {
    document.addEventListener('visibilitychange', onVisibility)
    refresh()
  })
  onUnmounted(() => {
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', onVisibility)
  })
  return nowMs
}
