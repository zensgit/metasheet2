import { describe, expect, it } from 'vitest'
import { presentRecordInstantClock, presentRecordReportCell, recordReportInstantParts } from '../src/views/attendance/recordReportPresentation'

describe('record report presentation', () => {
  it('formats an instant as HH:mm in the record timezone and leaves a missing zone alone', () => {
    expect(presentRecordInstantClock('2026-06-10T01:18:00.000Z', 'Asia/Shanghai')).toBe('09:18')
    expect(presentRecordInstantClock('2026-06-10T01:18:00.000Z', null)).toBeNull()
  })

  it('lists the instants a cell value holds, never a date alone', () => {
    expect(recordReportInstantParts('2026-12-13T01:00:00.000Z / 2026-12-13T10:00:00+09:00')).toEqual(['2026-12-13T01:00:00.000Z', '2026-12-13T10:00:00+09:00'])
    expect(recordReportInstantParts('2026-12-13')).toEqual([])
    expect(recordReportInstantParts('480')).toEqual([])
    expect(recordReportInstantParts(null)).toEqual([])
  })

  it('truncates a uuid and keeps the full value as the title', () => {
    const id = '00000000-0000-4000-8000-000000000abc'
    expect(presentRecordReportCell(id, null)).toEqual({ text: '00000000…', title: id })
    expect(presentRecordReportCell('--', 'Asia/Shanghai')).toEqual({ text: '--' })
  })
})