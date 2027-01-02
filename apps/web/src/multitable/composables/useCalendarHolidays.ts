import { nextTick, onScopeDispose, ref, shallowRef, toRef, watch, type Ref } from 'vue'
import type { CalendarHoliday, CalendarVisibleRange } from '../../composables/useCalendarDays'
import type { CalendarHolidayFetchState } from '../utils/calendar-holiday-notice'

export interface CalendarHolidaySource<T> {
  read(input: {
    from: string
    to: string
    userId: string
    suppressUnauthorizedRedirect: true
  }): Promise<T>
  project(
    result: T,
    from: string,
    to: string,
  ): { holidays: CalendarHoliday[], marks: ReadonlyMap<string, 'work' | 'rest'> } | null
}

/** Share one authorized visible-range read between calendar chips and the date panels. */
export function useCalendarHolidays<T>(
  user: Readonly<Ref<string | null>>,
  ownsSession: () => boolean,
  source: CalendarHolidaySource<T>,
  isVisible: () => boolean = () => false,
) {
  const calendarHolidays = shallowRef<CalendarHoliday[]>([])
  const calendarDayMarks = shallowRef<ReadonlyMap<string, 'work' | 'rest'>>(new Map())
  const state = ref<CalendarHolidayFetchState>('idle')
  const range = shallowRef<CalendarVisibleRange | null>(null)
  let version = 0
  let cached: string | null = null
  let retired = false
  let reloadPending = false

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

  function guardRead<T>(source: Readonly<Ref<T>>, empty: T) {
    return toRef(() => {
      const owned = ownsSession()
      if (!retired && owned) return source.value
      if (!retired) {
        retired = true
        version++
        cached = null
        void nextTick(() => clear('idle'))
      }
      return empty
    })
  }

  function onStorage(event: StorageEvent) {
    if (event.storageArea && event.storageArea !== window.localStorage) return
    if (!ownsSession()) {
      retire()
      return
    }
    if (event.key !== 'user_permissions' && event.key !== 'user_roles' && event.key !== null) return
    clear('idle')
    if (reloadPending || retired || !range.value || !isVisible()) return
    reloadPending = true
    void nextTick(() => {
      reloadPending = false
      const current = range.value
      if (!retired && current && isVisible() && ownsSession()) void load(current)
    })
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
      const result = await source.read({ from, to, userId, suppressUnauthorizedRedirect: true })
      if (request !== version) return
      if (!ownsSession() || user.value !== userId) return retire()
      const projected = source.project(result, from, to)
      if (!projected) return clear('error')
      calendarHolidays.value = projected.holidays
      calendarDayMarks.value = projected.marks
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

  const emptyHolidays: CalendarHoliday[] = []
  const emptyDayMarks: ReadonlyMap<string, 'work' | 'rest'> = new Map()
  return {
    calendarHolidays: guardRead(calendarHolidays, emptyHolidays),
    calendarDayMarks: guardRead(calendarDayMarks, emptyDayMarks),
    state,
    range,
    load,
    retire,
  }
}
