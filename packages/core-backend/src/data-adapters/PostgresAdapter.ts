// Note: stream() uses batch fetch instead of true cursor-based streaming.
// For large result sets requiring true streaming, consider pg-cursor or pg-query-stream.
import type { Pool as PgPool, PoolClient, QueryResult as _PgQueryResult } from 'pg'
import { pgClientCleanup } from '../db/pg-client-cleanup'
import type {
  QueryOptions,
  QueryResult,
  SchemaInfo,
  SchemaFetchOptions,
  TableInfo,
  ColumnInfo,
  IndexInfo,
  ForeignKeyInfo,
  DbValue,
  WhereClause
} from './BaseAdapter';
import {
  BaseDataAdapter,
  DataSourceConfig as _DataSourceConfig,
  getStringConfig,
  getNumberConfig
} from './BaseAdapter'
import type { Transaction } from './BaseAdapter'
import { startSchemaDetailBudget } from './schema-detail-budget'
import { bindCalendarDates, calendarDateToUtc } from './calendar-date'
import { withoutPadding } from './shown-cells'
import { readDeadline, remainingReadMs, SqlReadTimeout, waitForRead } from './sql-read-deadline'

// Dynamic pg import
let pg: typeof import('pg') | null = null
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  pg = require('pg')
} catch {
  // pg not installed
}

const PG_BPCHAR_OID = 1042
const PG_DATE_OID = 1082
const PG_TIMESTAMP_OID = 1114
const PG_TIMESTAMPTZ_OID = 1184
const PG_DATE_ARRAY_OID = 1182

/**
 * Type parsing for THIS adapter's external pool only — never `pg.types.setTypeParser`, which would
 * change every pool in the process, the platform's own database included.
 *
 * pg reads a `date` as midnight in the server's timezone, so east of UTC its ISO text names the day
 * before. Everything calendarDateToUtc does not recognise (infinity, BC) stays with pg.
 */
export const externalPgTypes = {
  getTypeParser(oid: number, format?: 'text' | 'binary'): (value: never) => unknown {
    const fallback = pg!.types.getTypeParser(oid, format as 'text') as (value: string) => unknown
    if (format === 'binary') return fallback
    if (oid === PG_DATE_OID) {
      return (value: string) => calendarDateToUtc(value) ?? fallback(value)
    }
    if (oid === PG_DATE_ARRAY_OID) {
      const parseDate = pg!.types.getTypeParser(PG_DATE_OID, 'text') as (value: string) => unknown
      const parseTextArray = pg!.types.getTypeParser(1009 as number, 'text') as unknown as (value: string) => unknown
      const convert = (entry: unknown): unknown => Array.isArray(entry)
        ? entry.map(convert)
        : typeof entry === 'string' ? calendarDateToUtc(entry) ?? parseDate(entry) : entry
      return (value: string) => convert(parseTextArray(value))
    }
    return fallback
  }
}

/** For one read that wants cells as the source shows them (shown-cells.ts): no zone is guessed, no padding is kept. */
export const pgTypesAsShown: typeof externalPgTypes = {
  getTypeParser(oid, format) {
    if (format !== 'binary') {
      if (oid === PG_BPCHAR_OID) return withoutPadding
      if (oid === PG_DATE_OID || oid === PG_TIMESTAMP_OID) return (value: string) => value
      if (oid === PG_TIMESTAMPTZ_OID) {
        const read = externalPgTypes.getTypeParser(oid, format) as (value: string) => unknown
        // pg makes null of a spelling it does not know (DateStyle), and that would look like an empty cell.
        return (value: string) => { const moment = read(value); return moment instanceof Date ? moment : value }
      }
    }
    return externalPgTypes.getTypeParser(oid, format)
  }
}

interface PgColumnRow {
  column_name: string
  data_type: string
  is_nullable: string
  column_default: string | null
  character_maximum_length: number | null
  numeric_precision: number | null
  numeric_scale: number | null
  comment: string | null
}

// ForeignKeyAction interface for reference (used in raw query results)
// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface _ForeignKeyAction {
  update_rule: string
  delete_rule: string
}

type FKActionType = 'CASCADE' | 'RESTRICT' | 'SET NULL' | 'NO ACTION'

function mapFKAction(rule: string): FKActionType {
  const normalized = rule.toUpperCase().replace(/ /g, ' ')
  if (normalized === 'NO ACTION' || normalized === 'CASCADE' ||
      normalized === 'RESTRICT' || normalized === 'SET NULL') {
    return normalized as FKActionType
  }
  return 'NO ACTION'
}

export class PostgresAdapter extends BaseDataAdapter {
  protected override pool: PgPool | null = null

  override isSqlDialect(): boolean {
    return true
  }

  async connect(): Promise<void> {
    if (this.connected) {
      return
    }

    if (!pg) {
      throw new Error('pg package is not installed')
    }

    try {
      const sslConfig = this.config.connection.ssl
      this.pool = new pg.Pool({
        host: getStringConfig(this.config.connection.host),
        port: getNumberConfig(this.config.connection.port) || 5432,
        database: getStringConfig(this.config.connection.database),
        user: getStringConfig(this.config.credentials?.username),
        password: getStringConfig(this.config.credentials?.password),
        ssl: typeof sslConfig === 'boolean' ? sslConfig : (typeof sslConfig === 'object' ? sslConfig as Record<string, unknown> : undefined),
        max: this.config.poolConfig?.max || 20,
        min: this.config.poolConfig?.min || 2,
        idleTimeoutMillis: this.config.poolConfig?.idleTimeout || 10000,
        connectionTimeoutMillis: this.config.poolConfig?.acquireTimeout || 30000,
        types: externalPgTypes,
        // Finds a source that went away without closing the connection; its query would otherwise never end.
        keepAlive: true,
        keepAliveInitialDelayMillis: 10_000
      })
      // The source may close an idle connection at any time (restart, failover, firewall). The pool has dropped it
      // by the time it says so and later queries use another; without a listener Node would end this whole process.
      this.pool.on('error', () => {})

      // Test connection
      await this.pool.query('SELECT 1')
      this.connected = true
      await this.onConnect()
    } catch (error) {
      await this.onError(error as Error)
      // A failed connect must not leak the pool created above. The ephemeral test-before-save helper
      // gates teardown on isConnected() (false here) and disconnect() self-guards on `connected`, so
      // neither would end it — close it here. connect() always recreates the pool, so nulling is safe.
      try { await this.pool?.end() } catch { /* pool may be partially constructed */ }
      this.pool = null
      throw new Error(`Failed to connect to PostgreSQL: ${error}`)
    }
  }

  async disconnect(): Promise<void> {
    if (!this.connected || !this.pool) {
      return
    }

    try {
      await this.pool.end()
      this.pool = null
      this.connected = false
      await this.onDisconnect()
    } catch (error) {
      await this.onError(error as Error)
      throw new Error(`Failed to disconnect from PostgreSQL: ${error}`)
    }
  }

  isConnected(): boolean {
    return this.connected && this.pool !== null
  }

  async testConnection(): Promise<boolean> {
    if (!this.pool) {
      return false
    }

    try {
      const result = await this.pool.query('SELECT NOW()')
      return result.rows.length > 0
    } catch (error) {
      await this.onError(error as Error) // A3: record the redacted cause (else the test failure is silent)
      return false
    }
  }

  private async boundedRead(pool: PgPool, deadline: number, sql: string, values?: DbValue[], types?: typeof externalPgTypes) {
    const client = await waitForRead(pool.connect(), deadline, late => late.release())
    let clean = false
    let discarded = false
    // A dropped socket can emit an error between statements while the pool's listener is detached.
    const onError = () => { discarded = true }
    client.on('error', onError)
    const run = async () => {
      remainingReadMs(deadline)
      await client.query('BEGIN READ ONLY')
      try {
        await client.query(
          `SELECT set_config('statement_timeout', LEAST($1::int, NULLIF(setting::int, 0))::text, true)
           FROM pg_catalog.pg_settings WHERE name = 'statement_timeout'`,
          [remainingReadMs(deadline)],
        )
        remainingReadMs(deadline)
        const result = await (types ? client.query({ text: sql, values, types }) : client.query(sql, values))
        remainingReadMs(deadline)
        await client.query('COMMIT')
        clean = true
        remainingReadMs(deadline)
        return result
      } catch (error) {
        if (!clean && !discarded) {
          try {
            await client.query('ROLLBACK')
            clean = true
          } catch { /* discard below */ }
        }
        throw error
      }
    }
    try {
      // Allow the server to report the cancellation and finish ROLLBACK. A stalled
      // driver or cleanup must lose the socket, never leave a transaction in the pool.
      return await waitForRead(run(), deadline + 250)
    } catch (error) {
      if ((error as { code?: string })?.code === '57014') throw new SqlReadTimeout()
      throw error
    } finally {
      client.removeListener('error', onError)
      if (clean && !discarded) client.release()
      else {
        discarded = true
        client.release(true)
      }
    }
  }

  async query<T = Record<string, DbValue>>(sql: string, params?: DbValue[], types?: typeof externalPgTypes, deadline?: number): Promise<QueryResult<T>> {
    if (!this.pool) {
      throw new Error('Not connected to database')
    }

    try {
      const values = bindCalendarDates(params)
      const result = deadline === undefined
        ? await (types ? this.pool.query({ text: sql, values, types }) : this.pool.query(sql, values))
        : await this.boundedRead(this.pool, deadline, sql, values, types)

      return {
        data: result.rows as T[],
        metadata: {
          totalCount: result.rowCount || 0,
          columns: result.fields?.map(field => ({
            name: field.name,
            type: this.mapPostgresType(field.dataTypeID),
            nullable: true // PostgreSQL doesn't provide this info in query results
          }))
        }
      }
    } catch (error) {
      return {
        data: [],
        error: error as Error
      }
    }
  }

  async select<T = Record<string, DbValue>>(table: string, options: QueryOptions = {}): Promise<QueryResult<T>> {
    const deadline = options.deadlineMs === undefined ? undefined : readDeadline(options.deadlineMs)
    const name = (identifier: string): string => (options.exactNames
      ? this.sanitizeIdentifier(identifier).split('.').map(segment => `"${segment}"`).join('.')
      : this.sanitizeIdentifier(identifier))
    const selectClause = options.select?.length
      ? options.select.map(name).join(', ')
      : '*'

    let sql = `SELECT ${selectClause} FROM ${name(table)}`
    let params: DbValue[] = []

    // Add joins
    if (options.joins?.length) {
      for (const join of options.joins) {
        const joinType = join.type?.toUpperCase() || 'INNER'
        sql += ` ${joinType} JOIN ${this.sanitizeIdentifier(join.table)} ON ${join.on}`
      }
    }

    // Add where clause
    if (options.where && Object.keys(options.where).length > 0) {
      const whereClause = this.buildWhereClause(options.where, name)
      sql += ` ${whereClause.sql}`
      params = whereClause.params
    }

    // Add order by
    if (options.orderBy?.length) {
      const orderClauses = options.orderBy.map(
        order => `${name(order.column)} ${order.direction.toUpperCase()}`
      )
      sql += ` ORDER BY ${orderClauses.join(', ')}`
    }

    // A5: always bound the read at the adapter layer (omit -> MAX cap, > MAX -> throw), so a direct
    // internal caller cannot issue an unbounded SELECT. resolveEffectiveLimit returns a validated
    // positive integer, so the interpolation is injection-safe.
    sql += ` LIMIT ${this.resolveEffectiveLimit(options.limit)}`
    if (options.offset) {
      sql += ` OFFSET ${options.offset}`
    }

    const types = options.cellsAsShown ? pgTypesAsShown : undefined
    return deadline === undefined ? this.query<T>(sql, params, types) : this.query<T>(sql, params, types, deadline)
  }

  async insert<T = Record<string, DbValue>>(table: string, data: Record<string, DbValue> | Record<string, DbValue>[]): Promise<QueryResult<T>> {
    const records = Array.isArray(data) ? data : [data]
    if (records.length === 0) {
      return { data: [] }
    }

    const columns = Object.keys(records[0])
    const sanitizedColumns = columns.map(col => this.sanitizeIdentifier(col))

    const values: DbValue[] = []
    const valuePlaceholders: string[] = []
    let paramIndex = 1

    for (const record of records) {
      const recordPlaceholders: string[] = []
      for (const column of columns) {
        recordPlaceholders.push(`$${paramIndex++}`)
        values.push(record[column])
      }
      valuePlaceholders.push(`(${recordPlaceholders.join(', ')})`)
    }

    const sql = `
      INSERT INTO ${this.sanitizeIdentifier(table)} (${sanitizedColumns.join(', ')})
      VALUES ${valuePlaceholders.join(', ')}
      RETURNING *
    `

    return this.query<T>(sql, values)
  }

  async update<T = Record<string, DbValue>>(table: string, data: Record<string, DbValue>, where: WhereClause): Promise<QueryResult<T>> {
    const setClause: string[] = []
    const values: DbValue[] = []
    let paramIndex = 1

    for (const [key, value] of Object.entries(data)) {
      setClause.push(`${this.sanitizeIdentifier(key)} = $${paramIndex++}`)
      values.push(value)
    }

    const whereClause = this.buildWhereClause(where)

    // Adjust parameter indices for where clause
    const adjustedWhereClause = whereClause.sql.replace(/\$(\d+)/g, (_match, p1) => {
      return `$${parseInt(p1) + values.length}`
    })

    const sql = `
      UPDATE ${this.sanitizeIdentifier(table)}
      SET ${setClause.join(', ')}
      ${adjustedWhereClause}
      RETURNING *
    `

    return this.query<T>(sql, [...values, ...whereClause.params])
  }

  async delete<T = Record<string, DbValue>>(table: string, where: WhereClause): Promise<QueryResult<T>> {
    const whereClause = this.buildWhereClause(where)

    const sql = `
      DELETE FROM ${this.sanitizeIdentifier(table)}
      ${whereClause.sql}
      RETURNING *
    `

    return this.query<T>(sql, whereClause.params)
  }

  /** LIST-ONLY BY DEFAULT (2026-09-10 222 PLM 504) — see MSSQLAdapter.getSchema for the full rationale. */
  async getSchema(schema: string = 'public', options?: SchemaFetchOptions): Promise<SchemaInfo> {
    const includeColumns = options?.includeColumns === true
    // Started BEFORE the listing queries — the budget bounds the WHOLE call (see MSSQLAdapter).
    const budget = includeColumns ? startSchemaDetailBudget(options?.budgetMs) : null
    const tablesQuery = `
      SELECT
        t.table_name,
        t.table_schema
      FROM information_schema.tables t
      WHERE t.table_schema = $1
        AND t.table_type = 'BASE TABLE'
      ORDER BY t.table_name
    `

    const viewsQuery = `
      SELECT
        v.table_name as view_name,
        v.table_schema as view_schema,
        v.view_definition
      FROM information_schema.views v
      WHERE v.table_schema = $1
      ORDER BY v.table_name
    `

    const [tablesResult, viewsResult] = await Promise.all([
      this.query<{ table_name: string; table_schema: string }>(tablesQuery, [schema]),
      this.query<{ view_name: string; view_schema: string; view_definition: string }>(viewsQuery, [schema])
    ])
    const tableRows = this.listed(tablesResult)
    const viewRows = this.listed(viewsResult)

    const tables: TableInfo[] = []
    if (includeColumns) {
      for (const row of tableRows) {
        budget?.assertWithinBudget(tables.length, tableRows.length)
        const tableInfo = await this.getTableInfo(row.table_name, row.table_schema)
        tables.push(tableInfo)
      }
    } else {
      for (const row of tableRows) {
        tables.push({ name: row.table_name, schema: row.table_schema, columns: [], columnsLoaded: false })
      }
    }

    const views = viewRows.map(row => ({
      name: row.view_name,
      schema: row.view_schema,
      definition: row.view_definition,
      columns: [], // Would need additional query to get column info
      columnsLoaded: false
    }))

    return { tables, views, detail: includeColumns ? 'full' : 'list' }
  }

  async getTableInfo(table: string, schema: string = 'public'): Promise<TableInfo> {
    const columns = await this.getColumns(table, schema)

    // Get primary key info
    const pkQuery = `
      SELECT a.attname as column_name
      FROM pg_index i
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      JOIN pg_class c ON c.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE i.indisprimary
        AND c.relname = $1
        AND n.nspname = $2
    `

    const pkResult = await this.query<{ column_name: string }>(pkQuery, [table, schema])
    const primaryKey = pkResult.data.map(row => row.column_name)

    // Get indexes
    const indexQuery = `
      SELECT
        i.relname as index_name,
        idx.indisunique as is_unique,
        array_agg(a.attname ORDER BY a.attnum) as columns
      FROM pg_class t
      JOIN pg_namespace n ON n.oid = t.relnamespace
      JOIN pg_index idx ON idx.indrelid = t.oid
      JOIN pg_class i ON i.oid = idx.indexrelid
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(idx.indkey)
      WHERE t.relname = $1
        AND n.nspname = $2
        AND NOT idx.indisprimary
      GROUP BY i.relname, idx.indisunique
    `

    const indexResult = await this.query<{ index_name: string; is_unique: boolean; columns: string[] }>(
      indexQuery,
      [table, schema]
    )

    const indexes: IndexInfo[] = indexResult.data.map(row => ({
      name: row.index_name,
      columns: row.columns,
      unique: row.is_unique
    }))

    // Get foreign keys
    const fkQuery = `
      SELECT
        tc.constraint_name,
        kcu.column_name,
        ccu.table_name AS referenced_table,
        ccu.column_name AS referenced_column,
        rc.update_rule,
        rc.delete_rule
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name
        AND tc.table_schema = kcu.table_schema
      JOIN information_schema.constraint_column_usage ccu
        ON ccu.constraint_name = tc.constraint_name
        AND ccu.table_schema = tc.table_schema
      JOIN information_schema.referential_constraints rc
        ON rc.constraint_name = tc.constraint_name
        AND rc.constraint_schema = tc.table_schema
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_name = $1
        AND tc.table_schema = $2
    `

    const fkResult = await this.query<{
      constraint_name: string
      column_name: string
      referenced_table: string
      referenced_column: string
      update_rule: string
      delete_rule: string
    }>(fkQuery, [table, schema])

    const foreignKeys: ForeignKeyInfo[] = fkResult.data.map(row => ({
      name: row.constraint_name,
      column: row.column_name,
      referencedTable: row.referenced_table,
      referencedColumn: row.referenced_column,
      onUpdate: mapFKAction(row.update_rule),
      onDelete: mapFKAction(row.delete_rule)
    }))

    return {
      name: table,
      schema,
      columns,
      primaryKey,
      indexes,
      foreignKeys
    }
  }

  // Match select()'s unquoted identifiers and the connection's search_path. A domain,
  // numeric conversion, nondeterministic collation or missing catalog fact cannot
  // prove that a returned key belongs to exactly one input string.
  async resolveExactTextTable(table: string, column: string): Promise<string | null> {
    const result = await this.query<{ schema_name: string; table_name: string; supported: boolean }>(`
      SELECT n.nspname AS schema_name, r.relname AS table_name,
        a.atttypid IN ('pg_catalog.text'::pg_catalog.regtype, 'pg_catalog.varchar'::pg_catalog.regtype)
        AND pg_catalog.to_jsonb(c)->>'collisdeterministic' = 'true' AS supported
      FROM pg_catalog.pg_attribute a
      JOIN pg_catalog.pg_collation c ON c.oid = a.attcollation
      JOIN pg_catalog.pg_class r ON r.oid = a.attrelid AND r.relpersistence <> 't'
      JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
      WHERE a.attrelid = pg_catalog.to_regclass($1)
        AND r.relkind IN ('r', 'p')
        AND a.attname = $2 AND a.attnum > 0 AND NOT a.attisdropped
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_attribute other
          WHERE other.attrelid = a.attrelid AND other.attnum <> a.attnum
            AND NOT other.attisdropped
            AND pg_catalog.translate(other.attname, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') = $2
        )
      LIMIT 1
    `, [this.sanitizeIdentifier(table), this.sanitizeIdentifier(column).toLowerCase()])
    const row = this.listed(result)[0]
    if (row?.supported !== true || typeof row.schema_name !== 'string' || !/^[a-z_][a-z0-9_]*$/.test(row.schema_name)
      || row.table_name !== table.split('.').pop()?.toLowerCase()) return null
    return `${row.schema_name}.${row.table_name}`
  }

  async getColumns(table: string, schema: string = 'public'): Promise<ColumnInfo[]> {
    const query = `
      SELECT
        c.column_name,
        c.data_type,
        c.is_nullable,
        c.column_default,
        c.character_maximum_length,
        c.numeric_precision,
        c.numeric_scale,
        col_description(pgc.oid, c.ordinal_position) as comment
      FROM information_schema.columns c
      JOIN pg_class pgc ON pgc.relname = c.table_name
      JOIN pg_namespace pgn ON pgn.oid = pgc.relnamespace AND pgn.nspname = c.table_schema
      WHERE c.table_name = $1
        AND c.table_schema = $2
      ORDER BY c.ordinal_position
    `

    const result = await this.query<PgColumnRow>(query, [table, schema])

    return this.listed(result).map(row => ({
      name: row.column_name,
      type: this.formatColumnType(row),
      nullable: row.is_nullable === 'YES',
      defaultValue: row.column_default,
      comment: row.comment || undefined
    }))
  }

  async tableExists(table: string, schema: string = 'public'): Promise<boolean> {
    const query = `
      SELECT EXISTS (
        SELECT 1
        FROM information_schema.tables
        WHERE table_schema = $1
          AND table_name = $2
      ) as exists
    `

    const result = await this.query<{ exists: boolean }>(query, [schema, table])
    return result.data[0]?.exists || false
  }

  async beginTransaction(): Promise<Transaction> {
    if (!this.pool) {
      throw new Error('Not connected to database')
    }

    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
    } catch (error) {
      await this.rollback(client).catch(() => undefined)
      throw error
    }
    return client as unknown as Transaction
  }

  async commit(transaction: Transaction): Promise<void> {
    const client = transaction as unknown as PoolClient
    try {
      await client.query('COMMIT')
    } catch (error) {
      await this.rollback(transaction).catch(() => undefined)
      throw error
    }
    client.release()
  }

  async rollback(transaction: Transaction): Promise<void> {
    const cleanup = pgClientCleanup(transaction as PoolClient)
    try {
      await cleanup.rollback()
    } finally {
      cleanup.release()
    }
  }

  async inTransaction<R = unknown>(transaction: Transaction, callback: () => Promise<R>): Promise<R> {
    let result: R
    try {
      result = await callback()
    } catch (error) {
      await this.rollback(transaction).catch(() => undefined)
      throw error
    }
    // commit owns the final release, including rollback after a failed COMMIT.
    await this.commit(transaction)
    return result
  }

  async *stream<T = Record<string, DbValue>>(
    sql: string,
    params?: DbValue[],
    _options?: { highWaterMark?: number; objectMode?: boolean }
  ): AsyncIterableIterator<T> {
    if (!this.pool) {
      throw new Error('Not connected to database')
    }

    const client = await this.pool.connect()

    try {
      // Execute query and yield results one by one
      // Note: pg doesn't support true streaming in standard mode
      // For true streaming, use pg-cursor or pg-query-stream
      const result = await client.query(sql, bindCalendarDates(params))

      for (const row of result.rows) {
        yield row as T
      }
    } finally {
      client.release()
    }
  }

  private mapPostgresType(oid: number): string {
    const typeMap: Record<number, string> = {
      16: 'boolean',
      20: 'bigint',
      21: 'smallint',
      23: 'integer',
      25: 'text',
      700: 'float',
      701: 'double',
      1043: 'varchar',
      1082: 'date',
      1083: 'time',
      1114: 'timestamp',
      1184: 'timestamptz',
      1700: 'numeric',
      3802: 'jsonb'
    }

    return typeMap[oid] || 'unknown'
  }

  private formatColumnType(column: PgColumnRow): string {
    let type = column.data_type

    if (column.character_maximum_length) {
      type += `(${column.character_maximum_length})`
    } else if (column.numeric_precision) {
      type += `(${column.numeric_precision}`
      if (column.numeric_scale) {
        type += `,${column.numeric_scale}`
      }
      type += ')'
    }

    return type
  }
}
