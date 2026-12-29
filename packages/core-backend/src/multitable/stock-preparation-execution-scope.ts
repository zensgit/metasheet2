import { isMultiOrgStrict } from '../org/multi-org-mode'
import { isSheetInsideFence } from '../org/object-org'
import { readStockPreparationSelectedReductionReceipts } from './stock-preparation-selected-reduction-receipts'
import { readStockPreparationSelectedAppendReceipts } from './stock-preparation-selected-append-receipts'
import { originalExecutionProof } from './stock-preparation-original-execution'
import type { QueryFn } from './record-write-service'
import { getObjectFieldId } from './provisioning'
import { deriveFieldPermissions, isFieldWriteForbidden } from './permission-derivation'
import {
  ensureRecordWriteAllowed, loadDeniedRecordIds, loadFieldPermissionScopeMap, loadRecordPermissionScopeMap,
  loadRowLevelReadDenyEnabledStrict, requiresOwnWriteRowPolicy, resolveSheetCapabilitiesForAccess,
} from './permission-service'
import { hasLiveRbacAdmin, readStrictPrincipal } from '../rbac/strict-principal'
import { listUserPermissions } from '../rbac/service'
import { deploymentHandoffConfig, type HandoffConfig } from './stock-preparation-row-handoff'
import { readExecutionChecks, type CheckBinding, type CheckOwners, type CheckRole } from './stock-preparation-execution-checks'
import { STOCK_PREP_READ_CODE, STOCK_PREP_OPERATE_CODE, stockPrepCodeEffective } from '../services/stock-preparation-members'

type Project = Pick<CheckBinding, 'tenantId' | 'projectNo' | 'sheetId'>
type Ref = Pick<CheckBinding, 'recordId' | 'recordVersion'>
type EvidenceRequest = Project & Pick<CheckBinding, 'registrationId' | 'snapshotBatchId' | 'snapshotVersion'> & {
  actorId: string
  snapshotLineId: string
  lockForReview?: boolean
  records: (Ref & { demandId: string })[]
}
type CurrentRow = {
  registration_id: string; source_batch_id: string; source_version: number; demand_id: string
  design_unit: string; quantity: number; object_id: string; created_by: string | null
  comparison_quantity: number; has_reductions: boolean; incoming: unknown; original_data: Record<string, unknown>
}
const text = (value: unknown): value is string =>
  typeof value === 'string' && !!value && value.trim() === value && !value.includes('\0')
const positive = (n: number) => Number.isSafeInteger(n) && n > 0

// Never guess a desk from its display name, its position, or a global admin role.
export function executionOwners(config: HandoffConfig, tenantId: string): CheckOwners | null {
  if (!config.configured || config.tenantId !== tenantId || config.entryFlow || config.completionCc) return null
  const steps = config.steps.slice(1)
  const keys = steps.flatMap(step => step.editableFieldKeys ?? [])
  if (steps.some(step => !step.editableFieldKeys?.length) || new Set(keys).size !== keys.length) return null
  const assigned = (field: string) => config.steps.slice(1).filter(step => step.editableFieldKeys?.includes(field))
  const p = assigned('procurementDone'), w = assigned('warehouseDone')
  if (p.length !== 1 || w.length !== 1 || p[0].key === w[0].key) return null
  const procurement = p[0].handlerUserIds, warehouse = w[0].handlerUserIds
  if (!procurement.length || !warehouse.length || !procurement.every(text) || !warehouse.every(text)
    || !procurement.some(id => warehouse.some(other => other !== id))) return null
  return { procurement, warehouse }
}

// Link the physical split to its immutable dispatch, then follow the original
// hold anchor to the pending batch. A different open hold in the same project
// cannot stand in for this one. Model, unit and quantity never come from HTTP.
export async function currentExecutionTarget(
  q: QueryFn, project: Project & { actorId: string }, ref: Ref, lock: boolean, lockedLeaseId?: string,
) {
  const { tenantId, projectNo, sheetId } = project
  const { rows } = await q(
    `SELECT t.id AS registration_id, t.object_id, b.source_batch_id, b.source_version::float8 AS source_version,
            a.demand_id, a.design_unit, a.quantity::float8 AS quantity, r.created_by, r.data,
            original.data AS original_data, h.detail->'fields'->'totalQuantity' AS incoming,
            EXISTS (SELECT 1 FROM public.integration_stock_prep_selected_reduction_receipt d
              WHERE d.registration_id=a.registration_id AND d.demand_id=a.demand_id) AS has_reductions,
            (SELECT prior.source_quantity::float8 FROM integration_stock_prep_selected_append_receipt prior
              WHERE prior.registration_id=a.registration_id AND prior.demand_id=a.demand_id
              ORDER BY prior.source_version DESC LIMIT 1) AS comparison_quantity
       FROM integration_stock_prep_refresh_state s
       JOIN integration_stock_prep_project_target t ON t.tenant_id=s.tenant_id AND t.sheet_id=s.sheet_id
         AND t.project_no=s.project_no AND t.status='active'
       JOIN integration_stock_prep_selected_append_receipt a ON a.registration_id=t.id AND a.tenant_id=t.tenant_id
         AND a.project_no=t.project_no AND a.sheet_id=t.sheet_id AND a.record_id=$4
       JOIN integration_stock_prep_selected_hold_receipt l ON l.registration_id=t.id AND l.operation_id=a.operation_id
       JOIN integration_stock_prep_refresh_hold h ON h.tenant_id=s.tenant_id AND h.project_no=s.project_no
         AND h.sheet_id=s.sheet_id AND h.write_scope_key=s.write_scope_key AND h.status='open' AND h.kind='content_change'
         AND h.detail->>'recordId'=l.prior_record_id
       JOIN meta_records original ON original.sheet_id=t.sheet_id AND original.id=l.prior_record_id
         AND h.detail->'recordVersion'=to_jsonb(original.version)
       JOIN integration_stock_prep_selected_source_member m ON m.registration_id=t.id AND m.state_id=s.id
         AND m.hold_id=h.id AND m.source_content_digest=s.last_computation_source_content_digest
       JOIN integration_stock_prep_selected_source b ON b.registration_id=m.registration_id AND b.state_id=m.state_id
         AND b.occurrence_digest=m.occurrence_digest AND b.source_content_digest=m.source_content_digest
       JOIN meta_records r ON r.sheet_id=t.sheet_id AND r.id=a.record_id AND r.version=$5
      WHERE s.tenant_id=$1 AND s.project_no=$2 AND s.sheet_id=$3 AND s.last_computation_suspended IS TRUE
        AND s.last_computation_lane='small_preview' AND b.source_version>a.source_version
        AND b.tenant_id=t.tenant_id AND b.project_no=t.project_no AND b.sheet_id=t.sheet_id
        AND r.locked IS NOT TRUE
        AND NOT EXISTS (SELECT 1 FROM multitable_record_approval_submissions x
                         WHERE x.sheet_id=r.sheet_id AND x.record_id=r.id AND x.status IN ('creating','pending','approved'))
        AND NOT EXISTS (SELECT 1 FROM stock_prep_row_handoff_items i
                         WHERE i.sheet_id=r.sheet_id AND i.record_id=r.id AND i.status<>'withdrawn' AND i.project_sealed_at IS NULL)
      LIMIT 2${lock ? ' FOR SHARE OF s,t,h,r NOWAIT' : ''}`,
    [tenantId, projectNo, sheetId, ref.recordId, ref.recordVersion],
  )
  // Physical originals have no append receipt. Require an unambiguous open
  // hold, then replay the actual initial write and both archived source batches.
  if (!rows.length) return originalExecutionTarget(q, project, ref, lock, lockedLeaseId)
  if (rows.length !== 1) return null
  const row = rows[0] as CurrentRow & { data: Record<string, unknown> }
  const field = (name: string) => getObjectFieldId(tenantId + ':integration-core', row.object_id, name)
  const value = (name: string) => row.data?.[field(name)]
  // Never use a creation amount as a live amount after a deduction. Verify
  // the host's complete history before allowing another role determination.
  let quantity = row.quantity
  let comparisonQuantity = row.comparison_quantity
  if (row.has_reductions) {
    const scope = { ...project, registrationId: row.registration_id }
    const reductions = await readStockPreparationSelectedReductionReceipts(q, scope)
    const history = await readStockPreparationSelectedAppendReceipts(q, scope, reductions)
    if (!history.ok) return null
    const member = history.receipts.find(r => r.recordId === ref.recordId && r.currentVersion === ref.recordVersion)
    if (!member || member.demandId !== row.demand_id || member.designUnit !== row.design_unit || member.quantity !== row.quantity) return null
    quantity = member.currentQuantity ?? member.quantity
    const events = [...history.receipts, ...reductions].filter(r => r.demandId === row.demand_id)
      .sort((a, b) => a.sourceVersion - b.sourceVersion)
    const last = events.at(-1)
    if (!last || last.sourceVersion >= row.source_version || !events.some(event => 'allocations' in event)) return null
    for (let i = 1; i < events.length; i++) {
      const prior = events[i - 1], next = events[i]
      if (prior.sourceVersion >= next.sourceVersion || next.designUnit !== row.design_unit
        || ('allocations' in next ? next.basis !== prior.sourceQuantity : next.sourceQuantity !== prior.sourceQuantity + next.quantity)) return null
    }
    comparisonQuantity = last.sourceQuantity
  }
  // A model-only hold leaves the original quantity unchanged.
  const originalQuantity = row.original_data?.[field('totalQuantity')]
  const delta = row.incoming as { before?: unknown; after?: unknown } | null
  const incoming = delta === null ? originalQuantity : delta?.after
  if (!positive(comparisonQuantity) || typeof originalQuantity !== 'number' || !positive(originalQuantity)
    || (delta !== null && delta?.before !== originalQuantity)
    || typeof incoming !== 'number' || !Number.isSafeInteger(incoming) || incoming < 0
    || incoming >= comparisonQuantity) return null
  const componentSpec = value('componentSpec')
  if (!text(componentSpec) || !positive(quantity) || !positive(row.source_version)
    || ![row.registration_id, row.source_batch_id, row.demand_id, row.design_unit].every(text)
    || value('projectNo') !== projectNo || value('active') !== true || value('totalQuantity') !== quantity
    || ['procurementDone', 'warehouseDone'].some(key => value(key) != null && value(key) !== false)
    || value('actualArrivalDate') != null || value('issueConfirmDate') != null) return null
  const binding: CheckBinding = {
    tenantId, projectNo, sheetId, registrationId: row.registration_id,
    snapshotBatchId: row.source_batch_id, snapshotVersion: row.source_version,
    recordId: ref.recordId, recordVersion: ref.recordVersion, demandId: row.demand_id,
    componentSpec, totalQuantity: quantity, designUnit: row.design_unit,
  }
  return { binding, field, createdBy: row.created_by, originalLine: null as string | null }
}

async function originalExecutionTarget(q: QueryFn, project: Project & { actorId: string }, ref: Ref, lock: boolean, lockedLeaseId?: string) {
  const { tenantId, sheetId, projectNo } = project
  const result = await q(
    `SELECT t.id AS registration_id,t.object_id,r.data,r.created_by
       FROM integration_stock_prep_project_target t
       JOIN meta_records r ON r.sheet_id=t.sheet_id AND r.id=$4 AND r.version=$5
       JOIN integration_stock_prep_refresh_hold h ON h.tenant_id=t.tenant_id AND h.project_no=t.project_no
         AND h.sheet_id=t.sheet_id AND h.status='open' AND h.kind='content_change'
         AND h.detail->>'recordId'=r.id AND h.detail->'recordVersion'=to_jsonb(r.version)
      WHERE t.tenant_id=$1 AND t.project_no=$2 AND t.sheet_id=$3 AND t.status='active'
        AND r.locked IS NOT TRUE
        AND NOT EXISTS (SELECT 1 FROM integration_stock_prep_selected_append_receipt a
                         WHERE a.registration_id=t.id AND a.record_id=r.id)
        AND NOT EXISTS (SELECT 1 FROM multitable_record_approval_submissions x
                         WHERE x.sheet_id=r.sheet_id AND x.record_id=r.id AND x.status IN ('creating','pending','approved'))
        AND NOT EXISTS (SELECT 1 FROM stock_prep_row_handoff_items i
                         WHERE i.sheet_id=r.sheet_id AND i.record_id=r.id AND i.status<>'withdrawn' AND i.project_sealed_at IS NULL)
      LIMIT 2${lock ? ' FOR SHARE OF r NOWAIT' : ''}`,
    [tenantId, projectNo, sheetId, ref.recordId, ref.recordVersion],
  )
  if (result.rows.length !== 1) return null
  const row = result.rows[0] as Pick<CurrentRow, 'registration_id' | 'object_id' | 'created_by'> & { data: Record<string, unknown> }
  const field = (key: string) => getObjectFieldId(tenantId + ':integration-core', row.object_id, key)
  const value = (key: string) => row.data?.[field(key)]
  if (value('projectNo') !== projectNo || value('active') !== true
    || ['procurementDone', 'warehouseDone'].some(key => value(key) != null && value(key) !== false)
    || value('actualArrivalDate') != null || value('issueConfirmDate') != null) return null
  const registrationId = row.registration_id
  const proof = await originalExecutionProof(q, { ...project, registrationId }, ref, lock, lockedLeaseId)
  if (!proof || proof.tenantId !== tenantId || proof.sheetId !== sheetId || proof.projectNo !== projectNo
    || proof.registrationId !== registrationId || proof.recordId !== ref.recordId || proof.recordVersion !== ref.recordVersion
    || proof.componentSpec !== value('componentSpec') || proof.totalQuantity !== value('totalQuantity')
    || !positive(proof.snapshotVersion) || !positive(proof.totalQuantity) || !positive(proof.comparisonQuantity)
    || !positive(proof.incomingQuantity) || proof.incomingQuantity >= proof.comparisonQuantity
    || ![proof.snapshotBatchId, proof.snapshotLineId, proof.demandId, proof.designUnit, proof.componentSpec].every(text)) return null
  const { demandId, componentSpec, totalQuantity, designUnit, snapshotBatchId, snapshotVersion } = proof
  const binding: CheckBinding = { tenantId, projectNo, sheetId, registrationId, ...ref,
    demandId, componentSpec, totalQuantity, designUnit, snapshotBatchId, snapshotVersion }
  return { binding, field, createdBy: row.created_by, originalLine: proof.snapshotLineId }
}

type Target = NonNullable<Awaited<ReturnType<typeof currentExecutionTarget>>>

export async function currentExecutionAccess(q: QueryFn, actor: string, tenantId: string) {
  const principal = await readStrictPrincipal(q, actor)
  if (!principal || principal.id !== actor || principal.role === 'disabled') return null
  const access = {
    userId: actor, isAdminRole: await hasLiveRbacAdmin(q, actor), permissions: await listUserPermissions(actor, q),
    ...(isMultiOrgStrict() ? { actingOrgId: tenantId } : {}),
  }
  if (![STOCK_PREP_READ_CODE, STOCK_PREP_OPERATE_CODE].every(code =>
    stockPrepCodeEffective(access.permissions, access.isAdminRole, code))) return null
  const member = await q('SELECT 1 FROM user_orgs WHERE user_id=$1 AND org_id=$2 AND is_active IS TRUE', [actor, tenantId])
  if (member.rows.length !== 1) return null
  return access
}

// Recheck both current signers without borrowing the puller's sheet grants.
export async function executionActorAllowed(q: QueryFn, target: Target, actor: string, role: CheckRole, config: HandoffConfig) {
  const { binding: { sheetId, tenantId, recordId }, field, createdBy } = target
  const access = await currentExecutionAccess(q, actor, tenantId)
  if (!access || !await isSheetInsideFence(q, sheetId, access)) return false
  const { capabilities, sheetScope, sheetLiveness } = await resolveSheetCapabilitiesForAccess(q, sheetId, access)
  if (sheetLiveness !== 'live' || !capabilities.canRead || !capabilities.canEditRecord) return false
  if (!access.isAdminRole && await loadRowLevelReadDenyEnabledStrict(q, sheetId)
    && (await loadDeniedRecordIds(q, sheetId, actor, [recordId])).has(recordId)) return false
  const grants = requiresOwnWriteRowPolicy(sheetScope, access.isAdminRole)
    ? await loadRecordPermissionScopeMap(q, sheetId, [recordId], actor) : undefined
  if (!ensureRecordWriteAllowed(capabilities, sheetScope, access, createdBy, 'edit', grants, recordId)) return false
  // A signer must still be able to open the same light-fill selection and
  // edit all columns assigned to their desk, including non-checkbox fields.
  const steps = config.steps.slice(1)
  const required = [...new Set(['componentSpec', 'totalQuantity', ...steps.flatMap(s => s.editableFieldKeys ?? [])].map(field))]
  const mine = steps.filter(s => s.handlerUserIds.includes(actor)).flatMap(s => s.editableFieldKeys ?? [])
  const fields = (await q('SELECT id,type,property FROM meta_fields WHERE sheet_id=$1 AND id=ANY($2::text[])',
    [sheetId, required])).rows as { id: string; type: string; property?: Record<string, unknown> }[]
  const permissions = deriveFieldPermissions(fields, capabilities, { fieldScopeMap: await loadFieldPermissionScopeMap(q, sheetId, actor) })
  return required.every(id => permissions[id]?.visible) && mine.includes(role + 'Done')
    && mine.every(key => !isFieldWriteForbidden(permissions[field(key)]))
}

export async function currentSignersAllowed(q: QueryFn, target: Target, actors: Record<CheckRole, string>, config: HandoffConfig) {
  return actors.procurement !== actors.warehouse
    && await executionActorAllowed(q, target, actors.procurement, 'procurement', config)
    && await executionActorAllowed(q, target, actors.warehouse, 'warehouse', config)
}

export function projectExecutionReader(q: QueryFn, scope: Project & { actorId: string; registrationId: string }, lockedLeaseId?: string) {
  let config: HandoffConfig
  try { config = deploymentHandoffConfig() } catch { return undefined }
  const owners = executionOwners(config, scope.tenantId)
  if (!owners) return undefined
  return async (request: EvidenceRequest) => {
    if (request.tenantId !== scope.tenantId || request.projectNo !== scope.projectNo || request.sheetId !== scope.sheetId
      || request.registrationId !== scope.registrationId || request.actorId !== scope.actorId
      || !text(request.snapshotLineId) || !Array.isArray(request.records)) return []
    if (request.lockForReview) {
      // Hold all comparison versions until inspection and its audit finish.
      // The decision transaction already owns the refresh state lock.
      const locked = await q(
        `SELECT id,version FROM meta_records WHERE sheet_id=$1 AND id=ANY($2::text[])
          ORDER BY id FOR SHARE NOWAIT`, [scope.sheetId, request.records.map(r => r.recordId)])
      const live = new Map((locked.rows as { id: string; version: number }[]).map(r => [r.id, Number(r.version)]))
      if (live.size !== request.records.length || request.records.some(r => live.get(r.recordId) !== r.recordVersion)) return []
    }
    // Most comparisons have no checks. Avoid a project/hold join per
    // physical row until both desks have at least one event on that version.
    const checked = await q(
      `SELECT record_id,record_version::float8 AS version FROM public.stock_prep_execution_checks
        WHERE tenant_id=$1 AND project_no=$2 AND sheet_id=$3 AND registration_id=$4
          AND snapshot_batch_id=$5 AND snapshot_version=$6 AND record_id=ANY($7::text[])
        GROUP BY record_id,record_version HAVING count(DISTINCT role)=2`,
      [scope.tenantId, scope.projectNo, scope.sheetId, scope.registrationId, request.snapshotBatchId,
        request.snapshotVersion, request.records.map(r => r.recordId)],
    )
    const versions = new Set((checked.rows as { record_id: string; version: number }[])
      .map(row => JSON.stringify([row.record_id, row.version])))
    const facts = []
    for (const ref of request.records) {
      if (!versions.has(JSON.stringify([ref.recordId, ref.recordVersion]))) continue
      const target = await currentExecutionTarget(q, scope, ref, false, lockedLeaseId)
      const b = target?.binding
      if (!target || !b || (target.originalLine && target.originalLine !== request.snapshotLineId) || b.demandId !== ref.demandId || b.registrationId !== scope.registrationId
        || b.snapshotBatchId !== request.snapshotBatchId || b.snapshotVersion !== request.snapshotVersion) continue
      const state = await readExecutionChecks(q, b, owners, scope.actorId)
      if (!state.matchedActors || !state.determinationId || state.unexecutedQuantity === null) continue
      if (!await currentSignersAllowed(q, target, state.matchedActors, config)) continue
      facts.push({ ...b, snapshotLineId: request.snapshotLineId, determinationId: state.determinationId,
        determinationVersion: state.revision, state: state.unexecutedQuantity === 0 ? 'completed' : 'open',
        unexecutedQuantity: state.unexecutedQuantity })
    }
    return facts
  }
}
