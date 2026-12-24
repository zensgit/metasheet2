import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref } from 'vue'
import { addTaskToList, createTask, removeTaskFromList } from '../src/tasks/tasksApi'
import { apiFetch, authHeaders, clearStoredAuthState } from '../src/utils/api'
import { useAuth } from '../src/composables/useAuth'
import { getAuthPrincipalKey } from '../src/composables/authPrincipal'
import { createAttendanceSessionGuard } from '../src/composables/useAttendanceSessionGuard'
import { createElearningDraft, provideElearningDraft, useElearningDraft } from '../src/composables/useElearningDraft'
import { NETWORK_UNAVAILABLE, networkUnavailableMessage } from '../src/utils/networkErrors'
import { getDeleteTransport, probeDeleteTransport, resetDeleteTransportForTests } from '../src/utils/delete-fallback'

/** A fetch-mock response that carries (or omits) the server's override receipt header. */
function httpResponse(status: number, opts: { receipt?: boolean } = {}): Response {
  const headers = new Headers()
  if (opts.receipt) headers.set('X-Method-Overridden', 'DELETE')
  return { ok: status >= 200 && status < 300, status, statusText: String(status), headers } as unknown as Response
}

describe('apiFetch', () => {
  const store: Record<string, string> = {}
  const localStorageMock = {
    get length() { return Object.keys(store).length },
    key: (index: number) => Object.keys(store)[index] ?? null,
    clear: () => Object.keys(store).forEach((key) => delete store[key]),
    getItem: vi.fn((key: string) => store[key] ?? null),
    setItem: vi.fn((key: string, value: string) => {
      store[key] = value
    }),
    removeItem: vi.fn((key: string) => {
      delete store[key]
    }),
  }

  const originalLocalStorage = globalThis.localStorage as Storage | undefined

  beforeEach(() => {
    ;(globalThis as typeof globalThis & { localStorage: typeof localStorageMock }).localStorage = localStorageMock
    localStorageMock.clear()
    sessionStorage.clear()
    resetDeleteTransportForTests()
    vi.clearAllMocks()
  })

  afterEach(() => {
    if (originalLocalStorage) {
      ;(globalThis as typeof globalThis & { localStorage: Storage }).localStorage = originalLocalStorage
    }
  })

  it('omitHeaders deletes globally injected headers AFTER auth headers apply (SR-1 self-service mechanic, #5012)', async () => {
    store.tenantId = 'tenant_42'
    store.auth_token = 'token-abc'

    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, statusText: 'OK' })
    vi.stubGlobal('fetch', fetchMock)

    // POSITIVE CONTROL: without omitHeaders the hint IS sent — proves the omit case
    // below discriminates rather than passing against a hint that was never there.
    await apiFetch('/api/attendance/rules/me', { suppressUnauthorizedRedirect: true })
    const controlHeaders = fetchMock.mock.calls[0]?.[1]?.headers as Headers
    expect(controlHeaders.get('x-tenant-id')).toBe('tenant_42')

    await apiFetch('/api/attendance/rules/me', {
      suppressUnauthorizedRedirect: true,
      omitHeaders: ['x-tenant-id'],
    })
    const omittedHeaders = fetchMock.mock.calls[1]?.[1]?.headers as Headers
    expect(omittedHeaders.has('x-tenant-id')).toBe(false)
    // Non-subject headers survive the omit.
    expect(omittedHeaders.get('authorization')).toBe('Bearer token-abc')
  })

  it('forwards the stored tenant hint through auth headers', async () => {
    store.tenantId = 'tenant_42'

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
    })
    vi.stubGlobal('fetch', fetchMock)

    await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'admin@example.com', password: 'secret' }),
      suppressUnauthorizedRedirect: true,
    })

    const requestHeaders = fetchMock.mock.calls[0]?.[1]?.headers as Headers
    expect(requestHeaders.get('x-tenant-id')).toBe('tenant_42')
  })

  it('uses the explicit current-token org in both header builders without changing login hints', () => {
    const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    const a = jwt('org-a')
    const b = jwt('org-b')
    auth.setToken(a)
    expect(auth.setExplicitSessionOrg(b, 'org-b', a)).toBe(true)
    expect(authHeaders()['x-tenant-id']).toBe('org-b')
    expect(auth.buildAuthHeaders()['x-tenant-id']).toBe('org-b')
    expect(authHeaders(a)['x-tenant-id']).toBe('org-a')
    expect(auth.buildAuthHeaders(a)['x-tenant-id']).toBe('org-a')
    expect(store.tenantId).toBe('org-a')
    expect(store.workspaceId).toBe('org-a')
    auth.setToken(a)
    expect(authHeaders()['x-tenant-id']).toBe('org-a')
    expect(store['metasheet.explicitSessionOrg.v1']).toBeUndefined()
  })

  it('clears tenant hints together with auth state', () => {
    store.auth_token = 'jwt-token'
    store.tenantId = 'tenant_42'
    store.workspaceId = 'tenant_42'

    clearStoredAuthState()

    expect(store.auth_token).toBeUndefined()
    expect(store.tenantId).toBeUndefined()
    expect(store.workspaceId).toBeUndefined()
    expect(authHeaders()['x-tenant-id']).toBeUndefined()
  })

  it('rejects an old classroom draft after a round trip to the same organization and token', async () => {
    const auth = useAuth()
    const token = (tenantId: string) => `header.${btoa(JSON.stringify({ userId: 'member', tenantId, exp: 2 ** 32 })).replace(/=+$/, '')}.signature`
    const a = token('org-a')
    const b = token('org-b')
    auth.setToken(a)
    expect(auth.setExplicitSessionOrg(a, 'org-a', a)).toBe(true)
    const oldDraft = createElearningDraft()
    expect(auth.setExplicitSessionOrg(b, 'org-b', a)).toBe(true)
    expect(auth.setExplicitSessionOrg(a, 'org-a', b)).toBe(true)
    const fetchMock = vi.fn().mockResolvedValue(httpResponse(200))
    vi.stubGlobal('fetch', fetchMock)
    const path = '/api/elearning/courses/publish'
    await expect(oldDraft.fetch(path, { method: 'POST' })).rejects.toThrow('SESSION_CHANGED')
    expect(fetchMock).not.toHaveBeenCalled()
    await createElearningDraft().fetch(path, { method: 'POST' })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock.mock.calls[0][1].headers.get('x-tenant-id')).toBe('org-a')
  })

  it('checks the final request headers before sending a classroom draft', async () => {
    store.auth_token = 'same-member'
    store.tenantId = 'org-a'
    const draft = createElearningDraft()
    const fetchMock = vi.fn().mockResolvedValue(httpResponse(200))
    vi.stubGlobal('fetch', fetchMock)
    await expect(draft.fetch('/api/elearning/courses/publish', {
      method: 'POST', omitHeaders: ['x-tenant-id'],
    })).rejects.toThrow('SESSION_CHANGED')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(draft.stale.value).toBe(true)
  })

  it('retires a closed classroom editor even if its replacement uses the same host and session', async () => {
    const editors: ReturnType<typeof useElearningDraft>[] = []
    const key = ref(0)
    const editor = defineComponent({
      setup() {
        editors.push(useElearningDraft())
        return () => h('form')
      },
    })
    const app = createApp(defineComponent({
      setup() {
        provideElearningDraft()
        return () => h(editor, { key: key.value })
      },
    }))
    const fetchMock = vi.fn().mockResolvedValue(httpResponse(200))
    vi.stubGlobal('fetch', fetchMock)
    app.mount(document.createElement('div'))
    try {
      key.value++
      await nextTick()
      await expect(editors[0].fetch('/api/elearning/courses/publish', { method: 'POST' })).rejects.toThrow('SESSION_CHANGED')
      expect(fetchMock).not.toHaveBeenCalled()
      await editors[1].fetch('/api/elearning/courses/publish', { method: 'POST' })
      expect(fetchMock).toHaveBeenCalledOnce()
    } finally {
      app.unmount()
    }
  })

  it.each(['token', 'tenant hint'])('leaves the new session intact after a change of %s and a late classroom 401', async change => {
    store.auth_token = 'original-member'
    store.tenantId = 'org-a'
    const draft = createElearningDraft()
    let reply!: (response: Response) => void
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { reply = resolve }))
    vi.stubGlobal('fetch', fetchMock)
    const pending = draft.fetch('/api/elearning/courses/publish', { method: 'POST' })
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    if (change === 'token') store.auth_token = 'next-member'
    else store.tenantId = 'org-b'
    reply(httpResponse(401))
    await expect(pending).rejects.toThrow('SESSION_CHANGED')
    expect(store.auth_token).toBe(change === 'token' ? 'next-member' : 'original-member')
    expect(store.tenantId).toBe(change === 'token' ? 'org-a' : 'org-b')
  })

  it('keeps the explicit organization when another tab has no tab-local metadata', () => {
    const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    const a = jwt('org-a')
    const b = jwt('org-b')
    auth.setToken(a)
    expect(auth.setExplicitSessionOrg(b, 'org-b', a)).toBe(true)
    // Model the storage boundary, not a browser E2E: tabs share localStorage
    // but a separately opened tab has no copy of this tab's sessionStorage.
    sessionStorage.clear()
    expect(authHeaders()['x-tenant-id']).toBe('org-b')
    expect(auth.buildAuthHeaders()['x-tenant-id']).toBe('org-b')
    expect(store.tenantId).toBe('org-a')
  })

  it('blocks network requests when shared explicit-session metadata is corrupt', async () => {
    const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    const a = jwt('org-a')
    auth.setToken(a)
    expect(auth.setExplicitSessionOrg(jwt('org-b'), 'org-b', a)).toBe(true)
    store['metasheet.explicitSessionOrg.v1'] = '{corrupt'
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 })
    vi.stubGlobal('fetch', fetchMock)
    await expect(apiFetch('/api/attendance/records', { suppressUnauthorizedRedirect: true }))
      .rejects.toThrow('SESSION_ORG_REAUTH_REQUIRED')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(store.tenantId).toBe('org-a')
  })

  it.each(['token', 'actor', 'tenantId', 'exp'])('rejects a marker with a mismatching %s binding', field => {
    const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    const a = jwt('org-a') // made once: two tokens differ when the second changes between them
    auth.setToken(a)
    auth.setExplicitSessionOrg(jwt('org-b'), 'org-b', a)
    const marker = JSON.parse(store['metasheet.explicitSessionOrg.v1'])
    marker[field] = 'mismatch'
    store['metasheet.explicitSessionOrg.v1'] = JSON.stringify(marker)
    expect(() => authHeaders()).toThrow('SESSION_ORG_REAUTH_REQUIRED')
    expect(() => auth.buildAuthHeaders()).toThrow('SESSION_ORG_REAUTH_REQUIRED')
    expect(store['metasheet.explicitSessionOrg.v1']).toBeTruthy()
  })

  it('does not reuse an expired explicit marker and clears it on logout', () => {
    const expires = Math.floor(Date.now() / 1000) + 60
    const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: expires }))}.signature`
    const auth = useAuth()
    auth.setToken(jwt('org-a'))
    auth.setExplicitSessionOrg(jwt('org-b'), 'org-b', jwt('org-a'))
    const now = vi.spyOn(Date, 'now').mockReturnValue((expires + 1) * 1000)
    try { expect(() => authHeaders()).toThrow('SESSION_ORG_REAUTH_REQUIRED') } finally { now.mockRestore() }
    auth.clearToken()
    expect(authHeaders().Authorization).toBeUndefined()
  })

  it('blocks an old page before storage events, including an unobserved A-B-A round trip', async () => {
    const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    const a = jwt('org-a')
    const b = jwt('org-b')
    auth.setToken(a)
    expect(auth.setExplicitSessionOrg(a, 'org-a', a)).toBe(true)
    const original = getAuthPrincipalKey()
    const oldPage = createAttendanceSessionGuard('org-a')
    const unobservedPage = createAttendanceSessionGuard('org-a')
    const send = vi.fn()
    expect(auth.setExplicitSessionOrg(b, 'org-b', a)).toBe(true)
    sessionStorage.clear()
    expect(authHeaders()['x-tenant-id']).toBe('org-b')
    await expect(oldPage.wrapFetch(send)('/cleaning-apply', { method: 'POST' })).rejects.toThrow('ATTENDANCE_SESSION_CHANGED_RELOAD_REQUIRED')
    expect(auth.setExplicitSessionOrg(a, 'org-a', b)).toBe(true)
    expect(getAuthPrincipalKey()).not.toBe(original)
    await expect(unobservedPage.wrapFetch(send)('/cleaning-apply', { method: 'POST' })).rejects.toThrow('ATTENDANCE_SESSION_CHANGED_RELOAD_REQUIRED')
    expect(send).not.toHaveBeenCalled()
    expect(store.tenantId).toBe('org-a')
  })

  it('blocks at each token-alias write while an explicit switch is incomplete', () => {
    const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    const a = jwt('org-a')
    const b = jwt('org-b')
    auth.setToken(a)
    const observations: string[] = []
    localStorageMock.setItem.mockImplementation((key, value) => {
      store[key] = value
      if (key === 'auth_token' || key === 'jwt') {
        expect(() => authHeaders()).toThrow('SESSION_ORG_REAUTH_REQUIRED')
        observations.push(key)
      }
    })
    try {
      expect(auth.setExplicitSessionOrg(b, 'org-b', a)).toBe(true)
      expect(observations).toEqual(['auth_token', 'jwt'])
      expect(authHeaders()['x-tenant-id']).toBe('org-b')
    } finally { localStorageMock.setItem.mockImplementation((key, value) => { store[key] = value }) }
  })

  it('does not release the explicit marker before a fresh login replaces both token aliases', () => {
    const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    const a = jwt('org-a')
    const b = jwt('org-b')
    auth.setToken(a)
    auth.setExplicitSessionOrg(b, 'org-b', a)
    const blocked: boolean[] = []
    localStorageMock.setItem.mockImplementation((key, value) => {
      store[key] = value
      if (key === 'auth_token' || key === 'jwt') {
        try { authHeaders(); blocked.push(false) } catch { blocked.push(true) }
      }
    })
    try {
      auth.setToken(a)
      expect(blocked).toEqual([true, true])
      expect(authHeaders()['x-tenant-id']).toBe('org-a')
      expect(store['metasheet.explicitSessionOrg.v1']).toBeUndefined()
    } finally { localStorageMock.setItem.mockImplementation((key, value) => { store[key] = value }) }
  })

  it('clears explicit metadata through the API unauthorized-session cleanup path', () => {
    const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    const a = jwt('org-a')
    auth.setToken(a)
    auth.setExplicitSessionOrg(jwt('org-b'), 'org-b', a)
    clearStoredAuthState()
    expect(store['metasheet.explicitSessionOrg.v1'] === undefined).toBe(true)
    expect(authHeaders().Authorization).toBeUndefined()
  })

  describe('reauthentication on the current page', () => {
    const originalLocation = window.location
    const cardPath = '/api/approval-card-deliveries/synthetic-card'
    const decisionPage = '/m/approval-decision'
    const replace = vi.fn()

    beforeEach(() => {
      vi.useFakeTimers()
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: { ...originalLocation, pathname: decisionPage, href: decisionPage, replace },
      })
      store.auth_token = 'employee-session'
      store.user_permissions = '["approvals:act"]'
    })

    afterEach(() => {
      vi.runOnlyPendingTimers()
      vi.useRealTimers()
      Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
    })

    it('clears the expired session and its stored user state without leaving the page', async () => {
      store.jwt = store.auth_token
      store.tenantId = 'synthetic-org'
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 401 })))

      const response = await apiFetch(cardPath, { reauthenticateInPlace: true })

      expect(response.status).toBe(401)
      expect(store.auth_token).toBeUndefined()
      expect(store.jwt).toBeUndefined()
      expect(store.tenantId).toBeUndefined()
      expect(store.user_permissions).toBeUndefined()
      expect(replace).not.toHaveBeenCalled()
      expect(window.location.href).toBe(decisionPage)
    })

    it('retains the active session and follows the forced password change route', async () => {
      const response = new Response(JSON.stringify({ error: { code: 'PASSWORD_CHANGE_REQUIRED' } }), { status: 403 })
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response))

      expect(await apiFetch(cardPath, { reauthenticateInPlace: true })).toBe(response)

      expect(replace).toHaveBeenCalledWith('/force-password-change')
      expect(store.auth_token).toBe('employee-session')
      expect(store.user_permissions).toBe('["approvals:act"]')
    })

    it('preserves a newer session when the previous request later returns 401', async () => {
      let finishRequest!: (response: Response) => void
      const pending = new Promise<Response>((resolve) => { finishRequest = resolve })
      const fetchMock = vi.fn().mockReturnValue(pending)
      vi.stubGlobal('fetch', fetchMock)
      const request = apiFetch(cardPath, { reauthenticateInPlace: true })
      expect(fetchMock.mock.calls[0][1].headers.get('Authorization')).toBe('Bearer employee-session')

      store.auth_token = 'replacement-session'
      store.user_permissions = '["approvals:read"]'
      finishRequest(new Response(null, { status: 401 }))

      expect((await request).status).toBe(401)
      expect(store.auth_token).toBe('replacement-session')
      expect(store.user_permissions).toBe('["approvals:read"]')
      expect(replace).not.toHaveBeenCalled()
      expect(window.location.href).toBe(decisionPage)
    })
  })

  describe('retired login on ordinary task create and list append', () => {
    const originalLocation = window.location
    const replace = vi.fn()

    beforeEach(() => {
      vi.useFakeTimers()
      replace.mockReset()
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: { ...originalLocation, pathname: '/tasks', href: '/tasks', search: '', hash: '', replace },
      })
      store.auth_token = 'original-session'
    })

    afterEach(() => {
      vi.runOnlyPendingTimers()
      vi.useRealTimers()
      vi.unstubAllGlobals()
      Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
    })

    const writes = [
      ['keyed create', () => createTask({ title: 'Drawings', createKey: 'ordinary-key' })],
      ['list append', () => addTaskToList('tlst_1', 'tsk_1')],
    ] as const

    // Switch while apiFetch is inspecting the response, after its initial session check.
    function switchDuringRead(response: Response, method: 'text' | 'json') {
      const clone = response.clone.bind(response)
      response.clone = () => {
        const copy = clone()
        const read = copy[method].bind(copy)
        copy[method] = async () => {
          const data = await read()
          store.auth_token = 'replacement-session'
          return data
        }
        return copy
      }
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response))
    }

    it.each(writes)('keeps the replacement signed in when a late %s 401 is read', async (_label, call) => {
      switchDuringRead(new Response(null, { status: 401 }), 'text')
      await expect(call()).resolves.toEqual({ kind: 'error', status: 0 })
      expect(store.auth_token).toBe('replacement-session')
      expect(replace).not.toHaveBeenCalled()
      expect(fetch).toHaveBeenCalledOnce()
    })

    it.each(writes)('does not redirect on a late %s password-change 403', async (_label, call) => {
      switchDuringRead(new Response(JSON.stringify({ error: { code: 'PASSWORD_CHANGE_REQUIRED' } }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }), 'json')
      await expect(call()).resolves.toEqual({ kind: 'error', status: 0 })
      expect(store.auth_token).toBe('replacement-session')
      expect(replace).not.toHaveBeenCalled()
    })

    it.each([
      ...writes,
      ['unkeyed create', () => createTask({ title: 'Drawings' })],
      ['dispatch create', () => createTask({
        title: 'Drawings',
        source: { sheetId: 'sht_1', recordId: 'rec_1' },
        dispatchKey: 'dispatch-key',
      })],
      ['list removal', () => removeTaskFromList('tlst_1', 'tsk_1')],
    ])('still signs the current session out on a %s 401', async (_label, call) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 401 })))
      await expect(call()).resolves.toEqual({ kind: 'error', status: 401 })
      expect(store.auth_token).toBeUndefined()
      expect(replace).toHaveBeenCalled()
    })

    it('still redirects the current session when a keyed create requires a password change', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
        JSON.stringify({ error: { code: 'PASSWORD_CHANGE_REQUIRED' } }),
        { status: 403, headers: { 'content-type': 'application/json' } },
      )))
      await expect(createTask({ title: 'Drawings', createKey: 'ordinary-key' })).resolves.toEqual({ kind: 'forbidden' })
      expect(store.auth_token).toBe('original-session')
      expect(replace).toHaveBeenCalledWith('/force-password-change')
    })

    it.each([
      ['keyed create', () => createTask({ title: 'Drawings', createKey: 'ordinary-key' }), { title: 'Drawings', createKey: 'ordinary-key' }, { id: 't1', version: 1 }, { kind: 'ok', id: 't1', version: 1 }],
      ['list append', () => addTaskToList('tlst_1', 'tsk_1'), { taskId: 'tsk_1' }, { listId: 'tlst_1', taskId: 'tsk_1' }, { kind: 'ok', listId: 'tlst_1', taskId: 'tsk_1' }],
    ])('returns A\'s old %s 200 while B is current, with the original body', async (_label, call, requestBody, body, expected) => {
      const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => {
        store.auth_token = 'replacement-session'
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
      })
      vi.stubGlobal('fetch', fetchMock)
      const pending = call()
      await expect(pending).resolves.toEqual(expected)
      const init = fetchMock.mock.calls[0][1]
      expect(JSON.parse(String(init.body))).toEqual(requestBody)
      expect(new Headers(init.headers).get('Authorization')).toBe('Bearer original-session')
      expect(store.auth_token).toBe('replacement-session')
      expect(replace).not.toHaveBeenCalled()
    })
  })

  // ---------------------------------------------------------------------------
  // F4-B: transport-failure copy + idempotent-read retry (apps/web/src/utils/api.ts
  // fetchWithTransportCopy). The upgrade window takes the backend offline for ~2.5
  // minutes; `fetch` then rejects with the browser literal "Failed to fetch", which
  // every multitable catch site puts on screen verbatim via `e.message`.
  // ---------------------------------------------------------------------------
  /** Let already-settled promise reactions run while timers are faked. */
  async function flushMicrotasks(times = 8): Promise<void> {
    for (let i = 0; i < times; i += 1) await Promise.resolve()
  }

  function transportFailure(): TypeError {
    // The literal Chromium produces when the upstream connection is refused/reset.
    return new TypeError('Failed to fetch')
  }

  it('F4-B: an idempotent GET retries exactly twice, at 1200ms then 3500ms, and returns the eventual response', async () => {
    vi.useFakeTimers()
    try {
      const okResponse = { ok: true, status: 200, statusText: 'OK' } as unknown as Response
      const fetchMock = vi.fn()
        .mockRejectedValueOnce(transportFailure())
        .mockRejectedValueOnce(transportFailure())
        .mockResolvedValueOnce(okResponse)
      vi.stubGlobal('fetch', fetchMock)

      const pending = apiFetch('/api/multitable/records', { suppressUnauthorizedRedirect: true })
      await flushMicrotasks()
      expect(fetchMock).toHaveBeenCalledTimes(1)

      // Backoff is a real wait, not a tight loop: nothing fires one tick early.
      await vi.advanceTimersByTimeAsync(1199)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      await flushMicrotasks()
      expect(fetchMock).toHaveBeenCalledTimes(2)

      await vi.advanceTimersByTimeAsync(3499)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      await flushMicrotasks()
      expect(fetchMock).toHaveBeenCalledTimes(3)

      await expect(pending).resolves.toBe(okResponse)
      // Retry replays the SAME request line, not a mangled one.
      expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
        fetchMock.mock.calls[0][0],
        fetchMock.mock.calls[0][0],
        fetchMock.mock.calls[0][0],
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    { method: 'GET', priorRetries: 0, delay: 1200 },
    { method: 'HEAD', priorRetries: 1, delay: 3500 },
  ])('rechecks the original headers after backoff for a guarded $method', async ({ method, priorRetries, delay }) => {
    vi.useFakeTimers()
    try {
      store.auth_token = 'session-a'
      const sessionChanged = new Error('Session changed')
      const assertSession = vi.fn((headers: Headers) => {
        if (headers.get('Authorization') !== authHeaders().Authorization) throw sessionChanged
      })
      const fetchMock = vi.fn().mockRejectedValueOnce(transportFailure())
      if (priorRetries) fetchMock.mockRejectedValueOnce(transportFailure())
      fetchMock.mockResolvedValue(httpResponse(200))
      vi.stubGlobal('fetch', fetchMock)
      const rejected = expect(apiFetch('/api/multitable/records', { method, assertSession })).rejects.toBe(sessionChanged)
      await flushMicrotasks()
      if (priorRetries) await vi.advanceTimersByTimeAsync(1200)
      expect(fetchMock).toHaveBeenCalledTimes(1 + priorRetries)

      // No auth notification and no AbortSignal. The caller must get its original guard refusal.
      store.auth_token = 'session-b'
      await vi.advanceTimersByTimeAsync(delay)
      await rejected
      const sent = fetchMock.mock.calls[0][1].headers
      expect(sent.get('Authorization')).toBe('Bearer session-a')
      expect(assertSession.mock.calls.every(([headers]) => headers === sent)).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(1 + priorRetries)
    } finally {
      vi.useRealTimers()
    }
  })

  it('replays a guarded read with its original headers while the session is current', async () => {
    vi.useFakeTimers()
    try {
      const ok = httpResponse(200)
      const fetchMock = vi.fn().mockRejectedValueOnce(transportFailure()).mockResolvedValueOnce(ok)
      vi.stubGlobal('fetch', fetchMock)
      store.auth_token = 'stable-session'
      const assertSession = vi.fn((headers: Headers) => {
        expect(headers.get('Authorization')).toBe(authHeaders().Authorization)
      })
      const pending = apiFetch('/api/multitable/records', { assertSession })
      await flushMicrotasks()
      await vi.advanceTimersByTimeAsync(1200)
      await expect(pending).resolves.toBe(ok)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      const sent = fetchMock.mock.calls[0][1].headers
      expect(fetchMock.mock.calls[1][1].headers).toBe(sent)
      expect(assertSession.mock.calls).toEqual([[sent], [sent], [sent]]) // initial send, retry, response
    } finally {
      vi.useRealTimers()
    }
  })

  it('F4-B: a GET that never comes back rejects with neutral human copy (code/status/cause) after 3 attempts total', async () => {
    vi.useFakeTimers()
    try {
      const original = transportFailure()
      const fetchMock = vi.fn().mockRejectedValue(original)
      vi.stubGlobal('fetch', fetchMock)

      const pending = apiFetch('/api/multitable/records', { suppressUnauthorizedRedirect: true })
      const settled = pending.then(() => null, (error: unknown) => error)
      await flushMicrotasks()
      await vi.advanceTimersByTimeAsync(1200)
      await flushMicrotasks()
      await vi.advanceTimersByTimeAsync(3500)
      await flushMicrotasks()

      const caught = await settled as Error & { code?: string; status?: number; cause?: unknown }
      expect(fetchMock).toHaveBeenCalledTimes(3)
      expect(caught.code).toBe(NETWORK_UNAVAILABLE)
      expect(caught.status).toBe(0)
      expect(caught.cause).toBe(original)
      // The browser literal is what testers were shown before this fix; it must be gone.
      expect(caught.message).toBe(networkUnavailableMessage(false))
      // The assertion above is SELF-REFERENTIAL (expectation = the function under test), so it
      // survives any rewrite of the EN copy. Pin the literal too, exactly as the zh case further
      // down does: garbling networkErrors.ts's `en` string must turn this file red.
      // P5: `fetch` REJECTED, so there is no response to speak of and the copy must say so.
      expect(caught.message).toBe('Cannot reach the server (no response received). Check your network connection, or try again later.')
      // ...and must NOT be the sentence reserved for "the server answered but cannot serve you",
      // which is what misled the customer on 2026-09-14.
      expect(caught.message).not.toBe('The service is temporarily unavailable. Please try again in a moment.')
      expect(caught.message).not.toContain('Failed to fetch')
      // Neutral by owner ruling: never announce an upgrade to the customer.
      expect(caught.message.toLowerCase()).not.toContain('upgrad')
    } finally {
      vi.useRealTimers()
    }
  })

  it('F4-B/DELETE-fallback: a DELETE that gets no response is re-sent ONCE as POST+X-HTTP-Method-Override, never backoff-retried', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn().mockRejectedValue(transportFailure())
      vi.stubGlobal('fetch', fetchMock)

      const settled = apiFetch('/api/multitable/records/rec_1', {
        method: 'DELETE',
        suppressUnauthorizedRedirect: true,
      }).then(() => null, (error: unknown) => error)

      await flushMicrotasks()
      // Give any (wrongly scheduled) backoff a full window to fire.
      await vi.advanceTimersByTimeAsync(60_000)
      await flushMicrotasks()

      const caught = await settled as Error & { code?: string }
      expect(caught.code).toBe(NETWORK_UNAVAILABLE)
      // Exactly two wire attempts: the native DELETE, then the one POST+override fallback
      // (utils/delete-fallback.ts). Deletes are idempotent, so that single replay is safe; the
      // 1200/3500ms backoff loop still never applies to DELETE.
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(fetchMock.mock.calls[0][1].method).toBe('DELETE')
      expect(fetchMock.mock.calls[1][1].method).toBe('POST')
      expect((fetchMock.mock.calls[1][1].headers as Headers).get('X-HTTP-Method-Override')).toBe('DELETE')
      // Both attempts got no response: nothing was learned (the whole link is down), so the
      // session does NOT flip — the next DELETE tries native first again.
      expect(getDeleteTransport()).toBe('native')
    } finally {
      vi.useRealTimers()
    }
  })

  it('DELETE-fallback: the POST+override retry is only accepted with the server receipt', async () => {
    // The retry reaches something that answers 200 WITHOUT `X-Method-Overridden` — i.e. a hop stripped
    // the header, or a same-path POST twin handled it. apiFetch must not hand that back as a
    // successful delete.
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(transportFailure())
      .mockResolvedValueOnce(httpResponse(200))
    vi.stubGlobal('fetch', fetchMock)

    const caught = await apiFetch('/api/comments/c1/reactions', {
      method: 'DELETE',
      suppressUnauthorizedRedirect: true,
    }).then(() => null, (error: unknown) => error) as Error & { code?: string }

    expect(caught?.code).toBe('DELETE_TRANSPORT_UNCONFIRMED')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(getDeleteTransport()).toBe('override-unavailable')
  })

  it('DELETE-fallback: a receipt-carrying retry IS accepted and latches the tunnel', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(transportFailure())
      .mockResolvedValueOnce(httpResponse(200, { receipt: true }))
    vi.stubGlobal('fetch', fetchMock)

    const response = await apiFetch('/api/multitable/records/rec_1', {
      method: 'DELETE',
      suppressUnauthorizedRedirect: true,
    })

    expect(response.status).toBe(200)
    expect(getDeleteTransport()).toBe('override')
  })

  it('DELETE-fallback: a DELETE that gets an HTTP response (404) is returned as-is, no second attempt', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 404, statusText: 'Not Found' })
    vi.stubGlobal('fetch', fetchMock)

    const response = await apiFetch('/api/multitable/records/rec_1', {
      method: 'DELETE',
      suppressUnauthorizedRedirect: true,
    })

    expect(response.status).toBe(404)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][1].method).toBe('DELETE')
    expect(getDeleteTransport()).toBe('native')
  })

  it('DELETE-fallback: bypassDeleteFallback keeps the probe a literal DELETE with no fallback attempt', async () => {
    const fetchMock = vi.fn().mockRejectedValue(transportFailure())
    vi.stubGlobal('fetch', fetchMock)

    const caught = await apiFetch('/api/method-probe', {
      method: 'DELETE',
      suppressUnauthorizedRedirect: true,
      bypassDeleteFallback: true,
    }).then(() => null, (error: unknown) => error) as Error & { code?: string }

    expect(caught.code).toBe(NETWORK_UNAVAILABLE)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][1].method).toBe('DELETE')
    expect(getDeleteTransport()).toBe('native')
  })

  /**
   * THE PROBE'S TUNNEL LEG, COMPOSED WITH THE REAL `apiFetch` — i.e. main.ts's lambda verbatim.
   *
   * Refuter finding, CONFIRMED red before the fix. `withOverride` (utils/delete-fallback.ts) hands
   * apiFetch a **Headers instance**, and apiFetch used to merge headers with an OBJECT SPREAD, which
   * yields `{}` for that shape (no own enumerable properties). The override header therefore never
   * went on the wire: the server saw a plain `POST /api/method-probe`, answered without a receipt,
   * and the probe latched 'override-unavailable' — which also forbids `sendDelete`'s one-shot retry
   * (delete-fallback.ts) for the rest of the session. In the customer's condition (native DELETE
   * dropped) that turned the fix into a no-op AND was worse than shipping no probe at all.
   *
   * Every OTHER probe test injects a mock `baseFetch` (tests/delete-fallback.spec.ts), so this is the
   * only place the two modules are composed the way production composes them.
   */
  it('DELETE-fallback: the probe tunnel leg keeps X-HTTP-Method-Override THROUGH apiFetch and latches on the receipt', async () => {
    store.tenantId = 'tenant_42'
    store.auth_token = 'token-abc'
    const fetchMock = vi.fn()
      // Leg 1: the native DELETE gets no response — the customer's condition.
      .mockRejectedValueOnce(transportFailure())
      // Leg 2: the tunnel IS honoured by this server (receipt present).
      .mockResolvedValueOnce(httpResponse(200, { receipt: true }))
    vi.stubGlobal('fetch', fetchMock)

    const mode = await probeDeleteTransport((url, init) =>
      apiFetch(url, { ...init, suppressUnauthorizedRedirect: true, bypassDeleteFallback: true }))

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0][1].method).toBe('DELETE')
    // Leg 1 is a literal DELETE: it may not carry the override claim, or it would not measure DELETE.
    expect((fetchMock.mock.calls[0][1].headers as Headers).get('X-HTTP-Method-Override')).toBeNull()
    expect(fetchMock.mock.calls[1][1].method).toBe('POST')
    // The one bit the whole fallback turns on. It must survive apiFetch's header merge.
    expect((fetchMock.mock.calls[1][1].headers as Headers).get('X-HTTP-Method-Override')).toBe('DELETE')
    // ...and the merge may not drop the auth headers apiFetch itself injects either.
    expect((fetchMock.mock.calls[1][1].headers as Headers).get('Authorization')).toBe('Bearer token-abc')
    expect((fetchMock.mock.calls[1][1].headers as Headers).get('x-tenant-id')).toBe('tenant_42')
    expect(mode).toBe('override')
    expect(getDeleteTransport()).toBe('override')
  })

  it('DELETE-fallback: through apiFetch, a tunnel leg answering 2xx WITHOUT a receipt latches override-unavailable', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(transportFailure())
      // A 2xx nobody rewrote: the dangerous shape (a POST twin or a stripped header answered success).
      .mockResolvedValueOnce(httpResponse(200))
    vi.stubGlobal('fetch', fetchMock)

    const mode = await probeDeleteTransport((url, init) =>
      apiFetch(url, { ...init, suppressUnauthorizedRedirect: true, bypassDeleteFallback: true }))

    // Negative control for the test above: the header DID go out (call 2), so 'override-unavailable'
    // here is the server's verdict on the tunnel, not the client losing its own header.
    expect((fetchMock.mock.calls[1][1].headers as Headers).get('X-HTTP-Method-Override')).toBe('DELETE')
    expect(mode).toBe('override-unavailable')
  })

  /**
   * ...and the other half of the same rule, composed the same production way: a receipt-less >= 400
   * (the session gate's 401/403, a gateway 5xx, a 404) decides NOTHING. The header still went out,
   * so this is not the client losing it — it is the client refusing to conclude from a refusal.
   */
  it.each([401, 403, 404, 502])(
    'DELETE-fallback: through apiFetch, a tunnel leg answering %s leaves the transport undecided',
    async (status) => {
      const fetchMock = vi.fn()
        .mockRejectedValueOnce(transportFailure())
        .mockResolvedValueOnce(httpResponse(status))
      vi.stubGlobal('fetch', fetchMock)

      const mode = await probeDeleteTransport((url, init) =>
        apiFetch(url, { ...init, suppressUnauthorizedRedirect: true, bypassDeleteFallback: true }))

      expect((fetchMock.mock.calls[1][1].headers as Headers).get('X-HTTP-Method-Override')).toBe('DELETE')
      expect(mode).toBe('native')
      expect(getDeleteTransport()).toBe('native')
    },
  )

  it('apiFetch merges a Headers INSTANCE the caller passes (object-spreading one silently yields {})', async () => {
    store.auth_token = 'token-abc'
    const fetchMock = vi.fn().mockResolvedValue(httpResponse(200))
    vi.stubGlobal('fetch', fetchMock)

    const callerHeaders = new Headers({ 'X-Custom': 'kept', Authorization: 'Bearer caller-wins' })
    await apiFetch('/api/multitable/records', {
      method: 'POST',
      body: JSON.stringify({}),
      headers: callerHeaders,
      suppressUnauthorizedRedirect: true,
    })

    const sent = fetchMock.mock.calls[0][1].headers as Headers
    expect(sent.get('X-Custom')).toBe('kept')
    // Caller-wins precedence is preserved (the object spread had it too).
    expect(sent.get('Authorization')).toBe('Bearer caller-wins')
  })

  it.each(['POST', 'PUT', 'PATCH'])('F4-B: a %s is NOT retried either', async method => {
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn().mockRejectedValue(transportFailure())
      vi.stubGlobal('fetch', fetchMock)

      const settled = apiFetch('/api/multitable/records', {
        method,
        body: JSON.stringify({ fields: {} }),
        suppressUnauthorizedRedirect: true,
      }).then(() => null, (error: unknown) => error)

      await flushMicrotasks()
      await vi.advanceTimersByTimeAsync(60_000)
      await flushMicrotasks()

      expect((await settled as { code?: string }).code).toBe(NETWORK_UNAVAILABLE)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('F4-B: a GET carrying a body is treated as non-idempotent and is not retried', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn().mockRejectedValue(transportFailure())
      vi.stubGlobal('fetch', fetchMock)

      const settled = apiFetch('/api/multitable/search', {
        method: 'GET',
        body: JSON.stringify({ q: 'x' }),
        suppressUnauthorizedRedirect: true,
      }).then(() => null, (error: unknown) => error)

      await flushMicrotasks()
      await vi.advanceTimersByTimeAsync(60_000)
      await flushMicrotasks()

      expect((await settled as { code?: string }).code).toBe(NETWORK_UNAVAILABLE)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('F4-B: an AbortError passes through by identity — an abort is not an outage', async () => {
    const controller = new AbortController()
    controller.abort()
    const abortError = Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })
    const fetchMock = vi.fn().mockRejectedValue(abortError)
    vi.stubGlobal('fetch', fetchMock)

    const caught = await apiFetch('/api/multitable/records', {
      signal: controller.signal,
      suppressUnauthorizedRedirect: true,
    }).then(() => null, (error: unknown) => error)

    expect(caught).toBe(abortError)
    expect((caught as { code?: string }).code).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('F4-B: a GET whose signal is ALREADY aborted buys no retry, even when the stub rejects with a TypeError', async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      controller.abort()
      const fetchMock = vi.fn().mockRejectedValue(transportFailure())
      vi.stubGlobal('fetch', fetchMock)

      const settled = apiFetch('/api/multitable/records', {
        signal: controller.signal,
        suppressUnauthorizedRedirect: true,
      }).then(() => null, (error: unknown) => error)

      await flushMicrotasks()
      await vi.advanceTimersByTimeAsync(60_000)
      await flushMicrotasks()

      const caught = await settled as { name?: string; message?: string }
      expect(fetchMock).toHaveBeenCalledTimes(1)
      // The caller cancelled — do not relabel their own cancellation as an outage.
      expect(caught.name).toBe('AbortError')
      expect(caught.message).not.toBe(networkUnavailableMessage(false))
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([false, true])('F4-B: aborting during backoff cancels the retry before the session recheck (guarded=%s)', async guarded => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const assertSession = guarded ? vi.fn() : undefined
      const fetchMock = vi.fn().mockRejectedValue(transportFailure())
      vi.stubGlobal('fetch', fetchMock)

      const settled = apiFetch('/api/multitable/records', {
        assertSession,
        signal: controller.signal,
        suppressUnauthorizedRedirect: true,
      }).then(() => null, (error: unknown) => error)

      await flushMicrotasks()
      expect(fetchMock).toHaveBeenCalledTimes(1)

      controller.abort()
      await flushMicrotasks()
      const caught = await settled as { name?: string; message?: string }
      expect(caught.name).toBe('AbortError')
      expect(caught.message).not.toBe(networkUnavailableMessage(false))

      // The pending backoff timer must not resurrect the request afterwards.
      await vi.advanceTimersByTimeAsync(60_000)
      await flushMicrotasks()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      if (assertSession) expect(assertSession).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('F4-B: an HTTP 5xx RESPONSE is returned untouched and never retried (no retry storm on a backend that just came up)', async () => {
    const gatewayError = { ok: false, status: 502, statusText: 'Bad Gateway' } as unknown as Response
    const fetchMock = vi.fn().mockResolvedValue(gatewayError)
    vi.stubGlobal('fetch', fetchMock)

    await expect(apiFetch('/api/multitable/records', { suppressUnauthorizedRedirect: true }))
      .resolves.toBe(gatewayError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('F4-B: POSITIVE CONTROL — a successful GET still calls fetch exactly once and returns the same Response', async () => {
    const okResponse = { ok: true, status: 200, statusText: 'OK' } as unknown as Response
    const fetchMock = vi.fn().mockResolvedValue(okResponse)
    vi.stubGlobal('fetch', fetchMock)

    await expect(apiFetch('/api/multitable/records', { suppressUnauthorizedRedirect: true }))
      .resolves.toBe(okResponse)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('F4-B: the copy follows the stored UI locale (zh) without ever saying "升级"', async () => {
    store.metasheet_locale = 'zh-CN'
    const fetchMock = vi.fn().mockRejectedValue(transportFailure())
    vi.stubGlobal('fetch', fetchMock)

    const caught = await apiFetch('/api/multitable/records/rec_1', {
      method: 'DELETE',
      suppressUnauthorizedRedirect: true,
    }).then(() => null, (error: unknown) => error) as Error

    expect(caught.message).toBe(networkUnavailableMessage(true))
    expect(caught.message).toBe('无法连接服务器（未收到任何响应），请检查网络或稍后重试')
    expect(caught.message).not.toBe('服务暂时不可用，请稍后重试')
    expect(caught.message).not.toContain('升级')
    expect(caught.message).not.toContain('Failed to fetch')
  })
})
