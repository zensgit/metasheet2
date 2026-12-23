import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { ResolvedRequestAccess } from './access'
import { EmptyTableError } from './business-assistant-empty-table'
import { assistantSessionAuthorityCurrent, isBusinessAssistantEnabled, readBusinessAssistantMode } from './business-assistant-policy'
import { assistantProcurementSourceSchema, resolveAssistantProcurementContext } from './business-assistant-procurement-source'
import { fenceWriterEntry } from './canonical-sheet-fence'
import { configCreateDiff, recordConfigRevision } from './config-revision-recorder'
import { isCleanDisplayName } from './display-name-hygiene'
import { deriveViewPermissions } from './permission-derivation'
import { loadViewPermissionScopeMap, resolveSheetCapabilitiesForAccess, type QueryFn } from './permission-service'
import { createView, type MultitableProvisioningQueryFn } from './provisioning'
import { assertSheetLiveForUpdate } from './sheet-liveness'
import { lockRecordLinkActorAuthorityRowsOnQuery } from '../services/approval-record-link-txn-auth'

export const sharedViewDraftSchema = z.object({
  name: z.string().trim().min(1).max(100).refine(isCleanDisplayName),
  // Shared grids publish one purchase condition. Reject intersections on both preview and commit.
  source: z.lazy(() => assistantProcurementSourceSchema.extend({
    intent: z.enum(['unanswered_purchases', 'unfinished_purchases']),
  })),
}).strict()
type DraftInput = z.infer<typeof sharedViewDraftSchema>
type BusinessCondition = { field: 'projectNo' | 'makeOrBuy' | 'active' | 'procurementReply' | 'procurementDone'; operator: 'is' | 'isEmpty'; value?: string | boolean }
function unavailable(): never { throw new EmptyTableError(404, 'NOT_FOUND', 'The resource is unavailable') }

function publishedConditions(source: DraftInput['source']): BusinessCondition[] {
  return [
    { field: 'projectNo', operator: 'is', value: source.projectNo },
    { field: 'makeOrBuy', operator: 'is', value: source.purchaseOption },
    { field: 'active', operator: 'is', value: true },
    source.intent === 'unanswered_purchases'
      ? { field: 'procurementReply', operator: 'isEmpty' }
      : { field: 'procurementDone', operator: 'is', value: false },
  ]
}

async function authorizedDefinition(query: QueryFn, session: ResolvedRequestAccess, input: DraftInput) {
  const { source } = input
  const context = await resolveAssistantProcurementContext(query, session, source)
  if (!context.capabilities.canManageViews) throw new EmptyTableError(403, 'FORBIDDEN', 'View management is required')
  const conditions = publishedConditions(source)
  const leaves = conditions.map(({ field, ...rule }) => ({ fieldId: context.bindings[field]!, ...rule }))
  const { rows } = await query(
    `SELECT (s.conditional_read_rules IS NOT NULL AND s.conditional_read_rules <> '[]'::jsonb)
      OR (s.row_level_read_permissions_enabled AND EXISTS (SELECT 1 FROM record_permissions WHERE sheet_id=s.id AND access_level='none'))
      OR EXISTS (SELECT 1 FROM meta_view_permissions WHERE view_id=$2)
      OR EXISTS (SELECT 1 FROM field_permissions WHERE sheet_id=s.id AND field_id=ANY($3::text[]) AND visible IS FALSE)
      AS restricted FROM meta_sheets s WHERE s.id=$1 AND s.deleted_at IS NULL`,
    [source.sheetId, source.viewId, context.disclosure.fieldIds],
  )
  if (rows.length !== 1) unavailable()
  // Standard grid equality folds case and surrounding whitespace. Do not publish an ambiguous dictionary option.
  const equivalent = context.options.filter(value => value.trim().toLowerCase() === source.purchaseOption.trim().toLowerCase())
  if ((rows[0] as { restricted?: unknown }).restricted !== false || context.disclosure.personalActorId || equivalent.length !== 1) {
    throw new EmptyTableError(409, 'SHARED_VIEW_RESTRICTED', 'The selection cannot be published to sheet readers')
  }
  return { conditions, filterInfo: { conjunction: 'and', conditions: leaves }, stamp: context.stamp }
}

export async function previewSharedView(query: QueryFn, session: ResolvedRequestAccess, input: DraftInput) {
  const { stamp, conditions } = await authorizedDefinition(query, session, input)
  await query(`DELETE FROM business_assistant_shared_view_drafts WHERE id IN
    (SELECT id FROM business_assistant_shared_view_drafts WHERE view_id IS NULL AND expires_at<=clock_timestamp()
     ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED)`)
  const draftId = randomUUID()
  const row = (await query(`INSERT INTO business_assistant_shared_view_drafts
    (id,actor_id,tenant_id,sheet_id,version,expires_at,definition,source_stamp)
    VALUES($1,$2,$3,$4,1,clock_timestamp()+interval '30 minutes',$5::jsonb,$6) RETURNING expires_at`,
  [draftId, session.userId, session.authenticatedTenantId, input.source.sheetId, JSON.stringify(input), stamp])).rows[0] as { expires_at: Date }
  return { draftId, version: 1, sheetId: input.source.sheetId, name: input.name, audience: 'sheet_readers', conditions, expiresAt: row.expires_at.toISOString() }
}

export async function commitSharedView(
  query: MultitableProvisioningQueryFn, viewHistoryKeys: readonly string[], session: ResolvedRequestAccess, draftId: string, version: number,
) {
  if (!session.authenticatedTenantId || !isBusinessAssistantEnabled()) unavailable()
  const draft = (await query(`SELECT sheet_id,view_id,version,definition,source_stamp,expires_at<=clock_timestamp() AS expired
    FROM business_assistant_shared_view_drafts WHERE id=$1 AND actor_id=$2 AND tenant_id=$3 FOR UPDATE`,
  [draftId, session.userId, session.authenticatedTenantId])).rows[0] as {
    sheet_id: string; view_id: string | null; version: number; definition: unknown; source_stamp: string; expired: boolean
  } | undefined
  if (!draft) unavailable()
  if (version !== draft.version) throw new EmptyTableError(409, 'DRAFT_VERSION_CHANGED', 'Preview the current version')
  if (draft.expired && !draft.view_id) throw new EmptyTableError(410, 'DRAFT_EXPIRED', 'Preview the view again')
  const sheetId = draft.sheet_id
  await fenceWriterEntry(query, sheetId)
  await assertSheetLiveForUpdate(query, sheetId)
  await lockRecordLinkActorAuthorityRowsOnQuery(query, session.userId)
  await query('SELECT user_id FROM user_orgs WHERE user_id=$1 AND org_id=$2 FOR SHARE', [session.userId, session.authenticatedTenantId])
  await query("SELECT id FROM user_namespace_admissions WHERE user_id=$1 AND namespace='stock-prep' FOR SHARE", [session.userId])

  if (draft.view_id) {
    const { capabilities } = await resolveSheetCapabilitiesForAccess(query, sheetId, session)
    if (!capabilities.canRead || !await assistantSessionAuthorityCurrent(query, session) || await readBusinessAssistantMode(query, sheetId) !== 'inherit') unavailable()
    if (!(await query('SELECT id FROM meta_views WHERE id=$1 AND sheet_id=$2 FOR SHARE', [draft.view_id, sheetId])).rows.length) unavailable()
    const scope = await loadViewPermissionScopeMap(query, [draft.view_id], session.userId)
    if (!deriveViewPermissions([{id: draft.view_id}], capabilities, scope)[draft.view_id]?.canAccess) unavailable()
    return { sheetId, viewId: draft.view_id, replayed: true }
  }
  const input = sharedViewDraftSchema.parse(draft.definition)
  if (input.source.sheetId !== sheetId) unavailable()
  // Lock the source view (including FK insertions of personal overlays) and schema. The ACL
  // tables accept inserts without a parent FK. A conflicting ACL writer should cause a retry.
  await query('SELECT id FROM meta_views WHERE id=$1 AND sheet_id=$2 FOR UPDATE', [input.source.viewId, sheetId])
  await query('SELECT id FROM meta_fields WHERE sheet_id=$1 ORDER BY id FOR SHARE', [sheetId])
  await query('SELECT sheet_id FROM plugin_multitable_object_registry WHERE sheet_id=$1 FOR SHARE', [sheetId])
  await query("SET LOCAL lock_timeout = '250ms'")
  await query('LOCK TABLE meta_view_permissions,field_permissions,record_permissions,spreadsheet_permissions IN SHARE MODE')
  const { stamp, filterInfo } = await authorizedDefinition(query, session, input)
  if (stamp !== draft.source_stamp) throw new EmptyTableError(409, 'DRAFT_SOURCE_CHANGED', 'The source changed. Preview the rules again.')
  const viewId = 'view_' + randomUUID()
  const { created, view } = await createView({ query, sheetId, viewId, type: 'grid', name: input.name, filterInfo, config: { businessAssistantSharedProcurement: true } })
  if (!created || !view) throw new Error('View creation conflict')
  await recordConfigRevision(query, {
    sheetId, actorId: session.userId, batchId: draftId, entityId: viewId, entityType: 'view', action: 'create',
    ...configCreateDiff({ ...view }, viewHistoryKeys),
  })
  const claimed = await query(`UPDATE business_assistant_shared_view_drafts SET view_id=$2,definition=NULL,source_stamp=NULL
    WHERE id=$1 AND expires_at>clock_timestamp() RETURNING id`, [draftId, viewId])
  if (!claimed.rows.length) throw new EmptyTableError(410, 'DRAFT_EXPIRED', 'Preview the view again')
  return { sheetId, viewId, replayed: false }
}
