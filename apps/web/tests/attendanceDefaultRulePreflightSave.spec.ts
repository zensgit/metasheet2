import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App } from 'vue'
import { routerKey } from 'vue-router'
import AttendanceView from '../src/views/AttendanceView.vue'
import { apiFetch } from '../src/utils/api'
import { useLocale } from '../src/composables/useLocale'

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

function previewBody(conflictingUsers: number, startedContext = conflictingUsers, tripContext = 0, invalidTargetContext = 0) {
  return {
    ok: true,
    data: {
      evaluatedUsers: 6,
      conflictingUsers,
      conflictCounts: { startedContext, tripContext, invalidTargetContext },
    },
  }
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

describe('default rule save preflight', () => {
  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null
  let originalScrollIntoView: PropertyDescriptor | undefined
  let restoreBrowserZone: (() => void) | null = null
  let previewResult: () => Promise<Response> | Response = () => jsonResponse(200, previewBody(0, 0))
  let putStatus = 200
  let ruleGetData: Record<string, unknown> | null = null
  let firstPutRulePatch: Record<string, unknown> | null = null

  const calls: Array<{ url: string, method: string, body: string | null }> = []

  function previewCalls() {
    return calls.filter((call) => call.url.includes('/api/attendance/timezone-policy/default-rule-preview'))
  }

  function putCalls() {
    return calls.filter((call) => call.method === 'PUT' && call.url.includes('/api/attendance/rules/default'))
  }

  function saveButton(): HTMLButtonElement {
    const section = container?.querySelector<HTMLElement>('#attendance-admin-default-rule')
    const button = section?.querySelector<HTMLButtonElement>('.attendance__btn--primary')
    if (!button) throw new Error('save button missing')
    return button
  }

  beforeEach(() => {
    vi.clearAllMocks()
    const resolvedOptionsSpy = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function (this: Intl.DateTimeFormat) {
      return { ...nativeResolvedOptions.call(this), timeZone: 'Asia/Shanghai' }
    })
    restoreBrowserZone = () => resolvedOptionsSpy.mockRestore()
    calls.length = 0
    previewResult = () => jsonResponse(200, previewBody(0, 0))
    putStatus = 200
    ruleGetData = null
    firstPutRulePatch = null
    silenceAttendanceHeroClock()
    useLocale().setLocale('zh-CN')
    window.localStorage.clear()
    window.localStorage.setItem('metasheet_locale', 'zh-CN')
    window.history.replaceState({}, '', '/attendance')
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = String(init?.method || 'GET').toUpperCase()
      const body = typeof init?.body === 'string' ? init.body : null
      calls.push({ url, method, body })
      if (url.includes('/api/attendance/timezone-policy/default-rule-preview')) return previewResult()
      if (url.includes('/api/attendance/rules/default') && method === 'GET') {
        return jsonResponse(200, { ok: true, data: ruleGetData ?? { items: [], summary: null } })
      }
      if (url.includes('/api/attendance/rules/default') && method === 'PUT') {
        if (putStatus === 403) {
          return jsonResponse(403, { ok: false, error: { code: 'FORBIDDEN', message: 'secret-put' } })
        }
        const sent = body ? JSON.parse(body) as Record<string, unknown> : {}
        const savedCount = calls.filter((call) => call.method === 'PUT' && call.url.includes('/api/attendance/rules/default')).length
        const patch = savedCount === 1 ? firstPutRulePatch : null
        return jsonResponse(200, {
          ok: true,
          data: {
            name: sent.name,
            timezone: sent.timezone,
            workStartTime: sent.workStartTime,
            workEndTime: sent.workEndTime,
            lateGraceMinutes: sent.lateGraceMinutes,
            earlyGraceMinutes: sent.earlyGraceMinutes,
            roundingMinutes: sent.roundingMinutes,
            workingDays: sent.workingDays,
            ...(typeof sent.severeLateThresholdMinutes === 'number' ? { severeLateThresholdMinutes: sent.severeLateThresholdMinutes } : {}),
            ...(typeof sent.absenceLateThresholdMinutes === 'number' ? { absenceLateThresholdMinutes: sent.absenceLateThresholdMinutes } : {}),
            ...(patch ?? {}),
          },
        })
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

  it('shows the blocked notice and does not PUT', async () => {
    previewResult = () => jsonResponse(200, previewBody(3, 2, 1, 0))
    await mountAdmin()
    saveButton().click()
    await flushUi()
    expect(previewCalls()).toHaveLength(1)
    expect(putCalls()).toHaveLength(0)
    const notice = container!.querySelector('[data-default-rule-preflight]')
    expect(notice?.getAttribute('role')).toBe('alert')
    expect(notice?.textContent).toContain('暂不能保存：3 名员工受影响')
    expect(container!.textContent).toContain('保存前检查：暂不能保存，详情见规则下方提示。')
  }, 30000)

  it('sends one PUT with the same body when the preview is clear', async () => {
    previewResult = () => jsonResponse(200, previewBody(0, 0))
    await mountAdmin()
    const zoneReads = () => calls.filter(call => call.url.includes('/api/attendance/rules/me')).length
    const zoneReadsBefore = zoneReads()
    saveButton().click()
    await vi.waitFor(() => {
      expect(putCalls()).toHaveLength(1)
    })
    expect(previewCalls()).toHaveLength(1)
    expect(JSON.parse(putCalls()[0].body || '')).toEqual(JSON.parse(previewCalls()[0].body || ''))
    // The saved rule may name another company zone: the page's own stamps read it again.
    await vi.waitFor(() => expect(zoneReads()).toBe(zoneReadsBefore + 1))
    expect(container!.textContent).toContain('规则已更新。')
  }, 30000)

  it.each([8_100, 7_000])('gives the read after a save its own 8 seconds (first read: %i ms)', async (firstRead) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let release!: (value: Response) => void
      const base = vi.mocked(apiFetch).getMockImplementation()!
      vi.mocked(apiFetch).mockImplementation(async (input, init) => {
        if (String(input).includes('/api/attendance/rules/me')) return new Promise(resolve => { release = resolve })
        if (String(input).includes('/api/attendance/settings')) {
          return jsonResponse(200, { ok: true, data: { holidaySync: { lastRun: { ranAt: '2026-01-14T00:00:00.000Z', success: true } } } })
        }
        return base(input, init)
      })
      await mountAdmin()
      const stamp = () => container!.querySelector('[data-attendance-holiday-sync-last-run]')?.textContent
      await vi.advanceTimersByTimeAsync(firstRead)
      release(jsonResponse(503, { ok: false }))
      await flushUi(10)
      saveButton().click()
      await vi.waitFor(() => expect(container!.textContent).toContain('规则已更新。'))
      await flushUi(10)
      expect(stamp()).toContain('…')
      await vi.advanceTimersByTimeAsync(2_000)
      expect(stamp()).toContain('…')
      await vi.advanceTimersByTimeAsync(6_100)
      expect(stamp()).toContain('+08:00 · 北京')
    } finally {
      vi.useRealTimers()
    }
  }, 30000)

  it.each([404, 503])('still PUTs when the preview answers %s', async (status) => {
    previewResult = () => jsonResponse(status, {
      ok: false,
      error: { code: 'ATTENDANCE_TIMEZONE_PREVIEW_UNAVAILABLE', message: 'secret-preview-text' },
    })
    await mountAdmin()
    saveButton().click()
    await vi.waitFor(() => {
      expect(putCalls()).toHaveLength(1)
    })
    expect(previewCalls()).toHaveLength(1)
    expect(container!.textContent).not.toContain('secret-preview-text')
  }, 30000)

  it('does not PUT when the rule name changes while the preview is pending', async () => {
    let release: (response: Response) => void = () => {}
    previewResult = () => new Promise<Response>((resolve) => {
      release = resolve
    })
    await mountAdmin()
    const input = container!.querySelector<HTMLInputElement>('#attendance-rule-name')
    expect(input).toBeTruthy()
    saveButton().click()
    await nextTick()
    expect(previewCalls()).toHaveLength(1)
    input!.value = '改过的规则'
    input!.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    release(jsonResponse(200, previewBody(0, 0)))
    await flushUi()
    expect(putCalls()).toHaveLength(0)
    expect(container!.textContent).toContain('检查期间规则已被修改，请再次点击保存。')
    expect(container!.textContent).not.toContain('保存前检查：暂不能保存')
    expect(input!.value).toBe('改过的规则')
  }, 30000)

  it('hides the notice when a default-rule field changes', async () => {
    previewResult = () => jsonResponse(200, previewBody(3, 2, 1, 0))
    await mountAdmin()
    saveButton().click()
    await flushUi()
    expect(container!.querySelector('[data-default-rule-preflight]')).toBeTruthy()
    const input = container!.querySelector<HTMLInputElement>('#attendance-rule-name')
    expect(input).toBeTruthy()
    input!.value = '周末规则'
    input!.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(container!.querySelector('[data-default-rule-preflight]')).toBeNull()
  }, 30000)

  it('sends one preview for two quick clicks', async () => {
    let release: (response: Response) => void = () => {}
    previewResult = () => new Promise<Response>((resolve) => {
      release = resolve
    })
    await mountAdmin()
    const button = saveButton()
    button.click()
    button.click()
    await nextTick()
    expect(previewCalls()).toHaveLength(1)
    expect(putCalls()).toHaveLength(0)
    expect(button.textContent).toContain('检查中...')
    release(jsonResponse(200, previewBody(3, 3, 0, 0)))
    await flushUi()
    expect(previewCalls()).toHaveLength(1)
    expect(putCalls()).toHaveLength(0)
  }, 30000)

  it('drops the notice after a successful save when the second preview is unknown', async () => {
    let step = 0
    previewResult = () => {
      step += 1
      if (step === 1) return jsonResponse(200, previewBody(3, 3, 0, 0))
      return jsonResponse(404, { ok: false, error: { code: 'NOT_FOUND' } })
    }
    await mountAdmin()
    saveButton().click()
    await flushUi()
    expect(container!.querySelector('[data-default-rule-preflight]')).toBeTruthy()
    expect(putCalls()).toHaveLength(0)
    saveButton().click()
    await vi.waitFor(() => {
      expect(putCalls()).toHaveLength(1)
    })
    expect(container!.querySelector('[data-default-rule-preflight]')).toBeNull()
  }, 30000)

  it('does not send the preview after the session guard is stale', async () => {
    await mountAdmin()
    const state = app!._instance!.setupState as unknown as {
      attendanceSessionGuard: { invalidate: () => void }
    }
    state.attendanceSessionGuard.invalidate()
    await nextTick()
    saveButton().click()
    await flushUi()
    expect(previewCalls()).toHaveLength(0)
    expect(putCalls()).toHaveLength(0)
    expect(container!.textContent).toContain('保存规则失败')
    expect(container!.textContent).toContain('代码: ATTENDANCE_SESSION_CHANGED_RELOAD_REQUIRED')
  }, 30000)

  it('sends the PUT when the preview is 403, and a PUT 403 still blocks admin', async () => {
    previewResult = () => jsonResponse(403, {
      ok: false,
      error: { code: 'FORBIDDEN', message: 'secret-preview' },
    })
    putStatus = 403
    await mountAdmin()
    saveButton().click()
    await flushUi()
    expect(putCalls()).toHaveLength(1)
    expect(previewCalls()).toHaveLength(1)
    expect(container!.textContent).toContain('需要管理员权限才能管理考勤设置。')
    expect(container!.textContent).not.toContain('secret-preview')
    expect(container!.textContent).not.toContain('secret-put')
  }, 30000)

  it('clears the blocked notice when a recheck cannot finish', async () => {
    let step = 0
    previewResult = () => {
      step += 1
      if (step === 1) return jsonResponse(200, previewBody(3, 3, 0, 0))
      return jsonResponse(503, { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_PREVIEW_UNAVAILABLE' } })
    }
    await mountAdmin()
    saveButton().click()
    await flushUi()
    expect(container!.querySelector('[data-default-rule-preflight]')).toBeTruthy()
    container!.querySelector<HTMLButtonElement>('[data-default-rule-preflight-recheck]')!.click()
    await flushUi()
    expect(previewCalls()).toHaveLength(2)
    expect(putCalls()).toHaveLength(0)
    expect(container!.textContent).toContain('无法完成检查。可以直接点击保存，服务器会再次校验。')
    expect(container!.querySelector('[data-default-rule-preflight]')).toBeNull()
    expect(container!.textContent).not.toContain('保存前检查：暂不能保存')
  }, 30000)

  it('rechecks the current form and does not PUT', async () => {
    let step = 0
    previewResult = () => {
      step += 1
      return jsonResponse(200, previewBody(step === 1 ? 3 : 0, step === 1 ? 3 : 0))
    }
    await mountAdmin()
    saveButton().click()
    await flushUi()
    container!.querySelector<HTMLButtonElement>('[data-default-rule-preflight-recheck]')!.click()
    await vi.waitFor(() => {
      expect(previewCalls()).toHaveLength(2)
    })
    await flushUi()
    expect(putCalls()).toHaveLength(0)
    const first = JSON.parse(previewCalls()[0].body || '') as { name: string }
    const second = JSON.parse(previewCalls()[1].body || '') as { name: string }
    expect(second.name).toBe(first.name)
    expect(container!.querySelector('[data-default-rule-preflight]')).toBeNull()
    // A clear recheck must replace the stale "cannot save" status line.
    expect(container!.textContent).toContain('保存前检查通过，现在可以保存。')
    expect(container!.textContent).not.toContain('保存前检查：暂不能保存')
  }, 30000)

  function loadedRule(extra: Record<string, unknown> = {}) {
    return {
      name: 'Default',
      timezone: 'Asia/Shanghai',
      workStartTime: '09:00',
      workEndTime: '18:00',
      lateGraceMinutes: 10,
      earlyGraceMinutes: 10,
      roundingMinutes: 5,
      workingDays: [1, 2, 3, 4, 5],
      ...extra,
    }
  }

  it('sends the loaded severe-late and absence thresholds on the preview and the PUT', async () => {
    ruleGetData = loadedRule({ severeLateThresholdMinutes: 45, absenceLateThresholdMinutes: 90 })
    await mountAdmin()
    saveButton().click()
    await vi.waitFor(() => {
      expect(putCalls()).toHaveLength(1)
    })
    const preview = JSON.parse(previewCalls()[0].body || '') as Record<string, unknown>
    const put = JSON.parse(putCalls()[0].body || '') as Record<string, unknown>
    expect(preview.severeLateThresholdMinutes).toBe(45)
    expect(preview.absenceLateThresholdMinutes).toBe(90)
    expect(put.severeLateThresholdMinutes).toBe(45)
    expect(put.absenceLateThresholdMinutes).toBe(90)
  }, 30000)

  it('omits severe-late and absence thresholds when the loaded rule has none', async () => {
    ruleGetData = loadedRule()
    await mountAdmin()
    saveButton().click()
    await vi.waitFor(() => {
      expect(putCalls()).toHaveLength(1)
    })
    const put = JSON.parse(putCalls()[0].body || '') as Record<string, unknown>
    expect(put).not.toHaveProperty('severeLateThresholdMinutes')
    expect(put).not.toHaveProperty('absenceLateThresholdMinutes')
  }, 30000)

  it('sends the thresholds returned by the previous save', async () => {
    ruleGetData = loadedRule()
    firstPutRulePatch = { severeLateThresholdMinutes: 50, absenceLateThresholdMinutes: 100 }
    await mountAdmin()
    saveButton().click()
    await vi.waitFor(() => {
      expect(putCalls()).toHaveLength(1)
      expect(saveButton().disabled).toBe(false)
    })
    saveButton().click()
    await vi.waitFor(() => {
      expect(putCalls()).toHaveLength(2)
    })
    const preview = JSON.parse(previewCalls()[1].body || '') as Record<string, unknown>
    const put = JSON.parse(putCalls()[1].body || '') as Record<string, unknown>
    expect(preview.severeLateThresholdMinutes).toBe(50)
    expect(preview.absenceLateThresholdMinutes).toBe(100)
    expect(put.severeLateThresholdMinutes).toBe(50)
    expect(put.absenceLateThresholdMinutes).toBe(100)
  }, 30000)
})
