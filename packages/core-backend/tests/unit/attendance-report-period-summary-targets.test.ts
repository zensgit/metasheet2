import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const pluginDir = resolve(__dirname, '../../../../plugins/plugin-attendance')
const route = '/api/attendance/report-period-summaries/sync'
const org = 'aBcdefab-0000-4000-8000-000000000001'
const day = '2026-12-02'
const missing = 'unknown-target'
const foreign = 'other-org-member'
const members = [
  { id: 'member-a', name: 'Org A Member', org, active: true, membershipActive: true },
  { id: 'member-a2', name: 'Second Org A Member', org, active: true, membershipActive: true },
  { id: foreign, name: 'Org B Member', org: 'org-b', active: true, membershipActive: true },
  { id: 'inactive-membership', name: 'Former Org A Member', org, active: true, membershipActive: false },
  { id: 'inactive-user', name: 'Inactive Org A Member', org, active: false, membershipActive: true },
  { id: 'lowercase-member', name: 'Lowercase Org Member', org: org.toLowerCase(), active: true, membershipActive: true },
]

type Data = Record<string, unknown>
type Handler = (req: unknown, res: unknown) => Promise<void>
type Target = { userId?: string; userIds?: string[]; allUsers?: boolean; page?: number; pageSize?: number }
type Mode = 'off' | 'shadow' | 'enforce'

async function activate(mode: Mode) {
  vi.stubEnv('RBAC_BYPASS', 'true')
  vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', mode === 'shadow' ? 'shadow' : '')
  vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', mode === 'enforce' ? 'true' : '')
  const sessionOrg = require(resolve(pluginDir, 'lib/attendance-session-org.cjs'))
  const buildComplete = sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE
  if (mode === 'enforce') sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
  const plugin = require(resolve(pluginDir, 'index.cjs'))
  let handler: Handler
  let schemaMissing = false
  let caseInsensitiveCollation = false
  const query = vi.fn(async (sql: string, binds: unknown[] = []) => {
    if (sql.includes('FROM user_orgs uo')) {
      if (schemaMissing) throw Object.assign(new Error('missing relation'), { code: '42P01' })
      const checksMembership = /\buo\.is_active = true\b/i.test(sql)
      const checksUser = /\bu\.is_active = true\b/i.test(sql)
      const active = members.filter(row => {
        const orgMatches = caseInsensitiveCollation
          ? row.org.toLowerCase() === String(binds[0]).toLowerCase()
          : row.org === binds[0]
        return orgMatches && (!checksMembership || row.membershipActive) && (!checksUser || row.active)
      })
      if (sql.includes('COUNT(*)')) return [{ total: active.length }]
      if (sql.includes('LIMIT $2 OFFSET $3')) {
        return active.slice(Number(binds[2]), Number(binds[2]) + Number(binds[1])).map(row => ({ user_id: row.id }))
      }
      return active.filter(row => Array.isArray(binds[1]) && binds[1].includes(row.id)).map(row => ({
        org_id: row.org, user_id: row.id, user_name: row.name, username: row.id + '-username',
        meta: { department: row.id + '-department' },
      }))
    }
    if (/FROM users\b/.test(sql)) {
      const user = members.find(row => row.id === binds[0])
      if (user) return [{ user_name: user.name, username: user.id + '-username', meta: { department: user.id + '-department' } }]
    }
    return []
  })
  const records = {
    queryRecords: vi.fn(async () => []),
    createRecord: vi.fn(async (_input: { sheetId: string; data: Data }) => ({})),
    patchRecord: vi.fn(async (_input: { sheetId: string; changes: Data }) => ({})),
  }
  await plugin.activate({
    api: {
      database: { query },
      http: { addRoute(method: string, path: string, registered: Handler) {
        if (method === 'POST' && path === route) handler = registered
      } },
      multitable: {
        provisioning: { ensureObject: ({ projectId }: { projectId: string }) => ({ baseId: projectId, sheet: { id: projectId + '/period' } }) },
        records,
      },
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  })
  return {
    query, records,
    async sync(target: Target, options: { schemaMissing?: boolean; caseInsensitiveCollation?: boolean } = {}) {
      schemaMissing = options.schemaMissing === true
      caseInsensitiveCollation = options.caseInsensitiveCollation === true
      query.mockClear()
      records.createRecord.mockClear()
      records.patchRecord.mockClear()
      const res = {
        statusCode: 200, bytes: '',
        status(code: number) { this.statusCode = code; return this },
        json(body: unknown) { this.bytes = JSON.stringify(body); return this },
      }
      await handler({
        user: { id: 'admin-a', orgId: org }, authenticatedTenantId: org, headers: {}, query: {},
        body: { from: day, to: day, ...target },
      }, res)
      return { status: res.statusCode, bytes: res.bytes, body: JSON.parse(res.bytes) }
    },
    membershipRead() {
      const reads = query.mock.calls.filter(([sql, binds]) => sql.includes('FROM user_orgs uo') && Array.isArray(binds?.[1]))
      expect(reads).toHaveLength(1)
      return reads[0]
    },
    async deactivate() {
      await plugin.deactivate()
      sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = buildComplete
      vi.unstubAllEnvs()
    },
  }
}

type Fixture = Awaited<ReturnType<typeof activate>>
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
  beforeAll(async () => { fixture = await activate('enforce') })
  afterAll(async () => { await fixture.deactivate() })

  it('writes the SESS member with the name returned by the scoped read', async () => {
    const response = await fixture.sync({ userId: 'member-a' })
    expect(response.status).toBe(200)
    expect(response.body.data).toMatchObject({ rowsSynced: 1, usersScanned: 1, usersSynced: 1, created: 1, failedUsers: [] })
    expect(fixture.records.createRecord.mock.calls).toEqual([[{
      sheetId: org + ':attendance/period',
      data: expect.objectContaining({ org_id: org, user_id: 'member-a', employee_name: 'Org A Member', department: 'member-a-department' }),
    }]])
    const [sql, binds] = fixture.membershipRead()
    expect(sql).toMatch(/JOIN users u ON u\.id = uo\.user_id\b/i)
    expect(sql).toMatch(/uo\.user_id = ANY\(\$2::text\[\]\)/i)
    expect(sql).toMatch(/ar\.org_id = uo\.org_id AND ar\.user_id = uo\.user_id/i)
    expect(binds).toEqual([org, ['member-a'], day, day])
    expect(fixture.query.mock.calls.filter(([statement]) => /FROM users\b/i.test(statement))).toEqual([])
  })

  it.each(['userId', 'userIds'] as const)('returns identical empty results for foreign and missing targets via %s', async key => {
    const target = (id: string): Target => key === 'userId' ? { userId: id } : { userIds: [id] }
    const other = await fixture.sync(target(foreign))
    const foreignQueries = [...fixture.query.mock.calls]
    const foreignWrites = [...fixture.records.createRecord.mock.calls, ...fixture.records.patchRecord.mock.calls]
    const absent = await fixture.sync(target(missing))
    expect({ status: other.status, bytes: other.bytes }).toEqual({ status: absent.status, bytes: absent.bytes })
    expect(absent.status).toBe(200)
    expect(absent.body).toStrictEqual(empty)
    expect(foreignWrites).toEqual([])
    const trace = JSON.stringify([other.body, foreignQueries, foreignWrites])
    for (const attribute of ['Org B Member', foreign + '-username', foreign + '-department']) {
      expect(trace).not.toContain(attribute)
    }
    expect(foreignQueries.filter(([sql]) => /FROM users\b/i.test(sql))).toEqual([])
    expect(fixture.records.createRecord).not.toHaveBeenCalled()
    expect(fixture.records.patchRecord).not.toHaveBeenCalled()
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
    expect(fixture.membershipRead()[0]).toMatch(activePredicate)
    expect(fixture.records.createRecord).not.toHaveBeenCalled()
    expect(fixture.records.patchRecord).not.toHaveBeenCalled()
  })

  it('keeps a mixed-case UUID org distinct from its lowercase spelling', async () => {
    // Like AuthService, check the returned stored key even when the DB matches both spellings.
    const res = await fixture.sync({ userIds: ['lowercase-member', 'member-a'] }, { caseInsensitiveCollation: true })
    expect(res.body.data).toMatchObject({ created: 1, totalUsers: 1 })
    const [sql, binds] = fixture.membershipRead()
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
  beforeAll(async () => { fixture = await activate(mode) })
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
