/**
 * RecordWriteService — shared write-path for multitable record mutations.
 *
 * Extracts the 6-step record-patch pipeline from the PATCH route handler
 * in `univer-meta.ts` so that both REST and the future Yjs CRDT bridge
 * can share the same transactional write semantics.
 *
 * Steps:
 * 1. DB transaction (SELECT FOR UPDATE → version check → field-type handling → data || patch::jsonb → link mutation → version++)
 * 2. Hydrate lookup/rollup values and materialize source formulas
 * 3. Related record recomputation (cross-sheet dependent lookup/rollup)
 * 4. Link/attachment summary rebuild
 * 5. Realtime broadcast
 * 6. EventBus emit (webhook/automation trigger)
 */

import { randomUUID } from 'crypto'
import type { EventBus } from '../integration/events/event-bus'
import { withAutomationEventId } from './automation-event-dedup'
import { enqueueRecordEventIfDurable, emitRecordEventIfLegacy } from './automation-producer-emit'
import type { TransactionalQueryable } from './pg-transaction-guard'
import { readYjsRecordOwners, retireYjsRecordDocuments, type YjsRecordIncarnation } from '../collab/yjs-record-incarnation'
import { publishMultitableSheetRealtime } from './realtime-publish'
import {
  createYjsInvalidationPostCommitHook,
  type RecordPostCommitContext,
  type RecordPostCommitHook,
  type YjsInvalidator,
} from './post-commit-hooks'
import { BATCH1_FIELD_TYPES, classifySelectCellValue, coerceBatch1Value, isPersonSingleRecord, normalizeMultiSelectValue, validateLongTextValue, validatePersonValue } from './field-codecs'
import { cellInputError, normalizeCheckboxInput } from './cell-input'
import { createPersonMemberResolver, personRestrictGroupIds } from './person-field-restriction'
import { fieldHumanWriteLockKind, humanWriteLockRefusalCode } from './human-write-lock'
import {
  HierarchyCycleError,
  assertNoHierarchyParentCycle,
  buildHierarchyParentOverridesByField,
  collectSameSheetLinkChangeFieldIds,
  loadHierarchyParentFieldIds,
} from './hierarchy-cycle-guard'
import { recordRecordRevision } from './record-history-service'
import { readRecordVersionRange, type RecordVersionMarker, type RecordVersionRevision } from './record-version-range'
import { fenceWriterEntry } from './canonical-sheet-fence'
import type { PatchDerivedRead } from './derived-write-fence'
import type { PatchEditStage } from './patch-formula-edits'
import type { EditHandoff } from './patch-formula-journal'
import type { SheetFieldDefinition } from './loaders'
import { assertFieldSchemaUnchangedAfterFence } from './field-schema-fence-recheck'
import { mintOperation, sealOperation, OperationLedger } from './operation-ledger'
import {
  notifyRecordSubscribersBestEffort,
  type NotifyRecordSubscribersInput,
} from './record-subscription-service'
import { ensureRecordNotLocked } from './record-lock'
import { insertCommittedAuditInTxn, type OapiWriteAuditContext } from './oapi-write-audit'
import { isRetryableLiveLinkDatabaseConflict } from './live-link-projection-integrity'
import { bindOwnDraftAttachments, holdListedAttachmentsOrError } from './attachment-service'
import {
  assertLinkWriterFencePlanMatchesFieldGuards,
  enterLinkWriterFencePlan,
  prepareLinkWriterFencePlan,
} from './link-writer-fence'

// ---------------------------------------------------------------------------
// Shared types (mirrors the ones in univer-meta.ts to avoid coupling)
// ---------------------------------------------------------------------------

export type QueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount?: number | null }>

export type TransactionHandler<T> = (client: { query: QueryFn }) => Promise<T>

/** Minimal pool interface required by the service. */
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

export type UniverMetaField = {
  id: string
  name: string
  type:
    | 'string'
    | 'number'
    | 'boolean'
    | 'date'
    | 'dateTime'
    | 'formula'
    | 'select'
    | 'multiSelect'
    | 'link'
    | 'person'
    | 'lookup'
    | 'rollup'
    | 'attachment'
    | 'currency'
    | 'percent'
    | 'rating'
    | 'duration'
    | 'url'
    | 'email'
    | 'phone'
    | 'barcode'
    | 'qrcode'
    | 'location'
    | 'longText'
    | 'autoNumber'
    | 'createdTime'
    | 'modifiedTime'
    | 'createdBy'
    | 'modifiedBy'
    | 'button'
  options?: Array<{ value: string; color?: string }>
  order?: number
  property?: Record<string, unknown>
}

export type UniverMetaRecord = {
  id: string
  version: number
  data: Record<string, unknown>
  createdBy?: string | null
}

export type LinkFieldConfig = {
  foreignSheetId: string
  limitSingleRecord: boolean
  // Bidirectional / mirror links (design 2026-06-14). `twoWay` + `mirrorFieldId` on the forward side drive
  // the reverse-projection invalidation fan-out; `mirrorOf` marks the derived (read-only) side. See the
  // route-layer LinkFieldConfig (univer-meta.ts) for the full semantics — this is the write-service mirror.
  foreignBaseId?: string
  twoWay?: boolean
  mirrorFieldId?: string
  mirrorOf?: string
}

export type RelationalLinkField = { fieldId: string; cfg: LinkFieldConfig }

export type LinkedRecordSummary = {
  id: string
  display: string
}

export type MultitableAttachment = {
  id: string
  filename: string
  mimeType: string
  size: number
  url: string
  thumbnailUrl: string | null
  uploadedAt: string | null
}

// ---------------------------------------------------------------------------
// Error types (re-exported so callers don't need to import from univer-meta)
// ---------------------------------------------------------------------------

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
  constructor(
    message: string,
    public code: string = 'VALIDATION_ERROR',
  ) {
    super(message)
    this.name = 'RecordValidationError'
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

// ---------------------------------------------------------------------------
// Input / output types
// ---------------------------------------------------------------------------

export type RecordChange = {
  recordId?: string
  fieldId: string
  value: unknown
  expectedVersion?: number
  /**
   * Mutation op. Default (undefined) = 'set'. 'unset' removes the field key from
   * `meta_records.data` entirely (used by record-level version restore — Layer 1 —
   * to reproduce a prior version that did not have the field). For 'unset', `value`
   * is ignored. Removal is gated by the same writability rules as a set (not hidden,
   * not readOnly, not computed) and additionally forbidden for link/attachment types,
   * whose authoritative state lives outside `data`.
   */
  op?: 'set' | 'unset'
}

export type MultitableCapabilities = {
  canRead: boolean
  canCreateRecord: boolean
  canEditRecord: boolean
  canDeleteRecord: boolean
  canManageFields: boolean
  canManageSheetAccess: boolean
  canManageViews: boolean
  canComment: boolean
  canManageAutomation: boolean
  canExport: boolean
}

export type SheetPermissionScope = {
  hasAssignments: boolean
  canRead: boolean
  canWrite: boolean
  canWriteOwn: boolean
  canAdmin: boolean
}

export type AccessInfo = {
  userId: string
  permissions: string[]
  isAdminRole: boolean
}

export type FieldMutationGuard = {
  type: UniverMetaField['type']
  options?: string[]
  readOnly: boolean
  hidden: boolean
  link?: LinkFieldConfig | null
  /** Sanitized property for field types whose write path needs config. */
  property?: Record<string, unknown>
}

/**
 * What a record write made from a realtime record document does inside the write transaction.
 * Only the bridge of those documents supplies it.
 */
export interface RecordDocumentWriteHooks {
  /**
   * Runs once, after the writer fence and before any record row is locked. A throw gives the whole
   * write up: nothing of it is written.
   */
  beforeRecordLocks(query: QueryFn): Promise<void>
  /**
   * Asked when the version the write expects is not the version of the record, under the row lock
   * of the record, with everything that advanced the version in between. It answers at once and
   * reads nothing itself: `'merge'` lets the write go on, on the record as it is now; any other
   * answer gives the write up with the version conflict a caller without this would get.
   */
  onVersionMismatch?(facts: RecordVersionMismatchFacts): 'merge' | 'refuse'
}

/** What a write made from a realtime record document is told when the record has moved on. */
export interface RecordVersionMismatchFacts {
  recordId: string
  /** The version the write expected. */
  expectedVersion: number
  /** The version, the data and the lock of the record now, read under its row lock. */
  currentVersion: number
  currentData: Record<string, unknown>
  locked: boolean
  lockedBy: string | null
  createdBy: string | null
  /** Every version after the expected one up to the current one: what advanced it. */
  revisions: RecordVersionRevision[]
  markers: RecordVersionMarker[]
}

export interface RecordPatchInput {
  sheetId: string
  changesByRecord: Map<string, RecordChange[]>
  /** Grid PATCH only. Raw definitions before codec normalization, empty for a sheet
   * without source formulas (its dependents can still have formulas). */
  formulaDefinitions?: SheetFieldDefinition[]
  /** Only the ordinary grid routes supply a transactional recovery receipt. */
  formulaEdit?: PatchEditStage
  actorId: string | null
  fields: UniverMetaField[]
  /**
   * Echo / read-back field set ONLY (NOT the writable set). Callers pass the layer-2 ∧ layer-3 readable
   * fields (F3, #2106 §3 F3) so a field_permissions-denied value is never echoed. Write gating is `fieldById`.
   */
  visiblePropertyFields: UniverMetaField[]
  visiblePropertyFieldIds: Set<string>
  attachmentFields: UniverMetaField[]
  fieldById: Map<string, FieldMutationGuard>
  capabilities: MultitableCapabilities
  sheetScope?: SheetPermissionScope
  access: AccessInfo
  /** Explicit row grants, refreshed by preWriteGuard while holding row-authority locks.
   * Optional: existing callers retain their original sheet-level authorization checks. */
  recordPermissionScopes?: Awaited<ReturnType<typeof import('./permission-service').loadRecordPermissionScopeMap>>
  /**
   * Write origin. Default (unset or `'rest'`) triggers post-commit Yjs
   * invalidation so any persisted Y.Doc state for the affected records
   * is wiped — next `getOrCreateDoc` re-seeds from `meta_records.data`.
   *
   * The `YjsRecordBridge` sets this to `'yjs-bridge'` on its own flushes
   * because those writes originate from the in-memory Y.Doc; destroying
   * that doc immediately after would tear out a live editor's state.
   */
  source?: RecordPostCommitContext['source']
  /**
   * R11 restore back-reference (OD-0=(a)): the SOURCE record-version this patch restored from. Set ONLY by
   * the three record-version restore routes (which call patchRecords with source='restore'); threaded onto
   * the resulting revision's `restored_from_version`. Every other caller omits it ⇒ NULL.
   */
  restoredFromVersion?: number | null
  /**
   * AI-fields S1 (LOCK-B1, design-lock `multitable-ai-write-provenance-batch-grouping-s1-designlock-20260705.md`):
   * OPTIONAL commit-action batch grouping seam. Absent (every existing caller) → behavior is
   * BYTE-IDENTICAL to before this seam existed: a fresh `randomUUID()` per `patchRecords` call (LOCK-12,
   * "one bulk patchRecords call = one user action = one batch"). Present → used as the shared batch id
   * for every row this call writes, so a caller that spans MULTIPLE per-row `patchRecords` calls (e.g. an
   * AI bulk/job commit request confirming N rows via N separate calls) can group them into ONE history
   * batch (LOCK-B2: "one COMMIT ACTION = one batch"). Server-minted only by design — this is an internal
   * service input, never an API field; a route must never forward a client-supplied value here (LOCK-B4).
   * Attribution-only grouping: sharing a batchId must not change any per-row commit/outcome semantics
   * (LOCK-B5).
   */
  batchId?: string
  /**
   * OAPI-2a (§6): present only for an `mst_` token write. When set, a `committed` audit row is inserted
   * INSIDE this patch's mutation transaction, so a failed audit insert rolls the write back (fail-closed).
   * Absent for session writes → strict no-op (the session write path is unchanged).
   */
  oapiAudit?: OapiWriteAuditContext
  /**
   * C2 cross-base mirror write-through (#3440 §3/§4): an authority/no-oracle guard the dedicated mirror op
   * injects so its Lock-B (asymmetric two-leg authority) + Lock-C (per-record no-oracle mask on the named
   * forward record) checks run INSIDE this patch's mutation transaction — the guard takes FOR UPDATE on its
   * gating rows first, so authorization cannot drift between check and edge write (TOCTOU, permission-revert
   * lesson). Runs as the FIRST statement of the transaction, before any record row is read or mutated; a
   * throw aborts the whole patch. The guard MAY finalize the pending link change values it computed under
   * those locks (the link set-diff and target validation read `changes` later, inside this same
   * transaction). Never set by the general PATCH / bulk / Yjs / restore paths — the mirror stays read-only
   * on every existing path (C2/I-1); this seam carries authorization for the ONE gated op only.
   */
  preWriteGuard?: (query: QueryFn) => Promise<void>
  /**
   * Supplied by the bridge of the realtime record documents and by nobody else: what a record write
   * made from such a document does inside this transaction. Every other caller leaves it out, and
   * nothing changes for them.
   */
  documentWrite?: RecordDocumentWriteHooks
  /**
   * C2 cross-base mirror write-through (#3440 Lock A/B): when true, skip the SHEET-LEVEL
   * `ensureRecordWriteAllowed` record-write gate for the records this patch mutates — the mirror op's
   * `preWriteGuard` has ALREADY established the full authorization the design-lock specifies (Lock B base-A
   * C1 base-level write authority + quota, base-B rec_B record-edit leg, Lock C per-record read+write mask on
   * the named forward record). The service's own `ensureRecordWriteAllowed(capsA)` is `multitable:write`
   * (a DISJOINT permission axis from C1's `resolveBaseWritable`), so applying it here would wrongly re-gate —
   * and over-deny — the feature's target actor (a base-B actor authorized purely via C1, without global
   * `multitable:write` or a sheet-A grant). ONLY the dedicated, guard-protected mirror op may set this; every
   * other patchRecords protection (FOR UPDATE lock, ensureRecordNotLocked, link-target-exists validation,
   * dedup, revision, mirror-invalidation, field validation) still runs. Never set by any general path.
   */
  authorizationPreValidated?: boolean
  /**
   * W0-1 L4: set ONLY by the recovery holder's own in-fence writes (revert-execute's per-record patch loop).
   * The recovery has already committed the durable `applying` block on this sheet under the canonical fence;
   * its own writes must still TAKE the fence (for seq-ordering) but must NOT refuse against the block they
   * themselves own. Every ordinary path leaves this false, so a general write still parks under the block.
   */
  bypassWriterBlock?: boolean
}

export interface RecordPatchResult {
  updated: Array<{ recordId: string; version: number }>
  records?: Array<{ recordId: string; data: Record<string, unknown> }>
  linkSummaries?: Record<string, unknown>
  attachmentSummaries?: Record<string, unknown>
  relatedRecords?: Array<{ sheetId: string; recordId: string; data: Record<string, unknown> }>
  /**
   * W3-5: the batch grouping id this call's revision(s) were stamped with (LOCK-B1/B2 seam) — the caller's
   * explicit `batchId` if supplied, else the fresh `randomUUID()` this call minted (`bulkBatchId`). Echoed
   * back so a REST/grid caller can deep-link into the History Center for exactly this commit (read-only;
   * echoing an already-server-minted, already-persisted id changes no write-path semantics — LOCK-B5).
   * Omitted (not merely undefined-valued) when `updated` is empty (nothing was actually written, e.g. every
   * change was a same-value no-op), so a caller never deep-links to a batch that has no revisions.
   */
  batchId?: string
}

// ---------------------------------------------------------------------------
// Injectable helpers — these live in univer-meta.ts and depend on `req`
// ---------------------------------------------------------------------------

export type PatchFormulaInputs = {
  handoff?: EditHandoff
  editAccess: AccessInfo
  definitions: SheetFieldDefinition[]
  readable: Set<string>
  changedByRecord: ReadonlyMap<string, ReadonlySet<string>>
  incomplete: Map<string, Set<string>>
  reads: Map<string, PatchDerivedRead>
  skipped: { count: number }
}

export type PatchRelatedInputs = {
  handoff?: EditHandoff
  editAccess: AccessInfo
  changedByRecord: ReadonlyMap<string, ReadonlySet<string>>
  materializedByRecord: ReadonlyMap<string, ReadonlySet<string>>
  skipped: { count: number }
}

/** Keep the row stamp and the data it describes in the same read. Grid patches can
 * reuse this snapshot for both the hydrated response and the formula calculation. */
export async function loadPatchSourceRows(
  query: QueryFn,
  sheetId: string,
  ids: string[],
  normalize: (value: unknown) => Record<string, unknown>,
  reads?: Map<string, PatchDerivedRead>,
): Promise<UniverMetaRecord[]> {
  const result = await query(
    reads
      ? 'SELECT id, version, data, xmin::text AS xmin FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])'
      : 'SELECT id, version, data FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])',
    [sheetId, ids],
  )
  return (result.rows as Array<{ id: string; version: number; data: unknown; xmin: string }>).map(row => {
    const version = Number(row.version ?? 0)
    reads?.set(row.id, { sheetId, version, xmin: row.xmin })
    return { id: row.id, version, data: normalize(row.data) }
  })
}

/** Helpers injected at construction time so we don't couple to Express `req`. */
export interface RecordWriteHelpers {
  normalizeLinkIds: (value: unknown) => string[]
  normalizeAttachmentIds: (value: unknown) => string[]
  normalizeJson: (value: unknown) => Record<string, unknown>
  parseLinkFieldConfig: (property: unknown) => LinkFieldConfig | null
  buildId: (prefix: string) => string
  ensureRecordWriteAllowed: (
    capabilities: MultitableCapabilities,
    sheetScope: SheetPermissionScope | undefined,
    access: AccessInfo,
    createdBy: string | null | undefined,
    action: 'edit' | 'delete',
    recordPermissionScopes?: RecordPatchInput['recordPermissionScopes'],
    recordId?: string,
  ) => boolean
  filterRecordDataByFieldIds: (data: unknown, allowedFieldIds: Set<string>) => Record<string, unknown>
  extractLookupRollupData: (fields: UniverMetaField[], rowData: Record<string, unknown>) => Record<string, unknown>
  mergeComputedRecords: (
    base: Array<{ recordId: string; data: Record<string, unknown> }> | undefined,
    extra: Array<{ recordId: string; data: Record<string, unknown> }>,
  ) => Array<{ recordId: string; data: Record<string, unknown> }> | undefined
  filterRecordFieldSummaryMap: <T>(
    summaryMap: Record<string, Record<string, T>> | undefined,
    allowedFieldIds: Set<string>,
  ) => Record<string, Record<string, T>> | undefined
  serializeLinkSummaryMap: (
    linkSummaries: Map<string, Map<string, LinkedRecordSummary[]>>,
  ) => Record<string, Record<string, LinkedRecordSummary[]>>
  serializeAttachmentSummaryMap: (
    attachmentSummaries: Map<string, Map<string, MultitableAttachment[]>>,
  ) => Record<string, Record<string, MultitableAttachment[]>>

  /** Async helpers that depend on `req` context (permission resolution). */
  applyLookupRollup: (
    query: QueryFn,
    sourceSheetId: string,
    fields: UniverMetaField[],
    rows: UniverMetaRecord[],
    relationalLinkFields: RelationalLinkField[],
    linkValuesByRecord: Map<string, Map<string, string[]>>,
    incomplete?: Map<string, Set<string>>,
  ) => Promise<void>
  /**
   * Recompute related (linked) records' lookup/rollup echoes — and, A-full (design #2410),
   * one-hop formula propagation: related records whose lookup/rollup resolve to the edited
   * source sheet AND whose target or filter fields changed on a linked record get their formulas
   * recomputed + materialized. Returned `data` is masked per the related sheet's field-read
   * gate (echo only — the recompute itself runs on the full hydrated row). FOL-1 (followups
   * design 2026-06-10 §2.1): `affectedFieldIds` is per-record UNMASKED metadata (affected
   * lookup/rollup + actually-recomputed formula ids) gating the related-sheet realtime
   * fan-out + Yjs invalidation in Steps 4/6 below; it never reaches the HTTP echo.
   */
  computeDependentLookupRollupRecords: (
    query: QueryFn,
    sourceSheetId: string,
    updatedRecordIds: string[],
    changedFieldIds: string[],
    patch?: PatchRelatedInputs,
  ) => Promise<Array<{ sheetId: string; recordId: string; data: Record<string, unknown>; affectedFieldIds: string[] }>>
  /**
   * Recalculate `formula` fields for the given just-updated records when a
   * changed field has a dependent formula (per `formula_dependencies`). Returns
   * the recomputed formula values per record so the caller can surface them in
   * the response + realtime patch. Returns `[]` when nothing depends on the
   * change. Intra-sheet / intra-record only (no cross-sheet read → no perm gate).
   */
  recalculateFormulaFields: (
    query: QueryFn,
    sheetId: string,
    fields: UniverMetaField[],
    updatedRecordIds: string[],
    changedFieldIds: string[],
    // A-min (design #2246): optional pre-hydrated row data per record (lookup/rollup resolved
    // in-memory) so formula-over-lookup evals against the actual value. Absent → raw reload.
    hydratedDataByRecord?: Map<string, Record<string, unknown>>,
    // W1-1 (design-lock 2026-07-05 §2 LOCK-F, F1): optional trailing actor id — the WRITING actor
    // for this patch. The REST implementation ignores it (its `req` closure is already the
    // authoritative writer-taint context; zero behavior change). The Yjs-bridge implementation
    // (index.ts) has no Express `req` and uses this to derive the SAME writer-taint context via
    // `recalculateFormulaFieldsForActor` (univer-meta.ts), so a collaborative edit gets the
    // byte-identical taint-skip discipline as a REST write by the same actor.
    actorId?: string | null,
    patch?: PatchFormulaInputs,
  ) => Promise<Array<{ recordId: string; data: Record<string, unknown>; version?: number }>>
  loadLinkValuesByRecord: (
    query: QueryFn,
    recordIds: string[],
    relationalLinkFields: RelationalLinkField[],
  ) => Promise<Map<string, Map<string, string[]>>>
  buildLinkSummaries: (
    query: QueryFn,
    // ②b — the SOURCE sheet id, required so buildLinkSummaries can resolve the source base and apply
    // the cross-base base-read gate (Sink B-1). Positional + required so every caller is forced to pass
    // it (a missing arg would silently re-open the cross-base summary leak).
    sourceSheetId: string,
    rows: UniverMetaRecord[],
    relationalLinkFields: RelationalLinkField[],
    linkValuesByRecord: Map<string, Map<string, string[]>>,
  ) => Promise<Map<string, Map<string, LinkedRecordSummary[]>>>
  buildAttachmentSummaries: (
    query: QueryFn,
    sheetId: string,
    rows: UniverMetaRecord[],
    attachmentFields: UniverMetaField[],
  ) => Promise<Map<string, Map<string, MultitableAttachment[]>>>
  ensureAttachmentIdsExist: (
    query: QueryFn,
    sheetId: string,
    fieldId: string,
    ids: string[],
  ) => Promise<string | null>
  /**
   * Native person (人员, design 2026-06-16) membership boundary. Returns the flat set of
   * valid member `userId`s for a sheet (the same set the person picker offers) so person
   * cell writes reject non-member userIds. Resolved ONCE per patch op (only when a person
   * field is written), parallel to the link-target-exists hot-path.
   */
  loadSheetMemberUserIds: (query: QueryFn, sheetId: string) => Promise<Set<string>>
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class RecordWriteService {
  constructor(
    private pool: ConnectionPool,
    private eventBus: EventBus,
    private helpers: RecordWriteHelpers,
    /**
     * Post-commit hooks run after the DB transaction succeeds but before
     * realtime + eventBus notifications fan out. This keeps authoritative
     * state cleanup in one seam without coupling the service to Yjs.
     */
    private postCommitHooks: RecordPostCommitHook[] = [],
  ) {}

  /**
   * Replace post-commit hooks after construction. Used when downstream
   * infrastructure (for example Yjs invalidation) wires later in boot.
   */
  setPostCommitHooks(hooks: RecordPostCommitHook[]): void {
    this.postCommitHooks = [...hooks]
  }

  /**
   * Back-compat shim for callers that still think in terms of "the Yjs
   * invalidator". New wiring should prefer `setPostCommitHooks(...)`.
   */
  setYjsInvalidator(invalidator: YjsInvalidator | null): void {
    this.setPostCommitHooks(invalidator ? [createYjsInvalidationPostCommitHook(invalidator)] : [])
  }

  /**
   * Validate all changes before executing the write pipeline.
   *
   * Checks:
   * - expectedVersion consistency (no multiple different versions per record)
   * - Field existence (fieldId must be in fieldById)
   * - Field writability (not hidden, not readOnly, not lookup/rollup)
   * - Select option whitelist
   * - Link single-record constraint and ID length
   * - Attachment ID length and existence
   *
   * Throws RecordValidationError or RecordFieldForbiddenError on failure.
   */
  async validateChanges(input: {
    sheetId: string
    changesByRecord: Map<string, RecordChange[]>
    fieldById: Map<string, FieldMutationGuard>
  }): Promise<void> {
    const { sheetId, changesByRecord, fieldById } = input
    const h = this.helpers

    for (const [recordId, changes] of changesByRecord.entries()) {
      // expectedVersion consistency: reject multiple different values for same record
      const expectedVersions = Array.from(
        new Set(changes.map((c) => c.expectedVersion).filter((v): v is number => typeof v === 'number')),
      )
      if (expectedVersions.length > 1) {
        throw new RecordValidationError(
          `Multiple expectedVersion values provided for ${recordId}`,
        )
      }

      for (const change of changes) {
        const field = fieldById.get(change.fieldId)
        if (!field) {
          throw new RecordValidationError(`Unknown fieldId: ${change.fieldId}`)
        }

        if (field.hidden) {
          throw new RecordFieldForbiddenError(`Field is hidden: ${change.fieldId}`, change.fieldId, 'FIELD_HIDDEN')
        }

        // Human write lock (human-write-lock.ts): the guard's `readOnly` already carries it (every person
        // guard builder folds it in), so the generic refusal below would fire anyway. Answer the CLOSED code
        // first when the guard carries the property (univer-meta + Yjs builders always do).
        const humanLockKind = fieldHumanWriteLockKind(field)
        if (humanLockKind) {
          throw new RecordFieldForbiddenError(`Field is read-only (system-written): ${change.fieldId}`, change.fieldId, humanWriteLockRefusalCode(humanLockKind))
        }

        if (field.readOnly === true) {
          throw new RecordFieldForbiddenError(`Field is readonly: ${change.fieldId}`, change.fieldId)
        }

        // formula/lookup/rollup are computed (readonly) fields — their values are
        // derived server-side, never written by clients. `deriveFieldPermissions`
        // already marks them readonly for the UI; reject here too as the backend
        // backstop so a non-UI client can't pollute record data with a written value.
        // button (B1) joins this non-data class: it stores no value and is a click
        // trigger, never a written cell — reject writes as the same backend backstop.
        if (field.type === 'formula' || field.type === 'lookup' || field.type === 'rollup' || field.type === 'button') {
          throw new RecordFieldForbiddenError(`Field is readonly: ${change.fieldId}`, change.fieldId)
        }

        // Unset (key removal) is gated by the same writability rules above, but its
        // value is ignored so it skips the per-type value-shape checks below. link /
        // attachment are forbidden — their authoritative state lives outside `data`
        // (meta_links / attachment store), so a bare `data` key removal would desync it.
        if (change.op === 'unset') {
          if (field.type === 'link' || field.type === 'attachment') {
            throw new RecordFieldForbiddenError(`Field type cannot be unset: ${change.fieldId}`, change.fieldId)
          }
          continue
        }

        const inputError = cellInputError(field.type, change.value)
        if (inputError) throw new RecordValidationError(inputError)

        if (field.type === 'select') {
          const verdict = classifySelectCellValue(change.value, field.options ?? [])
          if (verdict === 'not_string') {
            throw new RecordValidationError(`Select value must be string: ${change.fieldId}`)
          }
          if (verdict === 'not_in_options') {
            throw new RecordValidationError(`Invalid select option for ${change.fieldId}: ${change.value}`)
          }
        }

        if (field.type === 'multiSelect') {
          try {
            normalizeMultiSelectValue(change.value, change.fieldId, field.options ?? [])
          } catch (error) {
            throw new RecordValidationError(error instanceof Error ? error.message : String(error))
          }
        }

        if (field.type === 'person') {
          // Step-0 SHAPE-only pre-check (array / single-record cap / id length). The authoritative
          // MEMBERSHIP rejection runs in the txn loop with the once-resolved member set (no member-set
          // query in this pre-pass). Passing the empty set here would false-reject valid ids, so use a
          // null set = closed only against itself: validatePersonValue with `null` would reject ALL ids,
          // so instead we validate shape by checking the non-membership invariants directly.
          if (change.value !== null && change.value !== undefined && change.value !== '') {
            if (!Array.isArray(change.value)) {
              throw new RecordValidationError(`Person value must be an array for ${change.fieldId}`)
            }
            const ids = change.value.map((v) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : null))
            if (ids.some((v) => v === null)) {
              throw new RecordValidationError(`Person value must be an array of user ids for ${change.fieldId}`)
            }
            const nonEmpty = ids.filter((v): v is string => !!v)
            const tooLong = nonEmpty.find((id) => id.length > 50)
            if (tooLong) {
              throw new RecordValidationError(`Person user id too long (>50) for ${change.fieldId}: ${tooLong}`)
            }
            if (isPersonSingleRecord(field.property) && new Set(nonEmpty).size > 1) {
              throw new RecordValidationError(`Person field only allows a single user for ${change.fieldId}`)
            }
          }
        }

        if (field.type === 'link') {
          if (field.link) {
            const ids = h.normalizeLinkIds(change.value)
            if (field.link.limitSingleRecord && ids.length > 1) {
              throw new RecordValidationError(`Link field only allows a single record: ${change.fieldId}`)
            }
            const tooLong = ids.find((id) => id.length > 50)
            if (tooLong) {
              throw new RecordValidationError(`Link id too long (>50): ${tooLong}`)
            }
          } else if (typeof change.value !== 'string') {
            throw new RecordValidationError(`Link value must be string: ${change.fieldId}`)
          }
        }

        if (field.type === 'attachment') {
          const ids = h.normalizeAttachmentIds(change.value)
          const tooLong = ids.find((id) => id.length > 100)
          if (tooLong) {
            throw new RecordValidationError(`Attachment id too long: ${tooLong}`)
          }
          const attachmentError = await h.ensureAttachmentIdsExist(
            this.pool.query.bind(this.pool) as unknown as QueryFn,
            sheetId,
            change.fieldId,
            ids,
          )
          if (attachmentError) {
            throw new RecordValidationError(attachmentError)
          }
        }

        if (field.type === 'longText') {
          try {
            validateLongTextValue(change.value, change.fieldId, field.property)
          } catch (error) {
            throw new RecordValidationError(error instanceof Error ? error.message : String(error))
          }
        }
      }
    }
  }

  /**
   * Complete record-patch pipeline.
   *
   * Steps:
   * 0. Validate changes (field writability, value constraints, expectedVersion consistency)
   * 1. DB transaction: SELECT FOR UPDATE → version check → field-type handling
   *    → `data || patch::jsonb` → link mutation → version++
   * 2. Post-commit hooks (best effort, immediately after commit)
   * 3. Hydrate lookup/rollup values and materialize source formulas
   * 4. Related record recomputation (cross-sheet)
   * 5. Link/attachment summary rebuild for response
   * 6. Realtime broadcast via `publishMultitableSheetRealtime()`
   * 7. EventBus emit → webhook/automation trigger
   */
  async patchRecords(input: RecordPatchInput): Promise<RecordPatchResult> {
    if (input.preWriteGuard && input.documentWrite) throw new Error('Cannot combine preWriteGuard and documentWrite')
    if (input.recordPermissionScopes && !input.preWriteGuard) throw new Error('Record grants require a transactional authorization guard')
    const {
      sheetId,
      changesByRecord,
      actorId,
      fields,
      visiblePropertyFields,
      visiblePropertyFieldIds,
      attachmentFields,
      fieldById,
      capabilities,
      sheetScope,
      access,
      source,
      restoredFromVersion,
      batchId,
      authorizationPreValidated,
    } = input

    const h = this.helpers

    // Global-history T1 (LOCK-12): one bulk patchRecords call = ONE user action = ONE batch. Share a single
    // batch_id across every record's revision so the history projection groups them as one batch, not many
    // unrelated ones. AI-fields S1 (LOCK-B1/B2): a caller MAY supply its own batchId to group MULTIPLE
    // patchRecords calls into one commit-action batch — absent, this is the same fresh randomUUID() as
    // before the seam existed (byte-identical default for every non-AI caller). Hoisted above the mutation
    // transaction (W3-5) so the RESULT can echo it back for a caller's history deep-link — it is otherwise
    // unreachable outside the transaction closure. Purely a value computation with no side effect ordering
    // dependency on running inside the transaction.
    const bulkBatchId = batchId ?? randomUUID()

    // -----------------------------------------------------------------------
    // Step 0: Validate changes (field writability + value constraints)
    // -----------------------------------------------------------------------
    await this.validateChanges({ sheetId, changesByRecord, fieldById })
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
          normalizeLinkIds: h.normalizeLinkIds,
        })
      : new Map<string, Map<string, string[]>>()

    // ②b read-only cross-base mirror v1 (2026-06-27) — resolve which twoWay-mirror forward fields are
    // ACTUALLY cross-base by comparing REAL sheet bases (this sheet vs each forward field's foreignSheetId).
    // This is deliberately NOT "carries a foreignBaseId claim": a same-base link may legally carry a truthful
    // own-base foreignBaseId (semantic lock: multitable-cross-base-link-optin XB-3b), so the claim's presence
    // over-defers and would drop a legitimate SAME-base mirror push. Resolved once here (pre-transaction;
    // bases are stable within the op) into a Set the collectMirrorInvalidation closure consults below.
    const crossBaseMirrorForeignSheetIds = new Set<string>()
    {
      const twoWayMirrorForeignSheetIds = new Set<string>()
      for (const f of fields) {
        if (f.type !== 'link') continue
        const cfg = h.parseLinkFieldConfig(f.property)
        if (cfg?.twoWay === true && cfg.mirrorFieldId && cfg.foreignSheetId) {
          twoWayMirrorForeignSheetIds.add(cfg.foreignSheetId)
        }
      }
      if (twoWayMirrorForeignSheetIds.size > 0) {
        const baseRes = await this.pool.query(
          'SELECT id, base_id FROM meta_sheets WHERE id = ANY($1::text[])',
          [[sheetId, ...twoWayMirrorForeignSheetIds]],
        )
        const baseBySheetId = new Map<string, string | null>()
        for (const r of (baseRes as { rows: Array<{ id: unknown; base_id: unknown }> }).rows) {
          baseBySheetId.set(String(r.id), typeof r.base_id === 'string' ? r.base_id : null)
        }
        const sourceBaseId = baseBySheetId.get(sheetId) ?? null
        for (const foreignSheetId of twoWayMirrorForeignSheetIds) {
          const foreignBaseId = baseBySheetId.get(foreignSheetId) ?? null
          // null-aware cross-base — identical to baseIdsAreCrossBase (a !== b): null-vs-set = cross-base,
          // both-null / same-set = same-base.
          if (sourceBaseId !== foreignBaseId) crossBaseMirrorForeignSheetIds.add(foreignSheetId)
        }
      }
    }

    // -----------------------------------------------------------------------
    // Step 1: DB transaction
    // -----------------------------------------------------------------------
    const pendingSubscriberNotifications: NotifyRecordSubscribersInput[] = []
    // Bidirectional / mirror links (design 2026-06-14 §4) — a forward link write changes what the paired
    // mirror field RESOLVES TO for the touched foreign records. Collect, per mirror-side sheet (= the
    // forward field's foreignSheetId), the affected foreign record ids (toInsert ∪ toDelete) + the mirror
    // field id; after commit they join the FOL-1 invalidation fan-out (read-invalidation only — never a
    // write-back, so no loop). Declared outside the txn closure so it survives to the post-commit fan-out.
    const mirrorInvalidationBySheet = new Map<string, { recordIds: Set<string>; mirrorFieldIds: Set<string> }>()
    const collectMirrorInvalidation = (cfg: LinkFieldConfig, foreignRecordIds: string[]): void => {
      if (cfg.twoWay !== true || !cfg.mirrorFieldId || foreignRecordIds.length === 0) return
      // ②b read-only cross-base mirror v1 (2026-06-27) — DEFER the realtime mirror-invalidation fan-out for an
      // ACTUALLY cross-base pairing (this sheet's base != the forward field's foreignSheetId base; resolved
      // pre-transaction into crossBaseMirrorForeignSheetIds — NOT inferred from the foreignBaseId claim, which
      // a same-base link may legally carry per XB-3b). Deliberate v1 behavior, NOT a missed-push bug: the
      // reverse mirror is recomputed + base-masked on every fetch (loadLinkValuesByRecord +
      // maskDerivedMirrorFieldIds / buildLinkSummaries), so a cross-base mirror still reads CORRECTLY on the
      // next read — it only forgoes a live realtime nudge. Same-base fan-out (including a same-base link with a
      // truthful own-base foreignBaseId) is UNCHANGED. (Editable cross-base mirror + cross-base realtime push
      // are a separately-governed follow-up, out of this slice.)
      if (crossBaseMirrorForeignSheetIds.has(cfg.foreignSheetId)) return
      const mirrorSheetId = cfg.foreignSheetId // the mirror field lives on the forward link's foreign sheet
      const group = mirrorInvalidationBySheet.get(mirrorSheetId) ?? { recordIds: new Set<string>(), mirrorFieldIds: new Set<string>() }
      for (const id of foreignRecordIds) group.recordIds.add(id)
      group.mirrorFieldIds.add(cfg.mirrorFieldId)
      mirrorInvalidationBySheet.set(mirrorSheetId, group)
    }
    // W0-1 L6-a: hoisted so the post-txn response echo can use the operation id as batch_id (below). Inert
    // unless the L4 fence flag is on and the L6 migration is deployed.
    let ledger: OperationLedger = new OperationLedger(sheetId, null)
    // P1#2 REPLACE — build each record's updated-event payload ONCE, BEFORE the transaction (stable `_eventId`
    // per record), so the same-txn durable enqueue (flag ON, inside the txn) and the legacy post-commit Step-7
    // emit (flag OFF) carry the same event identity. The `changes` object is the SAME construction Step 7
    // used (`changesByRecord` is never mutated by the txn). A record skipped in-txn (`applied === 0` → not in
    // `updated`) simply never uses its payload — building one is pure (a uuid stamp, no side effects).
    const updatedEventPayloadByRecord = new Map(
      Array.from(changesByRecord.entries(), ([recordId, changes]) => [
        recordId,
        withAutomationEventId({
          sheetId,
          recordId,
          changes: Object.fromEntries(changes.map((change) => [change.fieldId, change.value])),
          actorId,
        }),
      ] as const),
    )
    const candidateFieldIds = Array.from(
      changesByRecord.values(),
      (changes) => changes.map((change) => change.fieldId),
    ).flat()
    const linkWriterFencePlan = await prepareLinkWriterFencePlan(
      this.pool.query.bind(this.pool),
      sheetId,
      candidateFieldIds,
    )
    if (linkWriterFencePlan) {
      assertLinkWriterFencePlanMatchesFieldGuards(linkWriterFencePlan, fieldById)
    }
    const { updates, committedOwners, mirrorOwners, changedByRecord } = await this.pool.transaction(async ({ query }) => {
      const committedOwners: YjsRecordIncarnation[] = []
      // W0-1 L4 (canonical fence): fence FIRST — before the preWriteGuard check and every mutation — then
      // refuse if a recovery holds a durable block. Covers the bulk / AI / OAPI patch family in one place.
      // No-op & byte-identical when MULTITABLE_ENABLE_WRITER_FENCE is off. `bypassWriterBlock` is set only by
      // revert-execute's own in-fence patch loop (it owns the block).
      if (linkWriterFencePlan) {
        await enterLinkWriterFencePlan(query, linkWriterFencePlan, {
          bypassBlockCheck: input.bypassWriterBlock === true,
        })
      } else {
        await fenceWriterEntry(query, sheetId, { bypassBlockCheck: input.bypassWriterBlock === true })
      }
      // Field retype slice 3a (ADR §3.11 row 1): `fieldById` was loaded and validated against BEFORE the fence;
      // a conversion that held the fence may have retyped a touched field meanwhile. Re-read under FOR SHARE and
      // refuse 409 FIELD_SCHEMA_CHANGED before the first row lock. No query unless the conversion flag AND the writer fence are both on.
      await assertFieldSchemaUnchangedAfterFence(
        query,
        sheetId,
        fieldById,
        [...changesByRecord.values()].flatMap((changes) => changes.map((change) => change.fieldId)),
      )
      // W0-1 L6-a: mint the sealed operation AFTER the fence. Recovery-owned calls (bypassWriterBlock — the
      // revert-execute in-fence patch loop) are the recovery API's own writes; L6-a leaves those UNMINTED
      // (their sealing is the deferred recovery-execute lane's concern), so they keep an inert ledger.
      if (input.bypassWriterBlock !== true) ledger = await mintOperation(query, sheetId)
      // C2 mirror write-through: in-transaction authority/no-oracle guard (see RecordPatchInput.preWriteGuard).
      if (input.preWriteGuard) await input.preWriteGuard(query)
      // A write made from a realtime record document: after the writer fence and before the first
      // record row is locked. The position is part of the lock order (the control row of a record
      // document before the record row) and must not move below the row locks.
      if (input.documentWrite) await input.documentWrite.beforeRecordLocks(query)
      const updated: Array<{ recordId: string; version: number }> = []

      // Native person (人员): resolve the sheet member set ONCE per patch op (lazily, only when a
      // person field value is actually written), then reuse it for every person cell's write-time
      // membership validation (SECURITY boundary) — parallel to the link-target-exists hot-path.
      //
      // #16 org-member directory: when a person field carries `restrictToMemberGroupIds`, the allowed
      // set narrows to (sheet members ∩ users in those member groups) — a NEW assignment must be both a
      // sheet member AND in an allowed group (fail-closed). Unrestricted fields keep the sheet set.
      // Read-back is unaffected (validation is write-only), so pre-existing out-of-scope values are
      // grandfathered. Resolved sets are cached per restrict-key so a bulk patch hits the DB once.
      // Shared SINGLE source of truth (person-field-restriction.ts) — identical to the REST/form path
      // in RecordService, so a restricted person field can't be bypassed via any write path. Keeps the
      // injected sheet-member loader (h.loadSheetMemberUserIds) so the existing unit seam is preserved.
      const resolvePersonMemberUserIds = createPersonMemberResolver(query, sheetId, h.loadSheetMemberUserIds)

      // #16: source each person field's restrictToMemberGroupIds from the `fields` list. (The per-change
      // `fieldById` guard ALSO carries `property` on both write paths — routes/univer-meta.ts
      // buildFieldMutationGuardMap and the Yjs bridge guard in index.ts — but this map is built once per
      // patch op from the field list rather than per change.) Built once per patch op.
      const personRestrictByFieldId = new Map<string, string[]>()
      for (const f of fields as Array<{ id?: unknown; type?: unknown; property?: unknown }>) {
        if (!f || f.type !== 'person') continue
        const ids = personRestrictGroupIds(f)
        const fid = typeof f.id === 'string' ? f.id : ''
        if (fid && ids.length > 0) personRestrictByFieldId.set(fid, ids)
      }

      // The attachment ids each record was given. They are locked after every record row: a removal locks its
      // record first and the file second, and this write must not hold a file while it waits for a record.
      const attachmentWritesByRecord: Array<{ recordId: string; attachmentWrites: Map<string, string[]> }> = []

      // bulkBatchId is computed above (hoisted, W3-5) — shared by every record this call writes.
      for (const [recordId, changes] of changesByRecord.entries()) {
        const expectedVersion = Array.from(
          new Set(changes.map((c) => c.expectedVersion).filter((v): v is number => typeof v === 'number')),
        )[0]

        const recordRes = await query(
          'SELECT id, version, data, created_by, locked, locked_by FROM meta_records WHERE sheet_id = $1 AND id = $2 FOR UPDATE',
          [sheetId, recordId],
        )
        if ((recordRes.rows as any[]).length === 0) {
          throw new RecordNotFoundError(`Record not found: ${recordId}`)
        }
        const recordRow: any = (recordRes.rows as any[])[0]

        // authorizationPreValidated: the C2 mirror op's preWriteGuard already carries the design-lock's
        // full authority (base-A C1 base-level write + quota + base-B rec_B edit + Lock-C per-record
        // read+write mask). The sheet-level ensureRecordWriteAllowed axis (multitable:write) is disjoint
        // from C1 and would over-deny the target actor, so it is skipped for that op ONLY. All other
        // guards below (lock, link-target, dedup, validation) still run.
        if (
          !authorizationPreValidated &&
          !(input.recordPermissionScopes ? h.ensureRecordWriteAllowed(
            capabilities, sheetScope, access,
            typeof recordRow?.created_by === 'string' ? recordRow.created_by : null,
            'edit', input.recordPermissionScopes, recordId,
          ) : h.ensureRecordWriteAllowed(
            capabilities,
            sheetScope,
            access,
            typeof recordRow?.created_by === 'string' ? recordRow.created_by : null,
            'edit',
          ))
        ) {
          throw new RecordValidationError(`Record editing is not allowed for ${recordId}`)
        }

        // Record-lock guard (decision d/e): a locked record is read-only unless the actor is the
        // locker or owner. No silent admin bypass — an admin must explicitly unlock first. Routed
        // through the ONE shared rule (`ensureRecordNotLocked`) so every mutation path matches.
        if (recordRow) {
          ensureRecordNotLocked(
            actorId,
            recordRow,
            () => new RecordValidationError(`Record is locked: ${recordId}`, 'FORBIDDEN'),
          )
        }

        const serverVersion = Number(recordRow?.version ?? 1)
        if (typeof expectedVersion === 'number' && expectedVersion !== serverVersion) {
          // A write made from a realtime record document may be able to go on although the record
          // has moved on. It is judged here, under the row lock, on what advanced the version in
          // between: nothing else can advance it before this transaction ends. Every other caller
          // gets the version conflict it always got.
          const judge = input.documentWrite?.onVersionMismatch
          if (!judge) throw new VersionConflictError(recordId, serverVersion)
          const range = await readRecordVersionRange(query, { sheetId, recordId, afterVersion: expectedVersion, uptoVersion: serverVersion })
          const verdict = judge({
            recordId,
            expectedVersion,
            currentVersion: serverVersion,
            currentData: h.normalizeJson(recordRow?.data),
            locked: recordRow?.locked === true,
            lockedBy: typeof recordRow?.locked_by === 'string' ? recordRow.locked_by : null,
            createdBy: typeof recordRow?.created_by === 'string' ? recordRow.created_by : null,
            revisions: range.revisions,
            markers: range.markers,
          })
          if (verdict !== 'merge') throw new VersionConflictError(recordId, serverVersion)
        }
        const previousData = h.normalizeJson(recordRow?.data)

        const patch: Record<string, unknown> = {}
        const unsetIds: string[] = []
        const linkUpdates = new Map<string, { ids: string[]; cfg: LinkFieldConfig }>()
        // Attachment fields as stored; the writer's own draft uploads among them are bound after the record loop.
        const attachmentWrites = new Map<string, string[]>()
        let applied = 0

        for (const change of changes) {
          const field = fieldById.get(change.fieldId)
          if (!field) continue
          // Note: formula/lookup/rollup are rejected up-front in validateChanges
          // (Step 0), so no computed-field change reaches this write loop.

          // Unset (key removal) — validated in Step 0 (writability + not link/attachment).
          // Collected separately so the UPDATE can subtract the keys; never added to `patch`.
          if (change.op === 'unset') {
            unsetIds.push(change.fieldId)
            applied += 1
            continue
          }

          if (field.type === 'link' && field.link) {
            const ids = h.normalizeLinkIds(change.value)
            patch[change.fieldId] = ids
            linkUpdates.set(change.fieldId, { ids, cfg: field.link })
            applied += 1
            continue
          }

          if (field.type === 'attachment') {
            const ids = h.normalizeAttachmentIds(change.value)
            patch[change.fieldId] = ids
            attachmentWrites.set(change.fieldId, ids)
            applied += 1
            continue
          }

          if (field.type === 'multiSelect') {
            try {
              patch[change.fieldId] = normalizeMultiSelectValue(change.value, change.fieldId, field.options ?? [])
            } catch (error) {
              throw new RecordValidationError(error instanceof Error ? error.message : String(error))
            }
            applied += 1
            continue
          }

          if (field.type === 'person') {
            try {
              // NB: `field` here is the fieldById GUARD (type/readOnly/hidden), which does NOT carry
              // `property`. The restrict config is sourced from `personRestrictByFieldId`, built from the
              // full `fields` list (which does carry property) once per patch op.
              const allowed = await resolvePersonMemberUserIds(personRestrictByFieldId.get(change.fieldId) ?? [])
              patch[change.fieldId] = validatePersonValue(change.value, change.fieldId, allowed, isPersonSingleRecord(field.property))
            } catch (error) {
              throw new RecordValidationError(error instanceof Error ? error.message : String(error))
            }
            applied += 1
            continue
          }

          if (field.type === 'longText') {
            try {
              patch[change.fieldId] = validateLongTextValue(change.value, change.fieldId, field.property)
            } catch (error) {
              throw new RecordValidationError(error instanceof Error ? error.message : String(error))
            }
            applied += 1
            continue
          }

          if (BATCH1_FIELD_TYPES.has(field.type)) {
            try {
              patch[change.fieldId] = coerceBatch1Value(field.type, field.property, change.fieldId, change.value)
            } catch (error) {
              throw new RecordValidationError(error instanceof Error ? error.message : String(error))
            }
            applied += 1
            continue
          }

          patch[change.fieldId] = normalizeCheckboxInput(field.type, change.value)
          applied += 1
        }

        if (applied === 0) continue

        // Validate link targets exist
        for (const [fieldId, { ids, cfg }] of linkUpdates.entries()) {
          if (ids.length === 0) continue
          const exists = await query(
            'SELECT id FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])',
            [cfg.foreignSheetId, ids],
          )
          const found = new Set((exists as any).rows.map((r: any) => String(r.id)))
          const missing = ids.filter((id) => !found.has(id))
          if (missing.length > 0) {
            throw new RecordValidationError(
              `Linked record(s) not found in sheet ${cfg.foreignSheetId}: ${missing.join(', ')}`,
            )
          }
          if (guardedHierarchyParentFieldIds.has(fieldId) && cfg.foreignSheetId === sheetId) {
            try {
              await assertNoHierarchyParentCycle({
                query,
                sheetId,
                recordId,
                fieldId,
                parentRecordIds: ids,
                parentOverridesByRecord: hierarchyParentOverridesByField.get(fieldId) ?? new Map(),
                normalizeLinkIds: h.normalizeLinkIds,
              })
            } catch (error) {
              if (error instanceof HierarchyCycleError) {
                throw new RecordValidationError(error.message, error.code)
              }
              throw error
            }
          }
        }

        // bulk/multi-record PATCH (+restore unset path): the lock rule is enforced per record above via
        // ensureRecordNotLocked. When there are unset keys, subtract them first: `(data - keys) || patch`;
        // the empty-array case is branched so existing set-only writes keep byte-identical SQL. Each UPDATE
        // template below carries its own adjacent lock-guarded marker for the RANK-8 structural scanner.
        const updateRes = unsetIds.length > 0
          // lock-guarded: ensureRecordNotLocked enforced per record above (unset+set path)
          // revision-emitted: bulk PATCH unset+set — recordRecordRevision(action:'update') @998.
          ? await query(
              `UPDATE meta_records
               SET data = (data - $5::text[]) || $1::jsonb, updated_at = now(), version = version + 1, modified_by = $4
               WHERE sheet_id = $2 AND id = $3
               RETURNING version, yjs_incarnation`,
              [JSON.stringify(patch), sheetId, recordId, actorId, unsetIds],
            )
          // lock-guarded: ensureRecordNotLocked enforced per record above (set-only path)
          // revision-emitted: bulk PATCH set-only — recordRecordRevision(action:'update') @998.
          : await query(
              `UPDATE meta_records
               SET data = data || $1::jsonb, updated_at = now(), version = version + 1, modified_by = $4
               WHERE sheet_id = $2 AND id = $3
               RETURNING version, yjs_incarnation`,
              [JSON.stringify(patch), sheetId, recordId, actorId],
            )
        if ((updateRes.rows as any[]).length === 0) {
          throw new RecordNotFoundError(`Record not found: ${recordId}`)
        }
        const row = updateRes.rows[0] as { version: number; yjs_incarnation: string | null }
        const nextVersion = Number(row.version)
        committedOwners.push({ recordId, incarnation: row.yjs_incarnation, retired: true })
        // After-image MUST drop the removed keys (not just the live row) so a later
        // restore-of-this-revision reproduces the absence; `changedFieldIds` lists the
        // removed ids and the revision `patch` marks each removal with the `null` sentinel.
        const afterImage: Record<string, unknown> = { ...previousData, ...patch }
        const revisionPatch: Record<string, unknown> = { ...patch }
        for (const removedId of unsetIds) {
          delete afterImage[removedId]
          revisionPatch[removedId] = null
        }
        const revisionId = await recordRecordRevision(query, {
          sheetId,
          recordId,
          version: nextVersion,
          action: 'update',
          source: source ?? 'rest',
          restoredFromVersion: restoredFromVersion ?? null,
          actorId,
          changedFieldIds: [...Object.keys(patch), ...unsetIds],
          patch: revisionPatch,
          snapshot: afterImage,
          batchId: bulkBatchId,
          ledger,
        })
        pendingSubscriberNotifications.push({
          sheetId,
          recordId,
          eventType: 'record.updated',
          actorId,
          revisionId,
        })

        if (attachmentWrites.size > 0) attachmentWritesByRecord.push({ recordId, attachmentWrites })

        // Sync link table
        if (linkUpdates.size > 0) {
          for (const [fieldId, { ids, cfg }] of linkUpdates.entries()) {
            if (ids.length === 0) {
              // Full clear — every currently-linked foreign record loses this edge, so its mirror
              // projection changed. Read the existing set first (for the twoWay fan-out) THEN delete.
              let clearedIds: string[] = []
              if (cfg.twoWay === true && cfg.mirrorFieldId) {
                const current = await query(
                  'SELECT foreign_record_id FROM meta_links WHERE field_id = $1 AND record_id = $2',
                  [fieldId, recordId],
                )
                clearedIds = (current as any).rows.map((r: any) => String(r.foreign_record_id))
              }
              await query('DELETE FROM meta_links WHERE field_id = $1 AND record_id = $2', [fieldId, recordId])
              collectMirrorInvalidation(cfg, clearedIds)
              continue
            }

            const current = await query(
              'SELECT foreign_record_id FROM meta_links WHERE field_id = $1 AND record_id = $2',
              [fieldId, recordId],
            )
            const existingIds = (current.rows as Array<{ foreign_record_id: string }>).map(row => String(row.foreign_record_id))

            const existing = new Set(existingIds)
            const next = new Set(ids)
            const toDelete = existingIds.filter((id) => !next.has(id))
            const toInsert = ids.filter((id) => !existing.has(id))
            // The mirror projection of any foreign record gained OR lost from this forward field changed.
            collectMirrorInvalidation(cfg, [...toInsert, ...toDelete])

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
                  [h.buildId('lnk').slice(0, 50), fieldId, recordId, foreignId],
                )
              } catch (err) {
                if (isRetryableLiveLinkDatabaseConflict(err)) {
                  throw new RecordValidationError('Linked records changed concurrently; retry the write')
                }
                throw err
              }
            }
          }
        }

        updated.push({ recordId, version: nextVersion })
      }

      // The files listed are held until this write commits: a removal from another record that lists one of them
      // would not see these rows yet and delete the file. One removed since validateChanges saw it, before this
      // transaction, is refused (holdListedAttachments).
      const goneAttachment = await holdListedAttachmentsOrError({
        query,
        sheetId,
        attachmentIdsByField: attachmentWritesByRecord.flatMap(({ attachmentWrites }) => Array.from(attachmentWrites)),
      })
      if (goneAttachment) throw new RecordValidationError(goneAttachment.message)
      // The writer's own draft uploads (stored with no record) written into a record are bound to it, so the
      // draft sweep does not delete them (bindOwnDraftAttachments).
      for (const { recordId, attachmentWrites } of attachmentWritesByRecord) {
        for (const [fieldId, ids] of attachmentWrites.entries()) {
          await bindOwnDraftAttachments({ query, sheetId, recordId, fieldId, attachmentIds: ids, actorId })
        }
      }

      if (this.postCommitHooks.length && source !== 'yjs-bridge') {
        await retireYjsRecordDocuments(query, committedOwners)
      }

      // OAPI-2a §6: committed token-write audit, INSIDE the mutation txn → a failed insert rolls back the
      // write (fail-closed). No-op for session writes (no oapiAudit context).
      if (input.oapiAudit) {
        await insertCommittedAuditInTxn(query, input.oapiAudit, {
          recordIds: updated.map((u) => u.recordId),
          batchCount: updated.length,
        })
      }

      // W0-1 L6-a: seal the operation LAST — endpoint_seq = MAX(seq) across every revision this bulk op
      // wrote, event_count = the number written. No-op when inert or zero-event. This is THE multi-event
      // anchor case (G-BATCH-ENDPOINT): the endpoint sits after ALL rows, never at an intermediate seq.
      await sealOperation(query, ledger)
      // P1#2 REPLACE: same-transaction durable enqueue on the SUCCESS path (flag ON) — one event per record
      // ACTUALLY written (mirrors Step 7's per-update legacy emit: skipped records emit nothing), atomic with
      // every UPDATE + revision this bulk txn wrote. A throw anywhere above rolls back and enqueues nothing.
      // Flag OFF ⇒ no-op (Step 7 emits legacy post-commit instead).
      for (const update of updated) {
        const payload = updatedEventPayloadByRecord.get(update.recordId)
        if (payload) {
          await enqueueRecordEventIfDurable(asProducerTrx(query), 'multitable.record.updated', payload)
        }
      }
      const mirrorIds = [...mirrorInvalidationBySheet.values()].flatMap(group => [...group.recordIds])
      const mirrorOwners = this.postCommitHooks.length && source !== 'yjs-bridge'
        ? await readYjsRecordOwners(query, mirrorIds) : []
      const changedByRecord = new Map(updated.map(({ recordId }) => [
        recordId, new Set((changesByRecord.get(recordId) ?? []).map(change => change.fieldId)),
      ]))
      if (input.formulaEdit && updated.length) {
        await input.formulaEdit.record(query, sheetId, changedByRecord, !!input.formulaDefinitions?.length)
      }
      return { updates: updated, committedOwners, mirrorOwners, changedByRecord }
    })

    // -----------------------------------------------------------------------
    // Step 2: Subscriber notifications (best effort, after commit)
    // -----------------------------------------------------------------------
    for (const notification of pendingSubscriberNotifications) {
      await notifyRecordSubscribersBestEffort(
        this.pool.query.bind(this.pool),
        notification,
        'record-write',
      )
    }

    // -----------------------------------------------------------------------
    // Step 3: Post-commit hooks (best effort, immediately after commit)
    // -----------------------------------------------------------------------
    if (this.postCommitHooks.length > 0 && updates.length > 0) {
      const context: RecordPostCommitContext = {
        recordIds: updates.map((update) => update.recordId),
        committedOwners,
        sheetId,
        actorId,
        source: input.source,
      }
      for (const hook of this.postCommitHooks) {
        try {
          await hook(context)
        } catch (err) {
          console.error(
            `[record-write] Post-commit hook failed for records ${context.recordIds.join(',')} — downstream state may be stale until the next successful sync:`,
            err,
          )
        }
      }
    }

    // -----------------------------------------------------------------------
    // Step 3: Hydrate source records and calculate their formulas
    // -----------------------------------------------------------------------
    let computedRecords: Array<{ recordId: string; data: Record<string, unknown> }> | undefined
    let updatedRowsForSummaries: UniverMetaRecord[] = []
    const updatedRecordIds = updates.map(update => update.recordId)
    const handoff = input.formulaEdit?.handoff
    const changedFieldIds = [...new Set([...changedByRecord.values()].flatMap(ids => [...ids]))]
    const skipped = { count: 0 }
    const patchInputs: PatchFormulaInputs | undefined = input.formulaDefinitions?.length ? {
      editAccess: access,
      handoff,
      definitions: input.formulaDefinitions,
      readable: visiblePropertyFieldIds,
      changedByRecord,
      incomplete: new Map(),
      reads: new Map(),
      skipped,
    } : undefined
    // Keep the full hydrated data for evaluation before applying the response mask.
    let hydratedDataByRecord: Map<string, Record<string, unknown>> | undefined
    const computedFieldIds = visiblePropertyFields.filter((f) => f.type === 'lookup' || f.type === 'rollup')

    if (updates.length > 0 && (computedFieldIds.length > 0 || attachmentFields.length > 0)) {
      const rows = await loadPatchSourceRows(
        this.pool.query.bind(this.pool), sheetId, updatedRecordIds, h.normalizeJson, patchInputs?.reads,
      )
      updatedRowsForSummaries = rows

      const relationalLinkFields = fields
        .map((f) => (f.type === 'link' ? { fieldId: f.id, cfg: h.parseLinkFieldConfig(f.property) } : null))
        .filter((v): v is { fieldId: string; cfg: LinkFieldConfig } => !!v && !!v.cfg)

      const linkValuesByRecord = await h.loadLinkValuesByRecord(
        this.pool.query.bind(this.pool),
        rows.map((r) => r.id),
        relationalLinkFields,
      )

      await h.applyLookupRollup(
        this.pool.query.bind(this.pool),
        sheetId,
        fields,
        rows,
        relationalLinkFields,
        linkValuesByRecord,
        patchInputs?.incomplete,
      )

      // A-min: snapshot the FULL hydrated data BEFORE the visibility filter below mutates
      // row.data — the formula recalc uses this so a formula referencing a
      // lookup sees the actual lookup value instead of the absent-on-reload `undefined → '0'`.
      hydratedDataByRecord = new Map(rows.map((row) => [row.id, { ...row.data }]))

      for (const row of rows) {
        row.data = h.filterRecordDataByFieldIds(row.data, visiblePropertyFieldIds)
      }

      if (computedFieldIds.length > 0) {
        computedRecords = rows.map((row) => ({
          recordId: row.id,
          data: h.extractLookupRollupData(visiblePropertyFields, row.data),
        }))
      }
    }

    // -----------------------------------------------------------------------
    // Finish source formulas first. Propagate only keys that actually landed, on the
    // record that contributed them. The echo mask must never drive dependency discovery.
    const materialized = updates.length
      ? await h.recalculateFormulaFields(
          this.pool.query.bind(this.pool), sheetId, fields, updatedRecordIds,
          changedFieldIds, hydratedDataByRecord, actorId, patchInputs,
        )
      : []
    const materializedByRecord = new Map(materialized.map(record => [record.recordId, new Set(Object.keys(record.data))]))
    const versions = new Map(updates.map(update => [update.recordId, update.version]))
    const formulaRecords = materialized
      // A retry may have calculated a newer committed version. Do not attach it to this edit.
      .filter(record => record.version === undefined || versions.get(record.recordId) === record.version)
      .map(record => ({
        recordId: record.recordId,
        data: h.filterRecordDataByFieldIds(record.data, visiblePropertyFieldIds),
      }))
    const formulaByRecord = new Map(formulaRecords.map(record => [record.recordId, record.data]))
    // Step 4: Refresh the affected records one hop away.
    const relatedRecords = updates.length
      ? await h.computeDependentLookupRollupRecords(
          this.pool.query.bind(this.pool), sheetId, updatedRecordIds, changedFieldIds,
          input.formulaDefinitions && { editAccess: access, changedByRecord, materializedByRecord, skipped, handoff },
        )
      : []
    if (skipped.count) console.warn('[record-write] Skipped derived writes after a concurrent change', skipped)

    const sameSheetRelated = relatedRecords
      .filter((record) => record.sheetId === sheetId)
      .map((record) => ({
        recordId: record.recordId,
        data: h.filterRecordDataByFieldIds(record.data, visiblePropertyFieldIds),
      }))
    const crossSheetRelated = relatedRecords
      .filter((record) => record.sheetId !== sheetId)
      // The HTTP echo keeps its exact pre-FOL-1 shape — `affectedFieldIds` is unmasked
      // fan-out metadata, never part of the response contract.
      .map((record) => ({ sheetId: record.sheetId, recordId: record.recordId, data: record.data }))

    // FOL-1 (followups design 2026-06-10 §2.1): group the related records whose computed
    // values this PATCH actually invalidated (non-empty UNMASKED affected metadata — the
    // publish gate is the AFFECTED gate, NOT echo presence: the helper echoes every readable
    // linked sheet, and broadcasting on echo would fan any edit out to all of them).
    const affectedRelatedBySheet = new Map<string, { recordIds: string[]; fieldIds: Set<string> }>()
    // A directly edited row may also be a mirror or lookup dependent in this batch.
    // Keep its retired owner so delayed cleanup cannot purge a document opened after commit.
    const relatedOwners = new Map([...mirrorOwners, ...committedOwners].map(owner => [owner.recordId, owner]))
    for (const record of relatedRecords) {
      if (record.affectedFieldIds.length === 0) continue
      let group = affectedRelatedBySheet.get(record.sheetId)
      if (!group) {
        group = { recordIds: [], fieldIds: new Set<string>() }
        affectedRelatedBySheet.set(record.sheetId, group)
      }
      group.recordIds.push(record.recordId)
      for (const fieldId of record.affectedFieldIds) group.fieldIds.add(fieldId)
    }

    // Bidirectional / mirror links (design 2026-06-14 §4) — fold the forward-write mirror invalidation
    // (collected in Step 1) into the SAME affected map, so the mirror records on the paired sheet ride the
    // existing FOL-1 fan-out: post-commit Yjs invalidation (below) + the realtime invalidation broadcast
    // (Step 6). The fieldIds carry the mirror field id (a pure invalidation signal — receivers refetch
    // under their own mask; no values, no recordPatches, no forward write → no loop). De-dup recordIds vs
    // any already-present FOL-1 record on the same sheet (the affected map uses arrays).
    for (const [mirrorSheetId, group] of mirrorInvalidationBySheet.entries()) {
      let existing = affectedRelatedBySheet.get(mirrorSheetId)
      if (!existing) {
        existing = { recordIds: [], fieldIds: new Set<string>() }
        affectedRelatedBySheet.set(mirrorSheetId, existing)
      }
      const seen = new Set(existing.recordIds)
      for (const recordId of group.recordIds) {
        if (seen.has(recordId)) continue
        seen.add(recordId)
        existing.recordIds.push(recordId)
      }
      for (const mirrorFieldId of group.mirrorFieldIds) existing.fieldIds.add(mirrorFieldId)
    }

    // Hooks receive the affected group. Only direct edits and changed mirror links
    // carry document targets; a formula refresh alone leaves editors in their generation.
    if (this.postCommitHooks.length > 0 && affectedRelatedBySheet.size > 0) {
      for (const [relatedSheetId, group] of affectedRelatedBySheet.entries()) {
        const relatedContext: RecordPostCommitContext = {
          recordIds: group.recordIds,
          committedOwners: group.recordIds.flatMap(id => relatedOwners.get(id) ?? []),
          sheetId: relatedSheetId,
          actorId,
          source: input.source,
        }
        for (const hook of this.postCommitHooks) {
          try {
            await hook(relatedContext)
          } catch (err) {
            console.error(
              `[record-write] Post-commit hook failed for related records ${relatedContext.recordIds.join(',')} — downstream state may be stale until the next successful sync:`,
              err,
            )
          }
        }
      }
    }

    const mergedRecords = h.mergeComputedRecords(
      h.mergeComputedRecords(computedRecords, sameSheetRelated),
      formulaRecords,
    )

    // -----------------------------------------------------------------------
    // Step 5: Link / attachment summary rebuild
    // -----------------------------------------------------------------------
    const relationalLinkFields = fields
      .map((field) => (field.type === 'link' ? { fieldId: field.id, cfg: h.parseLinkFieldConfig(field.property) } : null))
      .filter((value): value is RelationalLinkField => !!value && !!value.cfg)

    const patchLinkSummaries =
      relationalLinkFields.length > 0 && updates.length > 0
        ? h.filterRecordFieldSummaryMap(
            h.serializeLinkSummaryMap(
              await h.buildLinkSummaries(
                this.pool.query.bind(this.pool),
                sheetId,
                updates.map((update) => ({ id: update.recordId, version: 0, data: {} })),
                relationalLinkFields,
                await h.loadLinkValuesByRecord(
                  this.pool.query.bind(this.pool),
                  updates.map((update) => update.recordId),
                  relationalLinkFields,
                ),
              ),
            ),
            visiblePropertyFieldIds,
          )
        : undefined

    const patchAttachmentSummaries =
      attachmentFields.length > 0 && updatedRowsForSummaries.length > 0
        ? h.filterRecordFieldSummaryMap(
            h.serializeAttachmentSummaryMap(
              await h.buildAttachmentSummaries(
                this.pool.query.bind(this.pool),
                sheetId,
                updatedRowsForSummaries,
                attachmentFields,
              ),
            ),
            visiblePropertyFieldIds,
          )
        : undefined

    // -----------------------------------------------------------------------
    // Step 6: Realtime broadcast
    // -----------------------------------------------------------------------
    if (updates.length > 0) {
      publishMultitableSheetRealtime({
        spreadsheetId: sheetId,
        actorId,
        source: 'multitable',
        kind: 'record-updated',
        recordIds: updates.map((update) => update.recordId),
        fieldIds: [
          ...new Set([
            ...changedFieldIds,
            ...formulaRecords.flatMap((record) => Object.keys(record.data)),
          ]),
        ],
        recordPatches: updates.map((update) => ({
          recordId: update.recordId,
          version: update.version,
          patch: {
            ...Object.fromEntries(
              (changesByRecord.get(update.recordId) ?? []).map((change) => [change.fieldId, change.value]),
            ),
            // Recomputed formula values ride along for call-payload parity with fieldIds,
            // but recordPatches NEVER reaches other clients: the shared publisher strips it
            // before broadcast and the frontend deliberately consumes no values from
            // realtime events — receivers refetch affected records under their own mask.
            ...(formulaByRecord.get(update.recordId) ?? {}),
          },
        })),
      })

      // FOL-1 (§2.1): related-record invalidation fan-out — one event per AFFECTED related
      // sheet, pure invalidation signal: fieldIds carry the UNMASKED affected ids (metadata,
      // never values — an actor-masked echo key set would hide invalidations from readers who
      // CAN see the field) and the call MUST NOT construct recordPatches. Cross-sheet events
      // omit actorId (the editor made no local edit there, so their own other tabs must
      // refetch too); the same-sheet self-link event carries it (the editor's tab already
      // merged the response echo — actorId prevents a redundant self-GET). No cycle: these
      // events only ever trigger reads on receivers, never a write path.
      for (const [relatedSheetId, group] of affectedRelatedBySheet.entries()) {
        publishMultitableSheetRealtime({
          spreadsheetId: relatedSheetId,
          ...(relatedSheetId === sheetId ? { actorId } : {}),
          source: 'multitable',
          kind: 'record-updated',
          recordIds: group.recordIds,
          fieldIds: [...group.fieldIds],
        })
      }

      // -------------------------------------------------------------------
      // Step 7: EventBus emit
      // -------------------------------------------------------------------
      // P1#2 REPLACE: flag OFF ⇒ legacy post-commit emit per written record (byte-identical — same payload
      // objects built pre-txn from the same `changesByRecord` construction); flag ON ⇒ SUPPRESSED (the
      // same-txn enqueue inside the Step-1 transaction is the delivery path — keep-both would double-deliver
      // the non-idempotent webhook sink).
      for (const update of updates) {
        const payload = updatedEventPayloadByRecord.get(update.recordId)
        if (payload) {
          emitRecordEventIfLegacy(this.eventBus, 'multitable.record.updated', payload)
        }
      }
    }

    return {
      updated: updates,
      ...(mergedRecords ? { records: mergedRecords } : {}),
      ...(patchLinkSummaries ? { linkSummaries: patchLinkSummaries } : {}),
      ...(patchAttachmentSummaries ? { attachmentSummaries: patchAttachmentSummaries } : {}),
      ...(crossSheetRelated.length > 0 ? { relatedRecords: crossSheetRelated } : {}),
      // W3-5: only echo the batchId when something was actually written under it (never point a caller's
      // history deep-link at a batch with zero revisions). W0-1 finding #1 (owner ruling 2026-07-16):
      // batch_id is DECOUPLED from operation_id — the stored batch_id is always the S1 user-action batch
      // (the caller's explicit batchId or this call's bulkBatchId), so echo THAT. Echoing the per-transaction
      // operation id would point the History deep-link at a batch id that matches ZERO stored rows for any
      // S1 multi-transaction commit.
      ...(updates.length > 0 ? { batchId: bulkBatchId } : {}),
    }
  }

  // TODO: Extract createRecord() and deleteRecord() methods in a follow-up.
  // The CREATE handler (line ~7050-7080 in univer-meta.ts) and DELETE handler
  // (line ~7130-7160) share a similar eventBus + realtime pattern but have
  // simpler transaction logic. They should be extracted in a future PR to
  // complete the shared write seam.
}
