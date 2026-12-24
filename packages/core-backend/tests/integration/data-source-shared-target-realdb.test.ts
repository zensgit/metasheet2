/**
 * iPaaS C3 — a data source keeps its address and login while it is shared, on REAL PostgreSQL. The unit file
 * (tests/unit/data-source-shared-target.test.ts) uses a fake that has neither locks nor aborted transactions; this one
 * covers the savepoint on a missing table and the wait for a grant being opened.
 *
 * Everything lives in a throwaway schema. Synthetic values only; hosts are reserved `.invalid` names, never dialled.
 */
import { Kysely, PostgresDialect } from 'kysely'
import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, test } from 'vitest'
import { DataSourceManager } from '../../src/data-adapters/DataSourceManager'
import { up as createShares } from '../../src/db/migrations/zzzz20261224020000_create_integration_connection_shares'

const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip

test('sentinel: the shared data source real-DB lane must not skip-green', () => {
  if (process.env.METASHEET_REAL_DB_TEST_STEP === '1' && !process.env.DATABASE_URL) throw new Error('DATABASE_URL is missing')
  expect(true).toBe(true)
})

const SCHEMA = `ds_shared_target_${process.pid}`
const APP = `ds-shared-target-${process.pid}`
const SCOPE = { ownerId: 'owner', tenantId: 'tenant' }
const REFUSED = { code: 'DATA_SOURCE_SHARED', status: 409 }
const source = (host: string, name = 'source', password = 'synthetic') => ({
  id: 'ds', name, type: 'postgres', connection: { host, port: 5432, database: 'd' }, options: { autoConnect: false }, credentials: { username: 'u', password },
})

describeIfDatabase.sequential('a shared data source — real PostgreSQL', () => {
  let admin: Pool
  let pool: Pool
  let db: Kysely<unknown>
  let manager: DataSourceManager
  const update = (...args: Parameters<typeof source>) => manager.updateDataSource('ds', source(...args) as never, { ownerId: 'owner' } as never)
  const stored = async () => (await pool.query(`SELECT name, config->'connection'->>'host' AS host FROM data_sources WHERE id = 'ds'`)).rows[0]
  const share = (client: Pick<Pool, 'query'> = pool) => client.query(
    `INSERT INTO integration_connection_shares (id, tenant_id, system_id, owner_id, connection_id, scope) VALUES ('grant', 'tenant', 'sys', 'owner', 'ds', 'tenant')`,
  )

  beforeAll(async () => {
    admin = new Pool({ connectionString: process.env.DATABASE_URL })
    await admin.query(`CREATE SCHEMA ${SCHEMA}`)
    pool = new Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${SCHEMA} -c lock_timeout=10000`, application_name: APP })
    db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) })
    // The tables as the migrated database has them, foreign keys aside.
    for (const table of ['data_sources', 'integration_external_systems']) await admin.query(`CREATE TABLE ${SCHEMA}.${table} (LIKE public.${table} INCLUDING ALL)`)
  })
  afterAll(async () => {
    await db?.destroy()
    await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
    await admin?.end()
  })
  beforeEach(async () => {
    await pool.query('DROP TABLE IF EXISTS integration_connection_shares')
    await pool.query('TRUNCATE data_sources, integration_external_systems')
    await createShares(db)
    await pool.query(`INSERT INTO integration_external_systems (id, tenant_id, name, kind, role, config, connection_id) VALUES ('sys', 'tenant', 'n', 'data-source:sql-readonly', 'source', '{}', 'ds')`)
    manager = new DataSourceManager({ db } as never)
    await manager.addDataSource(source('a.invalid') as never, SCOPE as never)
  })

  it('without the share table the address still changes: only the savepoint is rolled back', async () => {
    await pool.query('DROP TABLE integration_connection_shares')
    await update('b.invalid')
    expect(await stored()).toEqual({ name: 'source', host: 'b.invalid' })
  })

  it('a live grant refuses another address and allows a new name and password; a revoked one refuses nothing', async () => {
    await share()
    await expect(update('b.invalid')).rejects.toMatchObject(REFUSED)
    await update('a.invalid', 'renamed', 'rotated')
    expect(await stored()).toEqual({ name: 'renamed', host: 'a.invalid' })
    await pool.query('UPDATE integration_connection_shares SET revoked_at = now()')
    await update('b.invalid')
    expect((await stored()).host).toBe('b.invalid')
  })

  it('a manager that never loaded the source cannot create over it either', async () => {
    await share()
    await expect(new DataSourceManager({ db } as never).addDataSource(source('b.invalid') as never, SCOPE as never)).rejects.toMatchObject(REFUSED)
    expect((await stored()).host).toBe('a.invalid')
  })

  it('waits for a grant that is being opened, then refuses', async () => {
    const opening = await pool.connect()
    try {
      await opening.query('BEGIN')
      await opening.query(`SELECT 1 FROM integration_external_systems WHERE id = 'sys' FOR UPDATE`)
      const outcome = update('b.invalid').then(() => 'updated', (error: { code?: string }) => error.code)
      let waiting = 0
      for (let i = 0; i < 80 && waiting === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100))
        waiting = (await admin.query(`SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'`, [APP])).rowCount ?? 0
      }
      expect(waiting).toBe(1)
      await share(opening)
      await opening.query('COMMIT')
      expect(await outcome).toBe('DATA_SOURCE_SHARED')
    } finally {
      await opening.query('ROLLBACK').catch(() => {})
      opening.release()
    }
    expect((await stored()).host).toBe('a.invalid')
  })

  it('does not wait for an ordinary update of the system', async () => {
    const other = await pool.connect()
    try {
      await other.query('BEGIN')
      await other.query(`UPDATE integration_external_systems SET name = 'held' WHERE id = 'sys'`)
      await update('b.invalid')
      expect((await stored()).host).toBe('b.invalid')
    } finally {
      await other.query('ROLLBACK').catch(() => {})
      other.release()
    }
  })
})
