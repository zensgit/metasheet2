import { z } from 'zod'
import type { ResolvedRequestAccess } from '../multitable/access'
import { assistantPurchaseQuerySchema, queryAssistantPurchases } from '../multitable/business-assistant-purchase-query'
import { resolveSheetCapabilitiesForAccess, type QueryFn } from '../multitable/permission-service'

// A browser can select a query and a disclosure level, never supply model input,
// computed results or a list of arbitrary columns.
export const qianPurchaseAnalysisSchema = z.object({
  source: z.lazy(() => assistantPurchaseQuerySchema),
  mode: z.enum(['summary', 'details']),
  cloudModelId: z.string().regex(/^[a-f0-9]{64}$/),
  cloudConsent: z.literal(true),
}).strict()

const count = z.number().int().nonnegative().safe()
const totals = z.object({
  total: count, completed: count, unknown: count, overdue: count, dueSoon: count,
  undated: count, awaiting: count, unclearReply: count,
}).strip()

// Strip unknown fields at every level. In particular report.suppliers and
// signals.due must never follow their parent objects into a model request.
const summary = z.object({
  reviewed: count,
  matched: count,
  distinctMaterials: count.nullable(),
  report: z.object({ totals }).strip().optional(),
}).strip()

const statusRow = z.object({
  group: z.enum(['purchased', 'unanswered', 'replied_unfinished', 'unanswered_unfinished',
    'unknown_class', 'unknown_done', 'unknown_reply']),
  signals: z.object({
    tier: z.enum(['urgent', 'attention', 'routine']).nullable(),
    state: z.enum(['completed', 'unknown', 'overdue', 'dueSoon', 'undated', 'later']),
    response: z.enum(['replied', 'awaiting', 'unclearReply']).nullable(),
  }).strip().optional(),
}).strip()

// Run inside the same read-only transaction as the regular purchase query.
// The caller must verify the current model grants for this mode before
// dispatch, outside the transaction. An empty result is never dispatchable.
export async function buildQianPurchaseAnalysis(
  query: QueryFn, session: ResolvedRequestAccess, input: z.infer<typeof qianPurchaseAnalysisSchema>,
): Promise<string> {
  if (!session.userId || !session.authenticatedTenantId) return ''
  const request = qianPurchaseAnalysisSchema.safeParse(input)
  if (!request.success) return ''
  const { source, mode } = request.data
  try {
    const rights = await resolveSheetCapabilitiesForAccess(query, source.sheetId, session)
    if (rights.sheetLiveness !== 'live' || !rights.capabilities.canRead || !rights.capabilities.canExport) return ''
    // Re-run the source with live organization, view, row and field checks.
    // All identities, filter values, free text, dates and amounts stay local.
    const data = await queryAssistantPurchases(query, session, source)
    if (data.sheetId !== source.sheetId || data.viewId !== source.viewId || data.projectNo !== source.projectNo) return ''
    const counts = summary.parse(data)
    const rows = mode === 'details' ? z.array(statusRow).parse(data.rows.slice(0, 10)) : undefined
    if (mode === 'details' && !rows?.length) return ''
    return [
      '请按以下采购统计用中文简述风险并建议下一步，限三句话。只依据已给出的数字和状态，不推断供应商或延误原因，不声称执行了操作。',
      'reviewed 是核对的有效行数，matched 是符合筛选的确定行数。未判定项不计入命中数。状态明细最多列出前十行，不能据此推算总数。',
      JSON.stringify({ intent: source.intent, ...counts, rows }),
    ].join('\n')
  } catch {
    // Database and validation errors may contain private values.
    return ''
  }
}
