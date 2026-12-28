import { createRequire } from 'node:module'
import { expect, it } from 'vitest'
import { buildConfig } from '../../scripts/smoke-sqlserver'
import { MSSQLAdapter } from '../../src/data-adapters/MSSQLAdapter'
import { expectReadStopped } from './data-source-read-deadline'

interface ObserverPool {
  connect(): Promise<void>
  close(): Promise<void>
  transaction(): {
    begin(): Promise<void>
    rollback(): Promise<void>
    request(): { query(sql: string): Promise<{ recordset: unknown[] }> }
  }
}

const configured = process.env.MSSQL_HOST && process.env.MSSQL_DATABASE === 'smoke_db'
if (process.env.EXPECT_DB === 'sqlserver' && !configured) throw new Error('SQL Server smoke database required')

it.skipIf(!configured)('cancels a blocked SQL Server read before the lock is released, then reads normally', async () => {
  const { ConnectionPool } = createRequire(__filename)('mssql') as {
    ConnectionPool: new (config: Record<string, unknown>) => ObserverPool
  }
  const config = buildConfig()
  const reader = new MSSQLAdapter({ ...config, poolConfig: { max: 1 } })
  const observer = new ConnectionPool({
    server: config.connection.host, port: config.connection.port, database: config.connection.database,
    user: config.credentials?.username, password: config.credentials?.password,
    options: { encrypt: true, trustServerCertificate: true },
  })
  await observer.connect()
  try {
    await reader.connect()
    const lock = observer.transaction()
    await lock.begin()
    try {
      // The only blocker is this transaction on the five rows seeded by the smoke workflow.
      await lock.request().query('SELECT id FROM dbo.smoke_probe WITH (TABLOCKX, HOLDLOCK)')
      await expectReadStopped(
        deadlineMs => reader.select('dbo.smoke_probe', { deadlineMs, limit: 1001, select: ['id'] }),
        async () => (await lock.request().query(`
          SELECT r.session_id FROM sys.dm_exec_requests r CROSS APPLY sys.dm_exec_sql_text(r.sql_handle) t
          WHERE r.session_id <> @@SPID AND r.database_id = DB_ID() AND t.text LIKE '%smoke_probe%'
        `)).recordset.length > 0,
      )
    } finally {
      await lock.rollback()
    }
    expect((await reader.select('dbo.smoke_probe', { select: ['id'], where: { id: 1 } })).data).toEqual([{ id: 1 }])
  } finally {
    await Promise.all([reader.disconnect(), observer.close()])
  }
})
