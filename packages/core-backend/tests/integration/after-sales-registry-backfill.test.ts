import { createHash } from 'crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Kysely, PostgresDialect } from 'kysely'
import { Pool } from 'pg'

import type { Database } from '../../src/db/types'
import { up as backfillAfterSalesRegistry } from '../../src/db/migrations/zzzz20260408160000_backfill_after_sales_plugin_multitable_object_registry'
import { createMigratedScratchDatabase, type MigratedScratchDatabase } from '../helpers/migrated-scratch-database'

const dbUrl = process.env.ATTENDANCE_TEST_DATABASE_URL || process.env.DATABASE_URL

function stableMetaId(prefix: string, ...parts: string[]): string {
  const digest = createHash('sha1')
    .update(parts.join(':'))
    .digest('hex')
    .slice(0, 24)
  return `${prefix}_${digest}`.slice(0, 50)
}

function createTestDb(connectionString: string): Kysely<Database> {
  return new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: new Pool({ connectionString }),
    }),
  })
}

const describeWithDb = dbUrl ? describe : describe.skip

describeWithDb('after-sales registry backfill migration', () => {
  let scratch: MigratedScratchDatabase | undefined
  let testDb: Kysely<Database> | undefined
  let pool: Pool | undefined

  beforeAll(async () => {
    scratch = await createMigratedScratchDatabase(dbUrl as string, 'after_sales')
    testDb = createTestDb(scratch.url)
    pool = new Pool({ connectionString: scratch.url })
  }, 300_000)

  afterAll(async () => {
    if (testDb) {
      await testDb.destroy()
    }
    if (pool) {
      await pool.end()
    }
    await scratch?.drop()
  }, 60_000)

  it('backfills registry rows for legacy after-sales installs and skips missing sheets', async () => {
    if (!testDb || !pool) return

    const projectId = 'legacy-tenant:after-sales'
    const existingObjects = ['serviceTicket', 'installedAsset']
    const missingObject = 'followUp'
    const allObjects = [...existingObjects, missingObject]

    await pool.query(`DELETE FROM plugin_multitable_object_registry`)
    await pool.query(`DELETE FROM plugin_after_sales_template_installs`)
    await pool.query(`DELETE FROM meta_sheets`)

    for (const objectId of existingObjects) {
      const sheetId = stableMetaId('sheet', projectId, objectId)
      await pool.query(
        `INSERT INTO meta_sheets (id, base_id, name, description)
         VALUES ($1, $2, $3, $4)`,
        [sheetId, 'base_legacy', objectId, null],
      )
    }

    await pool.query(
      `INSERT INTO plugin_after_sales_template_installs (
         tenant_id, app_id, project_id, template_id, template_version, mode, status,
         created_objects_json, created_views_json, warnings_json, display_name, config_json
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb, $11, $12::jsonb)`,
      [
        'legacy-tenant',
        'after-sales',
        projectId,
        'after-sales-default',
        'v1',
        'enable',
        'installed',
        JSON.stringify(allObjects),
        '[]',
        '[]',
        'Legacy After Sales',
        '{}',
      ],
    )

    await backfillAfterSalesRegistry(testDb)
    await backfillAfterSalesRegistry(testDb)

    const result = await pool.query<{
      sheet_id: string
      project_id: string
      object_id: string
      plugin_name: string
    }>(
      `SELECT sheet_id, project_id, object_id, plugin_name
       FROM plugin_multitable_object_registry
       ORDER BY object_id ASC`,
    )

    expect(result.rows).toEqual([
      {
        sheet_id: stableMetaId('sheet', projectId, 'installedAsset'),
        project_id: projectId,
        object_id: 'installedAsset',
        plugin_name: 'plugin-after-sales',
      },
      {
        sheet_id: stableMetaId('sheet', projectId, 'serviceTicket'),
        project_id: projectId,
        object_id: 'serviceTicket',
        plugin_name: 'plugin-after-sales',
      },
    ])
  })
})
