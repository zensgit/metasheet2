import { createServer, type AddressInfo, type Socket } from 'node:net'
import { describe, expect, it, vi } from 'vitest'

import { DataSourceManager } from '../../src/data-adapters/DataSourceManager'
import { PostgresAdapter } from '../../src/data-adapters/PostgresAdapter'
import type { DataSourceConfig, DbValue } from '../../src/data-adapters/BaseAdapter'

type PgField = { name: string; dataTypeID: number }
type PgResult = { rows: unknown[]; rowCount?: number; fields?: PgField[] }
type PgCall = { sql: string; params: DbValue[] }

const cfg = (): DataSourceConfig => ({
  id: 'pg',
  name: 'pg',
  type: 'postgres',
  connection: { host: 'db', database: 'ERP' },
  credentials: { username: 'u', password: 'p' },
  options: { autoConnect: false },
})

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim()
}

function fakePgPool(results: PgResult[] = [{ rows: [], rowCount: 0, fields: [] }]) {
  const calls: PgCall[] = []
  const pending = [...results]
  let error: Error | null = null

  const pool = {
    async query(sql: string, params?: DbValue[]) {
      calls.push({ sql, params: params ?? [] })
      if (error) {
        throw error
      }
      return pending.shift() ?? { rows: [], rowCount: 0, fields: [] }
    },
  }

  return {
    pool,
    calls,
    failOnce(nextError: Error) {
      error = nextError
    },
  }
}

function adapterWithFakePool(fp: ReturnType<typeof fakePgPool>): PostgresAdapter {
  const adapter = new PostgresAdapter(cfg())
  const internal = adapter as unknown as { pool: unknown; connected: boolean }
  internal.pool = fp.pool
  internal.connected = true
  return adapter
}

describe('PostgresAdapter - transaction cleanup', () => {
  for (const rollbackFails of [false, true]) {
    it.each(['BEGIN', 'callback', 'COMMIT', 'explicit rollback'])(
      `releases once after %s (rollback rejected: ${rollbackFails})`,
      async (stage) => {
        const original = new Error('transaction failed')
        const timeout = new Error('rollback timeout')
        const events: unknown[] = []
        const client = {
          async query(sql: string) {
            events.push(sql)
            if (sql === stage) throw original
            if (sql === 'ROLLBACK' && rollbackFails) throw timeout
          },
          release(...args: boolean[]) { events.push(['release', ...args]) },
        }
        const fp = fakePgPool()
        Object.assign(fp.pool, { connect: async () => client })
        const adapter = adapterWithFakePool(fp)

        const run = async () => {
          const transaction = await adapter.beginTransaction()
          if (stage === 'explicit rollback') return adapter.rollback(transaction)
          return adapter.inTransaction(transaction, async () => {
            if (stage === 'callback') throw original
          })
        }
        if (stage !== 'explicit rollback') await expect(run()).rejects.toBe(original)
        else if (rollbackFails) await expect(run()).rejects.toBe(timeout)
        else await expect(run()).resolves.toBeUndefined()
        expect(events).toEqual([
          'BEGIN',
          ...(stage === 'COMMIT' ? ['COMMIT'] : []),
          'ROLLBACK',
          rollbackFails ? ['release', true] : ['release'],
        ])
      },
    )
  }
})

describe('PostgresAdapter - query result mapping', () => {
  it('passes params through and maps row metadata from pg fields', async () => {
    const fp = fakePgPool([{
      rows: [{ id: 1, name: 'Widget', payload: { ok: true } }],
      rowCount: 1,
      fields: [
        { name: 'id', dataTypeID: 23 },
        { name: 'name', dataTypeID: 25 },
        { name: 'payload', dataTypeID: 3802 },
        { name: 'mystery', dataTypeID: 999999 },
      ],
    }])

    const result = await adapterWithFakePool(fp).query('SELECT * FROM public.items WHERE id = $1', [1])

    expect(fp.calls).toEqual([{ sql: 'SELECT * FROM public.items WHERE id = $1', params: [1] }])
    expect(result.data).toEqual([{ id: 1, name: 'Widget', payload: { ok: true } }])
    expect(result.metadata).toMatchObject({
      totalCount: 1,
      columns: [
        { name: 'id', type: 'integer', nullable: true },
        { name: 'name', type: 'text', nullable: true },
        { name: 'payload', type: 'jsonb', nullable: true },
        { name: 'mystery', type: 'unknown', nullable: true },
      ],
    })
  })

  it('returns an error result instead of throwing on driver query failure', async () => {
    const fp = fakePgPool()
    fp.failOnce(new Error('driver exploded'))

    const result = await adapterWithFakePool(fp).query('SELECT 1')

    expect(result.data).toEqual([])
    expect(result.error?.message).toBe('driver exploded')
  })
})

describe('PostgresAdapter - structured read SQL', () => {
  it('checks the actual relation, native type and collation through one bounded parameterized catalog read', async () => {
    const fp = fakePgPool([
      { rows: [{ schema_name: 'factory', table_name: 'part', supported: true }] },
      { rows: [{ schema_name: 'factory', table_name: 'part', supported: null }] },
      { rows: [] },
    ])
    const adapter = adapterWithFakePool(fp)
    await expect(adapter.resolveExactTextTable('Factory.Part', 'OBJ_ID')).resolves.toBe('factory.part')
    await expect(adapter.resolveExactTextTable('Part', 'id')).resolves.toBeNull()
    await expect(adapter.resolveExactTextTable('Part', 'id')).resolves.toBeNull()
    expect(fp.calls[0].params).toEqual(['Factory.Part', 'obj_id'])
    const sql = normalizeSql(fp.calls[0].sql)
    expect(sql).toContain('a.attrelid = pg_catalog.to_regclass($1)')
    expect(sql).toContain('a.attname = $2')
    expect(sql).toContain("'pg_catalog.text'::pg_catalog.regtype")
    expect(sql).toContain("'pg_catalog.varchar'::pg_catalog.regtype")
    expect(sql).toContain("->>'collisdeterministic' = 'true'")
    expect(sql).toMatch(/LIMIT 1$/)
    fp.failOnce(new Error('probe failed'))
    await expect(adapter.resolveExactTextTable('Part', 'id')).rejects.toThrow('The data source could not list its tables or columns')
  })

  it('selects with sanitized identifiers, parameterized filters, order, limit, and offset', async () => {
    const fp = fakePgPool()

    await adapterWithFakePool(fp).select('public.orders', {
      select: ['id', 'status'],
      where: {
        status: 'open',
        amount: { $gte: 10 },
        deleted_at: null,
        id: [1, 2],
      },
      orderBy: [{ column: 'created_at', direction: 'desc' }],
      limit: 5,
      offset: 10,
    })

    expect(normalizeSql(fp.calls[0].sql)).toBe(
      'SELECT id, status FROM public.orders WHERE status = $1 AND amount >= $2 AND deleted_at IS NULL AND id IN ($3, $4) ORDER BY created_at DESC LIMIT 5 OFFSET 10'
    )
    expect(fp.calls[0].params).toEqual(['open', 10, 1, 2])
    expect(fp.calls[0].sql).not.toContain('open')
  })

  it('exactNames reads every name as it is spelled; without it PostgreSQL folds them to lower case', async () => {
    const fp = fakePgPool()
    const options = {
      select: ['Code'],
      where: { Order: 'x', $or: [{ Qty: { $gte: 1 } }, { Note: null }] },
      orderBy: [{ column: 'Made', direction: 'asc' as const }],
      limit: 5,
    }

    await adapterWithFakePool(fp).select('Sales.Orders', { ...options, exactNames: true })
    await adapterWithFakePool(fp).select('Sales.Orders', options)

    expect(fp.calls.map(({ sql }) => normalizeSql(sql))).toEqual([
      'SELECT "Code" FROM "Sales"."Orders" WHERE "Order" = $1 AND (("Qty" >= $2) OR ("Note" IS NULL)) ORDER BY "Made" ASC LIMIT 5',
      'SELECT Code FROM Sales.Orders WHERE Order = $1 AND ((Qty >= $2) OR (Note IS NULL)) ORDER BY Made ASC LIMIT 5',
    ])
    await expect(adapterWithFakePool(fp).select('Sales.Or"ders', { exactNames: true })).rejects.toThrow(/Invalid identifier segment/)
  })

  it('selects with structured OR groups for C3 composite keyset predicates', async () => {
    const fp = fakePgPool()

    await adapterWithFakePool(fp).select('public.orders', {
      where: {
        status: 'open',
        $or: [
          { updated_at: { $gt: '2026-06-01T00:00:00.000Z' } },
          {
            updated_at: '2026-06-01T00:00:00.000Z',
            id: { $gt: 42 },
          },
        ],
      },
      orderBy: [
        { column: 'updated_at', direction: 'asc' },
        { column: 'id', direction: 'asc' },
      ],
      limit: 100,
    })

    expect(normalizeSql(fp.calls[0].sql)).toBe(
      'SELECT * FROM public.orders WHERE status = $1 AND ((updated_at > $2) OR (updated_at = $3 AND id > $4)) ORDER BY updated_at ASC, id ASC LIMIT 100'
    )
    expect(fp.calls[0].params).toEqual(['open', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', 42])
    expect(fp.calls[0].sql).not.toContain('2026-06-01')
  })

  it('rejects invalid identifiers before the pool is queried', async () => {
    const badTable = fakePgPool()
    await expect(adapterWithFakePool(badTable).select('bad-table', { limit: 1 }))
      .rejects.toThrow(/Invalid identifier segment/)
    expect(badTable.calls).toHaveLength(0)

    const badColumn = fakePgPool()
    await expect(adapterWithFakePool(badColumn).select('orders', { where: { 'bad-key': 'x' }, limit: 1 }))
      .rejects.toThrow(/Invalid identifier segment/)
    expect(badColumn.calls).toHaveLength(0)
  })

  it('rejects malformed structured groups before the pool is queried', async () => {
    const fp = fakePgPool()

    await expect(adapterWithFakePool(fp).select('orders', {
      where: { $or: [] },
      limit: 1,
    })).rejects.toThrow(/\$or must be a non-empty array/)

    expect(fp.calls).toHaveLength(0)
  })

  it('rejects unsupported where operators before the pool is queried', async () => {
    const fp = fakePgPool()

    await expect(adapterWithFakePool(fp).select('orders', {
      where: { updated_at: { $after: '2026-06-01T00:00:00.000Z' } as never },
      limit: 1,
    })).rejects.toThrow(/Unsupported where operator/)

    expect(fp.calls).toHaveLength(0)
  })
})

describe('PostgresAdapter - write SQL generation', () => {
  it('insert parameterizes multi-row values and returns rows', async () => {
    const fp = fakePgPool([{ rows: [{ id: 1 }, { id: 2 }], rowCount: 2, fields: [] }])

    const result = await adapterWithFakePool(fp).insert('orders', [
      { name: 'alpha', qty: 1 },
      { name: 'beta', qty: 2 },
    ])

    expect(normalizeSql(fp.calls[0].sql)).toBe(
      'INSERT INTO orders (name, qty) VALUES ($1, $2), ($3, $4) RETURNING *'
    )
    expect(fp.calls[0].params).toEqual(['alpha', 1, 'beta', 2])
    expect(fp.calls[0].sql).not.toContain('alpha')
    expect(result.data).toEqual([{ id: 1 }, { id: 2 }])
  })

  it('does not query for an empty insert batch', async () => {
    const fp = fakePgPool()

    const result = await adapterWithFakePool(fp).insert('orders', [])

    expect(result).toEqual({ data: [] })
    expect(fp.calls).toHaveLength(0)
  })

  it('update offsets WHERE placeholders after SET placeholders', async () => {
    const fp = fakePgPool([{ rows: [{ id: 7, status: 'closed' }], rowCount: 1, fields: [] }])

    await adapterWithFakePool(fp).update('orders', { status: 'closed', total: 20 }, { id: 7 })

    expect(normalizeSql(fp.calls[0].sql)).toBe(
      'UPDATE orders SET status = $1, total = $2 WHERE id = $3 RETURNING *'
    )
    expect(fp.calls[0].params).toEqual(['closed', 20, 7])
  })

  it('delete parameterizes its WHERE clause', async () => {
    const fp = fakePgPool()

    await adapterWithFakePool(fp).delete('orders', { id: 7 })

    expect(normalizeSql(fp.calls[0].sql)).toBe(
      'DELETE FROM orders WHERE id = $1 RETURNING *'
    )
    expect(fp.calls[0].params).toEqual([7])
  })
})

describe('PostgresAdapter - schema helpers', () => {
  it('tableExists uses a parameterized information_schema lookup', async () => {
    const fp = fakePgPool([{ rows: [{ exists: true }], rowCount: 1, fields: [] }])

    await expect(adapterWithFakePool(fp).tableExists('orders', 'erp')).resolves.toBe(true)

    expect(normalizeSql(fp.calls[0].sql)).toContain(
      'FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2'
    )
    expect(fp.calls[0].params).toEqual(['erp', 'orders'])
  })
})

/**
 * Just enough of a PostgreSQL server to log in and to answer any statement with no rows, so that a test can close a
 * connection nobody is using, as a restart, a failover or a firewall does. `dropFirst` lets the first login fail late.
 */
async function startIdlePostgres(dropFirst = false): Promise<{ port: number; sockets: Socket[]; close: () => void }> {
  const message = (type: string, body: Buffer) => {
    const head = Buffer.alloc(5)
    head.write(type)
    head.writeInt32BE(body.length + 4, 1)
    return Buffer.concat([head, body])
  }
  const ready = message('Z', Buffer.from('I'))
  const sockets: Socket[] = []
  const server = createServer((socket) => {
    sockets.push(socket)
    socket.once('data', () => {
      if (dropFirst && socket === sockets[0]) {
        setTimeout(() => socket.destroy(), 100)
        return
      }
      socket.write(Buffer.concat([message('R', Buffer.alloc(4)), ready]))
      socket.on('data', (chunk) => {
        if (chunk.toString('latin1', 0, 1) === 'Q') socket.write(Buffer.concat([message('C', Buffer.from('SELECT 0\0')), ready]))
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { port: (server.address() as AddressInfo).port, sockets, close: () => { server.close() } }
}

describe('a connection the database closes while nobody uses it', () => {
  it('a data source outlives it and reads over a new one', async () => {
    const server = await startIdlePostgres()
    const adapter = new PostgresAdapter({ ...cfg(), connection: { host: '127.0.0.1', port: server.port, database: 'ERP', ssl: false } })
    try {
      await adapter.connect()
      const { pool } = adapter as unknown as { pool: { idleCount: number; totalCount: number; options: object } }
      expect(pool.options).toMatchObject({ keepAlive: true, keepAliveInitialDelayMillis: 10_000 })
      expect(pool.idleCount).toBe(1)
      server.sockets[0].destroy()
      await vi.waitFor(() => expect(pool.totalCount).toBe(0))

      expect((await adapter.query('SELECT 1')).error).toBeUndefined()
      expect(server.sockets).toHaveLength(2)
    } finally {
      await adapter.disconnect()
      server.close()
    }
  })

  it('a test that fails while the data source is being connected does not leave it unusable', async () => {
    const server = await startIdlePostgres(true)
    const manager = new DataSourceManager()
    try {
      const connection = { host: '127.0.0.1', port: server.port, database: 'ERP', ssl: false }
      await manager.addDataSource({ ...cfg(), connection }, { ownerId: 'u', persist: false })
      const [tested, used] = await Promise.allSettled([manager.testConnection('pg'), manager.connectDataSource('pg')])
      expect(tested).toMatchObject({ value: { success: false, error: expect.any(String) } })
      expect(used).toMatchObject({ reason: { code: 'SOURCE_UNAVAILABLE' } })
      expect(server.sockets).toHaveLength(1)
      expect((await manager.query('pg', 'SELECT 1')).error).toBeUndefined()
    } finally {
      await manager.dispose()
      server.close()
    }
  })
})
