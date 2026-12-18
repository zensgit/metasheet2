import { json, Router, type Request, type RequestHandler } from 'express'

import { accessSharedGrades, manageGradeMembers } from '../services/elearning-grade-sharing'
import { isElearningAssessmentSurfaceEnabled, isElearningGradeSharingEnabled } from '../elearning/feature-flags'
import { GradeTableError } from '../services/elearning-grade-workspace'
import { ElearningAdminAccessError } from '../services/elearning-admin-access'
import { UUID_RE } from '../services/elearning-exam-domain'
import { readElearningGradebook, GradebookLimitError, type GradebookRequest } from '../services/elearning-gradebook'
import type { ElearningManualGradingReadDb } from '../services/elearning-manual-grading-read'

interface GradebookDeps {
  db: ElearningManualGradingReadDb
  env?: NodeJS.ProcessEnv
  adminGuard: RequestHandler
  viewerId(req: Request): string | null
  orgId(req: Request): string | null
  isGlobalAdmin(req: Request): boolean
}

export function createElearningGradebookRouter(deps: GradebookDeps): Router | null {
  const enabled = () => isElearningAssessmentSurfaceEnabled(deps.env ?? process.env)
  if (!enabled()) return null

  const router = Router()
  const context: RequestHandler = (req, res, next) => {
    res.set('Cache-Control', 'private, no-store')
    if (!enabled()) res.status(404).json({ error: 'not_found' })
    else if (!deps.viewerId(req)) res.status(401).json({ error: 'unauthenticated' })
    else if (!deps.orgId(req)) res.status(403).json({ error: 'ORG_CONTEXT_REQUIRED' })
    else next()
  }
  type Operation = GradebookRequest['kind'] | 'members' | 'shared' | 'invitations'
  const handle = (kind: Operation): RequestHandler => async (req, res) => {
    const id = req.params.tableId ?? req.params.courseVersionId
    if (Object.keys(req.query).length
      || (req.method !== 'PATCH' && (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) > 0))
      || (kind !== 'courses' && kind !== 'invitations' && !UUID_RE.test(id))) {
      res.status(400).json({ error: 'invalid_input' })
      return
    }
    try {
      const actor = { actorId: deps.viewerId(req)!, orgId: deps.orgId(req)! }
      const body = req.method === 'PATCH' ? req.body : undefined
      if (kind === 'invitations' || kind === 'shared') {
        res.json(await accessSharedGrades(deps.db, actor, id?.toLowerCase(), body))
        return
      }
      const owner = { ...actor, isGlobalAdmin: deps.isGlobalAdmin(req) }
      if (kind === 'members') {
        res.json(await manageGradeMembers(deps.db, owner, id.toLowerCase(), body))
        return
      }
      const operation: GradebookRequest = kind === 'courses'
        ? { kind, includeRevocable: isElearningGradeSharingEnabled(deps.env ?? process.env) }
        : kind === 'edit' ? { kind, tableId: id.toLowerCase(), body: req.body }
        : kind === 'table' ? { kind, tableId: id.toLowerCase() }
          : { kind, versionId: id.toLowerCase() }
      const result = await readElearningGradebook(deps.db, owner, operation)
      if ('file' in result) {
        res.attachment('course-grades.xlsx').send(result.file)
      } else {
        res.json(result)
      }
    } catch (error) {
      if (error instanceof ElearningAdminAccessError) {
        res.status(error.code === 'not_found' ? 404 : 403).json({ error: error.code })
      } else if (error instanceof GradeTableError) {
        const status = { invalid_input: 400, invalid_column: 422, invalid_member: 422, revision_conflict: 409 }
        res.status(status[error.code]).json({ error: error.code })
      } else if (error instanceof GradebookLimitError) {
        res.status(413).json({ error: 'too_many_rows' })
      } else {
        res.status(500).json({ error: 'internal_error' })
      }
    }
  }
  router.get('/api/elearning/admin/gradebook/courses', context, deps.adminGuard, handle('courses'))
  router.get('/api/elearning/admin/gradebook/:courseVersionId', context, deps.adminGuard, handle('results'))
  router.post('/api/elearning/admin/gradebook/:courseVersionId/export', context, deps.adminGuard, handle('export'))
  router.post('/api/elearning/admin/gradebook/:courseVersionId/private-table', context, deps.adminGuard, handle('saveTable'))
  router.get('/api/elearning/admin/gradebook/private-tables/:tableId', context, deps.adminGuard, handle('table'))
  const parse = json({ limit: '8kb' })
  const parsePatch: RequestHandler = (req, res, next) => {
    parse(req, res, error => {
      if (error || !req.is('application/json') || req.body === undefined) res.status(400).json({ error: 'invalid_input' })
      else next()
    })
  }
  router.patch('/api/elearning/admin/gradebook/private-tables/:tableId', context, deps.adminGuard, parsePatch, handle('edit'))
  const sharing: RequestHandler = (_req, res, next) => {
    if (!isElearningGradeSharingEnabled(deps.env ?? process.env)) res.status(404).json({ error: 'not_found' })
    else next()
  }
  router.get('/api/elearning/admin/gradebook/private-tables/:tableId/members', context, sharing, deps.adminGuard, handle('members'))
  router.patch('/api/elearning/admin/gradebook/private-tables/:tableId/members', context, sharing, deps.adminGuard, parsePatch, handle('members'))
  router.get('/api/elearning/grade-tables', context, sharing, handle('invitations'))
  router.get('/api/elearning/grade-tables/:tableId', context, sharing, handle('shared'))
  router.patch('/api/elearning/grade-tables/:tableId', context, sharing, parsePatch, handle('shared'))
  return router
}
