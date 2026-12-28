import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MSSQLAdapter } from '../../src/data-adapters/MSSQLAdapter'
import { MySQLAdapter } from '../../src/data-adapters/MySQLAdapter'
import { PostgresAdapter, pgTypesAsShown } from '../../src/data-adapters/PostgresAdapter'
import { mysqlOptionsAsShown } from '../../src/data-adapters/shown-cells'

const config = { id: 's', name: 's', connection: {} }
const options = { deadlineMs: 80, select: ['id'], limit: 1001, offset: 0, exactNames: true, cellsAsShown: true }
const timeout = { data: [], error: { name: 'TimeoutError' } }
const connected = <T extends object>(adapter: T, pool: object): T => Object.assign(adapter, { connected: true, pool })
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }) })
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('keeps the original driver calls for an ordinary automation list', async () => {
  const ordinary = { limit: 100, offset: 0, exactNames: true, cellsAsShown: true }
  const query = vi.fn(async () => ({ rows: [] }))
  const execute = vi.fn(async () => [[], []])
  const request = { query: vi.fn(async () => ({ recordset: [] })) }
  const pg = connected(new PostgresAdapter({ ...config, type: 'postgres' }), { query })
  const mysql = connected(new MySQLAdapter({ ...config, type: 'mysql' }), { execute })
  const mssql = connected(new MSSQLAdapter({ ...config, type: 'sqlserver' }), { request: () => request })
  for (const reader of [pg, mysql, mssql]) expect((await reader.select('items', ordinary)).error).toBeUndefined()
  expect(query.mock.calls).toStrictEqual([[{ text: 'SELECT * FROM "items" LIMIT 100', values: [], types: pgTypesAsShown }]])
  expect(execute.mock.calls).toStrictEqual([[{ sql: 'SELECT * FROM `items` LIMIT 100', ...mysqlOptionsAsShown }, []]])
  expect(request.query.mock.calls).toStrictEqual([['SELECT TOP (100) * FROM [items]']])
  expect(request).not.toHaveProperty('parent')
  expect(vi.getTimerCount()).toBe(0)
})

describe('PostgreSQL read deadline', () => {
  function postgres() {
    const query = vi.fn(async (_statement: unknown, _values?: unknown[]) => ({ rows: [{ id: 1 }] }))
    const client = Object.assign(new EventEmitter(), { query, release: vi.fn() })
    const connect = vi.fn(async () => client)
    const reader = connected(new PostgresAdapter({ ...config, type: 'postgres' }), { connect })
    return { reader, client, connect, query }
  }

  it('deducts checkout time, keeps a stricter nonzero setting and commits before returning the client', async () => {
    const { reader, client, query, connect } = postgres()
    connect.mockImplementationOnce(async () => { vi.advanceTimersByTime(20); return client })
    expect((await reader.select('items', options)).data).toEqual([{ id: 1 }])
    expect(query.mock.calls).toEqual([
      ['BEGIN READ ONLY'],
      [expect.stringContaining("set_config('statement_timeout', LEAST($1::int, NULLIF(setting::int, 0))::text, true)"), [60]],
      [{ text: 'SELECT "id" FROM "items" LIMIT 1001', values: [], types: pgTypesAsShown }],
      ['COMMIT'],
    ])
    expect(client.release.mock.calls).toEqual([[]])
    expect(client.release.mock.invocationCallOrder[0]).toBeGreaterThan(query.mock.invocationCallOrder[3])
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['57014', 'other'])('rolls back a failed SELECT (%s) before release', async code => {
    const { reader, client, query } = postgres()
    const error = Object.assign(new Error('read failed'), { code })
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(error)
    const result = await reader.select('items', options)
    expect(result.data).toEqual([])
    expect(result.error?.name).toBe(code === '57014' ? 'TimeoutError' : 'Error')
    expect(query.mock.calls[3]).toEqual(['ROLLBACK'])
    expect(client.release.mock.calls).toEqual([[]])
  })

  it('drops the connection if rollback fails or a query stops responding', async () => {
    const { reader, client, query } = postgres()
    query.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(new Error('setup')).mockRejectedValueOnce(new Error('cleanup'))
    expect((await reader.select('items', options)).error?.message).toBe('setup')
    expect(client.release.mock.calls).toEqual([[true]])
    const stalled = postgres()
    stalled.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] }).mockReturnValueOnce(new Promise(() => {}))
    const read = stalled.reader.select('items', options)
    await vi.advanceTimersByTimeAsync(500)
    expect(await read).toMatchObject(timeout)
    expect(stalled.client.release.mock.calls).toEqual([[true]])
  })

  it('does not send the SELECT when setup consumes the remaining time', async () => {
    const { reader, client, query } = postgres()
    query.mockResolvedValueOnce({ rows: [] }).mockImplementationOnce(async () => {
      vi.advanceTimersByTime(80)
      return { rows: [] }
    })
    expect(await reader.select('items', options)).toMatchObject(timeout)
    expect(query.mock.calls[2]).toEqual(['ROLLBACK'])
    expect(client.release.mock.calls).toEqual([[]])
  })
})

describe('MySQL read deadline', () => {
  const driver = createRequire(import.meta.url)('mysql2') as { createConnection(options: object): unknown }
  function mysql() {
    const connection = {
      threadId: 42, execute: vi.fn(async (_statement: { sql: string }, _values: unknown[]): Promise<unknown[]> => [[{ id: 1 }], []]),
      prepare: vi.fn(async (_sql: string) => {}), release: vi.fn(), destroy: vi.fn(), unprepare: vi.fn(),
    }
    const getConnection = vi.fn(async () => connection)
    const reader = connected(new MySQLAdapter({ ...config, type: 'mysql' }), { getConnection })
    const control = {
      query: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown[]> => [[{ found: 1 }], []]),
      destroy: vi.fn(), on: vi.fn(),
    }
    const create = vi.spyOn(driver, 'createConnection').mockReturnValue({ promise: () => control })
    return { reader, connection, getConnection, control, create }
  }

  it('uses a per-statement hint, removes the tagged statement and keeps the pool clean', async () => {
    const { reader, connection, getConnection, create } = mysql()
    getConnection.mockImplementationOnce(async () => { vi.advanceTimersByTime(12); return connection })
    expect((await reader.select('items', options)).data).toEqual([{ id: 1 }])
    const [[statement, values]] = connection.execute.mock.calls
    expect(statement.sql).toMatch(/^SELECT \/\*\+ MAX_EXECUTION_TIME\(68\) \*\/ \/\*[\da-f-]+\*\/ `id` FROM `items` LIMIT 1001$/)
    expect(statement).toMatchObject(mysqlOptionsAsShown)
    expect(connection.prepare).toHaveBeenCalledWith(statement.sql)
    expect(values).toEqual([])
    expect(connection.unprepare).toHaveBeenCalledWith(statement.sql)
    expect(connection.release).toHaveBeenCalledOnce()
    expect(create).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('never executes a statement prepared after expiry', async () => {
    const { reader, connection, control } = mysql()
    const prepare = deferred<void>()
    connection.prepare.mockReturnValueOnce(prepare.promise)
    control.query.mockResolvedValueOnce([[], []])
    const result = reader.select('items', options)
    await vi.advanceTimersByTimeAsync(90)
    prepare.resolve()
    expect(await result).toMatchObject(timeout)
    expect(connection.execute).not.toHaveBeenCalled()
    expect(connection.release).toHaveBeenCalledOnce()
  })

  it.each([3024, 1969, 1054])('handles a server reply (%i) without issuing a late kill', async errno => {
    const { reader, connection, create } = mysql()
    connection.execute.mockRejectedValueOnce(Object.assign(new Error('server'), { errno }))
    const result = await reader.select('items', options)
    expect(result.data).toEqual([])
    expect(result.error?.name).toBe(errno === 1054 ? 'Error' : 'TimeoutError')
    expect(connection.release).toHaveBeenCalledOnce()
    expect(create).not.toHaveBeenCalled()
  })

  it('holds the reader until KILL QUERY and the read have both settled', async () => {
    const { reader, connection, getConnection, control, create } = mysql()
    const query = deferred<unknown[]>()
    const kill = deferred<unknown[]>()
    connection.execute.mockReturnValueOnce(query.promise)
    control.query.mockResolvedValueOnce([[{}], []]).mockReturnValueOnce(kill.promise)
    const result = reader.select('items', options)
    await vi.advanceTimersByTimeAsync(80)
    expect(create).toHaveBeenCalledOnce()
    expect(getConnection).toHaveBeenCalledOnce()
    const tag = control.query.mock.calls[0][1]![1]
    expect(connection.execute.mock.calls[0][0].sql).toContain(`/*${tag}*/`)
    expect(control.query.mock.calls[1]).toEqual(['KILL QUERY 42'])
    query.resolve([[{ id: 1 }], []])
    await vi.advanceTimersByTimeAsync(10)
    expect(connection.release).not.toHaveBeenCalled()
    kill.resolve([[], []])
    expect(await result).toMatchObject(timeout)
    expect(control.destroy).toHaveBeenCalledOnce()
    expect(connection.release).toHaveBeenCalledOnce()
  })

  it.each(['stalled', 'failed', 'different reader', 'unresponsive reader'])('discards a connection after an uncertain cancellation (%s)', async mode => {
    const { reader, connection, control } = mysql()
    connection.execute.mockReturnValueOnce(new Promise(() => {}))
    control.query.mockResolvedValueOnce([mode === 'different reader' ? [] : [{}], []])
    if (mode === 'stalled') control.query.mockReturnValueOnce(new Promise(() => {}))
    if (mode === 'failed') control.query.mockRejectedValueOnce(new Error('cancel failed'))
    const result = reader.select('items', options)
    await vi.advanceTimersByTimeAsync(2100)
    expect(await result).toMatchObject(timeout)
    expect(control.query).toHaveBeenCalledTimes(mode === 'different reader' ? 1 : 2)
    expect(control.destroy).toHaveBeenCalledOnce()
    expect(connection.destroy).toHaveBeenCalledOnce()
    expect(connection.release).not.toHaveBeenCalled()
  })
})

it.each(['mysql', 'postgres'])('%s returns a late checkout without starting a query', async type => {
  const checkout = deferred<object>()
  const pool = { getConnection: () => checkout.promise, connect: () => checkout.promise }
  const reader = connected(type === 'mysql' ? new MySQLAdapter({ ...config, type }) : new PostgresAdapter({ ...config, type }), pool)
  const result = reader.select('items', options)
  await vi.advanceTimersByTimeAsync(100)
  expect(await result).toMatchObject(timeout)
  const client = { execute: vi.fn(), query: vi.fn(), release: vi.fn() }
  checkout.resolve(client)
  await vi.advanceTimersByTimeAsync(0)
  expect(client.release).toHaveBeenCalledOnce()
  expect(client.execute).not.toHaveBeenCalled()
  expect(client.query).not.toHaveBeenCalled()
})

describe('SQL Server read deadline', () => {
  function sqlServer() {
    const request = { query: vi.fn(async (_sql: string) => ({ recordset: [{ id: 1 }] })), cancel: vi.fn() }
    const reader = connected(new MSSQLAdapter({ ...config, type: 'sqlserver', connection: { requestTimeoutMs: 0 } }), { request: () => request })
    return { reader, request }
  }

  it('clears the timer on success and error without changing TOP or the pool timeout', async () => {
    const { reader, request } = sqlServer()
    expect((await reader.select('items', options)).data).toEqual([{ id: 1 }])
    expect(request.query).toHaveBeenCalledWith('SELECT TOP (1001) [id] FROM [items]')
    request.query.mockRejectedValueOnce(new Error('failure'))
    expect((await reader.select('items', options)).error?.message).toBe('failure')
    await vi.advanceTimersByTimeAsync(500)
    expect(request.cancel).not.toHaveBeenCalled()
    expect(reader.getConfig().connection.requestTimeoutMs).toBe(0)
  })

  it('waits for cancellation and recognizes the timeout even when the driver wraps the error', async () => {
    const { reader, request } = sqlServer()
    const query = deferred<{ recordset: { id: number }[] }>()
    request.query.mockReturnValueOnce(query.promise)
    const result = reader.select('items', options)
    await vi.advanceTimersByTimeAsync(80)
    expect(request.cancel).toHaveBeenCalledOnce()
    query.reject(Object.assign(new Error('wrapped'), { code: 'EREQUEST' }))
    expect(await result).toMatchObject(timeout)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports the stricter request timeout of the source as a timeout, only for a bounded read', async () => {
    const { reader, request } = sqlServer()
    const own = Object.assign(new Error('driver limit'), { code: 'ETIMEOUT' })
    request.query.mockRejectedValueOnce(own).mockRejectedValueOnce(own)
    expect(await reader.select('items', options)).toMatchObject(timeout)
    expect((await reader.select('items', { limit: 100 })).error).toBe(own)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ends a queued request and releases a late checkout without sending SQL', async () => {
    const checkout = deferred<object>()
    const sent = vi.fn()
    const request = {
      parent: undefined as { acquire(requester: object, done: (error: Error | null) => void): void } | undefined,
      cancel: vi.fn(),
      query: () => new Promise((_resolve, reject) => {
        request.parent!.acquire(request, error => error ? reject(error) : sent())
      }),
    }
    const pool = { request: () => request, acquire: () => checkout.promise, release: vi.fn() }
    const reader = connected(new MSSQLAdapter({ ...config, type: 'sqlserver' }), pool)
    const result = reader.select('items', options)
    await vi.advanceTimersByTimeAsync(100)
    expect(await result).toMatchObject(timeout)
    checkout.resolve({})
    await vi.advanceTimersByTimeAsync(0)
    expect(sent).not.toHaveBeenCalled()
    expect(pool.release).toHaveBeenCalledOnce()
  })
})
