/**
 * MO-A2b fail closed after the latch (src/org/multi-org-fence.ts).
 * - a fenced process answers 503 MULTI_ORG_LATCHED on every API path but health, session and platform-organization
 *   endpoints (matched by whole segment, without regard to case); non-API paths pass;
 * - fencing is sticky; a running check notifies once and stops polling.
 */
import type { NextFunction, Request, Response } from 'express'
import { describe, expect, it, vi } from 'vitest'
import { MultiOrgFence } from '../../src/org/multi-org-fence'
import { MULTI_ORG_FENCE_EXEMPT_PREFIXES, MULTI_ORG_FENCE_EXEMPT_SESSION_ENDPOINTS, multiOrgFenceMiddleware } from '../../src/routes/multi-org-fence-middleware'
import type { MultiOrgLatch } from '../../src/org/multi-org-mode'

function run(fence: MultiOrgFence, path: string, method = 'GET') {
  const res = { statusCode: 200, body: undefined as unknown, headers: {} as Record<string, string>,
    status(code: number) { this.statusCode = code; return this }, json(body: unknown) { this.body = body; return this },
    setHeader(name: string, value: string) { this.headers[name] = value; return this } }
  const next = vi.fn() as unknown as NextFunction
  multiOrgFenceMiddleware(fence)({ path, method } as Request, res as unknown as Response, next)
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
    for (const path of ['/health', '/api/health', '/api/admin/orgs', '/api/admin/orgs/registry/close', '/api/admin/directory/sources/readiness', '/', '/index.html', '/assets/app.js']) {
      expect(run(fence, path).passed, path).toBe(true)
    }
    expect(MULTI_ORG_FENCE_EXEMPT_PREFIXES).toEqual(['/health', '/api/health', '/api/admin/orgs', '/api/admin/directory/sources'])
  })

  it('serves only the listed session endpoints under /api/auth, by method and exact path (round 6 A2B-1a)', async () => {
    const fence = fenceOf('latched')
    await fence.check()
    for (const [method, path] of [['POST', '/api/auth/login'], ['POST', '/API/AUTH/LOGOUT'], ['POST', '/api/auth/refresh-token/'],
      ['GET', '/api/auth/me'], ['get', '/api/auth/verify']]) {
      expect(run(fence, path, method).passed, `${method} ${path}`).toBe(true)
    }
    for (const [method, path] of [['GET', '/api/auth/users'], ['GET', '/api/auth/login'], ['POST', '/api/auth/me'], ['POST', '/api/auth/register'],
      ['POST', '/api/auth/invite/accept'], ['GET', '/api/auth/sessions'], ['GET', '/api/auth/session-orgs'], ['POST', '/api/auth/dingtalk/callback'],
      ['POST', '/api/auth/login/dingtalk/container'], ['POST', '/api/auth/security-actions/x'], ['GET', '/api/auth/me/extra'], ['GET', '/api/auth']]) {
      const { res, passed } = run(fence, path, method)
      expect(passed, `${method} ${path}`).toBe(false)
      expect(res.statusCode).toBe(503)
    }
    expect(MULTI_ORG_FENCE_EXEMPT_SESSION_ENDPOINTS).toEqual([['POST', '/api/auth/login'], ['POST', '/api/auth/logout'],
      ['POST', '/api/auth/refresh-token'], ['GET', '/api/auth/me'], ['GET', '/api/auth/verify']])
  })

  it('fences on an unknown latch too; an unreachable database fences only at startup, and provisionally', async () => {
    expect(await fenceOf('unknown').check()).toBe(true)
    expect(await fenceOf('unreachable').check()).toBe(false)
    const starting = fenceOf('unreachable')
    expect(await starting.checkAtStartup()).toBe(true)
    expect(starting.isProvisional()).toBe(true)
    for (const latch of ['no_database', 'not_installed', 'absent'] as const) expect(await fenceOf(latch).checkAtStartup(), latch).toBe(false)
    expect(await fenceOf('unreachable', true).checkAtStartup()).toBe(false)
    const latched = fenceOf('latched')
    expect(await latched.checkAtStartup()).toBe(true)
    expect(latched.isProvisional()).toBe(false)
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

  it('a provisional fence keeps reading while unreachable, restarts once when the latch reads not down, and stays fenced when it reads down (round 6 A2B-1b)', async () => {
    for (const [next, recovers] of [['absent', true], ['not_installed', true], ['no_database', true], ['latched', false], ['unknown', false]] as const) {
      let latch: MultiOrgLatch = 'unreachable'
      const onFenced = vi.fn(), onRecovered = vi.fn()
      const fence = new MultiOrgFence({ readLatch: async () => latch, strict: () => false, onFenced, onRecovered })
      expect(await fence.checkAtStartup()).toBe(true)
      await fence.tick()
      expect(onRecovered, next).not.toHaveBeenCalled()
      expect(fence.isProvisional()).toBe(true)
      latch = next
      await fence.tick()
      await fence.tick()
      expect(onRecovered.mock.calls, next).toEqual(recovers ? [[next]] : [])
      expect(onFenced, next).not.toHaveBeenCalled()
      expect(fence.isFenced(), next).toBe(true)
      expect(fence.isProvisional(), next).toBe(recovers)
    }
  })

  it('a running process that loses the database keeps serving until a read succeeds', async () => {
    let latch: MultiOrgLatch = 'absent'
    const onFenced = vi.fn(), onRecovered = vi.fn()
    const fence = new MultiOrgFence({ readLatch: async () => latch, strict: () => false, onFenced, onRecovered })
    expect(await fence.checkAtStartup()).toBe(false)
    latch = 'unreachable'
    await fence.tick()
    expect(fence.isFenced()).toBe(false)
    latch = 'latched'
    await fence.tick()
    expect(onFenced).toHaveBeenCalledWith('latched')
    expect(onRecovered).not.toHaveBeenCalled()
  })
})
