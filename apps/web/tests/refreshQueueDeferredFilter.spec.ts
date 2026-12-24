import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createStockPrepRefreshQueueApi } from '../src/services/integration/stockPreparation/refreshQueue'
import { apiFetch } from '../src/utils/api'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'

vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))

const api = createStockPrepRefreshQueueApi({ tenantId: 'tenant-syn', workspaceId: 'workspace-syn' })
const hold = { id: 'hold-syn', status: 'open', previouslyKept: true }
const ordinaryPage = { holds: [hold], limit: 20, pairLimit: 200, next: null }
const filteredPage = { ...ordinaryPage, deferredOnly: true, deferredCount: 1 }
const invalidPage = { code: 'STOCK_PREP_REFRESH_HOLDS_PAGE_INVALID', field: null }

function reply(page: unknown) {
  vi.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { page } })))
}

beforeEach(() => { vi.mocked(apiFetch).mockReset() })

describe('refresh holds deferred filter', () => {
  it('pins the private page to the original session even if the transport ignores cancellation', async () => {
    let finish!: (response: Response) => void
    vi.mocked(apiFetch).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const pending = api.listHolds('project-syn', { deferredOnly: true, holdPageIdentity: '7'.repeat(64) })
    const [url, init] = vi.mocked(apiFetch).mock.calls[0]
    expect(url).toContain('holdPageIdentity=' + '7'.repeat(64))
    expect(init?.cache).toBe('no-store')
    notifyAuthPrincipalChange()
    expect(init?.signal?.aborted).toBe(true)
    finish(new Response(JSON.stringify({ ok: true, data: { page: filteredPage } })))
    await expect(pending).rejects.toThrow('Deferred page session changed')
  })
  it.each([false, undefined])('omits the filter for legacy reads (%s)', async deferredOnly => {
    reply(ordinaryPage)
    await expect(api.listHolds('project-syn', { deferredOnly })).resolves.toEqual({ page: ordinaryPage })
    expect(apiFetch).toHaveBeenCalledWith('/api/integration/stock-preparation/projects/project-syn/refresh/holds?tenantId=tenant-syn',
      expect.objectContaining({ cache: 'no-store', assertSession: expect.any(Function) }))
  })

  it('reads just the requested page and keeps the full count distinct from the returned holds', async () => {
    const query = { deferredOnly: true, receipt: 'r-syn', limit: 1, pairLimit: 1 }
    const first = { ...filteredPage, limit: 1, next: hold.id, deferredCount: 2 }
    reply(first)
    await expect(api.listHolds('project-syn', query)).resolves.toEqual({ page: first })
    const last = { ...first, holds: [{ ...hold, id: 'other' }], next: null }
    reply(last)
    await expect(api.listHolds('project-syn', { ...query, cursor: hold.id })).resolves.toEqual({ page: last })
    expect(vi.mocked(apiFetch).mock.calls.map(([url]) => String(url).split('?')[1])).toEqual([
      'tenantId=tenant-syn&receipt=r-syn&deferredOnly=true',
      'tenantId=tenant-syn&cursor=hold-syn&receipt=r-syn&deferredOnly=true',
    ])
  })

  it('reads only the requested hold and pair page even when many other holds are deferred', async () => {
    const page = { ...filteredPage, holds: [{ ...hold, pairPage: { index: 1, count: 2, size: 200, next: null } }], deferredCount: 5000 }
    reply(page)
    await expect(api.listHolds('project-syn', { deferredOnly: true, holdId: hold.id, pairCursor: 1, receipt: 'r-syn' })).resolves.toEqual({ page })
    expect(vi.mocked(apiFetch).mock.calls[0][0]).toContain('holdId=hold-syn&pairCursor=1&receipt=r-syn&deferredOnly=true')
  })

  it.each([undefined, 0])('reads the first pair page for a specific hold (%s)', async pairCursor => {
    reply(filteredPage)
    await expect(api.listHolds('project-syn', { deferredOnly: true, holdId: hold.id, pairCursor })).resolves.toEqual({ page: filteredPage })
    const suffix = String(vi.mocked(apiFetch).mock.calls[0][0]).split('?')[1]
    expect(new URLSearchParams(suffix).get('pairCursor')).toBe(pairCursor === 0 ? '0' : null)
  })

  it('accepts verified zero', async () => {
    const page = { ...filteredPage, holds: [], deferredCount: 0 }
    reply(page)
    await expect(api.listHolds('project-syn', { deferredOnly: true })).resolves.toEqual({ page })
  })

  it.each([
    { cursor: 'previous', holdId: hold.id, pairCursor: 1 },
    { cursor: 'previous', pairCursor: 1 },
    { pairCursor: 1 },
    { holdId: hold.id, pairCursor: -1 },
    { holdId: hold.id, pairCursor: 1.1 },
  ])('rejects mixed or invalid filtered cursors before the read', async query => {
    await expect(api.listHolds('project-syn', { deferredOnly: true, ...query })).rejects.toMatchObject({ code: 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID' })
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it.each([
    ordinaryPage, null, { ...filteredPage, deferredOnly: false }, { ...filteredPage, deferredOnly: 'true' },
    { ...filteredPage, deferredCount: undefined }, { ...filteredPage, deferredCount: -1 }, { ...filteredPage, deferredCount: 5001 },
    { ...filteredPage, deferredCount: 1.1 }, { ...filteredPage, deferredCount: '1' }, { ...filteredPage, deferredCount: 0 },
    { ...filteredPage, holds: [] }, { ...filteredPage, holds: null }, { ...filteredPage, holds: [null] },
    { ...filteredPage, holds: [{ ...hold, previouslyKept: null }] }, { ...filteredPage, holds: [{ ...hold, previouslyKept: false }] },
    { ...filteredPage, holds: [{ ...hold, status: 'closed' }] }, { ...filteredPage, holds: [{ ...hold, id: '' }] },
    { ...filteredPage, holds: [hold, hold], deferredCount: 2 }, { ...filteredPage, deferredCount: 2, next: null },
    { ...filteredPage, next: hold.id }, { ...filteredPage, limit: 1, deferredCount: 2, next: 'other' },
  ])('fails closed on missing, unverified or contradictory first-page results', async page => {
    reply(page)
    await expect(api.listHolds('project-syn', { deferredOnly: true })).rejects.toMatchObject(invalidPage)
  })

  it.each([filteredPage, { ...ordinaryPage, deferredCount: 1 }, { ...ordinaryPage, deferredOnly: false }])('rejects filter metadata on an ordinary read', async page => {
    reply(page)
    await expect(api.listHolds('project-syn')).rejects.toMatchObject(invalidPage)
  })

  it('rejects a repeated list cursor, a mismatched pair page and a different target hold', async () => {
    reply({ ...filteredPage, deferredCount: 2 })
    await expect(api.listHolds('project-syn', { deferredOnly: true, cursor: hold.id })).rejects.toMatchObject(invalidPage)
    reply(filteredPage)
    await expect(api.listHolds('project-syn', { deferredOnly: true, holdId: hold.id, pairCursor: 1 })).rejects.toMatchObject(invalidPage)
    reply(filteredPage)
    await expect(api.listHolds('project-syn', { deferredOnly: true, holdId: 'another', pairCursor: 0 })).rejects.toMatchObject(invalidPage)
  })

  it('preserves the server refusal without leaking private values', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify({
      ok: false, error: { code: 'STOCK_PREP_REFRESH_HOLD_NOT_FOUND', message: '合成私有值', details: { reason: '合成私有值' } },
    }), { status: 404 }))
    await expect(api.listHolds('project-syn', { deferredOnly: true })).rejects.toMatchObject({
      status: 404, code: 'STOCK_PREP_REFRESH_HOLD_NOT_FOUND', reason: null, message: expect.not.stringContaining('合成私有值'),
    })
  })
})
