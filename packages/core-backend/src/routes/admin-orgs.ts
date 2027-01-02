/**
 * Organization lifecycle routes (ADR v5 C.1 MO-A2b), mounted at /api/admin/orgs. Platform administrators only.
 *
 *   GET  /api/admin/orgs                       the registered organizations (id, origin, status, shape, dates)
 *   POST /api/admin/orgs                       create one (owner step, one way; the database accepts it only while
 *                                              isolation is enforced, and the second organization latches)
 *   POST /api/admin/orgs/:orgId/suspend        active -> suspended
 *   POST /api/admin/orgs/:orgId/resume         suspended -> active
 *   POST /api/admin/orgs/:orgId/close          active or suspended -> closed (final; sources must be detached)
 *   POST /api/admin/orgs/registry/close        close the registry (owner step, one way)
 *
 * WHO. Every handler's first statement is the platform administrator check (`ensurePlatformAdmin`, shared with the
 * directory routes). A caller who fails it causes no registry read, no write and no audit record. Platform commands
 * work on the organization id they name; they need no membership (A.2 "管理员").
 *
 * SWITCH. Closing the registry also needs the environment switch `MULTI_ORG_ENABLED` exactly `'true'`; otherwise it
 * answers 409 MULTI_ORG_DISABLED right after the administrator check, before any input check, read or write (the same
 * shape as the directory source commands behind MULTI_ORG_DIRECTORY_SOURCES_ENABLED).
 *
 * WHAT A REQUEST MAY BRING. No route takes a query parameter. Create takes `orgId`, `confirmOrgId`, `confirmation` and
 * `name`; registry close takes `confirmation`; the status commands take no body keys. Unknown keys are refused 400.
 * The one-way commands refuse unless the id is typed twice and the fixed sentence matches exactly.
 *
 * FAILURES. A refusal of the database is answered by its constraint name (org-registry.ts), never its message. Anything
 * else is one fixed 500 sentence; the log line carries the error class and SQLSTATE only.
 *
 * AUDIT. Each command that changed something writes one record after its transaction committed (resource type
 * `organization` or `organization-registry`), naming the organization and the transition, never request text.
 */
import type { Request, RequestHandler, Response } from 'express'
import { Router } from 'express'
import { auditLog } from '../audit/audit'
import { Logger } from '../core/logger'
import { query, transaction } from '../db/pg'
import { normalizeOrgProfileName } from '../org-profile/org-profile-text'
import {
  CLOSE_REGISTRY_CONFIRMATION,
  CREATE_ORGANIZATION_CONFIRMATION,
  OrgRegistryError,
  changeOrganizationStatus,
  closeRegistry,
  createOrganization,
  listOrganizations,
  type OrganizationTransition,
} from '../org/org-registry'
import { refreshDirectoryIntegrationSchedule } from '../directory/directory-sync-scheduler'
import { MULTI_ORG_DISABLED_CODE } from '../directory/org-directory-sources'
import { isMultiOrgEnabled } from '../org/multi-org-mode'
import { jsonError, jsonOk } from '../util/response'
import { ensurePlatformAdmin } from './admin-directory'

const logger = new Logger('AdminOrgsRoutes')

export const REGISTRY_CLOSE_DISABLED_MESSAGE = 'Multi-organization mode is not enabled on this deployment; nothing was changed.'

type Handler = (req: Request, res: Response) => Promise<void>

/** Error class and SQLSTATE only: a driver message can repeat stored values. */
export function failureToken(error: unknown): string {
  const name = error instanceof Error && /^[A-Za-z0-9_]{1,64}$/.test(error.name) ? error.name : 'Error'
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? `${name} ${code}` : name
}

function answering(scope: string, handler: Handler): RequestHandler {
  return async (req, res) => {
    try {
      await handler(req, res)
    } catch (error) {
      if (res.headersSent) return
      if (error instanceof OrgRegistryError) {
        // Literal statuses only: a refusal's fixed sentence is a 4xx; anything else is one fixed 503 sentence.
        if (error.status === 400) jsonError(res, 400, error.code, error.message)
        else if (error.status === 404) jsonError(res, 404, error.code, error.message)
        else if (error.status === 409) jsonError(res, 409, error.code, error.message)
        else jsonError(res, 503, 'ORG_REGISTRY_UNAVAILABLE', 'The organization registry is not available')
        return
      }
      logger.error(`organization ${scope} failed: ${failureToken(error)}`)
      jsonError(res, 500, 'ORG_REGISTRY_FAILED', 'The organization command failed')
    }
  }
}

function refusedInput(req: Request, res: Response, allowed: readonly string[]): boolean {
  if (Object.keys(req.query ?? {}).length > 0) {
    jsonError(res, 400, 'ORG_UNKNOWN_PARAMETERS', 'This endpoint accepts no query parameters')
    return true
  }
  const body = req.body ?? {}
  if (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !allowed.includes(key))) {
    jsonError(res, 400, 'ORG_UNKNOWN_FIELDS', 'The request has fields this endpoint does not accept')
    return true
  }
  return false
}

function pathOrgId(req: Request): string {
  const value = req.params?.orgId
  return typeof value === 'string' ? value : ''
}

/**
 * The directory sync scheduler skips integrations of an organization that is not active (MO-A2b): after a status change,
 * this process re-reads the schedules of that organization's integrations. Best effort — the change is committed and the
 * scheduler's own refresh reaches the same state; a failure here is logged by class and SQLSTATE only.
 */
async function refreshOrganizationSchedules(orgId: string): Promise<void> {
  try {
    const rows = (await query(`SELECT id FROM directory_integrations WHERE org_id = $1 AND provider = 'dingtalk'`, [orgId])).rows
    for (const row of rows) await refreshDirectoryIntegrationSchedule(String(row.id))
  } catch (error) {
    logger.warn(`organization schedule refresh failed: ${failureToken(error)}`)
  }
}

/** The status commands after the administrator check: input checks, the transition, then the audit record. */
async function runStatusCommand(req: Request, res: Response, adminUserId: string, transition: OrganizationTransition): Promise<void> {
  if (refusedInput(req, res, [])) return
  const orgId = pathOrgId(req)
  const changed = await transaction(client => changeOrganizationStatus(client, orgId, transition))
  await auditLog({
    orgId: null, actorId: adminUserId, actorType: 'user', action: transition, resourceType: 'organization', resourceId: orgId,
    meta: { adminUserId, orgId, from: changed.before, to: changed.after.status },
  })
  await refreshOrganizationSchedules(orgId)
  jsonOk(res, { organization: changed.after })
}

export function adminOrgsRouter(): Router {
  const router = Router()

  router.get('/', answering('list', async (req, res) => {
    if (!await ensurePlatformAdmin(req, res)) return
    if (refusedInput(req, res, [])) return
    jsonOk(res, { items: await listOrganizations({ query }) })
  }))

  router.post('/', answering('create', async (req, res) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    if (refusedInput(req, res, ['orgId', 'confirmOrgId', 'confirmation', 'name'])) return
    const { orgId, confirmOrgId, confirmation, name } = req.body as Record<string, unknown>
    if (typeof orgId !== 'string' || orgId !== confirmOrgId || confirmation !== CREATE_ORGANIZATION_CONFIRMATION) {
      jsonError(res, 400, 'ORG_CONFIRMATION_REQUIRED', 'Type the organization id twice and the confirmation sentence exactly')
      return
    }
    const normalized = normalizeOrgProfileName(name)
    if (!normalized.ok) {
      jsonError(res, 400, 'ORG_NAME_INVALID', 'The organization name is not acceptable')
      return
    }
    const created = await transaction(client => createOrganization(client, { orgId, name: normalized.value, actorId: adminUserId }))
    await auditLog({
      orgId: null, actorId: adminUserId, actorType: 'user', action: 'create', resourceType: 'organization', resourceId: created.orgId,
      meta: { adminUserId, orgId: created.orgId, origin: created.origin },
    })
    res.status(201)
    jsonOk(res, { organization: created })
  }))

  // Registered before the per-organization routes: the id `registry` is reserved for this path.
  router.post('/registry/close', answering('registry-close', async (req, res) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    // The switch variable, exactly 'true', before any input check or read (like the directory source commands).
    if (!isMultiOrgEnabled()) {
      jsonError(res, 409, MULTI_ORG_DISABLED_CODE, REGISTRY_CLOSE_DISABLED_MESSAGE)
      return
    }
    if (refusedInput(req, res, ['confirmation'])) return
    if ((req.body as Record<string, unknown> | undefined)?.confirmation !== CLOSE_REGISTRY_CONFIRMATION) {
      jsonError(res, 400, 'REGISTRY_CONFIRMATION_REQUIRED', 'Type the confirmation sentence exactly')
      return
    }
    const closed = await transaction(client => closeRegistry(client, adminUserId))
    await auditLog({
      orgId: null, actorId: adminUserId, actorType: 'user', action: 'close', resourceType: 'organization-registry', resourceId: 'registry',
      meta: { adminUserId, revision: closed.revision },
    })
    jsonOk(res, { registry: { mode: 'closed', revision: closed.revision } })
  }))

  // One named handler per command, each with the administrator check as its first statement.
  const suspendOrganization = answering('suspend', async (req, res) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (adminUserId) await runStatusCommand(req, res, adminUserId, 'suspend')
  })
  const resumeOrganization = answering('resume', async (req, res) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (adminUserId) await runStatusCommand(req, res, adminUserId, 'resume')
  })
  const closeOrganization = answering('close', async (req, res) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (adminUserId) await runStatusCommand(req, res, adminUserId, 'close')
  })
  router.post('/:orgId/suspend', suspendOrganization)
  router.post('/:orgId/resume', resumeOrganization)
  router.post('/:orgId/close', closeOrganization)

  return router
}
