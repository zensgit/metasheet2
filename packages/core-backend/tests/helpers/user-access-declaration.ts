/**
 * For fake transaction clients whose answers are queued in call order: the user access
 * declaration (the shared gate and the user keys) is answered here and recorded, so the queue
 * written for the business statements keeps its positions and the test can still assert that the
 * declaration came first. The timeout statements around a declaration are answered here too and
 * kept apart in `declarationTimeouts`.
 */
import { deriveUserAccessLockKey, USER_ACCESS_LOCK_NAMESPACE, USER_BATCH_NAMESPACE } from '../../src/auth/user-access-lock'

export const USER_ACCESS_DECLARATION_SQL = /^SELECT pg_advisory_xact_lock(_shared)?\(\$1::int4, \$2::int4\)$/

export type RecordedDeclaration = { sql: string; params: unknown[] | undefined; businessStatementsBefore: number }

export function isUserAccessDeclaration(sql: unknown): boolean {
  return typeof sql === 'string' && USER_ACCESS_DECLARATION_SQL.test(sql)
}

/** The statements with which a declaration bounds its wait and, afterwards, restores or bounds the timeouts of the transaction. */
export function isUserAccessTimeoutStatement(sql: unknown): boolean {
  return typeof sql === 'string' && /^SELECT (?:setting AS previous,\s+)?set_config\((?:'lock_timeout'|name),/.test(sql.trim())
}

/**
 * Every timeout statement the fake clients of the current test file answered, in order, with the
 * number of declaration statements answered before it. A test clears it in its setup.
 */
export const declarationTimeouts: Array<{ sql: string; params: unknown[] | undefined; locksBefore: number }> = []
let locksAnswered = 0

/**
 * When `error` is set, the next user key statement a fake client is asked for rejects with it, once:
 * the wait for a user key ran out. A test sets it and the helper clears it when it fires.
 */
export const declarationFault: { error: unknown } = { error: null }

/** A lock wait that ran out, as the database reports it. */
export function lockWaitRanOut(): Error & { code: string } {
  return Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' })
}

/** Wraps `query`: declaration statements are recorded in `seen` and answered with no rows; everything else is passed through. */
export function answeringUserAccessDeclaration<Q extends (...args: never[]) => unknown>(query: Q, seen: RecordedDeclaration[] = []): Q {
  let business = 0
  return ((...args: unknown[]) => {
    const [sql, params] = args as [unknown, unknown[] | undefined]
    if (isUserAccessTimeoutStatement(sql)) {
      declarationTimeouts.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params, locksBefore: locksAnswered })
      return Promise.resolve({ rows: [{ previous: '0' }], rowCount: 1 })
    }
    if (isUserAccessDeclaration(sql)) {
      if (declarationFault.error && Array.isArray(params) && params[0] === USER_ACCESS_LOCK_NAMESPACE) {
        const fault = declarationFault.error
        declarationFault.error = null
        return Promise.reject(fault)
      }
      locksAnswered += 1
      seen.push({ sql: sql as string, params, businessStatementsBefore: business })
      return Promise.resolve({ rows: [], rowCount: 0 })
    }
    business += 1
    return (query as unknown as (...inner: unknown[]) => unknown)(...args)
  }) as unknown as Q
}

/**
 * A transaction client for a fake `transaction(handler)`: like `answeringUserAccessDeclaration`, and
 * every statement issued on THIS client is appended, in order, to a new entry of `transactions`.
 * A statement issued on the pool instead of the transaction client appears in no entry.
 */
export function recordingTransactionClient<Q extends (...args: never[]) => unknown>(query: Q, seen: RecordedDeclaration[], transactions: string[][]): Q {
  const own: string[] = []
  transactions.push(own)
  const answering = answeringUserAccessDeclaration(query, seen)
  return ((...args: unknown[]) => {
    if (!isUserAccessTimeoutStatement(args[0])) own.push(String(args[0]).replace(/\s+/g, ' ').trim())
    return (answering as unknown as (...inner: unknown[]) => unknown)(...args)
  }) as unknown as Q
}

/** The statements an exclusive declaration of `userIds` issues, in order. */
export function expectedExclusiveDeclaration(userIds: readonly string[]): Array<{ sql: string; params: unknown[] }> {
  const keys = [...new Set(userIds.map(deriveUserAccessLockKey))].sort((a, b) => a - b)
  return [
    { sql: 'SELECT pg_advisory_xact_lock_shared($1::int4, $2::int4)', params: [USER_BATCH_NAMESPACE, 0] },
    ...keys.map((key) => ({ sql: 'SELECT pg_advisory_xact_lock($1::int4, $2::int4)', params: [USER_ACCESS_LOCK_NAMESPACE, key] })),
  ]
}

/** The statements a declaration with written users (exclusive) and basis users (shared) issues, in order. */
export function expectedDeclaration(declaration: { exclusive?: readonly string[]; shared?: readonly string[] }): Array<{ sql: string; params: unknown[] }> {
  const modes = new Map<number, 'shared' | 'exclusive'>()
  for (const id of declaration.shared ?? []) modes.set(deriveUserAccessLockKey(id), 'shared')
  for (const id of declaration.exclusive ?? []) modes.set(deriveUserAccessLockKey(id), 'exclusive')
  return [
    { sql: 'SELECT pg_advisory_xact_lock_shared($1::int4, $2::int4)', params: [USER_BATCH_NAMESPACE, 0] },
    ...[...modes.keys()].sort((a, b) => a - b).map((key) => ({
      sql: modes.get(key) === 'exclusive' ? 'SELECT pg_advisory_xact_lock($1::int4, $2::int4)' : 'SELECT pg_advisory_xact_lock_shared($1::int4, $2::int4)',
      params: [USER_ACCESS_LOCK_NAMESPACE, key],
    })),
  ]
}

/** Asserts shape only: every recorded statement preceded all business statements of its transaction. */
export function declarationsCameFirst(seen: readonly RecordedDeclaration[]): boolean {
  return seen.every((entry) => entry.businessStatementsBefore === 0)
}
