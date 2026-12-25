import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DummyDriver, Kysely, Migrator, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import * as rules from '../../src/db/migrations/zzzz20261218120100_stock_prep_material_change_rules'
import * as history from '../../src/db/migrations/zzzz20261218140000_stock_prep_material_rule_history'
import * as plans from '../../src/db/migrations/zzzz20261224100000_stock_prep_rule_plans'

const registryName = '087_create_integration_stock_prep_project_target'
const rulesName = 'zzzz20261218120100_stock_prep_material_change_rules'
const historyName = 'zzzz20261218140000_stock_prep_material_rule_history'
const plansName = 'zzzz20261224100000_stock_prep_rule_plans'
const registration = 'public.integration_stock_prep_project_target'
const library = 'public.integration_stock_prep_rule_plan'

// The PostgreSQL compiler with a driver that only records: this pins the SQL contract. No CHECK, key or lock is
// executed here; the real-database cases cover those.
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

describe('stock preparation rule plans migration', () => {
  it('runs after the migrations that create the registration table and its rules version', async () => {
    const files = readdirSync(resolve(__dirname, '../../src/db/migrations'))
    for (const name of [rulesName, historyName, plansName]) expect(files).toContain(`${name}.ts`)
    const registry = readFileSync(resolve(__dirname, '../../migrations', `${registryName}.sql`), 'utf8')
    const statements = await captureSql(async db => {
      const migrator = new Migrator({
        db,
        allowUnorderedMigrations: true,
        provider: {
          // The real migration bodies in reverse order, to exercise Kysely sorting.
          getMigrations: async () => ({
            [plansName]: plans,
            [historyName]: history,
            [rulesName]: rules,
            [registryName]: { async up(tx) { await sql.raw(registry).execute(tx) } },
          }),
        },
      })
      const { error, results } = await migrator.migrateToLatest()
      expect(error).toBeUndefined()
      expect(results?.map(result => result.migrationName)).toEqual([registryName, rulesName, historyName, plansName])
    })
    const at = (text: string) => {
      const index = statements.findIndex(query => query.includes(text))
      expect(index, text).toBeGreaterThanOrEqual(0)
      return index
    }
    expect(at('ADD COLUMN material_rule_plan_id text')).toBeGreaterThan(at('ADD COLUMN material_change_rules_version integer'))
    expect(at('ADD COLUMN material_rule_plan_id text')).toBeGreaterThan(at(`CREATE TABLE ${library} (`))
  })

  it('creates the plan table, one active name per tenant, and the all-or-none reference on the registration', async () => {
    expect(await captureSql(plans.up)).toEqual([
      [
        `CREATE TABLE ${library} (`,
        'id text PRIMARY KEY,',
        'tenant_id text NOT NULL,',
        'name_key text NOT NULL,',
        'plan jsonb NOT NULL,',
        'version integer NOT NULL DEFAULT 1,',
        "status text NOT NULL DEFAULT 'active',",
        'created_by text,',
        'updated_by text,',
        'created_at timestamptz NOT NULL DEFAULT now(),',
        'updated_at timestamptz NOT NULL DEFAULT now(),',
        'CONSTRAINT stock_prep_rule_plan_tenant_id_key UNIQUE (tenant_id, id),',
        'CONSTRAINT stock_prep_rule_plan_shape CHECK (',
        "btrim(tenant_id) <> '' AND char_length(name_key) BETWEEN 1 AND 64",
        "AND jsonb_typeof(plan) = 'object' AND version > 0",
        "AND status IN ('active', 'retired')",
        ') )',
      ].join(' '),
      [
        'CREATE UNIQUE INDEX stock_prep_rule_plan_active_name',
        `ON ${library} (tenant_id, name_key) WHERE status = 'active'`,
      ].join(' '),
      [
        `ALTER TABLE ${registration}`,
        'ADD COLUMN material_rule_plan_id text,',
        'ADD COLUMN material_rule_plan_version integer,',
        'ADD COLUMN material_rule_plan_digest text,',
        'ADD CONSTRAINT stock_prep_material_rule_plan_state CHECK (',
        '(material_rule_plan_id IS NULL AND material_rule_plan_version IS NULL AND material_rule_plan_digest IS NULL)',
        'OR (material_rule_plan_id IS NOT NULL',
        'AND material_rule_plan_version IS NOT NULL AND material_rule_plan_version > 0',
        "AND material_rule_plan_digest IS NOT NULL AND material_rule_plan_digest ~ '^[a-f0-9]{64}$'",
        'AND material_change_rules_version > 0) ),',
        'ADD CONSTRAINT stock_prep_material_rule_plan_fk',
        'FOREIGN KEY (tenant_id, material_rule_plan_id)',
        `REFERENCES ${library} (tenant_id, id)`,
      ].join(' '),
    ])
  })

  it('locks both tables and refuses to discard any plan, retired ones included, before dropping anything', async () => {
    expect(await captureSql(plans.down)).toEqual([[
      'DO $$ BEGIN',
      `LOCK TABLE ${registration}, ${library} IN ACCESS EXCLUSIVE MODE;`,
      `IF EXISTS (SELECT 1 FROM ${library}) THEN`,
      "RAISE EXCEPTION 'STOCK_PREP_RULE_PLANS_PRESENT' USING ERRCODE = '55000';",
      'END IF;',
      `ALTER TABLE ${registration}`,
      'DROP CONSTRAINT stock_prep_material_rule_plan_fk,',
      'DROP CONSTRAINT stock_prep_material_rule_plan_state,',
      'DROP COLUMN material_rule_plan_digest,',
      'DROP COLUMN material_rule_plan_version,',
      'DROP COLUMN material_rule_plan_id;',
      `DROP TABLE ${library};`,
      'END $$',
    ].join(' ')])
  })

  it('propagates the database refusal unchanged and never attempts a fallback DROP', async () => {
    const refusal = Object.assign(new Error('STOCK_PREP_RULE_PLANS_PRESENT'), { code: '55000' })
    const driver = new DummyDriver()
    const connection = await driver.acquireConnection()
    const execute = vi.spyOn(connection, 'executeQuery').mockRejectedValue(refusal)
    vi.spyOn(driver, 'acquireConnection').mockResolvedValue(connection)

    await expect(captureSql(plans.down, driver)).rejects.toBe(refusal)
    expect(execute).toHaveBeenCalledTimes(1)
  })
})
