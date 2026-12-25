import { AsyncLocalStorage } from 'node:async_hooks'
import type { PoolClient, PoolConfig, QueryResult, QueryResultRow } from 'pg';
import { Pool } from 'pg'
import { noteSettlementCoordinationMainPoolAccessV1 } from '../../attendance/coordination/settlement-coordination-context'
import { Logger } from '../../core/logger'
import type { RecoveryArchiveTransactionDepthProbe } from '../../multitable/recovery-archive-crypto'
import { secretManager } from '../../security/SecretManager'
import { databaseConnectionConfig } from './connection-config'
import { coreMetrics } from '../metrics/metrics'

export interface QueryOptions {
  timeoutMs?: number
  readOnly?: boolean
}

interface QueryConfig {
  text: string
  values?: unknown[]
  query_timeout?: number
  statement_timeout?: number
}

type TransactionQuery = <T extends QueryResultRow = QueryResultRow>(
  sql: string | QueryConfig,
  params?: unknown[],
  options?: QueryOptions
) => Promise<QueryResult<T>>

export interface ConnectionPoolOptions extends PoolConfig {
  slowQueryMs?: number
  name?: string
  /**
   * For a pool whose borrowed connection holds a session lock that guards writes made on OTHER
   * connections. PostgreSQL drops the lock with the connection and those writes cannot notice, so the
   * process must still end then. An idle connection holds no lock; losing one stays harmless.
   */
  exitWhenBorrowedConnectionIsLost?: boolean
}

// Type guard to check if pool has internal statistics
interface PoolWithStats {
  totalCount?: number
  idleCount?: number
  waitingCount?: number
}

// Type for pool statistics
interface PoolStats {
  name: string
  status: 'healthy' | 'unhealthy'
  totalConnections: number
  idleConnections: number
  waitingClients: number
  error?: string
}

interface TransactionDepthContext {
  active: boolean
  parent: TransactionDepthContext | undefined
}

/**
 * Settlement coordination nesting guard (r6.1 §3.2 step 11; P1-1 allowed change 2). Every connection
 * this pool hands out — through `ConnectionPool`, through pg's own `query` (which borrows with
 * `connect`), or through the raw pool other modules hold (`getInternalPool()`, `db/pg`, Kysely) — is
 * noted once. Outside a live coordination context the note returns at once; inside one it is counted
 * in production and refused in tests (`'throw'` mode), refused the way this call reports a connect
 * error. The coordinator borrows before any context exists, so its own connections are never counted.
 * Count only: alerting on the count belongs to P1-7.
 */
function noteSettlementCoordinationNestingOnConnect(pool: Pool, name: string): void {
  const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown
  const detail = `pool:${name}`
  ;(pool as unknown as { connect: (...args: unknown[]) => unknown }).connect = (...args: unknown[]) => {
    try {
      noteSettlementCoordinationMainPoolAccessV1(detail)
    } catch (error) {
      const callback = args.find((arg) => typeof arg === 'function') as ((error: unknown) => void) | undefined
      if (callback) {
        queueMicrotask(() => callback(error))
        return undefined
      }
      return Promise.reject(error)
    }
    return connect(...args)
  }
}

function connectionErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'none'
}

export class ConnectionPool {
  private pool: Pool
  private slowMs: number
  private logger: Logger
  private metricsTimer?: NodeJS.Timeout
  private readonly transactionDepth = new AsyncLocalStorage<TransactionDepthContext>()
  private queryCount = 0
  private queryErrorCount = 0
  readonly name: string
  readonly transactionDepthProbe: RecoveryArchiveTransactionDepthProbe = Object.freeze({
    currentTransactionDepth: () => {
      let depth = 0
      let context = this.transactionDepth.getStore()
      while (context) {
        if (context.active) depth += 1
        context = context.parent
      }
      return depth
    },
  })

  constructor(opts: ConnectionPoolOptions) {
    this.pool = new Pool(opts)
    noteSettlementCoordinationNestingOnConnect(this.pool, opts.name || 'main')
    this.slowMs = opts.slowQueryMs || parseInt(process.env.DB_SLOW_MS || '500', 10)
    this.name = opts.name || 'main'
    this.logger = new Logger(`ConnectionPool:${this.name}`)
    this.surviveLostConnections(opts.exitWhenBorrowedConnectionIsLost === true)

    // Start metrics collection
    this.startMetricsCollection()
  }

  /**
   * A database restart, `pg_terminate_backend` or a reset socket makes pg emit 'error', and an
   * 'error' nobody listens for ends the whole process. Two listeners are needed: pg-pool re-emits on
   * the pool only for an IDLE connection and removes its own listener while a connection is borrowed,
   * so a borrowed connection lost between two statements needs one of its own.
   *
   * Nothing is swallowed: pg-pool discards the connection, and a borrower's next statement rejects.
   * Only the pool name and the error code are logged; the message can carry the host and user.
   */
  private surviveLostConnections(idleOnly: boolean): void {
    const report = (error: unknown) => {
      coreMetrics.increment('db_pool_connection_lost_total')
      this.logger.warn('Database connection lost', { pool: this.name, code: connectionErrorCode(error) })
    }
    if (idleOnly) {
      this.pool.on('error', report)
      return
    }
    this.pool.on('connect', (client) => {
      let reported = false
      client.on('error', (error: unknown) => {
        if (reported) return
        reported = true
        report(error)
      })
    })
    // The idle connection's own listener above has already reported it.
    this.pool.on('error', () => {})
  }

  /**
   * Start periodic metrics collection for Prometheus
   * Sprint 5 Day 3: Prometheus metrics integration
   */
  private startMetricsCollection(): void {
    // Collect metrics every 5 seconds
    this.metricsTimer = setInterval(() => {
      this.collectPoolMetrics()
    }, 5000)

    // Don't prevent process from exiting
    if (this.metricsTimer.unref) {
      this.metricsTimer.unref()
    }
  }

  /**
   * Collect and report pool metrics
   */
  private collectPoolMetrics(): void {
    const pool = this.pool as unknown as PoolWithStats
    const poolName = this.name

    // Report pool connection metrics
    coreMetrics.gauge(`db_pool_total_connections`, pool.totalCount || 0, { pool: poolName })
    coreMetrics.gauge(`db_pool_idle_connections`, pool.idleCount || 0, { pool: poolName })
    coreMetrics.gauge(`db_pool_waiting_clients`, pool.waitingCount || 0, { pool: poolName })
    coreMetrics.gauge(`db_pool_active_connections`, (pool.totalCount || 0) - (pool.idleCount || 0), { pool: poolName })

    // Report query metrics
    coreMetrics.gauge(`db_pool_query_total`, this.queryCount, { pool: poolName })
    coreMetrics.gauge(`db_pool_query_errors_total`, this.queryErrorCount, { pool: poolName })
  }

  /**
   * Stop metrics collection
   */
  stopMetricsCollection(): void {
    if (this.metricsTimer) {
      clearInterval(this.metricsTimer)
      this.metricsTimer = undefined
    }
  }

  private buildQueryConfig(sql: string, params?: unknown[], options?: QueryOptions): QueryConfig {
    const timeoutMs = Number(options?.timeoutMs ?? 0)
    const queryConfig: QueryConfig = {
      text: sql,
      values: params,
    }
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      queryConfig.query_timeout = Math.floor(timeoutMs)
      queryConfig.statement_timeout = Math.floor(timeoutMs)
    }
    return queryConfig
  }

  async healthCheck(): Promise<void> {
    await this.pool.query('SELECT 1')
  }

  async query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
    options?: QueryOptions
  ): Promise<QueryResult<T>> {
    const start = Date.now()
    try {
      const queryConfig = this.buildQueryConfig(sql, params, options)
      const res = await this.pool.query<T>(queryConfig)
      const ms = Date.now() - start

      // Track query metrics
      this.queryCount++
      coreMetrics.histogram('db_query_duration_ms', ms, { pool: this.name })

      if (ms > this.slowMs) {
        this.logger.warn(`Slow query: ${ms}ms - ${sql.slice(0, 160)}`)
        coreMetrics.increment('db_slow_queries_total', { pool: this.name })
      }

      return res
    } catch (error) {
      this.queryErrorCount++
      coreMetrics.increment('db_query_errors_total', { pool: this.name })
      throw error
    }
  }

  async transaction<T>(handler: (client: {
    query: TransactionQuery
    __rawClient: PoolClient
    /** Stays true through completion; false just before release, and never true again. */
    __isBorrowed: () => boolean
  }) => Promise<T>): Promise<T> {
    const rawClient = await this.pool.connect()
    const depthContext: TransactionDepthContext = {
      active: true,
      parent: this.transactionDepth.getStore(),
    }
    return this.transactionDepth.run(depthContext, async () => {
      let discard = false
      try {
        await rawClient.query('BEGIN')
        const query: TransactionQuery = async <R extends QueryResultRow = QueryResultRow>(
          sqlOrConfig: string | QueryConfig,
          params?: unknown[],
          options?: QueryOptions
        ): Promise<QueryResult<R>> => {
          if (typeof sqlOrConfig === 'string') {
            const queryConfig = this.buildQueryConfig(sqlOrConfig, params, options)
            return rawClient.query<R>(queryConfig)
          }
          return rawClient.query<R>(sqlOrConfig)
        }
        const result = await handler({ query, __rawClient: rawClient, __isBorrowed: () => depthContext.active })
        await rawClient.query('COMMIT')
        return result
      } catch (e) {
        try {
          await rawClient.query('ROLLBACK')
        } catch (rollbackErr) {
          discard = true
          this.logger.error('ROLLBACK failed', rollbackErr instanceof Error ? rollbackErr : undefined)
        }
        throw e
      } finally {
        depthContext.active = false
        if (discard) rawClient.release(true)
        else rawClient.release()
      }
    })
  }

  /**
   * Get internal pool statistics (if available)
   * @internal
   */
  getInternalPool(): Pool {
    return this.pool
  }
}

export class PoolManager {
  private main: ConnectionPool
  private mainOptions!: ConnectionPoolOptions
  private stockPreparationActivityPool?: ConnectionPool
  private readonly pools: Map<string, ConnectionPool> = new Map()
  private logger = new Logger('PoolManager')

  constructor() {
    const { connectionString, ssl, max } = databaseConnectionConfig(secretManager)
    if (!connectionString) {
      this.logger.warn('DATABASE_URL not set; database pool will use driver defaults and may fail to connect')
    }

    this.main = this.createPool(
      'main',
      {
        connectionString,

        // 连接池安全配置
        max, // 最大连接数
        min: parseInt(process.env.DB_POOL_MIN || '2', 10),  // 最小连接数

        // 超时配置
        idleTimeoutMillis: parseInt(process.env.DB_IDLE_TIMEOUT || '30000', 10), // 空闲连接超时
        connectionTimeoutMillis: parseInt(process.env.DB_CONNECT_TIMEOUT || '10000', 10), // 连接超时
        // Note: acquireTimeoutMillis is not a valid pg Pool option, removing to fix compilation

        // SSL配置
        ssl,

        // 查询配置
        query_timeout: parseInt(process.env.DB_QUERY_TIMEOUT || '30000', 10), // 查询超时
        statement_timeout: parseInt(process.env.DB_STATEMENT_TIMEOUT || '30000', 10), // 语句超时

        // 监控配置
        slowQueryMs: parseInt(process.env.DB_SLOW_MS || '500', 10),
        name: 'main',

        // 应用名称（用于数据库连接跟踪）
        application_name: process.env.APP_NAME || 'metasheet-backend'
      }
    )
  }

  createPool(name: string, opts: ConnectionPoolOptions): ConnectionPool {
    const pool = new ConnectionPool({ ...opts, name })
    this.pools.set(name, pool)
    if (name === 'main') {
      this.main = pool
      this.mainOptions = opts
    }
    return pool
  }

  // A slow stock-preparation writer can wait for upstream IO while holding its advisory
  // lock. Its business queries must still have access to every connection in the main pool.
  getStockPreparationActivityPool(): ConnectionPool {
    const name = 'stock-preparation-writer-activity'
    return this.stockPreparationActivityPool ??= new ConnectionPool({
      ...this.mainOptions,
      name,
      min: 0,
      max: Math.min(4, this.mainOptions.max ?? 20),
      application_name: name,
      exitWhenBorrowedConnectionIsLost: true,
    })
  }

  /**
   * Initialize shard pools from configuration
   * Sprint 6 Day 1: Multi-Pool Manager
   */
  initializeShards(shardConfigs: Array<{ id: string; config: ConnectionPoolOptions }>): void {
    for (const { id, config } of shardConfigs) {
      this.createPool(id, config)
      this.logger.info(`Initialized shard pool: ${id}`)
    }
  }

  get(name = 'main'): ConnectionPool {
    return this.pools.get(name) || this.main
  }

  async healthCheck(): Promise<void> {
    await Promise.all(Array.from(this.pools.values()).map(p => p.healthCheck()))
  }

  /**
   * 检查数据库连接状态和池统计
   */
  async getPoolStats(): Promise<PoolStats[]> {
    try {
      const stats = await Promise.all(
        Array.from(this.pools.entries()).map(async ([name, pool]): Promise<PoolStats> => {
          try {
            await pool.healthCheck()

            // Access internal pool statistics with proper typing
            const internalPool = pool.getInternalPool() as unknown as PoolWithStats

            return {
              name,
              status: 'healthy',
              totalConnections: internalPool.totalCount || 0,
              idleConnections: internalPool.idleCount || 0,
              waitingClients: internalPool.waitingCount || 0
            }
          } catch (error) {
            return {
              name,
              status: 'unhealthy',
              error: error instanceof Error ? error.message : String(error),
              totalConnections: 0,
              idleConnections: 0,
              waitingClients: 0
            }
          }
        })
      )
      return stats
    } catch (error) {
      this.logger.error('Failed to get pool stats', error instanceof Error ? error : undefined)
      return []
    }
  }

  /**
   * 优雅关闭所有连接池
   */
  async close(): Promise<void> {
    const pools = Array.from(this.pools.values())
    if (this.stockPreparationActivityPool) pools.push(this.stockPreparationActivityPool)
    await Promise.all(
      pools.map(async (pool) => {
        try {
          // Stop metrics collection before closing
          pool.stopMetricsCollection()
          await pool.getInternalPool().end()
        } catch (error) {
          this.logger.error('Error closing pool', error instanceof Error ? error : undefined)
        }
      })
    )
  }

  /**
   * Get metrics snapshot for all pools
   * Sprint 5 Day 3: Returns current metrics for Prometheus endpoint
   */
  getMetricsSnapshot(): Record<string, number> {
    const metrics: Record<string, number> = {}

    for (const [name, pool] of this.pools.entries()) {
      const internalPool = pool.getInternalPool() as unknown as PoolWithStats

      metrics[`db_pool_total_connections{pool="${name}"}`] = internalPool.totalCount || 0
      metrics[`db_pool_idle_connections{pool="${name}"}`] = internalPool.idleCount || 0
      metrics[`db_pool_waiting_clients{pool="${name}"}`] = internalPool.waitingCount || 0
      metrics[`db_pool_active_connections{pool="${name}"}`] = (internalPool.totalCount || 0) - (internalPool.idleCount || 0)
    }

    return metrics
  }
}

export const poolManager = new PoolManager()
