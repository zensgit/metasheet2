import type { Request, Response, NextFunction } from 'express'
import { Logger } from '../core/logger'
import { extractTenantFromHeaders } from '../db/sharding/tenant-context'
import { metrics } from '../metrics/metrics'
import { apiPathEquals, isGateException } from './api-path-policy'
import { authService } from './AuthService'
import { isSessionOrgId, namedOrgId } from '../org/org-membership-at-home'
import { pool } from '../db/pg'
import { pgClientCleanup } from '../db/pg-client-cleanup'
import { validateStrictSession } from '../rbac/strict-principal'
import { strictSelectorMismatch, strictSessionOrgIdOf } from './strict-dingtalk-entry'
import { markPublicFormSession, markSessionJwtRequest } from './session-request-mark'
import { isRequestStrict } from '../org/multi-org-mode'

const PASSWORD_CHANGE_WHITELIST = [
  '/api/auth/me',
  '/api/auth/logout',
  '/api/auth/password/change',
  '/api/auth/refresh',
  '/api/auth/refresh-token',
] as const

// Use the global Express.Request type which already includes user property
// Exported for use by other modules that need authenticated request typing
export type AuthenticatedRequest = Request

/**
 * True when `path` is a declared exception to the global session gate.
 *
 * The exception list itself lives in `api-path-policy.ts` (`GLOBAL_GATE_EXCEPTIONS`), declared once
 * with each entry's kind (`exact` vs `prefix`), so the gate and every other layer that asks about API
 * paths consult the same table. This wrapper stays for the call sites that already import it.
 */
export function isWhitelisted(path: string): boolean {
  return isGateException(path)
}

const PUBLIC_FORM_CONTEXT_PATH = '/api/multitable/form-context'
const PUBLIC_FORM_SUBMIT_PATH = /^\/api\/multitable\/views\/[^/]+\/submit$/

type PublicFormBypassRequest = Pick<Request, 'path' | 'method' | 'query' | 'body'>

function extractPublicToken(req: PublicFormBypassRequest): string {
  const queryToken = typeof req.query?.publicToken === 'string' ? req.query.publicToken.trim() : ''
  if (queryToken) return queryToken
  return typeof req.body?.publicToken === 'string' ? req.body.publicToken.trim() : ''
}

export function isPublicFormAuthBypass(req: PublicFormBypassRequest): boolean {
  const method = (req.method || '').toUpperCase()
  const path = req.path || ''
  const publicToken = extractPublicToken(req)

  if (!publicToken) return false
  if (method === 'GET' && path === PUBLIC_FORM_CONTEXT_PATH) return true
  if (method === 'POST' && PUBLIC_FORM_SUBMIT_PATH.test(path)) return true
  return false
}

function isPasswordChangeWhitelisted(pathOrUrl: string): boolean {
  // The caller falls back to `req.originalUrl`, which — unlike `req.path` — still carries the query
  // string. Compare the path portion only, so both callers' inputs mean the same thing here.
  const path = (pathOrUrl || '').split('?')[0]
  // Exact, via the shared policy: each entry names one route, so a longer path that merely starts with
  // one of them is not covered by it.
  return PASSWORD_CHANGE_WHITELIST.some((entry) => apiPathEquals(path, entry))
}

function resolveBearerToken(req: Request): string | undefined {
  const auth = req.headers['authorization'] || ''
  return auth.startsWith('Bearer ') ? auth.slice(7) : undefined
}

async function hydrateAuthenticatedUser(req: Request, token: string, readOnlyPermissionCheck = false): Promise<
  | { ok: true }
  | { ok: false; statusCode: number; body: { ok: false; error: { code: string; message: string } }; metricReason?: string }
> {
  try {
    // MO-S1 (I-06): in strict mode the organization comes from the verified claim alone.
    const strictMode = isRequestStrict(req)
    const user = await authService.verifyToken(token, {
      ...(readOnlyPermissionCheck ? { readOnlyPermissionCheck: true } : { throwOnReadFailure: true }),
      ...(strictMode ? { multiOrgStrict: true } : {}),
    })
    if (!user) {
      return {
        ok: false,
        statusCode: 401,
        body: { ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid token' } },
        metricReason: 'invalid_token',
      }
    }

    const strictOrgId = strictSessionOrgIdOf(user)
    if (
      strictOrgId
      && strictSelectorMismatch({
        orgId: strictOrgId,
        headers: req.headers,
        query: req.query,
        body: req.body,
      })
    ) {
      return {
        ok: false,
        statusCode: 403,
        body: {
          ok: false,
          error: {
            code: 'SESSION_ORG_NOT_MEMBER',
            message: 'Not a member of the requested organization',
          },
        },
      }
    }

    // DingTalk-protected public forms use optional auth. A local temporary
    // password requirement should not block this external-auth form flow.
    if (
      user.must_change_password === true &&
      !isPasswordChangeWhitelisted(req.path || req.originalUrl || '') &&
      !isPublicFormAuthBypass(req)
    ) {
      return {
        ok: false,
        statusCode: 403,
        body: {
          ok: false,
          error: {
            code: 'PASSWORD_CHANGE_REQUIRED',
            message: 'Password change required',
          },
        },
      }
    }

    // MO-A3a: whatever set it, an id a session may not carry is neither the verified organization nor the user's.
    if (user.tenantId?.trim() && !isSessionOrgId(user.tenantId)) user.tenantId = undefined
    const authenticatedTenantId = namedOrgId(user.tenantId) ?? ''
    if (authenticatedTenantId) {
      req.authenticatedTenantId = authenticatedTenantId
    }

    if (!strictOrgId && !strictMode) {
      const headerTenantId = extractTenantFromHeaders(req.headers as Record<string, unknown> | undefined)
      if (!user.tenantId && headerTenantId) {
        user.tenantId = headerTenantId
      }
    }

    req.user = user as Express.Request['user']
    return { ok: true }
  } catch {
    // Several pages show this sentence as it is.
    return { ok: false, statusCode: 503, body: { ok: false, error: { code: 'AUTH_UNAVAILABLE', message: '系统暂时无法确认您的登录，请稍后再试。' } } }
  }
}

type HydratedAuthResult = Awaited<ReturnType<typeof hydrateAuthenticatedUser>>
type JwtAuthRefusal = Extract<HydratedAuthResult, { ok: false }>

function isHydrateFailure(result: HydratedAuthResult): result is JwtAuthRefusal {
  return result.ok === false
}

const STOCK_PREP_ARCHIVE_ROUTES = [
  { pattern: /^\/api\/integration\/stock-preparation\/mvp\/source-runs\/plm-bom\/?$/i, path: '/api/integration/stock-preparation/mvp/source-runs/plm-bom', auto: true },
  { pattern: /^\/api\/integration\/table-actions\/[^/]+\/mvp-persist\/?$/i, path: '/api/integration/table-actions/:actionId/mvp-persist' },
  { pattern: /^\/api\/integration\/stock-preparation\/mvp\/sync\/persist\/?$/i, path: '/api/integration/stock-preparation/mvp/sync/persist' },
]
const STOCK_PREP_ARCHIVE_AUTH_CODES = new Set(['UNAUTHORIZED', 'SESSION_ORG_NOT_MEMBER', 'PASSWORD_CHANGE_REQUIRED', 'AUTH_UNAVAILABLE'])
let archiveAuthLogger: Logger | undefined

function sendJwtAuthRefusal(req: Request, res: Response, status: number, body: JwtAuthRefusal['body']) {
  const response = res.status(status).json(body)
  if (req.method !== 'POST') return response
  const route = STOCK_PREP_ARCHIVE_ROUTES.find(({ pattern }) => pattern.test(req.path))
  if (!route || (route.auto && process.env.MULTITABLE_STOCK_PREP_PLM_AUTOPERSIST_ENABLED?.trim().toLowerCase() !== 'true')) return response
  const failed = status >= 500
  const code = STOCK_PREP_ARCHIVE_AUTH_CODES.has(body.error.code) ? body.error.code : 'UNLISTED'
  try {
    archiveAuthLogger ??= new Logger('StockPrepArchiveAuth')
    archiveAuthLogger.logWithoutRequestContext(
      failed ? 'warn' : 'info',
      `[plugin-integration-core] archive completed: POST ${route.path}`,
      { outcome: failed ? 'fail' : 'skip', status, code },
    )
  } catch {
    // The JWT response stands if the diagnostic logger fails.
  }
  return response
}

export async function optionalJwtAuthMiddleware(req: Request, res: Response, next: NextFunction) {
  const token = resolveBearerToken(req)
  if (!token) return next()

  const result = await hydrateAuthenticatedUser(req, token)
  if (isHydrateFailure(result)) {
    // Without an answer nobody knows whether this is a signed-in person: refusing keeps the filled-in form.
    if (result.statusCode === 503 || result.body.error.code === 'SESSION_ORG_NOT_MEMBER') {
      return res.status(result.statusCode).json(result.body)
    }
    if (isPublicFormAuthBypass(req)) {
      // Public-form auth is optional. A stale local browser token should not
      // block anonymous or DingTalk re-authenticated form access.
      return next()
    }
    if (result.metricReason) {
      metrics.jwtAuthFail.inc({ reason: result.metricReason })
      metrics.authFailures.inc()
    }
    return res.status(result.statusCode).json(result.body)
  }
  markPublicFormSession(req)
  return next()
}

export async function jwtAuthMiddleware(req: Request, res: Response, next: NextFunction) {
  const token = resolveBearerToken(req)

  if (!token) {
    metrics.jwtAuthFail.inc({ reason: 'missing_token' })
    metrics.authFailures.inc()
    return sendJwtAuthRefusal(req, res, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: 'Missing Bearer token' } })
  }

  const result = await hydrateAuthenticatedUser(req, token)
  if (isHydrateFailure(result)) {
    if (result.metricReason) {
      metrics.jwtAuthFail.inc({ reason: result.metricReason })
      metrics.authFailures.inc()
    }
    return sendJwtAuthRefusal(req, res, result.statusCode, result.body)
  }
  markSessionJwtRequest(req)
  return next()
}

/** Exact checker route that uses the no-bootstrap authentication profile. */
export function isReadOnlyPermissionCheckRequest(method: string, path: string): boolean {
  return method.toUpperCase() === 'POST' && apiPathEquals(path, '/api/permissions/v2/business-check')
}

/** Same JWT context as the normal gate, without development fallback or attendance bootstrap writes. */
export async function readOnlyAuthorizationJwtAuth(req: Request, res: Response, next: NextFunction) {
  const token = resolveBearerToken(req)
  if (!token) {
    metrics.jwtAuthFail.inc({ reason: 'missing_token' })
    metrics.authFailures.inc()
    return res.status(401).json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Missing Bearer token' } })
  }
  const result = await hydrateAuthenticatedUser(req, token, true)
  if (isHydrateFailure(result)) {
    if (result.metricReason) {
      metrics.jwtAuthFail.inc({ reason: result.metricReason })
      metrics.authFailures.inc()
    }
    return res.status(result.statusCode).json(result.body)
  }
  const userId = req.user?.id?.toString()
  if (!userId || !pool) return res.status(503).json({ ok: false, error: { code: 'AUTH_UNAVAILABLE', message: 'Authentication unavailable' } })
  try {
    const client = await pool.connect()
    const cleanup = pgClientCleanup(client)
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      await client.query("SET LOCAL statement_timeout = '2000ms'")
      const valid = await validateStrictSession((sql, params) => client.query(sql, params), token, userId)
      await client.query('COMMIT')
      if (!valid) return res.status(401).json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid token' } })
    } catch (error) {
      await cleanup.rollbackAfterError()
      throw error
    } finally {
      cleanup.release()
    }
  } catch {
    return res.status(503).json({ ok: false, error: { code: 'AUTH_UNAVAILABLE', message: 'Authentication unavailable' } })
  }
  markSessionJwtRequest(req)
  return next()
}

/** Selects authentication mode only; every selected path still requires a valid JWT and live session. */
export function isReadOnlyAuthorizationRequest(method: string, path: string): boolean {
  if (isReadOnlyPermissionCheckRequest(method, path)) return true
  const verb = method.toUpperCase()
  if (['GET', 'HEAD', 'POST'].includes(verb) && /^\/api\/approvals\/[^/]+\/inbox-decision\/?$/i.test(path)) return true
  if (verb === 'POST' && (apiPathEquals(path, '/api/admin/authorization-operations')
    || apiPathEquals(path, '/api/admin/authorization-operations/preview'))) return true
  return (verb === 'GET' || verb === 'HEAD') && /^\/api\/admin\/authorization-operations\/[^/]+\/?$/i.test(path)
}
