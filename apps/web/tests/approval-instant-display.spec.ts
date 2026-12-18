import { describe, expect, it } from 'vitest'
import { formatApprovalInstant } from '../src/approvals/instantDisplay'

// Every case that names a zone pins it through the helper's `timeZone` argument, so the expected
// strings hold on any host zone (dev machines at UTC+8, CI runners at UTC).
describe('formatApprovalInstant — approval times always say which zone they are shown in', () => {
  it('keeps the locale text and appends the offset of the zone it is shown in', () => {
    expect(formatApprovalInstant('2026-12-05T06:03:22Z', 'zh-CN', 'Asia/Shanghai')).toBe('2026/12/5 14:03:22 (GMT+8)')
    // en-US text is built from the pinned-zone toLocaleString itself: some ICU builds put a narrow
    // no-break space before AM/PM, which a hard-coded literal would trip over.
    const enText = new Date('2026-12-05T06:03:22Z').toLocaleString('en-US', { timeZone: 'Asia/Shanghai' })
    expect(enText).toMatch(/^12\/5\/2026, 2:03:22.PM$/)
    expect(formatApprovalInstant('2026-12-05T06:03:22Z', 'en-US', 'Asia/Shanghai')).toBe(`${enText} (GMT+8)`)
    expect(formatApprovalInstant('2026-12-05T06:03:22Z', 'zh-CN', 'Asia/Kolkata')).toBe('2026/12/5 11:33:22 (GMT+5:30)')
  })

  it('labels only a value that names its zone; a zone-less wall-clock reading keeps its time and gets no label', () => {
    // A minute-precision form range is stored as `YYYY-MM-DDTHH:mm:ss` with no zone. Labelling it with
    // the viewer's zone would tell a New York approver a Shanghai submitter meant 09:30 New York time.
    expect(formatApprovalInstant('2026-10-08T09:30:00', 'zh-CN', 'America/New_York')).toBe('2026/10/8 09:30:00')
    expect(formatApprovalInstant('2026-10-08T09:30:00', 'zh-CN')).toBe('2026/10/8 09:30:00')
    // A bare day keeps the pre-change rendering exactly.
    expect(formatApprovalInstant('2026-10-08', 'zh-CN')).toBe(new Date('2026-10-08').toLocaleString('zh-CN'))
    expect(formatApprovalInstant('2026-10-08', 'zh-CN')).not.toMatch(/GMT/)
    // Every way of naming the zone still gets the label.
    expect(formatApprovalInstant('2026-12-05 06:03:22+00', 'zh-CN', 'Asia/Shanghai')).toBe('2026/12/5 14:03:22 (GMT+8)')
    expect(formatApprovalInstant('2026-12-05T14:03:22.250+08:00', 'zh-CN', 'Asia/Shanghai')).toBe('2026/12/5 14:03:22 (GMT+8)')
    expect(formatApprovalInstant('Sat, 05 Dec 2026 06:03:22 GMT', 'zh-CN', 'Asia/Shanghai')).toBe('2026/12/5 14:03:22 (GMT+8)')
    expect(formatApprovalInstant(Date.UTC(2026, 11, 5, 6, 3, 22), 'zh-CN', 'Asia/Shanghai')).toBe('2026/12/5 14:03:22 (GMT+8)')
    expect(formatApprovalInstant(new Date(Date.UTC(2026, 11, 5, 6, 3, 22)), 'zh-CN', 'Asia/Shanghai')).toBe('2026/12/5 14:03:22 (GMT+8)')
  })

  it('takes the offset that applied at that instant (DST), not one offset for the whole page', () => {
    expect(formatApprovalInstant('2026-01-15T12:00:00Z', 'zh-CN', 'America/New_York')).toBe('2026/1/15 07:00:00 (GMT-5)')
    expect(formatApprovalInstant('2026-07-15T12:00:00Z', 'zh-CN', 'America/New_York')).toBe('2026/7/15 08:00:00 (GMT-4)')
  })

  it('inside a fall-back hour two instants an hour apart share a wall time and differ by the offset', () => {
    // New York 2026-11-01: 01:00-02:00 happens twice (EDT, then EST).
    expect(formatApprovalInstant('2026-11-01T05:30:00Z', 'zh-CN', 'America/New_York')).toBe('2026/11/1 01:30:00 (GMT-4)')
    expect(formatApprovalInstant('2026-11-01T06:30:00Z', 'zh-CN', 'America/New_York')).toBe('2026/11/1 01:30:00 (GMT-5)')
  })

  it('the same instant reads differently per zone, and the label is what tells the reader why', () => {
    const shanghai = formatApprovalInstant('2026-12-05T01:00:00.000Z', 'zh-CN', 'Asia/Shanghai')
    const utc = formatApprovalInstant('2026-12-05T01:00:00.000Z', 'zh-CN', 'UTC')
    expect(shanghai).toBe('2026/12/5 09:00:00 (GMT+8)')
    expect(utc).toMatch(/^2026\/12\/5 01:00:00 \(GMT(\+0)?\)$/)
    // Negative control: the pre-change rendering of the same two readings carries no zone at all.
    expect(new Date('2026-12-05T01:00:00.000Z').toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })).not.toMatch(/GMT/)
  })

  it('without a pinned zone it uses the host zone: old text first, then a zone label', () => {
    const value = '2026-10-08T02:30:00Z'
    const rendered = formatApprovalInstant(value, 'zh-CN')
    expect(rendered).not.toBeNull()
    expect(rendered!.startsWith(new Date(value).toLocaleString('zh-CN'))).toBe(true)
    expect(rendered).toMatch(/ \(GMT([+-]\d{1,2}(:\d{2})?)?\)$/)
  })

  it('accepts Date objects and offset strings for the same instant', () => {
    const fromDate = formatApprovalInstant(new Date('2026-12-05T06:03:22Z'), 'zh-CN', 'Asia/Shanghai')
    const fromOffset = formatApprovalInstant('2026-12-05T14:03:22+08:00', 'zh-CN', 'Asia/Shanghai')
    expect(fromDate).toBe('2026/12/5 14:03:22 (GMT+8)')
    expect(fromOffset).toBe(fromDate)
  })

  it('returns null for empty or unparsable input so callers keep their own placeholder', () => {
    expect(formatApprovalInstant(null, 'zh-CN')).toBeNull()
    expect(formatApprovalInstant(undefined, 'zh-CN')).toBeNull()
    expect(formatApprovalInstant('', 'zh-CN')).toBeNull()
    expect(formatApprovalInstant('not-a-date', 'zh-CN')).toBeNull()
  })

  it('an unknown zone name falls back to the host zone instead of throwing', () => {
    const value = '2026-10-08T02:30:00Z'
    const rendered = formatApprovalInstant(value, 'zh-CN', 'Not/AZone')
    expect(rendered!.startsWith(new Date(value).toLocaleString('zh-CN'))).toBe(true)
  })
})
