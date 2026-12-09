import { shallowRef, watchEffect } from 'vue'
import { resolveViewerTimeZone, type TaskListItem } from './tasksApi'

function calendarDay(now: number, timeZone: string): string | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(now)
    const part = (type: 'year' | 'month' | 'day') => parts.find((entry) => entry.type === type)?.value
    return `${part('year')}-${part('month')}-${part('day')}`
  } catch {
    return null
  }
}

/** One timer for the visible list. Timed deadlines turn overdue one millisecond after equality.
 * All-day rows follow the viewer's civil day, falling back to the task's zone. */
export function useOverdueTaskRows(rows: () => readonly TaskListItem[]) {
  let previous = new Set<string>()
  const overdue = shallowRef(previous)
  watchEffect((onCleanup) => {
    const items = rows()
    let timer: ReturnType<typeof setTimeout> | undefined
    function update() {
      const now = Date.now()
      const next = new Set<string>()
      const todayByZone = new Map<string, string | null>()
      let viewerZone: string | undefined
      let nextCheck = Infinity
      function today(zone: string | null | undefined) {
        if (!zone) return null
        if (!todayByZone.has(zone)) todayByZone.set(zone, calendarDay(now, zone))
        return todayByZone.get(zone)
      }
      for (const row of items) {
        if (row.status !== 'open') continue
        if (row.due_time && row.due_at) {
          const due = Date.parse(row.due_at)
          if (due < now) next.add(row.id)
          else if (Number.isFinite(due)) nextCheck = Math.min(nextCheck, due + 1)
        } else if (row.due_time === null && row.due_date) {
          viewerZone ??= resolveViewerTimeZone()
          const day = today(viewerZone) ?? today(row.time_zone)
          if (day && row.due_date < day) next.add(row.id)
          // Modern civil midnight (including offset changes) falls on a UTC minute boundary.
          nextCheck = Math.min(nextCheck, now - now % 60_000 + 60_000)
        }
      }
      if (next.size !== previous.size || [...next].some((id) => !previous.has(id))) {
        previous = next
        overdue.value = next
      }
      if (Number.isFinite(nextCheck)) timer = setTimeout(update, Math.min(Math.max(1, nextCheck - Date.now()), 2_147_483_647))
    }
    update()
    onCleanup(() => clearTimeout(timer))
  })
  return overdue
}
