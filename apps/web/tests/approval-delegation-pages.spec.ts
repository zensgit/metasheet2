import { beforeEach, describe, expect, it, vi } from 'vitest'

const apiGet = vi.fn()
vi.mock('../src/utils/api', () => ({ apiGet: (path: string) => apiGet(path), apiPost: vi.fn(), apiFetch: vi.fn() }))

const row = (id: number) => ({ id: `d-${id}`, delegatorUserId: 'a', delegateeUserId: 'b', scope: 'all', scopeTemplateId: null, startAt: '', endAt: '', active: true })
const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => row(from + i))

describe('lists of delegations', () => {
  beforeEach(() => { vi.resetModules(); vi.stubEnv('DEV', false as never); apiGet.mockReset() })

  it('reads every page, each delegation once', async () => {
    const { listDelegations, listOwnDelegations } = await import('../src/approvals/delegations')
    // One was made between the two reads: the last of the first page is the first of the second as well.
    apiGet.mockResolvedValueOnce({ data: rows(0, 200), hasMore: true }).mockResolvedValueOnce({ data: rows(199, 230), hasMore: false })
    expect((await listDelegations({ includeInactive: true })).map(one => one.id)).toEqual(rows(0, 230).map(one => one.id))
    expect(apiGet.mock.calls.flat()).toEqual(['/api/approval-delegations?includeInactive=true', '/api/approval-delegations?includeInactive=true&page=2'])
    apiGet.mockReset()
    apiGet.mockResolvedValueOnce({ data: rows(0, 200), hasMore: true }).mockResolvedValueOnce({ data: rows(200, 201), hasMore: false })
    expect(await listOwnDelegations()).toHaveLength(201)
    expect(apiGet.mock.calls.flat()).toEqual(['/api/approval-delegations/mine', '/api/approval-delegations/mine?page=2'])
  })

  it('asks once where the server answers the whole list, and stops at a page that brings nothing new', async () => {
    const { listDelegations } = await import('../src/approvals/delegations')
    apiGet.mockResolvedValueOnce({ data: rows(0, 3) })
    expect(await listDelegations()).toHaveLength(3)
    expect(apiGet).toHaveBeenCalledTimes(1)
    apiGet.mockResolvedValue({ data: rows(0, 3), hasMore: true })
    expect(await listDelegations()).toHaveLength(3)
    expect(apiGet).toHaveBeenCalledTimes(3)
  })
})
