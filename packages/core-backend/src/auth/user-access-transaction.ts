import type { PoolClient, QueryResult, QueryResultRow } from 'pg'
import { Logger } from '../core/logger'
import { transaction as helperTransaction } from '../db/pg'
import { poolManager } from '../integration/db/connection-pool'
import { acquireExclusiveUserBatchGate, UserAccessDeadlineError, type ExclusiveUserBatchGateOptions } from './user-access-lock'
import { bindUserAccessScopeClient, runInUserAccessScope, userAccessRefusal } from './user-access-scope'

/**
 * The transaction of a writer or reader that holds user keys.
 *
 * It is the transaction of the connection pool, with three things added:
 * - what it declares is remembered for as long as it is open, so that a transaction opened inside
 *   its handler cannot wait for a key this one holds (see user-access-scope);
 * - with a deadline, the whole transaction, its COMMIT included, ends by that time: when it has
 *   not, the connection is destroyed, so that the request stops waiting;
 * - after a connection was destroyed a second connection confirms that the server process is gone,
 *   and with it the keys it held, before the failure is handed to the caller. A process that is
 *   still there (it may sit in a lock wait and not have noticed) is terminated and looked for again;
 * - a transaction that declared a complete set of users and was refused a user outside it does not
 *   commit, also when the code that met the refusal went on.
 */

export type UserAccessTransactionClient = {
  query: <R extends QueryResultRow = QueryResultRow>(sql: string, params?: unknown[]) => Promise<QueryResult<R>>
  __rawClient?: PoolClient
  /** False after this checkout ends; absent if the runner does not know. */
  __isBorrowed?: () => boolean
}

export type UserAccessTransactionOptions = Readonly<{
  /** Epoch milliseconds by which the transaction, its COMMIT included, must have ended. */
  deadlineAt?: number
}>

export const USER_ACCESS_OUTCOME_UNKNOWN_CODE = 'USER_ACCESS_OUTCOME_UNKNOWN'
export const USER_ACCESS_OUTCOME_UNKNOWN_HTTP_STATUS = 503
export const USER_ACCESS_OUTCOME_UNKNOWN_MESSAGE = 'The change may have taken effect; check the current state before trying again.'

/**
 * The deadline passed while the transaction was committing: whether it committed is not known to
 * this process. It is not a busy answer and it is not retryable as it is.
 */
export class UserAccessOutcomeUnknownError extends Error {
  readonly code = USER_ACCESS_OUTCOME_UNKNOWN_CODE
  readonly retryable = false
  constructor() {
    super('The change may or may not have been committed.')
    this.name = 'UserAccessOutcomeUnknownError'
  }
}

/** How long the witness looks for the server process before it terminates it, and again after. */
export const USER_ACCESS_WITNESS_WAIT_MS = 2000
export const USER_ACCESS_WITNESS_POLL_MS = 50

const logger = new Logger('UserAccessTransaction')

type PoolTransaction = <R>(handler: (client: UserAccessTransactionClient) => Promise<R>) => Promise<R>

type Seams = {
  transaction: PoolTransaction
  query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>
  now: () => number
  sleep: (ms: number) => Promise<void>
}

// The pool is reached only when a transaction is opened or a witness looks: nothing is read at load.
const defaultSeams: Seams = {
  transaction: ((handler) => poolManager.get().transaction(handler as never)) as PoolTransaction,
  query: (sql, params) => poolManager.get().query(sql, params),
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}

const WITNESS_PRESENT = 'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity WHERE pid = $1::int4) AS present'
const WITNESS_TERMINATE = 'SELECT pg_catalog.pg_terminate_backend($1::int4) AS terminated'

/** The two statements of the witness, as they are issued. */
export const USER_ACCESS_WITNESS_STATEMENTS = Object.freeze({ present: WITNESS_PRESENT, terminate: WITNESS_TERMINATE })

export type UserAccessWitness = 'gone' | 'gone_after_terminate' | 'still_present' | 'not_witnessed'

/**
 * Confirms on another connection that a server process is gone. Returns how it ended; it never
 * throws, because it runs while a failure is already on its way to the caller.
 */
export async function witnessBackendGone(pid: number | undefined, seams: Pick<Seams, 'query' | 'now' | 'sleep'> = defaultSeams): Promise<UserAccessWitness> {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return 'not_witnessed'
  const present = async (): Promise<boolean> => ((await seams.query(WITNESS_PRESENT, [pid])).rows[0] as { present?: unknown } | undefined)?.present !== false
  const goneWithin = async (ms: number): Promise<boolean> => {
    const until = seams.now() + ms
    for (;;) {
      if (!(await present())) return true
      if (seams.now() >= until) return false
      await seams.sleep(USER_ACCESS_WITNESS_POLL_MS)
    }
  }
  try {
    if (await goneWithin(USER_ACCESS_WITNESS_WAIT_MS)) return 'gone'
    await seams.query(WITNESS_TERMINATE, [pid])
    return (await goneWithin(USER_ACCESS_WITNESS_WAIT_MS)) ? 'gone_after_terminate' : 'still_present'
  } catch {
    return 'not_witnessed'
  }
}

function destroyConnection(raw: PoolClient | undefined): boolean {
  const stream = (raw as (PoolClient & { connection?: { stream?: { destroy(): void } } }) | undefined)?.connection?.stream
  if (!stream || typeof stream.destroy !== 'function') return false
  stream.destroy()
  return true
}

/**
 * The transaction of the database helper, opened as the transaction of a holder of user keys. The
 * files that declare users import it from here under the name the helper gives it: their call
 * sites read as before, and a test that replaces the helper still replaces what runs underneath.
 */
export function transaction<T>(handler: (client: UserAccessTransactionClient) => Promise<T>): Promise<T> {
  return userAccessTransaction(handler, {}, { ...defaultSeams, transaction: ((run) => helperTransaction(run as never)) as PoolTransaction })
}

/**
 * Runs `handler` in one transaction of the pool. See the module comment for what is added.
 * The deadline comes from the caller, or from a declaration made inside the handler that was given
 * one; the earlier of the two counts. A deadline of the caller that has passed before the
 * transaction starts is refused without opening one.
 */
export function userAccessTransaction<T>(
  handler: (client: UserAccessTransactionClient) => Promise<T>,
  options: UserAccessTransactionOptions = {},
  seams: Seams = defaultSeams,
): Promise<T> {
  return runUserAccessTransaction(handler, options, seams)
}

export function exclusiveUserBatchTransaction<T>(
  handler: (client: UserAccessTransactionClient) => Promise<T>,
  gate: ExclusiveUserBatchGateOptions,
  seams: Seams = defaultSeams,
): Promise<T> {
  return runUserAccessTransaction(handler, { deadlineAt: gate.deadlineAt }, seams, gate)
}

async function runUserAccessTransaction<T>(
  handler: (client: UserAccessTransactionClient) => Promise<T>,
  options: UserAccessTransactionOptions,
  seams: Seams,
  batchGate?: ExclusiveUserBatchGateOptions,
): Promise<T> {
  const deadlineAt = options.deadlineAt
  if (deadlineAt !== undefined && !(Number.isFinite(deadlineAt) && deadlineAt - seams.now() >= 1)) throw new UserAccessDeadlineError()
  let raw: PoolClient | undefined
  let pid: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let expired = false
  let destroyed = false
  // Where the handler was when the deadline passed: still running, returned (COMMIT follows), or failed on its own.
  const state: { phase: 'running' | 'returned' | 'failed' } = { phase: 'running' }
  let armedFor = Number.POSITIVE_INFINITY
  let listening: { removeListener?: (event: 'error', listener: () => void) => unknown } | undefined
  const ignoreConnectionError = (): void => undefined
  // Ends the transaction at the deadline. A later call with an earlier deadline replaces the timer.
  const arm = (at: number, connection: unknown): void => {
    if (!Number.isFinite(at) || at >= armedFor) return
    armedFor = at
    if (timer !== undefined) clearTimeout(timer)
    // A destroyed connection reports its end as an error event of the client. While the client is
    // checked out nobody else listens for it, and an error event without a listener ends the process.
    const target = (raw ?? connection) as (PoolClient & { on?: (event: 'error', listener: () => void) => unknown }) | undefined
    if (!listening && target && typeof target.on === 'function') {
      target.on('error', ignoreConnectionError)
      listening = target
    }
    timer = setTimeout(() => {
      expired = true
      destroyed = destroyConnection(target)
    }, Math.max(1, at - seams.now()))
  }
  try {
    return await runInUserAccessScope(() => seams.transaction(async (client) => {
      raw = (client as unknown as UserAccessTransactionClient).__rawClient
      pid = (raw as (PoolClient & { processID?: number }) | undefined)?.processID
      const gateScope = bindUserAccessScopeClient(client, batchGate !== undefined)
      try {
        if (deadlineAt !== undefined) arm(deadlineAt, raw)
        if (batchGate) await acquireExclusiveUserBatchGate(client, batchGate)
        gateScope.enterWork()
        const value = await handler(client as unknown as UserAccessTransactionClient)
        // A user outside the declared set was refused somewhere inside the handler. Whoever caught
        // that refusal, the transaction does not commit.
        const refusal = userAccessRefusal()
        if (refusal) throw refusal
        if (batchGate && (expired || seams.now() >= armedFor)) throw new UserAccessDeadlineError()
        if (!expired) state.phase = 'returned'
        return value
      } catch (error) {
        if (!expired) state.phase = 'failed'
        throw error
      } finally {
        gateScope.clear()
      }
    }), arm)
  } catch (error) {
    if (!expired) throw error
    // The connection was destroyed by the deadline. A second connection confirms that the server
    // process, and the keys it held, are gone before anybody is told to try again.
    const witness = destroyed ? await witnessBackendGone(pid, seams) : 'not_witnessed'
    if (witness !== 'gone' && witness !== 'gone_after_terminate') logger.error(`transaction ended by its deadline; server process ${witness}`)
    // The handler had failed on its own before the deadline: nothing is committed and its failure stands.
    if (state.phase === 'failed') throw error
    // Ended while the handler was still running: COMMIT was never sent, so nothing is committed.
    if (state.phase === 'running') throw new UserAccessDeadlineError()
    throw new UserAccessOutcomeUnknownError()
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    // A connection that was destroyed keeps the listener: its end may still be reported later.
    if (listening && !expired && typeof listening.removeListener === 'function') listening.removeListener('error', ignoreConnectionError)
  }
}
