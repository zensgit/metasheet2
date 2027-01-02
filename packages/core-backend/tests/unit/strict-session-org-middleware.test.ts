/**
 * MO-S1, the two request-level halves of strict sessions, on fakes (the real server and database are in
 * tests/integration/strict-session.db.test.ts):
 * - the session gate (src/auth/jwt-middleware.ts) fills no organization from a header in strict mode;
 * - the gate behind it (src/routes/strict-session-org-middleware.ts) lets a session request through only with an
 *   active organization, asks nothing of other requests, and reads nothing in compatibility mode.
 */
import type { Request, Response } from 'express'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const authMocks = vi.hoisted(() => ({ verifyToken: vi.fn(), readTokenPayload: vi.fn() }))
vi.mock('../../src/auth/AuthService', () => ({ authService: authMocks }))
vi.mock('../../src/db/pg', () => ({ pool: null, query: vi.fn(), transaction: vi.fn() }))

import { jwtAuthMiddleware, optionalJwtAuthMiddleware } from '../../src/auth/jwt-middleware'
import {
  isPublicFormSession, isSessionJwtRequest, markPublicFormSession, markSessionJwtRequest, setAsideSessionRefusal,
} from '../../src/auth/session-request-mark'
import { getRequestContext, runWithRequestContext } from '../../src/context/request-context'
import { actingOrgOf } from '../../src/org/acting-org'
import { markRequestStrict } from '../../src/org/multi-org-mode'
import { strictSessionOrgMiddleware } from '../../src/routes/strict-session-org-middleware'

type Stub = { statusCode: number; body: unknown; headers: Record<string, string>; removed: string[] } & Record<string, unknown>

function response(): Stub {
  const res: Stub = {
    statusCode: 200, body: undefined, headers: {}, removed: [],
    status(code: number) { res.statusCode = code; return res },
    json(body: unknown) { res.body = body; return res },
    setHeader(name: string, value: string) { res.headers[name] = value },
    removeHeader(name: string) { res.removed.push(name) },
  }
  return res
}

function request(fields: Record<string, unknown> = {}): Request {
  return { method: 'GET', path: '/api/things', originalUrl: '/api/things', headers: {}, query: {}, body: {}, ...fields } as unknown as Request
}

function session(strict: boolean, fields: Record<string, unknown> = {}): Request {
  const req = request({ user: { id: 'u1' }, ...fields })
  markRequestStrict(req, strict)
  markSessionJwtRequest(req)
  return req
}

/** Runs the gate with a fake membership read; `status: null` means no active membership. */
async function gate(req: Request, status: string | null | Error = 'active') {
  const query = vi.fn(async () => {
    if (status instanceof Error) throw status
    return { rows: status === null ? [] : [{ status }] }
  })
  const res = response()
  const next = vi.fn()
  await strictSessionOrgMiddleware(query)(req, res as unknown as Response, next)
  return { res, next, query }
}

const refusal = (res: Stub): string | undefined => (res.body as { error?: { code?: string } } | undefined)?.error?.code

describe('MO-S1 session gate: the header fills no organization in strict mode', () => {
  beforeEach(() => vi.clearAllMocks())

  for (const [strict, filled] of [[false, 'org-a'], [true, undefined]] as const) {
    it(`${strict ? 'strict' : 'compatibility'} mode, a session without a claim and x-tenant-id: req.user.tenantId is ${filled ?? 'left empty'}`, async () => {
      authMocks.verifyToken.mockResolvedValue({ id: 'u1' })
      const req = request({ headers: { authorization: 'Bearer t', 'x-tenant-id': 'org-a' } })
      markRequestStrict(req, strict)
      const next = vi.fn()
      await jwtAuthMiddleware(req, response() as unknown as Response, next)
      expect(next).toHaveBeenCalled()
      expect((req.user as { tenantId?: string }).tenantId).toBe(filled)
      expect(req.authenticatedTenantId).toBeUndefined()
      expect(isSessionJwtRequest(req)).toBe(true)
      expect(authMocks.verifyToken.mock.calls[0]).toEqual(strict
        ? ['t', { multiOrgStrict: true, throwOnReadFailure: true }]
        : ['t', { throwOnReadFailure: true }])
    })
  }

  it('optional public-form authentication does not mark the request as a session request', async () => {
    authMocks.verifyToken.mockResolvedValue({ id: 'u1' })
    const req = request({ headers: { authorization: 'Bearer t' } })
    await optionalJwtAuthMiddleware(req, response() as unknown as Response, vi.fn())
    expect(req.user).toBeDefined()
    expect(isSessionJwtRequest(req)).toBe(false)
    expect(isPublicFormSession(req)).toBe(true)
  })

  it('the acting organization is the verified claim, never a header, body, query or user field', () => {
    const req = request({
      headers: { 'x-tenant-id': 'org-h', 'x-org-id': 'org-h' }, query: { orgId: 'org-q' }, body: { orgId: 'org-b' },
      user: { id: 'u1', tenantId: 'org-u', orgId: 'org-u' },
    })
    expect(actingOrgOf(req)).toBeNull()
    req.authenticatedTenantId = '  org-s  '
    expect(actingOrgOf(req)).toBe('org-s')
  })
})

describe('MO-S1 strict session gate', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authMocks.readTokenPayload.mockReturnValue(null)
  })

  it('lets a member of an active organization through and leaves the response alone', async () => {
    const { res, next, query } = await gate(session(true, { authenticatedTenantId: 'org-a' }))
    expect(res.headers).toEqual({})
    expect(res.removed).toEqual([])
    expect(next).toHaveBeenCalled()
    expect(query.mock.calls[0][1]).toEqual(['u1', 'org-a'])
  })

  it('refuses a session without an organization with 403 SESSION_ORG_REQUIRED and reads nothing', async () => {
    const { res, next, query } = await gate(session(true))
    expect([res.statusCode, refusal(res)]).toEqual([403, 'SESSION_ORG_REQUIRED'])
    expect(res.headers['Cache-Control']).toBe('no-store')
    expect(next).not.toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
  })

  for (const status of ['suspended', 'closed']) {
    it(`refuses a ${status} organization with 403 ORG_NOT_ACTIVE, also when the gate already dropped the claim`, async () => {
      const kept = await gate(session(true, { authenticatedTenantId: 'org-a' }), status)
      expect([kept.res.statusCode, refusal(kept.res)]).toEqual([403, 'ORG_NOT_ACTIVE'])
      authMocks.readTokenPayload.mockReturnValue({ tenantId: 'org-a' })
      const dropped = await gate(session(true, { headers: { authorization: 'Bearer t' } }), status)
      expect([dropped.res.statusCode, refusal(dropped.res)]).toEqual([403, 'ORG_NOT_ACTIVE'])
      expect(dropped.next).not.toHaveBeenCalled()
    })
  }

  it('refuses a membership that is gone with 403 SESSION_ORG_REQUIRED', async () => {
    const { res, next } = await gate(session(true, { authenticatedTenantId: 'org-a' }), null)
    expect([res.statusCode, refusal(res)]).toEqual([403, 'SESSION_ORG_REQUIRED'])
    expect(next).not.toHaveBeenCalled()
  })

  it('never acts on a claim the session gate did not verify', async () => {
    authMocks.readTokenPayload.mockReturnValue({ tenantId: 'org-a' })
    const { res, next } = await gate(session(true, { headers: { authorization: 'Bearer t' } }), 'active')
    expect([res.statusCode, refusal(res)]).toEqual([403, 'SESSION_ORG_REQUIRED'])
    expect(next).not.toHaveBeenCalled()
  })

  it('answers 503 when the membership cannot be read', async () => {
    const { res, next } = await gate(session(true, { authenticatedTenantId: 'org-a' }), new Error('down'))
    expect([res.statusCode, refusal(res)]).toEqual([503, 'AUTH_UNAVAILABLE'])
    expect(next).not.toHaveBeenCalled()
  })

  it('asks nothing in compatibility mode', async () => {
    const { next, query } = await gate(session(false))
    expect(next).toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
  })

  it('asks nothing of a request that did not come in on a session token', async () => {
    const req = request({ user: { id: 'u1' } })
    markRequestStrict(req, true)
    const { next, query } = await gate(req)
    expect(next).toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
  })

  const exempt: Array<[string, string]> = [
    ['POST', '/api/auth/login'], ['POST', '/api/auth/logout'], ['POST', '/api/auth/refresh-token'], ['GET', '/api/auth/me'],
    ['GET', '/api/auth/verify'], ['GET', '/api/auth/session-orgs'], ['POST', '/api/auth/session-org'],
    ['POST', '/api/auth/password/change'], ['GET', '/API/Auth/Me/'],
    ['GET', '/api/admin/orgs'], ['POST', '/api/admin/orgs/org-a/resume'], ['GET', '/api/admin/directory/sources/readiness'],
  ]
  for (const [method, path] of exempt) {
    it(`does not ask an organization of ${method} ${path}`, async () => {
      const { next, query } = await gate(session(true, { method, path }))
      expect(next).toHaveBeenCalled()
      expect(query).not.toHaveBeenCalled()
    })
  }

  const gated: Array<[string, string]> = [
    ['GET', '/api/auth/users'], ['GET', '/api/auth/sessions'], ['GET', '/api/auth/session-org'], ['POST', '/api/auth/me'],
    ['GET', '/api/auth/me/extra'], ['GET', '/api/admin/orgsX'], ['GET', '/api/admin/users'], ['GET', '/api/admin/directory/integrations'],
  ]
  for (const [method, path] of gated) {
    it(`asks an organization of ${method} ${path}`, async () => {
      const { res, next } = await gate(session(true, { method, path }))
      expect(res.statusCode).toBe(403)
      expect(next).not.toHaveBeenCalled()
    })
  }
})

describe('MO-S1 strict session gate: a session on a public-form request', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authMocks.readTokenPayload.mockReturnValue(null)
  })

  function formSession(strict: boolean, fields: Record<string, unknown> = {}): Request {
    const req = request({ method: 'POST', path: '/api/multitable/views/v1/submit', user: { id: 'u1' }, ...fields })
    markRequestStrict(req, strict)
    markPublicFormSession(req)
    return req
  }

  it('keeps the session of a member of an active organization', async () => {
    const req = formSession(true, { authenticatedTenantId: 'org-a' })
    const { next } = await gate(req)
    expect(next).toHaveBeenCalled()
    expect(req.user).toEqual({ id: 'u1' })
    expect(req.authenticatedTenantId).toBe('org-a')
    expect(setAsideSessionRefusal(req)).toBeUndefined()
  })

  const unusable: Array<[string, Record<string, unknown>, string | null | Error, number, string]> = [
    ['without an organization', {}, 'active', 403, 'SESSION_ORG_REQUIRED'],
    ['whose membership is gone', { authenticatedTenantId: 'org-a' }, null, 403, 'SESSION_ORG_REQUIRED'],
    ['of a suspended organization', { authenticatedTenantId: 'org-a' }, 'suspended', 403, 'ORG_NOT_ACTIVE'],
    ['that cannot be checked', { authenticatedTenantId: 'org-a' }, new Error('down'), 503, 'AUTH_UNAVAILABLE'],
  ]
  for (const [name, fields, status, code, errorCode] of unusable) {
    it(`sets aside a session ${name}: the request goes on as anonymous, carrying the gate's own answer`, async () => {
      const req = formSession(true, fields)
      const { res, next } = await gate(req, status)
      expect(next).toHaveBeenCalled()
      expect([res.statusCode, res.body]).toEqual([200, undefined])
      expect(req.user).toBeUndefined()
      expect(req.authenticatedTenantId).toBeUndefined()
      const later = response()
      setAsideSessionRefusal(req)!(later as unknown as Response)
      expect([later.statusCode, refusal(later)]).toEqual([code, errorCode])
    })
  }

  it('takes the organization of a session set aside out of the running context as well', async () => {
    const remaining = (status: string) => runWithRequestContext({ correlationId: 'c1', authenticatedTenantId: 'org-a' }, async () => {
      await gate(formSession(true, { authenticatedTenantId: 'org-a' }), status)
      return getRequestContext()?.authenticatedTenantId
    })
    expect(await remaining('active')).toBe('org-a')
    expect(await remaining('suspended')).toBeUndefined()
  })

  it('leaves the session alone in compatibility mode and reads nothing', async () => {
    const req = formSession(false)
    const { next, query } = await gate(req)
    expect(next).toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
    expect(req.user).toEqual({ id: 'u1' })
    expect(setAsideSessionRefusal(req)).toBeUndefined()
  })
})
