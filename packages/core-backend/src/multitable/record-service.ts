import { randomUUID } from 'crypto'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { assertPersonCells } from './person-cell-wall'
import { assertLinkValueReferences, refuseMissingLinkTargets, withoutUnknownLinks } from './link-value-references'

import type { EventBus } from '../integration/events/event-bus'
import { withAutomationEventId } from './automation-event-dedup'
import { enqueueRecordEventIfDurable, emitRecordEventIfLegacy } from './automation-producer-emit'
import type { TransactionalQueryable } from './pg-transaction-guard'
import type { MultitableCapabilities, ResolvedRequestAccess } from './access'
import { fenceOrgOf, isSheetInsideFence, type ObjectOrgQuery, type OrgBoundAccess } from '../org/object-org'
import {
  bindOwnDraftAttachments,
  ensureAttachmentIdsExist as ensureAttachmentIdsExistShared,
  holdListedAttachments,
  holdListedAttachmentsOrError,
  normalizeAttachmentIds as normalizeAttachmentIdsShared,
} from './attachment-service'
import {
  BATCH1_FIELD_TYPES,
  coerceBatch1Value,
  extractSelectOptions,
  isPersonSingleRecord,
  normalizeMultiSelectValue,
  classifySelectCellValue,
  normalizeJson,
  normalizeLinkIds,
  validateLongTextValue,
  normalizePersonValue,
  validatePersonValue,
  serializeFieldRow,
  type MultitableField,
} from './field-codecs'
import { cellInputError, normalizeCheckboxInput } from './cell-input'
import { createPersonMemberResolver, personRestrictGroupIds } from './person-field-restriction'
import { insertCommittedAuditInTxn, type OapiWriteAuditContext } from './oapi-write-audit'
import {
  HierarchyCycleError,
  assertNoHierarchyParentCycle,
  buildHierarchyParentOverridesByField,
  collectSameSheetLinkChangeFieldIds,
  loadHierarchyParentFieldIds,
} from './hierarchy-cycle-guard'
import {
  allocateAutoNumberValues,
} from './auto-number-service'
import {
  acquireCanonicalSheetFence,
  assertNoActiveWriterBlock,
  fenceWriterEntry,
  isWriterFenceEnabled,
} from './canonical-sheet-fence'
import { getDefaultValidationRules, validateRecord } from './field-validation-engine'
import { assertFieldSchemaUnchangedAfterFence } from './field-schema-fence-recheck'
import type { FieldValidationConfig } from './field-validation'
import { loadFieldsForSheet, loadSheetFieldRows, snapshotSheetFieldDefinition, type SheetFieldDefinition } from './loaders'
import { readYjsRecordOwners, retireYjsRecordDocuments, type YjsRecordIncarnation } from '../collab/yjs-record-incarnation'
import {
  createYjsInvalidationPostCommitHook,
  type RecordPostCommitContext,
  type RecordPostCommitHook,
  type YjsInvalidator,
} from './post-commit-hooks'
import { isFieldAlwaysReadOnly, isFieldPermissionHidden, isFieldReadOnlyForPeople } from './permission-derivation'
import { FIELD_READONLY_PLM_SYSTEM_CODE, fieldHumanWriteLockKind, humanWriteLockRefusalCode } from './human-write-lock'
import {
  assertManualRowCreateInTransaction,
  assertManualRowParentPairForCreate,
  isMintedManualRowCreateExtension,
  manualRowQuantityErrors,
  rewriteManualRowValidation,
  type ManualRowCreateExtension,
  type ManualRowsSheet,
} from './stock-preparation-manual-rows-gate'
import { manualRowKeyFor } from './stock-preparation-manual-rows'
import { resolveManualParentBinding, linkManualParent } from './stock-preparation-parent-identity'
import { pullBatchBandStampOf } from './stock-preparation-pull-batch-band'
import { publishMultitableSheetRealtime } from './realtime-publish'
import { mintOperation, sealOperation } from './operation-ledger'
import { recordRecordRevision } from './record-history-service'
import { isRetryableLiveLinkDatabaseConflict, loadLinkTargetRows } from './live-link-projection-integrity'
import {
  RecordLinkFencePlanChangedError,
  assertLinkWriterFencePlanMatchesFieldGuards,
  assertRecordLinkRestoreTargetsLive,
  assertRecordLinkRestoreTrashStateCurrent,
  enterLinkWriterFencePlan,
  enterRecordLinkDeleteFencePlan,
  enterRecordLinkRestoreFencePlan,
  prepareLinkWriterFencePlan,
  prepareRecordLinkDeleteFencePlan,
  prepareRecordLinkRestoreFencePlan,
} from './link-writer-fence'
import { replayInboundLinks, isRecordUndeleteInboundEnabled, type InboundReplayResult } from './inbound-link-replay'
import {
  notifyRecordSubscribersBestEffort,
  type NotifyRecordSubscribersInput,
} from './record-subscription-service'
import { ensureRecordWriteAllowed, requiresOwnWriteRowPolicy, type SheetPermissionScope } from './sheet-capabilities'
import { ensureRecordNotLocked } from './record-lock'
import {
  assertPlmRowDeletable,
  findPlmRowRestoreRefusal,
  loadPlmRowSheetProfile,
  loadPlmTrashRestoreBlocks,
  PlmRowRestoreRefusedError,
  type PlmTrashRestoreBlocked,
} from './plm-row-delete-guard'

// R-66 (plm-row-delete-guard.ts): the two refusals this service throws, under the service's own error names.
export {
  PlmRowDeleteRefusedError as RecordPlmRowDeleteRefusedError,
  PlmRowRestoreRefusedError as RecordPlmRowRestoreRefusedError,
} from './plm-row-delete-guard'
import {
  isTombstoneCaptureEnabled,
  countInboundLinkCaptureRows,
  assertWithinCaptureCap,
  insertInboundLinkTombstones,
} from './tombstone-capture'

export type QueryFn = (
  sql: string,
  params?: unknown[],
) => Promise<{ rows: unknown[]; rowCount?: number | null }>

export type TransactionHandler<T> = (client: { query: QueryFn }) => Promise<T>

export interface ConnectionPool {
  query: QueryFn
  transaction: <T>(handler: TransactionHandler<T>) => Promise<T>
}

/**
 * P1#2 REPLACE — adapt this service's `pool.transaction` query handle to the shared produce-seam's
 * TransactionalQueryable. Only ever built from a handle INSIDE `this.pool.transaction(...)`; the seam's
 * xid probe (pg-transaction-guard) rejects a pool/autocommit handle at runtime, so the marker cannot lie.
 */
const asProducerTrx = (query: QueryFn): TransactionalQueryable => ({
  isTransaction: true,
  query: async (sql, params) => {
    const r = await query(sql, params)
    return { rows: (r.rows ?? []) as Array<Record<string, unknown>>, rowCount: r.rowCount ?? null }
  },
})

export type UniverMetaField = MultitableField

export type LinkFieldConfig = {
  foreignSheetId: string
  limitSingleRecord: boolean
  // Bidirectional / mirror links (design 2026-06-14) — same fields as the route-layer LinkFieldConfig, so
  // the shared parseLinkFieldConfig output type-checks here. On this single-record path `mirrorOf` IS
  // consumed (it is carried into the field guard so isFieldAlwaysReadOnly rejects a write to the derived
  // mirror side); `twoWay`/`mirrorFieldId` are carried for type-parity — the mirror invalidation fan-out
  // they drive lives on the bulk `/patch` path (RecordWriteService), matching the FOL-1 realtime precedent.
  foreignBaseId?: string
  twoWay?: boolean
  mirrorFieldId?: string
  mirrorOf?: string
}

type CreateFieldGuard = {
  type: UniverMetaField['type']
  options?: string[]
  link?: LinkFieldConfig | null
  /**
   * Sanitized property carried for types whose write path or validation
   * needs field-level configuration.
   */
  property?: Record<string, unknown>
}

type FieldMutationGuard = {
  type: UniverMetaField['type']
  options?: string[]
  readOnly: boolean
  hidden: boolean
  link?: LinkFieldConfig | null
  /** Normalized property — carries the longText `rich` flag for the write-path sanitizer. */
  property?: Record<string, unknown>
}

export class VersionConflictError extends Error {
  constructor(
    public recordId: string,
    public serverVersion: number,
  ) {
    super(`Version conflict for ${recordId}`)
    this.name = 'VersionConflictError'
  }
}

export class RecordNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RecordNotFoundError'
  }
}

export class RecordValidationError extends Error {
  /**
   * The field the refusal is about, when the throw site knows it. Copy-sheet (ADR §7.3 / CS-18) answers
   * `{ rowIndex, fieldId, code }` and NEVER forwards `message` (it carries cell values — e.g. the
   * out-of-set select option, the missing link id); every other route keeps reading `message`.
   */
  public readonly fieldId?: string

  constructor(
    message: string,
    public code: string = 'VALIDATION_ERROR',
    fieldId?: string,
  ) {
    super(message)
    this.name = 'RecordValidationError'
    if (typeof fieldId === 'string' && fieldId.length > 0) this.fieldId = fieldId
  }
}

export class RecordFieldForbiddenError extends Error {
  constructor(
    message: string,
    public fieldId: string,
    public code: string = 'FIELD_READONLY',
  ) {
    super(message)
    this.name = 'RecordFieldForbiddenError'
  }
}

export class RecordPermissionError extends Error {
  constructor(message = 'Insufficient permissions') {
    super(message)
    this.name = 'RecordPermissionError'
  }
}

export class RecordValidationFailedError extends Error {
  public readonly code = 'VALIDATION_ERROR'
  public readonly statusCode = 422

  constructor(public fieldErrors: unknown) {
    super('Record validation failed')
    this.name = 'RecordValidationFailedError'
  }
}

// #15 recycle bin: undelete attempted on a record id that is currently occupied (id was reused by a new
// CREATE after the delete). Maps to 409 at the route. Conservative default: reject rather than overwrite.
export class RecordRestoreConflictError extends Error {
  public readonly code = 'CONFLICT'
  public readonly statusCode = 409

  constructor(message: string) {
    super(message)
    this.name = 'RecordRestoreConflictError'
  }
}

export class RecordPatchFieldValidationError extends Error {
  public readonly code: string
  public readonly statusCode: number

  constructor(public readonly fieldErrors: Record<string, string>) {
    const messages = Object.values(fieldErrors)
    const hiddenOnly = messages.length > 0 && messages.every((message) => message === 'Field is hidden')
    const readonlyOnly = messages.length > 0 && messages.every((message) => message === 'Field is readonly')
    super(hiddenOnly ? 'Hidden field update rejected' : readonlyOnly ? 'Readonly field update rejected' : 'Validation failed')
    this.name = 'RecordPatchFieldValidationError'
    this.code = hiddenOnly ? 'FIELD_HIDDEN' : readonlyOnly ? 'FIELD_READONLY' : 'VALIDATION_ERROR'
    this.statusCode = hiddenOnly || readonlyOnly ? 403 : 400
  }
}

/**
 * 「复制数据表（含数据）」的 `createRecord` 复制扩展（设计锁 ADR
 * docs/development/multitable-copy-sheet-with-data-adr-20260926.md §7.3 —— 记录写路径唯一入口的**唯一变更**）。
 *
 * 存在时：
 *   - `capabilities` 必须**就是** {@link COPY_SHEET_RECORD_CAPABILITIES} 这个常量对象（按引用比较），由复制路由
 *     在两侧门通过后 mint；不从客户端或全局能力派生（否则只读的复制者在授权行写入后 `canCreateRecord=false`，
 *     §4.4）。
 *   - 校验 = shape-only（CS-21）：不跑 `property.validation`、person 名册/组限制、select/multiSelect 选项集；
 *     link 外表记录存在 + 附件归属照跑。`null` / 空值键由调用方省略。
 *   - `INSERT … created_at = startedAt + ordinal µs, created_by = createdBy`（CS-13：序数时间戳保序、保留源
 *     `created_by`，write-own 行策略键于此）；`modified_by` = 复制者。
 *   - 修订 `source = 'copy-sheet'`、`batchId` 共用一批（Time Machine 一批 create）。
 *   - **抑制**（CS-19）：不 durable enqueue、不 legacy emit、不 realtime、不逐行 formula hook。
 *   - 围栏**不变**：照旧取围栏；复制事务已在第 4 步持有全集，PG 咨询锁同会话重入零等待（§7.2）。
 */
export type RecordCopyWriteContext = {
  /** 一次复制 = 一批修订。 */
  batchId: string
  /** 行序数（0 起）。`created_at = startedAt + ordinal µs`，保持源表默认列表序（ORDER BY created_at, id）。 */
  ordinal: number
  /** 复制事务起点（路由在事务内取一次，所有行共用）。 */
  startedAt: Date
  /** 源行的 `created_by`，原样保留（CS-13）。 */
  createdBy: string | null
  /** The copy transaction validates the collected rows together before commit. */
  personCells?: Array<{ data: Record<string, unknown> }>
}

/** 修订 `source` 字面量：新表的 Time Machine 从一批这样的 create 修订开始（ADR §7.7）。 */
export const COPY_SHEET_REVISION_SOURCE = 'copy-sheet'

/**
 * 复制路径写记录时的服务端常量能力（ADR §7.3）：只开 `canCreateRecord`，其余全关。冻结 + 按引用比较：
 * `createRecord` 在 `copy` 存在时要求 `input.capabilities === COPY_SHEET_RECORD_CAPABILITIES`，
 * 一个形状相同的别的对象（比如从客户端 / 全局能力派生出来的）会被拒绝。
 */
export const COPY_SHEET_RECORD_CAPABILITIES: Readonly<MultitableCapabilities> = Object.freeze({
  canRead: false,
  canCreateRecord: true,
  canEditRecord: false,
  canDeleteRecord: false,
  canManageFields: false,
  canManageSheetAccess: false,
  canManageViews: false,
  canComment: false,
  canManageAutomation: false,
  canExport: false,
  canSendNotification: false,
  canSubmitApproval: false,
})

export type RecordCreateInput = {
  access?: OrgBoundAccess
  sheetId: string
  data: Record<string, unknown>
  actorId: string | null
  capabilities: MultitableCapabilities
  /** OAPI-2a (§6): present only for a token write → committed audit row inserted IN-TXN (fail-closed). No-op for session. */
  oapiAudit?: OapiWriteAuditContext
  /** Copy-sheet write context (ADR §7.3). Present ONLY on the copy-sheet path; see {@link RecordCopyWriteContext}. */
  copy?: RecordCopyWriteContext
  /**
   * 人工补充行 (ADR adr-stock-prep-manual-rows-20261030 §3.2 「实现」): present ONLY on the two manual-row routes, and
   * only as an extension object minted by stock-preparation-manual-rows-gate.ts (any other object is refused before
   * any read). It turns the manual-row branch ON — the in-transaction re-check, the lock exemption for the six
   * fillable columns and the parent pair (ADR §12; the pair is held to rules P3 – P5 inside the branch), the stamps,
   * the required rewrite — and NOTHING else: `capabilities` stays the actor's own and canCreateRecord is checked as
   * on every create.
   */
  manualRow?: ManualRowCreateExtension
}

export type RecordCreateResult = {
  recordId: string
  version: number
  data: Record<string, unknown>
}

export type RecordDeleteInput = {
  recordId: string
  expectedVersion?: number
  actorId: string | null
  access: ResolvedRequestAccess
  resolveSheetAccess: (
    sheetId: string,
  ) => Promise<{ capabilities: MultitableCapabilities; sheetScope?: SheetPermissionScope }>
  /** OAPI-2b (§6): present only for a token delete → committed audit row inserted IN-TXN (fail-closed). No-op for session. */
  oapiAudit?: OapiWriteAuditContext
}

export type RecordDeleteResult = {
  recordId: string
  sheetId: string
}

export type RecordPatchInput = {
  recordId: string
  sheetId: string
  data: Record<string, unknown>
  expectedVersion?: number
  actorId?: string | null
  access: ResolvedRequestAccess
  capabilities: MultitableCapabilities
  sheetScope?: SheetPermissionScope
  /** OAPI-2a (§6): present only for a token write → committed audit row inserted IN-TXN (fail-closed). No-op for session. */
  oapiAudit?: OapiWriteAuditContext
}

export type RecordPatchResult = {
  recordId: string
  sheetId: string
  version: number
  fields: UniverMetaField[]
  patch: Record<string, unknown>
}

// 4c-3: mirrors permission-service's 42703 guard — lets a deploy window where the code ships before
// the delete_revision_id migration degrade to the legacy trash INSERT instead of failing the delete.
function isUndefinedColumnError(err: unknown, columnName: string): boolean {
  const code = (err as { code?: string } | null)?.code
  const message = err instanceof Error ? err.message : String(err)
  if (code === '42703') return message.includes(columnName)
  return false
}

function isUndefinedTableError(err: unknown, tableName: string): boolean {
  const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : null
  const message = typeof (err as { message?: unknown })?.message === 'string' ? (err as { message: string }).message : ''
  if (code === '42P01') return message.includes(tableName)
  return message.includes(`relation "${tableName}" does not exist`)
}

// Postgres unique_violation (e.g. a primary-key collision from a TOCTOU race on restore).
function isUniqueViolation(err: unknown): boolean {
  return typeof (err as { code?: unknown })?.code === 'string' && (err as { code: string }).code === '23505'
}

function mapFieldType(type: string): UniverMetaField['type'] {
  const normalized = type.trim().toLowerCase()
  if (normalized === 'number') return 'number'
  if (normalized === 'boolean' || normalized === 'checkbox') return 'boolean'
  if (normalized === 'date') return 'date'
  if (
    normalized === 'datetime' ||
    normalized === 'date_time' ||
    normalized === 'date-time' ||
    normalized === 'timestamp'
  ) {
    return 'dateTime'
  }
  if (normalized === 'formula') return 'formula'
  if (normalized === 'select') return 'select'
  if (
    normalized === 'multiselect' ||
    normalized === 'multi_select' ||
    normalized === 'multi-select'
  ) {
    return 'multiSelect'
  }
  if (normalized === 'link') return 'link'
  // Native person field (人员, design 2026-06-16): first-class type='person' (userId[]),
  // no longer aliased to 'link'. Legacy person stays type='link'+refKind:user (coexistence).
  if (normalized === 'person') return 'person'
  if (normalized === 'lookup') return 'lookup'
  if (normalized === 'rollup') return 'rollup'
  if (normalized === 'attachment') return 'attachment'
  if (normalized === 'currency') return 'currency'
  if (normalized === 'percent') return 'percent'
  if (normalized === 'rating') return 'rating'
  // Native duration (时长, design 2026-06-16): seconds-backed number. This dup mapFieldType
  // has NO registry fallback (returns 'string'), so duration needs an explicit branch here or
  // the runtime read path would silently downgrade it to text. Mirrors the percent/rating lines.
  if (normalized === 'duration') return 'duration'
  if (normalized === 'url') return 'url'
  if (normalized === 'email') return 'email'
  if (normalized === 'phone') return 'phone'
  if (normalized === 'barcode' || normalized === 'bar_code' || normalized === 'bar-code') return 'barcode'
  if (normalized === 'qrcode' || normalized === 'qr_code' || normalized === 'qr-code' || normalized === 'qr') return 'qrcode'
  if (
    normalized === 'location' ||
    normalized === 'geo' ||
    normalized === 'geolocation' ||
    normalized === 'geo_location' ||
    normalized === 'geo-location'
  ) {
    return 'location'
  }
  if (normalized === 'autonumber' || normalized === 'auto_number' || normalized === 'auto-number') return 'autoNumber'
  if (normalized === 'createdtime' || normalized === 'created_time' || normalized === 'created-time') return 'createdTime'
  if (normalized === 'modifiedtime' || normalized === 'modified_time' || normalized === 'modified-time') return 'modifiedTime'
  if (normalized === 'createdby' || normalized === 'created_by' || normalized === 'created-by') return 'createdBy'
  if (normalized === 'modifiedby' || normalized === 'modified_by' || normalized === 'modified-by') return 'modifiedBy'
  if (
    normalized === 'longtext' ||
    normalized === 'long_text' ||
    normalized === 'long-text' ||
    normalized === 'textarea' ||
    normalized === 'multi_line_text' ||
    normalized === 'multiline'
  ) {
    return 'longText'
  }
  return 'string'
}

function parseLinkFieldConfig(property: unknown): LinkFieldConfig | null {
  const obj = normalizeJson(property)
  const foreign = obj.foreignDatasheetId ?? obj.foreignSheetId ?? obj.datasheetId
  if (typeof foreign !== 'string' || foreign.trim().length === 0) return null

  return {
    foreignSheetId: foreign.trim(),
    limitSingleRecord: obj.limitSingleRecord === true,
  }
}

function buildCreateFieldGuardMap(rows: unknown[]): Map<string, CreateFieldGuard> {
  const guards = new Map<string, CreateFieldGuard>()

  for (const row of rows as Array<Record<string, unknown>>) {
    const fieldId = typeof row.id === 'string' ? row.id : ''
    if (!fieldId) continue

    const type = mapFieldType(String(row.type ?? 'string'))
    if (type === 'select' || type === 'multiSelect') {
      guards.set(fieldId, {
        type,
        options: extractSelectOptions(row.property)?.map((option) => option.value) ?? [],
      })
      continue
    }

    if (type === 'link') {
      guards.set(fieldId, {
        type,
        link: parseLinkFieldConfig(row.property),
        // Carry the raw property so isFieldAlwaysReadOnly can see `mirrorOf` and reject a write to the
        // DERIVED (mirror) side on the single-record create/patch path (bidirectional links MVP).
        property: normalizeJson(row.property),
      })
      continue
    }

    // Native person (人员) — carry property so the write path reads `limitSingleRecord`.
    if (type === 'person') {
      guards.set(fieldId, { type, property: normalizeJson(row.property) })
      continue
    }

  if (BATCH1_FIELD_TYPES.has(type)) {
      guards.set(fieldId, { type, property: normalizeJson(row.property) })
      continue
    }

    if (type === 'autoNumber') {
      guards.set(fieldId, { type, property: normalizeJson(row.property) })
      continue
    }

    guards.set(fieldId, { type })
  }

  return guards
}

function buildFieldMutationGuardMap(fields: UniverMetaField[]): Map<string, FieldMutationGuard> {
  return new Map(
    fields.map((field) => {
      const property = normalizeJson(field.property)
      const base: FieldMutationGuard = {
        type: field.type,
        // Person write spine (REST single-record patch): always-read-only OR the human write lock.
        readOnly: isFieldReadOnlyForPeople(field),
        hidden: isFieldPermissionHidden(field),
        property,
      }
      if (field.type === 'select') {
        return [field.id, { ...base, options: field.options?.map((option) => option.value) ?? [] }] as const
      }
      if (field.type === 'multiSelect') {
        return [field.id, { ...base, options: field.options?.map((option) => option.value) ?? [] }] as const
      }
      if (field.type === 'link') {
        return [field.id, { ...base, link: parseLinkFieldConfig(property) }] as const
      }
      return [field.id, base] as const
    }),
  )
}

/**
 * Copy-sheet shape-only normaliser for the two id-array types (`multiSelect`, `person`) — CS-21: the option
 * set / member roster is NOT consulted (grandfathered source values are copied as they stand); only the
 * SHAPE is enforced (an array of string|number ids, trimmed, deduped, order-preserving). Mirrors the array
 * handling of `normalizeMultiSelectValue` / `validatePersonValue` minus their membership checks.
 */
function normalizeIdArrayShapeForCopy(value: unknown, fieldId: string, label: string): string[] {
  if (value === null || value === undefined || value === '') return []
  if (!Array.isArray(value)) {
    throw new RecordValidationError(`${label} value must be an array for ${fieldId}`, 'VALIDATION_ERROR', fieldId)
  }
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' && typeof item !== 'number') {
      throw new RecordValidationError(`${label} value must be an array of strings for ${fieldId}`, 'VALIDATION_ERROR', fieldId)
    }
    const option = String(item).trim()
    if (!option) continue
    if (!seen.has(option)) {
      seen.add(option)
      normalized.push(option)
    }
  }
  return normalized
}

function buildDirectValidationFields(rows: unknown[]) {
  return (rows as Array<Record<string, unknown>>).map((row) => {
    const property = normalizeJson(row.property)
    const fieldType = mapFieldType(String(row.type ?? 'string'))
    const explicitRules = Array.isArray(property.validation) ? property.validation as FieldValidationConfig : undefined
    const defaultRules = getDefaultValidationRules(fieldType, property)
    const mergedRules = explicitRules ?? defaultRules

    return {
      id: String(row.id),
      name: typeof row.name === 'string' && row.name.length > 0 ? row.name : String(row.id),
      type: fieldType,
      config: mergedRules.length > 0 ? { validation: mergedRules } : undefined,
    }
  })
}

/**
 * Optional hook (A-min-create, design #2255) to compute a NEW record's same-record formula
 * fields after insert + meta_links. Injected by the route layer with a req-bound implementation
 * (hydrate lookup/rollup → recalculateRecordFromData); the service never learns req / RBAC /
 * applyLookupRollup. Returns the recomputed formula values per record. Unset = current behavior.
 */
export type FormulaRecalcHook = (
  query: QueryFn,
  sheetId: string,
  recordIds: string[],
) => Promise<Array<{ recordId: string; data: Record<string, unknown> }>>

export type PatchRecalcHook = (
  query: QueryFn,
  sheetId: string,
  recordId: string,
  changedFieldIds: string[],
  fields: UniverMetaField[],
  fieldRows: SheetFieldDefinition[],
  skipped: { count: number },
) => Promise<{
  formulaData: Record<string, unknown>
  relatedRecords: Array<{ sheetId: string; recordId: string; affectedFieldIds: string[] }>
}>

export class RecordService {
  private formulaRecalcHook?: FormulaRecalcHook
  private patchRecalcHook?: PatchRecalcHook

  constructor(
    private pool: ConnectionPool,
    private eventBus: EventBus,
    private postCommitHooks: RecordPostCommitHook[] = [],
  ) {}

  setPostCommitHooks(hooks: RecordPostCommitHook[]): void {
    this.postCommitHooks = [...hooks]
  }

  /** A-min-create: inject the route-supplied formula recalc hook (null clears it). */
  setFormulaRecalcHook(hook: FormulaRecalcHook | null): void {
    this.formulaRecalcHook = hook ?? undefined
  }

  setPatchRecalcHook(hook: PatchRecalcHook | null): void {
    this.patchRecalcHook = hook ?? undefined
  }

  setYjsInvalidator(invalidator: YjsInvalidator | null): void {
    this.setPostCommitHooks(invalidator ? [createYjsInvalidationPostCommitHook(invalidator)] : [])
  }

  async createRecord(input: RecordCreateInput): Promise<RecordCreateResult> {
    const { sheetId, data, actorId, capabilities } = input
    // ADR §7.3: the copy extension is active ONLY when the caller hands the server constant capability object
    // itself. Any other object — even one with the same shape — is refused BEFORE any read, so a copy path
    // can never run on client- or globally-derived capabilities.
    const copy = input.copy ?? null
    if (copy && capabilities !== COPY_SHEET_RECORD_CAPABILITIES) {
      throw new RecordPermissionError('Copy-sheet writes require the server copy capability constant')
    }
    if (copy && (!Number.isInteger(copy.ordinal) || copy.ordinal < 0 || !(copy.startedAt instanceof Date) || !copy.batchId)) {
      throw new RecordValidationError('Copy-sheet write context is malformed', 'COPY_CONTEXT_INVALID')
    }
    // 人工补充行 (ADR adr-stock-prep-manual-rows-20261030 §3.2): the extension is honoured only as an object the gate
    // module minted, for THIS sheet, and never together with the copy-sheet context. Refused before any read. It is
    // not a capability: `capabilities` below is still the actor's own and canCreateRecord is still checked.
    const manualRow = input.manualRow ?? null
    if (manualRow && (!isMintedManualRowCreateExtension(manualRow) || manualRow.sheetId !== sheetId || copy)) {
      throw new RecordPermissionError('Manual-row writes require the server-minted manual-row extension for this sheet')
    }

    const sheetRes = await this.pool.query(
      'SELECT id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL',
      [sheetId],
    )
    if (sheetRes.rows.length === 0) {
      throw new RecordNotFoundError(`Sheet not found: ${sheetId}`)
    }

    if (!capabilities.canCreateRecord) {
      throw new RecordPermissionError('Insufficient permissions')
    }

    const patch: Record<string, unknown> = {}
    const recordId = `rec_${randomUUID()}`
    // P1#2 REPLACE — build the created-event payload ONCE (stable `_eventId`) so the same-txn durable enqueue
    // (flag ON, inside the txn) and the legacy post-commit emit (flag OFF) carry the same event identity.
    // `data` holds the SAME `patch` reference the legacy emit passed; it is fully populated inside the txn
    // before either phase serializes/emits it.
    const createdEventPayload = withAutomationEventId({
      sheetId,
      recordId,
      data: patch,
      actorId,
    })
    const linkWriterFencePlan = await prepareLinkWriterFencePlan(
      this.pool.query.bind(this.pool),
      sheetId,
      Object.keys(data),
    )
    const recordRes = await this.pool.transaction(async ({ query }) => {
      // W0-1 L4 (canonical fence): create ALREADY takes this fence unconditionally (the auto-number key,
      // now renamed to `acquireCanonicalSheetFence` — same key). Byte-identical when the flag is off. The
      // NEW, flag-gated part is the durable-block refusal AFTER the fence (fence-before-check ordering).
      if (linkWriterFencePlan) {
        await enterLinkWriterFencePlan(query, linkWriterFencePlan)
      } else {
        await acquireCanonicalSheetFence(query, sheetId)
        if (isWriterFenceEnabled()) await assertNoActiveWriterBlock(query, sheetId)
      }
      // W0-1 L6-a: mint the sealed operation AFTER the fence (so seq reflects commit order). Inert when the
      // fence flag is off / L6 migration absent ⇒ byte-identical to L4cov.
      const op = await mintOperation(query, sheetId)

      const fieldRes = await query(
        'SELECT id, name, type, property FROM meta_fields WHERE sheet_id = $1',
        [sheetId],
      )
      if (fieldRes.rows.length === 0) {
        throw new RecordNotFoundError(`Sheet not found: ${sheetId}`)
      }

      // 人工补充行: conditions 3, 4 and 6 again, on the fields just re-read and the plugin registry row read on THIS
      // transaction's query, after the fence (ADR §3.2). Refuses before any write; the stamps come from here. The
      // create's own field ids go along: when they name the parent pair, the pair's columns must still be present and
      // locked on the re-read fields (ADR §12.3).
      const manualSheet: ManualRowsSheet | null = manualRow
        ? await assertManualRowCreateInTransaction(query, manualRow, fieldRes.rows as Array<{ id?: unknown; property?: unknown }>, Object.keys(data))
        : null
      // The lock exemption: the six fillable columns and the parent pair derived for this sheet (8 physical ids).
      const manualLockExemptFieldIds = manualSheet?.derived.lockExempt ?? new Set<string>()
      const manualNeverWrittenFieldIds = manualSheet?.derived.neverWritten ?? new Set<string>()
      // 人工补充行, the parent pair (ADR §12.3 P3 – P5): both columns or neither, text or null, never a name without a
      // 图号, never the new row's own 图号. Judged on the data as submitted, before anything is written; the values
      // themselves are stored as submitted (the loop below does not rewrite a `string` cell).
      if (manualSheet) assertManualRowParentPairForCreate(manualSheet, data, !!manualRow?.binding)
      const stableParent = manualSheet && manualRow?.binding
        ? await resolveManualParentBinding(query, manualSheet, recordId, data, manualRow.binding) : null

      const fieldById = buildCreateFieldGuardMap(fieldRes.rows)
      const linkUpdates = new Map<string, { ids: string[]; cfg: LinkFieldConfig }>()
      // Attachment fields as stored; the writer's own draft uploads among them are bound after the INSERT.
      const attachmentWrites = new Map<string, string[]>()

      // Native person (人员): #16 per-field allowed-assignee resolver (sheet members ∩ the field's
      // restrictToMemberGroupIds) — shared with RecordWriteService so REST create enforces the group
      // restriction identically (not sheet-member-only). Lazy + cached per restrict-key.
      const resolvePersonAllowed = createPersonMemberResolver(query, sheetId)
      const personRestrictByFieldId = new Map<string, string[]>()
      for (const row of fieldRes.rows as Array<Record<string, unknown>>) {
        if (row.type !== 'person') continue
        const ids = personRestrictGroupIds({ property: row.property })
        const fid = typeof row.id === 'string' ? row.id : ''
        if (fid && ids.length > 0) personRestrictByFieldId.set(fid, ids)
      }
      // Human write lock (human-write-lock.ts), read off the RAW stored property: the create guard map keeps
      // no property for scalar types, and a person must not seed a PLM-system column on a NEW row either
      // (REST create and xlsx import land here; record duplicate already drops read-only fields upstream via
      // `deriveFieldPermissions`). Closed code, 403 at POST /records. The copy-sheet caller never meets a
      // lock: `remapFieldProperty` drops it from the copy's fields.
      const humanLockKindByFieldId = new Map<string, NonNullable<ReturnType<typeof fieldHumanWriteLockKind>>>()
      for (const row of fieldRes.rows as Array<Record<string, unknown>>) {
        const kind = fieldHumanWriteLockKind({ property: row.property })
        if (kind && typeof row.id === 'string') humanLockKindByFieldId.set(row.id, kind)
      }

      for (const [fieldId, value] of Object.entries(data)) {
        const field = fieldById.get(fieldId)
        if (!field) {
          throw new RecordValidationError(`Unknown fieldId: ${fieldId}`, 'VALIDATION_ERROR', fieldId)
        }

        // 人工补充行: the stamps and the identity / RUN columns are the server's on a manual row — a submitted value is
        // refused with the closed code whether or not the column carries its lock.
        if (manualNeverWrittenFieldIds.has(fieldId)) {
          throw new RecordFieldForbiddenError(`Field is written by the server on a manual row: ${fieldId}`, fieldId, FIELD_READONLY_PLM_SYSTEM_CODE)
        }
        const humanLockKind = humanLockKindByFieldId.get(fieldId)
        // The lock exemption: ONLY the six fillable columns and the parent pair derived for this sheet, and only on the
        // manual-row branch (the set is empty on every other create).
        if (humanLockKind && !manualLockExemptFieldIds.has(fieldId)) {
          throw new RecordFieldForbiddenError(`Field is read-only (system-written): ${fieldId}`, fieldId, humanWriteLockRefusalCode(humanLockKind))
        }

        if (isFieldAlwaysReadOnly(field)) {
          throw new RecordFieldForbiddenError(`Field is readonly: ${fieldId}`, fieldId)
        }

        // A sheet copy retains historical inputs under CS-21.
        const inputError = copy ? null : cellInputError(field.type, value)
        if (inputError) throw new RecordValidationError(inputError, 'VALIDATION_ERROR', fieldId)

        if (field.type === 'person') {
          if (copy) {
            // CS-21: shape only — the roster / group restriction is a WRITE-time gate for new input; the
            // source cell is a grandfathered fact (a deactivated user stays a deactivated user).
            patch[fieldId] = normalizeIdArrayShapeForCopy(value, fieldId, 'Person')
            continue
          }
          try {
            patch[fieldId] = isMultiOrgStrict()
              ? normalizePersonValue(value, fieldId, isPersonSingleRecord(field.property))
              : validatePersonValue(value, fieldId, await resolvePersonAllowed(personRestrictByFieldId.get(fieldId) ?? []), isPersonSingleRecord(field.property))
          } catch (error) {
            throw new RecordValidationError(error instanceof Error ? error.message : String(error), 'VALIDATION_ERROR', fieldId)
          }
          continue
        }

        if (field.type === 'select') {
          if (typeof value !== 'string') {
            throw new RecordValidationError(`Select value must be string: ${fieldId}`, 'VALIDATION_ERROR', fieldId)
          }
          // CS-21: a copy keeps an out-of-set option as it stands (the source already holds it).
          if (!copy) {
            const allowed = new Set(field.options ?? [])
            if (value !== '' && !allowed.has(value)) {
              throw new RecordValidationError(`Invalid select option for ${fieldId}: ${value}`, 'VALIDATION_ERROR', fieldId)
            }
          }
        }
        if (field.type === 'multiSelect') {
          if (copy) {
            patch[fieldId] = normalizeIdArrayShapeForCopy(value, fieldId, 'Multi-select')
            continue
          }
          try {
            patch[fieldId] = normalizeMultiSelectValue(value, fieldId, field.options ?? [])
          } catch (error) {
            throw new RecordValidationError(error instanceof Error ? error.message : String(error), 'VALIDATION_ERROR', fieldId)
          }
          continue
        }

        if (field.type === 'link') {
          if (field.link) {
            const ids = normalizeLinkIds(value)
            if (field.link.limitSingleRecord && ids.length > 1) {
              throw new RecordValidationError(`Link field only allows a single record: ${fieldId}`, 'VALIDATION_ERROR', fieldId)
            }
            const tooLong = ids.find((id) => id.length > 50)
            if (tooLong) {
              throw new RecordValidationError(`Link id too long (>50): ${tooLong}`, 'VALIDATION_ERROR', fieldId)
            }

            if (ids.length > 0) {
              const exists = await loadLinkTargetRows(query, field.link.foreignSheetId, ids, input.access ?? {})
              const found = new Set(
                (exists.rows as Array<Record<string, unknown>>)
                  .map((row) => (typeof row.id === 'string' ? row.id : ''))
                  .filter((id) => id.length > 0),
              )
              const missing = ids.filter((id) => !found.has(id))
              refuseMissingLinkTargets(missing)
              if (missing.length > 0) {
                throw new RecordValidationError(
                  `Linked record(s) not found in sheet ${field.link.foreignSheetId}: ${missing.join(', ')}`,
                  'LINK_TARGET_NOT_FOUND',
                  fieldId,
                )
              }
            }

            patch[fieldId] = ids
            linkUpdates.set(fieldId, { ids, cfg: field.link })
            continue
          }

          if (typeof value !== 'string') {
            throw new RecordValidationError(`Link value must be string: ${fieldId}`, 'VALIDATION_ERROR', fieldId)
          }
        }

        if (field.type === 'attachment') {
          const ids = normalizeAttachmentIdsShared(value)
          const tooLong = ids.find((id) => id.length > 100)
          if (tooLong) {
            throw new RecordValidationError(`Attachment id too long: ${tooLong}`, 'VALIDATION_ERROR', fieldId)
          }
          const attachmentError = await ensureAttachmentIdsExistShared({
            query,
            sheetId,
            fieldId,
            attachmentIds: ids,
          })
          if (attachmentError) {
            throw new RecordValidationError(attachmentError, 'VALIDATION_ERROR', fieldId)
          }
          patch[fieldId] = ids
          attachmentWrites.set(fieldId, ids)
          continue
        }

        if (field.type === 'formula') {
          if (typeof value !== 'string') continue
          if (value !== '' && !value.startsWith('=')) continue
        }

        if (field.type === 'longText') {
          try {
            patch[fieldId] = validateLongTextValue(value, fieldId, field.property)
          } catch (error) {
            throw new RecordValidationError(error instanceof Error ? error.message : String(error), 'VALIDATION_ERROR', fieldId)
          }
          continue
        }

        if (BATCH1_FIELD_TYPES.has(field.type)) {
          try {
            patch[fieldId] = coerceBatch1Value(field.type, field.property, fieldId, value)
          } catch (error) {
            throw new RecordValidationError(error instanceof Error ? error.message : String(error), 'VALIDATION_ERROR', fieldId)
          }
          continue
        }

        patch[fieldId] = copy ? value : normalizeCheckboxInput(field.type, value)
      }

      // 人工补充行 stamps (ADR §3.2 盖章): 项目号 from the plugin registry row, the key `manual:v1:<this id>` (the id the
      // server minted above), 有效 = true — in the SAME INSERT as created_by. Identity and RUN columns stay empty.
      if (manualSheet) {
        patch[manualSheet.derived.projectNo] = manualSheet.projectNo
        patch[manualSheet.derived.key] = manualRowKeyFor(recordId)
        patch[manualSheet.derived.active] = true
        // 批次标识 (design batch-id §4.1, ADR §5.5, R-65): a sheet carrying the pull-batch band (two locked `string`
        // columns with the plugin's marker, stock-preparation-pull-batch-band.ts) gets the marker's 人工补充 / Manual row
        // in BOTH band cells — from the field rows read above, no extra statement; whatever the pull-batch switch says
        // (C10). After the data loop, so a submitted band value has already been refused (locked, not fillable). No
        // band ⇒ nothing added.
        const pullBatchBand = pullBatchBandStampOf(fieldRes.rows as Array<{ id?: unknown; type?: unknown; property?: unknown }>)
        if (pullBatchBand) {
          for (const bandFieldId of pullBatchBand.fieldIds) patch[bandFieldId] = pullBatchBand.label
        }
      }

      // CS-21: the copy path skips `property.validation` (required / min / max / regex …) — the source rows
      // are grandfathered facts and a snapshot must not do the source table's homework.
      if (!copy) {
        const validationFields = buildDirectValidationFields(fieldRes.rows)
        const directValidationResult = validateRecord(
          // 人工补充行: the required rewrite applies to THIS create only — componentSourceId / path lose `required`,
          // 名称 gains it (ADR §3.2).
          manualSheet ? rewriteManualRowValidation(validationFields, manualSheet) : validationFields,
          patch,
        )
        const fieldErrors = manualSheet
          ? [...directValidationResult.errors, ...manualRowQuantityErrors(manualSheet, validationFields, data)]
          : directValidationResult.errors
        if (fieldErrors.length > 0) {
          throw new RecordValidationFailedError(fieldErrors)
        }
      }

      Object.assign(patch, await allocateAutoNumberValues(query, sheetId, Array.from(fieldById, ([id, field]) => ({
        id,
        type: field.type,
        property: field.property,
      }))))
      const { fields: writtenFields } = await assertLinkValueReferences(query, sheetId, [patch], linkUpdates.keys())
      if (copy?.personCells) copy.personCells.push({ data: patch })
      else await assertPersonCells(query, sheetId, [{ data: patch }], writtenFields, copy ? undefined : resolvePersonAllowed)
      // Copy-sheet (CS-13 / §7.3): `created_at` is the copy transaction's start + the row ordinal in
      // MICROSECONDS, so the new sheet's default list order (created_at ASC, id ASC) reproduces the source
      // order exactly — `DEFAULT now()` is the transaction start for EVERY row of a single transaction, so
      // 2000 rows would tie and sort by random id. `created_by` keeps the SOURCE creator (write-own row
      // policy keys on it); `modified_by` is the copier. Both INSERTs below are followed by the SAME
      // recordRecordRevision(action:'create') in this transaction (OD-6 disposition markers per statement).
      const inserted = copy
        // revision-emitted: copy-sheet createRecord — recordRecordRevision(action:'create', source:'copy-sheet', batchId) below, same txn.
        ? await query(
          `INSERT INTO meta_records (id, sheet_id, data, version, created_by, modified_by, created_at)
           VALUES ($1, $2, $3::jsonb, 1, $4, $5, $6::timestamptz + ($7::int * interval '1 microsecond'))
           RETURNING version`,
          [recordId, sheetId, JSON.stringify(patch), copy.createdBy, actorId, copy.startedAt.toISOString(), copy.ordinal],
        )
        // revision-emitted: REST createRecord — recordRecordRevision(action:'create') below, same txn.
        : await query(
          `INSERT INTO meta_records (id, sheet_id, data, version, created_by, modified_by)
           VALUES ($1, $2, $3::jsonb, 1, $4, $4)
           RETURNING version`,
          [recordId, sheetId, JSON.stringify(patch), actorId],
        )

      if (stableParent) await linkManualParent(query, sheetId, recordId, stableParent.id)

      if (linkUpdates.size > 0) {
        // Bidirectional / mirror links (design 2026-06-14 §4): a forward link write here changes what the
        // paired mirror RESOLVES TO, but the mirror-sheet realtime invalidation fan-out is wired only on
        // the bulk `/patch` path (RecordWriteService) — which is the grid's write path. This single-record
        // create/patch path, like the existing FOL-1 related-record fan-out (also `/patch`-only — this class
        // has no computeDependentLookupRollupRecords), does NOT push the mirror invalidation. The reverse
        // READ is correct on every path (resolved in loadLinkValuesByRecord), so mirror data is right on the
        // next refetch; only the push is deferred, consistent with the established realtime precedent.
        for (const [fieldId, { ids }] of linkUpdates.entries()) {
          for (const foreignId of ids) {
            try {
              await query(
                `INSERT INTO meta_links (id, field_id, record_id, foreign_record_id)
                 VALUES ($1, $2, $3, $4)
                 ON CONFLICT DO NOTHING`,
                [`lnk_${randomUUID()}`.slice(0, 50), fieldId, recordId, foreignId],
              )
            } catch (error) {
              if (isRetryableLiveLinkDatabaseConflict(error)) {
                throw new RecordValidationError('Linked records changed concurrently; retry the write')
              }
              throw error
            }
          }
        }
      }

      // The files listed are held until this write commits: a removal from another record that lists one of them
      // would not see this row yet and delete the file (holdListedAttachments). One removed since it was checked
      // above is refused the same way.
      const goneAttachment = await holdListedAttachmentsOrError({ query, sheetId, attachmentIdsByField: attachmentWrites })
      if (goneAttachment) {
        throw new RecordValidationError(goneAttachment.message, 'VALIDATION_ERROR', goneAttachment.fieldId)
      }

      // A file uploaded before this record existed is a draft (`record_id` NULL) that the draft sweep deletes after
      // the retention time; the writer's own drafts stored here are bound to this record (bindOwnDraftAttachments).
      for (const [fieldId, ids] of attachmentWrites.entries()) {
        await bindOwnDraftAttachments({ query, sheetId, recordId, fieldId, attachmentIds: ids, actorId })
      }

      const version = Number((inserted.rows[0] as { version?: unknown } | undefined)?.version ?? 1)
      await recordRecordRevision(query, {
        sheetId,
        recordId,
        version,
        action: 'create',
        // Copy-sheet: ONE batch per copy (`copy.batchId`) so the new sheet's history starts as a single
        // 'copy-sheet' batch (ADR §7.7); the REST path keeps its per-row default batch.
        source: copy ? COPY_SHEET_REVISION_SOURCE : 'rest',
        actorId,
        changedFieldIds: Object.keys(patch),
        patch,
        snapshot: patch,
        ledger: op,
        ...(copy ? { batchId: copy.batchId } : {}),
      })

      // OAPI-2a §6: committed token-write audit INSIDE the create txn (fail-closed). No-op for session.
      if (input.oapiAudit) {
        await insertCommittedAuditInTxn(query, input.oapiAudit, { recordIds: [recordId] })
      }

      // W0-1 L6-a: seal the operation LAST (endpoint row = the exact committed boundary). No-op when inert.
      await sealOperation(query, op)
      // P1#2 REPLACE: same-transaction durable enqueue on the SUCCESS path (flag ON) — atomic with the INSERT +
      // revision above (any validation/permission throw rolls back and enqueues nothing by construction).
      // Flag OFF ⇒ no-op (the legacy emit below fires instead). `patch` is fully populated by this point.
      // Copy-sheet (CS-19): SUPPRESSED — no per-row `record.created` leaves the copy path on either leg;
      // the route emits at most one values-free `multitable.sheet.copied` after COMMIT.
      if (!copy) {
        await enqueueRecordEventIfDurable(asProducerTrx(query), 'multitable.record.created', createdEventPayload)
      }
      return inserted
    })

    const version = Number((recordRes.rows[0] as { version?: unknown } | undefined)?.version ?? 1)

    // Copy-sheet (CS-19 / §7.3): no per-row formula hook, no per-row realtime, no legacy emit. The route
    // recomputes formulas once, chunked, after COMMIT and reports the outcome in its own 201 body.
    if (copy) {
      return { recordId, version, data: patch }
    }

    // A-min-create (#2255): compute the new record's same-record formula fields (lookup/rollup
    // hydrated) now that insert + meta_links are committed, and merge the formula values into the
    // response echo. Persistence is done by the hook (recalculateRecordFromData writes formula keys
    // only — lookups are NOT materialized). Best-effort: the record is already committed, so a
    // recalc failure must not fail the create. Hook unset → unchanged behavior.
    let responseData: Record<string, unknown> = patch
    if (this.formulaRecalcHook) {
      try {
        const recomputed = await this.formulaRecalcHook(this.pool.query.bind(this.pool), sheetId, [recordId])
        const formulaValues = recomputed.find((entry) => entry.recordId === recordId)?.data
        if (formulaValues && Object.keys(formulaValues).length > 0) {
          responseData = { ...patch, ...formulaValues }
        }
      } catch (err) {
        console.error(`[record-service] formula recalc hook failed for ${recordId}:`, err)
      }
    }

    publishMultitableSheetRealtime({
      spreadsheetId: sheetId,
      actorId,
      source: 'multitable',
      kind: 'record-created',
      recordId,
      recordIds: [recordId],
      fieldIds: Object.keys(patch),
      recordPatches: [{
        recordId,
        version,
        patch,
      }],
    })
    // P1#2 REPLACE: flag OFF ⇒ legacy post-commit emit (byte-identical); flag ON ⇒ SUPPRESSED (the same-txn
    // enqueue above is the delivery path — keep-both would double-deliver the non-idempotent webhook sink).
    emitRecordEventIfLegacy(this.eventBus, 'multitable.record.created', createdEventPayload)

    return {
      recordId,
      version,
      data: responseData,
    }
  }

  async deleteRecord(input: RecordDeleteInput): Promise<RecordDeleteResult> {
    const { recordId, expectedVersion, actorId, access, resolveSheetAccess } = input

    const recordRes = await this.pool.query(
      'SELECT id, sheet_id, created_by, locked, locked_by, created_at, updated_at, data FROM meta_records WHERE id = $1',
      [recordId],
    )
    if (recordRes.rows.length === 0) {
      throw new RecordNotFoundError(`Record not found: ${recordId}`)
    }

    const recordRow = recordRes.rows[0] as Record<string, unknown>
    const sheetId = typeof recordRow.sheet_id === 'string' ? recordRow.sheet_id : ''
    if (isMultiOrgStrict() && !await isSheetInsideFence(this.pool.query.bind(this.pool), sheetId, access)) {
      throw new RecordNotFoundError(`Record not found: ${recordId}`)
    }
    const createdBy = typeof recordRow.created_by === 'string' ? recordRow.created_by : null
    // Captured for the trash row so restore preserves original timestamps (pg returns Date|string).
    const originalCreatedAt = (recordRow.created_at as Date | string | null) ?? null
    const originalUpdatedAt = (recordRow.updated_at as Date | string | null) ?? null
    const { capabilities, sheetScope } = await resolveSheetAccess(sheetId)

    if (!capabilities.canDeleteRecord) {
      throw new RecordPermissionError('Insufficient permissions')
    }

    if (!ensureRecordWriteAllowed(capabilities, sheetScope, access, createdBy, 'delete')) {
      throw new RecordPermissionError('Record deletion is not allowed for this row')
    }

    // Record-lock guard (decision d/e): a locked record cannot be deleted unless the actor is the
    // locker or owner. No silent admin bypass — an admin must explicitly unlock first. Routed through
    // the ONE shared rule (`ensureRecordNotLocked`) so every mutation path enforces it identically.
    ensureRecordNotLocked(actorId, recordRow, () => new RecordPermissionError('Record is locked'))

    // R-66 ① (owner 2026-10-28「管理员也不能删 PLM 行」, plm-row-delete-guard.ts): a PLM row on a stock-preparation
    // template sheet is refused for EVERY actor — no admin branch. After the capability / row-policy / lock checks
    // above (an actor who may not delete anyway learns nothing new), before the fence and any write. Serves the
    // session route, mst_ API tokens (same route) and the web's bulk delete (N single deletes). The ROW IDENTITY
    // (this record's id and the `created_by` read above) is what lets the amended ① exempt a `manual:`-keyed row that
    // has a creator (ADR adr-stock-prep-manual-rows-20261030 §3.5, exemption E).
    await assertPlmRowDeletable(
      this.pool.query.bind(this.pool),
      sheetId,
      await loadFieldsForSheet(this.pool.query.bind(this.pool), sheetId),
      normalizeJson(recordRow.data),
      { id: recordId, createdBy },
    )

    const linkDeleteFencePlan = await prepareRecordLinkDeleteFencePlan(
      this.pool.query.bind(this.pool),
      sheetId,
      recordId,
    )

    // P1#2 REPLACE — build the deleted-event payload ONCE (stable `_eventId`) so the same-txn durable enqueue
    // (flag ON, inside the txn) and the legacy post-commit emit (flag OFF) carry the same event identity.
    const deletedEventPayload = withAutomationEventId({
      sheetId,
      recordId,
      actorId,
    })
    await this.pool.transaction(async ({ query }) => {
      // W0-1 L4 (canonical fence): fence FIRST (before any read/check), then refuse if a recovery holds a
      // durable block. No-op & byte-identical when MULTITABLE_ENABLE_WRITER_FENCE is off.
      if (linkDeleteFencePlan) await enterRecordLinkDeleteFencePlan(query, linkDeleteFencePlan)
      else await fenceWriterEntry(query, sheetId)
      // W0-1 L6-a: mint the sealed operation after the fence; inert ⇒ byte-identical to L4cov.
      const op = await mintOperation(query, sheetId)
      const lockedRecordRes = await query(
        'SELECT id, sheet_id, version, data FROM meta_records WHERE id = $1 FOR UPDATE',
        [recordId],
      )
      if (lockedRecordRes.rows.length === 0) {
        throw new RecordNotFoundError(`Record not found: ${recordId}`)
      }

      const currentRow = lockedRecordRes.rows[0] as Record<string, unknown>
      const serverVersion = Number(currentRow.version ?? 1)
      if (typeof expectedVersion === 'number' && expectedVersion !== serverVersion) {
        throw new VersionConflictError(recordId, serverVersion)
      }
      const snapshot = normalizeJson(currentRow.data)

      // 4c-2 forward tombstone-capture (design-lock 2026-07-07/#3809+#3830, ratified). INBOUND edges only
      // (`foreign_record_id = $1`) — outbound edges are already covered by meta_records_trash (the
      // trashed `data` snapshot still carries the link-field arrays and restoreRecord replays them; see
      // tombstone-capture.ts doc-comment). MUST run before the DELETE below. The delete's own revision id
      // is pre-generated so the tombstone rows' causal anchor (source_revision_id) matches the revision
      // recordRecordRevision is about to write.
      const captureEnabled = isTombstoneCaptureEnabled()
      const recordDeleteRevisionId = randomUUID()
      if (captureEnabled) {
        const totalToCapture = await countInboundLinkCaptureRows(query, recordId)
        assertWithinCaptureCap(totalToCapture) // fail-closed 422 (via caller's catch) — never a partial capture.
        await insertInboundLinkTombstones(query, { sheetId, recordId, sourceRevisionId: recordDeleteRevisionId })
      }

      try {
        await query(
          'DELETE FROM meta_links WHERE record_id = $1 OR foreign_record_id = $1',
          [recordId],
        )
      } catch (err) {
        if (!isUndefinedTableError(err, 'meta_links')) throw err
      }

      await recordRecordRevision(query, {
        sheetId,
        recordId,
        version: serverVersion,
        action: 'delete',
        source: 'rest',
        actorId,
        changedFieldIds: [],
        patch: {},
        id: recordDeleteRevisionId,
        snapshot,
        ledger: op,
      })

      // #15 recycle bin: copy the row into the trash table in the SAME txn before the hard delete, so it
      // can be listed + restored. base_id is best-effort. Guarded by isUndefinedTableError so a DB that
      // predates the migration still deletes cleanly (degrades to no-trash, the revision snapshot remains).
      try {
        const baseRow = (await query('SELECT base_id FROM meta_sheets WHERE id = $1', [sheetId])).rows[0] as
          | Record<string, unknown>
          | undefined
        const baseId = baseRow && typeof baseRow.base_id === 'string' ? baseRow.base_id : null
        // 4c-3 anchor (§2): record the delete revision's pre-generated id so restore can NAME this
        // deletion's inbound-link tombstones (`WHERE source_revision_id = … AND reason='record_delete'`).
        // A deploy window where this code runs against a pre-migration schema degrades to the legacy
        // INSERT shape (delete_revision_id stays NULL ⇒ restore honestly reports
        // inboundEdgesRecoverable=false) — the delete itself must never fail on the anchor column.
        try {
          await query(
            `INSERT INTO meta_records_trash
               (record_id, sheet_id, base_id, data, original_version, created_by, deleted_by, original_created_at, original_updated_at, delete_revision_id)
             VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10)`,
            [recordId, sheetId, baseId, JSON.stringify(snapshot), serverVersion, createdBy, actorId, originalCreatedAt, originalUpdatedAt, recordDeleteRevisionId],
          )
        } catch (err) {
          if (!isUndefinedColumnError(err, 'delete_revision_id')) throw err
          await query(
            `INSERT INTO meta_records_trash
               (record_id, sheet_id, base_id, data, original_version, created_by, deleted_by, original_created_at, original_updated_at)
             VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9)`,
            [recordId, sheetId, baseId, JSON.stringify(snapshot), serverVersion, createdBy, actorId, originalCreatedAt, originalUpdatedAt],
          )
        }
      } catch (err) {
        if (!isUndefinedTableError(err, 'meta_records_trash')) throw err
      }

      // lock-guarded: single DELETE — ensureRecordNotLocked enforced above (rejects before this txn).
      // revision-emitted: REST deleteRecord — recordRecordRevision(action:'delete') below, same txn.
      await query('DELETE FROM meta_records WHERE id = $1', [recordId])

      // OAPI-2b §6: committed token-delete audit INSIDE the (soft-)delete txn (fail-closed). No-op for session.
      if (input.oapiAudit) {
        await insertCommittedAuditInTxn(query, input.oapiAudit, { recordIds: [recordId] })
      }

      // W0-1 L6-a: seal the operation LAST. No-op when inert.
      await sealOperation(query, op)
      // P1#2 REPLACE: same-transaction durable enqueue on the SUCCESS path (flag ON) — atomic with the DELETE +
      // revision + trash copy above (a version-conflict/permission throw rolls back and enqueues nothing).
      // Flag OFF ⇒ no-op (the legacy emit below fires instead).
      await enqueueRecordEventIfDurable(asProducerTrx(query), 'multitable.record.deleted', deletedEventPayload)
    })

    publishMultitableSheetRealtime({
      spreadsheetId: sheetId,
      actorId,
      source: 'multitable',
      kind: 'record-deleted',
      recordId,
      recordIds: [recordId],
    })
    // P1#2 REPLACE: flag OFF ⇒ legacy post-commit emit (byte-identical); flag ON ⇒ SUPPRESSED (the same-txn
    // enqueue above is the delivery path).
    emitRecordEventIfLegacy(this.eventBus, 'multitable.record.deleted', deletedEventPayload)

    return {
      recordId,
      sheetId,
    }
  }

  // #15 recycle bin — list the records deleted from a sheet (newest first). Gated on canDeleteRecord
  // (whoever may delete may view/restore the trash). Returns empty if the trash table predates migration.
  async listDeletedRecords(input: {
    sheetId: string
    access: ResolvedRequestAccess
    resolveSheetAccess: RecordDeleteInput['resolveSheetAccess']
    limit?: number
    offset?: number
    // 2b-S2 LOCK-4: record ids the caller has determined are read-denied for this actor (grant-deny ∪
    // trash rule-deny). Excluded in SQL from BOTH the COUNT and the page, so `total` can't reveal the
    // cardinality of hidden trashed records (deny-aware count, not just deny-filtered rows).
    excludeRecordIds?: string[]
  }): Promise<{
    records: Array<{ recordId: string; sheetId: string; data: Record<string, unknown>; originalVersion: number; createdBy: string | null; deletedBy: string | null; deletedAt: string; inboundEdgesRecoverable?: boolean; restoreBlocked?: PlmTrashRestoreBlocked }>
    total: number
  }> {
    const { sheetId, access, resolveSheetAccess } = input
    const { capabilities, sheetScope } = await resolveSheetAccess(sheetId)
    if (!capabilities.canDeleteRecord) {
      throw new RecordPermissionError('Insufficient permissions to view deleted records')
    }
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200)
    const offset = Math.max(input.offset ?? 0, 0)
    // Row policy: under sheet write-own (may delete only own rows) the trash must likewise expose only the
    // actor's OWN deletions — canDeleteRecord alone is true for write-own and would otherwise leak (and
    // allow restore of) rows created by other users. Apply the own-only filter in SQL so total+pagination
    // stay exact. Full-write / admin scopes see all trash for the sheet (no extra filter).
    const ownOnly = requiresOwnWriteRowPolicy(sheetScope, access.isAdminRole)
    const excludeIds = input.excludeRecordIds && input.excludeRecordIds.length > 0 ? input.excludeRecordIds : null
    try {
      // Build COUNT + page with the same own-only and (LOCK-4) deny-exclude predicates so total and
      // pagination stay exact. Placeholders are appended in order to avoid index drift.
      const countParams: unknown[] = [sheetId]
      let countSql = 'SELECT COUNT(*)::int AS n FROM meta_records_trash WHERE sheet_id = $1'
      if (ownOnly) { countParams.push(access.userId); countSql += ` AND created_by = $${countParams.length}` }
      if (excludeIds) { countParams.push(excludeIds); countSql += ` AND record_id <> ALL($${countParams.length}::text[])` }
      const totalRes = await this.pool.query(countSql, countParams)
      const total = Number((totalRes.rows[0] as { n?: number } | undefined)?.n ?? 0)
      const pageParams: unknown[] = [sheetId, limit, offset]
      // 4c-3: SELECT * (schema-tolerant) so delete_revision_id is available for the §6 signal on a
      // migrated DB and simply absent (→ signal omitted) on a pre-migration one.
      let pageSql = `SELECT *
         FROM meta_records_trash WHERE sheet_id = $1`
      if (ownOnly) { pageParams.push(access.userId); pageSql += ` AND created_by = $${pageParams.length}` }
      if (excludeIds) { pageParams.push(excludeIds); pageSql += ` AND record_id <> ALL($${pageParams.length}::text[])` }
      pageSql += ' ORDER BY deleted_at DESC LIMIT $2 OFFSET $3'
      const rowsRes = await this.pool.query(pageSql, pageParams)
      const pageRows = rowsRes.rows as Array<Record<string, unknown>>
      // 4c-3 §6 honest signal: inboundEdgesRecoverable per trash row — true only when the row has a
      // delete_revision_id anchor AND its tombstones still exist (retention may have removed them,
      // pre-migration rows have no anchor). One batched existence query; omitted-when-false so the
      // response shape for legacy rows (and with the flag off) is unchanged.
      const recoverableAnchors = new Set<string>()
      if (isRecordUndeleteInboundEnabled()) {
        const anchors = pageRows
          .map((r) => (typeof r.delete_revision_id === 'string' ? r.delete_revision_id : null))
          .filter((v): v is string => !!v)
        if (anchors.length > 0) {
          const tombRes = await this.pool
            .query(
              `SELECT DISTINCT source_revision_id FROM meta_link_tombstones
                WHERE source_revision_id = ANY($1::uuid[]) AND reason = 'record_delete'`,
              [anchors],
            )
            .catch((err: unknown) => {
              if (isUndefinedTableError(err, 'meta_link_tombstones')) return { rows: [] as unknown[] }
              throw err
            })
          for (const row of tombRes.rows as Array<{ source_revision_id?: string }>) {
            if (row.source_revision_id) recoverableAnchors.add(row.source_revision_id)
          }
        }
      }
      // R-66 (plm-row-delete-guard.ts): on a stock-preparation template sheet, mark the trash rows restoreRecord
      // would refuse (a live row already holds the key, or the key column is unresolvable) so the recycle bin
      // shows Restore disabled with the reason. Display only — the restore route decides. An ordinary sheet costs
      // one field read and no other statement; omitted-when-absent keeps every other response byte-identical. A
      // failed probe fails CLOSED to "unresolved" (display only).
      let restoreBlocks = new Map<string, PlmTrashRestoreBlocked>()
      if (pageRows.length > 0) {
        const trashRows = pageRows.map((r) => ({ recordId: String(r.record_id), data: normalizeJson(r.data) }))
        const sheetFields = await loadFieldsForSheet(this.pool.query.bind(this.pool), sheetId)
        try {
          const profile = await loadPlmRowSheetProfile(this.pool.query.bind(this.pool), sheetId, sheetFields)
          restoreBlocks = await loadPlmTrashRestoreBlocks(this.pool.query.bind(this.pool), sheetId, profile, trashRows)
        } catch {
          restoreBlocks = new Map(trashRows.map((row) => [row.recordId, 'plm_key_unresolved' as const]))
        }
      }
      const records = pageRows.map((r) => ({
        recordId: String(r.record_id),
        sheetId: String(r.sheet_id),
        data: normalizeJson(r.data),
        originalVersion: Number(r.original_version ?? 1),
        createdBy: typeof r.created_by === 'string' ? r.created_by : null,
        deletedBy: typeof r.deleted_by === 'string' ? r.deleted_by : null,
        deletedAt: r.deleted_at instanceof Date ? r.deleted_at.toISOString() : String(r.deleted_at ?? ''),
        ...(typeof r.delete_revision_id === 'string' && recoverableAnchors.has(r.delete_revision_id)
          ? { inboundEdgesRecoverable: true as const }
          : {}),
        ...(restoreBlocks.has(String(r.record_id)) ? { restoreBlocked: restoreBlocks.get(String(r.record_id))! } : {}),
      }))
      return { records, total }
    } catch (err) {
      if (isUndefinedTableError(err, 'meta_records_trash')) return { records: [], total: 0 }
      throw err
    }
  }

  // #15 recycle bin — restore the most-recently-deleted trash row for a record id back into meta_records.
  // Rejects (409) if the id is currently occupied (conservative default: never overwrite a live record).
  async restoreRecord(input: {
    recordId: string
    actorId: string | null
    access: ResolvedRequestAccess
    resolveSheetAccess: RecordDeleteInput['resolveSheetAccess']
  }): Promise<{ recordId: string; sheetId: string; inbound?: InboundReplayResult & { recoverable: boolean } }> {
    const { recordId, actorId, access, resolveSheetAccess } = input
    // 4c-3: SELECT * so the read is schema-tolerant — on a pre-migration DB `delete_revision_id`
    // is simply absent (→ undefined → no inbound replay, honest), instead of a 42703 failure.
    const orgId = fenceOrgOf(access)
    const trashRes = await this.pool
      .query(
        `SELECT * FROM meta_records_trash WHERE record_id = $1${orgId === undefined ? '' : ' AND sheet_id IN (SELECT s.id FROM meta_sheets s JOIN meta_bases b ON b.id = s.base_id WHERE b.org_id = $2)'} ORDER BY deleted_at DESC LIMIT 1`,
        orgId === undefined ? [recordId] : [recordId, orgId],
      )
      .catch((err: unknown) => {
        if (isUndefinedTableError(err, 'meta_records_trash')) return { rows: [] as Array<Record<string, unknown>> }
        throw err
      })
    if (trashRes.rows.length === 0) {
      throw new RecordNotFoundError(`No deleted record to restore: ${recordId}`)
    }
    const trashRow = trashRes.rows[0] as Record<string, unknown>
    const sheetId = String(trashRow.sheet_id)
    const { capabilities, sheetScope } = await resolveSheetAccess(sheetId)
    if (!capabilities.canDeleteRecord) {
      throw new RecordPermissionError('Insufficient permissions to restore records')
    }
    const trashPk = String(trashRow.id)
    const createdBy = typeof trashRow.created_by === 'string' ? trashRow.created_by : null
    // Row policy: under write-own, deleteRecord only allowed deleting own rows, so restore must match —
    // a write-own user must not resurrect another user's trash row (canDeleteRecord alone is true for them).
    if (!ensureRecordWriteAllowed(capabilities, sheetScope, access, createdBy, 'delete')) {
      throw new RecordPermissionError('Insufficient permissions to restore this record')
    }
    const originalCreatedAt = (trashRow.original_created_at as Date | string | null) ?? null
    const originalUpdatedAt = (trashRow.original_updated_at as Date | string | null) ?? null

    // Orphan guard: refuse to resurrect into a sheet that no longer exists. Sheet delete is a hard delete
    // and meta_records_trash has no FK to meta_sheets, so a trash row can outlive its sheet's cascade.
    const sheetAlive = await this.pool.query('SELECT 1 FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL', [sheetId])
    if (sheetAlive.rows.length === 0) {
      throw new RecordRestoreConflictError(`Cannot restore: sheet no longer exists: ${sheetId}`)
    }

    // Outbound links: deleteRecord dropped this record's meta_links rows, but the snapshot still carries the
    // link-field arrays (createRecord writes them into data). Rebuild meta_links on restore so link values
    // aren't silently empty on read (loadLinkValuesByRecord reads from meta_links, not data).
    const sheetFields = await loadFieldsForSheet(this.pool.query.bind(this.pool), sheetId)
    // Mirror-read-only hardening (C2/I-1): replay only WRITABLE (forward) links — never the mirror side of a
    // twoWay link (`isFieldAlwaysReadOnly` ⇒ `mirrorOf`). The spine invariant (mirror never owns a meta_links row)
    // must not depend on snapshot hygiene; an explicit skip makes it structural.
    const linkFieldIds = sheetFields.filter((f) => f.type === 'link' && !isFieldAlwaysReadOnly(f)).map((f) => f.id)
    const attachmentFieldIds = sheetFields.filter((f) => f.type === 'attachment').map((f) => f.id)

    let inboundOut: (InboundReplayResult & { recoverable: boolean }) | undefined
    const inboundEnabled = isRecordUndeleteInboundEnabled()
    const readStored = async (query: ObjectOrgQuery, data: unknown) => {
      const { values: [cells], live } = await withoutUnknownLinks(query, sheetId, [normalizeJson(data)], recordId)
      const outboundTargets = linkFieldIds
        .map((fieldId) => ({ fieldId, recordIds: normalizeLinkIds(cells[fieldId]).filter((id) => !live || live.has(id)) }))
        .filter(({ recordIds }) => recordIds.length > 0)
      return { cells, outboundTargets }
    }
    const { cells: snapshot, outboundTargets } = await readStored(this.pool.query.bind(this.pool), trashRow.data)
    const restoreLinkFencePlan = await prepareRecordLinkRestoreFencePlan(
      this.pool.query.bind(this.pool),
      {
        sourceSheetId: sheetId,
        deleteRevisionId: inboundEnabled && typeof trashRow.delete_revision_id === 'string'
          ? trashRow.delete_revision_id
          : null,
        candidateFieldIds: Object.keys(snapshot),
        outboundTargets,
      },
    ).catch((error: unknown) => {
      if (error instanceof RecordLinkFencePlanChangedError) {
        throw new RecordRestoreConflictError('Cannot restore: linked records changed concurrently; retry')
      }
      throw error
    })
    // P1#2 REPLACE — build the restored(created)-event payload ONCE (stable `_eventId`) so the same-txn durable
    // enqueue (flag ON, inside the txn) and the legacy post-commit emit (flag OFF) carry the same identity.
    const restoredEventPayload = withAutomationEventId({ sheetId, recordId, actorId })
    await this.pool.transaction(async ({ query }) => {
      // W0-1 L4 (canonical fence): fence FIRST, then refuse if a recovery holds a durable block. No-op &
      // byte-identical when MULTITABLE_ENABLE_WRITER_FENCE is off.
      try {
        if (restoreLinkFencePlan) await enterRecordLinkRestoreFencePlan(query, restoreLinkFencePlan)
        else await fenceWriterEntry(query, sheetId)
      } catch (error) {
        if (error instanceof RecordLinkFencePlanChangedError) {
          throw new RecordRestoreConflictError('Cannot restore: linked records changed concurrently; retry')
        }
        throw error
      }
      // W0-1 L6-a: mint the sealed operation after the fence; inert ⇒ byte-identical to L4cov.
      const op = await mintOperation(query, sheetId)
      // 4c-3 C4: the trash row is re-read FOR UPDATE inside the txn — two concurrent restores of the
      // same record serialize here; the loser sees the row gone (winner deleted it on success) and
      // gets a clean 409 instead of racing to a duplicate insert / double replay.
      const locked = await query('SELECT * FROM meta_records_trash WHERE id = $1 FOR UPDATE', [trashPk])
      if ((locked.rows as unknown[]).length === 0) {
        throw new RecordRestoreConflictError(`Record already restored by a concurrent request: ${recordId}`)
      }
      const lockedRow = locked.rows[0] as Record<string, unknown>
      const deleteRevisionId = typeof lockedRow.delete_revision_id === 'string' ? lockedRow.delete_revision_id : null
      if (restoreLinkFencePlan) {
        try {
          assertRecordLinkRestoreTrashStateCurrent(restoreLinkFencePlan, {
            deleteRevisionId: inboundEnabled ? deleteRevisionId : null,
            outboundTargets: (await readStored(query, lockedRow.data)).outboundTargets,
          })
        } catch (error) {
          if (error instanceof RecordLinkFencePlanChangedError) {
            throw new RecordRestoreConflictError('Cannot restore: linked records changed concurrently; retry')
          }
          throw error
        }
      }
      // R-66 (plm-row-delete-guard.ts): on a stock-preparation template sheet a deleted PLM row comes back from the
      // next pull as a NEW row with the same key, so restoring it while that live row exists makes two rows per key
      // and holds every later plan (duplicate_existing_key). Refused then, and when the key column cannot be
      // resolved (fail closed — the trash row stays, nothing is lost); a key no live row holds is restored. Inside
      // the fenced transaction, after the trash row is locked, so the check and the INSERT see one state. No admin
      // branch.
      const plmRestoreRefusal = await findPlmRowRestoreRefusal(
        query,
        sheetId,
        await loadPlmRowSheetProfile(query, sheetId, sheetFields),
        snapshot,
      )
      if (plmRestoreRefusal) throw new PlmRowRestoreRefusedError(plmRestoreRefusal)
      const occupied = await query('SELECT 1 FROM meta_records WHERE id = $1 FOR UPDATE', [recordId])
      if (occupied.rows.length > 0) {
        throw new RecordRestoreConflictError(`Record id is occupied, cannot restore: ${recordId}`)
      }
      // The version of a record only ever goes up, across a delete and a restore too: the row comes
      // back one above the version it was deleted at, which the trash row carries. A writer that
      // still holds a version from before the delete can then never match the restored row again.
      // A trash row that does not say which version the record was deleted at is not restored:
      // starting over at a low version would bring back versions the record has already used.
      const deletedAtVersion = Number(lockedRow.original_version)
      if (!Number.isInteger(deletedAtVersion) || deletedAtVersion < 1) {
        throw new RecordRestoreConflictError(`Record cannot be restored, the version it was deleted at is not recorded: ${recordId}`)
      }
      const { fields: snapshotFields, live: liveTargets } = await assertLinkValueReferences(query, sheetId, [snapshot], linkFieldIds, recordId, [snapshot])
      await assertPersonCells(query, sheetId, [{ data: snapshot }], snapshotFields)
      const restoreAtVersion = deletedAtVersion + 1
      let inserted: { rows: Array<{ version?: number }> }
      try {
        // revision-emitted: trash restore — recordRecordRevision(action:'create', source:'rest') below.
        inserted = await query(
          `INSERT INTO meta_records (id, sheet_id, data, version, created_by, modified_by, created_at, updated_at)
           VALUES ($1, $2, $3::jsonb, $8, $4, $5, COALESCE($6, now()), COALESCE($7, now()))
           RETURNING version`,
          [recordId, sheetId, JSON.stringify(snapshot), createdBy, actorId, originalCreatedAt, originalUpdatedAt, restoreAtVersion],
        )
      } catch (err) {
        // TOCTOU: a concurrent create/restore can take the id between the FOR UPDATE check and this INSERT.
        // The PK still blocks it; map unique_violation to a clean 409 instead of letting a raw 23505 → 500.
        if (isUniqueViolation(err)) {
          throw new RecordRestoreConflictError(`Record id is occupied, cannot restore: ${recordId}`)
        }
        throw err
      }
      // The row lists its files again, and they are held until the commit so that a removal from another record
      // cannot decide in between that no record lists them (holdListedAttachments). A file that is gone already
      // does not stop the restore: the row comes back as it was deleted.
      await holdListedAttachments({
        query,
        sheetId,
        attachmentIdsByField: attachmentFieldIds.map((fieldId) => [fieldId, normalizeAttachmentIdsShared(snapshot[fieldId])] as const),
      })
      if (restoreLinkFencePlan) {
        try {
          await assertRecordLinkRestoreTargetsLive(query, restoreLinkFencePlan)
        } catch (error) {
          if (error instanceof RecordLinkFencePlanChangedError) {
            throw new RecordRestoreConflictError('Cannot restore: linked records changed concurrently; retry')
          }
          throw error
        }
      }
      // Rebuild outbound meta_links from the restored snapshot (same insert shape as create/patch).
      for (const fieldId of linkFieldIds) {
        for (const foreignId of normalizeLinkIds(snapshot[fieldId])) {
          // Keep the historical cell, but never create an edge that could wake up on another sheet's restore.
          if (liveTargets && !liveTargets.has(foreignId)) continue
          try {
            await query(
              `INSERT INTO meta_links (id, field_id, record_id, foreign_record_id)
               VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
              [`lnk_${randomUUID()}`.slice(0, 50), fieldId, recordId, foreignId],
            )
          } catch (error) {
            if (isRetryableLiveLinkDatabaseConflict(error)) {
              throw new RecordRestoreConflictError('Cannot restore: linked records changed concurrently; retry')
            }
            throw error
          }
        }
      }
      // 4c-3: inbound-edge replay — MUST run after the outbound loop above (the NOT EXISTS guard
      // must see outbound-inserted rows so a self-link is not doubled). Flag default OFF (C7):
      // off ⇒ this whole block is skipped and restore behaves byte-identically to today.
      // C1 forward-only: a NULL anchor (pre-migration trash row) or an anchor with no tombstones
      // (capture flag was off at delete time, or retention removed them) ⇒ zero replay +
      // recoverable=false — reported honestly, never reconstructed from heuristics.
      if (inboundEnabled) {
        if (deleteRevisionId) {
          try {
            const replay = await replayInboundLinks(
              query,
              deleteRevisionId,
              restoreLinkFencePlan
                ? { allowedParticipantSheetIds: restoreLinkFencePlan.participantSheetIds }
                : undefined,
            )
            inboundOut = { ...replay, recoverable: replay.total > 0 }
          } catch (error) {
            if (isRetryableLiveLinkDatabaseConflict(error)) {
              throw new RecordRestoreConflictError('Cannot restore: an inbound linked record was deleted concurrently')
            }
            throw error
          }
        } else {
          inboundOut = { replayed: 0, skipped: { neighborGone: 0, fieldGone: 0, fieldNotLink: 0, fieldMirror: 0, neighborDeclined: 0, alreadyPresent: 0 }, total: 0, recoverable: false }
        }
      }
      const restoredVersion = Number((inserted.rows[0] as { version?: number } | undefined)?.version ?? restoreAtVersion)
      await recordRecordRevision(query, {
        sheetId,
        recordId,
        version: restoredVersion,
        action: 'create',
        source: 'rest',
        actorId,
        changedFieldIds: Object.keys(snapshot),
        patch: snapshot,
        snapshot,
        ledger: op,
      })
      await query('DELETE FROM meta_records_trash WHERE id = $1', [trashPk])
      // W0-1 L6-a: seal the operation LAST. No-op when inert.
      await sealOperation(query, op)
      // P1#2 REPLACE: same-transaction durable enqueue on the SUCCESS path (flag ON) — atomic with the restore
      // INSERT + revision + trash-row delete above (a restore-conflict throw rolls back and enqueues nothing).
      // Flag OFF ⇒ no-op (the legacy emit below fires instead).
      await enqueueRecordEventIfDurable(asProducerTrx(query), 'multitable.record.created', restoredEventPayload)
    })

    publishMultitableSheetRealtime({
      spreadsheetId: sheetId,
      actorId,
      source: 'multitable',
      kind: 'record-created',
      recordId,
      recordIds: [recordId],
    })
    // P1#2 REPLACE: flag OFF ⇒ legacy post-commit emit (byte-identical); flag ON ⇒ SUPPRESSED (the same-txn
    // enqueue above is the delivery path).
    emitRecordEventIfLegacy(this.eventBus, 'multitable.record.created', restoredEventPayload)

    return { recordId, sheetId, ...(inboundOut ? { inbound: inboundOut } : {}) }
  }

  async patchRecord(input: RecordPatchInput): Promise<RecordPatchResult> {
    const { recordId, sheetId, data, expectedVersion, access, capabilities, sheetScope } = input

    if (!capabilities.canEditRecord) {
      throw new RecordPermissionError('Insufficient permissions')
    }
    const patchActorId = input.actorId ?? access.userId ?? null
    const linkWriterFencePlan = await prepareLinkWriterFencePlan(
      this.pool.query.bind(this.pool),
      sheetId,
      Object.keys(data),
    )

    const fieldRows = await loadSheetFieldRows(this.pool.query.bind(this.pool), sheetId)
    const patchDefinitionRows = this.patchRecalcHook ? fieldRows.map(snapshotSheetFieldDefinition) : []
    const fields = fieldRows.map(serializeFieldRow)
    if (fields.length === 0) {
      throw new RecordNotFoundError(`Sheet not found: ${sheetId}`)
    }

    const fieldById = buildFieldMutationGuardMap(fields)
    if (linkWriterFencePlan) {
      assertLinkWriterFencePlanMatchesFieldGuards(linkWriterFencePlan, fieldById)
    }
    const fieldErrors: Record<string, string> = {}
    const patch: Record<string, unknown> = {}
    const linkUpdates = new Map<string, { ids: string[]; cfg: LinkFieldConfig }>()
    // Attachment fields as stored; the writer's own draft uploads among them are bound in the write's transaction.
    const attachmentWrites = new Map<string, string[]>()

    // Native person (人员): #16 per-field allowed-assignee resolver (sheet members ∩ the field's
    // restrictToMemberGroupIds) — shared with RecordWriteService so REST patch enforces the group
    // restriction identically (not sheet-member-only).
    const resolvePersonAllowed = createPersonMemberResolver(this.pool.query.bind(this.pool), sheetId)
    const personRestrictByFieldId = new Map<string, string[]>()
    for (const f of fields) {
      if (f.type !== 'person') continue
      const ids = personRestrictGroupIds(f)
      if (f.id && ids.length > 0) personRestrictByFieldId.set(f.id, ids)
    }

    for (const [fieldId, value] of Object.entries(data)) {
      const field = fieldById.get(fieldId)
      if (!field) {
        fieldErrors[fieldId] = 'Unknown field'
        continue
      }
      if (field.hidden) {
        fieldErrors[fieldId] = 'Field is hidden'
        continue
      }
      if (field.readOnly === true || field.type === 'lookup' || field.type === 'rollup') {
        fieldErrors[fieldId] = 'Field is readonly'
        continue
      }
      const inputError = cellInputError(field.type, value)
      if (inputError) {
        fieldErrors[fieldId] = inputError
        continue
      }
      if (field.type === 'person') {
        try {
          patch[fieldId] = isMultiOrgStrict()
            ? normalizePersonValue(value, fieldId, isPersonSingleRecord(field.property))
            : validatePersonValue(value, fieldId, await resolvePersonAllowed(personRestrictByFieldId.get(fieldId) ?? []), isPersonSingleRecord(field.property))
        } catch (error) {
          fieldErrors[fieldId] = error instanceof Error ? error.message : String(error)
        }
        continue
      }
      if (field.type === 'select') {
        const verdict = classifySelectCellValue(value, field.options ?? [])
        if (verdict === 'not_string') {
          fieldErrors[fieldId] = 'Select value must be a string'
          continue
        }
        if (verdict === 'not_in_options') {
          fieldErrors[fieldId] = 'Invalid select option'
          continue
        }
      }
      if (field.type === 'multiSelect') {
        try {
          patch[fieldId] = normalizeMultiSelectValue(value, fieldId, field.options ?? [])
        } catch (error) {
          fieldErrors[fieldId] = error instanceof Error ? error.message : String(error)
        }
        continue
      }
      if (field.type === 'link') {
        if (!field.link) {
          fieldErrors[fieldId] = 'Link field is missing foreign sheet configuration'
          continue
        }
        const ids = normalizeLinkIds(value)
        if (field.link.limitSingleRecord && ids.length > 1) {
          fieldErrors[fieldId] = 'Only one linked record is allowed'
          continue
        }
        const tooLong = ids.find((id) => id.length > 50)
        if (tooLong) {
          fieldErrors[fieldId] = `Link id too long: ${tooLong}`
          continue
        }
        if (ids.length > 0) {
          const exists = await loadLinkTargetRows(this.pool.query.bind(this.pool), field.link.foreignSheetId, ids, access)
          const found = new Set(
            (exists.rows as Array<Record<string, unknown>>)
              .map((row) => (typeof row.id === 'string' ? row.id : ''))
              .filter((id) => id.length > 0),
          )
          const missing = ids.filter((id) => !found.has(id))
          refuseMissingLinkTargets(missing)
          if (missing.length > 0) {
            fieldErrors[fieldId] = `Linked record not found: ${missing.join(', ')}`
            continue
          }
        }
        patch[fieldId] = ids
        linkUpdates.set(fieldId, { ids, cfg: field.link })
        continue
      }
      if (field.type === 'attachment') {
        const ids = normalizeAttachmentIdsShared(value)
        const tooLong = ids.find((id) => id.length > 100)
        if (tooLong) {
          fieldErrors[fieldId] = `Attachment id too long: ${tooLong}`
          continue
        }
        const attachmentError = await ensureAttachmentIdsExistShared({
          query: this.pool.query.bind(this.pool),
          sheetId,
          fieldId,
          attachmentIds: ids,
        })
        if (attachmentError) {
          fieldErrors[fieldId] = attachmentError
          continue
        }
        patch[fieldId] = ids
        attachmentWrites.set(fieldId, ids)
        continue
      }
      if (field.type === 'formula') {
        if (typeof value !== 'string') {
          fieldErrors[fieldId] = 'Formula value must be a string'
          continue
        }
        if (value !== '' && !value.startsWith('=')) {
          fieldErrors[fieldId] = 'Formula must start with ='
          continue
        }
      }
      if (field.type === 'longText') {
        try {
          patch[fieldId] = validateLongTextValue(value, fieldId, field.property)
        } catch (error) {
          fieldErrors[fieldId] = error instanceof Error ? error.message : String(error)
        }
        continue
      }
      patch[fieldId] = value
    }

    if (Object.keys(fieldErrors).length > 0) {
      throw new RecordPatchFieldValidationError(fieldErrors)
    }

    const changesByRecord = new Map<string, Array<{ fieldId: string; value: unknown }>>([
      [recordId, Object.entries(data).map(([fieldId, value]) => ({ fieldId, value }))],
    ])
    const sameSheetLinkChangeFieldIds = collectSameSheetLinkChangeFieldIds({
      changesByRecord,
      fieldById,
      sheetId,
    })
    const hierarchyParentFieldIds = sameSheetLinkChangeFieldIds.size > 0
      ? await loadHierarchyParentFieldIds({
          query: this.pool.query.bind(this.pool),
          sheetId,
          fields,
        })
      : new Set<string>()
    const guardedHierarchyParentFieldIds = new Set(
      [...sameSheetLinkChangeFieldIds].filter((fieldId) => hierarchyParentFieldIds.has(fieldId)),
    )
    const hierarchyParentOverridesByField = guardedHierarchyParentFieldIds.size > 0
      ? buildHierarchyParentOverridesByField({
          changesByRecord,
          hierarchyParentFieldIds: guardedHierarchyParentFieldIds,
          normalizeLinkIds,
        })
      : new Map<string, Map<string, string[]>>()

    let nextVersion = 1
    let pendingSubscriberNotification: NotifyRecordSubscribersInput | null = null
    // P1#2 REPLACE — build the updated-event payload ONCE (stable `_eventId`) so the same-txn durable enqueue
    // (flag ON, inside the txn) and the legacy post-commit emit (flag OFF) carry the same event identity.
    // `data` holds the SAME `patch` reference the legacy emit passed (fully populated above, pre-txn);
    // `actorId` is the same `access.userId ?? 'system'` expression the legacy emit used.
    const updatedEventPayload = withAutomationEventId({
      sheetId,
      recordId,
      data: patch,
      actorId: access.userId ?? 'system',
    })
    const committedOwners = await this.pool.transaction(async ({ query }) => {
      const owners: YjsRecordIncarnation[] = []
      // W0-1 L4 (canonical fence): fence FIRST, then refuse if a recovery holds a durable block. No-op &
      // byte-identical when MULTITABLE_ENABLE_WRITER_FENCE is off.
      if (linkWriterFencePlan) {
        await enterLinkWriterFencePlan(query, linkWriterFencePlan)
        for (const [fieldId, { ids, cfg }] of linkUpdates.entries()) {
          if (ids.length === 0) continue
          const exists = await loadLinkTargetRows(query, cfg.foreignSheetId, ids, access)
          const found = new Set(
            (exists.rows as Array<Record<string, unknown>>)
              .map((row) => (typeof row.id === 'string' ? row.id : ''))
              .filter((id) => id.length > 0),
          )
          refuseMissingLinkTargets(ids.filter((id) => !found.has(id)))
          if (ids.some((id) => !found.has(id))) {
            throw new RecordPatchFieldValidationError({ [fieldId]: 'Linked record not found' })
          }
        }
      } else {
        await fenceWriterEntry(query, sheetId)
      }
      // Field retype slice 3a (ADR §3.11 row 4, REST + OAPI single-record PATCH): `fieldById` was loaded through
      // the pool BEFORE this transaction and the patch was validated against it. Re-read the touched fields FOR
      // SHARE and refuse 409 FIELD_SCHEMA_CHANGED on drift. No query unless the conversion flag AND the writer fence are both on.
      await assertFieldSchemaUnchangedAfterFence(query, sheetId, fieldById, Object.keys(data))
      // W0-1 L6-a: mint the sealed operation after the fence; inert ⇒ byte-identical to L4cov.
      const op = await mintOperation(query, sheetId)
      const currentRes = await query(
        'SELECT id, version, data, created_by, locked, locked_by FROM meta_records WHERE id = $1 AND sheet_id = $2 FOR UPDATE',
        [recordId, sheetId],
      )
      if (currentRes.rows.length === 0) {
        throw new RecordNotFoundError(`Record not found: ${recordId}`)
      }
      const currentRow = currentRes.rows[0] as Record<string, unknown>
      if (!ensureRecordWriteAllowed(
        capabilities,
        sheetScope,
        access,
        typeof currentRow.created_by === 'string' ? currentRow.created_by : null,
        'edit',
      )) {
        throw new RecordPermissionError('Record editing is not allowed for this row')
      }
      // Record-lock guard (decision d/e): a locked record is read-only unless the actor is the locker
      // or owner. No silent admin bypass — an admin must explicitly unlock first. Routed through the
      // ONE shared rule (`ensureRecordNotLocked`) so every mutation path enforces it identically.
      ensureRecordNotLocked(patchActorId, currentRow, () => new RecordPermissionError('Record is locked'))

      const serverVersion = Number(currentRow.version ?? 1)
      if (typeof expectedVersion === 'number' && expectedVersion !== serverVersion) {
        throw new VersionConflictError(recordId, serverVersion)
      }
      const previousData = normalizeJson(currentRow.data)

      for (const [fieldId, { ids, cfg }] of linkUpdates.entries()) {
        if (ids.length === 0 || !guardedHierarchyParentFieldIds.has(fieldId) || cfg.foreignSheetId !== sheetId) {
          continue
        }
        try {
          await assertNoHierarchyParentCycle({
            query,
            sheetId,
            recordId,
            fieldId,
            parentRecordIds: ids,
            parentOverridesByRecord: hierarchyParentOverridesByField.get(fieldId) ?? new Map(),
            normalizeLinkIds,
          })
        } catch (error) {
          if (error instanceof HierarchyCycleError) {
            throw new RecordValidationError(error.message, error.code)
          }
          throw error
        }
      }

      if (Object.keys(patch).length > 0) {
        const { fields: writtenFields } = await assertLinkValueReferences(query, sheetId, [patch], linkUpdates.keys())
        await assertPersonCells(query, sheetId, [{ data: patch, previous: previousData }], writtenFields, createPersonMemberResolver(query, sheetId))
        // lock-guarded: single PATCH — ensureRecordNotLocked enforced above in this txn.
        // revision-emitted: REST patchRecord — recordRecordRevision(action:'update') below, same txn.
        const updateRes = await query(
          `UPDATE meta_records
           SET data = data || $1::jsonb, updated_at = now(), version = version + 1, modified_by = $4
           WHERE id = $2 AND sheet_id = $3
           RETURNING version, yjs_incarnation`,
          [JSON.stringify(patch), recordId, sheetId, patchActorId],
        )
        const row = updateRes.rows[0] as { version: number; yjs_incarnation: string | null } | undefined
        if (!row) throw new RecordNotFoundError(`Record not found: ${recordId}`)
        nextVersion = Number(row.version)
        const owner = { recordId, incarnation: row.yjs_incarnation, retired: true }
        owners.push(owner)
        if (this.postCommitHooks.length) await retireYjsRecordDocuments(query, [owner])
        const revisionId = await recordRecordRevision(query, {
          sheetId,
          recordId,
          version: nextVersion,
          action: 'update',
          source: 'rest',
          actorId: patchActorId,
          changedFieldIds: Object.keys(patch),
          patch,
          snapshot: { ...previousData, ...patch },
          ledger: op,
        })
        pendingSubscriberNotification = {
          sheetId,
          recordId,
          eventType: 'record.updated',
          actorId: patchActorId,
          revisionId,
        }
      } else {
        nextVersion = serverVersion
        if (this.postCommitHooks.length) owners.push(...await readYjsRecordOwners(query, [recordId]))
      }

      // Bidirectional / mirror links (design 2026-06-14 §4): same as the create path above — the mirror
      // realtime invalidation fan-out is `/patch`-only (the grid's write path), matching the existing
      // FOL-1 precedent. The reverse READ stays correct here; only the single-record realtime push is deferred.
      for (const [fieldId, { ids }] of linkUpdates.entries()) {
        const currentLinks = await query(
          'SELECT foreign_record_id FROM meta_links WHERE field_id = $1 AND record_id = $2',
          [fieldId, recordId],
        )
        const existingIds = (currentLinks.rows as Array<Record<string, unknown>>).map((row) => String(row.foreign_record_id))
        const existing = new Set(existingIds)
        const next = new Set(ids)
        const toDelete = existingIds.filter((id) => !next.has(id))
        const toInsert = ids.filter((id) => !existing.has(id))

        if (toDelete.length > 0) {
          await query(
            'DELETE FROM meta_links WHERE field_id = $1 AND record_id = $2 AND foreign_record_id = ANY($3::text[])',
            [fieldId, recordId, toDelete],
          )
        }
        for (const foreignId of toInsert) {
          try {
            await query(
              `INSERT INTO meta_links (id, field_id, record_id, foreign_record_id)
               VALUES ($1, $2, $3, $4)
               ON CONFLICT DO NOTHING`,
              [`lnk_${randomUUID()}`.slice(0, 50), fieldId, recordId, foreignId],
            )
          } catch (error) {
            if (isRetryableLiveLinkDatabaseConflict(error)) {
              throw new RecordValidationError('Linked records changed concurrently; retry the write')
            }
            throw error
          }
        }
        if (ids.length === 0) {
          await query('DELETE FROM meta_links WHERE field_id = $1 AND record_id = $2', [fieldId, recordId])
        }
      }

      // The files listed are held until this write commits, and one removed since it was checked (before this
      // transaction) is refused: see createRecord and holdListedAttachments.
      const goneAttachment = await holdListedAttachmentsOrError({ query, sheetId, attachmentIdsByField: attachmentWrites })
      if (goneAttachment) {
        throw new RecordPatchFieldValidationError({ [goneAttachment.fieldId]: goneAttachment.message })
      }

      // The writer's own draft uploads (stored with no record) written into this record are bound to it, so the
      // draft sweep does not delete them (bindOwnDraftAttachments).
      for (const [fieldId, ids] of attachmentWrites.entries()) {
        await bindOwnDraftAttachments({ query, sheetId, recordId, fieldId, attachmentIds: ids, actorId: patchActorId })
      }

      // OAPI-2a §6: committed token-write audit INSIDE the patch txn (fail-closed); fires on a successful
      // PATCH whether or not fields changed. No-op for session (no oapiAudit).
      if (input.oapiAudit) {
        await insertCommittedAuditInTxn(query, input.oapiAudit, { recordIds: [recordId] })
      }

      // W0-1 L6-a: seal the operation LAST. No-op when inert OR when the patch had no field change (a
      // no-op patch emits no revision ⇒ zero-event operation ⇒ not an executable anchor, so no endpoint).
      await sealOperation(query, op)
      // P1#2 REPLACE: same-transaction durable enqueue on the SUCCESS path (flag ON) — atomic with the UPDATE +
      // revision above (a version-conflict/permission throw rolls back and enqueues nothing). Fires even for a
      // zero-field patch, mirroring the legacy emit (which fired unconditionally post-commit). Flag OFF ⇒ no-op.
      await enqueueRecordEventIfDurable(asProducerTrx(query), 'multitable.record.updated', updatedEventPayload)
      return owners
    })

    if (pendingSubscriberNotification) {
      await notifyRecordSubscribersBestEffort(
        this.pool.query.bind(this.pool),
        pendingSubscriberNotification,
        'record-service',
      )
    }

    if (this.postCommitHooks.length > 0) {
      const context: RecordPostCommitContext = {
        recordIds: [recordId],
        committedOwners,
        sheetId,
        actorId: access.userId ?? 'system',
        source: 'rest',
      }
      for (const hook of this.postCommitHooks) {
        try {
          await hook(context)
        } catch {
          console.error(
            '[record-service] Post-commit hook failed — downstream state may be stale until the next successful sync'
          )
        }
      }
    }

    const actorId = access.userId ?? 'system'
    const changedFieldIds = Object.keys(patch)
    let derived: Awaited<ReturnType<PatchRecalcHook>> = { formulaData: {}, relatedRecords: [] }
    if (this.patchRecalcHook && changedFieldIds.length > 0) {
      const skipped = { count: 0 }
      try {
        derived = await this.patchRecalcHook(this.pool.query.bind(this.pool), sheetId, recordId, changedFieldIds, fields, patchDefinitionRows, skipped)
      } catch {
        console.error('[record-service] Formula recalculation failed')
      } finally {
        if (skipped.count) console.warn('[record-service] Skipped derived writes after a concurrent change', skipped)
      }
    }

    const affectedBySheet = new Map<string, { recordIds: Set<string>; fieldIds: Set<string> }>()
    for (const related of derived.relatedRecords) {
      if (related.affectedFieldIds.length === 0) continue
      let group = affectedBySheet.get(related.sheetId)
      if (!group) {
        group = { recordIds: new Set(), fieldIds: new Set() }
        affectedBySheet.set(related.sheetId, group)
      }
      group.recordIds.add(related.recordId)
      for (const fieldId of related.affectedFieldIds) group.fieldIds.add(fieldId)
    }
    for (const [relatedSheetId, group] of affectedBySheet) {
      const context: RecordPostCommitContext = {
        sheetId: relatedSheetId,
        recordIds: [...group.recordIds],
        committedOwners: committedOwners.filter((owner) => group.recordIds.has(owner.recordId)),
        actorId,
        source: 'rest',
      }
      for (const hook of this.postCommitHooks) {
        try {
          await hook(context)
        } catch {
          console.error('[record-service] Post-commit hook failed for related records')
        }
      }
    }

    const formulaIds = Object.keys(derived.formulaData)
    publishMultitableSheetRealtime({
      spreadsheetId: sheetId,
      actorId,
      source: 'multitable',
      kind: 'record-updated',
      recordId,
      recordIds: [recordId],
      fieldIds: formulaIds.length ? [...new Set([...changedFieldIds, ...formulaIds])] : changedFieldIds,
      recordPatches: [{
        recordId,
        version: nextVersion,
        patch: formulaIds.length ? { ...patch, ...derived.formulaData } : patch,
      }],
    })
    // The single-record response omits dependants, so the editor's tabs also need to refetch them.
    for (const [relatedSheetId, group] of affectedBySheet) {
      publishMultitableSheetRealtime({
        spreadsheetId: relatedSheetId,
        source: 'multitable',
        kind: 'record-updated',
        recordIds: [...group.recordIds],
        fieldIds: [...group.fieldIds],
      })
    }
    // P1#2 REPLACE: flag OFF ⇒ legacy post-commit emit (byte-identical — the payload's actorId is the same
    // `access.userId ?? 'system'` value); flag ON ⇒ SUPPRESSED (the same-txn enqueue above is the delivery path).
    emitRecordEventIfLegacy(this.eventBus, 'multitable.record.updated', updatedEventPayload)

    return {
      recordId,
      sheetId,
      version: nextVersion,
      fields,
      patch,
    }
  }
}
