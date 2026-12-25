import { randomUUID } from 'node:crypto'

import { Kysely, PostgresDialect } from 'kysely'
import { Pool, type PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { syncElearningDailyReport } from '../../src/services/elearning-stats-multitable-sync'
import { up as registryUp } from '../../src/db/migrations/zzzz20260413130000_create_platform_app_instances'

import {
  up as jobsUp,
} from '../../src/db/migrations/zzzz20260826160000_create_elearning_jobs'
import {
  assertElearningStatsDailySchema,
  down as statsDailyDown,
  up as statsDailyUp,
} from '../../src/db/migrations/zzzz20260830190000_create_elearning_stats_daily'
import {
  assertElearningStatsMultitableSheetsSchema,
  down as statsMultitableDown,
  up as statsMultitableUp,
} from '../../src/db/migrations/zzzz20260906100000_create_elearning_stats_multitable_sheets'
import {
  projectElearningDepartmentStatsDaily,
  type ElearningStatsDailyDb,
  type ElearningStatsDailyQueryable,
} from '../../src/services/elearning-stats-daily-projection'
import {
  enqueueElearningStatsDailyJobs,
  type ElearningStatsDailyJobProducerDb,
} from '../../src/services/elearning-stats-daily-job-producer'
import {
  ELEARNING_STATS_MULTITABLE_METRIC_FIELDS,
  projectElearningStatsToMultitable,
  reconcileElearningStatsMultitable,
  type ElearningStatsMultitableDb,
  type ElearningStatsMultitableQueryable,
} from '../../src/services/elearning-stats-multitable-projection'
import {
  deriveElearningProjectionBaseId,
  deriveElearningProjectionFieldId,
  deriveElearningProjectionRecordId,
  deriveElearningProjectionSheetId,
} from '../../src/multitable/elearning-projection-constants'
import {
  assertSafeScratchDatabaseName,
  attachOwnedPoolTerminationHandler,
  dropScratchDatabase,
  formatScratchDropFailure,
  formatScratchDropOutcome,
} from '../helpers/scratch-database'

const DATABASE_URL = process.env.DATABASE_URL
const scratchPrefix = 'ms2_elstatsdaily_'
const scratchName = `${scratchPrefix}${randomUUID().replaceAll('-', '').slice(0, 12)}`
const ENABLED = {
  ELEARNING_ANALYTICS_ENABLED: 'true',
  ELEARNING_ENABLED: 'true',
} as NodeJS.ProcessEnv

let adminPool: Pool | undefined
let firstPool: Pool | undefined
let secondPool: Pool | undefined
let database: Kysely<unknown> | undefined

function scratchUrl(base: string, name: string): string {
  const url = new URL(base)
  url.pathname = `/${name}`
  return url.toString()
}

function projectorDb(
  pool: Pool,
  beforeQuery?: (text: string) => Promise<void>,
): ElearningStatsDailyDb {
  return {
    async query(text, params) {
      await beforeQuery?.(text)
      const result = await pool.query(text, params)
      return {
        rowCount: result.rowCount,
        rows: result.rows as Array<Record<string, unknown>>,
      }
    },
    async transaction<T>(run: (tx: ElearningStatsDailyQueryable) => Promise<T>) {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const result = await run({
          async query(text, params) {
            await beforeQuery?.(text)
            const queryResult = await client.query(text, params)
            return {
              rowCount: queryResult.rowCount,
              rows: queryResult.rows as Array<Record<string, unknown>>,
            }
          },
        })
        await client.query('COMMIT')
        return result
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    },
  }
}

function producerDb(pool: Pool): ElearningStatsDailyJobProducerDb {
  return {
    async query(text, params) {
      const result = await pool.query(text, params)
      return {
        rowCount: result.rowCount,
        rows: result.rows as Array<Record<string, unknown>>,
      }
    },
  }
}

function multitableProjectorDb(pool: Pool): ElearningStatsMultitableDb {
  return {
    async query(text, params) {
      const result = await pool.query(text, params)
      return {
        rowCount: result.rowCount,
        rows: result.rows as Array<Record<string, unknown>>,
      }
    },
    async transaction<T>(run: (tx: ElearningStatsMultitableQueryable) => Promise<T>) {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const result = await run({
          async query(text, params) {
            const queryResult = await client.query(text, params)
            return {
              rowCount: queryResult.rowCount,
              rows: queryResult.rows as Array<Record<string, unknown>>,
            }
          },
        })
        await client.query('COMMIT')
        return result
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    },
  }
}

function twoPartyTimedBarrier(marker: string, timeoutMs = 100): (text: string) => Promise<void> {
  let arrivals = 0
  let release: (() => void) | undefined
  const bothArrived = new Promise<void>((resolve) => { release = resolve })
  return async (text) => {
    if (!text.includes(marker)) return
    arrivals += 1
    if (arrivals === 2) release?.()
    await Promise.race([
      bothArrived,
      new Promise<void>((resolve) => { setTimeout(resolve, timeoutMs) }),
    ])
  }
}

async function migrate(action: (db: Kysely<unknown>) => Promise<void>): Promise<void> {
  if (!database) throw new Error('database unavailable')
  await database.transaction().execute(async (tx) => action(tx))
}

async function createPrerequisites(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
    CREATE TABLE directory_integrations (
      id uuid PRIMARY KEY,
      org_id text NOT NULL,
      provider text NOT NULL,
      status text NOT NULL,
      CONSTRAINT uq_directory_integrations_id_org UNIQUE (id, org_id)
    );
    CREATE TABLE directory_departments (
      id uuid PRIMARY KEY,
      integration_id uuid NOT NULL,
      provider text NOT NULL,
      name text NOT NULL,
      is_active boolean NOT NULL,
      CONSTRAINT uq_directory_departments_id_integration_provider
        UNIQUE (id, integration_id, provider)
    );
    CREATE TABLE directory_accounts (
      id uuid PRIMARY KEY,
      integration_id uuid NOT NULL,
      is_active boolean NOT NULL
    );
    CREATE TABLE directory_account_departments (
      directory_account_id uuid NOT NULL,
      directory_department_id uuid NOT NULL,
      PRIMARY KEY (directory_account_id, directory_department_id)
    );
    CREATE TABLE users (
      id text PRIMARY KEY,
      deleted_at timestamptz,
      purged_at timestamptz,
      role text NOT NULL DEFAULT 'user',
      activation_status text NOT NULL DEFAULT 'activated',
      is_active boolean NOT NULL
    );
    CREATE TABLE user_orgs (
      user_id text NOT NULL,
      org_id text NOT NULL,
      is_active boolean NOT NULL,
      PRIMARY KEY (user_id, org_id)
    );
    CREATE TABLE directory_account_links (
      directory_account_id uuid PRIMARY KEY,
      local_user_id text,
      link_status text NOT NULL
    );
    CREATE TABLE elearning_assignments (
      id uuid PRIMARY KEY,
      org_id text NOT NULL,
      course_version_id uuid NOT NULL,
      deadline timestamptz NOT NULL
    );
    CREATE TABLE elearning_assignment_members (
      id uuid PRIMARY KEY,
      org_id text NOT NULL,
      user_id text NOT NULL,
      assignment_id uuid NOT NULL,
      course_version_id uuid NOT NULL,
      assigned_at timestamptz NOT NULL,
      revoked_at timestamptz
    );
    CREATE TABLE elearning_course_version_items (
      id uuid PRIMARY KEY,
      org_id text NOT NULL,
      course_version_id uuid NOT NULL,
      item_type text NOT NULL
    );
    CREATE TABLE elearning_completion_evidence (
      org_id text NOT NULL,
      user_id text NOT NULL,
      course_version_id uuid NOT NULL,
      course_version_item_id uuid NOT NULL,
      item_type text NOT NULL,
      completed_at timestamptz NOT NULL,
      effective_ms bigint
    );
    CREATE TABLE elearning_exam_attempts (
      org_id text NOT NULL,
      user_id text NOT NULL,
      course_version_id uuid NOT NULL,
      course_version_item_id uuid NOT NULL,
      status text NOT NULL,
      passed boolean,
      graded_at timestamptz,
      started_at timestamptz NOT NULL
    );
    CREATE TABLE elearning_credit_decisions (
      org_id text NOT NULL,
      user_id text NOT NULL,
      awarded_points integer NOT NULL,
      occurred_at timestamptz NOT NULL
    );
    CREATE TABLE elearning_credit_adjustments (
      org_id text NOT NULL,
      user_id text NOT NULL,
      points integer NOT NULL,
      created_at timestamptz NOT NULL
    );
    CREATE TABLE meta_bases (
      id text PRIMARY KEY,
      name text NOT NULL,
      icon text,
      color text,
      owner_id text,
      workspace_id text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz
    );
    CREATE TABLE meta_sheets (
      id text PRIMARY KEY,
      base_id text REFERENCES meta_bases(id) ON DELETE SET NULL,
      name text NOT NULL,
      description text,
      system_kind text,
      deleted_at timestamptz,
      recovery_writer_state text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE meta_fields (
      id text PRIMARY KEY,
      sheet_id text NOT NULL REFERENCES meta_sheets(id) ON DELETE CASCADE,
      name text NOT NULL,
      type text NOT NULL,
      property jsonb DEFAULT '{}'::jsonb,
      "order" integer NOT NULL DEFAULT 0,
      created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE meta_records (
      id text PRIMARY KEY,
      sheet_id text NOT NULL REFERENCES meta_sheets(id) ON DELETE CASCADE,
      data jsonb NOT NULL DEFAULT '{}'::jsonb,
      version integer NOT NULL DEFAULT 1,
      created_by text,
      modified_by text,
      created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now()
    )
  `)
}

async function seedDepartment(
  pool: Pool,
  options: { memberCount: number; orgId: string },
): Promise<{ departmentId: string; integrationId: string; userIds: string[] }> {
  await pool.query(`INSERT INTO platform_app_instances
    (tenant_id, workspace_id, app_id, plugin_id, project_id, status, config_json)
    VALUES ($1,$1,'elearning','plugin-elearning',$1,'active','{"notificationsEnabled":false}')
    ON CONFLICT (workspace_id,app_id,instance_key) DO NOTHING`, [options.orgId])
  const integrationId = randomUUID()
  const departmentId = randomUUID()
  await pool.query(
    `INSERT INTO directory_integrations (id, org_id, provider, status)
     VALUES ($1, $2, 'dingtalk', 'active')`,
    [integrationId, options.orgId],
  )
  await pool.query(
    `INSERT INTO directory_departments (id, integration_id, provider, name, is_active)
     VALUES ($1, $2, 'dingtalk', 'Department', true)`,
    [departmentId, integrationId],
  )
  const userIds: string[] = []
  for (let index = 0; index < options.memberCount; index += 1) {
    const accountId = randomUUID()
    const userId = `stats-user-${randomUUID()}`
    userIds.push(userId)
    await pool.query(
      'INSERT INTO users (id, is_active) VALUES ($1, true)',
      [userId],
    )
    await pool.query(
      'INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)',
      [userId, options.orgId],
    )
    await pool.query(
      `INSERT INTO directory_accounts (id, integration_id, is_active)
       VALUES ($1, $2, true)`,
      [accountId, integrationId],
    )
    await pool.query(
      `INSERT INTO directory_account_departments (
         directory_account_id, directory_department_id
       ) VALUES ($1, $2)`,
      [accountId, departmentId],
    )
    await pool.query(
      `INSERT INTO directory_account_links (
         directory_account_id, local_user_id, link_status
       ) VALUES ($1, $2, 'linked')`,
      [accountId, userId],
    )
  }
  return { departmentId, integrationId, userIds }
}

async function mutateConstraint(
  client: Pool | PoolClient,
  name: string,
  definition: string,
): Promise<void> {
  await client.query(
    `ALTER TABLE elearning_stats_daily DROP CONSTRAINT ${name};
     ALTER TABLE elearning_stats_daily ADD CONSTRAINT ${name} ${definition}`,
  )
}

beforeAll(async () => {
  if (!DATABASE_URL) {
    throw new Error(
      'e-learning stats daily authority requires DATABASE_URL; refusing skip-shaped green',
    )
  }
  assertSafeScratchDatabaseName(scratchName)
  adminPool = new Pool({
    application_name: 'elearning-stats-daily-admin',
    connectionString: DATABASE_URL,
    max: 1,
  })
  const residue = await adminPool.query(
    'SELECT datname FROM pg_database WHERE datname LIKE $1 ORDER BY datname',
    [`${scratchPrefix}%`],
  )
  if (residue.rows.length !== 0) throw new Error('scratch database prefix residue detected')
  await adminPool.query(`CREATE DATABASE "${scratchName}"`)
  const connectionString = scratchUrl(DATABASE_URL, scratchName)
  firstPool = new Pool({
    application_name: 'elearning-stats-daily-first',
    connectionString,
    max: 3,
  })
  secondPool = new Pool({
    application_name: 'elearning-stats-daily-second',
    connectionString,
    max: 3,
  })
  await createPrerequisites(firstPool)
  database = new Kysely({ dialect: new PostgresDialect({ pool: firstPool }) })
  await migrate(registryUp)
  await migrate(jobsUp)
  await migrate(statsDailyUp)
  await migrate(statsMultitableUp)
}, 30_000)

afterAll(async () => {
  const firstTermination = firstPool
    ? attachOwnedPoolTerminationHandler(firstPool)
    : null
  const secondTermination = secondPool
    ? attachOwnedPoolTerminationHandler(secondPool)
    : null
  try {
    if (database) await database.destroy()
    if (secondPool) await secondPool.end()
    if (adminPool) {
      try {
        const outcome = await dropScratchDatabase(adminPool, scratchName)
        console.info(formatScratchDropOutcome('elearning-stats-daily', outcome))
        if (!outcome.drained || outcome.residualBackends !== 0) {
          throw new Error('scratch database did not drain cleanly')
        }
      } catch (error) {
        console.error(formatScratchDropFailure('elearning-stats-daily', error))
        throw error
      }
      const [backends, residue] = await Promise.all([
        adminPool.query(
          'SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = $1',
          [scratchName],
        ),
        adminPool.query(
          'SELECT datname FROM pg_database WHERE datname LIKE $1 ORDER BY datname',
          [`${scratchPrefix}%`],
        ),
      ])
      if (backends.rows[0]?.count !== 0) {
        throw new Error('scratch database backend residue detected')
      }
      if (residue.rows.length !== 0) throw new Error('scratch database prefix residue remains')
    }
  } finally {
    firstTermination?.detach()
    secondTermination?.detach()
    if (adminPool) await adminPool.end()
  }
}, 30_000)

describe('e-learning stats daily PostgreSQL authority', () => {
  it('applies, replays and rejects drift in the multitable projection mapping', async () => {
    if (!firstPool || !database) throw new Error('database unavailable')
    await migrate(statsMultitableUp)
    await assertElearningStatsMultitableSheetsSchema(database)
    await firstPool.query(
      'ALTER TABLE elearning_stats_multitable_sheets ALTER COLUMN updated_at DROP DEFAULT',
    )
    await expect(migrate(statsMultitableUp)).rejects.toThrow(
      'elearning stats multitable migration drift: column set',
    )
    await firstPool.query(
      'ALTER TABLE elearning_stats_multitable_sheets ALTER COLUMN updated_at SET DEFAULT now()',
    )
    await migrate(statsMultitableUp)
    await migrate(statsMultitableDown)
    await migrate(statsMultitableDown)
    expect(await firstPool.query(
      `SELECT to_regclass('elearning_stats_multitable_sheets') AS table_name`,
    ).then((result) => result.rows)).toEqual([{ table_name: null }])
    await migrate(statsMultitableUp)
  })

  it('enqueues the previous UTC day once for active departments across two connections', async () => {
    if (!firstPool || !secondPool) throw new Error('database unavailable')
    const activeOrg = `org-stats-producer-${randomUUID()}`
    const active = await seedDepartment(firstPool, { memberCount: 0, orgId: activeOrg })
    const inactiveOrg = `org-stats-inactive-${randomUUID()}`
    const inactive = await seedDepartment(firstPool, { memberCount: 0, orgId: inactiveOrg })
    await firstPool.query(
      'UPDATE directory_departments SET is_active = false WHERE id = $1',
      [inactive.departmentId],
    )
    const pausedOrg = `org-stats-paused-${randomUUID()}`
    const paused = await seedDepartment(firstPool, { memberCount: 0, orgId: pausedOrg })
    await firstPool.query(
      "UPDATE directory_integrations SET status = 'disabled' WHERE id = $1",
      [paused.integrationId],
    )

    const results = await Promise.all([
      enqueueElearningStatsDailyJobs(producerDb(firstPool), ENABLED),
      enqueueElearningStatsDailyJobs(producerDb(secondPool), ENABLED),
    ])
    expect(results[0]?.statsDate).toBe(results[1]?.statsDate)
    expect(results.reduce((sum, result) => sum + result.enqueuedCount, 0)).toBe(1)
    const expectedDate = await firstPool.query(
      "SELECT to_char(((clock_timestamp() AT TIME ZONE 'UTC')::date - 1), 'YYYY-MM-DD') AS value",
    ).then((result) => result.rows[0]?.value)
    expect(results[0]?.statsDate).toBe(expectedDate)

    expect(await firstPool.query(
      `SELECT org_id, kind, occurrence_key, ref, payload,
              status, attempts, last_error
         FROM elearning_jobs
        WHERE kind = 'stats_daily_project'
        ORDER BY org_id, occurrence_key`,
    ).then((result) => result.rows)).toEqual([{
      attempts: 0,
      kind: 'stats_daily_project',
      last_error: null,
      occurrence_key: `department:${active.departmentId}:date:${expectedDate}`,
      org_id: activeOrg,
      payload: { statsDate: expectedDate },
      ref: active.departmentId,
      status: 'pending',
    }])

    await expect(
      enqueueElearningStatsDailyJobs(producerDb(firstPool), ENABLED),
    ).resolves.toEqual({ statsDate: expectedDate, enqueuedCount: 0 })
  })

  it('applies, replays, rejects semantic drift, rolls down and reapplies', async () => {
    if (!firstPool || !database) throw new Error('database unavailable')
    await migrate(statsDailyUp)
    await assertElearningStatsDailySchema(database)

    expect(await firstPool.query(
      `SELECT format_type(atttypid, atttypmod) AS type
         FROM pg_attribute
        WHERE attrelid = 'elearning_stats_daily'::regclass
          AND attname = 'credit_average'`,
    ).then((result) => result.rows)).toEqual([{ type: 'numeric(30,9)' }])

    await mutateConstraint(
      firstPool,
      'elearning_stats_daily_threshold_chk',
      'CHECK (min_group_size >= 4)',
    )
    await expect(migrate(statsDailyUp)).rejects.toThrow(
      'elearning stats daily migration drift: check constraint set',
    )
    await mutateConstraint(
      firstPool,
      'elearning_stats_daily_threshold_chk',
      'CHECK (min_group_size >= 5)',
    )
    await migrate(statsDailyUp)

    await firstPool.query(
      'ALTER TABLE elearning_stats_daily ALTER COLUMN suppressed DROP NOT NULL',
    )
    await expect(migrate(statsDailyUp)).rejects.toThrow(
      'elearning stats daily migration drift: column set',
    )
    await firstPool.query(
      'ALTER TABLE elearning_stats_daily ALTER COLUMN suppressed SET NOT NULL',
    )
    await migrate(statsDailyUp)

    await migrate(statsDailyDown)
    await migrate(statsDailyDown)
    expect(await firstPool.query(
      `SELECT to_regclass('elearning_stats_daily') AS table_name`,
    ).then((result) => result.rows)).toEqual([{ table_name: null }])
    await migrate(statsDailyUp)
  })

  it('serializes two connections and advances only when materialized content changes', async () => {
    if (!firstPool || !secondPool) throw new Error('database unavailable')
    const orgId = `org-stats-visible-${randomUUID()}`
    const seeded = await seedDepartment(firstPool, { memberCount: 5, orgId })
    const input = {
      departmentId: seeded.departmentId,
      orgId,
      statsDate: '2026-08-30',
    }
    const upsertBarrier = twoPartyTimedBarrier('elearning-stats-daily:upsert')
    const results = await Promise.all([
      projectElearningDepartmentStatsDaily(
        projectorDb(firstPool, upsertBarrier),
        input,
        ENABLED,
      ),
      projectElearningDepartmentStatsDaily(
        projectorDb(secondPool, upsertBarrier),
        input,
        ENABLED,
      ),
    ])
    expect(results.map((result) => result.outcome).sort()).toEqual(['noop', 'projected'])
    expect(results.every((result) => result.projectedVersion === 1)).toBe(true)

    const initial = await firstPool.query(
      `SELECT suppressed, projected_version::text, source_version,
              assigned_count::text, credit_total::text, member_count::text
         FROM elearning_stats_daily
        WHERE org_id = $1 AND department_id = $2`,
      [orgId, seeded.departmentId],
    )
    expect(initial.rows).toEqual([{
      assigned_count: '0',
      credit_total: '0',
      member_count: '5',
      projected_version: '1',
      source_version: expect.any(String),
      suppressed: false,
    }])

    await firstPool.query(
      `INSERT INTO elearning_credit_decisions (
         org_id, user_id, awarded_points, occurred_at
       ) VALUES ($1, $2, 7, '2026-08-30T12:00:00.000Z')`,
      [orgId, seeded.userIds[0]],
    )
    await expect(
      projectElearningDepartmentStatsDaily(projectorDb(firstPool), input, ENABLED),
    ).resolves.toEqual({
      outcome: 'projected',
      projectedVersion: 2,
      suppressed: false,
    })
    expect(await firstPool.query(
      `SELECT projected_version::text, credit_total::text
         FROM elearning_stats_daily
        WHERE org_id = $1 AND department_id = $2`,
      [orgId, seeded.departmentId],
    ).then((result) => result.rows)).toEqual([{
      credit_total: '7',
      projected_version: '2',
    }])
  })

  it('stores no numeric payload below five and database checks reject leakage', async () => {
    if (!firstPool) throw new Error('database unavailable')
    const orgId = `org-stats-suppressed-${randomUUID()}`
    const seeded = await seedDepartment(firstPool, { memberCount: 4, orgId })
    await projectElearningDepartmentStatsDaily(projectorDb(firstPool), {
      departmentId: seeded.departmentId,
      orgId,
      statsDate: '2026-08-30',
    }, ENABLED)
    const row = await firstPool.query(
      `SELECT suppressed, assigned_count, completed_count, completion_rate,
              credit_average, credit_total, exam_participant_count, learner_count,
              learning_seconds, member_count, overdue_count
         FROM elearning_stats_daily
        WHERE org_id = $1 AND department_id = $2`,
      [orgId, seeded.departmentId],
    )
    expect(row.rows).toEqual([{
      assigned_count: null,
      completed_count: null,
      completion_rate: null,
      credit_average: null,
      credit_total: null,
      exam_participant_count: null,
      learner_count: null,
      learning_seconds: null,
      member_count: null,
      overdue_count: null,
      suppressed: true,
    }])
    await expect(firstPool.query(
      `UPDATE elearning_stats_daily SET member_count = 4
        WHERE org_id = $1 AND department_id = $2`,
      [orgId, seeded.departmentId],
    )).rejects.toMatchObject({ code: '23514' })
  })

  it('projects visible aggregates, omits suppressed metrics and reconciles only missing or stale rows', async () => {
    if (!firstPool) throw new Error('database unavailable')
    const visibleOrg = `org-stats-multitable-visible-${randomUUID()}`
    const visible = await seedDepartment(firstPool, { memberCount: 5, orgId: visibleOrg })
    const visibleInput = {
      departmentId: visible.departmentId,
      orgId: visibleOrg,
      statsDate: '2026-08-30',
    }
    await projectElearningDepartmentStatsDaily(projectorDb(firstPool), visibleInput, ENABLED)
    const visibleProjection = await projectElearningStatsToMultitable(
      multitableProjectorDb(firstPool),
      visibleInput,
      ENABLED,
    )
    expect(visibleProjection).toEqual({
      baseId: deriveElearningProjectionBaseId(visibleOrg),
      outcome: 'projected',
      recordId: deriveElearningProjectionRecordId(
        visibleOrg,
        visible.departmentId,
        '2026-08-30',
      ),
      sheetId: deriveElearningProjectionSheetId(visibleOrg),
      suppressed: false,
    })
    const visibleRow = await firstPool.query(
      'SELECT data, version FROM meta_records WHERE id = $1',
      [visibleProjection.recordId],
    )
    expect(visibleRow.rows[0]?.data).toMatchObject({
      [deriveElearningProjectionFieldId(visibleOrg, 'memberCount')]: 5,
      [deriveElearningProjectionFieldId(visibleOrg, 'suppressed')]: false,
    })
    expect(visibleRow.rows[0]?.version).toBe(1)
    await expect(projectElearningStatsToMultitable(
      multitableProjectorDb(firstPool),
      visibleInput,
      ENABLED,
    )).resolves.toMatchObject({ outcome: 'noop' })
    expect(await firstPool.query(
      'SELECT version FROM meta_records WHERE id = $1',
      [visibleProjection.recordId],
    ).then((result) => result.rows)).toEqual([{ version: 1 }])

    const suppressedOrg = `org-stats-multitable-suppressed-${randomUUID()}`
    const suppressed = await seedDepartment(firstPool, { memberCount: 4, orgId: suppressedOrg })
    const suppressedInput = {
      departmentId: suppressed.departmentId,
      orgId: suppressedOrg,
      statsDate: '2026-08-30',
    }
    await projectElearningDepartmentStatsDaily(projectorDb(firstPool), suppressedInput, ENABLED)
    // First creation must also succeed while the archive and writer-fence flags are both on.
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
    const suppressedProjection = await projectElearningStatsToMultitable(
      multitableProjectorDb(firstPool),
      suppressedInput,
      ENABLED,
    ).finally(() => vi.unstubAllEnvs())
    const suppressedData = await firstPool.query(
      'SELECT data FROM meta_records WHERE id = $1',
      [suppressedProjection.recordId],
    ).then((result) => result.rows[0]?.data as Record<string, unknown>)
    expect(suppressedData[deriveElearningProjectionFieldId(suppressedOrg, 'suppressed')]).toBe(true)
    for (const field of ELEARNING_STATS_MULTITABLE_METRIC_FIELDS) {
      expect(suppressedData).not.toHaveProperty(
        deriveElearningProjectionFieldId(suppressedOrg, field.key),
      )
    }

    // Projection-time privacy must not trust a drifted SoR suppression bit.
    await firstPool.query(
      `UPDATE elearning_stats_daily
          SET suppressed = false,
              assigned_count = 4,
              completed_count = 0,
              completion_rate = 0,
              credit_average = 0,
              credit_total = 0,
              exam_participant_count = 0,
              learner_count = 4,
              learning_seconds = 0,
              member_count = 4,
              overdue_count = 0
        WHERE org_id = $1 AND department_id = $2`,
      [suppressedOrg, suppressed.departmentId],
    )
    await projectElearningStatsToMultitable(
      multitableProjectorDb(firstPool),
      suppressedInput,
      ENABLED,
    )
    const failClosedSuppressedData = await firstPool.query(
      'SELECT data FROM meta_records WHERE id = $1',
      [suppressedProjection.recordId],
    ).then((result) => result.rows[0]?.data as Record<string, unknown>)
    expect(failClosedSuppressedData[
      deriveElearningProjectionFieldId(suppressedOrg, 'suppressed')
    ]).toBe(true)
    for (const field of ELEARNING_STATS_MULTITABLE_METRIC_FIELDS) {
      expect(failClosedSuppressedData).not.toHaveProperty(
        deriveElearningProjectionFieldId(suppressedOrg, field.key),
      )
    }

    await firstPool.query('DELETE FROM meta_records WHERE id = $1', [visibleProjection.recordId])
    const repaired = await reconcileElearningStatsMultitable(
      multitableProjectorDb(firstPool),
      200,
      ENABLED,
    )
    expect(repaired.failed).toBe(0)
    expect(repaired.projected).toBeGreaterThanOrEqual(1)
    expect(await firstPool.query(
      'SELECT count(*)::int AS count FROM meta_records WHERE id = $1',
      [visibleProjection.recordId],
    ).then((result) => result.rows)).toEqual([{ count: 1 }])
    await expect(reconcileElearningStatsMultitable(
      multitableProjectorDb(firstPool),
      200,
      ENABLED,
    )).resolves.toEqual({ failed: 0, projected: 0, scanned: 0 })

    await firstPool.query(
      `INSERT INTO elearning_credit_decisions (
         org_id, user_id, awarded_points, occurred_at
       ) VALUES ($1, $2, 3, '2026-08-30T13:00:00.000Z')`,
      [visibleOrg, visible.userIds[0]],
    )
    await projectElearningDepartmentStatsDaily(projectorDb(firstPool), visibleInput, ENABLED)
    await expect(reconcileElearningStatsMultitable(
      multitableProjectorDb(firstPool),
      200,
      ENABLED,
    )).resolves.toEqual({ failed: 0, projected: 1, scanned: 1 })
    expect(await firstPool.query(
      'SELECT data, version FROM meta_records WHERE id = $1',
      [visibleProjection.recordId],
    ).then((result) => result.rows)).toEqual([{
      data: expect.objectContaining({
        [deriveElearningProjectionFieldId(visibleOrg, 'creditTotal')]: 3,
        [deriveElearningProjectionFieldId(visibleOrg, 'projectedVersion')]: 2,
      }),
      version: 2,
    }])
  })

  it('rotates a failed projection behind older unprocessed rows instead of blocking the queue', async () => {
    if (!firstPool) throw new Error('database unavailable')
    const blockedOrg = `org-stats-blocked-${randomUUID()}`
    const healthyOrg = `org-stats-healthy-${randomUUID()}`
    const blocked = await seedDepartment(firstPool, { memberCount: 5, orgId: blockedOrg })
    const healthy = await seedDepartment(firstPool, { memberCount: 5, orgId: healthyOrg })
    const blockedInput = {
      departmentId: blocked.departmentId,
      orgId: blockedOrg,
      statsDate: '2026-08-30',
    }
    const healthyInput = {
      departmentId: healthy.departmentId,
      orgId: healthyOrg,
      statsDate: '2026-08-30',
    }
    await projectElearningDepartmentStatsDaily(projectorDb(firstPool), blockedInput, ENABLED)
    await projectElearningDepartmentStatsDaily(projectorDb(firstPool), healthyInput, ENABLED)
    await firstPool.query(
      `UPDATE elearning_stats_daily
          SET updated_at = CASE org_id
            WHEN $1 THEN '2026-08-01T00:00:00.000Z'::timestamptz
            ELSE '2026-08-02T00:00:00.000Z'::timestamptz
          END
        WHERE org_id = ANY($2::text[])`,
      [blockedOrg, [blockedOrg, healthyOrg]],
    )

    // Simulate a pre-hardening/manual collision. Runtime creation routes now
    // reserve this namespace, but reconciliation must still make progress if
    // historical drift already exists.
    await firstPool.query(
      `INSERT INTO meta_bases (id, name, owner_id)
       VALUES ($1, 'Poisoned projection identity', 'unexpected-owner')`,
      [deriveElearningProjectionBaseId(blockedOrg)],
    )

    await expect(reconcileElearningStatsMultitable(
      multitableProjectorDb(firstPool),
      1,
      ENABLED,
    )).resolves.toEqual({ failed: 1, projected: 0, scanned: 1 })
    await expect(reconcileElearningStatsMultitable(
      multitableProjectorDb(firstPool),
      1,
      ENABLED,
    )).resolves.toEqual({ failed: 0, projected: 1, scanned: 1 })
    expect(await firstPool.query(
      'SELECT count(*)::int AS count FROM meta_records WHERE id = $1',
      [deriveElearningProjectionRecordId(
        healthyOrg,
        healthy.departmentId,
        healthyInput.statsDate,
      )],
    ).then((result) => result.rows)).toEqual([{ count: 1 }])
  })

  it('enforces same-org directory identity and one row per daily dataset key', async () => {
    if (!firstPool) throw new Error('database unavailable')
    const firstOrg = `org-stats-first-${randomUUID()}`
    const secondOrg = `org-stats-second-${randomUUID()}`
    const first = await seedDepartment(firstPool, { memberCount: 0, orgId: firstOrg })
    const second = await seedDepartment(firstPool, { memberCount: 0, orgId: secondOrg })
    const params = [
      firstOrg,
      second.integrationId,
      second.departmentId,
      '0'.repeat(64),
    ]
    await expect(firstPool.query(
      `INSERT INTO elearning_stats_daily (
         org_id, directory_integration_id, directory_provider, department_id,
         dataset, stats_date, period_start, period_end, source_version,
         payload_digest, suppressed, min_group_size
       ) VALUES (
         $1, $2, 'dingtalk', $3, 'department_overview', '2026-08-30',
         '2026-08-30T00:00:00.000Z', '2026-08-31T00:00:00.000Z',
         'source-cross-org', $4, true, 5
       )`,
      params,
    )).rejects.toMatchObject({ code: '23503' })

    await projectElearningDepartmentStatsDaily(projectorDb(firstPool), {
      departmentId: first.departmentId,
      orgId: firstOrg,
      statsDate: '2026-08-30',
    }, ENABLED)
    await expect(firstPool.query(
      `INSERT INTO elearning_stats_daily (
         org_id, directory_integration_id, directory_provider, department_id,
         dataset, stats_date, period_start, period_end, source_version,
         payload_digest, suppressed, min_group_size
       ) SELECT org_id, directory_integration_id, directory_provider, department_id,
                dataset, stats_date, period_start, period_end, source_version,
                payload_digest, suppressed, min_group_size
           FROM elearning_stats_daily
          WHERE org_id = $1 AND department_id = $2`,
      [firstOrg, first.departmentId],
    )).rejects.toMatchObject({ code: '23505' })
  })

  it('syncs one suppressed day idempotently, rejecting other orgs and revoked memberships', async () => {
    if (!firstPool) throw new Error('database unavailable')
    const orgId = 'org-stats-http-' + randomUUID()
    const { departmentId, userIds } = await seedDepartment(firstPool, { memberCount: 4, orgId })
    const other = await seedDepartment(firstPool, { memberCount: 1, orgId: 'other-' + orgId })
    const statsDate = '2026-08-30'
    const db = projectorDb(firstPool)
    for (const day of [statsDate, '2026-08-29']) {
      await projectElearningDepartmentStatsDaily(db, { departmentId, orgId, statsDate: day }, ENABLED)
    }
    const sync = (actorId: string, organization = orgId, isGlobalAdmin = true) => syncElearningDailyReport(db, {
      orgId: organization, actorId, isGlobalAdmin, departmentId, statsDate,
    }, ENABLED)
    const sheetId = deriveElearningProjectionSheetId(orgId)
    await expect(sync(userIds[0]!, orgId, false)).rejects.toMatchObject({ code: 'forbidden' })
    for (const outcome of ['projected', 'noop']) {
      await expect(sync(userIds[0]!)).resolves.toEqual({
        outcome, suppressed: true, sheetId, baseId: deriveElearningProjectionBaseId(orgId),
      })
    }
    await firstPool.query('UPDATE users SET deleted_at = now() WHERE id = $1', [userIds[0]])
    await expect(sync(userIds[0]!)).rejects.toMatchObject({ code: 'forbidden' })
    await firstPool.query("UPDATE users SET activation_status = 'pending' WHERE id = $1", [userIds[1]])
    await expect(sync(userIds[1]!)).rejects.toMatchObject({ code: 'forbidden' })
    await firstPool.query('UPDATE user_orgs SET is_active = FALSE WHERE user_id = $1', [userIds[2]])
    await expect(sync(userIds[2]!)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(sync(other.userIds[0]!, 'other-' + orgId)).rejects.toMatchObject({ code: 'not_found' })
    const { rows } = await firstPool.query('SELECT id, data, version FROM meta_records WHERE sheet_id = $1', [sheetId])
    expect(rows).toHaveLength(1)
    expect(rows[0].id).toBe(deriveElearningProjectionRecordId(orgId, departmentId, statsDate))
    expect(rows[0].version).toBe(1)
    for (const field of ELEARNING_STATS_MULTITABLE_METRIC_FIELDS) {
      expect(rows[0].data).not.toHaveProperty(deriveElearningProjectionFieldId(orgId, field.key))
    }
  })
})
