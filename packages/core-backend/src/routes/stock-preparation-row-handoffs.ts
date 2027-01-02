import { isDeepStrictEqual } from 'node:util'
import { Router, type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { isSheetInsideFence } from '../org/object-org'
import { poolManager } from '../integration/db/connection-pool'
import type { QueryFn, RecordWriteService } from '../multitable/record-write-service'
import { classifySelectCellValue } from '../multitable/field-codecs'
import { canEditWhileLocked, lockableFromRow, type LockGuardRow } from '../multitable/record-lock'
import { readRecordVersionRange } from '../multitable/record-version-range'
import { assertSheetLiveForUpdate, SheetNotLiveError } from '../multitable/sheet-liveness'
import { isSheetOutsideFence } from '../multitable/sheet-refusals'
import {
  ensureRecordWriteAllowed,
  loadDeniedRecordIds,
  loadRecordPermissionScopeMap,
  loadRowLevelReadDenyEnabled,
  loadRowLevelReadDenyEnabledStrict,
  requiresOwnWriteRowPolicy,
  resolveSheetReadableCapabilities,
  resolveSheetCapabilitiesForAccess,
} from '../multitable/permission-service'
import { loadDatabaseFreshRecoveryAccess } from '../multitable/recovery-authorization-stability'
import { canReadApprovalInstance } from '../services/approval-instance-readability'
import { acquireRecordLinkRowAuthLockOnQuery } from '../services/approval-record-link-row-auth-lock'
import {
  canWithdrawUnreleasedHandoff,
  enqueueHandoffFlow,
  readHandoffFlows,
  reconcileHandoffFlows,
  type HandoffFlowContext,
} from '../multitable/stock-preparation-handoff-flow'
import { deriveRecordPermissions, isFieldWriteForbidden, type RecordPermissionScope } from '../multitable/permission-derivation'
import { hasPermission, requestAccessUserId, resolveRequestAccess, type ResolvedRequestAccess } from '../multitable/access'
import { DEFAULT_OBJECT_VIEW_LOGICAL_ID, getObjectFieldId, getObjectViewId } from '../multitable/provisioning'
import {
  deriveManualRowsFieldIds,
  isManualRowsProjectSheetHost,
  readManualRowsHostRegistry,
  readManualRowsProjectTarget,
  stockPrepProjectSheetsEnabledForManualRows,
} from '../multitable/stock-preparation-manual-rows-gate'
import { readStockPreparationDateProjection } from '../multitable/stock-preparation-date-projection'
import { resolveMultitableBusinessTimezone } from '../multitable/business-timezone'
import { formatDateOnlyValue } from '../multitable/date-time-wall-clock'
import { changeExecutionCheck, readExecutionChecks } from '../multitable/stock-preparation-execution-checks'
import { currentExecutionAccess, currentExecutionTarget, currentSignersAllowed, executionActorAllowed, executionOwners } from '../multitable/stock-preparation-execution-scope'
import { readStockPreparationSelectedReductionReceipts } from '../multitable/stock-preparation-selected-reduction-receipts'
import { readStockPreparationSelectedAppendReceipts } from '../multitable/stock-preparation-selected-append-receipts'
import { projectLightFillProgress, type FillRole } from '../multitable/stock-preparation-light-fill'
import { fillHistoryRequest } from '../services/stock-preparation-fill-history'
import { readStockPreparationFillHistory } from '../services/stock-preparation-fill-history-reader'
import { runFillHistoryPreview } from '../services/stock-preparation-fill-history-preview'
import { isManualSupplementRow } from '../multitable/stock-preparation-manual-rows'
import { createTenantPrincipalDirectoryBoundaryV1 } from '../services/tenant-principal-directory-boundary'
import {
  STOCK_PREP_ADMIN_CODE,
  STOCK_PREP_OPERATE_CODE,
  STOCK_PREP_READ_CODE,
  stockPrepCodeEffective,
} from '../services/stock-preparation-members'
import {
  HandoffRefusal,
  HandoffReplay,
  changeItem,
  checkOperation,
  completeBatch,
  conflict,
  correctionSteps,
  createBatch,
  deliverHandoffNotices,
  denied,
  deploymentHandoffConfig,
  loadBatch,
  loadItems,
  missing,
  operation,
  readyToComplete,
  rights,
  releaseHandoffEntry,
  type HandoffBatch,
  type HandoffStep,
  type RowInput,
} from '../multitable/stock-preparation-row-handoff'
import type { buildRecordPatchContext } from './univer-meta'

type Dependencies = {
  context: typeof buildRecordPatchContext
  /** AOI-17: under enforcement, removes from `ids` the fields of the sheet whose values come from a mirror the session's
   *  organization may not read (switch off: `ids` unchanged, no statement). */
  withhold(req: Request, query: QueryFn, sheetId: string, ids: Set<string>, fields: Context['fields'] | undefined): Promise<void>
  writer(req: Request): RecordWriteService
  writeError(res: Response, err: unknown): Response | null
  config?: typeof deploymentHandoffConfig
  notify?: typeof deliverHandoffNotices
}
const create = z
  .object({
    operationId: z.string().uuid(),
    recordIds: z.array(z.string().trim().min(1).max(255)).min(1).max(200),
  })
  .strict()
  .refine((v) => new Set(v.recordIds).size === v.recordIds.length)
const complete = z
  .object({ operationId: z.string().uuid(), expectedVersion: z.number().int().positive() })
  .strict()
const retryFlow = complete.extend({
  phase: z.enum(['entry', 'completion_cc']),
  expectedFlowId: z.string().uuid(),
}).strict()
const rowChange = complete
  .extend({
    action: z.enum(['save', 'skip', 'withdraw', 'void', 'correct']),
    result: z.string().trim().min(1).max(2000).optional(),
    targetStepKey: z.string().max(128).optional(),
    reason: z.string().trim().min(1).max(2000).optional(),
    recordVersion: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    data: z.record(z.union([z.string().max(32000), z.number().finite(), z.boolean(), z.null()])).optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    const patch = Object.keys(b.data ?? {}).length
    const valid =
      (!b.targetStepKey || b.action === 'correct') &&
      (b.action === 'withdraw' || b.action === 'void' || b.recordVersion !== undefined) &&
      (!b.data || (patch > 0 && patch <= 100)) &&
      (b.action === 'save' || b.action === 'correct' ? !!b.result || patch > 0 : !b.result && !b.data) &&
      ((b.action !== 'void' && b.action !== 'correct') || !!b.reason)
    if (!valid) ctx.addIssue({ code: 'custom', message: '请核对办理结果、原因及字段版本' })
  })
type RecordRow = { id: string; data: Record<string, unknown>; created_by: string | null; version: number }
type Context = NonNullable<Awaited<ReturnType<typeof buildRecordPatchContext>>>
type Field = Context['fields'][number]
const allowedTypes = new Set(['string', 'longText', 'number', 'boolean', 'date'])
const initialList = { available: false, canCreate: false, batches: [] }
const fillSelection = z.object({
  recordIds: z.array(z.string().trim().min(1).max(255).refine((id) => !id.includes('\0'))).min(1).max(200),
}).strict()

async function scope(req: Request, q: QueryFn, purpose: 'handoff' | 'dates' | 'exportDates' | 'fill' = 'handoff', mode: 'read' | 'write' = 'read', sheet = req.params.sheetId) {
  const registration = purpose === 'exportDates' ? await projectRegistration(sheet, q, mode, true) : undefined
  if (registration === null) return null
  const auth = await resolveSheetReadableCapabilities(req, q, sheet)
  if (!auth.access.userId) throw new HandoffRefusal(401, 'UNAUTHORIZED', '请先登录')
  if (!auth.capabilities.canRead && !isSheetOutsideFence(auth.sheetLiveness)) throw new HandoffRefusal(403, 'FORBIDDEN', '没有办理此交接的权限')
  if (auth.sheetLiveness !== 'live') throw new SheetNotLiveError(sheet, auth.sheetLiveness)
  const project = await governedScope(sheet, q, auth, auth.access.userId, mode, registration)
  if (purpose === 'handoff' && project && !project.canReadHandoffs) denied()
  return project
}

async function projectRegistration(sheet: string, q: QueryFn, mode: 'read' | 'write', forExport = false) {
  if (!stockPrepProjectSheetsEnabledForManualRows()) return null
  const host = await readManualRowsHostRegistry(q, sheet)
  if (forExport && host.kind === 'unreadable') throw new Error('无法读取备料表登记信息')
  if (!isManualRowsProjectSheetHost(host)) return null
  const target = await readManualRowsProjectTarget(q, sheet, mode)
  if (forExport && target.kind === 'unreadable') throw new Error('无法读取项目登记信息')
  if (mode === 'write' && target.kind === 'unreadable' && target.sqlState === '55P03') {
    conflict('项目状态正在变更，请刷新后再操作')
  }
  if (
    target.kind !== 'present' ||
    target.row.objectId !== host.row.objectId ||
    target.row.status !== 'active'
  )
    return null
  return { host, target }
}

async function governedScope(
  sheet: string, q: QueryFn, auth: Awaited<ReturnType<typeof resolveSheetReadableCapabilities>>,
  actor: string, mode: 'read' | 'write' = 'read',
  registration?: NonNullable<Awaited<ReturnType<typeof projectRegistration>>>,
) {
  const project = registration ?? await projectRegistration(sheet, q, mode)
  if (!project) return null
  const { host, target } = project
  const tenant = String(target.row.tenantId)
  if (auth.access.authenticatedTenantId && auth.access.authenticatedTenantId !== tenant) denied()
  if (
    !(
      await createTenantPrincipalDirectoryBoundaryV1({ query: q }).verifyTenantMembership({
        userId: actor,
        tenantId: tenant,
      })
    ).member
  )
    denied()
  const permits = (code: string) =>
    stockPrepCodeEffective(auth.access.permissions, auth.access.isAdminRole, code)
  const projectId = String(host.row.projectId)
  const objectId = String(host.row.objectId)
  return {
    sheet,
    auth,
    actor,
    tenant,
    project: String(target.row.projectNo),
    projectId,
    objectId,
    view: getObjectViewId(projectId, objectId, DEFAULT_OBJECT_VIEW_LOGICAL_ID),
    ids: deriveManualRowsFieldIds(projectId, objectId),
    canReadHandoffs: permits(STOCK_PREP_READ_CODE),
    operate: permits(STOCK_PREP_OPERATE_CODE),
    admin: permits(STOCK_PREP_ADMIN_CODE),
  }
}
type Scope = NonNullable<Awaited<ReturnType<typeof scope>>>

export type StockPreparationReadDependencies = Pick<Dependencies, 'context' | 'withhold'>
type ExportScope = { sheetId: string; tenantId: string; projectNo: string }

// Only the grid request is paginated. The workbook checks the whole project snapshot.
async function readDemandDates(
  req: Request, deps: StockPreparationReadDependencies, recordIds: readonly string[],
  target?: ExportScope & { versions: readonly [string, number][] },
) {
  return poolManager.get().transaction(async ({ query }) => {
    await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    const s = await scope(req, query, target ? 'exportDates' : 'dates', 'read', target?.sheetId)
    if (!s || (target && (s.tenant !== target.tenantId || s.project !== target.projectNo))) {
      return { available: false, manualDateFieldId: null, dates: [], ...(!s && target ? { applicable: false } : {}) }
    }
    const ctx = await deps.context(req, query, s.sheet, s.auth.access, s.auth.capabilities)
    const readable = new Set(ctx?.readableEchoFieldIds ?? [])
    await deps.withhold(req, query, s.sheet, readable, ctx?.fields)
    return readStockPreparationDateProjection(query, s, readable, recordIds, target?.versions)
  })
}

export function createStockPreparationExportDates(deps: StockPreparationReadDependencies) {
  return (req: Request, target: ExportScope) => {
    const zone = resolveMultitableBusinessTimezone()
    return {
      formatDateOnly: (value: unknown) => formatDateOnlyValue(value, zone),
      readDemandDates: (ids: readonly string[], versions: readonly [string, number][]) =>
        readDemandDates(req, deps, ids, { ...target, versions: versions ?? [] }),
    }
  }
}
function participant(s: Scope, b: HandoffBatch) {
  return s.admin || b.creator === s.actor || b.steps.some((step) => step.handlerUserIds.includes(s.actor))
}
function summary(b: HandoffBatch) {
  return { id: b.id, projectNo: b.project_no, stepKey: b.steps[b.step_index].key, status: b.status }
}
function supportedFieldType(type: string, options?: string[]) {
  return allowedTypes.has(type) || (type === 'select' && !!options?.length)
}
function fieldList(ctx: Context | null, s: Scope, step: HandoffStep): Field[] {
  if (!ctx) return []
  const ids = new Set(
    (step.editableFieldKeys ?? []).map((key) => getObjectFieldId(s.projectId, s.objectId, key)),
  )
  return ctx.readableEchoFields.filter((f) => {
    const guard = ctx.fieldById.get(f.id)
    return ids.has(f.id) && ctx.readableEchoFieldIds.has(f.id) &&
      guard?.type === f.type && !guard.hidden && !guard.readOnly &&
      supportedFieldType(f.type, guard.options) &&
      !isFieldWriteForbidden(ctx.fieldPermissions[f.id])
  })
}
function checkSelectValue(ctx: Context, id: string, value: unknown) {
  const guard = ctx.fieldById.get(id)
  if (guard?.type !== 'select') return
  if (!ctx.readableEchoFieldIds.has(id) || guard.hidden || guard.readOnly ||
      isFieldWriteForbidden(ctx.fieldPermissions[id]) || !guard.options?.length) denied()
  if (classifySelectCellValue(value, guard.options) !== 'ok')
    throw new HandoffRefusal(422, 'VALIDATION_ERROR', '请选择有效选项或清空该字段')
}
function validValue(type: string, value: unknown) {
  if (value === null) return true
  if (type === 'boolean' || type === 'number') return typeof value === type
  if (type === 'date') {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
    const date = new Date(value + 'T00:00:00Z')
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
  }
  return typeof value === 'string'
}

// Resolve every non-initiator column or show no progress. A hidden or ambiguous assignment
// must never silently reduce the set of fields needed to appear filled.
function fillRoles(ctx: Context, s: Scope, steps: HandoffStep[]): FillRole[] | null {
  const readable = new Map(ctx.readableEchoFields.map((field) => [field.id, field]))
  if (readable.size !== ctx.readableEchoFields.length || new Set(steps.map((step) => step.key)).size !== steps.length)
    return null
  const assigned = new Set<string>()
  const roles: FillRole[] = []
  for (const step of steps.slice(1)) {
    if (!step.editableFieldKeys?.length) return null
    const mine = step.handlerUserIds.includes(s.actor)
    const fields: FillRole['fields'] = []
    for (const key of step.editableFieldKeys) {
      const id = getObjectFieldId(s.projectId, s.objectId, key)
      const field = readable.get(id)
      const guard = ctx.fieldById.get(id)
      const permission = ctx.fieldPermissions[id]
      if (
        assigned.has(id) || !field || !ctx.readableEchoFieldIds.has(id) || !permission?.visible ||
        !guard || guard.type !== field.type || guard.hidden || guard.readOnly ||
        (mine && isFieldWriteForbidden(permission)) ||
        (field.type === 'longText' && field.property?.rich === true) ||
        !supportedFieldType(field.type, guard.options)
      ) return null
      assigned.add(id)
      fields.push({
        id,
        type: field.type,
        options: guard.options && new Set(guard.options),
        leadTimeDays: key === 'leadTimeDays',
      })
    }
    roles.push({ stepKey: step.key, mine, fields })
  }
  return roles
}

async function readFillProgress(req: Request, q: QueryFn, deps: Dependencies, s: Scope, ids: string[],
  prepared?: { ctx: Context; config: ReturnType<typeof deploymentHandoffConfig> }) {
  const unavailable = { available: false }
  if (!s.canReadHandoffs || !s.operate) return unavailable
  const config = prepared?.config ?? (deps.config ?? deploymentHandoffConfig)()
  if (
    !config.configured || config.tenantId !== s.tenant || config.entryFlow || config.completionCc ||
    config.steps.length < 2 || !config.steps.some((step) => step.handlerUserIds.includes(s.actor))
  ) return unavailable
  const { access, capabilities, sheetScope } = s.auth
  const ctx = prepared?.ctx ?? await deps.context(req, q, s.sheet, access, capabilities)
  const roles = ctx && fillRoles(ctx, s, config.steps)
  if (!roles) return unavailable
  // An initiator without a filling role may follow the visible selection. A filler must also
  // be allowed to edit their own columns and rows. Neither branch grants permission to write.
  const filling = roles.some((role) => role.mine)
  if (filling && !capabilities.canEditRecord) return unavailable
  const deniedIds = !access.isAdminRole && await loadRowLevelReadDenyEnabledStrict(q, s.sheet)
    ? await loadDeniedRecordIds(q, s.sheet, s.actor, ids) : new Set<string>()
  const readable = ids.filter((id) => !deniedIds.has(id))
  if (!readable.length) return unavailable
  const grants = filling && requiresOwnWriteRowPolicy(sheetScope, access.isAdminRole)
    ? await loadRecordPermissionScopeMap(q, s.sheet, readable, s.actor) : undefined
  const fieldIds = roles.flatMap((role) => role.fields.map((field) => field.id))

  // Match the handoff trigger's live-record predicate, including completed batches and
  // voided items. A withdrawn item releases the row, a sealed project releases its IDs.
  const records = (await q(
    `SELECT r.id,r.version,r.created_by,r.locked,r.locked_by,
            (SELECT jsonb_object_agg(f.id, r.data -> f.id) FROM unnest($6::text[]) AS f(id)) AS data
       FROM meta_records r
      WHERE r.sheet_id=$1 AND r.id=ANY($2::text[])
        AND r.data -> $3::text = to_jsonb($4::text) AND r.data -> $5::text = 'true'::jsonb
        AND NOT EXISTS (
          SELECT 1 FROM multitable_record_approval_submissions a
           WHERE a.sheet_id=r.sheet_id AND a.record_id=r.id AND a.status IN ('creating','pending','approved'))
        AND NOT EXISTS (
          SELECT 1 FROM stock_prep_row_handoff_items i
           WHERE i.sheet_id=r.sheet_id AND i.record_id=r.id AND i.status <> 'withdrawn' AND i.project_sealed_at IS NULL)
      ORDER BY array_position($2::text[],r.id)`,
    [s.sheet, readable, s.ids.projectNo, s.project, s.ids.active, fieldIds],
  )).rows as (RecordRow & LockGuardRow)[]
  const eligible = filling
    ? records.filter((row) =>
      ensureRecordWriteAllowed(capabilities, sheetScope, access, row.created_by, 'edit', grants, row.id) &&
      (row.locked !== true || canEditWhileLocked(s.actor, lockableFromRow(row))),
    )
    : records
  if (eligible.some((row) => !Number.isSafeInteger(row.version) || row.version < 0)) return unavailable
  const progress = projectLightFillProgress(s.sheet, roles, eligible, resolveMultitableBusinessTimezone())
  // Do not advertise a check for an arbitrary selection or unconfigured sheet.
  if (!prepared && ctx && eligible.length === 1 && ids.length === 1 && progress.available
    && executionOwners(config, s.tenant) && executionFieldsVisible(ctx, s)) {
    const [row] = eligible
    const target = await currentExecutionTarget(q, { tenantId: s.tenant, projectNo: s.project, sheetId: s.sheet, actorId: s.actor },
      { recordId: row.id, recordVersion: row.version }, false)
    if (target && await currentExecutionAccess(q, s.actor, s.tenant)) return { ...progress, executionCheckAvailable: true }
  }
  return progress
}

// The grid's read-deny and row-edit derivations apply to the entire immutable selection. Lock
// records in stable order, including rows whose data will subsequently be refused to the caller.
async function inspectRecords(q: QueryFn, s: Scope, ids: string[], lock: boolean) {
  const grants = await loadRecordPermissionScopeMap(q, s.sheet, ids, s.actor)
  const respectDeny = !s.auth.access.isAdminRole && (await loadRowLevelReadDenyEnabled(q, s.sheet))
  const stored = (
    await q(
      `SELECT r.id,r.version,r.data,r.created_by,EXISTS (
      SELECT 1 FROM multitable_record_approval_submissions a WHERE a.sheet_id=r.sheet_id AND a.record_id=r.id
        AND a.status IN ('creating','pending','approved')) AS approval
    FROM meta_records r WHERE r.sheet_id=$1 AND r.id=ANY($2::text[]) ORDER BY r.id${lock ? ' FOR UPDATE OF r' : ''}`,
      [s.sheet, ids],
    )
  ).rows as (RecordRow & { approval: boolean })[]
  const records = new Map(stored.map((row) => [row.id, row]))
  return new Map(
    ids.map((id) => {
      const readable =
        !respectDeny || deriveRecordPermissions(id, s.auth.capabilities, grants, respectDeny).canRead
      const row = readable ? (records.get(id) ?? null) : null
      const writable =
        !!row &&
        ensureRecordWriteAllowed(
          s.auth.capabilities,
          s.auth.sheetScope,
          s.auth.access,
          row.created_by,
          'edit',
          grants,
          id,
        )
      return [
        id,
        {
          row,
          readable,
          writable,
          grant: grants.get(id),
          available: !!row && row.data[s.ids.active] !== false,
          approval: row?.approval ?? false,
        },
      ]
    }),
  )
}

// Compare the material under the record lock when saving a result or completing a step.
// A plugin refresh can patch every PLM column, even those whose values did not change.
async function sameHandoffMaterial(q: QueryFn, s: Scope, row: RecordRow, expected: number) {
  const distance = row.version - expected
  if (distance <= 0 || distance > 500) return false
  const { revisions, markers } = await readRecordVersionRange(q, {
    sheetId: s.sheet, recordId: row.id, afterVersion: expected, uptoVersion: row.version,
  })
  const events = [...revisions, ...markers].sort((a, b) => a.version - b.version)
  if (events.length !== distance || events.some((event, i) => event.version !== expected + i + 1)
    || markers.some(m => m.kind !== 'lock' && m.kind !== 'unlock')
    || revisions.some(r => r.action !== 'update')) return false
  if (!revisions.length) return true

  // Keep unknown columns (including customer extensions) in the comparison. Only
  // refresh bookkeeping, ordering and modification stamps are immaterial.
  const ignored = new Set([
    'lastPlmRefreshRunId', 'lastPlmRefreshAt', 'lastPlmRefreshDecision', 'lastPlmConflictSummary',
    'firstPullBatch', 'pullBatch', 'ext_componentSortNo', 'ext_parentSortNo',
  ].map(key => getObjectFieldId(s.projectId, s.objectId, key)))
  const stamps = await q("SELECT id FROM meta_fields WHERE sheet_id=$1 AND type IN ('lastModifiedTime','lastModifiedBy')", [s.sheet])
  for (const field of stamps.rows as { id: string }[]) ignored.add(field.id)
  const prior = (await q(
    'SELECT action, snapshot FROM meta_record_revisions WHERE sheet_id=$1 AND record_id=$2 AND version=$3 LIMIT 2',
    [s.sheet, row.id, expected],
  )).rows as { action: string; snapshot: Record<string, unknown> | null }[]
  // A lock marker or a legacy row may have no snapshot at the opened version.
  // In that case every intervening update must name only bookkeeping columns.
  if (!prior.length) return revisions.every(r => r.changedFieldIds.length > 0 && r.changedFieldIds.every(id => ignored.has(id)))
  if (prior.length !== 1 || !['create', 'update'].includes(prior[0].action)) return false
  const before = prior[0].snapshot
  if (!before || typeof before !== 'object' || Array.isArray(before)) return false
  const keys = new Set([...Object.keys(before), ...Object.keys(row.data)])
  for (const id of keys) {
    if (!ignored.has(id) && !isDeepStrictEqual(before[id], row.data[id])) return false
  }
  return true
}

async function admitHandoffSelection(q: QueryFn, s: Scope, ids: string[]) {
  if (!(await q('SELECT 1 FROM meta_views WHERE sheet_id=$1 AND id=$2', [s.sheet, s.view])).rows.length)
    conflict('未找到本备料表的正式视图')
  const selected = await inspectRecords(q, s, ids, true)
  return ids.map((recordId) => {
    const record = selected.get(recordId)!
    if (!record.row || !record.writable) denied()
    if (!record.available || record.approval) conflict('物料已失效或受审批约束，请核对后交接')
    return {
      id: recordId,
      manual: isManualSupplementRow({
        objectId: s.objectId,
        recordId,
        createdBy: record.row.created_by,
        key: record.row.data[s.ids.key],
      }),
    }
  })
}

/** The recovery worker has no HTTP claims: reload the original actor's current database authority. */
export function createStockPreparationHandoffFlowDependencies() {
  const pool = poolManager.get()
  const query: QueryFn = pool.query.bind(pool)
  return {
    query,
    transaction: async (work: (q: QueryFn) => Promise<void>) => {
      await pool.transaction(({ query: tx }) => work(tx))
    },
    authorize: async (q: QueryFn, flow: HandoffFlowContext) => {
      const org = { actingOrgId: flow.tenantId }
      if (!await isSheetInsideFence(q, flow.sheetId, org)) missing()
      const access = await loadDatabaseFreshRecoveryAccess(q, flow.actorId, org)
      if (!access.userId) denied()
      const auth = await resolveSheetCapabilitiesForAccess(q, flow.sheetId, access)
      if (!auth.capabilities.canRead) throw new HandoffRefusal(403, 'FORBIDDEN', '没有读取此交接的权限')
      if (auth.sheetLiveness !== 'live') throw new SheetNotLiveError(flow.sheetId, auth.sheetLiveness)
      const s = await governedScope(flow.sheetId, q, auth, flow.actorId)
      if (!s?.canReadHandoffs || !s.operate || s.tenant !== flow.tenantId || s.project !== flow.projectNo) denied()
      const batch = await loadBatch(q, flow.sheetId, flow.tenantId, flow.batchId)
      const handler = flow.phase === 'entry' ? batch.steps[0] : batch.steps[batch.step_index]
      if (!handler.handlerUserIds.includes(flow.actorId) || (flow.phase === 'entry' && batch.creator !== flow.actorId)) denied()
      const items = await loadItems(q, batch.id)
      if (flow.phase === 'entry' && items.some((item) => item.status !== 'active')) conflict('原始物料已撤回，不能重新放行')
      await admitHandoffSelection(q, s, items.filter((item) => item.status === 'active').map((item) => item.record_id))
      if (flow.evidenceActorId) {
        const decisionAccess = await loadDatabaseFreshRecoveryAccess(q, flow.evidenceActorId, org)
        if (!decisionAccess.userId) denied()
        const decisionAuth = await resolveSheetCapabilitiesForAccess(q, flow.sheetId, decisionAccess)
        if (!decisionAuth.capabilities.canRead) throw new HandoffRefusal(403, 'FORBIDDEN', '没有读取此交接的权限')
        if (decisionAuth.sheetLiveness !== 'live') throw new SheetNotLiveError(flow.sheetId, decisionAuth.sheetLiveness)
        const viewer = await governedScope(flow.sheetId, q, decisionAuth, flow.evidenceActorId)
        if (!viewer || viewer.tenant !== flow.tenantId || viewer.project !== flow.projectNo) denied()
        const visible = await inspectRecords(q, viewer, items.map((item) => item.record_id), false)
        if ([...visible.values()].some((row) => !row.readable || !row.row)) denied()
      }
    },
    release: async (q: QueryFn, flow: HandoffFlowContext) => {
      const batch = await loadBatch(q, flow.sheetId, flow.tenantId, flow.batchId)
      await releaseHandoffEntry(q, batch, flow.id, flow.actorId)
    },
  }
}
async function detail(req: Request, q: QueryFn, deps: Dependencies, s: Scope, id: string) {
  // The stock-preparation read tier admits queue state only. The detail includes business values.
  if (!s.operate) denied()
  const batch = await loadBatch(q, s.sheet, s.tenant, id)
  if (!participant(s, batch)) denied()
  const items = await loadItems(q, id)
  const flows = await readHandoffFlows(q, id)
  const waitingForEntry = !!flows.entry && flows.entry.status !== 'released'
  const canWithdrawWhileWaiting = waitingForEntry && await canWithdrawUnreleasedHandoff(q, flows.entry)
  const step = batch.steps[batch.step_index]
  const events = (
    await q(
      `SELECT record_id,step_key,actor_id,action,result,reason,changes,created_at FROM stock_prep_row_handoff_events
    WHERE batch_id=$1 ORDER BY created_at,operation_id`,
      [id],
    )
  ).rows as {
    record_id: string | null
    step_key: string
    actor_id: string
    action: string
    result: string | null
    reason: string | null
    changes: { before: Record<string, unknown>; after: Record<string, unknown> } | null
    created_at: Date
  }[]
  const notices = (
    await q(
      `SELECT n.status,n.changed_at,n.step_key FROM stock_prep_row_handoff_notices n
    JOIN stock_prep_row_handoff_events e ON n.operation_id=e.operation_id WHERE e.operation_id=(
      SELECT recent.operation_id FROM stock_prep_row_handoff_events recent
      WHERE recent.batch_id=$1 AND EXISTS(SELECT 1 FROM stock_prep_row_handoff_notices nn WHERE nn.operation_id=recent.operation_id)
      ORDER BY recent.created_at DESC,recent.operation_id DESC LIMIT 1)`,
      [id],
    )
  ).rows as { status: string; changed_at: Date; step_key: string }[]
  const delivery = notices.map((n) =>
    n.status === 'sending'
      ? Date.now() - new Date(n.changed_at).getTime() > 120000
        ? 'failed'
        : 'pending'
      : n.status,
  )
  const notification = {
    status: delivery.includes('failed')
      ? 'failed'
      : delivery.includes('pending')
        ? 'pending'
        : delivery.length && delivery.every((v) => v === 'sent')
          ? 'sent'
          : 'not_configured',
    stepKey: notices[0]?.step_key ?? null,
  }
  const ctx = await deps.context(req, q, s.sheet, s.auth.access, s.auth.capabilities)
  const fields = fieldList(ctx, s, step)
  const fieldNames = new Map(ctx?.readableEchoFields.map((f) => [f.id, f.name]) ?? [])
  const shown = new Set(fieldNames.keys())
  await deps.withhold(req, q, s.sheet, shown, ctx?.fields)
  for (const fieldId of [...fieldNames.keys()]) if (!shown.has(fieldId)) fieldNames.delete(fieldId)
  // Retry and completion both recheck every active record at write time. Do not
  // offer either action based on the visible subset alone.
  let activeRowsEligible = true
  const rows = []
  const visible = await inspectRecords(
    q,
    s,
    items.map((item) => item.record_id),
    false,
  )
  for (const item of items) {
    const record = visible.get(item.record_id)!
    if (item.status === 'active' && (!record.readable || !record.writable || record.approval || !record.available))
      activeRowsEligible = false
    if (!record.readable) continue
    const permission = rights(
      batch,
      item,
      s.actor,
      s.admin,
      record.writable && !record.approval,
      s.operate,
      record.available,
    )
    if (waitingForEntry) {
      permission.canHandle = false
      permission.canCorrect = false
      permission.canVoid = false
      permission.canWithdraw = permission.canWithdraw && canWithdrawWhileWaiting
    }
    const values = (fs: Field[]) =>
      fs.map((f) => ({
        id: f.id, name: f.name, type: f.type, value: record.row?.data[f.id] ?? null,
        ...(f.type === 'select' ? { options: ctx?.fieldById.get(f.id)?.options } : {}),
      }))
    const pastSteps = permission.canCorrect ? correctionSteps(batch, item, s.actor, s.admin) : []
    const label = fieldNames.has(s.ids.componentName) ? record.row?.data[s.ids.componentName] : null
    rows.push({
      recordId: item.record_id,
      displayName: typeof label === 'string' && label.trim() ? label : null,
      status: item.status,
      version: item.version,
      recordVersion: record.row?.version ?? null,
      missing: !record.available,
      ...permission,
      editableFields: permission.canHandle ? values(fields) : [],
      correctableSteps: pastSteps.map((st) => ({
        stepKey: st.key,
        editableFields: values(fieldList(ctx, s, st)),
      })),
      steps: batch.steps.slice(1).map((st) => ({
        stepKey: st.key,
        status: item.outcomes[st.key]?.status ?? 'pending',
        result: item.outcomes[st.key]?.result ?? null,
      })),
      audit: events
        .filter((e) => !e.record_id || e.record_id === item.record_id)
        .map((e) => ({
          action: e.action,
          at: e.created_at,
          actorId: e.actor_id,
          stepKey: e.step_key,
          result: e.result,
          reason: e.reason,
          changes:
            record.writable &&
            s.operate &&
            e.changes &&
            (s.admin ||
              s.actor === batch.creator ||
              batch.steps.find((st) => st.key === e.step_key)?.handlerUserIds.includes(s.actor))
              ? Object.entries(e.changes.after)
                  .filter(([fieldId]) => fieldNames.has(fieldId))
                  .map(([fieldId, after]) => ({
                    fieldId,
                    name: fieldNames.get(fieldId)!,
                    before: e.changes!.before[fieldId] ?? null,
                    after,
                  }))
              : [],
        })),
    })
  }
  const canComplete = activeRowsEligible && !waitingForEntry && s.operate &&
    step.handlerUserIds.includes(s.actor) && readyToComplete(batch, items)
  const retryable = (flow: typeof flows.entry) => !!flow && ['returned', 'blocked'].includes(flow.status)
  const flowActors = (await q('SELECT id,actor_id FROM stock_prep_row_handoff_flows WHERE batch_id=$1', [id])).rows as { id: string; actor_id: string }[]
  const canRetry = (flow: typeof flows.entry) => activeRowsEligible && retryable(flow) &&
    (flow?.phase !== 'entry' || items.every((item) => item.status === 'active')) &&
    (s.admin || flowActors.find((row) => row.id === flow!.id)?.actor_id === s.actor)
  return {
    ...summary(batch), sheetId: s.sheet, version: batch.version, rows, canComplete, notification, flows,
    canRetryEntryFlow: canRetry(flows.entry),
    canRetryCompletionCc: canRetry(flows.completionCc),
  }
}

const checkId = z.string().min(1).max(255).refine(id => id.trim() === id && !id.includes('\0'))
const checkVersion = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const checkRef = z.object({ recordId: checkId, recordVersion: checkVersion }).strict()
const checkChange = checkRef.extend({
  registrationId: checkId, snapshotBatchId: checkId, snapshotVersion: checkVersion,
  expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  role: z.enum(['procurement', 'warehouse']), action: z.enum(['confirm', 'withdraw']),
  quantity: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
}).strict().refine(body => (body.action === 'confirm') === (body.quantity !== undefined))

function executionFieldsVisible(ctx: Context, s: Scope) {
  return ['componentSpec', 'totalQuantity', 'procurementDone', 'warehouseDone'].every(key =>
    ctx.readableEchoFieldIds.has(getObjectFieldId(s.projectId, s.objectId, key)))
}

async function executionCheck(
  req: Request, q: QueryFn, deps: Dependencies, initial: Scope | null,
  ref: z.infer<typeof checkRef>, change?: z.infer<typeof checkChange>,
) {
  const stale = () => {
    if (change) throw new HandoffRefusal(409, 'STOCK_PREP_EXECUTION_CHECK_CONFLICT', '记录或核实依据已变化，请重新读取')
    return { available: false }
  }
  if (!initial) return stale()
  if (change) await assertSheetLiveForUpdate(q, initial.sheet)
  const s = await scope(req, q, 'fill')
  if (!s || s.actor !== initial.actor || s.tenant !== initial.tenant || s.project !== initial.project
    || s.projectId !== initial.projectId || s.objectId !== initial.objectId || !s.operate || !s.canReadHandoffs) return stale()
  const config = (deps.config ?? deploymentHandoffConfig)()
  const owners = executionOwners(config, s.tenant)
  if (!owners) return stale()
  if (change && !owners[change.role].includes(s.actor)) denied()
  if (!change && !await currentExecutionAccess(q, s.actor, s.tenant)) return stale()
  const ctx = await deps.context(req, q, s.sheet, s.auth.access, s.auth.capabilities)
  if (!ctx || !executionFieldsVisible(ctx, s)) return stale()
  const progress = await readFillProgress(req, q, deps, s, [ref.recordId], { ctx, config })
  if (!('rows' in progress) || !Array.isArray(progress.rows) || progress.rows.length !== 1 || progress.rows[0].version !== ref.recordVersion) return stale()
  const project = { tenantId: s.tenant, projectNo: s.project, sheetId: s.sheet, actorId: s.actor }
  const target = await currentExecutionTarget(q, project, { recordId: ref.recordId, recordVersion: ref.recordVersion }, !!change)
  if (!target) return stale()
  const b = target.binding
  if (change && (change.registrationId !== b.registrationId || change.snapshotBatchId !== b.snapshotBatchId
    || change.snapshotVersion !== b.snapshotVersion)) return stale()
  if (!target.originalLine) {
    const reductions = await readStockPreparationSelectedReductionReceipts(q, b)
    const ledger = await readStockPreparationSelectedAppendReceipts(q, b, reductions)
    if (!ledger.ok || !ledger.receipts.some(r => r.recordId === b.recordId && r.currentVersion === b.recordVersion
      && r.demandId === b.demandId && (r.currentQuantity ?? r.quantity) === b.totalQuantity && r.designUnit === b.designUnit)) return stale()
  }
  if (change && !await executionActorAllowed(q, target, s.actor, change.role, config)) denied()
  const state = change ? await changeExecutionCheck(q, b, owners, s.actor, {
    role: change.role, action: change.action, expectedRevision: change.expectedRevision, quantity: change.quantity,
  }) : await readExecutionChecks(q, b, owners, s.actor)
  const status = state.matchedActors && !await currentSignersAllowed(q, target, state.matchedActors, config)
    ? 'unverified' : state.status
  const { sheetId, recordId, recordVersion, registrationId, snapshotBatchId, snapshotVersion, componentSpec, totalQuantity, designUnit } = b
  return { available: true, sheetId, recordId, recordVersion, registrationId, snapshotBatchId, snapshotVersion,
    componentSpec, totalQuantity, designUnit, revision: state.revision, roles: state.roles, status }
}

export function stockPreparationRowHandoffsRouter(deps: Dependencies): Router {
  const router = Router()
  function failure(res: Response, err: unknown) {
    if (err instanceof SheetNotLiveError)
      return res.status(404).json({ ok: false, error: { code: err.code, message: err.message } })
    if (err instanceof HandoffRefusal)
      return res.status(err.status).json({ ok: false, error: { code: err.code, message: err.message } })
    const mapped = deps.writeError(res, err)
    if (mapped) return mapped
    console.error('[stock-prep-row-handoff]', (err as { code?: string })?.code ?? (err as Error)?.name)
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: '暂时无法处理备料交接' } })
  }
  const authorize = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const pool = poolManager.get()
      const q: QueryFn = pool.query.bind(pool)
      const sheet = req.params.sheetId
      const auth = await resolveSheetReadableCapabilities(req, q, sheet)
      if (!auth.access.userId) throw new HandoffRefusal(401, 'UNAUTHORIZED', '请先登录')
      if (!auth.capabilities.canRead && !isSheetOutsideFence(auth.sheetLiveness)) throw new HandoffRefusal(403, 'FORBIDDEN', '没有办理此交接的权限')
      if (auth.sheetLiveness !== 'live') throw new SheetNotLiveError(sheet, auth.sheetLiveness)
      res.locals.stockPrepHandoffScope = await governedScope(sheet, q, auth, auth.access.userId)
      next()
    } catch (err) { return failure(res, err) }
  }
  type Mode = 'list' | 'detail' | 'create' | 'change' | 'complete' | 'retry-flow'
  const route = (mode: Mode) => async (req: Request, res: Response) => {
    try {
      const pool = poolManager.get()
      const q: QueryFn = pool.query.bind(pool)
      const s: Scope | null = res.locals.stockPrepHandoffScope
      if (!s) return mode === 'list' ? res.json({ ok: true, data: initialList }) : missing()
      if (!s.canReadHandoffs) denied()
      if (mode === 'list' || mode === 'create') {
        const config = (deps.config ?? deploymentHandoffConfig)()
        const available = config.configured && config.tenantId === s.tenant && config.steps.length >= 2
        const canCreate = available && s.operate && config.steps[0].handlerUserIds.includes(s.actor)
        if (mode === 'list') {
          const stored = (
            await q(
              'SELECT * FROM stock_prep_row_handoffs WHERE sheet_id=$1 AND tenant_id=$2 AND project_sealed_at IS NULL ORDER BY created_at DESC',
              [s.sheet, s.tenant],
            )
          ).rows as HandoffBatch[]
          const batches = stored.filter((b) => participant(s, b)).map(summary)
          return res.json({
            ok: true,
            data: { available: available || batches.length > 0, canCreate, batches },
          })
        }
        if (!canCreate) denied()
      }
      const id = req.params.batchId
      if (mode !== 'create' && !z.string().uuid().safeParse(id).success) missing()
      const readDetail = (batchId: string) =>
        pool.transaction(async ({ query }) => {
          await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
          const live = await scope(req, query)
          if (!live || live.tenant !== s.tenant) denied()
          return detail(req, query, deps, live, batchId)
        })
      if (mode === 'detail') return res.json({ ok: true, data: await readDetail(id) })
      if (!s.operate) denied()
      const schema = mode === 'create' ? create : mode === 'change' ? rowChange : mode === 'retry-flow' ? retryFlow : complete
      const parsed = schema.safeParse(req.body)
      if (!parsed.success)
        throw new HandoffRefusal(400, 'VALIDATION_ERROR', '请刷新后核对交接操作和填写内容')
      const body = parsed.data
      const op = operation(body.operationId, s.actor, mode, s.tenant, s.sheet, id, req.params.recordId, body)
      let batchId = id
      let flowId: string | undefined
      const recordPermissionScopes = new Map<string, RecordPermissionScope>()
      const transaction = async (tx: QueryFn) => {
        // The permanent project-delete host holds this same registered sheet FOR UPDATE. A handoff
        // that waits behind deletion must resolve the registry again before touching its old ledger.
        await assertSheetLiveForUpdate(tx, s.sheet)
        const authorized = await scope(req, tx, 'handoff', 'write')
        if (!authorized?.operate || authorized.tenant !== s.tenant || authorized.project !== s.project)
          denied()
        await checkOperation(tx, op)
        if (mode === 'create') {
          const config = (deps.config ?? deploymentHandoffConfig)()
          if (
            !config.configured ||
            config.tenantId !== s.tenant ||
            config.steps.length < 2 ||
            !config.steps[0].handlerUserIds.includes(s.actor)
          )
            denied()
          const ids = (body as z.infer<typeof create>).recordIds
          const records = await admitHandoffSelection(tx, authorized, ids)
          batchId = await createBatch(tx, op, {
            tenant: s.tenant,
            project: s.project,
            sheet: s.sheet,
            view: s.view,
            steps: config.steps,
            records,
            deferNotices: !!config.entryFlow,
            completionCc: config.completionCc,
          })
          if (config.entryFlow) flowId = await enqueueHandoffFlow(tx, {
            batchId, actorId: s.actor, phase: 'entry', config: config.entryFlow,
          })
          return
        }
        const batch = await loadBatch(tx, s.sheet, s.tenant, id, true)
        if (!participant(authorized, batch)) denied()
        const items = await loadItems(tx, id)
        const flows = await readHandoffFlows(tx, id)
        if (mode === 'retry-flow') {
          const input = body as z.infer<typeof retryFlow>
          if (batch.version !== input.expectedVersion) conflict('清单已改变，请刷新后再操作')
          const prior = input.phase === 'entry' ? flows.entry : flows.completionCc
          if (!prior || prior.id !== input.expectedFlowId || !['returned', 'blocked'].includes(prior.status))
            conflict('流程状态已改变，请刷新后再操作')
          if (input.phase === 'entry' && items.some((item) => item.status !== 'active')) conflict('原始物料已撤回，不能重新送审')
          const actor = (await tx('SELECT actor_id FROM stock_prep_row_handoff_flows WHERE id=$1', [prior.id])).rows[0] as { actor_id: string } | undefined
          if (!actor || (!authorized.admin && actor.actor_id !== s.actor)) denied()
          await admitHandoffSelection(tx, authorized, items.filter((item) => item.status === 'active').map((item) => item.record_id))
          const current = (deps.config ?? deploymentHandoffConfig)()
          const config = current.configured && current.tenantId === batch.tenant_id
            ? (input.phase === 'entry' ? current.entryFlow : current.completionCc)
            : undefined
          flowId = await enqueueHandoffFlow(tx, {
            batchId: id, actorId: actor.actor_id, phase: input.phase, retryOf: prior.id, config,
          })
          await tx('UPDATE stock_prep_row_handoffs SET version=version+1 WHERE id=$1', [id])
          await tx(`INSERT INTO stock_prep_row_handoff_events(operation_id,batch_id,actor_id,fingerprint,action,step_key)
            VALUES($1,$2,$3,$4,'flow_retry',$5)`, [op.id, id, op.actor, op.fingerprint, batch.steps[batch.step_index].key])
          return
        }
        const waitingForEntry = !!flows.entry && flows.entry.status !== 'released'
        if (waitingForEntry && !(mode === 'change' && (body as RowInput).action === 'withdraw' &&
          await canWithdrawUnreleasedHandoff(tx, flows.entry)))
          conflict('本次交接正在等待流程放行')
        if (mode === 'complete') {
          if (!batch.steps[batch.step_index].handlerUserIds.includes(s.actor)) denied()
          const activeIds = items.filter((item) => item.status === 'active').map((item) => item.record_id)
          const inspected = await inspectRecords(tx, authorized, activeIds, true)
          const step = batch.steps[batch.step_index].key
          for (const item of items) {
            if (item.status !== 'active') continue
            const r = inspected.get(item.record_id)!
            if (!r.writable || !r.row) denied()
            if (r.approval || !r.available) conflict('有物料已失效或受审批约束，请核对后完成')
            const outcome = item.outcomes[step]
            if (!outcome) continue
            const version = outcome.recordVersion
            if (version === undefined || (version !== r.row.version && !(await sameHandoffMaterial(tx, authorized, r.row, version)))) {
              throw new HandoffRefusal(409, 'STOCK_PREP_HANDOFF_MATERIAL_CHANGED',
                '请核对最新物料并更正结果。 Review the current materials and correct the results.')
            }
          }
          await completeBatch(tx, op, batch, items, (body as z.infer<typeof complete>).expectedVersion)
          if (batch.completion_cc && (!batch.steps[batch.step_index + 1] || !items.some((item) => item.status === 'active'))) {
            flowId = await enqueueHandoffFlow(tx, { batchId: id, actorId: s.actor, phase: 'completion_cc', config: batch.completion_cc })
          }
          return
        }
        const item = items.find((i) => i.record_id === req.params.recordId) ?? missing()
        const input = body as RowInput
        if (input.data) {
          await acquireRecordLinkRowAuthLockOnQuery(tx, s.sheet, item.record_id)
          const fieldIds = Object.keys(input.data)
          // Keep options stable through commit. Lock fields in order before locking the material.
          const locked = await tx(
            'SELECT id FROM meta_fields WHERE sheet_id=$1 AND id=ANY($2::text[]) ORDER BY id FOR SHARE',
            [s.sheet, fieldIds],
          )
          if (locked.rows.length !== fieldIds.length) denied()
        }
        const r = (await inspectRecords(tx, authorized, [item.record_id], true)).get(item.record_id)!
        if (!r.row || !r.writable) denied()
        if (r.approval) conflict('该物料已进入审批，请按审批流程处理')
        const perm = rights(
          batch,
          item,
          s.actor,
          authorized.admin,
          r.writable,
          authorized.operate,
          r.available,
        )
        const own = s.actor === batch.creator || authorized.admin
        const handler = batch.steps[batch.step_index].handlerUserIds.includes(s.actor)
        if (
          ((input.action === 'withdraw' || input.action === 'void') && !own) ||
          ((input.action === 'save' || input.action === 'skip') && !handler)
        )
          denied()
        let targetStep = batch.steps[batch.step_index]
        if (input.action === 'correct') {
          const candidates = correctionSteps(batch, item, s.actor, authorized.admin)
          if (!candidates.length) denied()
          const selected = input.targetStepKey
            ? candidates.find((st) => st.key === input.targetStepKey)
            : candidates.at(-1)
          if (!selected) conflict('所选步骤尚未办理或不可更正')
          targetStep = selected
        }
        // Field edits require an exact match. A result alone can tolerate bookkeeping changes.
        if ((input.action === 'save' || input.action === 'correct' || input.action === 'skip')
          && input.recordVersion !== r.row.version
          && (input.recordVersion === undefined || input.data ||
            !(await sameHandoffMaterial(tx, authorized, r.row, input.recordVersion)))) {
          throw new HandoffRefusal(409, 'STOCK_PREP_HANDOFF_MATERIAL_CHANGED', '物料已变化，请核对最新内容后再提交')
        }
        let prior: Record<string, unknown> | null = null
        if (input.data) {
          if (r.grant) recordPermissionScopes.set(item.record_id, r.grant)
          const ctx = await deps.context(
            req,
            tx,
            s.sheet,
            authorized.auth.access,
            authorized.auth.capabilities,
          )
          if (!ctx) denied()
          const fields = new Map(fieldList(ctx, authorized, targetStep).map((f) => [f.id, f]))
          prior = {}
          for (const [key, value] of Object.entries(input.data)) {
            const f = fields.get(key)
            if (!f) denied()
            if (!validValue(f.type, value))
              throw new HandoffRefusal(422, 'VALIDATION_ERROR', '填写值与字段类型不符')
            checkSelectValue(ctx, key, value)
            prior[key] = r.row.data[key] ?? null
          }
          await tx("SELECT set_config('metasheet.stock_prep_handoff_record',$1,true)", [item.record_id])
        }
        // A cell patch increments the locked record once in this same transaction.
        await changeItem(tx, op, batch, item, input, perm, targetStep, prior, r.row.version + (input.data ? 1 : 0), !waitingForEntry)
      }
      try {
        const input = body as RowInput
        if (mode === 'change' && input.data) {
          const ctx = await deps.context(req, q, s.sheet, s.auth.access, s.auth.capabilities)
          if (!ctx) missing()
          // The writer validates before its transaction and includes invalid options in its error.
          // Give a values-free refusal here, then recheck the current options under the guard above.
          for (const [key, value] of Object.entries(input.data)) checkSelectValue(ctx, key, value)
          await deps.writer(req).patchRecords({
            sheetId: s.sheet,
            actorId: s.actor,
            fields: ctx.fields,
            visiblePropertyFields: ctx.readableEchoFields,
            visiblePropertyFieldIds: ctx.readableEchoFieldIds,
            attachmentFields: ctx.attachmentFields,
            fieldById: ctx.fieldById,
            capabilities: s.auth.capabilities,
            sheetScope: s.auth.sheetScope,
            access: s.auth.access,
            recordPermissionScopes,
            preWriteGuard: transaction,
            changesByRecord: new Map([
              [
                req.params.recordId,
                Object.entries(input.data).map(([fieldId, value]) => ({
                  fieldId,
                  value,
                  expectedVersion: input.recordVersion,
                })),
              ],
            ]),
          })
        } else await pool.transaction(({ query }) => transaction(query))
      } catch (e) {
        if (!(e instanceof HandoffReplay)) throw e
        batchId = e.batchId
      }
      const batch = await loadBatch(q, s.sheet, s.tenant, batchId)
      await (deps.notify ?? deliverHandoffNotices)(q, op.id, batch)
      if (flowId) await reconcileHandoffFlows(createStockPreparationHandoffFlowDependencies(), flowId)
      return res.json({ ok: true, data: await readDetail(batchId) })
    } catch (err) {
      return failure(res, err)
    }
  }
  const executionRoute = (write: boolean) => async (req: Request, res: Response) => {
    res.set('Cache-Control', 'private, no-store')
    const parsed = write ? checkChange.safeParse(req.body) : checkRef.safeParse(req.body)
    if (!parsed.success) return res.status(400).json({ ok: false, error: {
      code: 'VALIDATION_ERROR', message: '请核对物料、岗位和未执行数量',
    } })
    try {
      const data = await poolManager.get().transaction(async ({ query }) => {
        if (!write) await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
        return executionCheck(req, query, deps, res.locals.stockPrepHandoffScope, parsed.data,
          write ? parsed.data as z.infer<typeof checkChange> : undefined)
      })
      return res.json({ ok: true, data })
    } catch (err) {
      if ((err as { code?: string })?.code === '55P03')
        return failure(res, new HandoffRefusal(409, 'STOCK_PREP_EXECUTION_CHECK_BUSY', '记录正在变更，请重新读取'))
      return failure(res, err)
    }
  }
  router.post('/sheets/:sheetId/stock-prep-execution-checks/read', authorize, executionRoute(false))
  router.post('/sheets/:sheetId/stock-prep-execution-checks', authorize, executionRoute(true))
  // The usual authorize middleware checks out a connection. For previews,
  // admit the actor first and authorize once inside the read-only snapshot.
  const historyPreview = (read: (
    req: Request, query: QueryFn, access: ResolvedRequestAccess, input: z.infer<typeof fillHistoryRequest>,
  ) => ReturnType<typeof readStockPreparationFillHistory>) => async (req: Request, res: Response) => {
    res.set('Cache-Control', 'private, no-store')
    const input = fillHistoryRequest.safeParse(req.body)
    if (!input.success) return res.status(400).json({ ok: false, error: {
      code: 'VALIDATION_ERROR', message: '请选择 1 至 200 行备料明细',
    } })
    try {
      const data = await runFillHistoryPreview(requestAccessUserId(req).trim(),
        work => poolManager.get().transaction(work),
        async query => read(req, query, await resolveRequestAccess(req, query), input.data))
      return res.json({ ok: true, data })
    } catch (err) {
      if (err instanceof HandoffRefusal || err instanceof SheetNotLiveError) return failure(res, err)
      return res.status(503).json({ ok: false, error: { code: 'HISTORY_UNAVAILABLE', message: '暂时无法读取历史填写' } })
    }
  }
  router.post('/sheets/:sheetId/stock-prep-fill-history', historyPreview(async (req, query, access, input) => {
    const sheet = req.params.sheetId
    const auth = await resolveSheetCapabilitiesForAccess(query, sheet, access)
    if ((!auth.capabilities.canRead || !auth.capabilities.canEditRecord) && !isSheetOutsideFence(auth.sheetLiveness))
      throw new HandoffRefusal(403, 'FORBIDDEN', '无法参考历史填写')
    if (auth.sheetLiveness !== 'live') throw new SheetNotLiveError(sheet, auth.sheetLiveness)
    return readStockPreparationFillHistory(req, query, deps, auth, input.recordIds, input.viewId)
  }))
  router.post('/sheets/:sheetId/stock-prep-fill-progress', authorize, async (req, res) => {
    res.set('Cache-Control', 'private, no-store')
    const input = fillSelection.safeParse(req.body)
    if (!input.success) return res.status(400).json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '请提供当前页的物料明细' } })
    try {
      const initial: Scope | null = res.locals.stockPrepHandoffScope
      const data = await poolManager.get().transaction(async ({ query }) => {
        await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
        const s = await scope(req, query, 'fill')
        if (
          !s || !initial || s.tenant !== initial.tenant || s.project !== initial.project ||
          s.projectId !== initial.projectId || s.objectId !== initial.objectId || s.actor !== initial.actor
        ) return { available: false }
        return readFillProgress(req, query, deps, s, [...new Set(input.data.recordIds)])
      })
      return res.json({ ok: true, data })
    } catch (err) { return failure(res, err) }
  })
  router.post('/sheets/:sheetId/stock-prep-effective-demand-dates', authorize, async (req, res) => {
    const input = z.object({ recordIds: z.array(z.string().trim().min(1).max(255)).min(1).max(200) }).strict().safeParse(req.body)
    if (!input.success) return res.status(400).json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '请提供当前页的物料明细' } })
    try {
      const data = await readDemandDates(req, deps, input.data.recordIds)
      return res.json({ ok: true, data })
    } catch (err) { return failure(res, err) }
  })
  router.get('/sheets/:sheetId/stock-prep-handoffs', authorize, route('list'))
  router.post('/sheets/:sheetId/stock-prep-handoffs', authorize, route('create'))
  router.get('/sheets/:sheetId/stock-prep-handoffs/:batchId', authorize, route('detail'))
  router.post('/sheets/:sheetId/stock-prep-handoffs/:batchId/rows/:recordId', authorize, route('change'))
  router.post('/sheets/:sheetId/stock-prep-handoffs/:batchId/complete', authorize, route('complete'))
  router.post('/sheets/:sheetId/stock-prep-handoffs/:batchId/retry-flow', authorize, route('retry-flow'))
  router.get('/stock-prep-flow-context/:instanceId', async (req, res) => {
    try {
      const pool = poolManager.get()
      const data = await pool.transaction(async ({ query }) => {
        await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
        const requestAccess = await resolveRequestAccess(req)
        if (!requestAccess.userId) throw new HandoffRefusal(401, 'UNAUTHORIZED', '请先登录')
        const access = await loadDatabaseFreshRecoveryAccess(query, requestAccess.userId, requestAccess)
        if (!access.userId) denied()
        if (!access.isAdminRole && !hasPermission(access.permissions, 'approvals:read')) denied()
        if (!z.string().uuid().safeParse(req.params.instanceId).success) missing()
        if (!(await canReadApprovalInstance({ query }, access.userId, req.params.instanceId, access))) missing()
        // Only the approval of a hand-over is bound to its organization here. Any other one answers like an unknown one.
        if (isMultiOrgStrict() && !(await query(
          `SELECT 1 FROM approval_instances WHERE id=$1 AND metadata ? 'stockPreparationFlowId'`, [req.params.instanceId],
        )).rows.length) missing()
        const linked = (await query(`SELECT h.* FROM stock_prep_row_handoff_flows f
          JOIN stock_prep_row_handoffs h ON h.id=f.batch_id
          WHERE f.instance_id=$1 AND h.project_sealed_at IS NULL`, [req.params.instanceId])).rows[0] as HandoffBatch | undefined
        if (!linked || !await isSheetInsideFence(query, linked.sheet_id, access)) return null
        const auth = await resolveSheetCapabilitiesForAccess(query, linked.sheet_id, access)
        if (!auth.capabilities.canRead) throw new HandoffRefusal(403, 'FORBIDDEN', '没有读取此交接的权限')
        if (auth.sheetLiveness !== 'live') throw new SheetNotLiveError(linked.sheet_id, auth.sheetLiveness)
        const s = await governedScope(linked.sheet_id, query, auth, access.userId)
        if (!s || s.tenant !== linked.tenant_id || s.project !== linked.project_no) return null
        const items = await loadItems(query, linked.id)
        const visible = await inspectRecords(query, s, items.map((item) => item.record_id), false)
        const ctx = await deps.context(req, query, s.sheet, auth.access, auth.capabilities)
        const readable = new Set(ctx?.readableEchoFieldIds ?? [])
        await deps.withhold(req, query, s.sheet, readable, ctx?.fields)
        const fields = (ctx?.readableEchoFields ?? []).filter((field) => readable.has(field.id))
        return {
          batchId: linked.id, sheetId: linked.sheet_id, viewId: linked.view_id, projectNo: linked.project_no,
          fields: fields.map(({ id, name, type }) => ({ id, name, type })),
          rows: items.flatMap((item) => {
            const record = visible.get(item.record_id)
            if (!record?.readable || !record.row) return []
            return [{ recordId: item.record_id, values: Object.fromEntries(fields.map((field) => [field.id, record.row!.data[field.id] ?? null])) }]
          }),
        }
      })
      return res.json({ ok: true, data })
    } catch (err) { return failure(res, err) }
  })
  return router
}
