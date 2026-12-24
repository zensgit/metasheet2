import * as fs from 'fs/promises'
import * as path from 'path'
import { Logger } from '../core/logger'
import { query, transaction } from '../db/pg'
import { fenceWriterEntry, type FenceQuery, SheetWriterBlockedError } from './canonical-sheet-fence'
import { isDatabaseSchemaError } from '../utils/database-errors'
import { resolveWithinBase } from '../services/StorageService'
import { findAttachmentListings, normalizeAttachmentIds } from './attachment-service'
import { hasActiveArchiveSourcePin, markAttachmentPurgeClaim, stampClaimedAttachmentPurge } from './attachment-purge-claim'

type AttachmentTransaction = <T>(work: (client: { query: FenceQuery }) => Promise<T>) => Promise<T>

export type MultitableAttachmentCleanupOptions = {
  retentionHours?: number
  intervalMs?: number
  batchSize?: number
  logger?: Logger
  queryFn?: typeof query
  transactionFn?: AttachmentTransaction
  storage?: {
    delete(storageFileId: string, storagePath: string): Promise<void>
  }
}

type DraftAttachmentRow = {
  id: string
  sheet_id: string
  field_id: string | null
  storage_file_id: string
  storage_path: string
}

type AttachmentCleanupResult = {
  inspected: number
  deleted: number
  skipped: number
}

// F10 design-lock (2026-07-11), GF10-1 — owner P1 finding: this base MUST be read lazily (call-time, not
// module-load-time) so `resolveWithinBase` below is exercised against whatever `ATTACHMENT_PATH` is
// active when the deleter actually runs (tests included) — a frozen module-load constant would silently
// re-introduce an untestable default. No production behavior change: `ATTACHMENT_PATH` is set before the
// process starts either way.
function getDefaultAttachmentPath(): string {
  return process.env.ATTACHMENT_PATH || path.join(process.cwd(), 'data', 'attachments')
}

// F10 design-lock (2026-07-11), GF10-1 — owner P1 root-escape fix: F9 introduced these default deleters
// with a bare `path.join(base, storagePath)`, which lets a `storagePath` containing `../` (malformed,
// corrupt, or legacy data) resolve OUTSIDE the attachment storage root before `fs.unlink` — deleting an
// arbitrary file on the host. `resolveWithinBase` (the same containment floor F3 already enforces for
// `files.ts`/`StorageService.ts`) throws instead of resolving once the escape is detected. Containment:
// NEVER unlink a path outside the storage base — no exceptions, no join fallback.
async function deleteLocalAttachment(_storageFileId: string, storagePath: string): Promise<void> {
  const fullPath = resolveWithinBase(getDefaultAttachmentPath(), storagePath)
  await fs.unlink(fullPath)
}

function parseRetentionHours(raw: string | undefined): number {
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return 24
  return Math.min(Math.max(Math.floor(parsed), 1), 24 * 30)
}

function parseIntervalMs(raw: string | undefined): number {
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return 60 * 60 * 1000
  return Math.min(Math.max(Math.floor(parsed), 10_000), 24 * 60 * 60 * 1000)
}

function parseBatchSize(raw: string | undefined): number {
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return 100
  return Math.min(Math.max(Math.floor(parsed), 1), 1000)
}

function isEnabled(): boolean {
  if (process.env.MULTITABLE_ATTACHMENT_CLEANUP_ENABLED) {
    return process.env.MULTITABLE_ATTACHMENT_CLEANUP_ENABLED === 'true'
  }
  return process.env.NODE_ENV === 'production'
}

function isMissingStorageFile(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const message = error.message.toLowerCase()
  return message.includes('file not found') || message.includes('enoent')
}

function isArchiveSourcePinGuardEnabled(): boolean {
  return process.env.MULTITABLE_RECOVERY_ARCHIVE_ENABLED === 'true'
    && process.env.MULTITABLE_ENABLE_WRITER_FENCE === 'true'
}

// Admission takes the same sheet fence and rejects durable purge claims, including deleted rows.

/** The key under which every one of the given records that lists the attachment lists it, or null when they differ. */
async function soleListingFieldId(queryFn: FenceQuery, attachmentId: string, recordIds: string[]): Promise<string | null> {
  const records = await queryFn('SELECT data FROM meta_records WHERE id = ANY($1::text[])', [recordIds])
  const keys = new Set<string>()
  for (const record of records.rows as Array<{ data?: unknown }>) {
    const data = record.data && typeof record.data === 'object' ? record.data as Record<string, unknown> : {}
    for (const [key, cell] of Object.entries(data)) {
      if (normalizeAttachmentIds(cell).includes(attachmentId)) keys.add(key)
    }
  }
  return keys.size === 1 ? Array.from(keys)[0] : null
}

/**
 * Settles the old drafts of one sheet in one transaction: a draft a live record lists is bound to such a record
 * (so it is no draft any more and the sweep does not come back to it), the others are deleted. A draft only a
 * deleted row in the recycle bin lists is kept for the restore of that row, and put off: with a new `updated_at`
 * it is looked at again after another retention time, not on every run.
 *
 * The draft rows are locked first and the records read after. A write that lists a draft holds its row until it
 * commits (holdListedAttachments), so this waits for that write and then sees its record; a write that comes
 * later finds the draft deleted and is refused. The records are read once for all the drafts of the sheet.
 *
 * No stored file is removed here: were the transaction rolled back after that, its drafts would be live again
 * and their files gone. A draft to delete gets its tombstone and a purge claim, and the caller removes the stored
 * file once both are committed (`claimed`, purgeClaimedDraft). With the archive source-pin guard this runs under
 * the sheet fence, and a pinned draft is left alone.
 */
async function settleSheetDrafts(input: {
  transactionFn: AttachmentTransaction
  sheetId: string
  draftIds: string[]
  sourcePinGuard: boolean
}): Promise<{ skipped: number; claimed: DraftAttachmentRow[] }> {
  const { sheetId, sourcePinGuard } = input
  return input.transactionFn(async ({ query: transactionQuery }) => {
    if (sourcePinGuard) await fenceWriterEntry(transactionQuery, sheetId)
    const locked = await transactionQuery(
      `SELECT id, sheet_id, field_id, storage_file_id, storage_path
         FROM multitable_attachments
        WHERE sheet_id = $1
          AND id = ANY($2::text[])
          AND record_id IS NULL
          AND deleted_at IS NULL
        ORDER BY id
        FOR UPDATE`,
      [sheetId, input.draftIds],
    )
    const drafts = locked.rows as DraftAttachmentRow[]
    let skipped = input.draftIds.length - drafts.length
    const claimed: DraftAttachmentRow[] = []
    if (drafts.length === 0) return { skipped, claimed }

    const listings = await findAttachmentListings({
      query: transactionQuery,
      sheetId,
      attachments: drafts.map((draft) => ({ id: String(draft.id), fieldId: draft.field_id ? String(draft.field_id) : null })),
    })
    for (const draft of drafts) {
      const listedBy = listings.recordIds.get(String(draft.id))
      if (listedBy) {
        // SKIP LOCKED: a write that holds one of these records may be waiting for this draft's row. With none
        // free the draft stays one, and is looked at again after another retention time.
        // A draft with no field gets the one field all its lists are in, when there is one: the download then
        // checks that field, and a removal reads it alone.
        const fieldId = draft.field_id ? null : await soleListingFieldId(transactionQuery, String(draft.id), listedBy)
        await transactionQuery(
          `UPDATE multitable_attachments
              SET record_id = (SELECT id FROM meta_records WHERE id = ANY($2::text[]) ORDER BY id LIMIT 1 FOR KEY SHARE SKIP LOCKED),
                  field_id = COALESCE(field_id, (SELECT id FROM meta_fields WHERE id = $3 AND sheet_id = $4 AND lower(btrim(type)) = 'attachment')),
                  updated_at = now()
            WHERE id = $1`,
          [draft.id, listedBy, fieldId, sheetId],
        )
        skipped += 1
        continue
      }
      if (listings.inRecycleBin.has(String(draft.id))) {
        await transactionQuery('UPDATE multitable_attachments SET updated_at = now() WHERE id = $1', [draft.id])
        skipped += 1
        continue
      }

      if (sourcePinGuard && await hasActiveArchiveSourcePin(transactionQuery, String(draft.id))) {
        skipped += 1
        continue
      }
      const updated = await transactionQuery(
        `UPDATE multitable_attachments
            SET deleted_at = now(),
                updated_at = now()
          WHERE id = $1
            AND deleted_at IS NULL
          RETURNING id, sheet_id, field_id, storage_file_id, storage_path`,
        [draft.id],
      )
      const tombstoned = updated.rows[0] as DraftAttachmentRow | undefined
      if (!tombstoned) {
        skipped += 1
        continue
      }
      await markAttachmentPurgeClaim(transactionQuery, String(tombstoned.id))
      claimed.push(tombstoned)
    }
    return { skipped, claimed }
  })
}

/**
 * Removes the stored file of a draft whose tombstone and purge claim are committed, and stamps the row. False
 * when the file is still there: the row keeps its claim, and the draft sweep comes back to it.
 */
async function purgeClaimedDraft(input: {
  queryFn: typeof query
  storage: { delete(storageFileId: string, storagePath: string): Promise<void> }
  logger: Logger
  sourcePinGuard: boolean
  claimed: DraftAttachmentRow
}): Promise<boolean> {
  const { claimed } = input
  try {
    await input.storage.delete(String(claimed.storage_file_id), String(claimed.storage_path))
  } catch (error) {
    if (!isMissingStorageFile(error)) {
      if (input.sourcePinGuard) input.logger.warn('MULTITABLE_ATTACHMENT_STORAGE_DELETE_FAILED')
      else input.logger.warn(`Failed to delete orphan attachment storage ${claimed.storage_file_id}`, error as Error)
      return false
    }
  }
  return stampClaimedAttachmentPurge(input.queryFn, String(claimed.id), claimed.storage_path)
}

async function claimAttachmentBlobPurge(
  transactionFn: AttachmentTransaction,
  row: GuardedAttachmentBlobPurgeRow,
  graceHours: number,
): Promise<GuardedAttachmentBlobPurgeRow | null> {
  return transactionFn(async ({ query: transactionQuery }) => {
    await fenceWriterEntry(transactionQuery, row.sheet_id)
    const locked = await transactionQuery(
      `SELECT id, sheet_id, storage_path
         FROM multitable_attachments
        WHERE id = $1
          AND deleted_at IS NOT NULL
          AND blob_purged_at IS NULL
          AND deleted_at < now() - make_interval(hours => $2)
        FOR UPDATE`,
      [row.id, graceHours],
    )
    const attachment = locked.rows[0] as GuardedAttachmentBlobPurgeRow | undefined
    if (
      !attachment
      || attachment.sheet_id !== row.sheet_id
      || await hasActiveArchiveSourcePin(transactionQuery, attachment.id)
    ) return null
    await markAttachmentPurgeClaim(transactionQuery, attachment.id)
    return attachment
  })
}

/**
 * Deletes drafts (no record) past the retention time. A file a live record still lists is kept, and so is one a
 * deleted row in the recycle bin lists: deleting a row unbinds its files (`record_id` ON DELETE SET NULL), while a
 * copy of the row, or the row once restored, lists them.
 *
 * The drafts are taken whether listed or not, the one not touched for longest first, and settled sheet by sheet
 * (settleSheetDrafts). A draft that is kept leaves the set, bound to a record or with a new `updated_at`, so the
 * kept drafts cannot hold the batch and every draft gets its turn. A sheet that fails is put off the same way and
 * does not stop the others.
 *
 * A deleted draft is a tombstone with a purge claim first, and loses its stored file after that is committed.
 * When the file cannot be removed the tombstone stays claimed, and each run starts with those: this sweep is the
 * one that retries them, as the blob purge sweep is off unless asked for.
 */
export async function cleanupOrphanMultitableAttachments(
  options: MultitableAttachmentCleanupOptions = {},
): Promise<AttachmentCleanupResult> {
  const logger = options.logger ?? new Logger('MultitableAttachmentCleanup')
  const queryFn = options.queryFn ?? query
  // A caller that brings its own `queryFn` and no transaction (tests) runs the statements one by one through it.
  const transactionFn: AttachmentTransaction = options.transactionFn
    ?? (options.queryFn ? (work) => work({ query: queryFn as FenceQuery }) : transaction)
  const storage = options.storage ?? { delete: deleteLocalAttachment }
  const retentionHours = options.retentionHours ?? parseRetentionHours(process.env.MULTITABLE_ATTACHMENT_RETENTION_HOURS)
  const batchSize = options.batchSize ?? parseBatchSize(process.env.MULTITABLE_ATTACHMENT_CLEANUP_BATCH_SIZE)
  const sourcePinGuard = isArchiveSourcePinGuardEnabled()

  try {
    let deleted = 0
    let skipped = 0
    let retried = 0
    // The tombstones of earlier runs whose stored file is still there (its removal failed, or the run ended
    // before it): the purge claim marks them. The one not tried for longest first. With the source-pin guard
    // they are the blob purge sweep's, which takes the sheet fence again.
    if (!sourcePinGuard) {
      const pending = await queryFn<DraftAttachmentRow>(
        `SELECT id, sheet_id, field_id, storage_file_id, storage_path
           FROM multitable_attachments
          WHERE record_id IS NULL
            AND deleted_at IS NOT NULL
            AND blob_purge_claimed_at IS NOT NULL
            AND blob_purged_at IS NULL
          ORDER BY updated_at ASC, id ASC
          LIMIT $1`,
        [batchSize],
      )
      retried = pending.rows.length
      for (const claimed of pending.rows) {
        if (await purgeClaimedDraft({ queryFn, storage, logger, sourcePinGuard, claimed })) {
          deleted += 1
          continue
        }
        skipped += 1
        await queryFn('UPDATE multitable_attachments SET updated_at = now() WHERE id = $1', [claimed.id]).catch(() => undefined)
      }
    }

    const rows = await queryFn<DraftAttachmentRow>(
      `SELECT id, sheet_id, field_id, storage_file_id, storage_path
         FROM multitable_attachments
        WHERE record_id IS NULL
          AND deleted_at IS NULL
          AND created_at < now() - make_interval(hours => $1)
          AND updated_at < now() - make_interval(hours => $1)
        ORDER BY updated_at ASC, id ASC
        LIMIT $2`,
      [retentionHours, batchSize],
    )

    const draftIdsBySheet = new Map<string, string[]>()
    for (const row of rows.rows) {
      const sheetId = String(row.sheet_id)
      draftIdsBySheet.set(sheetId, [...(draftIdsBySheet.get(sheetId) ?? []), String(row.id)])
    }

    for (const [sheetId, draftIds] of draftIdsBySheet) {
      let settled: Awaited<ReturnType<typeof settleSheetDrafts>>
      try {
        settled = await settleSheetDrafts({ transactionFn, sheetId, draftIds, sourcePinGuard })
      } catch (error) {
        if (isDatabaseSchemaError(error)) throw error
        skipped += draftIds.length
        logger.warn(`Multitable attachment cleanup failed for ${draftIds.length} draft(s) of one sheet`, error as Error)
        // An archive or a recovery holds this sheet: change none of its rows. The next run looks again.
        if (error instanceof SheetWriterBlockedError) continue
        await queryFn(
          `UPDATE multitable_attachments
              SET updated_at = now()
            WHERE id = ANY($1::text[])
              AND record_id IS NULL
              AND deleted_at IS NULL`,
          [draftIds],
        ).catch(() => undefined)
        continue
      }
      skipped += settled.skipped

      // The tombstones and their purge claims are committed, now the stored files.
      for (const claimed of settled.claimed) {
        if (await purgeClaimedDraft({ queryFn, storage, logger, sourcePinGuard, claimed })) deleted += 1
        else skipped += 1
      }
    }

    if (deleted > 0 || skipped > 0) {
      logger.info(`Multitable attachment cleanup processed ${retried + rows.rows.length} row(s), deleted=${deleted}, skipped=${skipped}`)
    }

    return {
      inspected: retried + rows.rows.length,
      deleted,
      skipped,
    }
  } catch (error) {
    if (isDatabaseSchemaError(error)) {
      logger.warn('Multitable attachment cleanup skipped: multitable_attachments not ready', error as Error)
      return { inspected: 0, deleted: 0, skipped: 0 }
    }
    logger.warn('Multitable attachment cleanup failed', error as Error)
    return { inspected: 0, deleted: 0, skipped: 0 }
  }
}

// ---------------------------------------------------------------------------
// F9 design-lock GF9-2 (owner CHANGES-REQUESTED P2-1②, Option A — full F5 alignment): the compensating
// sweep for NORMALLY soft-deleted attachment rows whose blob-delete may have failed. Unlike the
// draft-orphan sweep above (which only ever covers rows NEVER attached to a record, `record_id IS NULL
// AND deleted_at IS NULL`), this covers rows already tombstoned by the interactive delete path
// (`multitable/attachment-service.ts`'s `deleteAttachmentBinary`, GF9-1/GF9-2) whose blob purge is still
// unconfirmed: `deleted_at IS NOT NULL AND blob_purged_at IS NULL`.
//
// Deliberately simpler than F5's `services/files-orphan-blob-retention.ts`: `storage_path` is NOT NULL on
// every `multitable_attachments` row (no null-key exclusion needed), multitable has no poison-quarantine
// concept (F3's collision handling is files-specific), and `storage_path` is a per-upload uuid path (no
// shared-key collision risk) — none of F5's three defensive layers (null-key filter, poison filter,
// shared-key COUNT) apply here, so the sweep is the plain form: select, delete-by-key (ENOENT-as-success
// via `isMissingStorageFile`, matching the draft sweep just above), stamp.
//
// Gated by its OWN env prefix (`MULTITABLE_ATTACHMENT_BLOB_RETENTION_*`), default OFF — the same explicit
// opt-in posture as F5 (GF5-6), deliberately NOT reusing `MULTITABLE_ATTACHMENT_CLEANUP_ENABLED` (which
// defaults ON in production for the pre-existing draft-orphan sweep above): this sweep performs a NEW
// physical-delete against rows that were already tombstoned through the normal interactive-delete path,
// and must not silently start deleting blobs on the next production deploy.
// ---------------------------------------------------------------------------

export type MultitableAttachmentBlobPurgeOptions = {
  graceHours?: number
  intervalMs?: number
  batchSize?: number
  logger?: Logger
  queryFn?: typeof query
  transactionFn?: AttachmentTransaction
  storage?: {
    deleteByKey(storagePath: string): Promise<void>
  }
}

type AttachmentBlobPurgeRow = {
  id: string
  storage_path: string
}

type GuardedAttachmentBlobPurgeRow = AttachmentBlobPurgeRow & {
  sheet_id: string
}

export type MultitableAttachmentBlobPurgeResult = {
  inspected: number
  purged: number
  skipped: number
}

// F10 design-lock (2026-07-11), GF10-1 — owner P1 root-escape fix (same containment floor as
// `deleteLocalAttachment` above): never unlink a path outside the storage base.
async function deleteLocalAttachmentByKey(storagePath: string): Promise<void> {
  const fullPath = resolveWithinBase(getDefaultAttachmentPath(), storagePath)
  await fs.unlink(fullPath)
}

function isBlobPurgeEnabled(): boolean {
  return process.env.MULTITABLE_ATTACHMENT_BLOB_RETENTION_ENABLED === 'true'
}

/**
 * Runs one compensating-purge pass. Exported standalone (not just via
 * `startMultitableAttachmentBlobPurge`) so tests can invoke a single pass deterministically.
 */
export async function sweepMultitableAttachmentBlobPurge(
  options: MultitableAttachmentBlobPurgeOptions = {},
): Promise<MultitableAttachmentBlobPurgeResult> {
  const logger = options.logger ?? new Logger('MultitableAttachmentBlobPurge')
  const queryFn = options.queryFn ?? query
  const storage = options.storage ?? { deleteByKey: deleteLocalAttachmentByKey }
  const graceHours = options.graceHours ?? parseRetentionHours(process.env.MULTITABLE_ATTACHMENT_BLOB_RETENTION_GRACE_HOURS)
  const batchSize = options.batchSize ?? parseBatchSize(process.env.MULTITABLE_ATTACHMENT_BLOB_RETENTION_BATCH_SIZE)

  if (isArchiveSourcePinGuardEnabled()) {
    return sweepMultitableAttachmentBlobPurgeWithSourcePinGuard({
      logger,
      queryFn,
      transactionFn: options.transactionFn ?? transaction,
      storage,
      graceHours,
      batchSize,
    })
  }

  try {
    // GF9-2 consume marker (`blob_purged_at IS NULL`) + grace (`deleted_at < now() - grace`). Active rows
    // (`deleted_at IS NULL`) are structurally excluded — the entry condition IS the tombstone, exactly
    // like F5's sweep for `files`.
    const rows = await queryFn<AttachmentBlobPurgeRow>(
      `SELECT id, storage_path
         FROM multitable_attachments
        WHERE deleted_at IS NOT NULL
          AND blob_purged_at IS NULL
          AND deleted_at < now() - make_interval(hours => $1)
        ORDER BY deleted_at ASC
        LIMIT $2`,
      [graceHours, batchSize],
    )

    let purged = 0
    let skipped = 0

    for (const row of rows.rows) {
      const id = String(row.id)
      const storagePath = String(row.storage_path)

      try {
        await storage.deleteByKey(storagePath)
      } catch (error) {
        if (!isMissingStorageFile(error)) {
          skipped += 1
          logger.warn(`Attachment blob purge sweep failed to delete blob for attachment ${id}; will retry next tick`, error as Error)
          continue
        }
        // ENOENT (blob already gone) is treated as success, same as the draft sweep and F5's deleteByKey.
      }

      await queryFn(
        `UPDATE multitable_attachments SET blob_purged_at = now() WHERE id = $1 AND blob_purged_at IS NULL`,
        [id],
      )
      purged += 1
    }

    if (purged > 0 || skipped > 0) {
      logger.info(`Multitable attachment blob purge sweep processed ${rows.rows.length} row(s), purged=${purged}, skipped=${skipped}`)
    }

    return { inspected: rows.rows.length, purged, skipped }
  } catch (error) {
    if (isDatabaseSchemaError(error)) {
      logger.warn('Multitable attachment blob purge sweep skipped: multitable_attachments not ready', error as Error)
      return { inspected: 0, purged: 0, skipped: 0 }
    }
    logger.warn('Multitable attachment blob purge sweep failed', error as Error)
    return { inspected: 0, purged: 0, skipped: 0 }
  }
}

async function sweepMultitableAttachmentBlobPurgeWithSourcePinGuard(input: {
  logger: Logger
  queryFn: typeof query
  transactionFn: AttachmentTransaction
  storage: { deleteByKey(storagePath: string): Promise<void> }
  graceHours: number
  batchSize: number
}): Promise<MultitableAttachmentBlobPurgeResult> {
  const { logger, queryFn, transactionFn, storage, graceHours, batchSize } = input
  try {
    const rows = await queryFn<GuardedAttachmentBlobPurgeRow>(
      `SELECT id, sheet_id, storage_path
         FROM multitable_attachments
        WHERE deleted_at IS NOT NULL
          AND blob_purged_at IS NULL
          AND deleted_at < now() - make_interval(hours => $1)
        ORDER BY deleted_at ASC
        LIMIT $2`,
      [graceHours, batchSize],
    )

    let purged = 0
    let skipped = 0
    for (const row of rows.rows) {
      const claimed = await claimAttachmentBlobPurge(transactionFn, row, graceHours)
      if (!claimed) {
        skipped += 1
        continue
      }
      try {
        await storage.deleteByKey(String(claimed.storage_path))
      } catch (error) {
        if (!isMissingStorageFile(error)) {
          skipped += 1
          logger.warn('MULTITABLE_ATTACHMENT_BLOB_PURGE_STORAGE_DELETE_FAILED')
          continue
        }
      }
      if (!await stampClaimedAttachmentPurge(queryFn, claimed.id, claimed.storage_path)) {
        skipped += 1
        continue
      }
      purged += 1
    }

    if (purged > 0 || skipped > 0) {
      logger.info(`Multitable attachment blob purge sweep processed ${rows.rows.length} row(s), purged=${purged}, skipped=${skipped}`)
    }
    return { inspected: rows.rows.length, purged, skipped }
  } catch (error) {
    if (isDatabaseSchemaError(error)) {
      logger.warn('Multitable attachment blob purge sweep skipped: multitable_attachments not ready', error as Error)
      return { inspected: 0, purged: 0, skipped: 0 }
    }
    logger.warn('Multitable attachment blob purge sweep failed', error as Error)
    return { inspected: 0, purged: 0, skipped: 0 }
  }
}

export function startMultitableAttachmentBlobPurge(options: MultitableAttachmentBlobPurgeOptions = {}): () => void {
  if (!isBlobPurgeEnabled()) return () => {}

  const logger = options.logger ?? new Logger('MultitableAttachmentBlobPurge')
  const intervalMs = options.intervalMs ?? parseIntervalMs(process.env.MULTITABLE_ATTACHMENT_BLOB_RETENTION_INTERVAL_MS)
  const graceHours = options.graceHours ?? parseRetentionHours(process.env.MULTITABLE_ATTACHMENT_BLOB_RETENTION_GRACE_HOURS)
  const batchSize = options.batchSize ?? parseBatchSize(process.env.MULTITABLE_ATTACHMENT_BLOB_RETENTION_BATCH_SIZE)

  let stopped = false

  async function runOnce(): Promise<void> {
    if (stopped) return
    await sweepMultitableAttachmentBlobPurge({
      ...options,
      logger,
      graceHours,
      batchSize,
    })
  }

  void runOnce()

  const timer = setInterval(() => {
    void runOnce()
  }, intervalMs)

  timer.unref?.()

  logger.info(`Multitable attachment blob purge sweep started (graceHours=${graceHours}, intervalMs=${intervalMs}, batchSize=${batchSize})`)

  return () => {
    stopped = true
    clearInterval(timer)
    logger.info('Multitable attachment blob purge sweep stopped')
  }
}

export function startMultitableAttachmentCleanup(options: MultitableAttachmentCleanupOptions = {}): () => void {
  if (!isEnabled()) return () => {}

  const logger = options.logger ?? new Logger('MultitableAttachmentCleanup')
  const intervalMs = options.intervalMs ?? parseIntervalMs(process.env.MULTITABLE_ATTACHMENT_CLEANUP_INTERVAL_MS)
  const retentionHours = options.retentionHours ?? parseRetentionHours(process.env.MULTITABLE_ATTACHMENT_RETENTION_HOURS)
  const batchSize = options.batchSize ?? parseBatchSize(process.env.MULTITABLE_ATTACHMENT_CLEANUP_BATCH_SIZE)

  let stopped = false

  async function runOnce(): Promise<void> {
    if (stopped) return
    await cleanupOrphanMultitableAttachments({
      ...options,
      logger,
      retentionHours,
      batchSize,
    })
  }

  void runOnce()

  const timer = setInterval(() => {
    void runOnce()
  }, intervalMs)

  timer.unref?.()

  logger.info(`Multitable attachment cleanup started (retentionHours=${retentionHours}, intervalMs=${intervalMs}, batchSize=${batchSize})`)

  return () => {
    stopped = true
    clearInterval(timer)
    logger.info('Multitable attachment cleanup stopped')
  }
}
