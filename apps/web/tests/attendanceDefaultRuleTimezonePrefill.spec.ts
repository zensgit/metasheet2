import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App } from 'vue'
import { routerKey } from 'vue-router'
import AttendanceView from '../src/views/AttendanceView.vue'
import { apiFetch } from '../src/utils/api'
import { useLocale } from '../src/composables/useLocale'
import { formatTimezoneOptionLabel } from '../src/views/attendance/attendanceTimezones'
import {
  isAttendanceDefaultRulePlaceholderTimezone,
  resolveAttendanceDefaultRuleTimezonePrefill,
} from '../src/views/attendance/attendanceDefaultRuleSource'

vi.mock('../src/composables/usePlugins', () => ({
  usePlugins: () => ({
    plugins: ref([{ name: 'plugin-attendance', status: 'active' }]),
    views: ref([]),
    navItems: ref([]),
    loading: ref(false),
    error: ref(null),
    fetchPlugins: vi.fn().mockResolvedValue(undefined),
  }),
}))

vi.mock('../src/utils/api', () => ({
  apiFetch: vi.fn(),
}))

function jsonResponse(status: number, payload: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
    blob: async () => new Blob([JSON.stringify(payload)], { type: 'application/json' }),
  } as unknown as Response
}

function createAttendanceApp(...args: Parameters<typeof createApp>): ReturnType<typeof createApp> {
  const instance = createApp(...args)
  instance.provide(routerKey, undefined)
  return instance
}

async function flushUi(cycles = 8): Promise<void> {
  for (let index = 0; index < cycles; index += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

const nativeSetInterval = window.setInterval.bind(window)
const nativeResolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions
let heroClockSilenced = false

function silenceAttendanceHeroClock(): void {
  if (heroClockSilenced) return
  heroClockSilenced = true
  window.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    if (typeof handler === 'function' && timeout === 1000 && String(handler).includes('heroClockNow')) {
      return 0 as unknown as ReturnType<typeof setInterval>
    }
    return nativeSetInterval(handler, timeout as number, ...(args as []))
  }) as typeof window.setInterval
}

function restoreAttendanceHeroClock(): void {
  if (!heroClockSilenced) return
  window.setInterval = nativeSetInterval
  heroClockSilenced = false
}

function loadedRule(timezone: string, saved = false) {
  return {
    ...(saved ? { id: 'rule-org-1' } : {}),
    orgId: 'org-1',
    name: 'Default',
    timezone,
    workStartTime: '09:00',
    workEndTime: '18:00',
    lateGraceMinutes: 10,
    earlyGraceMinutes: 10,
    roundingMinutes: 5,
    workingDays: [1, 2, 3, 4, 5],
  }
}

describe('default rule timezone prefill', () => {
  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null
  let originalScrollIntoView: PropertyDescriptor | undefined
  let restoreBrowserZone: (() => void) | null = null
  let browserTimezone = 'Asia/Bangkok'
  let ruleGetData = loadedRule('UTC')
  let ruleGetStatus = 200
  let settingsGetData: Record<string, unknown> = {}
  const calls: Array<{ url: string, method: string, body: string | null }> = []

  function saveButton(): HTMLButtonElement {
    const section = container?.querySelector<HTMLElement>('#attendance-admin-default-rule')
    const button = section?.querySelector<HTMLButtonElement>('.attendance__btn--primary')
    if (!button) throw new Error('save button missing')
    return button
  }

  function timezoneField(): HTMLInputElement {
    const field = container?.querySelector<HTMLInputElement>('#attendance-rule-timezone')
    if (!field) throw new Error('timezone field missing')
    return field
  }

  function statusLine(): HTMLElement {
    const line = container?.querySelector<HTMLElement>('[data-attendance-default-rule-source]')
    if (!line) throw new Error('timezone status line missing')
    return line
  }

  function putCalls() {
    return calls.filter((call) => call.method === 'PUT' && call.url.includes('/api/attendance/rules/default'))
  }

  function saveRequests() {
    return calls.filter((call) => call.url.includes('/api/attendance/timezone-policy/default-rule-preview')
      || (call.method === 'PUT' && call.url.includes('/api/attendance/rules/default')))
  }

  async function optionValues(field = timezoneField()): Promise<string[]> {
    field.dispatchEvent(new Event('focus', { bubbles: true }))
    await nextTick()
    const root = field.closest<HTMLElement>('[data-attendance-timezone-field]')!
    return Array.from(root.querySelectorAll<HTMLElement>('[data-attendance-timezone-option]'))
      .map((option) => option.dataset.value || '')
  }

  beforeEach(() => {
    vi.clearAllMocks()
    calls.length = 0
    browserTimezone = 'Asia/Bangkok'
    ruleGetData = loadedRule('UTC')
    ruleGetStatus = 200
    settingsGetData = {}
    const resolvedOptionsSpy = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function (this: Intl.DateTimeFormat) {
      return { ...nativeResolvedOptions.call(this), timeZone: browserTimezone }
    })
    restoreBrowserZone = () => resolvedOptionsSpy.mockRestore()
    silenceAttendanceHeroClock()
    useLocale().setLocale('zh-CN')
    window.localStorage.clear()
    window.localStorage.setItem('metasheet_locale', 'zh-CN')
    window.localStorage.setItem('tenantId', 'org-1')
    window.history.replaceState({}, '', '/attendance')
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = String(init?.method || 'GET').toUpperCase()
      const body = typeof init?.body === 'string' ? init.body : null
      calls.push({ url, method, body })
      if (url.includes('/api/attendance/timezone-policy/default-rule-preview')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            evaluatedUsers: 0,
            conflictingUsers: 0,
            conflictCounts: { startedContext: 0, tripContext: 0, invalidTargetContext: 0 },
          },
        })
      }
      if (url.startsWith('/api/attendance/settings') && method === 'GET') {
        return jsonResponse(200, { ok: true, data: settingsGetData })
      }
      if (url.includes('/api/attendance/rules/default') && method === 'GET') {
        if (ruleGetStatus !== 200) {
          return jsonResponse(ruleGetStatus, { ok: false, error: { message: 'rule GET failed' } })
        }
        return jsonResponse(200, { ok: true, data: ruleGetData })
      }
      if (url.includes('/api/attendance/rules/default') && method === 'PUT') {
        const sent = body ? JSON.parse(body) as Record<string, unknown> : {}
        return jsonResponse(200, { ok: true, data: { ...sent, id: 'rule-org-1', orgId: 'org-1' } })
      }
      return jsonResponse(200, { ok: true, data: { items: [], summary: null } })
    })
    container = document.createElement('div')
    document.body.appendChild(container)
    originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    })
  })

  afterEach(() => {
    app?.unmount()
    container?.remove()
    app = null
    container = null
    restoreBrowserZone?.()
    restoreBrowserZone = null
    restoreAttendanceHeroClock()
    useLocale().setLocale('en')
    if (originalScrollIntoView) {
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView)
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    }
  })

  async function mountAdmin(): Promise<void> {
    app = createAttendanceApp(AttendanceView, {
      mode: 'admin',
      initialSectionId: 'attendance-admin-default-rule',
    })
    app.mount(container!)
    await flushUi()
    await vi.waitFor(() => {
      expect(saveButton().disabled).toBe(false)
    }, { timeout: 10000 })
  }

  describe('additional display timezones block', () => {
    const block = () => container!.querySelector<HTMLElement>('#attendance-admin-default-rule [data-attendance-display-timezones]')
    const companyLine = () => container!.querySelector('[data-display-timezones-company]')?.textContent?.trim()
    const reads = () => calls.filter((call) => call.url.includes('/api/attendance/display-timezones'))

    it.each([
      ['America/New_York', /^公司时区：-0[45]:00 · 纽约（在上方「时区」修改）$/],
      ['Asia/Shanghai', /^公司时区：\+08:00 · 北京（在上方「时区」修改）$/],
    ])('company %s: reads once, below Save rule, and names the saved company timezone', async (zone, line) => {
      ruleGetData = loadedRule(zone, true)
      await mountAdmin()
      expect(saveButton().textContent?.trim()).toBe('保存规则')
      expect(saveButton().compareDocumentPosition(block()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(companyLine()).toMatch(line)
      expect(reads()).toEqual([{ url: '/api/attendance/display-timezones', method: 'GET', body: null }])

      // A zone picked in the form is not the company timezone before it is saved.
      const state = app!._instance!.setupState as unknown as { ruleForm: { timezone: string } }
      state.ruleForm.timezone = 'Europe/London'
      await nextTick()
      expect(companyLine()).toMatch(line)
    }, 30000)

    it('names no company timezone for the built-in rule', async () => {
      await mountAdmin()
      expect(companyLine()).toBe('公司时区：未读取到本组织保存的默认规则')
    }, 30000)

    it.each([
      ['another console section', { mode: 'admin' as const, initialSectionId: 'attendance-admin-settings' }],
      ['the console home', { mode: 'admin' as const }],
      ['the overview', { mode: 'overview' as const }],
    ])('sends no request from %s', async (_name, props) => {
      ruleGetData = loadedRule('America/New_York', true)
      app = createAttendanceApp(AttendanceView, props)
      app.mount(container!)
      await flushUi(40)
      expect(calls.length).toBeGreaterThan(0)
      expect(reads()).toEqual([])
    }, 30000)
  })

  it('prefills and saves the browser place zone for the built-in UTC rule', async () => {
    await mountAdmin()
    const expectedLabel = formatTimezoneOptionLabel('Asia/Bangkok', new Date(), 'zh')
    expect(timezoneField().dataset.attendanceTimezoneValue).toBe('Asia/Bangkok')
    expect(timezoneField().value).toBe(expectedLabel)
    expect(statusLine().textContent?.trim()).toBe(
      `本组织还没有保存默认规则。时区已按你电脑所在地预填为 ${expectedLabel}，请确认后保存。`,
    )
    expect(await optionValues()).not.toContain('UTC')

    saveButton().click()
    await vi.waitFor(() => expect(putCalls()).toHaveLength(1))
    expect(JSON.parse(putCalls()[0]!.body || '{}')).toMatchObject({ timezone: 'Asia/Bangkok' })
  }, 30000)

  it('leaves the field empty and refuses every save request when the browser zone is UTC', async () => {
    browserTimezone = 'UTC'
    await mountAdmin()
    expect(timezoneField().dataset.attendanceTimezoneValue).toBe('')
    expect(timezoneField().value).toBe('')
    expect(statusLine().textContent?.trim()).toBe('本组织还没有保存默认规则。请选择组织所在地的时区后保存。')
    expect(await optionValues()).not.toContain('UTC')

    const requestCount = saveRequests().length
    saveButton().click()
    await flushUi()
    expect(saveRequests()).toHaveLength(requestCount)
    expect(container!.textContent).toContain('请先选择组织所在地的时区。')
  }, 30000)

  it('refuses a UTC value reintroduced into an unsaved form', async () => {
    await mountAdmin()
    const state = app!._instance!.setupState as unknown as { ruleForm: { timezone: string } }
    state.ruleForm.timezone = 'UTC'
    await nextTick()
    const requestCount = saveRequests().length

    saveButton().click()
    await flushUi()
    expect(saveRequests()).toHaveLength(requestCount)
    expect(container!.textContent).toContain('请先选择组织所在地的时区。')
  }, 30000)

  it('leaves an unconfirmed own UTC rule empty and refuses a grace-only save', async () => {
    window.localStorage.removeItem('tenantId')
    ruleGetData = loadedRule('UTC', true)
    await mountAdmin()
    expect(timezoneField().dataset.attendanceTimezoneValue).toBe('')
    expect(statusLine().dataset.source).toBe('unconfirmed')
    expect(statusLine().textContent?.trim()).toBe('本组织的默认规则时区无法确认。请选择组织所在地的时区后保存。')

    const grace = container!.querySelector<HTMLInputElement>('#attendance-rule-late-grace')!
    grace.value = '11'
    grace.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    const requestCount = saveRequests().length
    saveButton().click()
    await flushUi()
    expect(saveRequests()).toHaveLength(requestCount)
    expect(timezoneField().dataset.attendanceTimezoneValue).toBe('')
    expect(container!.textContent).toContain('请先选择组织所在地的时区。')
  }, 30000)

  it('refuses Save after the initial GET fails in a UTC browser', async () => {
    browserTimezone = 'UTC'
    ruleGetStatus = 500
    await mountAdmin()
    expect(timezoneField().dataset.attendanceTimezoneValue).toBe('UTC')
    expect(statusLine().dataset.source).toBe('load-failed')

    const requestCount = saveRequests().length
    saveButton().click()
    await flushUi()
    expect(saveRequests()).toHaveLength(requestCount)
    expect(container!.textContent).toContain('请先选择组织所在地的时区。')
  }, 30000)

  it.each(['UTC', 'Etc/UTC'])('keeps stored %s in the holiday-sync picker options and field', async (timezone) => {
    settingsGetData = { holidaySync: { auto: { timezone } } }
    await mountAdmin()
    const field = container!.querySelector<HTMLInputElement>('#attendance-holiday-sync-auto-tz')!
    await vi.waitFor(() => expect(field.dataset.attendanceTimezoneValue).toBe(timezone))
    expect(field.value).toBe(formatTimezoneOptionLabel(timezone, new Date(), 'zh'))
    expect(field.value).not.toMatch(/UTC|GMT/)
    expect(await optionValues(field)).toContain(timezone)
  }, 30000)

  it.each(['UTC', 'Not/AZone'])('keeps the new-shift default at UTC with browser zone %s while default-rule prefill stays empty', async (zone) => {
    browserTimezone = zone
    await mountAdmin()
    const shiftField = container!.querySelector<HTMLInputElement>('#attendance-shift-timezone')!
    expect(shiftField.dataset.attendanceTimezoneValue).toBe('UTC')
    expect(timezoneField().dataset.attendanceTimezoneValue).toBe('')
    expect(statusLine().textContent?.trim()).toBe('本组织还没有保存默认规则。请选择组织所在地的时区后保存。')
    expect(await optionValues()).not.toContain('Not/AZone')
  }, 30000)

  it('keeps a stored UTC rule visible and saves it unchanged', async () => {
    ruleGetData = loadedRule('UTC', true)
    await mountAdmin()
    const expectedLabel = formatTimezoneOptionLabel('UTC', new Date(), 'zh')
    expect(timezoneField().dataset.attendanceTimezoneValue).toBe('UTC')
    expect(timezoneField().value).toBe(expectedLabel)
    expect(await optionValues()).toContain('UTC')

    saveButton().click()
    await vi.waitFor(() => expect(putCalls()).toHaveLength(1))
    expect(JSON.parse(putCalls()[0]!.body || '{}')).toMatchObject({ timezone: 'UTC' })
  }, 30000)

  describe('company timezone in the makeup-punch and report-digest forms', () => {
    const forms = ['[data-makeup-punch="company-timezone"]', '[data-report-digest="company-timezone"]']
    const texts = () => forms.map((selector) => {
      const field = container!.querySelector<HTMLElement>(selector)!
      expect(field.querySelector('input, select, button')).toBeNull()
      return Array.from(field.children, child => child.textContent?.trim())
    })
    const both = (text: string[]) => [text, text]

    beforeEach(() => {
      // An older server still returns a zone in both policies. The forms neither show nor send it.
      settingsGetData = {
        makeupPunchPolicy: { enabled: true, timezone: 'Not/AZone' },
        attendanceReportDigestPolicy: { enabled: true, timezone: '' },
      }
    })

    it.each([
      ['zh-CN', 'America/New_York', ['公司时区', '纽约', '按公司时区计算，在「默认规则」中修改。']],
      ['zh-CN', 'Asia/Shanghai', ['公司时区', '+08:00 · 北京', '按公司时区计算，在「默认规则」中修改。']],
      ['en', 'America/New_York', ['Company timezone', 'America/New_York', 'Calculated in the company timezone. Change it under Default rule.']],
      ['en', 'Asia/Shanghai', ['Company timezone', '+08:00 · Asia/Shanghai', 'Calculated in the company timezone. Change it under Default rule.']],
      ['zh-CN', 'UTC', ['公司时区', '公司时区尚未设置，请在「默认规则」选择时区并保存。设置之前按系统的业务时区计算。']],
      ['en', 'UTC', ['Company timezone', "The company timezone is not set yet. Choose a timezone under Default rule and save. Until then the system's business timezone applies."]],
    ] as const)('shows it as text in %s for a rule saved as %s', async (locale, timezone, expected) => {
      window.localStorage.setItem('metasheet_locale', locale)
      useLocale().setLocale(locale)
      ruleGetData = loadedRule(timezone, true)
      await mountAdmin()
      expect(texts()).toEqual(both([...expected]))
    }, 30000)

    it('follows a newly saved default rule without a reload', async () => {
      await mountAdmin()
      expect(texts()[0]).toHaveLength(2)
      saveButton().click()
      await vi.waitFor(() => expect(texts()).toEqual(both(['公司时区', '+07:00 · 曼谷', '按公司时区计算，在「默认规则」中修改。'])))
    }, 30000)

    it('keeps the saved zone while another one is only picked in the default rule', async () => {
      ruleGetData = loadedRule('America/New_York', true)
      await mountAdmin()
      const saved = both(['公司时区', '纽约', '按公司时区计算，在「默认规则」中修改。'])
      expect(texts()).toEqual(saved)
      const state = app!._instance!.setupState as unknown as { ruleForm: { timezone: string } }
      state.ruleForm.timezone = 'Europe/London'
      await flushUi()
      expect(timezoneField().dataset.attendanceTimezoneValue).toBe('Europe/London')
      expect(texts()).toEqual(saved)
      expect(putCalls()).toHaveLength(0)
    }, 30000)

    it('does not say "not set" when the rule could not be read', async () => {
      ruleGetStatus = 500
      await mountAdmin()
      expect(texts()).toEqual(both(['公司时区', '公司时区未能确认，请到「默认规则」查看。']))
    }, 30000)

    it('saves both policies without a zone, whatever zone the server returned', async () => {
      ruleGetData = loadedRule('America/New_York', true)
      await mountAdmin()
      for (const [button, key] of [['[data-makeup-punch="save"]', 'makeupPunchPolicy'], ['[data-report-digest="save"]', 'attendanceReportDigestPolicy']]) {
        const settingsPuts = () => calls.filter(call => call.method === 'PUT' && call.url.startsWith('/api/attendance/settings'))
        const before = settingsPuts().length
        await vi.waitFor(() => expect(container!.querySelector<HTMLButtonElement>(button)!.disabled).toBe(false))
        container!.querySelector<HTMLButtonElement>(button)!.click()
        await vi.waitFor(() => expect(settingsPuts()).toHaveLength(before + 1))
        const body = JSON.parse(settingsPuts()[before]!.body!) as Record<string, Record<string, unknown>>
        expect(Object.keys(body)).toEqual([key])
        expect(body[key]!.enabled).toBe(true)
        expect(body[key]).not.toHaveProperty('timezone')
      }
    }, 30000)
  })
})

describe('default rule timezone prefill helpers', () => {
  it.each(['UTC', 'Etc/UTC', 'Etc/GMT', 'GMT', ''])('recognizes %s as an unset placeholder', (timezone) => {
    expect(isAttendanceDefaultRulePlaceholderTimezone(timezone)).toBe(true)
    expect(resolveAttendanceDefaultRuleTimezonePrefill(
      { source: 'builtin', timezone },
      'Asia/Bangkok',
    )).toBe('Asia/Bangkok')
  })

  it('keeps a borrowed place zone and rejects an invalid browser zone', () => {
    expect(resolveAttendanceDefaultRuleTimezonePrefill(
      { source: 'borrowed', timezone: 'Asia/Tokyo' },
      'Asia/Bangkok',
    )).toBe('Asia/Tokyo')
    expect(resolveAttendanceDefaultRuleTimezonePrefill(
      { source: 'borrowed', timezone: 'UTC' },
      'Not/AZone',
    )).toBe('')
  })
})
