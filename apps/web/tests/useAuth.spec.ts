import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { installPermissionSnapshotRefresh, useAuth } from '../src/composables/useAuth'
import { computed, effectScope } from 'vue'
import { getAuthPrincipalKey, onAuthPrincipalChange } from '../src/composables/authPrincipal'
import { apiFetch, authHeaders } from '../src/utils/api'

describe('useAuth', () => {
  const store: Record<string, string> = {}
  const ls = {
    getItem: vi.fn((k: string) => store[k] ?? null),
    setItem: vi.fn((k: string, v: string) => (store[k] = v)),
    removeItem: vi.fn((k: string) => delete store[k])
  }

  const original = globalThis.localStorage as any

  // The installed focus listener and its last refresh time are shared across cases.
  let focusTime = Date.UTC(2026, 8, 15, 9)
  function nextFocusTime(): number {
    focusTime += 10 * 60_000
    return focusTime
  }

  beforeEach(() => {
    ;(globalThis as any).localStorage = ls
    Object.keys(store).forEach((k) => delete store[k])
    sessionStorage.clear()
    vi.clearAllMocks()
    useAuth().clearToken()
  })

  afterEach(() => {
    ;(globalThis as any).localStorage = original
  })

  it('builds headers with Bearer when jwt exists', () => {
    ls.setItem('jwt', 'abc')
    const { buildAuthHeaders } = useAuth()
    const h = buildAuthHeaders()
    expect(h.Authorization).toBe('Bearer abc')
    expect(h['x-user-id']).toBeUndefined()
  })

  it('falls back to x-user-id when no token', () => {
    const { buildAuthHeaders } = useAuth()
    const h = buildAuthHeaders()
    expect(h.Authorization).toBeUndefined()
    expect(h['x-user-id']).toBe('dev-user')
  })

  it('persists auth_token and jwt when setToken is called', () => {
    const { setToken, getToken } = useAuth()
    setToken('persisted-token')

    expect(store.auth_token).toBe('persisted-token')
    expect(store.jwt).toBe('persisted-token')
    expect(getToken()).toBe('persisted-token')
  })

  it('clears all supported token aliases', () => {
    store.auth_token = 'auth-token'
    store.jwt = 'jwt-token'
    store.devToken = 'dev-token'
    store.tenantId = 'tenant_42'
    store.workspaceId = 'tenant_42'

    const { clearToken, getToken } = useAuth()
    clearToken()

    expect(store.auth_token).toBeUndefined()
    expect(store.jwt).toBeUndefined()
    expect(store.devToken).toBeUndefined()
    expect(store.tenantId).toBeUndefined()
    expect(store.workspaceId).toBeUndefined()
    expect(getToken()).toBeNull()
  })

  it('replaces only an explicitly selected same-actor session and preserves login hints', () => {
    const jwt = (tenantId: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    const original = jwt('org-a')
    const next = jwt('org-b')
    auth.setToken(original)
    expect(auth.setExplicitSessionOrg(next, 'org-b', original)).toBe(true)
    expect(auth.getToken()).toBe(next)
    expect(store.tenantId).toBe('org-a')
    expect(store.workspaceId).toBe('org-a')
  })

  // Judge E (todo-center-design-lock v2.14 §5) wiring fact: `ApprovalTodoBadge.vue` and
  // `useApprovalAdminCapability` both subscribe to `onAuthPrincipalChange` (from
  // `composables/authPrincipal`) to void an in-flight read on any principal transition. This test
  // is the actual proof for the org-switch half of that wiring -- until now nothing asserted
  // whether `setExplicitSessionOrg` reaches `onAuthPrincipalChange` at all, and it was documented
  // (incorrectly, see the corrected note in ApprovalTodoBadge.vue) as NOT doing so.
  it('fires the auth-principal-change notification synchronously on a successful org switch, storage already updated', () => {
    const jwt = (tenantId: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    const original = jwt('org-a')
    const next = jwt('org-b')
    auth.setToken(original)
    // Subscribe only AFTER `setToken` (which notifies too) so this isolates the org-switch call.
    let tokenAtNotify: string | null = null
    const changed = vi.fn(() => { tokenAtNotify = auth.getToken() })
    const unsubscribe = onAuthPrincipalChange(changed)
    try {
      expect(auth.setExplicitSessionOrg(next, 'org-b', original)).toBe(true)
      expect(changed).toHaveBeenCalledTimes(1)
      // Ordering claim this test also pins: unlike `setToken`/`clearToken` (which notify BEFORE
      // writing storage, requiring subscribers to defer their re-read to a microtask),
      // `setExplicitSessionOrg` writes `auth_token`/`jwt` first and notifies last -- a subscriber
      // reading storage synchronously inside the callback already sees the new org's token.
      expect(tokenAtNotify).toBe(next)
    } finally { unsubscribe() }
  })

  it.each(['', 'invalid', 'a.b.c'])('rejects invalid explicit-session responses without changing storage: %s', (token) => {
    const auth = useAuth()
    auth.setToken('original')
    const before = { ...store }
    expect(auth.setExplicitSessionOrg(token, 'org-b', 'original')).toBe(false)
    expect(store).toEqual(before)
  })

  it('rejects explicit-session responses for a replaced session, actor, tenant or expiration', () => {
    const jwt = (userId: string, tenantId: string, exp = Math.floor(Date.now() / 1000) + 60) => `header.${btoa(JSON.stringify({ userId, tenantId, exp }))}.signature`
    const auth = useAuth()
    const original = jwt('actor', 'org-a')
    auth.setToken(original)
    for (const token of [jwt('other', 'org-b'), jwt('actor', 'other'), jwt('actor', 'org-b', 1)]) {
      expect(auth.setExplicitSessionOrg(token, 'org-b', original)).toBe(false)
      expect(auth.getToken()).toBe(original)
    }
    auth.setToken(jwt('other', 'org-c'))
    const before = { ...store }
    expect(auth.setExplicitSessionOrg(jwt('actor', 'org-b'), 'org-b', original)).toBe(false)
    expect(store).toEqual(before)
  })

  it('keeps the login hint across explicit-session bootstrap and priming', async () => {
    const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    const a = jwt('org-a') // made once: two tokens differ when the second changes between them
    auth.setToken(a)
    expect(auth.setExplicitSessionOrg(jwt('org-b'), 'org-b', a)).toBe(true)
    const payload = { data: { user: { id: 'actor', tenantId: 'org-b', permissions: [] } } }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => payload }))
    await auth.bootstrapSession(true)
    auth.primeSession(payload)
    expect(store.tenantId).toBe('org-a')
    expect(store.workspaceId).toBe('org-a')
    expect(auth.buildAuthHeaders()['x-tenant-id']).toBe('org-b')
  })

  it('preserves token aliases if the shared explicit-session barrier cannot be stored', () => {
    const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    const a = jwt('org-a')
    auth.setToken(a)
    const before = { ...store }
    const storage = ls.setItem.mockImplementationOnce(() => { throw new Error('quota') })
    try {
      expect(auth.setExplicitSessionOrg(jwt('org-b'), 'org-b', a)).toBe(false)
      expect(store).toEqual(before)
      expect(store['metasheet.explicitSessionOrg.v1']).toBeUndefined()
    } finally { storage.mockImplementation((k: string, v: string) => (store[k] = v)) }
  })

  it('ignores priming payloads for another tenant during an explicit session', () => {
    const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    const a = jwt('org-a') // made once: two tokens differ when the second changes between them
    auth.setToken(a)
    auth.setExplicitSessionOrg(jwt('org-b'), 'org-b', a)
    auth.primeSession({ data: { user: { id: 'actor', tenantId: 'org-a', roles: ['stale'] } } })
    expect(auth.getCurrentUser()).toBeNull()
    expect(store.user_roles).toBeUndefined()
    expect(store.tenantId).toBe('org-a')
  })

  it.each(['jwt', 'ready'])('restores the original explicit session when the %s write fails', failure => {
    const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    const a = jwt('org-a')
    auth.setToken(a)
    expect(auth.setExplicitSessionOrg(a, 'org-a', a)).toBe(true)
    const before = { ...store }
    let failed = false
    ls.setItem.mockImplementation((key, value) => {
      if (!failed && ((failure === 'jwt' && key === 'jwt')
        || (failure === 'ready' && key === 'metasheet.explicitSessionOrg.v1' && JSON.parse(value).state === 'ready'))) {
        failed = true
        throw new Error('synthetic storage failure')
      }
      return (store[key] = value)
    })
    try {
      expect(auth.setExplicitSessionOrg(jwt('org-b'), 'org-b', a)).toBe(false)
      expect(failed).toBe(true)
      expect(JSON.stringify(store) === JSON.stringify(before)).toBe(true)
      expect(auth.buildAuthHeaders()['x-tenant-id']).toBe('org-a')
    } finally { ls.setItem.mockImplementation((key, value) => (store[key] = value)) }
  })

  it.each(['switch', 'login'])('does not overwrite a newer overlapping %s with the old transition', replacement => {
    const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    const a = jwt('org-a'), b = jwt('org-b'), c = jwt('org-c')
    auth.setToken(a)
    let replaced = false
    ls.setItem.mockImplementation((key, value) => {
      store[key] = value
      if (!replaced && key === 'auth_token' && value === b) {
        replaced = true
        if (replacement === 'switch') expect(auth.setExplicitSessionOrg(c, 'org-c', b)).toBe(true)
        else auth.setToken(c)
      }
      return value
    })
    try {
      expect(auth.setExplicitSessionOrg(b, 'org-b', a)).toBe(false)
      expect(replaced).toBe(true)
      expect(store.auth_token === c && store.jwt === c).toBe(true)
      expect(auth.buildAuthHeaders()['x-tenant-id']).toBe('org-c')
    } finally { ls.setItem.mockImplementation((key, value) => (store[key] = value)) }
  })

  it('keeps requests blocked when token rollback storage also fails', () => {
    const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    const a = jwt('org-a'), b = jwt('org-b')
    auth.setToken(a)
    let failed = false
    ls.setItem.mockImplementation((key, value) => {
      if (key === 'jwt' && value === b) { failed = true; throw new Error('synthetic write failure') }
      if (failed && key === 'auth_token' && value === a) throw new Error('synthetic rollback failure')
      return (store[key] = value)
    })
    try {
      expect(auth.setExplicitSessionOrg(b, 'org-b', a)).toBe(false)
      expect(failed).toBe(true)
      expect(() => auth.buildAuthHeaders()).toThrow('SESSION_ORG_REAUTH_REQUIRED')
      expect(JSON.parse(store['metasheet.explicitSessionOrg.v1']).state).toBe('changing')
    } finally { ls.setItem.mockImplementation((key, value) => (store[key] = value)) }
  })

  // Model another realm's completed storage writes without this realm's auth
  // notifications. Real two-tab browser validation is a separate gate.
  function externalSession(token: string, epoch: string) {
    const payload = JSON.parse(atob(token.split('.')[1]))
    store.auth_token = token
    store.jwt = token
    store['metasheet.explicitSessionOrg.v1'] = JSON.stringify({ state: 'ready', token,
      actor: payload.userId, tenantId: payload.tenantId, exp: payload.exp, epoch })
  }

  it('deduplicates explicit storage notifications and releases its scoped listener', () => {
    const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    auth.setToken(jwt('org-a'))
    auth.primeSession({ data: { user: { id: 'actor', tenantId: 'org-a' } } })
    const scope = effectScope()
    scope.run(() => { useAuth(); useAuth() })
    const changed = vi.fn()
    const unsubscribe = onAuthPrincipalChange(changed)
    const dispatch = () => window.dispatchEvent(new StorageEvent('storage', {
      key: 'metasheet.explicitSessionOrg.v1', newValue: store['metasheet.explicitSessionOrg.v1'],
    }))
    try {
      externalSession(jwt('org-b'), 'external-b')
      dispatch()
      expect(changed).toHaveBeenCalledTimes(1)
      expect(auth.getCurrentUser()).toBeNull()
      dispatch()
      expect(changed).toHaveBeenCalledTimes(1)
      scope.stop()
      externalSession(jwt('org-a'), 'external-a2')
      dispatch()
      expect(changed).toHaveBeenCalledTimes(1)
    } finally { scope.stop(); unsubscribe() }
  })

  it('does not return an old cached user before the explicit storage event arrives', () => {
    const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    auth.setToken(jwt('org-a'))
    auth.primeSession({ data: { user: { id: 'actor', tenantId: 'org-a' } } })
    externalSession(jwt('org-b'), 'external-b')
    expect(auth.getCurrentUser() === null).toBe(true)
    expect(store.tenantId).toBe('org-a')
  })

  it('rejects a late bootstrap after an unobserved external A-B-A epoch change', async () => {
    const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    const a = jwt('org-a')
    auth.setToken(a)
    auth.setExplicitSessionOrg(a, 'org-a', a)
    let finish!: (value: unknown) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise(resolve => { finish = resolve })))
    const pending = auth.bootstrapSession(true)
    externalSession(jwt('org-b'), 'external-b')
    externalSession(a, 'external-a2')
    finish({ ok: true, status: 200, json: async () => ({ data: { user: { id: 'actor', tenantId: 'org-a', roles: ['old'] } } }) })
    expect((await pending).ok).toBe(false)
    expect(auth.getCurrentUser()).toBeNull()
    expect(store.user_roles).toBeUndefined()
  })

  it('does not let an old bootstrap overwrite an explicit switch or its login hint', async () => {
    const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    const originalToken = jwt('org-a')
    auth.setToken(originalToken)
    let resolve!: (value: unknown) => void
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => new Promise(done => { resolve = done })))
    const pending = auth.bootstrapSession(true)
    expect(auth.setExplicitSessionOrg(jwt('org-b'), 'org-b', originalToken)).toBe(true)
    resolve({ ok: true, status: 200, json: async () => ({ data: { user: { id: 'actor', tenantId: 'org-a', roles: ['stale'] } } }) })
    expect((await pending).ok).toBe(false)
    expect(auth.getCurrentUser()).toBeNull()
    expect(store.user_roles).toBeUndefined()
    expect(auth.buildAuthHeaders()['x-tenant-id']).toBe('org-b')
  })

  it('does not evict the new bootstrap promise when the old organization response settles', async () => {
    const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: Math.floor(Date.now() / 1000) + 60 }))}.signature`
    const auth = useAuth()
    const a = jwt('org-a')
    auth.setToken(a)
    const pending: Array<(value: unknown) => void> = []
    const fetchMock = vi.fn().mockImplementation(() => new Promise(done => pending.push(done)))
    vi.stubGlobal('fetch', fetchMock)
    const old = auth.bootstrapSession()
    expect(auth.setExplicitSessionOrg(jwt('org-b'), 'org-b', a)).toBe(true)
    const current = auth.bootstrapSession()
    pending[0]({ ok: true, status: 200, json: async () => ({}) })
    expect((await old).ok).toBe(false)
    const concurrent = auth.bootstrapSession()
    const calls = fetchMock.mock.calls.length
    for (const resolve of pending.slice(1)) resolve({ ok: true, status: 200,
      json: async () => ({ data: { user: { id: 'actor', tenantId: 'org-b' } } }) })
    await Promise.all([current, concurrent])
    expect(calls).toBe(2)
    expect(store.tenantId).toBe('org-a')
  })

  it('refreshes dev token and stores aliases', async () => {
    store.tenantId = 'tenant_42'
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ token: 'dev-jwt-token' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const { refreshDevToken, getToken, buildAuthHeaders } = useAuth()
    await expect(refreshDevToken()).resolves.toBe('dev-jwt-token')

    expect(store.auth_token).toBe('dev-jwt-token')
    expect(store.jwt).toBe('dev-jwt-token')
    expect(store.devToken).toBe('dev-jwt-token')
    expect(store.tenantId).toBe('tenant_42')
    expect(store.workspaceId).toBe('tenant_42')
    expect(getToken()).toBe('dev-jwt-token')
    expect(buildAuthHeaders()['x-tenant-id']).toBe('tenant_42')
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('tenantId=tenant_42'))
  })

  describe('when the same employee scans again during a session lookup', () => {
    const employee = { id: 'synthetic-employee', name: 'Current profile' }

    function deferred<T>() {
      let finish!: (value: T) => void
      const promise = new Promise<T>(resolve => { finish = resolve })
      return { promise, finish }
    }

    function signInAgain(token: string) {
      const auth = useAuth()
      auth.setToken(token)
      auth.primeSession({ data: { user: employee } })
    }

    it('preserves a same-employee token renewed in another tab after a late 401', async () => {
      const jwt = (issuedAt: number) => `header.${btoa(JSON.stringify({ sub: employee.id, iat: issuedAt }))}.signature`
      const oldToken = jwt(1)
      const renewedToken = jwt(2)
      const oldRead = deferred<Response>()
      const fetchMock = vi.fn()
        .mockReturnValueOnce(oldRead.promise)
        .mockResolvedValue(new Response(null, { status: 401 }))
      vi.stubGlobal('fetch', fetchMock)
      const auth = useAuth()
      auth.setToken(oldToken)
      const principal = getAuthPrincipalKey()
      const lookup = auth.bootstrapSession()

      // Another document updates shared storage without resetting this document's bootstrap.
      localStorage.setItem('auth_token', renewedToken)
      localStorage.setItem('jwt', renewedToken)
      expect(renewedToken).not.toBe(oldToken)
      expect(principal).toBe(`sub:${employee.id}`)
      expect(getAuthPrincipalKey()).toBe(principal)
      oldRead.finish(new Response(null, { status: 401 }))
      const result = await lookup

      expect(auth.getToken()).toBe(renewedToken)
      expect(localStorage.getItem('auth_token')).toBe(renewedToken)
      expect(localStorage.getItem('jwt')).toBe(renewedToken)
      expect(result).toEqual({ ok: false, status: 0, payload: null })
      expect(fetchMock).toHaveBeenCalledOnce()
    })

    it.each([401, 200])('retains the new sign-in after the old lookup returns %s', async status => {
      const oldRead = deferred<Response>()
      const fetchMock = vi.fn().mockReturnValueOnce(oldRead.promise)
      vi.stubGlobal('fetch', fetchMock)
      const auth = useAuth()
      auth.setToken('first-scan')
      const lookup = auth.bootstrapSession()
      signInAgain('second-scan')
      oldRead.finish(Response.json({ data: { user: { ...employee, name: 'Earlier profile' } } }, { status }))
      await lookup

      expect(auth.getToken()).toBe('second-scan')
      expect(auth.getCurrentUser()).toEqual(employee)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('ignores the earlier response body if the new scan reuses the same token', async () => {
      const body = deferred<unknown>()
      const json = vi.fn(() => body.promise)
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json }))
      const auth = useAuth()
      auth.setToken('same-session')
      const lookup = auth.bootstrapSession()
      await vi.waitFor(() => expect(json).toHaveBeenCalledOnce())
      signInAgain('same-session')
      body.finish({ data: { user: { ...employee, name: 'Earlier profile' } } })
      await lookup

      expect(auth.getToken()).toBe('same-session')
      expect(auth.getCurrentUser()).toEqual(employee)
    })

    it('resolves a pending development sign-in with the employee session installed in the meantime', async () => {
      const oldRefresh = deferred<Response>()
      const fetchMock = vi.fn().mockReturnValueOnce(oldRefresh.promise)
      vi.stubGlobal('fetch', fetchMock)
      const auth = useAuth()
      const pending = auth.ensureToken()
      expect(new URL(fetchMock.mock.calls[0][0]).pathname).toBe('/api/auth/dev-token')
      signInAgain('second-scan')
      oldRefresh.finish(Response.json({ token: 'earlier-dev-session' }))

      expect(await pending).toBe('second-scan')
      expect(auth.getCurrentUser()).toEqual(employee)
      expect(store.devToken).toBeUndefined()
      expect(fetchMock).toHaveBeenCalledOnce()
    })

    it('discards a pending development fallback after a new sign-in', async () => {
      const oldRefresh = deferred<Response>()
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockReturnValueOnce(oldRefresh.promise)
      vi.stubGlobal('fetch', fetchMock)
      const auth = useAuth()
      auth.setToken('first-scan')
      const lookup = auth.bootstrapSession()
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
      expect(new URL(fetchMock.mock.calls[1][0]).pathname).toBe('/api/auth/dev-token')
      signInAgain('second-scan')
      oldRefresh.finish(Response.json({ token: 'earlier-dev-session' }))
      await lookup

      expect(auth.getToken()).toBe('second-scan')
      expect(auth.getCurrentUser()).toEqual(employee)
      expect(store.devToken).toBeUndefined()
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })
  })

  it('retries the current dev session with its refreshed token and caches the verified user', async () => {
    const auth = useAuth()
    auth.setToken('expired-dev-session')
    const user = { id: 'synthetic-employee', roles: ['user'], permissions: ['approvals:read'] }
    const payload = { data: { user } }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ token: 'refreshed-dev-session' }))
      .mockResolvedValueOnce(Response.json(payload))
    vi.stubGlobal('fetch', fetchMock)

    const verified = await auth.bootstrapSession()
    expect(verified).toEqual({ ok: true, status: 200, payload })
    expect(auth.getToken()).toBe('refreshed-dev-session')
    expect(auth.getCurrentUser()).toEqual(user)
    expect(await auth.getCurrentUserId()).toBe(user.id)
    expect(auth.getAccessSnapshot().permissions).toEqual(user.permissions)
    expect(await auth.bootstrapSession()).toBe(verified)

    const calls = fetchMock.mock.calls.map(([url, init]) => [
      new URL(String(url)).pathname, new Headers(init?.headers).get('Authorization'),
    ])
    expect(calls).toEqual([
      ['/api/auth/me', 'Bearer expired-dev-session'],
      ['/api/auth/dev-token', null],
      ['/api/auth/me', 'Bearer refreshed-dev-session'],
    ])
  })

  it('loads the newly selected employee without returning the previous cached user during the read', async () => {
    const auth = useAuth()
    auth.setToken('employee-a-session')
    auth.primeSession({ data: { user: { id: 'employee-a' } } })
    expect(auth.getCurrentUser()?.id).toBe('employee-a')
    // Model another tab changing the ordinary login before this tab receives a storage event.
    store.auth_token = 'employee-b-session'
    store.jwt = 'employee-b-session'
    let finish!: (response: Response) => void
    const pending = new Promise<Response>(resolve => { finish = resolve })
    const fetchMock = vi.fn().mockReturnValue(pending)
    vi.stubGlobal('fetch', fetchMock)

    expect(auth.getCurrentUser()).toBeNull()
    const currentUserId = auth.getCurrentUserId()
    expect(auth.getCurrentUser()).toBeNull()
    finish(Response.json({ data: { user: { id: 'employee-b' } } }))
    expect(await currentUserId).toBe('employee-b')
    expect(auth.getCurrentUser()?.id).toBe('employee-b')
    expect(await auth.getCurrentUserId()).toBe('employee-b')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(new Headers(fetchMock.mock.calls[0][1].headers).get('Authorization')).toBe('Bearer employee-b-session')
  })

  it('derives admin access from token payload and stored permissions', () => {
    const payload = {
      email: 'admin@example.com',
      role: 'admin',
      perms: ['roles:write'],
    }
    const token = `header.${btoa(JSON.stringify(payload))}.sig`
    store.jwt = token
    store.user_permissions = JSON.stringify(['permissions:write'])
    store.user_roles = JSON.stringify(['admin'])

    const { getAccessSnapshot, hasAdminAccess, hasPermission } = useAuth()
    const snapshot = getAccessSnapshot()

    expect(snapshot.email).toBe('admin@example.com')
    expect(snapshot.roles).toContain('admin')
    expect(snapshot.permissions).toContain('permissions:write')
    expect(snapshot.isAdmin).toBe(true)
    expect(hasPermission('roles:read')).toBe(true)
    expect(hasAdminAccess()).toBe(false)
  })

  it('does not promote ordinary write codes to platform admin', () => {
    const { getAccessSnapshot, hasAdminAccess, hasPermission } = useAuth()

    store.user_permissions = JSON.stringify(['users:write'])
    expect(getAccessSnapshot().isAdmin).toBe(false)
    expect(hasAdminAccess()).toBe(false)
    expect(hasPermission('users:read')).toBe(true)
    expect(hasPermission('users:write')).toBe(true)
    expect(hasPermission('roles:read')).toBe(false)

    store.user_permissions = JSON.stringify(['roles:write'])
    expect(hasAdminAccess()).toBe(false)
    expect(hasPermission('roles:read')).toBe(true)
    expect(hasPermission('attendance:read')).toBe(false)

    store.user_permissions = JSON.stringify(['permissions:write'])
    expect(hasAdminAccess()).toBe(false)
    expect(hasPermission('permissions:read')).toBe(true)

    store.user_roles = JSON.stringify(['admin'])
    store.user_permissions = JSON.stringify(['*:*'])
    expect(getAccessSnapshot().isAdmin).toBe(true)
    expect(hasPermission('attendance:read')).toBe(true)
    expect(hasAdminAccess()).toBe(false)

    store.user_roles = JSON.stringify([])
    store.user_permissions = JSON.stringify(['*:*'])
    expect(getAccessSnapshot().isAdmin).toBe(true)
    expect(hasPermission('roles:read')).toBe(true)
    expect(hasAdminAccess()).toBe(false)

    store.user_permissions = JSON.stringify(['admin:all'])
    expect(getAccessSnapshot().isAdmin).toBe(true)
    expect(hasPermission('stock-prep:read')).toBe(true)
    expect(hasAdminAccess()).toBe(false)
  })

  it('matches integration permissions with backend-compatible hierarchy', () => {
    store.user_permissions = JSON.stringify(['integration:write'])
    const { hasPermission } = useAuth()

    expect(hasPermission('integration:read')).toBe(true)
    expect(hasPermission('integration:write')).toBe(true)
    expect(hasPermission('integration:admin')).toBe(false)
    expect(hasPermission('attendance:read')).toBe(false)
  })

  it('allows resource admin and role admin permissions through the shared helper', () => {
    store.user_permissions = JSON.stringify(['integration:admin'])
    const { hasPermission, clearStoredUserSnapshot } = useAuth()

    expect(hasPermission('integration:read')).toBe(true)
    expect(hasPermission('integration:write')).toBe(true)
    expect(hasPermission('integration:admin')).toBe(true)

    clearStoredUserSnapshot()
    store.user_roles = JSON.stringify(['admin'])

    expect(hasPermission('integration:write')).toBe(true)
  })

  it('bootstraps session only once for the same token and reuses the cached payload', async () => {
    store.jwt = 'stable-token'
    store.tenantId = 'tenant_42'
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          user: {
            email: 'alpha@example.com',
            role: 'admin',
            permissions: ['users:write'],
          },
          features: {
            attendance: true,
            workflow: false,
            attendanceAdmin: true,
            attendanceImport: false,
            mode: 'attendance',
          },
        },
      }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const { bootstrapSession, getAccessSnapshot } = useAuth()
    const first = await bootstrapSession()
    const second = await bootstrapSession()

    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      headers: expect.objectContaining({
        Authorization: 'Bearer stable-token',
        'x-tenant-id': 'tenant_42',
      }),
    })
    expect(getAccessSnapshot().roles).toContain('admin')
    expect(getAccessSnapshot().permissions).toContain('users:write')
    expect(store.user_roles).toBe(JSON.stringify(['admin']))
  })

  // The shell's account trigger shows a person's NAME. The server signs no name into the token, so
  // the snapshot reads it from the session this tab loaded; these cases pin whose name that can be.
  describe('display name in the access snapshot', () => {
    function tokenFor(claims: Record<string, unknown>): string {
      return `header.${btoa(JSON.stringify(claims))}.sig`
    }
    const tokenA = tokenFor({ userId: 'u-a', email: 'user.a@example.test' })
    const tokenB = tokenFor({ userId: 'u-b', email: 'user.b@example.test' })

    it('is empty until this tab has a session, and is the session user\'s name afterwards', () => {
      const auth = useAuth()
      auth.setToken(tokenA)
      expect(auth.getAccessSnapshot().name).toBe('')

      auth.primeSession({ success: true, data: { user: { id: 'u-a', name: '  示例用户  ', email: 'other@example.test' } } })

      const snapshot = auth.getAccessSnapshot()
      expect(snapshot.name).toBe('示例用户')
      // The e-mail is still the token's claim: the two fields have different sources.
      expect(snapshot.email).toBe('user.a@example.test')
    })

    it('refreshes the account display across tabs, on same-person changes and after sign-out', async () => {
      const scope = effectScope()
      const auth = scope.run(() => useAuth())!
      try {
        const display = computed(() => {
          void auth.accountDisplayChange?.value
          const { name, email } = auth.getAccessSnapshot()
          return [name, email]
        })
        auth.setToken(tokenA)
        auth.primeSession({ data: { user: { id: 'u-a', name: '甲' } } })
        expect(display.value).toEqual(['甲', 'user.a@example.test'])
        store.auth_token = store.jwt = tokenB
        window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
        expect(display.value).toEqual(['', 'user.b@example.test'])
        const read = (name: string) => Response.json({ data: { user: { id: 'u-b', name } } })
        const fetch = vi.fn().mockResolvedValueOnce(read('乙')).mockResolvedValueOnce(read('丙'))
        vi.stubGlobal('fetch', fetch)
        await auth.bootstrapSession()
        expect(display.value).toEqual(['乙', 'user.b@example.test'])
        await auth.bootstrapSession(true)
        expect(display.value).toEqual(['丙', 'user.b@example.test'])
        auth.primeSession({ data: { user: { id: 'u-b', name: '丁' } } })
        expect(display.value).toEqual(['丁', 'user.b@example.test'])
        auth.clearToken()
        expect(display.value).toEqual(['', ''])
        expect(fetch).toHaveBeenCalledTimes(2)
      } finally {
        scope.stop()
      }
    })

    it('comes from /api/auth/me when the session is loaded from the server', async () => {
      const auth = useAuth()
      auth.setToken(tokenA)
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
        Response.json({ success: true, data: { user: { id: 'u-a', name: '示例用户', permissions: [] }, features: {} } }),
      ))

      expect(auth.getAccessSnapshot().name).toBe('')
      await auth.bootstrapSession()

      expect(auth.getAccessSnapshot().name).toBe('示例用户')
    })

    it('never names the previous person once the token in storage belongs to someone else', () => {
      const auth = useAuth()
      auth.setToken(tokenA)
      auth.primeSession({ success: true, data: { user: { id: 'u-a', name: '示例用户甲' } } })
      expect(auth.getAccessSnapshot().name).toBe('示例用户甲')

      // Another tab signed in as someone else: storage changed, this tab was told nothing.
      store.auth_token = tokenB
      store.jwt = tokenB

      const snapshot = auth.getAccessSnapshot()
      expect(snapshot.email).toBe('user.b@example.test')
      expect(snapshot.name).toBe('')
    })

    it('is dropped by a sign-in as someone else and by a sign-out', () => {
      const auth = useAuth()
      auth.setToken(tokenA)
      auth.primeSession({ success: true, data: { user: { id: 'u-a', name: '示例用户甲' } } })

      auth.setToken(tokenB)
      expect(auth.getAccessSnapshot().name).toBe('')
      auth.primeSession({ success: true, data: { user: { id: 'u-b', name: '示例用户乙' } } })
      expect(auth.getAccessSnapshot().name).toBe('示例用户乙')

      auth.clearToken()
      expect(auth.getAccessSnapshot().name).toBe('')
    })

    it('is empty for a session read that failed, whatever its body says', async () => {
      const auth = useAuth()
      auth.setToken(tokenA)
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
        Response.json({ success: false, data: { user: { id: 'u-a', name: '示例用户' } } }, { status: 500 }),
      ))

      const session = await auth.bootstrapSession()

      expect(session.ok).toBe(false)
      expect(auth.getAccessSnapshot().name).toBe('')
    })

    it('is empty when the session user has no usable name', () => {
      const auth = useAuth()
      for (const name of [undefined, null, '', '   ', 42, { first: '示例' }, ['示例']]) {
        auth.setToken(tokenA)
        auth.primeSession({ success: true, data: { user: { id: 'u-a', name } } })
        expect(auth.getAccessSnapshot().name, JSON.stringify(name)).toBe('')
      }
      auth.setToken(tokenA)
      auth.primeSession({ success: true, data: { user: null } })
      expect(auth.getAccessSnapshot().name).toBe('')
      auth.setToken(tokenA)
      auth.primeSession(null)
      expect(auth.getAccessSnapshot().name).toBe('')
    })

    it('costs nothing unless it is read: a permission check does no more storage reads than a bare snapshot', () => {
      // `hasPermission()` builds a snapshot per check, and views call it in loops. Resolving the
      // name means comparing the cached session with the token in storage; that work must happen
      // only for a caller that actually reads `name`.
      const auth = useAuth()
      auth.setToken(tokenA)
      auth.primeSession({ success: true, data: { user: { id: 'u-a', name: '示例用户' } } })
      const readsDuring = (work: () => void): number => {
        ls.getItem.mockClear()
        work()
        return ls.getItem.mock.calls.length
      }

      const bareSnapshot = readsDuring(() => { auth.getAccessSnapshot() })
      const permissionCheck = readsDuring(() => { auth.hasPermission('approvals:read') })
      const snapshotAndName = readsDuring(() => { expect(auth.getAccessSnapshot().name).toBe('示例用户') })

      // Reading the name is visible to this counter at all...
      expect(snapshotAndName).toBeGreaterThan(bareSnapshot)
      // ...and a permission check does not pay for it.
      expect(permissionCheck).toBe(bareSnapshot)
    })

    it('is held in memory only: a name is never written to storage', async () => {
      const auth = useAuth()
      auth.setToken(tokenA)
      auth.primeSession({ success: true, data: { user: { id: 'u-a', name: '示例用户甲', role: 'user', permissions: ['approvals:read'] } } })
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
        Response.json({ success: true, data: { user: { id: 'u-a', name: '示例用户甲', role: 'user', permissions: ['approvals:read'] } } }),
      ))
      await auth.bootstrapSession(true)
      expect(auth.getAccessSnapshot().name).toBe('示例用户甲')

      // The permission snapshot IS persisted, so the store is not simply empty.
      expect(store.user_permissions).toBe(JSON.stringify(['approvals:read']))
      expect(JSON.stringify(store)).not.toContain('示例用户甲')
      const session: string[] = []
      for (let i = 0; i < sessionStorage.length; i += 1) {
        session.push(String(sessionStorage.getItem(sessionStorage.key(i) ?? '')))
      }
      expect(session.join('\n')).not.toContain('示例用户甲')
    })
  })

  describe('getCurrentUserId with revalidate', () => {
    let fetchMock: ReturnType<typeof vi.fn>
    const okSession = (id: string) => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: { user: { id } } }),
    })

    beforeEach(async () => {
      store.auth_token = 'token-a'
      store.jwt = 'token-a'
      fetchMock = vi.fn().mockResolvedValue(okSession('user-a'))
      vi.stubGlobal('fetch', fetchMock)
      const session = await useAuth().bootstrapSession()
      expect(session.ok).toBe(true)
      expect(useAuth().getCurrentUser()?.id).toBe('user-a')
      fetchMock.mockClear()
    })

    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it('reuses the current user without a request when the stored sign-in is unchanged', async () => {
      expect(await useAuth().getCurrentUserId(false, { revalidate: true })).toBe('user-a')
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('reads the new user with the new bearer token after both stored aliases change silently', async () => {
      ls.setItem('auth_token', 'token-b')
      ls.setItem('jwt', 'token-b')
      fetchMock.mockResolvedValue(okSession('user-b'))

      expect(await useAuth().getCurrentUserId(false, { revalidate: true })).toBe('user-b')
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/api/auth/me'), {
        headers: expect.objectContaining({ Authorization: 'Bearer token-b' }),
      })
    })

    it('keeps the current user and token without a request when fetch would reject', async () => {
      fetchMock.mockRejectedValue(new Error('offline'))

      expect(await useAuth().getCurrentUserId(false, { revalidate: true })).toBe('user-a')
      expect(fetchMock).not.toHaveBeenCalled()
      expect(ls.getItem('auth_token')).toBe('token-a')
      expect(ls.getItem('jwt')).toBe('token-a')
    })
  })

  describe('getCurrentUserId with revalidate when reads overlap', () => {
    const previousToken = 'previous-sign-in'
    const currentToken = 'current-sign-in'

    function storeSignIn(token: string) {
      ls.setItem('auth_token', token)
      ls.setItem('jwt', token)
    }

    function userResponse(id: string, status = 200, roles: string[] = []) {
      return new Response(JSON.stringify({ data: { user: { id, roles } } }), { status })
    }

    function holdUserResponse(id: string, roles: string[] = []) {
      let release!: () => void
      const wait = new Promise<void>((resolve) => { release = resolve })
      return { response: wait.then(() => userResponse(id, 200, roles)), release }
    }

    function stubSessionReads(previous = previousToken, current = currentToken) {
      const previousRead = vi.fn(async () => userResponse('previous-user', 200, ['admin']))
      const currentRead = vi.fn(async () => userResponse('current-user', 200, ['user']))
      const me = vi.fn((authorization: string | null) => {
        if (authorization === `Bearer ${previous}`) return previousRead()
        if (authorization === `Bearer ${current}`) return currentRead()
        throw new Error('Unexpected current-user bearer')
      })
      const request = vi.fn(async (url: string, init?: RequestInit) => {
        if (!url.endsWith('/api/auth/me')) return new Response(null, { status: 404 })
        return me(new Headers(init?.headers).get('Authorization'))
      })
      vi.stubGlobal('fetch', request)
      return { me, previousRead, currentRead, request }
    }

    async function bootstrapPrevious(token = previousToken) {
      storeSignIn(token)
      expect(await useAuth().bootstrapSession()).toMatchObject({
        ok: true, payload: { data: { user: { id: 'previous-user' } } },
      })
    }

    afterEach(() => {
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    })

    it.each(['focus refresh', 'plain bootstrap'] as const)('reads the new user while a %s is pending', async (source) => {
      const { me, currentRead } = stubSessionReads()
      await bootstrapPrevious()
      me.mockClear()
      storeSignIn(currentToken)
      const held = holdUserResponse('current-user')
      currentRead.mockReturnValueOnce(held.response)
      const bearer = `Bearer ${currentToken}`
      let pending: Promise<unknown> | undefined
      let id: Promise<string | null>
      try {
        if (source === 'focus refresh') {
          vi.spyOn(Date, 'now').mockReturnValue(nextFocusTime())
          installPermissionSnapshotRefresh()
          window.dispatchEvent(new Event('focus'))
        } else {
          pending = useAuth().bootstrapSession()
        }
        expect(me.mock.calls).toEqual([[bearer]])
        id = useAuth().getCurrentUserId(false, { revalidate: true })
      } finally {
        held.release()
        await pending
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      expect(await id).toBe('current-user')
      expect(me.mock.calls).toEqual([[bearer], [bearer]])
    })

    it.each(['different-subject', 'shared-subject'])('reads the new user after the old response arrives last with %s', async (sub) => {
      const tokenFor = (subject: string, userId: string) => `header.${btoa(JSON.stringify({ sub: subject, userId }))}.sig`
      const previous = tokenFor('shared-subject', 'previous-user')
      const current = tokenFor(sub, 'current-user')
      const third = tokenFor('third-subject', 'third-user')
      const { me, previousRead } = stubSessionReads(previous, current)
      await bootstrapPrevious(previous)
      me.mockClear()
      const held = holdUserResponse('previous-user', ['admin'])
      previousRead.mockReturnValueOnce(held.response)
      const auth = useAuth()
      const previousBootstrap = auth.bootstrapSession(true)
      try {
        expect(me.mock.calls).toEqual([[`Bearer ${previous}`]])
        storeSignIn(current)
        expect(await auth.bootstrapSession()).toMatchObject({ ok: true, payload: { data: { user: { id: 'current-user' } } } })
      } finally {
        held.release()
        await previousBootstrap
      }
      expect(await previousBootstrap).toEqual({ ok: false, status: 0, payload: null })
      expect(auth.getCurrentUser()).toMatchObject({ id: 'current-user', roles: ['user'] })
      expect(await auth.getCurrentUserId()).toBe('current-user')
      expect(JSON.parse(ls.getItem('user_roles')!)).toEqual(['user'])

      expect(await auth.getCurrentUserId(false, { revalidate: true })).toBe('current-user')
      expect(me.mock.calls).toEqual([[`Bearer ${previous}`], [`Bearer ${current}`]])

      storeSignIn(third)
      me.mockImplementationOnce(async () => userResponse('third-user', 200, ['viewer']))
      expect(await auth.getCurrentUserId(false, { revalidate: true })).toBe('third-user')
      expect(me.mock.calls).toEqual([[`Bearer ${previous}`], [`Bearer ${current}`], [`Bearer ${third}`]])
    })

    it.each(['network', 502, 401] as const)('keeps the new sign-in usable when its current-user read fails with %s', async (failure) => {
      const { currentRead } = stubSessionReads()
      await bootstrapPrevious()
      storeSignIn(currentToken)
      if (failure === 'network') currentRead.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      else currentRead.mockResolvedValueOnce(userResponse('previous-user', failure))

      const auth = useAuth()
      expect(await auth.getCurrentUserId(false, { revalidate: true })).toBeNull()
      expect(currentRead).toHaveBeenCalledTimes(1)
      expect(ls.getItem('auth_token')).toBe(currentToken)
      expect(ls.getItem('jwt')).toBe(currentToken)
      expect((await auth.bootstrapSession()).ok).toBe(true)
    })

    it('uses the user primed at sign-in without a request', async () => {
      const { request } = stubSessionReads()
      const auth = useAuth()
      auth.setToken(currentToken)
      auth.primeSession({ data: { user: { id: 'current-user' } } })
      expect(await auth.getCurrentUserId(false, { revalidate: true })).toBe('current-user')
      expect(request).not.toHaveBeenCalled()
    })

    it('reads again after an explicit session epoch changes under the same token', async () => {
      const claims = { userId: 'current-user', tenantId: 'org-test', exp: Math.floor(Date.now() / 1000) + 3600 }
      const token = `header.${btoa(JSON.stringify(claims)).replace(/=+$/, '')}.sig`
      const { me } = stubSessionReads(previousToken, token)
      externalSession(token, 'first-visit')
      const auth = useAuth()
      expect((await auth.bootstrapSession()).ok).toBe(true)
      me.mockClear()
      externalSession(token, 'next-visit')
      expect(await auth.getCurrentUserId(false, { revalidate: true })).toBe('current-user')
      expect(me.mock.calls).toEqual([[`Bearer ${token}`]])
    })
  })

  it.each([0, 503])('keeps the token and checks again after session status %s', async status => {
    const auth = useAuth()
    auth.setToken('existing-token')
    const fetchMock = vi.fn()
    if (status === 0) fetchMock.mockRejectedValueOnce(new TypeError('offline'))
    else fetchMock.mockResolvedValueOnce(Response.json({ success: false, code: 'AUTH_UNAVAILABLE' }, { status }))
    fetchMock.mockResolvedValueOnce(Response.json({ success: true }))
    vi.stubGlobal('fetch', fetchMock)

    expect(await auth.bootstrapSession()).toMatchObject({ ok: false, status })
    expect(auth.getToken()).toBe('existing-token')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await auth.bootstrapSession()).toMatchObject({ ok: true, status: 200 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('clears stale tokens when bootstrap session receives 401', async () => {
    store.auth_token = 'stale-token'
    store.user_roles = JSON.stringify(['admin'])
    store.user_permissions = JSON.stringify(['users:write'])

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ success: false, error: 'Invalid token' }),
    }))

    const { bootstrapSession, getToken, getAccessSnapshot } = useAuth()
    const result = await bootstrapSession()

    expect(result.ok).toBe(false)
    expect(result.status).toBe(401)
    expect(getToken()).toBeNull()
    expect(store.user_roles).toBeUndefined()
    expect(store.user_permissions).toBeUndefined()
    expect(getAccessSnapshot().roles).toEqual([])
  })

  /**
   * The inert half of the refresh design: `src/approvals/permissions.ts` already re-reads the
   * stored snapshot on `storage` / `focus`, but nothing rewrote that snapshot after boot, so a
   * tab left open could not see a permission granted while it was open. These pin the writer.
   */
  describe('permission snapshot refresh on window focus', () => {
    type FetchMock = ReturnType<typeof vi.fn>

    const flush = async () => {
      for (let i = 0; i < 20; i += 1) await Promise.resolve()
    }
    const meCalls = (fetchMock: FetchMock): number =>
      fetchMock.mock.calls.filter((call: unknown[]) => String(call[0]).includes('/api/auth/me')).length
    const focus = () => window.dispatchEvent(new Event('focus'))
    const okSession = (permissions: string[]) => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: { user: { id: 'u1', email: 'u1@example.com', role: 'user', permissions } },
      }),
    })

    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(nextFocusTime())
      installPermissionSnapshotRefresh()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('re-reads permissions from the server and tells the in-tab listeners', async () => {
      store.jwt = 'session-token'
      store.user_permissions = JSON.stringify(['stock-prep:read'])
      const fetchMock = vi.fn().mockResolvedValue(okSession(['stock-prep:read', 'stock-prep:write']))
      vi.stubGlobal('fetch', fetchMock)
      const announced: Array<string | null> = []
      const listener = (event: Event) => {
        const storageEvent = event as StorageEvent
        if (storageEvent.key === 'user_permissions') announced.push(storageEvent.newValue)
      }
      window.addEventListener('storage', listener)
      try {
        focus()
        await flush()

        expect(meCalls(fetchMock)).toBe(1)
        expect(JSON.parse(store.user_permissions)).toEqual(['stock-prep:read', 'stock-prep:write'])
        expect(useAuth().hasPermission('stock-prep:write')).toBe(true)
        // A same-document localStorage write emits no `storage` event of its own, so without the
        // re-emission the already-installed listeners would not see this until the NEXT focus.
        expect(announced).toEqual([JSON.stringify(['stock-prep:read', 'stock-prep:write'])])
      } finally {
        window.removeEventListener('storage', listener)
      }
    })

    it('makes at most one request per 60s interval however often the window is focused', async () => {
      store.jwt = 'session-token'
      const fetchMock = vi.fn().mockResolvedValue(okSession(['stock-prep:read']))
      vi.stubGlobal('fetch', fetchMock)
      // Requirement: several installs still mean one listener, hence one refresh.
      installPermissionSnapshotRefresh()
      installPermissionSnapshotRefresh()

      focus()
      await flush()
      expect(meCalls(fetchMock)).toBe(1)

      vi.advanceTimersByTime(59_999)
      focus()
      await flush()
      focus()
      await flush()

      expect(meCalls(fetchMock)).toBe(1)
    })

    it('refreshes again once the interval has elapsed', async () => {
      store.jwt = 'session-token'
      const fetchMock = vi.fn().mockResolvedValue(okSession(['stock-prep:read']))
      vi.stubGlobal('fetch', fetchMock)

      focus()
      await flush()
      expect(meCalls(fetchMock)).toBe(1)

      vi.advanceTimersByTime(60_000)
      focus()
      await flush()

      expect(meCalls(fetchMock)).toBe(2)
    })

    it('never requests, and never resets the session, when there is no token', async () => {
      store.user_permissions = JSON.stringify(['stock-prep:read'])
      const fetchMock = vi.fn().mockResolvedValue(okSession(['stock-prep:write']))
      vi.stubGlobal('fetch', fetchMock)
      const changed = vi.fn()
      const unsubscribe = onAuthPrincipalChange(changed)
      try {
        focus()
        await flush()

        expect(fetchMock).not.toHaveBeenCalled()
        // `bootstrapSession`'s no-token branch clears the stored snapshot and announces a
        // principal change. A background refresh must return before reaching it.
        expect(store.user_permissions).toBe(JSON.stringify(['stock-prep:read']))
        expect(changed).not.toHaveBeenCalled()
      } finally {
        unsubscribe()
      }
    })

    it('never requests while hidden, and a hidden focus does not consume the interval', async () => {
      store.jwt = 'session-token'
      const fetchMock = vi.fn().mockResolvedValue(okSession(['stock-prep:read']))
      vi.stubGlobal('fetch', fetchMock)
      let visibility = 'hidden'
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
      try {
        focus()
        await flush()
        expect(meCalls(fetchMock)).toBe(0)

        visibility = 'visible'
        focus()
        await flush()
        expect(meCalls(fetchMock)).toBe(1)
      } finally {
        Reflect.deleteProperty(document, 'visibilityState')
      }
    })

    it('keeps token, snapshot and cached session when the refresh answers 401', async () => {
      const auth = useAuth()
      auth.setToken('session-token')
      store.user_permissions = JSON.stringify(['stock-prep:read'])
      store.user_roles = JSON.stringify(['operator'])
      auth.primeSession({ success: true, data: { user: { id: 'u1', permissions: ['stock-prep:read'] } } })
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        json: async () => ({ success: false, error: 'Invalid token' }),
      })
      vi.stubGlobal('fetch', fetchMock)
      const changed = vi.fn()
      const unsubscribe = onAuthPrincipalChange(changed)
      try {
        focus()
        await flush()

        expect(meCalls(fetchMock)).toBe(1)
        // Today a mid-session 401 on this path could not happen at all; it must not start
        // signing people out now.
        expect(auth.getToken()).toBe('session-token')
        expect(store.user_permissions).toBe(JSON.stringify(['stock-prep:read']))
        expect(store.user_roles).toBe(JSON.stringify(['operator']))
        expect(changed).not.toHaveBeenCalled()

        // ...and the next route guard still sees the last good session, from cache: a poisoned
        // `sessionCache` would redirect the user to the login page on their next navigation.
        const session = await auth.bootstrapSession()
        expect(session.ok).toBe(true)
        expect(meCalls(fetchMock)).toBe(1)
      } finally {
        unsubscribe()
      }
    })

    it('does not start a second request while one is still unanswered', async () => {
      store.jwt = 'session-token'
      let finish!: (value: unknown) => void
      const fetchMock = vi.fn().mockImplementation(() => new Promise((resolve) => { finish = resolve }))
      vi.stubGlobal('fetch', fetchMock)
      try {
        focus()
        await flush()
        expect(meCalls(fetchMock)).toBe(1)

        // The interval has elapsed but the server has not answered: a slow server must not be
        // able to accumulate overlapping refreshes.
        vi.advanceTimersByTime(120_000)
        focus()
        await flush()

        expect(meCalls(fetchMock)).toBe(1)
      } finally {
        finish(okSession(['stock-prep:read']))
        await flush()
      }
    })
  })
  describe('stored tenant hint', () => {
    const tokenWith = (claims: Record<string, unknown>) =>
      `header.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600, ...claims }))}.signature`
    const sessionResponse = (user: Record<string, unknown>) => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: { user: { permissions: [], ...user } } }),
    })

    beforeEach(() => {
      vi.useRealTimers()
    })

    afterEach(() => {
      vi.unstubAllGlobals()
      window.history.replaceState({}, '', '/')
    })

    // The x-tenant-id header of a password login request, built by the real apiFetch.
    async function loginRequestTenant(): Promise<string | null> {
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, statusText: 'OK' })
      vi.stubGlobal('fetch', fetchMock)
      await apiFetch('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ identifier: 'u-1', password: 'synthetic' }),
        suppressUnauthorizedRedirect: true,
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      return (fetchMock.mock.calls[0]?.[1]?.headers as Headers).get('x-tenant-id')
    }

    it('T1 a claimless sign-in drops a stale stored hint, so no builder and no later login request sends it', async () => {
      store.tenantId = 'stale-org'
      store.workspaceId = 'stale-org'
      const auth = useAuth()
      auth.setToken(tokenWith({ userId: 'u-1' }))
      auth.primeSession({ success: true, data: { user: { id: 'u-1' } } })
      expect(store.tenantId).toBeUndefined()
      expect(store.workspaceId).toBeUndefined()
      expect(auth.buildAuthHeaders()['x-tenant-id']).toBeUndefined()
      expect(authHeaders()['x-tenant-id']).toBeUndefined()
      expect(await loginRequestTenant()).toBeNull()
    })

    // Without a membership read the client cannot tell these from a stale hint; the server decides.
    it.each([
      ['an org chosen by a multi-org user', 'tenantId', 'org-a'],
      ['a zero-membership default tenant', 'tenantId', 'default'],
      ['a platform admin working in another org', 'tenantId', 'org-x'],
      ['a hint stored only under workspaceId', 'workspaceId', 'org-w'],
    ])('T2 keeps %s through refresh and priming of a claimless session, with one request', async (_label, key, value) => {
      const auth = useAuth()
      auth.setToken(tokenWith({ userId: 'u-2' }))
      if (key === 'tenantId') {
        store.tenantId = value
        store.workspaceId = value
      } else {
        store.workspaceId = value
      }
      const before = { tenantId: store.tenantId, workspaceId: store.workspaceId }
      const fetchMock = vi.fn().mockResolvedValue(sessionResponse({ id: 'u-2' }))
      vi.stubGlobal('fetch', fetchMock)
      expect((await auth.bootstrapSession(true)).ok).toBe(true)
      auth.primeSession({ success: true, data: { user: { id: 'u-2' } } })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect({ tenantId: store.tenantId, workspaceId: store.workspaceId }).toEqual(before)
      expect(auth.buildAuthHeaders()['x-tenant-id']).toBe(value)
      expect(authHeaders()['x-tenant-id']).toBe(value)
    })

    // A tenantless user next to a claim-bearing token is ambiguous: a sparse sign-in response
    // (DingTalk, forced password change), a membership read that failed, or a refused claim.
    it.each([
      ['the sign-in response user', 'prime'],
      ['the session read', 'bootstrap'],
    ])('T3 keeps the hint a claim-bearing token stored when %s carries no tenant', async (_label, path) => {
      const auth = useAuth()
      auth.setToken(tokenWith({ userId: 'u-1', tenantId: 'org-a' }))
      expect(store.tenantId).toBe('org-a')
      if (path === 'prime') {
        auth.primeSession({ success: true, data: { user: { id: 'u-1' } } })
      } else {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sessionResponse({ id: 'u-1' })))
        expect((await auth.bootstrapSession(true)).ok).toBe(true)
      }
      expect(store.tenantId).toBe('org-a')
      expect(store.workspaceId).toBe('org-a')
      expect(auth.buildAuthHeaders()['x-tenant-id']).toBe('org-a')
      expect(authHeaders()['x-tenant-id']).toBe('org-a')
    })

    it('T4 a verified tenant from the session read replaces a different stored hint', async () => {
      const auth = useAuth()
      auth.setToken(tokenWith({ userId: 'u-1', tenantId: 'org-a' }))
      store.tenantId = 'stale-org'
      store.workspaceId = 'stale-org'
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sessionResponse({ id: 'u-1', tenantId: 'org-a' })))
      expect((await auth.bootstrapSession(true)).ok).toBe(true)
      expect(store.tenantId).toBe('org-a')
      expect(store.workspaceId).toBe('org-a')
    })

    it('T5 stores the URL hint when the sign-in token carries no tenant', () => {
      window.history.replaceState({}, '', '/login?tenantId=org-a')
      const auth = useAuth()
      auth.setToken(tokenWith({ userId: 'u-2' }))
      expect(store.tenantId).toBe('org-a')
      expect(store.workspaceId).toBe('org-a')
    })

    it('T6 priming stores the tenant of the sign-in response user', () => {
      const auth = useAuth()
      auth.setToken(tokenWith({ userId: 'u-1' }))
      auth.primeSession({ success: true, data: { user: { id: 'u-1', tenantId: 'org-a' } } })
      expect(store.tenantId).toBe('org-a')
      expect(store.workspaceId).toBe('org-a')
    })
  })
})
