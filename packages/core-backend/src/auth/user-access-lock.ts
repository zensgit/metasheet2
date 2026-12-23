import { createHash } from 'node:crypto'
import {
  armUserAccessDeadline,
  completeUserAccessScope,
  currentUserAccessBatchGate,
  keysOutsideCompleteScope,
  noteUserAccessBirth,
  noteUserAccessDeclaration,
  recordUserAccessRefusal,
  reserveUserAccessBatchGate,
} from './user-access-scope'
import { readUserAccessProtocolStageInTransaction } from './user-access-protocol-stage'

type Client = {
  query: (sql: string, args?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>
}

/** Two-int4 namespace MS2A; reserved in ADVISORY_FIXED_KEY1_REGISTRY. */
export const USER_ACCESS_LOCK_NAMESPACE = 0x4d533241

/**
 * Two-int4 namespace MSBG with the fixed second key 0: the gate that every entry of this module
 * takes, in share mode, before its first user key. Reserved in ADVISORY_FIXED_KEY1_REGISTRY.
 */
export const USER_BATCH_NAMESPACE = 0x4d534247
export const USER_BATCH_GATE_KEY = 0
export const USER_BATCH_SYNC_LEASE_NAMESPACE = 0x4d53424c

export function deriveUserAccessLockKey(userId: string): number {
  return createHash('sha256').update('metasheet2:user-access:v1\0').update(userId).digest().readInt32BE(0)
}

export function isSessionRenewalBusyError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === '55P03' || code === '40P01' || code === '57014' || code === '40001'
    || (error instanceof Error && error.message === 'Query read timeout')
}

/**
 * Longest wait of a declaration for the gate or for one user key when the caller gives no
 * deadline. A declaration is the first lock of its transaction: a refusal here wrote nothing.
 */
export const USER_ACCESS_DECLARATION_WAIT_MS = 5000

/** Whole-request budget of a user-level writer, from the arrival of the request to its commit. */
export const USER_ACCESS_WRITE_DEADLINE_MS = 5000

export const USER_ACCESS_BUSY_HTTP_STATUS = 409
export const USER_ACCESS_BUSY_HTTP_CODE = 'USER_ACCESS_BUSY'
export const USER_ACCESS_BUSY_MESSAGE = 'The account is busy; retry this change.'

const BUSY_MARK = Symbol.for('metasheet2.user-access.declaration-busy')

/** Raised before any statement when the deadline of the caller has already passed. */
export class UserAccessDeadlineError extends Error {
  readonly code = USER_ACCESS_BUSY_HTTP_CODE
  readonly status = USER_ACCESS_BUSY_HTTP_STATUS
  readonly retryable = true
  constructor() {
    super(USER_ACCESS_BUSY_MESSAGE)
    this.name = 'UserAccessDeadlineError'
  }
}

function waitedTooLong(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === '55P03' || code === '57014' || code === '40P01'
    || (error instanceof Error && error.message === 'Query read timeout')
}

/**
 * True only for a refusal raised while a declaration was waiting for the gate or a user key: the
 * transaction had taken no other lock and written nothing, so the request may be retried as it is.
 * The same database codes on a later statement of the transaction are not marked. The database
 * code of the error is left as the driver reported it.
 */
export function isUserAccessBusyError(error: unknown): boolean {
  try {
    if (error instanceof UserAccessDeadlineError) return true
    return typeof error === 'object' && error !== null && (error as Record<symbol, unknown>)[BUSY_MARK] === true
  } catch {
    // A thrown value whose properties cannot be read is not one of ours.
    return false
  }
}

function markBusy(error: unknown): void {
  if (typeof error !== 'object' || error === null || !waitedTooLong(error)) return
  try {
    Object.defineProperty(error, BUSY_MARK, { value: true, enumerable: false, configurable: true })
  } catch {
    // A frozen error stays unmarked: it is then reported as an ordinary failure.
  }
}

export type UserAccessDeclarationOptions = Readonly<{
  /**
   * Epoch milliseconds by which the whole transaction should have committed. The declaration waits
   * no longer than what is left, and afterwards the lock and statement timeouts of the transaction
   * are set to what is left, never above the values they had. Without it the declaration waits at
   * most USER_ACCESS_DECLARATION_WAIT_MS and then restores the lock timeout it found.
   */
  deadlineAt?: number
  /**
   * The declaration names every user the transaction will lock or write. The gate is taken also
   * when the set is empty, and from here on the transaction is stopped when it is about to lock or
   * write a user outside the set (see requireDeclaredForWrite). For writers that find their users
   * by reading: the set is read before the transaction, and a set that turns out incomplete is
   * read again for a new transaction.
   */
  complete?: boolean
}>

const BOUND_LOCK_TIMEOUT = `SELECT setting AS previous,
    set_config('lock_timeout', LEAST($1::int, NULLIF(setting::int, 0))::text, true)
    FROM pg_catalog.pg_settings WHERE name = 'lock_timeout'`
const RESTORE_LOCK_TIMEOUT = "SELECT set_config('lock_timeout', $1, true)"
const BOUND_REMAINING = `SELECT set_config(name, LEAST($1::int, NULLIF(setting::int, 0))::text, true)
    FROM pg_catalog.pg_settings WHERE name IN ('lock_timeout', 'statement_timeout') ORDER BY name`

const LOCK_TARGET = `locktype = 'advisory' AND classid = $1::oid AND objid = $2::oid AND objsubid = 2
    AND database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())`
const COUNT_LEASE_WAITERS = `SELECT count(*)::int AS waiting FROM pg_catalog.pg_locks
  WHERE ${LOCK_TARGET} AND NOT granted`
const VERIFY_EXCLUSIVE_GATE = `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_locks
  WHERE ${LOCK_TARGET} AND pid = pg_catalog.pg_backend_pid() AND granted AND mode = 'ExclusiveLock') AS held`

export class UserAccessBatchStageChangedError extends Error {
  readonly code = 'USER_ACCESS_BATCH_STAGE_CHANGED'
  constructor() {
    super('User access protocol stage changed before the batch could start')
  }
}

export type ExclusiveUserBatchGateOptions = Readonly<{
  deadlineAt: number
  gateBudgetMs: number
  maxLeaseWaiters: number
  stageReadTimeoutMs: number
}>

function remainingTime(deadlineAt: number): number {
  const remaining = Math.floor(deadlineAt - Date.now())
  if (!Number.isFinite(remaining) || remaining < 1) throw new UserAccessDeadlineError()
  return remaining
}

/** The stage-two batch lane only: lease, exclusive gate, then a fresh stage read on that checkout. */
export async function acquireExclusiveUserBatchGate(client: Client, options: ExclusiveUserBatchGateOptions): Promise<void> {
  const { deadlineAt, gateBudgetMs, maxLeaseWaiters, stageReadTimeoutMs } = options
  const remaining = remainingTime(deadlineAt)
  if (remaining > USER_ACCESS_WRITE_DEADLINE_MS
    || ![gateBudgetMs, maxLeaseWaiters, stageReadTimeoutMs].every((value) => Number.isSafeInteger(value) && value > 0)
    || gateBudgetMs > USER_ACCESS_WRITE_DEADLINE_MS || stageReadTimeoutMs >= gateBudgetMs) {
    throw new RangeError('Invalid exclusive user batch gate limits')
  }
  const raw = (client as Client & { __rawClient?: { connection?: { stream?: { destroy?: unknown } } } }).__rawClient
  if (!raw || typeof raw.connection?.stream?.destroy !== 'function') throw new Error('Exclusive user batch gate requires an owned connection')
  reserveUserAccessBatchGate(client, 'exclusive')
  const gate = currentUserAccessBatchGate()!
  try {
    armUserAccessDeadline(deadlineAt, raw)
    await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    const { rows } = await client.query(COUNT_LEASE_WAITERS, [USER_BATCH_SYNC_LEASE_NAMESPACE, 0])
    const waiting = rows[0]?.waiting
    if (rows.length !== 1 || typeof waiting !== 'number' || !Number.isInteger(waiting) || waiting < 0 || waiting >= maxLeaseWaiters) {
      throw new Error('User batch sync lease queue unavailable')
    }
    await client.query(BOUND_REMAINING, [remainingTime(deadlineAt)])
    await client.query('SELECT pg_advisory_xact_lock($1::int4, $2::int4)', [USER_BATCH_SYNC_LEASE_NAMESPACE, 0])
    const gateDeadline = Math.min(deadlineAt, Date.now() + gateBudgetMs)
    armUserAccessDeadline(gateDeadline, raw)
    await client.query(BOUND_REMAINING, [remainingTime(gateDeadline)])
    await client.query('SELECT pg_advisory_xact_lock($1::int4, $2::int4)', [USER_BATCH_NAMESPACE, USER_BATCH_GATE_KEY])
    const stageLimit = Math.min(stageReadTimeoutMs, remainingTime(gateDeadline) - 1)
    if (stageLimit < 1) throw new UserAccessDeadlineError()
    if (await readUserAccessProtocolStageInTransaction(client, stageLimit) !== 2) throw new UserAccessBatchStageChangedError()
    remainingTime(gateDeadline)
    if (currentUserAccessBatchGate() !== gate || gate.client !== client) throw new Error('User batch gate transaction has ended')
    gate.omitKeys = true
  } catch (error) {
    recordUserAccessRefusal(error instanceof Error ? error : new Error('User batch gate failed'))
    throw error
  }
}

async function canOmitUserBatchKeys(client: Client): Promise<boolean> {
  const gate = currentUserAccessBatchGate()
  if (!gate || gate.mode !== 'exclusive' || gate.client !== client) return false
  try {
    if (gate.omitKeys !== true) throw new Error('Exclusive user batch gate is unconfirmed on this client')
    gate.witness ??= (async () => {
      const { rows } = await client.query(VERIFY_EXCLUSIVE_GATE, [USER_BATCH_NAMESPACE, USER_BATCH_GATE_KEY])
      if (rows.length !== 1 || rows[0].held !== true) throw new Error('Exclusive user batch gate is not held by this backend')
    })()
    await gate.witness
    if (currentUserAccessBatchGate() !== gate || gate.client !== client) throw new Error('User batch gate transaction has ended')
    return true
  } catch (error) {
    recordUserAccessRefusal(error instanceof Error ? error : new Error('User batch gate witness failed'))
    throw error
  }
}

async function enterSharedGate(client: Client): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock_shared($1::int4, $2::int4)', [USER_BATCH_NAMESPACE, USER_BATCH_GATE_KEY])
}

export type UserAccessDeclaration = Readonly<{ shared?: readonly string[]; exclusive?: readonly string[] }>

/**
 * Keys only, no row lock: the shared gate, then every declared user key once, in ascending key
 * order, each in the strongest mode it was declared with. All of it is held until commit/rollback.
 *
 * Call it once per transaction, before any other lock, with every user whose row the transaction
 * will lock or write; the row locks stay at their existing position in the caller. A transaction
 * that already holds another lock must not call it, and a user set that turns out to be incomplete
 * is replanned in a new transaction, never extended. An empty declaration takes nothing, unless it
 * is declared complete.
 * Ids are used as given: pass the same authoritative ids the row locks will use.
 *
 * The wait for the gate and for each key is bounded (see UserAccessDeclarationOptions). A wait that
 * runs out surfaces the database error unchanged, marked so that isUserAccessBusyError answers true.
 */
export async function declareUserAccess(client: Client, declaration: UserAccessDeclaration, options: UserAccessDeclarationOptions = {}): Promise<void> {
  const modes = new Map<number, 'shared' | 'exclusive'>()
  for (const userId of declaration.shared ?? []) modes.set(deriveUserAccessLockKey(userId), 'shared')
  for (const userId of declaration.exclusive ?? []) modes.set(deriveUserAccessLockKey(userId), 'exclusive')
  if (modes.size === 0 && options.complete !== true) return
  const left = (): number => (options.deadlineAt === undefined ? USER_ACCESS_DECLARATION_WAIT_MS : Math.floor(options.deadlineAt - Date.now()))
  const wait = left()
  if (!Number.isFinite(wait) || wait < 1) throw new UserAccessDeadlineError()
  // A key that a transaction around this one already holds on another connection is refused here,
  // before any statement: the wait could only end by a timeout.
  const batchGate = currentUserAccessBatchGate()
  const foreignBatchClient = batchGate?.mode === 'exclusive' && batchGate.client !== client
  if (!foreignBatchClient) noteUserAccessDeclaration(modes)
  const omitBatchKeys = batchGate?.mode === 'exclusive' && await canOmitUserBatchKeys(client)
  if (!omitBatchKeys && !foreignBatchClient) reserveUserAccessBatchGate(client, 'shared')
  // A complete set is only as good as what holds the transaction to it: without the transaction of
  // key holders around this one there is nothing, and the declaration is refused.
  if (options.complete === true && (foreignBatchClient || !completeUserAccessScope())) throw new Error('a complete declaration needs the transaction of key holders')
  // With a deadline the whole transaction ends by it, not only this wait.
  if (!foreignBatchClient) armUserAccessDeadline(options.deadlineAt, (client as { __rawClient?: unknown }).__rawClient)
  // The wait is bounded inside the transaction and never raised above the value the caller set.
  const found = await client.query(BOUND_LOCK_TIMEOUT, [wait])
  try {
    if (!omitBatchKeys) {
      await enterSharedGate(client)
      for (const key of [...modes.keys()].sort((a, b) => a - b)) {
        if (modes.get(key) === 'exclusive') {
          await client.query('SELECT pg_advisory_xact_lock($1::int4, $2::int4)', [USER_ACCESS_LOCK_NAMESPACE, key])
        } else {
          await client.query('SELECT pg_advisory_xact_lock_shared($1::int4, $2::int4)', [USER_ACCESS_LOCK_NAMESPACE, key])
        }
      }
    }
  } catch (error) {
    markBusy(error)
    throw error
  }
  if (options.deadlineAt === undefined) {
    await client.query(RESTORE_LOCK_TIMEOUT, [String(found.rows[0]?.previous ?? '0')])
    return
  }
  // What is left of the request now bounds every later lock wait and statement of this transaction.
  await client.query(BOUND_REMAINING, [Math.max(1, left())])
}

export const USER_ACCESS_UNDECLARED_CODE = 'USER_ACCESS_UNDECLARED'

/**
 * A transaction that declared a complete set of users was about to lock or write a user outside
 * it. Nothing was done for that user. The transaction does not commit: the set is read again and
 * the work is done in a new transaction.
 */
export class UserAccessUndeclaredError extends Error {
  readonly code = USER_ACCESS_UNDECLARED_CODE
  readonly retryable = true
  constructor() {
    super('The accounts of this change are not the ones it was planned for.')
    this.name = 'UserAccessUndeclaredError'
  }
}

/**
 * Called right before a transaction locks the row of users or writes their authorization facts.
 * In a transaction that declared a complete set, a user outside the set stops it here, before the
 * statement; the refusal is also recorded on the transaction, so that it cannot commit even when
 * the caller catches this error. In any other transaction nothing is checked.
 */
export function requireDeclaredForWrite(userIds: readonly string[]): void {
  if (userIds.length === 0) return
  if (keysOutsideCompleteScope(userIds.map(deriveUserAccessLockKey)).length === 0) return
  const refusal = new UserAccessUndeclaredError()
  recordUserAccessRefusal(refusal)
  throw refusal
}

/**
 * Called where a transaction inserts a new user row, with the id of that row: the transaction may
 * go on to write the facts of the user it created. Not a way to add an existing user to the set.
 */
export function noteUserBornInTransaction(userId: string): void {
  noteUserAccessBirth(deriveUserAccessLockKey(userId))
}

/**
 * Transaction-only user admission, held until commit/rollback. Call before any users row lock.
 * The key is (MS2A, SHA-256("metasheet2:user-access:v1" NUL raw userId)[0:4] as signed int4).
 * A key collision only serializes unrelated users; it never skips their physical row locks.
 * Batch writers acquire every distinct numeric key in order before taking physical row locks.
 * Do not upgrade or re-enter these locks in the same transaction.
 */
export async function lockUserAccessShared(client: Client, userId: string) {
  const batchGate = currentUserAccessBatchGate()
  if (batchGate?.mode !== 'exclusive' || batchGate.client === client) {
    noteUserAccessDeclaration(new Map([[deriveUserAccessLockKey(userId), 'shared' as const]]))
    reserveUserAccessBatchGate(client, 'shared')
  }
  const timeout = await client.query(`SELECT setting AS previous,
    set_config('lock_timeout', LEAST(1000, NULLIF(setting::int, 0))::text, true)
    FROM pg_catalog.pg_settings WHERE name = 'lock_timeout'`)
  await enterSharedGate(client)
  await client.query(
    'SELECT pg_advisory_xact_lock_shared($1::int4, $2::int4)',
    [USER_ACCESS_LOCK_NAMESPACE, deriveUserAccessLockKey(userId)],
  )
  const account = await client.query(
    `SELECT role, is_active, activation_status, access_generation,
            to_jsonb(users)->>'deleted_at' AS deleted_at, to_jsonb(users)->>'purged_at' AS purged_at
       FROM users WHERE id = $1 FOR SHARE`,
    [userId],
  )
  await client.query("SELECT set_config('lock_timeout', $1, true)", [timeout.rows[0].previous])
  return account.rows[0] as {
    role: string | null
    is_active: boolean | null
    activation_status: string | null
    access_generation: string | number | null
    deleted_at: string | null
    purged_at: string | null
  } | undefined
}
