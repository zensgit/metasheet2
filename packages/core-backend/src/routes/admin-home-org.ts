/**
 * MO-A3a (ADR v5 C.1): the home organization commands. Platform administrators only; the database decides every
 * refusal. Mounted at `/api/admin`.
 *
 * - `GET  /users/:userId/home-org`   the home and the directory sync members skipped because of it
 * - `POST /users/:userId/home-org`   move the home
 * - `POST /orgs/rules/single-home`   `shadow <-> enforcing`; needs `MULTI_ORG_ENABLED` exactly `'true'`
 */
import { Router } from 'express'
import type { Request, Response } from 'express'
import { auditLog } from '../audit/audit'
import { MULTI_ORG_DISABLED_CODE } from '../directory/org-directory-sources'
import { Logger } from '../core/logger'
import { authenticate } from '../middleware/auth'
import {
  asHomeOrgRefusal,
  HomeOrgCommandError,
  MULTI_ORG_DISABLED_FOR_HOME_MESSAGE,
  readHomeOrgDetail,
  setHomeOrg,
  setSingleHomeEnforcement,
} from '../org/home-org'
import { isMultiOrgEnabled } from '../org/multi-org-mode'
import { jsonError, jsonOk } from '../util/response'
import { ensurePlatformAdmin } from './admin-users'

const logger = new Logger('AdminHomeOrgRoutes')

function sendHomeOrgFailure(res: Response, error: unknown, code: string, fallbackMessage: string): void {
  const failure = asHomeOrgRefusal(error)
  if (failure instanceof HomeOrgCommandError) {
    if (failure.status === 404) jsonError(res, 404, failure.code, failure.message)
    else if (failure.status === 422) jsonError(res, 422, failure.code, failure.message)
    // The one 5xx refusal (the switch row is missing) answers its fixed sentence as a literal.
    else if (failure.status === 503) jsonError(res, 503, 'SINGLE_HOME_RULE_MISSING', 'The single home switch is missing from the database; nothing was changed.')
    else jsonError(res, 409, failure.code, failure.message)
    return
  }
  logger.warn(fallbackMessage, { error: failure instanceof Error ? failure.message : 'unknown error' })
  jsonError(res, 500, code, fallbackMessage)
}

/** `undefined` when absent, the number when valid, `null` after answering 400. */
function readExpectedRevision(req: Request, res: Response): number | undefined | null {
  const raw = (req.body as Record<string, unknown> | undefined)?.expectedRevision
  if (raw === undefined) return undefined
  // 0 names "no home yet" for the home command.
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return raw
  jsonError(res, 400, 'EXPECTED_REVISION_INVALID', 'expectedRevision must be a non-negative integer')
  return null
}

function readUserId(req: Request, res: Response): string | null {
  const userId = String(req.params.userId ?? '').trim()
  if (userId && userId.length <= 255) return userId
  jsonError(res, 400, 'USER_ID_INVALID', 'userId is required')
  return null
}

export function adminHomeOrgRouter(): Router {
  const router = Router()

  router.get('/users/:userId/home-org', authenticate, async (req: Request, res: Response) => {
    if (!await ensurePlatformAdmin(req, res)) return
    const userId = readUserId(req, res)
    if (!userId) return
    try {
      jsonOk(res, await readHomeOrgDetail(userId))
    } catch (error) {
      sendHomeOrgFailure(res, error, 'HOME_ORG_LOAD_FAILED', 'Failed to load the home organization')
    }
  })

  router.post('/users/:userId/home-org', authenticate, async (req: Request, res: Response) => {
    const actorId = await ensurePlatformAdmin(req, res)
    if (!actorId) return
    const userId = readUserId(req, res)
    if (!userId) return
    const raw = (req.body as Record<string, unknown> | undefined)?.orgId
    const orgId = typeof raw === 'string' ? raw : ''
    // The id is used as it is: the registry may hold ids that an edit here would turn into another organization.
    if (!orgId || orgId.length > 512) {
      jsonError(res, 400, 'ORG_ID_INVALID', 'orgId must be a non-empty organization id')
      return
    }
    const expectedRevision = readExpectedRevision(req, res)
    if (expectedRevision === null) return
    try {
      const result = await setHomeOrg({ userId, orgId, actorId, expectedRevision })
      if (result.changed) {
        await auditLog({ orgId: null, actorId, actorType: 'user', action: 'update', resourceType: 'user-home-org', resourceId: userId,
          meta: { orgId: result.home.orgId, previousOrgId: result.previousOrgId, revision: result.home.revision } })
      }
      jsonOk(res, { home: result.home, changed: result.changed })
    } catch (error) {
      sendHomeOrgFailure(res, error, 'HOME_ORG_UPDATE_FAILED', 'Failed to set the home organization')
    }
  })

  router.post('/orgs/rules/single-home', authenticate, async (req: Request, res: Response) => {
    const actorId = await ensurePlatformAdmin(req, res)
    if (!actorId) return
    if (!isMultiOrgEnabled()) {
      jsonError(res, 409, MULTI_ORG_DISABLED_CODE, MULTI_ORG_DISABLED_FOR_HOME_MESSAGE)
      return
    }
    const mode = (req.body as Record<string, unknown> | undefined)?.mode
    if (mode !== 'shadow' && mode !== 'enforcing') {
      jsonError(res, 400, 'SINGLE_HOME_MODE_INVALID', 'mode must be "shadow" or "enforcing"')
      return
    }
    const expectedRevision = readExpectedRevision(req, res)
    if (expectedRevision === null) return
    try {
      const result = await setSingleHomeEnforcement({ mode, actorId, expectedRevision })
      if (result.changed) {
        await auditLog({ orgId: null, actorId, actorType: 'user', action: 'switch', resourceType: 'single-home-enforcement',
          resourceId: 'single_home', meta: { mode: result.mode, revision: result.revision } })
      }
      jsonOk(res, result)
    } catch (error) {
      sendHomeOrgFailure(res, error, 'SINGLE_HOME_SWITCH_FAILED', 'Failed to switch the single home rule')
    }
  })

  return router
}
