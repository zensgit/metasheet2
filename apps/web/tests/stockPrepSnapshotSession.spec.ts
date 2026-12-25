import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import {
  getStockPreparationSnapshotDiff, listStockPreparationSnapshotBatches, listStockPreparationSnapshotDiffRows,
} from '../src/services/integration/stockPreparation/bomSnapshotDiff'

const scope = () => ({ tenantId: 'tenant-a', workspaceId: 'workspace-a', projectId: 'project-a' })
type Scope = ReturnType<typeof scope>
const batch = 'batch-a'
const list = { projectId: 'project-a', batchCount: 0, batches: [] }
const pair = { snapshotBatchId: batch, baseSnapshotBatchId: null }
const summary = {
  ...pair, blockingExceptionCount: 0,
  changeCounts: {
    added: 0, removed: 0, quantityChanged: 0, unitChanged: 0, versionChanged: 0, pathChanged: 0,
    missingChildBom: 0, fingerprintChanged: 0, componentCodeChanged: 0, materialChanged: 0, specChanged: 0,
  },
}
const rows = { ...pair, rowCount: 0, heldRowCount: 0, rows: [] }
const reads = [
  { name: 'list', read: (s: Scope) => listStockPreparationSnapshotBatches(s, { cache: 'force-cache' }), data: list },
  { name: 'summary', read: (s: Scope) => getStockPreparationSnapshotDiff(batch, s), data: summary },
  { name: 'rows', read: (s: Scope) => listStockPreparationSnapshotDiffRows(batch, s, { baseSnapshotBatchId: null }), data: rows },
]
const changed = 'Snapshot session changed'

describe('BOM snapshot reads stay bound to the issuing session', () => {
  const originalLocation = Object.getOwnPropertyDescriptor(window, 'location')!
  const replace = vi.fn()
  const fetchMock = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', fetchMock.mockReset())
    Object.defineProperty(window, 'location', {
      configurable: true, value: { ...window.location, pathname: '/stock-prep', replace: replace.mockReset() },
    })
    localStorage.clear()
    localStorage.setItem('auth_token', 'synthetic-a')
  })

  afterEach(() => {
    vi.runOnlyPendingTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    Object.defineProperty(window, 'location', originalLocation)
    localStorage.clear()
  })

  it.each(reads)('blocks a late $name 401 before it signs out a newer account', async ({ read }) => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    const pending = read(scope())
    expect(fetchMock).toHaveBeenCalledTimes(1)
    localStorage.setItem('auth_token', 'synthetic-b')
    const error: unknown = await pending.catch(reason => reason)
    expect(localStorage.getItem('auth_token')).toBe('synthetic-b')
    expect(replace).not.toHaveBeenCalled()
    expect(error).toMatchObject({ message: changed })
    expect(error).not.toHaveProperty('status')
  })

  it('blocks a late forced password change during the 403 body check', async () => {
    const response = Response.json({ error: { code: 'PASSWORD_CHANGE_REQUIRED' } }, { status: 403 })
    const clone = response.clone.bind(response)
    vi.spyOn(response, 'clone').mockImplementation(() => {
      const copy = clone()
      vi.spyOn(copy, 'json').mockImplementationOnce(async () => {
        localStorage.setItem('auth_token', 'synthetic-b')
        return { error: { code: 'PASSWORD_CHANGE_REQUIRED' } }
      })
      return copy
    })
    fetchMock.mockResolvedValueOnce(response)
    const error: unknown = await getStockPreparationSnapshotDiff(batch, scope()).catch(reason => reason)
    expect(localStorage.getItem('auth_token')).toBe('synthetic-b')
    expect(replace).not.toHaveBeenCalled()
    expect(error).toMatchObject({ message: changed })
  })

  it.each(reads)('drops $name data when the account changes during JSON parsing', async ({ read, data }) => {
    const response = new Response()
    vi.spyOn(response, 'json').mockImplementationOnce(async () => {
      localStorage.setItem('auth_token', 'synthetic-b')
      return { ok: true, data }
    })
    fetchMock.mockResolvedValueOnce(response)
    await expect(read(scope())).rejects.toThrow(changed)
  })

  it('invalidates an old read even when a storage switch is followed by a same-tab return', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true, data: rows }))
    const pending = listStockPreparationSnapshotDiffRows(batch, scope())
    localStorage.setItem('auth_token', 'synthetic-b')
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true)
    localStorage.setItem('auth_token', 'synthetic-a')
    notifyAuthPrincipalChange()
    await expect(pending).rejects.toThrow(changed)
  })

  it('will not dispatch a query whose scope has already moved', async () => {
    const requestScope = scope()
    const first = requestScope.tenantId
    Object.defineProperty(requestScope, 'tenantId', { get: vi.fn().mockReturnValueOnce(first).mockReturnValue('tenant-b') })
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true, data: list }))
    await expect(listStockPreparationSnapshotBatches(requestScope)).rejects.toThrow(changed)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(['tenantId', 'workspaceId', 'projectId'] as const)('does not retry after the request %s changes', async key => {
    const requestScope = scope()
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(Response.json({ ok: true, data: summary }))
    const pending = getStockPreparationSnapshotDiff(batch, requestScope).catch(error => error)
    await vi.advanceTimersByTimeAsync(0)
    requestScope[key] = 'other'
    await vi.runAllTimersAsync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await pending).toMatchObject({ message: changed })
  })

  it('does not retry under the old account before a storage event arrives', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(Response.json({ ok: true, data: rows }))
    const pending = listStockPreparationSnapshotDiffRows(batch, scope()).catch(error => error)
    await vi.advanceTimersByTimeAsync(0)
    localStorage.setItem('auth_token', 'synthetic-b')
    await vi.runAllTimersAsync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await pending).toMatchObject({ message: changed })
  })

  it.each(reads)('keeps the $name GET uncached and its comparison vocabulary on a valid retry', async ({ name, read, data }) => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(Response.json({ ok: true, data }))
    const pending = read(scope())
    await vi.runAllTimersAsync()
    await expect(pending).resolves.toMatchObject(name === 'rows' ? { rows: [] } : data)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (const [, init] of fetchMock.mock.calls) {
      expect(init?.method ?? 'GET').toBe('GET')
      expect(init?.cache).toBe('no-store')
      expect(new Headers(init?.headers).get('X-Stock-Prep-Snapshot-Spec')).toBe(name === 'list' ? null : '1')
      expect(init?.signal?.aborted).toBe(false)
    }
  })

  it('keeps a current 401 actionable after sign-out without returning its body', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: { code: 'SYNTHETIC', message: 'old detail' } }, { status: 401 }))
    const error = await listStockPreparationSnapshotBatches(scope()).catch(reason => reason)
    expect(error).toMatchObject({ status: 401 })
    expect(error.code).toBeUndefined()
    expect(error.message).not.toContain('old detail')
    expect(localStorage.getItem('auth_token')).toBeNull()
    expect(replace).toHaveBeenCalledWith(expect.stringMatching(/^\/login/))
  })

  it('preserves a current row refusal and does not redirect', async () => {
    const code = 'SNAPSHOT_DIFF_BATCH_INCOMPLETE'
    fetchMock.mockResolvedValueOnce(Response.json({ error: { code } }, { status: 409 }))
    await expect(listStockPreparationSnapshotDiffRows(batch, scope())).rejects.toMatchObject({ status: 409, code })
    expect(replace).not.toHaveBeenCalled()
  })
})
