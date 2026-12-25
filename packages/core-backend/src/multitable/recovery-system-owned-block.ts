/**
 * Why a recovery PREVIEW (archive or exact anchor) is blocked when the business system, not the actor's permissions, owns the data.
 *
 * Display only. Execution keeps its own refusals: the plan authorization answers a uniform `forbidden`, and the
 * database trigger protects handed-off rows (SPH01). This module never makes a refused plan executable.
 */
import type { EvaluatePlanAuthorization, ExactAnchorPlanAuthContext } from './exact-anchor-recovery-execute'
import type { QueryFn } from './permission-service'
import {
  fieldsCarryExactStockPreparationStanza,
  loadPlmGuardFields,
  loadPlmRowSheetProfile,
  plmRowDeleteRefusalReason,
  resolvePullMaintainedFieldIds,
} from './plm-row-delete-guard'

export type RecoverySystemOwnedBlock = 'system_managed_fields' | 'system_managed_rows' | 'handoff_protected'

/**
 * Called after the plan was refused. Names the reason only when the SAME authorization accepts the plan without its
 * system-owned part, so every other refusal stays the uniform `forbidden`.
 */
export async function explainSystemOwnedRefusal(
  query: QueryFn,
  context: ExactAnchorPlanAuthContext,
  liveById: ReadonlyMap<string, { data: Record<string, unknown> }>,
  evaluatePlanAuthorization: EvaluatePlanAuthorization,
): Promise<RecoverySystemOwnedBlock | null> {
  const fields = await loadPlmGuardFields(query, context.sheetId)
  const locked = resolvePullMaintainedFieldIds(fields)
  const touchesLockedField = context.revertWrites.some((write) => write.changedFieldIds.some((id) => locked.has(id)))

  let deleteRecordIds = context.deleteRecordIds
  if (deleteRecordIds.length > 0) {
    const profile = await loadPlmRowSheetProfile(query, context.sheetId, fields)
    deleteRecordIds = deleteRecordIds.filter((id) => !plmRowDeleteRefusalReason(profile, liveById.get(id)?.data))
  }
  const deletesManagedRow = deleteRecordIds.length !== context.deleteRecordIds.length
  if (!touchesLockedField && !deletesManagedRow) return null

  const withoutSystemOwned: ExactAnchorPlanAuthContext = {
    ...context,
    deleteRecordIds,
    revertWrites: context.revertWrites.map((write) => ({
      ...write,
      changedFieldIds: write.changedFieldIds.filter((id) => !locked.has(id)),
      linkUpdates: write.linkUpdates.filter((update) => !locked.has(update.fieldId)),
    })),
  }
  if (!(await evaluatePlanAuthorization(query, withoutSystemOwned))) return null
  return deletesManagedRow ? 'system_managed_rows' : 'system_managed_fields'
}

/**
 * An authorized plan that writes a handed-off row, or deletes one with an approval. The trigger would refuse it at
 * execution, for an async job possibly after earlier chunks committed, so the preview says so first. The predicates
 * match `guard_stock_prep_handoff_record`: an authorized revert never touches only system-locked or derived columns.
 */
export async function findHandoffProtectedBlock(
  query: QueryFn,
  context: ExactAnchorPlanAuthContext,
): Promise<RecoverySystemOwnedBlock | null> {
  const recordIds = [...new Set([...context.revertWrites.map((write) => write.recordId), ...context.deleteRecordIds])]
  if (recordIds.length === 0) return null
  if (!fieldsCarryExactStockPreparationStanza(await loadPlmGuardFields(query, context.sheetId))) return null
  const { rows } = await query(
    `SELECT 1 FROM stock_prep_row_handoff_items
      WHERE sheet_id = $1 AND record_id = ANY($2::text[]) AND status <> 'withdrawn' AND project_sealed_at IS NULL
     UNION ALL
     SELECT 1 FROM multitable_record_approval_submissions
      WHERE sheet_id = $1 AND record_id = ANY($3::text[]) AND status IN ('creating','pending','approved')
        AND EXISTS (SELECT 1 FROM plugin_multitable_object_registry WHERE sheet_id = $1
          AND plugin_name = 'plugin-integration-core' AND object_id ~ '^plm_stock_preparation_sandbox_p_[0-9a-f]{24}$')
     LIMIT 1`,
    [context.sheetId, recordIds, context.deleteRecordIds],
  )
  return rows.length > 0 ? 'handoff_protected' : null
}
