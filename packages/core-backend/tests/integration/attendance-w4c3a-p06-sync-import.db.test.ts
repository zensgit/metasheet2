import { up as timezonePolicyUp } from '../../src/db/migrations/zzzz20261012100000_create_attendance_timezone_policy'
import { registerAttendanceRequestTimezoneSourceGuardV1 } from '../../src/attendance/attendance-business-trip-locks'
/**
 * Fresh-PostgreSQL integration lane for W4C-3a P06 modern synchronous import.
 */
import crypto from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Kysely, PostgresDialect } from 'kysely'
import { Pool } from 'pg'

import { up as w4c0Up } from '../../src/db/migrations/zzzz20260725120000_w4c0_attendance_segment_calculation_durable_storage'
import { up as w4c3aUp } from '../../src/db/migrations/zzzz20260730120000_w4c3a_durable_legacy_execution_plan'
import { up as rollbackUp } from '../../src/db/migrations/zzzz20260731120000_w4c3a_import_rollback_foundation'
import { up as timezoneCompanionsUp } from '../../src/db/migrations/zzzz20261012120000_create_attendance_timezone_context_companions'
import { createAttendanceLegacyPlanProcessorV1 } from '../../src/attendance/w4c3a-legacy-plan-processor'
import {
  buildP08FullPlanInput,
  loadP08Org,
  P08_RECORD_TIMEZONE,
  P08_WORK_DATE,
  runSerializable,
  trx as p08Trx,
} from '../utils/attendance-w4c3a-p08-fixture'
import { reserveAttendanceLegacyImportPlanJobV1 } from '../../src/attendance/w4c3a-legacy-plan-enqueue'
import { createAuthorizedAttendanceWriteContextV1 } from '../../src/attendance/w4c0-authorization'
import {
  __setW4C3aSyncImportAfterPreconditionsForTests,
  createAttendanceSyncImportHostV1,
} from '../../src/attendance/w4c3a-sync-import-host'
import { __setW4C3aImportRollbackBeforeDmlForTests } from '../../src/attendance/w4c3a-import-rollback'
import { createAttendanceImportRollbackBoundaryV1 } from '../../src/attendance/w4c3a-import-rollback-boundary'
import {
  buildAttendanceImportAttributionFreezeV1,
  buildAttendanceImportPolicySourceProofV1,
} from '../../src/attendance/w4c3a-import-proof'
import { rawImportEvidenceV1 } from '../utils/attendance-w4c3a-raw-evidence'
import type { CommitAttendanceSyncImportPlanFromHostInputV1 } from '../../src/attendance/w4c3a-sync-import-host'

const dbUrl = process.env.ATTENDANCE_TEST_DATABASE_URL || process.env.DATABASE_URL
const describeIfDatabase = dbUrl ? describe : describe.skip
const run = crypto.randomUUID().replace(/-/g, '').slice(0, 12)

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: (() => void) | undefined
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve: () => resolve?.() }
}

function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return String((error as { code: unknown }).code)
  }
  return String((error as Error).message)
}

async function createBase(pool: Pool): Promise<void> {
  await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto')
  await pool.query(`
    CREATE TABLE users (
      id text PRIMARY KEY, is_active boolean NOT NULL DEFAULT true,
      activation_status text NOT NULL DEFAULT 'activated',
      permissions jsonb NOT NULL DEFAULT '[]'::jsonb
    )`)
  await pool.query(`
    CREATE TABLE user_orgs (
      user_id text NOT NULL, org_id text NOT NULL, is_active boolean NOT NULL DEFAULT true,
      PRIMARY KEY (user_id, org_id)
    )`)
  await pool.query(`
    CREATE TABLE user_permissions (
      user_id text NOT NULL, permission_code text NOT NULL,
      PRIMARY KEY (user_id, permission_code)
    )`)
  await pool.query(`
    CREATE TABLE user_roles (
      user_id text NOT NULL, role_id text NOT NULL, PRIMARY KEY (user_id, role_id)
    )`)
  await pool.query(`
    CREATE TABLE role_permissions (
      role_id text NOT NULL, permission_code text NOT NULL,
      PRIMARY KEY (role_id, permission_code)
    )`)
  await pool.query(`
    CREATE TABLE user_namespace_admissions (
      user_id text NOT NULL, namespace text NOT NULL, enabled boolean NOT NULL DEFAULT false,
      PRIMARY KEY (user_id, namespace)
    )`)
  await pool.query(`
    CREATE TABLE attendance_records (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id text NOT NULL, work_date date NOT NULL,
      first_in_at timestamptz, last_out_at timestamptz, work_minutes integer NOT NULL DEFAULT 0,
      late_minutes integer NOT NULL DEFAULT 0, early_leave_minutes integer NOT NULL DEFAULT 0,
      status varchar(64) NOT NULL DEFAULT 'normal', is_workday boolean,
      timezone text, meta jsonb, source_batch_id uuid, org_id text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (org_id, user_id, work_date)
    )`)
  await pool.query(`
    CREATE TABLE attendance_requests (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id text NOT NULL, work_date date NOT NULL,
      request_type varchar(30) NOT NULL, status varchar(20) NOT NULL DEFAULT 'pending', org_id text NOT NULL
    )`)
  await pool.query(`
    CREATE TABLE attendance_import_jobs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id text NOT NULL, batch_id uuid NOT NULL,
      created_by text NOT NULL, idempotency_key text, status varchar(20) NOT NULL DEFAULT 'queued',
      progress integer NOT NULL DEFAULT 0, total integer NOT NULL DEFAULT 0, error text,
      payload jsonb NOT NULL DEFAULT '{}'::jsonb, started_at timestamptz, finished_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    )`)
  await pool.query(`
    CREATE TABLE attendance_import_batches (
      id uuid PRIMARY KEY, org_id text NOT NULL, idempotency_key text, created_by text NOT NULL,
      source text, rule_set_id uuid, mapping jsonb NOT NULL, row_count integer NOT NULL,
      status text NOT NULL, meta jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`)
  await pool.query(`
    CREATE TABLE attendance_import_items (
      id uuid PRIMARY KEY, batch_id uuid NOT NULL, org_id text NOT NULL, user_id text,
      work_date date, record_id uuid, preview_snapshot jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )`)
  await pool.query(`
    CREATE TABLE attendance_groups (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id text NOT NULL, name text NOT NULL,
      code text, timezone text, rule_set_id uuid, description text,
      created_at timestamptz, updated_at timestamptz, UNIQUE (org_id, name)
    )`)
  await pool.query(`
    CREATE TABLE attendance_group_members (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id text NOT NULL, group_id uuid NOT NULL,
      user_id text NOT NULL, created_at timestamptz, updated_at timestamptz,
      UNIQUE (org_id, group_id, user_id)
    )`)
}

// A frozen day: the companion insert trigger requires the record to already
// be in the companion's zone. Companions cannot be updated or deleted.
async function insertTimezoneCompanion(
  pool: Pool,
  input: {
    recordId: string
    orgId: string
    userId: string
    workDate: string
    timezone: string
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO attendance_timezone_context_companions (
       record_id, org_id, user_id, work_date, timezone,
       absolute_start_at, absolute_end_at,
       attribution_start_at, attribution_end_at,
       context_fingerprint, original_freeze_fingerprint,
       frame_snapshot, original_freeze_snapshot
     ) VALUES (
       $1::uuid, $2, $3, $4::date, $5,
       $6::timestamptz, $7::timestamptz, $6::timestamptz, $7::timestamptz,
       $8, $9, '{}'::jsonb, '{}'::jsonb
     )`,
    [
      input.recordId,
      input.orgId,
      input.userId,
      input.workDate,
      input.timezone,
      `${input.workDate}T00:00:00.000Z`,
      `${input.workDate}T23:59:00.000Z`,
      'e'.repeat(64),
      'f'.repeat(64),
    ],
  )
}

function hostInput(input: {
  orgId: string
  actorId: string
  batchId: string
  userId: string
  workDate: string
  strategy: 'values' | 'unnest' | 'staging'
}): CommitAttendanceSyncImportPlanFromHostInputV1 {
  const targetRef = JSON.stringify([input.orgId, input.userId, input.workDate])
  const attribution = buildAttendanceImportAttributionFreezeV1({
    orgId: input.orgId,
    userId: input.userId,
    workDate: input.workDate,
    shiftId: `shift-p06-${run}`,
    reasonCode: 'SINGLE_MATCHING_CANDIDATE',
    resolvedAt: `${input.workDate}T00:00:00.000Z`,
    timezone: 'Asia/Shanghai',
    workStartTime: '09:00',
    workEndTime: '17:00',
    isOvernight: false,
    candidateAbsoluteWindow: {
      startAt: `${input.workDate}T01:00:00.000Z`,
      endAt: `${input.workDate}T09:00:00.000Z`,
    },
    candidateAttributionWindow: {
      startAt: `${input.workDate}T01:00:00.000Z`,
      endAt: `${input.workDate}T09:00:00.000Z`,
    },
    attributionTailMinutes: 0,
    approvedOvertimeWindows: [],
  })
  if (attribution.kind !== 'resolved_v2') {
    throw new Error('expected a resolved P06 attribution fixture')
  }
  const context = {
    schemaVersion: 1 as const,
    selector: 'legacy' as const,
    orgId: input.orgId,
    userId: input.userId,
    workDate: input.workDate,
    timezone: 'Asia/Shanghai',
    shiftId: `shift-p06-${run}`,
    isWorkday: true,
    holidayKind: null,
    calculationGroupId: null,
    roundingMinutes: 1,
    severeLateThresholdMinutes: 60,
    absenceLateThresholdMinutes: 240,
    segments: [{
      index: 0,
      startTime: '09:00',
      endTime: '17:00',
      startDayOffset: 0,
      endDayOffset: 0,
      lateGraceMinutes: 0,
      earlyLeaveGraceMinutes: 0,
    }],
  }
  const policyProof = buildAttendanceImportPolicySourceProofV1({
    ruleVersion: 'w4c3a-p06',
    engineVersion: null,
    rule: {
      timezone: 'Asia/Shanghai',
      workStartTime: '09:00',
      workEndTime: '17:00',
      lateGraceMinutes: 0,
      earlyGraceMinutes: 0,
      roundingMinutes: 1,
      severeLateThresholdMinutes: 60,
      absenceLateThresholdMinutes: 240,
      workingDays: [1, 2, 3, 4, 5],
    },
    policy: { appliedRules: [], userGroups: [] },
    engine: null,
  })
  return {
    orgId: input.orgId,
    actorId: input.actorId,
    actorPosture: 'platform_admin',
    tokenSubjectUserId: input.actorId,
    batchId: input.batchId,
    idempotencyKey: null,
    payload: {
      __jobType: 'commit',
      idempotencyKey: null,
      __importEngine: input.strategy === 'values' ? 'standard' : 'bulk',
      recordUpsertStrategy: input.strategy,
      itemsInsertStrategy: input.strategy,
      __w4ContractVersion: 1,
    },
    legacyRowSourceKind: 'direct_rows',
    legacySourceRowLimit: null,
    batch: {
      kind: 'normal',
      source: 'manual',
      ruleSetId: null,
      mappingSnapshot: {},
      sourceRowCount: 1,
      status: 'committed',
      idempotencyKey: null,
      visibilityRule: 'org',
      engine: input.strategy === 'values' ? 'standard' : 'bulk',
      chunkConfig: { recordsChunkSize: 100, itemsChunkSize: 100 },
      recordUpsertStrategy: input.strategy,
      itemsInsertStrategy: input.strategy,
      mappingProfileId: null,
      compatibilityMetadata: {},
      groupSync: null,
      itemReturnPolicy: { returnItems: false, itemsLimit: null },
      skippedSamplePolicy: { limit: 50 },
      resultSlots: {
        groupCreated: 'ensure_group_returned_row_count',
        groupMembersAdded: 'ensure_member_inserted_row_count',
      },
    },
    artifactCleanup: { kind: 'none' },
    items: [
      {
        kind: 'apply',
        ordinal: 0,
        semanticOrdinal: 0,
        targetRef,
        previewSnapshot: {},
        rawEvidence: rawImportEvidenceV1(0, {
          userId: input.userId,
          workDate: input.workDate,
          firstInAt: `${input.workDate}T01:00:00.000Z`,
          lastOutAt: `${input.workDate}T09:00:00.000Z`,
          status: 'normal',
          isWorkday: true,
          workMinutes: 480,
        }),
      },
    ],
    recordWrites: [
      {
        orgId: input.orgId,
        userId: input.userId,
        workDate: input.workDate,
        sourceOrdinals: [0],
        mergeMode: 'override',
        firstInAt: `${input.workDate}T01:00:00.000Z`,
        lastOutAt: `${input.workDate}T09:00:00.000Z`,
        workMinutes: 480,
        lateMinutes: 0,
        earlyLeaveMinutes: 0,
        status: 'normal',
        isWorkday: true,
        timezone: 'Asia/Shanghai',
        compatibilityMetadata: {},
        policySnapshot: {
          schemaVersion: 2,
          sources: [
            {
              sourceOrdinal: 0,
              sourceFingerprint: policyProof.sourceFingerprint,
              sourceDefinition: policyProof.sourceDefinition,
              output: {
                status: 'normal',
                workMinutes: 480,
                lateMinutes: 0,
                earlyLeaveMinutes: 0,
                leaveMinutes: 0,
                overtimeMinutes: 0,
              },
            },
          ],
        },
        profileSnapshot: {},
        multiPunchSnapshot: {},
        attributionSnapshot: {
          schemaVersion: 2,
          sources: [
            {
              sourceOrdinal: 0,
              attribution: attribution.attribution,
              context,
              importAttributionReconstruction: attribution.reconstruction,
            },
          ],
        },
        sourceBatchId: input.batchId,
        resultSlots: {},
      },
    ],
    groupEffects: [],
    itemReturnPolicy: { returnItems: true, itemsLimit: null },
    csvWarnings: [],
    groupWarnings: [],
  }
}

it('sentinel: DATABASE_URL is set (real-DB lane must not silently skip)', () => {
  expect(dbUrl).toBeTruthy()
})

describeIfDatabase('W4C-3a P06 sync import host (fresh PostgreSQL)', () => {
  const scratchName = `ms2_w4c3a_p06_${run}`
  let adminPool: Pool
  let pool: Pool
  let kyselyPool: Pool
  let db: Kysely<unknown>

  beforeAll(async () => {
    const adminUrl = new URL(dbUrl as string)
    adminUrl.pathname = '/postgres'
    adminPool = new Pool({ connectionString: adminUrl.toString() })
    await adminPool.query(`DROP DATABASE IF EXISTS ${scratchName}`)
    await adminPool.query(`CREATE DATABASE ${scratchName}`)

    const scratchUrl = new URL(dbUrl as string)
    scratchUrl.pathname = `/${scratchName}`
    pool = new Pool({ connectionString: scratchUrl.toString() })
    kyselyPool = new Pool({ connectionString: scratchUrl.toString() })
    db = new Kysely<unknown>({
      dialect: new PostgresDialect({ pool: kyselyPool }),
    })
    await createBase(pool)
    await w4c0Up(db)
    await w4c3aUp(db)
    await rollbackUp(db)
    await pool.query("CREATE TABLE attendance_rules (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), timezone text NOT NULL DEFAULT 'UTC')")
    await timezonePolicyUp(db)
    await timezoneCompanionsUp(db)
    // This fixture proves import/rollback semantics; runtime guards have their own real-server lane.
    registerAttendanceRequestTimezoneSourceGuardV1(async () => async () => {})
  }, 120000)

  afterAll(async () => {
    registerAttendanceRequestTimezoneSourceGuardV1(null)
    __setW4C3aSyncImportAfterPreconditionsForTests(null)
    __setW4C3aImportRollbackBeforeDmlForTests(null)
    for (const current of [pool, kyselyPool]) {
      try {
        await current?.end()
      } catch {
        // ignore
      }
    }
    try {
      await adminPool.query(`DROP DATABASE IF EXISTS ${scratchName}`)
    } catch (error) {
      if (errorCode(error) !== '57P01') throw error
    }
    await adminPool?.end()
  }, 120000)

  function syncHost() {
    return createAttendanceSyncImportHostV1({
      acquireConnection: async () => {
        const client = await pool.connect()
        return { client, release: () => client.release() }
      },
    })
  }

  function rollbackBoundary() {
    return createAttendanceImportRollbackBoundaryV1({
      acquireConnection: async () => {
        const client = await pool.connect()
        return { client, release: () => client.release() }
      },
    })
  }

  async function authoritativeRaceFixture(label: string) {
    const orgId = crypto.randomUUID()
    const actorId = `admin-p06-race-${label}-${run}`
    const userId = crypto.randomUUID()
    const oldBatchId = crypto.randomUUID()
    const workDate = '2026-07-30'
    process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = orgId
    await pool.query(
      `INSERT INTO users (id, is_active, activation_status, permissions)
       VALUES ($1, true, 'activated', '["attendance:admin"]'::jsonb),
              ($2, true, 'activated', '[]'::jsonb)`,
      [actorId, userId],
    )
    await pool.query(
      `INSERT INTO user_orgs (user_id, org_id, is_active)
       VALUES ($1, $3, true), ($2, $3, true)`,
      [actorId, userId, orgId],
    )
    await pool.query(
      `INSERT INTO attendance_calculation_rollout_state
         (org_id, state, engine_version, reason_code, actor_id, version, prior_state, scope)
       VALUES ($1, 'legacy', 'w4c3a-p06-race', 'TEST_FIXTURE', $2, 1, NULL,
               'synthetic_staging')`,
      [orgId, actorId],
    )
    await pool.query(
      `UPDATE attendance_calculation_rollout_state
          SET state = 'shadow', prior_state = 'legacy', version = 2
        WHERE org_id = $1`,
      [orgId],
    )
    await pool.query(
      `UPDATE attendance_calculation_rollout_state
          SET state = 'eligible', prior_state = 'shadow', version = 3
        WHERE org_id = $1`,
      [orgId],
    )
    await pool.query(
      `UPDATE attendance_calculation_rollout_state
          SET state = 'authoritative', prior_state = 'eligible', version = 4
        WHERE org_id = $1`,
      [orgId],
    )

    await syncHost().commitSyncImportPlanV1(
      hostInput({
        orgId,
        actorId,
        batchId: oldBatchId,
        userId,
        workDate,
        strategy: 'values',
      }),
    )
    const initial = await pool.query(
      `SELECT r.id::text AS record_id, r.current_calculation_id::text,
              r.projection_owner, r.visibility_state,
              c.source_batch_id::text AS calculation_source_batch_id,
              c.parent_preimage_snapshot
         FROM attendance_records r
         JOIN attendance_record_calculations c
           ON c.org_id = r.org_id AND c.id = r.current_calculation_id
        WHERE r.org_id = $1 AND r.user_id = $2 AND r.work_date = $3::date`,
      [orgId, userId, workDate],
    )
    expect(initial.rows).toHaveLength(1)
    expect(initial.rows[0]).toMatchObject({
      projection_owner: 'w4',
      visibility_state: 'active',
      calculation_source_batch_id: oldBatchId,
    })
    expect(initial.rows[0].parent_preimage_snapshot).not.toBeNull()
    return { orgId, actorId, userId, oldBatchId, workDate, recordId: initial.rows[0].record_id as string }
  }

  it('legacy_projection_only writes batch/item/record with zero job/plan/terminal DML', async () => {
    const orgId = crypto.randomUUID()
    const actorId = `admin-p06-${run}`
    const userId = crypto.randomUUID()
    const batchId = crypto.randomUUID()
    const workDate = '2026-07-31'

    await pool.query(
      `INSERT INTO users (id, is_active, activation_status, permissions)
       VALUES ($1, true, 'activated', '["attendance:admin"]'::jsonb)`,
      [actorId],
    )
    await pool.query(
      `INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`,
      [actorId, orgId],
    )
    await pool.query(
      `INSERT INTO users (id, is_active, activation_status, permissions)
       VALUES ($1, true, 'activated', '[]'::jsonb)`,
      [userId],
    )
    await pool.query(
      `INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`,
      [userId, orgId],
    )
    // Leave rollout state absent => legacy_projection_only.

    const host = createAttendanceSyncImportHostV1({
      acquireConnection: async () => {
        const client = await pool.connect()
        return { client, release: () => client.release() }
      },
    })

    const response = await host.commitSyncImportPlanV1(
      hostInput({
        orgId,
        actorId,
        batchId,
        userId,
        workDate,
        strategy: 'values',
      }),
    )

    expect(response.batchId).toBe(batchId)
    expect(response.imported).toBe(1)
    expect(response.failedRows).toBe(0)
    expect(response.meta).not.toHaveProperty('async')
    expect(response.recordUpsertStrategy).toBe('values')
    expect(response.items).toHaveLength(1)
    expect(response.items[0]).toMatchObject({
      userId,
      workDate,
    })

    const batches = await pool.query(
      `SELECT id::text AS id, status, meta FROM attendance_import_batches WHERE org_id = $1`,
      [orgId],
    )
    expect(batches.rows).toHaveLength(1)
    expect(batches.rows[0].id).toBe(batchId)
    expect(batches.rows[0].status).toBe('committed')
    expect(batches.rows[0].meta).not.toHaveProperty('async')

    const items = await pool.query(
      `SELECT id FROM attendance_import_items WHERE batch_id = $1::uuid AND org_id = $2`,
      [batchId, orgId],
    )
    expect(items.rows).toHaveLength(1)

    const records = await pool.query(
      `SELECT user_id, work_date::text AS work_date, work_minutes, status
         FROM attendance_records WHERE org_id = $1`,
      [orgId],
    )
    expect(records.rows).toHaveLength(1)
    expect(records.rows[0]).toMatchObject({
      user_id: userId,
      work_date: workDate,
      work_minutes: 480,
      status: 'normal',
    })

    const jobs = await pool.query(
      `SELECT id FROM attendance_import_jobs WHERE org_id = $1`,
      [orgId],
    )
    expect(jobs.rows).toHaveLength(0)

    const plans = await pool.query(
      `SELECT job_id FROM attendance_import_legacy_execution_plans WHERE org_id = $1`,
      [orgId],
    )
    expect(plans.rows).toHaveLength(0)

    const terminals = await pool.query(
      `SELECT job_id FROM attendance_import_legacy_terminal_responses WHERE org_id = $1`,
      [orgId],
    )
    expect(terminals.rows).toHaveLength(0)

    const ops = await pool.query(
      `SELECT operation_id FROM attendance_result_operations WHERE org_id = $1`,
      [orgId],
    )
    expect(ops.rows).toHaveLength(0)
  })

  it('keeps values, unnest, and staging business effects congruent while preserving the frozen strategy', async () => {
    const projections: Array<Record<string, unknown>> = []
    for (const strategy of ['values', 'unnest', 'staging'] as const) {
      const orgId = crypto.randomUUID()
      const actorId = `admin-p06-${strategy}-${run}`
      const userId = crypto.randomUUID()
      const batchId = crypto.randomUUID()
      const workDate = '2026-07-31'
      await pool.query(
        `INSERT INTO users (id, is_active, activation_status, permissions)
         VALUES ($1, true, 'activated', '["attendance:admin"]'::jsonb),
                ($2, true, 'activated', '[]'::jsonb)`,
        [actorId, userId],
      )
      await pool.query(
        `INSERT INTO user_orgs (user_id, org_id, is_active)
         VALUES ($1, $3, true), ($2, $3, true)`,
        [actorId, userId, orgId],
      )

      const response = await syncHost().commitSyncImportPlanV1(
        hostInput({
          orgId,
          actorId,
          batchId,
          userId,
          workDate,
          strategy,
        }),
      )
      expect(response.recordUpsertStrategy).toBe(strategy)

      const persisted = await pool.query(
        `SELECT b.status AS batch_status,
                b.row_count,
                b.meta->>'recordUpsertStrategy' AS record_strategy,
                b.meta->>'itemsInsertStrategy' AS item_strategy,
                i.work_date::text AS item_work_date,
                (i.record_id IS NOT NULL) AS item_has_record,
                r.work_date::text AS record_work_date,
                r.timezone,
                r.first_in_at,
                r.last_out_at,
                r.work_minutes,
                r.late_minutes,
                r.early_leave_minutes,
                r.status AS record_status,
                r.is_workday,
                r.meta AS record_meta,
                (r.source_batch_id = b.id) AS source_batch_matches
           FROM attendance_import_batches b
           JOIN attendance_import_items i
             ON i.org_id = b.org_id AND i.batch_id = b.id
           JOIN attendance_records r
             ON r.org_id = b.org_id
            AND r.user_id = i.user_id
            AND r.work_date = i.work_date
          WHERE b.org_id = $1 AND b.id = $2::uuid`,
        [orgId, batchId],
      )
      expect(persisted.rows).toHaveLength(1)
      expect(persisted.rows[0]).toMatchObject({
        record_strategy: strategy,
        item_strategy: strategy,
      })
      const {
        record_strategy: _recordStrategy,
        item_strategy: _itemStrategy,
        ...businessProjection
      } = persisted.rows[0] as Record<string, unknown>
      projections.push(businessProjection)
    }

    expect(projections[1]).toEqual(projections[0])
    expect(projections[2]).toEqual(projections[0])
  })

  it('rejects an inactive actor membership before sync import business DML', async () => {
    const orgId = crypto.randomUUID()
    const actorId = `inactive-admin-p06-${run}`
    const userId = crypto.randomUUID()
    const batchId = crypto.randomUUID()

    await pool.query(
      `INSERT INTO users (id, is_active, activation_status, permissions)
       VALUES ($1, true, 'activated', '["attendance:admin"]'::jsonb),
              ($2, true, 'activated', '[]'::jsonb)`,
      [actorId, userId],
    )
    await pool.query(
      `INSERT INTO user_orgs (user_id, org_id, is_active)
       VALUES ($1, $3, false), ($2, $3, true)`,
      [actorId, userId, orgId],
    )

    const host = createAttendanceSyncImportHostV1({
      acquireConnection: async () => {
        const client = await pool.connect()
        return { client, release: () => client.release() }
      },
    })

    await expect(
      host.commitSyncImportPlanV1({
        ...hostInput({
          orgId,
          actorId,
          batchId,
          userId,
          workDate: '2026-07-31',
          strategy: 'values',
        }),
        actorPosture: 'attendance_admin',
      }),
    ).rejects.toThrow('ATTENDANCE_WRITE_NOT_AUTHORIZED')

    const residue = await pool.query<{ batches: number; items: number; records: number; operations: number }>(
      `SELECT
         (SELECT count(*)::int FROM attendance_import_batches WHERE org_id = $1) AS batches,
         (SELECT count(*)::int FROM attendance_import_items WHERE org_id = $1) AS items,
         (SELECT count(*)::int FROM attendance_records WHERE org_id = $1) AS records,
         (SELECT count(*)::int FROM attendance_result_operations WHERE org_id = $1) AS operations`,
      [orgId],
    )
    expect(residue.rows[0]).toEqual({
      batches: 0,
      items: 0,
      records: 0,
      operations: 0,
    })
  })

  it('source-first serializes a later source before old-batch rollback and rejects stale reversal', async () => {
    const previousAllowlist = process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
    const fixture = await authoritativeRaceFixture('source-first')
    const newBatchId = crypto.randomUUID()
    process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = fixture.orgId
    const sourceEntered = deferred()
    const releaseSource = deferred()
    let rollbackSettled = false
    __setW4C3aSyncImportAfterPreconditionsForTests(async () => {
      sourceEntered.resolve()
      await releaseSource.promise
    })
    try {
      const sourceOutcome = syncHost()
        .commitSyncImportPlanV1(
          hostInput({
            orgId: fixture.orgId,
            actorId: fixture.actorId,
            batchId: newBatchId,
            userId: fixture.userId,
            workDate: fixture.workDate,
            strategy: 'values',
          }),
        )
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        )
      await sourceEntered.promise
      const rollbackOutcome = rollbackBoundary()
        .rollbackImportBatchV1({
          orgId: fixture.orgId,
          batchId: fixture.oldBatchId,
          actorId: fixture.actorId,
          tokenSubjectUserId: fixture.actorId,
        })
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        )
        .finally(() => { rollbackSettled = true })
      await new Promise((resolve) => setTimeout(resolve, 75))
      expect(rollbackSettled).toBe(false)
      releaseSource.resolve()

      const [source, rollback] = await Promise.all([sourceOutcome, rollbackOutcome])
      expect(source.ok).toBe(true)
      expect(rollback.ok).toBe(false)
      if (rollback.ok) throw new Error('expected stale rollback rejection')
      expect(errorCode(rollback.error)).toBe('IMPORT_ROLLBACK_SUPERSEDED')

      const state = await pool.query(
        `SELECT r.current_calculation_id::text, r.projection_owner, r.visibility_state,
                c.source_batch_id::text AS source_batch_id,
                (SELECT count(*)::int FROM attendance_import_rollback_commands
                  WHERE org_id = $1 AND source_batch_id = $2::uuid) AS rollback_commands,
                (SELECT status FROM attendance_import_batches
                  WHERE org_id = $1 AND id = $2::uuid) AS old_batch_status
           FROM attendance_records r
           JOIN attendance_record_calculations c
             ON c.org_id = r.org_id AND c.id = r.current_calculation_id
          WHERE r.org_id = $1 AND r.id = $3::uuid`,
        [fixture.orgId, fixture.oldBatchId, fixture.recordId],
      )
      expect(state.rows).toHaveLength(1)
      expect(state.rows[0]).toMatchObject({
        projection_owner: 'w4',
        visibility_state: 'active',
        source_batch_id: newBatchId,
        rollback_commands: 0,
        old_batch_status: 'committed',
      })
    } finally {
      releaseSource.resolve()
      __setW4C3aSyncImportAfterPreconditionsForTests(null)
      if (previousAllowlist === undefined) {
        delete process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
      } else {
        process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = previousAllowlist
      }
    }
  }, 30000)

  it('rollback-first commits one reversal before a later source reactivates the target', async () => {
    const previousAllowlist = process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
    const fixture = await authoritativeRaceFixture('rollback-first')
    const newBatchId = crypto.randomUUID()
    process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = fixture.orgId
    const rollbackEntered = deferred()
    const releaseRollback = deferred()
    let sourceSettled = false
    __setW4C3aImportRollbackBeforeDmlForTests(async () => {
      rollbackEntered.resolve()
      await releaseRollback.promise
    })
    try {
      const rollbackOutcome = rollbackBoundary()
        .rollbackImportBatchV1({
          orgId: fixture.orgId,
          batchId: fixture.oldBatchId,
          actorId: fixture.actorId,
          tokenSubjectUserId: fixture.actorId,
        })
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        )
      await rollbackEntered.promise
      const sourceOutcome = syncHost()
        .commitSyncImportPlanV1(
          hostInput({
            orgId: fixture.orgId,
            actorId: fixture.actorId,
            batchId: newBatchId,
            userId: fixture.userId,
            workDate: fixture.workDate,
            strategy: 'values',
          }),
        )
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        )
        .finally(() => { sourceSettled = true })
      await new Promise((resolve) => setTimeout(resolve, 75))
      expect(sourceSettled).toBe(false)
      releaseRollback.resolve()

      const [rollback, source] = await Promise.all([rollbackOutcome, sourceOutcome])
      expect(rollback.ok).toBe(true)
      if (!rollback.ok) throw rollback.error
      expect(rollback.value).toMatchObject({
        kind: 'w4',
        affected: 1,
        restored: 0,
        retired: 1,
        status: 'rolled_back',
      })
      expect(source.ok).toBe(true)
      if (!source.ok) throw source.error

      const state = await pool.query(
        `SELECT r.current_calculation_id::text, r.projection_owner, r.visibility_state,
                c.source_batch_id::text AS source_batch_id,
                c.parent_preimage_snapshot,
                (SELECT count(*)::int FROM attendance_import_rollback_commands
                  WHERE org_id = $1 AND source_batch_id = $2::uuid) AS rollback_commands,
                (SELECT count(*)::int FROM attendance_import_rollback_restore_witnesses
                  WHERE org_id = $1 AND source_batch_id = $2::uuid) AS restore_witnesses,
                (SELECT count(*)::int FROM attendance_record_calculations
                  WHERE org_id = $1 AND attendance_record_id = $3::uuid
                    AND entrypoint = 'import_rollback') AS reversal_calculations,
                (SELECT id::text FROM attendance_record_calculations
                  WHERE org_id = $1 AND attendance_record_id = $3::uuid
                    AND entrypoint = 'import_rollback') AS reversal_calculation_id,
                (SELECT status FROM attendance_import_batches
                  WHERE org_id = $1 AND id = $2::uuid) AS old_batch_status
           FROM attendance_records r
           JOIN attendance_record_calculations c
             ON c.org_id = r.org_id AND c.id = r.current_calculation_id
          WHERE r.org_id = $1 AND r.id = $3::uuid`,
        [fixture.orgId, fixture.oldBatchId, fixture.recordId],
      )
      expect(state.rows).toHaveLength(1)
      expect(state.rows[0]).toMatchObject({
        projection_owner: 'w4',
        visibility_state: 'active',
        source_batch_id: newBatchId,
        rollback_commands: 1,
        restore_witnesses: 0,
        reversal_calculations: 1,
        old_batch_status: 'rolled_back',
      })
      expect(state.rows[0].parent_preimage_snapshot).toMatchObject({
        posture: 'present',
        currentCalculationId: state.rows[0].reversal_calculation_id,
        visibilityState: 'retired',
      })
    } finally {
      releaseRollback.resolve()
      __setW4C3aImportRollbackBeforeDmlForTests(null)
      if (previousAllowlist === undefined) {
        delete process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
      } else {
        process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = previousAllowlist
      }
    }
  }, 30000)

  it('rejects authoritative 5001 before batch/item DML on a real connection', async () => {
    const orgId = crypto.randomUUID()
    const actorId = `admin-limit-${run}`
    process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = orgId
    await pool.query(
      `INSERT INTO users (id, is_active, activation_status, permissions)
       VALUES ($1, true, 'activated', '["attendance:admin"]'::jsonb)`,
      [actorId],
    )
    await pool.query(
      `INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)`,
      [actorId, orgId],
    )
    // Legal rollout path: legacy -> shadow -> eligible -> authoritative.
    await pool.query(
      `INSERT INTO attendance_calculation_rollout_state
         (org_id, state, engine_version, reason_code, actor_id, version, prior_state, scope)
       VALUES ($1, 'legacy', 'w4c3a-p06', 'TEST_FIXTURE', $2, 1, NULL, 'synthetic_staging')`,
      [orgId, actorId],
    )
    await pool.query(
      `UPDATE attendance_calculation_rollout_state
          SET state = 'shadow', prior_state = 'legacy', version = 2
        WHERE org_id = $1`,
      [orgId],
    )
    await pool.query(
      `UPDATE attendance_calculation_rollout_state
          SET state = 'eligible', prior_state = 'shadow', version = 3
        WHERE org_id = $1`,
      [orgId],
    )
    await pool.query(
      `UPDATE attendance_calculation_rollout_state
          SET state = 'authoritative', prior_state = 'eligible', version = 4
        WHERE org_id = $1`,
      [orgId],
    )

    const host = createAttendanceSyncImportHostV1({
      acquireConnection: async () => {
        const client = await pool.connect()
        return { client, release: () => client.release() }
      },
    })

    const items = Array.from({ length: 5001 }, (_, ordinal) => ({
      kind: 'apply' as const,
      ordinal,
      semanticOrdinal: ordinal,
      targetRef: JSON.stringify([orgId, `u-${ordinal}`, '2026-07-31']),
      previewSnapshot: {},
      rawEvidence: rawImportEvidenceV1(ordinal),
    }))
    const recordWrites = items.map((_item, ordinal) => ({
      ...hostInput({
        orgId,
        actorId,
        batchId: crypto.randomUUID(),
        userId: `u-${ordinal}`,
        workDate: '2026-07-31',
        strategy: 'staging',
      }).recordWrites[0],
      userId: `u-${ordinal}`,
      sourceOrdinals: [ordinal],
      sourceBatchId: crypto.randomUUID(),
    }))
    const batchId = crypto.randomUUID()

    await expect(
      host.commitSyncImportPlanV1({
        ...hostInput({
          orgId,
          actorId,
          batchId,
          userId: 'u-0',
          workDate: '2026-07-31',
          strategy: 'staging',
        }),
        items,
        recordWrites,
        batch: {
          ...hostInput({
            orgId,
            actorId,
            batchId,
            userId: 'u-0',
            workDate: '2026-07-31',
            strategy: 'staging',
          }).batch,
          sourceRowCount: 5001,
        },
      }),
    ).rejects.toThrow('ATTENDANCE_IMPORT_BATCH_LIMIT_EXCEEDED')

    const batches = await pool.query(
      `SELECT id FROM attendance_import_batches WHERE org_id = $1`,
      [orgId],
    )
    expect(batches.rows).toHaveLength(0)
    const itemsRows = await pool.query(
      `SELECT id FROM attendance_import_items WHERE org_id = $1`,
      [orgId],
    )
    expect(itemsRows.rows).toHaveLength(0)
    const jobs = await pool.query(
      `SELECT id FROM attendance_import_jobs WHERE org_id = $1`,
      [orgId],
    )
    expect(jobs.rows).toHaveLength(0)

    delete process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
  })

  async function seedFrozenDayActors(label: string) {
    const orgId = crypto.randomUUID()
    const actorId = `admin-p06-frozen-${label}-${run}`
    const userId = crypto.randomUUID()
    await pool.query(
      `INSERT INTO users (id, is_active, activation_status, permissions)
       VALUES ($1, true, 'activated', '["attendance:import","attendance:admin"]'::jsonb),
              ($2, true, 'activated', '[]'::jsonb)`,
      [actorId, userId],
    )
    await pool.query(
      `INSERT INTO user_orgs (user_id, org_id, is_active)
       VALUES ($1, $3, true), ($2, $3, true)`,
      [actorId, userId, orgId],
    )
    await pool.query(
      `INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')`,
      [actorId],
    )
    await pool.query(
      `INSERT INTO user_namespace_admissions (user_id, namespace, enabled)
       VALUES ($1, 'attendance', true)`,
      [actorId],
    )
    return { orgId, actorId, userId }
  }

  async function seedRecordInZone(input: {
    orgId: string
    userId: string
    workDate: string
    timezone: string
  }): Promise<string> {
    const recordId = crypto.randomUUID()
    await pool.query(
      `INSERT INTO attendance_records (
         id, org_id, user_id, work_date, first_in_at, last_out_at,
         work_minutes, status, is_workday, timezone
       ) VALUES (
         $1::uuid, $2, $3, $4::date, $5::timestamptz, $6::timestamptz,
         300, 'normal', true, $7
       )`,
      [
        recordId,
        input.orgId,
        input.userId,
        input.workDate,
        `${input.workDate}T02:00:00.000Z`,
        `${input.workDate}T07:00:00.000Z`,
        input.timezone,
      ],
    )
    return recordId
  }

  async function frozenDayState(orgId: string, recordId: string) {
    const state = await pool.query(
      `SELECT r.timezone AS record_timezone,
              r.work_minutes,
              c.timezone AS companion_timezone,
              (SELECT count(*)::int FROM attendance_import_batches
                WHERE org_id = $1) AS batches,
              (SELECT count(*)::int FROM attendance_import_items
                WHERE org_id = $1) AS items
         FROM attendance_records r
         LEFT JOIN attendance_timezone_context_companions c
           ON c.record_id = r.id AND c.org_id = r.org_id
        WHERE r.org_id = $1 AND r.id = $2::uuid`,
      [orgId, recordId],
    )
    expect(state.rows).toHaveLength(1)
    return state.rows[0] as Record<string, unknown>
  }

  it.each(['legacy', 'shadow', 'authoritative'] as const)(
    'refuses a sync import (%s posture) that would re-zone a day frozen after prepare',
    async (posture) => {
      const previousAllowlist =
        process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
      const { orgId, actorId, userId } = await seedFrozenDayActors(
        `sync-${posture}`,
      )
      const workDate = '2026-08-03'
      const frozenTimezone = 'UTC'
      try {
        if (posture !== 'legacy') {
          process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = orgId
          await pool.query(
            `INSERT INTO attendance_calculation_rollout_state
               (org_id, state, engine_version, reason_code, actor_id, version, prior_state, scope)
             VALUES ($1, 'legacy', 'w4c3a-p06-frozen', 'TEST_FIXTURE', $2, 1, NULL,
                     'synthetic_staging')`,
            [orgId, actorId],
          )
          // Legal rollout path: legacy -> shadow [-> eligible -> authoritative].
          const steps = [
            ['shadow', 'legacy', 2],
            ['eligible', 'shadow', 3],
            ['authoritative', 'eligible', 4],
          ] as const
          for (const [state, priorState, version] of steps.slice(
            0,
            posture === 'shadow' ? 1 : steps.length,
          )) {
            await pool.query(
              `UPDATE attendance_calculation_rollout_state
                  SET state = $2, prior_state = $3, version = $4
                WHERE org_id = $1`,
              [orgId, state, priorState, version],
            )
          }
        }
        expect((await loadP08Org(pool, orgId)).acceptedWritePosture).toBe(
          posture === 'legacy' ? 'legacy_projection_only' : posture,
        )
        const recordId = await seedRecordInZone({
          orgId,
          userId,
          workDate,
          timezone: frozenTimezone,
        })
        // Prepare output: the plan writes the rule zone, not the record zone.
        const prepared = hostInput({
          orgId,
          actorId,
          batchId: crypto.randomUUID(),
          userId,
          workDate,
          strategy: 'values',
        })
        expect(prepared.recordWrites[0].timezone).toBe('Asia/Shanghai')
        // The day is frozen in its current zone before core applies the plan.
        await insertTimezoneCompanion(pool, {
          recordId,
          orgId,
          userId,
          workDate,
          timezone: frozenTimezone,
        })

        const outcome = await syncHost()
          .commitSyncImportPlanV1(prepared)
          .then(
            () => 'committed',
            (error: unknown) =>
              `${(error as Error).name}:${errorCode(error)}`,
          )
        expect({ outcome, ...(await frozenDayState(orgId, recordId)) }).toEqual({
          outcome:
            'AttendanceSyncImportError:ATTENDANCE_IMPORT_LEGACY_PLAN_PRECONDITION_CHANGED',
          record_timezone: frozenTimezone,
          work_minutes: 300,
          companion_timezone: frozenTimezone,
          batches: 0,
          items: 0,
        })
      } finally {
        if (previousAllowlist === undefined) {
          delete process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
        } else {
          process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED =
            previousAllowlist
        }
      }
    },
    30000,
  )

  it('fails a queued import closed when its day is frozen after reservation', async () => {
    const { orgId, actorId, userId } = await seedFrozenDayActors('async')
    const frozenTimezone = 'UTC'
    const recordId = await seedRecordInZone({
      orgId,
      userId,
      workDate: P08_WORK_DATE,
      timezone: frozenTimezone,
    })
    const ids = {
      orgId,
      orgBId: crypto.randomUUID(),
      adminId: actorId,
      targetUserId: userId,
      sourceRef: `w4c3a-p06-frozen-async-${run}`,
      batchId: crypto.randomUUID(),
    }
    const org = await loadP08Org(pool, orgId)
    expect(org.acceptedWritePosture).toBe('legacy_projection_only')
    const auth = createAuthorizedAttendanceWriteContextV1({
      actorId,
      actorPosture: 'platform_admin',
      tokenSubjectUserId: actorId,
      orgId,
      subjectScope: { kind: 'self', userId: actorId },
      capability: 'import',
      sourceRef: ids.sourceRef,
    })
    // Prepare output: one existing-record write in the rule zone, no group effects.
    const input = { ...buildP08FullPlanInput(org, ids), groupEffects: [] }
    expect(input.recordWrites[0].timezone).toBe(P08_RECORD_TIMEZONE)
    expect(P08_RECORD_TIMEZONE).not.toBe(frozenTimezone)
    const reserved = await runSerializable(pool, (client) =>
      reserveAttendanceLegacyImportPlanJobV1(p08Trx(client), auth, input),
    )
    if (reserved.kind !== 'created') {
      throw new Error(`expected a created reservation: ${reserved.kind}`)
    }
    // Frozen after reservation, while the job is still queued.
    await insertTimezoneCompanion(pool, {
      recordId,
      orgId,
      userId,
      workDate: P08_WORK_DATE,
      timezone: frozenTimezone,
    })

    const processor = createAttendanceLegacyPlanProcessorV1({
      acquireConnection: async () => {
        const client = await pool.connect()
        return { client, release: () => client.release() }
      },
    })
    const result = await processor.processLegacyImportPlanV1(reserved.jobId)
    const job = await pool.query(
      `SELECT status, w4_execution_reason_code, error
         FROM attendance_import_jobs
        WHERE id = $1::uuid AND org_id = $2`,
      [reserved.jobId, orgId],
    )
    expect({
      result: result.kind === 'failed' ? `failed:${result.reason}` : result.kind,
      job: job.rows[0],
      ...(await frozenDayState(orgId, recordId)),
    }).toEqual({
      result: 'failed:ATTENDANCE_IMPORT_LEGACY_PLAN_PRECONDITION_CHANGED',
      job: {
        status: 'failed',
        w4_execution_reason_code:
          'ATTENDANCE_IMPORT_LEGACY_PLAN_PRECONDITION_CHANGED',
        error: null,
      },
      record_timezone: frozenTimezone,
      work_minutes: 300,
      companion_timezone: frozenTimezone,
      batches: 0,
      items: 0,
    })
  }, 30000)
})
