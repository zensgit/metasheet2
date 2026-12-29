import { createTenantPrincipalDirectoryBoundaryV1 } from '../services/tenant-principal-directory-boundary'
import { fenceOrgOf } from '../org/object-org'
import { STOCK_PREP_OPERATE_CODE, STOCK_PREP_READ_CODE, stockPrepCodeEffective } from '../services/stock-preparation-members'
import type { ResolvedRequestAccess } from './access'
import { BatchPushError, type BatchField, type BatchQuery, type BatchSource } from './batch-push'
import type { BatchTemplateLink } from './batch-workflow'
import { loadDeniedRecordIds, loadRowLevelReadDenyEnabledStrict } from './permission-service'
import { getObjectFieldId } from './provisioning'
import { deriveManualRowsFieldIds, isManualRowsProjectSheetHost, readManualRowsHostRegistry, readManualRowsProjectTarget } from './stock-preparation-manual-rows-gate'
import { pullBatchBandStampOf } from './stock-preparation-pull-batch-band'

type Source = { access: ResolvedRequestAccess; fields: BatchField[]; rows: BatchSource[] }
type PullBatch = { fieldId: string; value: string; recordIds: string[] }
const invalid = () => new BatchPushError(409, 'BATCH_SELECTION_CHANGED', '本批有效物料已变化，请重新选择记录并核对范围')
const denied = () => new BatchPushError(403, 'FORBIDDEN', '没有发起此备料流程的权限')

// The system-owned band stores an ordinal, optionally with a date or inferred marker.
// Never turn the "manual row" or "unknown" fallback into a bulk selection.
export function isBusinessPullBatch(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = /^第([1-9]\d*)批(?:（(?:推定|(?:推定，)?(\d{4}-\d{2}-\d{2}))）)?$/.exec(value)
    ?? /^Batch ([1-9]\d*)(?: \((?:inferred|(?:inferred, )?(\d{4}-\d{2}-\d{2}))\))?$/.exec(value)
  if (!match || !Number.isSafeInteger(Number(match[1]))) return false
  if (!match[2]) return true
  const [year, month, day] = match[2].split('-').map(Number)
  return year > 0 && month > 0 && month <= 12 && day > 0 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate()
}

export function checkSelectedBatch(choice: BatchTemplateLink['pullBatch'], batches: PullBatch[], ids: string[]) {
  if (!choice) return
  const batch = batches.find(item => item.fieldId === choice.fieldId && item.value === choice.value)
  const selected = new Set(ids)
  if (!batch || selected.size !== ids.length || batch.recordIds.length !== selected.size || batch.recordIds.some(id => !selected.has(id))) throw invalid()
}

export async function linkedProject(
  query: BatchQuery, sheetId: string, access: ResolvedRequestAccess, mode: 'manage' | 'launch',
) {
  const host = await readManualRowsHostRegistry(query, sheetId)
  if (host.kind === 'unreadable') throw denied()
  if (!isManualRowsProjectSheetHost(host)) return null
  const target = await readManualRowsProjectTarget(query, sheetId)
  const fence = fenceOrgOf(access)
  const org = fence === undefined ? access.authenticatedTenantId : fence
  if (target.kind !== 'present' || target.row.status !== 'active' || target.row.objectId !== host.row.objectId
    || !stockPrepCodeEffective(access.permissions, access.isAdminRole, mode === 'launch' ? STOCK_PREP_OPERATE_CODE : STOCK_PREP_READ_CODE)
    || !target.row.tenantId || org === null || (org && org !== target.row.tenantId)) throw denied()
  const membership = await createTenantPrincipalDirectoryBoundaryV1({ query }).verifyTenantMembership({
    userId: access.userId, tenantId: String(target.row.tenantId),
  })
  if (!membership.member) throw denied()
  return { project: String(host.row.projectId), object: String(host.row.objectId) }
}

/** No choice means the picker. A supplied choice rechecks the exact immutable selection.
 * Only a registered stock sheet has a pull-batch band. Ordinary sheets keep normal selection semantics. */
export async function workflowSelection(
  query: BatchQuery, sheetId: string, source: Source, choice?: BatchTemplateLink,
): Promise<PullBatch[]> {
  const access = source.access
  const registered = await linkedProject(query, sheetId, access, 'launch')
  if (!registered) {
    if (choice?.pullBatch) throw invalid()
    return []
  }
  const { project, object } = registered
  const { active } = deriveManualRowsFieldIds(project, object)
  const ids = source.rows.map(row => row.id)
  if (choice && !choice.pullBatch) {
    const inactive = await query(`SELECT 1 FROM meta_records WHERE sheet_id=$1 AND id=ANY($2::text[])
      AND data->$3::text IS DISTINCT FROM 'true'::jsonb LIMIT 1`, [sheetId, ids, active])
    if (inactive.rows.length) throw invalid()
    return []
  }
  const fieldId = getObjectFieldId(project, object, 'pullBatch')
  const band = pullBatchBandStampOf((await query(
    'SELECT id,type,property FROM meta_fields WHERE sheet_id=$1 ORDER BY id', [sheetId],
  )).rows as BatchField[])
  if (!band?.fieldIds.includes(fieldId) || !source.fields.some(field => field.id === fieldId)) {
    if (choice) throw invalid()
    return []
  }
  const rows = (await query(`SELECT id,data->>$2::text AS value FROM meta_records
    WHERE sheet_id=$1 AND data->$3::text='true'::jsonb
    AND data->>$2::text IS NOT NULL AND ($4::text IS NULL OR data->>$2::text=$4) ORDER BY id`,
  [sheetId, fieldId, active, choice?.pullBatch?.value ?? null])).rows as Array<{ id: string; value: string }>
  const hidden = !access.isAdminRole && await loadRowLevelReadDenyEnabledStrict(query, sheetId)
    ? await loadDeniedRecordIds(query, sheetId, access.userId, rows.map(row => row.id)) : new Set<string>()
  const batches = new Map<string, PullBatch>()
  for (const { id, value } of rows) {
    if (hidden.has(id) || !isBusinessPullBatch(value)) continue
    if (!batches.has(value)) batches.set(value, { fieldId, value, recordIds: [] })
    batches.get(value)!.recordIds.push(id)
  }
  const available = [...batches.values()]
  checkSelectedBatch(choice?.pullBatch, available, ids)
  return available
}
