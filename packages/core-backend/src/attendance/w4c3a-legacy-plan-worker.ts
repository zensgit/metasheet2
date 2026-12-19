/**
 * Private P07/P08 processor for a persisted LegacyImportExecutionPlanV1.
 *
 * Production wiring is owned by the canonical processor. This callback surface
 * carries only locked durable rows and closed effect adapters: no request, upload,
 * rule, settings, profile, or source-reader input can reach the worker.
 */
import {
  computeLegacyImportChunkVectorDigestV1,
  computeLegacyImportAsyncJobSummaryDigestV1,
  computeLegacyImportPlanDigestV1,
  computeRawImportEvidenceDigestV1,
  computeLegacyImportSourceOrdinalDigestV1,
  parseLegacyImportExecutionPlanChunkBodyV1,
  parseLegacyImportExecutionPlanManifestV1,
  parseLegacyImportAsyncJobSummaryV1,
  reassembleLegacyImportPlanChunksV1,
  type AttendanceLegacyPlanFailureReasonCodeV1,
  type LegacyImportExecutionPlanChunkV1,
  type LegacyImportExecutionPlanManifestV1,
  type LegacyImportAsyncJobSummaryV1,
} from './w4c3a-legacy-execution-plan'
import {
  requireVerifiedAttendanceCalculationTargetIdentityV1,
  requireVerifiedAttendanceOperationIdentityV1,
  type VerifiedAttendanceCalculationTargetIdentityV1,
  type VerifiedAttendanceOperationIdentityV1,
} from './w4c0-identity'

export type AttendanceLegacyPlanWorkerJobV1 = Readonly<{
  jobId: string
  orgId: string
  status: 'queued' | 'running' | 'completed' | 'failed'
  w4ContractVersion: 1
  batchId: string
  idempotencyKey: string | null
  sourceKind: 'import_batch'
  sourceRef: string
  createdBy: string
  actorId: string
  actorPosture: string
  tokenSubjectUserId: string | null
  acceptedWritePosture: 'legacy_projection_only' | 'shadow' | 'authoritative'
  commandFingerprint: string
  legacyInputFingerprint: string
  operationalBranch: string
  identityProofVector: unknown
  identityProofVectorDigest: string
  itemCount: number
  distinctTargetCount: number
  itemSequenceFingerprint: string
  itemSetFingerprint: string
  planDigest: string
  executionReasonCode: string | null
}>

export type AttendanceLegacyPlanWorkerCandidateV1 = Readonly<{
  jobId: string
  orgId: string
}>

export type AttendanceLegacyPlanWorkerStoredPlanV1 = Readonly<{
  planDigest: string
  chunkVectorDigest: string
  chunkCount: number
  manifest: unknown
  chunks: readonly unknown[]
}>

export type VerifiedAttendanceLegacyPlanV1 = Readonly<{
  manifest: LegacyImportExecutionPlanManifestV1
  chunks: readonly LegacyImportExecutionPlanChunkV1[]
  items: ReturnType<typeof reassembleLegacyImportPlanChunksV1>['items']
  recordWrites: ReturnType<typeof reassembleLegacyImportPlanChunksV1>['recordWrites']
  groupEffects: ReturnType<typeof reassembleLegacyImportPlanChunksV1>['groupEffects']
}>

export type AttendanceLegacyPlanWorkerResultV1 =
  | Readonly<{ kind: 'not_found' }>
  | Readonly<{ kind: 'suspended' }>
  | Readonly<{ kind: 'failed'; reason: AttendanceLegacyPlanFailureReasonCodeV1 }>
  | Readonly<{ kind: 'completed'; response: LegacyImportAsyncJobSummaryV1 }>

/**
 * Internal state-machine seam for focused unit tests. Production must assemble
 * callbacks only through `createAttendanceLegacyPlanProcessorV1` and must not
 * inject effect/request/payload/rule/settings/profile/source callbacks.
 *
 * Every org-scoped repository bridge receives candidate.orgId explicitly.
 */
export type AttendanceLegacyPlanWorkerCallbacksV1<TTransaction> = Readonly<{
  readCandidateJob(jobId: string): Promise<AttendanceLegacyPlanWorkerCandidateV1 | null>
  runSerializable<T>(work: (trx: TTransaction) => Promise<T>): Promise<T>
  acquireClass00(trx: TTransaction, orgId: string): Promise<void>
  resolveWritePosture(
    trx: TTransaction,
    orgId: string,
  ): Promise<'suspended' | AttendanceLegacyPlanWorkerJobV1['acceptedWritePosture']>
  readAuthorizationJob(
    trx: TTransaction,
    jobId: string,
    orgId: string,
  ): Promise<AttendanceLegacyPlanWorkerJobV1 | null>
  lockJob(
    trx: TTransaction,
    jobId: string,
    orgId: string,
  ): Promise<AttendanceLegacyPlanWorkerJobV1 | null>
  authorizeFullImport(
    trx: TTransaction,
    job: AttendanceLegacyPlanWorkerJobV1,
  ): Promise<boolean>
  reservationIdentities(
    job: AttendanceLegacyPlanWorkerJobV1,
  ): readonly VerifiedAttendanceOperationIdentityV1[]
  acquireClass10(
    trx: TTransaction,
    job: AttendanceLegacyPlanWorkerJobV1,
    identities: readonly VerifiedAttendanceOperationIdentityV1[],
  ): Promise<void>
  inspectOperationRows(
    trx: TTransaction,
    job: AttendanceLegacyPlanWorkerJobV1,
    identities: readonly VerifiedAttendanceOperationIdentityV1[],
  ): Promise<'all_new' | 'all_completed_congruent' | 'conflict'>
  loadPlan(
    trx: TTransaction,
    jobId: string,
    orgId: string,
  ): Promise<AttendanceLegacyPlanWorkerStoredPlanV1 | null>
  claimOperationRows(
    trx: TTransaction,
    job: AttendanceLegacyPlanWorkerJobV1,
    plan: VerifiedAttendanceLegacyPlanV1,
    identities: readonly VerifiedAttendanceOperationIdentityV1[],
  ): Promise<unknown>
  recheckReplayPrecondition(
    trx: TTransaction,
    job: AttendanceLegacyPlanWorkerJobV1,
    plan: VerifiedAttendanceLegacyPlanV1,
  ): Promise<boolean>
  targetIdentities(
    plan: VerifiedAttendanceLegacyPlanV1,
  ): readonly VerifiedAttendanceCalculationTargetIdentityV1[]
  acquireClass11(
    trx: TTransaction,
    plan: VerifiedAttendanceLegacyPlanV1,
    identities: readonly VerifiedAttendanceCalculationTargetIdentityV1[],
  ): Promise<void>
  recheckPreconditions(
    trx: TTransaction,
    plan: VerifiedAttendanceLegacyPlanV1,
  ): Promise<boolean>
  /**
   * Marks the transaction state just before the operation-row claim and the plan
   * effects (a SAVEPOINT), so a refusal the worker turns into a terminal failure
   * can undo them and still mark the job failed in the same transaction.
   */
  openPlanEffectsSavepoint(trx: TTransaction): Promise<void>
  /** Undoes the claim and every effect since `openPlanEffectsSavepoint`. */
  rollbackToPlanEffectsSavepoint(trx: TTransaction): Promise<void>
  executeVerifiedPlan(
    trx: TTransaction,
    job: AttendanceLegacyPlanWorkerJobV1,
    plan: VerifiedAttendanceLegacyPlanV1,
    registryClaim: unknown,
  ): Promise<unknown>
  storeCompletedResponseAndTerminalize(
    trx: TTransaction,
    job: AttendanceLegacyPlanWorkerJobV1,
    plan: VerifiedAttendanceLegacyPlanV1,
    response: LegacyImportAsyncJobSummaryV1,
    responseDigest: string,
  ): Promise<void>
  loadCompletedResponse(
    trx: TTransaction,
    jobId: string,
    orgId: string,
  ): Promise<Readonly<{ response: unknown; responseDigest: string }>>
  markSuspendedQueued(trx: TTransaction, jobId: string, orgId: string): Promise<void>
  clearResumedSuspendedReason(trx: TTransaction, jobId: string, orgId: string): Promise<void>
  markPlanFailed(
    trx: TTransaction,
    jobId: string,
    orgId: string,
    reason: AttendanceLegacyPlanFailureReasonCodeV1,
    errorDetail?: string,
  ): Promise<void>
}>

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function fail(reason: AttendanceLegacyPlanFailureReasonCodeV1): never {
  throw new AttendanceLegacyPlanWorkerFailure(reason)
}

function rosterOrgMembershipFailureDetail(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null
  const candidate = error as {
    code?: unknown
    status?: unknown
    message?: unknown
    details?: unknown
  }
  if (
    candidate.message !== 'W4C3A_MEMBER_NOT_ACTIVE_IN_ORG' ||
    candidate.status !== 404 ||
    !Array.isArray(candidate.details)
  ) {
    return null
  }
  return JSON.stringify({
    code: 'USER_NOT_IN_ORG',
    message: 'Target user is not an active member of this org',
    details: candidate.details,
  })
}

/**
 * The refusal of the attendance_records trigger that keeps a frozen record's zone
 * (migration zzzz20261216190000): SQLSTATE 23514 with that constraint name. Matched on
 * the error's code and constraint only, never on its message text.
 */
export function isAttendanceFrozenTimezoneGuardRefusalV1(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const candidate = error as { code?: unknown; constraint?: unknown }
  return candidate.code === '23514' &&
    candidate.constraint === 'attendance_records_frozen_timezone_guard'
}

class AttendanceLegacyPlanWorkerFailure extends Error {
  constructor(readonly reason: AttendanceLegacyPlanFailureReasonCodeV1) {
    super(reason)
  }
}

function parseChunk(value: unknown): LegacyImportExecutionPlanChunkV1 {
  if (!isPlainObject(value)) fail('ATTENDANCE_IMPORT_LEGACY_PLAN_CHUNK_MISSING')
  const keys = Object.keys(value).sort()
  if (keys.join(',') !== 'chunk,chunkDigest,chunkIndex,firstSourceOrdinal,sourceRowCount') {
    fail('ATTENDANCE_IMPORT_LEGACY_PLAN_DIGEST_MISMATCH')
  }
  const chunkIndex = value.chunkIndex
  const firstSourceOrdinal = value.firstSourceOrdinal
  const sourceRowCount = value.sourceRowCount
  if (
    typeof chunkIndex !== 'number' || !Number.isInteger(chunkIndex) || chunkIndex < 0 ||
    typeof firstSourceOrdinal !== 'number' || !Number.isInteger(firstSourceOrdinal) || firstSourceOrdinal < 0 ||
    typeof sourceRowCount !== 'number' || !Number.isInteger(sourceRowCount) || sourceRowCount < 1 ||
    typeof value.chunkDigest !== 'string'
  ) {
    fail('ATTENDANCE_IMPORT_LEGACY_PLAN_DIGEST_MISMATCH')
  }
  try {
    return Object.freeze({
      chunkIndex,
      firstSourceOrdinal,
      sourceRowCount,
      chunkDigest: value.chunkDigest,
      body: parseLegacyImportExecutionPlanChunkBodyV1(value.chunk),
    })
  } catch {
    fail('ATTENDANCE_IMPORT_LEGACY_PLAN_DIGEST_MISMATCH')
  }
}

function verifyPlan(
  job: AttendanceLegacyPlanWorkerJobV1,
  stored: AttendanceLegacyPlanWorkerStoredPlanV1 | null,
): VerifiedAttendanceLegacyPlanV1 {
  if (stored === null) fail('ATTENDANCE_IMPORT_LEGACY_PLAN_MISSING')
  if (!Number.isInteger(stored.chunkCount) || stored.chunkCount < 0 || stored.chunks.length !== stored.chunkCount) {
    fail('ATTENDANCE_IMPORT_LEGACY_PLAN_CHUNK_MISSING')
  }

  let manifest: LegacyImportExecutionPlanManifestV1
  try {
    manifest = parseLegacyImportExecutionPlanManifestV1(stored.manifest)
  } catch (error) {
    if (error instanceof Error && error.message === 'W4C3A_PLAN_VERSION_UNSUPPORTED') {
      fail('ATTENDANCE_IMPORT_LEGACY_PLAN_VERSION_UNSUPPORTED')
    }
    fail('ATTENDANCE_IMPORT_LEGACY_PLAN_DIGEST_MISMATCH')
  }
  const chunks = stored.chunks.map(parseChunk)
  const chunkVectorDigest = computeLegacyImportChunkVectorDigestV1(chunks)
  if (chunkVectorDigest !== stored.chunkVectorDigest || chunkVectorDigest !== manifest.chunkVectorDigest) {
    fail('ATTENDANCE_IMPORT_LEGACY_PLAN_DIGEST_MISMATCH')
  }

  let assembled: ReturnType<typeof reassembleLegacyImportPlanChunksV1>
  try {
    assembled = reassembleLegacyImportPlanChunksV1(chunks, manifest.sourceRowCount)
  } catch (error) {
    if (error instanceof Error && error.message === 'W4C3A_CHUNK_DIGEST_MISMATCH') {
      fail('ATTENDANCE_IMPORT_LEGACY_PLAN_DIGEST_MISMATCH')
    }
    fail('ATTENDANCE_IMPORT_LEGACY_PLAN_CHUNK_MISSING')
  }
  const planDigest = computeLegacyImportPlanDigestV1({ manifest, ...assembled })
  if (planDigest !== stored.planDigest || planDigest !== job.planDigest) {
    fail('ATTENDANCE_IMPORT_LEGACY_PLAN_DIGEST_MISMATCH')
  }
  if (computeLegacyImportSourceOrdinalDigestV1(assembled.items) !== manifest.sourceOrdinalDigest) {
    fail('ATTENDANCE_IMPORT_LEGACY_PLAN_DIGEST_MISMATCH')
  }
  if (computeRawImportEvidenceDigestV1(assembled.items) !== manifest.rawEvidenceDigest) {
    fail('ATTENDANCE_IMPORT_LEGACY_PLAN_DIGEST_MISMATCH')
  }
  if (
    manifest.orgId !== job.orgId ||
    manifest.jobId !== job.jobId ||
    manifest.batchId !== job.batchId ||
    manifest.batch.idempotencyKey !== job.idempotencyKey ||
    manifest.sourceKind !== job.sourceKind ||
    manifest.sourceRef !== job.sourceRef ||
    manifest.createdBy !== job.createdBy ||
    manifest.actorId !== job.actorId ||
    manifest.actorPosture !== job.actorPosture ||
    manifest.tokenSubjectUserId !== job.tokenSubjectUserId ||
    manifest.acceptedWritePosture !== job.acceptedWritePosture ||
    manifest.commandFingerprint !== job.commandFingerprint ||
    manifest.legacyInputFingerprint !== job.legacyInputFingerprint ||
    manifest.operationalBranch !== job.operationalBranch ||
    manifest.w4ItemCount !== job.itemCount ||
    manifest.w4DistinctTargetCount !== job.distinctTargetCount ||
    manifest.w4ItemSequenceFingerprint !== job.itemSequenceFingerprint ||
    manifest.w4ItemSetFingerprint !== job.itemSetFingerprint ||
    manifest.identityProofVectorDigest !== job.identityProofVectorDigest
  ) {
    fail('ATTENDANCE_IMPORT_LEGACY_PLAN_IDENTITY_MISMATCH')
  }
  return Object.freeze({ manifest, chunks: Object.freeze(chunks), ...assembled })
}

function verifiedReservationIdentities(
  callbacks: AttendanceLegacyPlanWorkerCallbacksV1<unknown>,
  job: AttendanceLegacyPlanWorkerJobV1,
): readonly VerifiedAttendanceOperationIdentityV1[] {
  try {
    return Object.freeze(callbacks.reservationIdentities(job).map(requireVerifiedAttendanceOperationIdentityV1))
  } catch {
    fail('ATTENDANCE_IMPORT_LEGACY_PLAN_IDENTITY_MISMATCH')
  }
}

export function createAttendanceLegacyPlanWorkerV1<TTransaction>(
  callbacks: AttendanceLegacyPlanWorkerCallbacksV1<TTransaction>,
): Readonly<{ process(jobId: string): Promise<AttendanceLegacyPlanWorkerResultV1> }> {
  const failClosed = async (
    trx: TTransaction,
    job: AttendanceLegacyPlanWorkerJobV1,
    reason: AttendanceLegacyPlanFailureReasonCodeV1,
    errorDetail?: string,
  ): Promise<AttendanceLegacyPlanWorkerResultV1> => {
    if (job.status === 'queued' || job.status === 'running') {
      await callbacks.markPlanFailed(trx, job.jobId, job.orgId, reason, errorDetail)
      return { kind: 'failed', reason }
    }
    return { kind: 'not_found' }
  }

  const executeVerifiedPlanOrRosterFailure = async (
    trx: TTransaction,
    job: AttendanceLegacyPlanWorkerJobV1,
    plan: VerifiedAttendanceLegacyPlanV1,
    registryClaim: unknown,
  ): Promise<{ ok: true; value: unknown } | { ok: false; detail: string }> => {
    try {
      return {
        ok: true,
        value: await callbacks.executeVerifiedPlan(trx, job, plan, registryClaim),
      }
    } catch (error) {
      const detail = rosterOrgMembershipFailureDetail(error)
      if (detail !== null) return { ok: false, detail }
      throw error
    }
  }

  return Object.freeze({
    async process(jobId: string): Promise<AttendanceLegacyPlanWorkerResultV1> {
      const candidate = await callbacks.readCandidateJob(jobId)
      if (candidate === null) return { kind: 'not_found' }
      return callbacks.runSerializable(async (trx) => {
        await callbacks.acquireClass00(trx, candidate.orgId)
        const posture = await callbacks.resolveWritePosture(trx, candidate.orgId)
        if (posture === 'suspended') {
          const locked = await callbacks.lockJob(
            trx,
            candidate.jobId,
            candidate.orgId,
          )
          if (locked === null || locked.w4ContractVersion !== 1) return { kind: 'not_found' }
          if (locked.jobId !== candidate.jobId || locked.orgId !== candidate.orgId) {
            return { kind: 'not_found' }
          }
          if (locked.status === 'queued') {
            await callbacks.markSuspendedQueued(trx, locked.jobId, locked.orgId)
          }
          return { kind: 'suspended' }
        }

        const authorizationJob = await callbacks.readAuthorizationJob(
          trx,
          candidate.jobId,
          candidate.orgId,
        )
        if (
          authorizationJob === null ||
          authorizationJob.w4ContractVersion !== 1 ||
          authorizationJob.jobId !== candidate.jobId ||
          authorizationJob.orgId !== candidate.orgId
        ) {
          return { kind: 'not_found' }
        }
        const candidateAuthorized = await callbacks.authorizeFullImport(
          trx,
          authorizationJob,
        )
        const reservation = verifiedReservationIdentities(
          callbacks as AttendanceLegacyPlanWorkerCallbacksV1<unknown>,
          authorizationJob,
        )
        await callbacks.acquireClass10(trx, authorizationJob, reservation)

        if (!candidateAuthorized) {
          const rejectedJob = await callbacks.lockJob(
            trx,
            candidate.jobId,
            candidate.orgId,
          )
          if (
            rejectedJob === null ||
            rejectedJob.w4ContractVersion !== 1 ||
            rejectedJob.jobId !== candidate.jobId ||
            rejectedJob.orgId !== candidate.orgId ||
            rejectedJob.idempotencyKey !== authorizationJob.idempotencyKey
          ) {
            return { kind: 'not_found' }
          }
          if (
            rejectedJob.status === 'queued' &&
            rejectedJob.executionReasonCode === 'SEGMENT_CALCULATION_SUSPENDED'
          ) {
            await callbacks.clearResumedSuspendedReason(
              trx,
              rejectedJob.jobId,
              rejectedJob.orgId,
            )
          }
          return failClosed(
            trx,
            rejectedJob,
            'ATTENDANCE_IMPORT_LEGACY_PLAN_AUTHORIZATION_REJECTED',
          )
        }

        const operationState = await callbacks.inspectOperationRows(
          trx,
          authorizationJob,
          reservation,
        )

        const rechecked = await callbacks.lockJob(
          trx,
          candidate.jobId,
          candidate.orgId,
        )
        if (rechecked === null || rechecked.w4ContractVersion !== 1) return { kind: 'not_found' }
        if (
          rechecked.jobId !== candidate.jobId ||
          rechecked.orgId !== candidate.orgId ||
          rechecked.idempotencyKey !== authorizationJob.idempotencyKey
        ) {
          return { kind: 'not_found' }
        }
        if (
          rechecked.status === 'queued' &&
          rechecked.executionReasonCode === 'SEGMENT_CALCULATION_SUSPENDED'
        ) {
          await callbacks.clearResumedSuspendedReason(
            trx,
            rechecked.jobId,
            rechecked.orgId,
          )
        }
        const recheckedAuthorized = await callbacks.authorizeFullImport(trx, rechecked)
        if (!candidateAuthorized || !recheckedAuthorized) {
          return failClosed(trx, rechecked, 'ATTENDANCE_IMPORT_LEGACY_PLAN_AUTHORIZATION_REJECTED')
        }
        if (rechecked.status === 'completed') {
          const completedOperationStateAllowed =
            rechecked.acceptedWritePosture === 'legacy_projection_only'
              ? operationState === 'all_new'
              : operationState === 'all_completed_congruent'
          if (!completedOperationStateAllowed) return { kind: 'not_found' }
          const storedResponse = await callbacks.loadCompletedResponse(
            trx,
            rechecked.jobId,
            rechecked.orgId,
          )
          const response = parseLegacyImportAsyncJobSummaryV1(storedResponse.response)
          if (
            computeLegacyImportAsyncJobSummaryDigestV1(response) !==
            storedResponse.responseDigest
          ) {
            return { kind: 'not_found' }
          }
          return {
            kind: 'completed',
            response,
          }
        }
        if (rechecked.status !== 'queued' || posture !== rechecked.acceptedWritePosture) {
          return failClosed(trx, rechecked, 'ATTENDANCE_IMPORT_LEGACY_PLAN_PRECONDITION_CHANGED')
        }
        if (operationState !== 'all_new') {
          return failClosed(
            trx,
            rechecked,
            'ATTENDANCE_IMPORT_LEGACY_PLAN_PRECONDITION_CHANGED',
          )
        }

        let plan: VerifiedAttendanceLegacyPlanV1
        try {
          plan = verifyPlan(
            rechecked,
            await callbacks.loadPlan(
              trx,
              rechecked.jobId,
              rechecked.orgId,
            ),
          )
        } catch (error) {
          if (error instanceof AttendanceLegacyPlanWorkerFailure) {
            return failClosed(trx, rechecked, error.reason)
          }
          throw error
        }

        if (plan.manifest.batch.kind === 'idempotent_replay') {
          if (!(await callbacks.recheckReplayPrecondition(trx, rechecked, plan))) {
            return failClosed(
              trx,
              rechecked,
              'ATTENDANCE_IMPORT_LEGACY_PLAN_PRECONDITION_CHANGED',
            )
          }
          const replayExecuted = await executeVerifiedPlanOrRosterFailure(
            trx,
            rechecked,
            plan,
            null,
          )
          // `in` narrowing: tsconfig.cache.tests.json sets strict:false, and
          // `!result.ok` does not narrow this union there.
          if ('detail' in replayExecuted) {
            return failClosed(trx, rechecked, 'USER_NOT_IN_ORG', replayExecuted.detail)
          }
          const response = parseLegacyImportAsyncJobSummaryV1(replayExecuted.value)
          await callbacks.storeCompletedResponseAndTerminalize(
            trx,
            rechecked,
            plan,
            response,
            computeLegacyImportAsyncJobSummaryDigestV1(response),
          )
          return { kind: 'completed', response }
        }

        let targets: readonly VerifiedAttendanceCalculationTargetIdentityV1[]
        try {
          targets = Object.freeze(callbacks.targetIdentities(plan).map(requireVerifiedAttendanceCalculationTargetIdentityV1))
        } catch {
          return failClosed(trx, rechecked, 'ATTENDANCE_IMPORT_LEGACY_PLAN_IDENTITY_MISMATCH')
        }
        await callbacks.acquireClass11(trx, plan, targets)
        let preconditionsHold = false
        try {
          preconditionsHold = await callbacks.recheckPreconditions(trx, plan)
        } catch (error) {
          const detail = rosterOrgMembershipFailureDetail(error)
          if (detail !== null) {
            return failClosed(trx, rechecked, 'USER_NOT_IN_ORG', detail)
          }
          throw error
        }
        if (!preconditionsHold) {
          return failClosed(trx, rechecked, 'ATTENDANCE_IMPORT_LEGACY_PLAN_PRECONDITION_CHANGED')
        }
        // A record whose zone was frozen after this plan was reserved makes the plan
        // invalid: the database refuses the re-zoning write (23514). That statement
        // aborted the transaction, so roll back to the savepoint, which also drops the
        // operation-row claim, and fail the job the way a failed recheck above does.
        // Every other error, 40001/40P01 included, leaves here unchanged.
        await callbacks.openPlanEffectsSavepoint(trx)
        let executed: Awaited<ReturnType<typeof executeVerifiedPlanOrRosterFailure>>
        try {
          const registryClaim = await callbacks.claimOperationRows(
            trx,
            rechecked,
            plan,
            reservation,
          )
          executed = await executeVerifiedPlanOrRosterFailure(
            trx,
            rechecked,
            plan,
            registryClaim,
          )
        } catch (error) {
          if (!isAttendanceFrozenTimezoneGuardRefusalV1(error)) throw error
          await callbacks.rollbackToPlanEffectsSavepoint(trx)
          return failClosed(trx, rechecked, 'ATTENDANCE_IMPORT_LEGACY_PLAN_PRECONDITION_CHANGED')
        }
        if ('detail' in executed) {
          return failClosed(trx, rechecked, 'USER_NOT_IN_ORG', executed.detail)
        }
        const response = parseLegacyImportAsyncJobSummaryV1(executed.value)
        await callbacks.storeCompletedResponseAndTerminalize(
          trx,
          rechecked,
          plan,
          response,
          computeLegacyImportAsyncJobSummaryDigestV1(response),
        )
        return { kind: 'completed', response }
      })
    },
  })
}
