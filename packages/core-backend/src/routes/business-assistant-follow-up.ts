import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import { poolManager } from '../integration/db/connection-pool'
import type { ResolvedRequestAccess } from '../multitable/access'
import { EmptyTableError, type EmptyTablePlatform } from '../multitable/business-assistant-empty-table'
import { commitFollowUp, followUpDraftSchema, followUpPatchSchema, listFollowUp, openFollowUpSource, patchFollowUpItem, previewFollowUp } from '../multitable/business-assistant-follow-up'
import { AssistantProcurementSourceUnavailable } from '../multitable/business-assistant-procurement-source'
import { assistantPurchaseQuerySchema, queryAssistantPurchases } from '../multitable/business-assistant-purchase-query'
import type { MultitableProvisioningQueryFn as Query } from '../multitable/provisioning'
import { assistantTableErrorResponse, assistantTableSession } from './business-assistant-empty-table'

async function run<T>(req: Request, res: Response, body: (query: Query, session: ResolvedRequestAccess) => Promise<T>, status: (data: T) => number = () => 200) {
  res.setHeader('Cache-Control', 'no-store')
  try {
    const session = await assistantTableSession(req)
    for (let attempt = 0; ; attempt++) {
      try {
        const data = await poolManager.get().transaction(async ({ query }) => {
          await query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE')
          return body(query, session)
        })
        return res.status(status(data)).json({ ok: true, data })
      } catch (err) {
        // All effects are in this transaction. A racing claim can safely observe the winner on retry.
        if (attempt >= 2 || !['40001','40P01'].includes((err as { code?: string })?.code ?? '')) throw err
      }
    }
  } catch (err) {
    if (err instanceof z.ZodError) return assistantTableErrorResponse(res, new EmptyTableError(400, 'VALIDATION_ERROR', 'Invalid request'))
    if (err instanceof AssistantProcurementSourceUnavailable) return assistantTableErrorResponse(res, new EmptyTableError(404, 'NOT_FOUND', 'The resource is unavailable'))
    return assistantTableErrorResponse(res, err)
  }
}

const id = z.string().trim().min(1).max(50)
const itemId = z.string().uuid()
const version = z.object({ version: z.number().int().positive().safe() }).strict()
const querySchema = z.object({ viewId: id, purpose: z.literal('export').optional() }).strict()
export function businessAssistantFollowUpRouter(platform: EmptyTablePlatform): Router {
  const router = Router()
  router.post('/business-assistant/purchase-query', (req, res) => run(req, res, async (q, s) => {
    const input = assistantPurchaseQuerySchema.parse(req.body)
    await q('SET TRANSACTION READ ONLY')
    return queryAssistantPurchases(q, s, input)
  }))
  router.post('/business-assistant/follow-up-drafts', (req, res) =>
    run(req, res, (q, s) => previewFollowUp(q, s, followUpDraftSchema.parse(req.body)), () => 201))
  router.post('/business-assistant/follow-up-drafts/:id/commit', (req, res) =>
    run(req, res, (q, s) => commitFollowUp(q, platform, s, itemId.parse(req.params.id), version.parse(req.body).version), data => data.replayed ? 200 : 201))
  router.get('/sheets/:sheetId/business-assistant/follow-up', (req, res) => run(req, res, (q, s) => {
    const query = querySchema.parse(req.query)
    return listFollowUp(q, s, id.parse(req.params.sheetId), query.viewId, query.purpose === 'export')
  }))
  router.get('/sheets/:sheetId/business-assistant/follow-up/items/:id/source', (req, res) => run(req, res, (q, s) =>
    openFollowUpSource(q, s, id.parse(req.params.sheetId), id.parse(req.query.viewId), itemId.parse(req.params.id))))
  router.patch('/sheets/:sheetId/business-assistant/follow-up/items/:id', (req, res) => run(req, res, (q, s) =>
    patchFollowUpItem(q, s, id.parse(req.params.sheetId), itemId.parse(req.params.id), followUpPatchSchema.parse(req.body))))
  return router
}
