import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const plugin = require('../../../../plugins/plugin-attendance/index.cjs') as {
  activate(context: unknown): Promise<void>
  deactivate(): Promise<void>
  resetAttendanceSettingsCacheForTests(): void
  __attendanceReportDigestForTests: { runAttendanceReportDigestOnce(db: unknown, options?: object): Promise<unknown> }
}
const sessionOrg = require('../../../../plugins/plugin-attendance/lib/attendance-session-org.cjs')
const org = 'default'
const member = { id: 'subject', org, membershipActive: true, userActive: true }
const manager = { ...member, id: 'manager' }
type Person = typeof member
type DigestSummary = { ran: boolean; cadences: { rowsCreated: number; rowsExisting: number }[] }
type Job = { name: string; run(): Promise<DigestSummary> }
type Query = (sql: string, values?: unknown[]) => Promise<Record<string, unknown>[]>

const otherPeople = [
  { ...member, id: 'moved', org: 'other-org' },
  { ...member, id: 'inactive-membership', membershipActive: false },
  { ...member, id: 'inactive-user', userActive: false },
  { ...member, id: 'case-variant', org: 'Default' },
]

// Model the SQL actually passed to the driver, including its membership predicates and bind positions.
async function register(people: Person[], enforce: boolean, afterScan?: (roster: Person[]) => void) {
  const roster = people.map(person => ({ ...person }))
  const jobs = new Map<string, Job>()
  const calls: { sql: string; values: unknown[] }[] = []
  const deliveries = new Map<string, { recipient: string; role: string; status: string; payload: string }>()
  const settings = { attendanceReportDigestPolicy: { enabled: true, channel: 'email_smtp',
    cadences: { daily: { enabled: true, sendAt: '00:00', recipients: ['self', 'owner', 'sub_owner'] } } } }

  const query: Query = async (sql, values = []) => {
    calls.push({ sql, values })
    const isMember = (person: Person) =>
      (sql.includes('uo.org_id = $1') ? person.org === values[0] : person.org.toLowerCase() === String(values[0]).toLowerCase())
      && (!sql.includes('uo.is_active = true') || person.membershipActive)
      && (!sql.includes('u.is_active = true') || person.userActive)
    if (sql.includes('FROM system_configs')) return [{ value: JSON.stringify(settings) }]
    if (sql.startsWith('SELECT u.id') && sql.includes('FROM user_orgs')) {
      const subjects = roster.filter(isMember).map(({ id }) => ({ id }))
      afterScan?.(roster)
      return subjects
    }
    if (sql.includes('FROM attendance_current_records')) {
      return [{ total_days: 1, total_minutes: values[0] === member.id ? 32 : 17 }]
    }
    if (sql.includes('SELECT DISTINCT mgr.user_id')) {
      if (values[0] !== org || values[1] !== member.id) return []
      return roster.filter(person => person.id !== member.id && person.userActive).map(({ id }) => ({ user_id: id }))
    }
    if (sql.includes('INSERT INTO attendance_notification_deliveries')) {
      const [,,,, recipient, role,, payload, subject] = values.map(String)
      const guarded = sql.startsWith('WITH active_members AS')
      if (guarded) {
        const activeIds = roster.filter(isMember).map(person => person.id)
        if (sql.includes('WHERE user_id = $5') && !activeIds.includes(recipient)) return []
        if (sql.includes('WHERE user_id = $9') && !activeIds.includes(subject)) return []
      }
      const key = String(values[3])
      const created = !deliveries.has(key)
      if (created) deliveries.set(key, { recipient, role, status: sql.includes("'pending'") ? 'pending' : 'skipped', payload })
      return guarded ? [{ created }] : (created ? [{ id: key }] : [])
    }
    return []
  }
  const db = { query, transaction: (fn: (tx: { query: Query }) => Promise<unknown>) => fn({ query }) }
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-01T12:00:00Z'))
  vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', String(enforce))
  vi.stubEnv('ATTENDANCE_REPORT_DIGEST_ENABLED', 'true')
  vi.spyOn(sessionOrg, 'ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE', 'get').mockReturnValue(true)
  plugin.resetAttendanceSettingsCacheForTests()
  await plugin.activate({
    api: { database: db, http: { addRoute: vi.fn() }, events: { emit: vi.fn() } },
    services: { attendanceScheduler: { registerJob: (job: Job) => {
      jobs.set(job.name, job)
      return () => jobs.delete(job.name)
    } } },
    logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
  })
  calls.length = 0
  const job = jobs.get('attendance-report-digest')
  if (!job) throw new Error('Digest registration missing')
  return { calls, deliveries, run: job.run }
}

afterEach(async () => {
  await plugin.deactivate()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('report digest org membership', () => {
  it('queues only exact active subjects and recipients with the registration-time policy', async () => {
    const world = await register([member, manager, ...otherPeople], true)
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'false')
    expect((await world.run()).cadences).toEqual([{ cadence: 'daily', rowsCreated: 4, rowsExisting: 0, ownerSkipped: 1, subOwnerSkipped: 1 }])
    expect([...world.deliveries.values()].map(({ recipient, role, status }) => [recipient, role, status])).toEqual([
      ['subject', 'subject', 'pending'], ['manager', 'owner', 'pending'], ['manager', 'sub_owner', 'pending'], ['manager', 'subject', 'pending'],
    ])
    expect((await world.run()).cadences[0]).toMatchObject({ rowsCreated: 0, rowsExisting: 4 })
    for (const person of otherPeople) expect(JSON.stringify([...world.deliveries])).not.toContain(person.id)
  })

  it('keeps member-only rows, keys, payloads and counts identical across policies', async () => {
    const legacy = await register([member, manager], false)
    const expected = await legacy.run()
    await plugin.deactivate()
    const enforced = await register([member, manager], true)
    expect(await enforced.run()).toEqual(expected)
    expect([...enforced.deliveries]).toEqual([...legacy.deliveries])
  })

  it('rechecks a subject who moved between the population scan and the outbox insert', async () => {
    const world = await register([member, manager], true, roster => { roster[0].org = 'other-org' })
    expect((await world.run()).cadences[0]).toMatchObject({ rowsCreated: 1, rowsExisting: 0 })
    expect([...world.deliveries.keys()]).toEqual([
      'attendance_report_digest:default:daily:daily:2026-11-30:subject:manager:self:manager:channel:email_smtp',
    ])
  })

  it('excludes a globally deactivated subject at the insert even with an active org membership', async () => {
    const world = await register([member, manager], true, roster => { roster[0].userActive = false })
    expect((await world.run()).cadences[0]).toMatchObject({ rowsCreated: 1, rowsExisting: 0 })
    expect([...world.deliveries.values()].map(row => [row.recipient, row.role])).toEqual([['manager', 'subject']])
  })

  it('preserves the baseline SQL bytes, binds, rows and cadence counts with enforcement off', async () => {
    const world = await register([member, manager, ...otherPeople], false)
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'true')
    const result = await world.run()
    expect([...world.deliveries.values()].filter(row => row.recipient === 'moved').map(row => row.role)).toEqual(['owner', 'sub_owner'])
    // The company timezone is one read of the organization's own default rule, before any other query of the tick.
    const zoneReads = world.calls.filter(call => call.sql.includes('FROM attendance_rules'))
    expect(zoneReads.map(call => call.values)).toEqual([[org]])
    expect(world.calls.indexOf(zoneReads[0])).toBe(0)
    // Everything else: ordered trace captured by running the same fixture against 97f9ea83f.
    const bytes = JSON.stringify([world.calls.filter(call => call !== zoneReads[0]), [...world.deliveries], result])
    expect(createHash('sha256').update(bytes).digest('hex')).toBe('8a372757551ba50453246c7445df2710099f38e34030581cd6afd1257a1fb845')
  })

  it.each([undefined, {}, { enforceSessionOrg: 'true' }, { enforceSessionOrg: 1 }])('refuses an invalid policy before any query (%j)', async options => {
    plugin.resetAttendanceSettingsCacheForTests()
    const db = { query: vi.fn(), transaction: vi.fn() }
    await expect(plugin.__attendanceReportDigestForTests.runAttendanceReportDigestOnce(db, options)).rejects.toThrow('explicit membership policy')
    expect(db.query).not.toHaveBeenCalled()
    expect(db.transaction).not.toHaveBeenCalled()
  })
})
