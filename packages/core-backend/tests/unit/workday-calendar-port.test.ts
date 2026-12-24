import { afterEach, describe, expect, it } from 'vitest'
import {
  computeWorkdayDeadline,
  getWorkdayCalendarRegistry,
  registerWorkdayCalendarProvider,
  unregisterWorkdayCalendarProvider,
  WORKDAY_SEARCH_CAP_DAYS,
  type WorkdayCalendar,
  type RecurringWindow,
} from '../../src/core/workday-calendar-port'

/**
 * T3-2 — pure business-time deadline arithmetic + the WorkdayCalendarPort registry. No DB, no port
 * resolution: computeWorkdayDeadline is a pure function over a snapshot WorkdayCalendar.
 */

function calendar(opts: {
  tz?: string
  workingWeekdays?: number[] // 0=Sun..6=Sat; default Mon-Fri
  windows?: RecurringWindow[]
  allNonWorking?: boolean
}): WorkdayCalendar {
  const working = opts.workingWeekdays ?? [1, 2, 3, 4, 5]
  return {
    timezone: opts.tz ?? 'UTC',
    isWorkingDay: (dayIso: string) => {
      if (opts.allNonWorking) return false
      const wd = new Date(`${dayIso}T00:00:00Z`).getUTCDay()
      return working.includes(wd)
    },
    nonCountingWindows: opts.windows ?? [],
  }
}

describe('computeWorkdayDeadline (T3-2 pure)', () => {
  it('counts plain wall-clock when the whole span is within one working day', () => {
    // Mon 2026-01-05 is a working day; 120 min from 00:00 → 02:00, no skips.
    const start = new Date('2026-01-05T00:00:00Z')
    expect(start.getUTCDay()).toBe(1)
    const { dueAt, clamped } = computeWorkdayDeadline(start, 120, calendar({}))
    expect(clamped).toBe(false)
    expect(dueAt.toISOString()).toBe('2026-01-05T02:00:00.000Z')
  })

  it('skips the weekend — business due lands strictly past the naive elapsed instant', () => {
    // Fri 2026-01-02 23:00Z + 120 business minutes: 60 min left Fri, Sat/Sun skipped, 60 min Mon.
    const start = new Date('2026-01-02T23:00:00Z')
    expect(start.getUTCDay()).toBe(5) // Friday
    const naive = new Date(start.getTime() + 120 * 60_000) // Sat 2026-01-03 01:00Z
    const { dueAt, clamped } = computeWorkdayDeadline(start, 120, calendar({}))
    expect(clamped).toBe(false)
    expect(dueAt.toISOString()).toBe('2026-01-05T01:00:00.000Z') // Monday 01:00Z
    expect(dueAt.getTime()).toBeGreaterThan(naive.getTime())
  })

  it('excludes a recurring intra-day non-counting window', () => {
    // Working every day; the first hour [00:00,01:00) does not count. 30 min budget → 01:30.
    const start = new Date('2026-01-05T00:00:00Z')
    const windows: RecurringWindow[] = [{ startMinuteOfDay: 0, endMinuteOfDay: 60 }]
    const { dueAt } = computeWorkdayDeadline(start, 30, calendar({ workingWeekdays: [0, 1, 2, 3, 4, 5, 6], windows }))
    expect(dueAt.toISOString()).toBe('2026-01-05T01:30:00.000Z')
  })

  it('clamps + flags when no working time is found within the 366-day cap', () => {
    const start = new Date('2026-01-05T00:00:00Z')
    const { dueAt, clamped } = computeWorkdayDeadline(start, 60, calendar({ allNonWorking: true }))
    expect(clamped).toBe(true)
    // Horizon-clamped roughly to start + cap days (day-granularity hops to local midnight).
    const minExpected = start.getTime() + (WORKDAY_SEARCH_CAP_DAYS - 1) * 86_400_000
    expect(dueAt.getTime()).toBeGreaterThan(minExpected)
  })

  it('zero-duration returns the start instant unchanged', () => {
    const start = new Date('2026-01-05T09:30:00Z')
    const { dueAt, clamped } = computeWorkdayDeadline(start, 0, calendar({}))
    expect(clamped).toBe(false)
    expect(dueAt.toISOString()).toBe(start.toISOString())
  })
})

describe('computeWorkdayDeadline on days the clocks change', () => {
  const everyDay = [0, 1, 2, 3, 4, 5, 6]
  const zones = ['America/New_York', 'Europe/London', 'Australia/Sydney', 'Asia/Kolkata', 'Asia/Shanghai', 'UTC']

  // Independent reference: step real minutes and count those whose local date is a working day.
  // Every zone used here changes its date and its clock on a half hour, so one lookup serves 30 minutes.
  function minuteCounter(cal: WorkdayCalendar): (start: Date, minutes: number) => Date {
    const local = new Intl.DateTimeFormat('en-CA', {
      timeZone: cal.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    })
    const working = new Map<number, boolean>()
    return (start, minutes) => {
      let ms = start.getTime()
      for (let left = minutes; left > 0; ms += 60_000) {
        const halfHour = Math.floor(ms / 1_800_000)
        if (!working.has(halfHour)) working.set(halfHour, cal.isWorkingDay(local.format(halfHour * 1_800_000)))
        if (working.get(halfHour)) left--
      }
      return new Date(ms)
    }
  }

  it.each([
    // Friday 17:00 + 10 h, weekend off: 7 h on Friday, 3 h on Monday.
    ['America/New_York', '2027-03-12T22:00:00Z', '2027-03-15T07:00:00.000Z'],
    ['Europe/London', '2027-03-26T17:00:00Z', '2027-03-29T02:00:00.000Z'],
    ['Australia/Sydney', '2027-10-01T07:00:00Z', '2027-10-03T16:00:00.000Z'],
    // Autumn: the Sunday has 25 hours and Monday still begins at its own midnight.
    ['America/New_York', '2027-11-05T21:00:00Z', '2027-11-08T08:00:00.000Z'],
    // No clock change.
    ['Asia/Kolkata', '2027-03-12T11:30:00Z', '2027-03-14T21:30:00.000Z'],
    ['Asia/Shanghai', '2027-03-12T09:00:00Z', '2027-03-14T19:00:00.000Z'],
    ['UTC', '2027-03-12T17:00:00Z', '2027-03-15T03:00:00.000Z'],
  ])('%s: 600 minutes from Friday 17:00 (%s) end on Monday 03:00', (tz, start, due) => {
    const result = computeWorkdayDeadline(new Date(start), 600, calendar({ tz }))
    expect(result).toEqual({ dueAt: new Date(due), clamped: false })
  })

  it.each([
    // The Sunday of the change is worked, the Monday after it is not: 23 h on Sunday, the rest on Tuesday.
    ['spring, 23 hours', '2027-03-14T05:00:00Z', 1_400, '2027-03-16T04:20:00.000Z'],
    // 25 h on Sunday: the last of 1,500 minutes ends exactly at the next midnight, not on Tuesday.
    ['autumn, 25 hours', '2027-11-07T04:00:00Z', 1_500, '2027-11-08T05:00:00.000Z'],
  ])('New York, a worked Sunday before a free Monday counts its real length: %s', (_name, start, minutes, due) => {
    const cal = calendar({ tz: 'America/New_York', workingWeekdays: [0, 2, 3, 4, 5, 6] })
    expect(computeWorkdayDeadline(new Date(start), minutes, cal).dueAt.toISOString()).toBe(due)
  })

  it('agrees with a minute-by-minute count around every change of 2027 and in June', () => {
    const changes = ['03-14T07', '11-07T06', '03-28T01', '10-31T01', '04-03T16', '10-02T16', '06-06T00']
    const wrong: string[] = []
    let cases = 0
    for (const tz of zones) for (const workingWeekdays of [[1, 2, 3, 4, 5], [0, 2, 3, 4, 5, 6], everyDay]) {
      const cal = calendar({ tz, workingWeekdays })
      const counted = minuteCounter(cal)
      for (const change of changes) for (const hoursBefore of [58, 20, 6]) for (const minutes of [30, 600, 1_500, 3_000]) {
        const start = new Date(Date.parse(`2027-${change}:00:00Z`) - hoursBefore * 3_600_000)
        const want = counted(start, minutes).toISOString()
        const got = computeWorkdayDeadline(start, minutes, cal).dueAt.toISOString()
        cases++
        if (got !== want) wrong.push(`${tz} ${start.toISOString()} +${minutes}: ${got}, counted ${want}`)
      }
    }
    expect(cases).toBe(1_512)
    expect(wrong).toEqual([])
  })

  it.each([
    ['America/New_York', '21:00'],
    ['Europe/London', '16:00'],
    ['Australia/Sydney', '07:00'],
    ['Asia/Kolkata', '11:30'],
    ['Asia/Shanghai', '09:00'],
    ['UTC', '17:00'],
  ])('%s: a start with seconds keeps them on a day without a clock change', (tz, utc) => {
    // Friday 2027-06-04, 17:00:30.250 local. 420 minutes still belong to Friday; one more is Monday's.
    const start = new Date(`2027-06-04T${utc}:30.250Z`)
    const elapsed = (minutes: number) => computeWorkdayDeadline(start, minutes, calendar({ tz })).dueAt.getTime() - start.getTime()
    expect(elapsed(420)).toBe(420 * 60_000)
    expect(elapsed(421)).toBe((421 + 2 * 1_440) * 60_000)
  })
})

describe('WorkdayCalendarRegistry (T3-2)', () => {
  afterEach(() => {
    unregisterWorkdayCalendarProvider()
  })

  it('binds, resolves, and unbinds a single provider (fail-open when unbound)', async () => {
    expect(getWorkdayCalendarRegistry().has()).toBe(false)
    expect(getWorkdayCalendarRegistry().get()).toBeUndefined()

    const provider = { resolve: async () => calendar({}) }
    registerWorkdayCalendarProvider(provider)
    expect(getWorkdayCalendarRegistry().has()).toBe(true)
    expect(getWorkdayCalendarRegistry().get()).toBe(provider)

    unregisterWorkdayCalendarProvider()
    expect(getWorkdayCalendarRegistry().has()).toBe(false)
  })
})
