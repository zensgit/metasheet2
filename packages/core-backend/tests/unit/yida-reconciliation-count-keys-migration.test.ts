import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { expect, it } from 'vitest'
import { down, up } from '../../src/db/migrations/zzzz20261230153000_add_integration_yida_reconciliation_count_keys'

it('adds count evidence to the existing reconciliation tables and locks both before rollback', async () => {
  const queries: string[] = []
  const db = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: database => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    log(event) {
      if (event.level === 'query') queries.push(event.query.sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim())
    },
  })
  try {
    await up(db)
    await down(db)
  } finally { await db.destroy() }
  expect(queries).toHaveLength(2)
  const [add, remove] = queries
  const runs = 'public.integration_yida_reconciliation_runs', pages = 'public.integration_yida_reconciliation_pages'
  expect(add).toContain(`ALTER TABLE ${runs} ADD COLUMN count_keys_page INTEGER`)
  expect(add).toContain('count_keys_page = pages_done AND next_page_number = pages_done + 1')
  expect(add).toContain(`ALTER TABLE ${pages} ADD COLUMN count_key_digests TEXT`)
  expect(add).toContain('count_would_register <= record_count AND octet_length(count_key_digests) = 128 * count_would_register')
  expect(add).not.toMatch(/CREATE TABLE|DROP|UPDATE|DELETE|INSERT|DEFAULT/i)
  expect(remove).toContain(`LOCK TABLE ${runs}, ${pages} IN ACCESS EXCLUSIVE MODE; IF EXISTS`)
  expect(remove).toContain('count_keys_page IS NOT NULL')
  expect(remove).toContain('count_key_digests IS NOT NULL')
  expect(remove).toContain("RAISE EXCEPTION 'YIDA_RECONCILIATION_COUNT_KEYS_PRESENT' USING ERRCODE = '55000'")
  expect(remove.indexOf('RAISE EXCEPTION')).toBeLessThan(remove.indexOf('DROP COLUMN'))
})
