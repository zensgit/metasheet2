import { createRequire } from 'node:module'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { expect, it } from 'vitest'
import { MIGRATION_LOCK_TIMEOUT, MIGRATION_STATEMENT_TIMEOUT } from '../../src/db/migration-timeouts'
import * as bases from '../../src/db/migrations/zzzz20261229230000_org_multitable_bases'

const { stockPreparationBaseId } = bases

const plugin = createRequire(import.meta.url)('../../../../plugins/plugin-integration-core/lib/stock-preparation-own-base.cjs') as {
  deriveStockPreparationBaseId: (tenantId: string) => string
}

it('derives the same stock-preparation base as the provisioning plugin, including normalization and UTF-8', () => {
  for (const org of ['default', 'Wing:A', ' 组织-一 ', 'Mixed.Case', 'x'.repeat(512)]) {
    expect(stockPreparationBaseId(org)).toBe(plugin.deriveStockPreparationBaseId(org))
  }
})

it('skips legacy registry entries for which the plugin cannot derive a base', () => {
  for (const org of ['', ' \t ']) {
    expect(() => plugin.deriveStockPreparationBaseId(org)).toThrow()
    expect(stockPreparationBaseId(org)).toBeNull()
  }
})

it.each([['up', bases.up], ['down', bases.down]] as const)('runs %s within the limits of a migration and puts back the ones it found', async (_direction, run) => {
  const sent: CompiledQuery[] = []
  const db = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
      createIntrospector: (kysely) => new PostgresIntrospector(kysely), createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    log: (event) => { sent.push(event.query) },
  })
  await run(db)
  expect(sent[0]!.sql).toContain("current_setting('statement_timeout')")
  expect(sent[1]!.parameters).toEqual([MIGRATION_LOCK_TIMEOUT, MIGRATION_STATEMENT_TIMEOUT])
  // What a connection without limits answers, and what the driver of this test leaves to the default.
  expect(sent.at(-1)!.parameters).toEqual(['0', '0'])
  expect(sent.length).toBeGreaterThan(5)
})
