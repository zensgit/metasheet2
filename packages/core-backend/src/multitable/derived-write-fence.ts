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
 *  - Known residual (same as engine v2, documented at the goldens): the compute READS happen
 *    outside the fenced txn — a recovery that starts AND finishes in the compute→write gap clears
 *    the block, so a stale pre-recovery-derived value can still commit. Bounded: derived-only,
 *    self-heals on the next recompute, no PIT impact (these writes are revision-exempt/no-seq).
 *  - Archive workers can explicitly use withFencedDerivedTransaction below: the query is scoped to
 *    already-held sheet fences, so calculation reads and derived merges share one commit boundary.
 *    This opt-in path does not change the legacy/default per-record transaction behavior above.
 */
import { fenceWriterEntry, fenceWriterEntriesInOrder, isWriterFenceEnabled, SheetWriterBlockedError } from './canonical-sheet-fence'
import { assertDerivedMergeTargetsStillDerived } from './field-schema-fence-recheck'
import { poolManager } from '../integration/db/connection-pool'
import { assertInTransaction } from './pg-transaction-guard'
import type { QueryFn } from './permission-service'
import type { SheetFieldDefinition } from './loaders'

/** Minimal query shape shared by the callers' QueryFn / MultitableRecordsQueryFn aliases. */
export type DerivedMergeQueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>

const scopedDerivedTransactions = new WeakMap<DerivedMergeQueryFn, ReadonlySet<string>>()

/** Internal archive processor path: reads and all derived merges share the prelocked transaction. */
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

export type PatchDerivedSchema = (targets: string[], recordId: string) => {
  definitions: SheetFieldDefinition[]
  skipped: { count: number }
} | null

export class PatchDerivedMergeSkipped extends Error {
  constructor() {
    super('PATCH_DERIVED_MERGE_SKIPPED')
  }
}

async function mergeCompletePatchFormulas(
  query: DerivedMergeQueryFn,
  sheetId: string,
  recordId: string,
  updates: Record<string, unknown>,
  schema: PatchDerivedSchema,
): Promise<void> {
  const snapshot = schema(Object.keys(updates), recordId)
  if (!snapshot?.definitions.length) throw new PatchDerivedMergeSkipped()
  const { definitions: expected, skipped } = snapshot
  try {
    await applyPatchDerivedMerge(query, sheetId, recordId, updates, expected)
  } catch (error) {
    if (error instanceof PatchDerivedMergeSkipped) skipped.count++
    throw error
  }
}

async function applyPatchDerivedMerge(
  query: DerivedMergeQueryFn,
  sheetId: string,
  recordId: string,
  updates: Record<string, unknown>,
  expected: SheetFieldDefinition[],
): Promise<void> {
  // Check the actual versions returned by the field locks, including updates that committed
  // after the statement snapshot. Hold those locks and the target row lock through the merge.
  const locks = `WITH expected AS MATERIALIZED (
    SELECT * FROM jsonb_to_recordset($4::jsonb) AS e(id text, name text, type text, property jsonb)
  ), locked_fields AS MATERIALIZED (
    SELECT f.id, f.name, f.type, f.property FROM meta_fields f JOIN expected e ON e.id = f.id
    WHERE f.sheet_id = $3 ORDER BY f.id FOR SHARE OF f NOWAIT
  ), locked_record AS MATERIALIZED (
    SELECT r.id FROM meta_records r WHERE r.id = $2 AND r.sheet_id = $3
      AND NOT EXISTS (
        SELECT 1 FROM expected e LEFT JOIN locked_fields f ON f.id = e.id
        WHERE f.id IS NULL OR f.name IS DISTINCT FROM e.name OR f.type IS DISTINCT FROM e.type
          OR NULLIF(f.property, 'null'::jsonb) IS DISTINCT FROM e.property
      )
    FOR NO KEY UPDATE OF r NOWAIT
  )`
  try {
    // lock-exempt: recomputed formula values after an authorized PATCH, independent of human record lock state
    // revision-exempt: derived-only merge, the primary PATCH already recorded its authored revision
    const result = await query(`${locks} UPDATE meta_records SET data = data || $1::jsonb, updated_at = now()
      WHERE id = (SELECT id FROM locked_record) AND sheet_id = $3 RETURNING id`,
    [JSON.stringify(updates), recordId, sheetId, JSON.stringify(expected)])
    if (!result.rows.length) throw new PatchDerivedMergeSkipped()
  } catch (error) {
    if ((error as { code?: unknown })?.code === '55P03') throw new PatchDerivedMergeSkipped()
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
  const scope = scopedDerivedTransactions.get(query)
  if (scope) {
    if (!scope.has(sheetId)) throw new Error('RECOVERY_DERIVED_SCOPE_CHANGED')
    if (patchSchema) return mergeCompletePatchFormulas(query, sheetId, recordId, updates, patchSchema)
    // lock-exempt: derived-only recompute under the scoped sheet fence; record locks do not freeze computed values
    // revision-exempt: recomputed stored inputs, no authored edit or version bump; restore revisions are recorded separately
    await query(
      `UPDATE meta_records SET data = data || $1::jsonb, updated_at = now() WHERE id = $2 AND sheet_id = $3`,
      [JSON.stringify(updates), recordId, sheetId],
    )
    return
  }
  if (isWriterFenceEnabled()) {
    await poolManager.get().transaction(async ({ query: fencedQuery }) => {
      const fq = fencedQuery as unknown as DerivedMergeQueryFn
      await fenceWriterEntry(fq, sheetId)
      // The PATCH guard covers the target type too and acquires its field locks without waiting.
      if (patchSchema) return mergeCompletePatchFormulas(fq, sheetId, recordId, updates, patchSchema)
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
    if (patchSchema) return mergeCompletePatchFormulas(query, sheetId, recordId, updates, patchSchema)
    // lock-exempt: system derived-value materialization — no user actor (a record lock is read-only to system recompute)
    // revision-exempt: derived materialization, no version bump — pure fn of stored inputs, recomputed on next write
    await query(
      `UPDATE meta_records SET data = data || $1::jsonb, updated_at = now() WHERE id = $2 AND sheet_id = $3`,
      [JSON.stringify(updates), recordId, sheetId],
    )
  }
}
