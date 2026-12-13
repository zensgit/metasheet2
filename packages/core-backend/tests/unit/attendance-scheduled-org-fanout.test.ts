import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const plugin = require('../../../../plugins/plugin-attendance/index.cjs')
const sessionOrg = require('../../../../plugins/plugin-attendance/lib/attendance-session-org.cjs')
const autoWrite = 'attendance-auto-shift-auto-write'
const digest = 'attendance-report-digest'
const listSql = 'SELECT DISTINCT org_id FROM attendance_rules ORDER BY org_id'
const settingsSql = 'SELECT value FROM system_configs WHERE key = $1'
const runtimeFlags = ['ATTENDANCE_AUTO_SHIFT_MATCHING_ENABLED', 'ATTENDANCE_AUTO_SHIFT_AUTO_WRITE_ENABLED', 'ATTENDANCE_REPORT_DIGEST_ENABLED']
const jobNames = [autoWrite, digest] as const
type JobName = typeof jobNames[number]
type Job = { name: string; run(): Promise<unknown> }

async function register({ fanout, enforce, settingsEnabled = true, runtimeEnabled = true }: {
  fanout: boolean; enforce: boolean; settingsEnabled?: boolean; runtimeEnabled?: boolean
}) {
  vi.stubEnv('ATTENDANCE_JOB_ORG_FANOUT_V1', String(fanout))
  vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', String(enforce))
  if (enforce) vi.spyOn(sessionOrg, 'ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE', 'get').mockReturnValue(true)
  for (const flag of runtimeFlags) vi.stubEnv(flag, String(runtimeEnabled))
  const settings = {
    autoShiftMatching: { enabled: settingsEnabled, mode: 'auto', autoWrite: { enabled: true } },
    attendanceReportDigestPolicy: { enabled: settingsEnabled, timezone: 'UTC', channel: 'email_smtp',
      cadences: { daily: { enabled: true, sendAt: '00:00', recipients: ['self'] } } },
  }
  const state: { orgs: string[]; failOrg: string; failList: boolean; onList?: () => void } = {
    orgs: ['org-a', 'org-b'], failOrg: '', failList: false,
  }
  const seen: Record<JobName, unknown[]> = { [autoWrite]: [], [digest]: [] }
  const membership: unknown[] = []
  const digestInsert: { org: unknown; guarded: boolean }[] = []
  const query = vi.fn(async (sql: string, binds: unknown[] = []) => {
    if (sql.includes('FROM system_configs')) return [{ value: JSON.stringify(settings) }]
    if (sql === listSql) {
      if (state.failList) throw new Error(state.orgs[0])
      state.onList?.()
      return state.orgs.map(org_id => ({ org_id }))
    }
    if (sql.startsWith('INSERT INTO attendance_auto_shift_auto_write_runs') || sql.startsWith('SELECT pg_advisory_xact_lock')) {
      const isShift = sql.startsWith('INSERT')
      const org = binds[isShift ? 1 : 0]
      seen[isShift ? autoWrite : digest].push(org)
      if (org === state.failOrg) throw new Error(String(org))
      return isShift ? [{ id: binds[0] }] : []
    }
    if (sql.startsWith('SELECT DISTINCT m.user_id')) return [{ user_id: 'subject' }]
    if (sql.includes('FROM user_orgs uo') && Array.isArray(binds[1])) membership.push(binds[0])
    if (sql.startsWith('SELECT u.id') && sql.includes('FROM user_orgs')) return [{ id: 'subject' }]
    if (sql.includes('INSERT INTO attendance_notification_deliveries')) {
      digestInsert.push({ org: binds[0], guarded: sql.startsWith('WITH active_members AS') })
      return [{ created: true }]
    }
    return []
  })
  const db = { query, transaction: (work: (tx: { query: typeof query }) => Promise<unknown>) => work({ query }) }
  const jobs = new Map<string, Job>()
  const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }
  plugin.resetAttendanceSettingsCacheForTests()
  await plugin.activate({
    api: { database: db, http: { addRoute: vi.fn() }, events: { emit: vi.fn() } },
    services: { attendanceScheduler: { registerJob: (job: Job) => {
      jobs.set(job.name, job)
      return () => jobs.delete(job.name)
    } } },
    logger,
  })
  query.mockClear()
  logger.info.mockClear()
  logger.warn.mockClear()
  async function tick(jobName: JobName) {
    const job = jobs.get(jobName)
    if (!job) throw new Error('Missing scheduled job')
    // Even if a caller supplies a request, a scheduled tick must never read from it.
    const request = new Proxy({}, { get() { throw new Error('Tick read the request') } })
    return Reflect.apply(job.run, job, [request])
  }
  return { state, tick, query, seen, membership, digestInsert, logger }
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

describe.each(jobNames)('AOI-4 registered %s', job => {
  it('passes exactly the baseline arguments and returns the single-org result with fan-out off', async () => {
    const emitEvent = vi.fn()
    const logger = { warn: vi.fn() }
    const db = { query: vi.fn() }
    const result = { ran: true }
    const runOnce = vi.fn().mockResolvedValue(result)
    const registered = plugin.__attendanceAutoShiftForTests.createAttendanceScheduledOrgJob(job, runOnce, {
      db, logger, emitEvent, fanout: false, enforceSessionOrg: false,
    })
    expect(await registered.run()).toBe(result)
    expect(runOnce.mock.calls).toStrictEqual([[db, { logger, emitEvent, enforceSessionOrg: false }]])
    expect(db.query).not.toHaveBeenCalled()
  })

  it.each([false, true])('runs only the default org with fan-out off and enforce=%s', async enforce => {
    const world = await register({ fanout: false, enforce })
    vi.stubEnv('ATTENDANCE_JOB_ORG_FANOUT_V1', 'true')
    expect(await world.tick(job)).toMatchObject({ ran: true })
    expect(world.seen[job]).toEqual(['default'])
    expect(world.query.mock.calls.filter(([sql]) => sql === listSql)).toEqual([])
    expect(world.logger.info).not.toHaveBeenCalled()
  })

  it.each([false, true])('reads the database list each tick and forwards activation-time enforce=%s', async enforce => {
    const world = await register({ fanout: true, enforce })
    vi.stubEnv('ATTENDANCE_JOB_ORG_FANOUT_V1', 'false')
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', String(!enforce))
    await world.tick(job)
    world.state.orgs = []
    await world.tick(job)
    expect(world.seen[job]).toEqual(['org-a', 'org-b', 'default'])
    expect(world.query.mock.calls.filter(([sql]) => sql === listSql)).toEqual([[listSql], [listSql]])
    if (job === autoWrite) {
      expect(world.membership).toEqual(enforce ? world.seen[job] : [])
    } else {
      expect(world.digestInsert).toEqual(world.seen[job].map(org => ({ org, guarded: enforce })))
    }
    expect(world.logger.info.mock.calls).toEqual([2, 1].map(count => [
      'Attendance scheduled job org fan-out', { job, totalOrgs: count, selectedOrgs: count, truncated: false },
    ]))
  })

  it('continues after the first org throws and reports capped coverage without tenant values', async () => {
    const world = await register({ fanout: true, enforce: false })
    world.state.orgs = ['org-a', 'org-b', 'org-c', 'org-d', 'org-e', 'org-f']
    world.state.failOrg = world.state.orgs[0]
    await world.tick(job)
    expect(world.seen[job]).toEqual(world.state.orgs.slice(0, 5))
    expect(world.logger.warn).toHaveBeenCalledWith('Attendance scheduled job org fan-out', {
      job, totalOrgs: 6, selectedOrgs: 5, truncated: true,
    })
    expect(world.logger.warn).toHaveBeenCalledWith('Attendance scheduled job failed for one org', { job })
    const logs = JSON.stringify([world.logger.info.mock.calls, world.logger.warn.mock.calls, world.logger.error.mock.calls])
    for (const org of world.state.orgs) expect(logs).not.toContain(org)
    world.state.orgs.pop()
    await world.tick(job)
    expect(world.logger.info).toHaveBeenCalledWith('Attendance scheduled job org fan-out', {
      job, totalOrgs: 5, selectedOrgs: 5, truncated: false,
    })
  })

  it('counts the default org only once when a blank key and default coexist at the cap', async () => {
    const world = await register({ fanout: true, enforce: false })
    world.state.orgs = ['', 'default', 'org-a', 'org-b', 'org-c', 'org-d']
    await world.tick(job)
    expect(world.seen[job]).toEqual(['default', 'org-a', 'org-b', 'org-c', 'org-d'])
    expect(world.logger.info).toHaveBeenCalledWith('Attendance scheduled job org fan-out', {
      job, totalOrgs: 5, selectedOrgs: 5, truncated: false,
    })
  })

  it('fails a list read without running an org or exposing database values to the scheduler', async () => {
    const world = await register({ fanout: true, enforce: false })
    world.state.failList = true
    await expect(world.tick(job)).rejects.toThrow(/^Attendance scheduled job org list unavailable$/)
    expect(world.seen[job]).toEqual([])
  })

  it.each([
    { settingsEnabled: false, runtimeEnabled: true },
    { settingsEnabled: true, runtimeEnabled: false },
  ])('skips discovery and coverage with settings=$settingsEnabled and runtime=$runtimeEnabled', async gates => {
    const world = await register({ fanout: true, enforce: false, ...gates })
    world.state.orgs = ['org-a', 'org-b', 'org-c', 'org-d', 'org-e', 'org-f']
    plugin.resetAttendanceSettingsCacheForTests()
    await world.tick(job)
    expect(world.seen[job]).toEqual([])
    expect(world.query.mock.calls).toEqual([[settingsSql, ['attendance.settings']]])
    expect(world.logger.info).not.toHaveBeenCalled()
    expect(world.logger.warn).not.toHaveBeenCalled()
  })

  it('reads settings before discovery and reuses the enabled configuration for every org in the tick', async () => {
    const world = await register({ fanout: true, enforce: false })
    plugin.resetAttendanceSettingsCacheForTests()
    world.state.onList = () => {
      for (const flag of runtimeFlags) vi.stubEnv(flag, 'false')
      plugin.resetAttendanceSettingsCacheForTests()
    }
    await world.tick(job)
    expect(world.seen[job]).toEqual(world.state.orgs)
    expect(world.query.mock.calls.filter(([sql]) => sql === settingsSql || sql === listSql)).toEqual([
      [settingsSql, ['attendance.settings']], [listSql],
    ])

    world.query.mockClear()
    await world.tick(job)
    expect(world.seen[job]).toEqual(world.state.orgs)
    expect(world.query.mock.calls).toEqual([[settingsSql, ['attendance.settings']]])
  })

  it('forwards all per-org log levels with values-free diagnostics', async () => {
    const levels = ['info', 'warn', 'error', 'debug'] as const
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
    const db = { query: vi.fn(async (sql: string) => sql === listSql ? [{ org_id: 'org-a' }] : []) }
    const runOnce = vi.fn(async (_db, options: { orgId: string; logger: typeof logger }) => {
      for (const level of levels) options.logger[level]('synthetic org diagnostic', { orgId: options.orgId })
    })
    plugin.resetAttendanceSettingsCacheForTests()
    const registered = plugin.__attendanceAutoShiftForTests.createAttendanceScheduledOrgJob(job, runOnce, {
      db, logger, fanout: true, enforceSessionOrg: false, resolveRunConfig: () => ({}),
    })
    await registered.run()
    expect(runOnce).toHaveBeenCalledOnce()
    for (const level of levels) {
      expect(logger[level].mock.calls.filter(([message]) => message !== 'Attendance scheduled job org fan-out')).toEqual([
        ['Attendance scheduled job diagnostic', { job }],
      ])
    }
  })
})
