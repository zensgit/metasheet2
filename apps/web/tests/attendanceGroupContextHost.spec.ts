import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, type App } from 'vue'
import type { AttendanceGroupRouteContext } from '../src/router/attendanceGroupContextRoute'
import AttendanceGroupContextHost from '../src/views/attendance/AttendanceGroupContextHost.vue'
import { apiFetch } from '../src/utils/api'
import { useAuth } from '../src/composables/useAuth'
import { useLocale } from '../src/composables/useLocale'

vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))

const GROUP_A = '11111111-2222-4333-8444-555555555555'
const GROUP_B = '66666666-7777-4888-8999-000000000000'

function context(groupId: string, step: AttendanceGroupRouteContext['step'] = 'schedule'): AttendanceGroupRouteContext {
  return {
    groupId,
    step,
    surface: null,
    target: { kind: 'group-stage', stage: step === 'rules' ? 'policies' : 'schedule' },
    returnTo: '/attendance?tab=admin&section=attendance-admin-groups',
  }
}

function response(status: number, data?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({ ok: status >= 200 && status < 300, data }),
  } as Response
}

async function flushUi(cycles = 5): Promise<void> {
  for (let index = 0; index < cycles; index += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

describe('AttendanceGroupContextHost', () => {
  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    app?.unmount()
    container?.remove()
    app = null
    container = null
    localStorage.clear()
  })

  function mount(initialContext: AttendanceGroupRouteContext | null, onReady?: () => void) {
    const currentContext = ref(initialContext)
    const ScopedContent = defineComponent({
      setup() {
        onReady?.()
        return () => h('div', { 'data-scoped-content': 'true' })
      },
    })
    const Root = defineComponent({
      setup() {
        return () => h(AttendanceGroupContextHost, { context: currentContext.value }, {
          default: () => h(ScopedContent),
        })
      },
    })
    app = createApp(Root)
    app.mount(container!)
    return currentContext
  }

  it('does not start member or manager requests before the probe succeeds', async () => {
    let resolveProbe: ((value: Response) => void) | null = null
    vi.mocked(apiFetch)
      .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveProbe = resolve }))
      .mockResolvedValue(response(200))
    const scopedRequest = vi.fn(() => {
      void apiFetch(`/api/attendance/groups/${GROUP_A}/members`)
      void apiFetch(`/api/attendance/groups/${GROUP_A}/managers`)
    })
    mount(context(GROUP_A), scopedRequest)
    await flushUi()

    expect(apiFetch).toHaveBeenCalledWith(`/api/attendance/groups/${GROUP_A}`)
    expect(scopedRequest).not.toHaveBeenCalled()
    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(container!.querySelector('[data-attendance-group-context="loading"]')).toBeTruthy()

    resolveProbe?.(response(200, { id: GROUP_A, name: 'A', timezone: 'UTC' }))
    await flushUi()

    expect(scopedRequest).toHaveBeenCalledTimes(1)
    expect(apiFetch).toHaveBeenNthCalledWith(2, `/api/attendance/groups/${GROUP_A}/members`)
    expect(apiFetch).toHaveBeenNthCalledWith(3, `/api/attendance/groups/${GROUP_A}/managers`)
    expect(container!.querySelector('[data-attendance-group-context="ready"]')).toBeTruthy()
  })

  it('does not deliver a group probe or retry after its session changes', async () => {
    useAuth().setToken(`header.${btoa(JSON.stringify({ sub: 'synthetic-a' }))}.signature`)
    let resolveProbe!: (value: Response) => void
    vi.mocked(apiFetch).mockImplementationOnce(() => new Promise(resolve => { resolveProbe = resolve }))
    const onReady = vi.fn()
    const currentContext = mount(context(GROUP_A), onReady)
    useAuth().setToken(`header.${btoa(JSON.stringify({ sub: 'synthetic-b' }))}.signature`)
    resolveProbe(response(200, { id: GROUP_A, name: 'Old group', timezone: 'UTC' }))
    await flushUi()
    expect(onReady).not.toHaveBeenCalled()
    expect(container!.querySelector('[data-attendance-group-context="ready"]')).toBeNull()
    expect(container!.querySelector('[data-attendance-group-session-stale]')).toBeTruthy()
    currentContext.value = context(GROUP_B)
    await flushUi()
    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it('maps denied and missing groups to the same unavailable posture', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(response(403))
    mount(context(GROUP_A))
    await flushUi()
    expect(container!.querySelector('[data-attendance-group-context="unavailable"]')).toBeTruthy()

    app?.unmount()
    vi.mocked(apiFetch).mockResolvedValueOnce(response(404))
    mount(context(GROUP_B))
    await flushUi()
    expect(container!.querySelector('[data-attendance-group-context="unavailable"]')).toBeTruthy()
  })

  function refusal(code: string): Response {
    const body = { ok: false, error: { code, message: 'synthetic refusal' } }
    return { ok: false, status: 403, json: async () => body, clone: () => refusal(code) } as unknown as Response
  }

  it('offers the organization switcher when the probe needs a session organization', async () => {
    localStorage.setItem('metasheet_locale', 'en')
    useLocale().setLocale('en')
    localStorage.setItem('auth_token', 'synthetic-session')
    vi.mocked(apiFetch).mockImplementation(async (path) => (path === '/api/auth/session-orgs'
      ? { ok: true, status: 200, json: async () => ({ success: true, data: { orgs: ['org-a', 'org-b'], currentOrgId: null } }) } as Response
      : refusal('SESSION_ORG_REQUIRED')))
    mount(context(GROUP_A))
    await flushUi(16)

    const blocks = container!.querySelectorAll('[data-testid="attendance-session-org-required"]')
    expect(blocks).toHaveLength(1)
    expect(blocks[0].querySelector('[role="status"]')?.textContent).toContain('Choose an organization to continue.')
    expect(Array.from(blocks[0].querySelectorAll('option')).map(option => option.value)).toEqual(['', 'org-a', 'org-b'])
    expect(container!.textContent).not.toContain('This attendance group is unavailable.')
    expect(container!.querySelector('[data-attendance-group-context="unavailable"] > button')?.textContent).toBe('Return')
    expect(vi.mocked(apiFetch).mock.calls.map(([path]) => path)).toEqual([
      `/api/attendance/groups/${GROUP_A}`,
      '/api/auth/session-orgs',
    ])
  })

  it('sends the chosen organization and loads a failed list again', async () => {
    useLocale().setLocale('en')
    localStorage.setItem('auth_token', 'synthetic-session')
    let listFails = true
    vi.mocked(apiFetch).mockImplementation(async (path) => {
      if (path === '/api/auth/session-org') return refusal('FORBIDDEN')
      if (path !== '/api/auth/session-orgs') return refusal('SESSION_ORG_REQUIRED')
      return listFails
        ? response(503)
        : { ok: true, status: 200, json: async () => ({ success: true, data: { orgs: ['org-a', 'org-b'], currentOrgId: null } }) } as Response
    })
    mount(context(GROUP_A))
    await flushUi(16)

    listFails = false
    container!.querySelector<HTMLButtonElement>('[data-session-orgs-retry]')!.click()
    await flushUi(16)
    const select = container!.querySelector('select')!
    expect(Array.from(select.options).map(option => option.value)).toEqual(['', 'org-a', 'org-b'])

    select.value = 'org-b'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await vi.waitFor(() => expect(container!.textContent).toContain('SESSION_ORG_SWITCH_REFUSED'))
    const switches = vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/auth/session-org')
    expect(switches).toHaveLength(1)
    expect(switches[0][1]).toMatchObject({ method: 'POST', body: JSON.stringify({ orgId: 'org-b' }) })
  })

  it('keeps the unavailable text for any other refusal and does not read organizations', async () => {
    useLocale().setLocale('en')
    localStorage.setItem('auth_token', 'synthetic-session')
    vi.mocked(apiFetch).mockResolvedValue(refusal('FORBIDDEN'))
    mount(context(GROUP_A))
    await flushUi(16)

    expect(container!.querySelector('[data-testid="attendance-session-org-required"]')).toBeNull()
    expect(container!.textContent).toContain('This attendance group is unavailable.')
    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it('retries unexpected failures without changing the route context', async () => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(response(503))
      .mockResolvedValueOnce(response(200, { id: GROUP_A, name: 'A', timezone: 'UTC' }))
    mount(context(GROUP_A))
    await flushUi()
    expect(container!.querySelector('[data-attendance-group-context="error"]')).toBeTruthy()

    container!.querySelector<HTMLButtonElement>('[data-attendance-group-context="error"] button')!.click()
    await flushUi()

    expect(apiFetch).toHaveBeenNthCalledWith(2, `/api/attendance/groups/${GROUP_A}`)
    expect(container!.querySelector('[data-attendance-group-context="ready"]')).toBeTruthy()
  })

  it('discards a stale successful A response after the route changes to B', async () => {
    let resolveA: ((value: Response) => void) | null = null
    let resolveB: ((value: Response) => void) | null = null
    vi.mocked(apiFetch).mockImplementation((path: string) => new Promise<Response>(resolve => {
      if (path.endsWith(GROUP_A)) resolveA = resolve
      if (path.endsWith(GROUP_B)) resolveB = resolve
    }))
    const currentContext = mount(context(GROUP_A))
    await flushUi()
    currentContext.value = context(GROUP_B, 'rules')
    await flushUi()

    resolveA?.(response(200, { id: GROUP_A, name: 'A', timezone: 'UTC' }))
    await flushUi()
    expect(container!.querySelector('[data-attendance-group-context="ready"]')).toBeNull()

    resolveB?.(response(200, { id: GROUP_B, name: 'B', timezone: 'UTC' }))
    await flushUi()
    expect(container!.textContent).toContain('B')
    expect(container!.textContent).toContain('Rules')
  })
})
