/**
 * Which organization a directory administration request works in (ADR v5 C.1 MO-A2b, "目录管理面认会话组织").
 *
 * - COMPATIBILITY mode (today, and every deployment until MO-S3 seals strict mode): `default`, exactly as the directory
 *   routes and services resolve it today. The request is not read at all, so the answers stay byte-identical.
 * - STRICT mode: the organization of the verified session token, `req.authenticatedTenantId` (src/auth/jwt-middleware.ts),
 *   and nothing else — not a header, not the body, not `req.user.tenantId` (which a header can fill). A session without
 *   one gets 403 SESSION_ORG_REQUIRED. MO-S1 replaces the source with `actingOrgOf(req)`; until then this is the one place
 *   the directory surfaces read it.
 *
 * Strict mode is reached only through a router factory's `MultiOrgModeOptions` (tests); production mounts pass none.
 */
import type { Request, Response } from 'express'
import { jsonError } from '../util/response'
import { isMultiOrgStrict, type MultiOrgModeOptions } from './multi-org-mode'

/** The organization every directory surface uses in compatibility mode. */
export const COMPAT_DIRECTORY_ORG_ID = 'default'

export type DirectoryActingOrg = { ok: true; orgId: string; strict: boolean } | { ok: false }

/** The acting organization, or `{ ok: false }` when strict mode finds no verified session organization. */
export function directoryActingOrgOf(req: Request, options: MultiOrgModeOptions = {}): DirectoryActingOrg {
  if (!isMultiOrgStrict(process.env, options)) return { ok: true, orgId: COMPAT_DIRECTORY_ORG_ID, strict: false }
  const orgId = typeof req.authenticatedTenantId === 'string' ? req.authenticatedTenantId.trim() : ''
  return orgId ? { ok: true, orgId, strict: true } : { ok: false }
}

/** Like directoryActingOrgOf, answering 403 SESSION_ORG_REQUIRED itself; null when it did. */
export function requireDirectoryActingOrg(req: Request, res: Response, options: MultiOrgModeOptions = {}): { orgId: string; strict: boolean } | null {
  const acting = directoryActingOrgOf(req, options)
  if (acting.ok) return { orgId: acting.orgId, strict: acting.strict }
  jsonError(res, 403, 'SESSION_ORG_REQUIRED', 'The session has no organization')
  return null
}

export type IntegrationOrgQuery = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>

/**
 * Strict mode only: the integration named by id must belong to the acting organization; another organization's
 * integration, like a missing one, is answered 404 DIRECTORY_INTEGRATION_NOT_FOUND (no oracle). Compatibility mode reads
 * nothing and lets every id through, as today. Returns false when it answered.
 */
export async function integrationInActingOrg(
  req: Request, res: Response, integrationId: string, query: IntegrationOrgQuery, options: MultiOrgModeOptions = {},
): Promise<boolean> {
  const acting = requireDirectoryActingOrg(req, res, options)
  if (!acting) return false
  if (!acting.strict) return true
  const row = (await query('SELECT org_id FROM directory_integrations WHERE id = $1', [integrationId])).rows[0]
  if (row?.org_id === acting.orgId) return true
  jsonError(res, 404, 'DIRECTORY_INTEGRATION_NOT_FOUND', 'Directory integration not found')
  return false
}
