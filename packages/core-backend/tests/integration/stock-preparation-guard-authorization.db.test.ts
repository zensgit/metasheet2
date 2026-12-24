import { CompiledQuery, Kysely, PostgresDialect, sql, type Transaction } from 'kysely'
import { Pool } from 'pg'
import { describe, expect, it } from 'vitest'
import { assertAuthorizationOperationSchema } from '../../src/admin/authorization-operation-fence'
import * as preview from '../../src/db/migrations/zzzz20261219203000_stock_prep_verified_preview_state_version'
import * as execution from '../../src/db/migrations/zzzz20261221080000_stock_prep_execution_checks'
import * as reduction from '../../src/db/migrations/zzzz20261221100000_stock_prep_selected_reduction_receipt'
import * as receiptRules from '../../src/db/migrations/zzzz20261223080000_stock_prep_source_material_rules'

// Use only the existing synthetic, fully migrated and empty permission-fence fixture.
const url = process.env.PERMISSION_COMMAND_FENCE_DATABASE_URL
type Tx = Transaction<unknown>
async function isolated(work: (tx: Tx) => Promise<void>) {
  const target = new URL(url ?? '')
  if (target.hostname !== '127.0.0.1' || !target.port || target.pathname !== '/permission_command_fence_test'
    || target.protocol !== 'postgresql:' || target.search || target.hash) throw new Error('Requires isolated loopback fixture')
  const pool = new Pool({ host: target.hostname, port: Number(target.port), database: 'permission_command_fence_test',
    user: decodeURIComponent(target.username), password: decodeURIComponent(target.password), ssl: false })
  const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) })
  const rollback = new Error('rollback synthetic fixture')
  try {
    await db.transaction().execute(async tx => {
      await sql`SET LOCAL lock_timeout = '2s'`.execute(tx)
      await work(tx)
      throw rollback
    })
  } catch (error) {
    if (error !== rollback) throw error
  } finally {
    await db.destroy()
  }
}

async function checkAuthorization(tx: Tx) {
  await sql`SET LOCAL search_path = pg_catalog, public, pg_temp`.execute(tx)
  await assertAuthorizationOperationSchema((statement, params) =>
    tx.executeQuery<Record<string, unknown>>(CompiledQuery.raw(statement, params)))
}

async function refused(tx: Tx, operation: () => Promise<unknown>, code: string) {
  await sql`SAVEPOINT negative_case`.execute(tx)
  await expect(operation()).rejects.toMatchObject({ code })
  await sql`ROLLBACK TO SAVEPOINT negative_case`.execute(tx)
  await sql`RELEASE SAVEPOINT negative_case`.execute(tx)
}

describe.runIf(url)('stock preparation preview rollback on an isolated fully migrated database', () => {
  it('round-trips empty and legacy archives but preserves every explicit preview state', async () => {
    await isolated(async tx => {
      await preview.down(tx)
      await sql`
        INSERT INTO public.integration_stock_prep_selected_source (
          registration_id, tenant_id, project_no, sheet_id, state_id, occurrence_digest,
          source_content_digest, source_binding, source_batch_id, source_version, payload, payload_digest
        ) VALUES (
          'fixture', 'tenant', 'project', 'sheet', 'state', repeat('a', 64),
          repeat('b', 32), repeat('c', 64), 'batch', 1, '{}', repeat('d', 64)
        )
      `.execute(tx)
      await preview.up(tx)
      await preview.down(tx)
      await preview.up(tx)
      const read = async () => (await sql`
        SELECT verified_preview_state_version::text AS version, payload
        FROM public.integration_stock_prep_selected_source WHERE registration_id = 'fixture'
      `.execute(tx)).rows
      expect(await read()).toEqual([{ version: null, payload: '{}' }])
      for (const version of [0, 1, Number.MAX_SAFE_INTEGER]) {
        await sql`
          UPDATE public.integration_stock_prep_selected_source SET verified_preview_state_version = ${version}
          WHERE registration_id = 'fixture'
        `.execute(tx)
        await refused(tx, () => preview.down(tx), '55000')
        expect(await read()).toEqual([{ version: String(version), payload: '{}' }])
      }
    })
  })
})

const guards = [
  { migration: execution, schema: 'stock_prep_execution_guard', table: 'stock_prep_execution_checks' },
  { migration: reduction, schema: 'stock_prep_reduction_guard', table: 'integration_stock_prep_selected_reduction_receipt' },
  { migration: receiptRules, schema: 'stock_prep_receipt_rules_guard', table: 'integration_stock_prep_selected_source' },
]

describe.runIf(url)('stock preparation append-only guards on an isolated fully migrated database', () => {
  it('keeps the real authorization profile valid through downgrade and upgrade and rejects unrelated public functions', async () => {
    await isolated(async tx => {
      await checkAuthorization(tx)
      for (const { migration } of [...guards].reverse()) {
        await migration.down(tx)
        await checkAuthorization(tx)
      }
      for (const { migration } of guards) {
        await migration.up(tx)
        await checkAuthorization(tx)
      }
      await sql`CREATE FUNCTION public.unknown_synthetic_guard() RETURNS int LANGUAGE sql AS 'SELECT 1'`.execute(tx)
      await expect(checkAuthorization(tx)).rejects.toMatchObject({ code: 'AUTHORIZATION_OPERATION_FENCE_UNAVAILABLE' })
    })
  })

  it.each(guards)('restricts the trigger function and its $schema', async ({ schema, table }) => {
    await isolated(async tx => {
      const { rows } = await sql`
        SELECT p.prosecdef, p.proconfig,
          EXISTS (SELECT FROM pg_catalog.aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) a WHERE a.grantee=0) AS open_schema,
          EXISTS (SELECT FROM pg_catalog.aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0) AS open_function
        FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid
        JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
        WHERE NOT t.tgisinternal AND t.tgrelid=${'public.' + table}::regclass AND n.nspname=${schema}
      `.execute(tx)
      expect(rows).toEqual([{ prosecdef: false, proconfig: ['search_path=pg_catalog'], open_schema: false, open_function: false }])
    })
  })

  it.each(guards.filter(guard => guard.migration !== receiptRules))('rejects mutation on $table even for empty statements', async ({ table }) => {
    await isolated(async tx => {
      const name = sql.id('public', table)
      await refused(tx, () => sql`UPDATE ${name} SET tenant_id=tenant_id WHERE false`.execute(tx), '55000')
      await refused(tx, () => sql`DELETE FROM ${name} WHERE false`.execute(tx), '55000')
      await refused(tx, () => sql`TRUNCATE TABLE ${name}`.execute(tx), '55000')
    })
  })

  it.each(guards)('neither adopts an existing $schema nor cascades through unknown objects', async ({ migration, schema }) => {
    await isolated(async tx => {
      await sql`CREATE TABLE ${sql.id(schema, 'unexpected')} (id int)`.execute(tx)
      await refused(tx, () => migration.down(tx), '2BP01')
      await sql`DROP TABLE ${sql.id(schema, 'unexpected')}`.execute(tx)
      await migration.down(tx)
      await sql`CREATE SCHEMA ${sql.id(schema)}`.execute(tx)
      await refused(tx, () => migration.up(tx), '42P06')
    })
  })
})
