import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { deriveElearningProjectionBaseId, deriveElearningProjectionSheetId } from '../../src/multitable/elearning-projection-constants'
import type { MultiOrgFixture } from './multi-org-fixture'

/** The sheet with the classroom statistics of an organization has a derived id, so an old setting can name it before it is there. */
export function elearningProjectionWallCases(get: () => MultiOrgFixture, setStrict: (strict: boolean) => void): void {
  it.each([
    { strict: true, org: 'b', refused: true }, { strict: true, org: 'a', refused: false }, { strict: false, org: 'b', refused: false },
  ] as const)('the sheet of the classroom statistics that a field in org $org names (strict=$strict)', async ({ strict, org, refused }) => {
    setStrict(strict)
    const { db, orgs, objects } = get()
    const { poolManager } = await import('../../src/integration/db/connection-pool')
    const { projectElearningStatsToMultitable } = await import('../../src/services/elearning-stats-multitable-projection')
    const [orgId, departmentId, fieldId] = [orgs.a, randomUUID(), randomUUID()]
    const [baseId, sheetId] = [deriveElearningProjectionBaseId(orgId), deriveElearningProjectionSheetId(orgId)]
    await db.query(`INSERT INTO directory_departments (id, integration_id, provider, external_department_id, name, is_active)
      VALUES ($1, $2, 'dingtalk', $3, $3, true)`, [departmentId, objects.a.ids.integration, `dept-${departmentId}`])
    await db.query(`INSERT INTO elearning_stats_daily (org_id, directory_integration_id, directory_provider, department_id, dataset, stats_date,
        period_start, period_end, source_version, payload_digest, suppressed, min_group_size)
      VALUES ($1, $2, 'dingtalk', $3, 'department_overview', '2026-08-30', '2026-08-30T00:00:00Z', '2026-08-31T00:00:00Z', 'wall', $4, true, 5)`,
    [orgId, objects.a.ids.integration, departmentId, 'ab'.repeat(32)])
    await db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, $1, 'link', $3, 1)`,
      [fieldId, objects[org].ids.sheet, { foreignSheetId: sheetId }])
    const made = async () => (await db.query(`SELECT (SELECT count(*) FROM meta_bases WHERE id = $1)::int AS bases,
      (SELECT count(*) FROM meta_sheets WHERE id = $2)::int AS sheets,
      (SELECT count(*) FROM elearning_stats_multitable_sheets WHERE org_id = $3)::int AS registered`, [baseId, sheetId, orgId])).rows[0]
    try {
      expect(await made()).toEqual({ bases: 0, sheets: 0, registered: 0 })
      const pool = poolManager.get()
      const projection = projectElearningStatsToMultitable(
        { query: pool.query.bind(pool), transaction: work => pool.transaction(({ query }) => work({ query })) } as Parameters<typeof projectElearningStatsToMultitable>[0],
        { orgId, departmentId, statsDate: '2026-08-30' },
        { ...process.env, ELEARNING_ENABLED: 'true', ELEARNING_ANALYTICS_ENABLED: 'true' },
      )
      if (refused) await expect(projection).rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE', statusCode: 422 })
      else await expect(projection).resolves.toMatchObject({ outcome: 'projected', sheetId, baseId })
      expect(await made()).toEqual(refused ? { bases: 0, sheets: 0, registered: 0 } : { bases: 1, sheets: 1, registered: 1 })
    } finally {
      await db.query('DELETE FROM meta_fields WHERE id = $1 OR sheet_id = $2', [fieldId, sheetId])
      await db.query('DELETE FROM meta_records WHERE sheet_id = $1', [sheetId])
      await db.query('DELETE FROM elearning_stats_multitable_sheets WHERE org_id = $1', [orgId])
      await db.query('DELETE FROM meta_sheets WHERE id = $1', [sheetId])
      await db.query('DELETE FROM meta_bases WHERE id = $1', [baseId])
      await db.query('DELETE FROM elearning_stats_daily WHERE department_id = $1', [departmentId])
      await db.query('DELETE FROM directory_departments WHERE id = $1', [departmentId])
    }
  })
}
