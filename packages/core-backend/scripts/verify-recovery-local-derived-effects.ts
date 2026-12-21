import assert from 'node:assert/strict'
import type { RecoveryArchiveRestoreJobQuery } from '../src/multitable/recovery-archive-restore-jobs'
import type { ManualChunkWitness } from './verify-recovery-local-scenarios'

const mismatch = 'RECOVERY_LOCAL_BACKUP_MANUAL_DERIVED_EFFECTS_MISMATCH'

interface EffectWitness {
  record_id: string | null
  operation_id: string | null
  effect_record_id: string | null
  completed: boolean
  scalar: boolean | null
}

/** The separate attachment restore and the seeded control cannot qualify a scalar restore. */
export async function assertManualDerivedEffects(
  query: RecoveryArchiveRestoreJobQuery,
  jobId: string,
  input: { identity: { sheetId: string }; recordIds: readonly string[]; fieldId: string },
  chunks: readonly ManualChunkWitness[],
): Promise<void> {
  const operations = chunks.map(chunk => chunk.operation_id)
  const remaining = new Set(input.recordIds)
  assert.ok(input.recordIds.length === 5001 && operations.length === 2
    && operations.every(id => typeof id === 'string' && id.length > 0) && operations[0] !== operations[1], mismatch)

  // Reconcile both sets in one snapshot. An inner join would hide orphaned
  // effects or an additional revision that has no corresponding effect.
  const { rows } = await query(`WITH restored AS (
      SELECT id, record_id, operation_id, changed_field_ids, action, source
      FROM public.meta_record_revisions WHERE sheet_id=$2 AND operation_id=ANY($3::uuid[])
    ), effects AS (
      SELECT revision_id, record_id, field_ids, completed_at
      FROM public.meta_recovery_archive_derived_effects WHERE job_id=$1::uuid
    )
    SELECT r.record_id, r.operation_id::text, e.record_id AS effect_record_id,
      e.completed_at IS NOT NULL AS completed,
      r.source='restore' AND r.action='update' AND r.changed_field_ids=ARRAY[$4::text]
        AND e.field_ids=r.changed_field_ids AS scalar
    FROM restored r FULL JOIN effects e ON e.revision_id=r.id`,
  [jobId, input.identity.sheetId, operations, input.fieldId])
  assert.equal(rows.length, 5001, mismatch)
  const counts = [0, 0]
  for (const effect of rows as EffectWitness[]) {
    const chunk = operations.indexOf(effect.operation_id)
    assert.ok(chunk !== -1 && effect.completed === true && effect.scalar === true
      && typeof effect.record_id === 'string' && effect.record_id === effect.effect_record_id, mismatch)
    assert.ok(remaining.delete(effect.record_id), mismatch)
    counts[chunk]++
  }
  assert.ok(remaining.size === 0 && counts[0] === 5000 && counts[1] === 1, mismatch)
}
