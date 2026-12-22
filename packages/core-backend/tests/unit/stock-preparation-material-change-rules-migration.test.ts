import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DummyDriver, Kysely, Migrator, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import * as rules from '../../src/db/migrations/zzzz20261218120100_stock_prep_material_change_rules'
import * as history from '../../src/db/migrations/zzzz20261218140000_stock_prep_material_rule_history'

const registryName = '087_create_integration_stock_prep_project_target'
const rulesName = 'zzzz20261218120100_stock_prep_material_change_rules'
const historyName = 'zzzz20261218140000_stock_prep_material_rule_history'
const table = 'public.integration_stock_prep_project_target'
const constraint = 'stock_prep_material_change_rules_state'

// Exercise the exported migrations with the PostgreSQL compiler. DummyDriver captures
// the SQL contract only; it does not execute CHECK constraints or acquire database locks.
async function captureSql(run: (db: Kysely<unknown>) => Promise<void>, driver = new DummyDriver()) {
  const statements: string[] = []
  const db = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: database => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    log(event) {
      if (event.level === 'query') statements.push(event.query.sql.replace(/\s+/g, ' ').trim())
    },
  })
  try {
    await run(db)
    return statements
  } finally {
    await db.destroy()
  }
}

describe('stock preparation material change rules migration', () => {
  it('runs after 087 creates the project registry on a fresh migration ledger', async () => {
    const registry = readFileSync(resolve(__dirname, '../../migrations', `${registryName}.sql`), 'utf8')
    expect(registry).not.toContain('material_change_rules')
    const statements = await captureSql(async db => {
      const migrator = new Migrator({
        db,
        allowUnorderedMigrations: true,
        provider: {
          // Supply the real migration bodies in reverse order to exercise Kysely sorting.
          getMigrations: async () => ({
            [historyName]: history,
            [rulesName]: rules,
            [registryName]: { async up(tx) { await sql.raw(registry).execute(tx) } },
          }),
        },
      })
      const { error, results } = await migrator.migrateToLatest()
      expect(error).toBeUndefined()
      expect(results?.map(result => result.migrationName)).toEqual([registryName, rulesName, historyName])
    })
    const create = statements.findIndex(query => query.includes('CREATE TABLE IF NOT EXISTS integration_stock_prep_project_target ('))
    expect(create).toBeGreaterThanOrEqual(0)
    expect(statements.findIndex(query => query.startsWith(`ALTER TABLE ${table} `))).toBeGreaterThan(create)
  })

  it('initializes unsaved rows as NULL / 0 and requires a JSON object for every positive version', async () => {
    expect(await captureSql(rules.up)).toEqual([[
      `ALTER TABLE ${table}`,
      'ADD COLUMN material_change_rules jsonb,',
      'ADD COLUMN material_change_rules_version integer NOT NULL DEFAULT 0,',
      `ADD CONSTRAINT ${constraint} CHECK (`,
      '(material_change_rules_version = 0 AND material_change_rules IS NULL)',
      'OR (material_change_rules_version > 0 AND material_change_rules IS NOT NULL',
      "AND jsonb_typeof(material_change_rules) = 'object')",
      ')',
    ].join(' ')])
  })

  it('starts even existing orders with empty history and only allows a bounded list of prior saved versions', async () => {
    expect(await captureSql(history.up)).toEqual([[
      `ALTER TABLE ${table}`,
      "ADD COLUMN material_change_rules_history jsonb NOT NULL DEFAULT '[]'::jsonb,",
      'ADD CONSTRAINT stock_prep_material_change_rules_history_state CHECK (',
      "CASE WHEN jsonb_typeof(material_change_rules_history) = 'array' THEN",
      'jsonb_array_length(material_change_rules_history) <= LEAST(10, GREATEST(material_change_rules_version - 1, 0))',
      'ELSE FALSE END )',
    ].join(' ')])
  })

  it('holds the registry lock and refuses to discard any historical plan on rollback', async () => {
    expect(await captureSql(history.down)).toEqual([[
      'DO $$ BEGIN',
      `LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE;`,
      `IF EXISTS ( SELECT 1 FROM ${table} WHERE material_change_rules_history <> '[]'::jsonb ) THEN`,
      "RAISE EXCEPTION 'STOCK_PREP_MATERIAL_RULE_HISTORY_PRESENT' USING ERRCODE = '55000';",
      'END IF;',
      `ALTER TABLE ${table}`,
      'DROP CONSTRAINT stock_prep_material_change_rules_history_state,',
      'DROP COLUMN material_change_rules_history;',
      'END $$',
    ].join(' ')])
  })

  it('locks before checking all registrations and refuses any saved version before dropping columns', async () => {
    expect(await captureSql(rules.down)).toEqual([[
      'DO $$ BEGIN',
      `LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE;`,
      `IF EXISTS ( SELECT 1 FROM ${table} WHERE material_change_rules_version > 0 ) THEN`,
      "RAISE EXCEPTION 'STOCK_PREP_MATERIAL_CHANGE_RULES_PRESENT' USING ERRCODE = '55000';",
      'END IF;',
      `ALTER TABLE ${table}`,
      `DROP CONSTRAINT ${constraint},`,
      'DROP COLUMN material_change_rules_version,',
      'DROP COLUMN material_change_rules;',
      'END $$',
    ].join(' ')])
  })

  it('propagates the database refusal unchanged and never attempts a fallback DROP', async () => {
    const refusal = Object.assign(new Error('STOCK_PREP_MATERIAL_CHANGE_RULES_PRESENT'), { code: '55000' })
    const driver = new DummyDriver()
    const connection = await driver.acquireConnection()
    const execute = vi.spyOn(connection, 'executeQuery').mockRejectedValue(refusal)
    vi.spyOn(driver, 'acquireConnection').mockResolvedValue(connection)

    await expect(captureSql(rules.down, driver)).rejects.toBe(refusal)
    expect(execute).toHaveBeenCalledTimes(1)
  })
})
