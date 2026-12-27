import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App } from 'vue'
import AttendanceView from '../src/views/AttendanceView.vue'
import { apiFetch } from '../src/utils/api'
import { useLocale } from '../src/composables/useLocale'
import { attendanceSessionGuardKey, createAttendanceSessionGuard } from '../src/composables/useAttendanceSessionGuard'
import { ATTENDANCE_RULES_ME_OMIT_HEADERS } from '../src/views/attendance/rulesMeContract'
import { formatAttendanceDateKey } from '../src/views/attendance/attendanceDateTimePresentation'

vi.mock('../src/composables/usePlugins', () => ({
  usePlugins: () => ({ plugins: ref([{ name: 'plugin-attendance', status: 'active' }]),
    views: ref([]), navItems: ref([]), loading: ref(false), error: ref(null), fetchPlugins: async () => {} }),
}))
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({ getCurrentUserId: async () => 'clock-user', buildAuthHeaders: () => ({}) }),
}))
vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))
// Company-zone display (2026-12-17): the hero device-local line reads the host zone. Pin it to
// "unknown" so these clock pins do not depend on where the suite runs (a New York host otherwise
// adds 「Local … (America/New_York)」 next to the zone line).
vi.mock('../src/views/attendance/attendanceCompanyZoneDisplay', async importOriginal => ({
  ...await importOriginal<typeof import('../src/views/attendance/attendanceCompanyZoneDisplay')>(),
  readDeviceTimezone: () => null,
}))

function response(body: unknown, status = 200): Response {
  return { ok: status === 200, status, json: async () => body } as Response
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}
async function flush() {
  for (let i = 0; i < 24; i += 1) { await Promise.resolve(); await nextTick() }
}

describe('AttendanceView server clock and aligned rules', () => {
  let app: App | null
  let container: HTMLDivElement
  let mono: number
  let serverEpoch: number
  let principal: string
  let hidden: boolean
  let zone: string
  let rulesReply: (url: URL) => Promise<Response>
  const requests: URL[] = []
  function rules(url: URL, extra: Record<string, unknown> = {}) {
    const resolvedAt = new Date(serverEpoch + mono).toISOString()
    return { resolvedAt,
      attendanceTimeContext: {
        resolvedForInstant: resolvedAt, effectiveTimezone: zone, timezoneSource: 'system_default',
        mode: 'default_only', policyVersion: 0, referenceId: 'default-rule', version: 1,
        currentLocalDate: formatAttendanceDateKey(new Date(resolvedAt), zone), nextEffectiveBoundary: null,
      },
      resolvedForDate: url.searchParams.get('asOf') ?? new Date(serverEpoch + mono).toISOString().slice(0, 10),
      runtimeRule: { timezone: zone, workStartTime: '09:00', workEndTime: '18:00' },
      assignment: { attendanceGroups: [{ name: 'aligned-group', timezone: 'America/New_York' }], scheduleGroups: [] },
      ...extra }
  }
  function time() { return container.querySelector('[data-testid="attendance-hero-time"]')?.textContent }
  function timezone() { return container.querySelector('[data-attendance-hero-timezone]')?.textContent }
  function greeting() { return container.querySelector('[data-attendance-overview-greeting]')?.textContent ?? '' }
  function clockStatus() { return container.querySelector('.attendance-ew__clock-status')?.textContent?.trim() }
  function rulesMeCount() { return requests.filter(url => url.pathname === '/api/attendance/rules/me').length }
  function rulesError() { return container.querySelector('[data-selfservice-rules-error]')?.textContent ?? null }
  function rulesCard() { return container.querySelector('[data-selfservice-card="rules"]')?.textContent ?? '' }
  function rulesRetry() { return container.querySelector<HTMLButtonElement>('[data-selfservice-rules-retry]') }
  function calendarTodayDates() {
    return [...container.querySelectorAll('.attendance__calendar-cell--today')]
      .map(cell => cell.getAttribute('title')?.split(' · ')[0])
  }
  function calendarTitle() { return container.querySelector('.attendance__calendar-label')?.textContent }
  function lastHistoryRange() {
    const query = requests.filter(url => url.pathname === '/api/attendance/records' && url.searchParams.get('pageSize') !== '1')
      .at(-1)?.searchParams
    return [query?.get('from'), query?.get('to')]
  }
  function button(label: string) {
    const found = [...container.querySelectorAll('button')].find(el => el.textContent?.trim() === label)
    expect(found, label).toBeTruthy()
    return found as HTMLButtonElement
  }
  async function mount(mode = 'overview') {
    app = createApp(AttendanceView, { mode })
    app.provide(attendanceSessionGuardKey, createAttendanceSessionGuard('', () => principal))
    app.mount(container)
    await flush()
  }
  async function tick(ms: number) {
    mono += ms
    await vi.advanceTimersByTimeAsync(ms)
    await flush()
  }
  function visibility(value: boolean) {
    hidden = value
    document.dispatchEvent(new Event('visibilitychange'))
  }
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(new Date('2026-04-20T20:00:00Z'))
    mono = 100
    serverEpoch = Date.parse('2026-04-15T02:00:00.000Z') - mono
    principal = 'first-session'
    hidden = false
    zone = 'Asia/Shanghai'
    requests.length = 0
    app = null
    vi.spyOn(performance, 'now').mockImplementation(() => mono)
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
    HTMLElement.prototype.scrollIntoView = vi.fn()
    localStorage.clear()
    localStorage.setItem('metasheet_locale', 'en')
    window.history.replaceState({}, '', '/attendance')
    container = document.createElement('div')
    document.body.append(container)
    rulesReply = async url => response({ ok: true, data: rules(url) })
    vi.mocked(apiFetch).mockImplementation(async (input) => {
      const url = new URL(typeof input === 'string' ? input : input.url, 'http://fixture.invalid')
      requests.push(url)
      if (url.pathname === '/api/attendance/rules/me') return rulesReply(url)
      if (url.pathname === '/api/attendance/records') return response({ ok: true, data: { items: [], total: 2 } })
      if (url.pathname === '/api/attendance/summary') return response({ ok: true, data: null })
      return response({ ok: true, data: { items: [], total: 0 } })
    })
  })
  afterEach(() => {
    app?.unmount()
    container.remove()
    useLocale().setLocale('en')
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it.each(['2026-04-20T20:00:00Z', '2026-04-10T01:00:00Z'])('ignores browser hours/days and in-page wall-time changes: %s', async device => {
    vi.setSystemTime(new Date(device))
    await mount()
    expect(time()).toBe('10:00:00')
    expect(timezone()).toBe('Attendance timezone: +08:00 · Asia/Shanghai · System default')
    expect(container.textContent).toContain('2026-04-15')
    expect(calendarTodayDates()).toEqual(['2026-04-15'])
    const today = requests.filter(url => url.pathname === '/api/attendance/records' && url.searchParams.get('pageSize') === '1')
    expect(today.map(url => [url.searchParams.get('from'), url.searchParams.get('to')])).toEqual([['2026-04-15', '2026-04-15']])
    vi.setSystemTime(new Date('2026-05-20T00:00:00Z'))
    await tick(1_000)
    expect(time()).toBe('10:00:01')
    expect(calendarTodayDates()).toEqual(['2026-04-15'])
    expect(requests.filter(url => url.pathname === '/api/attendance/records' && url.searchParams.get('pageSize') === '1')).toHaveLength(1)
  })
  function workWindow(): string {
    return Array.from(container.querySelectorAll('[data-selfservice-card="rules"] .attendance__summary-item'))
      .find(entry => ['Work window', '工作时间'].includes(entry.querySelector('span')?.textContent?.trim() ?? ''))
      ?.querySelector('strong')?.textContent?.trim() ?? ''
  }
  it('labels the work window with the offset of the rule date', async () => {
    useLocale().setLocale('en')
    await mount()
    expect(workWindow()).toBe('09:00-18:00 · +08:00 · Asia/Shanghai')
    expect(workWindow()).not.toMatch(/utc|gmt/i)
    app?.unmount()
    zone = 'UTC'
    await mount()
    expect(workWindow()).toBe('09:00-18:00 · +00:00')
    expect(workWindow()).not.toMatch(/utc|gmt/i)
  })
  it('anchors the hero timezone label at the server instant shown on the clock', async () => {
    useLocale().setLocale('en')
    vi.setSystemTime(new Date('2026-03-08T07:30:00Z'))
    zone = 'America/New_York'
    serverEpoch = Date.parse('2026-03-08T06:59:59.000Z') - mono
    await mount()
    expect(time()).toBe('01:59:59')
    expect(timezone()).toBe('Attendance timezone: -05:00 · America/New_York · System default')
    expect(timezone()).not.toMatch(/utc|gmt/i)
  })
  describe('other display zones of the organization', () => {
    const otherZones = () => container.querySelector('[data-attendance-other-zones]')?.textContent?.replace(/\s/g, ' ') ?? null
    const sent = () => requests.map(url => url.pathname + url.search)
    function listZones(displayTimezones: unknown) {
      rulesReply = async url => response({ ok: true, data: rules(url, { displayTimezones }) })
    }

    it.each([
      ['Asia/Shanghai', ['Asia/Tokyo', 'America/New_York', 'Europe/London'], '10:00:00',
        'Other zones: Tokyo 04-15 11:00 · New York 04-14 22:00 · London 04-15 03:00', '其他时区：东京 04-15 11:00 · 纽约 04-14 22:00 · 伦敦 04-15 03:00'],
      ['America/New_York', ['Europe/London', 'Asia/Kolkata'], '22:00:00',
        'Other zones: London 04-15 03:00 · Kolkata 04-15 07:30', '其他时区：伦敦 04-15 03:00 · 加尔各答 04-15 07:30'],
    ])('company %s: one line below the clock and both punch buttons, and no other request', async (company, listed, clock, en, zh) => {
      zone = company
      await mount()
      expect(time()).toBe(clock)
      expect(otherZones()).toBeNull()
      const withoutList = sent()
      const heroWithoutList = container.querySelector('[data-testid="attendance-hero-punch"]')!.childElementCount
      app?.unmount()
      requests.length = 0

      listZones([])
      await mount()
      expect(otherZones()).toBeNull()
      expect(container.querySelector('[data-testid="attendance-hero-punch"]')!.childElementCount).toBe(heroWithoutList)
      expect(sent()).toEqual(withoutList)
      app?.unmount()
      requests.length = 0

      listZones(listed)
      await mount()
      expect(time()).toBe(clock)
      expect(otherZones()).toBe(en)
      expect(sent()).toEqual(withoutList)
      const line = container.querySelector('[data-attendance-other-zones]')!
      const hero = container.querySelector('[data-testid="attendance-hero-punch"]')!
      expect(hero.contains(line)).toBe(true)
      expect(hero.childElementCount).toBe(heroWithoutList + 1)
      for (const above of ['[data-testid="attendance-hero-time"]', '[data-attendance-hero-cta="check_in"]', '[data-attendance-hero-cta="check_out"]']) {
        expect(hero.querySelector(above)!.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING, above).toBeTruthy()
      }
      useLocale().setLocale('zh-CN')
      await flush()
      expect(otherZones()).toBe(zh)
    })

    it('follows the minute of the clock, and goes away with it', async () => {
      listZones(['Asia/Tokyo'])
      serverEpoch += 58_000
      await mount()
      expect([time(), otherZones()]).toEqual(['10:00:58', 'Other zones: Tokyo 11:00'])
      await tick(1_000)
      expect([time(), otherZones()]).toEqual(['10:00:59', 'Other zones: Tokyo 11:00'])
      await tick(1_000)
      expect([time(), otherZones()]).toEqual(['10:01:00', 'Other zones: Tokyo 11:01'])
      visibility(true); await tick(1_000)
      expect(otherZones()).toBeNull()
    })

    it('takes a changed list with the next resample, about a minute later', async () => {
      listZones(['Asia/Tokyo'])
      await mount()
      expect(otherZones()).toBe('Other zones: Tokyo 11:00')
      listZones(['Asia/Tokyo', 'Asia/Kolkata'])
      await tick(60_000)
      expect(otherZones()).toBe('Other zones: Tokyo 11:01 · Kolkata 07:31')
      listZones([])
      await tick(60_000)
      expect(otherZones()).toBeNull()
    })

    it('shows nothing when the clock and the company zone are unavailable', async () => {
      rulesReply = async url => response({ ok: false, data: rules(url, { displayTimezones: ['Asia/Tokyo'] }) }, 503)
      await mount()
      expect(time()).toBe('Server time unavailable')
      expect(otherZones()).toBeNull()
    })

    it('shows nothing beside a zone that is not the company zone (an approved trip)', async () => {
      rulesReply = async url => {
        const data = rules(url, { displayTimezones: ['Asia/Tokyo'] })
        return response({ ok: true, data: { ...data, attendanceTimeContext: {
          ...data.attendanceTimeContext, timezoneSource: 'trip', mode: 'multi_timezone' } } })
      }
      await mount()
      expect(time()).toBe('10:00:00')
      expect(otherZones()).toBeNull()
    })
  })
  it.each([
    { ruleZone: 'America/Los_Angeles', deviceLocal: '2026-06-01T11:00:00', workDate: '2026-05-31', month: 'May 2026',
      historyFrom: '2026-05-02', visibleRange: ['2026-04-27', '2026-05-31'] },
    { ruleZone: 'Asia/Taipei', deviceLocal: '2026-05-31T20:00:00', workDate: '2026-06-01', month: 'June 2026',
      historyFrom: '2026-05-01', visibleRange: ['2026-06-01', '2026-07-05'] },
  ])('issue #6038: opens the $ruleZone work month with its record highlighted across a month boundary', async ({ ruleZone, deviceLocal, workDate, month, historyFrom, visibleRange }) => {
    // The same instant falls on Sunday in Los Angeles and on the first Monday
    // of June in Taipei. Local wall dates also make the case portable across CI zones.
    vi.setSystemTime(new Date(deviceLocal))
    serverEpoch = Date.parse('2026-06-01T03:00:00Z') - mono
    zone = ruleZone
    const record = { id: 'month-end-punch', user_id: 'clock-user', work_date: workDate, status: 'late', work_minutes: 397 }
    const original = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (...args) => {
      const url = new URL(String(args[0]), 'http://fixture.invalid')
      if (url.pathname !== '/api/attendance/records') return original(...args)
      requests.push(url)
      const items = url.searchParams.get('from')! <= workDate && workDate <= url.searchParams.get('to')! ? [record] : []
      return response({ ok: true, data: { items, total: items.length } })
    })
    await mount()
    expect(greeting()).toContain(workDate)
    expect(calendarTitle()).toBe(month)
    expect(calendarTodayDates()).toEqual([workDate])
    const todayCell = container.querySelector('.attendance__calendar-cell--today')!
    expect(todayCell.classList.contains('attendance__calendar-cell--muted')).toBe(false)
    expect(todayCell.classList.contains('attendance__calendar-cell--late')).toBe(true)
    expect(todayCell.getAttribute('title')).toContain('397 min')
    expect(lastHistoryRange()).toEqual([historyFrom, '2026-06-01'])
    const calendar = requests.filter(url => url.pathname === '/api/attendance/effective-calendar').at(-1)?.searchParams
    expect([calendar?.get('from'), calendar?.get('to')]).toEqual(visibleRange)
  })
  it.each([false, true])('at attendance month rollover follows the work date until the employee selects a month (selected=%s)', async selected => {
    vi.setSystemTime(new Date('2026-05-31T23:59:59'))
    serverEpoch = Date.parse('2026-05-31T15:59:59Z') - mono
    await mount()
    expect(calendarTitle()).toBe('May 2026')
    if (selected) {
      button('Prev').click(); await flush()
      expect(calendarTitle()).toBe('April 2026')
    }
    await tick(1_000)
    expect(greeting()).toContain('2026-06-01')
    expect(calendarTitle()).toBe(selected ? 'April 2026' : 'June 2026')
    button('Refresh').click(); await flush()
    expect(calendarTitle()).toBe(selected ? 'April 2026' : 'June 2026')
    if (selected) expect(lastHistoryRange()).toEqual(['2026-04-01', '2026-04-30'])
  })
  it('applies a manually entered history end date to the calendar month on Refresh', async () => {
    await mount()
    const end = container.querySelector<HTMLInputElement>('#attendance-to-date')!
    end.value = '2026-05-09'
    end.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    expect(calendarTitle()).toBe('April 2026')
    button('Refresh').click(); await flush()
    expect(calendarTitle()).toBe('May 2026')
    expect(lastHistoryRange()[1]).toBe('2026-05-09')
  })
  it('explains calendar failure without exposing the server message and clears it on refresh', async () => {
    const original = vi.mocked(apiFetch).getMockImplementation()!
    let failed = true
    vi.mocked(apiFetch).mockImplementation(async (...args) => {
      if (String(args[0]).startsWith('/api/attendance/effective-calendar?') && failed) {
        return response({ ok: false, error: { code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED', message: 'PRIVATE_SENTINEL' } }, 422)
      }
      return original(...args)
    })
    await mount()
    expect(container.querySelector('[data-calendar-timezone-error]')?.textContent)
      .toContain('The organization has no default attendance rule.')
    expect(container.textContent).not.toContain('PRIVATE_SENTINEL')
    failed = false
    button('Refresh').click(); await flush()
    expect(container.querySelector('[data-calendar-timezone-error]')).toBeNull()
  })
  it('shows an actionable configuration error instead of promising punch availability, then recovers', async () => {
    rulesReply = async () => response({ ok: false, error: {
      code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED', message: 'PRIVATE_SENTINEL',
    } }, 422)
    await mount()
    expect(container.textContent).toContain('The organization has no default attendance rule.')
    expect(container.textContent).not.toContain('PRIVATE_SENTINEL')
    expect(container.textContent).not.toContain('You can still punch')
    expect(time()).toBe('Server time unavailable')
    rulesReply = async url => response({ ok: true, data: rules(url) })
    button('Refresh').click(); await flush()
    expect(container.textContent).not.toContain('The organization has no default attendance rule.')
    expect(time()).toBe('10:00:00')
  })
  it.each([
    ['en', 'Loading attendance info…', 'Loading today’s status…', /unavailable/i],
    ['zh-CN', '正在加载考勤信息…', '正在加载今日状态…', /不可用/],
  ] as const)('issue #7080: first load in %s shows loading, never unavailable, until the clock and rule arrive', async (locale, loadingText, todayText, unavailable) => {
    useLocale().setLocale(locale)
    const pending = deferred<Response>()
    rulesReply = () => pending.promise
    await mount()
    expect(rulesMeCount()).toBe(1)
    expect(timezone()).toBe(loadingText)
    expect(time()).toBe('--:--:--')
    expect(greeting()).toContain(loadingText)
    expect(clockStatus()).toBe(todayText)
    expect(container.textContent).not.toMatch(unavailable)
    pending.resolve(response({ ok: true, data: rules(new URL('http://fixture.invalid')) }))
    await flush()
    expect(time()).toBe('10:00:00')
    expect(timezone()).toContain(locale === 'zh-CN' ? '+08:00 · 北京' : '+08:00 · Asia/Shanghai')
    expect(greeting()).toContain('2026-04-15')
    expect(clockStatus()).not.toBe(todayText)
    expect(container.textContent).not.toContain(loadingText)
    expect(container.textContent).not.toMatch(unavailable)
  })
  it('issue #7080: a failed first read shows the readable reason and Refresh, not loading; Refresh re-reads and shows the values', async () => {
    const first = deferred<Response>()
    rulesReply = () => first.promise
    await mount()
    expect(timezone()).toBe('Loading attendance info…')
    first.resolve(response({ ok: false, error: {
      code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED', message: 'PRIVATE_SENTINEL',
    } }, 422))
    await flush()
    expect(container.querySelector('[data-selfservice-rules-error]')?.textContent)
      .toContain('The organization has no default attendance rule.')
    expect(container.textContent).not.toContain('PRIVATE_SENTINEL')
    expect(container.textContent).not.toContain('Loading attendance info…')
    expect(container.textContent).not.toContain('Loading today’s status…')
    expect(time()).toBe('Server time unavailable')
    expect(timezone()).toBe('Attendance timezone unavailable')
    // A persistent 422 (#6395) stays readable: the 60s background resample does not flip it back to loading.
    const resample = deferred<Response>()
    rulesReply = () => resample.promise
    await tick(60_000)
    expect(rulesMeCount()).toBe(2)
    expect(time()).toBe('Server time unavailable')
    expect(timezone()).toBe('Attendance timezone unavailable')
    expect(clockStatus()).not.toBe('Loading today’s status…')
    // The reason stays readable while the post-failure resample is pending.
    expect(rulesError()).toContain('The organization has no default attendance rule.')
    expect(rulesCard()).not.toContain('Loading...')
    resample.resolve(response({ ok: false, error: { code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED' } }, 422))
    await flush()
    expect(container.querySelector('[data-selfservice-rules-error]')?.textContent)
      .toContain('The organization has no default attendance rule.')
    const refresh = button('Refresh')
    expect(refresh.disabled).toBe(false)
    const retry = deferred<Response>()
    rulesReply = () => retry.promise
    refresh.click(); await flush()
    expect(rulesMeCount()).toBe(3)
    expect(timezone()).toBe('Loading attendance info…')
    expect(container.querySelector('[data-selfservice-rules-error]')).toBeNull()
    retry.resolve(response({ ok: true, data: rules(new URL('http://fixture.invalid')) }))
    await flush()
    expect(time()).toBe('10:01:00')
    expect(timezone()).toBe('Attendance timezone: +08:00 · Asia/Shanghai · System default')
    expect(container.textContent).not.toContain('The organization has no default attendance rule.')
    expect(container.textContent).not.toContain('Loading attendance info…')
  })
  it('issue #7080: a read still pending at the 60s resample stops loading, shows the reason and Retry; a later read shows the values', async () => {
    const hung = deferred<Response>()
    rulesReply = () => hung.promise
    await mount()
    expect(timezone()).toBe('Loading attendance info…')
    const resample = deferred<Response>()
    rulesReply = () => resample.promise
    await tick(60_000)
    expect(rulesMeCount()).toBe(2)
    expect(container.textContent).not.toContain('Loading attendance info…')
    expect(container.textContent).not.toContain('Loading today’s status…')
    expect(time()).toBe('Server time unavailable')
    expect(timezone()).toBe('Attendance timezone unavailable')
    expect(rulesError()).toContain('Server time or today’s attendance rules unavailable.')
    expect(rulesRetry()).not.toBeNull()
    resample.resolve(response({ ok: true, data: rules(new URL('http://fixture.invalid')) }))
    await flush()
    expect(time()).toBe('10:01:00')
    expect(timezone()).toBe('Attendance timezone: +08:00 · Asia/Shanghai · System default')
    expect(rulesError()).toBeNull()
    expect(rulesRetry()).toBeNull()
    hung.resolve(response({ ok: false, error: { code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED' } }, 422))
    await flush()
    expect(time()).toBe('10:01:00')
    expect(rulesError()).toBeNull()
  })
  it('issue #7080: a resample shortly after a foreground Refresh keeps loading without an unavailable flash', async () => {
    await mount()
    await tick(50_000)
    expect(time()).toBe('10:00:50')
    const refreshed = deferred<Response>()
    rulesReply = () => refreshed.promise
    button('Refresh').click(); await flush()
    expect(timezone()).toBe('Loading attendance info…')
    const resample = deferred<Response>()
    rulesReply = () => resample.promise
    await tick(10_000)
    expect(rulesMeCount()).toBe(3)
    expect(timezone()).toBe('Loading attendance info…')
    expect(time()).toBe('--:--:--')
    expect(container.textContent).not.toMatch(/unavailable/i)
    expect(rulesError()).toBeNull()
    resample.resolve(response({ ok: true, data: rules(new URL('http://fixture.invalid')) }))
    await flush()
    expect(time()).toBe('10:01:00')
    expect(container.textContent).not.toMatch(/unavailable/i)
  })
  it('issue #7080: the rules-card Retry after a failed read re-reads in the foreground and shows the values', async () => {
    rulesReply = async () => response({ ok: false, error: { code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED' } }, 422)
    await mount()
    expect(rulesError()).toContain('The organization has no default attendance rule.')
    expect(rulesRetry()?.textContent?.trim()).toBe('Retry')
    const retry = deferred<Response>()
    rulesReply = () => retry.promise
    rulesRetry()!.click(); await flush()
    expect(rulesMeCount()).toBe(2)
    expect(requests.filter(url => url.pathname === '/api/attendance/rules/me').at(-1)?.search).toBe('')
    expect(timezone()).toBe('Loading attendance info…')
    expect(rulesError()).toBeNull()
    expect(rulesRetry()).toBeNull()
    expect(rulesCard()).toContain('Loading...')
    retry.resolve(response({ ok: true, data: rules(new URL('http://fixture.invalid')) }))
    await flush()
    expect(time()).toBe('10:00:00')
    expect(timezone()).toBe('Attendance timezone: +08:00 · Asia/Shanghai · System default')
    expect(rulesCard()).toContain('aligned-group')
  })
  it.each([undefined, 'invalid'])('missing/malformed server sample %s stays unavailable, ordinary punch still submits without timezone/time', async sample => {
    rulesReply = async url => response({ ok: true, data: rules(url, { resolvedAt: sample }) })
    await mount()
    expect(time()).toBe('Server time unavailable')
    expect(timezone()).toBe('Attendance timezone unavailable')
    expect(calendarTodayDates()).toEqual([])
    const punch = container.querySelector('[data-testid="attendance-hero-punch"] button') as HTMLButtonElement
    expect(punch.disabled).toBe(false)
    punch.click()
    await flush()
    const call = vi.mocked(apiFetch).mock.calls.find(([input]) => String(input).endsWith('/api/attendance/punch'))
    expect(call).toBeTruthy()
    const body = JSON.parse(String(call![1]?.body))
    expect(body).not.toHaveProperty('timezone')
    expect(body).not.toHaveProperty('occurredAt')
    expect(body).not.toHaveProperty('occurred_at')
    rulesReply = async url => response({ ok: true, data: rules(url) })
    button('Refresh').click()
    await flush()
    expect(calendarTodayDates()).toEqual(['2026-04-15'])
  })
  it('calendar Today refuses an invalid rule timezone and recovers only after valid server rules', async () => {
    rulesReply = async url => response({ ok: true, data: rules(url, {
      attendanceTimeContext: { ...rules(url).attendanceTimeContext, effectiveTimezone: 'Invalid/Timezone' },
    }) })
    await mount()
    expect(timezone()).toBe('Attendance timezone unavailable')
    expect(calendarTodayDates()).toEqual([])
    rulesReply = async url => response({ ok: true, data: rules(url) })
    button('Refresh').click()
    await flush()
    expect(calendarTodayDates()).toEqual(['2026-04-15'])
  })
  it.each(['Asia/Tokyo', 'Asia/Singapore'])('aligns UTC previous-day rules once in %s with complete header omissions', async timezone => {
    zone = timezone
    serverEpoch = Date.parse('2026-04-14T16:30:00Z') - mono
    await mount()
    const calls = vi.mocked(apiFetch).mock.calls.filter(([input]) => String(input).includes('/api/attendance/rules/me'))
    expect(calls.map(([url]) => url)).toEqual(['/api/attendance/rules/me', '/api/attendance/rules/me?asOf=2026-04-15'])
    for (const [, options] of calls) expect(options?.omitHeaders).toEqual(ATTENDANCE_RULES_ME_OMIT_HEADERS)
    expect(time()).toBe(timezone === 'Asia/Tokyo' ? '01:30:00' : '00:30:00')
    expect(container.querySelector('[data-selfservice-card="rules"]')?.textContent).toContain('aligned-group')
    expect(container.textContent).not.toMatch(/Attendance timezone:[^\n]*America\/New_York/)
  })
  it('uses the current instant context even when the asOf runtime rule has a different timezone', async () => {
    rulesReply = async url => response({ ok: true, data: rules(url, {
      runtimeRule: { timezone: 'America/New_York', workStartTime: '09:00', workEndTime: '18:00' },
      attendanceTimeContext: { ...rules(url).attendanceTimeContext, timezoneSource: 'trip', mode: 'multi_timezone' },
    }) })
    await mount()
    expect(time()).toBe('10:00:00')
    expect(timezone()).toBe('Attendance timezone: +08:00 · Asia/Shanghai · Approved business trip')
    expect(calendarTodayDates()).toEqual(['2026-04-15'])
  })

  it('expires the old timezone at a governed boundary and refreshes before publishing the destination', async () => {
    const boundary = new Date(serverEpoch + mono + 1_000).toISOString()
    rulesReply = async url => response({ ok: true, data: rules(url, {
      attendanceTimeContext: { ...rules(url).attendanceTimeContext, timezoneSource: 'employee_override',
        mode: 'multi_timezone', nextEffectiveBoundary: boundary },
    }) })
    await mount()
    expect(timezone()).toBe('Attendance timezone: +08:00 · Asia/Shanghai · Employee configuration · Refresh at 4/15/2026, 10:00:01 AM')
    const pending = deferred<Response>()
    rulesReply = () => pending.promise
    await tick(1_000)
    expect(timezone()).toBe('Attendance timezone unavailable')
    expect(requests.filter(url => url.pathname === '/api/attendance/rules/me')).toHaveLength(2)
    zone = 'Asia/Tokyo'
    pending.resolve(response({ ok: true, data: rules(new URL('http://fixture.invalid'), {
      attendanceTimeContext: { ...rules(new URL('http://fixture.invalid')).attendanceTimeContext,
        timezoneSource: 'trip', mode: 'multi_timezone' },
    }) }))
    await flush()
    expect(time()).toBe('11:00:01')
    expect(timezone()).toBe('Attendance timezone: +09:00 · Asia/Tokyo · Approved business trip')
  })

  it('does not fall back to the runtime timezone when current context is missing', async () => {
    rulesReply = async url => response({ ok: true, data: rules(url, { attendanceTimeContext: undefined }) })
    await mount()
    expect(time()).toBe('Server time unavailable')
    expect(timezone()).toBe('Attendance timezone unavailable')
  })

  it('shows each plain calendar day timezone even when the month contains multiple zones', async () => {
    const base = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      if (String(input).includes('/api/attendance/effective-calendar?')) return response({ ok: true, data: {
        mode: 'userId', timezone: null, timezoneMode: 'per_day',
        items: ['2026-04-15', '2026-04-16'].map((date, index) => ({
          date, base: { isWorkingDay: true, source: 'rule' },
          effective: { isWorkingDay: true, source: 'rule' }, layers: [], overlays: [],
          attendanceTimeContext: { targetWorkDate: date, effectiveTimezone: index ? 'Asia/Singapore' : 'Asia/Tokyo',
            timezoneSource: index ? 'trip' : 'employee_override', mode: 'multi_timezone',
            policyVersion: 2, contextFingerprint: 'a'.repeat(64), frozen: false },
        })),
      } })
      return base(input, init)
    })
    await mount()
    const titles = [...container.querySelectorAll('.attendance__calendar-cell')].map(cell => cell.getAttribute('title') ?? '')
    expect(titles.find(title => title.startsWith('2026-04-15'))).toContain('Attendance timezone: +09:00 · Asia/Tokyo · Employee configuration')
    expect(titles.find(title => title.startsWith('2026-04-16'))).toContain('Attendance timezone: +08:00 · Asia/Singapore · Approved business trip')
    expect(timezone()).toBe('Attendance timezone: +08:00 · Asia/Shanghai · System default')
  })

  it('rejects a calendar context attached to the wrong date without a month timezone fallback', async () => {
    const base = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      if (String(input).includes('/api/attendance/effective-calendar?')) return response({ ok: true, data: {
        mode: 'userId', timezone: 'Asia/Tokyo', timezoneMode: 'single', items: [{
          date: '2026-04-15', base: { isWorkingDay: true, source: 'stored_record' },
          effective: { isWorkingDay: true, source: 'stored_record' }, layers: [], overlays: [],
          attendanceTimeContext: { targetWorkDate: '2026-04-16', effectiveTimezone: 'Asia/Tokyo',
            timezoneSource: 'legacy_record', mode: null, policyVersion: null, contextFingerprint: null, frozen: true },
        }],
      } })
      return base(input, init)
    })
    await mount()
    const title = [...container.querySelectorAll('.attendance__calendar-cell')]
      .map(cell => cell.getAttribute('title') ?? '').find(value => value.startsWith('2026-04-15'))
    expect(title).toContain('Attendance timezone unavailable')
    expect(title).not.toContain('Asia/Tokyo')
  })

  it('bounds timezone oscillation to two legs and never publishes an unaligned explicit punch timezone', async () => {
    serverEpoch = Date.parse('2026-04-14T16:30:00Z') - mono
    let count = 0
    rulesReply = async url => response({ ok: true, data: rules(url, {
      attendanceTimeContext: {
        ...rules(url).attendanceTimeContext,
        effectiveTimezone: ++count === 1 ? 'Asia/Tokyo' : 'America/Los_Angeles',
        currentLocalDate: count === 1 ? '2026-04-15' : '2026-04-14',
      },
    }) })
    await mount()
    expect(count).toBe(2)
    expect(timezone()).toBe('Attendance timezone unavailable')
    expect(calendarTodayDates()).toEqual([])
    expect(container.querySelector('[data-selfservice-card="rules"]')?.textContent).not.toContain('aligned-group')
    await tick(1_000)
    expect(count).toBe(2)
    rulesReply = async url => response({ ok: true, data: rules(url) })
    button('Refresh').click()
    await flush()
    expect(calendarTodayDates()).toEqual(['2026-04-15'])
  })
  it('checks processing-time midnight before publishing a delayed body', async () => {
    serverEpoch = Date.parse('2026-04-15T15:59:59Z') - mono
    const body = deferred<unknown>()
    let count = 0
    rulesReply = async url => ++count === 1
      ? { ok: true, status: 200, json: () => body.promise } as Response
      : response({ ok: true, data: rules(url) })
    await mount()
    mono += 2_000
    body.resolve({ ok: true, data: rules(new URL('http://fixture.invalid'), {
      resolvedAt: '2026-04-15T15:59:59.000Z', resolvedForDate: '2026-04-15',
      attendanceTimeContext: { ...rules(new URL('http://fixture.invalid')).attendanceTimeContext,
        resolvedForInstant: '2026-04-15T15:59:59.000Z', currentLocalDate: '2026-04-15' },
    }) })
    await flush()
    expect(requests.filter(url => url.pathname === '/api/attendance/rules/me').map(url => url.searchParams.get('asOf'))).toEqual([null, '2026-04-16'])
    expect(time()).toBe('00:00:01')
  })
  it.each([[5_000, true], [5_001, false]])('applies the actual mounted RTT bound %s', async (delay, accepted) => {
    rulesReply = async url => {
      mono += Number(delay)
      return response({ ok: true, data: rules(url) })
    }
    await mount()
    expect(time()).toBe(accepted ? '10:00:05' : 'Server time unavailable')
    expect(timezone()).toBe(accepted ? 'Attendance timezone: +08:00 · Asia/Shanghai · System default' : 'Attendance timezone unavailable')
  })
  it('a corrective response arriving after BFCache recovery cannot publish its old timezone', async () => {
    serverEpoch = Date.parse('2026-04-14T16:30:00Z') - mono
    const corrective = deferred<Response>()
    rulesReply = async url => url.searchParams.has('asOf') ? corrective.promise : response({ ok: true, data: rules(url) })
    await mount()
    // Issue #7080: between the bare leg and the corrective leg nothing is published; it reads as loading.
    expect(timezone()).toBe('Loading attendance info…')
    expect(time()).toBe('--:--:--')
    serverEpoch = Date.parse('2026-04-15T02:00:00Z') - mono
    rulesReply = async url => response({ ok: true, data: rules(url) })
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    await flush()
    expect(time()).toBe('10:00:00')
    corrective.resolve(response({ ok: true, data: { resolvedAt: '2026-04-14T16:30:00.000Z', resolvedForDate: '2026-04-15', runtimeRule: { timezone: 'Asia/Tokyo' } } }))
    await flush()
    expect(timezone()).toBe('Attendance timezone: +08:00 · Asia/Shanghai · System default')
    expect(time()).toBe('10:00:00')
  })
  it('refreshes new-day rules and today query at calibrated midnight', async () => {
    serverEpoch = Date.parse('2026-04-15T15:59:59Z') - mono
    rulesReply = async url => response({ ok: true, data: rules(url, {
      runtimeRule: { timezone: zone, workStartTime: url.searchParams.get('asOf') === '2026-04-16' ? '10:00' : '09:00', workEndTime: '18:00' },
    }) })
    await mount()
    expect(calendarTodayDates()).toEqual(['2026-04-15'])
    await tick(1_000)
    expect(time()).toBe('00:00:00')
    expect(calendarTodayDates()).toEqual(['2026-04-16'])
    expect(container.querySelector('[data-selfservice-card="rules"]')?.textContent).toContain('10:00')
    expect(requests.filter(url => url.pathname === '/api/attendance/rules/me').map(url => url.searchParams.get('asOf'))).toEqual([null, '2026-04-16'])
    expect(requests.filter(url => url.pathname === '/api/attendance/records' && url.searchParams.get('pageSize') === '1').map(url => url.searchParams.get('from'))).toEqual(['2026-04-15', '2026-04-16'])
  })
  it('resamples at 60s, retains fresh background context only while pending, and expires without fallback', async () => {
    await mount()
    expect(calendarTodayDates()).toEqual(['2026-04-15'])
    const pending = deferred<Response>()
    rulesReply = () => pending.promise
    await tick(59_000)
    expect(requests.filter(url => url.pathname === '/api/attendance/rules/me')).toHaveLength(1)
    await tick(1_000)
    expect(requests.filter(url => url.pathname === '/api/attendance/rules/me')).toHaveLength(2)
    expect(time()).toBe('10:01:00')
    expect(timezone()).toBe('Attendance timezone: +08:00 · Asia/Shanghai · System default')
    expect(calendarTodayDates()).toEqual(['2026-04-15'])
    await tick(240_000)
    expect(time()).toBe('Server time unavailable')
    expect(timezone()).toBe('Attendance timezone unavailable')
    expect(calendarTodayDates()).toEqual([])
    rulesReply = async url => response({ ok: true, data: rules(url) })
    button('Refresh').click()
    await flush()
    expect(calendarTodayDates()).toEqual(['2026-04-15'])
  })
  it('manual refresh clears availability and older response cannot overwrite a later background round', async () => {
    await mount()
    const old = deferred<Response>()
    rulesReply = () => old.promise
    button('Refresh').click()
    await flush()
    expect(time()).toBe('--:--:--')
    expect(timezone()).toBe('Loading attendance info…')
    rulesReply = async url => response({ ok: true, data: rules(url) })
    await tick(60_000)
    expect(time()).toBe('10:01:00')
    old.resolve(response({ ok: true, data: { resolvedAt: '2026-04-01T00:00:00.000Z', resolvedForDate: '2026-04-01', runtimeRule: { timezone: 'UTC' } } }))
    await flush()
    expect(time()).toBe('10:01:00')
    expect(timezone()).toBe('Attendance timezone: +08:00 · Asia/Shanghai · System default')
  })
  it('a punch between display ticks never sends an already expired explicit timezone', async () => {
    await mount()
    mono += 300_000
    ;(container.querySelector('[data-testid="attendance-hero-punch"] button') as HTMLButtonElement).click()
    await flush()
    const call = vi.mocked(apiFetch).mock.calls.find(([input]) => String(input).endsWith('/api/attendance/punch'))
    expect(call).toBeTruthy()
    expect(JSON.parse(String(call![1]?.body))).not.toHaveProperty('timezone')
  })
  it('hidden state refuses late pending responses; frozen-monotonic visible recovery fails unavailable with punch enabled', async () => {
    await mount()
    const old = deferred<Response>()
    rulesReply = () => old.promise
    await tick(60_000)
    visibility(true)
    await flush()
    expect(time()).toBe('Server time unavailable')
    old.resolve(response({ ok: true, data: rules(new URL('http://fixture.invalid')) }))
    await flush()
    expect(time()).toBe('Server time unavailable')
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'))
    rulesReply = async () => { throw new Error('synthetic-failure') }
    visibility(false)
    await flush()
    expect(requests.filter(url => url.pathname === '/api/attendance/rules/me').at(-1)?.search).toBe('')
    expect(time()).toBe('Server time unavailable')
    expect((container.querySelector('[data-testid="attendance-hero-punch"] button') as HTMLButtonElement).disabled).toBe(false)
  })
  it('BFCache restores with a fresh bare request and cleanup removes timers/listeners', async () => {
    await mount()
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }))
    expect(requests.filter(url => url.pathname === '/api/attendance/rules/me')).toHaveLength(1)
    const pending = deferred<Response>()
    rulesReply = () => pending.promise
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    await flush()
    expect(time()).toBe('--:--:--')
    expect(requests.filter(url => url.pathname === '/api/attendance/rules/me').at(-1)?.search).toBe('')
    app?.unmount(); app = null
    const count = requests.length
    visibility(false)
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    await tick(60_000)
    expect(requests).toHaveLength(count)
    pending.resolve(response({ ok: true, data: rules(new URL('http://fixture.invalid')) }))
    await flush()
    expect(container.textContent).toBe('')
  })
  it('changed page principal refuses a delayed body and clears its prior clock', async () => {
    await mount()
    const pending = deferred<Response>()
    rulesReply = () => pending.promise
    await tick(60_000)
    principal = 'second-session'
    pending.resolve(response({ ok: true, data: rules(new URL('http://fixture.invalid')) }))
    await flush()
    expect(time()).toBe('Server time unavailable')
    expect(timezone()).toBe('Attendance timezone unavailable')
    expect(calendarTodayDates()).toEqual([])
    app?.unmount(); app = null
    rulesReply = async url => response({ ok: true, data: rules(url) })
    await mount()
    expect(calendarTodayDates()).toEqual(['2026-04-15'])
  })
  it.each(['admin', 'reports'])('does not add employee self-rules sampling to %s', async mode => {
    await mount(mode)
    // One company-zone read on mount, without asOf; the clock never samples here.
    const reads = () => requests.filter(url => url.pathname === '/api/attendance/rules/me').map(url => url.search)
    expect(reads()).toEqual([''])
    await tick(60_000)
    expect(reads()).toEqual([''])
  })

  // #7113 follow-up: the timezone-policy panel is mounted in admin mode and the overview calendar
  // in overview mode, each in its own view. A save must not fetch for a calendar that is not there.
  it('a timezone-policy save in the admin view makes no overview-calendar read', async () => {
    let enabled = false
    const base = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = String(init?.method || 'GET').toUpperCase()
      if (url === '/api/attendance/timezone-policy/preview' && method === 'POST') {
        return response({ ok: true, data: {
          currentVersion: 0, proposedEnabled: true, evaluatedUsers: 1, affectedUsers: 1, conflictingUsers: 0,
          conflictCounts: { startedContext: 0, tripContext: 0, invalidTargetContext: 0 },
        } })
      }
      if (url === '/api/attendance/timezone-policy' && method === 'PUT') {
        enabled = true
        return response({ ok: true, data: { enabled: true, version: 1 } })
      }
      if (url === '/api/attendance/timezone-policy') {
        return response({ ok: true, data: { enabled, version: enabled ? 1 : 0,
          systemDefault: { orgId: '', referenceId: 'rule-default', timezone: 'UTC', version: 1 } } })
      }
      return base(input, init)
    })
    await mount('admin')
    const calendarReads = () => requests.filter(url => url.pathname === '/api/attendance/effective-calendar')
    // The overview's own read does run in the admin view, for the signed-in user, so a forced
    // re-read here would be a real request; the calendar it feeds is not rendered.
    const before = calendarReads().length
    expect(before).toBeGreaterThan(0)
    expect(calendarReads().every(url => url.searchParams.get('userId') === 'clock-user')).toBe(true)
    expect(container.querySelector('.attendance__calendar-grid')).toBeNull()

    const panel = container.querySelector<HTMLElement>('[data-attendance-timezone-policy]')!
    expect(panel).toBeTruthy()
    panel.querySelector<HTMLButtonElement>('button')!.click()
    await flush()
    expect(panel.querySelector('[data-timezone-enabled]')?.textContent?.trim()).toBe('Disabled')
    const proposed = panel.querySelector<HTMLInputElement>('[data-timezone-proposed]')!
    proposed.checked = true
    proposed.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    panel.querySelector<HTMLButtonElement>('[data-timezone-preview]')!.click()
    await flush()
    panel.querySelector<HTMLButtonElement>('[data-timezone-save]')!.click()
    await flush()
    expect(panel.querySelector('[data-timezone-enabled]')?.textContent?.trim()).toBe('Enabled')

    expect(calendarReads()).toHaveLength(before)
  })

  it('the overview view renders the calendar and has no timezone-policy panel to save from', async () => {
    await mount()
    expect(container.querySelector('.attendance__calendar-grid')).toBeTruthy()
    expect(container.querySelector('[data-attendance-timezone-policy]')).toBeNull()
  })

  // #7113 renamed the request's 目标班次时区 to 考勤时区; the awaiting text follows.
  it.each([
    ['en', 'Request timezone context: Awaiting attendance timezone confirmation', 'Awaiting target confirmation'],
    ['zh-CN', '申请时区上下文: 等待确认考勤时区', '等待确认目标班次'],
  ] as const)('says the attendance timezone awaits confirmation while the request has none (%s)', async (locale, text, old) => {
    useLocale().setLocale(locale)
    await mount()
    const hints = [...container.querySelectorAll('[data-attendance-request-tools] .attendance__field-hint')]
      .map(hint => hint.textContent?.trim())
    expect(hints).toContain(text)
    expect(container.textContent).not.toContain(old)
  })
})
