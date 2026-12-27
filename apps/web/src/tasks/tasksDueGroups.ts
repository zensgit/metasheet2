import { shallowRef, watchEffect, type ShallowRef } from 'vue'
import { addCivilDays, civilIso, localTodayIso, nextMonday } from '../shared/date/calendarDate'
import { resolveViewerTimeZone, type TaskListItem } from './tasksApi'
import { calendarDay } from './useOverdueTaskRows'

export type TaskDueGroupKey = 'overdue' | 'today' | 'tomorrow' | 'week' | 'later' | 'earlier' | 'none'

export const TASK_DUE_GROUP_ORDER: readonly TaskDueGroupKey[] = [
  'overdue', 'today', 'tomorrow', 'week', 'later', 'earlier', 'none',
]

export interface TaskDueGroup {
  key: TaskDueGroupKey
  items: TaskListItem[]
}

/** The same test the overdue marker and the row text use. An older server sends no `due_time` at
 * all, which is not the same as `null`: such a row is placed by its instant. */
function isAllDay(row: TaskListItem): boolean {
  return row.due_time === null && !!row.due_date
}

function dueInstant(row: TaskListItem): number | null {
  const instant = row.due_at ? Date.parse(row.due_at) : NaN
  return Number.isFinite(instant) ? instant : null
}

/** An empty zone name means the browser did not report one. */
function dayIn(instant: number, zone: string | null | undefined): string | null {
  return zone ? calendarDay(instant, zone) : null
}

function hasDueDay(row: TaskListItem): boolean {
  return isAllDay(row) ? civilIso(row.due_date ?? '') !== null : dueInstant(row) !== null
}

/** Days compare as numbers: `calendarDay` does not pad the year, so as text a year of three or
 * five digits would sort on the wrong side of today. */
function dayOrder(day: string): number {
  const [year, month, date] = day.split('-').map(Number)
  return year * 10_000 + month * 100 + date
}

function groupOfDay(day: string, today: string): TaskDueGroupKey {
  const order = dayOrder(day)
  if (order < dayOrder(today)) return 'earlier'
  if (day === today) return 'today'
  // Before the week check: on a Sunday, tomorrow is already next week's Monday.
  if (day === addCivilDays(today, 1)) return 'tomorrow'
  const monday = nextMonday(today)
  return monday !== null && order < dayOrder(monday) ? 'week' : 'later'
}

/** Puts every row into exactly one group. The overdue group is the given set and nothing else, so
 * a row's red marker and its group cannot disagree. All other groups compare civil days, never
 * hours, because a day can be 23 or 25 hours long. */
export function groupTaskRowsByDue(
  rows: readonly TaskListItem[],
  input: { overdueIds: ReadonlySet<string>; now: number; viewerZone: string },
): TaskDueGroup[] {
  const { overdueIds, now, viewerZone } = input
  const viewerToday = dayIn(now, viewerZone)
  const localToday = localTodayIso(new Date(now))

  function keyOf(row: TaskListItem): TaskDueGroupKey {
    if (overdueIds.has(row.id)) return 'overdue'
    if (isAllDay(row)) {
      const day = civilIso(row.due_date ?? '')
      return day ? groupOfDay(day, viewerToday ?? dayIn(now, row.time_zone) ?? localToday) : 'none'
    }
    const instant = dueInstant(row)
    if (instant === null) return 'none'
    return groupOfDay(dayIn(instant, viewerZone) ?? localTodayIso(new Date(instant)), viewerToday ?? localToday)
  }

  const itemsByKey = new Map<TaskDueGroupKey, TaskListItem[]>()
  for (const row of rows) {
    const key = keyOf(row)
    const items = itemsByKey.get(key)
    if (items) items.push(row)
    else itemsByKey.set(key, [row])
  }
  return TASK_DUE_GROUP_ORDER.flatMap((key) => {
    const items = itemsByKey.get(key)
    return items ? [{ key, items }] : []
  })
}

/** Rows are compared as objects, not by id: a reload can bring a new title or status for a row
 * that stays in its group, and a page that renders from the groups has to show it. */
function sameGroups(a: readonly TaskDueGroup[], b: readonly TaskDueGroup[]): boolean {
  return a.length === b.length && a.every((group, index) => {
    const other = b[index]
    return group.key === other.key
      && group.items.length === other.items.length
      && group.items.every((item, position) => item === other.items[position])
  })
}

/** Keeps the groups current while the page stays open. Civil midnight falls on a UTC minute
 * boundary in every modern zone, so checking there is enough, and the wait is never longer than
 * 60 seconds. Becoming visible checks at once, because timers can be paused in the background.
 * Nothing is scheduled, and the zone is not read, while no row has a due day. */
export function useTaskDueGroups(
  rows: () => readonly TaskListItem[],
  overdueIds: () => ReadonlySet<string>,
): Readonly<ShallowRef<readonly TaskDueGroup[]>> {
  let previous: readonly TaskDueGroup[] = []
  const groups = shallowRef(previous)
  watchEffect((onCleanup) => {
    const items = rows()
    const overdue = overdueIds()
    const needsClock = items.some(hasDueDay)
    let timer: ReturnType<typeof setTimeout> | undefined
    function update() {
      const now = Date.now()
      const next = groupTaskRowsByDue(items, { overdueIds: overdue, now, viewerZone: needsClock ? resolveViewerTimeZone() : '' })
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      if (needsClock) {
        // The cap matters when the system clock is set back between the two readings.
        timer = setTimeout(update, Math.min(Math.max(1, now - now % 60_000 + 60_000 - Date.now()), 60_000))
      }
      // Last, because a synchronous watcher of the groups may stop this scope: the cleanup must
      // then find the new timer.
      if (!sameGroups(previous, next)) {
        previous = next
        groups.value = next
      }
    }
    function onPageVisible() {
      if (document.visibilityState === 'visible') update()
    }
    // Registered before the listener and the first check, so a throw still removes the listener.
    onCleanup(() => {
      if (timer !== undefined) clearTimeout(timer)
      document.removeEventListener('visibilitychange', onPageVisible)
    })
    document.addEventListener('visibilitychange', onPageVisible)
    update()
  })
  return groups
}
