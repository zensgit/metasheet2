import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App } from 'vue'
import { routerKey } from 'vue-router'
import AttendanceView from '../src/views/AttendanceView.vue'
import { useLocale } from '../src/composables/useLocale'
import { apiFetch } from '../src/utils/api'

const authState = vi.hoisted(() => ({
  userId: 'user-1',
  orgId: '',
}))

vi.mock('../src/composables/usePlugins', () => ({
  usePlugins: () => ({
    plugins: ref([{ name: 'plugin-attendance', status: 'active' as const }]),
    views: ref([]),
    navItems: ref([]),
    loading: ref(false),
    error: ref(null),
    fetchPlugins: vi.fn(() => Promise.resolve()),
  }),
}))

vi.mock('../src/composables/useAuth', async () => {
  const { notifyAuthPrincipalChange } = await import('../src/composables/authPrincipal')
  return {
    useAuth: () => ({
      getCurrentUserId: () => Promise.resolve(authState.userId),
      buildAuthHeaders: () => (authState.orgId ? { 'x-tenant-id': authState.orgId } : {}),
      // The page test owns the session write so it does not need a signed token.
      // Notifying is what makes the existing reload banner appear.
      setExplicitSessionOrg: (token: string, orgId: string, expectedToken: string) => {
        if (!expectedToken || localStorage.getItem('auth_token') !== expectedToken || !orgId || !token) return false
        localStorage.setItem('auth_token', token)
        localStorage.setItem('jwt', token)
        notifyAuthPrincipalChange()
        return true
      },
    }),
  }
})

vi.mock('../src/utils/api', () => ({
  apiFetch: vi.fn(),
}))

const SESSION_ORG_REQUIRED = {
  ok: false,
  error: { code: 'SESSION_ORG_REQUIRED', message: 'An authenticated session organization is required' },
}
const ORGS = { success: true, data: { orgs: ['org-a', 'org-b'], currentOrgId: null } }

function jsonResponse(status: number, payload: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
    blob: async () => new Blob([JSON.stringify(payload)], { type: 'application/json' }),
    clone: () => jsonResponse(status, payload),
  } as unknown as Response
}

function callUrls(): string[] {
  return vi.mocked(apiFetch).mock.calls.map(([input]) => (typeof input === 'string' ? input : input.url))
}

function attendanceUrls(): string[] {
  return callUrls().filter(url => url.startsWith('/api/attendance/'))
}

type AttendanceReply = 'required' | 'forbidden' | 'child-only'

function installApi(attendance: AttendanceReply, switchOk = true): void {
  vi.mocked(apiFetch).mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    if (url === '/api/auth/session-orgs') return jsonResponse(200, ORGS)
    if (url === '/api/auth/session-org') {
      const body = JSON.parse(String(init?.body || '{}')) as { orgId?: string }
      if (!switchOk) return jsonResponse(403, { success: false })
      return jsonResponse(200, { success: true, data: { currentOrgId: body.orgId, token: `switched-${body.orgId}` } })
    }
    if (url.startsWith('/api/attendance/')) {
      if (attendance === 'child-only') {
        return url === '/api/attendance/groups?pageSize=200'
          ? jsonResponse(403, SESSION_ORG_REQUIRED)
          : jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
      }
      if (attendance === 'forbidden') {
        return jsonResponse(403, { ok: false, error: { code: 'FORBIDDEN', message: 'forbidden' } })
      }
      return jsonResponse(403, SESSION_ORG_REQUIRED)
    }
    return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
  })
}

async function flushUi(cycles = 8): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

async function flushUntil(ready: () => boolean, cycles = 48): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    if (ready()) return
    await Promise.resolve()
    await nextTick()
  }
}

function createAttendanceApp(...args: Parameters<typeof createApp>): ReturnType<typeof createApp> {
  const instance = createApp(...args)
  instance.provide(routerKey, undefined)
  return instance
}

const nativeSetInterval = window.setInterval.bind(window)

function silenceAttendanceHeroClock(): void {
  window.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    if (typeof handler === 'function' && timeout === 1000 && String(handler).includes('heroClockNow')) {
      return 0 as unknown as ReturnType<typeof setInterval>
    }
    return nativeSetInterval(handler, timeout as number, ...(args as []))
  }) as typeof window.setInterval
}

describe('attendance session organization required', () => {
  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null
  let originalScrollIntoView: PropertyDescriptor | undefined

  beforeEach(() => {
    silenceAttendanceHeroClock()
    localStorage.clear()
    localStorage.setItem('metasheet_locale', 'en')
    useLocale().setLocale('en')
    localStorage.setItem('auth_token', 'synthetic-session')
    localStorage.setItem('jwt', 'synthetic-session')
    authState.userId = 'user-1'
    authState.orgId = ''
    vi.mocked(apiFetch).mockReset()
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
    app = null
    container?.remove()
    container = null
    window.setInterval = nativeSetInterval
    useLocale().setLocale('en')
    if (originalScrollIntoView) {
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView)
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    }
  })

  async function mount(mode: 'overview' | 'reports' | 'admin'): Promise<HTMLElement> {
    app = createAttendanceApp(AttendanceView, { mode })
    app.mount(container!)
    await flushUi()
    return container!
  }

  function requiredBlock(): HTMLElement | null {
    return container!.querySelector<HTMLElement>('[data-testid="attendance-session-org-required"]')
  }

  it('shows one switcher on reports and loads organizations once for several refusals', async () => {
    installApi('required')
    const root = await mount('reports')
    await flushUntil(() => Boolean(requiredBlock()?.querySelector('select')))
    await flushUi(12)
    const block = requiredBlock()
    expect(block).toBeTruthy()
    expect(block!.getAttribute('role')).toBeNull()
    expect(block!.querySelector('[role="status"]')?.textContent).toContain(
      'Choose an organization to continue. This page needs to know which organization you are working in.',
    )
    expect(block!.querySelectorAll('[data-testid="attendance-session-org-switcher"]')).toHaveLength(1)
    expect(root.querySelectorAll('[data-testid="attendance-session-org-switcher"]')).toHaveLength(1)
    expect(root.querySelector('[data-attendance-overview-header-aside]')).toBeNull()
    expect(root.querySelector('[data-reports-state="unavailable"]')).toBeNull()
    expect(root.textContent).not.toContain('Filters changed. Reload the report before exporting.')
    expect(attendanceUrls().length).toBeGreaterThan(1)
    expect(callUrls().filter(url => url === '/api/auth/session-orgs')).toHaveLength(1)
  })

  it('localizes the refusal on the reports status line', async () => {
    useLocale().setLocale('zh-CN')
    installApi('required')
    await mount('reports')
    await flushUntil(() => Boolean(requiredBlock()?.querySelector('[role="status"]')))
    await flushUntil(() => container!.querySelector('.attendance__status')?.textContent?.trim() === '请先选择组织')
    expect(requiredBlock()!.querySelector('[role="status"]')?.textContent).toContain(
      '请先选择组织再继续。本页面需要知道您在哪个组织下操作。',
    )
    expect(container!.querySelector('.attendance__status')?.textContent?.trim()).toBe('请先选择组织')
  })

  it('shows one switcher on admin and hides the permissions panel', async () => {
    installApi('required')
    const root = await mount('admin')
    await flushUntil(() => Boolean(requiredBlock()?.querySelector('select')))
    await flushUi(12)
    const urls = callUrls()
    const orgIndex = urls.indexOf('/api/auth/session-orgs')
    expect(requiredBlock()).toBeTruthy()
    expect(root.querySelectorAll('[data-testid="attendance-session-org-switcher"]')).toHaveLength(1)
    expect(requiredBlock()!.querySelector('[data-testid="attendance-session-org-switcher"]')).toBeTruthy()
    expect(root.textContent).not.toContain('Admin permissions required to manage attendance settings.')
    // The settings workspace has nothing loaded to show: it stays out, like behind the permissions panel.
    expect(root.querySelector('[data-admin-home-context]')).toBeNull()
    expect(urls.filter(url => url === '/api/auth/session-orgs')).toHaveLength(1)
    expect(orgIndex).toBeGreaterThan(urls.findIndex(url => url.startsWith('/api/attendance/')))
  })

  it('shows the block when only a child request is refused', async () => {
    authState.orgId = 'org-page'
    installApi('child-only')
    const root = await mount('admin')
    await flushUntil(() => Boolean(requiredBlock()))
    await flushUi(8)
    const urls = callUrls()
    expect(urls).toContain('/api/attendance/groups?pageSize=200')
    expect(urls).toContain('/api/attendance/groups?orgId=org-page&pageSize=200')
    // The page's own reads were answered: the workspace stays beside the block.
    expect(root.querySelector('[data-admin-home-context]')).not.toBeNull()
    expect(requiredBlock()).toBeTruthy()
    expect(root.querySelectorAll('[data-testid="attendance-session-org-switcher"]')).toHaveLength(1)
    expect(callUrls().filter(url => url === '/api/auth/session-orgs')).toHaveLength(1)
  })

  it('keeps the reports unavailable panel for a different 403', async () => {
    installApi('forbidden')
    const root = await mount('reports')
    await flushUntil(() => Boolean(root.querySelector('[data-reports-state="unavailable"]')))
    await flushUi(8)
    expect(requiredBlock()).toBeNull()
    expect(root.querySelector('[data-reports-state="unavailable"]')?.textContent).toContain(
      'Report data is unavailable for the current filters.',
    )
    expect(root.querySelectorAll('[data-testid="attendance-session-org-switcher"]')).toHaveLength(0)
  })

  it('keeps the admin permissions panel for a different 403 and does not load organizations', async () => {
    installApi('forbidden')
    const root = await mount('admin')
    await flushUntil(() => (root.textContent || '').includes('Admin permissions required to manage attendance settings.'))
    await flushUi(12)
    expect(requiredBlock()).toBeNull()
    expect(root.textContent).toContain('Admin permissions required to manage attendance settings.')
    expect(root.querySelector('[data-admin-home-context]')).toBeNull()
    expect(callUrls().filter(url => url === '/api/auth/session-orgs')).toHaveLength(0)
  })

  it('keeps the overview header switcher and does not add the block', async () => {
    installApi('required')
    const root = await mount('overview')
    await flushUntil(() => Boolean(root.querySelector('[data-attendance-overview-header-aside] [data-testid="attendance-session-org-switcher"]')))
    await flushUi(8)
    expect(requiredBlock()).toBeNull()
    expect(root.querySelectorAll('[data-testid="attendance-session-org-switcher"]')).toHaveLength(1)
    expect(root.querySelector('[data-attendance-overview-header-aside] [data-testid="attendance-session-org-switcher"]')).toBeTruthy()
  })

  it('shows the reload banner after a switch and does not resend a refused request', async () => {
    installApi('required')
    const root = await mount('reports')
    await flushUntil(() => Boolean(requiredBlock()?.querySelector('option[value="org-b"]')))
    await flushUi(12)
    const before = attendanceUrls()
    expect(before.length).toBeGreaterThan(1)
    const select = requiredBlock()!.querySelector('select')!
    select.value = 'org-b'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    // The switch reserves an intent in IndexedDB before it publishes the session.
    await vi.waitFor(() => {
      expect(root.querySelector('[data-attendance-session-stale]')).toBeTruthy()
    })
    expect(attendanceUrls()).toEqual(before)
    expect(requiredBlock()).toBeTruthy()
  })

  it('keeps the block when the switch is refused', async () => {
    installApi('required', false)
    const root = await mount('reports')
    await flushUntil(() => Boolean(requiredBlock()?.querySelector('option[value="org-b"]')))
    const select = requiredBlock()!.querySelector('select')!
    select.value = 'org-b'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await vi.waitFor(() => {
      expect(requiredBlock()?.textContent).toContain('SESSION_ORG_SWITCH_REFUSED')
    })
    expect(root.querySelector('[data-attendance-session-stale]')).toBeNull()
    expect(requiredBlock()).toBeTruthy()
  })
})
