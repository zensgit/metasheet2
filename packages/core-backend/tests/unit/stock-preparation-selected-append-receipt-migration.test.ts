import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { describe, expect, it } from 'vitest'
import { down, up } from '../../src/db/migrations/zzzz20261219061800_stock_prep_selected_append_receipt'
import * as preview from '../../src/db/migrations/zzzz20261219203000_stock_prep_verified_preview_state_version'

async function statements(run: (db: Kysely<unknown>) => Promise<void>) {
  const result: string[] = []
  const db = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: database => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    log(event) {
      if (event.level === 'query') result.push(event.query.sql.trim().replace(/\s+/g, ' '))
    },
  })
  try {
    await run(db)
    return result
  } finally {
    await db.destroy()
  }
}

describe('stock preparation selected append receipt migration', () => {
  it('guards both intent replay and applying the same occurrence under a different operation id', async () => {
    const [query] = await statements(up)
    expect(query).toContain('CREATE TABLE public.integration_stock_prep_selected_append_receipt')
    expect(query).toContain('PRIMARY KEY (registration_id, operation_id)')
    expect(query).toContain('UNIQUE (registration_id, source_batch_id, source_line_id)')
    expect(query).toContain('UNIQUE (sheet_id, record_key)')
    expect(query).toContain('UNIQUE (sheet_id, record_id)')
    expect(query).not.toMatch(/foreign key|references/i)
  })

  it('binds the append effect to the source quantity and the correct demand identity', async () => {
    const [query] = await statements(up)
    expect(query).toContain("mode = 'supplement' AND demand_id = prior_demand_id AND quantity < source_quantity")
    expect(query).toContain("mode = 'independent' AND demand_id <> prior_demand_id AND quantity = source_quantity")
    expect(query).toContain('quantity BETWEEN 1 AND 9007199254740991')
    expect(query).toContain('record_version > 0')
  })

  it('locks before checking stored receipts and refuses rollback when committed evidence exists', async () => {
    const [query] = await statements(down)
    expect(query).toMatch(/LOCK TABLE .* IN ACCESS EXCLUSIVE MODE; IF EXISTS \(SELECT 1 FROM .*\) THEN RAISE EXCEPTION 'STOCK_PREP_SELECTED_APPEND_RECEIPTS_PRESENT'/)
    expect(query.indexOf('RAISE EXCEPTION')).toBeLessThan(query.indexOf('DROP TABLE'))
    expect(query).not.toMatch(/DROP TABLE .* CASCADE/)
  })
})

describe('stock preparation verified preview migration', () => {
  it('locks before checking for both zero and positive versions and dropping the column in one statement', async () => {
    const table = 'public.integration_stock_prep_selected_source'
    expect(await statements(preview.down)).toEqual([[
      'DO $$ BEGIN',
      `LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE;`,
      `IF EXISTS ( SELECT 1 FROM ${table} WHERE verified_preview_state_version IS NOT NULL ) THEN`,
      "RAISE EXCEPTION 'STOCK_PREP_VERIFIED_PREVIEW_STATE_PRESENT' USING ERRCODE = '55000';",
      'END IF;',
      `ALTER TABLE ${table} DROP COLUMN verified_preview_state_version;`,
      'END $$',
    ].join(' ')])
  })
})
