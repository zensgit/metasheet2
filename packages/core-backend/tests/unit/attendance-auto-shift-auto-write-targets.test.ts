import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const plugin = require('../../../../plugins/plugin-attendance/index.cjs') as {
  activate(context: unknown): Promise<void>
  deactivate(): Promise<void>
  resetAttendanceSettingsCacheForTests(): void
  __attendanceAutoShiftForTests: { runAttendanceAutoShiftAutoWriteOnce(db: unknown, options?: object): Promise<unknown> }
}
const sessionOrg = require('../../../../plugins/plugin-attendance/lib/attendance-session-org.cjs')
const runOnce = plugin.__attendanceAutoShiftForTests.runAttendanceAutoShiftAutoWriteOnce
const org = 'default'
const day = '2026-12-02'
const shift = {
  id: '22222222-2222-4222-8222-222222222222', org_id: org, name: 'Day shift', timezone: 'UTC',
  work_start_time: '09:00', work_end_time: '17:00',
}

const member = { userId: 'member', org, membershipActive: true, userActive: true }
const transferred = { ...member, userId: 'transferred', org: 'org-b' }
const outsiders = [
  { label: 'a transferred user', target: transferred },
  { label: 'an inactive membership', target: { ...member, userId: 'inactive-membership', membershipActive: false } },
  { label: 'an inactive user', target: { ...member, userId: 'inactive-user', userActive: false } },
  { label: 'a case-variant org key', target: { ...member, userId: 'case-variant', org: 'Default' } },
]
type Target = typeof member
type Call = { sql: string; binds: unknown[]; inTransaction: boolean }
type Job = { name: string; run: () => Promise<{ runId: string }> }

// Exact query submitted by the off-mode runner at 7884a8f7f.
const legacyTargetSql = `SELECT DISTINCT m.user_id
       FROM attendance_group_members m
       JOIN attendance_groups g
         ON g.id = m.group_id
        AND g.org_id = m.org_id
      WHERE m.org_id = $1
        AND m.user_id IS NOT NULL
        AND g.attendance_type = 'scheduled_shift'
      ORDER BY m.user_id ASC`

async function registerJob(targets: Target[], { enforce = true, shadow = false, deactivateOnApply = false } = {}) {
  const roster = targets.map(target => ({ ...target }))
  const jobs = new Map<string, Job>()
  const calls: Call[] = []
  const emit = vi.fn()
  const assignments: Record<string, unknown>[] = []
  const settings = {
    autoShiftMatching: { enabled: true, mode: 'auto', autoWrite: { enabled: true, lookaheadDays: 1 } },
    shiftCompliance: { enforcement: 'block', dailyMaxMinutes: 600 },
  }

  async function query(sql: string, binds: unknown[] = [], inTransaction = false): Promise<Record<string, unknown>[]> {
    calls.push({ sql, binds, inTransaction })
    if (sql.includes('FROM system_configs')) return [{ value: JSON.stringify(settings) }]
    if (sql.startsWith('INSERT INTO attendance_auto_shift_auto_write_runs')) return [{ id: binds[0] }]
    if (sql.startsWith('SELECT DISTINCT m.user_id') && binds[0] === org) {
      // Every fixture target has a stale or current scheduled_shift group row in the job org.
      return roster.map(({ userId }) => ({ user_id: userId })).sort((a, b) => a.user_id.localeCompare(b.user_id))
    }
    if (sql.includes('FROM user_orgs uo') && Array.isArray(binds[1])) {
      const [requestedOrg, ids] = binds as [string, string[]]
      // Honour the predicates actually present in the resolver's query.
      const exact = sql.includes('uo.org_id = $1')
      return roster.filter(target =>
        ids.includes(target.userId) && (exact ? target.org === requestedOrg : target.org.toLowerCase() === requestedOrg.toLowerCase())
        && (!sql.includes('uo.is_active = true') || target.membershipActive)
        && (!sql.includes('u.is_active = true') || target.userActive),
      ).map(target => ({ user_id: target.userId }))
    }
    if (sql.includes('FROM attendance_scheduler_scopes') && binds[0] === org) {
      return [{ org_id: org, subject_type: 'role_tag', subject_ref: binds[1], actions: ['dispatch'],
        scope: { userIds: roster.map(target => target.userId) }, is_active: true }]
    }
    if (sql.includes('SELECT g.attendance_type') && binds[0] === org && roster.some(t => t.userId === binds[1])) {
      return [{ attendance_type: 'scheduled_shift' }]
    }
    if (sql.includes('FROM attendance_events') && binds[0] === org && binds[2] === day && roster.some(t => t.userId === binds[1])) {
      return [
        { id: 'punch-in', event_type: 'check_in', occurred_at: day + 'T09:00:00Z' },
        { id: 'punch-out', event_type: 'check_out', occurred_at: day + 'T17:00:00Z' },
      ]
    }
    if (sql.includes('FROM attendance_shift_assignments a') && Array.isArray(binds[1])) {
      const [targetOrg, ids] = binds as [string, string[]]
      return assignments.filter(a => a.org_id === targetOrg && ids.includes(String(a.user_id))).map(a => ({
        ...a, shift_name: shift.name, shift_timezone: shift.timezone,
        shift_work_start_time: shift.work_start_time, shift_work_end_time: shift.work_end_time,
      }))
    }
    if (sql.includes('FROM attendance_shifts') && (binds[0] === org || (binds[0] === shift.id && binds[1] === org))) return [shift]
    if (sql.includes('FROM attendance_rules') && sql.includes('is_default=true')) return [{ id: 'rule' }]
    if (sql.startsWith('INSERT INTO attendance_shift_assignments')) {
      const [id, org_id, user_id, shift_id, start_date] = binds
      const assignment = { id, org_id, user_id, shift_id, start_date, end_date: start_date }
      assignments.push(assignment)
      return [assignment]
    }
    return []
  }

  const db = {
    query,
    transaction: (work: (tx: { query: typeof query }) => Promise<unknown>) => {
      if (deactivateOnApply) roster[0].membershipActive = false
      return work({ query: (sql, binds) => query(sql, binds, true) })
    },
  }
  vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', String(enforce))
  vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', shadow ? 'shadow' : 'off')
  vi.stubEnv('ATTENDANCE_AUTO_SHIFT_MATCHING_ENABLED', 'true')
  vi.stubEnv('ATTENDANCE_AUTO_SHIFT_AUTO_WRITE_ENABLED', 'true')
  vi.spyOn(sessionOrg, 'ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE', 'get').mockReturnValue(true)
  plugin.resetAttendanceSettingsCacheForTests()
  await plugin.activate({
    api: { database: db, http: { addRoute: vi.fn() }, events: { emit } },
    services: { attendanceScheduler: { registerJob: (job: Job) => {
      jobs.set(job.name, job)
      return () => jobs.delete(job.name)
    } } },
    logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
  })
  calls.length = 0
  emit.mockClear()
  const job = jobs.get('attendance-auto-shift-auto-write')
  if (!job) throw new Error('Auto-write job missing at registration')
  return {
    calls, assignments, emit, run: job.run,
    membershipReads: () => calls.filter(({ sql, binds }) => sql.includes('FROM user_orgs uo') && Array.isArray(binds[1])),
    items: () => calls.filter(({ sql }) => sql.startsWith('INSERT INTO attendance_auto_shift_auto_write_run_items'))
      .map(({ binds }) => binds.slice(1)),
  }
}
type World = Awaited<ReturnType<typeof registerJob>>

function expectCounts(world: World, run: { runId: string }, applied: number, skipped = 0) {
  const matched = applied + skipped
  expect(run).toEqual({ ran: true, runId: expect.any(String), status: 'succeeded', from: day, to: day,
    scannedCount: matched, candidateCount: matched, appliedCount: applied, skippedCount: skipped, errorCount: 0 })
  expect(world.calls.filter(({ sql }) => sql.startsWith('UPDATE attendance_auto_shift_auto_write_runs')).map(call => call.binds))
    .toEqual([[run.runId, 'succeeded', matched, matched, applied, skipped, 0, null]])
}

function expectOneAssignment(world: World, run: { runId: string }, userId: string) {
  expectCounts(world, run, 1)
  expect(world.assignments).toEqual([{ id: expect.any(String), org_id: org, user_id: userId, shift_id: shift.id,
    start_date: day, end_date: day }])
  const assignmentId = world.assignments[0].id
  expect(world.items()).toEqual([[run.runId, org, userId, day, shift.id, 'high', 'applied', null,
    assignmentId, '["punch-in","punch-out"]', null]])
  expect(world.emit.mock.calls).toEqual([['attendance.assignment.created', { orgId: org, assignmentId }]])
}

beforeEach(() => {
  vi.stubEnv('TZ', 'UTC')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-01T12:00:00Z'))
})
afterEach(async () => {
  await plugin.deactivate()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('AOI-3T scheduled auto-write', () => {
  it('applies one active member after checking membership at load, preview and locked apply', async () => {
    const world = await registerJob([member])
    expectOneAssignment(world, await world.run(), member.userId)
    expect(world.calls.filter(({ sql }) => sql.includes('JOIN attendance_rotation_rules r')).map(call => call.sql))
      .toEqual([expect.stringContaining('r.id = a.rotation_rule_id AND r.org_id = a.org_id')])
    expect(world.membershipReads().map(({ sql, binds, inTransaction }) => ({
      binds, inTransaction, locked: sql.includes('FOR SHARE OF uo, u'),
    }))).toEqual([false, false, true].map(locked => ({ binds: [org, [member.userId]], inTransaction: locked, locked })))
  })

  it.each(outsiders)('excludes $label before preview, run items, counts and events', async ({ target }) => {
    const world = await registerJob([target])
    const result = await world.run()
    expect(world.items()).toEqual([])
    expectCounts(world, result, 0)
    expect(world.assignments).toEqual([])
    expect(world.emit.mock.calls).toEqual([])
    expect(world.calls.filter(({ sql }) => sql.includes('SELECT g.attendance_type') || sql.includes('FROM attendance_events'))).toEqual([])
  })

  it('uses the registration-time enforce policy on a mixed group after the environment changes', async () => {
    const world = await registerJob([member, ...outsiders.map(({ target }) => target)])
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'false')
    expectOneAssignment(world, await world.run(), member.userId)
    expect(world.membershipReads().slice(1).map(({ binds }) => binds)).toEqual([
      [org, [member.userId]], [org, [member.userId]],
    ])
  })

  it('records the previewed candidate as skipped if membership is deactivated before the apply transaction', async () => {
    const world = await registerJob([member], { deactivateOnApply: true })
    const run = await world.run()
    expect(world.assignments).toEqual([])
    expect(world.items()).toEqual([[run.runId, org, member.userId, day, shift.id, 'high', 'skipped',
      'not_scheduled_shift_group', null, '["punch-in","punch-out"]', null]])
    expectCounts(world, run, 0, 1)
    expect(world.emit.mock.calls).toEqual([])
  })

  it.each(['off', 'shadow'])('uses the original target SQL and binds and applies a transferred user in %s', async mode => {
    const world = await registerJob([transferred], { enforce: false, shadow: mode === 'shadow' })
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'true')
    const run = await world.run()
    expectOneAssignment(world, run, transferred.userId)
    // Freeze the ordered SQL, binds, run result and events from 7884a8f7f.
    // Normalize the three generated UUIDs while preserving their relationships.
    const runItemId = world.calls.find(({ sql }) => sql.startsWith('INSERT INTO attendance_auto_shift_auto_write_run_items'))!.binds[0]
    const ids = [run.runId, world.assignments[0].id, runItemId]
    const bytes = JSON.stringify([world.calls, run, world.emit.mock.calls], (_key, value) => {
      const index = ids.indexOf(value)
      return index === -1 ? value : 'generated-' + index
    })
    expect(createHash('sha256').update(bytes).digest('hex')).toBe('84e082c8cb7cf3400ff12fdc2a2e445481f1c1717188de9b005cfd8dd6981dbe')
    expect(world.calls.filter(({ sql }) => sql.startsWith('SELECT DISTINCT m.user_id'))).toEqual([
      { sql: legacyTargetSql, binds: [org], inTransaction: false },
    ])
    expect(world.membershipReads()).toEqual([])
  })

  it.each([
    ['missing options', undefined], ['missing policy', {}], ['undefined', { enforceSessionOrg: undefined }],
    ['string', { enforceSessionOrg: 'true' }], ['number', { enforceSessionOrg: 1 }],
  ] as const)('refuses %s before claiming a run', async (_label, options) => {
    plugin.resetAttendanceSettingsCacheForTests()
    const db = { query: vi.fn() }
    await expect(runOnce(db, options)).rejects.toThrow(/explicit target membership policy/)
    expect(db.query).not.toHaveBeenCalled()
  })
})
