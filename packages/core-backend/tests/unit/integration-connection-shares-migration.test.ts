import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { describe, expect, it } from 'vitest'

import { down, up } from '../../src/db/migrations/zzzz20261224020000_create_integration_connection_shares'

async function statementsOf(run: (db: Kysely<unknown>) => Promise<void>): Promise<string[]> {
  const statements: string[] = []
  const connection = {
    async executeQuery(query: CompiledQuery) {
      statements.push(query.sql.trim().replace(/\s+/g, ' '))
      return { rows: [] }
    },
    async *streamQuery() { throw new Error('not used') },
  }
  const db = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => ({
        async init() {}, async acquireConnection() { return connection }, async beginTransaction() {},
        async commitTransaction() {}, async rollbackTransaction() {}, async releaseConnection() {}, async destroy() {},
      }),
      createIntrospector: (handle) => new PostgresIntrospector(handle),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  await run(db)
  return statements
}

describe('integration_connection_shares migration', () => {
  it('creates the table and allows one live grant per system, and can be undone', async () => {
    const [table, index, ...rest] = await statementsOf(up)
    expect(rest).toEqual([])
    expect(table).toMatch(/^CREATE TABLE IF NOT EXISTS integration_connection_shares \(/)
    for (const column of ['tenant_id', 'owner_id', 'connection_id']) expect(table).toContain(`${column} TEXT NOT NULL,`)
    expect(table).toContain("CHECK (scope = 'tenant')")
    expect(index).toBe('CREATE UNIQUE INDEX IF NOT EXISTS integration_connection_shares_active '
      + 'ON integration_connection_shares (tenant_id, system_id) WHERE revoked_at IS NULL')
    expect(await statementsOf(down)).toEqual(['DROP TABLE IF EXISTS integration_connection_shares'])
  })
})
