import assert from 'node:assert/strict'
import { ROLLBACK_MIN_TABLE_COUNT } from './verify-recovery-local-rollback-contract'

/** Pure acceptance judgement; importing it performs no native IO. */
export type ManualTargetScenario = 'process-crash' | 'stale-worker'
export interface ManualTargetResult {
  readonly scenario: ManualTargetScenario
  readonly generationId: string
  readonly databaseOid: string
  readonly backupDigest: string
  readonly rollbackTableCount: number
  readonly staleWorkerClaimQualified: boolean
}

export interface ManualChunkWitness {
  readonly chunk_index: number
  readonly state: string
  readonly committed_count: string | null
  readonly operation_id: string | null
}

export interface ManualTakeoverWitness {
  readonly blockFence: string
  readonly workerFence: string
  readonly terminalOperationId?: string
}

export function assertManualTargetCompletion(
  scenario: ManualTargetScenario,
  expected: ManualTakeoverWitness,
  done: { block_fence: string; worker_fence: string; terminal_operation_id: string | null },
): void {
  const positive = (value: string) => typeof value === 'string' && /^[1-9][0-9]*$/.test(value)
  // The launcher can claim again before finalizing. The controlled worker B
  // finishes with its own original claim and returns the aggregate it sealed.
  assert.ok(positive(expected.blockFence) && done.block_fence === expected.blockFence
    && positive(expected.workerFence) && positive(done.worker_fence)
    && typeof done.terminal_operation_id === 'string' && done.terminal_operation_id.trim().length > 0
    && (scenario === 'stale-worker'
      ? done.worker_fence === expected.workerFence && done.terminal_operation_id === expected.terminalOperationId
      : scenario === 'process-crash' && BigInt(done.worker_fence) >= BigInt(expected.workerFence)),
  'RECOVERY_LOCAL_BACKUP_MANUAL_TERMINAL_MISMATCH')
}

export function qualifyManualTargetPair(
  crash: ManualTargetResult | undefined,
  stale: ManualTargetResult | undefined,
  generationId: string,
  backupDigest: string,
) {
  const qualified = crash?.scenario === 'process-crash' && stale?.scenario === 'stale-worker'
    && crash.generationId === generationId && stale.generationId === generationId
    && /^[0-9a-f]{64}$/.test(backupDigest)
    && crash.backupDigest === backupDigest && stale.backupDigest === backupDigest
    && /^[1-9][0-9]*$/.test(crash.databaseOid) && /^[1-9][0-9]*$/.test(stale.databaseOid)
    && crash.databaseOid !== stale.databaseOid
    && Number.isSafeInteger(crash.rollbackTableCount) && crash.rollbackTableCount >= ROLLBACK_MIN_TABLE_COUNT
    && Number.isSafeInteger(stale.rollbackTableCount) && stale.rollbackTableCount >= ROLLBACK_MIN_TABLE_COUNT
    && crash.staleWorkerClaimQualified === false && stale.staleWorkerClaimQualified === true
  return qualified
    ? { result: 'PASS' as const, staleWorkerClaimQualified: true }
    : { result: 'HOLD' as const, staleWorkerClaimQualified: false,
      holdReason: 'RECOVERY_LOCAL_BACKUP_MANUAL_SCENARIO_PAIR_UNQUALIFIED' }
}
