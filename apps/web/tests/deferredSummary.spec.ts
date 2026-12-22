import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readDeferredSummary } from '../src/services/integration/stockPreparation/deferredSummary'

const transport = vi.hoisted(() => ({
  fetch: vi.fn(),
  session: 'synthetic',
  listeners: new Set<() => void>(),
}))
vi.mock('../src/utils/api', () => ({ apiFetch: transport.fetch }))
vi.mock('../src/composables/authPrincipal', () => ({
  readAuthSessionSignature: () => transport.session,
  onAuthPrincipalChange: (fn: () => void) => {
    transport.listeners.add(fn)
    return () => transport.listeners.delete(fn)
  },
}))

const scope = { tenantId: 'tenant + A', workspaceId: 'never-forward' }
const valid = { openCount: 81, deferredCount: 3 }
const read = () => readDeferredSummary(scope, 'A/装配?X#Y')
const error = 'Deferred summary unavailable'
beforeEach(() => {
  transport.fetch.mockReset()
  transport.session = 'synthetic'
})
afterEach(() => expect(transport.listeners.size).toBe(0))

describe('deferred summary for one active sheet', () => {
  it.each([[0, 0], [81, 3], [5000, 5000]])('reads exactly two counts for %d open and %d deferred', async (openCount, deferredCount) => {
    const counts = { openCount, deferredCount }
    transport.fetch.mockImplementation(async () => Response.json({ ok: true, data: counts }))
    expect(await read()).toEqual(counts)
    expect(await read()).toEqual(counts)
    expect(transport.fetch).toHaveBeenCalledTimes(2)
    const [path, init] = transport.fetch.mock.calls[0]
    expect(path).toBe('/api/integration/stock-preparation/projects/A%2F%E8%A3%85%E9%85%8D%3FX%23Y/refresh/deferred-summary?tenantId=tenant+%2B+A')
    expect(init.cache).toBe('no-store')
    expect(init.signal.aborted).toBe(false)
    expect(init.method).toBeUndefined()
    expect(init.body).toBeUndefined()
  })

  it.each([
    {}, { ...valid, openCount: -1 }, { ...valid, openCount: 5001 }, { ...valid, openCount: '81' },
    { ...valid, deferredCount: 82 }, { ...valid, deferredCount: -1 }, { ...valid, deferredCount: 1.5 },
    { ...valid, deferredCount: null }, { ...valid, deferredCount: '3' },
    { ...valid, records: ['synthetic-private'] }, { ...valid, readReceipt: 'invented' },
  ])('rejects malformed or value-bearing data %#', async data => {
    transport.fetch.mockResolvedValueOnce(Response.json({ ok: true, data }))
    await expect(read()).rejects.toThrow(error)
  })

  it('discards extra fields, legacy errors and transport details', async () => {
    transport.fetch
      .mockResolvedValueOnce(Response.json({ ok: true, data: valid, token: 'synthetic-private' }))
      .mockResolvedValueOnce(Response.json({ ok: false, data: valid }))
      .mockResolvedValueOnce(Response.json({ ok: true, data: valid }, { status: 403 }))
      .mockResolvedValueOnce(new Response('synthetic-private', { status: 404 }))
      .mockRejectedValueOnce(new Error('synthetic-private'))
    for (let i = 0; i < 5; i++) await expect(read()).rejects.toMatchObject({ message: error })
  })

  it('rejects ambiguous tenant and project scope without a request', async () => {
    for (const projectNo of ['', ' ', '..', '.', ' x', 'x ']) {
      await expect(readDeferredSummary(scope, projectNo)).rejects.toThrow(error)
    }
    for (const tenantId of [undefined, '', ' ', ' x']) {
      await expect(readDeferredSummary({ tenantId }, 'A')).rejects.toThrow(error)
    }
    transport.session = 'invalid'
    await expect(read()).rejects.toThrow(error)
    expect(transport.fetch).not.toHaveBeenCalled()
  })

  it('withdraws a response during parsing on both an announced and a silent session change', async () => {
    for (const announced of [true, false]) {
      let parsed = false
      transport.fetch.mockImplementationOnce(async () => ({
        ok: true,
        async json() {
          if (announced) {
            for (const fn of transport.listeners) fn()
          } else transport.session = 'replacement'
          parsed = true
          return { ok: true, data: valid }
        },
      }))
      await expect(read()).rejects.toThrow(error)
      expect(parsed).toBe(true)
      const init = transport.fetch.mock.calls.at(-1)![1]
      expect(init.signal.aborted).toBe(true)
      expect(init.assertSession).toThrow(error)
    }
  })

  it('rejects a late summary when only its supplied tenant changes', async () => {
    const editableScope = { ...scope }
    transport.fetch.mockImplementationOnce(async () => {
      editableScope.tenantId = 'new-synthetic-scope'
      return Response.json({ ok: true, data: valid })
    })
    await expect(readDeferredSummary(editableScope, 'A')).rejects.toMatchObject({ message: error })
    expect(transport.fetch.mock.calls[0][1].signal.aborted).toBe(true)
  })

  it('aborts a pending read when another tab changes the browser tenant hint', async () => {
    let finish!: (response: Response) => void
    transport.fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const pending = read()
    try {
      localStorage.setItem('tenantId', 'synthetic-new')
      window.dispatchEvent(new StorageEvent('storage', { key: 'tenantId' }))
      expect(transport.fetch.mock.calls[0][1].signal.aborted).toBe(true)
      finish(Response.json({ ok: true, data: valid }))
      await expect(pending).rejects.toMatchObject({ message: error })
    } finally {
      localStorage.removeItem('tenantId')
    }
  })
})
