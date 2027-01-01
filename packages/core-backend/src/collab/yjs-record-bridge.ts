import { getYjsRecordOwner, matchesYjsNotice, lockYjsRecordSql, YjsRecordRetiredError, type YjsRecordIncarnation } from './yjs-record-incarnation'
/**
 * Yjs → RecordWriteService bridge.
 *
 * Converts changes on a record doc's `fields` Y.Map into single-field patches
 * and writes via RecordWriteService.patchRecords() — the authoritative write
 * path shared with REST. Field-type-agnostic: collects both Y.Text values
 * (string fields, char-level merged) AND any PLAIN value set directly under a
 * Y.Map key (atomic scalars, LWW). Nested Yjs shared types (Y.Map/Y.Array) are
 * skipped.
 *
 * NOTE: being a generic plain-value collector does NOT mean a type is live in the product;
 * which fields reach the bridge is determined by the seed (yjs-sync-service) + the FE cell
 * bindings, not here. As of #2832 / #2838 / #2849 the FULL scalar set is wired — incl.
 * select/date (Y.Text-tolerant `coerceText` dual-reader), duration (commit-on-confirm), and
 * dateTime (canonical-UTC-ISO invariant). Only genuine free-text fields use Y.Text char-merge
 * rather than plain-value LWW.
 *
 * NOT in scope: create/delete, field-level permissions, webhook/automation
 * (downstream of RecordWriteService; they fire once the bridge calls patchRecords).
 */

import * as Y from 'yjs'
import type { YjsTransactionQuery } from './yjs-document-store'
import { YJS_SERVER_MERGE_ORIGIN, type YjsSyncService, type YjsWriteMark } from './yjs-sync-service'
import type { RecordWriteService, RecordPatchInput, FieldMutationGuard, RecordVersionMismatchFacts } from '../multitable/record-write-service'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { isSheetInsideFence } from '../org/object-org'
import { readSessionOrgState } from '../org/org-membership'

export interface YjsRecordBridgeConfig {
  /** Minimum delay (ms) between flushes to RecordWriteService. */
  mergeWindowMs?: number
  /** Maximum delay (ms) before a forced flush. */
  maxDelayMs?: number
  /** First delay (ms) before a write whose re-check could not be answered is re-checked. */
  deferRetryMinMs?: number
  /** Upper bound (ms) of the delay between two re-checks of a deferred write. */
  deferRetryMaxMs?: number
  /** How long (ms) one re-check may take before it counts as not answered. */
  recheckTimeoutMs?: number
  /** How long (ms) a write may stay un-rechecked in all before it is ended like a refused one. */
  deferMaxMs?: number
}

/** Resolves a socket.id (Yjs transaction origin) to a verified userId. */
export type ActorResolver = (socketId: string) => string | undefined

/**
 * Called after a flush was REFUSED (the write threw), with the record and the error as thrown. The bridge has no
 * HTTP response to answer on, so this is the one place a refusal can be turned into something the editors are
 * told. Optional: with no handler the bridge counts and logs the failure, exactly as before.
 */
export type YjsBridgeRefusalHandler = (recordId: string, error: unknown, owner?: YjsRecordIncarnation) => void | Promise<void>

/** What one connection contributed to a pending write: who it was bound to and which fields it changed. */
export interface YjsContribution {
  /** Connection the changes arrived on; null when the origin of a change could not be told. */
  originId: string | null
  actorId: string
  fieldIds: string[]
}

/**
 * Answer of the re-check of one contribution:
 *   - allowed: the contributor may still write every field it changed;
 *   - denied:  an authoritative fact says it may not;
 *   - unknown: the facts could not be read, or the instance is not serving. Neither a yes nor a no.
 */
export type YjsContributionVerdict = 'allowed' | 'denied' | 'unknown'

/**
 * Re-checks one contribution right before the merged write is persisted. A checker that rejects is
 * read as `unknown`.
 */
export type YjsContributionChecker = (recordId: string, contribution: YjsContribution) => Promise<YjsContributionVerdict>

/**
 * A merged write was refused because one of its contributions is no longer authorized or cannot
 * be attributed. The whole batch is refused: no contribution of it is persisted.
 */
export class YjsContributionRefusedError extends Error {
  constructor(message = 'A contribution to this write is not authorized') {
    super(message)
    this.name = 'YjsContributionRefusedError'
  }
}

/**
 * A merged write whose re-check could not be answered for longer than a write may stay unchecked.
 * It is handled like a refused one: nothing of it is persisted and its document generation ends.
 * Nobody was found unauthorized; the write could not be confirmed in time.
 */
export class YjsContributionUndecidedError extends YjsContributionRefusedError {
  constructor(message = 'A contribution to this write could not be re-checked in time') {
    super(message)
    this.name = 'YjsContributionUndecidedError'
  }
}

/**
 * The write-input builder found that the record does not exist any more. Thrown by the builder; it
 * is a different answer from a read that failed (whatever that read threw) and from "there is
 * nothing to write" (null). The first two end the document; the third ends only the write.
 */
export class YjsRecordGoneError extends Error {
  constructor(message = 'The record does not exist any more') {
    super(message)
    this.name = 'YjsRecordGoneError'
  }
}

/**
 * The record write returned without an error and without the record among what it updated. Why is
 * not known, so the write counts as not made: its content is in the document and not in the record.
 */
export class YjsWriteNotAppliedError extends Error {
  constructor(message = 'The record write did not update the record') {
    super(message)
    this.name = 'YjsWriteNotAppliedError'
  }
}

/**
 * A record write of the bridge committed over a record that somebody else had written, and the
 * values that write left could not be taken into the document afterwards: a change of one of
 * those fields arrived while the write ran. The document ends; the record holds both writes.
 */
export class YjsCatchUpConflictError extends Error {
  constructor(message = 'The document could not take in what advanced its record') {
    super(message)
    this.name = 'YjsCatchUpConflictError'
  }
}

/** What lets a document catch up with a record that somebody else has written. */
export interface YjsBridgeCatchUp {
  judge(recordId: string, doc: Y.Doc, range: RecordVersionMismatchFacts): { kind: 'merge' } | { kind: 'refuse' }
  apply(recordId: string, doc: Y.Doc, range: RecordVersionMismatchFacts, version?: number): 'merged' | 'refused' | 'gone'
}

interface PendingWrite {
  cancelled?: boolean
  owner?: YjsRecordIncarnation
  fields: Record<string, unknown>
  actorIds: Set<string>
  /** Keyed by origin connection ('' for an unattributable change). */
  contributions: Map<string, { originId: string | null; actorId: string; fieldIds: Set<string> }>
  timer: NodeJS.Timeout
  firstSeen: number
  /** How many times the re-check of this write could not be answered so far. */
  deferrals: number
  /** A write put back after an unanswered re-check is not taken out again before this time. */
  notBefore: number
  /**
   * When the first re-check that could not be answered began, for the oldest change in this write.
   * Later changes merged into the write do not move it.
   */
  undecidedSince: number | null
}

export const DEFAULT_DEFER_RETRY_MIN_MS = 250
export const DEFAULT_DEFER_RETRY_MAX_MS = 5_000
/** How long one re-check may take before it counts as not answered. */
export const DEFAULT_RECHECK_TIMEOUT_MS = 30_000
/**
 * How long a change may stay in the shared document and its persisted state without its re-check
 * having been answered. Past it the write is ended like a refused one.
 */
export const DEFAULT_DEFER_MAX_MS = 30_000

/** Origins of document changes the bridge does not turn into a record write. */
const SKIPPED_ORIGINS: ReadonlySet<unknown> = new Set(['rest', 'persistence', YJS_SERVER_MERGE_ORIGIN])

/** The changes of one record, each carrying the version the write expects the record to have. */
function withExpectedVersion(
  changesByRecord: RecordPatchInput['changesByRecord'],
  recordId: string,
  expectedVersion: number,
): RecordPatchInput['changesByRecord'] {
  const next = new Map(changesByRecord)
  const own = next.get(recordId)
  if (own) next.set(recordId, own.map((change) => ({ ...change, expectedVersion })))
  return next
}

/**
 * Bridges Y.Doc field changes → RecordWriteService.patchRecords().
 *
 * Each record doc has a Y.Map "fields". When a Y.Text field inside that
 * map changes (from a remote Yjs client, NOT from 'rest' origin), the
 * bridge debounces the change and flushes it as a patch.
 */
export class YjsRecordBridge {
  private pendingWrites = new Map<string, PendingWrite>()
  /**
   * Tracks per-record observer state. Keyed by recordId. Value holds the
   * current Y.Doc ref and the cleanup closure for that observer.
   *
   * We key by recordId AND validate the Y.Doc identity on every observe()
   * call. The sync service may destroy and recreate Y.Doc instances across
   * idle-release cycles; if the incoming doc is a different instance than
   * the one we previously hooked, we must tear down the stale observer and
   * re-register on the new doc. Without this, edits on the recreated doc
   * have no observer and silently fail to flush.
   */
  private observedDocs = new Map<string, { doc: Y.Doc; cleanup: () => void }>()
  private _flushSuccessCount = 0
  private _flushFailureCount = 0
  private _deferredFlushCount = 0
  /**
   * The one write of each record whose re-check or persistence is running right now. Writes of a
   * record are taken out one at a time: a change that arrives meanwhile waits in `pendingWrites`
   * and is taken out only after the earlier write has been written, refused or put back. A write
   * that is put back is therefore always older than whatever waits, and a retried write can never
   * overwrite a later value that was already written.
   */
  private flushing = new Map<string, PendingWrite>()
  /** Records whose waiting write is to be taken out as soon as the running one is done. */
  private wantFlush = new Set<string>()
  /** Records whose record write is with the write service right now. */
  private writing = new Set<string>()
  /** Every write that was taken out and has not ended, from its re-check to its last step. */
  private takenOut = new Set<Promise<void>>()
  private destroyed = false

  private mergeWindowMs: number
  private maxDelayMs: number
  private deferRetryMinMs: number
  private deferRetryMaxMs: number
  private recheckTimeoutMs: number
  private deferMaxMs: number
  private _expiredDeferralCount = 0

  private actorResolver: ActorResolver
  private refusalHandler: YjsBridgeRefusalHandler | null = null
  private catchUp: YjsBridgeCatchUp | null = null
  private contributionChecker: YjsContributionChecker | null = null

  constructor(
    private syncService: YjsSyncService,
    private recordWriteService: RecordWriteService,
    private getWriteInput: (recordId: string, patch: Record<string, unknown>, primaryActorId: string, allActorIds: string[], contributions?: YjsContribution[]) => Promise<RecordPatchInput | null>,
    config?: YjsRecordBridgeConfig,
    actorResolver?: ActorResolver,
  ) {
    this.actorResolver = actorResolver ?? (() => undefined)
    this.mergeWindowMs = config?.mergeWindowMs ?? 200
    this.maxDelayMs = config?.maxDelayMs ?? 500
    this.deferRetryMinMs = config?.deferRetryMinMs ?? DEFAULT_DEFER_RETRY_MIN_MS
    this.deferRetryMaxMs = config?.deferRetryMaxMs ?? DEFAULT_DEFER_RETRY_MAX_MS
    this.recheckTimeoutMs = config?.recheckTimeoutMs ?? DEFAULT_RECHECK_TIMEOUT_MS
    this.deferMaxMs = config?.deferMaxMs ?? DEFAULT_DEFER_MAX_MS
  }

  /**
   * Attach (or detach, with null) the per-contributor re-check. With a checker attached, every
   * contributor of a merged write is checked against the fields it changed before anything is
   * persisted, and an unattributable or refused contribution refuses the whole write.
   */
  setContributionChecker(checker: YjsContributionChecker | null): void {
    this.contributionChecker = checker
  }

  /** Attach (or detach, with null) the handler told about refused flushes. */
  /**
   * Attaches what lets a record write of the bridge go on over a record that somebody else has
   * written, when the document can take in what they wrote. Without it such a write is given up.
   */
  setCatchUp(catchUp: YjsBridgeCatchUp | null): void {
    this.catchUp = catchUp
  }

  setRefusalHandler(handler: YjsBridgeRefusalHandler | null): void {
    this.refusalHandler = handler
  }

  /**
   * Start observing a record doc for field changes.
   * Call this after YjsSyncService.getOrCreateDoc().
   */
  observe(recordId: string, doc: Y.Doc): void {
    // If we already observe this record and the caller is handing us the
    // SAME Y.Doc instance, nothing to do — the existing observer is live.
    const existing = this.observedDocs.get(recordId)
    if (existing && existing.doc === doc) return

    // Doc identity changed (recreated after idle release). Clean up the
    // stale observer binding first so we don't leak / double-observe.
    if (existing) {
      try { existing.cleanup() } catch { /* ignore */ }
      this.observedDocs.delete(recordId)
    }

    const owner = getYjsRecordOwner(doc)
    const previousOwner = existing && getYjsRecordOwner(existing.doc)
    if (existing && (previousOwner?.incarnation !== owner?.incarnation ||
        previousOwner?.epoch !== owner?.epoch || previousOwner?.claim !== owner?.claim)) {
      this.cancelPending([recordId])
    }
    const fields = doc.getMap('fields')

    const handler = (events: Y.YEvent<any>[], transaction: Y.Transaction) => {
      // Skip changes from REST bridge or persistence to avoid loops, and what the server itself
      // took into the document from the record: that is already in the record, it is nobody's
      // edit, and writing it back would be a record write in nobody's name.
      if (SKIPPED_ORIGINS.has(transaction.origin)) return

      // Resolve the real userId from the socket.id that originated this transaction
      const originSocketId = typeof transaction.origin === 'string' ? transaction.origin : undefined
      const actorId = originSocketId ? (this.actorResolver(originSocketId) ?? 'unknown') : 'unknown'

      // Collect changed field values: Y.Text (string fields, char-level merged) AND
      // plain values (scalar fields — number/currency/select/boolean/date/etc. — synced
      // last-write-wins via the Y.Map). Both flush through the same validated patch path.
      const changedFields: Record<string, unknown> = {}

      for (const event of events) {
        if (event.target === fields && event instanceof Y.YMapEvent) {
          for (const key of event.keysChanged) {
            const value = fields.get(key)
            if (value instanceof Y.Text) {
              changedFields[key] = value.toString()
            } else if (value !== undefined && !(value instanceof Y.AbstractType)) {
              // Scalar field: a plain value set under the Y.Map key (LWW). Skip Yjs
              // shared types (Y.Text handled above; Y.Map/Y.Array out of scope) and
              // deletes (undefined key). patchRecords validates the value downstream.
              changedFields[key] = value
            }
          }
        }
        // Also handle changes within existing Y.Text values
        if (event.target instanceof Y.Text && event.target.parent === fields) {
          // Find the key for this Y.Text in the parent map
          for (const [key, val] of fields) {
            if (val === event.target) {
              changedFields[key] = event.target.toString()
              break
            }
          }
        }
      }

      if (Object.keys(changedFields).length > 0) {
        this.scheduleFlush(recordId, changedFields, actorId, originSocketId ?? null, owner)
      }
    }

    fields.observeDeep(handler)

    this.observedDocs.set(recordId, {
      doc,
      cleanup: () => {
        fields.unobserveDeep(handler)
      },
    })
  }

  /**
   * Stop observing a record doc.
   */
  unobserve(recordId: string): void {
    const entry = this.observedDocs.get(recordId)
    if (entry) {
      entry.cleanup()
      this.observedDocs.delete(recordId)
    }
    // Flush any pending writes immediately
    this.flushNow(recordId)
  }

  private noteContribution(
    pending: PendingWrite,
    changedFields: Record<string, unknown>,
    actorId: string,
    originId: string | null,
  ): void {
    const key = originId ?? ''
    const contribution = pending.contributions.get(key) ?? { originId, actorId, fieldIds: new Set<string>() }
    // One connection is bound to one actor; a different actor on the same origin is not attributable.
    if (contribution.actorId !== actorId) contribution.actorId = 'unknown'
    for (const fieldId of Object.keys(changedFields)) contribution.fieldIds.add(fieldId)
    pending.contributions.set(key, contribution)
  }

  private scheduleFlush(
    recordId: string,
    changedFields: Record<string, unknown>,
    actorId: string,
    originId: string | null = null,
    owner?: YjsRecordIncarnation,
  ): void {
    const existing = this.pendingWrites.get(recordId)

    if (existing) {
      Object.assign(existing.fields, changedFields)
      existing.actorIds.add(actorId)
      this.noteContribution(existing, changedFields, actorId, originId)
      clearTimeout(existing.timer)

      // Check if we've exceeded max delay — force flush
      if (Date.now() - existing.firstSeen >= this.maxDelayMs) {
        this.flushNow(recordId)
        return
      }
    }

    const entry: PendingWrite = existing ?? {
      owner,
      fields: { ...changedFields },
      actorIds: new Set([actorId]),
      contributions: new Map(),
      timer: null!,
      firstSeen: Date.now(),
      deferrals: 0,
      notBefore: 0,
      undecidedSince: null,
    }
    if (!existing) this.noteContribution(entry, changedFields, actorId, originId)

    entry.timer = setTimeout(() => this.flushNow(recordId), this.mergeWindowMs)

    if (!existing) {
      this.pendingWrites.set(recordId, entry)
    }
  }

  private flushNow(recordId: string): void {
    const pending = this.pendingWrites.get(recordId)
    if (!pending) return

    clearTimeout(pending.timer)
    if (this.flushing.has(recordId)) {
      // One write of a record at a time: this one is taken out when the running one is done.
      this.wantFlush.add(recordId)
      return
    }
    const wait = pending.notBefore - Date.now()
    if (wait > 0) {
      // Put back after an unanswered re-check: not asked again before its delay has passed.
      pending.timer = setTimeout(() => this.flushNow(recordId), wait)
      return
    }
    this.pendingWrites.delete(recordId)
    this.wantFlush.delete(recordId)
    this.flushing.set(recordId, pending)

    const fields = { ...pending.fields }
    const actorIds = [...pending.actorIds]
    // Primary actor = first contributor in the window; all contributors tracked
    const primaryActorId = actorIds[0] ?? 'unknown'
    const contributions: YjsContribution[] = [...pending.contributions.values()].map((contribution) => ({
      originId: contribution.originId,
      actorId: contribution.actorId,
      fieldIds: [...contribution.fieldIds],
    }))

    // What this write is confirmed up to later is fixed now, when it is taken out: the highest
    // sequence number the store has answered for at this moment. Changes stored after it are part of
    // a later write.
    const mark: YjsWriteMark | null = typeof this.syncService?.writeMark === 'function' ? this.syncService.writeMark(recordId) : null

    const startedAt = Date.now()
    const left = pending.undecidedSince === null ? this.deferMaxMs : pending.undecidedSince + this.deferMaxMs - startedAt

    // Fire and forget — errors logged, not thrown. It is remembered until it has ended, so that an
    // orderly stop can wait for it.
    const taken: Promise<void> = this.recheckWithinTime(recordId, contributions, Math.max(0, Math.min(this.recheckTimeoutMs, left)))
      .then((outcome) => {
        // The document was invalidated while the re-check ran: its pending writes are void.
        if (pending.cancelled) return false
        if (outcome === 'defer') {
          if (pending.undecidedSince === null) pending.undecidedSince = startedAt
          if (Date.now() - pending.undecidedSince >= this.deferMaxMs) {
            // Un-rechecked for as long as a write may be: it is ended like a refused one, so its
            // content does not stay in the document and its persisted state unconfirmed.
            this._expiredDeferralCount++
            throw new YjsContributionUndecidedError()
          }
          // Neither a yes nor a no: the write is kept and re-checked later. Nothing is written and
          // nothing is refused meanwhile.
          this.deferPending(recordId, pending)
          return false
        }
        return this.executePatch(recordId, fields, primaryActorId, actorIds, contributions, mark, pending.owner)
      })
      .then((written) => {
        if (written === false) return
        this._flushSuccessCount++
        // The write went on over a record somebody else had written: what they wrote is taken into
        // the document now, judged once more on what has arrived meanwhile. This write and theirs
        // touched different fields, so the record holds both. When the document cannot take it in
        // any more, it ends: the record is as both writes left it, and the editors open it again.
        if (mark && written.caughtUpWith && this.catchUp) {
          if (this.catchUp.apply(recordId, mark.doc, written.caughtUpWith) === 'refused') {
            this.tellRefusal(recordId, new YjsCatchUpConflictError(), pending.owner)
            return
          }
        }
        // The record write has committed. The confirmation is a store call of its own, made now and
        // not waited for here: the next write of this record is not held up by it. A document that
        // was ended or replaced since the write was taken out is not confirmed: the service compares
        // the document of the mark with the one it holds.
        if (mark && written.version !== null) {
          void this.syncService.recordWritten(recordId, mark, written.version)
        }
      })
      .catch((err) => {
        this._flushFailureCount++
        console.error(`[yjs-bridge] Failed to flush patch for record ${recordId}:`, err)
        // A write that was cancelled while it ran belonged to a document that has been ended since.
        // Its failure ends nothing more: the record may have a new document by now.
        if (pending.cancelled) return
        this.tellRefusal(recordId, err, pending.owner)
      })
      .finally(() => {
        // Whatever the outcome — written, refused, put back, void, nothing to write — the record
        // is free again and the write that waited behind this one is taken out.
        this.takenOut.delete(taken)
        if (this.flushing.get(recordId) === pending) this.flushing.delete(recordId)
        if (this.wantFlush.delete(recordId) && this.pendingWrites.has(recordId)) this.flushNow(recordId)
      })
    this.takenOut.add(taken)
  }

  /**
   * The re-check with a time limit. A re-check that does not answer in time counts as not answered,
   * and whatever it answers afterwards is ignored: the write is put back, and the record is not
   * held up by a read that never returns.
   */
  private recheckWithinTime(recordId: string, contributions: YjsContribution[], limitMs: number): Promise<'proceed' | 'defer'> {
    // Nothing is asked without a checker, so there is nothing that could fail to answer.
    if (!this.contributionChecker) return this.recheckContributions(recordId, contributions)
    return new Promise((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolve('defer')
      }, limitMs)
      timer.unref?.()
      this.recheckContributions(recordId, contributions).then(
        (outcome) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(outcome)
        },
        (error) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          reject(error)
        },
      )
    })
  }

  /** Puts a write whose re-check could not be answered back, to be re-checked after a bounded delay. */
  private deferPending(recordId: string, older: PendingWrite): void {
    if (this.destroyed) return
    this._deferredFlushCount++
    older.deferrals += 1
    const delay = Math.min(this.deferRetryMinMs * 2 ** Math.min(older.deferrals - 1, 16), this.deferRetryMaxMs)
    const newer = this.pendingWrites.get(recordId)
    if (newer) {
      if (older.owner?.incarnation !== newer.owner?.incarnation) return
      // Whatever waits arrived after this write was taken out, because writes of a record are taken
      // out one at a time: field by field the waiting values are the later ones and win.
      clearTimeout(newer.timer)
      newer.fields = { ...older.fields, ...newer.fields }
      newer.actorIds = new Set([...older.actorIds, ...newer.actorIds])
      for (const [key, contribution] of older.contributions) {
        const later = newer.contributions.get(key)
        if (!later) {
          newer.contributions.set(key, contribution)
          continue
        }
        if (later.actorId !== contribution.actorId) later.actorId = 'unknown'
        for (const fieldId of contribution.fieldIds) later.fieldIds.add(fieldId)
      }
      newer.firstSeen = older.firstSeen
      newer.deferrals = older.deferrals
      newer.undecidedSince = older.undecidedSince
      newer.notBefore = Date.now() + delay
      newer.timer = setTimeout(() => this.flushNow(recordId), delay)
      return
    }
    older.notBefore = Date.now() + delay
    older.timer = setTimeout(() => this.flushNow(recordId), delay)
    this.pendingWrites.set(recordId, older)
  }

  /** True while a write that this connection contributed to is waiting or being persisted. */
  hasPendingOrigin(originId: string): boolean {
    for (const pending of this.pendingWrites.values()) if (pending.contributions.has(originId)) return true
    for (const pending of this.flushing.values()) if (pending.contributions.has(originId)) return true
    return false
  }

  /** True while a write of this record is waiting, put back, or being re-checked or persisted. */
  hasPendingRecord(recordId: string): boolean {
    return this.pendingWrites.has(recordId) || this.flushing.has(recordId)
  }

  /**
   * What of this record waits to be written, is being written or was put back, at this moment:
   * the fields, and everybody who contributed to them. Read by the judgment of whether the
   * document can catch up with its record.
   */
  catchUpStateOf(recordId: string): { pendingFieldIds: Set<string>; contributorIds: string[] } {
    const pendingFieldIds = new Set<string>()
    const contributorIds = new Set<string>()
    for (const pending of [this.pendingWrites.get(recordId), this.flushing.get(recordId)]) {
      if (!pending) continue
      for (const fieldId of Object.keys(pending.fields)) pendingFieldIds.add(fieldId)
      for (const actorId of pending.actorIds) contributorIds.add(actorId)
      for (const contribution of pending.contributions.values()) {
        contributorIds.add(contribution.actorId)
        for (const fieldId of contribution.fieldIds) pendingFieldIds.add(fieldId)
      }
    }
    return { pendingFieldIds, contributorIds: [...contributorIds] }
  }

  /** True from the moment the record write of this record is handed to the write service until it returns. */
  hasRunningWrite(recordId: string): boolean {
    return this.writing.has(recordId)
  }

  /** Never throws and never rejects: a handler that fails is logged, the flush outcome stands. */
  private tellRefusal(recordId: string, error: unknown, owner?: YjsRecordIncarnation): void {
    const handler = this.refusalHandler
    if (!handler) return
    Promise.resolve()
      .then(() => handler(recordId, error, owner))
      .catch((handlerError) => {
        console.error(`[yjs-bridge] Refusal handler failed for record ${recordId}:`, handlerError)
      })
  }

  /**
   * Every contributor of the merged write is checked against its own fields, whatever the order the
   * contributions arrived in. One refused or unattributable contribution refuses the whole write.
   * When nobody is refused but an answer is missing, the write is deferred: a missing answer is
   * never read as a refusal, and never as permission.
   */
  private async recheckContributions(recordId: string, contributions: YjsContribution[]): Promise<'proceed' | 'defer'> {
    const checker = this.contributionChecker
    if (!checker) return 'proceed'
    if (contributions.length === 0) throw new YjsContributionRefusedError()
    let undecided = false
    for (const contribution of contributions) {
      if (contribution.originId === null || contribution.actorId === 'unknown') throw new YjsContributionRefusedError()
      let verdict: YjsContributionVerdict
      try {
        verdict = await checker(recordId, contribution)
      } catch {
        verdict = 'unknown'
      }
      if (verdict === 'denied') throw new YjsContributionRefusedError()
      if (verdict !== 'allowed') undecided = true
    }
    return undecided ? 'defer' : 'proceed'
  }

  private async executePatch(
    recordId: string,
    fields: Record<string, unknown>,
    primaryActorId: string,
    allActorIds: string[],
    contributions: YjsContribution[] = [],
    mark: YjsWriteMark | null = null,
    owner?: YjsRecordIncarnation,
  ): Promise<false | { version: number | null; caughtUpWith: RecordVersionMismatchFacts | null }> {
    // The contribution records are handed to the builder only where they are re-checked: without a
    // contribution checker the builder is called exactly as before.
    // The builder has three answers: an input; null, there is nothing to write; or it throws, because
    // the record is gone (YjsRecordGoneError) or because it could not read what it needs. A throw is
    // an unsuccessful write like any other and reaches the refusal handler.
    const input = this.contributionChecker
      ? await this.getWriteInput(recordId, fields, primaryActorId, allActorIds, contributions)
      : await this.getWriteInput(recordId, fields, primaryActorId, allActorIds)
    if (!input) return false

    // The write is made from the document that was marked when it was taken out. Inside the write
    // transaction, before any record row is locked, the service that holds the documents makes sure
    // that document is still the current one of its record, and keeps it so until the transaction
    // ends. A sync service that does not hold documents under a generation has nothing to check.
    const sync = this.syncService
    // When the write service finds the record at another version, under the row lock, it asks
    // here whether the write may go on all the same. The answer is the judgment on what waits to
    // be written and on the document at this moment; it reads memory only. A yes is remembered:
    // what advanced the record is taken into the document once the write has committed.
    const catchUp = this.catchUp
    let caughtUpWith: RecordVersionMismatchFacts | null = null
    const onVersionMismatch = catchUp && mark
      ? (facts: RecordVersionMismatchFacts): 'merge' | 'refuse' => {
          // Asked about another record than the one this write was made for: never a yes.
          if (facts.recordId !== recordId) return 'refuse'
          if (catchUp.judge(recordId, mark.doc, facts).kind !== 'merge') return 'refuse'
          caughtUpWith = facts
          return 'merge'
        }
      : undefined
    if (owner && owner.recordId !== recordId) throw new YjsRecordRetiredError()
    const held = owner || typeof sync?.holdForRecordWrite === 'function'
      ? { ...input, documentWrite: { beforeRecordLocks: async (query: YjsTransactionQuery) => {
          if (typeof sync?.holdForRecordWrite === 'function') await sync.holdForRecordWrite(recordId, mark, query)
          if (owner) {
            const current = await query(lockYjsRecordSql, [recordId, owner.incarnation])
            if (!current.rows.length) throw new YjsRecordRetiredError()
          }
          // Ownership or membership can change while the transaction waits for the document and record.
          if (isMultiOrgStrict()) {
            const orgId = input.access.authenticatedTenantId
            if (!orgId || !await isSheetInsideFence(query, input.sheetId, input.access)) throw new YjsContributionRefusedError()
            for (const actorId of allActorIds) {
              if (await readSessionOrgState(query, actorId, orgId) !== 'active') throw new YjsContributionRefusedError()
            }
          }
        }, ...(onVersionMismatch ? { onVersionMismatch } : {}) } }
      : input

    this.writing.add(recordId)
    let result
    try {
      // The write says which version of the record its document stands on. It is taken now, in the
      // same stretch in which the write is marked as running, so that nothing moves it in between.
      // A record that somebody else has written since is then not overwritten: the write service
      // finds another version under the row lock and gives the write up.
      const expected = typeof sync?.versionForRecordWrite === 'function' ? sync.versionForRecordWrite(recordId, mark) : null
      const guarded = expected === null ? held : { ...held, changesByRecord: withExpectedVersion(held.changesByRecord, recordId, expected) }
      result = await this.recordWriteService.patchRecords(guarded)
    } finally {
      this.writing.delete(recordId)
    }
    if (result.updated.length === 0) throw new YjsWriteNotAppliedError()
    const own = (result.updated as unknown[]).find((one) => typeof one === 'object' && one !== null && (one as { recordId?: unknown }).recordId === recordId) as { version?: unknown } | undefined
    return { version: typeof own?.version === 'number' ? own.version : null, caughtUpWith }
  }

  /**
   * Cancel any pending debounced flushes for the given records.
   *
   * Called by the REST → Yjs invalidation path BEFORE wiping the Yjs
   * state. Without this, the 200–500ms debounce window can fire AFTER
   * invalidation and re-materialize the stale Yjs-cached values on top
   * of the just-committed REST write.
   */
  cancelPending(recordIds: string[], owners?: YjsRecordIncarnation[]): void {
    const matches = (write: PendingWrite) => !owners || owners.some(target =>
      matchesYjsNotice(target, write.owner))
    for (const recordId of recordIds) {
      const flushing = this.flushing.get(recordId)
      if (flushing && matches(flushing)) flushing.cancelled = true
      const pending = this.pendingWrites.get(recordId)
      if (!pending || !matches(pending)) continue
      this.wantFlush.delete(recordId)
      clearTimeout(pending.timer)
      this.pendingWrites.delete(recordId)
    }
  }

  /**
   * For an orderly stop, when no further change comes in: every waiting write is taken out now,
   * without waiting for its merge window, and every write that runs is waited for, round after
   * round, until nothing more can be taken out. A write that was put back because its re-check was
   * not answered is not due yet and stays waiting: its record is then not quiet and is not given
   * up. Never rejects.
   */
  async drain(): Promise<void> {
    for (;;) {
      for (const recordId of [...this.pendingWrites.keys()]) this.flushNow(recordId)
      if (this.takenOut.size === 0) return
      await Promise.allSettled([...this.takenOut])
    }
  }

  /**
   * Flush all pending writes (e.g., on shutdown).
   */
  async flushAll(): Promise<void> {
    const recordIds = [...this.pendingWrites.keys()]
    for (const recordId of recordIds) {
      this.flushNow(recordId)
    }
  }

  /** Metrics snapshot for observability */
  getMetrics(): { pendingWriteCount: number; observedDocCount: number; flushSuccessCount: number; flushFailureCount: number; deferredFlushCount: number; expiredDeferralCount: number } {
    return {
      pendingWriteCount: this.pendingWrites.size,
      observedDocCount: this.observedDocs.size,
      flushSuccessCount: this._flushSuccessCount,
      flushFailureCount: this._flushFailureCount,
      // Times a write was kept because its re-check could not be answered (neither written nor refused).
      deferredFlushCount: this._deferredFlushCount,
      // Writes ended because their re-check stayed unanswered for as long as a write may.
      expiredDeferralCount: this._expiredDeferralCount,
    }
  }

  destroy(): void {
    this.destroyed = true
    // Unobserve all docs
    for (const [recordId] of this.observedDocs) {
      this.unobserve(recordId)
    }
    // Clear pending
    for (const [, pending] of this.pendingWrites) {
      clearTimeout(pending.timer)
    }
    this.pendingWrites.clear()
  }
}
