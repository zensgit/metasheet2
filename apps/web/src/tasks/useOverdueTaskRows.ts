import { shallowRef, watchEffect } from 'vue'
import { resolveViewerTimeZone, type TaskListItem } from './tasksApi'

export function calendarDay(now: number, timeZone: string): string | null {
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

/** Timers can be paused while the computer sleeps or the tab is in the background, and the cap
 * limits how late a marker can be after the page wakes. */
const MAX_OVERDUE_TIMER_MS = 60_000

/** One timer for the visible list. Timed deadlines turn overdue one millisecond after equality.
 * All-day rows follow the viewer's civil day, falling back to the task's zone, and are checked
 * again at the next UTC minute boundary.
 * The timer waits at most 60 seconds and then checks again. Becoming visible runs that same check
 * at once, so a deadline that passed while the timer was frozen is marked without waiting it out. */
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
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      if (Number.isFinite(nextCheck)) {
        timer = setTimeout(update, Math.min(Math.max(1, nextCheck - Date.now()), MAX_OVERDUE_TIMER_MS))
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
  return overdue
}
