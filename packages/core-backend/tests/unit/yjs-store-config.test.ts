/**
 * The store settings of realtime record documents: none has a default, an incomplete or inconsistent
 * set starts nothing, and the two pools built from them carry the session limits.
 */
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { YJS_STORE_CONFIG_KEYS, guardStorePool, isClientQueryLimitError, readYjsStoreConfig, yjsStoreClientLimitProblems, yjsStorePoolOptions } from '../../src/collab/yjs-store-config'

const COMPLETE: Record<string, string> = {
  YJS_STORE_POOL_MAX: '6',
  YJS_STORE_STATEMENT_TIMEOUT_MS: '8000',
  YJS_STORE_LOCK_TIMEOUT_MS: '3000',
  YJS_HEARTBEAT_INTERVAL_MS: '3000',
  YJS_HOLDER_EXPIRY_MS: '10000',
  YJS_HEARTBEAT_STATEMENT_TIMEOUT_MS: '2000',
}
const KEYS = Object.values(YJS_STORE_CONFIG_KEYS)

describe('reading the settings', () => {
  it('a complete and consistent set is read as numbers', () => {
    expect(readYjsStoreConfig(COMPLETE)).toEqual({
      ok: true,
      config: { poolMax: 6, statementTimeoutMs: 8000, lockTimeoutMs: 3000, heartbeatIntervalMs: 3000, holderExpiryMs: 10000, heartbeatStatementTimeoutMs: 2000 },
    })
    expect([...KEYS].sort()).toEqual(Object.keys(COMPLETE).sort())
  })

  it('nothing set: every setting is named, and nothing is assumed', () => {
    const result = readYjsStoreConfig({})
    expect(result.ok).toBe(false)
    if (result.ok === false) expect(result.problems).toEqual(KEYS.map((key) => `${key} is not set`))
  })

  it.each(KEYS)('%s missing: not started, and the missing setting is named', (key) => {
    const { [key]: _removed, ...rest } = COMPLETE
    const result = readYjsStoreConfig(rest)
    expect(result).toEqual({ ok: false, problems: [`${key} is not set`] })
    expect(readYjsStoreConfig({ ...COMPLETE, [key]: '  ' })).toEqual({ ok: false, problems: [`${key} is not set`] })
  })

  it.each(['0', '-5', '2.5', '10s', 'abc', '1e3', '0x10', '9999999999'])('a value of %s is not a setting', (value) => {
    for (const key of KEYS) {
      expect(readYjsStoreConfig({ ...COMPLETE, [key]: value })).toEqual({ ok: false, problems: [`${key} is not a positive whole number`] })
    }
  })

  it.each([
    ['equal to half', '5000', '10000'],
    ['more than half', '6000', '10000'],
    ['more than the whole', '12000', '10000'],
  ])('a heartbeat interval %s of the holder limit is refused', (_label, interval, expiry) => {
    const result = readYjsStoreConfig({ ...COMPLETE, YJS_HEARTBEAT_INTERVAL_MS: interval, YJS_HOLDER_EXPIRY_MS: expiry, YJS_HEARTBEAT_STATEMENT_TIMEOUT_MS: '100' })
    expect(result).toEqual({ ok: false, problems: ['YJS_HEARTBEAT_INTERVAL_MS must be less than half of YJS_HOLDER_EXPIRY_MS'] })
  })

  it('an interval just under half of the holder limit is accepted', () => {
    expect(readYjsStoreConfig({ ...COMPLETE, YJS_HEARTBEAT_INTERVAL_MS: '4999' }).ok).toBe(true)
  })

  it.each(['3000', '3001', '60000'])('a heartbeat statement limit of %s with an interval of 3000 is refused', (limit) => {
    expect(readYjsStoreConfig({ ...COMPLETE, YJS_HEARTBEAT_STATEMENT_TIMEOUT_MS: limit }))
      .toEqual({ ok: false, problems: ['YJS_HEARTBEAT_STATEMENT_TIMEOUT_MS must be less than YJS_HEARTBEAT_INTERVAL_MS'] })
    expect(readYjsStoreConfig({ ...COMPLETE, YJS_HEARTBEAT_STATEMENT_TIMEOUT_MS: '2999' }).ok).toBe(true)
  })
})

describe('the two pools', () => {
  const config = { poolMax: 6, statementTimeoutMs: 8000, lockTimeoutMs: 3000, heartbeatIntervalMs: 3000, holderExpiryMs: 10000, heartbeatStatementTimeoutMs: 2000 }
  const base = { connectionString: 'postgres://app', ssl: false, max: 20, min: 2, statement_timeout: 30000, query_timeout: 30000, connectionTimeoutMillis: 10000, application_name: 'app' }

  it('the store pool has its own size and both session limits; the connection settings are the ones of the application', () => {
    const { store } = yjsStorePoolOptions(base, config)
    expect(store).toStrictEqual({ connectionString: 'postgres://app', ssl: false, application_name: 'app', max: 6, min: 0, statement_timeout: 8000, lock_timeout: 3000, idle_in_transaction_session_timeout: 8000, query_timeout: 30000, connectionTimeoutMillis: 10000 })
  })

  it('the heartbeat has one connection of its own, with the heartbeat limit on both', () => {
    const { heartbeat } = yjsStorePoolOptions(base, config)
    expect(heartbeat).toStrictEqual({ connectionString: 'postgres://app', ssl: false, application_name: 'app', max: 1, min: 0, statement_timeout: 2000, lock_timeout: 2000, idle_in_transaction_session_timeout: 2000, query_timeout: 30000, connectionTimeoutMillis: 10000 })
  })

  it('both pools keep the two limits on the side of the client; without either of them realtime documents may not start', () => {
    expect(yjsStoreClientLimitProblems(base)).toEqual([])
    expect(yjsStoreClientLimitProblems({ ...base, query_timeout: 0 })).toEqual(['DB_QUERY_TIMEOUT must be greater than 0'])
    expect(yjsStoreClientLimitProblems({ ...base, connectionTimeoutMillis: 0 })).toEqual(['DB_CONNECT_TIMEOUT must be greater than 0'])
    for (const missing of [undefined, Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      expect(yjsStoreClientLimitProblems({ ...base, query_timeout: missing, connectionTimeoutMillis: missing })).toEqual(['DB_QUERY_TIMEOUT must be greater than 0', 'DB_CONNECT_TIMEOUT must be greater than 0'])
    }
    // A pool that was handed neither has neither: nothing is made up for it.
    const { store, heartbeat } = yjsStorePoolOptions({ connectionString: 'postgres://app' }, config)
    expect([store.query_timeout, store.connectionTimeoutMillis, heartbeat.query_timeout, heartbeat.connectionTimeoutMillis]).toEqual([undefined, undefined, undefined, undefined])
  })
})

describe('a session that sits in a transaction without running a statement', () => {
  const config = { poolMax: 6, statementTimeoutMs: 8000, lockTimeoutMs: 3000, heartbeatIntervalMs: 3000, holderExpiryMs: 10000, heartbeatStatementTimeoutMs: 2000 }

  it('is ended by the database after the statement limit of its pool, on both pools', () => {
    const { store, heartbeat } = yjsStorePoolOptions({ connectionString: 'postgres://app' }, config)
    expect(store.idle_in_transaction_session_timeout).toBe(config.statementTimeoutMs)
    expect(heartbeat.idle_in_transaction_session_timeout).toBe(config.heartbeatStatementTimeoutMs)
    // Not the limit for waiting on a lock, which is another thing and shorter.
    expect(store.idle_in_transaction_session_timeout).not.toBe(store.lock_timeout)
  })
})

describe('a connection on which a statement was given up at the limit of the client', () => {
  const CLIENT_LIMIT = new Error('Query read timeout')
  /** A pool that lends out the same connection again and again, as a pool of one does, and records how it comes back. */
  function lendingPool() {
    const returned: Array<Error | boolean | undefined> = []
    const answers: Array<() => Promise<unknown>> = []
    const connection = {
      query: (..._args: unknown[]) => (answers.shift() ?? (async () => ({ rows: [] })))(),
      release: (_error?: Error | boolean) => undefined,
    }
    let lent = 0
    const pool = {
      connect: async () => {
        lent += 1
        // As the driver does: a new way back at every lending.
        connection.release = (error?: Error | boolean) => { returned.push(error) }
        return connection
      },
    }
    return { pool, returned, answers, lent: () => lent }
  }

  it('is told apart by what the driver says, and by nothing else', () => {
    expect(isClientQueryLimitError(new Error('Query read timeout'))).toBe(true)
    expect(isClientQueryLimitError(new Error('canceling statement due to statement timeout'))).toBe(false)
    expect(isClientQueryLimitError(new Error('Connection terminated'))).toBe(false)
    expect(isClientQueryLimitError('Query read timeout')).toBe(false)
    expect(isClientQueryLimitError(null)).toBe(false)
  })

  it('is ended when it is handed back, whatever it is handed back with', async () => {
    const { pool, returned, answers } = lendingPool()
    const guarded = guardStorePool(pool)
    answers.push(async () => { throw CLIENT_LIMIT })
    const connection = await guarded.connect()
    await expect(connection.query('SELECT 1')).rejects.toBe(CLIENT_LIMIT)
    // The transaction is rolled back on it, which answers, and then it is handed back plainly.
    await connection.query('ROLLBACK')
    connection.release()
    expect(returned).toEqual([true])
  })

  it('a connection whose statements all answered, or failed for another reason, is handed back as it was given back', async () => {
    const { pool, returned, answers } = lendingPool()
    const guarded = guardStorePool(pool)
    const first = await guarded.connect()
    await first.query('SELECT 1')
    first.release()
    answers.push(async () => { throw new Error('canceling statement due to statement timeout') })
    const second = await guarded.connect()
    await expect(second.query('SELECT pg_sleep(60)')).rejects.toThrow('statement timeout')
    const reason = new Error('given back with an error')
    second.release(reason)
    const third = await guarded.connect()
    third.release(false)
    expect(returned).toEqual([undefined, reason, false])
  })

  it('once a statement was given up on it, it is ended also when it was lent out again in between and that statement answered', async () => {
    const { pool, returned, answers } = lendingPool()
    const guarded = guardStorePool(pool)
    answers.push(async () => { throw CLIENT_LIMIT })
    const first = await guarded.connect()
    await expect(first.query('SELECT pg_sleep(60)')).rejects.toBe(CLIENT_LIMIT)
    first.release()
    const again = await guarded.connect()
    await again.query('SELECT 1')
    again.release()
    expect(returned).toEqual([true, true])
  })

  it('the statements of a connection are passed on with what they were given and answer with what the driver answered', async () => {
    const seen: unknown[][] = []
    const pool = {
      connect: async () => ({
        query: (...args: unknown[]) => { seen.push(args); return Promise.resolve({ rows: [{ n: 1 }] }) },
        release: () => undefined,
      }),
    }
    const connection = await guardStorePool(pool).connect()
    expect(await connection.query('SELECT $1::int AS n', [1])).toEqual({ rows: [{ n: 1 }] })
    expect(seen).toEqual([['SELECT $1::int AS n', [1]]])
  })
})

describe('a connection the database ended', () => {
  /** A connection and a pool that report errors the way the driver does: as events. */
  function eventful() {
    const returned: Array<Error | boolean | undefined> = []
    const connection = Object.assign(new EventEmitter(), {
      query: async (..._args: unknown[]) => ({ rows: [] }),
      release: (_error?: Error | boolean) => undefined,
    })
    const pool = Object.assign(new EventEmitter(), {
      connect: async () => {
        connection.release = (error?: Error | boolean) => { returned.push(error) }
        return connection
      },
    })
    return { pool, connection, returned }
  }
  const ENDED = new Error('terminating connection due to idle-in-transaction timeout')

  it('while it is lent out: the error is listened to, so it ends nothing else, and the connection is ended when it is handed back', async () => {
    const { pool, connection, returned } = eventful()
    // Nobody listens to a connection that was just lent out by the driver.
    expect(connection.listenerCount('error')).toBe(0)
    const borrowed = await guardStorePool(pool).connect()
    expect(connection.listenerCount('error')).toBe(1)
    expect(() => connection.emit('error', ENDED)).not.toThrow()
    borrowed.release()
    expect(returned).toEqual([true])
    // Handed back, it is not listened to any more by this guard: the pool has its own listener then.
    expect(connection.listenerCount('error')).toBe(0)
  })

  it('lent out and handed back without an error, then lent out again: one listener at a time, and it is handed back as given', async () => {
    const { pool, connection, returned } = eventful()
    const guarded = guardStorePool(pool)
    for (let round = 0; round < 3; round += 1) {
      const borrowed = await guarded.connect()
      expect(connection.listenerCount('error')).toBe(1)
      borrowed.release()
      expect(connection.listenerCount('error')).toBe(0)
    }
    expect(returned).toEqual([undefined, undefined, undefined])
  })

  it('while it sat in the pool: the error the pool reports is listened to and logged with its message only', () => {
    const { pool } = eventful()
    expect(pool.listenerCount('error')).toBe(0)
    const logged: unknown[][] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logged.push(args) })
    try {
      guardStorePool(pool, 'heartbeat')
      expect(pool.listenerCount('error')).toBe(1)
      const withSettings = Object.assign(new Error('terminating connection due to idle-in-transaction timeout'), { client: { connectionParameters: { password: 'never-logged' } } })
      expect(() => pool.emit('error', withSettings)).not.toThrow()
    } finally {
      spy.mockRestore()
    }
    expect(logged).toEqual([['[yjs] a connection of the heartbeat pool ended while it was not in use:', 'terminating connection due to idle-in-transaction timeout']])
  })
})

describe('src/index.ts (text pin: the start-up code cannot be executed here)', () => {
  const source = readFileSync(path.resolve(__dirname, '../../src/index.ts'), 'utf8').replace(/\r\n/g, '\n')

  it('realtime documents are not started when the settings are incomplete', () => {
    const read = source.indexOf('const yjsStoreConfig = readYjsStoreConfig(process.env)')
    const refuse = source.indexOf('if (yjsStoreConfig.ok === false) {', read)
    const serve = source.indexOf('} else if (collabIO) {', refuse)
    const built = source.indexOf('new PostgresYjsDocumentStore(', read)
    expect(read).toBeGreaterThan(0)
    expect(refuse).toBeGreaterThan(read)
    expect(serve).toBeGreaterThan(refuse)
    // Everything that builds or serves realtime documents is in the branch the refusal excludes.
    expect(built).toBeGreaterThan(serve)
    expect(source.indexOf('new YjsSyncService(', read)).toBeGreaterThan(serve)
    expect(source.indexOf('yjsWsAdapter.register(collabIO)', read)).toBeGreaterThan(serve)
    expect(source.slice(refuse, serve)).toContain('this.logger.error(')
    expect(source.split('new PostgresYjsDocumentStore(')).toHaveLength(2)
    // The limits on the side of the client are read off the application pool, and with a problem
    // there nothing is built or served either.
    const limits = source.indexOf('const yjsClientLimitProblems = yjsStoreClientLimitProblems(poolManager.get().getInternalPool().options)', read)
    const refuseLimits = source.indexOf('} else if (yjsClientLimitProblems.length > 0) {', refuse)
    expect(limits).toBeGreaterThan(read)
    expect(limits).toBeLessThan(refuse)
    expect(refuseLimits).toBeGreaterThan(refuse)
    expect(refuseLimits).toBeLessThan(serve)
    expect(source.slice(refuseLimits, serve)).toContain('this.logger.error(')
  })

  it('the store and the heartbeat have pools of their own, and the store is told its session limits and holder limit', () => {
    expect(source).toContain("poolManager.createPool('yjs-store', yjsPoolOptions.store)")
    expect(source).toContain("poolManager.createPool('yjs-heartbeat', yjsPoolOptions.heartbeat)")
    // Both pools are guarded: a connection that is not fit to be used again is ended, and an error
    // of a connection nobody waits on is listened to.
    expect(source).toContain("pool: guardStorePool(poolManager.createPool('yjs-store', yjsPoolOptions.store).getInternalPool(), 'store')")
    expect(source).toContain("pool: guardStorePool(poolManager.createPool('yjs-heartbeat', yjsPoolOptions.heartbeat).getInternalPool(), 'heartbeat')")
    expect(source.match(/createPool\('yjs-(store|heartbeat)'/g)).toHaveLength(2)
    expect(source).toContain('const yjsDocumentStore = new PostgresYjsDocumentStore(yjsStoreDb, {')
    expect(source).toContain('heartbeatDb: yjsHeartbeatDb,')
    expect(source).toContain('holderExpirySeconds: yjsStoreConfig.config.holderExpiryMs / 1000,')
    expect(source).toContain('sessionLimits: { statementTimeoutMs: yjsStoreConfig.config.statementTimeoutMs, lockTimeoutMs: yjsStoreConfig.config.lockTimeoutMs },')
    expect(source).toContain('new YjsSyncService(yjsDocumentStore, { heartbeatIntervalMs: yjsStoreConfig.config.heartbeatIntervalMs })')
    // The application pool is not what the store writes through.
    expect(source).not.toMatch(/PostgresYjsDocumentStore\(kyselyDb/)
  })
})
