import { afterAll, describe, expect, it } from 'vitest'
import crypto from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import {
  AttendanceRequestSnapshotError,
  appendAttendanceApprovedRevisionSnapshotV1,
  appendAttendanceRequestCreateSnapshotV1,
  appendAttendanceRequestEditSnapshotV1,
  bindAttendanceRequestTerminalSnapshotV1,
  lockAttendanceRequestSnapshotBeforeTerminalDecisionV1,
  normalizeAttendanceContextSnapshotV1,
  type W4c3bRequestSnapshotQueryClient,
} from '../../src/attendance/w4c3b-request-snapshots'

const dbUrl = process.env.ATTENDANCE_TEST_DATABASE_URL || process.env.DATABASE_URL
const describeIfDatabase = dbUrl ? describe : describe.skip

function uuid(): string {
  return crypto.randomUUID()
}

function unsupported() {
  return {
    posture: 'unsupported' as const,
    sourceSchemaVersion: null,
    reason: 'unresolved' as const,
    sourceFingerprint: null,
  }
}

function payload(workDate: string, reason: string | null) {
  return {
    schemaVersion: 1 as const,
    workDate,
    requestedInAt: null,
    requestedOutAt: null,
    reason,
    minutes: null,
    leaveTypeCode: null,
    outdoorPunch: null,
  }
}

async function inRollbackTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    return await fn(client)
  } finally {
    await client.query('ROLLBACK')
    client.release()
  }
}

describe('W4C-3b P12 request snapshot guards', () => {
  it('takes the shared rollout lock before resolving even a legacy no-op', async () => {
    const sql: string[] = []
    const client: W4c3bRequestSnapshotQueryClient = {
      query: async (text) => {
        sql.push(text)
        return { rows: [] }
      },
    }
    const before = process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
    delete process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
    try {
      const result = await appendAttendanceRequestCreateSnapshotV1({
        client,
        orgId: 'default',
        requestId: uuid(),
        requestType: 'leave',
        subjectUserId: 'subject',
        actorUserId: 'actor',
        resolveSnapshots: async () => {
          throw new Error('legacy resolver must not run')
        },
      })
      expect(result).toEqual({ kind: 'legacy_skipped', writePosture: 'legacy_projection_only' })
      expect(sql.some((text) => text.includes('pg_advisory_xact_lock_shared'))).toBe(true)
    } finally {
      if (before === undefined) delete process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
      else process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = before
    }
  })

  it('preserves a legacy edit without requiring OCC tokens or resolving snapshots', async () => {
    const sql: string[] = []
    const client: W4c3bRequestSnapshotQueryClient = {
      query: async (text) => {
        sql.push(text)
        return { rows: [] }
      },
    }
    const before = process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
    delete process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
    try {
      const result = await appendAttendanceRequestEditSnapshotV1({
        client,
        orgId: 'default',
        requestId: uuid(),
        requestType: 'leave',
        subjectUserId: 'subject',
        actorUserId: 'actor',
        resolveSnapshots: async () => {
          throw new Error('legacy resolver must not run')
        },
      })
      expect(result).toEqual({ kind: 'legacy_skipped', writePosture: 'legacy_projection_only' })
      expect(sql.some((text) => text.includes('pg_advisory_xact_lock_shared'))).toBe(true)
      expect(sql.some((text) => text.includes('attendance_request_calculation_snapshots'))).toBe(false)
      expect(sql.some((text) => text.includes('attendance_requests'))).toBe(false)
    } finally {
      if (before === undefined) delete process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
      else process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = before
    }
  })

  it('performs no approved-revision writes or business reads in the legacy posture', async () => {
    const sql: string[] = []
    const client = { query: async (text: string) => { sql.push(text); return [] } }
    const result = await appendAttendanceApprovedRevisionSnapshotV1({
      client, orgId: 'legacy-non-rollout-org', requestId: uuid(), revisionId: uuid(), actorUserId: 'actor', subjectUserId: 'owner',
    })
    expect(result).toEqual({ kind: 'legacy_skipped', writePosture: 'legacy_projection_only' })
    expect(sql).toEqual([])
  })

  it('rejects unknown keys, accessors, and invalid nested segments in frozen context', () => {
    const context = {
      schemaVersion: 1,
      selector: 'legacy',
      orgId: uuid(),
      userId: 'subject',
      workDate: '2026-08-01',
      timezone: 'Asia/Taipei',
      shiftId: uuid(),
      isWorkday: true,
      holidayKind: null,
      calculationGroupId: null,
      roundingMinutes: 5,
      severeLateThresholdMinutes: 30,
      absenceLateThresholdMinutes: 60,
      segments: [{
        index: 0,
        startTime: '09:00',
        endTime: '18:00',
        startDayOffset: 0,
        endDayOffset: 0,
        lateGraceMinutes: 5,
        earlyLeaveGraceMinutes: 5,
      }],
    }
    expect(normalizeAttendanceContextSnapshotV1(context)).toEqual(context)
    expect(() => normalizeAttendanceContextSnapshotV1({ ...context, extra: true })).toThrow(
      AttendanceRequestSnapshotError,
    )
    const accessor = { ...context }
    Object.defineProperty(accessor, 'timezone', { enumerable: true, get: () => 'Asia/Taipei' })
    expect(() => normalizeAttendanceContextSnapshotV1(accessor)).toThrow(
      AttendanceRequestSnapshotError,
    )
    const segmentAccessor = { ...context, segments: [...context.segments] }
    Object.defineProperty(segmentAccessor.segments, '0', {
      enumerable: true,
      get: () => context.segments[0],
    })
    expect(() => normalizeAttendanceContextSnapshotV1(segmentAccessor)).toThrow(
      AttendanceRequestSnapshotError,
    )
    expect(() => normalizeAttendanceContextSnapshotV1({
      ...context,
      segments: [{ ...context.segments[0], index: 1 }],
    })).toThrow(AttendanceRequestSnapshotError)
  })
})

describeIfDatabase('W4C-3b P12 request snapshots (real PostgreSQL)', () => {
  const pool = new Pool({ connectionString: dbUrl })

  afterAll(async () => {
    await pool.end()
  })

  it('appends only the effective approved shortening, preserves its frozen material and fences old tokens', async () => {
    await inRollbackTransaction(pool, async client => {
      const orgId = uuid(), requestId = uuid(), subjectUserId = uuid(), actorUserId = uuid()
      const sourceId = uuid(), revisionId = uuid(), originalApproval = uuid(), engine = uuid(), round = uuid()
      const key = { client, orgId, requestId, subjectUserId, actorUserId }
      const input = { ...key, revisionId }
      const previousAllowlist = process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
      process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = orgId
      const day = '2026-12-08'
      const date = (hour: number) => day + 'T' + String(hour).padStart(2, '0') + ':00:00.000Z'
      const source = { workDate: day, requestedInAt: date(9), requestedOutAt: date(11), minutes: 120,
        metadata: { minutes: 120, leaveType: { code: 'comp_time' } } }
      const next = { ...source, requestedOutAt: date(10), minutes: 60, metadata: { ...source.metadata, minutes: 60 } }
      try {
        await client.query(`INSERT INTO attendance_calculation_rollout_state
          (org_id,state,engine_version,reason_code,actor_id,version,prior_state)
          VALUES ($1,'shadow','synthetic','TEST_FIXTURE','synthetic',1,NULL)`, [orgId])
        await client.query(`INSERT INTO approval_instances (id,status,workflow_key,business_key,org_id,title)
          VALUES ($1,'approved','attendance.request',$3,$4,'Synthetic'),
                 ($2,'pending','attendance.comp-time-shortening',$3,$4,'Synthetic')`, [originalApproval,engine,requestId,orgId])
        await client.query(`INSERT INTO attendance_requests(id,user_id,org_id,work_date,requested_in_at,requested_out_at,
          request_type,status,approval_instance_id,approval_workflow_key,metadata) VALUES ($1,$2,$3,$4,$5,$6,'leave','pending',$7,'attendance.request',$8::jsonb)`,
          [requestId,subjectUserId,orgId,day,source.requestedInAt,source.requestedOutAt,originalApproval,JSON.stringify(source.metadata)])
        const created = await appendAttendanceRequestCreateSnapshotV1({ ...key, requestType: 'leave', actorUserId: subjectUserId,
          payloadFields: { minutes: 120, leaveTypeCode: 'comp_time' }, attributionSnapshot: unsupported(), contextSnapshot: null })
        if (created.kind !== 'appended') throw new Error('Expected W4 request snapshot')
        const invalid = { code: 'W4C3B_REQUEST_SNAPSHOT_BINDING_INVALID' }
        await expect(appendAttendanceApprovedRevisionSnapshotV1(input)).rejects.toMatchObject(invalid)
        await client.query("UPDATE attendance_requests SET status='approved' WHERE id=$1", [requestId])
        await expect(appendAttendanceRequestEditSnapshotV1({ ...key, requestType: 'leave',
          expectedSnapshotVersion: 1, expectedSnapshotFingerprint: created.snapshot.payloadFingerprint,
        })).rejects.toMatchObject({ code: 'W4C3B_REQUEST_SNAPSHOT_REQUEST_NOT_PENDING' })
        await expect(appendAttendanceApprovedRevisionSnapshotV1(input)).rejects.toMatchObject(invalid)
        await client.query(`INSERT INTO approval_rounds (id,document_id,kind,engine_instance_id,requested_by,outcome,policy_snapshot_at_create)
          VALUES ($1,$2,'comp_time_shorten',$3,$4,'pending','{}'::jsonb)`, [round,originalApproval,engine,subjectUserId])
        await client.query(`INSERT INTO attendance_document_revisions
          (id,org_id,document_id,revision_id,operation_id,status,fingerprint,revision_kind,request_id,content_snapshot,
           source_fingerprint,is_effective,source_revision_id,round_id)
          VALUES ($1::uuid,$2,$3::text,'baseline',$1::text,'applied',$4,'baseline',$3::uuid,$5::jsonb,$4,false,NULL,NULL),
                 ($6::uuid,$2,$3::text,$6::text,$6::text,'applied',$4,'comp_time_shortening',$3::uuid,$7::jsonb,$4,true,$1::uuid,$8)`,
          [sourceId,orgId,requestId,'a'.repeat(64),JSON.stringify(source),revisionId,JSON.stringify(next),round])
        const metadata = { ...next.metadata, compTimeShorteningEffectiveRevisionId: revisionId }
        await client.query('UPDATE attendance_requests SET metadata=$2::jsonb WHERE id=$1', [requestId,JSON.stringify(metadata)])
        // The immutable candidate ends at 10. A partially updated request still ends at 11.
        await expect(appendAttendanceApprovedRevisionSnapshotV1(input)).rejects.toMatchObject(invalid)
        await client.query('UPDATE attendance_requests SET requested_out_at=$2 WHERE id=$1', [requestId,next.requestedOutAt])
        await expect(appendAttendanceApprovedRevisionSnapshotV1({ ...input, subjectUserId: uuid() })).rejects
          .toMatchObject({ code: 'W4C3B_REQUEST_SNAPSHOT_REQUEST_SUBJECT_MISMATCH' })
        const effective = await appendAttendanceApprovedRevisionSnapshotV1(input)
        if (effective.kind !== 'appended') throw new Error('Expected effective revision snapshot')
        expect(effective.snapshot).toEqual({ ...created.snapshot, version: 2, createdBy: actorUserId,
          payloadFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
          payload: { ...created.snapshot.payload, minutes: 60, requestedOutAt: date(10) } })
        expect(effective.snapshot.payloadFingerprint).not.toBe(created.snapshot.payloadFingerprint)
        await expect(appendAttendanceApprovedRevisionSnapshotV1(input)).rejects.toMatchObject(invalid)
        const versions = await client.query('SELECT version FROM attendance_request_calculation_snapshots WHERE request_id=$1 ORDER BY version', [requestId])
        expect(versions.rows).toEqual([{ version: 1 }, { version: 2 }])
      } finally {
        if (previousAllowlist === undefined) delete process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
        else process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = previousAllowlist
      }
    })
  })

  it('requires exact OCC tokens and appends A -> B -> A as versions 1..3', async () => {
    await inRollbackTransaction(pool, async (client) => {
      const orgId = uuid()
      const requestId = uuid()
      const subjectUserId = `w4c3b-p12-${uuid()}`
      const previousAllowlist = process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
      process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = orgId
      try {
        await client.query(
          `INSERT INTO attendance_calculation_rollout_state
             (org_id, state, engine_version, reason_code, actor_id, version, prior_state)
           VALUES ($1, 'shadow', 'w4c3b-p12-test', 'TEST_FIXTURE', 'w4c3b-p12-test', 1, NULL)`,
          [orgId],
        )
        await client.query(
          `INSERT INTO attendance_requests
             (id, user_id, org_id, work_date, request_type, reason, status)
           VALUES ($1::uuid, $2, $3, '2026-08-01', 'leave', 'A', 'pending')`,
          [requestId, subjectUserId, orgId],
        )

        const created = await appendAttendanceRequestCreateSnapshotV1({
          client,
          orgId,
          requestId,
          requestType: 'leave',
          subjectUserId,
          actorUserId: subjectUserId,
          payload: payload('2026-08-01', 'A'),
          attributionSnapshot: unsupported(),
          contextSnapshot: null,
        })
        expect(created.kind).toBe('appended')
        if (created.kind !== 'appended') throw new Error('expected appended create')

        await expect(appendAttendanceRequestEditSnapshotV1({
          client,
          orgId,
          requestId,
          requestType: 'leave',
          subjectUserId,
          actorUserId: subjectUserId,
          payload: payload('2026-08-01', 'B'),
        })).rejects.toMatchObject({ code: 'W4C3B_REQUEST_SNAPSHOT_EXPECTED_VERSION_CONFLICT' })

        await expect(appendAttendanceRequestEditSnapshotV1({
          client,
          orgId,
          requestId,
          requestType: 'leave',
          subjectUserId,
          actorUserId: subjectUserId,
          expectedSnapshotVersion: 1,
          expectedSnapshotFingerprint: 'f'.repeat(64),
          payload: payload('2026-08-01', 'B'),
        })).rejects.toMatchObject({ code: 'W4C3B_REQUEST_SNAPSHOT_EXPECTED_FINGERPRINT_CONFLICT' })

        const afterConflicts = await client.query(
          `SELECT count(*)::int AS n
             FROM attendance_request_calculation_snapshots
            WHERE org_id = $1 AND request_id = $2::uuid`,
          [orgId, requestId],
        )
        expect(afterConflicts.rows[0].n).toBe(1)

        const editedB = await appendAttendanceRequestEditSnapshotV1({
          client,
          orgId,
          requestId,
          requestType: 'leave',
          subjectUserId,
          actorUserId: subjectUserId,
          expectedSnapshotVersion: created.snapshot.version,
          expectedSnapshotFingerprint: created.snapshot.payloadFingerprint,
          payload: payload('2026-08-01', 'B'),
        })
        expect(editedB.kind).toBe('appended')
        if (editedB.kind !== 'appended') throw new Error('expected appended edit B')

        const editedA = await appendAttendanceRequestEditSnapshotV1({
          client,
          orgId,
          requestId,
          requestType: 'leave',
          subjectUserId,
          actorUserId: subjectUserId,
          expectedSnapshotVersion: editedB.snapshot.version,
          expectedSnapshotFingerprint: editedB.snapshot.payloadFingerprint,
          payload: payload('2026-08-01', 'A'),
        })
        expect(editedA.kind).toBe('appended')

        const rows = await client.query(
          `SELECT version, payload_fingerprint
             FROM attendance_request_calculation_snapshots
            WHERE org_id = $1 AND request_id = $2::uuid
            ORDER BY version`,
          [orgId, requestId],
        )
        expect(rows.rows.map((row) => row.version)).toEqual([1, 2, 3])
        expect(rows.rows[0].payload_fingerprint).toBe(rows.rows[2].payload_fingerprint)
        expect(rows.rows[1].payload_fingerprint).not.toBe(rows.rows[0].payload_fingerprint)
      } finally {
        if (previousAllowlist === undefined) delete process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
        else process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = previousAllowlist
      }
    })
  })

  it('binds a real RETURNING approval record to the exact locked request snapshot', async () => {
    await inRollbackTransaction(pool, async (client) => {
      const orgId = uuid()
      const requestId = uuid()
      const approvalId = uuid()
      const unrelatedApprovalId = uuid()
      const subjectUserId = `w4c3b-p12-terminal-${uuid()}`
      const previousAllowlist = process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
      process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = orgId
      try {
        await client.query(
          `INSERT INTO attendance_calculation_rollout_state
             (org_id, state, engine_version, reason_code, actor_id, version, prior_state)
           VALUES ($1, 'shadow', 'w4c3b-p12-test', 'TEST_FIXTURE', 'w4c3b-p12-test', 1, NULL)`,
          [orgId],
        )
        await client.query(
          `INSERT INTO approval_instances (id, status, version, workflow_key)
           VALUES ($1, 'pending', 0, 'attendance.request'), ($2, 'pending', 0, 'attendance.request')`,
          [approvalId, unrelatedApprovalId],
        )
        await client.query(
          `INSERT INTO attendance_requests
             (id, user_id, org_id, work_date, request_type, reason, status, approval_instance_id,
              approval_workflow_key)
           VALUES ($1::uuid, $2, $3, '2026-08-01', 'leave', 'terminal', 'pending', $4, 'attendance.request')`,
          [requestId, subjectUserId, orgId, approvalId],
        )

        const created = await appendAttendanceRequestCreateSnapshotV1({
          client,
          orgId,
          requestId,
          requestType: 'leave',
          subjectUserId,
          actorUserId: subjectUserId,
          payload: payload('2026-08-01', 'terminal'),
          attributionSnapshot: unsupported(),
          contextSnapshot: null,
        })
        expect(created.kind).toBe('appended')
        if (created.kind !== 'appended') throw new Error('expected appended create')

        const locked = await lockAttendanceRequestSnapshotBeforeTerminalDecisionV1({
          client,
          orgId,
          requestId,
          requestType: 'leave',
          subjectUserId,
          expectedSnapshotVersion: created.snapshot.version,
          expectedSnapshotFingerprint: created.snapshot.payloadFingerprint,
        })
        expect(locked.kind).toBe('locked')

        const unrelatedRecord = await client.query(
          `INSERT INTO approval_records
             (instance_id, action, actor_id, to_status, to_version)
           VALUES ($1, 'approve', $2, 'approved', 1)
           RETURNING id::text AS id`,
          [unrelatedApprovalId, subjectUserId],
        )
        await expect(bindAttendanceRequestTerminalSnapshotV1({
          client,
          orgId,
          requestId,
          requestType: 'leave',
          subjectUserId,
          action: 'approve',
          approvalVersion: 1,
          approvalRecordId: String(unrelatedRecord.rows[0].id),
          expectedSnapshotVersion: created.snapshot.version,
          expectedSnapshotFingerprint: created.snapshot.payloadFingerprint,
        })).rejects.toMatchObject({ code: 'W4C3B_REQUEST_SNAPSHOT_BINDING_INVALID' })

        const approvalRecord = await client.query(
          `INSERT INTO approval_records
             (instance_id, action, actor_id, to_status, to_version)
           VALUES ($1, 'approve', $2, 'approved', 1)
           RETURNING id::text AS id`,
          [approvalId, subjectUserId],
        )
        const approvalRecordId = String(approvalRecord.rows[0].id)
        const bound = await bindAttendanceRequestTerminalSnapshotV1({
          client,
          orgId,
          requestId,
          requestType: 'leave',
          subjectUserId,
          action: 'approve',
          approvalVersion: 1,
          approvalRecordId,
          expectedSnapshotVersion: created.snapshot.version,
          expectedSnapshotFingerprint: created.snapshot.payloadFingerprint,
        })
        expect(bound).toMatchObject({
          kind: 'bound',
          binding: {
            requestSnapshotVersion: created.snapshot.version,
            requestSnapshotFingerprint: created.snapshot.payloadFingerprint,
            approvalVersion: 1,
            approvalRecordId,
            action: 'approve',
          },
        })
      } finally {
        if (previousAllowlist === undefined) delete process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
        else process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = previousAllowlist
      }
    })
  })

  it('binds a shadow pre-W4 terminal action to the fixed unsupported review shape', async () => {
    await inRollbackTransaction(pool, async (client) => {
      const orgId = uuid()
      const requestId = uuid()
      const approvalId = uuid()
      const subjectUserId = `w4c3b-p12-shadow-pre-w4-${uuid()}`
      const previousAllowlist = process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
      process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = orgId
      try {
        await client.query(
          `INSERT INTO attendance_calculation_rollout_state
             (org_id, state, engine_version, reason_code, actor_id, version, prior_state)
           VALUES ($1, 'shadow', 'w4c3b-p12-test', 'TEST_FIXTURE', 'w4c3b-p12-test', 1, NULL)`,
          [orgId],
        )
        await client.query(
          `INSERT INTO approval_instances (id, status, version, workflow_key)
           VALUES ($1, 'pending', 0, 'attendance.request')`,
          [approvalId],
        )
        await client.query(
          `INSERT INTO attendance_requests
             (id, user_id, org_id, work_date, request_type, reason, status, approval_instance_id,
              approval_workflow_key)
           VALUES ($1::uuid, $2, $3, '2026-08-01', 'leave', 'pre-w4', 'pending', $4, 'attendance.request')`,
          [requestId, subjectUserId, orgId, approvalId],
        )

        const locked = await lockAttendanceRequestSnapshotBeforeTerminalDecisionV1({
          client,
          orgId,
          requestId,
          requestType: 'leave',
          subjectUserId,
        })
        expect(locked).toEqual({ kind: 'missing_shadow_allowed', writePosture: 'shadow' })

        const approvalRecord = await client.query(
          `INSERT INTO approval_records
             (instance_id, action, actor_id, to_status, to_version)
           VALUES ($1, 'reject', $2, 'rejected', 1)
           RETURNING id::text AS id`,
          [approvalId, subjectUserId],
        )
        const approvalRecordId = String(approvalRecord.rows[0].id)
        const bound = await bindAttendanceRequestTerminalSnapshotV1({
          client,
          orgId,
          requestId,
          requestType: 'leave',
          subjectUserId,
          action: 'reject',
          approvalVersion: 1,
          approvalRecordId,
        })
        expect(bound).toEqual({
          kind: 'unsupported_pre_w4_shadow',
          writePosture: 'shadow',
          binding: {
            schemaVersion: 1,
            kind: 'w4c3b_request_snapshot_terminal_binding',
            bindingPosture: 'unsupported_pre_w4_shadow',
            orgId,
            requestId,
            requestType: 'leave',
            subjectUserId,
            requestSnapshotVersion: 0,
            requestSnapshotFingerprint: '0'.repeat(64),
            approvalVersion: 1,
            approvalRecordId,
            action: 'reject',
          },
        })
      } finally {
        if (previousAllowlist === undefined) delete process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
        else process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = previousAllowlist
      }
    })
  })

  it('blocks authoritative pre-W4 terminalization before terminal DML', async () => {
    await inRollbackTransaction(pool, async (client) => {
      const orgId = uuid()
      const requestId = uuid()
      const subjectUserId = `w4c3b-p12-pre-w4-${uuid()}`
      const previousAllowlist = process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
      process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = orgId
      try {
        await client.query(
          `INSERT INTO attendance_calculation_rollout_state
             (org_id, state, engine_version, reason_code, actor_id, version, prior_state)
           VALUES ($1, 'shadow', 'w4c3b-p12-test', 'TEST_FIXTURE', 'w4c3b-p12-test', 1, NULL)`,
          [orgId],
        )
        await client.query(
          `UPDATE attendance_calculation_rollout_state
              SET state = 'eligible', prior_state = 'shadow', version = 2
            WHERE org_id = $1`,
          [orgId],
        )
        await client.query(
          `UPDATE attendance_calculation_rollout_state
              SET state = 'authoritative', prior_state = 'eligible', version = 3
            WHERE org_id = $1`,
          [orgId],
        )
        await client.query(
          `INSERT INTO attendance_requests
             (id, user_id, org_id, work_date, request_type, reason, status)
           VALUES ($1::uuid, $2, $3, '2026-08-01', 'leave', 'pre-w4', 'pending')`,
          [requestId, subjectUserId, orgId],
        )

        let terminalDmlReached = false
        await expect((async () => {
          await lockAttendanceRequestSnapshotBeforeTerminalDecisionV1({
            client,
            orgId,
            requestId,
            requestType: 'leave',
            subjectUserId,
          })
          terminalDmlReached = true
          await client.query(
            `UPDATE attendance_requests SET status = 'approved' WHERE id = $1::uuid`,
            [requestId],
          )
        })()).rejects.toMatchObject({
          code: 'W4C3B_REQUEST_SNAPSHOT_MISSING_AUTHORITATIVE',
        })
        expect(terminalDmlReached).toBe(false)
        const request = await client.query(
          `SELECT status FROM attendance_requests WHERE id = $1::uuid`,
          [requestId],
        )
        expect(request.rows[0].status).toBe('pending')
      } finally {
        if (previousAllowlist === undefined) delete process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
        else process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = previousAllowlist
      }
    })
  })
})
