import { Client, Pool } from 'pg'
import { createRecoveryArchiveDerivedProcessor, createRecoveryArchiveWorkerAuthorization } from '../../src/routes/univer-meta'
import type { RecoveryArchiveRestoreWorkerRunResult } from '../../src/multitable/recovery-archive-restore-worker'
import { createRecoveryArchiveApplication } from '../../src/multitable/recovery-archive-application'
import type { RecoveryArchiveWorkerLifecycle } from '../../src/multitable/recovery-archive-observability'
import type { RecoveryArchiveDerivedWork } from '../../src/multitable/recovery-archive-derived-effects'

import { executeRecoveryArchiveAsyncRestoreChunk } from '../../src/multitable/recovery-archive-async-restore'
import type {
  RecoveryArchiveObjectReadRequest,
  RecoveryArchiveObjectReadResult,
  RecoveryArchiveObjectStoreProvider,
} from '../../src/multitable/recovery-archive-object-store'
import {
  claimRecoveryArchiveRestoreJob,
  readRecoveryArchiveRestoreWorkerBinding,
  selectRecoveryArchiveRestoreJobCandidate,
  type RecoveryArchiveRestoreJobQuery,
  type RecoveryArchiveRestoreJobTransaction,
  type RecoveryArchiveRestoreJobWorkerClaim,
} from '../../src/multitable/recovery-archive-restore-jobs'
import { createFixtureKeyCustody, type RecoveryArchiveFixtureKeyMaterial } from './recovery-archive-durable-fixture'
import type { RecoveryArchiveCustodyInput } from '../../src/multitable/recovery-archive-crypto'
import { createLocalCustodySession } from '../../src/multitable/recovery-local-custody'
import { createLocalCustodyStore, type LocalCustodyReceipt } from '../../src/multitable/recovery-local-custody-store'
import { createRecoveryArchiveFileStoreProvider } from '../../src/multitable/recovery-archive-file-store'

export type ArchiveProcessClaimSnapshot = Pick<RecoveryArchiveRestoreJobWorkerClaim,
  'jobId' | 'sheetId' | 'keyId' | 'archiveGenerationId' | 'blockFence' | 'workerOwnerId'
  | 'workerFence' | 'leaseUntil' | 'resumeDeadline'>

export interface ArchiveProcessWorkerInput {
  readonly phase: 'before_commit' | 'after_commit' | 'finish' | 'drain'
  /** Drain: the exact tick count, or with `drainUntilIdle` only the upper bound (at most 200). */
  readonly drainTicks?: number
  /** Drain: stop at the first tick that attempts no derived work, because the queue is empty. */
  readonly drainUntilIdle?: boolean
  /**
   * Drain: during this 1-based derived attempt a second session holds ACCESS EXCLUSIVE on `users`,
   * the lock autovacuum's truncation phase takes, so the attempt's NOWAIT authority lease is refused.
   */
  readonly contendAuthorityAtAttempt?: number
  readonly applicationName: string
  readonly keyId: string
  readonly keyMaterial: RecoveryArchiveFixtureKeyMaterial
  readonly jobId: string
  readonly expectedDatabaseName?: string
  readonly priorClaim?: ArchiveProcessClaimSnapshot
  readonly local?: {
    archivePath: string
    custodyPath: string
    custodyId: string
    storeId: string
    receipt: LocalCustodyReceipt
    recoverySecret: Uint8Array
  }
}

export type ArchiveProcessWorkerMessage =
  | { kind: 'read-object'; requestId: number; request: RecoveryArchiveObjectReadRequest }
  | {
      kind: 'drained'
      pid: number
      attempts: number
      completed: number
      /** Completed derived attempts per tick. */
      batches: number[]
      /** All derived attempts per tick; `tickAttempts[i] - batches[i]` were refused in tick i. */
      tickAttempts: number[]
      /** One values-free code per refused attempt: 'declined' (returned false), `pg:<SQLSTATE>` or a RECOVERY_* code. */
      refusals: string[]
      /** The last tick attempted nothing: the queue was empty when the drain stopped. */
      idle: boolean
      /** Derived effects of this job still pending when the drain stopped. */
      pending: number
      ticks: RecoveryArchiveRestoreWorkerRunResult[]
      lifecycle: RecoveryArchiveWorkerLifecycle[]
    }
  | { kind: 'boundary'; phase: 'before_commit' | 'after_commit'; pid: number; claim: ArchiveProcessClaimSnapshot }
  | {
      kind: 'done'
      pid: number
      claim: Pick<ArchiveProcessClaimSnapshot, 'blockFence' | 'workerFence'>
      outcome: RecoveryArchiveRestoreWorkerRunResult
      lifecycle: RecoveryArchiveWorkerLifecycle[]
      terminal: { state: string; completedCount: string }
    }
  | { kind: 'error'; code: string; cleanupPid?: number }

/**
 * Values-free code for a refused derived attempt. A RECOVERY_* code is suffixed with the SQLSTATEs the
 * attempt's own queries raised underneath, e.g. `RECOVERY_DERIVED_AUTHORITY_UNAVAILABLE<-pg:55P03` for
 * a NOWAIT authority lease that lost to a concurrent lock, which the product maps to that code.
 */
function refusalCode(error: unknown, underneath: readonly string[]): string {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return `pg:${code}`
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && /^RECOVERY_[A-Z0-9_]+$/.test(message)) {
      const states = [...new Set(underneath)].sort()
      return states.length ? `${message}<-${states.map((state) => `pg:${state}`).join('+')}` : message
    }
  }
  return 'unclassified'
}

function send(message: ArchiveProcessWorkerMessage): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!process.send) return reject(new Error('archive_process_ipc_missing'))
    process.send(message, undefined, undefined, (error) => error ? reject(error) : resolve())
  })
}

let requestSequence = 0
const objectStore: RecoveryArchiveObjectStoreProvider = {
  get(request) {
    const requestId = ++requestSequence
    return new Promise((resolve, reject) => {
      const finish = (error?: Error, result?: RecoveryArchiveObjectReadResult) => {
        clearTimeout(timer)
        process.off('message', receive)
        if (error) reject(error)
        else resolve(result!)
      }
      const receive = (reply: { kind?: string; requestId?: number; result?: RecoveryArchiveObjectReadResult }) => {
        if (reply.kind !== 'object-result' || reply.requestId !== requestId) return
        finish(reply.result ? undefined : new Error('archive_process_object_read_failed'), reply.result)
      }
      const timer = setTimeout(() => finish(new Error('archive_process_object_read_timeout')), 10_000)
      process.on('message', receive)
      void send({ kind: 'read-object', requestId, request }).catch(() => finish(new Error('archive_process_object_send_failed')))
    })
  },
  async put() { throw new Error('archive_process_unexpected_object_write') },
  async head() { throw new Error('archive_process_unexpected_object_head') },
  async pin() { throw new Error('archive_process_unexpected_object_pin') },
  async deleteExpired() { throw new Error('archive_process_unexpected_object_delete') },
}

async function run(input: ArchiveProcessWorkerInput, confirmCleanup: () => void): Promise<void> {
  if (process.env.METASHEET_REAL_DB_TEST_STEP !== '1' || !process.env.DATABASE_URL) {
    throw new Error('archive_process_realdb_harness_missing')
  }
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    application_name: input.applicationName,
    max: input.phase === 'drain' || input.phase === 'finish' ? 2 : 1,
  })
  let depth = 0
  // SQLSTATEs raised underneath the derived attempt in flight, even when product code catches them.
  let attemptSqlStates: string[] | undefined
  let executingChunk = false
  let claimSnapshot: ArchiveProcessClaimSnapshot
  const query: RecoveryArchiveRestoreJobQuery = async (text, values) => pool.query(text, values)
  const park = async (phase: 'before_commit' | 'after_commit') => {
    await send({ kind: 'boundary', phase, pid: process.pid, claim: claimSnapshot })
    // Only the parent may end this barrier, by observing and killing this actual process.
    await new Promise<never>(() => {})
  }
  const transaction: RecoveryArchiveRestoreJobTransaction = async (work) => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      depth += 1
      const result = await work(async (text, values) => {
        try {
          return await client.query(text, values)
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code
          if (attemptSqlStates && typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) attemptSqlStates.push(code)
          throw error
        }
      })
      const chunkResult = result as { kind?: unknown; chunkIndex?: unknown } | null
      const isFirstChunk = executingChunk && chunkResult?.kind === 'committed' && chunkResult.chunkIndex === 0
      if (isFirstChunk && input.phase === 'before_commit') await park('before_commit')
      await client.query('COMMIT')
      if (isFirstChunk && input.phase === 'after_commit') await park('after_commit')
      return result
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      if (input.expectedDatabaseName && error && typeof error === 'object' && 'code' in error
        && typeof error.code === 'string' && /^RECOVERY_[A-Z0-9_]+$/.test(error.code)) {
        await send({ kind: 'error', code: error.code })
      }
      throw error
    } finally {
      depth -= 1
      client.release()
    }
  }
  const runtime: { keyCustody: RecoveryArchiveCustodyInput; objectStore: RecoveryArchiveObjectStoreProvider; transactionDepth: { currentTransactionDepth: () => number } } = {
    keyCustody: createFixtureKeyCustody(input.keyId, [], input.keyMaterial),
    objectStore,
    transactionDepth: { currentTransactionDepth: () => depth },
  }
  const authorization = createRecoveryArchiveWorkerAuthorization()
  const runApplication = async (
    tickCount: number,
    processDerivedWork: (work: RecoveryArchiveDerivedWork) => Promise<boolean>,
    onTick: (result: RecoveryArchiveRestoreWorkerRunResult) => void,
    finishedEarly?: () => boolean,
  ) => {
    const lifecycle: RecoveryArchiveWorkerLifecycle[] = []
    let ticks = 0
    let finishedAt: number | undefined
    let done!: () => void
    const completed = new Promise<void>((resolve) => { done = resolve })
    const application = createRecoveryArchiveApplication(() => ({
      keyCustody: runtime.keyCustody, objectStore: runtime.objectStore,
      auditedReplayHorizonMs: 0, asyncResumeHorizonMs: 300_000, workerIntervalMs: 5,
      worker: {
        leaseMs: 240_000, replayHorizonMs: 0, workerOwnerId: input.applicationName,
        recheckAuthority: authorization.recheckAuthority, apply: authorization.apply, processDerivedWork,
      },
    }), () => ({ query, transaction, transactionDepthProbe: runtime.transactionDepth }), {
      MULTITABLE_RECOVERY_ARCHIVE_ENABLED: 'true', MULTITABLE_ENABLE_WRITER_FENCE: 'true',
    }, {
      recordLifecycle: event => { lifecycle.push(event) },
      recordRun: result => {
        onTick(result)
        ticks += 1
        if (finishedAt === undefined && (ticks >= tickCount || finishedEarly?.() === true)) {
          finishedAt = ticks
          done()
        }
      },
    })
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      application.startWorker()
      await Promise.race([completed, new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('archive_process_application_timer_timeout')), 150_000)
      })])
    } finally {
      clearTimeout(timeout)
      await application.stopWorker()
    }
    const stoppedTicks = ticks
    await new Promise(resolve => setTimeout(resolve, 25))
    if (ticks !== stoppedTicks || ticks !== finishedAt || lifecycle.join(',') !== 'started,drained') {
      throw new Error('archive_process_application_lifecycle_invalid')
    }
    return lifecycle
  }
  const localSession = input.local ? createLocalCustodySession(runtime.transactionDepth) : undefined
  try {
    if (input.expectedDatabaseName) {
      const identity = await query('SELECT current_database() AS database_name')
      if ((identity.rows[0] as { database_name?: unknown } | undefined)?.database_name !== input.expectedDatabaseName) {
        throw new Error('archive_process_database_identity_mismatch')
      }
    }
    if (input.local && localSession) {
      const local = input.local
      const store = await createLocalCustodyStore({ archivePath: local.archivePath, custodyPath: local.custodyPath, custodyId: local.custodyId, transactionDepth: runtime.transactionDepth })
      localSession.unlock({ custodyId: local.custodyId, recoverySecret: local.recoverySecret, backup: await store.readBackup(local.receipt) })
      runtime.keyCustody = localSession.admitForArchive(local.custodyId)
      runtime.objectStore = await createRecoveryArchiveFileStoreProvider({ basePath: local.archivePath, storeId: local.storeId, maxObjectBytes: 16 * 1024 * 1024, transactionDepth: runtime.transactionDepth })
    }
    if (input.phase === 'drain') {
      const untilIdle = input.drainUntilIdle === true
      const tickCount = input.drainTicks ?? 0
      if (!Number.isSafeInteger(tickCount) || tickCount < 1 || tickCount > (untilIdle ? 200 : 158)) {
        throw new Error('archive_process_drain_bound_invalid')
      }
      const contendAt = input.contendAuthorityAtAttempt
      if (contendAt !== undefined && (!Number.isSafeInteger(contendAt) || contendAt < 1)) {
        throw new Error('archive_process_contention_bound_invalid')
      }
      const holdAuthorityTable = async () => {
        const contender = new Client({ connectionString: process.env.DATABASE_URL, application_name: input.applicationName })
        await contender.connect()
        try {
          await contender.query('BEGIN')
          await contender.query('LOCK TABLE public.users IN ACCESS EXCLUSIVE MODE')
        } catch (error) {
          await contender.end()
          throw error
        }
        return async () => {
          try {
            await contender.query('ROLLBACK')
          } finally {
            await contender.end()
          }
        }
      }
      const processDerived = createRecoveryArchiveDerivedProcessor({ query, transaction })
      let attempts = 0
      let completed = 0
      const ticks: RecoveryArchiveRestoreWorkerRunResult[] = []
      const batches: number[] = []
      const tickAttempts: number[] = []
      const refusals: string[] = []
      let previousCompleted = 0
      let previousAttempts = 0
      const lifecycle = await runApplication(tickCount, async work => {
        attempts += 1
        if (work.identity.jobId !== input.jobId) throw new Error('archive_process_derived_job_mismatch')
        const release = attempts === contendAt ? await holdAuthorityTable() : undefined
        const underneath: string[] = []
        attemptSqlStates = underneath
        let result: boolean
        try {
          result = await processDerived(work)
        } catch (error) {
          refusals.push(refusalCode(error, underneath))
          throw error
        } finally {
          attemptSqlStates = undefined
          await release?.()
        }
        if (result) completed += 1
        else refusals.push('declined')
        return result
      }, result => {
        ticks.push(result)
        batches.push(completed - previousCompleted)
        tickAttempts.push(attempts - previousAttempts)
        previousCompleted = completed
        previousAttempts = attempts
      }, untilIdle ? () => tickAttempts.length > 0 && tickAttempts[tickAttempts.length - 1] === 0 : undefined)
      // Report, never throw, when the budget ran out first: the caller's assertion names the shape.
      const idle = tickAttempts.length > 0 && tickAttempts[tickAttempts.length - 1] === 0
      const left = await query(`SELECT count(*)::int AS pending FROM public.meta_recovery_archive_derived_effects
        WHERE job_id=$1::uuid AND completed_at IS NULL`, [input.jobId])
      const pending = (left.rows[0] as { pending: number }).pending
      await send({ kind: 'drained', pid: process.pid, attempts, completed, batches, tickAttempts, refusals, idle, pending, ticks, lifecycle })
      return
    }
    if (input.priorClaim) {
      let code: unknown
      try {
        await readRecoveryArchiveRestoreWorkerBinding(query, input.priorClaim as RecoveryArchiveRestoreJobWorkerClaim)
      } catch (error: unknown) {
        code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
      }
      if (code !== 'RECOVERY_ARCHIVE_RESTORE_JOB_INVALID_INPUT') {
        throw new Error('archive_process_serialized_claim_accepted')
      }
    }
    const candidate = await selectRecoveryArchiveRestoreJobCandidate(transaction)
    if (candidate?.jobId !== input.jobId) throw new Error('archive_process_candidate_mismatch')
    if (input.phase === 'finish') {
      let outcome!: RecoveryArchiveRestoreWorkerRunResult
      const lifecycle = await runApplication(1, createRecoveryArchiveDerivedProcessor({ query, transaction }), result => { outcome = result })
      const terminal = await query(`SELECT state, completed_count::text AS completed_count,
        block_fence::text AS block_fence, worker_fence::text AS worker_fence
        FROM meta_recovery_archive_jobs WHERE id=$1::uuid`, [input.jobId])
      const row = terminal.rows[0] as { state: string; completed_count: string; block_fence: string; worker_fence: string } | undefined
      if (!row) throw new Error('archive_process_terminal_missing')
      await send({ kind: 'done', pid: process.pid, outcome, lifecycle,
        claim: { blockFence: row.block_fence, workerFence: row.worker_fence },
        terminal: { state: row.state, completedCount: row.completed_count },
      })
      return
    }
    const clock = await query("SELECT clock_timestamp() + interval '30 seconds' AS lease_until")
    const claim = await claimRecoveryArchiveRestoreJob(transaction, candidate, {
      workerOwnerId: input.applicationName,
      leaseUntil: (clock.rows[0] as { lease_until: Date }).lease_until,
    })
    claimSnapshot = {
      jobId: claim.jobId, sheetId: claim.sheetId, keyId: claim.keyId,
      archiveGenerationId: claim.archiveGenerationId, blockFence: claim.blockFence,
      workerOwnerId: claim.workerOwnerId, workerFence: claim.workerFence,
      leaseUntil: claim.leaseUntil, resumeDeadline: claim.resumeDeadline,
    }
    executingChunk = true
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await executeRecoveryArchiveAsyncRestoreChunk({
        transaction,
        query,
        runtime,
        claim,
        recheckAuthority: authorization.recheckAuthority,
        apply: authorization.apply,
      })
      if (result.kind === 'no_pending_chunk') {
        throw new Error('archive_process_crash_boundary_missing')
      }
    }
    throw new Error('archive_process_chunk_bound_exceeded')
  } finally {
    localSession?.lock()
    input.local?.recoverySecret.fill(0)
    await pool.end()
    confirmCleanup()
  }
}

if (process.env.METASHEET_ARCHIVE_PROCESS_FIXTURE === '1' && process.send) {
  process.once('message', (input: ArchiveProcessWorkerInput) => {
    let cleanupPid: number | undefined
    void run(input, () => { cleanupPid = process.pid }).catch(async (error: unknown) => {
      const code = typeof error === 'object' && error !== null && 'code' in error
        && typeof error.code === 'string' && /^RECOVERY_ARCHIVE_[A-Z_]+$/.test(error.code)
        ? error.code : 'archive_process_worker_failed'
      await send({ kind: 'error', code, cleanupPid })
      process.exitCode = 1
    }).finally(() => {
      if (process.connected) process.disconnect()
    })
  })
}
