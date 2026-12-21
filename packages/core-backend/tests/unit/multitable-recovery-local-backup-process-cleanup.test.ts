import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'
import { join } from 'node:path/posix'
import { ROLLBACK_MIN_TABLE_COUNT } from '../../scripts/verify-recovery-local-rollback-contract'
import type { ManualTargetResult } from '../../scripts/verify-recovery-local-scenarios'
import * as ts from 'typescript'
import { describe, expect, it } from 'vitest'

class Worker extends EventEmitter {
  readonly pid = 42
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  constructor(private readonly result: number, private readonly reportError: boolean,
    private readonly receiptMode = 'valid') { super() }
  send(input: { scenario: string; generationId: string; backupDigest: string }, callback: (error: Error | null) => void) {
    const respond = () => {
      callback(null)
      const failure = { kind: 'manual-target-error', code: 'RECOVERY_LOCAL_SYNTHETIC_FAILURE',
        cleanupPid: this.receiptMode === 'valid' ? undefined : this.pid }
      const done = {
        kind: 'manual-target-done',
        rollbackTableCount: this.receiptMode === 'one-table-short' ? ROLLBACK_MIN_TABLE_COUNT - 1 : ROLLBACK_MIN_TABLE_COUNT,
        databaseOid: this.receiptMode === 'bad-oid' ? '' : '11',
        scenario: this.receiptMode === 'wrong-scenario' ? 'unknown' : input.scenario,
        generationId: this.receiptMode === 'wrong-generation' ? 'other' : input.generationId,
        backupDigest: this.receiptMode === 'wrong-backup' ? 'b'.repeat(64) : input.backupDigest,
        staleWorkerClaimQualified: this.receiptMode === 'tuple-only' ? false : input.scenario === 'stale-worker',
      }
      this.emit('message', this.reportError ? failure : done)
      if (this.receiptMode === 'error-then-done') this.emit('message', done)
      if (this.receiptMode === 'error-then-error') this.emit('message', failure)
      if (this.receiptMode === 'late-exit') return
      if (this.receiptMode === 'late-error') this.emit('message', failure)
      if (this.receiptMode === 'signal') this.signalCode = 'SIGTERM'
      else this.exitCode = this.result
      this.emit('exit', this.exitCode, this.signalCode)
      if (!this.receiptMode.endsWith('missing-close')) this.emit('close', this.exitCode, this.signalCode)
    }
    if (this.receiptMode === 'timeout') setTimeout(respond, 5)
    else queueMicrotask(respond)
  }
  kill() {
    this.exitCode = 0
    this.emit('exit', 0, null)
    this.emit('close', 0, null)
  }
}

function fixture(exitCode: number, forkError?: Error, reportError = false, receiptMode = 'valid') {
  const source = readFileSync(new URL('../../scripts/verify-recovery-local-backup.mts', import.meta.url), 'utf8')
  const parsed = ts.createSourceFile('backup.mts', source, ts.ScriptTarget.ESNext, true)
  const names = ['runManualTargetChild', 'waitForChildExit']
  const functions = parsed.statements.filter((statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement) && names.includes(statement.name?.text ?? ''))
  expect(functions.map(fn => fn.name!.text).sort()).toEqual([...names].sort())
  // Execute the real private functions without the native script's top-level entrypoint.
  const program = ts.transpileModule(`${functions.map(fn => fn.getText(parsed)).join('\n')}\nrunManualTargetChild`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None },
  })
  const child = new Worker(exitCode, reportError, receiptMode)
  const children = new Set<Worker>()
  const run = new Script(program.outputText).runInNewContext({
    ROLLBACK_MIN_TABLE_COUNT,
    assert, join, fork: () => { if (forkError) throw forkError; return child }, children, clearTimeout,
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, receiptMode === 'missing-close' && ms === 10_000 ? 0 : ms),
    require: { resolve: () => 'tsx/cjs' }, process: { env: {} },
    args: { workRoot: '/synthetic-owned' }, manualTargetPath: '/synthetic-owned/worker',
    targetAttachmentPath: '/synthetic-owned/target/attachments', jwtSecret: 'synthetic-only',
  }) as (input: { scenario: string; generationId: string; backupDigest: string; local: { archivePath: string; custodyPath: string; recoverySecret: Uint8Array } }, url: URL) => Promise<ManualTargetResult>
  return { run, child, children }
}

type Role = 'manual' | 'worker'
type Failure = 'business' | 'pool' | 'manager' | 'launcher' | 'launcher-signal' | 'launcher-error' | 'mismatched-pid' | 'bad-code'
  | 'early-only' | 'sessions' | 'identity' | 'signal' | 'late-error' | 'late-exit' | 'timeout'
  | 'error-then-done' | 'error-then-error' | 'error-missing-close'
  | 'listener' | 'probe-timeout' | 'probe-error' | 'prior-residue'

// Run the actual IPC handler and failure-finally path in an isolated Node child.
// Replace all database, service, custody and filesystem IO before evaluating it.
function forkFailingChild(role: Role, failure: Failure) {
  const path = role === 'manual' ? '../../scripts/verify-recovery-local-manual-target.mts'
    : '../utils/recovery-archive-process-worker.ts'
  const parsed = ts.createSourceFile(path, readFileSync(new URL(path, import.meta.url), 'utf8'), ts.ScriptTarget.ESNext, true)
  const functions = ['run', 'send', 'registerChild', 'assertParentAttached', 'onParentDisconnect', 'waitForNoListener', 'canConnect']
  const statements = parsed.statements.filter(statement =>
    ts.isFunctionDeclaration(statement) && functions.includes(statement.name?.text ?? '')
    || statement.getText(parsed).startsWith("process.once('message'")
    || statement.getText(parsed).startsWith('if (process.env.METASHEET_ARCHIVE_PROCESS_FIXTURE'))
  const program = ts.transpileModule(statements.map(s => s.getText(parsed)).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  })
  const prelude = `
    const assert = require('node:assert/strict')
    const { EventEmitter } = require('node:events')
    const { join, dirname } = require('node:path/posix')
    const parentCancellation = new AbortController(), ownedChildren = new Set()
    let activeSecret, runSettled
    const stages = [], sendIpc = process.send.bind(process), mode = ${JSON.stringify(failure)}
    process.send = (message, handle, options, done) => {
      if (mode === 'mismatched-pid') message.cleanupPid = process.pid + 1
      if (mode === 'bad-code') message.code = 'unrecognized'
      if (mode === 'early-only' && stages.includes('pool')) return done()
      return sendIpc({ ...message, stages }, handle, options, done)
    }
    class Pool {
      async query() { return { rows: [{ database_name: 'target' }] } }
      async connect() { return { query: async () => ({}), release() { stages.push('release') } } }
      async end() { stages.push('pool'); if (mode === 'pool') throw new Error('pool failed') }
    }
    const poolManager = { async close() { stages.push('manager'); if (mode === 'manager') throw new Error('manager failed') } }
    const writeFile = async () => {}, probeFlagOff = async () => ({}), reserveLoopbackPort = async () => 1
    const waitForLocked = async () => { if (mode !== 'prior-residue') throw new Error('RECOVERY_LOCAL_SYNTHETIC_FAILURE') }
    const waitForListener = async () => {}, writePipeSecret = async () => {}
    const fetch = async () => ({ status: 200, json: async () => ({ data: { token: 'synthetic' } }) })
    let now = 0
    const Date = { now: () => now }, delay = async () => { now += 10_000 }
    const connect = ({ port }) => {
      assert.equal(port, 1)
      const socket = Object.assign(new EventEmitter(), { setTimeout() {}, destroy() {} })
      queueMicrotask(() => {
        if (stages.includes('launcher')) {
          const checked = stages.includes('probe')
          stages.push('probe')
          if (mode === 'listener' || (mode === 'prior-residue' && !checked)) return socket.emit('connect')
          if (mode === 'probe-timeout') return socket.emit('timeout')
          if (mode === 'probe-error') return socket.emit('error', { code: 'EMFILE' })
        }
        socket.emit('error', { code: 'ECONNREFUSED' })
      })
      return socket
    }
    const stopLauncher = async child => {
      if (mode === 'launcher-signal') child.emit('exit', null, 'SIGTERM')
      else if (mode === 'launcher-error') child.emit('exit', 1, null)
      else if (mode !== 'launcher') { child.emit('exit', 0, null); stages.push('launcher') }
    }
    const objectStore = {}, createFixtureKeyCustody = () => ({}), createRecoveryArchiveWorkerAuthorization = () => ({})
    const createLocalCustodySession = () => ({ unlock() {}, admitForArchive() {}, lock() { stages.push('lock') } })
    const createLocalCustodyStore = async () => ({ readBackup: async () => ({}) })
    const createRecoveryArchiveFileStoreProvider = async () => ({})
    const selectRecoveryArchiveRestoreJobCandidate = transaction => transaction(async () => {
      throw Object.assign(new Error(), { code: 'RECOVERY_LOCAL_TRANSACTION_FAILED' })
    })
  `
  return spawn(process.execPath, ['--eval', `${prelude}
    ;(require => {
      const launch = () => registerChild(new EventEmitter())
      ${program.outputText}
    })(() => ({ Pool, poolManager, restoreImportedManualArchiveOverHttp: async () => 'job' }))`], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'advanced',
    env: { NODE_ENV: 'test', DATABASE_URL: 'synthetic', JWT_SECRET: 'synthetic',
      ATTACHMENT_PATH: failure === 'prior-residue' ? '/owned/stale-target/attachments' : '/owned/target/attachments',
      MULTITABLE_RECOVERY_ARCHIVE_ENABLED: 'true',
      MULTITABLE_ENABLE_WRITER_FENCE: 'true', METASHEET_REAL_DB_TEST_STEP: '1', METASHEET_ARCHIVE_PROCESS_FIXTURE: '1' },
  })
}

function cleanupFixture(role: Role, failure: Failure = 'business') {
  const source = readFileSync(new URL('../../scripts/verify-recovery-local-backup.mts', import.meta.url), 'utf8')
  const parsed = ts.createSourceFile('backup.mts', source, ts.ScriptTarget.ESNext, true)
  const functions = parsed.statements.filter(ts.isFunctionDeclaration)
  const body = functions.find(fn => fn.name?.text === 'main')!.body!.statements
  const start = body.findIndex(statement => statement.getText(parsed).startsWith('const cleanupFailures'))
  expect(start).toBeGreaterThan(0)
  // Keep the driver's cleanup, residue census and primary error propagation intact.
  const selected = ['runManualTargetChild', 'runWorker', 'stopChild', 'waitForChildExit', 'dropOwnedDatabase',
    'assertBackendCount', 'backendCount', 'databaseCount', 'quoteIdentifier']
  const driver = functions.filter(fn => selected.includes(fn.name?.text ?? '')).map(fn => fn.getText(parsed))
  const program = ts.transpileModule(`${driver.join('\n')}
    async function run() {
      let primaryError
      try { await ${role === 'manual' ? 'runManualTargetChild' : 'runWorker'}(input, targetUrl) }
      catch (error) { primaryError = error }
      ${body.slice(start).map(statement => statement.getText(parsed)).join('\n')}
    }
    run`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } })
  const events: string[] = []
  const children = new Set<ChildProcess>()
  const messages: Array<{ code: string; stages: string[] }> = []
  const names = { source: 'source', target: 'target', staleTarget: 'stale_target' }
  const identity = { name: names.target, oid: '12', owner: 'owner', system_identifier: '123' }
  const recoverySecret = new Uint8Array(32).fill(1)
  const root = failure === 'prior-residue' ? '/owned/stale-target' : '/owned/target'
  const admin = {
    async query(sql: string) {
      if (sql.includes('pg_control_system')) {
        events.push('identity')
        return { rows: [failure === 'identity' ? { ...identity, oid: '13' } : identity] }
      }
      if (sql.includes('pg_stat_activity')) { events.push('sessions'); return { rows: [{ count: Number(failure === 'sessions') }] } }
      if (sql.startsWith('DROP DATABASE')) events.push(sql)
      if (sql.startsWith('SELECT 1 ')) events.push('absent')
      return { rows: sql.startsWith('SELECT count') ? [{ count: 0 }] : [] }
    },
    async end() { events.push('admin') },
  }
  const run = new Script(program.outputText).runInNewContext({
    ROLLBACK_MIN_TABLE_COUNT,
    assert: { ...assert, deepEqual: (actual: unknown, expected: unknown) => expect(actual).toEqual(expected) },
    join, randomUUID, children, clearTimeout, admin, names, prefix: 'synthetic',
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn,
      (['late-exit', 'error-missing-close'].includes(failure) && ms === 10_000) || (failure === 'timeout' && ms === 600_000) ? 0 : ms),
    fork() {
      const child = ['late-exit', 'late-error', 'signal', 'timeout', 'error-then-done', 'error-then-error', 'error-missing-close'].includes(failure)
        ? new Worker(failure === 'timeout' ? 0 : 1, failure !== 'late-error', failure) : forkFailingChild(role, failure)
      child.on('message', (message: { code: string; stages: string[] }) => messages.push(message))
      child.once('exit', code => events.push(`exit:${code}`))
      return child
    },
    require: { resolve: () => 'synthetic' }, process: { env: {} }, args: { workRoot: '/owned' },
    workerPath: 'synthetic', manualTargetPath: 'synthetic', jwtSecret: 'synthetic',
    targetUrl: new URL('postgresql://synthetic@127.0.0.1:9/target'), recoverySecret,
    input: { scenario: failure === 'prior-residue' ? 'stale-worker' : 'process-crash', phase: 'finish',
      backupDigest: 'a'.repeat(64), databaseName: 'target', expectedDatabaseName: 'target',
      identity: { actorId: 'synthetic' }, local: { archivePath: join(root, 'archive'), custodyPath: join(root, 'custody'), recoverySecret } },
    custodySessions: new Set(), sourceCreated: false, targetCreated: true, staleTargetCreated: false,
    ownedDatabases: new Map([[names.target, identity]]), sourceRuntime: undefined, staleTargetRuntime: undefined,
    targetRuntime: { pool: { async end() { events.push('parent-pool') } } },
    workRootCreated: true, rm: async (path: string) => { events.push(`rm:${path}`) }, existingPathCount: async () => 0,
  }) as () => Promise<unknown>
  return { run, children, messages, events, recoverySecret }
}

describe('local backup parent process cleanup', () => {
  it.each(['manual', 'worker'] as const)('preserves %s failure after confirmed exit 1 and cleans only the owned target', async role => {
    const f = cleanupFixture(role)
    const error = role === 'manual' ? 'RECOVERY_LOCAL_SYNTHETIC_FAILURE' : 'RECOVERY_LOCAL_TRANSACTION_FAILED'
    await expect(f.run()).rejects.toThrow(error)
    if (role === 'worker') expect(f.messages.map(message => message.code)).toEqual([error, 'archive_process_worker_failed'])
    expect(f.messages.at(-1)?.stages).toEqual(role === 'manual' ? ['launcher', 'pool', 'manager', 'probe'] : ['release', 'lock', 'pool'])
    expect(f.events).toEqual(['exit:1', 'parent-pool', 'identity', 'sessions', 'DROP DATABASE "target"', 'absent',
      'rm:/owned', 'sessions', 'admin'])
    expect(f.children.size).toBe(0)
    expect(f.recoverySecret.every(byte => byte === 0)).toBe(true)
  })

  it.each(['listener', 'probe-timeout', 'probe-error', 'prior-residue'] as const)(
    'withholds cleanup after launcher exit 0 if listener absence is unproven at %s', async failure => {
      const f = cleanupFixture('manual', failure)
      await expect(f.run()).rejects.toThrow('RECOVERY_LOCAL_BACKUP_CLEANUP_FAILED')
      expect(f.messages.at(-1)?.stages).toEqual(failure === 'prior-residue'
        ? ['launcher', 'probe', 'pool', 'manager'] : ['launcher', 'pool', 'manager', 'probe'])
      expect(f.events).toEqual(['exit:1', 'parent-pool', 'sessions', 'admin'])
    })

  it.each([
    ['manual', 'launcher'], ['manual', 'launcher-signal'], ['manual', 'manager'], ['manual', 'pool'],
    ['manual', 'launcher-error'], ['manual', 'timeout'],
    ['manual', 'bad-code'], ['worker', 'bad-code'],
    ['worker', 'pool'], ['manual', 'mismatched-pid'], ['manual', 'signal'], ['manual', 'late-error'], ['manual', 'late-exit'],
    ['manual', 'error-then-done'], ['manual', 'error-then-error'], ['manual', 'error-missing-close'],
    ['worker', 'mismatched-pid'], ['worker', 'early-only'], ['manual', 'sessions'], ['worker', 'identity'],
  ] as const)('retains owned resources when %s shutdown or database proof fails at %s', async (role, failure) => {
    const f = cleanupFixture(role, failure)
    await expect(f.run()).rejects.toThrow('RECOVERY_LOCAL_BACKUP_CLEANUP_FAILED')
    expect(f.events).toContain(failure === 'signal' ? 'exit:null' : ['late-exit', 'timeout'].includes(failure) ? 'exit:0' : 'exit:1')
    expect(f.events).toContain('parent-pool')
    expect(f.events.at(-1)).toBe('admin')
    expect(f.events.some(event => /^(DROP|rm:)/.test(event))).toBe(false)
    expect(f.children.size).toBe(failure === 'sessions' || failure === 'identity' ? 0 : 1)
  })

  it.each([0, 1])('scrubs the secret for a minimum-table receipt when the worker exits with %i', async exitCode => {
    const f = fixture(exitCode)
    const recoverySecret = new Uint8Array(32).fill(1)
    const input = { scenario: 'process-crash', generationId: 'generation', backupDigest: 'a'.repeat(64), local: { archivePath: '/synthetic-owned/target/archive',
      custodyPath: '/synthetic-owned/target/custody', recoverySecret } }
    const operation = f.run(input, new URL('postgresql://synthetic@127.0.0.1:9/synthetic'))
    if (exitCode === 0) await expect(operation).resolves.toEqual({ scenario: 'process-crash',
      generationId: 'generation', backupDigest: 'a'.repeat(64), databaseOid: '11',
      rollbackTableCount: ROLLBACK_MIN_TABLE_COUNT, staleWorkerClaimQualified: false })
    else await expect(operation).rejects.toThrow('RECOVERY_LOCAL_BACKUP_WORKER_STOP_FAILED')
    expect(recoverySecret.every(byte => byte === 0)).toBe(true)
    expect(f.children.has(f.child)).toBe(exitCode !== 0)
  })

  it('scrubs its secret copy before rethrowing a synchronous child creation error', async () => {
    const error = new Error('synthetic child creation failure')
    const f = fixture(0, error)
    const recoverySecret = new Uint8Array(32).fill(1)
    const input = { scenario: 'process-crash', generationId: 'generation', backupDigest: 'a'.repeat(64), local: { archivePath: '/synthetic-owned/target/archive',
      custodyPath: '/synthetic-owned/target/custody', recoverySecret } }
    await expect(f.run(input, new URL('postgresql://synthetic@127.0.0.1:9/synthetic'))).rejects.toBe(error)
    expect(recoverySecret.every(byte => byte === 0)).toBe(true)
    expect([...f.children]).toEqual([])
  })

  it('scrubs its secret copy after a worker-reported failure and normal exit', async () => {
    const f = fixture(0, undefined, true)
    const recoverySecret = new Uint8Array(32).fill(1)
    const input = { scenario: 'process-crash', generationId: 'generation', backupDigest: 'a'.repeat(64), local: { archivePath: '/synthetic-owned/target/archive',
      custodyPath: '/synthetic-owned/target/custody', recoverySecret } }
    await expect(f.run(input, new URL('postgresql://synthetic@127.0.0.1:9/synthetic')))
      .rejects.toThrow('RECOVERY_LOCAL_SYNTHETIC_FAILURE')
    expect(recoverySecret.every(byte => byte === 0)).toBe(true)
    expect([...f.children]).toEqual([])
  })

  it.each(['a repeated completion', 'a completion for another generation', 'a failure'])(
    'refuses %s after a valid completion and before exit 0', async secondTerminal => {
      const f = fixture(0, undefined, false, 'late-exit')
      const recoverySecret = new Uint8Array(32).fill(1)
      const input = { scenario: 'process-crash', generationId: 'generation', backupDigest: 'a'.repeat(64),
        local: { archivePath: '/synthetic-owned/target/archive',
          custodyPath: '/synthetic-owned/target/custody', recoverySecret } }
      f.child.once('message', (done: ManualTargetResult & { kind: 'manual-target-done' }) => {
        setImmediate(() => {
          if (secondTerminal === 'a failure') {
            f.child.emit('message', { kind: 'manual-target-error', code: 'RECOVERY_LOCAL_SYNTHETIC_FAILURE',
              cleanupPid: f.child.pid })
          } else {
            const generationId = secondTerminal === 'a completion for another generation' ? 'other' : done.generationId
            f.child.emit('message', { ...done, generationId })
          }
          f.child.exitCode = 0
          f.child.emit('exit', 0, null)
          f.child.emit('close', 0, null)
        })
      })
      await expect(f.run(input, new URL('postgresql://synthetic@127.0.0.1:9/synthetic')))
        .rejects.toThrow('RECOVERY_LOCAL_BACKUP_MANUAL_TARGET_DUPLICATE_TERMINAL')
      expect(f.children.has(f.child)).toBe(true)
      expect(recoverySecret.every(byte => byte === 0)).toBe(true)
    })

  it('refuses a second stale-worker completion queued between exit and IPC close', async () => {
    const f = fixture(0, undefined, false, 'late-exit')
    const recoverySecret = new Uint8Array(32).fill(1)
    const input = { scenario: 'stale-worker', generationId: 'generation', backupDigest: 'a'.repeat(64),
      local: { archivePath: '/synthetic-owned/stale-target/archive',
        custodyPath: '/synthetic-owned/stale-target/custody', recoverySecret } }
    f.child.once('message', done => {
      f.child.exitCode = 0
      setImmediate(() => {
        f.child.emit('exit', 0, null)
        setImmediate(() => {
          f.child.emit('message', done)
          f.child.emit('close', 0, null)
        })
      })
    })
    await expect(f.run(input, new URL('postgresql://synthetic@127.0.0.1:9/synthetic')))
      .rejects.toThrow('RECOVERY_LOCAL_BACKUP_MANUAL_TARGET_DUPLICATE_TERMINAL')
    expect(f.children.has(f.child)).toBe(true)
    expect(recoverySecret.every(byte => byte === 0)).toBe(true)
  })

  it('keeps the target tracked when a successful exit is missing IPC close', async () => {
    const f = fixture(0, undefined, false, 'missing-close')
    const recoverySecret = new Uint8Array(32).fill(1)
    const input = { scenario: 'process-crash', generationId: 'generation', backupDigest: 'a'.repeat(64),
      local: { archivePath: '/synthetic-owned/target/archive',
        custodyPath: '/synthetic-owned/target/custody', recoverySecret } }
    await expect(f.run(input, new URL('postgresql://synthetic@127.0.0.1:9/synthetic')))
      .rejects.toThrow('RECOVERY_LOCAL_BACKUP_MANUAL_TARGET_CLOSE_TIMEOUT')
    expect(f.children.has(f.child)).toBe(true)
    expect(recoverySecret.every(byte => byte === 0)).toBe(true)
  })

  it.each(['wrong-scenario', 'wrong-generation', 'wrong-backup', 'tuple-only', 'bad-oid', 'one-table-short'])(
    'refuses a stale-worker receipt with %s and still scrubs the secret', async mode => {
      const f = fixture(0, undefined, false, mode)
      const recoverySecret = new Uint8Array(32).fill(1)
      const input = { scenario: 'stale-worker', generationId: 'generation', backupDigest: 'a'.repeat(64),
        local: { archivePath: '/synthetic-owned/stale-target/archive',
          custodyPath: '/synthetic-owned/stale-target/custody', recoverySecret } }
      await expect(f.run(input, new URL('postgresql://synthetic@127.0.0.1:9/synthetic')))
        .rejects.toThrow('RECOVERY_LOCAL_ROLLBACK_RESULT_INVALID')
      expect(recoverySecret.every(byte => byte === 0)).toBe(true)
      expect([...f.children]).toEqual([])
    })

  it('refuses an invalid scenario before launching the child', async () => {
    const f = fixture(0)
    const recoverySecret = new Uint8Array(32).fill(1)
    await expect(f.run({ scenario: 'unknown', generationId: 'generation', backupDigest: 'a'.repeat(64),
      local: { archivePath: '/synthetic-owned/target/archive',
        custodyPath: '/synthetic-owned/target/custody', recoverySecret } },
    new URL('postgresql://synthetic@127.0.0.1:9/synthetic')))
      .rejects.toThrow('RECOVERY_LOCAL_BACKUP_MANUAL_SCENARIO_REFUSED')
    expect(recoverySecret.every(byte => byte === 0)).toBe(true)
  })

})
