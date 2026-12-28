/**
 * W4C-2 Gate D1 (#4556 / #4844) — real-Postgres proof of the INERT authoritative-mode result-write
 * CORE (`src/attendance/w4c2-authoritative-calculation-core.ts`).
 *
 * Every §7.3 authoritative-mode invariant gets: a POSITIVE leg (the correct write happens and passes
 * every DB constraint INCLUDING the deferred commit-time triggers — each leg COMMITs), a NEGATIVE leg
 * (the forbidden write is refused with a PRODUCT CODE, never a raw SQLSTATE), and — for the DB-only
 * invariants (version-uniqueness index, lineage trigger, append-only trigger, deferred count trigger)
 * — a BACKSTOP leg that bypasses the core's product-code validation with a raw INSERT and proves the
 * database itself refuses. Load-bearingness of each product-code guard is verified out-of-band by the
 * gate (neuter the core check → the negative leg reddens because it now sees the DB SQLSTATE, not the
 * product code); the guards are written as discrete functions precisely so that mutation is possible.
 *
 * INERT: this suite is the ONLY caller of the core. The live/scheduled boundary still fails closed
 * (`W4C2_AUTHORITATIVE_MODE_NOT_DELIVERED`, unchanged). Two-point wired (vitest.config exclude +
 * plugin-tests.yml attendance real-DB run-list) so the no-DB job cannot skip-green it.
 *
 * Shared-DB discipline: every fixture identity is namespaced per run; append-only rows are left behind.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import crypto from 'node:crypto'
import { Kysely, PostgresDialect } from 'kysely'
import { Pool, type PoolClient } from 'pg'
import { up } from '../../src/db/migrations/zzzz20260725120000_w4c0_attendance_segment_calculation_durable_storage'
import { up as fixCheckFunctionPaths } from '../../src/db/migrations/zzzz20261225140000_check_functions_fix_search_path'
import type { AttendanceW4TransactionClientV1 } from '../../src/attendance/w4c0-identity'
import type { AttendanceSegmentCalculationResultV1 } from '../../src/attendance/w4c1-segment-calculator'
import type { AttendanceInputProvenanceRefV1 } from '../../src/attendance/w4c0-fingerprints'
import {
  appendAuthoritativeLegacyBaselineV1,
  writeAuthoritativeSegmentCalculationV1,
  writeAuthoritativeReversalV1,
  projectedDailyFingerprintV1,
  AttendanceW4AuthoritativeCalculationError,
  ATTENDANCE_W4_AUTHORITATIVE_CALCULATION_ERROR_CODES_V1 as CODES,
  type AttendanceAuthoritativeParentPreimageV1,
  type AttendanceAuthoritativePreimageProjectionV1,
} from '../../src/attendance/w4c2-authoritative-calculation-core'

const dbUrl = process.env.ATTENDANCE_TEST_DATABASE_URL || process.env.DATABASE_URL
const describeIfDatabase = dbUrl ? describe : describe.skip

const RUN = crypto.randomUUID().slice(0, 8)
const WORK_DATE = '2026-03-02'
const HEX_A = 'a'.repeat(64)
const HEX_B = 'b'.repeat(64)
const TZ = 'Asia/Shanghai'

function uuid(): string {
  return crypto.randomUUID()
}

const asTrx = (client: PoolClient): AttendanceW4TransactionClientV1 =>
  client as unknown as AttendanceW4TransactionClientV1

function provenanceRef(): AttendanceInputProvenanceRefV1 {
  return {
    transport: 'live_event',
    sourceRef: `live:${RUN}`,
    artifactSha256: null,
    normalizedCsvSha256: null,
    convertedSheetName: null,
  }
}

function resolvedAttribution(): unknown {
  return {
    posture: 'resolved_v2',
    value: { workDate: WORK_DATE, shiftId: `shift-${RUN}`, resolvedAt: '2026-03-02T00:00:00.000Z', reasonCode: 'DIRECT' },
  }
}

function frozenContext(): unknown {
  return { timezone: TZ, workDate: WORK_DATE, segments: [] }
}

function completedCalculation(segmentCount: 1 | 2 | 3, workedMinutes = 480): AttendanceSegmentCalculationResultV1 {
  const segments = Array.from({ length: segmentCount }, (_unused, index) => ({
    segmentIndex: index as 0 | 1 | 2,
    expectedStartAt: '2026-03-02T01:00:00.000Z',
    expectedEndAt: '2026-03-02T09:00:00.000Z',
    expectedStartOffsetMinutes: 480,
    expectedEndOffsetMinutes: 1080,
    expectedStartFold: 'unique' as const,
    expectedEndFold: 'unique' as const,
    actualInAt: '2026-03-02T01:00:00.000Z',
    actualOutAt: '2026-03-02T09:00:00.000Z',
    workedMinutes,
    lateMinutes: 0,
    earlyLeaveMinutes: 0,
    overtimeExtensionMinutes: 0,
    excusedByLeave: false,
    status: 'normal' as const,
    reasons: ['within_window' as const],
    matchedEvidenceRefs: [],
    unmatchedEvidenceRefs: [],
  }))
  return {
    outcome: 'completed',
    outcomeReasonCode: 'calculated',
    segments,
    dailyProjection: {
      firstInAt: '2026-03-02T01:00:00.000Z',
      lastOutAt: '2026-03-02T09:00:00.000Z',
      workedMinutes,
      lateMinutes: 0,
      earlyLeaveMinutes: 0,
      status: 'normal',
      timezone: TZ,
      workDate: WORK_DATE,
      meta: null,
    },
  }
}

function reviewCalculation(): AttendanceSegmentCalculationResultV1 {
  return { outcome: 'review_required', outcomeReasonCode: 'ambiguous_segment_match', segments: [], dailyProjection: null }
}

const LEGACY_PROJECTION: AttendanceAuthoritativePreimageProjectionV1 = Object.freeze({
  status: 'normal',
  firstInAt: '2026-03-02T01:30:00.000Z',
  lastOutAt: '2026-03-02T08:30:00.000Z',
  workMinutes: 420,
  lateMinutes: 0,
  earlyLeaveMinutes: 0,
})

function presentLegacyPreimage(): AttendanceAuthoritativeParentPreimageV1 {
  return {
    posture: 'present',
    projectionOwner: 'legacy_untracked',
    currentCalculationId: null,
    visibilityState: 'active',
    visibilityReason: 'active',
    projection: LEGACY_PROJECTION,
    compatibilityFingerprint: HEX_A,
  }
}

function segmentInput(overrides: Partial<Parameters<typeof writeAuthoritativeSegmentCalculationV1>[1]> = {}) {
  const operationId = uuid()
  const payloadFingerprint = HEX_B
  return {
    orgId: `org-${RUN}`,
    recordId: '00000000-0000-0000-0000-000000000000',
    entrypoint: 'live',
    operationId,
    calculation: completedCalculation(1),
    attribution: resolvedAttribution() as never,
    context: frozenContext() as never,
    evidence: [],
    approvedFacts: [],
    provenanceRef: provenanceRef(),
    inputProvenance: { schemaVersion: 1, payloadFingerprint },
    payloadFingerprint,
    preimage: presentLegacyPreimage(),
    expectedCurrentCalculationId: null,
    actorId: `actor-${RUN}`,
    correlationId: `corr-${RUN}`,
    ...overrides,
  }
}

describeIfDatabase('W4C-2 Gate D1 — authoritative-mode result-write CORE (real DB)', () => {
  const pool = new Pool({ connectionString: dbUrl })
  let migrationDb: Kysely<unknown> | undefined

  beforeAll(async () => {
    migrationDb = new Kysely<unknown>({
      dialect: new PostgresDialect({ pool: new Pool({ connectionString: dbUrl }) }),
    })
    await up(migrationDb)
    // up() replaces functions without their fixed search_path; later tests share this database.
    await fixCheckFunctionPaths(migrationDb)
  }, 60000)

  afterAll(async () => {
    await migrationDb?.destroy()
    await pool.end()
  })

  // ---- fixtures ----------------------------------------------------------

  async function insertLegacyActiveParent(org: string): Promise<string> {
    const { rows } = await pool.query(
      `INSERT INTO attendance_records
         (user_id, work_date, org_id, timezone, status, first_in_at, last_out_at,
          work_minutes, late_minutes, early_leave_minutes)
       VALUES ($1, $2::date, $3, $4, 'normal', $5, $6, 420, 0, 0)
       RETURNING id::text AS id`,
      [`u-${uuid()}`, WORK_DATE, org, TZ, LEGACY_PROJECTION.firstInAt, LEGACY_PROJECTION.lastOutAt],
    )
    return String(rows[0].id)
  }

  async function withTxn<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      let result: T
      try {
        result = await fn(client)
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined)
        throw error
      }
      await client.query('COMMIT')
      return result
    } finally {
      client.release()
    }
  }

  async function expectProductCode(promise: Promise<unknown>, code: string): Promise<void> {
    let caught: unknown
    try {
      await promise
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AttendanceW4AuthoritativeCalculationError)
    expect((caught as AttendanceW4AuthoritativeCalculationError).code).toBe(code)
  }

  // F4: a DB-backstop leg must pin WHICH constraint/trigger refused, not merely that SOME error was
  // thrown (feedback_not_this_error_is_not_an_outcome_assertion). Postgres sets `.constraint` for
  // unique/check violations and puts the trigger's RAISE text in `.message`.
  function dbErrorInfo(caught: unknown): { code: string | null; constraint: string | null; message: string } {
    const e = caught as { code?: unknown; constraint?: unknown; message?: unknown }
    return {
      code: typeof e?.code === 'string' ? e.code : null,
      constraint: typeof e?.constraint === 'string' ? e.constraint : null,
      message: typeof e?.message === 'string' ? e.message : String(caught),
    }
  }

  async function calcRow(id: string): Promise<Record<string, unknown> | undefined> {
    const { rows } = await pool.query(
      `SELECT * FROM attendance_record_calculations WHERE id = $1::uuid`,
      [id],
    )
    return rows[0]
  }

  async function recordRow(id: string): Promise<Record<string, unknown>> {
    const { rows } = await pool.query(`SELECT * FROM attendance_records WHERE id = $1::uuid`, [id])
    return rows[0]
  }

  async function countCalcs(recordId: string): Promise<number> {
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM attendance_record_calculations WHERE attendance_record_id = $1::uuid`,
      [recordId],
    )
    return rows[0].n as number
  }

  // First authoritative completed write on a fresh active legacy parent → returns {recordId, calcId}.
  async function seedFirstCompleted(org: string): Promise<{ recordId: string; calcId: string; baselineId: string }> {
    const recordId = await insertLegacyActiveParent(org)
    const result = await withTxn((client) =>
      writeAuthoritativeSegmentCalculationV1(asTrx(client), segmentInput({ orgId: org, recordId })),
    )
    if (result.kind !== 'completed') throw new Error('seed expected completed')
    return { recordId, calcId: result.calculationId, baselineId: result.baselineCalculationId as string }
  }

  // =========================================================================
  // Invariant 3 — legacy_baseline (built/tested first per build order).
  // =========================================================================
  describe('§7.3 invariant 3 — legacy_baseline', () => {
    it('POSITIVE: append snapshots the legacy projection with effect=none, 0 children, op_id NULL, fp=compat', async () => {
      const org = `org-b-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      const result = await withTxn((client) =>
        appendAuthoritativeLegacyBaselineV1(asTrx(client), {
          orgId: org,
          recordId,
          entrypoint: 'live',
          projection: LEGACY_PROJECTION,
          compatibilityFingerprint: HEX_A,
          parentPreimageSnapshot: presentLegacyPreimage(),
          actorId: `actor-${RUN}`,
          correlationId: `corr-${RUN}`,
        }),
      )
      expect(result.kind).toBe('appended')
      const row = await calcRow(result.kind === 'appended' ? result.baselineCalculationId : '')
      expect(row?.calculation_kind).toBe('legacy_baseline')
      expect(row?.mode).toBe('authoritative')
      expect(row?.outcome).toBe('baseline')
      expect(row?.outcome_reason_code).toBe('legacy_projection_baseline')
      expect(row?.projection_effect).toBe('none')
      expect(row?.expected_segment_count).toBe(0)
      expect(row?.operation_id).toBeNull()
      expect(row?.supersedes_calculation_id).toBeNull()
      expect(row?.projected_daily_fingerprint).toBe(HEX_A)
    })

    it('POSITIVE (idempotent): a second append returns the existing baseline, allocates no new row', async () => {
      const org = `org-b2-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      const first = await withTxn((client) =>
        appendAuthoritativeLegacyBaselineV1(asTrx(client), baselineInput(org, recordId)),
      )
      const second = await withTxn((client) =>
        appendAuthoritativeLegacyBaselineV1(asTrx(client), baselineInput(org, recordId)),
      )
      expect(first.baselineCalculationId).toBe(second.baselineCalculationId)
      expect(second.kind).toBe('exists')
      expect(await countCalcs(recordId)).toBe(1)
    })

    it('NEGATIVE (product code): a non-hex compatibility fingerprint is refused with BASELINE_FINGERPRINT_INVALID', async () => {
      const org = `org-b3-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      await expectProductCode(
        withTxn((client) =>
          appendAuthoritativeLegacyBaselineV1(asTrx(client), { ...baselineInput(org, recordId), compatibilityFingerprint: 'not-hex' }),
        ),
        CODES.BASELINE_FINGERPRINT_INVALID,
      )
      expect(await countCalcs(recordId)).toBe(0)
    })

    it('BACKSTOP (uq_arc_baseline): a raw second legacy_baseline with the same fingerprint is refused by the DB', async () => {
      const org = `org-b4-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      await withTxn((client) => appendAuthoritativeLegacyBaselineV1(asTrx(client), baselineInput(org, recordId)))
      let caught: unknown
      try {
        await withTxn((client) => rawInsertBaseline(client, org, recordId, HEX_A, 99))
      } catch (error) {
        caught = error
      }
      expect(dbErrorInfo(caught).constraint).toBe('uq_arc_baseline')
    })

    it('SAME-TXN atomicity (§7.3): a failure in the calc step after the baseline write leaves NEITHER row', async () => {
      // THIRD-GENERATION FAILURE TRIGGER (Gate D2 carry-forward, #4844).
      //
      // Generation 1 was a negative-minute projection; F2's minutes pre-check pre-empted it
      // (rejects BEFORE the baseline append). Generation 2 was an invalid `projected_status`
      // ('not_a_real_status'); §5.10.1's new status pre-check — landed in this same change,
      // symmetric with F2 — now pre-empts THAT too. Both generations died the same way: a TS
      // pre-check moved in front of them, silently converting this leg from "same-txn rollback"
      // into "the pre-check's product-code path".
      //
      // Generation 3 is chosen to be STRUCTURALLY immune to that: `context_snapshot` must be a
      // JSON ARRAY-free object but `segment_snapshot` must satisfy
      // `chk_arc_segment_snapshot_array` (`jsonb_typeof(segment_snapshot) = 'array'`). The core
      // derives `segment_snapshot` from `context.segments` — a field the core NEVER validates and
      // structurally CANNOT validate with a product code without inspecting caller-frozen context
      // internals it deliberately carries through verbatim (`insertResolvedAuthoritativeCalculation
      // RowV1` passes `(context as {segments?}).segments ?? []` straight to the column). Handing it
      // a non-array `segments` therefore reaches the INSERT, and it does so AFTER the baseline
      // append (which happens earlier, in `writeCompletedRow`).
      //
      // The assertion below deliberately pins the RAW constraint name, not a product code: this
      // leg's entire purpose is to prove same-txn rollback for a failure the TS layer does NOT
      // pre-empt. If it ever starts surfacing an `AttendanceW4AuthoritativeCalculationError`
      // instead, the leg has silently degraded again and must migrate a fourth time — do NOT
      // "fix" it by adding a pre-check for this field.
      const org = `org-b5-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      const badContext = { timezone: TZ, workDate: WORK_DATE, segments: { notAnArray: true } }
      let caught: unknown
      try {
        await withTxn((client) =>
          writeAuthoritativeSegmentCalculationV1(
            asTrx(client),
            segmentInput({ orgId: org, recordId, context: badContext as never }),
          ),
        )
      } catch (error) {
        caught = error
      }
      expect(caught).toBeTruthy()
      // NOT a product code — the raw CHECK is what must fire here (see the note above).
      expect(caught).not.toBeInstanceOf(AttendanceW4AuthoritativeCalculationError)
      expect(String((caught as { constraint?: unknown }).constraint ?? (caught as Error).message)).toContain('chk_arc_segment_snapshot_array')
      // Neither the baseline nor the failed calc survived the same-txn rollback.
      expect(await countCalcs(recordId)).toBe(0)
    })

    it('NEGATIVE (product code, Gate D2 §5.10.1): a completed projection with an out-of-domain projected_status is refused with COMPLETED_SHAPE_INVALID BEFORE the baseline append, not a raw chk_arc_projected_status 23514', async () => {
      // Symmetric with F2's minutes check on the adjacent field. `projected_status` previously had
      // no TS pre-check at all, so the DB CHECK was the only guard and it surfaced as a raw 23514.
      const org = `org-b7-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      const bad = completedCalculation(1)
      ;(bad.dailyProjection as { status: string }).status = 'not_a_real_status'
      await expectProductCode(
        withTxn((client) =>
          writeAuthoritativeSegmentCalculationV1(asTrx(client), segmentInput({ orgId: org, recordId, calculation: bad })),
        ),
        CODES.COMPLETED_SHAPE_INVALID,
      )
      // BEFORE the baseline append: zero rows, not an orphan baseline the caller's txn happened to
      // roll back. A pre-check placed after the append would leave this at 1 inside the txn.
      expect(await countCalcs(recordId)).toBe(0)
    })

    it('POSITIVE: off persists as the existing calculator and migrated database status domain require', async () => {
      const org = `org-b8-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      const calculation = completedCalculation(1)
      ;(calculation.dailyProjection as { status: string }).status = 'off'
      const result = await withTxn((client) =>
        writeAuthoritativeSegmentCalculationV1(asTrx(client), segmentInput({ orgId: org, recordId, calculation })),
      )
      expect(result.kind).toBe('completed')
      if (result.kind !== 'completed') throw new Error('off expected completed')
      const row = await calcRow(result.calculationId)
      expect({ status: row?.projected_status, outcome: row?.outcome, effect: row?.projection_effect }).toEqual({
        status: 'off', outcome: 'completed', effect: 'set_active',
      })
      expect(await countCalcs(recordId)).toBe(2)
    })

    it('NEGATIVE (product code, F3): a baseline with a negative projected minute is refused with BASELINE_PROJECTION_INVALID', async () => {
      const org = `org-b6-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      const badProjection = { ...LEGACY_PROJECTION, workMinutes: -1 }
      await expectProductCode(
        withTxn((client) =>
          appendAuthoritativeLegacyBaselineV1(asTrx(client), { ...baselineInput(org, recordId), projection: badProjection }),
        ),
        CODES.BASELINE_PROJECTION_INVALID,
      )
      expect(await countCalcs(recordId)).toBe(0)
    })
  })

  function baselineInput(org: string, recordId: string) {
    return {
      orgId: org,
      recordId,
      entrypoint: 'live',
      projection: LEGACY_PROJECTION,
      compatibilityFingerprint: HEX_A,
      parentPreimageSnapshot: presentLegacyPreimage(),
      actorId: `actor-${RUN}`,
      correlationId: `corr-${RUN}`,
    }
  }

  async function rawInsertBaseline(client: PoolClient, org: string, recordId: string, fp: string, version: number): Promise<void> {
    await client.query(
      `INSERT INTO attendance_record_calculations
         (id, org_id, attendance_record_id, version, calculation_kind, mode, entrypoint, engine_version,
          snapshot_schema_version, operation_id, semantic_input_fingerprint, provenance_fingerprint,
          source_definition_fingerprint, attribution_snapshot, context_snapshot, segment_snapshot,
          evidence_snapshot, approved_facts_snapshot, input_provenance, merge_policy, calculation_tier,
          outcome, outcome_reason_code, projection_effect, expected_segment_count, projected_status,
          projected_work_minutes, projected_late_minutes, projected_early_leave_minutes,
          projected_daily_fingerprint, actor_id, correlation_id)
       VALUES ($1::uuid, $2, $3::uuid, $4, 'legacy_baseline', 'authoritative', 'live', 'raw', 1, NULL,
               $5::text, $5::text, $5::text, '{"posture":"unsupported","sourceSchemaVersion":1,"reason":"legacy_v1","sourceFingerprint":null}'::jsonb,
               '{"schemaVersion":1}'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{"schemaVersion":1}'::jsonb,
               'append', 'legacy_shadow', 'baseline', 'legacy_projection_baseline', 'none', 0, 'normal',
               420, 0, 0, $5::text, 'raw-actor', $6)`,
      [uuid(), org, recordId, version, fp, `raw-${RUN}`],
    )
  }

  // =========================================================================
  // Invariant 7 (completed) + invariant 4 (supersedes) — the main live path.
  // =========================================================================
  describe('§7.3 invariant 7 — completed normal calculation + parent pointer', () => {
    it('POSITIVE: completed → baseline+calc appended, effect=set_active, count in 1..3, pointer moves, daily fields match', async () => {
      const org = `org-c-${RUN}`
      const { recordId, calcId, baselineId } = await seedFirstCompleted(org)
      const calc = await calcRow(calcId)
      expect(calc?.outcome).toBe('completed')
      expect(calc?.mode).toBe('authoritative')
      expect(calc?.projection_effect).toBe('set_active')
      expect(calc?.expected_segment_count).toBe(1)
      expect(calc?.calculation_tier).toBe('segment_authoritative')
      expect(calc?.supersedes_calculation_id).toBe(baselineId)
      expect(calc?.projected_daily_fingerprint).toBe(
        projectedDailyFingerprintV1({ status: 'normal', firstInAt: '2026-03-02T01:00:00.000Z', lastOutAt: '2026-03-02T09:00:00.000Z', workedMinutes: 480, lateMinutes: 0, earlyLeaveMinutes: 0 }),
      )
      const rec = await recordRow(recordId)
      expect(rec.current_calculation_id).toBe(calcId)
      expect(rec.projection_owner).toBe('w4')
      expect(rec.visibility_state).toBe('active')
      expect(Number(rec.work_minutes)).toBe(480)
      const seg = await pool.query(`SELECT count(*)::int AS n FROM attendance_record_segments WHERE calculation_id = $1::uuid`, [calcId])
      expect(seg.rows[0].n).toBe(1)
    })

    it('NEGATIVE (product code): completed with 0 segments is refused with EXPECTED_COUNT_INVALID', async () => {
      const org = `org-c2-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      const zero = completedCalculation(1)
      zero.segments = []
      await expectProductCode(
        withTxn((client) => writeAuthoritativeSegmentCalculationV1(asTrx(client), segmentInput({ orgId: org, recordId, calculation: zero }))),
        CODES.EXPECTED_COUNT_INVALID,
      )
      expect(await countCalcs(recordId)).toBe(0)
    })

    it('NEGATIVE (product code): completed without a frozen context is refused with COMPLETED_SHAPE_INVALID', async () => {
      const org = `org-c3-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      await expectProductCode(
        withTxn((client) => writeAuthoritativeSegmentCalculationV1(asTrx(client), segmentInput({ orgId: org, recordId, context: null }))),
        CODES.COMPLETED_SHAPE_INVALID,
      )
      expect(await countCalcs(recordId)).toBe(0)
    })

    it('BACKSTOP (deferred count trigger): a completed row committed with the wrong child count is refused at COMMIT', async () => {
      const org = `org-c4-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      let caught: unknown
      try {
        // expected_segment_count=2 but the writer produces exactly segments.length children (here 1) —
        // force the mismatch by committing a raw completed row claiming 2 with 1 child.
        await withTxn((client) => rawInsertCompletedWithChildren(client, org, recordId, 2, 1))
      } catch (error) {
        caught = error
      }
      expect(dbErrorInfo(caught).message).toContain('W4C0_SEGMENT_COUNT')
    })

    it('NEGATIVE (product code, F2): a completed projection with a negative minute is refused with COMPLETED_SHAPE_INVALID, not a raw 23514', async () => {
      const org = `org-c5-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      const bad = completedCalculation(1)
      ;(bad.dailyProjection as { workedMinutes: number }).workedMinutes = -5
      await expectProductCode(
        withTxn((client) => writeAuthoritativeSegmentCalculationV1(asTrx(client), segmentInput({ orgId: org, recordId, calculation: bad }))),
        CODES.COMPLETED_SHAPE_INVALID,
      )
      expect(await countCalcs(recordId)).toBe(0)
    })

    it('NEGATIVE (product code, F3): a completed write on an active legacy parent with an ABSENT preimage is refused with PREIMAGE_INVALID', async () => {
      const org = `org-c6-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      await expectProductCode(
        withTxn((client) => writeAuthoritativeSegmentCalculationV1(asTrx(client), segmentInput({ orgId: org, recordId, preimage: { posture: 'absent' } }))),
        CODES.PREIMAGE_INVALID,
      )
      expect(await countCalcs(recordId)).toBe(0)
    })

    it('N1: the frozen segment_snapshot round-trips REAL ordered content, not always []', async () => {
      const org = `org-n1-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      const orderedSegments = [
        { segmentIndex: 0, status: 'normal', expectedStartAt: '2026-03-02T01:00:00.000Z', workedMinutes: 240 },
        { segmentIndex: 1, status: 'late', expectedStartAt: '2026-03-02T05:00:00.000Z', workedMinutes: 240 },
      ]
      const context = { timezone: TZ, workDate: WORK_DATE, segments: orderedSegments }
      const result = await withTxn((client) =>
        writeAuthoritativeSegmentCalculationV1(asTrx(client), segmentInput({ orgId: org, recordId, context: context as never })),
      )
      if (result.kind !== 'completed') throw new Error('expected completed')
      const row = await calcRow(result.calculationId)
      // Array order is preserved (only object keys are canonicalized); the ordered array round-trips.
      expect(row?.segment_snapshot).toEqual(orderedSegments)
    })
  })

  describe('§7.3 invariant 4 — supersedes the exact locked current pointer', () => {
    it('POSITIVE: a second completed calc supersedes the first and the pointer moves to it', async () => {
      const org = `org-s-${RUN}`
      const { recordId, calcId: first } = await seedFirstCompleted(org)
      const second = await withTxn((client) =>
        writeAuthoritativeSegmentCalculationV1(asTrx(client), segmentInput({ orgId: org, recordId, expectedCurrentCalculationId: first, calculation: completedCalculation(1, 500) })),
      )
      if (second.kind !== 'completed') throw new Error('expected completed')
      expect(second.supersedesCalculationId).toBe(first)
      expect(second.baselineCalculationId).toBeNull()
      const calc = await calcRow(second.calculationId)
      expect(Number(calc?.version)).toBeGreaterThan(2)
      const rec = await recordRow(recordId)
      expect(rec.current_calculation_id).toBe(second.calculationId)
    })

    it('NEGATIVE (product code): a stale expectedCurrentCalculationId is refused with VERSION_CONFLICT', async () => {
      const org = `org-s2-${RUN}`
      const { recordId } = await seedFirstCompleted(org)
      await expectProductCode(
        withTxn((client) =>
          // parent now points at the first calc, but the caller still believes it is null → stale.
          writeAuthoritativeSegmentCalculationV1(asTrx(client), segmentInput({ orgId: org, recordId, expectedCurrentCalculationId: null, calculation: completedCalculation(1, 500) })),
        ),
        CODES.VERSION_CONFLICT,
      )
    })

    it('NEGATIVE (product code): a missing parent record is refused with RECORD_NOT_FOUND', async () => {
      const org = `org-s3-${RUN}`
      await expectProductCode(
        withTxn((client) => writeAuthoritativeSegmentCalculationV1(asTrx(client), segmentInput({ orgId: org, recordId: uuid() }))),
        CODES.RECORD_NOT_FOUND,
      )
    })

    it('BACKSTOP (uq_arc_record_version): a raw duplicate (record, version) is refused by the DB', async () => {
      const org = `org-s4-${RUN}`
      const { recordId } = await seedFirstCompleted(org)
      let caught: unknown
      try {
        await withTxn((client) => rawInsertBaseline(client, org, recordId, HEX_B, 1))
      } catch (error) {
        caught = error
      }
      expect(dbErrorInfo(caught).constraint).toBe('uq_arc_record_version')
    })
  })

  // =========================================================================
  // Invariant 2 — retry idempotency on (org, entrypoint, operation_id).
  // =========================================================================
  describe('§7.3 invariant 2 — retry idempotency', () => {
    it('POSITIVE: the same operation_id twice returns the existing calc and allocates NO new version', async () => {
      const org = `org-r-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      const input = segmentInput({ orgId: org, recordId })
      const first = await withTxn((client) => writeAuthoritativeSegmentCalculationV1(asTrx(client), input))
      const before = await countCalcs(recordId)
      const second = await withTxn((client) => writeAuthoritativeSegmentCalculationV1(asTrx(client), input))
      expect(second.kind).toBe('replay')
      expect(second.calculationId).toBe(first.calculationId)
      expect(await countCalcs(recordId)).toBe(before)
    })

    it('NEGATIVE (product code): the same operation_id with a different payload is refused with REPLAY_CONFLICT', async () => {
      const org = `org-r2-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      const operationId = uuid()
      await withTxn((client) =>
        writeAuthoritativeSegmentCalculationV1(asTrx(client), segmentInput({ orgId: org, recordId, operationId, payloadFingerprint: HEX_A, inputProvenance: { schemaVersion: 1, payloadFingerprint: HEX_A } })),
      )
      await expectProductCode(
        withTxn((client) =>
          writeAuthoritativeSegmentCalculationV1(asTrx(client), segmentInput({ orgId: org, recordId, operationId, payloadFingerprint: HEX_B, inputProvenance: { schemaVersion: 1, payloadFingerprint: HEX_B } })),
        ),
        CODES.REPLAY_CONFLICT,
      )
    })

    it('BACKSTOP (uq_arc_operation): a raw duplicate (org, entrypoint, operation_id) is refused by the DB', async () => {
      const org = `org-r3-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      const operationId = uuid()
      await withTxn((client) =>
        writeAuthoritativeSegmentCalculationV1(asTrx(client), segmentInput({ orgId: org, recordId, operationId })),
      )
      let caught: unknown
      try {
        await withTxn((client) => rawInsertReviewWithOperation(client, org, recordId, operationId))
      } catch (error) {
        caught = error
      }
      expect(dbErrorInfo(caught).constraint).toBe('uq_arc_operation')
    })
  })

  // =========================================================================
  // Invariant 2 (F1) — CONCURRENT retry idempotency: two same-(org,entrypoint,operation_id) writers
  // that do not contend on one parent row both pass the pre-lock replay lookup + version pre-check;
  // the loser must resolve to a §7.3 product-code outcome (replay / REPLAY_CONFLICT), never a raw
  // 23505. Constructed 2-connection race: A writes but does NOT commit → B's replay lookup sees
  // nothing → B blocks on the unique index → A commits → B recovers via the SAVEPOINT catch.
  // =========================================================================
  describe('§7.3 invariant 2 (F1) — concurrent retry idempotency', () => {
    async function settled(promise: Promise<unknown>): Promise<{ done: boolean }> {
      const marker = { done: false }
      promise.then(() => { marker.done = true }, () => { marker.done = true })
      return marker
    }

    it('F1: concurrent same-op writes on DIFFERENT records — the loser returns REPLAY_CONFLICT (product code), never a raw 23505', async () => {
      const org = `org-f1a-${RUN}`
      const recordA = await insertLegacyActiveParent(org)
      const recordB = await insertLegacyActiveParent(org)
      const operationId = uuid()
      const a = await pool.connect()
      const b = await pool.connect()
      try {
        await a.query('BEGIN')
        const aResult = await writeAuthoritativeSegmentCalculationV1(asTrx(a), segmentInput({ orgId: org, recordId: recordA, operationId }))
        expect(aResult.kind).toBe('completed')
        await b.query('BEGIN')
        const bPromise = writeAuthoritativeSegmentCalculationV1(asTrx(b), segmentInput({ orgId: org, recordId: recordB, operationId }))
        const bMarker = await settled(bPromise)
        await new Promise((resolve) => setTimeout(resolve, 500))
        expect(bMarker.done).toBe(false) // B is blocked on A's uncommitted unique insert
        await a.query('COMMIT') // unblock B
        let bError: unknown
        try {
          await bPromise
        } catch (error) {
          bError = error
        }
        await b.query('COMMIT').catch(() => undefined)
        // The op-id is bound to record A; B's DIFFERENT record → REPLAY_CONFLICT, not a raw SQLSTATE.
        expect(bError).toBeInstanceOf(AttendanceW4AuthoritativeCalculationError)
        expect((bError as AttendanceW4AuthoritativeCalculationError).code).toBe(CODES.REPLAY_CONFLICT)
      } finally {
        // Gate D2 carry-forward (#4844): an `expect(...)` between the two operations above throws
        // straight into this `finally`, which previously returned a STILL-MID-TRANSACTION client
        // to the shared pool — the next consumer inherits an open transaction (a known cross-test
        // flake vector). Unconditional and idempotent: on the happy path the COMMIT already ran
        // and this is a no-op warning.
        await a.query('ROLLBACK').catch(() => undefined)
        await b.query('ROLLBACK').catch(() => undefined)
        a.release()
        b.release()
      }
    })

    it('F1: concurrent same-op REVIEW writes on the SAME record — the loser returns the winner\'s calc (replay), never a raw 23505', async () => {
      const org = `org-f1b-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      const operationId = uuid()
      const a = await pool.connect()
      const b = await pool.connect()
      try {
        await a.query('BEGIN')
        const aResult = await writeAuthoritativeSegmentCalculationV1(asTrx(a), segmentInput({ orgId: org, recordId, operationId, calculation: reviewCalculation() }))
        expect(aResult.kind).toBe('review')
        await b.query('BEGIN')
        const bPromise = writeAuthoritativeSegmentCalculationV1(asTrx(b), segmentInput({ orgId: org, recordId, operationId, calculation: reviewCalculation() }))
        const bMarker = await settled(bPromise)
        await new Promise((resolve) => setTimeout(resolve, 500))
        expect(bMarker.done).toBe(false) // B is blocked on A's parent FOR UPDATE lock
        await a.query('COMMIT')
        const bResult = await bPromise
        await b.query('COMMIT').catch(() => undefined)
        expect(bResult.kind).toBe('replay')
        if (aResult.kind === 'review' && bResult.kind === 'replay') {
          expect(bResult.calculationId).toBe(aResult.calculationId)
        }
      } finally {
        // Gate D2 carry-forward (#4844) — see the sibling leg above for why this is unconditional.
        await a.query('ROLLBACK').catch(() => undefined)
        await b.query('ROLLBACK').catch(() => undefined)
        a.release()
        b.release()
      }
    })

    it('F1 (Gate D2 carry-forward): an assertion throwing BETWEEN the two operations still returns CLEAN connections to the pool — the next consumer does not inherit an open transaction', async () => {
      // The two race legs above `BEGIN` on raw pool clients and release them in `finally`. Before
      // this change the only COMMIT was on the happy path, so an `expect(...)` throwing between
      // the two operations jumped straight to `finally` and handed a MID-TRANSACTION client back
      // to the shared pool — the next test to acquire it inherited an open transaction (a known
      // cross-test flake vector). This leg reproduces that exact control flow deliberately and
      // asserts the invariant the defensive ROLLBACK provides.
      const org = `org-f1d-${RUN}`
      const a = await pool.connect()
      const b = await pool.connect()
      let thrown: unknown
      try {
        await a.query('BEGIN')
        await b.query('BEGIN')
        // Dirty both transactions so an inherited one would be observable, then throw the way a
        // failing assertion between the two operations would.
        await a.query(`SELECT set_config('w4c2_d2.marker', $1, true)`, [org])
        await b.query(`SELECT set_config('w4c2_d2.marker', $1, true)`, [org])
        expect(org).toBe('deliberate-mismatch-to-jump-into-finally')
      } catch (error) {
        thrown = error
      } finally {
        await a.query('ROLLBACK').catch(() => undefined)
        await b.query('ROLLBACK').catch(() => undefined)
        a.release()
        b.release()
      }
      expect(thrown).toBeTruthy() // the throw really happened (not a vacuous pass)

      // Every connection now obtainable from the pool starts OUTSIDE a transaction. `BEGIN` on a
      // connection that is already mid-transaction emits a "there is already a transaction in
      // progress" WARNING rather than an error, so the discriminating probe is the transaction
      // status itself: a clean connection's txid is not yet assigned and `set_config(...,true)`
      // from the previous consumer must not still be visible.
      for (let i = 0; i < 4; i += 1) {
        const next = await pool.connect()
        try {
          const leaked = await next.query(`SELECT current_setting('w4c2_d2.marker', true) AS marker`)
          expect(leaked.rows[0].marker === null || leaked.rows[0].marker === '').toBe(true)
          const state = await next.query(`SELECT pg_current_xact_id_if_assigned() IS NULL AS idle`)
          expect(state.rows[0].idle).toBe(true)
        } finally {
          next.release()
        }
      }
    }, 60000)

    it('F1 (Gate D2 carry-forward): the catch path RELEASES its savepoint after ROLLBACK TO — every savepoint the core acquires is balanced by a release on BOTH the success and the conflict path', async () => {
      // WHAT THIS MEASURES, AND WHY IT IS A STATEMENT-STREAM ASSERTION RATHER THAN AN OUTCOME ONE
      // (stated plainly rather than dressed up as an outcome leg): `ROLLBACK TO SAVEPOINT` undoes
      // the subtransaction but does NOT release its slot, so without a matching `RELEASE SAVEPOINT`
      // the catch path leaks one subtransaction per collision. The consequence — Postgres's
      // per-backend 64-entry subxid cache overflowing into the SLRU, degrading OTHER backends'
      // visibility checks — is a PERFORMANCE effect, not an error: measured directly on this
      // schema, 200 un-released savepoints in one transaction complete fine and leave the
      // connection fully usable. So a "batch fails past ~64" leg would be vacuous, and the
      // subxact counters that would expose it (`pg_stat_get_backend_subxact`) do not exist on the
      // Postgres 14 this project's CI pins. The discriminating instrument available here is the
      // SQL the core actually issues, recorded at the client seam.
      // The SAVEPOINT is only opened when the pre-lookup MISSES — i.e. the genuine 2-connection
      // race, not a sequential retry (a committed winner is caught by `retryReplayLookup` before
      // any savepoint exists). This reuses the same constructed interleave as the two race legs
      // above and records the SQL the loser's client issues.
      const org = `org-f1c-${RUN}`
      const recordA = await insertLegacyActiveParent(org)
      const recordB = await insertLegacyActiveParent(org)
      const operationId = uuid()
      const a = await pool.connect()
      const b = await pool.connect()
      const statements: string[] = []
      const recording = {
        async query(sqlText: string, params?: unknown[]) {
          if (typeof sqlText === 'string') statements.push(sqlText.trim())
          return b.query(sqlText, (params ?? []) as unknown[])
        },
      } as unknown as AttendanceW4TransactionClientV1
      try {
        await a.query('BEGIN')
        const aResult = await writeAuthoritativeSegmentCalculationV1(
          asTrx(a),
          segmentInput({ orgId: org, recordId: recordA, operationId }),
        )
        expect(aResult.kind).toBe('completed')
        await b.query('BEGIN')
        const bPromise = writeAuthoritativeSegmentCalculationV1(
          recording,
          segmentInput({ orgId: org, recordId: recordB, operationId }),
        )
        const bMarker = await settled(bPromise)
        await new Promise((resolve) => setTimeout(resolve, 500))
        expect(bMarker.done).toBe(false) // B is blocked on A's uncommitted unique insert
        await a.query('COMMIT')
        let bError: unknown
        try {
          await bPromise
        } catch (error) {
          bError = error
        }
        // The conflict path really was taken (not a plain replay that never opens a savepoint).
        expect(bError).toBeInstanceOf(AttendanceW4AuthoritativeCalculationError)
        expect((bError as AttendanceW4AuthoritativeCalculationError).code).toBe(CODES.REPLAY_CONFLICT)
        const opened = statements.filter((s) => /^SAVEPOINT\s/i.test(s)).length
        const rolledBack = statements.filter((s) => /^ROLLBACK TO SAVEPOINT\s/i.test(s)).length
        const released = statements.filter((s) => /^RELEASE SAVEPOINT\s/i.test(s)).length
        expect(opened).toBe(1)
        expect(rolledBack).toBe(1) // the catch path, not the success path
        expect(released).toBe(opened) // BALANCED — this is the assertion the fix makes true
      } finally {
        await a.query('ROLLBACK').catch(() => undefined)
        await b.query('ROLLBACK').catch(() => undefined)
        a.release()
        b.release()
      }
    }, 60000)

    it('F1 (Gate D2 carry-forward): a batch of ~80 same-op-id collisions inside ONE outer transaction all resolve to §7.3 product codes and leave the outer transaction healthy', async () => {
      // The soak sibling of the statement-balance leg above. It does NOT claim to red on the
      // missing RELEASE (see that leg for why the cliff is not observable here); it is the
      // regression leg for the catch path itself under repetition.
      const org = `org-f1c-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      const operationId = uuid()
      const winner = await pool.connect()
      const batch = await pool.connect()
      try {
        // Commit the winning row on its own connection so every batch attempt collides on
        // `uq_arc_operation` and enters the SAVEPOINT catch path.
        await winner.query('BEGIN')
        const seeded = await writeAuthoritativeSegmentCalculationV1(
          asTrx(winner),
          segmentInput({ orgId: org, recordId, operationId, calculation: reviewCalculation() }),
        )
        await winner.query('COMMIT')
        if (seeded.kind !== 'review') throw new Error('expected review')

        await batch.query('BEGIN')
        for (let i = 0; i < 80; i += 1) {
          // A DIFFERENT record each time keeps the pre-lookup from short-circuiting into a plain
          // replay on the same record; the op-id is bound to `recordId`, so each attempt must
          // resolve through the catch path to REPLAY_CONFLICT (a product code, never a raw 23505).
          const otherRecord = await insertLegacyActiveParent(org)
          let caught: unknown
          try {
            await writeAuthoritativeSegmentCalculationV1(
              asTrx(batch),
              segmentInput({ orgId: org, recordId: otherRecord, operationId, calculation: reviewCalculation() }),
            )
          } catch (error) {
            caught = error
          }
          expect(caught).toBeInstanceOf(AttendanceW4AuthoritativeCalculationError)
          expect((caught as AttendanceW4AuthoritativeCalculationError).code).toBe(CODES.REPLAY_CONFLICT)
        }
        // The outer transaction is still healthy after 80 catch-path passes.
        const alive = await batch.query('SELECT 1 AS ok')
        expect(alive.rows[0].ok).toBe(1)
        await batch.query('COMMIT')
      } finally {
        await winner.query('ROLLBACK').catch(() => undefined)
        await batch.query('ROLLBACK').catch(() => undefined)
        winner.release()
        batch.release()
      }
    }, 120000)
  })

  // =========================================================================
  // Invariant 5 — review_required hidden placeholder (all projected NULL).
  // =========================================================================
  describe('§7.3 invariant 5 — review_required hidden placeholder', () => {
    it('POSITIVE: every projected daily field is NULL, effect none, 0 children, no supersedes/pointer change', async () => {
      const org = `org-rv-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      const before = await recordRow(recordId)
      const result = await withTxn((client) =>
        writeAuthoritativeSegmentCalculationV1(asTrx(client), segmentInput({ orgId: org, recordId, calculation: reviewCalculation() })),
      )
      expect(result.kind).toBe('review')
      const row = await calcRow(result.kind === 'review' ? result.calculationId : '')
      expect(row?.outcome).toBe('review_required')
      expect(row?.projection_effect).toBe('none')
      expect(row?.expected_segment_count).toBe(0)
      expect(row?.supersedes_calculation_id).toBeNull()
      for (const field of ['projected_status', 'projected_first_in_at', 'projected_last_out_at', 'projected_work_minutes', 'projected_late_minutes', 'projected_early_leave_minutes']) {
        expect(row?.[field]).toBeNull()
      }
      // pointer untouched (still legacy_untracked / null)
      const after = await recordRow(recordId)
      expect(after.current_calculation_id).toBe(before.current_calculation_id)
      expect(after.projection_owner).toBe('legacy_untracked')
      // §7.3 "a later first completed result … needs no baseline because no active compatibility
      // projection existed". This leg proves the CORE branch: a retired/review_placeholder parent
      // (the state §7.5 requires a fresh authoritative review to install) takes NO baseline and no
      // supersedes. The retired/review_placeholder precondition is installed here by fixture — it is
      // NOT an end-to-end review→completed proof (the boundary, not this core, decides whether a
      // fresh review leaves the parent retired; that is a D2/D3 seam, see the PR body's open items).
      await pool.query(
        `UPDATE attendance_records SET visibility_state='retired', visibility_reason='review_placeholder' WHERE id=$1::uuid`,
        [recordId],
      )
      const completed = await withTxn((client) =>
        writeAuthoritativeSegmentCalculationV1(asTrx(client), segmentInput({ orgId: org, recordId, expectedCurrentCalculationId: null })),
      )
      if (completed.kind !== 'completed') throw new Error('expected completed')
      expect(completed.baselineCalculationId).toBeNull()
      expect(completed.supersedesCalculationId).toBeNull()
    })

    it('NEGATIVE (product code): a review row carrying a non-null projected field is refused with REVIEW_SHAPE_INVALID', async () => {
      const org = `org-rv2-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      const bad = reviewCalculation()
      // a projection present on a review outcome is exactly the fabricated zero-minute row §7.5 forbids.
      ;(bad as { dailyProjection: unknown }).dailyProjection = completedCalculation(1).dailyProjection
      await expectProductCode(
        withTxn((client) => writeAuthoritativeSegmentCalculationV1(asTrx(client), segmentInput({ orgId: org, recordId, calculation: bad }))),
        CODES.REVIEW_SHAPE_INVALID,
      )
      expect(await countCalcs(recordId)).toBe(0)
    })

    it('BACKSTOP (chk_arc_review_shape): a raw review row with a non-null projected field is refused by the DB', async () => {
      const org = `org-rv3-${RUN}`
      const recordId = await insertLegacyActiveParent(org)
      let caught: unknown
      try {
        await withTxn((client) => rawInsertReviewWithProjectedStatus(client, org, recordId))
      } catch (error) {
        caught = error
      }
      expect(dbErrorInfo(caught).constraint).toBe('chk_arc_review_shape')
    })
  })

  // =========================================================================
  // Invariant 6 — reversal.
  // =========================================================================
  describe('§7.3 invariant 6 — reversal', () => {
    it('POSITIVE (present preimage): reversal restores the earlier calc; restores == preimage pointer; effect set_active; pointer restored', async () => {
      const org = `org-x-${RUN}`
      const { recordId, calcId: first } = await seedFirstCompleted(org)
      const firstRow = await calcRow(first)
      const second = await withTxn((client) =>
        writeAuthoritativeSegmentCalculationV1(asTrx(client), segmentInput({ orgId: org, recordId, expectedCurrentCalculationId: first, calculation: completedCalculation(1, 500) })),
      )
      if (second.kind !== 'completed') throw new Error('expected completed')
      const reversed = await calcRow(second.calculationId)
      const reversal = await withTxn((client) =>
        writeAuthoritativeReversalV1(asTrx(client), reversalInput(org, recordId, {
          supersedesCalculationId: second.calculationId,
          reversedRow: reversed as Record<string, unknown>,
          // The frozen target of a RESTORE is the restored state (first), and must match the preimage
          // the pointer is moved to (F5). It is NOT the reversed calc's (second's) state.
          preimage: presentPointerPreimage(first, projectionOf(firstRow as Record<string, unknown>)),
          restoresCalculationId: first,
          frozenTarget: { visibilityState: 'active', visibilityReason: 'active', projection: projectionOf(firstRow as Record<string, unknown>), dailyFingerprint: String((firstRow as Record<string, unknown>).projected_daily_fingerprint) },
          outcomeReasonCode: 'import_rollback_reversal',
          mergePolicy: 'reversal',
        })),
      )
      expect(reversal.projectionEffect).toBe('set_active')
      expect(reversal.restoresCalculationId).toBe(first)
      const row = await calcRow(reversal.calculationId)
      expect(row?.calculation_kind).toBe('reversal')
      expect(row?.restores_calculation_id).toBe(first)
      expect(row?.supersedes_calculation_id).toBe(second.calculationId)
      const rec = await recordRow(recordId)
      expect(rec.current_calculation_id).toBe(first) // pointer restored to the earlier calc
    })

    it('POSITIVE (absent preimage): reversal retires; restores NULL; effect set_retired; pointer moves to the reversal row', async () => {
      const org = `org-x2-${RUN}`
      const { recordId, calcId: first } = await seedFirstCompleted(org)
      const reversed = await calcRow(first)
      const reversal = await withTxn((client) =>
        writeAuthoritativeReversalV1(asTrx(client), reversalInput(org, recordId, {
          supersedesCalculationId: first,
          reversedRow: reversed as Record<string, unknown>,
          preimage: { posture: 'absent' },
          restoresCalculationId: null,
          frozenTarget: { visibilityState: 'retired', visibilityReason: 'import_rollback', projection: projectionOf(reversed as Record<string, unknown>), dailyFingerprint: String((reversed as Record<string, unknown>).projected_daily_fingerprint) },
          outcomeReasonCode: 'import_rollback_reversal',
          mergePolicy: 'reversal',
        })),
      )
      expect(reversal.projectionEffect).toBe('set_retired')
      expect(reversal.restoresCalculationId).toBeNull()
      const row = await calcRow(reversal.calculationId)
      expect(row?.restores_calculation_id).toBeNull()
      const rec = await recordRow(recordId)
      expect(rec.current_calculation_id).toBe(reversal.calculationId)
      expect(rec.visibility_state).toBe('retired')
      expect(rec.visibility_reason).toBe('import_rollback')
    })

    it('W7-1b B6 (THIRD emitter): an absent-preimage retire of a GROUP calculation keeps projection_owner = w4_group', async () => {
      // THE THIRD PROVENANCE EMISSION POINT, and the one the first B6 pass
      // missed. On this branch the owner was hard-coded `'w4'`, so retiring a
      // group-owned parent RELABELLED it — the lying-pointer class B6 exists to
      // prevent. The owner is now derived from THIS calculation's own frozen
      // context, identically to the pointer writer and the import writer.
      const org = `org-w7b6-${RUN}`
      const { recordId, calcId: first } = await seedFirstCompleted(org)
      const reversed = { ...(await calcRow(first)) } as Record<string, unknown>
      // Make the reversed calculation's context the GROUP shape — this is what
      // the emitter must read.
      reversed.context_snapshot = {
        schemaVersion: 2,
        selector: 'group_effective',
        calculationGroupId: `group-${RUN}`,
      }
      const reversal = await withTxn((client) =>
        writeAuthoritativeReversalV1(asTrx(client), reversalInput(org, recordId, {
          supersedesCalculationId: first,
          reversedRow: reversed,
          preimage: { posture: 'absent' },
          restoresCalculationId: null,
          frozenTarget: { visibilityState: 'retired', visibilityReason: 'import_rollback', projection: projectionOf(reversed), dailyFingerprint: String(reversed.projected_daily_fingerprint) },
          outcomeReasonCode: 'import_rollback_reversal',
          mergePolicy: 'reversal',
        })),
      )
      const rec = await recordRow(recordId)
      expect(rec.current_calculation_id).toBe(reversal.calculationId)
      // POSITIVE equality, never `notEqual('w4')`.
      expect(rec.projection_owner).toBe('w4_group')
    })

    it('W7-1b B6 (THIRD emitter) negative half: a LEGACY calculation still retires as w4', async () => {
      // Without this, the leg above is equally consistent with "this branch now
      // always says w4_group".
      const org = `org-w7b6n-${RUN}`
      const { recordId, calcId: first } = await seedFirstCompleted(org)
      const reversed = await calcRow(first)
      const reversal = await withTxn((client) =>
        writeAuthoritativeReversalV1(asTrx(client), reversalInput(org, recordId, {
          supersedesCalculationId: first,
          reversedRow: reversed as Record<string, unknown>,
          preimage: { posture: 'absent' },
          restoresCalculationId: null,
          frozenTarget: { visibilityState: 'retired', visibilityReason: 'import_rollback', projection: projectionOf(reversed as Record<string, unknown>), dailyFingerprint: String((reversed as Record<string, unknown>).projected_daily_fingerprint) },
          outcomeReasonCode: 'import_rollback_reversal',
          mergePolicy: 'reversal',
        })),
      )
      const rec = await recordRow(recordId)
      expect(rec.current_calculation_id).toBe(reversal.calculationId)
      expect(rec.projection_owner).toBe('w4')
    })

    it('NEGATIVE (product code): a reversal without a supersedes target is refused with REVERSAL_SUPERSEDES_REQUIRED', async () => {
      const org = `org-x3-${RUN}`
      const { recordId, calcId: first } = await seedFirstCompleted(org)
      const reversed = await calcRow(first)
      await expectProductCode(
        withTxn((client) =>
          writeAuthoritativeReversalV1(asTrx(client), reversalInput(org, recordId, {
            supersedesCalculationId: null,
            reversedRow: reversed as Record<string, unknown>,
            preimage: { posture: 'absent' },
            restoresCalculationId: null,
            frozenTarget: { visibilityState: 'retired', visibilityReason: 'import_rollback', projection: projectionOf(reversed as Record<string, unknown>), dailyFingerprint: String((reversed as Record<string, unknown>).projected_daily_fingerprint) },
            outcomeReasonCode: 'import_rollback_reversal',
            mergePolicy: 'reversal',
          })),
        ),
        CODES.REVERSAL_SUPERSEDES_REQUIRED,
      )
    })

    it('NEGATIVE (product code): a present preimage whose pointer != restores is refused with REVERSAL_RESTORES_MISMATCH', async () => {
      const org = `org-x4-${RUN}`
      const { recordId, calcId: first } = await seedFirstCompleted(org)
      const reversed = await calcRow(first)
      await expectProductCode(
        withTxn((client) =>
          writeAuthoritativeReversalV1(asTrx(client), reversalInput(org, recordId, {
            supersedesCalculationId: first,
            reversedRow: reversed as Record<string, unknown>,
            preimage: presentPointerPreimage(uuid()), // pointer is some other id
            restoresCalculationId: first, // ... but restores claims `first` → mismatch
            frozenTarget: { visibilityState: 'active', visibilityReason: 'active', projection: projectionOf(reversed as Record<string, unknown>), dailyFingerprint: String((reversed as Record<string, unknown>).projected_daily_fingerprint) },
            outcomeReasonCode: 'import_rollback_reversal',
            mergePolicy: 'reversal',
          })),
        ),
        CODES.REVERSAL_RESTORES_MISMATCH,
      )
    })

    it('NEGATIVE (product code): a restores target that does not exist is refused with LINEAGE_TARGET_MISSING', async () => {
      const org = `org-x5-${RUN}`
      const { recordId, calcId: first } = await seedFirstCompleted(org)
      const reversed = await calcRow(first)
      const bogus = uuid()
      await expectProductCode(
        withTxn((client) =>
          writeAuthoritativeReversalV1(asTrx(client), reversalInput(org, recordId, {
            supersedesCalculationId: first,
            reversedRow: reversed as Record<string, unknown>,
            // pointer == bogus so restores-match passes; frozenTarget ≡ preimage (default projection)
            // so F5 passes and the lineage check on the missing restores target is reached.
            preimage: presentPointerPreimage(bogus),
            restoresCalculationId: bogus, // ... but no such calc exists → lineage target missing
            frozenTarget: { visibilityState: 'active', visibilityReason: 'active', projection: LEGACY_PROJECTION, dailyFingerprint: HEX_A },
            outcomeReasonCode: 'import_rollback_reversal',
            mergePolicy: 'reversal',
          })),
        ),
        CODES.LINEAGE_TARGET_MISSING,
      )
    })

    it('NEGATIVE (product code, F3): a reversal whose outcome reason and frozen visibility reason are inconsistent is refused with REVERSAL_EFFECT_INVALID', async () => {
      const org = `org-x7-${RUN}`
      const { recordId, calcId: first } = await seedFirstCompleted(org)
      const reversed = await calcRow(first)
      await expectProductCode(
        withTxn((client) =>
          writeAuthoritativeReversalV1(asTrx(client), reversalInput(org, recordId, {
            supersedesCalculationId: first,
            reversedRow: reversed as Record<string, unknown>,
            preimage: { posture: 'absent' },
            restoresCalculationId: null,
            // operator_retirement reason with an import_rollback visibility reason: inconsistent.
            frozenTarget: { visibilityState: 'retired', visibilityReason: 'import_rollback', projection: projectionOf(reversed as Record<string, unknown>), dailyFingerprint: String((reversed as Record<string, unknown>).projected_daily_fingerprint) },
            outcomeReasonCode: 'operator_retirement',
            mergePolicy: 'retire',
          })),
        ),
        CODES.REVERSAL_EFFECT_INVALID,
      )
    })

    it('NEGATIVE (product code, F5): a present preimage whose frozen target visibility diverges from the preimage is refused with REVERSAL_EFFECT_INVALID', async () => {
      const org = `org-x8-${RUN}`
      const { recordId, calcId: first } = await seedFirstCompleted(org)
      const reversed = await calcRow(first)
      const bogus = uuid()
      await expectProductCode(
        withTxn((client) =>
          writeAuthoritativeReversalV1(asTrx(client), reversalInput(org, recordId, {
            supersedesCalculationId: first,
            reversedRow: reversed as Record<string, unknown>,
            // preimage says the parent is being restored to an ACTIVE state (pointer==bogus so
            // restores-match passes), but the frozen target claims RETIRED → mislabeled row (F5).
            preimage: presentPointerPreimage(bogus, LEGACY_PROJECTION),
            restoresCalculationId: bogus,
            frozenTarget: { visibilityState: 'retired', visibilityReason: 'import_rollback', projection: LEGACY_PROJECTION, dailyFingerprint: HEX_A },
            outcomeReasonCode: 'import_rollback_reversal',
            mergePolicy: 'reversal',
          })),
        ),
        CODES.REVERSAL_EFFECT_INVALID,
      )
    })

    it('BACKSTOP (chk_arc_reversal_supersedes): a raw reversal row with NULL supersedes is refused by the DB', async () => {
      const org = `org-x6-${RUN}`
      const { recordId } = await seedFirstCompleted(org)
      let caught: unknown
      try {
        await withTxn((client) => rawInsertReversalNoSupersedes(client, org, recordId))
      } catch (error) {
        caught = error
      }
      expect(dbErrorInfo(caught).constraint).toBe('chk_arc_reversal_supersedes')
    })
  })

  // =========================================================================
  // Invariant 1 (lineage backstops) + invariant 8 (append-only).
  // =========================================================================
  describe('§7.3 invariant 1 — lineage backstops (DB)', () => {
    it('BACKSTOP (trg_arc_lineage_guard): a raw supersedes pointing at a NOT-strictly-lower version is refused', async () => {
      const org = `org-l-${RUN}`
      const { recordId, calcId: first } = await seedFirstCompleted(org)
      // first has version 2; a raw baseline claiming version 1 that supersedes `first` (v2) → v2 >= v1.
      let caught: unknown
      try {
        await withTxn((client) => rawInsertSupersedingBaseline(client, org, recordId, first, 1))
      } catch (error) {
        caught = error
      }
      expect(dbErrorInfo(caught).message).toContain('W4C0_LINEAGE')
    })
  })

  describe('§7.3 invariant 8 — append-only (no updated_at, UPDATE refused)', () => {
    it('the calc table has no updated_at column', async () => {
      const { rows } = await pool.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_name='attendance_record_calculations' AND column_name='updated_at'`,
      )
      expect(rows.length).toBe(0)
    })

    it('BACKSTOP (deny_mutation): a raw UPDATE of a calc row is refused by the DB', async () => {
      const org = `org-a-${RUN}`
      const { calcId } = await seedFirstCompleted(org)
      let caught: unknown
      try {
        await withTxn((client) => client.query(`UPDATE attendance_record_calculations SET actor_id='x' WHERE id=$1::uuid`, [calcId]).then(() => undefined))
      } catch (error) {
        caught = error
      }
      expect(dbErrorInfo(caught).message).toContain('W4C0_IMMUTABLE')
    })
  })

  // ---- raw helpers for backstop legs ------------------------------------

  // For a present-pointer reversal the preimage projection MUST equal the restored calc's projection
  // (the record's daily fields are set to it, and the DB pointer guard checks them against the
  // selected row). Callers restoring a real calc pass that calc's projection; the negative legs
  // (which fail before the pointer move) can leave the default.
  function presentPointerPreimage(
    pointer: string,
    projection: AttendanceAuthoritativePreimageProjectionV1 = LEGACY_PROJECTION,
  ): AttendanceAuthoritativeParentPreimageV1 {
    return {
      posture: 'present',
      projectionOwner: 'w4',
      currentCalculationId: pointer,
      visibilityState: 'active',
      visibilityReason: 'active',
      projection,
      compatibilityFingerprint: HEX_A,
    }
  }

  function projectionOf(row: Record<string, unknown>): AttendanceAuthoritativePreimageProjectionV1 {
    return {
      status: String(row.projected_status ?? 'normal'),
      firstInAt: row.projected_first_in_at ? new Date(row.projected_first_in_at as string).toISOString() : null,
      lastOutAt: row.projected_last_out_at ? new Date(row.projected_last_out_at as string).toISOString() : null,
      workMinutes: Number(row.projected_work_minutes ?? 0),
      lateMinutes: Number(row.projected_late_minutes ?? 0),
      earlyLeaveMinutes: Number(row.projected_early_leave_minutes ?? 0),
    }
  }

  function reversalInput(
    org: string,
    recordId: string,
    spec: {
      supersedesCalculationId: string | null
      reversedRow: Record<string, unknown>
      preimage: AttendanceAuthoritativeParentPreimageV1
      restoresCalculationId: string | null
      frozenTarget: { visibilityState: 'active' | 'retired'; visibilityReason: 'active' | 'review_placeholder' | 'import_rollback' | 'operator_retirement'; projection: AttendanceAuthoritativePreimageProjectionV1; dailyFingerprint: string }
      outcomeReasonCode: 'import_rollback_reversal' | 'operator_retirement'
      mergePolicy: 'reversal' | 'retire'
    },
  ) {
    const r = spec.reversedRow
    return {
      orgId: org,
      recordId,
      entrypoint: 'import_rollback',
      operationId: uuid(),
      supersedesCalculationId: spec.supersedesCalculationId,
      reversedSnapshots: {
        semanticInputFingerprint: String(r.semantic_input_fingerprint),
        provenanceFingerprint: String(r.provenance_fingerprint),
        sourceDefinitionFingerprint: r.source_definition_fingerprint ? String(r.source_definition_fingerprint) : null,
        attributionSnapshot: r.attribution_snapshot,
        contextSnapshot: r.context_snapshot ?? null,
        evidenceSnapshot: Array.isArray(r.evidence_snapshot) ? (r.evidence_snapshot as unknown[]) : [],
        approvedFactsSnapshot: Array.isArray(r.approved_facts_snapshot) ? (r.approved_facts_snapshot as unknown[]) : [],
        manualOverrideSnapshot: r.manual_override_snapshot ?? null,
      },
      inputProvenance: { schemaVersion: 1, kind: 'import_rollback' },
      preimage: spec.preimage,
      frozenTarget: spec.frozenTarget,
      restoresCalculationId: spec.restoresCalculationId,
      outcomeReasonCode: spec.outcomeReasonCode,
      mergePolicy: spec.mergePolicy,
      actorId: `actor-${RUN}`,
      correlationId: `corr-${RUN}`,
    }
  }

  async function rawInsertCompletedWithChildren(client: PoolClient, org: string, recordId: string, claimed: number, children: number): Promise<void> {
    const id = uuid()
    await client.query(
      `INSERT INTO attendance_record_calculations
         (id, org_id, attendance_record_id, version, calculation_kind, mode, entrypoint, engine_version,
          snapshot_schema_version, operation_id, semantic_input_fingerprint, provenance_fingerprint,
          source_definition_fingerprint, attribution_snapshot, context_snapshot, segment_snapshot,
          evidence_snapshot, approved_facts_snapshot, input_provenance, merge_policy, calculation_tier,
          outcome, outcome_reason_code, projection_effect, expected_segment_count, projected_status,
          projected_work_minutes, projected_late_minutes, projected_early_leave_minutes,
          projected_daily_fingerprint, actor_id, correlation_id)
       VALUES ($1::uuid, $2, $3::uuid, 900, 'calculation', 'authoritative', 'live', 'raw', 1, $4::uuid,
               $5::text, $5::text, $5::text, '{"posture":"resolved_v2","value":{}}'::jsonb, '{"tz":"x"}'::jsonb, '[]'::jsonb,
               '[]'::jsonb, '[]'::jsonb, '{"schemaVersion":1}'::jsonb, 'append', 'segment_authoritative',
               'completed', 'calculated', 'set_active', $6, 'normal', 480, 0, 0, $5::text, 'raw', $7)`,
      [id, org, recordId, uuid(), HEX_A, claimed, `raw-${RUN}`],
    )
    for (let i = 0; i < children; i += 1) {
      await client.query(
        `INSERT INTO attendance_record_segments
           (org_id, record_id, calculation_id, segment_index, expected_start_at, expected_end_at,
            work_minutes, late_minutes, early_leave_minutes, status, status_reasons,
            matched_evidence_refs, unmatched_evidence_refs)
         VALUES ($1, $2::uuid, $3::uuid, $4, '2026-03-02T01:00:00Z', '2026-03-02T09:00:00Z',
                 480, 0, 0, 'normal', '["within_window"]'::jsonb, '[]'::jsonb, '[]'::jsonb)`,
        [org, recordId, id, i],
      )
    }
  }

  async function rawInsertReviewWithOperation(client: PoolClient, org: string, recordId: string, operationId: string): Promise<void> {
    await client.query(
      `INSERT INTO attendance_record_calculations
         (id, org_id, attendance_record_id, version, calculation_kind, mode, entrypoint, engine_version,
          snapshot_schema_version, operation_id, semantic_input_fingerprint, provenance_fingerprint,
          source_definition_fingerprint, attribution_snapshot, context_snapshot, segment_snapshot,
          evidence_snapshot, approved_facts_snapshot, input_provenance, merge_policy, calculation_tier,
          outcome, outcome_reason_code, projection_effect, expected_segment_count, actor_id, correlation_id)
       VALUES ($1::uuid, $2, $3::uuid, 901, 'calculation', 'authoritative', 'live', 'raw', 1, $4::uuid,
               $5, $5, NULL, '{"posture":"unsupported","sourceSchemaVersion":1,"reason":"missing","sourceFingerprint":null}'::jsonb,
               NULL, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{"schemaVersion":1}'::jsonb, 'append',
               'segment_authoritative', 'review_required', 'ambiguous_segment_match', 'none', 0, 'raw', $6)`,
      [uuid(), org, recordId, operationId, HEX_A, `raw-${RUN}`],
    )
  }

  async function rawInsertReviewWithProjectedStatus(client: PoolClient, org: string, recordId: string): Promise<void> {
    await client.query(
      `INSERT INTO attendance_record_calculations
         (id, org_id, attendance_record_id, version, calculation_kind, mode, entrypoint, engine_version,
          snapshot_schema_version, operation_id, semantic_input_fingerprint, provenance_fingerprint,
          source_definition_fingerprint, attribution_snapshot, context_snapshot, segment_snapshot,
          evidence_snapshot, approved_facts_snapshot, input_provenance, merge_policy, calculation_tier,
          outcome, outcome_reason_code, projection_effect, expected_segment_count, projected_status, actor_id, correlation_id)
       VALUES ($1::uuid, $2, $3::uuid, 902, 'calculation', 'authoritative', 'live', 'raw', 1, $4::uuid,
               $5, $5, NULL, '{"posture":"unsupported","sourceSchemaVersion":1,"reason":"missing","sourceFingerprint":null}'::jsonb,
               NULL, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{"schemaVersion":1}'::jsonb, 'append',
               'segment_authoritative', 'review_required', 'ambiguous_segment_match', 'none', 0, 'normal', 'raw', $6)`,
      [uuid(), org, recordId, uuid(), HEX_A, `raw-${RUN}`],
    )
  }

  async function rawInsertReversalNoSupersedes(client: PoolClient, org: string, recordId: string): Promise<void> {
    await client.query(
      `INSERT INTO attendance_record_calculations
         (id, org_id, attendance_record_id, version, calculation_kind, mode, entrypoint, engine_version,
          snapshot_schema_version, operation_id, semantic_input_fingerprint, provenance_fingerprint,
          source_definition_fingerprint, attribution_snapshot, context_snapshot, segment_snapshot,
          evidence_snapshot, approved_facts_snapshot, input_provenance, merge_policy, calculation_tier,
          outcome, outcome_reason_code, projection_effect, expected_segment_count, projected_status,
          projected_work_minutes, projected_late_minutes, projected_early_leave_minutes, projected_daily_fingerprint, actor_id, correlation_id)
       VALUES ($1::uuid, $2, $3::uuid, 903, 'reversal', 'authoritative', 'import_rollback', 'raw', 1, $4::uuid,
               $5::text, $5::text, $5::text, '{"posture":"resolved_v2","value":{}}'::jsonb, '{"tz":"x"}'::jsonb, '[]'::jsonb,
               '[]'::jsonb, '[]'::jsonb, '{"schemaVersion":1}'::jsonb, 'reversal', 'segment_authoritative',
               'reversed', 'import_rollback_reversal', 'set_retired', 0, 'normal', 480, 0, 0, $5::text, 'raw', $6)`,
      [uuid(), org, recordId, uuid(), HEX_A, `raw-${RUN}`],
    )
  }

  async function rawInsertSupersedingBaseline(client: PoolClient, org: string, recordId: string, supersedes: string, version: number): Promise<void> {
    await client.query(
      `INSERT INTO attendance_record_calculations
         (id, org_id, attendance_record_id, version, calculation_kind, mode, entrypoint, engine_version,
          snapshot_schema_version, supersedes_calculation_id, operation_id, semantic_input_fingerprint,
          provenance_fingerprint, source_definition_fingerprint, attribution_snapshot, context_snapshot,
          segment_snapshot, evidence_snapshot, approved_facts_snapshot, input_provenance, merge_policy,
          calculation_tier, outcome, outcome_reason_code, projection_effect, expected_segment_count,
          projected_status, projected_work_minutes, projected_late_minutes, projected_early_leave_minutes,
          projected_daily_fingerprint, actor_id, correlation_id)
       VALUES ($1::uuid, $2, $3::uuid, $7, 'reversal', 'authoritative', 'import_rollback', 'raw', 1, $4::uuid, $8::uuid,
               $5::text, $5::text, $5::text, '{"posture":"resolved_v2","value":{}}'::jsonb, '{"tz":"x"}'::jsonb, '[]'::jsonb,
               '[]'::jsonb, '[]'::jsonb, '{"schemaVersion":1}'::jsonb, 'reversal', 'segment_authoritative',
               'reversed', 'import_rollback_reversal', 'set_retired', 0, 'normal', 480, 0, 0, $5::text, 'raw', $6)`,
      [uuid(), org, recordId, supersedes, HEX_A, `raw-${RUN}`, version, uuid()],
    )
  }
})
