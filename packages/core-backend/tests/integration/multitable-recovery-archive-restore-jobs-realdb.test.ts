import { fork } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, statfs } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool, type PoolClient } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest'

import * as restoreJobsMigration from '../../src/db/migrations/zzzz20260828131000_create_recovery_archive_restore_jobs'
import * as derivedEffectsMigration from '../../src/db/migrations/zzzz20260915160000_create_recovery_archive_derived_effects'
import { ConnectionPool } from '../../src/integration/db/connection-pool'
import { RECOVERY_AUTHORITY_TRIGGERS } from '../../src/db/migrations/zzzz20260721121000_add_recovery_authority_locks'
import { createRecoveryArchiveDerivedProcessor } from '../../src/routes/univer-meta'
import { consumeRecoveryArchiveDerivedEffect, enqueueRecoveryArchiveDerivedEffect, type RecoveryArchiveDerivedWork } from '../../src/multitable/recovery-archive-derived-effects'
import {
  abandonRecoveryArchiveRestoreJob,
  acceptRecoveryArchiveRestoreJob,
  cancelRecoveryArchiveRestoreJob,
  claimRecoveryArchiveRestoreJob,
  finalizeRecoveryArchiveRestoreJob,
  pauseRecoveryArchiveRestoreJob,
  prepareRecoveryArchiveRestorePlan,
  pruneEligibleRecoveryTokenBurns,
  readRecoveryArchiveRestoreWorkerBinding,
  readRecoveryArchiveRestoreJobStatus,
  recoveryArchiveRestoreJobTestHooks,
  RecoveryArchiveRestoreJobError,
  renewRecoveryArchiveRestoreJobLease,
  resumeRecoveryArchiveRestoreJob,
  runRecoveryArchiveRestoreChunk,
  sweepExpiredRecoveryArchiveRestorePlans,
  selectRecoveryArchiveRestoreJobCandidate,
  sweepExpiredRecoveryArchiveRestoreJobs,
  type RecoveryArchiveRestoreJobQuery,
  type RecoveryArchiveRestoreJobTransaction,
  type RecoveryArchiveRestoreChunkExecutionLease,
  type RecoveryArchiveRestoreJobWorkerClaim,
} from '../../src/multitable/recovery-archive-restore-jobs'
import { createRecoveryArchiveRestoreWorkerFromOperations } from '../../src/multitable/recovery-archive-restore-worker'
import {
  compileRecoveryArchiveRestorePlan,
  type RecoveryArchiveRestorePlan,
} from '../../src/multitable/recovery-archive-restore-plan'
import {
  acceptFrozenRecoveryArchiveRestoreJob,
  buildRecoveryArchiveAsyncPlan,
  persistRecoveryArchiveAsyncPlan,
  type RecoveryArchiveAsyncChunkPayload,
  type RecoveryArchiveAsyncPlanBundle,
  type RecoveryArchiveAsyncPlanObject,
  type RecoveryArchiveAsyncPlanPayload,
} from '../../src/multitable/recovery-archive-async-plan'
import {
  executeRecoveryArchiveAsyncRestoreChunk,
  type RecoveryArchiveWorkerIdentity,
} from '../../src/multitable/recovery-archive-async-restore'
import {
  createLocalRecoveryArchiveObjectStoreProvider,
  createTransactionGuardedRecoveryArchiveObjectStore,
  type RecoveryArchiveObjectStoreProvider,
} from '../../src/multitable/recovery-archive-object-store'
import {
  expireRecoveryArchiveAfterLegalHoldCheck,
  placeRecoveryArchiveLegalHold,
  RECOVERY_ARCHIVE_LEGAL_HOLD_GENERATION_LOCK_SQL,
  releaseRecoveryArchiveLegalHold,
} from '../../src/multitable/recovery-archive-legal-holds'
import {
  sealDirectEventOperation,
  sealRestoreAggregateOperation,
} from '../../src/multitable/recovery-archive-seals'
import {
  claimArchiveWriterBlockPrepared,
  prepareArchiveWriterBlockTransaction,
} from '../../src/multitable/recovery-archive-writer-block'
import {
  acquireMaterializedArchiveAsyncFencesInternal,
  applyMaterializedExactArchiveRecoveryAsyncChunkInternal,
  applyMaterializedExactArchiveRecoverySyncInternal,
  type ExactAnchorApplyInput,
  type MaterializedArchiveAsyncChunkReceipt,
  type MaterializedArchiveAsyncFenceLease,
} from '../../src/multitable/exact-anchor-recovery-execute'
import {
  hashAnchorRecoveryScope,
  hashExactAnchorLiveSet,
  hashExactAnchorSchema,
  hashRecoveryAuthorizationScope,
  mintExactArchiveRecoveryIdentity,
  verifyExactArchiveRecoveryIdentity,
  type ExactArchiveRecoveryIdentityClaims,
} from '../../src/multitable/restore-preview-identity'
import { compileRecoveryArchiveSyncPlan } from '../../src/multitable/recovery-archive-sync-plan'
import type { RecoveryArchiveAttachmentMetadataBinding } from '../../src/multitable/recovery-archive-sync-plan'
import { createArchiveAttachmentStageLedger } from '../../src/multitable/recovery-archive-attachment-stage-ledger'
import { hashArchiveAttachmentMetadata } from '../../src/multitable/recovery-archive-attachment-apply'
import { canonicalizeRecoveryArchiveJson } from '../../src/multitable/recovery-archive-manifest'
import {
  createRecoveryArchiveDurableFixture,
  type RecoveryArchiveDurableFixture,
} from '../utils/recovery-archive-durable-fixture'
import {
  seedVerifiedArchive as seedVerifiedArchiveFixture,
  type Fixture,
  type MaterializedArchiveObjects,
} from '../utils/recovery-archive-verified-fixture'
import type { ArchiveProcessClaimSnapshot, ArchiveProcessWorkerInput, ArchiveProcessWorkerMessage } from '../utils/recovery-archive-process-worker'
import { createLocalCustodyBackup, createLocalCustodySession, type LocalArchiveCustodyAdmission } from '../../src/multitable/recovery-local-custody'
import { assertLocalCustodyMountIsolation, createLocalCustodyStore } from '../../src/multitable/recovery-local-custody-store'
import { createRecoveryArchiveFileStoreProvider, provisionRecoveryArchiveFileRoot } from '../../src/multitable/recovery-archive-file-store'
import { RECOVERY_ARCHIVE_V1_SECTION_NAMES } from '../../src/multitable/recovery-archive-contract'

const runRealDb =
  Boolean(process.env.DATABASE_URL) && process.env.METASHEET_REAL_DB_TEST_STEP === '1'
const describeIfRealDbStep = runRealDb ? describe : describe.skip

test('sentinel: the D5 real-DB step must provide DATABASE_URL', () => {
  if (process.env.METASHEET_REAL_DB_TEST_STEP === '1' && !process.env.DATABASE_URL) {
    throw new Error('recovery_archive_restore_job_realdb_harness_missing_database_url')
  }
})

const RUN = randomUUID().replaceAll('-', '').slice(0, 16)
const PREFIX = `tm_d5_${RUN}`
const localFixtureKeyIds = new Set<string>()
const localFixtureNonceGenerations = new Set<string>()
const sha = (value: string): string => createHash('sha256').update(value).digest('hex')
const future = (milliseconds: number): string => new Date(Date.now() + milliseconds).toISOString()

// One worker tick drains at most 32 derived effects and ends at the first attempt that does not complete;
// that effect stays pending and is retried after the never-attempted ones (recovery-archive-restore-worker.ts).
const DERIVED_TICK_BATCH = 32
// The only refusals a drain may see carry a lock-not-available code: SQLSTATE 55P03 raised by one of the
// derived processor's NOWAIT locks (the authority lease, which the product reports as AUTHORITY_UNAVAILABLE,
// or the scope row prelock), observed by the fixture underneath the attempt. A concurrent lock holder on the
// shared database, e.g. autovacuum truncating an authority table, causes them; they are retried by design.
// AUTHORITY_UNAVAILABLE without 55P03 underneath (non-canonical authority substrate, a busy advisory
// try-lock, a permission-taint refusal) is a real failure.
const DERIVED_CONTENTION_REFUSALS = ['RECOVERY_DERIVED_AUTHORITY_UNAVAILABLE<-pg:55P03', 'pg:55P03']
// Inside the sixth tick, where both observed CI attempts-5002 runs cut their batch.
const DERIVED_CONTENDED_ATTEMPT = 170
// Natural (not injected) contention refusals tolerated in one drain. A refusal ends its tick, so k of them
// need the conflicting lock held across k consecutive ticks; a held lock refused one tick per 5-11 ms in
// local runs (100 ms -> 10 and 20, 400 ms -> 36 and 79). CI showed exactly 1 per affected run. 16 is 16x
// that, tolerates roughly 80-170 ms of continuous holding, and stays inside the 42 spare ticks of the
// 200-tick budget. More is a red that names the codes and the tick shape.
const DERIVED_NATURAL_REFUSAL_LIMIT = 16

function runLength(values: readonly number[]): string {
  const runs: string[] = []
  for (let index = 0; index < values.length;) {
    let end = index
    while (end + 1 < values.length && values[end + 1] === values[index]) end += 1
    runs.push(end > index ? `${values[index]}x${end - index + 1}` : String(values[index]))
    index = end + 1
  }
  return runs.join(',')
}

/** Values-free summary of a drain for assertion messages: counts, codes and the run-length tick shape. */
function describeDerivedDrain(drained: ArchiveProcessDrained): string {
  const codes: Record<string, number> = {}
  for (const code of drained.refusals) codes[code] = (codes[code] ?? 0) + 1
  return JSON.stringify({
    ticks: drained.batches.length, idle: drained.idle, pending: drained.pending,
    attempts: drained.attempts, completed: drained.completed, refusals: codes,
    batches: runLength(drained.batches), tickAttempts: runLength(drained.tickAttempts),
  })
}

type ArchiveProcessDrained = Extract<ArchiveProcessWorkerMessage, { kind: 'drained' }>

/** The product's drain loop, replayed for `total` effects whose `refused` attempt ordinals (1-based) did not complete. */
function replayDerivedDrain(total: number, refused: ReadonlySet<number>): { batches: number[]; tickAttempts: number[] } {
  const batches: number[] = []
  const tickAttempts: number[] = []
  let pending = total
  let ordinal = 0
  while (batches.length < 1_000) {
    let batch = 0
    let attempted = 0
    while (attempted < DERIVED_TICK_BATCH && pending > 0) {
      ordinal += 1
      attempted += 1
      if (refused.has(ordinal)) break
      batch += 1
      pending -= 1
    }
    batches.push(batch)
    tickAttempts.push(attempted)
    if (attempted === 0) return { batches, tickAttempts }
  }
  throw new Error('derived_drain_replay_unbounded')
}

/**
 * A drain-until-idle run is exact once its refusals are known: every effect completes exactly once, every
 * refused attempt carries a lock-contention code and ends its tick, natural refusals stay within the
 * limit, and the per-tick shape is the product loop's replay. With no contention this is the uncontended
 * shape (156 x 32, 9, 0 for 5001 effects, 5001 attempts). Every failure message carries the drain summary.
 */
function expectExactDerivedDrain(drained: ArchiveProcessDrained, total: number, contendedAttempt?: number): void {
  const { attempts, completed, batches, tickAttempts, refusals, ticks } = drained
  const summary = describeDerivedDrain(drained)
  expect({ idle: drained.idle, pending: drained.pending }, `derived drain did not reach idle: ${summary}`)
    .toEqual({ idle: true, pending: 0 })
  expect(completed, summary).toBe(total)
  expect(attempts, summary).toBe(completed + refusals.length)
  expect(refusals.filter((code) => !DERIVED_CONTENTION_REFUSALS.includes(code)),
    `derived refusals without a lock-contention code: ${summary}`).toEqual([])
  expect(tickAttempts).toHaveLength(batches.length)
  expect(ticks).toEqual(batches.map(() => ({ kind: 'idle', swept: 0, chunks: 0 })))
  const refusedOrdinals: number[] = []
  let ordinal = 0
  tickAttempts.forEach((attempted, index) => {
    ordinal += attempted
    for (let refused = attempted - batches[index]; refused > 0; refused -= 1) refusedOrdinals.push(ordinal)
  })
  expect(ordinal).toBe(attempts)
  expect(refusedOrdinals).toHaveLength(refusals.length)
  const natural = refusedOrdinals.filter((refused) => refused !== contendedAttempt)
  expect(natural.length, `natural contention refusals exceed ${DERIVED_NATURAL_REFUSAL_LIMIT}: ${summary}`)
    .toBeLessThanOrEqual(DERIVED_NATURAL_REFUSAL_LIMIT)
  expect({ batches, tickAttempts }, summary).toEqual(replayDerivedDrain(total, new Set(refusedOrdinals)))
  if (refusals.length === 0) {
    expect(attempts).toBe(total)
    expect(batches).toEqual([
      ...Array.from({ length: Math.floor(total / DERIVED_TICK_BATCH) }, () => DERIVED_TICK_BATCH),
      ...(total % DERIVED_TICK_BATCH ? [total % DERIVED_TICK_BATCH] : []),
      0,
    ])
  }
  if (contendedAttempt !== undefined) {
    expect(refusedOrdinals, summary).toContain(contendedAttempt)
    expect(refusals[refusedOrdinals.indexOf(contendedAttempt)]).toBe('RECOVERY_DERIVED_AUTHORITY_UNAVAILABLE<-pg:55P03')
  }
}

const LOCAL_CUSTODY_STORE_REFUSED = 'RECOVERY_LOCAL_CUSTODY_STORE_REFUSED'
type LocalCustodyRoot = { name: 'custody' | 'archive'; path: string; dev: bigint; ino: bigint }

async function pinLocalCustodyRoot(name: LocalCustodyRoot['name'], path: string): Promise<LocalCustodyRoot> {
  const pinned = await lstat(path, { bigint: true })
  return { name, path, dev: pinned.dev, ino: pinned.ino }
}

async function countMounts(): Promise<number> {
  if (process.platform !== 'linux') return 0
  return (await readFile('/proc/self/mountinfo', 'utf8')).trim().split('\n').length
}

/**
 * The custody store fails closed with one cause-free code: its guarded wrapper maps every admission check
 * and filesystem error to it. Re-read each admission input it checks (transaction depth, both roots' type,
 * owner, mode, identity and filesystem, mount isolation) so a red run names what moved. Values-free.
 */
async function readLocalCustodyAdmissionInputs(
  roots: readonly LocalCustodyRoot[],
  mountsAtSetup: number,
): Promise<Record<string, string | number>> {
  const diagnosis: Record<string, string | number> = { transactionDepth }
  const realRoots: string[] = []
  for (const root of roots) {
    try {
      const current = await lstat(root.path, { bigint: true })
      const real = await realpath(root.path)
      const filesystem = await statfs(real)
      realRoots.push(real)
      diagnosis[root.name] = !current.isDirectory() || current.isSymbolicLink() ? 'not_directory'
        : current.uid !== BigInt(process.getuid?.() ?? -1) ? 'owner_changed'
        : (current.mode & 0o077n) !== 0n ? 'mode_widened'
        : current.dev !== root.dev || current.ino !== root.ino ? 'replaced'
        : ![0xef53, 0x58465342, 0x9123683e].includes(filesystem.type) ? 'filesystem_unsupported'
        : 'ok'
      diagnosis[`${root.name}PendingTemporaries`] = (await readdir(real)).filter((name) => name.startsWith('.pending-')).length
    } catch (error) {
      const code = (error as { code?: unknown }).code
      diagnosis[root.name] = `unreadable_${typeof code === 'string' && /^E[A-Z]+$/.test(code) ? code : 'unknown'}`
    }
  }
  if (process.platform === 'linux') {
    const mountInfo = await readFile('/proc/self/mountinfo', 'utf8')
    try {
      assertLocalCustodyMountIsolation(mountInfo, realRoots)
      diagnosis.mountIsolation = realRoots.length === roots.length ? 'ok' : 'unchecked'
    } catch {
      diagnosis.mountIsolation = 'refused'
    }
    diagnosis.mountsAtSetup = mountsAtSetup
    diagnosis.mountsNow = mountInfo.trim().split('\n').length
  }
  return diagnosis
}

/**
 * Runs one custody store call; a refusal is still a failure, now carrying the admission inputs read just
 * before the call and again after the refusal. All "ok" in both means a product refusal or a transient cause
 * that appeared and cleared during the call itself; a difference names the input that moved.
 */
async function withLocalCustodyDiagnosis<T>(
  stage: string,
  roots: readonly LocalCustodyRoot[],
  mountsAtSetup: number,
  work: () => Promise<T>,
): Promise<T> {
  const before = await readLocalCustodyAdmissionInputs(roots, mountsAtSetup)
  try {
    return await work()
  } catch (error) {
    if (!(error instanceof Error) || error.message !== LOCAL_CUSTODY_STORE_REFUSED) throw error
    const after = await readLocalCustodyAdmissionInputs(roots, mountsAtSetup)
    throw new Error(`${LOCAL_CUSTODY_STORE_REFUSED} at ${stage} ${JSON.stringify({ before, after })}`)
  }
}

type QueryResult = Awaited<ReturnType<Pool['query']>>
let pool: Pool
let migrationDb: Kysely<unknown>
let transactionDepth = 0
let previousJwtSecret: string | undefined
let previousArchiveFlag: string | undefined
let previousWriterFenceFlag: string | undefined
let previousStrictFlag: string | undefined

const q: RecoveryArchiveRestoreJobQuery = async (text, values) => {
  const result = await pool.query(text, values)
  return result as QueryResult
}

const transaction: RecoveryArchiveRestoreJobTransaction = async (work) => {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    transactionDepth += 1
    const result = await work(async (text, values) => {
      const queryResult = await client.query(text, values)
      return queryResult as QueryResult
    })
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    transactionDepth -= 1
    client.release()
  }
}

async function runArchiveProcessWorker(
  input: Omit<ArchiveProcessWorkerInput, 'applicationName'>,
  provider: RecoveryArchiveObjectStoreProvider,
): Promise<ArchiveProcessWorkerMessage> {
  const applicationName = `tm_archive_process_${randomUUID().replaceAll('-', '')}`
  const fixtureRequire = createRequire(__filename)
  const child = fork(join(__dirname, '../utils/recovery-archive-process-worker.ts'), [], {
    execArgv: ['--require', fixtureRequire.resolve('tsx/cjs')],
    serialization: 'advanced',
    env: { ...process.env, NODE_ENV: 'test', METASHEET_ARCHIVE_PROCESS_FIXTURE: '1' },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  const pendingReads = new Set<Promise<void>>()
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  const waitForExit = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        exited,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('archive_process_exit_timeout')), 5_000)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const message = await new Promise<ArchiveProcessWorkerMessage>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('archive_process_message_timeout')), input.phase === 'drain' ? 180_000 : 60_000)
      child.once('error', () => reject(new Error('archive_process_spawn_failed')))
      child.once('exit', () => reject(new Error('archive_process_exited_without_result')))
      child.on('message', (result: ArchiveProcessWorkerMessage) => {
        if (result.kind === 'read-object') {
          if (input.local) {
            reject(new Error('archive_local_process_must_read_own_objects'))
            return
          }
          const read = provider.get(result.request).then(
            (object) => {
              if (child.connected) child.send({ kind: 'object-result', requestId: result.requestId, result: object }, () => {})
            },
            () => {
              if (child.connected) child.send({ kind: 'object-result', requestId: result.requestId }, () => {})
            },
          )
          pendingReads.add(read)
          void read.finally(() => pendingReads.delete(read))
          return
        }
        if (result.kind === 'error') reject(new Error(result.code))
        else resolve(result)
      })
      child.send({ ...input, applicationName }, (error) => {
        if (error) reject(new Error('archive_process_send_failed'))
      })
    })
    expect(message.kind).toBe(input.phase === 'drain' ? 'drained' : input.phase === 'finish' ? 'done' : 'boundary')
    if (message.kind === 'error' || message.kind === 'read-object') throw new Error('archive_process_result_missing')
    expect(message.pid).toBe(child.pid)
    expect(message.pid).not.toBe(process.pid)
    if (message.kind === 'boundary') {
      expect(message.phase).toBe(input.phase)
      expect(child.kill('SIGKILL')).toBe(true)
      expect(await waitForExit()).toEqual({ code: null, signal: 'SIGKILL' })
    } else {
      expect(await waitForExit()).toEqual({ code: 0, signal: null })
    }
    const deadline = Date.now() + 5_000
    for (;;) {
      const live = await q('SELECT count(*)::int AS count FROM pg_stat_activity WHERE application_name=$1', [applicationName])
      if ((live.rows[0] as { count: number }).count === 0) break
      if (Date.now() >= deadline) throw new Error('archive_process_backend_residue')
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    return message
  } finally {
    clearTimeout(timer)
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await waitForExit()
    }
    for (const read of pendingReads) await read
  }
}

async function withClientTransaction<T>(
  work: (client: PoolClient, query: RecoveryArchiveRestoreJobQuery) => Promise<T>,
): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await work(client, async (text, values) => {
      const queryResult = await client.query(text, values)
      return queryResult as QueryResult
    })
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

async function databaseError(promise: Promise<unknown>): Promise<Error & { code?: string }> {
  try {
    await promise
  } catch (error) {
    return error as Error & { code?: string }
  }
  throw new Error('expected_database_rejection')
}

async function seedVerifiedArchive(
  label: string,
  expiresAt = '2099-12-31T00:00:00.000Z',
  materialize?: (fixture: Fixture) => Promise<MaterializedArchiveObjects>,
  keyId?: string,
): Promise<Fixture> {
  return seedVerifiedArchiveFixture({ prefix: PREFIX, query: q, transaction, label, expiresAt, materialize, keyId })
}
function compilePlan(
  fixture: Fixture,
  objectExpiresAt = '2099-12-31T00:00:00.000Z',
): RecoveryArchiveRestorePlan {
  return compileRecoveryArchiveRestorePlan({
    workspaceId: fixture.workspaceId,
    baseId: fixture.baseId,
    sheetId: fixture.sheetId,
    actorId: fixture.actorId,
    recoveryMode: 'revert',
    scopeKind: 'selected_records',
    scopeHash: sha(`${fixture.sheetId}|scope`),
    archiveGenerationId: fixture.generationId,
    archiveRootHash: fixture.rootHash,
    sourceVectorHash: fixture.sourceVectorHash,
    keyId: fixture.keyId,
    planObjectId: sha(`${fixture.sheetId}|plan_object_id`),
    planObjectVersion: `${PREFIX}_plan_version`,
    planObjectSha256: sha(`${fixture.sheetId}|plan_object`),
    planObjectSize: '2048',
    planObjectExpiresAt: objectExpiresAt,
    chunks: [
      {
        chunkIndex: 0,
        chunkHash: sha(`${fixture.sheetId}|chunk|0`),
        chunkObjectId: `${PREFIX}_chunk_0`,
        chunkObjectVersion: `${PREFIX}_chunk_version_0`,
        chunkObjectSha256: sha(`${fixture.sheetId}|chunk_object|0`),
        chunkObjectSize: '1024',
        chunkObjectExpiresAt: objectExpiresAt,
        recordCount: '5000',
      },
      {
        chunkIndex: 1,
        chunkHash: sha(`${fixture.sheetId}|chunk|1`),
        chunkObjectId: `${PREFIX}_chunk_1`,
        chunkObjectVersion: `${PREFIX}_chunk_version_1`,
        chunkObjectSha256: sha(`${fixture.sheetId}|chunk_object|1`),
        chunkObjectSize: '512',
        chunkObjectExpiresAt: objectExpiresAt,
        recordCount: '1',
      },
    ],
  })
}

function compileAsyncL8Plan(
  fixture: Fixture,
  scopeHash: string,
  scopeKind: RecoveryArchiveRestorePlan['scopeKind'] = 'selected_records',
  objectExpiresAt = '2099-12-31T00:00:00.000Z',
): RecoveryArchiveRestorePlan {
  return compileRecoveryArchiveRestorePlan({
    workspaceId: fixture.workspaceId,
    baseId: fixture.baseId,
    sheetId: fixture.sheetId,
    actorId: fixture.actorId,
    recoveryMode: 'revert',
    scopeKind,
    scopeHash,
    archiveGenerationId: fixture.generationId,
    archiveRootHash: fixture.rootHash,
    sourceVectorHash: fixture.sourceVectorHash,
    keyId: fixture.keyId,
    planObjectId: sha(`${fixture.sheetId}|l8|plan_object_id`),
    planObjectVersion: `${PREFIX}_l8_plan_version`,
    planObjectSha256: sha(`${fixture.sheetId}|l8|plan_object`),
    planObjectSize: '2048',
    planObjectExpiresAt: objectExpiresAt,
    chunks: [
      {
        chunkIndex: 0,
        chunkHash: sha(`${fixture.sheetId}|l8|chunk|0`),
        chunkObjectId: `${PREFIX}_l8_chunk_0`,
        chunkObjectVersion: `${PREFIX}_l8_chunk_version_0`,
        chunkObjectSha256: sha(`${fixture.sheetId}|l8|chunk_object|0`),
        chunkObjectSize: '1024',
        chunkObjectExpiresAt: objectExpiresAt,
        recordCount: '1',
      },
      {
        chunkIndex: 1,
        chunkHash: sha(`${fixture.sheetId}|l8|chunk|1`),
        chunkObjectId: `${PREFIX}_l8_chunk_1`,
        chunkObjectVersion: `${PREFIX}_l8_chunk_version_1`,
        chunkObjectSha256: sha(`${fixture.sheetId}|l8|chunk_object|1`),
        chunkObjectSize: '2048',
        chunkObjectExpiresAt: objectExpiresAt,
        recordCount: '5000',
      },
    ],
  })
}

function buildComposedAsyncPlanFixture(input: {
  readonly fixture: Fixture
  readonly fieldId: string
  readonly recordIds: readonly string[]
  readonly expiresAt: string
  readonly recoveryMode?: 'revert' | 'reset'
}): RecoveryArchiveAsyncPlanBundle {
  const [firstRecordId, ...futureRecordIds] = input.recordIds
  if (!firstRecordId || futureRecordIds.length !== 5000) {
    throw new Error('recovery_archive_composed_async_plan_fixture_invalid')
  }
  const recoveryMode = input.recoveryMode ?? 'revert'
  const targetStates = input.recordIds.map((recordId, index) => index === 0 && recoveryMode === 'reset'
    ? { recordId, exists: false as const, version: null }
    : { recordId, exists: true as const, version: 1 })
  const archiveTargetStates = recoveryMode === 'reset' ? targetStates.slice(1) : targetStates
  const initialLiveSetHash = hashExactAnchorLiveSet(
    input.recordIds.map((recordId) => ({ recordId, version: 2 })),
    [],
  )
  const afterFirstLiveSetHash = hashExactAnchorLiveSet(
    (recoveryMode === 'reset' ? futureRecordIds : input.recordIds).map((recordId) => ({
      recordId,
      version: recoveryMode === 'revert' && recordId === firstRecordId ? 3 : 2,
    })),
    [],
  )
  const finalLiveSetHash = hashExactAnchorLiveSet(
    (recoveryMode === 'reset' ? futureRecordIds : input.recordIds)
      .map((recordId) => ({ recordId, version: 3 })),
    [],
  )
  const schemaHash = hashExactAnchorSchema([{ id: input.fieldId, type: 'string', property: {} }])
  const authorizedScopeHash = hashRecoveryAuthorizationScope({
    sheetId: input.fixture.sheetId,
    actorId: input.fixture.actorId,
  })
  const chunkObjects = [
    asyncPlanObject<RecoveryArchiveAsyncChunkPayload>(
      input.fixture.generationId,
      'recovery-archive-restore-chunk-v1',
      input.expiresAt,
      {
        format: 'metasheet.recovery-archive.restore-chunk.v1',
        chunkIndex: 0,
        expectedAnchorScopeHash: hashAnchorRecoveryScope([targetStates[0]!]),
        expectedLiveSetHash: initialLiveSetHash,
        expectedFinalLiveSetHash: afterFirstLiveSetHash,
        schemaHash,
        operations: recoveryMode === 'reset'
          ? [{ kind: 'delete' as const, recordId: firstRecordId, expectedVersion: 2 }]
          : [{
              kind: 'revert' as const,
              recordId: firstRecordId,
              expectedVersion: 2,
              changedFieldIds: [input.fieldId],
            }],
      },
    ),
    asyncPlanObject<RecoveryArchiveAsyncChunkPayload>(
      input.fixture.generationId,
      'recovery-archive-restore-chunk-v1',
      input.expiresAt,
      {
        format: 'metasheet.recovery-archive.restore-chunk.v1',
        chunkIndex: 1,
        expectedAnchorScopeHash: hashAnchorRecoveryScope(targetStates.slice(1)),
        expectedLiveSetHash: afterFirstLiveSetHash,
        expectedFinalLiveSetHash: finalLiveSetHash,
        schemaHash,
        operations: futureRecordIds.map((recordId) => ({
          kind: 'revert' as const,
          recordId,
          expectedVersion: 2,
          changedFieldIds: [input.fieldId],
        })),
      },
    ),
  ] as const
  const chunks = chunkObjects.map((object, chunkIndex) => ({
    chunkIndex,
    chunkHash: object.descriptor.sha256,
    objectId: object.descriptor.objectId,
    version: object.descriptor.version,
    sha256: object.descriptor.sha256,
    size: object.descriptor.size,
    expiresAt: object.descriptor.expiresAt,
    recordCount: String(object.payload.operations.length),
  }))
  const payload: RecoveryArchiveAsyncPlanPayload = {
    format: 'metasheet.recovery-archive.restore-plan.v1',
    workspaceId: input.fixture.workspaceId,
    baseId: input.fixture.baseId,
    sheetId: input.fixture.sheetId,
    actorId: input.fixture.actorId,
    recoveryMode,
    scopeKind: 'whole_sheet',
    scopeHash: hashAnchorRecoveryScope(archiveTargetStates),
    archiveGenerationId: input.fixture.generationId,
    archiveRootHash: input.fixture.rootHash,
    sourceVectorHash: input.fixture.sourceVectorHash,
    keyId: input.fixture.keyId,
    anchorOperationId: input.fixture.anchorOperationId,
    anchorSeq: input.fixture.anchorSeq,
    checkpointId: input.fixture.checkpointId,
    schemaHash,
    authorizedScopeHash,
    initialLiveSetHash,
    finalLiveSetHash,
    selectedRecordIds: [],
    selectedFieldIds: [],
    chunks,
  }
  const planObject = asyncPlanObject(
    input.fixture.generationId,
    'recovery-archive-restore-plan-v1',
    input.expiresAt,
    payload,
  )
  const plan = compileRecoveryArchiveRestorePlan({
    workspaceId: payload.workspaceId,
    baseId: payload.baseId,
    sheetId: payload.sheetId,
    actorId: payload.actorId,
    recoveryMode: payload.recoveryMode,
    scopeKind: payload.scopeKind,
    scopeHash: payload.scopeHash,
    archiveGenerationId: payload.archiveGenerationId,
    archiveRootHash: payload.archiveRootHash,
    sourceVectorHash: payload.sourceVectorHash,
    keyId: payload.keyId,
    planObjectId: planObject.descriptor.objectId,
    planObjectVersion: planObject.descriptor.version,
    planObjectSha256: planObject.descriptor.sha256,
    planObjectSize: planObject.descriptor.size,
    planObjectExpiresAt: planObject.descriptor.expiresAt,
    chunks: chunks.map((chunk) => ({
      chunkIndex: chunk.chunkIndex,
      chunkHash: chunk.chunkHash,
      chunkObjectId: chunk.objectId,
      chunkObjectVersion: chunk.version,
      chunkObjectSha256: chunk.sha256,
      chunkObjectSize: chunk.size,
      chunkObjectExpiresAt: chunk.expiresAt,
      recordCount: chunk.recordCount,
    })),
  })
  return Object.freeze({
    plan,
    planObject,
    chunkObjects: Object.freeze(chunkObjects),
  })
}

function asyncPlanObject<T>(
  generationId: string,
  version: string,
  expiresAt: string,
  payload: T,
): RecoveryArchiveAsyncPlanObject<T> {
  const bytes = new TextEncoder().encode(canonicalizeRecoveryArchiveJson(payload))
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return Object.freeze({
    payload: Object.freeze(payload),
    bytes,
    descriptor: Object.freeze({
      generationId,
      objectId: sha256,
      version,
      sha256,
      size: String(bytes.byteLength),
      expiresAt,
      pinned: false,
    }),
  })
}

function mintToken(
  fixture: Fixture,
  plan: RecoveryArchiveRestorePlan,
  expiresIn: '5s' | '10m' = '10m',
): string {
  const claims: ExactArchiveRecoveryIdentityClaims = {
    sheetId: fixture.sheetId,
    anchorOperationId: fixture.anchorOperationId,
    anchorSeq: fixture.anchorSeq,
    checkpointId: fixture.checkpointId,
    scopeHash: plan.scopeHash,
    liveSetHash: sha(`${fixture.sheetId}|live`),
    schemaHash: sha(`${fixture.sheetId}|schema`),
    actorId: fixture.actorId,
    mode: plan.recoveryMode,
    authorizedScopeHash: sha(`${fixture.sheetId}|authorized`),
    archiveGenerationId: fixture.generationId,
    archiveRootHash: fixture.rootHash,
    archiveSourceVectorHash: fixture.sourceVectorHash,
    archiveKeyId: fixture.keyId,
    archivePlanHash: plan.planHash,
    archivePlanObject: {
      objectId: plan.planObjectId,
      version: plan.planObjectVersion,
      sha256: plan.planObjectSha256,
      size: plan.planObjectSize,
      expiresAt: plan.planObjectExpiresAt,
    },
    scopeKind: plan.scopeKind,
  }
  return mintExactArchiveRecoveryIdentity(claims, expiresIn)
}

function restoreRequestIdentity(fixture: Fixture) {
  return {
    workspaceId: fixture.workspaceId,
    baseId: fixture.baseId,
    sheetId: fixture.sheetId,
    actorId: fixture.actorId,
  }
}

async function preparePlan(
  fixture: Fixture,
  plan: RecoveryArchiveRestorePlan,
  token: string,
): Promise<void> {
  await prepareRecoveryArchiveRestorePlan(transaction, {
    token,
    plan,
    identity: restoreRequestIdentity(fixture),
  })
}

async function seedSyncApplyWorld(label: string) {
  const fixture = await seedVerifiedArchive(label)
  const fieldId = `${fixture.sheetId}_field`
  const recordId = `${fixture.sheetId}_record`
  const archivedData = { [fieldId]: 'archived' }
  const liveData = { [fieldId]: 'live' }
  await q(
    `INSERT INTO public.meta_fields (id, sheet_id, name, type, property, "order")
     VALUES ($1, $2, 'Value', 'string', '{}'::jsonb, 1)`,
    [fieldId, fixture.sheetId],
  )
  await q(
    `INSERT INTO public.meta_records (id, sheet_id, data, version, created_by, modified_by)
     VALUES ($1, $2, $3::jsonb, 2, $4, $4)`,
    [recordId, fixture.sheetId, JSON.stringify(liveData), fixture.actorId],
  )

  const scopeHash = hashAnchorRecoveryScope([
    { recordId, exists: true, version: 1 },
  ])
  const plan = compileRecoveryArchiveSyncPlan({
    workspaceId: fixture.workspaceId,
    baseId: fixture.baseId,
    sheetId: fixture.sheetId,
    actorId: fixture.actorId,
    recoveryMode: 'revert',
    scopeKind: 'whole_sheet',
    scopeHash,
    archiveGenerationId: fixture.generationId,
    archiveRootHash: fixture.rootHash,
    sourceVectorHash: fixture.sourceVectorHash,
    keyId: fixture.keyId,
    selectedRecordIds: [],
    selectedFieldIds: [],
  })
  const token = mintExactArchiveRecoveryIdentity({
    sheetId: fixture.sheetId,
    anchorOperationId: fixture.anchorOperationId,
    anchorSeq: fixture.anchorSeq,
    checkpointId: fixture.checkpointId,
    scopeHash,
    liveSetHash: hashExactAnchorLiveSet([{ recordId, version: 2 }], []),
    schemaHash: hashExactAnchorSchema([{ id: fieldId, type: 'string', property: {} }]),
    actorId: fixture.actorId,
    mode: 'revert',
    authorizedScopeHash: hashRecoveryAuthorizationScope({
      sheetId: fixture.sheetId,
      actorId: fixture.actorId,
    }),
    archiveGenerationId: fixture.generationId,
    archiveRootHash: fixture.rootHash,
    archiveSourceVectorHash: fixture.sourceVectorHash,
    archiveKeyId: fixture.keyId,
    archivePlanHash: plan.planHash,
    scopeKind: 'whole_sheet',
  }, '10m')
  const targetRecords = new Map([
    [recordId, { recordId, exists: true, data: archivedData, version: 1 }],
  ])

  return { fixture, fieldId, recordId, archivedData, liveData, plan, token, targetRecords }
}

function syncApplyInput(
  fixture: Fixture,
  token: string,
  onMutationApplied?: ExactAnchorApplyInput['onMutationApplied'],
): ExactAnchorApplyInput {
  return {
    token,
    sheetId: fixture.sheetId,
    actorId: fixture.actorId,
    preliminaryFullRead: async () => true,
    stabilizeAuthorization: async () => 'ready',
    finalLockedFullRead: async () => true,
    evaluatePlanAuthorization: async () => true,
    onMutationApplied,
  }
}

function mintScopedSyncToken(
  fixture: Fixture,
  input: {
    scopeKind: 'whole_sheet' | 'selected_records' | 'selected_fields'
    targetRecords: ReadonlyMap<string, {
      recordId: string
      exists: boolean
      data: Record<string, unknown> | null
      version: number | null
    }>
    liveRecords: readonly { recordId: string; version: number }[]
    schema: readonly { id: string; type: string; property: unknown }[]
    selectedRecordIds: readonly string[]
    selectedFieldIds: readonly string[]
    attachmentMetadata?: readonly RecoveryArchiveAttachmentMetadataBinding[]
  },
) {
  const anchorIds = input.scopeKind === 'whole_sheet'
    ? [...input.targetRecords.keys()]
    : [...input.selectedRecordIds]
  const scopeHash = hashAnchorRecoveryScope(anchorIds.map((recordId) => {
    const state = input.targetRecords.get(recordId)
    if (!state) throw new Error('sync_scope_fixture_target_missing')
    return { recordId, exists: state.exists, version: state.version }
  }))
  const plan = compileRecoveryArchiveSyncPlan({
    workspaceId: fixture.workspaceId,
    baseId: fixture.baseId,
    sheetId: fixture.sheetId,
    actorId: fixture.actorId,
    recoveryMode: 'revert',
    scopeKind: input.scopeKind,
    scopeHash,
    archiveGenerationId: fixture.generationId,
    archiveRootHash: fixture.rootHash,
    sourceVectorHash: fixture.sourceVectorHash,
    keyId: fixture.keyId,
    selectedRecordIds: input.selectedRecordIds,
    selectedFieldIds: input.selectedFieldIds,
    ...(input.attachmentMetadata ? { attachmentMetadata: input.attachmentMetadata } : {}),
  })
  const token = mintExactArchiveRecoveryIdentity({
    sheetId: fixture.sheetId,
    anchorOperationId: fixture.anchorOperationId,
    anchorSeq: fixture.anchorSeq,
    checkpointId: fixture.checkpointId,
    scopeHash,
    liveSetHash: hashExactAnchorLiveSet([...input.liveRecords], []),
    schemaHash: hashExactAnchorSchema([...input.schema]),
    actorId: fixture.actorId,
    mode: 'revert',
    authorizedScopeHash: hashRecoveryAuthorizationScope({
      sheetId: fixture.sheetId,
      actorId: fixture.actorId,
    }),
    archiveGenerationId: fixture.generationId,
    archiveRootHash: fixture.rootHash,
    archiveSourceVectorHash: fixture.sourceVectorHash,
    archiveKeyId: fixture.keyId,
    archivePlanHash: plan.planHash,
    scopeKind: input.scopeKind,
  }, '10m')
  return { plan, token }
}

async function applyChunk(
  query: RecoveryArchiveRestoreJobQuery,
  input: { sheetId: string; actorId: string; operationId: string; chunkIndex: number },
): Promise<string> {
  const inserted = await query(
    `INSERT INTO public.meta_record_revisions (
       sheet_id, record_id, version, action, source, actor_id,
       changed_field_ids, patch, snapshot, operation_id
     ) VALUES (
       $1, $2, 1, 'create', 'restore', $3,
       ARRAY[]::text[], '{}'::jsonb, '{}'::jsonb, $4::uuid
     )
     RETURNING seq::text AS seq`,
    [input.sheetId, `${PREFIX}_restored_${input.chunkIndex}_${randomUUID()}`, input.actorId, input.operationId],
  )
  const seq = (inserted.rows[0] as { seq?: unknown } | undefined)?.seq
  if (typeof seq !== 'string') throw new Error('recovery_archive_restore_job_fixture_seq_missing')
  return seq
}

async function runOneChunk(
  claim: Parameters<typeof runRecoveryArchiveRestoreChunk>[1],
  applied: number[],
) {
  if (!recoveryArchiveRestoreJobTestHooks) throw new Error('recovery_archive_restore_test_hooks_missing')
  return recoveryArchiveRestoreJobTestHooks.runChunk(transaction, claim, {
    read: q,
    materialize: async (expected) => {
      expect(transactionDepth).toBe(0)
      return { ...expected, payload: Object.freeze({ admitted: true }) }
    },
    recheckAuthority: async () => true,
    apply: async (query, context) => {
      expect(transactionDepth).toBe(1)
      applied.push(context.chunkIndex)
      return {
        endpointSeq: await applyChunk(query, context),
        eventCount: 1,
        committedCount: context.chunkIndex === 0 ? '5000' : '1',
      }
    },
  })
}

async function waitUntil(timestamp: string, timeoutMs = 15_000): Promise<void> {
  // Ten-second fixture deadlines need a separate allowance for polling and scheduling.
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await q(`SELECT clock_timestamp() >= $1::timestamptz AS reached`, [timestamp])
    if ((result.rows[0] as { reached?: unknown } | undefined)?.reached === true) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('recovery_archive_restore_job_clock_wait_timeout')
}

async function databaseFuture(milliseconds: number): Promise<string> {
  const result = await q(
    `SELECT (clock_timestamp() + ($1::bigint * interval '1 millisecond'))::text AS at`,
    [milliseconds],
  )
  const value = (result.rows[0] as { at?: unknown } | undefined)?.at
  if (typeof value !== 'string') throw new Error('recovery_archive_restore_job_db_clock_missing')
  return value
}

async function waitForTokenBurnRetention(token: string): Promise<void> {
  const result = await q(
    `SELECT retain_until::text AS retain_until
       FROM public.meta_recovery_token_burns WHERE token_sha256=$1`,
    [sha(token)],
  )
  expect(result.rows).toHaveLength(1)
  await waitUntil(String((result.rows[0] as { retain_until: string }).retain_until))
}

function transactionWithApplicationName(
  applicationName: string,
): RecoveryArchiveRestoreJobTransaction {
  return async (work) => {
    const client = await pool.connect()
    try {
      await client.query(`SELECT set_config('application_name', $1, false)`, [applicationName])
      await client.query('BEGIN')
      const result = await work(async (text, values) => {
        const queryResult = await client.query(text, values)
        return queryResult as QueryResult
      })
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  }
}

async function waitForBlockedApplication(applicationName: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const result = await q(
      `SELECT EXISTS (
         SELECT 1
           FROM pg_catalog.pg_stat_activity activity
          WHERE activity.application_name = $1
            AND activity.wait_event_type = 'Lock'
            AND pg_catalog.cardinality(pg_catalog.pg_blocking_pids(activity.pid)) > 0
       ) AS blocked`,
      [applicationName],
    )
    if ((result.rows[0] as { blocked?: unknown } | undefined)?.blocked === true) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('recovery_archive_restore_job_lock_wait_not_observed')
}

async function cleanupFixtures(): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SET LOCAL session_replication_role = replica')
    await client.query('DELETE FROM public.meta_recovery_archive_nonce_reservations WHERE generation_id=ANY($1::uuid[])', [[...localFixtureNonceGenerations]])
    const sheets = await client.query<{ id: string }>(
      `SELECT id FROM public.meta_sheets WHERE id LIKE $1`,
      [`${PREFIX}%`],
    )
    const sheetIds = sheets.rows.map((row) => row.id)
    if (sheetIds.length > 0) {
      await client.query(`DELETE FROM public.meta_recovery_archive_attachment_stages WHERE sheet_id=ANY($1::text[])`, [sheetIds])
      await client.query(`DELETE FROM public.multitable_attachments WHERE sheet_id=ANY($1::text[])`, [sheetIds])
      await client.query(`DELETE FROM public.meta_recovery_token_burns WHERE sheet_id=ANY($1::text[])`, [sheetIds])
      await client.query(`DELETE FROM public.meta_recovery_archive_sync_receipts WHERE sheet_id=ANY($1::text[])`, [sheetIds])
      await client.query(`DELETE FROM public.meta_recovery_archive_restore_plans WHERE sheet_id=ANY($1::text[])`, [sheetIds])
      await client.query(
        `DELETE FROM public.meta_recovery_archive_job_chunks
          WHERE job_id IN (SELECT id FROM public.meta_recovery_archive_jobs WHERE sheet_id=ANY($1::text[]))`,
        [sheetIds],
      )
      await client.query(
        `DELETE FROM public.meta_recovery_archive_derived_effects
          WHERE job_id IN (SELECT id FROM public.meta_recovery_archive_jobs WHERE sheet_id=ANY($1::text[]))`,
        [sheetIds],
      )
      await client.query(`DELETE FROM public.meta_recovery_archive_jobs WHERE sheet_id=ANY($1::text[])`, [sheetIds])
      await client.query(`DELETE FROM public.meta_record_history_operation_members WHERE sheet_id=ANY($1::text[])`, [sheetIds])
      await client.query(`DELETE FROM public.meta_record_history_snapshot_members WHERE sheet_id=ANY($1::text[])`, [sheetIds])
      await client.query(
        `DELETE FROM public.meta_recovery_archive_objects
          WHERE generation_id IN (SELECT generation_id FROM public.meta_recovery_archives WHERE sheet_id=ANY($1::text[]))`,
        [sheetIds],
      )
      await client.query(
        `DELETE FROM public.meta_recovery_archive_snapshot_reservations
          WHERE generation_id IN (SELECT generation_id FROM public.meta_recovery_archives WHERE sheet_id=ANY($1::text[]))`,
        [sheetIds],
      )
      await client.query(`DELETE FROM public.meta_recovery_archive_section_bootstrap_markers WHERE sheet_id=ANY($1::text[])`, [sheetIds])
      await client.query(`DELETE FROM public.meta_recovery_archive_legal_holds WHERE sheet_id=ANY($1::text[])`, [sheetIds])
      await client.query(`DELETE FROM public.meta_recovery_archive_staging_objects WHERE generation_id IN (SELECT generation_id FROM public.meta_recovery_archives WHERE sheet_id=ANY($1::text[]))`, [sheetIds])
      await client.query(`DELETE FROM public.meta_recovery_archive_attachment_refs WHERE generation_id IN (SELECT generation_id FROM public.meta_recovery_archives WHERE sheet_id=ANY($1::text[]))`, [sheetIds])
      await client.query(`DELETE FROM public.meta_recovery_archive_coverage_items WHERE generation_id IN (SELECT generation_id FROM public.meta_recovery_archives WHERE sheet_id=ANY($1::text[]))`, [sheetIds])
      await client.query(`DELETE FROM public.meta_recovery_archives WHERE sheet_id=ANY($1::text[])`, [sheetIds])
      await client.query(`DELETE FROM public.meta_sheet_section_revisions WHERE sheet_id=ANY($1::text[])`, [sheetIds])
      await client.query(`DELETE FROM public.meta_record_revisions WHERE sheet_id=ANY($1::text[])`, [sheetIds])
      await client.query(`DELETE FROM public.meta_record_history_operations WHERE sheet_id=ANY($1::text[])`, [sheetIds])
      await client.query(`DELETE FROM public.meta_history_trust_checkpoints WHERE sheet_id=ANY($1::text[])`, [sheetIds])
      await client.query(
        `DELETE FROM public.meta_links
          WHERE record_id IN (SELECT id FROM public.meta_records WHERE sheet_id=ANY($1::text[]))
             OR field_id IN (SELECT id FROM public.meta_fields WHERE sheet_id=ANY($1::text[]))`,
        [sheetIds],
      )
      await client.query(`DELETE FROM public.meta_records_trash WHERE sheet_id=ANY($1::text[])`, [sheetIds])
      await client.query(`DELETE FROM public.meta_records WHERE sheet_id=ANY($1::text[])`, [sheetIds])
      await client.query(`DELETE FROM public.meta_fields WHERE sheet_id=ANY($1::text[])`, [sheetIds])
      await client.query(`DELETE FROM public.meta_sheets WHERE id=ANY($1::text[])`, [sheetIds])
    }
    await client.query(`DELETE FROM public.meta_recovery_archive_keys WHERE key_id LIKE $1`, [`${PREFIX}%`])
    await client.query('DELETE FROM public.meta_recovery_archive_keys WHERE key_id=ANY($1::text[])', [[...localFixtureKeyIds]])
    await client.query(`DELETE FROM public.meta_bases WHERE id LIKE $1`, [`${PREFIX}%`])
    await client.query(`DELETE FROM public.users WHERE id LIKE $1`, [`${PREFIX}%`])
    await client.query('COMMIT')
    expect((await client.query(`SELECT
      (SELECT count(*)::int FROM meta_recovery_archive_nonce_reservations WHERE generation_id=ANY($1::uuid[])) AS nonces,
      (SELECT count(*)::int FROM meta_recovery_archive_keys WHERE key_id=ANY($2::text[])) AS keys`,
    [[...localFixtureNonceGenerations], [...localFixtureKeyIds]])).rows).toEqual([{ nonces: 0, keys: 0 }])
    localFixtureNonceGenerations.clear()
    localFixtureKeyIds.clear()
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

describeIfRealDbStep('Phase D5 durable archive restore jobs (real DB)', () => {
  beforeAll(async () => {
    previousJwtSecret = process.env.JWT_SECRET
    previousArchiveFlag = process.env.MULTITABLE_RECOVERY_ARCHIVE_ENABLED
    previousWriterFenceFlag = process.env.MULTITABLE_ENABLE_WRITER_FENCE
    previousStrictFlag = process.env.MULTITABLE_HISTORY_CONTIGUITY_STRICT
    process.env.JWT_SECRET = `${PREFIX}_jwt_secret_with_sufficient_length_1234567890`
    process.env.MULTITABLE_RECOVERY_ARCHIVE_ENABLED = 'true'
    process.env.MULTITABLE_ENABLE_WRITER_FENCE = 'true'
    process.env.MULTITABLE_HISTORY_CONTIGUITY_STRICT = 'true'
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 6 })
    migrationDb = new Kysely({
      dialect: new PostgresDialect({
        pool: new Pool({ connectionString: process.env.DATABASE_URL, max: 1 }),
      }),
    })
    const presence = await q(
      `SELECT pg_catalog.to_regclass('public.meta_recovery_archive_jobs') IS NOT NULL AS present`,
    )
    if ((presence.rows[0] as { present?: unknown } | undefined)?.present !== true) {
      throw new Error('recovery_archive_restore_job_schema_missing')
    }
  })

  afterEach(async () => {
    await cleanupFixtures()
  })

  afterAll(async () => {
    await cleanupFixtures()
    await migrationDb.destroy()
    await pool.end()
    if (previousJwtSecret === undefined) delete process.env.JWT_SECRET
    else process.env.JWT_SECRET = previousJwtSecret
    if (previousArchiveFlag === undefined) delete process.env.MULTITABLE_RECOVERY_ARCHIVE_ENABLED
    else process.env.MULTITABLE_RECOVERY_ARCHIVE_ENABLED = previousArchiveFlag
    if (previousWriterFenceFlag === undefined) delete process.env.MULTITABLE_ENABLE_WRITER_FENCE
    else process.env.MULTITABLE_ENABLE_WRITER_FENCE = previousWriterFenceFlag
    if (previousStrictFlag === undefined) delete process.env.MULTITABLE_HISTORY_CONTIGUITY_STRICT
    else process.env.MULTITABLE_HISTORY_CONTIGUITY_STRICT = previousStrictFlag
  })

  test.each(['success', 'rollback', 'denied', 'drift', 'missing-receipt', 'wrong-adoption', 'wrong-displaced'] as const)('attachment sync transaction: %s', async (scenario) => {
    const world = await seedSyncApplyWorld(`attachment_${scenario}`)
    const { fixture, recordId } = world
    fixture.actorId = randomUUID()
    const fieldId = `${fixture.sheetId}_files`
    const attachmentId = `att_${randomUUID()}`
    await q(`INSERT INTO meta_fields(id,sheet_id,name,type,property,"order") VALUES ($1,$2,'Files','attachment','{}',2)`, [fieldId, fixture.sheetId])
    await q(`INSERT INTO multitable_attachments(id,sheet_id,record_id,field_id,storage_file_id,filename,mime_type,size,storage_path,deleted_at,blob_purged_at)
      VALUES ($1,$2,$3,$4,$5,'retained.bin','application/octet-stream',4,'old/object',now(),now())`,
    [attachmentId, fixture.sheetId, recordId, fieldId, randomUUID()])
    const metadataRow = (await q('SELECT to_jsonb(a) AS metadata FROM multitable_attachments a WHERE id=$1', [attachmentId])).rows[0] as { metadata: unknown }
    const metadata = [{ attachmentId, recordId, fieldId, metadataHash: hashArchiveAttachmentMetadata(metadataRow.metadata) }]
    const targetRecords = new Map([[recordId, { recordId, exists: true, version: 1,
      data: { ...world.archivedData, [fieldId]: [attachmentId] } }]])
    const { token } = mintScopedSyncToken(fixture, { scopeKind: 'whole_sheet', targetRecords,
      liveRecords: [{ recordId, version: 2 }], selectedRecordIds: [], selectedFieldIds: [],
      schema: [{ id: world.fieldId, type: 'string', property: {} }, { id: fieldId, type: 'attachment', property: {} }],
      attachmentMetadata: metadata })
    const identity = { generationId: fixture.generationId, workspaceId: fixture.workspaceId, baseId: fixture.baseId,
      sheetId: fixture.sheetId, recordId, fieldId, attachmentId,
      sourceVersion: `sha256:${'a'.repeat(64)}`, plaintextSha256: 'a'.repeat(64), sizeBytes: '4' }
    const verifiedToken = verifyExactArchiveRecoveryIdentity(token, { sheetId: fixture.sheetId, actorId: fixture.actorId })
    expect(verifiedToken.valid).toBe(true)
    expect(verifiedToken.expiresAt).toBeDefined()
    const ledger = createArchiveAttachmentStageLedger({ actorId: fixture.actorId, tokenHash: sha(token),
      tokenExpiresAt: verifiedToken.expiresAt!,
      transaction, authorize: async () => true })
    const reserved = await ledger.reserve(identity)
    await ledger.verified(reserved.objectId, identity)
    if (scenario === 'drift') await q('UPDATE multitable_attachments SET filename=$2 WHERE id=$1', [attachmentId, 'changed.bin'])
    const beforeMetadata = (await q('SELECT to_jsonb(a) AS metadata FROM multitable_attachments a WHERE id=$1', [attachmentId])).rows
    const rollback = new Error('synthetic_attachment_later_write_failure')
    const applyInput = syncApplyInput(fixture, token, scenario === 'rollback' ? async () => { throw rollback } : undefined)
    applyInput.evaluatePlanAuthorization = async (_query, context) => {
      expect(context.revertWrites[0]?.changedFieldIds).toContain(fieldId)
      return scenario !== 'denied'
    }
    const applyTransaction: typeof transaction = work => transaction(query => work((text, params) => {
      if (scenario === 'missing-receipt' && text.includes('INSERT INTO public.meta_recovery_archive_sync_receipts')) {
        return Promise.resolve({ rows: [] })
      }
      if ((scenario === 'wrong-adoption' || scenario === 'wrong-displaced') && text.includes("SET state='applied',applied_operation_id=")) {
        const changed = [...(params ?? [])]
        if (scenario === 'wrong-adoption') changed[3] = randomUUID()
        else changed[5] = 'unrelated/object'
        return query(text, changed)
      }
      return query(text, params)
    }))
    const run = () => applyMaterializedExactArchiveRecoverySyncInternal(applyTransaction, applyInput, {
      workspaceId: fixture.workspaceId, baseId: fixture.baseId, targetRecords, targetLinks: [],
      selectedRecordIds: [], selectedFieldIds: [], auditedReplayHorizonMs: 0,
      attachments: { metadata, staged: [{ ...identity, objectId: reserved.objectId }],
        index: [{ entity_key: `attachment/${attachmentId}`, payload: { attachment_id: attachmentId,
          record_id: recordId, field_id: fieldId, deleted: false } }] },
    })
    if (scenario === 'rollback') await expect(run()).rejects.toThrow(rollback)
    else if (scenario === 'missing-receipt') await expect(run()).rejects.toThrow('recovery_token_burn_sync_receipt_invalid')
    else if (scenario === 'wrong-adoption') await expect(run()).rejects.toThrow('archive_attachment_restore_apply_receipt_missing')
    else if (scenario === 'wrong-displaced') expect(await run()).toEqual({ ok: false, reason: 'preview-drift' })
    else if (scenario === 'denied') expect(await run()).toEqual({ ok: false, reason: 'forbidden' })
    else if (scenario === 'drift') expect(await run()).toEqual({ ok: false, reason: 'preview-drift' })
    else {
      expect(await run()).toMatchObject({ ok: true, applied: { reverts: 1 } })
      expect((await q('SELECT data,version FROM meta_records WHERE id=$1', [recordId])).rows)
        .toEqual([{ data: targetRecords.get(recordId)!.data, version: 3 }])
      expect((await q('SELECT storage_file_id,deleted_at,blob_purged_at FROM multitable_attachments WHERE id=$1', [attachmentId])).rows)
        .toEqual([{ storage_file_id: reserved.objectId, deleted_at: null, blob_purged_at: null }])
      expect((await q("SELECT changed_field_ids,patch,source FROM meta_record_revisions WHERE record_id=$1 AND source='restore'", [recordId])).rows)
        .toEqual([{ changed_field_ids: [world.fieldId, fieldId], patch: targetRecords.get(recordId)!.data, source: 'restore' }])
      expect((await q('SELECT count(*)::int AS n FROM meta_recovery_archive_sync_receipts WHERE sheet_id=$1', [fixture.sheetId])).rows).toEqual([{ n: 1 }])
      expect((await q(`SELECT s.state,s.displaced_storage_file_id,s.displaced_storage_path,
        s.applied_operation_id=r.operation_id AS receipt_bound,s.applied_at IS NOT NULL AS adopted
        FROM meta_recovery_archive_attachment_stages s JOIN meta_recovery_archive_sync_receipts r
          ON r.token_sha256=s.token_hash WHERE s.attachment_id=$1`, [attachmentId])).rows)
        .toEqual([{ state: 'applied', displaced_storage_file_id: (metadataRow.metadata as { storage_file_id: string }).storage_file_id,
          displaced_storage_path: 'old/object', receipt_bound: true, adopted: true }])
      await expect(q(`UPDATE meta_recovery_archive_attachment_stages SET displaced_storage_path='changed'
        WHERE attachment_id=$1`, [attachmentId])).rejects.toThrow('archive_attachment_restore_stage_transition')
      expect(await run()).toEqual({ ok: false, reason: 'token-replayed' })
      return
    }
    expect((await q('SELECT data,version FROM meta_records WHERE id=$1', [recordId])).rows).toEqual([{ data: world.liveData, version: 2 }])
    expect((await q('SELECT to_jsonb(a) AS metadata FROM multitable_attachments a WHERE id=$1', [attachmentId])).rows).toEqual(beforeMetadata)
    expect((await q("SELECT count(*)::int AS n FROM meta_record_revisions WHERE record_id=$1 AND source='restore'", [recordId])).rows).toEqual([{ n: 0 }])
    expect((await q('SELECT count(*)::int AS n FROM meta_recovery_token_burns WHERE token_sha256=$1', [sha(token)])).rows).toEqual([{ n: 0 }])
    expect((await q(`SELECT state,applied_operation_id,applied_at,displaced_storage_file_id,displaced_storage_path
      FROM meta_recovery_archive_attachment_stages WHERE attachment_id=$1`, [attachmentId])).rows)
      .toEqual([{ state: 'verified', applied_operation_id: null, applied_at: null,
        displaced_storage_file_id: null, displaced_storage_path: null }])
  })

  test('applies a <=5000 archive sync through L8 and atomically binds burn, seal, and receipt', async () => {
    const world = await seedSyncApplyWorld('sync_l8')
    const result = await applyMaterializedExactArchiveRecoverySyncInternal(
      transaction,
      syncApplyInput(world.fixture, world.token),
      {
        workspaceId: world.fixture.workspaceId,
        baseId: world.fixture.baseId,
        targetRecords: world.targetRecords,
        targetLinks: [],
        selectedRecordIds: [],
        selectedFieldIds: [],
        auditedReplayHorizonMs: 0,
      },
    )
    expect(result).toMatchObject({
      ok: true,
      mode: 'revert',
      applied: { reverts: 1, resurrects: 0, deletes: 0 },
    })

    const evidence = await q(
      `SELECT
         record_row.data,
         record_row.version,
         revision.source,
         revision.changed_field_ids,
         operation.operation_kind,
         operation.event_contract_version,
         operation.event_count,
         burn.burn_kind,
         burn.archive_generation_id::text,
         burn.sync_operation_id::text,
         receipt.archive_generation_id::text AS receipt_generation_id,
         receipt.operation_id::text AS receipt_operation_id,
         receipt.archive_root_hash,
         receipt.source_vector_hash,
         receipt.plan_hash,
         receipt.applied_count::int
       FROM public.meta_records record_row
       JOIN public.meta_record_revisions revision
         ON revision.sheet_id=record_row.sheet_id
        AND revision.record_id=record_row.id
        AND revision.source='restore'
       JOIN public.meta_record_history_operations operation
         ON operation.sheet_id=revision.sheet_id
        AND operation.operation_id=revision.operation_id
       JOIN public.meta_recovery_token_burns burn
         ON burn.sheet_id=operation.sheet_id
        AND burn.sync_operation_id=operation.operation_id
       JOIN public.meta_recovery_archive_sync_receipts receipt
         ON receipt.sheet_id=operation.sheet_id
        AND receipt.operation_id=operation.operation_id
      WHERE record_row.id=$1`,
      [world.recordId],
    )
    expect(evidence.rows).toEqual([expect.objectContaining({
      data: world.archivedData,
      version: 3,
      source: 'restore',
      changed_field_ids: [world.fieldId],
      operation_kind: 'ordinary',
      event_contract_version: 2,
      event_count: 1,
      burn_kind: 'sync',
      archive_generation_id: world.fixture.generationId,
      sync_operation_id: expect.any(String),
      receipt_generation_id: world.fixture.generationId,
      receipt_operation_id: expect.any(String),
      archive_root_hash: world.fixture.rootHash,
      source_vector_hash: world.fixture.sourceVectorHash,
      plan_hash: world.plan.planHash,
      applied_count: 1,
    })])
    expect((evidence.rows[0] as { sync_operation_id: string }).sync_operation_id)
      .toBe((evidence.rows[0] as { receipt_operation_id: string }).receipt_operation_id)

    expect(await applyMaterializedExactArchiveRecoverySyncInternal(
      transaction,
      syncApplyInput(world.fixture, world.token),
      {
        workspaceId: world.fixture.workspaceId,
        baseId: world.fixture.baseId,
        targetRecords: world.targetRecords,
        targetLinks: [],
        selectedRecordIds: [],
        selectedFieldIds: [],
        auditedReplayHorizonMs: 0,
      },
    )).toEqual({ ok: false, reason: 'token-replayed' })
  })

  test('locks archive links from the authoritative links section, not stale record JSON', async () => {
    const fixture = await seedVerifiedArchive('sync_authoritative_links')
    const targetSheetId = `${fixture.sheetId}_target_sheet`
    const linkFieldId = `${fixture.sheetId}_link_field`
    const sourceRecordId = `${fixture.sheetId}_source_record`
    const validTargetId = `${fixture.sheetId}_valid_target`
    const staleTargetId = `${fixture.sheetId}_stale_target`
    const linkProperty = { foreignSheetId: targetSheetId }
    await q(
      `INSERT INTO public.meta_sheets (id, base_id, name) VALUES ($1, $2, 'Target')`,
      [targetSheetId, fixture.baseId],
    )
    await q(
      `INSERT INTO public.meta_fields (id, sheet_id, name, type, property, "order")
       VALUES ($1, $2, 'Relation', 'link', $3::jsonb, 1)`,
      [linkFieldId, fixture.sheetId, JSON.stringify(linkProperty)],
    )
    await q(
      `INSERT INTO public.meta_records (id, sheet_id, data, version, created_by, modified_by)
       VALUES
         ($1, $3, $5::jsonb, 2, $6, $6),
         ($2, $4, '{}'::jsonb, 1, $6, $6),
         ($7, $4, '{}'::jsonb, 1, $6, $6)`,
      [
        sourceRecordId,
        validTargetId,
        fixture.sheetId,
        targetSheetId,
        JSON.stringify({ [linkFieldId]: [] }),
        fixture.actorId,
        staleTargetId,
      ],
    )
    const targetRecords = new Map([
      [sourceRecordId, {
        recordId: sourceRecordId,
        exists: true,
        data: { [linkFieldId]: [staleTargetId] },
        version: 1,
      }],
    ])
    const identity = mintScopedSyncToken(fixture, {
      scopeKind: 'whole_sheet',
      targetRecords,
      liveRecords: [{ recordId: sourceRecordId, version: 2 }],
      schema: [{ id: linkFieldId, type: 'link', property: linkProperty }],
      selectedRecordIds: [],
      selectedFieldIds: [],
    })
    const blocker = await pool.connect()
    try {
      await blocker.query('BEGIN')
      await blocker.query(
        `SELECT id FROM public.meta_records WHERE id=$1 FOR UPDATE`,
        [staleTargetId],
      )

      expect(await applyMaterializedExactArchiveRecoverySyncInternal(
        transaction,
        syncApplyInput(fixture, identity.token),
        {
          workspaceId: fixture.workspaceId,
          baseId: fixture.baseId,
          targetRecords,
          targetLinks: [{
            fieldId: linkFieldId,
            recordId: sourceRecordId,
            foreignRecordId: validTargetId,
          }],
          selectedRecordIds: [],
          selectedFieldIds: [],
          auditedReplayHorizonMs: 0,
        },
      )).toMatchObject({ ok: true, applied: { reverts: 1 } })
    } finally {
      await blocker.query('ROLLBACK').catch(() => {})
      blocker.release()
    }

    const restored = await q(
      `SELECT data FROM public.meta_records WHERE id=$1`,
      [sourceRecordId],
    )
    expect(restored.rows).toEqual([{ data: { [linkFieldId]: [validTargetId] } }])
    const links = await q(
      `SELECT field_id, record_id, foreign_record_id
         FROM public.meta_links
        WHERE record_id=$1
        ORDER BY field_id, foreign_record_id`,
      [sourceRecordId],
    )
    expect(links.rows).toEqual([{
      field_id: linkFieldId,
      record_id: sourceRecordId,
      foreign_record_id: validTargetId,
    }])
  })

  test('rolls back live write, revision, operation, burn, and receipt when the mutation hook fails', async () => {
    const world = await seedSyncApplyWorld('sync_rollback')
    const operationsBefore = Number((await q(
      `SELECT count(*)::int AS count
         FROM public.meta_record_history_operations
        WHERE sheet_id=$1`,
      [world.fixture.sheetId],
    )).rows[0]?.count)
    await expect(applyMaterializedExactArchiveRecoverySyncInternal(
      transaction,
      syncApplyInput(world.fixture, world.token, async () => {
        throw new Error('constructed_sync_hook_failure')
      }),
      {
        workspaceId: world.fixture.workspaceId,
        baseId: world.fixture.baseId,
        targetRecords: world.targetRecords,
        targetLinks: [],
        selectedRecordIds: [],
        selectedFieldIds: [],
        auditedReplayHorizonMs: 0,
      },
    )).rejects.toThrow('constructed_sync_hook_failure')

    const residue = await q(
      `SELECT
         record_row.data,
         record_row.version,
         (SELECT count(*)::int FROM public.meta_record_revisions
           WHERE sheet_id=$2 AND source='restore') AS revisions,
         (SELECT count(*)::int FROM public.meta_record_history_operations
           WHERE sheet_id=$2) AS operations,
         (SELECT count(*)::int FROM public.meta_recovery_token_burns
           WHERE sheet_id=$2) AS burns,
         (SELECT count(*)::int FROM public.meta_recovery_archive_sync_receipts
           WHERE sheet_id=$2) AS receipts
       FROM public.meta_records record_row
      WHERE record_row.id=$1`,
      [world.recordId, world.fixture.sheetId],
    )
    expect(residue.rows).toEqual([{
      data: world.liveData,
      version: 2,
      revisions: 0,
      operations: operationsBefore,
      burns: 0,
      receipts: 0,
    }])

    expect((await applyMaterializedExactArchiveRecoverySyncInternal(
      transaction,
      syncApplyInput(world.fixture, world.token),
      {
        workspaceId: world.fixture.workspaceId,
        baseId: world.fixture.baseId,
        targetRecords: world.targetRecords,
        targetLinks: [],
        selectedRecordIds: [],
        selectedFieldIds: [],
        auditedReplayHorizonMs: 0,
      },
    )).ok).toBe(true)
  })

  test('selected-record sync changes only the token-bound records', async () => {
    const fixture = await seedVerifiedArchive('sync_selected_records')
    const fieldId = `${fixture.sheetId}_field`
    const selectedId = `${fixture.sheetId}_selected`
    const untouchedId = `${fixture.sheetId}_untouched`
    await q(
      `INSERT INTO public.meta_fields (id, sheet_id, name, type, property, "order")
       VALUES ($1, $2, 'Value', 'string', '{}'::jsonb, 1)`,
      [fieldId, fixture.sheetId],
    )
    await q(
      `INSERT INTO public.meta_records (id, sheet_id, data, version, created_by, modified_by)
       VALUES
         ($1, $3, $4::jsonb, 2, $6, $6),
         ($2, $3, $5::jsonb, 2, $6, $6)`,
      [
        selectedId,
        untouchedId,
        fixture.sheetId,
        JSON.stringify({ [fieldId]: 'selected-live' }),
        JSON.stringify({ [fieldId]: 'untouched-live' }),
        fixture.actorId,
      ],
    )
    const targetRecords = new Map([
      [selectedId, {
        recordId: selectedId,
        exists: true,
        data: { [fieldId]: 'selected-archived' },
        version: 1,
      }],
      [untouchedId, {
        recordId: untouchedId,
        exists: true,
        data: { [fieldId]: 'untouched-archived' },
        version: 1,
      }],
    ])
    const identity = mintScopedSyncToken(fixture, {
      scopeKind: 'selected_records',
      targetRecords,
      liveRecords: [
        { recordId: selectedId, version: 2 },
        { recordId: untouchedId, version: 2 },
      ],
      schema: [{ id: fieldId, type: 'string', property: {} }],
      selectedRecordIds: [selectedId],
      selectedFieldIds: [],
    })

    expect(await applyMaterializedExactArchiveRecoverySyncInternal(
      transaction,
      syncApplyInput(fixture, identity.token),
      {
        workspaceId: fixture.workspaceId,
        baseId: fixture.baseId,
        targetRecords,
        targetLinks: [],
        selectedRecordIds: [selectedId],
        selectedFieldIds: [],
        auditedReplayHorizonMs: 0,
      },
    )).toMatchObject({ ok: true, applied: { reverts: 1 } })
    const records = await q(
      `SELECT id, data, version FROM public.meta_records
        WHERE id=ANY($1::text[]) ORDER BY id`,
      [[selectedId, untouchedId]],
    )
    expect(records.rows).toEqual([
      { id: selectedId, data: { [fieldId]: 'selected-archived' }, version: 3 },
      { id: untouchedId, data: { [fieldId]: 'untouched-live' }, version: 2 },
    ].sort((left, right) => left.id.localeCompare(right.id)))
  })

  test('selected-field sync changes only the chosen fields on the chosen records', async () => {
    const fixture = await seedVerifiedArchive('sync_selected_fields')
    const selectedFieldId = `${fixture.sheetId}_selected_field`
    const untouchedFieldId = `${fixture.sheetId}_untouched_field`
    const selectedRecordId = `${fixture.sheetId}_selected_record`
    const untouchedRecordId = `${fixture.sheetId}_untouched_record`
    await q(
      `INSERT INTO public.meta_fields (id, sheet_id, name, type, property, "order")
       VALUES
         ($1, $3, 'Selected', 'string', '{}'::jsonb, 1),
         ($2, $3, 'Untouched', 'string', '{}'::jsonb, 2)`,
      [selectedFieldId, untouchedFieldId, fixture.sheetId],
    )
    const selectedLive = {
      [selectedFieldId]: 'selected-live',
      [untouchedFieldId]: 'same-record-live',
    }
    const untouchedLive = {
      [selectedFieldId]: 'other-record-live',
      [untouchedFieldId]: 'other-record-other-field-live',
    }
    await q(
      `INSERT INTO public.meta_records (id, sheet_id, data, version, created_by, modified_by)
       VALUES
         ($1, $3, $4::jsonb, 2, $6, $6),
         ($2, $3, $5::jsonb, 2, $6, $6)`,
      [
        selectedRecordId,
        untouchedRecordId,
        fixture.sheetId,
        JSON.stringify(selectedLive),
        JSON.stringify(untouchedLive),
        fixture.actorId,
      ],
    )
    const targetRecords = new Map([
      [selectedRecordId, {
        recordId: selectedRecordId,
        exists: true,
        data: {
          [selectedFieldId]: 'selected-archived',
          [untouchedFieldId]: 'same-record-archived',
        },
        version: 1,
      }],
      [untouchedRecordId, {
        recordId: untouchedRecordId,
        exists: true,
        data: {
          [selectedFieldId]: 'other-record-archived',
          [untouchedFieldId]: 'other-record-other-field-archived',
        },
        version: 1,
      }],
    ])
    const identity = mintScopedSyncToken(fixture, {
      scopeKind: 'selected_fields',
      targetRecords,
      liveRecords: [
        { recordId: selectedRecordId, version: 2 },
        { recordId: untouchedRecordId, version: 2 },
      ],
      schema: [
        { id: selectedFieldId, type: 'string', property: {} },
        { id: untouchedFieldId, type: 'string', property: {} },
      ],
      selectedRecordIds: [selectedRecordId],
      selectedFieldIds: [selectedFieldId],
    })

    expect(await applyMaterializedExactArchiveRecoverySyncInternal(
      transaction,
      syncApplyInput(fixture, identity.token),
      {
        workspaceId: fixture.workspaceId,
        baseId: fixture.baseId,
        targetRecords,
        targetLinks: [],
        selectedRecordIds: [selectedRecordId],
        selectedFieldIds: [selectedFieldId],
        auditedReplayHorizonMs: 0,
      },
    )).toMatchObject({ ok: true, applied: { reverts: 1 } })
    const records = await q(
      `SELECT id, data, version FROM public.meta_records
        WHERE id=ANY($1::text[]) ORDER BY id`,
      [[selectedRecordId, untouchedRecordId]],
    )
    expect(records.rows).toEqual([
      {
        id: selectedRecordId,
        data: {
          [selectedFieldId]: 'selected-archived',
          [untouchedFieldId]: 'same-record-live',
        },
        version: 3,
      },
      { id: untouchedRecordId, data: untouchedLive, version: 2 },
    ].sort((left, right) => left.id.localeCompare(right.id)))
    const revision = await q(
      `SELECT changed_field_ids FROM public.meta_record_revisions
        WHERE sheet_id=$1 AND record_id=$2 AND source='restore'`,
      [fixture.sheetId, selectedRecordId],
    )
    expect(revision.rows).toEqual([{ changed_field_ids: [selectedFieldId] }])
  })

  test('derived effects migration supports empty down/down/up/up without losing the canonical schema', async () => {
    await migrationDb.transaction().execute(async (trx) => {
      await derivedEffectsMigration.up(trx)
      await derivedEffectsMigration.down(trx)
      await derivedEffectsMigration.down(trx)
      await derivedEffectsMigration.up(trx)
      await derivedEffectsMigration.up(trx)
    })
  })

  test.each([
    'ALTER TABLE public.meta_recovery_archive_derived_effects ALTER COLUMN field_ids DROP NOT NULL',
    'ALTER TABLE public.meta_recovery_archive_derived_effects ALTER COLUMN created_at DROP DEFAULT',
    'ALTER TABLE public.meta_recovery_archive_derived_effects DROP CONSTRAINT meta_recovery_archive_derived_effects_pkey, ADD PRIMARY KEY (revision_id) DEFERRABLE',
  ])('derived effects migration rejects catalog drift: %s', async (statement) => {
    await expect(migrationDb.transaction().execute(async (trx) => {
      await sql.raw(statement).execute(trx)
      await derivedEffectsMigration.up(trx)
    })).rejects.toThrow('RECOVERY_ARCHIVE_DERIVED_EFFECTS_SCHEMA_DRIFT')
    await derivedEffectsMigration.up(migrationDb)
  })

  test.each([
    '(last_attempt_at, created_at, revision_id) WHERE completed_at IS NULL',
    '(last_attempt_at NULLS FIRST, created_at, revision_id)',
    '(created_at, revision_id) WHERE completed_at IS NULL',
  ])('derived effects migration rejects pending index drift: %s', async (definition) => {
    await expect(migrationDb.transaction().execute(async (trx) => {
      await sql`DROP INDEX public.meta_recovery_archive_derived_effects_pending_idx`.execute(trx)
      await sql.raw(`CREATE INDEX meta_recovery_archive_derived_effects_pending_idx
        ON public.meta_recovery_archive_derived_effects ${definition}`).execute(trx)
      await derivedEffectsMigration.up(trx)
      throw new Error('PENDING_INDEX_DRIFT_NOT_REJECTED')
    })).rejects.toThrow('RECOVERY_ARCHIVE_DERIVED_EFFECTS_SCHEMA_DRIFT')
    await derivedEffectsMigration.up(migrationDb)
  })

  test('stock preparation cleanup refuses a verified archive, an accepted restore job and a legal hold', async () => {
    const fixture = await seedVerifiedArchive('project_delete_retention')
    const { planSheetDependencies } = createRequire(import.meta.url)('../../../../plugins/plugin-integration-core/lib/stock-preparation-project-delete-sheet-dependencies.cjs')
    const selected = new Map([[fixture.sheetId, { live: [], trash: [], recordIds: [] }]])
    const tx = { query: async (sql: string, args: unknown[]) => (await q(sql, args)).rows }
    const refused = async (recoveryKind: string) => {
      const snapshots = () => Promise.all(['meta_recovery_archives', 'meta_recovery_archive_jobs', 'meta_recovery_archive_legal_holds'].map(
        async table => (await q('SELECT * FROM ' + table + ' WHERE sheet_id = $1', [fixture.sheetId])).rows))
      const before = await snapshots()
      await expect(planSheetDependencies(tx, fixture.sheetId, selected)).rejects.toMatchObject({
        status: 409, code: 'STOCK_PREPARATION_PROJECT_DELETE_DEPENDENCY', details: { reason: 'recovery', recoveryKind },
      })
      expect(await snapshots()).toEqual(before)
    }
    await refused('archive')
    const plan = compilePlan(fixture)
    const token = mintToken(fixture, plan)
    await preparePlan(fixture, plan, token)
    await acceptRecoveryArchiveRestoreJob(transaction, { token, plan, identity: restoreRequestIdentity(fixture),
      resumeDeadline: future(60_000), recheckAuthority: async () => true })
    await refused('job')
    await transaction(query => placeRecoveryArchiveLegalHold(query, { holdId: randomUUID(), workspaceId: fixture.workspaceId,
      baseId: fixture.baseId, sheetId: fixture.sheetId, generationId: fixture.generationId, reasonCode: 'PROJECT_DELETE',
      placedByActorId: fixture.actorId }))
    await refused('hold')
  })

  test('derived effects migration refuses populated down and preserves pending work', async () => {
    const fixture = await seedVerifiedArchive('derived_effects_down')
    const plan = compilePlan(fixture)
    const token = mintToken(fixture, plan)
    await preparePlan(fixture, plan, token)
    const accepted = await acceptRecoveryArchiveRestoreJob(transaction, {
      token, plan, identity: restoreRequestIdentity(fixture),
      resumeDeadline: future(60_000), recheckAuthority: async () => true,
    })
    const revisionId = randomUUID()
    try {
      await q(`INSERT INTO public.meta_recovery_archive_derived_effects
        (revision_id, job_id, record_id, field_ids, link_invalidations)
        VALUES ($1,$2,$3,$4,$5::jsonb)`,
      [revisionId, accepted.id, `${PREFIX}_derived_record`, ['field'], '[]'])
      await expect(migrationDb.transaction().execute(derivedEffectsMigration.down))
        .rejects.toThrow('RECOVERY_ARCHIVE_DERIVED_EFFECTS_DOWN_IN_USE')
      const pending = await q(`SELECT revision_id::text, completed_at
        FROM public.meta_recovery_archive_derived_effects WHERE revision_id=$1`, [revisionId])
      expect(pending.rows).toEqual([{ revision_id: revisionId, completed_at: null }])
      await derivedEffectsMigration.up(migrationDb)
    } finally {
      await q('DELETE FROM public.meta_recovery_archive_derived_effects WHERE revision_id=$1', [revisionId])
      await cancelRecoveryArchiveRestoreJob(transaction, {
        workspaceId: fixture.workspaceId, baseId: fixture.baseId,
        sheetId: fixture.sheetId, actorId: fixture.actorId, jobId: accepted.id,
        replayHorizonMs: 0, recheckAuthority: async () => true,
      })
    }
  })

  test.each(['commit', 'delete', 'rollback', 'conflict', 'identity', 'autocommit'] as const)(
    'derived effects enqueue is transaction-bound and ID-only: %s', async (scenario) => {
      const fixture = await seedVerifiedArchive(`derived_enqueue_${scenario}`)
      const plan = compilePlan(fixture)
      const token = mintToken(fixture, plan)
      await preparePlan(fixture, plan, token)
      const accepted = await acceptRecoveryArchiveRestoreJob(transaction, {
        token, plan, identity: restoreRequestIdentity(fixture),
        resumeDeadline: future(60_000), recheckAuthority: async () => true,
      })
      const identity: RecoveryArchiveWorkerIdentity = {
        jobId: accepted.id, workspaceId: fixture.workspaceId, baseId: fixture.baseId,
        sheetId: fixture.sheetId, actorId: fixture.actorId,
      }
      const mutation = {
        kind: scenario === 'delete' ? 'delete' as const : 'revert' as const,
        recordId: `${PREFIX}_record`, revisionId: randomUUID(), version: 2,
        changedFieldIds: ['second', 'first', 'first'], patch: { first: 'must-not-be-persisted' },
        linkInvalidations: [{ sheetId: fixture.sheetId, recordIds: ['related'], fieldIds: ['link'] }],
      }
      try {
        // A correct identity without an applying job is not sufficient to enqueue work.
        await expect(transaction(query => enqueueRecoveryArchiveDerivedEffect(query, identity, mutation)))
          .rejects.toThrow('RECOVERY_ARCHIVE_DERIVED_EFFECT_JOB_MISMATCH')
        const candidate = await selectRecoveryArchiveRestoreJobCandidate(transaction)
        expect(candidate?.jobId).toBe(accepted.id)
        await claimRecoveryArchiveRestoreJob(transaction, candidate!, {
          workerOwnerId: `${PREFIX}_derived_worker`, leaseUntil: future(45_000),
        })
        if (scenario === 'autocommit') {
          await expect(enqueueRecoveryArchiveDerivedEffect(q, identity, mutation))
            .rejects.toThrow('RECOVERY_ARCHIVE_DERIVED_EFFECT_TRANSACTION_REQUIRED')
        } else if (scenario === 'identity') {
          for (const key of ['workspaceId', 'baseId', 'sheetId', 'actorId'] as const) {
            await expect(transaction(query => enqueueRecoveryArchiveDerivedEffect(query,
              { ...identity, [key]: `${PREFIX}_other_identity` }, mutation)))
              .rejects.toThrow('RECOVERY_ARCHIVE_DERIVED_EFFECT_JOB_MISMATCH')
          }
        } else {
          const work = transaction(async (query) => {
            await enqueueRecoveryArchiveDerivedEffect(query, identity, mutation)
            const outside = await q('SELECT revision_id FROM public.meta_recovery_archive_derived_effects WHERE revision_id=$1', [mutation.revisionId])
            expect(outside.rows).toEqual([])
            if (scenario === 'rollback') throw new Error('TEST_ROLLBACK')
            await enqueueRecoveryArchiveDerivedEffect(query, identity, mutation)
            if (scenario === 'conflict') await enqueueRecoveryArchiveDerivedEffect(query, identity,
              { ...mutation, recordId: `${PREFIX}_different_record` })
          })
          if (scenario === 'rollback') await expect(work).rejects.toThrow('TEST_ROLLBACK')
          else if (scenario === 'conflict') await expect(work).rejects.toThrow('RECOVERY_ARCHIVE_DERIVED_EFFECT_CONFLICT')
          else await work
        }
        const persisted = await q(`SELECT record_id, field_ids, link_invalidations, completed_at
          FROM public.meta_recovery_archive_derived_effects WHERE revision_id=$1`, [mutation.revisionId])
        expect(persisted.rows).toEqual(scenario === 'commit' || scenario === 'delete' ? [{
          record_id: mutation.recordId, field_ids: scenario === 'delete' ? [] : ['first', 'second'],
          link_invalidations: mutation.linkInvalidations, completed_at: null,
        }] : [])
        expect(JSON.stringify(persisted.rows)).not.toContain('must-not-be-persisted')
      } finally {
        await q('DELETE FROM public.meta_recovery_archive_derived_effects WHERE revision_id=$1', [mutation.revisionId])
        await cancelRecoveryArchiveRestoreJob(transaction, {
          ...identity, replayHorizonMs: 0, recheckAuthority: async () => true,
        })
      }
    },
  )

  test.each(['done', 'abandoned_partial', 'cancelled_zero_write'] as const)(
    'derived effects consume only committed terminal work, retry failures and serialize consumers: %s', async (terminal) => {
      const fixture = await seedVerifiedArchive(`derived_consume_${terminal}`)
      const plan = compilePlan(fixture)
      const token = mintToken(fixture, plan)
      await preparePlan(fixture, plan, token)
      const accepted = await acceptRecoveryArchiveRestoreJob(transaction, {
        token, plan, identity: restoreRequestIdentity(fixture),
        resumeDeadline: future(60_000), recheckAuthority: async () => true,
      })
      const identity: RecoveryArchiveWorkerIdentity = {
        jobId: accepted.id, workspaceId: fixture.workspaceId, baseId: fixture.baseId,
        sheetId: fixture.sheetId, actorId: fixture.actorId,
      }
      const candidate = await selectRecoveryArchiveRestoreJobCandidate(transaction)
      expect(candidate?.jobId).toBe(accepted.id)
      const claim = await claimRecoveryArchiveRestoreJob(transaction, candidate!, {
        workerOwnerId: `${PREFIX}_derived_consumer`, leaseUntil: future(45_000),
      })
      const revisionId = randomUUID()
      let processorCalls = 0
      try {
        await transaction(query => enqueueRecoveryArchiveDerivedEffect(query, identity, {
          kind: 'delete', revisionId, recordId: `${PREFIX}_deleted`, linkInvalidations: [],
        }))
        expect(await consumeRecoveryArchiveDerivedEffect(transaction, async () => {
          processorCalls += 1
          return true
        })).toBe('idle')
        expect(processorCalls).toBe(0)
        if (terminal === 'cancelled_zero_write') {
          await cancelRecoveryArchiveRestoreJob(transaction, { ...identity, replayHorizonMs: 0, recheckAuthority: async () => true })
          expect(await consumeRecoveryArchiveDerivedEffect(transaction, async () => {
            processorCalls += 1
            return true
          })).toBe('idle')
          expect(processorCalls).toBe(0)
          return
        }
        await runOneChunk(claim, [])
        if (terminal === 'done') {
          await runOneChunk(claim, [])
          await finalizeRecoveryArchiveRestoreJob(transaction, claim, { replayHorizonMs: 0 })
        } else await abandonRecoveryArchiveRestoreJob(transaction, claim, { replayHorizonMs: 0 })

        if (terminal === 'done') {
          const constrained = new ConnectionPool({
            connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 1_000,
          })
          const constrainedTransaction: RecoveryArchiveRestoreJobTransaction = work =>
            constrained.transaction(({ query }) => work(query as RecoveryArchiveRestoreJobQuery))
          let innerEntered = false
          try {
            expect(await consumeRecoveryArchiveDerivedEffect(constrainedTransaction, async () =>
              constrainedTransaction(async query => {
                innerEntered = true
                await query('SELECT 1')
                return true
              }))).toBe('retry')
            expect(innerEntered).toBe(false)
            expect(constrained.getInternalPool().waitingCount).toBe(0)
            expect(constrained.getInternalPool().idleCount).toBe(1)
            const uncompleted = await q(`SELECT completed_at, last_attempt_at IS NOT NULL AS attempted
              FROM public.meta_recovery_archive_derived_effects WHERE revision_id=$1`, [revisionId])
            expect(uncompleted.rows).toEqual([{ completed_at: null, attempted: true }])
          } finally {
            constrained.stopMetricsCollection()
            await constrained.getInternalPool().end()
          }
        }

        expect(await consumeRecoveryArchiveDerivedEffect(transaction, async work => {
          expect(work).toEqual({ identity, revisionId, recordId: `${PREFIX}_deleted`, fieldIds: [], linkInvalidations: [] })
          processorCalls += 1
          return false
        })).toBe('retry')
        expect(await consumeRecoveryArchiveDerivedEffect(transaction, async () => {
          processorCalls += 1
          throw new Error('synthetic-private-error-not-for-persistence')
        })).toBe('retry')
        const pending = await q(`SELECT completed_at, last_attempt_at IS NOT NULL AS attempted
          FROM public.meta_recovery_archive_derived_effects WHERE revision_id=$1`, [revisionId])
        expect(pending.rows).toEqual([{ completed_at: null, attempted: true }])

        let entered!: () => void
        let release!: () => void
        const started = new Promise<void>(resolve => { entered = resolve })
        const held = new Promise<void>(resolve => { release = resolve })
        const first = consumeRecoveryArchiveDerivedEffect(transaction, async () => {
          processorCalls += 1
          entered()
          await held
          return true
        })
        try {
          await Promise.race([started, first.then(() => { throw new Error('PROCESSOR_NOT_ENTERED') })])
          expect(await consumeRecoveryArchiveDerivedEffect(transaction, async () => {
            processorCalls += 1
            return true
          })).toBe('idle')
        } finally {
          release()
          expect(await first).toBe('completed')
        }
        expect(await consumeRecoveryArchiveDerivedEffect(transaction, async () => {
          processorCalls += 1
          return true
        })).toBe('idle')
        expect(processorCalls).toBe(3)
      } finally {
        await q('DELETE FROM public.meta_recovery_archive_derived_effects WHERE revision_id=$1', [revisionId])
        const status = await q('SELECT state FROM public.meta_recovery_archive_jobs WHERE id=$1', [accepted.id])
        if (['planned', 'applying', 'paused_retryable'].includes(String((status.rows[0] as { state: string }).state))) {
          await abandonRecoveryArchiveRestoreJob(transaction, claim, { replayHorizonMs: 0 })
        }
      }
    },
  )

  test('fails migration preflight when archive expiry or writer ownership columns drift', async () => {
    const expiryDrift = await databaseError(migrationDb.transaction().execute(async (trx) => {
      await sql`
        ALTER TABLE public.meta_recovery_archives
          RENAME COLUMN expires_at TO expires_at_d5_drift
      `.execute(trx)
      await restoreJobsMigration.up(trx)
    }))
    expect(expiryDrift).toMatchObject({
      code: '55000',
      message: 'recovery_archive_restore_job_source_schema_mismatch',
    })

    const writerDrift = await databaseError(migrationDb.transaction().execute(async (trx) => {
      await sql`
        ALTER TABLE public.meta_sheets
          RENAME COLUMN recovery_writer_owner_kind TO recovery_writer_owner_kind_d5_drift
      `.execute(trx)
      await restoreJobsMigration.up(trx)
    }))
    expect(writerDrift).toMatchObject({
      code: '55000',
      message: 'recovery_archive_restore_job_source_schema_mismatch',
    })
  })

  test('requires one exact prepared plan and expires unused tokens without reopening archive binding', async () => {
    const fixture = await seedVerifiedArchive('prepared_plan')
    const plan = compilePlan(fixture)
    const token = mintToken(fixture, plan)

    await expect(acceptRecoveryArchiveRestoreJob(transaction, {
      token,
      plan,
      identity: restoreRequestIdentity(fixture),
      resumeDeadline: future(60_000),
      recheckAuthority: async () => true,
    })).rejects.toEqual(new RecoveryArchiveRestoreJobError(
      'RECOVERY_ARCHIVE_RESTORE_JOB_IDENTITY_INVALID',
    ))

    await preparePlan(fixture, plan, token)
    await preparePlan(fixture, plan, token)
    await expect(q(
      `UPDATE public.meta_recovery_archive_restore_plans
          SET plan_object_sha256=$2, row_version=row_version+1
        WHERE token_sha256=$1`,
      [sha(token), sha(`${fixture.sheetId}|substituted_plan_object`)],
    )).rejects.toMatchObject({
      code: '55000',
      message: 'recovery_archive_restore_plan_immutable_or_cas_invalid',
    })
    const prepared = await q(
      `SELECT state, row_version::text AS row_version,
              accepted_job_id::text AS accepted_job_id
         FROM public.meta_recovery_archive_restore_plans
        WHERE token_sha256=$1`,
      [sha(token)],
    )
    expect(prepared.rows[0]).toEqual({
      state: 'prepared',
      row_version: '1',
      accepted_job_id: null,
    })

    const expiringFixture = await seedVerifiedArchive('prepared_plan_expiry')
    const expiringPlan = compilePlan(expiringFixture)
    // JWT expiry is second-granular; leave time for the real database fences and locks.
    const expiringToken = mintToken(expiringFixture, expiringPlan, '5s')
    await preparePlan(expiringFixture, expiringPlan, expiringToken)
    expect(await sweepExpiredRecoveryArchiveRestorePlans(transaction)).toBe(0)
    const expiry = await q(
      `SELECT token_expires_at::text AS token_expires_at
         FROM public.meta_recovery_archive_restore_plans
        WHERE token_sha256=$1`,
      [sha(expiringToken)],
    )
    await waitUntil(String((expiry.rows[0] as Record<string, unknown>).token_expires_at))
    expect(await sweepExpiredRecoveryArchiveRestorePlans(transaction)).toBe(1)
    const expired = await q(
      `SELECT state, row_version::text AS row_version
         FROM public.meta_recovery_archive_restore_plans
        WHERE token_sha256=$1`,
      [sha(expiringToken)],
    )
    expect(expired.rows[0]).toEqual({ state: 'expired', row_version: '2' })
  })

  test('loads one frozen async plan outside the transaction before accepting its durable job', async () => {
    const fixture = await seedVerifiedArchive('frozen_async_accept')
    const liveRecords = new Map<string, { version: number }>()
    const targetRecords = new Map<string, { recordId: string; exists: boolean; version: number | null }>()
    const deleteRecordIds: string[] = []
    for (let index = 0; index < 5001; index += 1) {
      const recordId = `${fixture.sheetId}_record_${String(index).padStart(5, '0')}`
      liveRecords.set(recordId, { version: 1 })
      targetRecords.set(recordId, { recordId, exists: false, version: null })
      deleteRecordIds.push(recordId)
    }
    const schemaHash = sha(`${fixture.sheetId}|frozen|schema`)
    const scopeHash = sha(`${fixture.sheetId}|frozen|scope`)
    const authorizedScopeHash = sha(`${fixture.sheetId}|frozen|authorized`)
    const bundle = buildRecoveryArchiveAsyncPlan({
      workspaceId: fixture.workspaceId,
      baseId: fixture.baseId,
      sheetId: fixture.sheetId,
      actorId: fixture.actorId,
      recoveryMode: 'reset',
      scopeKind: 'whole_sheet',
      scopeHash,
      archiveGenerationId: fixture.generationId,
      archiveRootHash: fixture.rootHash,
      sourceVectorHash: fixture.sourceVectorHash,
      keyId: fixture.keyId,
      anchorOperationId: fixture.anchorOperationId,
      anchorSeq: fixture.anchorSeq,
      checkpointId: fixture.checkpointId,
      schemaHash,
      authorizedScopeHash,
      selectedRecordIds: [],
      selectedFieldIds: [],
      liveRecords,
      targetRecords,
      liveLinks: [],
      revertWrites: [],
      deleteRecordIds,
      expiresAt: '2099-12-31T00:00:00.000Z',
    })
    const root = await mkdtemp(join(tmpdir(), 'tm-frozen-async-plan-'))
    const provider = createLocalRecoveryArchiveObjectStoreProvider({ environment: 'test', basePath: root })
    const depthProbe = { currentTransactionDepth: () => transactionDepth }
    const store = createTransactionGuardedRecoveryArchiveObjectStore(provider, depthProbe)

    try {
      expect(transactionDepth).toBe(0)
      await persistRecoveryArchiveAsyncPlan(store, bundle)
      expect(transactionDepth).toBe(0)
      const payload = bundle.planObject.payload
      const descriptor = bundle.planObject.descriptor
      const token = mintExactArchiveRecoveryIdentity({
        sheetId: fixture.sheetId,
        anchorOperationId: fixture.anchorOperationId,
        anchorSeq: fixture.anchorSeq,
        checkpointId: fixture.checkpointId,
        scopeHash,
        liveSetHash: payload.initialLiveSetHash,
        schemaHash,
        actorId: fixture.actorId,
        mode: 'reset',
        authorizedScopeHash,
        archiveGenerationId: fixture.generationId,
        archiveRootHash: fixture.rootHash,
        archiveSourceVectorHash: fixture.sourceVectorHash,
        archiveKeyId: fixture.keyId,
        archivePlanHash: bundle.plan.planHash,
        archivePlanObject: {
          objectId: descriptor.objectId,
          version: descriptor.version,
          sha256: descriptor.sha256,
          size: descriptor.size,
          expiresAt: descriptor.expiresAt,
        },
        scopeKind: 'whole_sheet',
      }, '10m')
      await preparePlan(fixture, bundle.plan, token)

      const accepted = await acceptFrozenRecoveryArchiveRestoreJob(
        transaction,
        provider,
        depthProbe,
        {
          identity: restoreRequestIdentity(fixture),
          token,
          resumeDeadline: future(300_000),
          recheckAuthority: async () => true,
        },
      )

      expect(transactionDepth).toBe(0)
      expect(accepted).toMatchObject({ state: 'planned', totalCount: '5001', completedCount: '0' })
      const registry = await q(
        `SELECT state, plan_hash, plan_object_id, plan_object_version
           FROM public.meta_recovery_archive_restore_plans
          WHERE token_sha256 = $1`,
        [sha(token)],
      )
      expect(registry.rows).toEqual([expect.objectContaining({
        state: 'accepted',
        plan_hash: bundle.plan.planHash,
        plan_object_id: descriptor.objectId,
        plan_object_version: descriptor.version,
      })])
      await expect(cancelRecoveryArchiveRestoreJob(transaction, {
        ...restoreRequestIdentity(fixture),
        jobId: accepted.id,
        replayHorizonMs: 0,
        recheckAuthority: async () => true,
      })).resolves.toMatchObject({ state: 'cancelled_zero_write' })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test.each([
    {
      label: 'revert end to end after a committed-chunk worker disappearance',
      recoveryMode: 'revert' as const,
      resumeAfterCrash: true,
    },
    {
      label: 'reset through its first post-anchor-delete chunk',
      recoveryMode: 'reset' as const,
      resumeAfterCrash: false,
    },
    {
      label: 'revert after SIGKILL before COMMIT and a fresh-process restart',
      recoveryMode: 'revert' as const,
      resumeAfterCrash: true,
      processBoundary: 'before_commit' as const,
    },
    {
      label: 'revert after SIGKILL after COMMIT before acknowledgment and a fresh-process restart',
      recoveryMode: 'revert' as const,
      resumeAfterCrash: true,
      processBoundary: 'after_commit' as const,
      contendDerivedAuthority: true,
    },
    {
      label: 'local custody and persistent objects after SIGKILL and independent-process reopening',
      recoveryMode: 'revert' as const,
      resumeAfterCrash: true,
      processBoundary: 'after_commit' as const,
      localStorage: true,
    },
  ])('runs one real encrypted archive $label through the production facade', async ({
    recoveryMode,
    resumeAfterCrash,
    processBoundary,
    localStorage,
    contendDerivedAuthority,
  }) => {
    const expiresAt = '2099-12-31T00:00:00.000Z'
    const root = await mkdtemp(join(tmpdir(), `tm-composed-async-${recoveryMode}-`))
    const depthProbe = { currentTransactionDepth: () => transactionDepth }
    let provider: RecoveryArchiveObjectStoreProvider
    let local: ArchiveProcessWorkerInput['local']
    let admission: LocalArchiveCustodyAdmission | undefined
    const localWriter = localStorage ? createLocalCustodySession(depthProbe) : undefined
    const localSecret = localStorage ? randomBytes(32) : undefined
    let durable: RecoveryArchiveDurableFixture | undefined
    let fieldId = ''
    let recordIds: string[] = []
    let derivedJobId: string | undefined
    const authorityTriggerStates: Array<{ table: string; trigger: string; restore: string }> = []
    const keyMaterial = { dek: randomBytes(32), wrappedDek: randomBytes(48) }

    try {
      if (localWriter && localSecret) {
        const archivePath = join(root, 'objects')
        const custodyPath = join(root, 'custody')
        const custodyId = randomUUID()
        const storeId = randomUUID()
        await mkdir(archivePath, { mode: 0o700 })
        await mkdir(custodyPath, { mode: 0o700 })
        await provisionRecoveryArchiveFileRoot({ basePath: archivePath, storeId, transactionDepth: depthProbe })
        provider = await createRecoveryArchiveFileStoreProvider({ basePath: archivePath, storeId, maxObjectBytes: 16 * 1024 * 1024, transactionDepth: depthProbe })
        const custodyRoots = [await pinLocalCustodyRoot('custody', custodyPath), await pinLocalCustodyRoot('archive', archivePath)]
        const mountsAtSetup = await countMounts()
        const custodyStep = <T>(stage: string, work: () => Promise<T>) =>
          withLocalCustodyDiagnosis(stage, custodyRoots, mountsAtSetup, work)
        const store = await custodyStep('open', () =>
          createLocalCustodyStore({ archivePath, custodyPath, custodyId, transactionDepth: depthProbe }))
        const backup = createLocalCustodyBackup({ custodyId, recoverySecret: localSecret, transactionDepth: depthProbe })
        const initial = await custodyStep('put_initial', () => store.putBackup(randomUUID(), backup))
        localWriter.unlock({ custodyId, recoverySecret: localSecret, backup })
        admission = localWriter.admitForArchive(custodyId)
        localFixtureKeyIds.add(admission.keyId)
        const rotated = localWriter.exportRotatedBackup(localSecret)
        const receipt = await custodyStep('put_rotated', () => store.putBackup(randomUUID(), rotated))
        // Custody outcome: exactly the two immutable 0600 packages, no publication temporaries left behind.
        const packages = (await readdir(custodyPath)).sort()
        expect(packages).toEqual([initial, receipt].map((entry) => `${custodyId}-${entry.backupId}.custody`).sort())
        for (const name of packages) expect((await stat(join(custodyPath, name))).mode & 0o777).toBe(0o600)
        expect(receipt.size).toBe(rotated.byteLength)
        expect(receipt.sha256).toBe(createHash('sha256').update(rotated).digest('hex'))
        local = { archivePath, custodyPath, custodyId, storeId, receipt, recoverySecret: localSecret }
      } else {
        provider = createLocalRecoveryArchiveObjectStoreProvider({ environment: 'test', basePath: root })
      }
      const fixture = await seedVerifiedArchive(
        `composed_async_facade_${recoveryMode}`,
        expiresAt,
        async (candidate) => {
          fieldId = `fld_${candidate.sheetId}_field`
          recordIds = Array.from({ length: 5001 }, (_, index) =>
            `${candidate.sheetId}_record_${String(index).padStart(5, '0')}`,
          )
          const archiveRow = await q(
            `SELECT created_at, expires_at
               FROM public.meta_recovery_archives
              WHERE generation_id=$1::uuid`,
            [candidate.generationId],
          )
          const row = archiveRow.rows[0] as {
            created_at?: unknown
            expires_at?: unknown
          } | undefined
          const createdAt = row?.created_at instanceof Date
            ? row.created_at.toISOString()
            : new Date(String(row?.created_at)).toISOString()
          const archiveExpiresAt = row?.expires_at instanceof Date
            ? row.expires_at.toISOString()
            : new Date(String(row?.expires_at)).toISOString()
          durable = await createRecoveryArchiveDurableFixture({
            binding: {
              archive_generation_id: candidate.generationId,
              workspace_id: candidate.workspaceId,
              base_id: candidate.baseId,
              sheet_id: candidate.sheetId,
              anchor_operation_id: candidate.anchorOperationId,
              anchor_seq: candidate.anchorSeq,
              checkpoint_id: candidate.checkpointId,
              created_at: createdAt,
              expires_at: archiveExpiresAt,
              source_vector_hash: candidate.sourceVectorHash,
            },
            keyId: candidate.keyId,
            sectionRows: {
              schema: [{
                field_id: fieldId,
                name: 'Value',
                type: 'string',
                property: {},
                order: 1,
              }],
              records: recordIds.flatMap((recordId, index) =>
                recoveryMode === 'reset' && index === 0
                  ? []
                  : [{
                      record_id: recordId,
                      exists: true,
                      version: 1,
                      data: { [fieldId]: `archived-${String(index).padStart(5, '0')}` },
                    }],
              ),
              links: [],
              field_value_tombstones: [],
              link_tombstones: [],
              auto_number: [],
              attachments_index: [],
              permission_evidence: [],
              views_config: [],
            },
            objectStore: provider,
            transactionDepth: depthProbe,
            objectExpiresAt: archiveExpiresAt,
            keyMaterial,
            keyCustody: admission,
            reserveNonces: admission ? async reservations => transaction(async query => {
              for (const r of reservations) {
                localFixtureNonceGenerations.add(r.generationId)
                await query(
                  'SELECT meta_recovery_archive_reserve_nonce($1,$2,$3::uuid,$4,$5,$6::integer)',
                  [r.dekFingerprint, r.nonceHex, r.generationId, r.sectionName, r.aeadAlgorithm, r.formatVersion],
                )
              }
            }) : undefined,
          })
          return durable
        },
        admission?.keyId,
      )
      if (localWriter) {
        localWriter.lock()
        expect((await q('SELECT count(*)::int AS n FROM meta_recovery_archive_nonce_reservations WHERE generation_id=$1::uuid', [fixture.generationId])).rows)
          .toEqual([{ n: RECOVERY_ARCHIVE_V1_SECTION_NAMES.length }])
      }
      if (!durable || !fieldId || recordIds.length !== 5001) {
        throw new Error('recovery_archive_composed_fixture_not_materialized')
      }
      if (processBoundary) {
        for (const [table, trigger] of RECOVERY_AUTHORITY_TRIGGERS) {
          const state = await q('SELECT tgenabled FROM pg_trigger WHERE tgrelid=$1::regclass AND tgname=$2', [table, trigger])
          const enabled = (state.rows[0] as { tgenabled: string } | undefined)?.tgenabled
          const restoreModes: Record<string, string> = { O: 'ENABLE', D: 'DISABLE', R: 'ENABLE REPLICA', A: 'ENABLE ALWAYS' }
          const restore = restoreModes[enabled ?? '']
          if (!restore) throw new Error('archive_process_authority_trigger_missing')
          authorityTriggerStates.push({ table, trigger, restore })
          await q(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`)
        }
        await q(`INSERT INTO public.users (id, password_hash, permissions)
          VALUES ($1, 'synthetic-not-a-password', $2::jsonb)`,
        [fixture.actorId, JSON.stringify(['multitable:read', 'multitable:write', 'multitable:share', 'multitable:manage-schema'])])
      }
      await q(
        `INSERT INTO public.meta_fields (id, sheet_id, name, type, property, "order")
         VALUES ($1, $2, 'Value', 'string', '{}'::jsonb, 1)`,
        [fieldId, fixture.sheetId],
      )
      await q(
        `INSERT INTO public.meta_records (
           id, sheet_id, data, version, created_by, modified_by
         )
         SELECT
           $1::text || pg_catalog.lpad(candidate.index::text, 5, '0'),
           $2::text,
           pg_catalog.jsonb_build_object(
             $3::text,
             'live-' || pg_catalog.lpad(candidate.index::text, 5, '0')
           ),
           2,
           $4::text,
           $4::text
         FROM pg_catalog.generate_series(0, 5000) AS candidate(index)`,
        [`${fixture.sheetId}_record_`, fixture.sheetId, fieldId, fixture.actorId],
      )

      const bundle = buildComposedAsyncPlanFixture({
        fixture,
        fieldId,
        recordIds,
        expiresAt,
        recoveryMode,
      })
      await persistRecoveryArchiveAsyncPlan(
        createTransactionGuardedRecoveryArchiveObjectStore(provider, depthProbe),
        bundle,
      )
      const payload = bundle.planObject.payload
      const descriptor = bundle.planObject.descriptor
      const token = mintExactArchiveRecoveryIdentity({
        sheetId: fixture.sheetId,
        anchorOperationId: fixture.anchorOperationId,
        anchorSeq: fixture.anchorSeq,
        checkpointId: fixture.checkpointId,
        scopeHash: payload.scopeHash,
        liveSetHash: payload.initialLiveSetHash,
        schemaHash: payload.schemaHash,
        actorId: fixture.actorId,
        mode: recoveryMode,
        authorizedScopeHash: payload.authorizedScopeHash,
        archiveGenerationId: fixture.generationId,
        archiveRootHash: fixture.rootHash,
        archiveSourceVectorHash: fixture.sourceVectorHash,
        archiveKeyId: fixture.keyId,
        archivePlanHash: bundle.plan.planHash,
        archivePlanObject: {
          objectId: descriptor.objectId,
          version: descriptor.version,
          sha256: descriptor.sha256,
          size: descriptor.size,
          expiresAt: descriptor.expiresAt,
        },
        scopeKind: 'whole_sheet',
      }, '10m')
      await preparePlan(fixture, bundle.plan, token)
      const accepted = await acceptFrozenRecoveryArchiveRestoreJob(
        transaction,
        provider,
        depthProbe,
        {
          identity: restoreRequestIdentity(fixture),
          token,
          resumeDeadline: future(300_000),
          recheckAuthority: async () => true,
        },
      )
      derivedJobId = accepted.id
      const candidate = await selectRecoveryArchiveRestoreJobCandidate(transaction)
      expect(candidate?.jobId).toBe(accepted.id)
      const firstClaim = processBoundary ? undefined : await claimRecoveryArchiveRestoreJob(transaction, candidate!, {
        workerOwnerId: `${PREFIX}_composed_async_worker`,
        leaseUntil: future(240_000),
      })
      const identityStages = new Set<string>()
      const checkWorkerIdentity = (stage: string, identity: RecoveryArchiveWorkerIdentity): void => {
        expect(identity).toEqual({
          jobId: accepted.id,
          workspaceId: fixture.workspaceId,
          baseId: fixture.baseId,
          sheetId: fixture.sheetId,
          actorId: fixture.actorId,
        })
        expect(Object.isFrozen(identity)).toBe(true)
        identityStages.add(stage)
      }
      const executeChunk = (claim: RecoveryArchiveRestoreJobWorkerClaim, failAfterEnqueue = false) =>
        executeRecoveryArchiveAsyncRestoreChunk({
          transaction,
          query: q,
          runtime: {
            keyCustody: durable!.keyCustody,
            objectStore: provider,
            transactionDepth: depthProbe,
          },
          claim,
          recheckAuthority: async (_query, identity) => {
            checkWorkerIdentity('recheck', identity)
            return true
          },
          apply: {
            preliminaryFullRead: async (_query, identity) => {
              checkWorkerIdentity('preliminary', identity)
              return true
            },
            stabilizeAuthorization: async (_query, context, identity) => {
              checkWorkerIdentity('stabilize', identity)
              expect(context).toMatchObject({ sheetId: identity.sheetId, actorId: identity.actorId })
              return 'ready'
            },
            finalLockedFullRead: async (_query, _scope, identity) => {
              checkWorkerIdentity('final', identity)
              return true
            },
            evaluatePlanAuthorization: async (_query, context, identity) => {
              checkWorkerIdentity('plan', identity)
              expect(context).toMatchObject({ sheetId: identity.sheetId, actorId: identity.actorId })
              return true
            },
            onMutationApplied: async (_query, _mutation, identity) => {
              checkWorkerIdentity('mutation', identity)
              if (failAfterEnqueue) throw new Error('synthetic_after_enqueue_failure')
            },
          },
        })

      let crashedPid: number | undefined
      let crashedSnapshot: ArchiveProcessClaimSnapshot | undefined
      if (processBoundary) {
        const boundary = await runArchiveProcessWorker({
          phase: processBoundary, keyId: fixture.keyId, keyMaterial, jobId: accepted.id, local,
        }, provider)
        if (boundary.kind !== 'boundary') throw new Error('archive_process_boundary_missing')
        crashedPid = boundary.pid
        crashedSnapshot = boundary.claim
      } else {
        await expect(executeChunk(firstClaim!, true)).rejects.toThrow('synthetic_after_enqueue_failure')
        expect((await q('SELECT revision_id FROM public.meta_recovery_archive_derived_effects WHERE job_id=$1', [accepted.id])).rows).toEqual([])
        expect((await q('SELECT version FROM public.meta_records WHERE sheet_id=$1 AND id=$2', [fixture.sheetId, recordIds[0]])).rows)
          .toEqual([{ version: 2 }])
        const result = await executeChunk(firstClaim!)
        expect(result).toEqual({ kind: 'committed', chunkIndex: 0, completedCount: '1' })
        expect(durable.custodyCalls).toEqual(expect.arrayContaining(['verify', 'unwrap']))
        expect([...identityStages].sort()).toEqual(['final', 'mutation', 'plan', 'preliminary', 'recheck', 'stabilize'])
      }
      const committedBeforeRestart = processBoundary === 'before_commit' ? 0 : 1
      const pendingDerived = await q(
        `SELECT effect.record_id, effect.completed_at,
                revision.id IS NOT NULL AS revision_present
           FROM public.meta_recovery_archive_derived_effects effect
           LEFT JOIN public.meta_record_revisions revision ON revision.id=effect.revision_id
          WHERE effect.job_id=$1`, [accepted.id],
      )
      expect(pendingDerived.rows).toEqual(committedBeforeRestart === 0 ? [] : [{
        record_id: recordIds[0], completed_at: null, revision_present: true,
      }])
      const processDerived = vi.fn(processBoundary
        ? createRecoveryArchiveDerivedProcessor({ query: q, transaction })
        : async (_work: RecoveryArchiveDerivedWork) => true)
      await expect(consumeRecoveryArchiveDerivedEffect(transaction, processDerived)).resolves.toBe('idle')
      expect(processDerived).not.toHaveBeenCalled()

      const firstRecord = await q(
        `SELECT data, version
           FROM public.meta_records
          WHERE sheet_id=$1 AND id=$2`,
        [fixture.sheetId, recordIds[0]],
      )
      expect(firstRecord.rows).toEqual(processBoundary === 'before_commit'
        ? [{ data: { [fieldId]: 'live-00000' }, version: 2 }]
        : recoveryMode === 'reset'
        ? []
        : [{
            data: { [fieldId]: 'archived-00000' },
            version: 3,
          }])
      const futureRecord = await q(
        `SELECT record_row.data, record_row.version,
                count(revision_row.id)::int AS restore_events
           FROM public.meta_records record_row
           LEFT JOIN public.meta_record_revisions revision_row
             ON revision_row.sheet_id=record_row.sheet_id
            AND revision_row.record_id=record_row.id
            AND revision_row.source='restore'
          WHERE record_row.sheet_id=$1 AND record_row.id=$2
          GROUP BY record_row.data, record_row.version`,
        [fixture.sheetId, recordIds[5000]],
      )
      expect(futureRecord.rows).toEqual([{
        data: { [fieldId]: 'live-05000' },
        version: 2,
        restore_events: 0,
      }])
      const job = await readRecoveryArchiveRestoreJobStatus(transaction, {
        ...restoreRequestIdentity(fixture),
        jobId: accepted.id,
        recheckAuthority: async () => true,
      })
      expect(job).toMatchObject({
        state: 'applying',
        completedCount: String(committedBeforeRestart),
        totalCount: '5001',
      })
      if (!resumeAfterCrash) return

      const crashEvidence = await q(
        `SELECT job.completed_count::text AS completed_count,
                sheet.recovery_writer_state IS NOT NULL AS writer_blocked,
                (SELECT count(*)::int FROM public.meta_recovery_archive_job_chunks c
                  WHERE c.job_id=job.id AND c.state='committed') AS committed_chunks,
                (SELECT count(*)::int FROM public.meta_record_revisions r
                  WHERE r.sheet_id=job.sheet_id AND r.source='restore') AS restore_events
           FROM public.meta_recovery_archive_jobs job
           JOIN public.meta_sheets sheet ON sheet.id=job.sheet_id WHERE job.id=$1::uuid`,
        [accepted.id],
      )
      expect(crashEvidence.rows).toEqual([{
        completed_count: String(committedBeforeRestart),
        writer_blocked: true,
        committed_chunks: committedBeforeRestart,
        restore_events: committedBeforeRestart,
      }])

      // The first worker has durably committed chunk 0, renews once, and then disappears without
      // pause/finalize in the original simulation. Killed processes retain their original real deadline.
      let resumedClaim: RecoveryArchiveRestoreJobWorkerClaim | undefined
      if (crashedSnapshot) {
        const lease = await q(
          `SELECT lease_until, lease_until > clock_timestamp() AS lease_live,
                  worker_owner_id, worker_fence::text AS worker_fence
             FROM public.meta_recovery_archive_jobs WHERE id=$1::uuid`,
          [accepted.id],
        )
        expect(lease.rows).toEqual([{
          lease_until: new Date(crashedSnapshot.leaseUntil),
          lease_live: true,
          worker_owner_id: crashedSnapshot.workerOwnerId,
          worker_fence: crashedSnapshot.workerFence,
        }])
        const prematureCandidate = await selectRecoveryArchiveRestoreJobCandidate(transaction)
        expect(prematureCandidate?.jobId).not.toBe(accepted.id)
        await waitUntil((lease.rows[0] as { lease_until: Date }).lease_until.toISOString(), 45_000)
        // A serialized observation is never a process-local branded write authority.
        const serializedClaim = crashedSnapshot as RecoveryArchiveRestoreJobWorkerClaim
        await expect(readRecoveryArchiveRestoreWorkerBinding(q, serializedClaim)).rejects.toEqual(
          new RecoveryArchiveRestoreJobError('RECOVERY_ARCHIVE_RESTORE_JOB_INVALID_INPUT'),
        )
        await expect(executeChunk(serializedClaim)).rejects.toEqual(
          new RecoveryArchiveRestoreJobError('RECOVERY_ARCHIVE_RESTORE_JOB_INVALID_INPUT'),
        )
      } else {
        const crashedClaim = await renewRecoveryArchiveRestoreJobLease(transaction, firstClaim!, {
          leaseUntil: await databaseFuture(1_000),
        })
        expect(crashedClaim.blockFence).toBe(firstClaim!.blockFence)
        expect(crashedClaim.workerFence).toBe(firstClaim!.workerFence)
        await waitUntil(crashedClaim.leaseUntil)
        const resumedCandidate = await selectRecoveryArchiveRestoreJobCandidate(transaction)
        expect(resumedCandidate).toMatchObject({ jobId: accepted.id, blockFence: crashedClaim.blockFence })
        resumedClaim = await claimRecoveryArchiveRestoreJob(transaction, resumedCandidate!, {
          workerOwnerId: `${PREFIX}_composed_async_worker_reclaimer`, leaseUntil: future(240_000),
        })
        expect(resumedClaim.blockFence).toBe(crashedClaim.blockFence)
        expect(resumedClaim.workerFence).toBe((BigInt(crashedClaim.workerFence) + 1n).toString())
        await expect(readRecoveryArchiveRestoreWorkerBinding(q, crashedClaim)).rejects.toEqual(
          new RecoveryArchiveRestoreJobError('RECOVERY_ARCHIVE_RESTORE_JOB_LEASE_LOST'),
        )
        await expect(executeChunk(crashedClaim)).rejects.toEqual(
          new RecoveryArchiveRestoreJobError('RECOVERY_ARCHIVE_RESTORE_JOB_LEASE_LOST'),
        )
      }
      const staleAttemptEvidence = await q(
        `SELECT job.completed_count::text AS completed_count,
                (SELECT count(*)::int
                   FROM public.meta_recovery_archive_job_chunks chunk_row
                  WHERE chunk_row.job_id=job.id AND chunk_row.state='committed') AS committed_chunks,
                (SELECT count(*)::int
                   FROM public.meta_record_revisions revision_row
                  WHERE revision_row.sheet_id=job.sheet_id AND revision_row.source='restore') AS restore_events
           FROM public.meta_recovery_archive_jobs job
          WHERE job.id=$1::uuid`,
        [accepted.id],
      )
      expect(staleAttemptEvidence.rows).toEqual([{
        completed_count: String(committedBeforeRestart),
        committed_chunks: committedBeforeRestart,
        restore_events: committedBeforeRestart,
      }])

      let terminal: { state: string; completedCount: string }
      if (processBoundary) {
        const resumed = await runArchiveProcessWorker({
          phase: 'finish', keyId: fixture.keyId, keyMaterial, jobId: accepted.id, priorClaim: crashedSnapshot, local,
        }, provider)
        if (resumed.kind !== 'done') throw new Error('archive_process_completion_missing')
        expect(resumed.pid).not.toBe(crashedPid)
        expect(resumed.claim.blockFence).toBe(crashedSnapshot!.blockFence)
        expect(resumed.claim.workerFence).toBe((BigInt(crashedSnapshot!.workerFence) + 1n).toString())
        expect(resumed.outcome).toEqual({
          kind: 'completed', swept: 0, chunks: committedBeforeRestart === 0 ? 2 : 1,
        })
        expect(resumed.lifecycle).toEqual(['started', 'drained'])
        terminal = resumed.terminal
      } else {
        await expect(executeChunk(resumedClaim!)).resolves.toEqual({
          kind: 'committed', chunkIndex: 1, completedCount: '5001',
        })
        await expect(executeChunk(resumedClaim!)).resolves.toEqual({ kind: 'no_pending_chunk' })
        terminal = await finalizeRecoveryArchiveRestoreJob(transaction, resumedClaim!, { replayHorizonMs: 0 })
      }
      expect(terminal).toMatchObject({ state: 'done', completedCount: '5001' })
      const formulaId = `${fieldId}_after_restart_formula`
      if (processBoundary) {
        await q(`INSERT INTO meta_fields (id,sheet_id,name,type,property,"order")
          VALUES ($1,$2,'Derived after restart','formula',$3::jsonb,2)`,
        [formulaId, fixture.sheetId, JSON.stringify({ expression: `={${fieldId}}` })])
        await q('UPDATE meta_records SET data=data || $2::jsonb WHERE id=$1',
          [recordIds[0], JSON.stringify({ [formulaId]: 'stale-derived-value' })])
        await q('UPDATE users SET is_active=FALSE WHERE id=$1', [fixture.actorId])
        const denied = await runArchiveProcessWorker({
          phase: 'drain', drainTicks: 1, keyId: fixture.keyId, keyMaterial, jobId: accepted.id, local,
        }, provider)
        expect(denied).toMatchObject({ kind: 'drained', attempts: 1, completed: 0, batches: [0], tickAttempts: [1],
          lifecycle: ['started', 'drained'], ticks: [{ kind: 'idle', swept: 0, chunks: 0 }] })
        if (denied.kind !== 'drained') throw new Error('archive_process_denied_drain_missing')
        // The inactive actor is declined; a lock-contention refusal can only pre-empt that check, never complete.
        expect(denied.refusals).toHaveLength(1)
        expect(['declined', ...DERIVED_CONTENTION_REFUSALS]).toContain(denied.refusals[0])
        expect((await q('SELECT data FROM meta_records WHERE id=$1', [recordIds[0]])).rows[0].data[formulaId])
          .toBe('stale-derived-value')
        expect((await q(`SELECT count(*)::int AS pending FROM meta_recovery_archive_derived_effects
          WHERE job_id=$1 AND completed_at IS NULL`, [accepted.id])).rows)
          .toEqual([{ pending: 5001 }])
        await q('UPDATE users SET is_active=TRUE WHERE id=$1', [fixture.actorId])
      }
      if (processBoundary) {
        const contendAt = contendDerivedAuthority ? DERIVED_CONTENDED_ATTEMPT : undefined
        const drained = await runArchiveProcessWorker({
          phase: 'drain', drainTicks: 200, drainUntilIdle: true, contendAuthorityAtAttempt: contendAt,
          keyId: fixture.keyId, keyMaterial, jobId: accepted.id, local,
        }, provider)
        expect(drained).toMatchObject({ kind: 'drained', lifecycle: ['started', 'drained'] })
        if (drained.kind !== 'drained') throw new Error('archive_process_drain_missing')
        expectExactDerivedDrain(drained, 5001, contendAt)
        await expect(consumeRecoveryArchiveDerivedEffect(transaction, processDerived)).resolves.toBe('idle')
        expect(processDerived).not.toHaveBeenCalled()
        expect((await q('SELECT data FROM meta_records WHERE id=$1', [recordIds[0]])).rows[0].data[formulaId])
          .toBe('archived-00000')
        expect((await q(`SELECT count(*)::int AS total,
          count(*) FILTER (WHERE completed_at IS NOT NULL)::int AS completed
          FROM meta_recovery_archive_derived_effects WHERE job_id=$1`, [accepted.id])).rows)
          .toEqual([{ total: 5001, completed: 5001 }])
        // Every restored record carries its recomputed derived value: a refused attempt was retried, not lost.
        expect((await q(`SELECT count(*)::int AS records,
          count(*) FILTER (WHERE data->>$2::text = data->>$3::text AND data->>$3::text LIKE 'archived-%')::int AS materialized
          FROM meta_records WHERE sheet_id=$1`, [fixture.sheetId, formulaId, fieldId])).rows)
          .toEqual([{ records: 5001, materialized: 5001 }])
      } else {
        await expect(consumeRecoveryArchiveDerivedEffect(transaction, processDerived)).resolves.toBe('completed')
        expect(processDerived).toHaveBeenCalledTimes(1)
        expect(processDerived.mock.calls[0]?.[0]).toMatchObject({
          identity: { jobId: accepted.id, sheetId: fixture.sheetId, actorId: fixture.actorId },
        })
      }

      const terminalEvidence = await q(
        `SELECT job.state, job.completed_count::text AS completed_count,
                sheet.recovery_writer_state,
                terminal.operation_kind, terminal.component_count,
                (SELECT count(*)::int
                   FROM public.meta_recovery_archive_job_chunks chunk_row
                  WHERE chunk_row.job_id=job.id AND chunk_row.state='committed') AS committed_chunks,
                (SELECT coalesce(sum(chunk_row.committed_count), 0)::text
                   FROM public.meta_recovery_archive_job_chunks chunk_row
                  WHERE chunk_row.job_id=job.id) AS committed_total
           FROM public.meta_recovery_archive_jobs job
           JOIN public.meta_sheets sheet ON sheet.id=job.sheet_id
           JOIN public.meta_record_history_operations terminal
             ON terminal.sheet_id=job.sheet_id
            AND terminal.operation_id=job.terminal_operation_id
          WHERE job.id=$1::uuid`,
        [accepted.id],
      )
      expect(terminalEvidence.rows).toEqual([{
        state: 'done',
        completed_count: '5001',
        recovery_writer_state: null,
        operation_kind: 'restore_aggregate',
        component_count: 2,
        committed_chunks: 2,
        committed_total: '5001',
      }])

      const exactOnce = await q(
        `WITH expected(record_id) AS (
           SELECT unnest($2::text[])
         ), restore_counts AS (
           SELECT expected.record_id, count(revision_row.id)::int AS restore_events
             FROM expected
             LEFT JOIN public.meta_record_revisions revision_row
               ON revision_row.sheet_id=$1
              AND revision_row.record_id=expected.record_id
              AND revision_row.source='restore'
            GROUP BY expected.record_id
         )
         SELECT count(*)::int AS expected_records,
                count(*) FILTER (WHERE restore_events=1)::int AS exactly_once_records,
                min(restore_events)::int AS min_restore_events,
                max(restore_events)::int AS max_restore_events,
                (SELECT count(*)::int
                   FROM public.meta_record_revisions revision_row
                  WHERE revision_row.sheet_id=$1 AND revision_row.source='restore') AS total_restore_events
           FROM restore_counts`,
        [fixture.sheetId, recordIds],
      )
      expect(exactOnce.rows).toEqual([{
        expected_records: 5001,
        exactly_once_records: 5001,
        min_restore_events: 1,
        max_restore_events: 1,
        total_restore_events: 5001,
      }])
      const lastRecord = await q(
        `SELECT data, version
           FROM public.meta_records
          WHERE sheet_id=$1 AND id=$2`,
        [fixture.sheetId, recordIds[5000]],
      )
      expect(lastRecord.rows).toEqual([{
        data: { [fieldId]: 'archived-05000', ...(processBoundary ? { [formulaId]: 'archived-05000' } : {}) },
        version: 3,
      }])
    } finally {
      localWriter?.lock()
      localSecret?.fill(0)
      if (derivedJobId) {
        await q('DELETE FROM public.meta_recovery_archive_derived_effects WHERE job_id=$1', [derivedJobId])
      }
      for (const { table, trigger, restore } of authorityTriggerStates) {
        await q(`ALTER TABLE ${table} ${restore} TRIGGER ${trigger}`)
      }
      await rm(root, { recursive: true, force: true })
    }
  }, 240_000)

  test('applies only one frozen whole-sheet chunk through the real L8 kernel after canonical prelocks', async () => {
    const fixture = await seedVerifiedArchive('async_l8_chunk')
    const fieldId = `${fixture.sheetId}_field`
    const recordId = `${fixture.sheetId}_record`
    const futureChunkRecordId = `${fixture.sheetId}_future_chunk_record`
    const liveData = { [fieldId]: 'live' }
    const targetData = { [fieldId]: 'archived' }
    const futureChunkLiveData = { [fieldId]: 'future_live' }
    const futureChunkTargetData = { [fieldId]: 'future_archived' }
    await q(
      `INSERT INTO public.meta_fields (id, sheet_id, name, type, property, "order")
       VALUES ($1, $2, 'Value', 'string', '{}'::jsonb, 1)`,
      [fieldId, fixture.sheetId],
    )
    await q(
      `INSERT INTO public.meta_records (id, sheet_id, data, version, created_by, modified_by)
       VALUES
         ($1, $3, $4::jsonb, 2, $6, $6),
         ($2, $3, $5::jsonb, 2, $6, $6)`,
      [
        recordId,
        futureChunkRecordId,
        fixture.sheetId,
        JSON.stringify(liveData),
        JSON.stringify(futureChunkLiveData),
        fixture.actorId,
      ],
    )

    const chunkAnchorHash = hashAnchorRecoveryScope([
      { recordId, exists: true, version: 1 },
    ])
    const planScopeHash = hashAnchorRecoveryScope([
      { recordId, exists: true, version: 1 },
      { recordId: futureChunkRecordId, exists: true, version: 1 },
    ])
    const initialLiveSetHash = hashExactAnchorLiveSet([
      { recordId, version: 2 },
      { recordId: futureChunkRecordId, version: 2 },
    ], [])
    const finalLiveSetHash = hashExactAnchorLiveSet([
      { recordId, version: 3 },
      { recordId: futureChunkRecordId, version: 2 },
    ], [])
    const schemaHash = hashExactAnchorSchema([{ id: fieldId, type: 'string', property: {} }])
    const authorizedScopeHash = hashRecoveryAuthorizationScope({
      sheetId: fixture.sheetId,
      actorId: fixture.actorId,
    })
    const plan = compileAsyncL8Plan(fixture, planScopeHash, 'whole_sheet')
    const token = mintExactArchiveRecoveryIdentity({
      sheetId: fixture.sheetId,
      anchorOperationId: fixture.anchorOperationId,
      anchorSeq: fixture.anchorSeq,
      checkpointId: fixture.checkpointId,
      scopeHash: planScopeHash,
      liveSetHash: initialLiveSetHash,
      schemaHash,
      actorId: fixture.actorId,
      mode: 'revert',
      authorizedScopeHash,
      archiveGenerationId: fixture.generationId,
      archiveRootHash: fixture.rootHash,
      archiveSourceVectorHash: fixture.sourceVectorHash,
      archiveKeyId: fixture.keyId,
      archivePlanHash: plan.planHash,
      archivePlanObject: {
        objectId: plan.planObjectId,
        version: plan.planObjectVersion,
        sha256: plan.planObjectSha256,
        size: plan.planObjectSize,
        expiresAt: plan.planObjectExpiresAt,
      },
      scopeKind: 'whole_sheet',
    }, '10m')
    await preparePlan(fixture, plan, token)
    const accepted = await acceptRecoveryArchiveRestoreJob(transaction, {
      token,
      plan,
      identity: restoreRequestIdentity(fixture),
      resumeDeadline: future(120_000),
      recheckAuthority: async () => true,
    })
    const candidate = await selectRecoveryArchiveRestoreJobCandidate(transaction)
    expect(candidate?.jobId).toBe(accepted.id)
    const claim = await claimRecoveryArchiveRestoreJob(transaction, candidate!, {
      workerOwnerId: `${PREFIX}_async_l8_worker`,
      leaseUntil: future(90_000),
    })
    await expect(readRecoveryArchiveRestoreWorkerBinding(q, claim)).resolves.toEqual({
      jobId: accepted.id,
      workspaceId: fixture.workspaceId,
      baseId: fixture.baseId,
      sheetId: fixture.sheetId,
      actorId: fixture.actorId,
      recoveryMode: 'revert',
      scopeKind: 'whole_sheet',
      scopeHash: plan.scopeHash,
      archiveGenerationId: fixture.generationId,
      archiveRootHash: fixture.rootHash,
      sourceVectorHash: fixture.sourceVectorHash,
      keyId: fixture.keyId,
      planHash: plan.planHash,
      planObjectId: plan.planObjectId,
      planObjectVersion: plan.planObjectVersion,
      planObjectSha256: plan.planObjectSha256,
      planObjectSize: plan.planObjectSize,
      planObjectExpiresAt: plan.planObjectExpiresAt,
    })
    await expect(runRecoveryArchiveRestoreChunk(transaction, claim, {
      facadeLease: {} as never,
      read: q,
      materialize: async (expected) => ({
        ...expected,
        payload: Object.freeze({ authenticated: false }),
      }),
      prelock: async () => undefined,
      recheckAuthority: async () => true,
      apply: async () => ({
        operationId: randomUUID(),
        endpointSeq: '1',
        eventCount: 1,
        committedCount: '1',
      }) as unknown as MaterializedArchiveAsyncChunkReceipt,
    })).rejects.toEqual(new RecoveryArchiveRestoreJobError(
      'RECOVERY_ARCHIVE_RESTORE_JOB_INVALID_INPUT',
    ))
    const targetRecords = new Map([
      [recordId, { recordId, exists: true, data: targetData, version: 1 }],
      [futureChunkRecordId, {
        recordId: futureChunkRecordId,
        exists: true,
        data: futureChunkTargetData,
        version: 1,
      }],
    ])
    const applyKernel = async (
      query: RecoveryArchiveRestoreJobQuery,
      fenceLease: MaterializedArchiveAsyncFenceLease,
      executionLease: RecoveryArchiveRestoreChunkExecutionLease,
      chunkIndex: number,
      override?: {
        expectedVersion?: number
        expectedFinalLiveSetHash?: string
        probeExecutionLeaseReuse?: boolean
      },
    ) => applyMaterializedExactArchiveRecoveryAsyncChunkInternal(
      query,
      {
        sheetId: fixture.sheetId,
        actorId: fixture.actorId,
        preliminaryFullRead: async () => true,
        stabilizeAuthorization: async () => 'ready',
        finalLockedFullRead: async () => true,
        evaluatePlanAuthorization: async () => true,
      },
      {
        fenceLease,
        executionLease,
        workspaceId: fixture.workspaceId,
        baseId: fixture.baseId,
        jobId: accepted.id,
        blockFence: claim.blockFence,
        workerOwnerId: claim.workerOwnerId,
        workerFence: claim.workerFence,
        leaseUntil: claim.leaseUntil,
        recoveryMode: 'revert',
        scopeKind: 'whole_sheet',
        planScopeHash: plan.scopeHash,
        planHash: plan.planHash,
        archiveGenerationId: fixture.generationId,
        archiveRootHash: fixture.rootHash,
        archiveSourceVectorHash: fixture.sourceVectorHash,
        archiveKeyId: fixture.keyId,
        anchorOperationId: fixture.anchorOperationId,
        anchorSeq: fixture.anchorSeq,
        checkpointId: fixture.checkpointId,
        authorizedScopeHash,
        targetRecords,
        targetLinks: [],
        selectedFieldIds: [],
        chunk: {
          chunkIndex,
          expectedAnchorScopeHash: chunkAnchorHash,
          expectedLiveSetHash: initialLiveSetHash,
          expectedFinalLiveSetHash: override?.expectedFinalLiveSetHash ?? finalLiveSetHash,
          schemaHash,
          operations: [{
            kind: 'revert',
            recordId,
            expectedVersion: override?.expectedVersion ?? 2,
            changedFieldIds: [fieldId],
          }],
        },
      },
    )
    const directCall = await transaction(async (query) => applyKernel(
      query,
      await acquireMaterializedArchiveAsyncFencesInternal(query, fixture.sheetId),
      {} as RecoveryArchiveRestoreChunkExecutionLease,
      0,
    ))
    expect(directCall).toEqual({ ok: false, reason: 'recovery-trust-required' })
    const executeChunk = async (override?: {
      expectedVersion?: number
      expectedFinalLiveSetHash?: string
      probeExecutionLeaseReuse?: boolean
    }, chunkTransaction: RecoveryArchiveRestoreJobTransaction = transaction) => {
      let fenceLease: MaterializedArchiveAsyncFenceLease | undefined
      const runL8Chunk = recoveryArchiveRestoreJobTestHooks?.runL8Chunk
      if (!runL8Chunk) throw new Error('recovery_archive_restore_l8_test_hook_missing')
      return runL8Chunk(chunkTransaction, claim, {
        read: q,
        materialize: async (expected) => ({
          ...expected,
          payload: Object.freeze({ authenticated: true }),
        }),
        prelock: async (query) => {
          fenceLease = await acquireMaterializedArchiveAsyncFencesInternal(query, fixture.sheetId)
        },
        recheckAuthority: async () => true,
        apply: async (query, context) => {
          if (!fenceLease) throw new Error('async_l8_fence_lease_missing')
          const applied = await applyKernel(
            query,
            fenceLease,
            context.executionLease,
            context.chunkIndex,
            override,
          )
          if (!applied.ok) throw new Error(applied.reason)
          if (override?.probeExecutionLeaseReuse) {
            await expect(applyKernel(
              query,
              fenceLease,
              context.executionLease,
              context.chunkIndex,
              override,
            )).resolves.toEqual({ ok: false, reason: 'recovery-trust-required' })
          }
          return applied.receipt
        },
      })
    }

    await expect(executeChunk({ expectedVersion: 3 })).rejects.toThrow('preview-drift')
    await expect(executeChunk({
      expectedFinalLiveSetHash: sha(`${fixture.sheetId}|wrong_final_live_set`),
    })).rejects.toThrow('preview-drift')
    const rolledBack = await q(
      `SELECT record_row.data, record_row.version,
              chunk_row.state, job_row.completed_count::text AS completed_count,
              (SELECT count(*)::int
                 FROM public.meta_record_revisions revision_row
                WHERE revision_row.sheet_id=$2 AND revision_row.source='restore') AS restore_events
         FROM public.meta_records record_row
         JOIN public.meta_recovery_archive_job_chunks chunk_row
           ON chunk_row.job_id=$3::uuid AND chunk_row.chunk_index=0
         JOIN public.meta_recovery_archive_jobs job_row ON job_row.id=chunk_row.job_id
        WHERE record_row.id=$1 AND record_row.sheet_id=$2`,
      [recordId, fixture.sheetId, accepted.id],
    )
    expect(rolledBack.rows).toEqual([{
      data: liveData,
      version: 2,
      state: 'pending',
      completed_count: '0',
      restore_events: 0,
    }])

    const sqlOrder: string[] = []
    const tracedTransaction: RecoveryArchiveRestoreJobTransaction = async (work) => {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const result = await work(async (text, values) => {
          sqlOrder.push(text.replace(/\s+/g, ' ').trim())
          const queryResult = await client.query(text, values)
          return queryResult as QueryResult
        })
        await client.query('COMMIT')
        return result
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {})
        throw error
      } finally {
        client.release()
      }
    }
    const result = await executeChunk({ probeExecutionLeaseReuse: true }, tracedTransaction)
    expect(result).toEqual({ kind: 'committed', chunkIndex: 0, completedCount: '1' })

    const canonicalFenceIndex = sqlOrder.findIndex(
      (statement) => statement === 'SELECT pg_advisory_xact_lock(hashtext($1))',
    )
    const writerBlockPreludeIndex = sqlOrder.findIndex(
      (statement) => statement.includes("current_setting('transaction_isolation') AS isolation"),
    )
    const archiveKeyLockIndex = sqlOrder.findIndex(
      (statement) => statement.includes('FROM public.meta_recovery_archive_keys') &&
        statement.includes('FOR UPDATE'),
    )
    const archiveGenerationLockIndexes = sqlOrder.flatMap((statement, index) =>
      statement.includes('public.meta_recovery_archives') && statement.includes('FOR UPDATE')
        ? [index]
        : [],
    )
    const archiveGenerationLockIndex = archiveGenerationLockIndexes[0] ?? -1
    const jobLockIndex = sqlOrder.findIndex(
      (statement) => statement.includes('FROM public.meta_recovery_archive_jobs') &&
        statement.includes('FOR UPDATE'),
    )
    const chunkLockIndex = sqlOrder.findIndex(
      (statement) => statement.includes('FROM public.meta_recovery_archive_job_chunks') &&
        statement.includes('FOR UPDATE'),
    )
    expect([
      canonicalFenceIndex,
      writerBlockPreludeIndex,
      archiveKeyLockIndex,
      archiveGenerationLockIndex,
      jobLockIndex,
      chunkLockIndex,
    ].every((index) => index >= 0)).toBe(true)
    expect(canonicalFenceIndex).toBeLessThan(writerBlockPreludeIndex)
    expect(writerBlockPreludeIndex).toBeLessThan(archiveKeyLockIndex)
    expect(archiveKeyLockIndex).toBeLessThan(archiveGenerationLockIndex)
    expect(archiveGenerationLockIndex).toBeLessThan(jobLockIndex)
    expect(jobLockIndex).toBeLessThan(chunkLockIndex)
    expect(archiveGenerationLockIndexes).toEqual([archiveGenerationLockIndex])

    const evidence = await q(
      `SELECT record_row.data, record_row.version,
              chunk_row.operation_id::text AS chunk_operation_id,
              chunk_row.endpoint_seq::text AS chunk_endpoint_seq,
              operation_row.operation_kind,
              operation_row.event_count,
              count(revision_row.id)::int AS revision_count
         FROM public.meta_records record_row
         JOIN public.meta_recovery_archive_job_chunks chunk_row
           ON chunk_row.job_id=$3::uuid AND chunk_row.chunk_index=0
         JOIN public.meta_record_history_operations operation_row
           ON operation_row.sheet_id=chunk_row.sheet_id
          AND operation_row.operation_id=chunk_row.operation_id
         JOIN public.meta_record_revisions revision_row
           ON revision_row.sheet_id=operation_row.sheet_id
          AND revision_row.operation_id=operation_row.operation_id
        WHERE record_row.id=$1 AND record_row.sheet_id=$2
        GROUP BY record_row.data, record_row.version,
                 chunk_row.operation_id, chunk_row.endpoint_seq,
                 operation_row.operation_kind, operation_row.event_count`,
      [recordId, fixture.sheetId, accepted.id],
    )
    expect(evidence.rows).toEqual([expect.objectContaining({
      data: targetData,
      version: 3,
      operation_kind: 'restore_chunk',
      event_count: 1,
      revision_count: 1,
    })])
    expect((evidence.rows[0] as Record<string, unknown>).chunk_operation_id).toMatch(
      /^[0-9a-f-]{36}$/,
    )
    expect((evidence.rows[0] as Record<string, unknown>).chunk_endpoint_seq).toMatch(/^[1-9][0-9]*$/)

    const futureChunkEvidence = await q(
      `SELECT record_row.data, record_row.version,
              count(revision_row.id)::int AS restore_events
         FROM public.meta_records record_row
         LEFT JOIN public.meta_record_revisions revision_row
           ON revision_row.sheet_id=record_row.sheet_id
          AND revision_row.record_id=record_row.id
          AND revision_row.source='restore'
        WHERE record_row.id=$1 AND record_row.sheet_id=$2
        GROUP BY record_row.data, record_row.version`,
      [futureChunkRecordId, fixture.sheetId],
    )
    expect(futureChunkEvidence.rows).toEqual([{
      data: futureChunkLiveData,
      version: 2,
      restore_events: 0,
    }])
  })

  test('refuses renewal when the database lease expires after its locked read', async () => {
    const fixture = await seedVerifiedArchive('lease_renewal_boundary')
    const plan = compilePlan(fixture)
    const token = mintToken(fixture, plan)
    await preparePlan(fixture, plan, token)
    const accepted = await acceptRecoveryArchiveRestoreJob(transaction, {
      token, plan, identity: restoreRequestIdentity(fixture),
      resumeDeadline: await databaseFuture(120_000), recheckAuthority: async () => true,
    })
    const candidate = await selectRecoveryArchiveRestoreJobCandidate(transaction)
    const claim = await claimRecoveryArchiveRestoreJob(transaction, candidate!, {
      workerOwnerId: `${PREFIX}_renewal_boundary_worker`, leaseUntil: await databaseFuture(10_000),
    })
    const readLease = () => q(`SELECT row_version::text, lease_until::text, worker_owner_id, worker_fence::text
      FROM public.meta_recovery_archive_jobs WHERE id=$1::uuid`, [accepted.id])
    const before = (await readLease()).rows
    let observedLiveRead = false
    let renewalUpdateIssued = false
    const delayedTransaction: RecoveryArchiveRestoreJobTransaction = work => transaction(query => work(async (sql, params) => {
      if (sql.includes('SET lease_until = $2::timestamptz')) renewalUpdateIssued = true
      const result = await query(sql, params)
      if (sql.includes('FROM public.meta_recovery_archive_jobs') && sql.includes('AS lease_live')) {
        expect(result.rows).toHaveLength(1)
        expect((result.rows[0] as { lease_live: boolean }).lease_live).toBe(true)
        observedLiveRead = true
        // Only database time advances; no persisted lease/deadline is rewritten.
        await query(`SELECT pg_sleep(GREATEST(0,
          EXTRACT(EPOCH FROM ($1::timestamptz-clock_timestamp())))::double precision + 0.01)`, [claim.leaseUntil])
      }
      return result
    }))
    try {
      await expect(renewRecoveryArchiveRestoreJobLease(delayedTransaction, claim, {
        leaseUntil: await databaseFuture(60_000),
      })).rejects.toEqual(new RecoveryArchiveRestoreJobError('RECOVERY_ARCHIVE_RESTORE_JOB_LEASE_LOST'))
      expect(observedLiveRead).toBe(true)
      expect(renewalUpdateIssued).toBe(true)
      expect((await readLease()).rows).toEqual(before)
    } finally {
      await expect(cancelRecoveryArchiveRestoreJob(transaction, {
        ...restoreRequestIdentity(fixture), jobId: accepted.id,
        replayHorizonMs: 0, recheckAuthority: async () => true,
      })).resolves.toMatchObject({ state: 'cancelled_zero_write', completedCount: '0' })
    }
  }, 30_000)

  test('bounds renewal by the immutable deadline and lets only one concurrent lease CAS win', async () => {
    const fixture = await seedVerifiedArchive('lease_renewal')
    const plan = compilePlan(fixture)
    const token = mintToken(fixture, plan)
    await preparePlan(fixture, plan, token)
    const accepted = await acceptRecoveryArchiveRestoreJob(transaction, {
      token,
      plan,
      identity: restoreRequestIdentity(fixture),
      resumeDeadline: future(120_000),
      recheckAuthority: async () => true,
    })
    const candidate = await selectRecoveryArchiveRestoreJobCandidate(transaction)
    const firstClaim = await claimRecoveryArchiveRestoreJob(transaction, candidate!, {
      workerOwnerId: `${PREFIX}_renewal_worker`,
      leaseUntil: future(30_000),
    })
    await expect(renewRecoveryArchiveRestoreJobLease(transaction, firstClaim, {
      leaseUntil: new Date(Date.parse(firstClaim.resumeDeadline) + 1_000).toISOString(),
    })).rejects.toEqual(
      new RecoveryArchiveRestoreJobError('RECOVERY_ARCHIVE_RESTORE_JOB_INVALID_INPUT'),
    )

    const renewals = await Promise.allSettled([
      renewRecoveryArchiveRestoreJobLease(transaction, firstClaim, {
        leaseUntil: future(60_000),
      }),
      renewRecoveryArchiveRestoreJobLease(transaction, firstClaim, {
        leaseUntil: future(70_000),
      }),
    ])
    const fulfilled = renewals.filter(
      (result): result is PromiseFulfilledResult<RecoveryArchiveRestoreJobWorkerClaim> =>
        result.status === 'fulfilled',
    )
    const rejected = renewals.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    )
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0]?.reason).toEqual(
      new RecoveryArchiveRestoreJobError('RECOVERY_ARCHIVE_RESTORE_JOB_LEASE_LOST'),
    )
    const renewedClaim = fulfilled[0]!.value

    expect(renewedClaim).toMatchObject({
      jobId: accepted.id,
      workerOwnerId: `${PREFIX}_renewal_worker`,
      workerFence: firstClaim.workerFence,
      resumeDeadline: firstClaim.resumeDeadline,
    })
    expect(renewedClaim.leaseUntil).not.toBe(firstClaim.leaseUntil)
    await expect(readRecoveryArchiveRestoreWorkerBinding(q, firstClaim)).rejects.toEqual(
      new RecoveryArchiveRestoreJobError('RECOVERY_ARCHIVE_RESTORE_JOB_INVALID_INPUT'),
    )
    await expect(readRecoveryArchiveRestoreWorkerBinding(q, renewedClaim)).resolves.toMatchObject({
      jobId: accepted.id,
      sheetId: fixture.sheetId,
    })
    await expect(abandonRecoveryArchiveRestoreJob(transaction, renewedClaim, {
      replayHorizonMs: 0,
    })).resolves.toMatchObject({
      state: 'abandoned_partial',
      completedCount: '0',
    })
  })

  test('drives a real durable job through two chunk receipts and aggregate finalization', async () => {
    const fixture = await seedVerifiedArchive('worker_loop')
    const plan = compilePlan(fixture)
    const token = mintToken(fixture, plan)
    await preparePlan(fixture, plan, token)
    const accepted = await acceptRecoveryArchiveRestoreJob(transaction, {
      token,
      plan,
      identity: restoreRequestIdentity(fixture),
      resumeDeadline: future(120_000),
      recheckAuthority: async () => true,
    })
    const applied: number[] = []
    const worker = createRecoveryArchiveRestoreWorkerFromOperations({
      sweepExpired: () => sweepExpiredRecoveryArchiveRestoreJobs(transaction, {
        replayHorizonMs: 0,
        limit: 10,
      }),
      select: () => selectRecoveryArchiveRestoreJobCandidate(transaction),
      claim: (selected, leaseUntil) => claimRecoveryArchiveRestoreJob(transaction, selected, {
        workerOwnerId: `${PREFIX}_loop_worker`,
        leaseUntil,
      }),
      renew: (workerClaim, leaseUntil) => renewRecoveryArchiveRestoreJobLease(
        transaction,
        workerClaim,
        { leaseUntil },
      ),
      executeChunk: (workerClaim) => runOneChunk(workerClaim, applied),
      finalize: (workerClaim) => finalizeRecoveryArchiveRestoreJob(transaction, workerClaim, {
        replayHorizonMs: 0,
      }),
      pause: (workerClaim) => pauseRecoveryArchiveRestoreJob(transaction, workerClaim),
      abandon: (workerClaim) => abandonRecoveryArchiveRestoreJob(transaction, workerClaim, {
        replayHorizonMs: 0,
      }),
    }, {
      leaseMs: 60_000,
      maxChunksPerRun: 10,
    })

    await expect(worker.runOnce()).resolves.toEqual({
      kind: 'completed',
      swept: 0,
      chunks: 2,
    })
    expect(applied).toEqual([0, 1])
    await expect(readRecoveryArchiveRestoreJobStatus(transaction, {
      ...restoreRequestIdentity(fixture),
      jobId: accepted.id,
      recheckAuthority: async () => true,
    })).resolves.toMatchObject({
      state: 'done',
      completedCount: '5001',
      totalCount: '5001',
      terminalOperationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    })
    const writer = await q(
      `SELECT recovery_writer_state, recovery_writer_owner_kind
         FROM public.meta_sheets
        WHERE id=$1`,
      [fixture.sheetId],
    )
    expect(writer.rows).toEqual([{
      recovery_writer_state: null,
      recovery_writer_owner_kind: null,
    }])
  })

  test('accepts, applies two chunks, seals one exact aggregate, and releases the writer block', async () => {
    const fixture = await seedVerifiedArchive('complete')
    const plan = compilePlan(fixture)
    const token = mintToken(fixture, plan)
    await preparePlan(fixture, plan, token)
    const accepted = await acceptRecoveryArchiveRestoreJob(transaction, {
      token,
      plan,
      identity: restoreRequestIdentity(fixture),
      resumeDeadline: future(60_000),
      recheckAuthority: async () => true,
    })
    expect(accepted).toMatchObject({ state: 'planned', totalCount: '5001', completedCount: '0' })

    const candidate = await selectRecoveryArchiveRestoreJobCandidate(transaction)
    expect(candidate?.jobId).toBe(accepted.id)
    const claim = await claimRecoveryArchiveRestoreJob(transaction, candidate!, {
      workerOwnerId: `${PREFIX}_worker_1`,
      leaseUntil: future(45_000),
    })
    expect(claim.workerFence).toBe('1')

    const applied: number[] = []
    expect(await runOneChunk(claim, applied)).toMatchObject({
      kind: 'committed',
      chunkIndex: 0,
      completedCount: '5000',
    })
    expect(await runOneChunk(claim, applied)).toMatchObject({
      kind: 'committed',
      chunkIndex: 1,
      completedCount: '5001',
    })
    expect(applied).toEqual([0, 1])

    await expect(transaction(async (query) => {
      const chunks = await query(
        `SELECT operation_id::text AS operation_id, endpoint_seq::text AS endpoint_seq
           FROM public.meta_recovery_archive_job_chunks
          WHERE job_id=$1::uuid
          ORDER BY chunk_index`,
        [accepted.id],
      )
      const first = chunks.rows[0] as { operation_id: string; endpoint_seq: string }
      const foreignOperationId = randomUUID()
      const foreignEndpointSeq = await applyChunk(query, {
        sheetId: fixture.sheetId,
        actorId: fixture.actorId,
        operationId: foreignOperationId,
        chunkIndex: 99,
      })
      await sealDirectEventOperation(query, {
        sheetId: fixture.sheetId,
        operationId: foreignOperationId,
        endpointSeq: foreignEndpointSeq,
        eventCount: 1,
        operationKind: 'restore_chunk',
      })
      const badAggregateId = randomUUID()
      await sealRestoreAggregateOperation(query, {
        sheetId: fixture.sheetId,
        operationId: badAggregateId,
        endpointSeq: foreignEndpointSeq,
        members: [
          {
            ordinal: 1,
            childOperationId: first.operation_id,
            childEndpointSeq: first.endpoint_seq,
            childEventCount: 1,
          },
          {
            ordinal: 2,
            childOperationId: foreignOperationId,
            childEndpointSeq: foreignEndpointSeq,
            childEventCount: 1,
          },
        ],
      })
      await query(
        `UPDATE public.meta_recovery_archive_jobs
            SET state='done', worker_owner_id=NULL, lease_until=NULL,
                terminal_operation_id=$2::uuid, terminal_at=clock_timestamp(),
                row_version=row_version+1
          WHERE id=$1::uuid`,
        [accepted.id, badAggregateId],
      )
    })).rejects.toMatchObject({
      code: '55000',
      message: 'recovery_archive_job_terminal_membership_invalid',
    })

    const terminal = await finalizeRecoveryArchiveRestoreJob(transaction, claim, {
      replayHorizonMs: 0,
    })
    expect(terminal).toMatchObject({ state: 'done', completedCount: '5001' })
    expect(terminal.terminalOperationId).toMatch(/^[0-9a-f-]{36}$/)

    const evidence = await q(
      `SELECT job.state, job.completed_count::text,
              operation_row.operation_kind, operation_row.event_contract_version,
              operation_row.component_count, operation_row.event_count,
              (SELECT count(*)::int
                 FROM public.meta_record_history_operation_members member_row
                WHERE member_row.sheet_id=job.sheet_id
                  AND member_row.parent_operation_id=job.terminal_operation_id) AS member_count,
              sheet.recovery_writer_state,
              burn.burn_kind, burn.terminal_at IS NOT NULL AS burn_terminal,
              prepared.state AS prepared_state,
              prepared.accepted_job_id = job.id AS prepared_job_bound
         FROM public.meta_recovery_archive_jobs job
         JOIN public.meta_record_history_operations operation_row
           ON operation_row.sheet_id=job.sheet_id
          AND operation_row.operation_id=job.terminal_operation_id
         JOIN public.meta_sheets sheet ON sheet.id=job.sheet_id
         JOIN public.meta_recovery_token_burns burn ON burn.job_id=job.id
         JOIN public.meta_recovery_archive_restore_plans prepared
           ON prepared.token_sha256=job.token_sha256
        WHERE job.id=$1::uuid`,
      [accepted.id],
    )
    expect(evidence.rows[0]).toMatchObject({
      state: 'done',
      completed_count: '5001',
      operation_kind: 'restore_aggregate',
      event_contract_version: 2,
      component_count: 2,
      event_count: 2,
      member_count: 2,
      recovery_writer_state: null,
      burn_kind: 'async',
      burn_terminal: true,
      prepared_state: 'accepted',
      prepared_job_bound: true,
    })

    await expect(acceptRecoveryArchiveRestoreJob(transaction, {
      token,
      plan,
      identity: restoreRequestIdentity(fixture),
      resumeDeadline: future(60_000),
      recheckAuthority: async () => true,
    })).rejects.toEqual(new RecoveryArchiveRestoreJobError(
      'RECOVERY_ARCHIVE_RESTORE_JOB_TOKEN_REPLAYED',
    ))
  })

  test('recomputes the plan, binds the archive lifetime, and lets DB time reject an expired lease', async () => {
    const fixture = await seedVerifiedArchive('admission')
    const plan = compilePlan(fixture)
    const token = mintToken(fixture, plan)
    await preparePlan(fixture, plan, token)
    const tamperedPlan = {
      ...plan,
      chunks: [
        plan.chunks[0],
        { ...plan.chunks[1], chunkObjectId: `${PREFIX}_substituted_chunk` },
      ],
    } as RecoveryArchiveRestorePlan

    await expect(acceptRecoveryArchiveRestoreJob(transaction, {
      token,
      plan: tamperedPlan,
      identity: restoreRequestIdentity(fixture),
      resumeDeadline: await databaseFuture(60_000),
      recheckAuthority: async () => true,
    })).rejects.toEqual(new RecoveryArchiveRestoreJobError(
      'RECOVERY_ARCHIVE_RESTORE_JOB_IDENTITY_INVALID',
    ))
    await expect(acceptRecoveryArchiveRestoreJob(transaction, {
      token,
      plan,
      identity: restoreRequestIdentity(fixture),
      resumeDeadline: '2100-01-01T00:00:00.000Z',
      recheckAuthority: async () => true,
    })).rejects.toEqual(new RecoveryArchiveRestoreJobError(
      'RECOVERY_ARCHIVE_RESTORE_JOB_ARCHIVE_DRIFT',
    ))
    const rejectedResidue = await q(
      `SELECT
         (SELECT count(*)::int FROM public.meta_recovery_archive_jobs WHERE sheet_id=$1) AS jobs,
         (SELECT count(*)::int FROM public.meta_recovery_token_burns WHERE sheet_id=$1) AS burns`,
      [fixture.sheetId],
    )
    expect(rejectedResidue.rows[0]).toEqual({ jobs: 0, burns: 0 })

    const directJobId = randomUUID()
    await expect(transaction(async (query) => {
      const prepared = await prepareArchiveWriterBlockTransaction(query, fixture.sheetId)
      const block = await claimArchiveWriterBlockPrepared(prepared, {
        ownerKind: 'restore_job',
        ownerId: directJobId,
        leaseUntil: '2100-01-01T00:00:00.000Z',
      })
      await query(
        `INSERT INTO public.meta_recovery_archive_jobs (
           id, workspace_id, base_id, sheet_id, actor_id, token_sha256,
           recovery_mode, scope_kind, scope_hash,
           archive_generation_id, archive_root_hash, source_vector_hash, key_id,
           plan_hash, plan_object_id, plan_object_version, plan_object_sha256,
           plan_object_size, plan_object_expires_at,
           total_count, block_fence, resume_deadline
         ) VALUES (
           $1::uuid, $2, $3, $4, $5, $6,
           $7, $8, $9,
           $10::uuid, $11, $12, $13,
           $14, $15, $16, $17,
           $18::bigint, $19::timestamptz,
           $20::bigint, $21::bigint, '2100-01-01T00:00:00.000Z'::timestamptz
         )`,
        [
          directJobId,
          plan.workspaceId,
          plan.baseId,
          plan.sheetId,
          plan.actorId,
          sha(`${token}|direct_db_insert`),
          plan.recoveryMode,
          plan.scopeKind,
          plan.scopeHash,
          plan.archiveGenerationId,
          plan.archiveRootHash,
          plan.sourceVectorHash,
          plan.keyId,
          plan.planHash,
          plan.planObjectId,
          plan.planObjectVersion,
          plan.planObjectSha256,
          plan.planObjectSize,
          plan.planObjectExpiresAt,
          plan.totalCount,
          block.fence,
        ],
      )
    })).rejects.toMatchObject({
      code: '55000',
      message: 'recovery_archive_job_archive_binding_invalid',
    })

    const accepted = await acceptRecoveryArchiveRestoreJob(transaction, {
      token,
      plan,
      identity: restoreRequestIdentity(fixture),
      resumeDeadline: await databaseFuture(60_000),
      recheckAuthority: async () => true,
    })
    const candidate = await selectRecoveryArchiveRestoreJobCandidate(transaction)
    expect(candidate?.jobId).toBe(accepted.id)
    await expect(claimRecoveryArchiveRestoreJob(transaction, candidate!, {
      workerOwnerId: `${PREFIX}_expired_worker`,
      leaseUntil: await databaseFuture(-1_000),
    })).rejects.toEqual(new RecoveryArchiveRestoreJobError(
      'RECOVERY_ARCHIVE_RESTORE_JOB_NOT_CLAIMABLE',
    ))
    const unclaimed = await q(
      `SELECT state, worker_fence::text AS worker_fence, lease_until
         FROM public.meta_recovery_archive_jobs WHERE id=$1::uuid`,
      [accepted.id],
    )
    expect(unclaimed.rows[0]).toEqual({ state: 'planned', worker_fence: '0', lease_until: null })
    process.env.MULTITABLE_RECOVERY_ARCHIVE_ENABLED = 'false'
    process.env.MULTITABLE_ENABLE_WRITER_FENCE = 'false'
    try {
      await cancelRecoveryArchiveRestoreJob(transaction, {
        workspaceId: fixture.workspaceId,
        baseId: fixture.baseId,
        sheetId: fixture.sheetId,
        actorId: fixture.actorId,
        jobId: accepted.id,
        replayHorizonMs: 0,
        recheckAuthority: async () => true,
      })
    } finally {
      process.env.MULTITABLE_RECOVERY_ARCHIVE_ENABLED = 'true'
      process.env.MULTITABLE_ENABLE_WRITER_FENCE = 'true'
    }
  })

  test('keeps sync receipts immutable and permits burn pruning only through CAS authority', async () => {
    const fixture = await seedVerifiedArchive('sync_receipt')
    const operationId = randomUUID()
    const tokenSha256 = sha(`${fixture.sheetId}|sync_token`)
    const tokenExpiresAt = await databaseFuture(500)
    const retainUntil = await databaseFuture(1_000)
    await transaction(async (query) => {
      const endpointSeq = await applyChunk(query, {
        sheetId: fixture.sheetId,
        actorId: fixture.actorId,
        operationId,
        chunkIndex: 0,
      })
      await sealDirectEventOperation(query, {
        sheetId: fixture.sheetId,
        operationId,
        endpointSeq,
        eventCount: 1,
        operationKind: 'ordinary',
      })
      await query(
        `INSERT INTO public.meta_recovery_token_burns (
           token_sha256, sheet_id, actor_id, burn_kind, sync_operation_id,
           archive_generation_id, archive_root_hash, source_vector_hash,
           token_expires_at, retain_until, terminal_at, row_version
         ) VALUES (
           $1, $2, $3, 'sync', $4::uuid,
           $5::uuid, $6, $7,
           $8::timestamptz,
           $9::timestamptz,
           clock_timestamp(), 1
         )`,
        [
          tokenSha256,
          fixture.sheetId,
          fixture.actorId,
          operationId,
          fixture.generationId,
          fixture.rootHash,
          fixture.sourceVectorHash,
          tokenExpiresAt,
          retainUntil,
        ],
      )
      await query(
        `INSERT INTO public.meta_recovery_archive_sync_receipts (
           token_sha256, sheet_id, operation_id, archive_generation_id,
           archive_root_hash, source_vector_hash, plan_hash, applied_count
         ) VALUES ($1, $2, $3::uuid, $4::uuid, $5, $6, $7, 1)`,
        [
          tokenSha256,
          fixture.sheetId,
          operationId,
          fixture.generationId,
          fixture.rootHash,
          fixture.sourceVectorHash,
          sha(`${fixture.sheetId}|sync_plan`),
        ],
      )
    })

    await expect(q(
      `UPDATE public.meta_recovery_archive_sync_receipts
          SET applied_count=2 WHERE token_sha256=$1`,
      [tokenSha256],
    )).rejects.toMatchObject({
      code: '55000',
      message: 'recovery_archive_sync_receipt_immutable',
    })
    await expect(q(
      `DELETE FROM public.meta_recovery_archive_sync_receipts WHERE token_sha256=$1`,
      [tokenSha256],
    )).rejects.toMatchObject({
      code: '55000',
      message: 'recovery_archive_sync_receipt_immutable',
    })
    await expect(q(
      `DELETE FROM public.meta_recovery_token_burns WHERE token_sha256=$1`,
      [tokenSha256],
    )).rejects.toMatchObject({
      code: '55000',
      message: 'recovery_token_burn_delete_not_authorized',
    })
    await waitUntil(retainUntil)
    await expect(q(
      `DELETE FROM public.meta_recovery_token_burns WHERE token_sha256=$1`,
      [tokenSha256],
    )).rejects.toMatchObject({
      code: '55000',
      message: 'recovery_token_burn_delete_not_authorized',
    })
    expect(await pruneEligibleRecoveryTokenBurns(transaction)).toBe(1)
    const pruned = await q(
      `SELECT
         (SELECT count(*)::int FROM public.meta_recovery_token_burns WHERE token_sha256=$1) AS burns,
         (SELECT count(*)::int FROM public.meta_recovery_archive_sync_receipts WHERE token_sha256=$1) AS receipts`,
      [tokenSha256],
    )
    expect(pruned.rows[0]).toEqual({ burns: 0, receipts: 1 })
  })

  test('rolls back a denied accept, then pauses, fences a stale worker, and abandons partial work', async () => {
    const fixture = await seedVerifiedArchive('resume')
    const plan = compilePlan(fixture)
    const token = mintToken(fixture, plan)
    await preparePlan(fixture, plan, token)

    await expect(acceptRecoveryArchiveRestoreJob(transaction, {
      token,
      plan,
      identity: restoreRequestIdentity(fixture),
      resumeDeadline: future(60_000),
      recheckAuthority: async () => false,
    })).rejects.toEqual(new RecoveryArchiveRestoreJobError(
      'RECOVERY_ARCHIVE_RESTORE_JOB_AUTHORITY_DENIED',
    ))
    const deniedResidue = await q(
      `SELECT
         (SELECT count(*)::int FROM public.meta_recovery_archive_jobs WHERE sheet_id=$1) AS jobs,
         (SELECT count(*)::int FROM public.meta_recovery_token_burns WHERE sheet_id=$1) AS burns,
         (SELECT recovery_writer_state FROM public.meta_sheets WHERE id=$1) AS block`,
      [fixture.sheetId],
    )
    expect(deniedResidue.rows[0]).toEqual({ jobs: 0, burns: 0, block: null })

    const accepted = await acceptRecoveryArchiveRestoreJob(transaction, {
      token,
      plan,
      identity: restoreRequestIdentity(fixture),
      resumeDeadline: future(60_000),
      recheckAuthority: async () => true,
    })
    const firstCandidate = await selectRecoveryArchiveRestoreJobCandidate(transaction)
    expect(firstCandidate?.jobId).toBe(accepted.id)
    const firstClaim = await claimRecoveryArchiveRestoreJob(transaction, firstCandidate!, {
      workerOwnerId: `${PREFIX}_worker_first`,
      leaseUntil: future(45_000),
    })

    if (!recoveryArchiveRestoreJobTestHooks) throw new Error('recovery_archive_restore_test_hooks_missing')
    await expect(recoveryArchiveRestoreJobTestHooks.runChunk(transaction, firstClaim, {
      read: q,
      materialize: async () => {
        expect(transactionDepth).toBe(0)
        throw new Error('fixture_object_read_failed')
      },
      recheckAuthority: async () => true,
      apply: async () => {
        throw new Error('unreachable_apply')
      },
    })).rejects.toThrow('fixture_object_read_failed')
    await expect(recoveryArchiveRestoreJobTestHooks.runChunk(transaction, firstClaim, {
      read: q,
      materialize: async (expected) => ({ ...expected, payload: null }),
      recheckAuthority: async () => true,
      apply: async (query, context) => {
        await applyChunk(query, context)
        throw new Error('fixture_apply_failed')
      },
    })).rejects.toThrow('fixture_apply_failed')
    const failedAttemptResidue = await q(
      `SELECT job.completed_count::text,
              (SELECT count(*)::int
                 FROM public.meta_recovery_archive_job_chunks chunk_row
                WHERE chunk_row.job_id=job.id AND chunk_row.state='committed') AS committed_chunks,
              (SELECT count(*)::int
                 FROM public.meta_record_revisions revision_row
                WHERE revision_row.sheet_id=job.sheet_id AND revision_row.source='restore') AS restore_events
         FROM public.meta_recovery_archive_jobs job
        WHERE job.id=$1::uuid`,
      [accepted.id],
    )
    expect(failedAttemptResidue.rows[0]).toEqual({
      completed_count: '0',
      committed_chunks: 0,
      restore_events: 0,
    })
    await runOneChunk(firstClaim, [])
    const paused = await pauseRecoveryArchiveRestoreJob(transaction, firstClaim)
    expect(paused.state).toBe('paused_retryable')
    await expect(runOneChunk(firstClaim, [])).rejects.toEqual(new RecoveryArchiveRestoreJobError(
      'RECOVERY_ARCHIVE_RESTORE_JOB_LEASE_LOST',
    ))

    expect(await selectRecoveryArchiveRestoreJobCandidate(transaction)).toBeNull()
    await expect(q(
      `UPDATE public.meta_recovery_archive_jobs
          SET state='applying', worker_owner_id=$2, worker_fence=worker_fence+1,
              lease_until=$3::timestamptz, row_version=row_version+1
        WHERE id=$1::uuid`,
      [accepted.id, `${PREFIX}_bypass_worker`, future(30_000)],
    )).rejects.toMatchObject({
      code: '55000',
      message: 'recovery_archive_job_transition_invalid',
    })
    let mismatchAuthorityCalled = false
    await expect(resumeRecoveryArchiveRestoreJob(transaction, {
      workspaceId: fixture.workspaceId,
      baseId: fixture.baseId,
      sheetId: fixture.sheetId,
      actorId: `${fixture.actorId}_foreign`,
      jobId: accepted.id,
      recheckAuthority: async () => {
        mismatchAuthorityCalled = true
        return true
      },
    })).rejects.toEqual(new RecoveryArchiveRestoreJobError(
      'RECOVERY_ARCHIVE_RESTORE_JOB_NOT_FOUND',
    ))
    expect(mismatchAuthorityCalled).toBe(false)
    await expect(resumeRecoveryArchiveRestoreJob(transaction, {
      workspaceId: fixture.workspaceId,
      baseId: fixture.baseId,
      sheetId: fixture.sheetId,
      actorId: fixture.actorId,
      jobId: accepted.id,
      recheckAuthority: async () => false,
    })).rejects.toEqual(new RecoveryArchiveRestoreJobError(
      'RECOVERY_ARCHIVE_RESTORE_JOB_AUTHORITY_DENIED',
    ))
    const beforeResume = await q(
      `SELECT state, plan_hash, resume_deadline::text AS resume_deadline,
              worker_fence::text AS worker_fence, row_version::text AS row_version
         FROM public.meta_recovery_archive_jobs WHERE id=$1::uuid`,
      [accepted.id],
    )
    expect(beforeResume.rows[0]).toMatchObject({ state: 'paused_retryable', worker_fence: '1' })
    const resumed = await resumeRecoveryArchiveRestoreJob(transaction, {
      workspaceId: fixture.workspaceId,
      baseId: fixture.baseId,
      sheetId: fixture.sheetId,
      actorId: fixture.actorId,
      jobId: accepted.id,
      recheckAuthority: async () => true,
    })
    expect(resumed).toMatchObject({
      state: 'planned',
      resumeDeadline: paused.resumeDeadline,
      workerFence: paused.workerFence,
    })
    const afterResume = await q(
      `SELECT state, plan_hash, resume_deadline::text AS resume_deadline,
              worker_fence::text AS worker_fence, row_version::text AS row_version
         FROM public.meta_recovery_archive_jobs WHERE id=$1::uuid`,
      [accepted.id],
    )
    expect(afterResume.rows[0]).toEqual({
      ...(beforeResume.rows[0] as Record<string, unknown>),
      state: 'planned',
      row_version: (BigInt(String((beforeResume.rows[0] as Record<string, unknown>).row_version)) + 1n)
        .toString(),
    })

    const secondCandidate = await selectRecoveryArchiveRestoreJobCandidate(transaction)
    expect(secondCandidate?.jobId).toBe(accepted.id)
    const secondClaim = await claimRecoveryArchiveRestoreJob(transaction, secondCandidate!, {
      workerOwnerId: `${PREFIX}_worker_second`,
      leaseUntil: future(45_000),
    })
    expect(secondClaim.workerFence).toBe('2')
    const terminal = await abandonRecoveryArchiveRestoreJob(transaction, secondClaim, {
      replayHorizonMs: 0,
    })
    expect(terminal).toMatchObject({ state: 'abandoned_partial', completedCount: '5000' })
    const block = await q(
      `SELECT recovery_writer_state FROM public.meta_sheets WHERE id=$1`,
      [fixture.sheetId],
    )
    expect(block.rows[0]).toEqual({ recovery_writer_state: null })
  })

  async function acceptCleanupJob(label: string, deadlineMs: number) {
    const fixture = await seedVerifiedArchive(label)
    const identity = restoreRequestIdentity(fixture)
    const plan = compilePlan(fixture)
    const token = mintToken(fixture, plan)
    await preparePlan(fixture, plan, token)
    const accepted = await acceptRecoveryArchiveRestoreJob(transaction, {
      token,
      plan,
      identity,
      resumeDeadline: await databaseFuture(deadlineMs),
      recheckAuthority: async () => true,
    })
    return { accepted, identity }
  }

  async function readCleanupRows(jobId: string) {
    const result = await pool.query<{
      state: string
      completed_count: string
      job_row_version: string
      job_terminal_at: string | null
      burn_row_version: string
      burn_terminal_at: string | null
      retain_until: string
      writer_state: string | null
      owner_kind: string | null
      owner_id: string | null
      owner_fence: string
      lease_until: string | null
      updated_at: string | null
    }>(
      `SELECT job.state, job.completed_count::text, job.row_version::text AS job_row_version,
              job.terminal_at::text AS job_terminal_at, burn.row_version::text AS burn_row_version,
              burn.terminal_at::text AS burn_terminal_at, burn.retain_until::text,
              sheet.recovery_writer_state AS writer_state,
              sheet.recovery_writer_owner_kind AS owner_kind,
              sheet.recovery_writer_owner_id AS owner_id,
              sheet.recovery_writer_owner_fence::text AS owner_fence,
              sheet.recovery_writer_lease_until::text AS lease_until,
              sheet.recovery_writer_updated_at::text AS updated_at
         FROM public.meta_recovery_archive_jobs job
         JOIN public.meta_recovery_token_burns burn ON burn.job_id=job.id
         JOIN public.meta_sheets sheet ON sheet.id=job.sheet_id
        WHERE job.id=$1::uuid`,
      [jobId],
    )
    expect(result.rows).toHaveLength(1)
    return result.rows[0]!
  }

  const boundedCleanupTransaction: RecoveryArchiveRestoreJobTransaction = (work) => transaction(async (query) => {
    // A blocking row lock hits statement_timeout (57014). Disable lock_timeout so it cannot mimic NOWAIT (55P03).
    await query(`SET LOCAL lock_timeout = 0`)
    await query(`SET LOCAL statement_timeout = '2s'`)
    return work(query)
  })

  function withDispatchSheetObserver<T>(sheetId: string, work: () => Promise<T>): Promise<T> {
    return withClientTransaction(async (_client, query) => {
      const locked = await query(`SELECT id FROM public.meta_sheets WHERE id=$1 FOR SHARE`, [sheetId])
      expect(locked.rows).toHaveLength(1)
      return work()
    })
  }

  test.each(['cancel', 'sweep'] as const)('%s refuses restore job cleanup under a dispatch sheet row lock and retries after release', async (entry) => {
    const { accepted, identity } = await acceptCleanupJob(`cleanup_${entry}`, entry === 'sweep' ? 5_000 : 60_000)
    const next = entry === 'sweep' ? await acceptCleanupJob('cleanup_z', 5_000) : undefined
    if (next) {
      await waitUntil(next.accepted.resumeDeadline)
      const order = await q('SELECT id FROM public.meta_recovery_archive_jobs WHERE id=ANY($1::uuid[]) ORDER BY sheet_id',
        [[accepted.id, next.accepted.id]])
      expect(order.rows).toEqual([{ id: accepted.id }, { id: next.accepted.id }])
    }
    const before = await readCleanupRows(accepted.id)
    expect(before).toMatchObject({
      state: 'planned',
      completed_count: '0',
      job_terminal_at: null,
      burn_terminal_at: null,
      writer_state: 'archiving',
      owner_kind: 'restore_job',
      owner_id: accepted.id,
    })

    if (entry === 'sweep') {
      // The expiry path can release this block, but a user cancellation still requires a live lease.
      await expect(cancelRecoveryArchiveRestoreJob(transaction, {
        ...identity, jobId: accepted.id, replayHorizonMs: 0, recheckAuthority: async () => true,
      })).rejects.toMatchObject({ code: 'RECOVERY_ARCHIVE_RESTORE_JOB_BLOCK_LOST' })
      expect(await readCleanupRows(accepted.id)).toEqual(before)
    }

    const cleanup = (run: RecoveryArchiveRestoreJobTransaction) => entry === 'cancel'
      ? cancelRecoveryArchiveRestoreJob(run, {
        ...identity,
        jobId: accepted.id,
        replayHorizonMs: 0,
        recheckAuthority: async () => true,
      })
      : sweepExpiredRecoveryArchiveRestoreJobs(run, { replayHorizonMs: 0, limit: 10 })

    // A lock error during the guarded release is not the cleanup-row NOWAIT refusal.
    const unrelated = Object.assign(new Error('release failed'), { code: '55P03' })
    const failRelease: RecoveryArchiveRestoreJobTransaction = (work) => transaction((query) =>
      work(async (sql, params) => {
        if (/UPDATE public\.meta_sheets\s+SET recovery_writer_state = NULL/.test(sql)) throw unrelated
        return query(sql, params)
      }))
    await expect(cleanup(failRelease)).rejects.toBe(unrelated)
    expect(await readCleanupRows(accepted.id)).toEqual(before)

    await withDispatchSheetObserver(identity.sheetId, async () => {
      if (next) {
        // Only the busy candidate rolls back. The next sheet must progress in the same sweep.
        await expect(cleanup(boundedCleanupTransaction)).resolves.toBe(1)
        expect(await readCleanupRows(next.accepted.id)).toMatchObject({
          state: 'abandoned_partial', burn_terminal_at: expect.any(String), writer_state: null,
        })
      } else {
        await expect(cleanup(boundedCleanupTransaction)).rejects.toMatchObject({
          code: 'RECOVERY_ARCHIVE_RESTORE_JOB_CLEANUP_BUSY',
        })
      }
      expect(await readCleanupRows(accepted.id)).toEqual(before)
    })

    const terminalState = entry === 'cancel' ? 'cancelled_zero_write' : 'abandoned_partial'
    if (entry === 'cancel') {
      await expect(cleanup(transaction)).resolves.toMatchObject({ state: terminalState, completedCount: '0' })
    } else {
      await expect(cleanup(transaction)).resolves.toBe(1)
    }
    expect(await readCleanupRows(accepted.id)).toMatchObject({
      state: terminalState,
      completed_count: '0',
      job_terminal_at: expect.any(String),
      burn_terminal_at: expect.any(String),
      writer_state: null,
      owner_kind: null,
      owner_id: null,
      owner_fence: before.owner_fence,
      lease_until: null,
      updated_at: null,
    })
  })

  test('sweeps an expired restore job without locking or clearing a successor fence', async () => {
    const { accepted, identity } = await acceptCleanupJob('cleanup_successor', 5_000)
    const previous = await readCleanupRows(accepted.id)
    await waitUntil(accepted.resumeDeadline)

    // Keep the same owner kind and ID so the incremented fence alone distinguishes the new claim.
    const successor = await transaction(async (query) => {
      const prepared = await prepareArchiveWriterBlockTransaction(query, identity.sheetId)
      return claimArchiveWriterBlockPrepared(prepared, {
        ownerKind: 'restore_job',
        ownerId: accepted.id,
        leaseUntil: await databaseFuture(60_000),
        previous: {
          state: 'archiving',
          ownerKind: 'restore_job',
          ownerId: accepted.id,
          fence: previous.owner_fence,
          leaseUntil: previous.lease_until!,
          updatedAt: previous.updated_at!,
        },
      })
    })
    expect(successor.fence).toBe((BigInt(previous.owner_fence) + 1n).toString())

    await withDispatchSheetObserver(identity.sheetId, async () => {
      await expect(sweepExpiredRecoveryArchiveRestoreJobs(boundedCleanupTransaction, {
        replayHorizonMs: 0,
        limit: 10,
      })).resolves.toBe(1)
    })
    expect(await readCleanupRows(accepted.id)).toMatchObject({
      state: 'abandoned_partial',
      completed_count: '0',
      job_terminal_at: expect.any(String),
      burn_terminal_at: expect.any(String),
      writer_state: successor.state,
      owner_kind: successor.ownerKind,
      owner_id: successor.ownerId,
      owner_fence: successor.fence,
      lease_until: successor.leaseUntil,
      updated_at: successor.updatedAt,
    })
  })

  test('refuses archive expiry with live jobs and sweeps expired zero-write and partial jobs', async () => {
    const partialFixture = await seedVerifiedArchive('sweep_partial')
    const partialPlan = compilePlan(partialFixture)
    const partialDeadline = await databaseFuture(10_000)
    const partialToken = mintToken(partialFixture, partialPlan)
    await preparePlan(partialFixture, partialPlan, partialToken)
    const partial = await acceptRecoveryArchiveRestoreJob(transaction, {
      token: partialToken,
      plan: partialPlan,
      identity: restoreRequestIdentity(partialFixture),
      resumeDeadline: partialDeadline,
      recheckAuthority: async () => true,
    })
    const partialCandidate = await selectRecoveryArchiveRestoreJobCandidate(transaction)
    expect(partialCandidate?.jobId).toBe(partial.id)
    const partialClaim = await claimRecoveryArchiveRestoreJob(transaction, partialCandidate!, {
      workerOwnerId: `${PREFIX}_sweep_worker`,
      leaseUntil: partialDeadline,
    })
    await runOneChunk(partialClaim, [])

    const archiveExpiry = await databaseFuture(10_000)
    const zeroFixture = await seedVerifiedArchive('sweep_zero', archiveExpiry)
    const zeroPlan = compilePlan(zeroFixture, new Date(archiveExpiry).toISOString())
    const zeroToken = mintToken(zeroFixture, zeroPlan, '5s')
    await preparePlan(zeroFixture, zeroPlan, zeroToken)
    const zero = await acceptRecoveryArchiveRestoreJob(transaction, {
      token: zeroToken,
      plan: zeroPlan,
      identity: restoreRequestIdentity(zeroFixture),
      resumeDeadline: zeroPlan.planObjectExpiresAt,
      recheckAuthority: async () => true,
    })

    await waitUntil(partial.resumeDeadline)
    await waitUntil(zero.resumeDeadline)
    await waitUntil(archiveExpiry)
    await expect(transaction((query) => expireRecoveryArchiveAfterLegalHoldCheck(query, {
      workspaceId: zeroFixture.workspaceId,
      baseId: zeroFixture.baseId,
      sheetId: zeroFixture.sheetId,
      generationId: zeroFixture.generationId,
    }))).rejects.toMatchObject({ code: 'RECOVERY_ARCHIVE_LEGAL_HOLD_EXPIRY_REFUSED' })

    process.env.MULTITABLE_RECOVERY_ARCHIVE_ENABLED = 'false'
    process.env.MULTITABLE_ENABLE_WRITER_FENCE = 'false'
    try {
      expect(await sweepExpiredRecoveryArchiveRestoreJobs(transaction, {
        replayHorizonMs: 0,
        limit: 10,
      })).toBe(2)
    } finally {
      process.env.MULTITABLE_RECOVERY_ARCHIVE_ENABLED = 'true'
      process.env.MULTITABLE_ENABLE_WRITER_FENCE = 'true'
    }
    const swept = await q(
      `SELECT job.id::text AS id, job.state, job.completed_count::text,
              burn.terminal_at IS NOT NULL AS burn_terminal,
              sheet.recovery_writer_state
         FROM public.meta_recovery_archive_jobs job
         JOIN public.meta_recovery_token_burns burn ON burn.job_id=job.id
         JOIN public.meta_sheets sheet ON sheet.id=job.sheet_id
        WHERE job.id=ANY($1::uuid[])
        ORDER BY job.id`,
      [[partial.id, zero.id]],
    )
    expect(swept.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: partial.id,
        state: 'abandoned_partial',
        completed_count: '5000',
        burn_terminal: true,
        recovery_writer_state: null,
      }),
      expect.objectContaining({
        id: zero.id,
        state: 'abandoned_partial',
        completed_count: '0',
        burn_terminal: true,
        recovery_writer_state: null,
      }),
    ]))
    await waitForTokenBurnRetention(zeroToken)
    expect(await pruneEligibleRecoveryTokenBurns(transaction)).toBe(1)
  })

  test('keeps legacy and held burns, then prunes only a terminal provenance-complete burn', async () => {
    const fixture = await seedVerifiedArchive('prune')
    const plan = compilePlan(fixture)
    const token = mintToken(fixture, plan, '5s')
    const resumeDeadline = await databaseFuture(10_000)
    await preparePlan(fixture, plan, token)
    const accepted = await acceptRecoveryArchiveRestoreJob(transaction, {
      token,
      plan,
      identity: restoreRequestIdentity(fixture),
      resumeDeadline,
      recheckAuthority: async () => true,
    })
    await cancelRecoveryArchiveRestoreJob(transaction, {
      workspaceId: fixture.workspaceId,
      baseId: fixture.baseId,
      sheetId: fixture.sheetId,
      actorId: fixture.actorId,
      jobId: accepted.id,
      replayHorizonMs: 0,
      recheckAuthority: async () => true,
    })

    const legacyToken = sha(`${fixture.sheetId}|legacy`)
    await q(
      `INSERT INTO public.meta_recovery_token_burns (token_sha256, sheet_id, actor_id, burned_at)
       VALUES ($1, $2, $3, '2000-01-01T00:00:00.000Z'::timestamptz)`,
      [legacyToken, fixture.sheetId, fixture.actorId],
    )
    await waitForTokenBurnRetention(token)
    const holdId = randomUUID()
    let markGenerationLocked!: () => void
    const generationLocked = new Promise<void>((resolve) => {
      markGenerationLocked = resolve
    })
    let continueHold!: () => void
    const holdMayContinue = new Promise<void>((resolve) => {
      continueHold = resolve
    })
    const holdPromise = withClientTransaction(async (client) => placeRecoveryArchiveLegalHold(
      async (text, values) => {
        const result = await client.query(text, values)
        if (text === RECOVERY_ARCHIVE_LEGAL_HOLD_GENERATION_LOCK_SQL) {
          markGenerationLocked()
          await holdMayContinue
        }
        return result as QueryResult
      },
      {
        holdId,
        workspaceId: fixture.workspaceId,
        baseId: fixture.baseId,
        sheetId: fixture.sheetId,
        generationId: fixture.generationId,
        reasonCode: 'TEST_HOLD',
        placedByActorId: fixture.actorId,
      },
    ))
    await generationLocked
    const pruneApplication = `${PREFIX}_prune_race`
    const blockedPrune = pruneEligibleRecoveryTokenBurns(
      transactionWithApplicationName(pruneApplication),
    )
    await waitForBlockedApplication(pruneApplication)
    continueHold()
    await holdPromise
    expect(await blockedPrune).toBe(0)
    await expect(q(
      `DELETE FROM public.meta_recovery_token_burns WHERE token_sha256=$1`,
      [sha(token)],
    )).rejects.toMatchObject({
      code: '55000',
      message: 'recovery_token_burn_delete_not_authorized',
    })
    await transaction((query) => releaseRecoveryArchiveLegalHold(query, {
      holdId,
      workspaceId: fixture.workspaceId,
      baseId: fixture.baseId,
      sheetId: fixture.sheetId,
      generationId: fixture.generationId,
      expectedRowVersion: '1',
      releasedByActorId: fixture.actorId,
    }))
    await expect(q(
      `DELETE FROM public.meta_recovery_token_burns WHERE token_sha256=$1`,
      [sha(token)],
    )).rejects.toMatchObject({
      code: '55000',
      message: 'recovery_token_burn_delete_not_authorized',
    })
    expect(await pruneEligibleRecoveryTokenBurns(transaction)).toBe(1)

    const remaining = await q(
      `SELECT token_sha256, burn_kind
         FROM public.meta_recovery_token_burns
        WHERE sheet_id=$1
        ORDER BY token_sha256`,
      [fixture.sheetId],
    )
    expect(remaining.rows).toEqual([{ token_sha256: legacyToken, burn_kind: null }])

    let statusMismatchAuthorityCalled = false
    await expect(readRecoveryArchiveRestoreJobStatus(transaction, {
      workspaceId: fixture.workspaceId,
      baseId: fixture.baseId,
      sheetId: fixture.sheetId,
      actorId: `${fixture.actorId}_foreign`,
      jobId: accepted.id,
      recheckAuthority: async () => {
        statusMismatchAuthorityCalled = true
        return true
      },
    })).rejects.toEqual(new RecoveryArchiveRestoreJobError(
      'RECOVERY_ARCHIVE_RESTORE_JOB_NOT_FOUND',
    ))
    expect(statusMismatchAuthorityCalled).toBe(false)
    await expect(readRecoveryArchiveRestoreJobStatus(transaction, {
      workspaceId: fixture.workspaceId,
      baseId: fixture.baseId,
      sheetId: fixture.sheetId,
      actorId: fixture.actorId,
      jobId: accepted.id,
      recheckAuthority: async () => false,
    })).rejects.toEqual(new RecoveryArchiveRestoreJobError(
      'RECOVERY_ARCHIVE_RESTORE_JOB_AUTHORITY_DENIED',
    ))
  })
})
