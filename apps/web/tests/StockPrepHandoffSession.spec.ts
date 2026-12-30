import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { onMultitableBeforeSend } from '../src/multitable/api/beforeSend'
import { MultitableApiClient } from '../src/multitable/api/client'

const requests = {
  material: (client: MultitableApiClient) => client.getStockPrepHandoffMaterial('row', { sheetId: 'sheet' }),
  list: (client: MultitableApiClient) => client.listStockPrepHandoffs('sheet'),
  detail: (client: MultitableApiClient) => client.getStockPrepHandoff('sheet', 'batch'),
  create: (client: MultitableApiClient) => client.createStockPrepHandoff('sheet', 'op', ['row']),
  update: (client: MultitableApiClient) => client.updateStockPrepHandoffRow('sheet', 'batch', 'row', {
    operationId: 'op', action: 'save', expectedVersion: 1, result: 'synthetic',
  }),
  complete: (client: MultitableApiClient) => client.completeStockPrepHandoff('sheet', 'batch', 'op', 1),
  retry: (client: MultitableApiClient) => client.retryStockPrepFlow('sheet', 'batch', 'op', 1, 'entry', 'flow'),
  context: (client: MultitableApiClient) => client.getStockPrepFlowContext('instance'),
}

describe('handoff requests stay bound to the session that sent them', () => {
  const location = Object.getOwnPropertyDescriptor(window, 'location')!
  const replace = vi.fn()
  const fetchMock = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()
  const client = new MultitableApiClient()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', fetchMock.mockReset())
    replace.mockReset()
    Object.defineProperty(window, 'location', {
      configurable: true, value: { ...window.location, pathname: '/multitable', replace },
    })
    localStorage.clear()
    localStorage.setItem('auth_token', 'synthetic-session-a')
  })

  afterEach(() => {
    vi.runOnlyPendingTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    Object.defineProperty(window, 'location', location)
    localStorage.clear()
  })

  it('stops a write if the session changes just before dispatch', async () => {
    const off = onMultitableBeforeSend(() => localStorage.setItem('auth_token', 'synthetic-session-b'))
    try {
      await expect(requests.update(client)).rejects.toBeInstanceOf(Error)
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      off()
    }
  })

  it.each(['tenantId', 'workspaceId'])('blocks a write if only %s changes before dispatch', async key => {
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true, data: { id: 'other' } }))
    const off = onMultitableBeforeSend(() => localStorage.setItem(key, 'synthetic-next'))
    try {
      const error: unknown = await requests.update(client).catch(reason => reason)
      expect(fetchMock.mock.calls.length).toBe(0)
      expect(error).toMatchObject({ message: 'Handoff session changed' })
    } finally {
      off()
    }
  })

  it('does not send when the browser scope cannot be read', async () => {
    Object.defineProperty(window.location, 'search', { get: () => { throw new Error('unreadable') } })
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true, data: { batches: [] } }))
    await expect(requests.list(client)).rejects.toThrow('Handoff session changed')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(['tenantId', 'workspaceId'])('discards an old 401 after the URL %s changes without a new token', async key => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    const pending = requests.context(client)
    Object.defineProperty(window.location, 'search', { value: '?' + key + '=synthetic-next' })
    const error: unknown = await pending.catch(reason => reason)
    expect(localStorage.getItem('auth_token')).toBe('synthetic-session-a')
    expect(replace).not.toHaveBeenCalled()
    expect(error).toMatchObject({ message: 'Handoff session changed' })
    expect(error).not.toHaveProperty('status')
  })

  it.each([200, 409])('drops a %s body when only the workspace changes during parsing', async status => {
    const response = new Response(null, { status })
    vi.spyOn(response, 'text').mockImplementationOnce(async () => {
      localStorage.setItem('workspaceId', 'workspace-b')
      return JSON.stringify(status === 200 ? { ok: true, data: { projectNo: 'other' } } : { error: { code: 'OLD' } })
    })
    fetchMock.mockResolvedValueOnce(response)
    const error: unknown = await requests.update(client).catch(reason => reason)
    expect(error).toMatchObject({ message: 'Handoff session changed' })
    expect(error).not.toHaveProperty('status')
    expect(error).not.toHaveProperty('code')
  })

  it.each(['no event', 'storage', 'focus', 'popstate'])('prevents replay when a scope change occurs during backoff (%s)', async source => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(Response.json({ ok: true, data: { id: 'old' } }))
    const pending = requests.detail(client).catch(reason => reason)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    localStorage.setItem('tenantId', 'synthetic-b')
    if (source !== 'no event') {
      window.dispatchEvent(new Event(source))
      // Returning to the same hints cannot revive an observed obsolete request.
      localStorage.removeItem('tenantId')
    }
    await vi.runAllTimersAsync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await pending).toMatchObject({ message: 'Handoff session changed' })
  })

  it.each(Object.keys(requests) as (keyof typeof requests)[])('ignores a late %s 401 before it can sign out a new account', async operation => {
    let finish!: (response: Response) => void
    fetchMock.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const pending = requests[operation](client)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    localStorage.setItem('auth_token', 'synthetic-session-b')
    localStorage.setItem('user_permissions', '["synthetic-read"]')
    finish(new Response(null, { status: 401 }))

    await expect(pending).rejects.toBeInstanceOf(Error)
    expect(localStorage.getItem('auth_token')).toBe('synthetic-session-b')
    expect(localStorage.getItem('user_permissions')).toBe('["synthetic-read"]')
    expect(replace).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('ignores a previous account’s forced password change', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'PASSWORD_CHANGE_REQUIRED' } }), { status: 403 }))
    const pending = requests.retry(client)
    localStorage.setItem('auth_token', 'synthetic-session-b')
    await expect(pending).rejects.toBeInstanceOf(Error)
    expect(replace).not.toHaveBeenCalled()
  })

  it('does not replay a delayed read under an old session', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { id: 'old' } })))
    const pending = requests.detail(client).catch(() => 'rejected')
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    localStorage.setItem('auth_token', 'synthetic-session-b')
    await vi.runAllTimersAsync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await pending).toBe('rejected')
  })

  it('allows a delayed read to recover in the original session', async () => {
    const data = { available: true, canCreate: false, batches: [] }
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data })))
    const pending = requests.list(client)
    await vi.runAllTimersAsync()
    await expect(pending).resolves.toEqual(data)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('discards business values when the session changes while the response body is read', async () => {
    const response = new Response()
    vi.spyOn(response, 'text').mockImplementationOnce(async () => {
      localStorage.setItem('auth_token', 'synthetic-session-b')
      return JSON.stringify({ ok: true, data: { projectNo: 'old-project', rows: [] } })
    })
    fetchMock.mockResolvedValueOnce(response)
    await expect(requests.context(client)).rejects.toBeInstanceOf(Error)
  })

  it('retains the normal login redirect and status for an expired current session', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    await expect(requests.update(client)).rejects.toMatchObject({ status: 401 })
    expect(localStorage.getItem('auth_token')).toBeNull()
    expect(replace).toHaveBeenCalledWith(expect.stringMatching(/^\/login/))
  })

  it('honors a mandatory password change for the current account', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'PASSWORD_CHANGE_REQUIRED' } }), { status: 403 }))
    await expect(requests.retry(client)).rejects.toMatchObject({ status: 403 })
    expect(replace).toHaveBeenCalledWith('/force-password-change')
    expect(localStorage.getItem('auth_token')).toBe('synthetic-session-a')
  })

  it('preserves ordinary denial and conflict status for the current editor', async () => {
    for (const status of [403, 409]) {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'SYNTHETIC' } }), { status }))
      await expect(requests.update(client)).rejects.toMatchObject({ status, code: 'SYNTHETIC' })
    }
    expect(localStorage.getItem('auth_token')).toBe('synthetic-session-a')
    expect(replace).not.toHaveBeenCalled()
  })

  it.each([403, 404, 409, 410])('keeps HTTP %s actionable even if its response stream breaks', async status => {
    const response = new Response(null, { status })
    vi.spyOn(response, 'text').mockRejectedValueOnce(new TypeError('stream closed'))
    fetchMock.mockResolvedValueOnce(response)
    await expect(requests.update(client)).rejects.toMatchObject({ status })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('still reads the current workflow with the caller’s abort signal', async () => {
    const data = { sheetId: 'sheet', batchId: 'batch', viewId: 'view', projectNo: 'synthetic', fields: [], rows: [] }
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data })))
    const { signal } = new AbortController()
    await expect(client.getStockPrepFlowContext('instance', signal)).resolves.toEqual(data)
    expect(fetchMock.mock.calls[0][1]?.signal).toBe(signal)
  })
})
