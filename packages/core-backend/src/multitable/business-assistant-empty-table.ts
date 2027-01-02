import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { fenceOrgOf } from '../org/object-org'
import { deriveCapabilities, type ResolvedRequestAccess } from './access'
import { isApprovalProjectionBase } from './approval-projection-constants'
import { readBusinessAssistantMode } from './business-assistant-policy'
import { fenceWriterEntry } from './canonical-sheet-fence'
import { configCreateDiff, fieldCreateDiff, recordConfigRevision } from './config-revision-recorder'
import { emptyTableSchema } from './business-assistant-table-schema'
export { emptyTableSchema } from './business-assistant-table-schema'
import { isElearningProjectionBaseIdCandidate } from './elearning-projection-constants'
import { sanitizeFieldProperty } from './field-codecs'
import { deriveViewPermissions } from './permission-derivation'
import { loadViewPermissionScopeMap, resolveBaseReadableForAccess, resolveSheetCapabilitiesForAccess } from './permission-service'
import { createSheet, createView, type MultitableProvisioningQueryFn as Query } from './provisioning'
import { loadDatabaseFreshRecoveryAccess } from './recovery-authorization-stability'
import { lockRecordLinkActorAuthorityRowsOnQuery } from '../services/approval-record-link-txn-auth'

type Definition = z.infer<typeof emptyTableSchema>

export class EmptyTableError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}

function unavailable(): never {
  throw new EmptyTableError(404, 'NOT_FOUND', 'The resource is unavailable')
}

function assertStructureAuthority(access: ResolvedRequestAccess) {
  // All fields and views will be on a brand-new sheet with no sheet-scoped grants.
  const caps = deriveCapabilities(access.permissions, access.isAdminRole)
  if (!caps.canManageViews || !caps.canManageFields) {
    throw new EmptyTableError(403, 'FORBIDDEN', 'Creating this table requires field and view management permissions')
  }
}

export async function authorizeBase(query: Query, baseId: string, session: ResolvedRequestAccess, creating: boolean) {
  if (await isApprovalProjectionBase(query, baseId) || isElearningProjectionBaseIdCandidate(baseId)) unavailable()
  if (creating) assertStructureAuthority(session)
  const orgId = fenceOrgOf(session)
  if (orgId === null) unavailable()
  const base = (await query(
    `SELECT id, name, owner_id, workspace_id, created_at FROM meta_bases WHERE id = $1 AND deleted_at IS NULL${orgId ? ' AND org_id = $2' : ''} FOR SHARE`,
    orgId ? [baseId, orgId] : [baseId],
  )).rows[0] as { id: string; name: string; owner_id: string | null; workspace_id: string | null; created_at: Date } | undefined
  if (!base) unavailable()
  // Lock positive authority sources before re-reading them. A revoke either wins before admission or waits for commit.
  await lockRecordLinkActorAuthorityRowsOnQuery(query, session.userId)
  const fresh = await loadDatabaseFreshRecoveryAccess(query, session.userId, session)
  if (!fresh.userId) unavailable()
  if (session.authenticatedTenantId) {
    const membership = await query(
      'SELECT user_id FROM user_orgs WHERE user_id = $1 AND org_id = $2 AND is_active = TRUE FOR SHARE',
      [session.userId, session.authenticatedTenantId],
    )
    if (!membership.rows.length) unavailable()
  }
  if (creating) assertStructureAuthority(fresh)
  if (!(await resolveBaseReadableForAccess(query, baseId, session))
    || !(await resolveBaseReadableForAccess(query, baseId, fresh))) unavailable()
  const stamp = createHash('sha256').update(JSON.stringify(
    [base.id, base.name, base.owner_id, base.workspace_id, base.created_at],
  )).digest('hex')
  return { name: base.name, stamp, fresh }
}

function draftViews(draft: Definition) {
  const views: Array<{ type: 'grid' | 'kanban'; name: string; groupField?: string }> = [
    { type: 'grid', name: '网格视图' },
  ]
  if (draft.kanbanField) views.push({ type: 'kanban', name: '状态看板', groupField: draft.kanbanField })
  return views
}

export async function previewEmptyTable(query: Query, session: ResolvedRequestAccess, draft: Definition) {
  const base = await authorizeBase(query, draft.baseId, session, true)
  // Committed rows retain only routing identifiers for replay. Expired pending definitions are
  // discarded in bounded batches as the service is used, without blocking concurrent confirmations.
  await query(`DELETE FROM business_assistant_empty_table_drafts WHERE id IN (
    SELECT id FROM business_assistant_empty_table_drafts WHERE sheet_id IS NULL AND expires_at <= clock_timestamp()
    ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED
  )`)
  const draftId = randomUUID()
  const row = (await query(
    `INSERT INTO business_assistant_empty_table_drafts (id,actor_id,tenant_id,base_id,version,definition,target_stamp,expires_at)
     VALUES ($1,$2,$3,$4,1,$5::jsonb,$6,clock_timestamp() + interval '30 minutes') RETURNING expires_at`,
    [draftId, session.userId, session.authenticatedTenantId ?? null, draft.baseId, JSON.stringify(draft), base.stamp],
  )).rows[0] as { expires_at: Date }
  return {
    ...draft, draftId, version: 1, baseName: base.name, views: draftViews(draft),
    recordCount: 0, expiresAt: row.expires_at.toISOString(),
  }
}

export interface EmptyTablePlatform {
  acquireLinkTargetMaterializationLock: (query: Query, sheetId: string) => Promise<void>
  validateSheetCreateNoRetroactiveCrossBaseLink: (query: Query, sheetId: string, baseId: string, session: ResolvedRequestAccess) => Promise<string | null>
  viewHistoryKeys: readonly string[]
}

export async function createStructure(query: Query, platform: EmptyTablePlatform, draft: Definition, session: ResolvedRequestAccess, batchId: string) {
  const actorId = session.userId
  const sheetId = `sheet_${randomUUID()}`
  await fenceWriterEntry(query, sheetId)
  await platform.acquireLinkTargetMaterializationLock(query, sheetId)
  if (await platform.validateSheetCreateNoRetroactiveCrossBaseLink(query, sheetId, draft.baseId, session)) {
    throw new EmptyTableError(409, 'CONFLICT', 'The target structure changed. Retry confirmation.')
  }
  const result = await createSheet({ query, sheetId, baseId: draft.baseId, name: draft.name, access: session })
  if (!result.created) throw new Error('Sheet creation conflict')

  const fieldIds = new Map<string, string>()
  for (const [order, item] of draft.fields.entries()) {
    const fieldId = `fld_${randomUUID()}`
    const property = sanitizeFieldProperty(item.type,
      item.type === 'select' ? { options: item.options.map(value => ({ value })) } : {})
    await query(
      'INSERT INTO meta_fields (id,sheet_id,name,type,property,"order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [fieldId, sheetId, item.name, item.type, JSON.stringify(property), order],
    )
    await recordConfigRevision(query, {
      sheetId, actorId, batchId, entityType: 'field', entityId: fieldId, action: 'create',
      ...fieldCreateDiff({ name: item.name, type: item.type, property, order }),
    })
    fieldIds.set(item.name, fieldId)
  }
  const gridId = `view_${randomUUID()}`
  for (const [index, view] of draftViews(draft).entries()) {
    const viewId = view.type === 'grid' ? gridId : `view_${randomUUID()}`
    const fieldId = view.groupField && fieldIds.get(view.groupField)
    const result = await createView({
      query, sheetId, viewId, name: view.name, type: view.type, createdAtOffsetMicros: index,
      groupInfo: fieldId ? { fieldId } : {}, config: fieldId ? { groupFieldId: fieldId } : {},
    })
    if (!result.created) throw new Error('View creation conflict')
    await recordConfigRevision(query, {
      sheetId, actorId, batchId, entityType: 'view', entityId: viewId, action: 'create',
      ...configCreateDiff({ ...result.view }, platform.viewHistoryKeys),
    })
  }
  return { sheetId, viewId: gridId, fieldIds }
}

type LockedDraft = {
  base_id: string; version: number; definition: unknown; target_stamp: string | null
  expired: boolean; sheet_id: string | null; view_id: string | null
}

async function authorizeReplay(query: Query, baseId: string, sheetId: string, viewId: string, access: ResolvedRequestAccess[]) {
  const view = await query(
    `SELECT v.id FROM meta_views v JOIN meta_sheets s ON s.id = v.sheet_id
     WHERE v.id = $1 AND s.id = $2 AND s.base_id = $3 AND s.deleted_at IS NULL FOR SHARE OF v, s`,
    [viewId, sheetId, baseId],
  )
  if (!view.rows.length || await readBusinessAssistantMode(query, sheetId) !== 'inherit') unavailable()
  const scope = await loadViewPermissionScopeMap(query, [viewId], access[0].userId)
  for (const principal of access) {
    const { capabilities, sheetLiveness } = await resolveSheetCapabilitiesForAccess(query, sheetId, principal)
    if (sheetLiveness !== 'live' || !deriveViewPermissions([{ id: viewId }], capabilities, scope)[viewId]?.canAccess) unavailable()
  }
}

export async function commitEmptyTable(
  query: Query, platform: EmptyTablePlatform, session: ResolvedRequestAccess, draftId: string, version: number,
) {
  // The row lock and the resulting sheet/field/view/history writes share ONE transaction. A waiting
  // caller observes the committed result. If any write fails, the row remains a retryable pending draft.
  const row = (await query(
    `SELECT base_id,version,definition,target_stamp,expires_at <= clock_timestamp() AS expired,sheet_id,view_id
     FROM business_assistant_empty_table_drafts
     WHERE id = $1 AND actor_id = $2 AND tenant_id IS NOT DISTINCT FROM $3 FOR UPDATE`,
    [draftId, session.userId, session.authenticatedTenantId ?? null],
  )).rows[0] as LockedDraft | undefined
  if (!row) unavailable()
  if (version !== row.version) throw new EmptyTableError(409, 'DRAFT_VERSION_CHANGED', 'Preview the current version before confirming')
  if (!row.sheet_id && row.expired) throw new EmptyTableError(410, 'DRAFT_EXPIRED', 'Preview the table again')
  const base = await authorizeBase(query, row.base_id, session, !row.sheet_id)
  if (row.sheet_id && row.view_id) {
    await authorizeReplay(query, row.base_id, row.sheet_id, row.view_id, [session, base.fresh])
    return { baseId: row.base_id, sheetId: row.sheet_id, viewId: row.view_id, recordCount: 0, replayed: true }
  }
  if (base.stamp !== row.target_stamp) throw new EmptyTableError(409, 'DRAFT_TARGET_CHANGED', 'The destination changed. Preview the table again.')
  const draft = emptyTableSchema.parse(row.definition)
  if (draft.baseId !== row.base_id) throw new Error('Invalid stored destination')
  const result = await createStructure(query, platform, draft, session, draftId)
  const claim = await query(
    `UPDATE business_assistant_empty_table_drafts SET definition = NULL, target_stamp = NULL, sheet_id = $2, view_id = $3
     WHERE id = $1 AND expires_at > clock_timestamp() RETURNING id`, [draftId, result.sheetId, result.viewId],
  )
  if (!claim.rows.length) throw new EmptyTableError(410, 'DRAFT_EXPIRED', 'Preview the table again')
  return { baseId: row.base_id, sheetId: result.sheetId, viewId: result.viewId, recordCount: 0, replayed: false }
}
