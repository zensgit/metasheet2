import { afterEach, describe, expect, it, vi } from 'vitest'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import { createStockPrepRefreshQueueApi } from '../src/services/integration/stockPreparation/refreshQueue'
import { apiFetch } from '../src/utils/api'
import { EXPLICIT_SESSION_ORG_KEY } from '../src/utils/explicitSessionOrg'

vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))

const fetch = vi.mocked(apiFetch)
const api = createStockPrepRefreshQueueApi({ tenantId: 'tenant-syn', workspaceId: 'ignored' }, { cache: 'force-cache' })
const project = 'project/syn'
const prefix = '/api/integration/stock-preparation/projects/project%2Fsyn/refresh/'
const reads = [
  { name: 'ordinary holds', read: () => api.listHolds(project, { cursor: 'h1', receipt: 'r' }), path: 'holds?tenantId=tenant-syn&cursor=h1&receipt=r' },
  { name: 'hold pair', read: () => api.listHolds(project, { holdId: 'h1', pairCursor: 2, receipt: 'r' }), path: 'holds?tenantId=tenant-syn&holdId=h1&pairCursor=2&receipt=r' },
  { name: 'evidence', read: () => api.readEvidence(project, 'hold/syn'), path: 'holds/hold%2Fsyn/evidence?tenantId=tenant-syn' },
  { name: 'continuation', read: () => api.readContinuation(project, 'cont/syn'), path: 'continuations/cont%2Fsyn?tenantId=tenant-syn' },
  { name: 'current plan', read: () => api.readChangePlan(project, { recordCursor: 2, receipt: 'r' }), path: 'change-plans/current?tenantId=tenant-syn&recordCursor=2&receipt=r' },
  { name: 'execution list', read: () => api.listExecutions(project, { cursor: 'e1' }), path: 'executions?tenantId=tenant-syn&cursor=e1' },
]

function refusal() {
  return new Response(JSON.stringify({ ok: false, error: {
    code: 'STOCK_PREP_REFRESH_HOLD_NOT_FOUND', message: '合成私有值', details: { reason: '合成私有值' },
  } }), { status: 404 })
}

afterEach(() => {
  fetch.mockReset()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('private refresh queue GETs', () => {
  it.each(reads)('keeps $name uncached, tenant-scoped and cancellable', async ({ read, path }) => {
    let finish!: (value: Response) => void
    fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const result = read()
    const [requested, init] = fetch.mock.calls[0]
    expect(requested).toBe(prefix + path)
    expect(init?.method ?? 'GET').toBe('GET')
    expect(init?.cache).toBe('no-store')
    expect(init?.signal?.aborted).toBe(false)
    expect(typeof init?.assertSession).toBe('function')
    notifyAuthPrincipalChange()
    expect(init?.signal?.aborted).toBe(true)
    expect(() => init?.assertSession?.(new Headers())).toThrow('Refresh page session changed')
    const response = refusal()
    const parse = vi.spyOn(response, 'json')
    finish(response)
    await expect(result).rejects.toThrow('Refresh page session changed')
    expect(parse).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each(['auth_token', 'tenantId', 'workspaceId'])('aborts on a cross-tab %s change without an auth notification', async key => {
    let finish!: (value: Response) => void
    fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const result = api.readEvidence(project, 'h1')
    localStorage.setItem(key, 'synthetic-new')
    window.dispatchEvent(new StorageEvent('storage', { key }))
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true)
    finish(new Response(JSON.stringify({ ok: true, data: '合成私有值' })))
    await expect(result).rejects.toThrow('Refresh page session changed')
  })

  it.each([true, false])('drops a delayed JSON result after an unannounced session change (success=%s)', async ok => {
    let finish!: (value: unknown) => void
    let start!: () => void
    const parsing = new Promise<void>(resolve => { start = resolve })
    const response = new Response(null, { status: ok ? 200 : 404 })
    vi.spyOn(response, 'json').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; start() }))
    fetch.mockResolvedValueOnce(response)
    const result = api.readChangePlan(project, { receipt: 'r' })
    await parsing
    localStorage.setItem('tenantId', 'synthetic-new')
    finish(ok ? { ok, data: '合成私有值' } : { ok, error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } })
    await expect(result).rejects.toMatchObject({ message: 'Refresh page session changed' })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('preserves the current session’s typed refusal and releases its listener', async () => {
    fetch.mockResolvedValueOnce(refusal())
    await expect(api.readContinuation(project, 'c1')).rejects.toMatchObject({
      code: 'STOCK_PREP_REFRESH_HOLD_NOT_FOUND', status: 404, reason: null, message: expect.not.stringContaining('合成私有值'),
    })
    notifyAuthPrincipalChange()
    localStorage.setItem('tenantId', 'synthetic-new')
    window.dispatchEvent(new StorageEvent('storage', { key: 'tenantId' }))
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(false)
  })

  it('makes no request during an incomplete explicit-session switch', async () => {
    localStorage.setItem(EXPLICIT_SESSION_ORG_KEY, JSON.stringify({ state: 'changing' }))
    await expect(api.listExecutions(project)).rejects.toThrow('Refresh page session changed')
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(['tenantId', 'workspaceId'])('rejects a response after the URL %s changes without a storage event', async key => {
    const original = window.location.href
    const answer = Response.json({ ok: true, data: {} })
    const parse = vi.spyOn(answer, 'json')
    fetch.mockResolvedValueOnce(answer)
    try {
      const result = api.readContinuation(project, 'cont-syn')
      window.history.replaceState(null, '', '?' + key + '=synthetic-b')
      await expect(result).rejects.toThrow('Refresh page session changed')
      expect(parse).not.toHaveBeenCalled()
    } finally {
      window.history.replaceState(null, '', original)
    }
  })

  it('withdraws the queue read and its tenant-bound rules client when the supplied scope moves', async () => {
    const scope = { tenantId: 'tenant-a', workspaceId: 'ignored' }
    const bound = createStockPrepRefreshQueueApi(scope)
    const response = Response.json({ ok: true, data: {} })
    const parse = vi.spyOn(response, 'json')
    fetch.mockImplementationOnce(async () => { scope.tenantId = 'tenant-b'; return response })
    await expect(bound.readEvidence(project, 'h1')).rejects.toThrow('Refresh page session changed')
    await expect(bound.materialRules!.read(project)).rejects.toThrow('Material rules session changed')
    expect(parse).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})
