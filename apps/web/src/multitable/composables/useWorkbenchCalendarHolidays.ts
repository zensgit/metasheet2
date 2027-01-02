import { effectScope, nextTick, onScopeDispose, shallowRef, toRef, type EffectScope, type Ref } from 'vue'
import { readAuthSessionSignature } from '../../composables/authPrincipal'
import type { CalendarHoliday, CalendarVisibleRange } from '../../composables/useCalendarDays'
import { useCalendarHolidays, type CalendarHolidaySource } from './useCalendarHolidays'

const NO_HOLIDAYS: CalendarHoliday[] = []
const NO_MARKS: ReadonlyMap<string, 'work' | 'rest'> = new Map()

type HolidayLoader = ReturnType<typeof useCalendarHolidays>
type SessionOwner = { principal: string | null, tenant: string | undefined }
type Session = { signature: string, owner: SessionOwner | null }

export function useWorkbenchCalendarHolidays<T>(options: {
  currentUserId: Ref<string | null>
  source: CalendarHolidaySource<T>
  isVisible: () => boolean
  alive: () => boolean
  captureOwner: () => SessionOwner | null
  holdsOwner: (owner: SessionOwner) => boolean
  ownsRows: () => boolean
  resolveUser: () => Promise<string | null>
}) {
  let stopped = false
  let scope: EffectScope | undefined
  let range: CalendarVisibleRange | null = null
  let current: Session = { signature: '', owner: null }
  const loader = shallowRef<HolidayLoader | null>(null)

  const calendarHolidays = toRef(() => loader.value?.calendarHolidays.value ?? NO_HOLIDAYS)
  const calendarDayMarks = toRef(() => loader.value?.calendarDayMarks.value ?? NO_MARKS)
  const state = toRef(() => loader.value?.state.value ?? 'idle')
  const visibleRange = toRef(() => loader.value?.range.value ?? null)

  function accept(session: Session): boolean {
    return session === current
      && !stopped
      && options.alive()
      && session.signature === readAuthSessionSignature()
      && !!session.owner
      && options.holdsOwner(session.owner)
  }

  function close(): void {
    loader.value = null
    scope?.stop()
    scope = undefined
  }

  function replace(): Session {
    current = { signature: readAuthSessionSignature(), owner: options.captureOwner() }
    return current
  }

  function open(session: Session): HolidayLoader | undefined {
    close()
    scope = effectScope(true)
    const next = scope.run(() => useCalendarHolidays(
      options.currentUserId,
      () => accept(session),
      options.source,
      options.isVisible,
    ))
    loader.value = next ?? null
    return next
  }

  open(replace())

  function ownerMoved(): boolean {
    return !stopped && options.alive() && !accept(current)
  }

  function invalidate(): void {
    if (stopped) return
    // A same-owner renewal must retire the calendar without resetting unrelated grid drafts.
    const keepUser = current.owner?.principal && options.holdsOwner(current.owner) && options.ownsRows()
    const session = replace()
    close()
    if (!keepUser) options.currentUserId.value = null
    void nextTick(() => { void resume(session) })
  }

  async function resume(session: Session): Promise<void> {
    if (!accept(session)) return
    let userId: string | null
    try {
      userId = await options.resolveUser()
    } catch {
      return
    }
    if (!userId || !accept(session)) return
    options.currentUserId.value = userId
    const next = open(session)
    if (!next || !accept(session)) return
    const latest = range
    if (!options.isVisible() || !latest?.from?.trim() || !latest.to?.trim()) return
    void next.load(latest)
  }

  function claimUser(): (userId: string | null) => boolean {
    const session = current
    return (userId) => {
      if (!accept(session)) return false
      options.currentUserId.value = userId
      return true
    }
  }

  function load(visible: CalendarVisibleRange): void {
    range = visible
    if (!loader.value || !options.isVisible()) return
    void loader.value.load(visible)
  }

  onScopeDispose(() => {
    stopped = true
    current = { signature: '', owner: null }
    close()
  })

  return {
    calendarHolidays,
    calendarDayMarks,
    state,
    range: visibleRange,
    load,
    invalidate,
    ownerMoved,
    claimUser,
  }
}
