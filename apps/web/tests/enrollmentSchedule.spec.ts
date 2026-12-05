import { describe, expect, it, vi } from 'vitest'
import { enrollmentScheduleHref, readEnrollmentSchedule, loadEnrollmentSchedule } from '../src/views/attendance/enrollmentSchedule'

const shift = { id: 'shift-a', name: '早班', assignmentId: 'row-2', startDate: '2026-12-02' }
const group = { id: 'group-a', name: '生产组' }
const target = { mode: 'view' as const, userId: 'member', assignmentId: shift.assignmentId, date: shift.startDate }
const row = { assignment: { id: shift.assignmentId, userId: 'member', startDate: shift.startDate, publishStatus: 'published' }, shift: { name: shift.name } }
const queryOf = (path: string) => Object.fromEntries(new URL(path, 'http://localhost').searchParams)
describe('employee enrollment schedule receipt', () => {
  it('round-trips the committed assignment, including overlapping assignments and starts after the hire date', () => {
    expect(readEnrollmentSchedule(queryOf(enrollmentScheduleHref('member', { group, defaultShift: shift })))).toEqual(target)
    expect(readEnrollmentSchedule(queryOf(enrollmentScheduleHref('member', { group: null, defaultShift: shift })))).toEqual(target)
    expect(readEnrollmentSchedule(queryOf(enrollmentScheduleHref('member', { group, defaultShift: null })))).toEqual({ mode: 'plan', userId: 'member' })
    expect(enrollmentScheduleHref('member', { group: null, defaultShift: null })).toBe('')
    expect(enrollmentScheduleHref('member', { group, defaultShift: { ...shift, assignmentId: '' } })).toBe('')
    expect(readEnrollmentSchedule({ ...queryOf(enrollmentScheduleHref('member', { group, defaultShift: shift })), date: '' })).toBeNull()
  })
  it('reads a user-scoped published list through all required pages, never a write or an organization listing', async () => {
    const fetch = vi.fn(async (path: string) => {
      const q = queryOf(path)
      expect(q).toMatchObject({ userId: 'member', publishStatus: 'published', orgId: 'org' })
      return new Response(JSON.stringify({ ok: true, data: { total: 2, pageSize: 1, items: [q.page === '1' ? { ...row, assignment: { ...row.assignment, id: 'same-day-other' } } : row] } }))
    })
    expect(await loadEnrollmentSchedule(fetch, target, 'org', new AbortController().signal)).toEqual(row)
    expect(fetch).toHaveBeenCalledTimes(2)
    for (const args of fetch.mock.calls) expect((args as unknown[])[1]).not.toHaveProperty('method')
  })
  it('does not substitute another employee/date or draft and does not reframe a denied read as unassigned', async () => {
    for (const change of [{ userId: 'another' }, { startDate: '2026-12-01' }, { publishStatus: 'draft' }]) {
      const fetch = async () => new Response(JSON.stringify({ ok: true, data: { total: 1, items: [{ ...row, assignment: { ...row.assignment, ...change } }] } }))
      expect(await loadEnrollmentSchedule(fetch, target, undefined, new AbortController().signal)).toBeNull()
    }
    await expect(loadEnrollmentSchedule(async () => new Response(null, { status: 403 }), target, undefined, new AbortController().signal)).rejects.toThrow()
  })
})
