import { Router, type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import { poolManager } from '../integration/db/connection-pool'
import type { QueryFn, RecordWriteService } from '../multitable/record-write-service'
import { assertSheetLiveForUpdate, SheetNotLiveError } from '../multitable/sheet-liveness'
import {
  ensureRecordWriteAllowed,
  loadRecordPermissionScopeMap,
  loadRowLevelReadDenyEnabled,
  resolveSheetReadableCapabilities,
  resolveSheetCapabilitiesForAccess,
} from '../multitable/permission-service'
import { loadDatabaseFreshRecoveryAccess } from '../multitable/recovery-authorization-stability'
import { canReadApprovalInstance } from '../services/approval-instance-readability'
import {
  canWithdrawUnreleasedHandoff,
  enqueueHandoffFlow,
  readHandoffFlows,
  reconcileHandoffFlows,
  type HandoffFlowContext,
} from '../multitable/stock-preparation-handoff-flow'
import { deriveRecordPermissions, isFieldWriteForbidden } from '../multitable/permission-derivation'
import { hasPermission, resolveRequestAccess } from '../multitable/access'
import { DEFAULT_OBJECT_VIEW_LOGICAL_ID, getObjectFieldId, getObjectViewId } from '../multitable/provisioning'
import {
  deriveManualRowsFieldIds,
  isManualRowsProjectSheetHost,
  readManualRowsHostRegistry,
  readManualRowsProjectTarget,
  stockPrepProjectSheetsEnabledForManualRows,
} from '../multitable/stock-preparation-manual-rows-gate'
import { readStockPreparationDateProjection } from '../multitable/stock-preparation-date-projection'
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
    recordVersion: z.number().int().nonnegative().optional(),
    data: z.record(z.union([z.string().max(32000), z.number().finite(), z.boolean(), z.null()])).optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    const patch = Object.keys(b.data ?? {}).length
    const valid =
      (!b.targetStepKey || b.action === 'correct') &&
      (!b.data || (patch > 0 && patch <= 100 && b.recordVersion !== undefined)) &&
      (b.action === 'save' || b.action === 'correct' ? !!b.result || patch > 0 : !b.result && !b.data) &&
      ((b.action !== 'void' && b.action !== 'correct') || !!b.reason)
    if (!valid) ctx.addIssue({ code: 'custom', message: '请核对办理结果、原因及字段版本' })
  })
type RecordRow = { id: string; data: Record<string, unknown>; created_by: string | null; version: number }
type Context = NonNullable<Awaited<ReturnType<typeof buildRecordPatchContext>>>
type Field = Context['fields'][number]
const allowedTypes = new Set(['string', 'longText', 'number', 'boolean', 'date'])
const initialList = { available: false, canCreate: false, batches: [] }

async function scope(req: Request, q: QueryFn, purpose: 'handoff' | 'dates' = 'handoff') {
  const sheet = req.params.sheetId
  const auth = await resolveSheetReadableCapabilities(req, q, sheet)
  if (!auth.access.userId) throw new HandoffRefusal(401, 'UNAUTHORIZED', '请先登录')
  if (!auth.capabilities.canRead) throw new HandoffRefusal(403, 'FORBIDDEN', '没有办理此交接的权限')
  if (auth.sheetLiveness !== 'live') throw new SheetNotLiveError(sheet, auth.sheetLiveness)
  const project = await governedScope(sheet, q, auth, auth.access.userId)
  if (purpose === 'handoff' && project && !project.canReadHandoffs) denied()
  return project
}

async function governedScope(sheet: string, q: QueryFn, auth: Awaited<ReturnType<typeof resolveSheetReadableCapabilities>>, actor: string) {
  if (!stockPrepProjectSheetsEnabledForManualRows()) return null
  const host = await readManualRowsHostRegistry(q, sheet)
  if (!isManualRowsProjectSheetHost(host)) return null
  const target = await readManualRowsProjectTarget(q, sheet)
  if (
    target.kind !== 'present' ||
    target.row.objectId !== host.row.objectId ||
    target.row.status !== 'active'
  )
    return null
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
function participant(s: Scope, b: HandoffBatch) {
  return s.admin || b.creator === s.actor || b.steps.some((step) => step.handlerUserIds.includes(s.actor))
}
function summary(b: HandoffBatch) {
  return { id: b.id, projectNo: b.project_no, stepKey: b.steps[b.step_index].key, status: b.status }
}
function fieldList(ctx: Context | null, s: Scope, step: HandoffStep): Field[] {
  if (!ctx) return []
  const ids = new Set(
    (step.editableFieldKeys ?? []).map((key) => getObjectFieldId(s.projectId, s.objectId, key)),
  )
  return ctx.readableEchoFields.filter(
    (f) =>
      ids.has(f.id) &&
      allowedTypes.has(f.type) &&
      !ctx.fieldById.get(f.id)?.readOnly &&
      !isFieldWriteForbidden(ctx.fieldPermissions[f.id]),
  )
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
          available: !!row && row.data[s.ids.active] !== false,
          approval: row?.approval ?? false,
        },
      ]
    }),
  )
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
      const access = await loadDatabaseFreshRecoveryAccess(q, flow.actorId)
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
        const decisionAccess = await loadDatabaseFreshRecoveryAccess(q, flow.evidenceActorId)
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
  let canComplete = !waitingForEntry && s.operate && step.handlerUserIds.includes(s.actor) && readyToComplete(batch, items)
  const rows = []
  const visible = await inspectRecords(
    q,
    s,
    items.map((item) => item.record_id),
    false,
  )
  for (const item of items) {
    const record = visible.get(item.record_id)!
    if (!record.readable) {
      if (item.status === 'active') canComplete = false
      continue
    }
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
    if (item.status === 'active' && (!record.writable || record.approval || !record.available))
      canComplete = false
    const values = (fs: Field[]) =>
      fs.map((f) => ({ id: f.id, name: f.name, type: f.type, value: record.row?.data[f.id] ?? null }))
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
  const retryable = (flow: typeof flows.entry) => !!flow && ['returned', 'blocked'].includes(flow.status)
  const flowActors = (await q('SELECT id,actor_id FROM stock_prep_row_handoff_flows WHERE batch_id=$1', [id])).rows as { id: string; actor_id: string }[]
  const canRetry = (flow: typeof flows.entry) => retryable(flow) &&
    (flow?.phase !== 'entry' || items.every((item) => item.status === 'active')) &&
    (s.admin || flowActors.find((row) => row.id === flow!.id)?.actor_id === s.actor)
  return {
    ...summary(batch), sheetId: s.sheet, version: batch.version, rows, canComplete, notification, flows,
    canRetryEntryFlow: canRetry(flows.entry),
    canRetryCompletionCc: canRetry(flows.completionCc),
  }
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
      if (!auth.capabilities.canRead) throw new HandoffRefusal(403, 'FORBIDDEN', '没有办理此交接的权限')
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
        throw new HandoffRefusal(400, 'VALIDATION_ERROR', '请核对交接操作、行版本和填写内容')
      const body = parsed.data
      const op = operation(body.operationId, s.actor, mode, s.tenant, s.sheet, id, req.params.recordId, body)
      let batchId = id
      let flowId: string | undefined
      const transaction = async (tx: QueryFn) => {
        // The permanent project-delete host holds this same registered sheet FOR UPDATE. A handoff
        // that waits behind deletion must resolve the registry again before touching its old ledger.
        await assertSheetLiveForUpdate(tx, s.sheet)
        const authorized = await scope(req, tx)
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
          for (const r of inspected.values()) {
            if (!r.writable) denied()
            if (r.approval || !r.available) conflict('有物料已失效或受审批约束，请核对后完成')
          }
          await completeBatch(tx, op, batch, items, (body as z.infer<typeof complete>).expectedVersion)
          if (batch.completion_cc && (!batch.steps[batch.step_index + 1] || !items.some((item) => item.status === 'active'))) {
            flowId = await enqueueHandoffFlow(tx, { batchId: id, actorId: s.actor, phase: 'completion_cc', config: batch.completion_cc })
          }
          return
        }
        const item = items.find((i) => i.record_id === req.params.recordId) ?? missing()
        const input = body as RowInput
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
        let prior: Record<string, unknown> | null = null
        if (input.data) {
          if (input.recordVersion !== r.row.version) conflict('物料已被修改，请刷新后再操作')
          const ctx = await deps.context(
            req,
            tx,
            s.sheet,
            authorized.auth.access,
            authorized.auth.capabilities,
          )
          const fields = new Map(fieldList(ctx, authorized, targetStep).map((f) => [f.id, f]))
          prior = {}
          for (const [key, value] of Object.entries(input.data)) {
            const f = fields.get(key)
            if (!f) denied()
            if (!validValue(f.type, value))
              throw new HandoffRefusal(422, 'VALIDATION_ERROR', '填写值与字段类型不符')
            prior[key] = r.row.data[key] ?? null
          }
          await tx("SELECT set_config('metasheet.stock_prep_handoff_record',$1,true)", [item.record_id])
        }
        await changeItem(tx, op, batch, item, input, perm, targetStep, prior, !waitingForEntry)
      }
      try {
        const input = body as RowInput
        if (mode === 'change' && input.data) {
          const ctx = await deps.context(req, q, s.sheet, s.auth.access, s.auth.capabilities)
          if (!ctx) missing()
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
  router.post('/sheets/:sheetId/stock-prep-effective-demand-dates', authorize, async (req, res) => {
    const input = z.object({ recordIds: z.array(z.string().trim().min(1).max(255)).min(1).max(200) }).strict().safeParse(req.body)
    if (!input.success) return res.status(400).json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '请提供当前页的物料明细' } })
    try {
      const data = await poolManager.get().transaction(async ({ query }) => {
        await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
        const s = await scope(req, query, 'dates')
        if (!s) return { available: false, manualDateFieldId: null, dates: [] }
        const ctx = await deps.context(req, query, s.sheet, s.auth.access, s.auth.capabilities)
        return readStockPreparationDateProjection(query, s, ctx?.readableEchoFieldIds ?? new Set(), input.data.recordIds)
      })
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
        const access = {
          ...await loadDatabaseFreshRecoveryAccess(query, requestAccess.userId),
          authenticatedTenantId: requestAccess.authenticatedTenantId,
        }
        if (!access.userId) denied()
        if (!access.isAdminRole && !hasPermission(access.permissions, 'approvals:read')) denied()
        if (!z.string().uuid().safeParse(req.params.instanceId).success) missing()
        if (!(await canReadApprovalInstance({ query }, access.userId, req.params.instanceId))) missing()
        const linked = (await query(`SELECT h.* FROM stock_prep_row_handoff_flows f
          JOIN stock_prep_row_handoffs h ON h.id=f.batch_id
          WHERE f.instance_id=$1 AND h.project_sealed_at IS NULL`, [req.params.instanceId])).rows[0] as HandoffBatch | undefined
        if (!linked) return null
        const auth = await resolveSheetCapabilitiesForAccess(query, linked.sheet_id, access)
        if (!auth.capabilities.canRead) throw new HandoffRefusal(403, 'FORBIDDEN', '没有读取此交接的权限')
        if (auth.sheetLiveness !== 'live') throw new SheetNotLiveError(linked.sheet_id, auth.sheetLiveness)
        const s = await governedScope(linked.sheet_id, query, auth, access.userId)
        if (!s || s.tenant !== linked.tenant_id || s.project !== linked.project_no) return null
        const items = await loadItems(query, linked.id)
        const visible = await inspectRecords(query, s, items.map((item) => item.record_id), false)
        const ctx = await deps.context(req, query, s.sheet, auth.access, auth.capabilities)
        const fields = ctx?.readableEchoFields ?? []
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
