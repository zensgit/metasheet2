/**
 * Strict sessions (ADR v5 I-06, C.1 MO-S1): in strict multi-organization mode every request that came in on a session
 * token acts in exactly one organization, the one its verified claim names, and only while the caller is an active
 * member of it and the organization is `active`. Mounted behind the global session gate and the DELETE method override.
 *
 * - No organization, or a membership that is gone or disabled: 403 SESSION_ORG_REQUIRED.
 * - A suspended or closed organization: 403 ORG_NOT_ACTIVE.
 *
 * Both answers are fixed sentences. Not asked of: the session's own endpoints (signing in and out, choosing the
 * organization, reading who one is, changing one's password) and the platform commands, which name the organization
 * they work on and need no membership (A.2). Requests that did not come in on a session token (public form, API token,
 * embed) pass untouched; their own checks are MO-H15's. In compatibility mode nothing here reads anything.
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { apiPathEquals, apiPathHasPrefix, isApiPath } from '../auth/api-path-policy'
import { authService } from '../auth/AuthService'
import { isSessionJwtRequest } from '../auth/session-request-mark'
import { query as pgQuery } from '../db/pg'
import { actingOrgOf, refuseWithoutSessionOrg } from '../org/acting-org'
import { isRequestStrict } from '../org/multi-org-mode'
import { readSessionOrgState, type OrgQuery } from '../org/org-membership'
import { jsonError } from '../util/response'
import { MULTI_ORG_FENCE_EXEMPT_PREFIXES, MULTI_ORG_FENCE_EXEMPT_SESSION_ENDPOINTS } from './multi-org-fence-middleware'

/** The platform command surfaces a fenced server also keeps serving, so the two lists cannot drift. */
export const STRICT_SESSION_ORG_EXEMPT_PREFIXES: readonly string[] = MULTI_ORG_FENCE_EXEMPT_PREFIXES

/**
 * Session endpoints by method and exact path: the fence's (sign in and out, refresh, who am I), the two that choose
 * the organization, and the own-password change, without which an account with a temporary password and no
 * organization could never get rid of it.
 */
export const STRICT_SESSION_ORG_EXEMPT_ENDPOINTS: ReadonlyArray<readonly [method: string, path: string]> = Object.freeze([
  ...MULTI_ORG_FENCE_EXEMPT_SESSION_ENDPOINTS,
  ['GET', '/api/auth/session-orgs'],
  ['POST', '/api/auth/session-org'],
  ['POST', '/api/auth/password/change'],
] as const)

export const ORG_NOT_ACTIVE_CODE = 'ORG_NOT_ACTIVE'
export const ORG_NOT_ACTIVE_MESSAGE = 'The session organization is not active'

function exempt(method: string, path: string): boolean {
  if (STRICT_SESSION_ORG_EXEMPT_PREFIXES.some(prefix => apiPathHasPrefix(path, prefix))) return true
  const upper = method.toUpperCase()
  return STRICT_SESSION_ORG_EXEMPT_ENDPOINTS.some(([m, p]) => m === upper && apiPathEquals(path, p))
}

/** What the session token itself names: the gate drops a claim that no longer passes, and the answer differs. */
function tokenOrgClaim(req: Request): string | null {
  const header = req.headers.authorization || ''
  if (!header.startsWith('Bearer ')) return null
  const claim: unknown = authService.readTokenPayload(header.slice(7))?.tenantId
  return typeof claim === 'string' && claim.trim().length > 0 ? claim.trim() : null
}

// Only a refusal touches the response: routes before this one have their own caching headers.
function noStore(res: Response): Response {
  res.setHeader('Cache-Control', 'no-store')
  return res
}

export function strictSessionOrgMiddleware(
  query: OrgQuery = (sql, params) => pgQuery(sql, params),
): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (!isRequestStrict(req) || !isSessionJwtRequest(req) || !isApiPath(req.path) || exempt(req.method, req.path)) return next()
    try {
      const userId = req.user?.id == null ? '' : String(req.user.id)
      const verified = actingOrgOf(req)
      const claimed = verified ?? tokenOrgClaim(req)
      if (!userId || !claimed) return refuseWithoutSessionOrg(noStore(res))
      const state = await readSessionOrgState(query, userId, claimed)
      if (state === 'not_active') return jsonError(noStore(res), 403, ORG_NOT_ACTIVE_CODE, ORG_NOT_ACTIVE_MESSAGE)
      // A claim the gate did not verify never becomes the acting organization.
      if (state !== 'active' || !verified) return refuseWithoutSessionOrg(noStore(res))
    } catch {
      return jsonError(noStore(res), 503, 'AUTH_UNAVAILABLE', 'Authentication unavailable')
    }
    return next()
  }
}
