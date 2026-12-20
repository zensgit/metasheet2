import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, ref, type App } from 'vue'
import AttendanceAnnualPolicyHelp from '../src/views/attendance/AttendanceAnnualPolicyHelp.vue'
import AttendanceLocaleDateInput from '../src/views/attendance/AttendanceLocaleDateInput.vue'
import AttendanceView from '../src/views/AttendanceView.vue'
import AttendanceWeekdayChipField from '../src/views/attendance/AttendanceWeekdayChipField.vue'
import { formatAnnualBalanceSubject } from '../src/views/attendance/annualBalanceSubject'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import { useLocale } from '../src/composables/useLocale'
import { apiFetch } from '../src/utils/api'
import { formatAttendanceDateKey } from '../src/views/attendance/attendanceDateTimePresentation'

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

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getCurrentUserId: async () => 'user-1',
    buildAuthHeaders: () => ({ 'x-tenant-id': 'default' }),
  }),
}))

vi.mock('../src/utils/api', () => ({
  apiFetch: vi.fn(),
}))

const tr = (en: string, zh: string) => zh

async function flush(): Promise<void> {
  await Promise.resolve()
  await nextTick()
}

describe('annual balance subject', () => {
  it('puts the picker display name beside the short id', () => {
    expect(formatAnnualBalanceSubject('test-operator-stockprep', '备料一线测试账号')).toBe('备料一线测试账号（test-operator-stockprep）')
    expect(formatAnnualBalanceSubject('userA', '')).toBe('userA')
    expect(formatAnnualBalanceSubject('userA', 'userA')).toBe('userA')
  })
})

describe('annual policy help', () => {
  it('explains enable, tenure, timezone, carry-over, scheduler flags, and the ladder', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp(AttendanceAnnualPolicyHelp, { tr })
    app.mount(container)
    await flush()
    const help = container.querySelector('[data-attendance-help="annual-policy"]')
    expect(help?.textContent).toContain('考勤帮助')
    expect(help?.textContent).toContain('累计工龄')
    expect(help?.textContent).toContain('Asia/Shanghai')
    expect(help?.textContent).toContain('ATTENDANCE_ANNUAL_LEAVE_ACCRUAL_SCHEDULED_ENABLED')
    expect(help?.textContent).toContain('ATTENDANCE_SCHEDULER_ENABLED')
    expect(help?.querySelectorAll('.annual-policy-help__ladder li')).toHaveLength(3)
    expect(help?.textContent).toContain('2027-01-01')
    expect(help?.textContent).toContain('2028-01-01')
    app.unmount()
    container.remove()
  })
})

describe('weekday chips', () => {
  it('shows 周一 through 周日 and keeps the 0-6 csv', async () => {
    useLocale().setLocale('zh-CN')
    const container = document.createElement('div')
    document.body.appendChild(container)
    let value = '1,2,3,4,5'
    const app = createApp(AttendanceWeekdayChipField, {
      id: 'attendance-shift-working-days',
      modelValue: value,
      'onUpdate:modelValue': (next: string) => {
        value = next
      },
    })
    app.mount(container)
    await flush()
    expect(container.textContent).toContain('周一')
    expect(container.textContent).toContain('周日')
    expect(container.querySelector<HTMLInputElement>('#attendance-shift-working-days')?.value).toBe('1,2,3,4,5')
    container.querySelector<HTMLButtonElement>('[data-attendance-weekday="0"]')!.click()
    await flush()
    expect(value).toBe('0,1,2,3,4,5')
    useLocale().setLocale('en')
    app.unmount()
    container.remove()
  })
})

describe('locale date input', () => {
  it('keeps yyyy-mm-dd and shows Chinese calendar words', async () => {
    useLocale().setLocale('zh-CN')
    const container = document.createElement('div')
    document.body.appendChild(container)
    let value = '2026-10-12'
    const app = createApp(AttendanceLocaleDateInput, {
      id: 'attendance-from-date',
      modelValue: value,
      'onUpdate:modelValue': (next: string) => {
        value = next
      },
    })
    app.mount(container)
    await flush()
    const input = container.querySelector<HTMLInputElement>('#attendance-from-date')
    expect(input?.value).toBe('2026-10-12')
    expect(input?.placeholder).toBe('年-月-日')
    expect(input?.type).toBe('text')
    container.querySelector<HTMLButtonElement>('.attendance-locale-date__button')!.click()
    await flush()
    const popup = container.querySelector('[data-attendance-locale-date-popup]')
    expect(popup?.textContent).toContain('2026年10月')
    expect(popup?.textContent).toContain('清除')
    expect(popup?.textContent).toContain('今天')
    expect(popup?.textContent).toContain('一')
    container.querySelector<HTMLButtonElement>('[data-attendance-locale-date-clear]')!.click()
    await flush()
    expect(value).toBe('')
    useLocale().setLocale('en')
    app.unmount()
    container.remove()
  })

  it('stays a text field when a caller passes type=date', async () => {
    useLocale().setLocale('zh-CN')
    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp(AttendanceLocaleDateInput, {
      id: 'payroll-anchor',
      modelValue: '',
      type: 'date',
    })
    app.mount(container)
    await flush()
    const input = container.querySelector<HTMLInputElement>('#payroll-anchor')
    expect(input?.type).toBe('text')
    expect(input?.placeholder).toBe('年-月-日')
    expect(input?.placeholder).not.toContain('dd/mm')
    useLocale().setLocale('en')
    app.unmount()
    container.remove()
  })
})


describe('locale date input native constraints', () => {
  async function mountDate(attrs: Record<string, unknown> = {}) {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const changes: string[] = []
    const inputs: Event[] = []
    const state = reactive<Record<string, unknown> & { modelValue: string }>({ modelValue: '2026-10-12', ...attrs })
    const app = createApp({
      render: () => h(AttendanceLocaleDateInput, {
        ...state,
        'onUpdate:modelValue': (value: string) => { changes.push(value); state.modelValue = value },
        onInput: (event: Event) => inputs.push(event),
      }),
    })
    app.mount(container)
    await flush()
    return { container, state, changes, inputs, dispose: () => { app.unmount(); container.remove() } }
  }


  it('closes the calendar when focus leaves but keeps internal calendar navigation usable', async () => {
    const mounted = await mountDate()
    const nextField = document.createElement('input')
    document.body.appendChild(nextField)
    try {
      const input = mounted.container.querySelector('input')!
      input.focus()
      await flush()
      expect(mounted.container.querySelector('[data-attendance-locale-date-popup]')).not.toBeNull()
      mounted.container.querySelector<HTMLButtonElement>('[aria-label="Next month"]')!.focus()
      await flush()
      expect(mounted.container.querySelector('[data-attendance-locale-date-popup]')).not.toBeNull()
      nextField.focus()
      await flush()
      expect(mounted.container.querySelector('[data-attendance-locale-date-popup]')).toBeNull()
      expect(mounted.changes).toEqual([])
      expect(mounted.inputs).toEqual([])
    } finally { nextField.remove(); mounted.dispose() }
  })

  it.each(['disabled', 'readonly'])('blocks text, focus and calendar actions when %s', async (constraint) => {
    const mounted = await mountDate({ [constraint]: true })
    try {
      const input = mounted.container.querySelector('input')!
      const calendar = mounted.container.querySelector<HTMLButtonElement>('.attendance-locale-date__button')!
      expect(constraint === 'disabled' ? input.disabled : input.readOnly).toBe(true)
      expect(calendar.disabled).toBe(true)
      calendar.click()
      input.dispatchEvent(new Event('focus'))
      input.value = '2026-10-13'
      input.dispatchEvent(new Event('input'))
      await flush()
      expect(mounted.container.querySelector('[data-attendance-locale-date-popup]')).toBeNull()
      expect(mounted.changes).toEqual([])
      expect(mounted.inputs).toEqual([])
    } finally { mounted.dispose() }
  })

  it.each(['disabled', 'readonly'])('closes an open calendar and blocks a queued selection when %s changes', async (constraint) => {
    const mounted = await mountDate({ [constraint]: false })
    try {
      mounted.container.querySelector<HTMLButtonElement>('.attendance-locale-date__button')!.click()
      await flush()
      const date = mounted.container.querySelector<HTMLButtonElement>('[data-date="2026-10-13"]')!
      expect(date).toBeTruthy()
      mounted.state[constraint] = true
      await flush()
      const input = mounted.container.querySelector('input')!
      expect(constraint === 'disabled' ? input.disabled : input.readOnly).toBe(true)
      expect(mounted.container.querySelector('[data-attendance-locale-date-popup]')).toBeNull()
      date.click()
      await flush()
      expect(mounted.container.querySelector('[data-attendance-locale-date-popup]')).toBeNull()
      expect(mounted.changes).toEqual([])
      expect(mounted.inputs).toEqual([])
    } finally { mounted.dispose() }
  })

  it('keeps enabled text and calendar changes emitting the ISO date and input event', async () => {
    const mounted = await mountDate({ disabled: false, readonly: false })
    try {
      const input = mounted.container.querySelector('input')!
      input.value = '2026-10-14'
      input.dispatchEvent(new Event('input'))
      await flush()
      input.dispatchEvent(new Event('focus'))
      await flush()
      mounted.container.querySelector<HTMLButtonElement>('[data-date="2026-10-13"]')!.click()
      await flush()
      expect(mounted.changes).toEqual(['2026-10-14', '2026-10-13'])
      expect(mounted.inputs).toHaveLength(2)
      expect(mounted.inputs.every(event => event.type === 'input')).toBe(true)
    } finally { mounted.dispose() }
  })

  it('disables calendar dates outside min/max and preserves text range validity including both boundaries', async () => {
    const mounted = await mountDate({ min: '2026-10-12', max: '2026-10-14' })
    try {
      const input = mounted.container.querySelector('input')!
      mounted.container.querySelector<HTMLButtonElement>('.attendance-locale-date__button')!.click()
      await flush()
      for (const date of ['2026-10-11', '2026-10-15']) {
        const button = mounted.container.querySelector<HTMLButtonElement>(`[data-date="${date}"]`)!
        expect(button.disabled).toBe(true)
        button.click()
      }
      expect(mounted.changes).toEqual([])
      mounted.container.querySelector<HTMLButtonElement>('[data-date="2026-10-14"]')!.click()
      await flush()
      expect(mounted.changes).toEqual(['2026-10-14'])
      const native = document.createElement('input')
      native.type = 'date'
      native.min = '2026-10-12'
      native.max = '2026-10-14'
      for (const [value, valid] of [['2026-10-11', false], ['2026-10-15', false], ['2026-10-12', true], ['2026-10-14', true], ['', true]] as const) {
        input.value = value
        input.dispatchEvent(new Event('input'))
        await flush()
        native.value = value
        expect(native.checkValidity(), value).toBe(valid)
        expect(input.checkValidity(), value).toBe(native.checkValidity())
      }
      mounted.state.min = '2026-10-15'
      mounted.state.modelValue = '2026-10-14'
      await flush()
      expect(input.checkValidity()).toBe(false)
    } finally { mounted.dispose() }
  })

  it('publishes typed text the calendar cannot accept instead of keeping the previous day', async () => {
    const mounted = await mountDate()
    try {
      const input = mounted.container.querySelector('input')!
      input.value = '2027-02-29'
      input.dispatchEvent(new Event('input'))
      await flush()
      expect(mounted.changes).toEqual(['2027-02-29'])
      expect(mounted.state.modelValue).toBe('2027-02-29')
      expect(input.value).toBe('2027-02-29')
      expect(mounted.inputs).toHaveLength(1)
    } finally { mounted.dispose() }
  })
})

function jsonResponse(status: number, payload: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
    blob: async () => new Blob([JSON.stringify(payload)], { type: 'application/json' }),
  } as unknown as Response
}

function timezoneReads(day: string): number {
  return vi.mocked(apiFetch).mock.calls.filter(([url]) => (
    String(url).includes('/api/attendance/timezone-context/me?') && String(url).includes(`workDate=${day}`)
  )).length
}

function requestPosts(): Array<Record<string, unknown>> {
  return vi.mocked(apiFetch).mock.calls.filter(([url, init]) => {
    const method = String((init as RequestInit | undefined)?.method ?? 'GET').toUpperCase()
    return method === 'POST' && String(url).includes('/api/attendance/requests')
  }).map(([, init]) => JSON.parse(String((init as RequestInit).body ?? '{}')) as Record<string, unknown>)
}

function installWorkDateMock(): void {
  vi.mocked(apiFetch).mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : (input as Request).url
    if (url.includes('/api/attendance/timezone-context/me?')) {
      const workDate = new URL(url, 'http://fixture.invalid').searchParams.get('workDate') ?? ''
      return jsonResponse(200, { ok: true, data: {
        orgId: 'default', userId: 'user-1', workDate, timezone: 'Asia/Shanghai',
        contextFingerprint: 'a'.repeat(64), frozen: false, referenceId: null, provenance: null,
        window: { startAt: `${workDate}T01:00:00.000Z`, endAt: `${workDate}T10:00:00.000Z` },
        rule: { workStartTime: '09:00', workEndTime: '18:00', timezone: 'Asia/Shanghai' },
        isWorkingDay: true,
      } })
    }
    if (url.includes('/api/attendance/rules/me')) {
      const now = new Date()
      return jsonResponse(200, { ok: true, data: {
        userId: 'user-1', orgId: 'default', resolvedAt: now.toISOString(),
        attendanceTimeContext: {
          resolvedForInstant: now.toISOString(), effectiveTimezone: 'Asia/Shanghai',
          timezoneSource: 'system_default', mode: 'default_only', policyVersion: 0,
          referenceId: 'default-rule', version: 1,
          currentLocalDate: formatAttendanceDateKey(now, 'Asia/Shanghai'), nextEffectiveBoundary: null,
        },
        resolvedForDate: new URL(url, 'http://fixture.invalid').searchParams.get('asOf') ?? '2026-12-20',
        assignment: { attendanceGroups: [], scheduleGroups: [] },
        runtimeRule: { name: 'Standard', timezone: 'Asia/Shanghai', workStartTime: '09:00', workEndTime: '18:00' },
        punchPolicy: { unscheduledMode: 'allow', outdoorApprovalRequired: false, merge: {} },
        warnings: [],
      } })
    }
    if (url.includes('/api/attendance/leave-types')) {
      return jsonResponse(200, { ok: true, data: { items: [
        { id: 'leave-annual', name: 'Annual Leave', defaultMinutesPerDay: 480, isActive: true },
      ] } })
    }
    return jsonResponse(200, { ok: true, data: { items: [], total: 0, summary: null } })
  })
}

function workDateInput(root: ParentNode): HTMLInputElement {
  const input = root.querySelector<HTMLInputElement>('#attendance-request-work-date')
  if (!input) throw new Error('missing work date')
  return input
}

function setField(input: HTMLInputElement | HTMLSelectElement, value: string): void {
  input.value = value
  input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
}

describe('request work date MsDatePicker', () => {
  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    useLocale().setLocale('en')
    window.history.replaceState({}, '', '/attendance')
    installWorkDateMock()
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    app?.unmount()
    container?.remove()
    localStorage.clear()
    useLocale().setLocale('en')
    app = null
    container = null
  })

  async function flushUi(cycles = 8): Promise<void> {
    for (let index = 0; index < cycles; index += 1) {
      await Promise.resolve()
      await nextTick()
    }
  }

  it('keeps an illegal work-date draft visible, blocks the old value and quick fill, and drops it on escape, correction, type, and account changes', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(16)

    const initial = workDateInput(container!)
    expect(initial.id).toBe('attendance-request-work-date')
    expect(initial.name).toBe('requestWorkDate')
    expect(initial.type).toBe('text')
    expect(initial.closest('[data-ms-date]')).toBeTruthy()
    expect(container!.querySelectorAll('#attendance-request-work-date')).toHaveLength(1)

    const requestType = container!.querySelector<HTMLSelectElement>('#attendance-request-type')!
    setField(requestType, 'leave')
    await flushUi(16)
    expect(container!.querySelector('[data-leave-quickfill-group]')).toBeTruthy()

    const beforeCompact = timezoneReads('2026-12-25')
    let input = workDateInput(container!)
    setField(input, '20261225')
    await flushUi(8)
    input = workDateInput(container!)
    expect(input.value).toBe('2026-12-25')
    expect(timezoneReads('2026-12-25') - beforeCompact).toBe(1)

    input.closest('[data-ms-date]')!.querySelector<HTMLButtonElement>('[data-ms-date-button]')!.click()
    await flushUi()
    container!.querySelector<HTMLButtonElement>('[aria-label="Next month"]')!.click()
    await flushUi()
    expect(workDateInput(container!).value).toBe('2026-12-25')
    input.closest('[data-ms-date]')!.querySelector<HTMLButtonElement>('[data-ms-date-button]')!.click()
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-leave-quickfill-kind="full_day"]')!.click()
    await flushUi()
    const requestedIn = container!.querySelector<HTMLInputElement>('#attendance-request-in')!
    expect(requestedIn.value).toBe('2026-12-25T09:00')

    input = workDateInput(container!)
    setField(input, '2027-02-29')
    input.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: document.body }))
    await flushUi()
    input = workDateInput(container!)
    expect(input.value).toBe('2027-02-29')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(input.checkValidity()).toBe(false)
    expect(container!.querySelector('[data-ms-date-error]')?.textContent).toContain('Date is not valid.')
    expect(container!.querySelector('[data-leave-quickfill-group]')).toBeNull()
    expect(requestedIn.value).toBe('2026-12-25T09:00')
    expect(timezoneReads('2027-02-29')).toBe(0)

    const submit = container!.querySelector('.attendance__request-form')!
      .querySelectorAll('button')
    const submitButton = Array.from(submit).find(button => button.textContent?.includes('Submit request'))!
    expect(submitButton.disabled).toBe(false)
    const postsBefore = requestPosts().length
    submitButton.click()
    await flushUi()
    expect(requestPosts()).toHaveLength(postsBefore)
    expect(workDateInput(container!).value).toBe('2027-02-29')
    expect(container!.textContent).toContain('Work date is not valid')

    input = workDateInput(container!)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushUi()
    input = workDateInput(container!)
    expect(input.value).toBe('2026-12-25')
    expect(input.getAttribute('aria-invalid')).not.toBe('true')
    expect(container!.querySelector('[data-ms-date-error]')).toBeNull()
    expect(container!.querySelector('[data-leave-quickfill-group]')).toBeTruthy()

    const beforeCorrection = timezoneReads('2027-01-01')
    setField(input, '20270101')
    await flushUi(8)
    input = workDateInput(container!)
    expect(input.value).toBe('2027-01-01')
    expect(timezoneReads('2027-01-01') - beforeCorrection).toBe(1)

    setField(input, '2027-02-29')
    await flushUi()
    setField(requestType, 'overtime')
    await flushUi()
    input = workDateInput(container!)
    expect(input.value).toBe('2027-01-01')
    expect(input.getAttribute('aria-invalid')).not.toBe('true')
    expect(container!.querySelector('[data-ms-date-error]')).toBeNull()
    expect(container!.querySelector('[data-leave-quickfill-group]')).toBeNull()

    setField(input, '2027-02-29')
    await flushUi()
    expect(workDateInput(container!).value).toBe('2027-02-29')
    localStorage.setItem('auth_token', `x.${btoa(JSON.stringify({ sub: 'other-user' }))}.y`)
    notifyAuthPrincipalChange()
    await flushUi()
    input = workDateInput(container!)
    expect(container!.querySelector('[data-attendance-session-stale]')).toBeTruthy()
    expect(input.value).toBe('2027-01-01')
    expect(input.getAttribute('aria-invalid')).not.toBe('true')
    expect(requestPosts()).toHaveLength(postsBefore)
    expect(timezoneReads('2027-02-29')).toBe(0)
  })
})
