import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import { defaultPlan } from '../src/services/integration/stockPreparation/materialDisposition'
import { createStockPrepRefreshQueueApi, type StockPrepRefreshQueueApi } from '../src/services/integration/stockPreparation/refreshQueue'

const project = 'order-syn'
const confirm = { confirmProjectNo: project }
const base = {
  projectNo: project, targetId: 'target-syn', sheetId: 'sheet-syn', version: 3, status: 'active' as const,
  canSave: true, rules: { active: defaultPlan('std'), saved: [] },
}
const rules = { active: { ...defaultPlan('custom'), name: '合成旧方案' }, saved: [] }
const receipt = { ...base, version: 4, rules, may: { set: true }, written: true }
const changed = { ...confirm, holdId: 'hold', holdFingerprint: 'hold-syn', comparisonFingerprint: 'diff-syn',
  evidenceFingerprint: 'evidence-syn', readReceipt: 'receipt-syn' }
const decisions = {
  keep: (api: StockPrepRefreshQueueApi) => api.keep(project, 'hold', { ...confirm, holdFingerprint: 'hold-syn' }),
  confirm: (api: StockPrepRefreshQueueApi) => api.confirm(project, {
    ...changed, candidateId: 'candidate', basis: { kind: 'puller_confirmed_same_demand' },
  }),
  reconfirm: (api: StockPrepRefreshQueueApi) => api.confirm(project, { ...changed, continuation: { id: 'continuation', revision: 1 } }),
  end: (api: StockPrepRefreshQueueApi) => api.end(project, 'continuation', {
    ...confirm, revision: 1, outcome: 'release_to_normal_refresh',
  }),
  confirmChangePlan: (api: StockPrepRefreshQueueApi) => api.confirmChangePlan(project, {
    ...confirm, holdIds: ['hold'], holdSetFingerprint: 'holds', planFingerprint: 'plan', sourceContentDigest: 'digest', readReceipt: 'receipt',
  }),
  completeChangeReview: (api: StockPrepRefreshQueueApi) => api.completeChangeReview(project, {
    ...confirm, changePlanId: 'plan', contentDigest: 'digest', conclusion: 'handled', readReceipt: 'receipt',
  }),
  recoverExecution: (api: StockPrepRefreshQueueApi) => api.recoverExecution(project, 'execution', {
    ...confirm, mode: 'close', verifyDigest: 'a'.repeat(64),
  }),
  closeExecutionUnverified: (api: StockPrepRefreshQueueApi) => api.closeExecutionUnverified(project, 'execution', {
    ...confirm, mode: 'close', inspectDigest: 'b'.repeat(64), runbookRef: 'syn', acknowledge: { resultUnknown: true },
  }),
  save: (api: StockPrepRefreshQueueApi) => api.materialRules!.save(base, rules),
}

const location = Object.getOwnPropertyDescriptor(window, 'location')!
const replace = vi.fn()
const fetchMock = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()
const sessionA = 'synthetic-session-a'
const sessionB = 'synthetic-session-b'
function client() {
  const scope = { tenantId: 'tenant-syn', workspaceId: 'workspace-syn' }
  return { scope, api: createStockPrepRefreshQueueApi(scope) }
}
function refusal(status: number) {
  const code = status === 403 ? 'PASSWORD_CHANGE_REQUIRED' : 'SYNTHETIC_REFUSAL'
  return Response.json({ ok: false, error: { code, message: rules.active.name } }, { status })
}
function expectSinglePost() {
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(fetchMock.mock.calls[0][1]?.method).toBe('POST')
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', fetchMock.mockReset())
  replace.mockReset()
  Object.defineProperty(window, 'location', {
    configurable: true, value: { ...window.location, pathname: '/stock-prep', replace },
  })
  localStorage.clear()
  localStorage.setItem('auth_token', sessionA)
})

afterEach(() => {
  vi.runOnlyPendingTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Object.defineProperty(window, 'location', location)
  localStorage.clear()
})

describe.each(Object.entries(decisions))('private decision POST %s', (name, send) => {
  const data = name === 'save' ? receipt : { continuationId: 'synthetic-old' }
  const expected = name === 'save' ? { ...base, version: 4, rules } : data

  it('accepts the original session’s response once', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true, data }))
    await expect(send(client().api)).resolves.toEqual(expected)
    expectSinglePost()
    expect(replace).not.toHaveBeenCalled()
  })

  it.each([401, 403])('ignores a delayed %s before global redirects or sign-out', async status => {
    let finish!: (response: Response) => void
    fetchMock.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const pending = send(client().api)
    expectSinglePost()
    localStorage.setItem('auth_token', sessionB)
    localStorage.setItem('user_permissions', '["synthetic-read"]')
    finish(refusal(status))
    await expect(pending).rejects.toThrow()
    expect(localStorage.getItem('auth_token')).toBe(sessionB)
    expect(localStorage.getItem('user_permissions')).toBe('["synthetic-read"]')
    expect(replace).not.toHaveBeenCalled()
    expectSinglePost()
  })

  it('discards a successful receipt if the session changes during JSON parsing', async () => {
    const response = new Response()
    const parse = vi.spyOn(response, 'json').mockImplementationOnce(async () => {
      localStorage.setItem('auth_token', sessionB)
      return { ok: true, data }
    })
    fetchMock.mockResolvedValueOnce(response)
    await expect(send(client().api)).rejects.toMatchObject({ message: expect.not.stringMatching(/合成旧方案|synthetic-old/) })
    expect(parse).toHaveBeenCalledOnce()
    expectSinglePost()
  })

  it.each(['tenantId', 'workspaceId'] as const)('refuses a stale client after its %s changes before sending', async key => {
    const { scope, api } = client()
    scope[key] = 'new-scope'
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true, data }))
    await expect(send(api)).rejects.toThrow()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('never retries a transport failure', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const rejected = expect(send(client().api)).rejects.toThrow()
    await vi.runAllTimersAsync()
    await rejected
    expectSinglePost()
  })
})

describe('decision session transitions', () => {
  it.each([401, 403])('keeps the platform redirect for a current %s', async status => {
    fetchMock.mockResolvedValueOnce(refusal(status))
    await expect(decisions.save(client().api)).rejects.toThrow()
    expect(localStorage.getItem('auth_token')).toBe(status === 401 ? null : sessionA)
    expect(replace).toHaveBeenCalledWith(status === 401 ? expect.stringMatching(/^\/login/) : '/force-password-change')
    expectSinglePost()
  })

  it('discards an old receipt after the operator switches away and back', async () => {
    let finish!: (response: Response) => void
    fetchMock.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const pending = decisions.confirmChangePlan(client().api)
    notifyAuthPrincipalChange()
    localStorage.setItem('auth_token', sessionB)
    notifyAuthPrincipalChange()
    localStorage.setItem('auth_token', sessionA)
    finish(Response.json({ ok: true, data: { changePlanId: 'synthetic-old' } }))
    await expect(pending).rejects.toThrow()
    expectSinglePost()
  })
})
