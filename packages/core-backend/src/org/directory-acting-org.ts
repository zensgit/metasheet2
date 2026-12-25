/**
 * Which organization a directory administration request works in (ADR v5 C.1 MO-A2b, "目录管理面认会话组织").
 *
 * - COMPATIBILITY mode (today, and every deployment until MO-S3 seals strict mode): `default`, exactly as the directory
 *   routes and services resolve it today. Nothing the client sent is read, so the answers stay byte-identical.
 * - STRICT mode: the organization of the verified session token (`actingOrgOf`, src/org/acting-org.ts, MO-S1) and
 *   nothing else — not a header, not the body, not `req.user.tenantId` (which a header can fill). A session without
 *   one gets 403 SESSION_ORG_REQUIRED.
 *
 * The routers are mounted without options, so a strict server's mode reaches them as the record its fence puts on every
 * request (`isRequestStrict`); a router mounted on its own is strict through its factory's `MultiOrgModeOptions`
 * (tests). With the switch off neither can make anything strict, and the request is not looked at.
 */
import type { Request, Response } from 'express'
import { jsonError } from '../util/response'
import { actingOrgOf } from './acting-org'
import { isMultiOrgEnabled, isMultiOrgStrict, isRequestStrict, type MultiOrgModeOptions } from './multi-org-mode'

/** The organization every directory surface uses in compatibility mode. */
export const COMPAT_DIRECTORY_ORG_ID = 'default'

export type DirectoryActingOrg = { ok: true; orgId: string; strict: boolean } | { ok: false }

/** The acting organization, or `{ ok: false }` when strict mode finds no verified session organization. */
export function directoryActingOrgOf(req: Request, options: MultiOrgModeOptions = {}): DirectoryActingOrg {
  const strict = isMultiOrgStrict(process.env, options) || (isMultiOrgEnabled() && isRequestStrict(req))
  if (!strict) return { ok: true, orgId: COMPAT_DIRECTORY_ORG_ID, strict: false }
  const orgId = actingOrgOf(req)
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

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Everything a directory administration route names by id belongs to an organization through its integration. Strict
 * mode reads that organization before the route does anything; compatibility mode reads nothing (round 6 A2B-2: the
 * routes keyed by an account, an alert or a deprovision event, and the ones that take an integration id in the query or
 * the body, used to reach another organization's rows).
 */
export const DIRECTORY_OWNER_SQL = Object.freeze({
  integration: 'SELECT org_id FROM directory_integrations WHERE id = $1',
  account: 'SELECT i.org_id FROM directory_accounts a JOIN directory_integrations i ON i.id = a.integration_id WHERE a.id = $1',
  alert: 'SELECT i.org_id FROM directory_sync_alerts al JOIN directory_integrations i ON i.id = al.integration_id WHERE al.id = $1',
  deprovisionEvent: 'SELECT i.org_id FROM directory_deprovision_events e JOIN directory_integrations i ON i.id = e.integration_id WHERE e.id = $1',
} as const)

export type DirectoryOwnedResource = keyof typeof DIRECTORY_OWNER_SQL

/** The refusal a route already gives for an id that does not exist: another organization's id gets the same one. */
export interface DirectoryNotFound { readonly code: string; readonly message: string }

/**
 * Strict mode only: every id must name a row of the acting organization. One that is malformed, missing or another
 * organization's is answered with the route's own not-found (no oracle); a batch is refused as a whole. Compatibility
 * mode reads nothing and lets every id through, as today. Returns false when it answered.
 */
export async function ownedByActingOrg(
  req: Request, res: Response, kind: DirectoryOwnedResource, ids: string | readonly string[], query: IntegrationOrgQuery,
  notFound: DirectoryNotFound, options: MultiOrgModeOptions = {},
): Promise<boolean> {
  const acting = requireDirectoryActingOrg(req, res, options)
  if (!acting) return false
  if (!acting.strict) return true
  for (const id of typeof ids === 'string' ? [ids] : ids) {
    const row = UUID_SHAPE.test(id) ? (await query(DIRECTORY_OWNER_SQL[kind], [id])).rows[0] : undefined
    if (row?.org_id !== acting.orgId) {
      jsonError(res, 404, notFound.code, notFound.message)
      return false
    }
  }
  return true
}

/**
 * Strict mode only: the acting organization's preferred DingTalk integration — the one the work-notification routes use
 * when none is named (the store's own order: active first, then the latest change). Compatibility mode returns
 * undefined and the routes keep the store's preferred row, as today. Null in strict mode when the organization has none.
 */
export async function actingOrgPreferredDingTalkIntegration(orgId: string, query: IntegrationOrgQuery): Promise<string | null> {
  const row = (await query(`SELECT id FROM directory_integrations WHERE provider = 'dingtalk' AND org_id = $1
    ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, updated_at DESC LIMIT 1`, [orgId])).rows[0]
  return typeof row?.id === 'string' ? row.id : null
}

/** Strict mode only: the person must be a member of the acting organization (any membership, active or not). */
export async function userInActingOrg(
  req: Request, res: Response, userId: string, query: IntegrationOrgQuery, notFound: DirectoryNotFound, options: MultiOrgModeOptions = {},
): Promise<boolean> {
  const acting = requireDirectoryActingOrg(req, res, options)
  if (!acting) return false
  if (!acting.strict) return true
  const row = (await query('SELECT 1 AS found FROM user_orgs WHERE user_id = $1 AND org_id = $2 LIMIT 1', [userId, acting.orgId])).rows[0]
  if (row) return true
  jsonError(res, 404, notFound.code, notFound.message)
  return false
}
