/**
 * W0-1 L4-cov follow-up (post-merge review of #4438, 2026-07-17) — the ONE shared, flag-gated
 * fence+UPDATE seam for DERIVED-value materializations into `meta_records.data`.
 *
 * Three writer sites materialize derived values with the same in-place merge UPDATE (no version
 * bump, no revision, no seq): the pure-formula engine (`formula-engine.ts recalculateRecordFromData`)
 * and the two relation-aggregation sites in `univer-meta.ts` (same-record materialization inside
 * `recalculateFormulaFields`, and the dependent-sheet fan-out inside
 * `computeDependentLookupRollupRecords`). The #4438 v2 TOCTOU fix moved the engine's write into an
 * engine-internal fenced transaction but left the two relation-agg sites on bare autocommit
 * writes — a derived value computed from PRE-recovery inputs could still land inside a recovery's
 * applying window and clobber just-recovered data. This module is the single seam all three route
 * through, so the fence discipline cannot drift apart again.
 *
 * Contract (identical to the engine-v2 pattern it generalizes):
 *  - Flag ON (`MULTITABLE_ENABLE_WRITER_FENCE`): the fence-check→UPDATE PAIR runs in its OWN short
 *    transaction so `pg_advisory_xact_lock` is held from acquisition to COMMIT. Reads stay OUTSIDE
 *    (callers compute `updates` first) — per-record independence is preserved (each record's
 *    materialization commits/rolls back on its own; the partial-progress the bulk-recompute
 *    contract depends on). A durable recovery block ⇒ `fenceWriterEntry` throws
 *    `SheetWriterBlockedError` inside the txn ⇒ rollback ⇒ ZERO write. The caller decides the
 *    tolerance posture (the engine returns null; the relation-agg sites catch, log values-free and
 *    skip the materialization + its echo).
 *  - Flag OFF (default; what unit/mock callers run under): BYTE-IDENTICAL legacy write on the
 *    CALLER-passed query — no fence, no real-pool transaction, so a mock query stays honored.
 *  - PATCH reads carry the authored version and the row's xmin through evaluation. Both are
 *    checked under the target lock. Other callers without a patch snapshot still compute
 *    outside the fenced txn — a recovery that starts AND finishes in the compute→write gap clears
 *    the block, so a stale pre-recovery-derived value can still commit. Bounded: derived-only,
 *    self-heals on the next recompute, no PIT impact (these writes are revision-exempt/no-seq).
 *  - Archive workers and contended PATCH retries can use withFencedDerivedTransaction below: the query is scoped to
 *    already-held sheet fences, so calculation reads and derived merges share one commit boundary.
 *    This opt-in path does not change the legacy/default per-record transaction behavior above.
 */
import { fenceWriterEntry, fenceWriterEntriesInOrder, isWriterFenceEnabled, SheetWriterBlockedError } from './canonical-sheet-fence'
import { assertDerivedMergeTargetsStillDerived } from './field-schema-fence-recheck'
import { fieldRowChangedSince } from './field-row-write-guard'
import { poolManager } from '../integration/db/connection-pool'
import { assertInTransaction } from './pg-transaction-guard'
import type { QueryFn } from './permission-service'
import type { SheetFieldDefinition } from './loaders'

/** Minimal query shape shared by the callers' QueryFn / MultitableRecordsQueryFn aliases. */
export type DerivedMergeQueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>

const scopedDerivedTransactions = new WeakMap<DerivedMergeQueryFn, ReadonlySet<string>>()

/** Reads and all derived merges share the prelocked transaction. */
export async function withFencedDerivedTransaction<T>(
  query: QueryFn,
  sheetIds: readonly string[],
  run: (query: QueryFn) => Promise<T>,
): Promise<T> {
  if (!isWriterFenceEnabled() || sheetIds.length === 0) throw new Error('RECOVERY_DERIVED_FENCE_UNAVAILABLE')
  try {
    await assertInTransaction({ query: async (sql, params) => {
      const result = await query(sql, params)
      return { rows: result.rows as Record<string, unknown>[], rowCount: result.rowCount ?? null }
    } }, 'recovery_derived_transaction')
  } catch {
    throw new Error('RECOVERY_DERIVED_TRANSACTION_REQUIRED')
  }
  let ordered: string[]
  try {
    ordered = await fenceWriterEntriesInOrder(query, sheetIds)
  } catch (error) {
    if (error instanceof SheetWriterBlockedError) throw new Error('RECOVERY_DERIVED_WRITE_INCOMPLETE')
    throw error
  }
  const scoped: QueryFn = (sql, params) => query(sql, params)
  scopedDerivedTransactions.set(scoped, new Set(ordered))
  try {
    return await run(scoped)
  } finally {
    scopedDerivedTransactions.delete(scoped)
  }
}

export type PatchFormulaTarget = { field: SheetFieldDefinition; inputIds: string[] }

// xmin is only compared for equality within one calculation. A competing derived write
// changes it even when the user's record version stays put (e.g. a linked order changed).
export type PatchDerivedRead = {
  sheetId: string
  version: number
  xmin: string
  savedFormula?: SheetFieldDefinition
  stale?: 'record' | 'field'
  // Only a row we locked and found changed can be reread in a batch.
  // Actual lock conflicts still need the coordinated retry below.
  batchRefresh?: 'eligible' | 'changed'
  // An ordinary PATCH may have several separate merge groups. A field lock
  // can refuse just one group, whereas a row conflict invalidates them all.
  targets?: Map<string, PatchFormulaTarget>
  busyFields?: Set<string>
}

export type PatchContention = (recordId: string, sheetId: string, targets: PatchFormulaTarget[]) => void

export type PatchDerivedSchema = (targets: string[], recordId: string) => {
  definitions: SheetFieldDefinition[]
  skipped: { count: number }
  read: PatchDerivedRead
  // Shared only by ordinary merge groups on this sheet in this pass.
  sheetFence?: { busy: boolean }
} | null

// Another save takes FOR NO KEY UPDATE even for an unchanged expression.
// Only wait on the saved field. Keep it stable through the merge so a third
// save cannot get in between. All other definition checks stay NOWAIT.
async function lockSavedFormula(tx: QueryFn, sheetId: string, expected: SheetFieldDefinition) {
  const current = await tx(
    'SELECT name, type, property FROM meta_fields WHERE sheet_id = $1 AND id = $2 FOR SHARE',
    [sheetId, expected.id],
  )
  const row = current.rows[0] as Omit<SheetFieldDefinition, 'id'> | undefined
  if (!row || fieldRowChangedSince(expected, row)) throw new PatchDerivedMergeSkipped()
}

/** A second optimistic read can lose to the next writer in a burst. Coordinate
 * competing calculations for the same record.
 * Order: sheet fence (when enabled), contended saved field, calculation lock, record.
 * Reread inputs under the original actor and use this connection for every merge. */
async function retryLockedPatchRead<T>(
  read: Pick<PatchDerivedRead, 'sheetId' | 'savedFormula' | 'stale'>,
  recordId: string,
  calculate: (tx: QueryFn, reads: Map<string, PatchDerivedRead>, retryId: string) => Promise<T[]>,
  { repairFields, partialReads }: {
    repairFields?: string[]
    partialReads?: Map<string, PatchDerivedRead>
  } = {},
): Promise<T[]> {
  const { sheetId, savedFormula } = read
  return poolManager.get().transaction(async ({ query }) => {
    // Allow a short queue of recalculations to drain, without an unbounded
    // advisory-lock wait after the user's edit has committed.
    await query("SET LOCAL lock_timeout = '2s'")
    const run = async (tx: QueryFn) => {
      if (read.stale === 'field' && savedFormula) await lockSavedFormula(tx, sheetId, savedFormula)
      if (repairFields) {
        const key = await tx("SELECT pg_try_advisory_xact_lock(hashtextextended('multitable:patch-derived:' || $1::text, 0)) AS held", [recordId])
        if (!(key.rows[0] as { held?: boolean } | undefined)?.held) throw new PatchDerivedMergeSkipped('record')
      } else {
        // A previous calculation may be finishing a merge based on older inputs.
        await tx("SELECT pg_advisory_xact_lock(hashtextextended('multitable:patch-derived:' || $1::text, 0))", [recordId])
      }
      // A record edit does not take the calculation lock. A synchronous formula
      // save can wait for that edit to commit under the local timeout above.
      // Record writes must still skip busy rows and fields.
      const lock = 'SELECT id FROM meta_records WHERE id = $1 AND sheet_id = $2 FOR NO KEY UPDATE'
      const locked = await tx(savedFormula ? lock : lock + ' SKIP LOCKED', [recordId, sheetId])
      if (!locked.rows.length) {
        if (repairFields) {
          const exists = await tx('SELECT 1 FROM meta_records WHERE id = $1 AND sheet_id = $2', [recordId, sheetId])
          if (!exists.rows.length) return []
        }
        throw new PatchDerivedMergeSkipped('record')
      }
      if (repairFields) {
        // A DDL transaction can own the records table and need a field row.
        // Never hold those fields while waiting to access the table. Once
        // the record is locked, probe the inputs without waiting, before
        // reading links or permissions that may be changing independently.
        // Identify a *visible* input that could not be locked. A dropped
        // column is not contention. Let the normal schema check retire it.
        const busy = await tx(`WITH locked_inputs AS MATERIALIZED (
            SELECT id FROM meta_fields WHERE sheet_id = $1 AND id = ANY($2::text[])
            ORDER BY id FOR SHARE SKIP LOCKED
          )
          SELECT f.id FROM meta_fields f
          WHERE f.sheet_id = $1 AND f.id = ANY($2::text[])
            AND NOT EXISTS (SELECT 1 FROM locked_inputs l WHERE l.id = f.id)
          ORDER BY f.id LIMIT 1`, [sheetId, repairFields])
        const input = busy.rows[0] as { id: string } | undefined
        if (input) throw new PatchDerivedMergeSkipped('field', input.id)
      }
      const fresh = partialReads ?? new Map<string, PatchDerivedRead>()
      try {
        const rows = await calculate(tx, fresh, recordId)
        const updated = fresh.get(recordId)
        if (updated?.stale) throw new PatchDerivedMergeSkipped(updated.stale)
        // An ordinary edit can hand off just the busy groups after COMMIT.
        // Saves and deferred work must still finish as a whole.
        if (updated?.busyFields && !partialReads) throw new PatchDerivedMergeSkipped('field')
        // A best-effort helper may have caught a database error. PostgreSQL
        // treats COMMIT as ROLLBACK in an aborted transaction. Never echo it.
        await tx('SELECT 1')
        return rows
      } catch (error) {
        // Preserve a lock failure even if a later statement sees 25P02.
        if (fresh.get(recordId)?.busyFields) throw new PatchDerivedMergeSkipped('field')
        throw error
      }
    }
    return isWriterFenceEnabled() ? withFencedDerivedTransaction(query, [sheetId], run) : run(query)
  })
}

// PostgreSQL has rolled back a deadlock victim. Only ordinary edits can
// schedule a fresh calculation. Explicit formula saves keep their reporting.
function isPatchLockFailure(error: unknown, ordinary: boolean) {
  const code = (error as { code?: unknown })?.code
  return code === '55P03' || (ordinary && code === '40P01')
}

function isPatchContention(error: unknown) {
  return (error instanceof PatchDerivedMergeSkipped && !!error.conflict)
    || isPatchLockFailure(error, true)
}

/** Only an identified input lock can delay other repairs of that input.
 * Null is local contention. An absent or unreadable target returns no rows. */
export async function retryDeferredPatchRead<T>(
  sheetId: string, recordId: string, targets: PatchFormulaTarget[],
  calculate: (tx: QueryFn, reads: Map<string, PatchDerivedRead>) => Promise<T[]>,
): Promise<T[] | { busyFieldId: string } | null> {
  const ids = [...new Set(targets.flatMap(target => target.inputIds))]
  try {
    return await retryLockedPatchRead({ sheetId }, recordId, calculate, { repairFields: ids })
  } catch (error) {
    if (error instanceof PatchDerivedMergeSkipped && error.busyFieldId) return { busyFieldId: error.busyFieldId }
    if (isPatchContention(error)) return null
    throw error
  }
}

/** Retry the calculation, never the user edit. No transaction on the uncontended path. */
export async function retryStalePatchReads<T extends { recordId: string }>(
  query: QueryFn,
  skipped: { count: number },
  calculate: (query: QueryFn, reads: Map<string, PatchDerivedRead>, retryId?: string) => Promise<T[]>,
  reads = new Map<string, PatchDerivedRead>(),
  onBusy?: PatchContention,
): Promise<T[]> {
  const defer = (id: string, read: PatchDerivedRead, wholeRecord: boolean) => {
    if (!onBusy || read.savedFormula || !read.targets || (!wholeRecord && !read.busyFields)) return
    const targets = [...read.targets.values()].filter(({ field }) => wholeRecord || read.busyFields?.has(field.id))
    if (targets.length) onBusy(id, read.sheetId, targets)
  }
  const results = await calculate(query, reads).catch((error: unknown) => {
    // A later, unrelated failure must not discard a confirmed earlier
    // conflict. Never turn the failed operation itself into a repair.
    for (const [id, read] of reads) defer(id, read, read.stale === 'record')
    throw error
  })
  const accepted = results.filter(row => !reads.get(row.recordId)?.stale)
  for (const [id, read] of reads) {
    if (!read.stale) {
      defer(id, read, false)
      continue
    }
    // Stop bulk retries after a failed write. Do not pay the lock timeout for
    // every busy row or classify the remaining conflicts as unreadable inputs.
    if (read.savedFormula && skipped.count > 0) {
      skipped.count++
      continue
    }
    const skippedBefore = skipped.count
    try {
      const partialReads = onBusy && read.targets && !read.savedFormula ? new Map<string, PatchDerivedRead>() : undefined
      const refreshed = await retryLockedPatchRead(read, id, calculate, { partialReads }).catch((error: unknown) => {
        // A field conflict can first occur during a record retry. That
        // transaction has rolled back, so we can now take the field first.
        // Give the saved field one bounded wait, never replay the user's edit.
        if (read.stale === 'record' && read.savedFormula
          && error instanceof PatchDerivedMergeSkipped && error.conflict === 'field') {
          return retryLockedPatchRead({ ...read, stale: 'field' }, id, calculate)
        }
        throw error
      })
      const committed = partialReads?.get(id)
      if (committed) defer(id, committed, false)
      accepted.push(...refreshed)
    } catch (error) {
      // A refused NOWAIT field lock can both record a skip at the merge and
      // abort this transaction. The rollback is not a second skipped record.
      if (skipped.count === skippedBefore) skipped.count++
      // Never retry a changed definition, recovery refusal or unrelated
      // database failure as if it were a transient row/field lock.
      if (isPatchContention(error)) defer(id, read, true)
    }
  }
  return accepted
}

export class PatchDerivedMergeSkipped extends Error {
  constructor(readonly conflict?: PatchDerivedRead['stale'], readonly busyFieldId?: string) {
    super('PATCH_DERIVED_MERGE_SKIPPED')
  }
}

async function mergeCompletePatchFormulas(
  query: DerivedMergeQueryFn,
  sheetId: string,
  recordId: string,
  updates: Record<string, unknown>,
  snapshot: ReturnType<PatchDerivedSchema>,
): Promise<void> {
  if (!snapshot?.definitions.length) throw new PatchDerivedMergeSkipped()
  const { definitions: expected, skipped, read } = snapshot
  if (read.stale) throw new PatchDerivedMergeSkipped()
  try {
    await applyPatchDerivedMerge(query, sheetId, recordId, updates, expected, read)
  } catch (error) {
    // A lost race is counted only if the fresh calculation also loses.
    if (error instanceof PatchDerivedMergeSkipped && !read.stale) skipped.count++
    throw error
  }
}

function skipLockedPatchFields(read: PatchDerivedRead, updates: Record<string, unknown>): never {
  if (read.savedFormula) read.stale = 'field'
  else if (read.targets) {
    read.busyFields ??= new Set()
    for (const id of Object.keys(updates)) read.busyFields.add(id)
  }
  throw new PatchDerivedMergeSkipped()
}

function deferBusySheetMerge(
  snapshot: NonNullable<ReturnType<PatchDerivedSchema>>, updates: Record<string, unknown>,
): never {
  snapshot.skipped.count++
  return skipLockedPatchFields(snapshot.read, updates)
}

async function applyPatchDerivedMerge(
  query: DerivedMergeQueryFn,
  sheetId: string,
  recordId: string,
  updates: Record<string, unknown>,
  expected: SheetFieldDefinition[],
  read: PatchDerivedRead,
): Promise<void> {
  // Check the actual versions returned by the field locks, including updates that committed
  // after the statement snapshot. Hold those locks and the target row lock through the merge.
  // The optimistic pass never waits. Claim the per-record calculation key in the same
  // statement so that a retry can distinguish another calculation from an unrelated
  // row lock. A changed/locked definition must not be retried with the old expression.
  const changed = `f.id IS NULL OR f.name IS DISTINCT FROM e.name OR f.type IS DISTINCT FROM e.type
        OR NULLIF(f.property, 'null'::jsonb) IS DISTINCT FROM e.property`
  // Pool.query discards the connection on a NOWAIT error. For ordinary edits,
  // skip busy fields instead. Only report contention when the missing locks
  // cover definitions that still match in this statement's snapshot. The
  // snapshot never authorizes a write: only locked_fields can do that.
  const busyField = read.targets ? `
      UNION ALL
      SELECT false, NULL::text, true
      WHERE NOT EXISTS (SELECT 1 FROM eligible)
        AND (SELECT count(*) FROM locked_fields) < (SELECT count(*) FROM expected)
        AND NOT EXISTS (
          SELECT 1 FROM expected e LEFT JOIN meta_fields f ON f.id = e.id AND f.sheet_id = $3
          WHERE ${changed}
        )` : ''
  const locks = `WITH expected AS MATERIALIZED (
    SELECT * FROM jsonb_to_recordset($4::jsonb) AS e(id text, name text, type text, property jsonb)
  ), locked_fields AS MATERIALIZED (
    SELECT f.id, f.name, f.type, f.property FROM meta_fields f JOIN expected e ON e.id = f.id
    WHERE f.sheet_id = $3 ORDER BY f.id FOR SHARE OF f ${read.targets ? 'SKIP LOCKED' : 'NOWAIT'}
  ), eligible AS MATERIALIZED (
    SELECT $2::text AS id,
      pg_try_advisory_xact_lock(hashtextextended('multitable:patch-derived:' || $2::text, 0)) AS claimed
    WHERE NOT EXISTS (
      SELECT 1 FROM expected e LEFT JOIN locked_fields f ON f.id = e.id
      WHERE ${changed}
    )
  ), locked_record AS MATERIALIZED (
    SELECT r.id, r.version = $5 AND r.xmin::text = $6 AS current_input
    FROM meta_records r JOIN eligible e ON e.id = r.id AND e.claimed WHERE r.sheet_id = $3
    FOR NO KEY UPDATE OF r SKIP LOCKED
  )`
  // Only a multi-record fan-out needs to tell a skipped lock (NULL)
  // from a changed tuple (false). Retain the existing result elsewhere.
  const currentInput = read.batchRefresh ? 'r.current_input' : 'COALESCE(r.current_input, false) AS current_input'
  try {
    // lock-exempt: recomputed formula values after an authorized PATCH, independent of human record lock state
    // revision-exempt: derived-only merge, the primary PATCH already recorded its authored revision
    const result = await query(`${locks}, written AS (
      UPDATE meta_records SET data = data || $1::jsonb, updated_at = now()
      WHERE id = (SELECT id FROM locked_record WHERE current_input) AND sheet_id = $3
      RETURNING id, xmin::text AS xmin
    ) SELECT ${currentInput}, w.xmin${read.targets ? ', false AS field_busy' : ''}
      FROM eligible e LEFT JOIN locked_record r ON r.id = e.id LEFT JOIN written w ON w.id = e.id${busyField}`,
    [JSON.stringify(updates), recordId, sheetId, JSON.stringify(expected), read.version, read.xmin])
    const row = result.rows[0] as { current_input: boolean | null; xmin: string | null; field_busy?: boolean } | undefined
    if (row?.field_busy) skipLockedPatchFields(read, updates)
    if (row?.current_input === false || row?.current_input === null) {
      read.stale = 'record'
      if (read.batchRefresh && row.current_input === false) read.batchRefresh = 'changed'
    }
    if (!row?.xmin) throw new PatchDerivedMergeSkipped()
    // Direct, indirect and relation-aggregate formulas can be written in separate groups.
    // Only advance the stamp with the exact tuple returned by our own successful merge.
    read.xmin = row.xmin
  } catch (error) {
    // Explicit saves still use NOWAIT. A trigger can also encounter a lock.
    if (isPatchLockFailure(error, !!read.targets)) skipLockedPatchFields(read, updates)
    throw error
  }
}

/**
 * Merge `updates` (derived-value keys only) into one record's `data`, joining the canonical
 * per-sheet writer fence when the L4 flag is ON. Throws `SheetWriterBlockedError` (zero write)
 * when a durable recovery block is active on `sheetId`.
 */
export async function applyFencedDerivedDataMerge(
  query: DerivedMergeQueryFn,
  sheetId: string,
  recordId: string,
  updates: Record<string, unknown>,
  patchSchema?: PatchDerivedSchema,
): Promise<void> {
  const snapshot = patchSchema?.(Object.keys(updates), recordId) ?? null
  const scope = scopedDerivedTransactions.get(query)
  if (scope) {
    if (!scope.has(sheetId)) throw new Error('RECOVERY_DERIVED_SCOPE_CHANGED')
    if (patchSchema) return mergeCompletePatchFormulas(query, sheetId, recordId, updates, snapshot)
    // lock-exempt: derived-only recompute under the scoped sheet fence; record locks do not freeze computed values
    // revision-exempt: recomputed stored inputs, no authored edit or version bump; restore revisions are recorded separately
    await query(
      `UPDATE meta_records SET data = data || $1::jsonb, updated_at = now() WHERE id = $2 AND sheet_id = $3`,
      [JSON.stringify(updates), recordId, sheetId],
    )
    return
  }
  if (isWriterFenceEnabled()) {
    // Keep the existing ordering for short concurrent edits. After the
    // first timeout, defer the remaining groups on this sheet without
    // paying the wait again for every row in a large fan-out.
    if (snapshot?.sheetFence?.busy) deferBusySheetMerge(snapshot, updates)
    await poolManager.get().transaction(async ({ query: fencedQuery }) => {
      const fq = fencedQuery as unknown as DerivedMergeQueryFn
      if (snapshot?.sheetFence) {
        // Local to this derived write. Respect a shorter database timeout.
        await fq(`SELECT set_config('lock_timeout', '1s', true)
          WHERE current_setting('lock_timeout')::interval NOT BETWEEN interval '1ms' AND interval '1s'`)
      }
      try {
        await fenceWriterEntry(fq, sheetId)
      } catch (error) {
        if (snapshot?.sheetFence && isPatchLockFailure(error, true)) {
          snapshot.sheetFence.busy = true
          deferBusySheetMerge(snapshot, updates)
        }
        throw error
      }
      // The PATCH guard covers the target type too and acquires its field locks without waiting.
      if (patchSchema) return mergeCompletePatchFormulas(fq, sheetId, recordId, updates, snapshot)
      // Field retype slice 3a (ADR §3.11 row 13, derived variant): `updates` were computed OUTSIDE this fence
      // from formula fields. If a key's field was retyped meanwhile (e.g. formula → string, then string →
      // select), refuse with a SheetWriterBlockedError subclass — the callers' existing skip branch drops the
      // materialization AND its echo. No query unless the conversion flag AND the writer fence are both on.
      await assertDerivedMergeTargetsStillDerived(fq, sheetId, Object.keys(updates))
      // lock-exempt: system derived-value materialization — no user actor (a record lock is read-only to system recompute)
      // revision-exempt: derived materialization, no version bump — pure fn of stored inputs, recomputed on next write
      await fq(
        `UPDATE meta_records SET data = data || $1::jsonb, updated_at = now() WHERE id = $2 AND sheet_id = $3`,
        [JSON.stringify(updates), recordId, sheetId],
      )
    })
  } else {
    // Flag OFF: BYTE-IDENTICAL to the pre-fence write, on the caller's query (mocks stay honored).
    if (patchSchema) return mergeCompletePatchFormulas(query, sheetId, recordId, updates, snapshot)
    // lock-exempt: system derived-value materialization — no user actor (a record lock is read-only to system recompute)
    // revision-exempt: derived materialization, no version bump — pure fn of stored inputs, recomputed on next write
    await query(
      `UPDATE meta_records SET data = data || $1::jsonb, updated_at = now() WHERE id = $2 AND sheet_id = $3`,
      [JSON.stringify(updates), recordId, sheetId],
    )
  }
}
