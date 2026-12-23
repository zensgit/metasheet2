import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { activatePeriodSummaryTargets, day, explicitTargets, foreign, missing, nextDay, org } from '../utils/attendance-report-period-summary-targets'
import type { Target } from '../utils/attendance-report-period-summary-targets'

type Fixture = Awaited<ReturnType<typeof activatePeriodSummaryTargets>>
function membershipRead(fixture: Fixture) {
  const reads = fixture.query.mock.calls.filter(([sql, binds]) =>
    sql.includes('FROM user_orgs uo') && Array.isArray(binds?.[1]))
  expect(reads).toHaveLength(1)
  return reads[0]
}

const empty = {
  ok: true,
  data: {
    synced: 0, rowsSynced: 0, patched: 0, repaired: 0, conflicts: 0, created: 0, skipped: 0,
    failed: 0, duplicateRowKeys: 0, usersScanned: 0, usersSynced: 0, usersFailed: 0, failedUsers: [],
    totalUsers: 0, page: 1, pageSize: 0, hasNextPage: false, userSelection: 'explicit',
    periodType: 'date_range', periodKey: 'range:' + day + ':' + day, cycleId: null, from: day, to: day,
  },
}

describe('P52128 enforced target membership', () => {
  let fixture: Fixture
  beforeAll(async () => { fixture = await activatePeriodSummaryTargets('enforce') })
  afterAll(async () => { await fixture.deactivate() })

  it('writes the SESS member with the name returned by the scoped read', async () => {
    const response = await fixture.sync({ userId: 'member-a' })
    expect(response.status).toBe(200)
    expect(response.body.data).toMatchObject({ rowsSynced: 1, usersScanned: 1, usersSynced: 1, created: 1, failedUsers: [] })
    expect(fixture.records.createRecord.mock.calls).toEqual([[{
      sheetId: org + ':attendance/period',
      data: expect.objectContaining({ org_id: org, user_id: 'member-a', employee_name: 'Org A Member', department: 'Org A Department' }),
    }]])
    const [sql, binds] = membershipRead(fixture)
    expect(sql).toMatch(/JOIN users u ON u\.id = uo\.user_id\b/i)
    expect(sql).toMatch(/uo\.user_id = ANY\(\$2::text\[\]\)/i)
    expect(binds).toEqual([org, ['member-a'], day, day])
    expect(fixture.query.mock.calls.filter(([statement]) => /FROM users\b/i.test(statement))).toEqual([])
  })

  it.each(['userId', 'userIds'] as const)('returns identical empty results for foreign and missing targets via %s', async key => {
    const target = (id: string): Target => key === 'userId' ? { userId: id } : { userIds: [id] }
    const other = await fixture.sync(target(foreign))
    const foreignQueries = [...fixture.query.mock.calls]
    const foreignWrites = [...fixture.records.createRecord.mock.calls, ...fixture.records.patchRecord.mock.calls]
    const foreignEvents = [...fixture.emit.mock.calls]
    const absent = await fixture.sync(target(missing))
    expect({ status: other.status, bytes: other.bytes }).toEqual({ status: absent.status, bytes: absent.bytes })
    expect(absent.status).toBe(200)
    expect(absent.body).toStrictEqual(empty)
    expect(foreignWrites).toEqual([])
    expect(foreignEvents).toHaveLength(1)
    const [[event, data]] = foreignEvents
    expect(event).toBe('attendance.report_period_summaries.synced')
    expect(data.userId).toBe(foreign)
    for (const attribute of ['Org B Member', foreign + '-username', foreign + '-department']) {
      expect(JSON.stringify(foreignEvents)).not.toContain(attribute)
      expect(JSON.stringify([other.body, foreignQueries, foreignWrites])).not.toContain(attribute)
    }
    expect([[event, { ...data, userId: missing }]]).toStrictEqual(fixture.emit.mock.calls)
    expect(foreignQueries.filter(([sql]) => /FROM users\b/i.test(sql))).toEqual([])
    expect(fixture.records.createRecord).not.toHaveBeenCalled()
    expect(fixture.records.patchRecord).not.toHaveBeenCalled()
  })

  it('writes the session-org department for a member of both orgs', async () => {
    const res = await fixture.sync({ userId: 'member-a', to: nextDay })
    expect(res).toMatchObject({ status: 200, body: { data: { created: 1 } } })
    expect(fixture.records.createRecord.mock.calls.map(([{ data }]) => data.department))
      .toEqual(['Org A Department'])
  })

  it('writes and counts only named SESS members in request order', async () => {
    const res = await fixture.sync({ userId: 'member-a2', userIds: [foreign, 'member-a', 'member-a2', missing, 'inactive-user'] })
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({
      totalUsers: 2, pageSize: 2, usersScanned: 2, usersSynced: 2, rowsSynced: 2, created: 2,
      failedUsers: [], failed: 0, skipped: 0, userSelection: 'explicit',
    })
    expect(fixture.records.createRecord.mock.calls.map(([{ data }]) => [data.user_id, data.employee_name]))
      .toEqual([['member-a2', 'Second Org A Member'], ['member-a', 'Org A Member']])
    expect(JSON.stringify(res.body)).not.toContain(foreign)
  })

  it.each([
    ['inactive-membership', /\buo\.is_active = true\b/i],
    ['inactive-user', /\bu\.is_active = true\b/i],
  ] as const)('excludes %s before writing', async (id, activePredicate) => {
    expect(await fixture.sync({ userId: id })).toMatchObject({ status: 200, body: empty })
    expect(membershipRead(fixture)[0]).toMatch(activePredicate)
    expect(fixture.records.createRecord).not.toHaveBeenCalled()
    expect(fixture.records.patchRecord).not.toHaveBeenCalled()
  })

  it('keeps a mixed-case UUID org distinct from its lowercase spelling', async () => {
    // Like AuthService, check the returned stored key even when the DB matches both spellings.
    const res = await fixture.sync({ userIds: ['lowercase-member', 'member-a'] }, { caseInsensitiveCollation: true })
    expect(res.body.data).toMatchObject({ created: 1, totalUsers: 1 })
    const [sql, binds] = membershipRead(fixture)
    expect(sql).toMatch(/\buo\.org_id = \$1\s+AND\b/i)
    expect(binds?.[0]).toBe(org)
    expect(fixture.records.createRecord.mock.calls.map(([{ data }]) => [data.org_id, data.user_id])).toEqual([[org, 'member-a']])
  })

  it('syncs an allUsers page of active members from SESS', async () => {
    const res = await fixture.sync({ allUsers: true, page: 2, pageSize: 1 })
    expect(res.body.data).toMatchObject({ totalUsers: 2, usersScanned: 1, created: 1, page: 2, pageSize: 1, userSelection: 'allUsers' })
    expect(fixture.records.createRecord.mock.calls.map(([{ data }]) => data.user_id)).toEqual(['member-a2'])
    const pageReads = fixture.query.mock.calls.filter(([sql, binds]) => sql.includes('FROM user_orgs uo') && !Array.isArray(binds?.[1]))
    expect(pageReads.map(([, binds]) => binds)).toEqual([[org], [org, 1, 1]])
    for (const [sql] of pageReads) {
      expect(sql).toMatch(/\buo\.org_id = \$1\s+AND uo\.is_active = true\s+AND u\.is_active = true\b/i)
    }
  })

  it('returns DB_NOT_READY if the allUsers page cannot check membership', async () => {
    const res = await fixture.sync({ allUsers: true }, { schemaMissing: true })
    expect(res).toMatchObject({ status: 503, body: { ok: false, error: { code: 'DB_NOT_READY' } } })
    expect(fixture.query.mock.calls.filter(([sql]) => sql.includes('attendance_current_records'))).toEqual([])
    expect(fixture.records.createRecord).not.toHaveBeenCalled()
    expect(fixture.records.patchRecord).not.toHaveBeenCalled()
  })

  it('omits a paged member whose membership ended before the employee read', async () => {
    fixture.query.mockResolvedValueOnce([{ total: 1 }]).mockResolvedValueOnce([{ user_id: 'inactive-membership' }])
    const res = await fixture.sync({ allUsers: true })
    expect(res).toMatchObject({ status: 200, body: { data: {
      totalUsers: 1, userSelection: 'allUsers', usersScanned: 0, usersSynced: 0, rowsSynced: 0,
      created: 0, skipped: 0, failed: 0, failedUsers: [],
    } } })
    expect(fixture.records.createRecord).not.toHaveBeenCalled()
    expect(fixture.records.patchRecord).not.toHaveBeenCalled()
  })
})

describe.each(['off', 'shadow'] as const)('P52128 legacy targets / %s', mode => {
  let fixture: Fixture
  beforeAll(async () => { fixture = await activatePeriodSummaryTargets(mode) })
  afterAll(async () => { await fixture.deactivate() })

  it('copies the other-org name via the original single-user SQL and writer', async () => {
    const res = await fixture.sync({ userId: foreign })
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ synced: 1, created: 1, usersScanned: 1, usersSynced: 1, skipped: 0, failedUsers: [] })
    expect(res.body.data).not.toHaveProperty('userSelection')
    expect(fixture.query.mock.calls.filter(([sql]) => sql.includes('user_orgs'))).toEqual([])
    const employeeReads = fixture.query.mock.calls.filter(([sql]) => sql.includes('FROM users u'))
    expect(employeeReads).toEqual([[expect.stringContaining('WHERE u.id = $1'), [foreign, org, day, day]]])
    expect(fixture.records.createRecord.mock.calls).toEqual([[{
      sheetId: org + ':attendance/period',
      data: expect.objectContaining({ org_id: org, user_id: foreign, employee_name: 'Org B Member' }),
    }]])
  })

  it('writes the unknown id itself as the legacy name', async () => {
    const res = await fixture.sync({ userIds: [missing] })
    expect(res.body.data).toMatchObject({ totalUsers: 1, userSelection: 'explicit', created: 1, skipped: 0, failedUsers: [] })
    expect(fixture.records.createRecord.mock.calls.map(([{ data }]) => data.employee_name)).toEqual([missing])
  })

  it.each([
    ['inactive-membership', 'Former Org A Member'],
    ['inactive-user', 'Inactive Org A Member'],
  ])('writes the global name for %s', async (userId, name) => {
    const res = await fixture.sync({ userId })
    expect(res).toMatchObject({ status: 200, body: { ok: true, data: { created: 1, skipped: 0, failed: 0, failedUsers: [] } } })
    expect(fixture.records.createRecord.mock.calls.map(([{ data }]) => data.employee_name)).toEqual([name])
  })

  it('keeps the org-scoped attendance-records fallback when membership tables are missing', async () => {
    const res = await fixture.sync({ allUsers: true, pageSize: 1 }, { schemaMissing: true })
    expect(res).toMatchObject({ status: 200, body: { data: { userSelection: 'attendanceRecordsFallback' } } })
    const reads = fixture.query.mock.calls.filter(([sql]) => sql.includes('FROM attendance_current_records'))
    expect(reads.map(([, binds]) => binds)).toEqual([[org, day, day], [org, day, day, 1, 0]])
    for (const [sql] of reads) expect(sql).toContain('WHERE org_id = $1 AND work_date BETWEEN $2 AND $3')
  })
})

const oracle: {
  base: string
  cases: Record<string, { status: number; bytes: string; headers: Record<string, unknown>; calls: number[] }>
  calls: unknown[][]
} = JSON.parse(readFileSync(resolve(__dirname, '../fixtures/attendance/report-period-summary-targets-aoi2.json'), 'utf8'))

describe.each(['off', 'shadow'] as const)('P52128 explicit-id AOI-2 oracle / %s', mode => {
  let fixture: Fixture
  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(day + 'T03:04:05.000Z'))
    fixture = await activatePeriodSummaryTargets(mode)
  })
  afterAll(async () => {
    await fixture.deactivate()
    vi.useRealTimers()
  })

  it('uses all cases captured from the frozen AOI-2 base', () => {
    expect(oracle.base).toBe('cf08f704945c392f808fe41e1b308c1c2128a2bd')
    expect(Object.keys(oracle.cases)).toEqual(Object.keys(explicitTargets))
  })

  it.each(Object.entries(explicitTargets))('matches base bytes, SQL, binds and port calls for %s', async (key, target) => {
    const { status, bytes, headers, calls } = await fixture.sync(target)
    const expected = oracle.cases[key]
    expect({ status, bytes, headers, calls }).toStrictEqual({
      ...expected, calls: expected.calls.map(index => oracle.calls[index]),
    })
  })
})

describe('P52128 explicit-id AOI-2 oracle / enforce', () => {
  let fixture: Fixture
  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(day + 'T03:04:05.000Z'))
    fixture = await activatePeriodSummaryTargets('enforce')
  })
  afterAll(async () => {
    await fixture.deactivate()
    vi.useRealTimers()
  })

  it.each(['scalarMember', 'singletonArray', 'mixedList'] as const)('matches base member response bytes for %s', async key => {
    const { status, bytes, headers } = await fixture.sync(explicitTargets[key])
    const expected = oracle.cases[key]
    expect({ status, bytes, headers }).toStrictEqual({ status: expected.status, bytes: expected.bytes, headers: expected.headers })
  })
})
