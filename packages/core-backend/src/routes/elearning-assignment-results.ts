import { json, Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express'
import { authService } from '../auth/AuthService'
import { classifyVerifiedSessionPayload } from '../auth/strict-dingtalk-entry'
import { declareUserAccess } from '../auth/user-access-lock'
import { isElearningAssignmentResultsExportEnabled } from '../elearning/assignment-results-export-flag'
import { isElearningAssessmentSurfaceEnabled } from '../elearning/feature-flags'
import { resolveMultitableBusinessTimezone } from '../multitable/business-timezone'
import { isAssignmentResultsSheetId } from '../multitable/elearning-assignment-results-identity'
import { CrossOrgReferenceError } from '../org/reference-wall'
import { strictGuardLookups } from '../rbac/strict-guard-lookups'
import { validateStrictSession } from '../rbac/strict-principal'
import { ElearningAdminAccessError, type ElearningAdminAccessDb } from '../services/elearning-admin-access'
import { ElearningAssignmentLifecycleError } from '../services/elearning-assignment-lifecycle'
import { readAssignmentResultsAnalysis } from '../services/elearning-assignment-results-analysis'
import { listExportableAssignmentCohortsInTransaction } from '../services/elearning-assignment-results-cohorts'
import {
  ASSIGNMENT_RESULTS_MAX_LEARNERS,
  AssignmentResultSnapshotError,
  lockResultSnapshotTarget,
  saveResultSnapshot,
  type AssignmentResultTransaction,
} from '../services/elearning-assignment-results-snapshot'
import {
  authorizeElearningAssignmentResultsInTransaction,
  readElearningAssignmentResultsInTransaction,
  type ElearningAssignmentResultContext,
} from '../services/elearning-assignment-results-source'

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const CURSOR = /^[0-9a-f]{64}$/
const jsonParser = json({ limit: '2kb' })
type Actor = Omit<ElearningAssignmentResultContext, 'assignmentId'>

export class ExportRequestError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code) }
}

function requireFlag(env: NodeJS.ProcessEnv): RequestHandler {
  return (_req, res, next) => {
    if (!isElearningAssignmentResultsExportEnabled(env)) {
      res.status(404).json({ error: 'not_found' })
      return
    }
    res.setHeader('Cache-Control', 'no-store')
    next()
  }
}

function parseJson(req: Request, res: Response, next: NextFunction): void {
  jsonParser(req, res, (error?: unknown) => {
    if (error) {
      res.status(400).json({ error: 'invalid_input' })
      return
    }
    next()
  })
}

export async function readElearningResultActor(
  tx: AssignmentResultTransaction, req: Request, env: NodeJS.ProcessEnv,
  planUsers?: (orgId: string) => Promise<string[]>,
): Promise<Actor> {
  const actorId = req.user?.id
  const orgId = req.authenticatedTenantId
  const header = req.headers.authorization
  const token = header?.startsWith('Bearer ') ? header.slice(7) : ''
  const payload = token ? authService.readTokenPayload(token) : null
  if (!actorId || !orgId || req.apiTokenId || req.apiTokenScopes || !payload
      || classifyVerifiedSessionPayload(payload) !== 'standard' || payload.tenantId !== orgId
      || (payload.userId || payload.id || payload.sub) !== actorId
      || typeof payload.sid !== 'string' || !payload.sid || !Number.isSafeInteger(payload.iat)) {
    throw new ExportRequestError(401, 'unauthenticated')
  }

  // Coordinate with access-graph writers before taking any session or membership row lock.
  const additional = planUsers ? await planUsers(orgId) : []
  await declareUserAccess(tx, { shared: [actorId, ...additional] })
  const query = tx.query.bind(tx)
  const session = await query(
    `SELECT account.role FROM user_sessions session
       JOIN users account ON account.id = session.user_id
       JOIN user_orgs membership
         ON membership.user_id = account.id AND membership.org_id = $3 AND membership.is_active = TRUE
      WHERE session.id = $1 AND account.id = $2 AND session.revoked_at IS NULL
        AND session.expires_at > clock_timestamp() AND session.external_auth_context IS NULL
      FOR SHARE OF account, membership, session`,
    [payload.sid, actorId, orgId],
  )
  if (session.rows.length !== 1 || !await validateStrictSession(query, token, actorId)) {
    throw new ExportRequestError(401, 'unauthenticated')
  }

  const lookups = strictGuardLookups(query)
  const isGlobalAdmin = session.rows[0].role === 'admin' || await lookups.isAdmin(actorId)
    || await lookups.hasPermission(actorId, 'elearning:admin')
  if (!isGlobalAdmin && !await lookups.hasPermission(actorId, 'elearning:write')) {
    throw new ExportRequestError(403, 'forbidden')
  }
  return { orgId, actorId, isGlobalAdmin, canExportExamResults: isGlobalAdmin && isElearningAssessmentSurfaceEnabled(env) }
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof CrossOrgReferenceError) {
    res.status(error.statusCode).json({ error: error.code })
    return
  }
  if (error instanceof ExportRequestError) {
    res.status(error.status).json({ error: error.code })
    return
  }
  if (error instanceof ElearningAdminAccessError || error instanceof ElearningAssignmentLifecycleError
      || error instanceof AssignmentResultSnapshotError) {
    const statuses: Record<typeof error.code, number> = {
      invalid_input: 400, forbidden: 403, scope_required: 403, target_out_of_scope: 403,
      not_found: 404, conflict: 409, unavailable: 503,
    }
    res.status(statuses[error.code]).json({ error: error.code })
    return
  }
  res.status(503).json({ error: 'unavailable' })
}

export function createElearningAssignmentResultsRouter(
  { db, env = process.env }: { db: Pick<ElearningAdminAccessDb, 'transaction'>; env?: NodeJS.ProcessEnv },
): Router | null {
  if (!isElearningAssignmentResultsExportEnabled(env)) return null
  const router = Router()
  const enabled = requireFlag(env)
  const run = (
    operation: (tx: AssignmentResultTransaction, actor: Actor, req: Request) => Promise<unknown>,
  ): RequestHandler => async (req, res) => {
    try {
      const result = await db.transaction(async tx => {
        await tx.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
        return operation(tx, await readElearningResultActor(tx, req, env), req)
      })
      res.status(200).json(result)
    } catch (error) {
      sendError(res, error)
    }
  }

  router.get('/api/elearning/assignment-results/cohorts', enabled, run(async (tx, actor, req) => {
    const { cursor, courseVersionId } = req.query
    if (Object.keys(req.query).some(key => key !== 'cursor' && key !== 'courseVersionId')
        || (cursor !== undefined && (typeof cursor !== 'string' || !CURSOR.test(cursor)))
        || (courseVersionId !== undefined && (typeof courseVersionId !== 'string' || !UUID.test(courseVersionId)))) {
      throw new ExportRequestError(400, 'invalid_input')
    }
    const page = await listExportableAssignmentCohortsInTransaction(tx, {
      ...actor,
      cursor: typeof cursor === 'string' ? cursor : null,
      courseVersionId: typeof courseVersionId === 'string' ? courseVersionId.toLowerCase() : undefined,
    })
    return { ...page, businessTimezone: resolveMultitableBusinessTimezone(env) }
  }))
  router.post('/api/elearning/assignments/:assignmentId/result-export', enabled, parseJson, run(async (tx, actor, req) => {
    const { assignmentId } = req.params
    const count: unknown = req.body?.expectedMemberCount
    if (!UUID.test(assignmentId) || !req.body || Object.keys(req.body).length !== 1
        || typeof count !== 'number' || !Number.isSafeInteger(count)
        || count < 1 || count > ASSIGNMENT_RESULTS_MAX_LEARNERS) {
      throw new ExportRequestError(400, 'invalid_input')
    }
    const context = { ...actor, assignmentId: assignmentId.toLowerCase() }
    await lockResultSnapshotTarget(tx, context)
    const snapshot = await readElearningAssignmentResultsInTransaction(tx, context)
    if (snapshot.rows.length !== count) throw new ExportRequestError(409, 'ROSTER_CHANGED')
    return saveResultSnapshot(tx, {
      ...context,
      rows: snapshot.rows,
      authorizeExistingRoster: async ids => {
        await authorizeElearningAssignmentResultsInTransaction(tx, context, ids)
      },
    })
  }))
  router.get('/api/elearning/assignment-results/exports/:sheetId', enabled, run(async (tx, actor, req) => {
    const { sheetId } = req.params
    if (!isAssignmentResultsSheetId(sheetId)) throw new ExportRequestError(404, 'not_found')
    const result = await readAssignmentResultsAnalysis(tx, actor, sheetId)
    if (!result) throw new ExportRequestError(404, 'not_found')
    return { ...result, businessTimezone: resolveMultitableBusinessTimezone(env) }
  }))
  return router
}
