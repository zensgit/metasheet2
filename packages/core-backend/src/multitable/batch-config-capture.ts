/**
 * Record-free capture of one sheet's native batch-result config into a template descriptor.
 *
 * Lock order is the shared one for capture and for settings save. A sheet FOR UPDATE deadlocks
 * with send and with publication that pins the same sheet, so this path never takes one.
 * Unlocked reads identify the base, the config version and the candidate template. Then the
 * record-free authority shares run (base, sheet, actor, sheet grants), the candidate template
 * is taken FOR SHARE NOWAIT, the current field rows are taken FOR SHARE NOWAIT in id order,
 * and only then the batch-config advisory lock. A changed template id or version fails closed
 * and does not lock the new template. SQLSTATE 55P03 leaves the transaction; callers roll it
 * back and answer a retryable 409.
 *
 * No statement here reads `meta_records`. Sheet authority is the existing readable-sheet filter.
 * An approval-projection sheet is refused for a non-admin before the participant probe, because
 * that probe reads record rows. The same refusal covers every lookup, rollup, and sole
 * relation-aggregation formula on the source sheet, including fields the caller did not select:
 * the native readable-field helper resolves those foreign sheets and would otherwise probe
 * projection participation in `meta_records`. That metadata scan can go stale before the helpers
 * run. The two native callbacks therefore receive a capture-local query that rejects any
 * `meta_records` reference — any case, quoted or schema-qualified — before the statement is
 * delegated. The violation flag is set before the throw: the participant helper catches every
 * error and returns an empty set. Capture checks the flag after each callback and throws a fixed
 * error, so the transaction rolls back instead of saving the fallback mask. Field visibility is
 * the native readable-field set, applied to every selected structural field before local ids are
 * assigned. Extraction uses the locked field rows, not a later field query.
 */
import type { Request } from 'express'
import { fenceOrgOf, isBaseInsideFence, isSheetInsideFence } from '../org/object-org'
import { deriveCapabilities, type MultitableCapabilities, type ResolvedRequestAccess } from './access'
import { BatchPushError } from './batch-push'
import { lockRecordLinkMultiTargetAuthorityPhasedOnQuery } from '../services/approval-record-link-txn-auth'
import { BATCH_RESULT_TYPES } from './batch-results'
import { loadBatchWorkflowTemplate } from './batch-workflow-template'
import { extractTemplateSheets } from './custom-template-store'
import { isFieldWriteForbidden, type MultitableFieldPermission } from './permission-derivation'
import {
  filterReadableSheetRowsForAccess,
  loadApprovalProjectionSheetIds,
  resolveSheetCapabilitiesForAccess,
  type QueryFn,
} from './permission-service'
import { loadDatabaseFreshRecoveryAccess } from './recovery-authorization-stability'
import {
  captureBatchWorkflowDescriptor,
  type BatchWorkflowDescriptor,
  type CaptureFieldView,
} from './template-batch-workflow'
import type { MultitableTemplateSheet } from './template-library'

type PatchContext = {
  readableEchoFields: Array<{ id: string; type: string }>
  fieldPermissions: Record<string, MultitableFieldPermission | undefined>
} | null

export type CapturePatchContext = (
  req: Request,
  query: QueryFn,
  sheetId: string,
  access: ResolvedRequestAccess,
  capabilities: MultitableCapabilities,
) => Promise<PatchContext>

export type CaptureReadableFieldIds = (
  query: QueryFn,
  sheetId: string,
  access: ResolvedRequestAccess,
  capabilities: MultitableCapabilities,
) => Promise<Set<string>>

type StoredConfigRow = {
  fields?: unknown
  version?: unknown
  workflow?: unknown
  handler_results?: unknown
}

export function batchConfigTemplateId(workflow: unknown): string | null {
  if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow)) return null
  const templateId = (workflow as { templateId?: unknown }).templateId
  return typeof templateId === 'string' && templateId.trim() ? templateId : null
}

export function assertFrozenBatchConfig(
  candidate: { templateId: string | null; version: number },
  locked: { templateId: string | null; version: number },
): void {
  if (candidate.templateId !== locked.templateId || candidate.version !== locked.version) {
    throw new BatchPushError(409, 'BATCH_CONFIG_CHANGED', '配置已变化，请重新读取后修改')
  }
}

export type LockedBatchFieldRow = {
  id?: unknown
  sheet_id?: unknown
  name?: unknown
  type?: unknown
  property?: unknown
  order?: unknown
}

const BATCH_CONFIG_BUSY_MESSAGE = '配置正在被其他操作占用，请稍后重试'

function rethrowLockContention(error: unknown): never {
  const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : ''
  if (code === '55P03') throw new BatchPushError(409, 'BATCH_CONFIG_BUSY', BATCH_CONFIG_BUSY_MESSAGE)
  throw error
}

/**
 * Shared capture and settings-save lock. `templateId` null skips the template row.
 * The returned field rows are the locked snapshot. The caller must not lock a different
 * template after this returns. A 55P03 from any statement in this sequence is rethrown
 * as a retryable 409 and no later statement in the sequence runs.
 */
export async function lockSharedBatchConfig(
  query: QueryFn,
  input: { userId: string; baseId: string; sheetId: string; templateId: string | null; templateIds?: string[] },
): Promise<LockedBatchFieldRow[]> {
  try {
    await lockRecordLinkMultiTargetAuthorityPhasedOnQuery(query, {
      userId: input.userId,
      targets: [{ baseId: input.baseId, sheetId: input.sheetId }],
    })
  } catch (error) {
    rethrowLockContention(error)
  }
  if (input.templateIds?.length) {
    try {
      await query('SELECT id FROM approval_templates WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE NOWAIT', [input.templateIds])
    } catch (error) {
      rethrowLockContention(error)
    }
  } else if (input.templateId) {
    try {
      await query('SELECT id FROM approval_templates WHERE id = $1 FOR SHARE NOWAIT', [input.templateId])
    } catch (error) {
      rethrowLockContention(error)
    }
  }
  let lockedFields: LockedBatchFieldRow[]
  try {
    const fieldResult = await query(
      'SELECT id, sheet_id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY id FOR SHARE NOWAIT',
      [input.sheetId],
    )
    lockedFields = (fieldResult.rows ?? []) as LockedBatchFieldRow[]
  } catch (error) {
    rethrowLockContention(error)
  }
  try {
    await query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['batch-result-config:' + input.sheetId])
  } catch (error) {
    rethrowLockContention(error)
  }
  return lockedFields
}

/**
 * Every effective binding must already be in the locked field snapshot.
 * A field added while this transaction waited is not locked; retry instead of
 * taking a new field lock after the config advisory lock.
 */
export function assertBindingsCoveredByLockedFields(
  lockedFields: readonly { id?: unknown }[],
  bindingIds: readonly string[],
): void {
  const lockedIds = new Set(
    lockedFields
      .map((row) => (typeof row.id === 'string' ? row.id : ''))
      .filter((id) => id.length > 0),
  )
  if (bindingIds.some((id) => !lockedIds.has(id))) {
    throw new BatchPushError(409, 'BATCH_CONFIG_CHANGED', '配置已变化，请重新读取后修改')
  }
}

function sortStructuralFields<T extends { id?: unknown; order?: unknown }>(rows: readonly T[]): T[] {
  return [...rows].sort((left, right) => {
    const leftOrder = Number(left.order ?? 0)
    const rightOrder = Number(right.order ?? 0)
    const byOrder = (Number.isFinite(leftOrder) ? leftOrder : 0) - (Number.isFinite(rightOrder) ? rightOrder : 0)
    if (byOrder !== 0) return byOrder
    return String(left.id ?? '').localeCompare(String(right.id ?? ''))
  })
}

/** Drop every structural field the native read mask excludes, before local ids exist. */
export function intersectReadableStructuralFields<T extends { id?: unknown }>(
  rows: readonly T[],
  readableIds: ReadonlySet<string>,
  requestedIds: ReadonlySet<string> | null,
): T[] {
  return rows.filter((row) => {
    const id = typeof row.id === 'string' ? row.id : ''
    if (!id || !readableIds.has(id)) return false
    return !requestedIds || requestedIds.has(id)
  })
}

async function readBatchConfig(query: QueryFn, sheetId: string): Promise<{ version: number; templateId: string | null; row: StoredConfigRow | null }> {
  const result = await query(
    'SELECT fields, version, workflow, handler_results FROM multitable_batch_result_configs WHERE sheet_id = $1',
    [sheetId],
  )
  const row = result.rows[0] as StoredConfigRow | undefined
  if (!row) return { version: 0, templateId: null, row: null }
  const version = Number(row.version ?? 0)
  return {
    version: Number.isFinite(version) ? version : 0,
    templateId: batchConfigTemplateId(row.workflow),
    row,
  }
}

const notFound = (baseId: string) => ({
  ok: false as const,
  status: 404 as const,
  error: { code: 'NOT_FOUND', message: `Base not found: ${baseId}` },
})

const emptyStructure = {
  ok: false as const,
  status: 400 as const,
  error: { code: 'VALIDATION_ERROR', message: 'This base has no readable table with fields to save as a template' },
}

const projectionDependencyRefusal = {
  ok: false as const,
  status: 400 as const,
  error: {
    code: 'VALIDATION_ERROR',
    message: '此表关联了审批投影数据，暂不能同时保存批次办理设置。请取消勾选该选项后重试。',
  },
}

const CAPTURE_RECORD_PROBE_MESSAGE = '当前字段需要查询业务记录才能核对，暂不能同时保存批次办理设置。请取消勾选该选项后重试。'

function captureRecordProbeError(): BatchPushError {
  return new BatchPushError(400, 'VALIDATION_ERROR', CAPTURE_RECORD_PROBE_MESSAGE)
}

/** Conservative boundary for known internal SQL; ambiguous mentions fail closed. */
function captureStatementReadsRecords(sql: string): boolean {
  return /\bmeta_records\b/i.test(sql)
}

/**
 * Query passed only to the native field callbacks. A record probe is refused before `query`
 * runs, and the flag stays set when that throw is swallowed.
 */
export function createCaptureRecordFreeQuery(query: QueryFn): {
  query: QueryFn
  recordProbeAttempted: () => boolean
} {
  let attempted = false
  const guarded: QueryFn = async (sql, params) => {
    if (attempted || typeof sql !== 'string' || captureStatementReadsRecords(sql)) {
      attempted = true
      throw captureRecordProbeError()
    }
    return query(sql, params)
  }
  return { query: guarded, recordProbeAttempted: () => attempted }
}

const RELATION_AGGREGATION_FUNCTIONS = new Set(['RELSUMIF', 'RELAVGIF', 'RELCOUNTIF', 'RELLOOKUP', 'RELVALUES'])

function propertyObject(property: unknown): Record<string, unknown> {
  if (typeof property === 'string') {
    try {
      return propertyObject(JSON.parse(property) as unknown)
    } catch {
      return {}
    }
  }
  if (!property || typeof property !== 'object' || Array.isArray(property)) return {}
  return property as Record<string, unknown>
}

function trimmedText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function firstText(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = trimmedText(obj[key])
    if (value) return value
  }
  return null
}

/** Same foreign-sheet aliases `parseLinkFieldConfig` accepts. Schema only. */
function linkForeignSheetId(property: unknown): string | null {
  return firstText(propertyObject(property), ['foreignDatasheetId', 'foreignSheetId', 'datasheetId'])
}

/**
 * Foreign sheet a lookup or rollup would hand to `resolveForeignFieldReadability`.
 * A direct datasheet alias wins; otherwise the same-sheet link field is followed.
 * An unparseable config (no link and no target) is ignored, matching the native parser.
 */
function computedForeignSheetId(property: unknown, linkForeignById: ReadonlyMap<string, string>): string | null {
  const obj = propertyObject(property)
  const linkFieldId = firstText(obj, ['relatedLinkFieldId', 'linkFieldId', 'linkedFieldId', 'sourceFieldId'])
  const targetFieldId = firstText(obj, ['lookUpTargetFieldId', 'lookupTargetFieldId', 'targetFieldId', 'lookupFieldId'])
  if (!linkFieldId || !targetFieldId) return null
  return firstText(obj, ['datasheetId', 'foreignDatasheetId', 'foreignSheetId']) ?? linkForeignById.get(linkFieldId) ?? null
}

/** Link field of a sole relation-aggregation call. Composed expressions are not traversed. */
function relationAggregationLinkFieldId(property: unknown): string | null {
  const expression = trimmedText(propertyObject(property).expression)
  if (!expression) return null
  const body = (expression.startsWith('=') ? expression.slice(1) : expression).trim()
  const match = /^([A-Za-z_]+)\s*\(\s*"([^"]*)"/.exec(body)
  if (!match || !RELATION_AGGREGATION_FUNCTIONS.has(match[1].toUpperCase())) return null
  if ((body.match(/\(/g) ?? []).length !== 1 || !/\)\s*$/.test(body)) return null
  return match[2].trim() || null
}

/**
 * Foreign sheets the native field-read helper can inspect for this sheet.
 * The set is every lookup, rollup, and sole relation-aggregation formula, not the
 * caller's selected field ids. Reading stops at `meta_fields`.
 */
async function foreignSheetsReachableFromSchema(query: QueryFn, sheetId: string): Promise<string[]> {
  const result = await query('SELECT id, type, property FROM meta_fields WHERE sheet_id = $1', [sheetId])
  const rows = (result.rows ?? []) as Array<{ id?: unknown; type?: unknown; property?: unknown }>
  const linkForeignById = new Map<string, string>()
  for (const row of rows) {
    if (row.type !== 'link' || typeof row.id !== 'string') continue
    const foreign = linkForeignSheetId(row.property)
    if (foreign) linkForeignById.set(row.id, foreign)
  }
  const foreignIds = new Set<string>()
  for (const row of rows) {
    if (row.type === 'lookup' || row.type === 'rollup') {
      const foreign = computedForeignSheetId(row.property, linkForeignById)
      if (foreign) foreignIds.add(foreign)
    } else if (row.type === 'formula') {
      const linkFieldId = relationAggregationLinkFieldId(row.property)
      const foreign = linkFieldId ? linkForeignById.get(linkFieldId) : undefined
      if (foreign) foreignIds.add(foreign)
    }
  }
  return [...foreignIds]
}

export async function captureIncludedBatchWorkflow(input: {
  req: Request
  query: QueryFn
  requestAccess: ResolvedRequestAccess
  baseId: string
  sheetId: string
  requestedFieldIds: ReadonlySet<string> | null
  filterVisibleSheets: <T extends { description?: unknown; system_kind?: unknown }>(rows: T[]) => T[]
  loadReadableFieldIds: CaptureReadableFieldIds
  buildPatchContext: CapturePatchContext
}): Promise<
  | { ok: true; baseRow: { name?: unknown; icon?: unknown; color?: unknown }; sheets: MultitableTemplateSheet[]; warnings: string[] }
  | { ok: false; status: 400 | 404; error: { code: string; message: string } }
> {
  const fresh = await loadDatabaseFreshRecoveryAccess(input.query, input.requestAccess.userId!, input.requestAccess)
  if (fenceOrgOf(input.requestAccess) === null) return notFound(input.baseId)
  if (!fresh.userId) throw new BatchPushError(403, 'FORBIDDEN', '没有操作这些记录的权限')

  const orgId = fenceOrgOf(input.requestAccess)
  if (orgId === null) return notFound(input.baseId)
  const baseResult = await input.query(
    `SELECT id, name, icon, color FROM meta_bases WHERE id = $1 AND deleted_at IS NULL${orgId ? ' AND org_id = $2' : ''}`,
    orgId ? [input.baseId, orgId] : [input.baseId],
  )
  const baseRow = baseResult.rows[0] as { name?: unknown; icon?: unknown; color?: unknown } | undefined
  if (!baseRow || !await isBaseInsideFence(input.query, input.baseId, fresh)) return notFound(input.baseId)

  const sheetResult = await input.query(
    `SELECT id, base_id, name, description, (to_jsonb(meta_sheets) ->> 'system_kind') AS system_kind
         FROM meta_sheets
         WHERE base_id = $1 AND deleted_at IS NULL
           AND ($2::text[] IS NULL OR id = ANY($2::text[]))
         ORDER BY created_at ASC
         LIMIT 50`,
    [input.baseId, [input.sheetId]],
  )
  const visibleSheetRows = input.filterVisibleSheets((sheetResult.rows ?? []) as Array<{ id: string; name?: unknown; description?: unknown; system_kind?: unknown }>)
  // Projection participation reads meta_records. Refuse that sheet instead of issuing the probe.
  const projectionIds = await loadApprovalProjectionSheetIds(input.query, visibleSheetRows.map((row) => String(row.id)))
  if (!fresh.isAdminRole && visibleSheetRows.some((row) => projectionIds.has(String(row.id)))) return notFound(input.baseId)
  const freshCapabilities = deriveCapabilities(fresh.permissions, fresh.isAdminRole)
  const readableSheetRows = await filterReadableSheetRowsForAccess(
    input.query,
    visibleSheetRows.map((row) => ({
      id: String((row as { id?: unknown }).id),
      name: typeof row.name === 'string' ? row.name : '',
      description: typeof (row as { description?: unknown }).description === 'string' ? (row as { description: string }).description : null,
    })),
    fresh,
    freshCapabilities,
  )
  if (readableSheetRows.length !== 1 || readableSheetRows[0]?.id !== input.sheetId) return notFound(input.baseId)

  const auth = await resolveSheetCapabilitiesForAccess(input.query, input.sheetId, fresh)
  if (!auth.capabilities.canManageAutomation || !auth.capabilities.canManageFields || !auth.capabilities.canRead) {
    throw new BatchPushError(403, 'FORBIDDEN', '没有操作这些记录的权限')
  }
  if (auth.sheetLiveness !== 'live') return notFound(input.baseId)

  const candidate = await readBatchConfig(input.query, input.sheetId)
  const lockedFields = sortStructuralFields(await lockSharedBatchConfig(input.query, {
    userId: fresh.userId,
    baseId: input.baseId,
    sheetId: input.sheetId,
    templateId: candidate.templateId,
  }))
  const locked = await readBatchConfig(input.query, input.sheetId)
  assertFrozenBatchConfig(candidate, locked)

  const refreshed = await loadDatabaseFreshRecoveryAccess(input.query, fresh.userId, input.requestAccess)
  if (!refreshed.userId) throw new BatchPushError(403, 'FORBIDDEN', '没有操作这些记录的权限')
  if (!await isSheetInsideFence(input.query, input.sheetId, refreshed)) return notFound(input.baseId)
  const projectionAfter = await loadApprovalProjectionSheetIds(input.query, [input.sheetId])
  if (!refreshed.isAdminRole && projectionAfter.has(input.sheetId)) return notFound(input.baseId)
  const refreshedCapabilities = deriveCapabilities(refreshed.permissions, refreshed.isAdminRole)
  const readableAfter = await filterReadableSheetRowsForAccess(
    input.query,
    visibleSheetRows.map((row) => ({
      id: String((row as { id?: unknown }).id),
      name: typeof row.name === 'string' ? row.name : '',
      description: typeof (row as { description?: unknown }).description === 'string' ? (row as { description: string }).description : null,
    })),
    refreshed,
    refreshedCapabilities,
  )
  if (readableAfter.length !== 1 || readableAfter[0]?.id !== input.sheetId) return notFound(input.baseId)
  const authAfter = await resolveSheetCapabilitiesForAccess(input.query, input.sheetId, refreshed)
  if (!authAfter.capabilities.canManageAutomation || !authAfter.capabilities.canManageFields || !authAfter.capabilities.canRead) {
    throw new BatchPushError(403, 'FORBIDDEN', '没有操作这些记录的权限')
  }
  if (authAfter.sheetLiveness !== 'live') return notFound(input.baseId)

  let publication: { definitionId: string; supportsOwners: boolean; handlerNodeKeys: string[] } | null = null
  if (locked.templateId) {
    const loaded = await loadBatchWorkflowTemplate(input.query, locked.templateId, refreshed.userId)
    publication = {
      definitionId: loaded.definitionId,
      supportsOwners: loaded.supportsOwners,
      handlerNodeKeys: (loaded.template.approvalGraph?.nodes ?? [])
        .filter((node) => node.type === 'handler' && typeof node.key === 'string')
        .map((node) => node.key),
    }
  }

  const viewResult = await input.query(
    'SELECT id, sheet_id, name, type, group_info, hidden_field_ids, config FROM meta_views WHERE sheet_id = ANY($1::text[]) ORDER BY created_at, id',
    [[input.sheetId]],
  )
  // Before either native field helper. Both re-read every lookup/rollup and any
  // selected-or-not relation formula, then resolve the foreign sheet. On an approval
  // projection that resolution probes meta_records. Schema metadata is enough to refuse.
  if (!refreshed.isAdminRole) {
    const reachable = await foreignSheetsReachableFromSchema(input.query, input.sheetId)
    if (reachable.length > 0 && (await loadApprovalProjectionSheetIds(input.query, reachable)).size > 0) {
      return projectionDependencyRefusal
    }
  }
  const fieldRows = lockedFields
  // Callbacks only. A projection membership change after the scan above still has to
  // go through this query. The participant helper swallows the refusal and would
  // otherwise hand back an empty mask.
  const recordFree = createCaptureRecordFreeQuery(input.query)
  const readableIds = await input.loadReadableFieldIds(recordFree.query, input.sheetId, refreshed, authAfter.capabilities)
  if (recordFree.recordProbeAttempted()) throw captureRecordProbeError()
  const keptFields = intersectReadableStructuralFields(fieldRows, readableIds, input.requestedFieldIds)
  const extracted = extractTemplateSheets({
    sheets: readableAfter.map((row) => ({ id: row.id, name: row.name, description: row.description })),
    fields: keptFields as Array<{ id: string; sheet_id?: unknown; name?: unknown; type?: unknown; property?: unknown; order?: unknown }>,
    views: (viewResult.rows ?? []) as Array<{ id: string; sheet_id?: unknown; name?: unknown; type?: unknown; group_info?: unknown; hidden_field_ids?: unknown; config?: unknown }>,
  })
  if (extracted.sheets.length !== 1) return emptyStructure

  const ctx = await input.buildPatchContext(input.req, recordFree.query, input.sheetId, refreshed, authAfter.capabilities)
  if (recordFree.recordProbeAttempted()) throw captureRecordProbeError()
  const echoById = new Map((ctx?.readableEchoFields ?? []).map((field) => [field.id, field]))
  const extractedByLocal = new Map(extracted.sheets[0].fields.map((field) => [field.id, field]))
  const sourceToLocal = extracted.sourceFieldIdsByLocalSheetId[extracted.sheets[0].id] ?? {}
  const fields: CaptureFieldView[] = fieldRows.map((field) => {
    const sourceId = typeof field.id === 'string' ? field.id : ''
    const structuralType = typeof field.type === 'string' ? field.type : ''
    const echo = echoById.get(sourceId)
    const localId = sourceToLocal[sourceId] ?? null
    const extractedField = localId ? extractedByLocal.get(localId) : undefined
    return {
      sourceId,
      currentType: echo?.type ?? structuralType,
      readable: readableIds.has(sourceId),
      mutable: !!echo
        && echo.type === structuralType
        && BATCH_RESULT_TYPES.has(echo.type)
        && !isFieldWriteForbidden(ctx?.fieldPermissions[sourceId]),
      localId,
      extractedType: extractedField?.type ?? null,
    }
  })
  const descriptor: BatchWorkflowDescriptor = captureBatchWorkflowDescriptor({
    config: locked.row
      ? { fields: locked.row.fields, workflow: locked.row.workflow, handlerResults: locked.row.handler_results }
      : null,
    publication,
    fields,
  })
  const sheet: MultitableTemplateSheet = { ...extracted.sheets[0], batchWorkflow: descriptor }
  return { ok: true, baseRow, sheets: [sheet], warnings: extracted.warnings }
}
