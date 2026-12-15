import 'fake-indexeddb/auto'
import { effectScope, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseJwtPayload, readAuthSessionSignature } from '../src/composables/authPrincipal'
import { useAuth } from '../src/composables/useAuth'
import { useLocale } from '../src/composables/useLocale'
import * as sessionOrg from '../src/composables/useSessionOrg'
import { shellOrgSwitcherPage, useShellOrgSwitcher } from '../src/composables/useShellOrgSwitcher'
import { beginExplicitSessionOrgChange, EXPLICIT_SESSION_ORG_KEY, installExplicitSessionOrg } from '../src/utils/explicitSessionOrg'

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }))
vi.mock('../src/utils/api', () => ({
  // The global admin capability listener also handles auth storage events.
  apiFetch: (...args: Parameters<typeof import('../src/utils/api').apiFetch>) => args[0] === '/api/admin/access-capabilities'
    ? Promise.resolve({ ok: false, json: async () => null })
    : mocks.apiFetch(...args),
  getApiBase: () => '',
}))

let tokenExpiry: number
const jwt = (org: string) => `header.${btoa(JSON.stringify({ userId: 'actor', tenantId: org, exp: tokenExpiry }))}.signature`
const response = (data: unknown, ok = true) => ({ ok, json: async () => ({ success: ok, data }) })
let scopes: ReturnType<typeof effectScope>[] = []
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
async function waitForSwitchPost(orgId: string) {
  await vi.waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledWith('/api/auth/session-org',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ orgId }) })))
}
function session() {
  const scope = effectScope()
  scopes.push(scope)
  return scope.run(() => sessionOrg.useSessionOrg())!
}

describe('explicit session organization', () => {
  beforeEach(() => {
    localStorage.clear()
    mocks.apiFetch.mockReset()
    tokenExpiry = Math.floor(Date.now() / 1000) + 60
    useAuth().setToken(jwt('org-a'))
  })
  afterEach(() => { scopes.forEach(scope => scope.stop()); scopes = [] })

  it('commits a consistent explicit response without changing the stored login hint', async () => {
    mocks.apiFetch.mockResolvedValue(response({ token: jwt('org-b'), currentOrgId: 'org-b', user: { id: 'actor' } }))
    const state = session()
    expect(await state.switchSessionOrg('org-b')).toBe(true)
    expect(state.currentOrgId.value).toBe('org-b')
    expect(useAuth().getToken()).toBe(jwt('org-b'))
    expect(localStorage.getItem('tenantId')).toBe('org-a')
  })

  it.each(['', 'invalid'])('refuses a success payload with an invalid token (%s)', async token => {
    mocks.apiFetch.mockResolvedValue(response({ token, currentOrgId: 'org-b', user: { id: 'actor' } }))
    const state = session()
    expect(await state.switchSessionOrg('org-b')).toBe(false)
    expect(useAuth().getToken()).toBe(jwt('org-a'))
    expect(state.currentOrgId.value).toBeNull()
  })

  it('does not overwrite a new login when an old switch returns late', async () => {
    let resolve!: (value: unknown) => void
    mocks.apiFetch.mockImplementation(() => new Promise(done => { resolve = done }))
    const state = session()
    const pending = state.switchSessionOrg('org-b')
    await waitForSwitchPost('org-b')
    useAuth().setToken(jwt('org-c'))
    resolve(response({ token: jwt('org-b'), currentOrgId: 'org-b', user: { id: 'actor' } }))
    expect(await pending).toBe(false)
    expect(useAuth().getToken()).toBe(jwt('org-c'))
    expect(state.currentOrgId.value).toBeNull()
  })

  it('invalidates even a same-token auth-generation transition', async () => {
    let resolve!: (value: unknown) => void
    mocks.apiFetch.mockImplementation(() => new Promise(done => { resolve = done }))
    const state = session()
    const pending = state.switchSessionOrg('org-b')
    await waitForSwitchPost('org-b')
    useAuth().setToken(jwt('org-a'))
    resolve(response({ token: jwt('org-b'), currentOrgId: 'org-b', user: { id: 'actor' } }))
    expect(await pending).toBe(false)
    expect(useAuth().getToken()).toBe(jwt('org-a'))
  })

  it('refuses server denial and suppresses duplicate in-flight switches', async () => {
    let resolve!: (value: unknown) => void
    mocks.apiFetch.mockImplementation(() => new Promise(done => { resolve = done }))
    const state = session()
    const pending = state.switchSessionOrg('org-b')
    expect(await state.switchSessionOrg('org-c')).toBe(false)
    await waitForSwitchPost('org-b')
    resolve(response(null, false))
    expect(await pending).toBe(false)
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    expect(useAuth().getToken()).toBe(jwt('org-a'))
  })

  it('does not publish an old organization list after the session changes', async () => {
    let resolve!: (value: unknown) => void
    mocks.apiFetch.mockImplementation(() => new Promise(done => { resolve = done }))
    const state = session()
    const pending = state.loadSessionOrgs()
    await vi.waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(1))
    useAuth().setToken(jwt('org-b'))
    resolve(response({ orgs: ['org-a'], currentOrgId: 'org-a' }))
    await pending
    expect(state.orgs.value).toEqual([])
    expect(state.currentOrgId.value).toBeNull()
    expect(state.orgsLoaded.value).toBe(false)
  })

  it('marks the membership list loaded only after a valid reply for the current session', async () => {
    mocks.apiFetch.mockResolvedValue(response({ orgs: ['org-a', 'org-b'], currentOrgId: 'org-a' }))
    const state = session()
    expect(state.orgsLoaded.value).toBe(false)
    await state.loadSessionOrgs()
    expect(state.orgsLoaded.value).toBe(true)
  })

  it('clears orgsLoaded when the principal changes after a successful load', async () => {
    mocks.apiFetch.mockResolvedValue(response({ orgs: ['org-a', 'org-b'], currentOrgId: 'org-a' }))
    const state = session()
    await state.loadSessionOrgs()
    expect(state.orgsLoaded.value).toBe(true)
    useAuth().setToken(jwt('org-b'))
    expect(state.orgs.value).toEqual([])
    expect(state.orgsLoaded.value).toBe(false)
  })

  it('is not loaded while a reload is pending and stays not loaded when that reload fails', async () => {
    const second = deferred<ReturnType<typeof response>>()
    mocks.apiFetch
      .mockResolvedValueOnce(response({ orgs: ['org-a'], currentOrgId: 'org-a' }))
      .mockReturnValueOnce(second.promise)
    const state = session()
    await state.loadSessionOrgs()
    expect(state.orgsLoaded.value).toBe(true)
    const pending = state.loadSessionOrgs()
    expect(state.orgsLoaded.value).toBe(false)
    second.reject(new Error('offline'))
    await pending
    expect(state.orgsLoaded.value).toBe(false)
  })

  it('does not mark loaded from a reply superseded by a newer load', async () => {
    const first = deferred<ReturnType<typeof response>>()
    const second = deferred<ReturnType<typeof response>>()
    mocks.apiFetch.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const state = session()
    const earlier = state.loadSessionOrgs()
    const later = state.loadSessionOrgs()
    first.resolve(response({ orgs: ['org-a'], currentOrgId: 'org-a' }))
    await earlier
    expect(state.orgsLoaded.value).toBe(false)
    second.resolve(response({ orgs: ['org-a', 'org-b'], currentOrgId: null }))
    await later
    expect(state.orgsLoaded.value).toBe(true)
    expect(state.orgs.value).toEqual(['org-a', 'org-b'])
  })

  it('stays not loaded without a stored token and sends no request', async () => {
    localStorage.clear()
    const state = session()
    await state.loadSessionOrgs()
    expect(state.orgsLoaded.value).toBe(false)
    expect(mocks.apiFetch).not.toHaveBeenCalled()
  })

  it('stays not loaded after an invalid reply', async () => {
    mocks.apiFetch.mockResolvedValueOnce(response({}))
    const state = session()
    await state.loadSessionOrgs()
    expect(state.orgsLoaded.value).toBe(false)
    expect(state.errorMessage.value).toBe('SESSION_ORGS_UNAVAILABLE')
  })

  it('does not request memberships while the explicit session is changing', async () => {
    const state = session()
    expect(beginExplicitSessionOrgChange(jwt('org-a'))).not.toBeNull()
    await state.loadSessionOrgs()
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(state.orgs.value).toEqual([])
    expect(state.loading.value).toBe(false)
  })

  it('discards memberships read before the same token acquired a new session epoch', async () => {
    const state = session()
    const token = jwt('org-a')
    expect(useAuth().setExplicitSessionOrg(token, 'org-a', token)).toBe(true)
    const replied = deferred<ReturnType<typeof response>>()
    mocks.apiFetch.mockReturnValueOnce(replied.promise)
    const pending = state.loadSessionOrgs()
    await vi.waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledWith('/api/auth/session-orgs',
      expect.objectContaining({ suppressUnauthorizedRedirect: true })))
    const change = beginExplicitSessionOrgChange(token)!
    expect(installExplicitSessionOrg(token, 'org-a', parseJwtPayload(token)!, change)).toBe(true)
    replied.resolve(response({ orgs: ['org-a', 'org-b'], currentOrgId: 'org-a' }))
    await pending
    expect(state.orgs.value).toEqual([])
    expect(state.currentOrgId.value).toBeNull()
    expect(state.errorMessage.value).toBe('')
  })

  it.each([
    { firstReply: 'earlier', earlierAccepted: true, laterAccepted: true },
    { firstReply: 'later', earlierAccepted: true, laterAccepted: true },
    { firstReply: 'earlier', earlierAccepted: true, laterAccepted: false },
    { firstReply: 'later', earlierAccepted: true, laterAccepted: false },
    { firstReply: 'earlier', earlierAccepted: false, laterAccepted: true },
    { firstReply: 'later', earlierAccepted: false, laterAccepted: false },
  ])('only publishes the latest selection ($firstReply replies first, earlier=$earlierAccepted, later=$laterAccepted)', async ({ firstReply, earlierAccepted, laterAccepted }) => {
    const earlier = session()
    const later = session()
    const original = useAuth().getToken()
    const b = deferred<ReturnType<typeof response>>()
    const c = deferred<ReturnType<typeof response>>()
    mocks.apiFetch.mockReturnValueOnce(b.promise).mockReturnValueOnce(c.promise)
    const pendingB = earlier.switchSessionOrg('org-b')
    await waitForSwitchPost('org-b')
    const pendingC = later.switchSessionOrg('org-c')
    await waitForSwitchPost('org-c')

    async function completeEarlier() {
      b.resolve(earlierAccepted ? response({ currentOrgId: 'org-b', token: jwt('org-b') }) : response(null, false))
      expect(await pendingB).toBe(false)
      expect(earlier.currentOrgId.value).toBeNull()
      expect(earlier.errorMessage.value).toBe('')
    }
    async function completeLater() {
      c.resolve(laterAccepted ? response({ currentOrgId: 'org-c', token: jwt('org-c') }) : response(null, false))
      expect(await pendingC).toBe(laterAccepted)
    }
    if (firstReply === 'earlier') {
      await completeEarlier()
      expect(useAuth().getToken()).toBe(original)
      await completeLater()
    } else {
      await completeLater()
      await completeEarlier()
    }
    expect(useAuth().getToken()).toBe(laterAccepted ? jwt('org-c') : original)
    expect(later.currentOrgId.value).toBe(laterAccepted ? 'org-c' : null)
    expect(later.errorMessage.value).toBe(laterAccepted ? '' : 'SESSION_ORG_SWITCH_REFUSED')
  })

  it.each(['before POST', 'before publication'])('preserves the current session when shared intent storage is unavailable %s', async (when) => {
    const state = session()
    const original = readAuthSessionSignature()
    const replied = deferred<ReturnType<typeof response>>()
    mocks.apiFetch.mockReturnValueOnce(replied.promise)
    const inFlight = when === 'before publication' ? state.switchSessionOrg('org-b') : null
    if (inFlight) await waitForSwitchPost('org-b')
    const unavailable = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(() => {
      throw new DOMException('Synthetic storage refusal', 'InvalidStateError')
    })
    try {
      const pending = inFlight ?? state.switchSessionOrg('org-b')
      replied.resolve(response({ currentOrgId: 'org-b', token: jwt('org-b') }))
      expect(await pending).toBe(false)
      expect(mocks.apiFetch).toHaveBeenCalledTimes(inFlight ? 1 : 0)
      expect(readAuthSessionSignature()).toBe(original)
      expect(state.currentOrgId.value).toBeNull()
    } finally {
      unavailable.mockRestore()
    }
  })

  it.each(['after reservation write', 'before publication read', 'after session publication'])('reports the actual session when the intent transaction aborts %s', async (when) => {
    const state = session()
    const replied = deferred<ReturnType<typeof response>>()
    mocks.apiFetch.mockReturnValueOnce(replied.promise)
    const inFlight = when === 'after reservation write' ? null : state.switchSessionOrg('org-b')
    if (inFlight) await waitForSwitchPost('org-b')
    const originalGet = IDBObjectStore.prototype.get
    const aborted = deferred<void>()
    let orgAtAbort: string | null = null
    const get = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, key) {
      const read = originalGet.call(this, key)
      const tx = this.transaction
      tx.addEventListener('abort', () => aborted.resolve(), { once: true })
      const abort = () => {
        orgAtAbort = state.currentOrgId.value
        tx.abort()
      }
      if (when === 'before publication read') abort()
      else read.addEventListener('success', () => queueMicrotask(abort), { once: true })
      return read
    })
    try {
      const switching = inFlight ?? state.switchSessionOrg('org-b')
      replied.resolve(response({ currentOrgId: 'org-b', token: jwt('org-b') }))
      const reported = await switching
      await aborted.promise
      const published = when === 'after session publication'
      expect(mocks.apiFetch).toHaveBeenCalledTimes(inFlight ? 1 : 0)
      expect(orgAtAbort).toBe(published ? 'org-b' : null)
      expect(useAuth().getToken()).toBe(jwt(published ? 'org-b' : 'org-a'))
      expect(reported).toBe(published)
    } finally {
      get.mockRestore()
    }
  })
})

describe('shell session organization switcher', () => {
  const mine = '/api/org-profiles/mine'
  const switchPath = '/api/auth/session-org'
  const first = { orgId: 'org-a', name: 'Enterprise A', shortName: null }
  const second = { orgId: 'org-b', name: null, shortName: null }
  const response = (body: unknown, ok = true) => ({ ok, json: async () => body })
  const list = (items = [first, second], currentOrgId: string | null = 'org-a') =>
    response({ ok: true, data: { items, currentOrgId } })
  const jwt = (actor: string, org: string) => `header.${btoa(JSON.stringify({
    userId: actor, tenantId: org, exp: Math.floor(Date.now() / 1000) + 60,
  }))}.signature`

  function flushPromises(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0))
  }

  let scope: ReturnType<typeof effectScope>
  function mount(enabled = ref(true), routePath?: () => string) {
    return scope.run(() => useShellOrgSwitcher(enabled, routePath))!
  }

  beforeEach(() => {
    localStorage.clear()
    scope = effectScope()
    mocks.apiFetch.mockReset()
    vi.spyOn(shellOrgSwitcherPage, 'reload').mockImplementation(() => {})
    useLocale().setLocale('en')
    useAuth().setToken(jwt('member-a', 'org-a'))
  })

  afterEach(() => {
    scope.stop()
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('reads only while the shell is enabled and a session exists, including a later login', async () => {
    const enabled = ref(false)
    mocks.apiFetch.mockResolvedValue(list())
    const state = mount(enabled)
    await flushPromises()
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    useAuth().clearToken()
    enabled.value = true
    await flushPromises()
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    useAuth().setToken(jwt('member-a', 'org-a'))
    await flushPromises()
    expect(mocks.apiFetch.mock.calls).toEqual([[mine, { suppressUnauthorizedRedirect: true }]])
    expect(state.items.value).toEqual([first, second])
    expect(state.currentOrgId.value).toBe('org-a')
    expect(state.available.value).toBe(true)
    enabled.value = false
    expect(state.available.value).toBe(false)
    expect(state.items.value).toEqual([])
    await state.requestSwitch('org-b')
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    { items: [], currentOrgId: null, available: false },
    { items: [first], currentOrgId: first.orgId, available: false },
    { items: [second], currentOrgId: null, available: true },
    { items: [first, second], currentOrgId: null, available: true },
  ])('exposes selectable targets for $items.length memberships with current=$currentOrgId', async (entry) => {
    mocks.apiFetch.mockResolvedValue(list(entry.items, entry.currentOrgId))
    const state = mount()
    await flushPromises()
    expect(state.items.value).toEqual(entry.items)
    expect(state.currentOrgId.value).toBe(entry.currentOrgId)
    expect(state.available.value).toBe(entry.available)
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    response({ success: true, data: { items: [first], currentOrgId: null } }),
    response({ ok: true, data: { items: [first], currentOrgId: null } }, false),
    response({ ok: true, data: { items: [first] } }),
    response({ ok: true, data: { items: [first], currentOrgId: 'missing' } }),
    response({ ok: true, data: { items: {}, currentOrgId: null } }),
    response({ ok: true, data: { items: [null], currentOrgId: null } }),
    response({ ok: true, data: { items: [first, first], currentOrgId: null } }),
    response({ ok: true, data: { items: [first, { ...second, orgId: ' ' }], currentOrgId: null } }),
    response({ ok: true, data: { items: [first, { ...second, name: 2 }], currentOrgId: null } }),
    response({ ok: true, data: { items: [first, { orgId: 'org-b', name: null }], currentOrgId: null } }),
    { ok: true, json: async () => { throw new SyntaxError() } },
  ])('leaves the in-page selector available on an invalid list (%#)', async (reply) => {
    mocks.apiFetch.mockResolvedValue(reply)
    const state = mount()
    await flushPromises()
    expect(state.items.value).toEqual([])
    expect(state.currentOrgId.value).toBeNull()
    expect(state.available.value).toBe(false)
    await state.requestSwitch('org-b')
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    { outcome: 'success', olderResult: list() },
    { outcome: 'temporary failure', olderResult: { ...response(null, false), status: 503 } },
  ])('clears names on principal resets and ignores an older list $outcome', async ({ olderResult }) => {
    const late = deferred<ReturnType<typeof list>>()
    const another = { ...first, orgId: 'org-other', name: 'Enterprise Other' }
    const routePath = ref('/apps')
    mocks.apiFetch.mockResolvedValueOnce(list()).mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(list([another], another.orgId))
    const state = mount(ref(true), () => routePath.value)
    await flushPromises()
    const original = useAuth().getToken()!
    useAuth().setToken(original)
    expect(state.items.value).toEqual([])
    await flushPromises()
    useAuth().setToken(jwt('member-b', another.orgId))
    await flushPromises()
    late.resolve(olderResult)
    await flushPromises()
    expect(state.items.value).toEqual([another])
    expect(state.currentOrgId.value).toBe(another.orgId)
    routePath.value = '/attendance'
    await flushPromises()
    expect(mocks.apiFetch).toHaveBeenCalledTimes(3)
    useAuth().clearToken()
    expect(state.items.value).toEqual([])
    expect(state.available.value).toBe(false)
  })

  it.each(['storage event', 'selection'])('rechecks ordinary cross-tab logins on %s', async (trigger) => {
    mocks.apiFetch.mockResolvedValueOnce(list()).mockResolvedValueOnce(list([second], 'org-b'))
    const state = mount()
    await flushPromises()
    localStorage.setItem('auth_token', jwt('member-b', 'org-b'))
    if (trigger === 'storage event') window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    else void state.requestSwitch('org-b')
    expect(state.items.value).toEqual([])
    await flushPromises()
    expect(state.items.value).toEqual([second])
    expect(mocks.apiFetch.mock.calls.map(([path]) => path)).toEqual([mine, mine])
  })

  it('coalesces storage events for the same auth update and ignores unrelated storage', async () => {
    mocks.apiFetch.mockResolvedValueOnce(list()).mockResolvedValueOnce(list([second], 'org-b'))
    const state = mount()
    await flushPromises()
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    window.dispatchEvent(new StorageEvent('storage', { key: 'tenantId' }))
    await flushPromises()
    expect(state.items.value).toEqual([first, second])
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)

    const token = jwt('member-b', 'org-b')
    localStorage.setItem('auth_token', token)
    localStorage.setItem('jwt', token)
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    window.dispatchEvent(new StorageEvent('storage', { key: 'jwt' }))
    expect(state.items.value).toEqual([])
    await flushPromises()
    expect(state.items.value).toEqual([second])
    window.dispatchEvent(new StorageEvent('storage', { key: 'jwt' }))
    await flushPromises()
    expect(mocks.apiFetch.mock.calls.map(([path]) => path)).toEqual([mine, mine])
  })

  it('discards an old list when the explicit session epoch changes under the same token', async () => {
    const pending = deferred<ReturnType<typeof list>>()
    const token = useAuth().getToken()!
    expect(useAuth().setExplicitSessionOrg(token, 'org-a', token)).toBe(true)
    mocks.apiFetch.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(list([first]))
    const state = mount()
    await flushPromises()

    // Model a remint in another tab before this document receives its storage notification.
    const change = beginExplicitSessionOrgChange(token)!
    expect(installExplicitSessionOrg(token, 'org-a', parseJwtPayload(token)!, change)).toBe(true)
    pending.resolve(list())
    await flushPromises()
    expect(state.items.value).toEqual([])

    window.dispatchEvent(new StorageEvent('storage', { key: EXPLICIT_SESSION_ORG_KEY }))
    await flushPromises()
    expect(state.items.value).toEqual([first])
    expect(mocks.apiFetch.mock.calls.map(([path]) => path)).toEqual([mine, mine])
  })

  it('refuses foreign, current and concurrent selections, then reloads after a real accepted remint', async () => {
    const pending = deferred<ReturnType<typeof response>>()
    mocks.apiFetch.mockImplementation((path) => path === mine ? list() : pending.promise)
    const state = mount()
    await flushPromises()
    await state.requestSwitch('other')
    await state.requestSwitch('org-a')
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    const switchResult = state.requestSwitch('org-b')
    expect(state.switching.value).toBe(true)
    await state.requestSwitch('org-b')
    await waitForSwitchPost('org-b')
    expect(mocks.apiFetch.mock.calls.slice(1)).toEqual([[switchPath, {
      method: 'POST', body: JSON.stringify({ orgId: 'org-b' }), suppressUnauthorizedRedirect: true,
    }]])
    expect(shellOrgSwitcherPage.reload).not.toHaveBeenCalled()
    const token = jwt('member-a', 'org-b')
    pending.resolve(response({ success: true, data: { currentOrgId: 'org-b', token } }))
    await switchResult
    expect(useAuth().getToken()).toBe(token)
    expect(state.switching.value).toBe(false)
    expect(shellOrgSwitcherPage.reload).toHaveBeenCalledTimes(1)
    await flushPromises()
    expect(mocks.apiFetch.mock.calls.map(([path]) => path)).toEqual([mine, switchPath])
  })

  it.each(['refusal', 'exception'])('localizes a switch %s and allows a retry', async (failure) => {
    if (failure === 'exception') {
      const original = sessionOrg.useSessionOrg
      vi.spyOn(sessionOrg, 'useSessionOrg').mockImplementationOnce(() => {
        const session = original()
        return {
          ...session,
          switchSessionOrg: vi.fn(session.switchSessionOrg).mockRejectedValueOnce(new Error('internal detail')),
        }
      })
    }
    mocks.apiFetch.mockResolvedValueOnce(list()).mockResolvedValue(response({ success: false }, false))
    const state = mount()
    await flushPromises()
    await state.requestSwitch('org-b')
    expect(state.error.value).toBe('Could not switch enterprise. Please try again.')
    useLocale().setLocale('zh-CN')
    expect(state.error.value).toBe('切换企业失败，请重试。')
    expect(state.switching.value).toBe(false)
    expect(state.available.value).toBe(true)
    expect(shellOrgSwitcherPage.reload).not.toHaveBeenCalled()

    mocks.apiFetch.mockResolvedValue(response({
      success: true, data: { currentOrgId: 'org-b', token: jwt('member-a', 'org-b') },
    }))
    await state.requestSwitch('org-b')
    expect(state.error.value).toBe('')
    expect(shellOrgSwitcherPage.reload).toHaveBeenCalledTimes(1)
  })

  it('suppresses a late switch result for a previous account', async () => {
    const pending = deferred<ReturnType<typeof response>>()
    mocks.apiFetch.mockResolvedValueOnce(list()).mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(list([second], 'org-b'))
    const state = mount()
    await flushPromises()
    const done = state.requestSwitch('org-b')
    await waitForSwitchPost('org-b')
    useAuth().setToken(jwt('member-b', 'org-b'))
    await flushPromises()
    expect(state.items.value).toEqual([second])
    pending.resolve(response({ success: true, data: { currentOrgId: 'org-b', token: jwt('member-a', 'org-b') } }))
    await done
    expect(state.items.value).toEqual([second])
    expect(state.error.value).toBe('')
    expect(shellOrgSwitcherPage.reload).not.toHaveBeenCalled()
  })

  it.each(['changing', 'ready'])('rejects a late switch after another tab installs a %s marker under the same token', async (markerState) => {
    const pending = deferred<ReturnType<typeof response>>()
    const token = useAuth().getToken()!
    expect(useAuth().setExplicitSessionOrg(token, 'org-a', token)).toBe(true)
    mocks.apiFetch.mockResolvedValueOnce(list()).mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(list([first]))
    const state = mount()
    await flushPromises()
    const done = state.requestSwitch('org-b')
    await waitForSwitchPost('org-b')

    const change = beginExplicitSessionOrgChange(token)!
    if (markerState === 'ready') expect(installExplicitSessionOrg(token, 'org-a', parseJwtPayload(token)!, change)).toBe(true)
    const currentSession = readAuthSessionSignature()
    pending.resolve(response({ success: true, data: { currentOrgId: 'org-b', token: jwt('member-a', 'org-b') } }))
    await done

    expect(readAuthSessionSignature() === currentSession).toBe(true)
    expect(state.error.value).toBe('')
    expect(shellOrgSwitcherPage.reload).not.toHaveBeenCalled()
    await flushPromises()
    expect(state.items.value).toEqual(markerState === 'ready' ? [first] : [])
    expect(mocks.apiFetch.mock.calls.map(([path]) => path)).toEqual(markerState === 'ready' ? [mine, switchPath, mine] : [mine, switchPath])
  })

  it('discards pending reads on disposal and releases both session listeners', async () => {
    const pending = deferred<ReturnType<typeof list>>()
    mocks.apiFetch.mockReturnValueOnce(pending.promise)
    const state = mount()
    await flushPromises()
    scope.stop()
    useAuth().setToken(jwt('member-b', 'org-b'))
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    pending.resolve(list())
    await flushPromises()
    expect(state.items.value).toEqual([])
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
  })

  it('does not start a queued read after disposal', async () => {
    mount()
    scope.stop()
    await flushPromises()
    expect(mocks.apiFetch).not.toHaveBeenCalled()
  })

  it('discards a pending switch on disposal', async () => {
    const pending = deferred<ReturnType<typeof response>>()
    mocks.apiFetch.mockResolvedValueOnce(list()).mockReturnValueOnce(pending.promise)
    const state = mount()
    await flushPromises()
    const originalSession = readAuthSessionSignature()
    const done = state.requestSwitch('org-b')
    await waitForSwitchPost('org-b')
    scope.stop()
    pending.resolve(response({ success: true, data: { currentOrgId: 'org-b', token: jwt('member-a', 'org-b') } }))
    await done
    expect(readAuthSessionSignature() === originalSession).toBe(true)
    expect(state.error.value).toBe('')
    expect(shellOrgSwitcherPage.reload).not.toHaveBeenCalled()
  })
})
