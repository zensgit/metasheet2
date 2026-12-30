/**
 * Approvals without an organization, mounted at /api/admin/approvals. Platform administrators only, read only.
 *
 *   GET /api/admin/approvals/unattributed    id, status, source system and creation time, the newest first, in pages
 *
 * In strict organization mode no other page shows them: an approval is read in its organization, and these have none.
 * A failure is one fixed 500 sentence; the log line carries the error class and SQLSTATE only.
 */
import type { Request, Response } from 'express'
import { Router } from 'express'
import { Logger } from '../core/logger'
import { query } from '../db/pg'
import { jsonError, jsonOk, parsePagination } from '../util/response'
import { ensurePlatformAdmin } from './admin-directory'
import { failureToken } from './admin-orgs'

const logger = new Logger('AdminApprovalsRoutes')

export function adminApprovalsRouter(): Router {
  const router = Router()

  router.get('/unattributed', async (req: Request, res: Response) => {
    try {
      if (!await ensurePlatformAdmin(req, res)) return
      const { page, pageSize, offset } = parsePagination(req.query as Record<string, unknown>)
      const counted = await query<{ total: number }>(
        'SELECT count(*)::int AS total FROM approval_instances WHERE org_id IS NULL')
      const listed = await query<{ id: string; status: string; source_system: string; created_at: Date }>(
        `SELECT id, status, source_system, created_at FROM approval_instances
          WHERE org_id IS NULL
          ORDER BY created_at DESC, id DESC
          LIMIT $1 OFFSET $2`,
        [pageSize, offset],
      )
      jsonOk(res, {
        items: listed.rows.map(row => ({
          id: row.id, status: row.status, sourceSystem: row.source_system, createdAt: row.created_at,
        })),
        total: counted.rows[0]?.total ?? 0,
        page,
        pageSize,
      })
    } catch (error) {
      logger.error(`reading approvals without an organization failed: ${failureToken(error)}`)
      jsonError(res, 500, 'APPROVALS_UNATTRIBUTED_FAILED', 'The approvals without an organization could not be read')
    }
  })

  return router
}
