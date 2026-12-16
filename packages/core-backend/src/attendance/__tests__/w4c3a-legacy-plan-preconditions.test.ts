import { describe, expect, it, vi } from 'vitest'
import {
  computeLegacyImportRecordPreconditionFingerprintV1,
  LEGACY_IMPORT_MISSING_RECORD_PRECONDITION_FINGERPRINT_V1,
  type LegacyImportRecordWritePlanV1,
} from '../w4c3a-legacy-execution-plan'
import { lockAndRecheckAttendanceLegacyRecordPreconditionsV1 } from '../w4c3a-legacy-plan-preconditions'
import type { VerifiedAttendanceLegacyPlanV1 } from '../w4c3a-legacy-plan-worker'

const ORG_ID = 'org-a'
const USER_ID = 'user-a'
const RECORD_ID = '10000000-0000-4000-8000-000000000001'
const BATCH_ID = '10000000-0000-4000-8000-000000000002'
const WRITE_ID = '10000000-0000-4000-8000-000000000003'

const EXISTING_ROW = {
  id: RECORD_ID,
  org_id: ORG_ID,
  user_id: USER_ID,
  work_date: '2026-07-30',
  first_in_at: new Date('2026-07-30T01:00:00.000Z'),
  last_out_at: new Date('2026-07-30T09:00:00.000Z'),
  work_minutes: 480,
  late_minutes: 0,
  early_leave_minutes: 0,
  status: 'normal',
  is_workday: true,
  meta: { source: 'import' },
  source_batch_id: BATCH_ID,
  visibility_state: 'active',
  visibility_reason: 'active',
}

function existingWrite(
  overrides: Partial<LegacyImportRecordWritePlanV1> = {},
): LegacyImportRecordWritePlanV1 {
  const fingerprint = computeLegacyImportRecordPreconditionFingerprintV1({
    exists: true,
    id: RECORD_ID,
    orgId: ORG_ID,
    userId: USER_ID,
    workDate: '2026-07-30',
    firstInAt: '2026-07-30T01:00:00.000Z',
    lastOutAt: '2026-07-30T09:00:00.000Z',
    workMinutes: 480,
    lateMinutes: 0,
    earlyLeaveMinutes: 0,
    status: 'normal',
    isWorkday: true,
    meta: { source: 'import' },
    sourceBatchId: BATCH_ID,
  })
  return {
    recordWriteId: WRITE_ID,
    orgId: ORG_ID,
    userId: USER_ID,
    workDate: '2026-07-30',
    sourceOrdinals: [0],
    mergeMode: 'merge',
    firstInAt: null,
    lastOutAt: null,
    workMinutes: null,
    lateMinutes: null,
    earlyLeaveMinutes: null,
    status: null,
    isWorkday: null,
    timezone: 'Asia/Taipei',
    targetRevision: 4,
    existingRecordPreconditionFingerprint: fingerprint,
    expectedSourceOwnership: BATCH_ID,
    recordId: RECORD_ID,
    compatibilityMetadata: {},
    policySnapshot: {},
    profileSnapshot: {},
    multiPunchSnapshot: {},
    attributionSnapshot: {},
    sourceBatchId: BATCH_ID,
    resultSlots: {},
    ...overrides,
  }
}

function missingWrite(
  overrides: Partial<LegacyImportRecordWritePlanV1> = {},
): LegacyImportRecordWritePlanV1 {
  return existingWrite({
    targetRevision: 0,
    existingRecordPreconditionFingerprint:
      LEGACY_IMPORT_MISSING_RECORD_PRECONDITION_FINGERPRINT_V1,
    expectedSourceOwnership: null,
    recordId: '10000000-0000-4000-8000-000000000004',
    ...overrides,
  })
}

function plan(
  recordWrites: readonly LegacyImportRecordWritePlanV1[],
): VerifiedAttendanceLegacyPlanV1 {
  return {
    manifest: {},
    chunks: [],
    items: [],
    recordWrites,
    groupEffects: [],
  } as unknown as VerifiedAttendanceLegacyPlanV1
}

function queryStub(rowsByCall: Array<Array<Record<string, unknown>>>) {
  const query = vi.fn(async () => ({ rows: rowsByCall.shift() ?? [] }))
  return { query }
}

const COMPANION_TABLE = 'attendance_timezone_context_companions'

function existingTarget(index: number, timezone = 'Asia/Taipei') {
  const recordId = `20000000-0000-4000-8000-00000000000${index}`
  const userId = `user-${index}`
  const row = { ...EXISTING_ROW, id: recordId, user_id: userId }
  const write = existingWrite({
    recordWriteId: `30000000-0000-4000-8000-00000000000${index}`,
    userId,
    recordId,
    timezone,
    existingRecordPreconditionFingerprint:
      computeLegacyImportRecordPreconditionFingerprintV1({
        exists: true,
        id: recordId,
        orgId: ORG_ID,
        userId,
        workDate: '2026-07-30',
        firstInAt: '2026-07-30T01:00:00.000Z',
        lastOutAt: '2026-07-30T09:00:00.000Z',
        workMinutes: 480,
        lateMinutes: 0,
        earlyLeaveMinutes: 0,
        status: 'normal',
        isWorkday: true,
        meta: { source: 'import' },
        sourceBatchId: BATCH_ID,
      }),
  })
  return { row, write }
}

function sqlOf(db: ReturnType<typeof queryStub>, call: number): string {
  return String(db.query.mock.calls[call]?.[0])
}

function companionCalls(db: ReturnType<typeof queryStub>): number[] {
  return db.query.mock.calls.flatMap((call, index) =>
    String(call[0]).includes(COMPANION_TABLE) ? [index] : [],
  )
}

describe('lockAndRecheckAttendanceLegacyRecordPreconditionsV1', () => {
  it('locks an existing record before its revision and checks the full fingerprint', async () => {
    const db = queryStub([[EXISTING_ROW], [{ revision: '4' }]])
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        db,
        plan([existingWrite()]),
      ),
    ).resolves.toBe(true)

    expect(String(db.query.mock.calls[0]?.[0])).toContain(
      'FROM attendance_records',
    )
    expect(String(db.query.mock.calls[0]?.[0])).toContain('FOR UPDATE')
    expect(String(db.query.mock.calls[1]?.[0])).toContain(
      'FROM attendance_record_target_revisions',
    )
  })

  it('locks a missing target revision before rechecking absence', async () => {
    const db = queryStub([[{ revision: '0' }], []])
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        db,
        plan([missingWrite()]),
      ),
    ).resolves.toBe(true)

    expect(String(db.query.mock.calls[0]?.[0])).toContain(
      'FROM attendance_record_target_revisions',
    )
    expect(String(db.query.mock.calls[1]?.[0])).toContain(
      'FROM attendance_records',
    )
    expect(String(db.query.mock.calls[1]?.[0])).not.toContain('FOR UPDATE')
  })

  it('fails closed when a frozen-existing row disappears before revision access', async () => {
    const db = queryStub([[]])
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        db,
        plan([existingWrite()]),
      ),
    ).resolves.toBe(false)
    expect(db.query).toHaveBeenCalledTimes(1)
  })

  it('operator-retired import target fails before revision/effect SQL', async () => {
    const db = queryStub([[
      {
        ...EXISTING_ROW,
        visibility_state: 'retired',
        visibility_reason: 'operator_retirement',
      },
    ]])
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        db,
        plan([existingWrite()]),
      ),
    ).rejects.toMatchObject({ code: 'ATTENDANCE_RECORD_OPERATOR_RETIRED' })
    expect(db.query).toHaveBeenCalledTimes(1)
    expect(String(db.query.mock.calls[0]?.[0])).toContain('FOR UPDATE')
  })

  it('fails closed when a frozen-missing row appears after its revision lock', async () => {
    const db = queryStub([[{ revision: '0' }], [{ present: 1 }]])
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        db,
        plan([missingWrite()]),
      ),
    ).resolves.toBe(false)
  })

  it('rejects revision, fingerprint, and source-ownership drift', async () => {
    const revisionDrift = queryStub([[EXISTING_ROW], [{ revision: '5' }]])
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        revisionDrift,
        plan([existingWrite()]),
      ),
    ).resolves.toBe(false)

    const fingerprintDrift = queryStub([
      [{ ...EXISTING_ROW, work_minutes: 481 }],
      [{ revision: '4' }],
    ])
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        fingerprintDrift,
        plan([existingWrite()]),
      ),
    ).resolves.toBe(false)

    const ownershipDrift = queryStub([
      [{ ...EXISTING_ROW, source_batch_id: null }],
      [{ revision: '4' }],
    ])
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        ownershipDrift,
        plan([existingWrite()]),
      ),
    ).resolves.toBe(false)
  })

  it('propagates SQL errors for the governing transaction retry', async () => {
    const serialization = Object.assign(new Error('serialization failure'), {
      code: '40001',
    })
    const db = {
      query: vi.fn(async () => {
        throw serialization
      }),
    }

    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        db,
        plan([missingWrite()]),
      ),
    ).rejects.toBe(serialization)
  })
})

describe('lockAndRecheckAttendanceLegacyRecordPreconditionsV1 frozen timezone companions', () => {
  it('accepts an existing write whose zone equals its companion zone', async () => {
    const db = queryStub([
      [EXISTING_ROW],
      [{ revision: '4' }],
      [{ record_id: RECORD_ID, timezone: 'Asia/Taipei' }],
    ])
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        db,
        plan([existingWrite()]),
      ),
    ).resolves.toBe(true)
    expect(db.query).toHaveBeenCalledTimes(3)
    expect(sqlOf(db, 2)).toContain(`FROM ${COMPANION_TABLE}`)
    expect(sqlOf(db, 2)).toContain('record_id = ANY($2::uuid[])')
    expect(db.query.mock.calls[2]?.[1]).toEqual([ORG_ID, [RECORD_ID]])
  })

  it('refuses an existing write whose zone differs from its companion zone', async () => {
    const db = queryStub([
      [EXISTING_ROW],
      [{ revision: '4' }],
      [{ record_id: RECORD_ID, timezone: 'UTC' }],
    ])
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        db,
        plan([existingWrite()]),
      ),
    ).resolves.toBe(false)
    expect(companionCalls(db)).toEqual([2])
  })

  it('accepts an existing write that has no companion', async () => {
    const db = queryStub([[EXISTING_ROW], [{ revision: '4' }], []])
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        db,
        plan([existingWrite()]),
      ),
    ).resolves.toBe(true)
    expect(companionCalls(db)).toEqual([2])
  })

  it('refuses the plan when one of several existing writes differs, in one batched read', async () => {
    const first = existingTarget(1)
    const second = existingTarget(2)
    const db = queryStub([
      [first.row],
      [{ revision: '4' }],
      [second.row],
      [{ revision: '4' }],
      [
        { record_id: first.write.recordId, timezone: 'Asia/Taipei' },
        { record_id: second.write.recordId, timezone: 'UTC' },
      ],
    ])
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        db,
        plan([first.write, second.write]),
      ),
    ).resolves.toBe(false)
    expect(companionCalls(db)).toEqual([4])
    expect(db.query.mock.calls[4]?.[1]).toEqual([
      ORG_ID,
      [first.write.recordId, second.write.recordId],
    ])
  })

  it('compares each existing write with its own companion zone', async () => {
    const taipei = existingTarget(1, 'Asia/Taipei')
    const tokyo = existingTarget(2, 'Asia/Tokyo')
    const db = queryStub([
      [taipei.row],
      [{ revision: '4' }],
      [tokyo.row],
      [{ revision: '4' }],
      // Row order is not plan order: each row is matched by record id.
      [
        { record_id: tokyo.write.recordId, timezone: 'Asia/Tokyo' },
        { record_id: taipei.write.recordId, timezone: 'Asia/Taipei' },
      ],
    ])
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        db,
        plan([taipei.write, tokyo.write]),
      ),
    ).resolves.toBe(true)
    expect(companionCalls(db)).toEqual([4])
  })

  it('refuses the plan when only the first of several existing writes differs', async () => {
    const differing = existingTarget(1, 'Asia/Taipei')
    const matching = existingTarget(2, 'Asia/Tokyo')
    const db = queryStub([
      [differing.row],
      [{ revision: '4' }],
      [matching.row],
      [{ revision: '4' }],
      [
        { record_id: differing.write.recordId, timezone: 'UTC' },
        { record_id: matching.write.recordId, timezone: 'Asia/Tokyo' },
      ],
    ])
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        db,
        plan([differing.write, matching.write]),
      ),
    ).resolves.toBe(false)
    expect(companionCalls(db)).toEqual([4])
  })

  it('does not read companions for missing-record writes', async () => {
    const missingOnly = queryStub([[{ revision: '0' }], []])
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        missingOnly,
        plan([missingWrite()]),
      ),
    ).resolves.toBe(true)
    expect(missingOnly.query).toHaveBeenCalledTimes(2)
    expect(companionCalls(missingOnly)).toEqual([])

    const empty = queryStub([])
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(empty, plan([])),
    ).resolves.toBe(true)
    expect(empty.query).not.toHaveBeenCalled()

    const mixed = queryStub([
      [EXISTING_ROW],
      [{ revision: '4' }],
      [{ revision: '0' }],
      [],
      [],
    ])
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        mixed,
        plan([existingWrite(), missingWrite()]),
      ),
    ).resolves.toBe(true)
    expect(companionCalls(mixed)).toEqual([4])
    expect(mixed.query.mock.calls[4]?.[1]).toEqual([ORG_ID, [RECORD_ID]])
  })

  it('reads companions only after every record and revision lock', async () => {
    const first = existingTarget(1)
    const second = existingTarget(2)
    const db = queryStub([
      [first.row],
      [{ revision: '4' }],
      [{ revision: '0' }],
      [],
      [second.row],
      [{ revision: '4' }],
      [{ record_id: second.write.recordId, timezone: 'Asia/Taipei' }],
    ])
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        db,
        plan([first.write, missingWrite(), second.write]),
      ),
    ).resolves.toBe(true)
    expect(db.query).toHaveBeenCalledTimes(7)
    expect(companionCalls(db)).toEqual([6])
    expect(sqlOf(db, 0)).toContain('FOR UPDATE')
    expect(sqlOf(db, 1)).toContain('FROM attendance_record_target_revisions')
    expect(sqlOf(db, 2)).toContain('FROM attendance_record_target_revisions')
    expect(sqlOf(db, 4)).toContain('FOR UPDATE')
    expect(sqlOf(db, 5)).toContain('FROM attendance_record_target_revisions')
    expect(db.query.mock.calls[6]?.[1]).toEqual([
      ORG_ID,
      [first.write.recordId, second.write.recordId],
    ])
  })

  it('does not read companions once a record recheck has failed', async () => {
    const first = existingTarget(1)
    const second = existingTarget(2)
    const db = queryStub([
      [first.row],
      [{ revision: '4' }],
      [second.row],
      [{ revision: '5' }],
    ])
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        db,
        plan([first.write, second.write]),
      ),
    ).resolves.toBe(false)
    expect(db.query).toHaveBeenCalledTimes(4)
    expect(companionCalls(db)).toEqual([])
  })

  it('refuses writes that span two orgs without reading companions', async () => {
    const first = existingTarget(1)
    const second = existingTarget(2)
    const db = queryStub([
      [first.row],
      [{ revision: '4' }],
      [{ ...second.row, org_id: 'org-b' }],
      [{ revision: '4' }],
    ])
    const otherOrgWrite = {
      ...second.write,
      orgId: 'org-b',
      existingRecordPreconditionFingerprint:
        computeLegacyImportRecordPreconditionFingerprintV1({
          exists: true,
          id: second.write.recordId,
          orgId: 'org-b',
          userId: second.write.userId,
          workDate: '2026-07-30',
          firstInAt: '2026-07-30T01:00:00.000Z',
          lastOutAt: '2026-07-30T09:00:00.000Z',
          workMinutes: 480,
          lateMinutes: 0,
          earlyLeaveMinutes: 0,
          status: 'normal',
          isWorkday: true,
          meta: { source: 'import' },
          sourceBatchId: BATCH_ID,
        }),
    }
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        db,
        plan([first.write, otherOrgWrite]),
      ),
    ).resolves.toBe(false)
    expect(db.query).toHaveBeenCalledTimes(4)
    expect(companionCalls(db)).toEqual([])
  })

  it('propagates a SQL error from the companion read for the governing retry', async () => {
    const serialization = Object.assign(new Error('serialization failure'), {
      code: '40001',
    })
    const rows: Array<Array<Record<string, unknown>>> = [
      [EXISTING_ROW],
      [{ revision: '4' }],
    ]
    const db = {
      query: vi.fn(async () => {
        const next = rows.shift()
        if (next === undefined) throw serialization
        return { rows: next }
      }),
    }
    await expect(
      lockAndRecheckAttendanceLegacyRecordPreconditionsV1(
        db,
        plan([existingWrite()]),
      ),
    ).rejects.toBe(serialization)
    expect(db.query).toHaveBeenCalledTimes(3)
    expect(String(db.query.mock.calls[2]?.[0])).toContain(COMPANION_TABLE)
  })
})
