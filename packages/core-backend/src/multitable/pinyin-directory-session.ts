import type { Request } from 'express'
import { classifyVerifiedSessionPayload, strictSessionOrgIdOf } from '../auth/strict-dingtalk-entry'
import type { QueryFn } from './permission-service'

/** Bind additional directory results to a live ordinary session and its signed organization. */
export async function readMultitablePinyinSession(req: Request, actorId: string, query: QueryFn) {
  const orgId = req.authenticatedTenantId
  const authorization = req.headers.authorization
  if (!actorId || !orgId || orgId.trim() !== orgId || !authorization?.startsWith('Bearer ')
      || req.apiTokenId || req.apiTokenScopes || req.user?.apiToken || strictSessionOrgIdOf(req.user)) return undefined
  const { authService } = await import('../auth/AuthService')
  const claims = authService.readTokenPayload(authorization.slice(7))
  if (!claims || classifyVerifiedSessionPayload(claims) !== 'standard'
      || (claims.userId || claims.id || claims.sub) !== actorId || claims.tenantId !== orgId
      || typeof claims.sid !== 'string' || !claims.sid.trim()
      || !Number.isSafeInteger(claims.iat) || claims.iat <= 0) return undefined

  const { readStrictPrincipal } = await import('../rbac/strict-principal')
  if (!await readStrictPrincipal(query, actorId)) return undefined
  const session = await query(
    `SELECT 1 FROM user_sessions s
       JOIN user_orgs membership ON membership.user_id = s.user_id
      WHERE s.id = $1 AND s.user_id = $2 AND membership.org_id = $3 AND membership.is_active
        AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
        AND NOT EXISTS (
          SELECT 1 FROM user_session_revocations r WHERE r.user_id = s.user_id AND r.revoked_after >= to_timestamp($4)
        )`, [claims.sid, actorId, orgId, claims.iat],
  )
  return session.rows.length ? { actorId, orgId } : undefined
}
