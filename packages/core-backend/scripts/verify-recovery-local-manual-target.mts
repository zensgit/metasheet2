/** Test-only target process: never opens the source database or source roots. */
import assert from 'node:assert/strict'
import { execFileSync, fork, spawn, type ChildProcess } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { connect, createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

import type { Pool } from 'pg'
import type { LocalCustodyReceipt } from '../src/multitable/recovery-local-custody-store'
import type { RecoveryArchiveRestoreJobQuery } from '../src/multitable/recovery-archive-restore-jobs'
import type { ManualRollbackInput, ManualRollbackResult } from './verify-recovery-local-rollback.mts'
import type { ManualTakeoverWitness, ManualTargetResult, ManualTargetScenario } from './verify-recovery-local-scenarios'

const require = createRequire(import.meta.url)
const { assertManualTargetCompletion } =
  require('./verify-recovery-local-scenarios.ts') as typeof import('./verify-recovery-local-scenarios')
const { assertManualDerivedEffects } =
  require('./verify-recovery-local-derived-effects.ts') as typeof import('./verify-recovery-local-derived-effects')
const { ROLLBACK_MIN_TABLE_COUNT, ROLLBACK_OFF_RESPONSES } =
  require('./verify-recovery-local-rollback-contract.ts') as typeof import('./verify-recovery-local-rollback-contract')
const backend = fileURLToPath(new URL('../', import.meta.url))
const launcher = fileURLToPath(new URL('./start-recovery-local.mts', import.meta.url))
const rollbackWitness = fileURLToPath(new URL('./verify-recovery-local-rollback.mts', import.meta.url))
const ownedChildren = new Set<ChildProcess>()
const stoppingLaunchers = new WeakMap<ChildProcess, Promise<void>>()
const parentCancellation = new AbortController()
let activeSecret: Uint8Array | undefined
let runSettled = false

function assertParentAttached(): void {
  parentCancellation.signal.throwIfAborted()
  assert.notEqual(process.connected, false, 'RECOVERY_LOCAL_BACKUP_MANUAL_PARENT_DISCONNECTED')
}

function registerChild(child: ChildProcess): ChildProcess {
  ownedChildren.add(child)
  child.once('exit', (code, signal) => {
    if (code === 0 && signal === null) ownedChildren.delete(child)
  })
  return child
}

async function onParentDisconnect(): Promise<void> {
  if (runSettled || parentCancellation.signal.aborted) return
  parentCancellation.abort(new Error('RECOVERY_LOCAL_BACKUP_MANUAL_PARENT_DISCONNECTED'))
  activeSecret?.fill(0)
  try {
    await Promise.allSettled([...ownedChildren].map(child => stopLauncher(child, false)))
  } finally {
    process.exit(1)
  }
}

export interface ManualTargetInput {
  readonly scenario: ManualTargetScenario
  readonly backupDigest: string
  readonly databaseName: string
  readonly local: {
    readonly archivePath: string
    readonly custodyPath: string
    readonly custodyId: string
    readonly storeId: string
    readonly receipt: LocalCustodyReceipt
    readonly recoverySecret: Uint8Array
  }
  readonly identity: { readonly sheetId: string; readonly actorId: string }
  readonly password: string
  readonly generationId: string
  readonly recordId: string
  readonly recordIds: readonly string[]
  readonly fieldId: string
  readonly attachmentFieldId: string
  readonly attachmentId: string
  readonly attachmentBytes: Uint8Array
  readonly attachmentMetadata: {
    readonly filename: string
    readonly mimeType: string
    readonly plaintextSha256: string
    readonly sourceVersion: string
  }
}

async function send(message: ({ kind: 'manual-target-done' } & ManualTargetResult)
  | { kind: 'manual-target-error'; code: string; frames: string[]; cleanupPid?: number }): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    if (!process.send) return reject(new Error('RECOVERY_LOCAL_BACKUP_MANUAL_IPC_MISSING'))
    process.send(message, undefined, undefined, (error) => error ? reject(error) : resolve())
  })
}

async function run(input: ManualTargetInput, confirmCleanup: () => void): Promise<ManualTargetResult> {
  assertParentAttached()
  assert.ok(input.scenario === 'process-crash' || input.scenario === 'stale-worker',
    'RECOVERY_LOCAL_BACKUP_MANUAL_SCENARIO_REFUSED')
  assert.match(input.backupDigest, /^[0-9a-f]{64}$/, 'RECOVERY_LOCAL_BACKUP_MANUAL_BACKUP_REFUSED')
  assert.equal(process.env.NODE_ENV, 'test')
  assert.equal(process.env.MULTITABLE_RECOVERY_ARCHIVE_ENABLED, 'true')
  assert.equal(process.env.MULTITABLE_ENABLE_WRITER_FENCE, 'true')
  assert.equal(typeof process.env.DATABASE_URL, 'string')
  assert.equal(typeof process.env.ATTACHMENT_PATH, 'string')
  assert.equal(typeof process.env.JWT_SECRET, 'string')
  const targetRoot = dirname(input.local.archivePath)
  assert.equal(dirname(input.local.custodyPath), targetRoot)
  assert.equal(dirname(process.env.ATTACHMENT_PATH!), targetRoot)

  const { Pool: PgPool } = require('pg') as typeof import('pg')
  const { restoreImportedManualArchiveOverHttp } = require('./verify-recovery-local-manual-http.ts') as typeof import('./verify-recovery-local-manual-http')
  const { getAttachmentStorageService } = require('../src/routes/univer-meta.ts') as typeof import('../src/routes/univer-meta')
  const { poolManager } = require('../src/integration/db/connection-pool.ts') as typeof import('../src/integration/db/connection-pool')

  const pool: Pool = new PgPool({ connectionString: process.env.DATABASE_URL, max: 4, application_name: 'tm_local_manual_target', connectionTimeoutMillis: 1000 })
  const query: RecoveryArchiveRestoreJobQuery = (text, values) => {
    assertParentAttached()
    return pool.query(text, values)
  }
  let service: ChildProcess | undefined
  let port: number | undefined
  let listenerCheckFailed = false
  const checkListener = async (expected: 'locked' | 'listening' | 'stopped' | 'absent') => {
    assert.ok(port !== undefined)
    // A rejected check must stay failed even if the port becomes free during teardown.
    listenerCheckFailed = true
    if (expected === 'listening') await waitForListener(port)
    else if (expected === 'stopped') await waitForNoListener(port)
    else assert.equal(await canConnect(port), false, expected === 'locked'
      ? 'RECOVERY_LOCAL_BACKUP_MANUAL_PRE_UNLOCK_LISTENER' : 'RECOVERY_LOCAL_BACKUP_MANUAL_LISTENER_RESIDUE')
    listenerCheckFailed = false
  }
  try {
    const identity = await query(`SELECT current_database() AS database_name,
      (SELECT oid::text FROM pg_catalog.pg_database WHERE datname=current_database()) AS database_oid`)
    assert.equal((identity.rows[0] as { database_name?: string } | undefined)?.database_name, input.databaseName)
    const appConfig = join(targetRoot, 'application-config.json')
    const recoveryConfig = join(targetRoot, 'recovery-config.json')
    await writeFile(appConfig, '{}\n', { flag: 'wx', mode: 0o600 })
    const recoveryProfile = {
      archivePath: input.local.archivePath, custodyPath: input.local.custodyPath,
      custodyId: input.local.custodyId, storeId: input.local.storeId,
      maxObjectBytes: 16 * 1024 * 1024, receipt: input.local.receipt,
      auditedReplayHorizonMs: 60_000, asyncResumeHorizonMs: 600_000,
      workerIntervalMs: input.scenario === 'stale-worker' ? 600_000 : 60_000,
      leaseMs: 60_000, replayHorizonMs: 60_000,
      sweepLimit: 100, maxChunksPerRun: 1,
    }
    await writeFile(recoveryConfig, `${JSON.stringify(recoveryProfile)}\n`, { flag: 'wx', mode: 0o600 })
    const rollbackInput = { databaseName: input.databaseName, identity: input.identity,
      password: input.password, generationId: input.generationId }
    const offBefore = await probeFlagOff(rollbackInput, appConfig, targetRoot)
    port = await reserveLoopbackPort()
    service = launch(recoveryConfig, appConfig, targetRoot, port)
    await waitForLocked(service)
    await checkListener('locked')
    await writePipeSecret(service, input.local.recoverySecret)
    await checkListener('listening')
    const origin = `http://127.0.0.1:${port}`
    const login = await fetch(`${origin}/api/auth/login`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([parentCancellation.signal, AbortSignal.timeout(120_000)]),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: `${input.identity.actorId}@example.test`, password: input.password }),
    })
    assert.equal(login.status, 200, 'RECOVERY_LOCAL_BACKUP_MANUAL_LOGIN_FAILED')
    const loginBody = await login.json() as { data?: { token?: unknown } }
    assert.equal(typeof loginBody.data?.token, 'string')
    const jobId = await restoreImportedManualArchiveOverHttp({
      runtime: { query }, identity: input.identity, signal: parentCancellation.signal,
      generationId: input.generationId, recordId: input.recordId, recordIds: input.recordIds,
      fieldId: input.fieldId, attachmentFieldId: input.attachmentFieldId,
      attachmentId: input.attachmentId,
    }, origin, { 'content-type': 'application/json', authorization: `Bearer ${loginBody.data.token}` })
    let firstChunks: Awaited<ReturnType<typeof readChunks>>
    let takeover: ManualTakeoverWitness
    if (input.scenario === 'stale-worker') {
      await stopLauncher(service, true)
      service = undefined
      await checkListener('stopped')
      const planned = await readJob(query, jobId)
      assert.equal(planned.state, 'planned', 'RECOVERY_LOCAL_STALE_WORKER_SETUP_ALREADY_CLAIMED')
      assert.equal(planned.completed_count, '0')
      assert.equal(planned.worker_owner_id, null)
      const { prepareRecoveryLocalStartup } = require('../src/multitable/recovery-local-startup.ts') as typeof import('../src/multitable/recovery-local-startup')
      const { resolveRecoveryArchiveMainPoolRuntime } = require('../src/index.ts') as typeof import('../src/index')
      const { runGenuineStaleWorkerScenario } = require('./verify-recovery-local-stale-worker.ts') as typeof import('./verify-recovery-local-stale-worker')
      const database = resolveRecoveryArchiveMainPoolRuntime()
      const local = await prepareRecoveryLocalStartup({
        env: process.env, configPath: recoveryConfig, signal: parentCancellation.signal,
        readSecret: async () => Buffer.from(input.local.recoverySecret),
        resolveDatabase: () => database, resolveAttachmentStorage: getAttachmentStorageService,
      })
      assert.ok(local, 'RECOVERY_LOCAL_STALE_WORKER_STARTUP_REFUSED')
      try {
        const witness = await runGenuineStaleWorkerScenario({ database, composition: local.composition,
          jobId, generationId: input.generationId, signal: parentCancellation.signal })
        firstChunks = witness.firstChunks
        takeover = witness
      } finally { local.releaseCustody() }
    } else {
      const first = await waitForJob(query, jobId, row => row.completed_count === '5000')
      assert.equal(first.state, 'applying')
      assert.equal(first.archive_generation_id, input.generationId)
      assert.equal(first.total_count, '5001')
      assert.equal(first.terminal_operation_id, null)
      firstChunks = await readChunks(query, jobId)
      assert.deepEqual(firstChunks.map(row => [row.chunk_index, row.state, row.committed_count]),
        [[0, 'committed', '5000'], [1, 'pending', null]])
      assert.equal(typeof service.pid, 'number')
      assert.equal(service.exitCode, null)
      assert.equal(service.signalCode, null)
      assert.equal(Number(execFileSync('ps', ['-p', String(service.pid), '-o', 'ppid='], { encoding: 'utf8' }).trim()), process.pid)
      assert.equal(typeof process.getuid, 'function')
      assert.equal(Number(execFileSync('ps', ['-p', String(service.pid), '-o', 'uid='], { encoding: 'utf8' }).trim()), process.getuid!())
      const killed = new Promise<NodeJS.Signals | null>(resolve => service!.once('exit', (_code, signal) => resolve(signal)))
      assert.equal(service.kill('SIGKILL'), true)
      assert.equal(await killed, 'SIGKILL')
      ownedChildren.delete(service) // Only this verified fault injection permits a signalled exit.
      service = undefined
      await checkListener('stopped')
      const stopped = await readJob(query, jobId)
      assert.equal(stopped.completed_count, '5000')
      assert.equal(stopped.block_fence, first.block_fence)
      assert.equal(stopped.worker_fence, first.worker_fence)
      assert.equal(stopped.worker_owner_id, first.worker_owner_id)
      await assertOrdinaryWriterBlocked(pool, input)
      // Wait on database time, not a host-clock guess. No lease mutation or HTTP /resume.
      await waitForJob(query, jobId, row => row.lease_expired === true)
      service = launch(recoveryConfig, appConfig, targetRoot, port)
      await waitForLocked(service)
      await checkListener('locked')
      await writePipeSecret(service, input.local.recoverySecret)
      await checkListener('listening')
      const takenOver = await waitForJob(query, jobId, row => BigInt(row.worker_fence) > BigInt(stopped.worker_fence))
      assert.equal(takenOver.state, 'applying')
      assert.equal(typeof takenOver.worker_owner_id, 'string')
      assert.notEqual(takenOver.worker_owner_id, null)
      assert.equal(takenOver.block_fence, stopped.block_fence)
      assert.notEqual(takenOver.worker_owner_id, stopped.worker_owner_id)
      assert.equal(takenOver.archive_generation_id, input.generationId)
      // This tuple-only diagnostic does not exercise a process-local branded worker claim.
      const stale = await query(`UPDATE public.meta_recovery_archive_jobs SET row_version=row_version+1
        WHERE id=$1::uuid AND state='applying' AND worker_owner_id=$2
          AND worker_fence=$3::bigint AND block_fence=$4::bigint
          AND lease_until=$5::timestamptz AND lease_until>clock_timestamp() RETURNING id`,
        [jobId, stopped.worker_owner_id, stopped.worker_fence, stopped.block_fence, stopped.lease_until])
      assert.equal(stale.rowCount, 0, 'RECOVERY_LOCAL_BACKUP_MANUAL_STALE_TUPLE_CAS_WRITES')
      takeover = { blockFence: stopped.block_fence, workerFence: takenOver.worker_fence }
    }
    const done = await waitForJob(query, jobId, row => row.state === 'done')
    assert.equal(done.completed_count, '5001')
    assert.equal(done.total_count, '5001')
    assertManualTargetCompletion(input.scenario, takeover, done)
    assert.equal(done.archive_generation_id, input.generationId)
    const chunks = await readChunks(query, jobId)
    assert.deepEqual(chunks.map(row => [row.chunk_index, row.state, row.committed_count]),
      [[0, 'committed', '5000'], [1, 'committed', '1']])
    assert.deepEqual(chunks[0], firstChunks[0], 'RECOVERY_LOCAL_BACKUP_MANUAL_CHUNK_DOUBLE_APPLY')
    const members = (await query(`SELECT ordinal, child_operation_id::text AS child_operation_id
      FROM public.meta_record_history_operation_members WHERE sheet_id=$1 AND parent_operation_id=$2::uuid ORDER BY ordinal`,
      [input.identity.sheetId, done.terminal_operation_id])).rows
    assert.deepEqual(members, chunks.map((row, index) => ({ ordinal: index + 1, child_operation_id: row.operation_id })))
    const terminalOperation = await query(`SELECT operation_kind, component_count FROM public.meta_record_history_operations
      WHERE sheet_id=$1 AND operation_id=$2::uuid`, [input.identity.sheetId, done.terminal_operation_id])
    assert.deepEqual(terminalOperation.rows, [{ operation_kind: 'restore_aggregate', component_count: 2 }])
    assert.equal(chunks.some(row => row.operation_id === done.terminal_operation_id), false)
    assert.deepEqual((await query('SELECT recovery_writer_state FROM public.meta_sheets WHERE id=$1',
      [input.identity.sheetId])).rows, [{ recovery_writer_state: null }])
    await assertRestoredRows(query, input)
    if (service) await stopLauncher(service, true)
    service = undefined
    await checkListener('stopped')
    // The slow lease/takeover profile is immutable. C drains terminal derived effects only.
    const drainConfig = join(targetRoot, 'recovery-drain-config.json')
    await writeFile(drainConfig, `${JSON.stringify({ ...recoveryProfile, workerIntervalMs: 10 })}\n`,
      { flag: 'wx', mode: 0o600 })
    service = launch(drainConfig, appConfig, targetRoot, port)
    await waitForLocked(service)
    await checkListener('locked')
    await writePipeSecret(service, input.local.recoverySecret)
    await checkListener('listening')
    await waitForDerivedEffects(query, jobId)
    await assertManualDerivedEffects(query, jobId, input, chunks)
    assert.deepEqual(await readJob(query, jobId), done, 'RECOVERY_LOCAL_BACKUP_MANUAL_DRAIN_JOB_CHANGED')
    assert.deepEqual(await readChunks(query, jobId), chunks, 'RECOVERY_LOCAL_BACKUP_MANUAL_DRAIN_CHUNKS_CHANGED')
    assert.deepEqual((await query(`SELECT ordinal, child_operation_id::text AS child_operation_id
      FROM public.meta_record_history_operation_members WHERE sheet_id=$1 AND parent_operation_id=$2::uuid ORDER BY ordinal`,
      [input.identity.sheetId, done.terminal_operation_id])).rows, members)
    assert.deepEqual((await query(`SELECT operation_kind, component_count FROM public.meta_record_history_operations
      WHERE sheet_id=$1 AND operation_id=$2::uuid`, [input.identity.sheetId, done.terminal_operation_id])).rows,
    terminalOperation.rows)
    await assertRestoredRows(query, input)
    await assertRestoredAttachment(query, input, path => getAttachmentStorageService().readContentAddressed(path))
    await stopLauncher(service, true)
    service = undefined
    await checkListener('absent')
    const offAfter = await probeFlagOff(rollbackInput, appConfig, targetRoot)
    assert.deepEqual(offAfter.responses, offBefore.responses, 'RECOVERY_LOCAL_ROLLBACK_HTTP_PARITY_FAILED')
    assert.equal(offAfter.tableCount, offBefore.tableCount)
    const databaseOid = (identity.rows[0] as { database_oid: string }).database_oid
    assert.match(databaseOid, /^[1-9][0-9]*$/)
    return { scenario: input.scenario, generationId: input.generationId, databaseOid,
      backupDigest: input.backupDigest, rollbackTableCount: offBefore.tableCount,
      staleWorkerClaimQualified: input.scenario === 'stale-worker' }
  } finally {
    try {
      if (service) await stopLauncher(service, false)
    } finally {
      input.local.recoverySecret.fill(0)
      try { await pool.end() }
      finally { await poolManager.close() }
    }
    if (ownedChildren.size === 0 && !listenerCheckFailed && !parentCancellation.signal.aborted) {
      if (port !== undefined) await checkListener('absent')
      confirmCleanup()
    }
  }
}

interface JobWitness {
  state: string; total_count: string; completed_count: string; archive_generation_id: string
  block_fence: string; worker_fence: string; worker_owner_id: string | null; lease_until: Date | string
  lease_expired: boolean; terminal_operation_id: string | null
}
async function readJob(query: RecoveryArchiveRestoreJobQuery, jobId: string): Promise<JobWitness> {
  const result = await query(`SELECT state,total_count::text,completed_count::text,archive_generation_id::text,
    block_fence::text,worker_fence::text,worker_owner_id,lease_until,
    lease_until<=clock_timestamp() AS lease_expired,terminal_operation_id::text
    FROM public.meta_recovery_archive_jobs WHERE id=$1::uuid`, [jobId])
  assert.equal(result.rows.length, 1)
  return result.rows[0] as JobWitness
}
async function waitForJob(query: RecoveryArchiveRestoreJobQuery, jobId: string,
  ready: (row: JobWitness) => boolean): Promise<JobWitness> {
  const deadline = Date.now() + 180_000
  while (Date.now() < deadline) {
    const row = await readJob(query, jobId)
    if (ready(row)) return row
    assert.equal(['abandoned_partial', 'cancelled_zero_write', 'paused_retryable'].includes(row.state), false)
    await delay(25)
  }
  throw new Error('RECOVERY_LOCAL_BACKUP_MANUAL_JOB_TIMEOUT')
}
async function readChunks(query: RecoveryArchiveRestoreJobQuery, jobId: string) {
  return (await query(`SELECT chunk_index,state,committed_count::text,operation_id::text
    FROM public.meta_recovery_archive_job_chunks WHERE job_id=$1::uuid ORDER BY chunk_index`, [jobId])).rows as
    Array<{ chunk_index: number; state: string; committed_count: string | null; operation_id: string | null }>
}
async function assertOrdinaryWriterBlocked(pool: Pool, input: ManualTargetInput): Promise<void> {
  assertParentAttached()
  const { fenceWriterEntry, SheetWriterBlockedError } = require('../src/multitable/canonical-sheet-fence.ts') as typeof import('../src/multitable/canonical-sheet-fence')
  const client = await pool.connect()
  let reachedWrite = false
  try {
    assertParentAttached()
    await client.query('BEGIN')
    await assert.rejects(async () => {
      await fenceWriterEntry((text, values) => client.query(text, values), input.identity.sheetId)
      reachedWrite = true
      await client.query('UPDATE public.meta_records SET version=version+1 WHERE id=$1', [input.recordIds[0]])
    }, SheetWriterBlockedError)
    assert.equal(reachedWrite, false)
  } finally { await client.query('ROLLBACK'); client.release() }
}
async function assertRestoredRows(query: RecoveryArchiveRestoreJobQuery, input: ManualTargetInput): Promise<void> {
  const rows = (await query(`SELECT r.id,r.data,r.version,
    (SELECT count(*)::int FROM public.meta_record_revisions v WHERE v.record_id=r.id AND v.source='restore') AS restores
    FROM public.meta_records r WHERE r.sheet_id=$1 ORDER BY r.id`, [input.identity.sheetId])).rows
  assert.deepEqual(rows, input.recordIds.map(id => ({ id,
    data: { [input.fieldId]: 'captured', [input.attachmentFieldId]: id === input.recordId ? [input.attachmentId] : [] },
    version: id === input.recordId ? 4 : 3, restores: id === input.recordId ? 2 : 1 })))
}
async function assertRestoredAttachment(query: RecoveryArchiveRestoreJobQuery,
  input: Pick<ManualTargetInput, 'identity' | 'generationId' | 'recordId' | 'attachmentFieldId'
    | 'attachmentId' | 'attachmentBytes' | 'attachmentMetadata'>,
  readContentAddressed: (path: string) => Promise<{ bytes: Uint8Array }>): Promise<void> {
  // The applied stage identifies the adopted storage object for this captured attachment.
  const { rows } = await query(`SELECT a.record_id, a.field_id, a.filename, a.mime_type, a.size::text AS size_bytes,
      a.storage_provider, a.deleted_at, a.blob_purged_at, a.blob_purge_claimed_at, a.storage_file_id, a.storage_path,
      s.object_id::text AS adopted_id, s.plaintext_sha256 AS stage_sha256,
      s.source_version AS stage_source_version, s.size_bytes::text AS stage_size_bytes
    FROM public.multitable_attachments a
    JOIN public.meta_recovery_archive_attachment_stages s
      ON s.attachment_id=a.id AND s.sheet_id=a.sheet_id
    WHERE a.id=$1 AND a.sheet_id=$2 AND s.actor_id=$3::uuid AND s.generation_id=$4::uuid
      AND s.record_id=$5 AND s.field_id=$6 AND s.state='applied'`,
  [input.attachmentId, input.identity.sheetId, input.identity.actorId, input.generationId,
    input.recordId, input.attachmentFieldId])
  const expected = input.attachmentMetadata
  const sizeBytes = String(input.attachmentBytes.byteLength)
  const row = rows[0] as Record<string, unknown> | undefined
  assert.ok(rows.length === 1 && row
    && row.record_id === input.recordId && row.field_id === input.attachmentFieldId
    && row.filename === expected.filename && row.mime_type === expected.mimeType && row.size_bytes === sizeBytes
    && row.storage_provider === 'local' && row.deleted_at === null
    && row.blob_purged_at === null && row.blob_purge_claimed_at === null
    && row.stage_sha256 === expected.plaintextSha256 && row.stage_source_version === expected.sourceVersion
    && row.stage_size_bytes === sizeBytes && typeof row.adopted_id === 'string' && row.adopted_id.length > 0
    && row.storage_file_id === row.adopted_id
    && row.storage_path === `${row.adopted_id}/sha256-${expected.plaintextSha256}`,
  'RECOVERY_LOCAL_BACKUP_MANUAL_ATTACHMENT_METADATA_MISMATCH')
  const recovered = await readContentAddressed(row.storage_path)
  assert.ok(Buffer.from(recovered.bytes).equals(input.attachmentBytes),
    'RECOVERY_LOCAL_BACKUP_MANUAL_ATTACHMENT_BYTES_MISMATCH')
}
async function waitForDerivedEffects(query: RecoveryArchiveRestoreJobQuery, jobId: string): Promise<void> {
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    const rows = (await query(`SELECT count(*)::int AS total,count(completed_at)::int AS completed
      FROM public.meta_recovery_archive_derived_effects WHERE job_id=$1::uuid`, [jobId])).rows
    if ((rows[0] as { completed: number }).completed === 5001) {
      assert.deepEqual(rows, [{ total: 5001, completed: 5001 }]); return
    }
    await delay(50)
  }
  throw new Error('RECOVERY_LOCAL_BACKUP_MANUAL_DRAIN_TIMEOUT')
}
async function waitForNoListener(port: number): Promise<void> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (!(await canConnect(port))) return
    await delay(25)
  }
  throw new Error('RECOVERY_LOCAL_BACKUP_MANUAL_LISTENER_RESIDUE')
}

function launch(recoveryConfig: string, appConfig: string, targetRoot: string, port: number): ChildProcess {
  assertParentAttached()
  return registerChild(spawn(process.execPath, ['--import', 'tsx', launcher, recoveryConfig], {
    cwd: backend,
    env: targetEnvironment(appConfig, targetRoot, port),
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'ipc'],
  }))
}

function targetEnvironment(appConfig: string, targetRoot: string, port: number): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
    NODE_ENV: 'test', DATABASE_URL: process.env.DATABASE_URL,
    ATTACHMENT_PATH: process.env.ATTACHMENT_PATH, JWT_SECRET: process.env.JWT_SECRET,
    CONFIG_FILE: appConfig, SECRET_PROVIDER: 'env', CACHE_TYPE: 'memory',
    SKIP_PLUGINS: 'true', DISABLE_WORKFLOW: 'true', DISABLE_EVENT_BUS: 'true',
    APPROVAL_PROJECTION_SWEEP_DISABLED: '1', APPROVAL_SLA_SCHEDULER_DISABLED: '1',
    WEBHOOK_RETRY_SCHEDULER_DISABLED: '1', MULTITABLE_AI_LEDGER_RETENTION_DISABLED: '1',
    DINGTALK_GROUP_DELIVERY_RETENTION_DISABLED: '1', DINGTALK_DELIVERY_RETENTION_DISABLED: '1',
    MULTITABLE_RECOVERY_ARCHIVE_ENABLED: 'true', MULTITABLE_ENABLE_WRITER_FENCE: 'true',
    MULTITABLE_HISTORY_CONTIGUITY_STRICT: 'true', METASHEET_ENV_DIR: targetRoot,
    HOST: '127.0.0.1', PORT: String(port),
  }
}

async function probeFlagOff(input: ManualRollbackInput, appConfig: string, targetRoot: string): Promise<ManualRollbackResult> {
  assertParentAttached()
  const child = registerChild(fork(rollbackWitness, [], {
    cwd: backend, execArgv: ['--import', 'tsx'],
    env: { ...targetEnvironment(appConfig, targetRoot, 0),
      MULTITABLE_RECOVERY_ARCHIVE_ENABLED: 'false', MULTITABLE_ENABLE_WRITER_FENCE: 'false' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  }))
  child.stdout?.on('data', () => {})
  child.stderr?.on('data', () => {})
  let timer: NodeJS.Timeout | undefined
  try {
    return await new Promise<ManualRollbackResult>((resolve, reject) => {
      let result: ManualRollbackResult | undefined
      timer = setTimeout(() => reject(new Error('RECOVERY_LOCAL_ROLLBACK_TIMEOUT')), 180_000)
      child.once('error', () => reject(new Error('RECOVERY_LOCAL_ROLLBACK_LAUNCH_FAILED')))
      child.on('message', (message: { kind: string; result?: Partial<ManualRollbackResult>; code?: string; frames?: string[] } | null) => {
        if (message?.kind === 'flag-off-done') {
          const { responses, tableCount } = message.result ?? {}
          if (typeof tableCount !== 'number' || !Number.isSafeInteger(tableCount) || tableCount < ROLLBACK_MIN_TABLE_COUNT
            || !isDeepStrictEqual(responses, ROLLBACK_OFF_RESPONSES)) {
            reject(new Error('RECOVERY_LOCAL_ROLLBACK_RESULT_INVALID'))
            return
          }
          result = { responses: ROLLBACK_OFF_RESPONSES, tableCount }
        } else if (message?.kind === 'flag-off-error') {
          if (message.frames?.length) console.log(JSON.stringify({ phase: 'flag-off', frames: message.frames }))
          reject(new Error(message.code && /^RECOVERY_[A-Z0-9_]+$/.test(message.code)
            ? message.code : 'RECOVERY_LOCAL_ROLLBACK_FAILED'))
        }
      })
      child.once('exit', (code, signal) => {
        if (code === 0 && signal === null && result) resolve(result)
        else reject(new Error('RECOVERY_LOCAL_ROLLBACK_EARLY_EXIT'))
      })
      child.send(input, error => { if (error) reject(new Error('RECOVERY_LOCAL_ROLLBACK_IPC_FAILED')) })
    })
  } finally {
    clearTimeout(timer)
    await stopLauncher(child, false)
  }
}

async function reserveLoopbackPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return address.port
}

async function canConnect(port: number): Promise<boolean> {
  assertParentAttached()
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port })
    const finish = (connected?: boolean) => {
      socket.destroy()
      if (connected === undefined) reject(new Error('RECOVERY_LOCAL_BACKUP_MANUAL_LISTENER_UNCONFIRMED'))
      else resolve(connected)
    }
    socket.setTimeout(500)
    socket.once('connect', () => finish(true))
    socket.once('error', (error: NodeJS.ErrnoException) => finish(error.code === 'ECONNREFUSED' ? false : undefined))
    socket.once('timeout', () => finish())
  })
}

async function waitForListener(port: number): Promise<void> {
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    if (await canConnect(port)) return
    await delay(100)
  }
  throw new Error('RECOVERY_LOCAL_BACKUP_MANUAL_LISTENER_TIMEOUT')
}

async function waitForLocked(child: ChildProcess): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('RECOVERY_LOCAL_BACKUP_MANUAL_LOCK_TIMEOUT')), 120_000)
    let output = ''
    const consume = (chunk: Buffer | string) => {
      output = `${output}${chunk.toString()}`.slice(-512)
      if (output.includes('RECOVERY_LOCAL_CUSTODY_LOCKED')) {
        clearTimeout(timer)
        resolve()
      }
    }
    child.stdout?.on('data', consume)
    child.stderr?.on('data', consume)
    child.once('error', () => { clearTimeout(timer); reject(new Error('RECOVERY_LOCAL_BACKUP_MANUAL_LAUNCH_FAILED')) })
    child.once('exit', () => { clearTimeout(timer); reject(new Error('RECOVERY_LOCAL_BACKUP_MANUAL_EARLY_EXIT')) })
  })
}

async function writePipeSecret(child: ChildProcess, secret: Uint8Array): Promise<void> {
  assertParentAttached()
  const pipe = child.stdio[3]
  assert.ok(pipe && 'end' in pipe)
  const payload = Buffer.from(secret)
  try {
    await new Promise<void>((resolve, reject) => {
      pipe.once('error', reject)
      pipe.end(payload, resolve)
    })
  } finally {
    payload.fill(0)
  }
}

async function stopLauncher(child: ChildProcess, requireGraceful: boolean): Promise<void> {
  let stopping = stoppingLaunchers.get(child)
  if (!stopping) {
    stopping = stopLauncherOnce(child, requireGraceful)
    stoppingLaunchers.set(child, stopping)
  }
  await stopping
  if (requireGraceful) assert.deepEqual({ code: child.exitCode, signal: child.signalCode }, { code: 0, signal: null })
}

async function stopLauncherOnce(child: ChildProcess, requireGraceful: boolean): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    if (requireGraceful) assert.deepEqual({ code: child.exitCode, signal: child.signalCode }, { code: 0, signal: null })
    return
  }
  const waitForExit = (timeoutMs: number) => new Promise<{ code: number | null; signal: NodeJS.Signals | null } | null>(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode }); return
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer)
      resolve({ code, signal })
    }
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit)
      resolve(null)
    }, timeoutMs)
    child.once('exit', onExit)
  })
  const exited = waitForExit(60_000)
  child.kill('SIGTERM')
  const result = await exited
  if (!result) {
    const stopped = waitForExit(10_000)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    if (!(await stopped) || requireGraceful) throw new Error('RECOVERY_LOCAL_BACKUP_MANUAL_STOP_TIMEOUT')
    return
  }
  if (requireGraceful) assert.deepEqual(result, { code: 0, signal: null })
}

process.once('disconnect', onParentDisconnect)
if (process.connected === false) void onParentDisconnect()

process.once('message', (input: ManualTargetInput) => {
  void (async () => {
    activeSecret = input.local.recoverySecret
    let cleanupPid: number | undefined
    try {
      assertParentAttached()
      const result = await run(input, () => { cleanupPid = process.pid })
      assertParentAttached()
      await send({ kind: 'manual-target-done', ...result })
    } catch (error) {
      process.exitCode = 1
      const code = error instanceof Error && /^RECOVERY_[A-Z0-9_]+$/.test(error.message)
        ? error.message : 'RECOVERY_LOCAL_BACKUP_MANUAL_TARGET_FAILED'
      const frames = error instanceof Error
        ? [...(error.stack ?? '').matchAll(/\/(verify-recovery-local-manual-(?:http\.ts|target\.mts)):(\d+)/g)]
          .map((match) => `${match[1]}:${match[2]}`) : []
      if (!parentCancellation.signal.aborted && process.connected !== false) {
        await send({ kind: 'manual-target-error', code, frames, cleanupPid }).catch(() => {})
      }
    } finally {
      activeSecret?.fill(0)
      activeSecret = undefined
      runSettled = true
      process.removeListener('disconnect', onParentDisconnect)
      if (process.connected) process.disconnect()
    }
  })()
})
