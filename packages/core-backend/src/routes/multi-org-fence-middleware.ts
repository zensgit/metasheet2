/**
 * MO-A2b / appendix X.8 E1: the HTTP side of failing closed after the latch (src/org/multi-org-fence.ts holds the state).
 * While the process is fenced, every API path but health, session and platform-organization paths is answered with one
 * fixed 503 sentence (MULTI_ORG_LATCHED); nothing a request brought is echoed. Paths are matched by whole segment,
 * without regard to case, through the shared API path policy (auth/api-path-policy.ts).
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { apiPathHasPrefix, isApiPath } from '../auth/api-path-policy'
import type { MultiOrgFence } from '../org/multi-org-fence'

/** Paths a fenced process still serves: health, session endpoints, and the platform commands that recover the service. */
export const MULTI_ORG_FENCE_EXEMPT_PREFIXES: readonly string[] = Object.freeze([
  '/health',
  '/api/health',
  '/api/auth',
  '/api/admin/orgs',
  '/api/admin/directory/sources',
])

export const MULTI_ORG_LATCHED_CODE = 'MULTI_ORG_LATCHED'
export const MULTI_ORG_LATCHED_MESSAGE = 'Multi-organization data is latched and this server is not in strict mode'

function exempt(path: string): boolean {
  return MULTI_ORG_FENCE_EXEMPT_PREFIXES.some(prefix => apiPathHasPrefix(path, prefix))
}

/** Answers 503 MULTI_ORG_LATCHED for every API path but the exempt ones while the process is fenced. */
export function multiOrgFenceMiddleware(fence: MultiOrgFence): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!fence.isFenced() || exempt(req.path) || !isApiPath(req.path)) return next()
    res.setHeader('Cache-Control', 'no-store')
    res.status(503).json({ ok: false, error: { code: MULTI_ORG_LATCHED_CODE, message: MULTI_ORG_LATCHED_MESSAGE } })
  }
}
