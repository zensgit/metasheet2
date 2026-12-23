import { describe, expect, it, vi } from 'vitest'
import {
  createAttendanceRecordOperationBoundaryV1,
  type AttendanceRecordOperationPreparedV1,
} from '../w4c3c-record-operation-boundary'

describe('W4C-3c record operation boundary', () => {
  it('rolls back when prepareIdentity and prepare disagree on requireExactOrgKey', async () => {
    const actorId = '11111111-1111-4111-8111-111111111111'
    const prepared: AttendanceRecordOperationPreparedV1 = {
      orgId: 'abcdefab-0000-4000-8000-000000000001',
      actorId,
      actorPosture: 'attendance_admin',
      tokenSubjectUserId: actorId,
      subjectUserId: actorId,
      targetWorkDate: '2026-12-02',
      subjectScope: { kind: 'explicit_users', userIds: [actorId] },
      commandPayload: {
        recordId: '22222222-2222-4222-8222-222222222222',
        expectedCalculationId: null,
        expectedCalculationVersion: null,
        policy: 'frozen_prior',
      },
      state: null,
    }
    const adapter = {
      prepareIdentity: vi.fn(async () => ({ ...prepared, requireExactOrgKey: true as const })),
      prepare: vi.fn(async () => prepared),
      execute: vi.fn(async () => { throw new Error('Unexpected adapter execution') }),
    }
    const query = vi.fn(async (sql: string) => {
      if (sql.startsWith('SAVEPOINT ')) throw Object.assign(new Error('No open transaction'), { code: '25P01' })
      if (sql.startsWith('SELECT 1 FROM users ') || sql.startsWith('SELECT 1 FROM user_orgs ')) {
        return { rows: [{ '?column?': 1 }] }
      }
      return { rows: [] }
    })
    const boundary = createAttendanceRecordOperationBoundaryV1({
      adapters: { manual_edit: adapter, recompute: adapter, ops_retirement: adapter },
      acquireConnection: async () => ({ client: { query }, release() {} }),
    })

    await expect(boundary.execute({
      kind: 'recompute',
      operationId: '33333333-3333-4333-8333-333333333333',
      correlationId: 'exact-org-congruence',
      routeInput: {},
    })).rejects.toMatchObject({ code: 'W4C3C_RECORD_IDENTITY_CHANGED', httpStatus: 409 })
    expect(adapter.prepareIdentity).toHaveBeenCalledTimes(1)
    expect(adapter.prepare).toHaveBeenCalledTimes(1)
    expect(adapter.execute).not.toHaveBeenCalled()
    expect(query).toHaveBeenCalledWith('ROLLBACK', [])
  })
})
