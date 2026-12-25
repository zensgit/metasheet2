// CI-only seed for the SQL Server real-wire smoke (B4 version-compat matrix).
//
// Creates `smoke_db.dbo.smoke_probe` (a tiny, isolated DB so the smoke's schema introspection stays
// clean and fast) so `smoke:sqlserver` can exercise tableExists / getTableInfo and BOTH select
// branches (TOP + OFFSET/FETCH) against a real engine — not only connect/SELECT. `smoke_shown` holds one row of the
// column types whose value a driver changes on the way; the smoke compares it with what the server itself shows. Its
// other rows share the code or the number of that one, so a lookup that drops either condition finds too much.
//
// It uses the `mssql` driver DIRECTLY for the DDL/DML: the production MSSQLAdapter is read-only by
// design, so seeding does not go through it. Env-gated exactly like the smoke (skips with no target),
// and idempotent (drop-if-exists). The CI job runs it in a retry loop, so it doubles as the
// SQL-Server-readiness wait (a not-yet-started container just fails the connect and is retried).
const env = process.env

interface MssqlRequest {
  query(sql: string): Promise<unknown>
}
interface MssqlConnectionPool {
  connect(): Promise<MssqlConnectionPool>
  close(): Promise<void>
  request(): MssqlRequest
}
interface MssqlModule {
  ConnectionPool: new (config: Record<string, unknown>) => MssqlConnectionPool
}

let mssql: MssqlModule | null = null
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
  mssql = require('mssql') as MssqlModule
} catch {
  // reported below if actually needed
}

async function main(): Promise<void> {
  if (!env.MSSQL_HOST && !env.MSSQL_SERVER) {
    console.log('[skip] seed skipped — no MSSQL_HOST / MSSQL_SERVER set (opt-in, CI-only).')
    return
  }
  // SAFETY (track principle: ZERO modification to customer data sources). This seed MUTATES the
  // target — CREATE DATABASE smoke_db + DROP/CREATE/INSERT smoke_probe — so it must NEVER touch a
  // customer/production server. Refuse to run unless an explicit write opt-in is set; the CI workflow
  // sets it only against the throwaway service container. Fails loudly (not skip) so an accidental run
  // with MSSQL_* pointed at a real server is rejected, not silently ignored.
  if (env.MSSQL_SEED_ALLOW_WRITE !== 'true') {
    throw new Error(
      'Refusing to seed: this script MUTATES the target SQL Server (CREATE DATABASE / DROP + CREATE + ' +
        'INSERT). Set MSSQL_SEED_ALLOW_WRITE=true ONLY against a throwaway/CI database — never a customer ' +
        'or production server.'
    )
  }
  if (!mssql) {
    throw new Error('mssql package is not installed')
  }

  const pool = new mssql.ConnectionPool({
    server: env.MSSQL_HOST || env.MSSQL_SERVER,
    port: env.MSSQL_PORT ? Number(env.MSSQL_PORT) : 1433,
    database: env.MSSQL_DATABASE || 'master',
    user: env.MSSQL_USERNAME,
    password: env.MSSQL_PASSWORD,
    options: {
      // CI containers use a self-signed cert; stay encrypted, skip cert identity.
      encrypt: env.MSSQL_ENCRYPT !== 'false',
      trustServerCertificate: env.MSSQL_TRUST_SERVER_CERTIFICATE !== 'false'
    },
    connectionTimeout: 5000
  })

  await pool.connect()
  try {
    // CREATE DATABASE must run in its own batch.
    await pool.request().query("IF DB_ID('smoke_db') IS NULL CREATE DATABASE smoke_db;")
    // 3-part names so we never depend on the connection's current database.
    await pool.request().query(
      "IF OBJECT_ID('smoke_db.dbo.smoke_probe', 'U') IS NOT NULL DROP TABLE smoke_db.dbo.smoke_probe;" +
        ' CREATE TABLE smoke_db.dbo.smoke_probe (id INT NOT NULL PRIMARY KEY, name NVARCHAR(50) NULL);' +
        " INSERT INTO smoke_db.dbo.smoke_probe (id, name) VALUES (1, 'a'), (2, 'b'), (3, 'c'), (4, 'd'), (5, 'e');"
    )
    await pool.request().query(
      "IF OBJECT_ID('smoke_db.dbo.smoke_shown', 'U') IS NOT NULL DROP TABLE smoke_db.dbo.smoke_shown;" +
        ' CREATE TABLE smoke_db.dbo.smoke_shown (id INT NOT NULL PRIMARY KEY, made_on DATE, made_clock TIME(3),' +
        ' made_at DATETIME, made_at2 DATETIME2(3), made_small SMALLDATETIME, made_zoned DATETIMEOFFSET(3),' +
        ' code CHAR(10), ncode NCHAR(10), title NVARCHAR(50), ratio REAL, amount DECIMAL(28,10), long_id BIGINT, flag BIT);' +
        " INSERT INTO smoke_db.dbo.smoke_shown VALUES (1, '2026-12-25', '16:30:05.250'," +
        " '2026-12-25T16:30:05', '2026-12-25T16:30:05.120', '2026-12-25T16:30:00', '2026-12-25T16:30:05+08:00'," +
        " 'A-1', N'物料', N'文字', 2.3, 476751016.37, 9007199254740993, 1);" +
        " INSERT INTO smoke_db.dbo.smoke_shown (id, code) VALUES (2, 'A-1'), (3, 'B-1');"
    )
    console.log('[ok] seeded smoke_db.dbo.smoke_probe (5 rows) and smoke_shown (3 rows)')
  } finally {
    await pool.close()
  }
}

main().catch(error => {
  console.error('[failed] SQL Server seed failed')
  console.error(error)
  process.exitCode = 1
})
