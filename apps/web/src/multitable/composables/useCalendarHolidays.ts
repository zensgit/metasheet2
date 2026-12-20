import { onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue'
import type { CalendarVisibleRange } from '../../composables/useCalendarDays'
import {
  effectiveCalendarItemToChip,
  fetchEffectiveCalendar,
  isCalendarEffectiveItemNoteworthy,
  type CalendarEffectiveChip,
} from '../../services/attendance/effectiveCalendar'
import type { CalendarHolidayFetchState } from '../utils/calendar-holiday-notice'
import { buildCalendarDayMarks, readCalendarEffectiveUserItems } from './calendarDayMarks'

/** Share one authorized visible-range read between calendar chips and the date panels. */
export function useCalendarHolidays(user: Readonly<Ref<string | null>>, ownsSession: () => boolean) {
  const calendarHolidays = shallowRef<CalendarEffectiveChip[]>([])
  const calendarDayMarks = shallowRef<ReadonlyMap<string, 'work' | 'rest'>>(new Map())
  const state = ref<CalendarHolidayFetchState>('idle')
  const range = shallowRef<CalendarVisibleRange | null>(null)
  let version = 0
  let cached: string | null = null
  let retired = false

  function clear(next: CalendarHolidayFetchState) {
    version++
    cached = null
    calendarHolidays.value = []
    calendarDayMarks.value = new Map()
    state.value = next
  }

  function retire() {
    retired = true
    clear('idle')
  }

  function onStorage(event: StorageEvent) {
    if (event.storageArea && event.storageArea !== window.localStorage) return
    if (!ownsSession()) retire()
    else if (event.key === 'user_permissions' || event.key === 'user_roles' || event.key === null) clear('idle')
  }

  async function load(visible: CalendarVisibleRange) {
    const from = visible.from?.trim()
    const to = visible.to?.trim()
    if (retired || !ownsSession()) return retire()
    if (!from || !to) {
      range.value = null
      return clear('idle')
    }
    range.value = { from, to }
    const userId = user.value
    if (!userId) return clear('waiting-for-user')
    const key = `${from}|${to}|${userId}`
    if (cached === key) return
    clear('loading')
    cached = key
    const request = version
    try {
      const result = await fetchEffectiveCalendar({ from, to, userId, suppressUnauthorizedRedirect: true })
      if (request !== version) return
      if (!ownsSession() || user.value !== userId) return retire()
      const items = readCalendarEffectiveUserItems(result, from, to)
      if (!items) return clear('error')
      calendarHolidays.value = items.filter(isCalendarEffectiveItemNoteworthy).map(effectiveCalendarItemToChip)
      calendarDayMarks.value = buildCalendarDayMarks(items, from, to)
      state.value = calendarHolidays.value.length ? 'ready' : 'empty'
    } catch {
      if (request === version) clear('error')
    }
  }

  // The first visible range may arrive before the signed-in user resolves.
  watch(user, () => {
    if (range.value) void load(range.value)
  }, { flush: 'sync' })
  window.addEventListener('storage', onStorage)
  onScopeDispose(() => {
    window.removeEventListener('storage', onStorage)
    retire()
  })

  return { calendarHolidays, calendarDayMarks, state, range, load, retire }
}
