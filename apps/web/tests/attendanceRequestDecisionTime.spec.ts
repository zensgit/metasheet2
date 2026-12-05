import { describe, expect, it } from 'vitest'
import { attendanceRequestDecisionTimes } from '../src/views/attendance/attendanceRequestDecisionTime'

const DECIDED = '2026-12-05T02:00:00.000Z'
const LATER = '2026-12-07T09:30:00.000Z'

describe('attendanceRequestDecisionTimes — which decision time a request row shows', () => {
  it('a pending row shows none', () => {
    expect(attendanceRequestDecisionTimes({ status: 'pending', resolved_at: null, metadata: {} })).toEqual([])
  })

  it('approved / rejected rows prefer metadata.resolution.resolvedAt over the resolved_at column', () => {
    expect(attendanceRequestDecisionTimes({
      status: 'approved',
      resolved_at: LATER,
      metadata: { resolution: { status: 'approved', resolvedAt: DECIDED } },
    })).toEqual([{ kind: 'approved', at: DECIDED }])
    expect(attendanceRequestDecisionTimes({
      status: 'rejected',
      resolved_at: LATER,
      metadata: { resolution: { status: 'rejected', resolvedAt: DECIDED } },
    })).toEqual([{ kind: 'rejected', at: DECIDED }])
  })

  it('older rows without resolution metadata (and shift-swap counterparty rejections) fall back to resolved_at', () => {
    expect(attendanceRequestDecisionTimes({ status: 'approved', resolved_at: DECIDED, metadata: { minutes: 60 } }))
      .toEqual([{ kind: 'approved', at: DECIDED }])
    expect(attendanceRequestDecisionTimes({ status: 'REJECTED', resolved_at: DECIDED }))
      .toEqual([{ kind: 'rejected', at: DECIDED }])
  })

  it('a cancelled row without resolution metadata is withdrawn: it may have been pending or approved before #2058', () => {
    expect(attendanceRequestDecisionTimes({ status: 'cancelled', resolved_at: LATER, metadata: {} }))
      .toEqual([{ kind: 'withdrawn', at: LATER }])
    expect(attendanceRequestDecisionTimes({ status: 'cancelled', resolved_at: LATER, metadata: null }))
      .toEqual([{ kind: 'withdrawn', at: LATER }])
  })

  it('a row revoked after approval keeps the approval time and adds the revocation time', () => {
    // Cancelling overwrites resolved_at; the approval instant survives only in metadata.resolution.
    expect(attendanceRequestDecisionTimes({
      status: 'cancelled',
      resolved_at: LATER,
      metadata: { resolution: { action: 'approve', status: 'approved', resolvedAt: DECIDED } },
    })).toEqual([
      { kind: 'approved', at: DECIDED },
      { kind: 'revoked', at: LATER },
    ])
  })

  it('ignores missing, blank or unparsable instants instead of rendering them', () => {
    expect(attendanceRequestDecisionTimes({ status: 'approved', resolved_at: '', metadata: { resolution: { resolvedAt: 'soon' } } }))
      .toEqual([])
    expect(attendanceRequestDecisionTimes({ status: 'approved', metadata: null })).toEqual([])
    expect(attendanceRequestDecisionTimes({ status: 'approved', resolved_at: DECIDED, metadata: { resolution: [] } as never }))
      .toEqual([{ kind: 'approved', at: DECIDED }])
  })
})
