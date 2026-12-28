/**
 * MO-H0: run the hard-rule scan apart from the application's traffic.
 *
 * The scan reads every referencing row, so it gets a database connection of its own (the application pool stays free),
 * a limit per check and one for the whole run, no JIT (compiling a thousand statements costs more than running them),
 * one run at a time across all replicas, and it stops when the caller goes away. A check its limit or the total budget
 * cuts short is reported as incomplete, and the report is then not clean.
 */
import { Client, type ClientConfig } from 'pg'
import { createLogger } from '../core/logger'
import { databaseConnectionConfig } from '../integration/db/connection-config'
import { secretManager } from '../security/SecretManager'
import { HARD_RULE_SPEC, readHardRuleScan, runHardRuleCheck, type HardRuleReport } from './hard-rule-scanner'
import type { ScanSpec } from './hard-rule-types'

export interface HardRuleScanBudget { checkMs: number; totalMs: number }

/** A check gets as long as a statement of the application gets. The whole run stops after four minutes, so that the
 *  report still gets through the reverse proxy, which gives a request five (`proxy_read_timeout` in docker/nginx.conf). */
export const HARD_RULE_SCAN_BUDGET: HardRuleScanBudget = { checkMs: 30_000, totalMs: 240_000 }

/** The advisory lock that allows one scan at a time on a database. */
export const HARD_RULE_SCAN_LOCK = 'metasheet.hard-rule-scan'

export class HardRuleScanBusyError extends Error {
  constructor() { super('a hard-rule scan is already running') }
}

export class HardRuleScanCancelledError extends Error {
  constructor() { super('the hard-rule scan was cancelled') }
}

export interface HardRuleScanOptions {
  /** Aborted when the caller goes away: the statement in flight is cancelled and no further check starts. */
  signal?: AbortSignal
  budget?: Partial<HardRuleScanBudget>
  spec?: ScanSpec
}

const logger = createLogger('hard-rule-scan')

/** `query_canceled`: the statement hit its limit, or was cancelled. */
const CANCELLED = '57014'

/** The longest a cancel request is waited for once connected. */
const CANCEL_REQUEST_MS = 5_000

/** True once the server says it ran the request. False leaves open that it is still on its way. */
async function cancelBackend(config: ClientConfig, pid: number): Promise<boolean> {
  const canceller = new Client({ ...config, query_timeout: CANCEL_REQUEST_MS })
  canceller.on('error', () => undefined)
  try {
    await canceller.connect()
    await canceller.query('SELECT pg_cancel_backend($1)', [pid])
    return true
  } catch {
    // The statement's own limit still ends it.
    return false
  } finally {
    await canceller.end().catch(() => undefined)
  }
}

/** The server saying the process was told to end, a connection exception, or a socket that broke (no SQLSTATE, or a
 *  system error name): what ending one's own process looks like when it works. */
const connectionGone = (code: unknown): boolean =>
  typeof code !== 'string' || code === '57P01' || code.startsWith('08') || code.startsWith('E')

/**
 * Ends the server process the scan's transaction runs in. One message, so that a pooler keeps the process ours until
 * all of it is answered; it also leaves a transaction a failed statement has aborted. A process that could not be ended
 * goes back to the pool with a cancel possibly still on its way, so that is logged.
 */
async function endOwnProcess(client: Client): Promise<void> {
  const failed = (why: string): void => logger.error(`an unanswered cancel request could not be fenced off: ${why}`)
  try {
    const answers = await client.query('ROLLBACK; SELECT pg_terminate_backend(pg_backend_pid()) AS ended') as unknown as
      Array<{ rows: Array<{ ended?: boolean }> }>
    if (answers[1]?.rows[0]?.ended !== true) failed('the server did not end the process')
  } catch (error) {
    const code = (error as { code?: unknown }).code
    if (!connectionGone(code)) failed(`SQLSTATE ${String(code)}`)
  }
}

export async function runHardRuleScan(options: HardRuleScanOptions = {}): Promise<HardRuleReport> {
  const budget = { ...HARD_RULE_SCAN_BUDGET, ...options.budget }
  const spec = options.spec ?? HARD_RULE_SPEC
  const { signal } = options
  const stopIfCancelled = (): void => { if (signal?.aborted) throw new HardRuleScanCancelledError() }
  stopIfCancelled()
  const { connectionString, ssl } = databaseConnectionConfig(secretManager)
  const config: ClientConfig = { connectionString, ssl, application_name: 'metasheet-hard-rule-scan', connectionTimeoutMillis: 10_000 }
  const client = new Client(config)
  client.on('error', () => undefined)
  await client.connect()
  // The server process of this transaction, asked for inside it: behind a connection pooler the process id the
  // protocol handed out when connecting need not be it.
  let backend: number | null = null
  let cancelling: Promise<boolean> | null = null
  const cancel = (): void => { if (backend !== null) cancelling = cancelBackend(config, backend) }
  signal?.addEventListener('abort', cancel, { once: true })
  // A cancel names a server process, and behind a transaction pooler that process serves other callers as soon as this
  // transaction ends: a request still on its way would stop one of their queries. So no further one is sent from here
  // on, and the one sent is answered before the transaction ends. When nobody can say it ran (the wait ran out, or the
  // connection broke), the process is ended instead, so that it serves nobody else. True when that was called for.
  let settled: Promise<boolean> | null = null
  const settleCancel = (): Promise<boolean> => settled ??= (async () => {
    signal?.removeEventListener('abort', cancel)
    if (cancelling === null || await cancelling) return false
    await endOwnProcess(client)
    return true
  })()
  const query = (sql: string, params?: unknown[]) => client.query(sql, params as unknown[])
  try {
    await query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    backend = Number((await query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid)
    stopIfCancelled()
    const lock = await query('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS got', [HARD_RULE_SCAN_LOCK])
    if (lock.rows[0]?.got !== true) throw new HardRuleScanBusyError()
    await query('SET LOCAL jit = off')
    const deadline = Date.now() + budget.totalMs
    const report = await readHardRuleScan(query, spec, async (check, catalog) => {
      stopIfCancelled()
      const left = deadline - Date.now()
      if (left <= 0) return { state: 'incomplete' }
      // A failed statement aborts a transaction; the savepoint keeps the snapshot for the checks after this one.
      await query('SAVEPOINT hard_rule_check')
      await query(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(Math.min(budget.checkMs, left)))}`)
      try {
        const run = await runHardRuleCheck(query, spec, catalog, check)
        await query('RELEASE SAVEPOINT hard_rule_check')
        return run
      } catch (error) {
        if ((error as { code?: string }).code !== CANCELLED) throw error
        await query('ROLLBACK TO SAVEPOINT hard_rule_check')
        stopIfCancelled()
        return { state: 'incomplete' }
      }
    })
    if (await settleCancel()) throw new HardRuleScanCancelledError()
    await query('COMMIT')
    return report
  } catch (error) {
    // A cancel can land on a statement between two checks.
    stopIfCancelled()
    throw error
  } finally {
    await settleCancel()
    await client.end().catch(() => undefined)
  }
}
