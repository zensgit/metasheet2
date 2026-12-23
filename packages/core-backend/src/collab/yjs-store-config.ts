/**
 * The settings realtime record documents need before they are served: the size and the two
 * session-level time limits of the connection pool their stored state is written through, the
 * heartbeat interval, the time after which a holder without a heartbeat counts as gone, and the
 * time limit of the heartbeat statement.
 *
 * None of them has a default. With the switch for realtime documents on and any of them missing or
 * inconsistent, realtime documents are not started: no value is assumed. The values themselves are
 * set per deployment.
 *
 * Two connection pools are built from them, apart from the pool the rest of the application uses:
 * one for the document store, whose every statement runs under the two session limits, and one
 * connection for the heartbeat alone, so a heartbeat never waits behind other statements and a
 * statement that hangs never holds a connection the application needs.
 */
import type { PoolConfig } from 'pg'

export interface YjsStoreConfig {
  poolMax: number
  statementTimeoutMs: number
  lockTimeoutMs: number
  heartbeatIntervalMs: number
  holderExpiryMs: number
  heartbeatStatementTimeoutMs: number
}

export const YJS_STORE_CONFIG_KEYS = Object.freeze({
  poolMax: 'YJS_STORE_POOL_MAX',
  statementTimeoutMs: 'YJS_STORE_STATEMENT_TIMEOUT_MS',
  lockTimeoutMs: 'YJS_STORE_LOCK_TIMEOUT_MS',
  heartbeatIntervalMs: 'YJS_HEARTBEAT_INTERVAL_MS',
  holderExpiryMs: 'YJS_HOLDER_EXPIRY_MS',
  heartbeatStatementTimeoutMs: 'YJS_HEARTBEAT_STATEMENT_TIMEOUT_MS',
} as const satisfies Record<keyof YjsStoreConfig, string>)

export type YjsStoreConfigResult =
  | { ok: true; config: YjsStoreConfig }
  | { ok: false; problems: string[] }

/** Reads the six settings. A setting counts only as a plain positive whole number. */
export function readYjsStoreConfig(env: Record<string, string | undefined>): YjsStoreConfigResult {
  const problems: string[] = []
  const values = {} as Record<keyof YjsStoreConfig, number>
  for (const [field, key] of Object.entries(YJS_STORE_CONFIG_KEYS) as Array<[keyof YjsStoreConfig, string]>) {
    const raw = env[key]
    if (raw === undefined || raw.trim() === '') {
      problems.push(`${key} is not set`)
      continue
    }
    if (!/^[1-9][0-9]{0,8}$/.test(raw.trim())) {
      problems.push(`${key} is not a positive whole number`)
      continue
    }
    values[field] = Number(raw.trim())
  }
  if (problems.length > 0) return { ok: false, problems }
  // A holder must be able to miss one heartbeat and still be alive when the next one lands.
  if (values.heartbeatIntervalMs * 2 >= values.holderExpiryMs) {
    problems.push(`${YJS_STORE_CONFIG_KEYS.heartbeatIntervalMs} must be less than half of ${YJS_STORE_CONFIG_KEYS.holderExpiryMs}`)
  }
  // A heartbeat that hangs must be given up before the next one is due.
  if (values.heartbeatStatementTimeoutMs >= values.heartbeatIntervalMs) {
    problems.push(`${YJS_STORE_CONFIG_KEYS.heartbeatStatementTimeoutMs} must be less than ${YJS_STORE_CONFIG_KEYS.heartbeatIntervalMs}`)
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, config: values }
}

/**
 * The options of the two pools, on top of the connection settings the application pool uses.
 * `statement_timeout` and `lock_timeout` are sent when a connection starts, so they hold for the
 * session: for every statement on it, inside a transaction or not.
 *
 * A transaction of the store is a few statements one right after the other; nothing in it waits
 * for anything outside the database. So a session that sits inside a transaction without running
 * a statement for as long as one statement may run is not doing the work of the store any more,
 * and the database ends it: `idle_in_transaction_session_timeout` is the statement limit of the
 * pool. It is what ends a transaction that was left open on a connection.
 */
export function yjsStorePoolOptions(base: PoolConfig, config: YjsStoreConfig): { store: PoolConfig; heartbeat: PoolConfig } {
  // The two limits on the side of the client are the ones of the application pool, named here
  // because they are what ends a wait when the database cannot be reached (see below).
  const shared: PoolConfig = { ...base, min: 0, query_timeout: base.query_timeout, connectionTimeoutMillis: base.connectionTimeoutMillis }
  return {
    store: {
      ...shared,
      max: config.poolMax,
      statement_timeout: config.statementTimeoutMs,
      lock_timeout: config.lockTimeoutMs,
      idle_in_transaction_session_timeout: config.statementTimeoutMs,
    },
    heartbeat: {
      ...shared,
      max: 1,
      statement_timeout: config.heartbeatStatementTimeoutMs,
      lock_timeout: config.heartbeatStatementTimeoutMs,
      idle_in_transaction_session_timeout: config.heartbeatStatementTimeoutMs,
    },
  }
}

/**
 * The limits of the session are kept by the database and reported over the connection. When the
 * database cannot be reached, nothing is reported: a statement of the store, and with it the open
 * of a record, then ends only at the limits on the side of the client, which the two pools take
 * over from the application pool. With either of them switched off such a wait has no end, and a
 * record whose open hangs could not be opened again by this process. So both must be set.
 */
export function yjsStoreClientLimitProblems(base: PoolConfig): string[] {
  const positive = (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value) && value > 0
  const problems: string[] = []
  if (!positive(base.query_timeout)) problems.push('DB_QUERY_TIMEOUT must be greater than 0')
  if (!positive(base.connectionTimeoutMillis)) problems.push('DB_CONNECT_TIMEOUT must be greater than 0')
  return problems
}

/** What the database driver says when it gives a statement up at the limit of the client. */
const CLIENT_LIMIT_MESSAGE = 'Query read timeout'

export function isClientQueryLimitError(error: unknown): boolean {
  return error instanceof Error && error.message === CLIENT_LIMIT_MESSAGE
}

interface BorrowedConnection {
  query: (...args: never[]) => unknown
  release: (error?: Error | boolean) => void
  on?: (event: 'error', listener: (error: unknown) => void) => unknown
  removeListener?: (event: 'error', listener: (error: unknown) => void) => unknown
}

/**
 * What the two pools of the document store do with a connection that is not fit to be used again,
 * and with an error of a connection that nobody is waiting on.
 *
 * A statement given up at the limit of the client. That limit ends the wait of the caller, not the
 * statement: the database may still be running it, and with it the transaction it belongs to, when
 * the caller lets the connection go. Handed back, that connection would go to the next caller with
 * somebody else's statement in front of it and somebody else's transaction open. So it is ended
 * when it is handed back: the database drops the statement and rolls the transaction back, and the
 * pool opens a new connection when it needs one.
 *
 * A connection the database ended. The pools set a limit for a session that sits inside a
 * transaction without running a statement; when it is reached the database ends the session. The
 * driver reports that as an error event of the connection, and an error event nobody listens to
 * ends the whole process. So a connection that is lent out is listened to: the error marks it, the
 * statements on it fail the way a lost connection fails them, and it is ended when it is handed
 * back. A connection that sat in the pool is dropped by the pool itself, which then reports the
 * error on the pool; that is listened to as well, and logged.
 *
 * Only what is borrowed with `connect()` and handed back with `release()` is covered, which is how
 * the document store uses its pools.
 */
export function guardStorePool<P extends { connect: (...args: never[]) => unknown }>(pool: P, name = 'store'): P {
  const unfit = new WeakSet<object>()
  const watched = new WeakSet<object>()
  const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown
  const listening = pool as unknown as { on?: (event: 'error', listener: (error: unknown) => void) => unknown }
  if (typeof listening.on === 'function') {
    listening.on('error', (error) => {
      // The pool has dropped the connection already. Only the message: never a setting.
      console.error(`[yjs] a connection of the ${name} pool ended while it was not in use:`, error instanceof Error ? error.message : 'unknown error')
    })
  }
  const borrow = (...args: unknown[]): unknown => {
    // Borrowed with a callback: not how the store borrows; left as it is.
    if (args.length > 0) return connect(...args)
    return (connect() as Promise<BorrowedConnection>).then((connection) => {
      if (!watched.has(connection)) {
        watched.add(connection)
        const query = connection.query.bind(connection) as (...queryArgs: unknown[]) => unknown
        connection.query = ((...queryArgs: unknown[]) => {
          const result = query(...queryArgs)
          if (result && typeof (result as Promise<unknown>).then === 'function') {
            ;(result as Promise<unknown>).then(undefined, (error) => {
              if (isClientQueryLimitError(error)) unfit.add(connection)
            })
          }
          return result
        }) as BorrowedConnection['query']
      }
      // Ended by the database, or lost, while it is lent out: it is not handed back for use.
      const onError = (): void => {
        unfit.add(connection)
      }
      connection.on?.('error', onError)
      // The pool gives a connection a new way back every time it lends it out.
      const release = connection.release.bind(connection)
      connection.release = (error?: Error | boolean) => {
        connection.removeListener?.('error', onError)
        release(unfit.has(connection) ? true : error)
      }
      return connection
    })
  }
  ;(pool as { connect: unknown }).connect = borrow
  return pool
}
