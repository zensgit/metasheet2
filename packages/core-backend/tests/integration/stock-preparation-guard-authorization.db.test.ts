import { CompiledQuery, Kysely, PostgresDialect, sql, type Transaction } from 'kysely'
import { Pool } from 'pg'
import { describe, expect, it } from 'vitest'
import { assertAuthorizationOperationSchema } from '../../src/admin/authorization-operation-fence'
import * as preview from '../../src/db/migrations/zzzz20261219203000_stock_prep_verified_preview_state_version'
import * as execution from '../../src/db/migrations/zzzz20261221080000_stock_prep_execution_checks'
import * as reduction from '../../src/db/migrations/zzzz20261221100000_stock_prep_selected_reduction_receipt'
import * as receiptRules from '../../src/db/migrations/zzzz20261223080000_stock_prep_source_material_rules'
import * as archiveScopes from '../../src/db/migrations/zzzz20261224120000_stock_prep_archive_sheet_scopes'
import * as archiveClaim from '../../src/db/migrations/zzzz20261224121000_stock_prep_archive_claim_scope'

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

describe.runIf(url)('stock preparation archive sheet scope on an isolated fully migrated database', () => {
  const objectId = 'plm_stock_preparation_sandbox_p_' + 'a'.repeat(24)
  const workspace = async (tx: Tx, sheetId = 'scope_sheet') => (await sql<{ workspace: string | null }>`
    SELECT stock_prep_archive_scope.sheet_workspace(${sheetId}) AS workspace`.execute(tx)).rows[0].workspace
  const enable = (tx: Tx, workspaceId = 'tenant', object = objectId) => sql`
    INSERT INTO public.stock_prep_archive_sheet_scopes(sheet_id, base_id, project_id, object_id, workspace_id, enabled_by)
    VALUES ('scope_sheet', 'scope_base', 'tenant:integration-core', ${object}, ${workspaceId}, 'administrator')`.execute(tx)
  const seed = async (tx: Tx) => {
    await sql`INSERT INTO public.meta_bases(id, name) VALUES ('scope_base', 'Synthetic'), ('scope_other', 'Synthetic')`.execute(tx)
    await sql`INSERT INTO public.meta_sheets(id, base_id, name) VALUES ('scope_sheet', 'scope_base', 'Synthetic')`.execute(tx)
    await sql`INSERT INTO public.plugin_multitable_object_registry(sheet_id, project_id, object_id, plugin_name)
      VALUES ('scope_sheet', 'tenant:integration-core', ${objectId}, 'plugin-integration-core')`.execute(tx)
  }

  it('keeps the authorization profile valid through downgrade and upgrade, and closes the schema', async () => {
    await isolated(async tx => {
      await archiveClaim.down(tx)
      await checkAuthorization(tx)
      await archiveScopes.down(tx)
      await checkAuthorization(tx)
      await archiveScopes.up(tx)
      await archiveClaim.up(tx)
      await checkAuthorization(tx)
      const { rows } = await sql`
        SELECT p.proname, p.prosecdef, p.proconfig,
          EXISTS (SELECT FROM pg_catalog.aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) a WHERE a.grantee=0) AS open_schema,
          EXISTS (SELECT FROM pg_catalog.aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0) AS open_function
        FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname='stock_prep_archive_scope' ORDER BY p.proname`.execute(tx)
      expect(rows).toEqual(['guard_archive_claim', 'refuse_scope_update', 'sheet_workspace'].map(proname =>
        ({ proname, prosecdef: false, proconfig: ['search_path=pg_catalog'], open_schema: false, open_function: false })))
    })
  })

  it('answers with the registered tenant only while the base and the registration still match', async () => {
    await isolated(async tx => {
      await seed(tx)
      expect(await workspace(tx)).toBeNull()
      expect(await workspace(tx, 'missing_sheet')).toBeNull()
      await refused(tx, () => enable(tx, 'another-tenant'), '23514')
      await refused(tx, () => enable(tx, 'tenant', 'plm_stock_preparation_main'), '23514')
      await enable(tx)
      expect(await workspace(tx)).toBe('tenant')
      await refused(tx, () => sql`UPDATE public.stock_prep_archive_sheet_scopes SET enabled_by=enabled_by`.execute(tx), '55000')
      for (const [change, restore] of [
        [sql`UPDATE public.meta_sheets SET base_id='scope_other' WHERE id='scope_sheet'`,
          sql`UPDATE public.meta_sheets SET base_id='scope_base' WHERE id='scope_sheet'`],
        [sql`UPDATE public.meta_sheets SET deleted_at=now() WHERE id='scope_sheet'`,
          sql`UPDATE public.meta_sheets SET deleted_at=NULL WHERE id='scope_sheet'`],
        [sql`UPDATE public.plugin_multitable_object_registry SET project_id='another:integration-core' WHERE sheet_id='scope_sheet'`,
          sql`UPDATE public.plugin_multitable_object_registry SET project_id='tenant:integration-core' WHERE sheet_id='scope_sheet'`],
      ]) {
        await change.execute(tx)
        expect(await workspace(tx)).toBeNull()
        await restore.execute(tx)
        expect(await workspace(tx)).toBe('tenant')
      }
      // A workspace on the base always wins.
      await sql`UPDATE public.meta_bases SET workspace_id='base-workspace' WHERE id='scope_base'`.execute(tx)
      expect(await workspace(tx)).toBe('base-workspace')
    })
  })

  it('refuses to remove either migration while a sheet is enabled', async () => {
    await isolated(async tx => {
      await seed(tx)
      await enable(tx)
      await refused(tx, () => archiveClaim.down(tx), '55000')
      await refused(tx, () => archiveScopes.down(tx), '55000')
      expect(await workspace(tx)).toBe('tenant')
    })
  })
})
