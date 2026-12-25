/**
 * Attachment service — shared read/write/summary helpers for
 * `multitable_attachments` extracted out of the `univer-meta.ts` route.
 *
 * Scope: pure extraction. HTTP response shapes, storage semantics, and
 * permission policy are unchanged. The route keeps the auth/permission
 * layer; this service owns the storage-adapter calls, the
 * `multitable_attachments` row lifecycle, and the attachment summary
 * computation that feeds record GET responses.
 *
 * M2 slice 1 per `docs/development/multitable-service-extraction-roadmap-20260407.md`.
 */

import { randomUUID } from 'crypto'
import * as path from 'path'

import type { StorageServiceImpl } from '../services/StorageService'
import type { StorageFile } from '../types/plugin'
import { isAttachmentMetadataCommitUncertain } from './attachment-metadata-admission'
import { archiveSourceProtectionEnabled, claimDirectAttachmentPurge, stampClaimedAttachmentPurge, type AttachmentPurgeTransaction } from './attachment-purge-claim'

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

export type AttachmentQueryFn = (
  sql: string,
  params?: unknown[],
) => Promise<{ rows: unknown[]; rowCount?: number | null }>

/**
 * Minimal request surface the service needs to build attachment URLs.
 * Kept as a structural type so callers can pass an Express `Request` or a
 * lightweight stand-in from tests.
 */
export type AttachmentUrlRequestLike = {
  protocol?: string
  get(header: string): string | undefined
}

/** Shape of an attachment row as serialized for HTTP responses. */
export type MultitableAttachment = {
  id: string
  filename: string
  mimeType: string
  size: number
  url: string
  thumbnailUrl: string | null
  uploadedAt: string | null
}

export type MultitableAttachmentFieldLike = {
  id: string
  type: string
}

export type MultitableAttachmentRecordLike = {
  id: string
  data: Record<string, unknown>
}

/**
 * Subset of the multer-style file shape the upload flow needs. Avoids
 * pulling the full multer types into this module.
 */
export type AttachmentUploadFile = {
  buffer: Buffer
  originalname: string
  mimetype: string
  size: number
}

export type StoreAttachmentInput = {
  query: AttachmentQueryFn
  storage: StorageServiceImpl
  sheetId: string
  recordId: string | null
  fieldId: string | null
  file: AttachmentUploadFile
  uploaderId: string
  /** Optional override for the attachment id generator (used by tests). */
  idGenerator?: () => string
}

export type StoreAttachmentResult = {
  /** Raw DB row returned from the INSERT ... RETURNING statement. */
  row: Record<string, unknown>
  /** Metadata of the uploaded storage object (id/path/url). */
  uploaded: StorageFile
}

export type ReadAttachmentMetadataInput = {
  query: AttachmentQueryFn
  attachmentId: string
}

export type ReadAttachmentMetadataResult = {
  id: string
  sheetId: string
  recordId: string | null
  fieldId: string | null
  storageFileId: string
  /** F3 design-lock G8: the physical storage key persisted at upload (`multitable_attachments.storage_path`).
   * The download path reads the binary by THIS key (bypassing the storage provider's in-memory disk-scan
   * index), so a restart / new instance never 404s a still-present attachment (F3-2). */
  storagePath: string | null
  filename: string | null
  originalName: string | null
  mimeType: string
  size: number
}

export type ReadAttachmentForDeleteInput = {
  query: AttachmentQueryFn
  attachmentId: string
  /** Take the row's lock for the rest of the caller's transaction. */
  forUpdate?: boolean
}

export type ReadAttachmentForDeleteResult = {
  id: string
  sheetId: string
  recordId: string | null
  fieldId: string | null
  storageFileId: string
  /** F9 design-lock GF9-1 (owner CHANGES-REQUESTED P2-1①): the persisted physical storage key
   * (`multitable_attachments.storage_path`), mirroring the download path's `ReadAttachmentMetadataResult`
   * (`:104`) so the delete path can also delete the blob index-free (`deleteByKey`) instead of the
   * in-memory disk-scan `storage.delete(storageFileId)`, which drifts on restart/new-instance/rebuild. */
  storagePath: string | null
  createdBy: string | null
}

export type ReadAttachmentBinaryInput = {
  storage: StorageServiceImpl
  storageFileId: string
  /** F3 design-lock G8: the physical storage key. When present, the binary is read by key (direct,
   * index-free); a legacy row without it falls back to the id-based read. */
  storagePath?: string | null
}

export type SoftDeleteAttachmentInput = {
  query: AttachmentQueryFn
  attachmentId: string
}

export type RemoveAttachmentIfUnlistedInput = {
  query: AttachmentQueryFn
  attachmentId: string
  /** The record the request took the attachment out of; its own list is not looked at. */
  recordId: string | null
  /** Whether that record listed the attachment until now. */
  stripped: boolean
  /** The owners (`record_id`; null for a draft) the caller may delete the attachment of. */
  deletableOwnerIds: Array<string | null>
}

export type AttachmentListingTarget = {
  id: string
  /** The field the attachment is pinned to; null when it can be in any field of its sheet. */
  fieldId: string | null
}

export type FindAttachmentListingsInput = {
  query: AttachmentQueryFn
  sheetId: string
  attachments: AttachmentListingTarget[]
  /** A record whose own list is not looked at. */
  exceptRecordId?: string | null
  /**
   * Lists stored as text, and the recycle bin, are read only where the sheet has at most this many rows, and
   * rows in the recycle bin. Not given: whatever their number.
   */
  rowLimit?: number
}

export type AttachmentListings = {
  /** The live records that list each attachment. An attachment no record lists has no entry. */
  recordIds: Map<string, string[]>
  /** The attachments no live record lists, but a deleted row in the recycle bin does: a restore lists them again. */
  inRecycleBin: Set<string>
  /** False when there were more rows than `rowLimit`: an attachment found nowhere may still be listed. */
  complete: boolean
}

export type HoldListedAttachmentsInput = {
  query: AttachmentQueryFn
  sheetId: string
  /** The attachment ids the write stored, by field. */
  attachmentIdsByField: Iterable<readonly [string, readonly string[]]>
}

export type DeleteAttachmentBinaryInput = {
  transaction?: AttachmentPurgeTransaction
  storage: Pick<StorageServiceImpl, 'delete' | 'deleteByKey'>
  storageFileId: string
  /** F9 design-lock GF9-1: the persisted physical storage key. When present, the delete is index-free
   * (`deleteByKey`) — mirrors `readAttachmentBinary`'s storagePath branch. Optional/defensive only:
   * `multitable_attachments.storage_path` is NOT NULL on every row, so the `storage.delete(storageFileId)`
   * fallback below is not reachable via any real row — it exists for legacy/mocked callers that omit it. */
  storagePath?: string | null
  /** F9 design-lock GF9-2 (owner CHANGES-REQUESTED P2-1②, Option A): when BOTH `query` and `attachmentId`
   * are supplied, a physical delete that resolves without throwing (a real delete, or `deleteByKey`'s
   * internal ENOENT-as-success — see `StorageService.deleteByKey`) stamps `blob_purged_at = now()` on the
   * row, so it drops out of the compensating sweep's (`sweepMultitableAttachmentBlobPurge`) candidate set.
   * A genuine non-ENOENT failure (still swallowed here, matching existing best-effort/no-rollback
   * behavior) leaves `blob_purged_at` NULL for the sweep to retry. Optional so callers that only need the
   * physical delete (no DB handle) keep compiling unchanged. */
  query?: AttachmentQueryFn
  attachmentId?: string
}

export type BuildAttachmentSummariesInput = {
  query: AttachmentQueryFn
  req: AttachmentUrlRequestLike
  sheetId: string
  rows: MultitableAttachmentRecordLike[]
  attachmentFields: MultitableAttachmentFieldLike[]
}

export type EnsureAttachmentIdsExistInput = {
  query: AttachmentQueryFn
  sheetId: string
  fieldId: string
  attachmentIds: string[]
}

export type BindOwnDraftAttachmentsInput = {
  query: AttachmentQueryFn
  sheetId: string
  recordId: string
  fieldId: string
  attachmentIds: string[]
  /** The writer. Only attachments this user uploaded are bound; no writer (an anonymous public form) binds none. */
  actorId: string | null | undefined
}

// ---------------------------------------------------------------------------
// Internal helpers (kept private to avoid cross-importing route helpers)
// ---------------------------------------------------------------------------

function normalizeJsonArray(value: unknown): string[] {
  if (!value) return []
  if (Array.isArray(value)) {
    return value
      .map((v) => {
        if (typeof v === 'string') return v.trim()
        if (typeof v === 'number' && Number.isFinite(v)) return String(v)
        return ''
      })
      .filter((v) => v.length > 0)
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown
      return normalizeJsonArray(parsed)
    } catch {
      return []
    }
  }
  return []
}

/**
 * Parses an attachment id column value that may arrive as a JSON array, a
 * comma-separated string, or a bare id. Mirrors the behavior of
 * `normalizeLinkIds` (aliased as `normalizeAttachmentIds`) in
 * `routes/univer-meta.ts`. Duplicated here intentionally: the service
 * must not import from the route layer and the route helper still feeds
 * non-attachment call sites.
 */
export function normalizeAttachmentIds(value: unknown): string[] {
  if (value === null || value === undefined) return []

  const raw: string[] = []
  if (Array.isArray(value)) {
    for (const v of value) {
      if (typeof v === 'string') raw.push(v)
      else if (typeof v === 'number' && Number.isFinite(v)) raw.push(String(v))
    }
  } else if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0) return []
    const jsonParsed = normalizeJsonArray(trimmed)
    if (jsonParsed.length > 0) raw.push(...jsonParsed)
    else if (trimmed.includes(',')) raw.push(...trimmed.split(','))
    else raw.push(trimmed)
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    raw.push(String(value))
  }

  const seen = new Set<string>()
  return raw
    .map((v) => v.trim())
    .filter((v) => v.length > 0)
    .filter((v) => {
      if (seen.has(v)) return false
      seen.add(v)
      return true
    })
}

/**
 * Above this many rows in its sheet, or rows of it in the recycle bin, a removal does not read them for attachment
 * lists it cannot find through an index. It leaves the file to the draft sweep, which reads them once for all the
 * drafts of the sheet.
 */
export const ATTACHMENT_LISTING_ROW_LIMIT = 5000

async function loadAttachmentFieldIds(query: AttachmentQueryFn, sheetId: string): Promise<string[]> {
  const fields = await query(
    `SELECT id FROM meta_fields WHERE sheet_id = $1 AND lower(btrim(type)) = 'attachment' ORDER BY id`,
    [sheetId],
  )
  return (fields.rows as Array<{ id: unknown }>).map((field) => String(field.id))
}

/**
 * The live records of a sheet that list each of the given attachments (a copied row lists the original's files).
 *
 * Every record write stores the list as an array of ids, and that is found through the GIN index on
 * `meta_records.data`, whatever the size of the sheet: in the attachment's field, or under any key for an
 * attachment with no field. A list stored as text (a JSON array or comma-separated ids in one string, legacy)
 * cannot be found that way. For the attachments still not found, the text cells of the attachment fields are read
 * in one pass over the sheet, and with `rowLimit` only in a sheet that small.
 *
 * A deleted row waits in the recycle bin (`meta_records_trash`) with its data, and a restore puts its list back.
 * So for the attachments no live record lists, the rows of the sheet in the recycle bin are read as well, every
 * deletion of a record when there are several: one pass, the same row limit, and one more under every key for
 * the attachments with no field. That table has no index on its data.
 */
export async function findAttachmentListings(input: FindAttachmentListingsInput): Promise<AttachmentListings> {
  const { query, sheetId, attachments } = input
  const exceptRecordId = input.exceptRecordId ?? null
  const recordIds = new Map<string, string[]>()
  const inRecycleBin = new Set<string>()

  for (const attachment of attachments) {
    // `[*]` also takes a bare id: the path is lax, so a value that is not an array counts as an array of one.
    const found = attachment.fieldId
      ? await query(
          `SELECT r.id FROM meta_records r
           WHERE r.sheet_id = $1 AND r.id IS DISTINCT FROM $2::text
             AND (r.data @> $3::jsonb OR r.data @> $4::jsonb)
           ORDER BY r.id`,
          [
            sheetId,
            exceptRecordId,
            JSON.stringify({ [attachment.fieldId]: [attachment.id] }),
            JSON.stringify({ [attachment.fieldId]: attachment.id }),
          ],
        )
      : await query(
          `SELECT r.id FROM meta_records r
           WHERE r.sheet_id = $1 AND r.id IS DISTINCT FROM $2::text
             AND r.data @? $3::jsonpath
           ORDER BY r.id`,
          [sheetId, exceptRecordId, `$.*[*] ? (@ == ${JSON.stringify(attachment.id)})`],
        )
    const listedBy = (found.rows as Array<{ id: unknown }>).map((record) => String(record.id))
    if (listedBy.length > 0) recordIds.set(attachment.id, listedBy)
  }

  const notFound = attachments.filter((attachment) => !recordIds.has(attachment.id))
  if (notFound.length === 0) return { recordIds, inRecycleBin, complete: true }
  if (input.rowLimit !== undefined) {
    const larger = await query('SELECT 1 FROM meta_records WHERE sheet_id = $1 OFFSET $2 LIMIT 1', [sheetId, input.rowLimit])
    if (larger.rows.length > 0) return { recordIds, inRecycleBin, complete: false }
  }

  // The fields a list of these attachments can be in as text: its own, or for one with no field every attachment
  // field the sheet has.
  const fieldIds = new Set<string>()
  for (const attachment of notFound) {
    if (attachment.fieldId) fieldIds.add(attachment.fieldId)
  }
  if (notFound.some((attachment) => !attachment.fieldId)) {
    for (const fieldId of await loadAttachmentFieldIds(query, sheetId)) fieldIds.add(fieldId)
  }
  const listedIn = (cell: unknown, fieldId: unknown): AttachmentListingTarget[] => {
    const listed = new Set(normalizeAttachmentIds(cell))
    return notFound.filter((attachment) =>
      listed.has(attachment.id) && (!attachment.fieldId || attachment.fieldId === String(fieldId)))
  }

  const textCells = fieldIds.size === 0 ? { rows: [] } : await query(
    `SELECT r.id AS record_id, f.id AS field_id, r.data ->> f.id AS cell
     FROM meta_records r
     CROSS JOIN unnest($2::text[]) AS f(id)
     WHERE r.sheet_id = $1 AND r.id IS DISTINCT FROM $3::text
       AND jsonb_typeof(r.data -> f.id) = 'string'
     ORDER BY r.id`,
    [sheetId, Array.from(fieldIds).sort(), exceptRecordId],
  )
  for (const cell of textCells.rows as Array<{ record_id: unknown; field_id: unknown; cell: unknown }>) {
    for (const attachment of listedIn(cell.cell, cell.field_id)) {
      const listedBy = recordIds.get(attachment.id) ?? []
      if (!listedBy.includes(String(cell.record_id))) listedBy.push(String(cell.record_id))
      recordIds.set(attachment.id, listedBy)
    }
  }

  const unlisted = notFound.filter((attachment) => !recordIds.has(attachment.id))
  if (unlisted.length === 0) return { recordIds, inRecycleBin, complete: true }
  if (input.rowLimit !== undefined) {
    const larger = await query('SELECT 1 FROM meta_records_trash WHERE sheet_id = $1 OFFSET $2 LIMIT 1', [sheetId, input.rowLimit])
    if (larger.rows.length > 0) return { recordIds, inRecycleBin, complete: false }
  }
  // The cells that are an array with one of the ids in it, or text.
  const binCells = fieldIds.size === 0 ? { rows: [] } : await query(
    `SELECT f.id AS field_id, t.data -> f.id AS cell
     FROM meta_records_trash t
     CROSS JOIN unnest($2::text[]) AS f(id)
     WHERE t.sheet_id = $1
       AND ((t.data -> f.id) ?| $3::text[] OR jsonb_typeof(t.data -> f.id) = 'string')`,
    [sheetId, Array.from(fieldIds).sort(), unlisted.map((attachment) => attachment.id)],
  )
  for (const cell of binCells.rows as Array<{ field_id: unknown; cell: unknown }>) {
    for (const attachment of listedIn(cell.cell, cell.field_id)) {
      if (!recordIds.has(attachment.id)) inRecycleBin.add(attachment.id)
    }
  }
  // An attachment with no field is looked for under every key, as among the live records: a deleted row keeps
  // the cell of a column that the sheet has no more, and that is how the attachment came to have no field.
  const anyKeyIds = unlisted.filter((attachment) => !attachment.fieldId).map((attachment) => attachment.id)
  if (anyKeyIds.length > 0) {
    const anyKeyCells = await query(
      `SELECT cell.value AS cell
       FROM meta_records_trash t
       CROSS JOIN LATERAL jsonb_each(t.data) AS cell(key, value)
       WHERE t.sheet_id = $1 AND cell.value ?| $2::text[]`,
      [sheetId, anyKeyIds],
    )
    for (const cell of anyKeyCells.rows as Array<{ cell: unknown }>) {
      for (const attachmentId of normalizeAttachmentIds(cell.cell)) {
        if (anyKeyIds.includes(attachmentId)) inRecycleBin.add(attachmentId)
      }
    }
  }
  return { recordIds, inRecycleBin, complete: true }
}

function isImageMimeType(mimeType: string | null | undefined): boolean {
  return typeof mimeType === 'string' && mimeType.toLowerCase().startsWith('image/')
}

function buildAttachmentUrl(req: AttachmentUrlRequestLike, attachmentId: string, thumbnail: boolean = false): string {
  const protocol = req.protocol || 'http'
  const host = req.get('host') || 'localhost:8900'
  const query = thumbnail ? '?thumbnail=true' : ''
  return `${protocol}://${host}/api/multitable/attachments/${encodeURIComponent(attachmentId)}${query}`
}

function buildAttachmentId(): string {
  return `att_${randomUUID()}`.slice(0, 50)
}

// ---------------------------------------------------------------------------
// Serializers
// ---------------------------------------------------------------------------

/**
 * Converts a raw `multitable_attachments` row (as returned from PG) into
 * the HTTP response shape used across the route.
 */
export function serializeAttachmentRow(
  req: AttachmentUrlRequestLike,
  row: Record<string, unknown>,
): MultitableAttachment {
  const id = String(row.id)
  const mimeType = typeof row.mime_type === 'string' ? row.mime_type : 'application/octet-stream'
  const filename =
    typeof row.filename === 'string'
      ? row.filename
      : typeof row.original_name === 'string'
        ? row.original_name
        : id
  const size = Number(row.size ?? 0)
  return {
    id,
    filename,
    mimeType,
    size,
    url: buildAttachmentUrl(req, id),
    thumbnailUrl: isImageMimeType(mimeType) ? buildAttachmentUrl(req, id, true) : null,
    uploadedAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : typeof row.created_at === 'string'
          ? row.created_at
          : null,
  }
}

/**
 * Flattens a nested summary `Map` into plain-object form for JSON
 * serialization. Mirrors the inline helper the PATCH/GET routes used.
 */
export function serializeAttachmentSummaryMap(
  attachmentSummaries: Map<string, Map<string, MultitableAttachment[]>>,
): Record<string, Record<string, MultitableAttachment[]>> {
  return Object.fromEntries(
    Array.from(attachmentSummaries.entries()).map(([recordId, fieldMap]) => [
      recordId,
      Object.fromEntries(Array.from(fieldMap.entries()).map(([fieldId, summaries]) => [fieldId, summaries])),
    ]),
  )
}

// ---------------------------------------------------------------------------
// Existence checks & summary builders
// ---------------------------------------------------------------------------

/**
 * Confirms that every id in `attachmentIds` exists under the given sheet
 * and either has no `field_id` pinning or points at `fieldId`. Returns a
 * human-readable error string on mismatch, `null` on success. Preserves
 * the exact error phrasing the inline route helper emitted.
 */
export async function ensureAttachmentIdsExist(
  input: EnsureAttachmentIdsExistInput,
): Promise<string | null> {
  const { query, sheetId, fieldId, attachmentIds } = input
  if (attachmentIds.length === 0) return null

  const result = await query(
    `SELECT id, field_id
     FROM multitable_attachments
     WHERE sheet_id = $1
       AND deleted_at IS NULL
       AND id = ANY($2::text[])`,
    [sheetId, attachmentIds],
  )
  const rows = result.rows as Array<{ id: string; field_id: string | null }>
  const found = new Set(rows.map((row) => String(row.id)))
  const missing = attachmentIds.filter((id) => !found.has(id))
  if (missing.length > 0) {
    return `Attachment(s) not found: ${missing.join(', ')}`
  }
  const mismatchedField = rows.find((row) => row.field_id && String(row.field_id) !== fieldId)
  if (mismatchedField) {
    return `Attachment belongs to a different field: ${mismatchedField.id}`
  }
  return null
}

/**
 * Binds the writer's own draft attachments to the record a write just stored them in. Call it inside the
 * write's transaction, after the record row is written, with the field's ids as stored.
 *
 * A file uploaded before its record existed (a create form: the upload carries no recordId) is stored with
 * `record_id` NULL, and nothing bound it later. Bound here, the row is no longer a draft: the draft sweep
 * (`cleanupOrphanMultitableAttachments`, attachment-orphan-retention.ts) leaves it without looking at any
 * record's list, and the attachment delete route strips it from this record's list also when the request
 * names no record (it then reads the row's record and field).
 *
 * Only a row that is still a draft (`record_id` NULL, not deleted), in this sheet, pinned to this field or
 * to none, and uploaded by this writer (`created_by`, the id the upload route stores) is bound. Anything
 * else is left as it is: a row already bound (to this record or another), another user's draft, a deleted
 * row. A NULL `field_id` is set to this field so the delete route can find the list.
 *
 * The UPDATE runs only when the SELECT found such a row, and repeats every condition, so a row that changed
 * in between is not bound.
 */
export async function bindOwnDraftAttachments(input: BindOwnDraftAttachmentsInput): Promise<string[]> {
  const { query, sheetId, recordId, fieldId, attachmentIds } = input
  const actorId = typeof input.actorId === 'string' ? input.actorId.trim() : ''
  if (!actorId || attachmentIds.length === 0) return []

  const result = await query(
    `SELECT id, field_id, record_id, created_by
     FROM multitable_attachments
     WHERE sheet_id = $1
       AND deleted_at IS NULL
       AND id = ANY($2::text[])`,
    [sheetId, attachmentIds],
  )
  const rows = result.rows as Array<{ id: unknown; field_id?: unknown; record_id?: unknown; created_by?: unknown }>
  const draftIds = rows
    .filter((row) => (row.record_id === null || row.record_id === undefined)
      && typeof row.created_by === 'string' && row.created_by === actorId
      && (!row.field_id || String(row.field_id) === fieldId))
    .map((row) => String(row.id))
  if (draftIds.length === 0) return []

  const updated = await query(
    `UPDATE multitable_attachments
        SET record_id = $3,
            field_id = COALESCE(field_id, $4),
            updated_at = now()
      WHERE sheet_id = $1
        AND id = ANY($2::text[])
        AND record_id IS NULL
        AND deleted_at IS NULL
        AND (field_id IS NULL OR field_id = $4)
        AND created_by = $5
      RETURNING id`,
    [sheetId, draftIds, recordId, fieldId, actorId],
  )
  return (updated.rows as Array<{ id: unknown }>).map((row) => String(row.id))
}

/**
 * Holds the attachments a write lists until the write commits, and returns the ones that are gone (deleted, or
 * not of this sheet). Call it in the write's transaction after every record row is written, so the lock order
 * stays record, then attachment.
 *
 * A removal deletes a file only when no record lists it, and cannot see a listing that is not committed yet.
 * It takes the attachment row FOR UPDATE before it looks (removeAttachmentIfUnlisted, the draft sweep), so one
 * of the two waits: the removal then finds the new listing, or this write finds the file gone and is refused.
 * FOR KEY SHARE is the weakest lock that conflicts with that FOR UPDATE: writers do not wait for each other,
 * nor does the bind of a draft. The ids are locked in a fixed order. No ids, no statement.
 */
export async function holdListedAttachments(input: HoldListedAttachmentsInput): Promise<string[]> {
  const { query, sheetId } = input
  const ids = new Set<string>()
  for (const [, attachmentIds] of input.attachmentIdsByField) {
    for (const attachmentId of attachmentIds) ids.add(attachmentId)
  }
  if (ids.size === 0) return []

  const held = await query(
    `SELECT id
     FROM multitable_attachments
     WHERE sheet_id = $1
       AND id = ANY($2::text[])
       AND deleted_at IS NULL
     ORDER BY id
     FOR KEY SHARE`,
    [sheetId, Array.from(ids).sort()],
  )
  const found = new Set((held.rows as Array<{ id: unknown }>).map((row) => String(row.id)))
  return Array.from(ids).filter((id) => !found.has(id))
}

/**
 * holdListedAttachments for a write that validated its ids before its transaction: the field a missing id was
 * written to and the message `ensureAttachmentIdsExist` gives, or null when every id is held.
 */
export async function holdListedAttachmentsOrError(
  input: HoldListedAttachmentsInput,
): Promise<{ fieldId: string; message: string } | null> {
  const writes = Array.from(input.attachmentIdsByField)
  const gone = new Set(await holdListedAttachments({ ...input, attachmentIdsByField: writes }))
  if (gone.size === 0) return null
  for (const [fieldId, attachmentIds] of writes) {
    const missing = attachmentIds.filter((id) => gone.has(id))
    if (missing.length > 0) return { fieldId, message: `Attachment(s) not found: ${missing.join(', ')}` }
  }
  return null
}

/**
 * Builds a `{recordId -> {fieldId -> MultitableAttachment[]}}` map used by
 * record list and record GET responses. Only returns rows that match the
 * record's attachment fields (and respects field-scoped `field_id`
 * pinning on the attachment row).
 */
export async function buildAttachmentSummaries(
  input: BuildAttachmentSummariesInput,
): Promise<Map<string, Map<string, MultitableAttachment[]>>> {
  const { query, req, sheetId, rows, attachmentFields } = input
  const result = new Map<string, Map<string, MultitableAttachment[]>>()
  if (rows.length === 0 || attachmentFields.length === 0) return result

  const attachmentFieldIds = new Set(attachmentFields.map((field) => field.id))
  const attachmentIds = new Set<string>()

  for (const row of rows) {
    for (const field of attachmentFields) {
      for (const attachmentId of normalizeAttachmentIds(row.data[field.id])) {
        attachmentIds.add(attachmentId)
      }
    }
  }

  const idList = Array.from(attachmentIds)
  if (idList.length === 0) return result

  const attachmentRes = await query(
    `SELECT id, sheet_id, record_id, field_id, filename, original_name, mime_type, size, created_at
     FROM multitable_attachments
     WHERE sheet_id = $1
       AND deleted_at IS NULL
       AND id = ANY($2::text[])`,
    [sheetId, idList],
  )

  const attachmentById = new Map<string, Record<string, unknown>>()
  for (const row of attachmentRes.rows as Array<Record<string, unknown>>) {
    attachmentById.set(String(row.id), row)
  }

  for (const row of rows) {
    const byField = new Map<string, MultitableAttachment[]>()
    for (const field of attachmentFields) {
      const summaries = normalizeAttachmentIds(row.data[field.id])
        .map((attachmentId) => attachmentById.get(attachmentId))
        .filter((attachmentRow): attachmentRow is Record<string, unknown> => {
          if (!attachmentRow) return false
          if (attachmentRow.field_id && !attachmentFieldIds.has(String(attachmentRow.field_id))) return false
          return !attachmentRow.field_id || String(attachmentRow.field_id) === field.id
        })
        .map((attachmentRow) => serializeAttachmentRow(req, attachmentRow))

      if (summaries.length > 0) {
        byField.set(field.id, summaries)
      }
    }

    if (byField.size > 0) {
      result.set(row.id, byField)
    }
  }

  return result
}

// ---------------------------------------------------------------------------
// Upload / store
// ---------------------------------------------------------------------------

/**
 * Writes a binary to the provided storage adapter, inserts a
 * `multitable_attachments` row, and returns both. On DB failure the
 * binary is best-effort cleaned from storage to avoid orphan blobs
 * (matching the route-layer behavior).
 *
 * The caller is responsible for auth/permission checks, for confirming
 * the sheet/record exist, and for proving the target field is of type
 * `attachment`. This function assumes those checks have already passed.
 */
export async function storeAttachment(
  input: StoreAttachmentInput,
): Promise<StoreAttachmentResult> {
  const { query, storage, sheetId, recordId, fieldId, file, uploaderId } = input
  const idGenerator = input.idGenerator ?? buildAttachmentId

  const extension = path.extname(file.originalname || '')
  const storageFilename = `${randomUUID()}${extension}`

  const upload = archiveSourceProtectionEnabled()
    ? storage.uploadContentAddressed.bind(storage) : storage.upload.bind(storage)
  const uploaded = await upload(file.buffer, {
    filename: storageFilename,
    contentType: file.mimetype,
    path: path.join(sheetId, fieldId ?? 'unassigned'),
    metadata: {
      originalName: file.originalname,
      sheetId,
      ...(recordId ? { recordId } : {}),
      ...(fieldId ? { fieldId } : {}),
    },
  })

  try {
    const attachmentId = idGenerator()
    const insert = await query(
      `INSERT INTO multitable_attachments
         (id, sheet_id, record_id, field_id, storage_file_id, filename, original_name, mime_type, size, storage_path, storage_provider, metadata, created_by)
       VALUES
         ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13)
       RETURNING id, filename, original_name, mime_type, size, created_at`,
      [
        attachmentId,
        sheetId,
        recordId,
        fieldId,
        uploaded.id,
        file.originalname || storageFilename,
        file.originalname || null,
        file.mimetype || 'application/octet-stream',
        file.size,
        uploaded.path,
        'local',
        JSON.stringify({
          storageFileId: uploaded.id,
          storageUrl: uploaded.url,
        }),
        uploaderId,
      ],
    )
    const row = (insert.rows as Array<Record<string, unknown>>)[0]
    return { row, uploaded }
  } catch (dbErr) {
    if (!isAttachmentMetadataCommitUncertain(dbErr)) {
      try {
        await storage.delete(uploaded.id)
      } catch {
        // best-effort cleanup after DB failure
      }
    }
    throw dbErr
  }
}

// ---------------------------------------------------------------------------
// Read / download
// ---------------------------------------------------------------------------

/**
 * Fetches the small column set needed to authorise and serve an
 * attachment download. Returns `null` when the id is not found or the
 * row is soft-deleted.
 */
export async function readAttachmentMetadata(
  input: ReadAttachmentMetadataInput,
): Promise<ReadAttachmentMetadataResult | null> {
  const { query, attachmentId } = input
  const result = await query(
    `SELECT id, sheet_id, record_id, field_id, storage_file_id, storage_path, filename, original_name, mime_type, size
     FROM multitable_attachments
     WHERE id = $1 AND deleted_at IS NULL`,
    [attachmentId],
  )
  const row = (result.rows as Array<Record<string, unknown>>)[0]
  if (!row) return null
  return {
    id: String(row.id),
    // Non-string sheet_id is normalized to '' so the route can fail closed
    // before any storage read.
    sheetId: typeof row.sheet_id === 'string' ? row.sheet_id : '',
    recordId: typeof row.record_id === 'string' ? row.record_id : null,
    fieldId: typeof row.field_id === 'string' ? row.field_id : null,
    storageFileId: String(row.storage_file_id),
    storagePath: typeof row.storage_path === 'string' ? row.storage_path : null,
    filename: typeof row.filename === 'string' ? row.filename : null,
    originalName: typeof row.original_name === 'string' ? row.original_name : null,
    mimeType: typeof row.mime_type === 'string' ? row.mime_type : 'application/octet-stream',
    size: Number(row.size ?? 0),
  }
}

/**
 * Reads the binary bytes for an attachment. F3 design-lock G8: reads by the persisted physical
 * `storage_path` (`downloadByKey`) — the SAME deterministic-key read files.ts uses — so a restart / new
 * process never 404s a still-present attachment through the storage provider's drifting in-memory
 * disk-scan index (F3-2). `storage_path` has been populated on every `storeAttachment` insert since the
 * feature shipped, so this is the normal path; a row without it (defensive) falls back to the legacy
 * id-based read.
 */
export async function readAttachmentBinary(
  input: ReadAttachmentBinaryInput,
): Promise<Buffer> {
  const { storage, storageFileId, storagePath } = input
  if (typeof storagePath === 'string' && storagePath.length > 0) {
    return storage.downloadByKey(storagePath)
  }
  return storage.download(storageFileId)
}

/**
 * Selects the columns the delete flow needs to authorise the request,
 * maintain record data, and remove the storage blob. Returns `null` when
 * the attachment does not exist or has already been soft-deleted.
 */
export async function readAttachmentForDelete(
  input: ReadAttachmentForDeleteInput,
): Promise<ReadAttachmentForDeleteResult | null> {
  const { query, attachmentId, forUpdate } = input
  const result = await query(
    `SELECT id, sheet_id, record_id, field_id, storage_file_id, storage_path, created_by
     FROM multitable_attachments
     WHERE id = $1 AND deleted_at IS NULL${forUpdate ? ' FOR UPDATE' : ''}`,
    [attachmentId],
  )
  const row = (result.rows as Array<Record<string, unknown>>)[0]
  if (!row) return null
  return {
    id: String(row.id),
    sheetId: String(row.sheet_id),
    recordId: typeof row.record_id === 'string' ? row.record_id : null,
    fieldId: typeof row.field_id === 'string' ? row.field_id : null,
    storageFileId: String(row.storage_file_id),
    storagePath: typeof row.storage_path === 'string' ? row.storage_path : null,
    createdBy: typeof row.created_by === 'string' ? row.created_by : null,
  }
}

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

/**
 * Soft-deletes the attachment row by setting `deleted_at`/`updated_at`.
 * The caller is expected to run this inside the same transaction that
 * patches the owning record's data column so that the two mutations
 * stay consistent with each other.
 */
export async function softDeleteAttachmentRow(
  input: SoftDeleteAttachmentInput,
): Promise<void> {
  const { query, attachmentId } = input
  await query(
    'UPDATE multitable_attachments SET deleted_at = now(), updated_at = now() WHERE id = $1',
    [attachmentId],
  )
}

/**
 * After a record stopped listing an attachment: soft-deletes the attachment's row only when no other live record
 * of the sheet lists it (a copied row lists the original's files). Returns whether it did, i.e. whether the
 * caller removes the stored file. Call it in the transaction that changed the record, after that change.
 *
 * The attachment row is locked before the records are read, so of two removals at the same time the second sees
 * what the first did: the last one deletes. A write that lists the file holds the same row until it commits
 * (holdListedAttachments), so its record is seen here too. Lock order is record, then attachment, as for every
 * other writer.
 *
 * Still listed elsewhere: the row is bound to one of the records that list it, unless its record still does, or
 * it belongs to a record (or is a draft) the caller may not delete it from: then it stays where it is.
 * Listed nowhere, but belonging to a record (or draft) the caller may not delete it from: the row becomes a
 * draft again and the draft sweep takes it. The same when the sheet is too large to be read here for lists
 * stored as text (ATTACHMENT_LISTING_ROW_LIMIT): the sweep reads it, and deletes the file or binds it. And the
 * same when only a deleted row in the recycle bin lists the file: the sweep keeps such a draft, and a restore of
 * the row finds its file.
 */
export async function removeAttachmentIfUnlisted(input: RemoveAttachmentIfUnlistedInput): Promise<boolean> {
  const { query, attachmentId, recordId, stripped, deletableOwnerIds } = input
  const row = await readAttachmentForDelete({ query, attachmentId, forUpdate: true })
  if (!row) return false

  const listings = await findAttachmentListings({
    query,
    sheetId: row.sheetId,
    attachments: [{ id: attachmentId, fieldId: row.fieldId }],
    exceptRecordId: recordId,
    rowLimit: ATTACHMENT_LISTING_ROW_LIMIT,
  })
  const listedBy = listings.recordIds.get(attachmentId) ?? []
  // The caller's say over the file is over its present owner. Editing a record that lists it is none: without
  // this, listing a foreign file in two records of one's own and removing it from both would hand it over at the
  // first removal and delete it at the second.
  const mayDelete = deletableOwnerIds.includes(row.recordId)
  if (listedBy.length > 0) {
    if ((row.recordId && listedBy.includes(row.recordId)) || !mayDelete) return false
    // SKIP LOCKED: waiting for a record another removal holds could deadlock. With none free the row keeps its
    // record; whoever removes the file from the last record that lists it settles the row then.
    await query(
      `UPDATE multitable_attachments
       SET record_id = COALESCE(
             (SELECT id FROM meta_records WHERE id = ANY($2::text[]) ORDER BY id LIMIT 1 FOR KEY SHARE SKIP LOCKED),
             record_id),
           updated_at = now()
       WHERE id = $1`,
      [attachmentId, listedBy],
    )
    return false
  }

  if (mayDelete && listings.complete && !listings.inRecycleBin.has(attachmentId)) {
    await softDeleteAttachmentRow({ query, attachmentId })
    return true
  }
  if (row.recordId && (mayDelete || stripped)) {
    await query('UPDATE multitable_attachments SET record_id = NULL, updated_at = now() WHERE id = $1', [attachmentId])
  }
  return false
}

/**
 * Best-effort removal of the underlying storage blob. Intentionally
 * swallows errors to mirror the route-layer behavior where a failed
 * storage delete must not roll back the DB soft-delete.
 *
 * F9 design-lock GF9-1 (owner CHANGES-REQUESTED P2-1①, mirrors F5's files.ts root-cause fix): deletes by
 * the persisted `storagePath` (`storage.deleteByKey`, index-free) when present, instead of the in-memory
 * disk-scan `storage.delete(storageFileId)`, which drifts (misses) after a restart/new instance/index
 * rebuild — not just on a genuine storage failure. `storagePath` is NOT NULL on every real row; the
 * `storage.delete` branch is a defensive fallback for legacy/mocked callers only.
 *
 * GF9-2 (Option A): when the caller also supplies `query` + `attachmentId`, a delete that resolves
 * without throwing (a real delete, or `deleteByKey`'s own ENOENT-as-success) stamps
 * `blob_purged_at = now()` so the compensating sweep (`sweepMultitableAttachmentBlobPurge`) never
 * re-selects this row. The stamp itself is best-effort too — a failed UPDATE here just means the sweep
 * retries the (already idempotent) physical delete next tick.
 */
export async function deleteAttachmentBinary(
  input: DeleteAttachmentBinaryInput,
): Promise<void> {
  const { storage, storageFileId, storagePath, query, attachmentId } = input
  const sourceProtected = archiveSourceProtectionEnabled()
  try {
    if (sourceProtected) {
      if (!input.transaction || !attachmentId || !query) return
      if (!await claimDirectAttachmentPurge(input.transaction, attachmentId, storageFileId, storagePath)) return
    }
    if (typeof storagePath === 'string' && storagePath.length > 0) {
      await storage.deleteByKey(storagePath)
    } else {
      await storage.delete(storageFileId)
    }
  } catch {
    // best-effort cleanup; mirrors route behavior. A genuine (non-ENOENT) physical-delete failure leaves
    // blob_purged_at unstamped below — never reached — so the compensating sweep retries it.
    return
  }

  if (query && attachmentId) {
    try {
      if (sourceProtected) {
        await stampClaimedAttachmentPurge(query, attachmentId, storagePath)
        return
      }
      await query(
        'UPDATE multitable_attachments SET blob_purged_at = now() WHERE id = $1 AND blob_purged_at IS NULL',
        [attachmentId],
      )
    } catch {
      // best-effort stamp; a failed UPDATE is not a data-integrity issue — the compensating sweep will
      // simply pick this row up next tick and retry the (idempotent) delete.
    }
  }
}
