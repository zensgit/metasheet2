import { describe, expect, it } from 'vitest'
import {
  attendanceRequestDecisionTimes,
  formatAttendanceDecisionInstant,
} from '../src/views/attendance/attendanceRequestDecisionTime'
import { formatAttendanceDateTime } from '../src/views/attendance/attendanceDateTimePresentation'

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

  it('a row cancelled before any decision shows only its cancellation time', () => {
    expect(attendanceRequestDecisionTimes({ status: 'cancelled', resolved_at: LATER, metadata: {} }))
      .toEqual([{ kind: 'cancelled', at: LATER }])
    expect(attendanceRequestDecisionTimes({ status: 'cancelled', resolved_at: LATER, metadata: null }))
      .toEqual([{ kind: 'cancelled', at: LATER }])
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

describe('formatAttendanceDecisionInstant — a decision time reads like the In/Out lines, plus its offset', () => {
  it('shows the same wall time as formatAttendanceDateTime for any input form, always labelled', () => {
    // A zone-less value is read as the In/Out lines read it (new Date), not printed unconverted.
    for (const value of ['2026-04-11T01:30:00', '2026-04-11T01:30:00Z', '2026-04-11T09:30:00+08:00']) {
      expect(formatAttendanceDecisionInstant(value, 'zh-CN', 'Asia/Shanghai'))
        .toBe(`${formatAttendanceDateTime(value, 'zh-CN', 'Asia/Shanghai')} (+08:00 · 北京)`)
    }
  })

  it('an unparsable value gives null', () => {
    expect(formatAttendanceDecisionInstant('not a date', 'zh-CN', 'Asia/Shanghai')).toBeNull()
  })
})
