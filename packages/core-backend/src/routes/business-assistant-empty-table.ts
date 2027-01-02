import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import { poolManager } from '../integration/db/connection-pool'
import { CrossOrgReferenceError } from '../org/reference-wall'
import { resolveRequestAccess } from '../multitable/access'
import { commitEmptyTable, EmptyTableError, emptyTableSchema, previewEmptyTable, type EmptyTablePlatform } from '../multitable/business-assistant-empty-table'
import { assistantSessionUser, isBusinessAssistantEnabled } from '../multitable/business-assistant-policy'
import { SheetWriterBlockedError } from '../multitable/canonical-sheet-fence'

function fail(res: Response, status: number, code: string, message: string) {
  return res.status(status).json({ ok: false, error: { code, message } })
}

export async function assistantTableSession(req: Request) {
  if (!isBusinessAssistantEnabled()) throw new EmptyTableError(403, 'BUSINESS_ASSISTANT_DISABLED', 'Business assistant is disabled')
  if (!assistantSessionUser(req)) throw new EmptyTableError(401, 'SESSION_REQUIRED', 'Sign in to create a table')
  return resolveRequestAccess(req)
}

export function assistantTableErrorResponse(res: Response, error: unknown) {
  if (error instanceof CrossOrgReferenceError) return fail(res, error.statusCode, error.code, error.message)
  if (error instanceof EmptyTableError) return fail(res, error.status, error.code, error.message)
  const code = (error as { code?: string })?.code
  if (error instanceof SheetWriterBlockedError || ['55P03', '40001', '40P01', '23505'].includes(code ?? '')) {
    return fail(res, 409, 'CONFLICT', 'The target is busy. Retry the same request.')
  }
  return fail(res, 503, 'ASSISTANT_DRAFT_UNAVAILABLE', 'Draft storage or authorization is unavailable. Retry the same request.')
}

const commitSchema = z.object({ version: z.number().int().positive().safe() }).strict()

export function businessAssistantEmptyTableRouter(platform: EmptyTablePlatform): Router {
  const router = Router()
  router.post('/drafts', async (req, res) => {
    try {
      const access = await assistantTableSession(req)
      const parsed = emptyTableSchema.safeParse(req.body)
      if (!parsed.success) return fail(res, 400, 'VALIDATION_ERROR', 'Check field names, field types, select options and kanban grouping')
      const data = await poolManager.get().transaction(({ query }) => previewEmptyTable(query, access, parsed.data))
      return res.status(201).json({ ok: true, data })
    } catch (error) {
      return assistantTableErrorResponse(res, error)
    }
  })
  router.post('/drafts/:id/commit', async (req, res) => {
    try {
      const access = await assistantTableSession(req)
      const id = z.string().uuid().safeParse(req.params.id)
      const body = commitSchema.safeParse(req.body)
      if (!id.success || !body.success) return fail(res, 400, 'VALIDATION_ERROR', 'A draft ID and version are required')
      const data = await poolManager.get().transaction(({ query }) => commitEmptyTable(query, platform, access, id.data, body.data.version))
      return res.status(data.replayed ? 200 : 201).json({ ok: true, data })
    } catch (error) {
      return assistantTableErrorResponse(res, error)
    }
  })
  return router
}
