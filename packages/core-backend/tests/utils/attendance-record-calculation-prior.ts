import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  computeAttendanceProvenanceFingerprintV1,
  computeAttendanceSemanticInputFingerprintV1,
} from '../../src/attendance/w4c0-fingerprints'
import { computeAttendanceSourceDefinitionFingerprintV1 } from '../../src/attendance/w4c1-fingerprints'
import { ATTENDANCE_W4_SEGMENT_ENGINE_VERSION_V1 } from '../../src/attendance/w4c1-segment-calculator'

export async function seedAuthoritativePrior(
  pool: Pool,
  orgId: string,
  userId: string,
  recordId: string,
  workDate: string,
  mode: 'shadow' | 'authoritative' = 'authoritative',
  version = 1,
  transactionClient?: PoolClient,
) {
  const calculationId = randomUUID()
  const operationId = randomUUID()
  const shiftId = randomUUID()
  const attribution = {
    posture: 'resolved_v2',
    value: {
      schemaVersion: 2,
      resolverVersion: 'w2-resolver@3',
      orgId,
      userId,
      workDate,
      shiftId,
      reasonCode: 'assignment_match',
      resolvedAt: `${workDate}T00:05:00.000Z`,
      absoluteWindow: { startAt: `${workDate}T00:00:00.000Z`, endAt: `${workDate}T23:59:59.000Z` },
      attributionWindow: { startAt: `${workDate}T00:00:00.000Z`, endAt: `${workDate}T23:59:59.000Z` },
      attributionTailMinutes: 0,
      extendedByApprovedOvertime: false,
      windowEvidenceFingerprint: 'a'.repeat(64),
      source: 'live_resolution',
    },
  }
  const segments = [{
    index: 0,
    startTime: '01:00',
    endTime: '10:00',
    startDayOffset: 0,
    endDayOffset: 0,
    lateGraceMinutes: 0,
    earlyLeaveGraceMinutes: 0,
  }]
  const context = {
    schemaVersion: 1,
    selector: 'legacy',
    orgId,
    userId,
    workDate,
    timezone: 'UTC',
    shiftId,
    isWorkday: true,
    holidayKind: null,
    calculationGroupId: null,
    roundingMinutes: 5,
    severeLateThresholdMinutes: 30,
    absenceLateThresholdMinutes: 60,
    segments,
  }
  const evidence = [
    { kind: 'punch', ref: 'ev-in-0', direction: 'check_in', occurredAt: `${workDate}T01:10:00.000Z`, source: 'attendance_event' },
    { kind: 'punch', ref: 'ev-out-0', direction: 'check_out', occurredAt: `${workDate}T10:00:00.000Z`, source: 'attendance_event' },
  ]
  const provenance = {
    transport: 'live_event',
    sourceRef: `route-prior:${calculationId}`,
    artifactSha256: null,
    normalizedCsvSha256: null,
    convertedSheetName: null,
  }
  const semanticFingerprint = computeAttendanceSemanticInputFingerprintV1({
    attribution,
    context,
    evidence,
    approvedFacts: [],
    manualOverride: null,
    mergePolicy: 'append',
    calculationTier: 'segment_authoritative',
    engineVersion: ATTENDANCE_W4_SEGMENT_ENGINE_VERSION_V1,
    snapshotSchemaVersion: 1,
  })
  const provenanceFingerprint = computeAttendanceProvenanceFingerprintV1(provenance)
  const sourceDefinitionFingerprint = computeAttendanceSourceDefinitionFingerprintV1({ attribution, context })
  if (!sourceDefinitionFingerprint) throw new Error('W4C3C_ROUTE_TEST_SOURCE_DEFINITION_MISSING')

  const client = transactionClient ?? await pool.connect()
  try {
    if (!transactionClient) await client.query('BEGIN')
    await client.query(
      `INSERT INTO attendance_record_calculations (
          id, org_id, attendance_record_id, version, calculation_kind, mode, entrypoint,
          engine_version, snapshot_schema_version, operation_id,
          semantic_input_fingerprint, provenance_fingerprint, source_definition_fingerprint,
          attribution_snapshot, context_snapshot, segment_snapshot, evidence_snapshot,
          approved_facts_snapshot, input_provenance, merge_policy, calculation_tier,
          outcome, outcome_reason_code, projection_effect, expected_segment_count,
          projected_status, projected_first_in_at, projected_last_out_at,
          projected_work_minutes, projected_late_minutes, projected_early_leave_minutes,
          projected_daily_fingerprint, actor_id, correlation_id
        ) VALUES (
          $1::uuid, $2, $3::uuid, $22, 'calculation', $19, 'live',
          $4, 1, $5::uuid, $6, $7, $8, $9::jsonb, $10::jsonb, $11::jsonb, $12::jsonb,
          '[]'::jsonb, $13::jsonb, 'append', $20,
          'completed', 'calculated', $21, 1,
          'late', $14::timestamptz, $15::timestamptz, 400, 15, 0,
          $16, $17, $18
        )`,
      [
        calculationId,
        orgId,
        recordId,
        ATTENDANCE_W4_SEGMENT_ENGINE_VERSION_V1,
        operationId,
        semanticFingerprint,
        provenanceFingerprint,
        sourceDefinitionFingerprint,
        JSON.stringify(attribution),
        JSON.stringify(context),
        JSON.stringify(segments),
        JSON.stringify(evidence),
        JSON.stringify(provenance),
        `${workDate}T01:10:00.000Z`,
        `${workDate}T10:00:00.000Z`,
        'e'.repeat(64),
        userId,
        `route-prior:${calculationId}`,
        mode,
        mode === 'authoritative' ? 'segment_authoritative' : 'legacy_shadow',
        mode === 'authoritative' ? 'set_active' : 'none',
        version,
      ],
    )
    await client.query(
      `INSERT INTO attendance_record_segments (
          org_id, record_id, calculation_id, segment_index,
          expected_start_at, expected_end_at, actual_in_at, actual_out_at,
          work_minutes, late_minutes, early_leave_minutes, status,
          status_reasons, matched_evidence_refs, unmatched_evidence_refs
        ) VALUES (
          $1, $2::uuid, $3::uuid, 0,
          $4::timestamptz, $5::timestamptz, $4::timestamptz, $5::timestamptz,
          400, 15, 0, 'late', '["late_check_in"]'::jsonb, '[]'::jsonb, '[]'::jsonb
        )`,
      [orgId, recordId, calculationId, `${workDate}T01:10:00.000Z`, `${workDate}T10:00:00.000Z`],
    )
    if (mode === 'authoritative') {
      await client.query(
        `UPDATE attendance_records
            SET current_calculation_id = $1::uuid,
                projection_owner = 'w4',
                visibility_state = 'active',
                visibility_reason = 'active'
          WHERE id = $2::uuid AND org_id = $3`,
        [calculationId, recordId, orgId],
      )
    }
    if (!transactionClient) await client.query('COMMIT')
    return { calculationId, calculationVersion: version }
  } catch (error) {
    if (!transactionClient) await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    if (!transactionClient) client.release()
  }
}
