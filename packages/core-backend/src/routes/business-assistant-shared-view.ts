import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import { poolManager } from '../integration/db/connection-pool'
import { commitSharedView, previewSharedView, sharedViewDraftSchema } from '../multitable/business-assistant-shared-view'
import { AssistantProcurementSourceUnavailable } from '../multitable/business-assistant-procurement-source'
import { SheetNotLiveError } from '../multitable/sheet-liveness'
import { assistantTableSession, assistantTableErrorResponse } from './business-assistant-empty-table'

export function businessAssistantSharedViewRouter(viewHistoryKeys: readonly string[]): Router {
  const router = Router()
  const version = z.object({ version: z.number().int().positive().safe() }).strict()
  async function handle(req: Request, res: Response) {
    res.setHeader('Cache-Control', 'no-store')
    try {
      const session = await assistantTableSession(req)
      if (req.params.id) {
        const draftId = z.string().uuid().parse(req.params.id)
        const input = version.parse(req.body)
        const data = await poolManager.get().transaction(({ query }) => commitSharedView(query, viewHistoryKeys, session, draftId, input.version))
        return res.status(data.replayed ? 200 : 201).json({ ok: true, data })
      }
      const input = sharedViewDraftSchema.parse(req.body)
      const data = await poolManager.get().transaction(({ query }) => previewSharedView(query, session, input))
      return res.status(201).json({ ok: true, data })
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid shared view request' } })
      if (error instanceof AssistantProcurementSourceUnavailable || error instanceof SheetNotLiveError) {
        return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'The source is unavailable' } })
      }
      return assistantTableErrorResponse(res, error)
    }
  }
  router.post('/business-assistant/shared-view-drafts', handle)
  router.post('/business-assistant/shared-view-drafts/:id/commit', handle)
  return router
}
