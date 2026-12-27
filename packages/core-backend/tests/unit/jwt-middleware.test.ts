import { randomUUID } from 'node:crypto'
import type { Request, Response, NextFunction } from 'express'
import * as jwt from 'jsonwebtoken'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const authServiceMocks = vi.hoisted(() => ({
  verifyToken: vi.fn(),
}))

const metricsMocks = vi.hoisted(() => ({
  jwtAuthFail: { inc: vi.fn() },
  authFailures: { inc: vi.fn() },
}))

const db = vi.hoisted(() => ({ query: vi.fn(), transaction: vi.fn(), getInternalPool: () => null }))
vi.mock('../../src/integration/db/connection-pool', () => ({ poolManager: { get: () => db } }))
vi.mock('../../src/security/SecretManager', () => ({ secretManager: { get: () => process.env.JWT_SECRET } }))
vi.mock('../../src/rbac/service', () => ({
  isAdmin: async () => false,
  listUserPermissions: async () => ['attendance:read'],
}))

vi.mock('../../src/auth/AuthService', () => ({
  authService: authServiceMocks,
}))

vi.mock('../../src/metrics/metrics', () => ({
  metrics: metricsMocks,
}))

import { isPublicFormAuthBypass, isWhitelisted, jwtAuthMiddleware, optionalJwtAuthMiddleware } from '../../src/auth/jwt-middleware'
import { markRequestStrict } from '../../src/org/multi-org-mode'

describe('jwt auth whitelist', () => {
  it('does not whitelist metrics endpoints anymore', () => {
    expect(isWhitelisted('/metrics')).toBe(false)
    expect(isWhitelisted('/metrics/prom')).toBe(false)
  })

  it('allows DingTalk launch without a bearer token', () => {
    expect(isWhitelisted('/api/auth/dingtalk/launch')).toBe(true)
    // The gate passes `req.path`, which Express has ALREADY stripped of the query string — a launch
    // request carrying `?redirect=...` still arrives here as the bare path asserted above. The
    // query-suffixed string is therefore not an input this predicate can receive, and the exception
    // table is anchored, so it does not match: an exception covers the path it names, not strings that
    // merely begin with it.
    expect(isWhitelisted('/api/auth/dingtalk/launch?redirect=%2Fdashboard')).toBe(false)
  })

  it('an exception covers the path it names, not longer paths that start with it', () => {
    // Positive control first: without this, a globally broken matcher would satisfy the negatives below.
    expect(isWhitelisted('/api/auth/dingtalk/callback')).toBe(true)
    expect(isWhitelisted('/api/auth/dingtalk/callback-relay')).toBe(false)
    expect(isWhitelisted('/api/health')).toBe(true)
    expect(isWhitelisted('/api/healthcheck')).toBe(false)
  })

  it('allows DingTalk callback without a bearer token', () => {
    expect(isWhitelisted('/api/auth/dingtalk/callback')).toBe(true)
  })

  it('allows public form context when a public token is present', () => {
    expect(isPublicFormAuthBypass({
      method: 'GET',
      path: '/api/multitable/form-context',
      query: { publicToken: 'pub_123' },
      body: undefined,
    } as unknown as Request)).toBe(true)
  })

  it('allows public form submission when a public token is present', () => {
    expect(isPublicFormAuthBypass({
      method: 'POST',
      path: '/api/multitable/views/view_public_form/submit',
      query: { publicToken: 'pub_123' },
      body: undefined,
    } as unknown as Request)).toBe(true)
  })

  it('does not allow sibling multitable routes without an exact public form path', () => {
    expect(isPublicFormAuthBypass({
      method: 'GET',
      path: '/api/multitable/views/view_public_form',
      query: { publicToken: 'pub_123' },
      body: undefined,
    } as unknown as Request)).toBe(false)
  })

  it('does not allow public form routes without a token', () => {
    expect(isPublicFormAuthBypass({
      method: 'GET',
      path: '/api/multitable/form-context',
      query: {},
      body: undefined,
    } as unknown as Request)).toBe(false)
  })
})

describe('jwt auth middleware', () => {
  it('preserves tenantId on authenticated requests', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'tenant-user@example.com',
      name: 'Tenant User',
      role: 'admin',
      permissions: ['*:*'],
      tenantId: 'tenant_42',
      created_at: new Date('2026-04-11T00:00:00.000Z'),
      updated_at: new Date('2026-04-11T00:00:00.000Z'),
    })

    const req = {
      headers: {
        authorization: 'Bearer tenant-token',
      },
    } as unknown as Request
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    } as unknown as Response
    const next = vi.fn() as NextFunction

    await jwtAuthMiddleware(req, res, next)

    expect(authServiceMocks.verifyToken).toHaveBeenCalledWith('tenant-token', { throwOnReadFailure: true })
    expect(req.user).toMatchObject({
      id: 'user-1',
      tenantId: 'tenant_42',
    })
    expect(req.authenticatedTenantId).toBe('tenant_42')
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('does not let x-tenant-id replace an authenticated tenant binding', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-bound',
      email: 'bound@example.com',
      name: 'Bound User',
      role: 'admin',
      permissions: ['*:*'],
      tenantId: 'tenant_bound',
      created_at: new Date('2026-04-11T00:00:00.000Z'),
      updated_at: new Date('2026-04-11T00:00:00.000Z'),
    })

    const req = {
      headers: {
        authorization: 'Bearer bound-token',
        'x-tenant-id': 'tenant_other',
      },
    } as unknown as Request
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    } as unknown as Response
    const next = vi.fn() as NextFunction

    await jwtAuthMiddleware(req, res, next)

    expect(req.user).toMatchObject({
      id: 'user-bound',
      tenantId: 'tenant_bound',
    })
    expect(req.authenticatedTenantId).toBe('tenant_bound')
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('backfills tenantId from x-tenant-id for legacy tenant-less tokens', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-2',
      email: 'legacy@example.com',
      name: 'Legacy User',
      role: 'admin',
      permissions: ['*:*'],
      created_at: new Date('2026-04-11T00:00:00.000Z'),
      updated_at: new Date('2026-04-11T00:00:00.000Z'),
    })

    const req = {
      headers: {
        authorization: 'Bearer legacy-token',
        'x-tenant-id': 'tenant_legacy',
      },
    } as unknown as Request
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    } as unknown as Response
    const next = vi.fn() as NextFunction

    await jwtAuthMiddleware(req, res, next)

    expect(req.user).toMatchObject({
      id: 'user-2',
      tenantId: 'tenant_legacy',
    })
    expect(req.authenticatedTenantId).toBeUndefined()
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('blocks non-whitelisted API access when the user must change password', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-3',
      email: 'forced@example.com',
      name: 'Forced User',
      role: 'user',
      permissions: ['attendance:read'],
      must_change_password: true,
      created_at: new Date('2026-04-11T00:00:00.000Z'),
      updated_at: new Date('2026-04-11T00:00:00.000Z'),
    })

    const req = {
      path: '/api/admin/users',
      originalUrl: '/api/admin/users',
      headers: {
        authorization: 'Bearer forced-token',
      },
    } as unknown as Request
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    } as unknown as Response
    const next = vi.fn() as NextFunction

    await jwtAuthMiddleware(req, res, next)

    expect(res.status).toHaveBeenCalledWith(403)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      ok: false,
      error: expect.objectContaining({
        code: 'PASSWORD_CHANGE_REQUIRED',
      }),
    }))
    expect(next).not.toHaveBeenCalled()
  })

  it('allows whitelisted auth endpoints when the user must change password', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-3',
      email: 'forced@example.com',
      name: 'Forced User',
      role: 'user',
      permissions: ['attendance:read'],
      must_change_password: true,
      created_at: new Date('2026-04-11T00:00:00.000Z'),
      updated_at: new Date('2026-04-11T00:00:00.000Z'),
    })

    const req = {
      path: '/api/auth/me',
      originalUrl: '/api/auth/me',
      headers: {
        authorization: 'Bearer forced-token',
      },
    } as unknown as Request
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    } as unknown as Response
    const next = vi.fn() as NextFunction

    await jwtAuthMiddleware(req, res, next)

    expect(next).toHaveBeenCalledTimes(1)
  })

  it('optionally hydrates the user on public form routes when a bearer token is present', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-4',
      email: 'bound@example.com',
      name: 'Bound User',
      role: 'user',
      permissions: ['multitable:read'],
      created_at: new Date('2026-04-20T00:00:00.000Z'),
      updated_at: new Date('2026-04-20T00:00:00.000Z'),
    })

    const req = {
      path: '/api/multitable/form-context',
      headers: {
        authorization: 'Bearer optional-token',
      },
    } as unknown as Request
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    } as unknown as Response
    const next = vi.fn() as NextFunction

    await optionalJwtAuthMiddleware(req, res, next)

    expect(req.user).toMatchObject({ id: 'user-4' })
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('allows DingTalk protected public-form context when the user must change password', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-5',
      email: 'forced-public-form@example.com',
      name: 'Forced Public Form User',
      role: 'user',
      permissions: ['multitable:read'],
      must_change_password: true,
      created_at: new Date('2026-04-28T00:00:00.000Z'),
      updated_at: new Date('2026-04-28T00:00:00.000Z'),
    })

    const req = {
      method: 'GET',
      path: '/api/multitable/form-context',
      query: { publicToken: 'pub_123' },
      headers: {
        authorization: 'Bearer forced-public-form-token',
      },
    } as unknown as Request
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    } as unknown as Response
    const next = vi.fn() as NextFunction

    await optionalJwtAuthMiddleware(req, res, next)

    expect(req.user).toMatchObject({ id: 'user-5' })
    expect(res.status).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('allows DingTalk protected public-form submit when the user must change password', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-6',
      email: 'forced-public-form-submit@example.com',
      name: 'Forced Public Form Submit User',
      role: 'user',
      permissions: ['multitable:read'],
      must_change_password: true,
      created_at: new Date('2026-04-28T00:00:00.000Z'),
      updated_at: new Date('2026-04-28T00:00:00.000Z'),
    })

    const req = {
      method: 'POST',
      path: '/api/multitable/views/view_form/submit',
      query: {},
      body: { publicToken: 'pub_123', data: { fld_title: 'Alpha' } },
      headers: {
        authorization: 'Bearer forced-public-form-submit-token',
      },
    } as unknown as Request
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    } as unknown as Response
    const next = vi.fn() as NextFunction

    await optionalJwtAuthMiddleware(req, res, next)

    expect(req.user).toMatchObject({ id: 'user-6' })
    expect(res.status).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('still blocks must-change-password users on public form routes without a public token', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-7',
      email: 'forced-no-token@example.com',
      name: 'Forced No Token User',
      role: 'user',
      permissions: ['multitable:read'],
      must_change_password: true,
      created_at: new Date('2026-04-28T00:00:00.000Z'),
      updated_at: new Date('2026-04-28T00:00:00.000Z'),
    })

    const req = {
      method: 'GET',
      path: '/api/multitable/form-context',
      query: {},
      headers: {
        authorization: 'Bearer forced-no-public-token',
      },
    } as unknown as Request
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    } as unknown as Response
    const next = vi.fn() as NextFunction

    await optionalJwtAuthMiddleware(req, res, next)

    expect(res.status).toHaveBeenCalledWith(403)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      error: expect.objectContaining({ code: 'PASSWORD_CHANGE_REQUIRED' }),
    }))
    expect(next).not.toHaveBeenCalled()
  })

  it.each(['expired token', 'lost connection'])('public form with a stored sign-in after an %s', async (reason) => {
    metricsMocks.jwtAuthFail.inc.mockClear()
    metricsMocks.authFailures.inc.mockClear()
    if (reason === 'expired token') authServiceMocks.verifyToken.mockResolvedValue(null)
    else authServiceMocks.verifyToken.mockRejectedValue(new Error('Connection lost'))

    const req = {
      method: 'GET',
      path: '/api/multitable/form-context',
      query: { publicToken: 'pub_123' },
      headers: {
        authorization: 'Bearer expired-public-form-token',
      },
    } as unknown as Request
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    } as unknown as Response
    const next = vi.fn() as NextFunction

    await optionalJwtAuthMiddleware(req, res, next)

    expect(req.user).toBeUndefined()
    expect(metricsMocks.jwtAuthFail.inc).not.toHaveBeenCalled()
    expect(metricsMocks.authFailures.inc).not.toHaveBeenCalled()
    if (reason === 'expired token') {
      expect(res.status).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledTimes(1)
    } else {
      // Going on without a user would throw the filled-in form away, or store it without its sender.
      expect(res.status).toHaveBeenCalledWith(503)
      expect(next).not.toHaveBeenCalled()
    }
  })

  it('optional public form auth bypass does not fail when no bearer token is present', async () => {
    authServiceMocks.verifyToken.mockReset()
    const req = {
      path: '/api/multitable/form-context',
      headers: {},
    } as unknown as Request
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    } as unknown as Response
    const next = vi.fn() as NextFunction

    await optionalJwtAuthMiddleware(req, res, next)

    expect(authServiceMocks.verifyToken).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledTimes(1)
  })
})

describe('production session checks', () => {
  const key = randomUUID()
  const claims = { userId: randomUUID(), sid: randomUUID(), tenantId: randomUUID() }
  const user = { id: claims.userId, role: 'user', is_active: true, activation_status: 'activated' }
  let auth: import('../../src/auth/AuthService').AuthService

  beforeEach(async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('JWT_SECRET', key)
    const { AuthService } = await vi.importActual<typeof import('../../src/auth/AuthService')>('../../src/auth/AuthService')
    auth = new AuthService()
    authServiceMocks.verifyToken.mockImplementationOnce(auth.verifyToken.bind(auth))
    metricsMocks.jwtAuthFail.inc.mockClear()
    metricsMocks.authFailures.inc.mockClear()
    db.query.mockReset()
    db.transaction.mockReset()
  })
  afterEach(() => { vi.unstubAllEnvs() })

  async function check(token: string, multiOrgStrict = false) {
    const req = { headers: { authorization: `Bearer ${token}`, 'x-tenant-id': randomUUID() } } as unknown as Request
    if (multiOrgStrict) markRequestStrict(req, true)
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as unknown as Response
    const next = vi.fn()
    await jwtAuthMiddleware(req, res, next)
    expect(next).not.toHaveBeenCalled()
    expect(req.user).toBeUndefined()
    expect(req.authenticatedTenantId).toBeUndefined()
    return res
  }

  it.each([
    'users', 'user_session_revocations', 'user_sessions', 'user_orgs', 'orgs', 'strict transaction',
  ])(
    'returns 503 without a bad-token metric on a failed %s read', async (source) => {
      const strict = source === 'strict transaction'
      const failure = Object.assign(new Error('Read failed'), { code: source === 'orgs' ? '42P01' : '08006' })
      db.transaction.mockRejectedValue(failure)
      db.query.mockImplementation(async (sql: string) => {
        if (sql.includes(`FROM ${source}`)) throw failure
        if (sql.includes('FROM users')) return { rows: [user] }
        if (sql.includes('FROM user_sessions')) return { rows: [{ active: true }] }
        return { rows: [] }
      })
      const payload = strict ? { ...claims, sid: `xs.${claims.sid}`, xa: true } : claims
      const token = jwt.sign(payload, key)
      const res = await check(token, source === 'orgs')
      if (strict) expect(db.transaction).toHaveBeenCalledOnce()
      else expect(db.query.mock.calls.at(-1)?.[0]).toContain(`FROM ${source}`)
      if (source === 'orgs') {
        expect(authServiceMocks.verifyToken).toHaveBeenLastCalledWith(token, { multiOrgStrict: true, throwOnReadFailure: true })
        const legacy = await auth.verifyToken(token, { multiOrgStrict: true })
        expect(legacy?.id).toBe(user.id)
        expect(legacy?.tenantId).toBeUndefined()
      }
      expect(res.status).toHaveBeenCalledWith(503)
      expect(res.json).toHaveBeenCalledWith({
        ok: false, error: { code: 'AUTH_UNAVAILABLE', message: '系统暂时无法确认您的登录，请稍后再试。' },
      })
      expect(metricsMocks.jwtAuthFail.inc).not.toHaveBeenCalled()
      expect(metricsMocks.authFailures.inc).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['missing user', 1], ['inactive user', 1], ['revoked', 2], ['ended', 3],
    ['bad signature', 0], ['expired', 0], ['wrong kind', 0],
  ] as const)(
    'still refuses %s with 401', async (reason, reads) => {
      const payload = reason === 'wrong kind' ? { ...claims, type: 'invite' } : claims
      const token = jwt.sign(payload, reason === 'bad signature' ? randomUUID() : key, {
        expiresIn: reason === 'expired' ? -1 : 60,
      })
      const now = new Date()
      db.query.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM users')) return { rows: reason === 'missing user' ? [] : [{ ...user, is_active: reason !== 'inactive user' }] }
        if (sql.includes('FROM user_session_revocations')) return { rows: reason === 'revoked' ? [{ revoked_after: now, updated_at: now }] : [] }
        return { rows: [{ active: reason !== 'ended' }] }
      })
      const res = await check(token)
      expect(db.query).toHaveBeenCalledTimes(reads)
      expect(res.status).toHaveBeenCalledWith(401)
      expect(metricsMocks.jwtAuthFail.inc).toHaveBeenCalledWith({ reason: 'invalid_token' })
      expect(metricsMocks.authFailures.inc).toHaveBeenCalledOnce()
      await expect(auth.verifyToken(token)).resolves.toBeNull()
    },
  )
})
