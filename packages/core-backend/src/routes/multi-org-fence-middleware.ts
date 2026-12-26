/**
 * MO-A2b / appendix X.8 E1: the HTTP side of failing closed after the latch (src/org/multi-org-fence.ts holds the state).
 * While the process is fenced, every API path but health, the session endpoints and the platform-organization paths is
 * answered with one fixed 503 sentence (MULTI_ORG_LATCHED); nothing a request brought is echoed. Paths are matched by
 * whole segment, without regard to case, through the shared API path policy (auth/api-path-policy.ts).
 *
 * Session endpoints are listed one by one, method and exact path: an operator signs in with a password, keeps and ends
 * the session, and reads who they are. Nothing else under /api/auth is a session endpoint — a user list, invitations,
 * registration, a third-party sign-in that may provision users, the session list — and all of it is fenced like any
 * business path (round 6 A2B-1a: the whole /api/auth prefix used to pass, and /api/auth/users listed every
 * organization's users).
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { apiPathEquals, apiPathHasPrefix, isApiPath } from '../auth/api-path-policy'
import type { MultiOrgFence } from '../org/multi-org-fence'
import { markRequestStrict } from '../org/multi-org-mode'

/** Path prefixes a fenced process still serves: health, and the platform commands that recover the service. */
export const MULTI_ORG_FENCE_EXEMPT_PREFIXES: readonly string[] = Object.freeze([
  '/health',
  '/api/health',
  '/api/admin/orgs',
  '/api/admin/directory/sources',
])

/** The session endpoints a fenced process still serves, by method and exact path. */
export const MULTI_ORG_FENCE_EXEMPT_SESSION_ENDPOINTS: ReadonlyArray<readonly [method: string, path: string]> = Object.freeze([
  ['POST', '/api/auth/login'],
  ['POST', '/api/auth/logout'],
  ['POST', '/api/auth/refresh-token'],
  ['GET', '/api/auth/me'],
  ['GET', '/api/auth/verify'],
] as const)

export const MULTI_ORG_LATCHED_CODE = 'MULTI_ORG_LATCHED'
export const MULTI_ORG_LATCHED_MESSAGE = 'Multi-organization data is latched and this server is not in strict mode'

function exempt(method: string, path: string): boolean {
  if (MULTI_ORG_FENCE_EXEMPT_PREFIXES.some(prefix => apiPathHasPrefix(path, prefix))) return true
  const upper = method.toUpperCase()
  return MULTI_ORG_FENCE_EXEMPT_SESSION_ENDPOINTS.some(([m, p]) => m === upper && apiPathEquals(path, p))
}

/**
 * Answers 503 MULTI_ORG_LATCHED for every API path but the exempt ones while the process is fenced. Mounted first, so
 * it also records this server's mode on every request (MO-S1, src/org/multi-org-mode.ts).
 */
export function multiOrgFenceMiddleware(fence: MultiOrgFence): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    markRequestStrict(req, fence.isStrict())
    if (!fence.isFenced() || !isApiPath(req.path) || exempt(req.method, req.path)) return next()
    res.setHeader('Cache-Control', 'no-store')
    res.status(503).json({ ok: false, error: { code: MULTI_ORG_LATCHED_CODE, message: MULTI_ORG_LATCHED_MESSAGE } })
  }
}
