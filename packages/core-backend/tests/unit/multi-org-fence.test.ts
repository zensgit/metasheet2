/**
 * MO-A2b fail closed after the latch (src/org/multi-org-fence.ts).
 * - a fenced process answers 503 MULTI_ORG_LATCHED on every API path but health, session and platform-organization
 *   endpoints (matched by whole segment, without regard to case); non-API paths pass;
 * - fencing is sticky; a running check notifies once and stops polling.
 */
import type { NextFunction, Request, Response } from 'express'
import { describe, expect, it, vi } from 'vitest'
import { MultiOrgFence } from '../../src/org/multi-org-fence'
import { MULTI_ORG_FENCE_EXEMPT_PREFIXES, multiOrgFenceMiddleware } from '../../src/routes/multi-org-fence-middleware'
import type { MultiOrgLatch } from '../../src/org/multi-org-mode'

function run(fence: MultiOrgFence, path: string) {
  const res = { statusCode: 200, body: undefined as unknown, headers: {} as Record<string, string>,
    status(code: number) { this.statusCode = code; return this }, json(body: unknown) { this.body = body; return this },
    setHeader(name: string, value: string) { this.headers[name] = value; return this } }
  const next = vi.fn() as unknown as NextFunction
  multiOrgFenceMiddleware(fence)({ path } as Request, res as unknown as Response, next)
  return { res, passed: (next as unknown as ReturnType<typeof vi.fn>).mock.calls.length === 1 }
}

const fenceOf = (latch: MultiOrgLatch, strict = false) => new MultiOrgFence({ readLatch: async () => latch, strict: () => strict })

describe('MO-A2b fence middleware', () => {
  it('passes everything while not fenced, and before the first check', async () => {
    const fence = fenceOf('absent')
    expect(run(fence, '/api/plugins').passed).toBe(true)
    await fence.check()
    expect(run(fence, '/api/plugins').passed).toBe(true)
    expect(run(fenceOf('latched', true), '/api/plugins').passed).toBe(true)
  })

  it('answers 503 on business API paths and passes the exempt ones once fenced', async () => {
    const fence = fenceOf('latched')
    expect(await fence.check()).toBe(true)
    for (const path of ['/api/plugins', '/api/multitable/sheets/s1/records', '/api/approvals', '/api/admin/users', '/api/admin/directory/integrations', '/api/authx', '/api/admin/orgsx', '/api/admin/directory/sourcesx', '/api']) {
      const { res, passed } = run(fence, path)
      expect(passed, path).toBe(false)
      expect(res.statusCode).toBe(503)
      expect(res.body).toEqual({ ok: false, error: { code: 'MULTI_ORG_LATCHED', message: 'Multi-organization data is latched and this server is not in strict mode' } })
      expect(res.headers['Cache-Control']).toBe('no-store')
    }
    for (const path of ['/health', '/api/health', '/api/auth/login', '/API/AUTH/me', '/api/admin/orgs', '/api/admin/orgs/registry/close', '/api/admin/directory/sources/readiness', '/', '/index.html', '/assets/app.js']) {
      expect(run(fence, path).passed, path).toBe(true)
    }
    expect(MULTI_ORG_FENCE_EXEMPT_PREFIXES).toEqual(['/health', '/api/health', '/api/auth', '/api/admin/orgs', '/api/admin/directory/sources'])
  })

  it('fences on an unknown latch too, but not on an unreachable database', async () => {
    expect(await fenceOf('unknown').check()).toBe(true)
    expect(await fenceOf('unreachable').check()).toBe(false)
  })
})

describe('MO-A2b fence while running', () => {
  it('stays fenced once fenced, and notifies once', async () => {
    let latch: MultiOrgLatch = 'absent'
    const onFenced = vi.fn()
    const fence = new MultiOrgFence({ readLatch: async () => latch, strict: () => false, onFenced })
    await fence.tick()
    expect(onFenced).not.toHaveBeenCalled()
    latch = 'latched'
    await fence.tick()
    latch = 'absent'
    await fence.tick()
    expect(onFenced).toHaveBeenCalledTimes(1)
    expect(onFenced).toHaveBeenCalledWith('latched')
    expect(fence.isFenced()).toBe(true)
  })

  it('polls on its own and stops polling once it has notified', async () => {
    vi.useFakeTimers()
    try {
      let reads = 0
      const onFenced = vi.fn()
      const fence = new MultiOrgFence({ readLatch: async () => (++reads >= 3 ? 'latched' : 'absent'), strict: () => false, onFenced, pollMs: 100 })
      fence.start()
      for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(100)
      expect(onFenced).toHaveBeenCalledTimes(1)
      expect(reads).toBe(3)
    } finally { vi.useRealTimers() }
  })
})
