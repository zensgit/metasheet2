import { describe, expect, it, vi } from 'vitest'
import { Transport } from '../src/core/transport.js'

const baseUrl = 'https://demo.invalid'

describe('identity transport', () => {
  it.each([301, 302, 307, 308])('rejects %d without forwarding credentials', async (status) => {
    const send = vi.fn(async () => new Response(null, { status, headers: { location: 'https://other.invalid' } }))
    const transport = new Transport(baseUrl, 15000, send)
    await expect(transport.request('synthetic', 'GET', '/api/auth/me', 'session'))
      .rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith(baseUrl + '/api/auth/me', expect.objectContaining({
      redirect: 'manual',
      headers: { authorization: 'Bearer synthetic' },
    }))
  })

  it('uses an anonymous login with exact password including spaces', async () => {
    const send = vi.fn(async () => Response.json({ success: true }))
    await new Transport(baseUrl, 15000, send).login(' demo ', ' sample ')
    expect(send).toHaveBeenCalledWith(baseUrl + '/api/auth/login', expect.objectContaining({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      redirect: 'manual',
      body: JSON.stringify({ identifier: 'demo', password: ' sample ' }),
    }))
  })

  it('cancels a request at the shared deadline and refuses further requests', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
    try {
      const send = vi.fn<Parameters<typeof fetch>, Promise<Response>>(async () => Response.json({ success: true }))
      const transport = new Transport(baseUrl, 1000, send)
      await transport.request('synthetic', 'GET', '/api/auth/me', 'session')
      await vi.advanceTimersByTimeAsync(800)
      let started!: () => void
      const ready = new Promise<void>((resolve) => { started = resolve })
      send.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        started()
      }))
      const pending = transport.request('synthetic', 'GET', '/api/auth/session-orgs', 'organization')
      const assertion = expect(pending).rejects.toMatchObject({ code: 'TIMEOUT', exitCode: 7 })
      await ready
      await vi.advanceTimersByTimeAsync(200)
      await assertion
      await expect(transport.login('demo', 'demo')).rejects.toMatchObject({ code: 'TIMEOUT' })
      expect(send).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([[400, 2], [422, 2], [404, 5], [409, 6], [413, 6], [503, 7]])(
    'maps status %d to exit %d without leaking server fields', async (status, exitCode) => {
      const result = new Transport(baseUrl, 1000, async () => Response.json({ message: 'secret' }, { status }))
      const call = result.request('synthetic', 'GET', '/api/auth/me', 'session')
      await expect(call).rejects.toMatchObject({ exitCode, message: expect.not.stringContaining('secret') })
    },
  )

  it('allows an identifier that contains a forbidden query name and rejects that name as a key', async () => {
    const send = vi.fn(async () => Response.json({ ok: true }))
    const transport = new Transport(baseUrl, 15000, send)
    await transport.get('synthetic', '/api/integration/stock-preparation/snapshot-batches?projectId=proj-tenantId-1')
    expect(send).toHaveBeenCalledTimes(1)
    await expect(transport.get('synthetic', '/api/integration/stock-preparation/snapshot-batches?projectId=demo-project&tenantId=other'))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('rejects unregistered operations before fetch', async () => {
    const send = vi.fn()
    const transport = new Transport(baseUrl, 15000, send)
    await expect(transport.request('synthetic', 'POST', '/api/auth/logout', 'session'))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(send).not.toHaveBeenCalled()
  })
})
