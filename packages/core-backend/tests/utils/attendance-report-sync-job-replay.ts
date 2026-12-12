import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { vi } from 'vitest'

const require = createRequire(import.meta.url)
export const jobTime = '2026-12-02T03:04:05.000Z'
export const jobDates = { from: jobTime.slice(0, 10), to: jobTime.slice(0, 10) }
export const jobOrg = 'org-a'
export const member = 'member-a'
export const foreign = 'member-b'
export const missing = 'unknown-target'
export const foreignName = 'Org B Member'
const jobId = '11111111-1111-4111-8111-111111111111'
const settings = { reportSync: { scheduledTrigger: { enabled: true, cadence: 'daily' } } }
const people = [
  { id: member, org: jobOrg, name: 'Org A Member' },
  { id: foreign, org: 'org-b', name: foreignName },
]
const path = '/api/attendance/report-sync-jobs'

type Data = Record<string, unknown>
type Call = [name: string, ...args: unknown[]]
type Result = { ok: boolean; job?: Data; pageResult?: Data }
type Mode = 'off' | 'shadow' | 'enforce'
type Handler = (req: unknown, res: unknown, next: () => void) => Promise<unknown>
type Job = { name: string; run: () => Promise<unknown> }
type Stage<T = unknown> = { result: T; row: Data | null; calls: Call[] }
type Plugin = {
  activate(context: unknown): Promise<void>
  deactivate(): Promise<void>
  resetAttendanceSettingsCacheForTests(): void
  __attendanceReportFieldCatalogForTests: {
    runAttendanceReportSyncJobNextPage(
      context: unknown, db: unknown, org: string, logger: unknown, id: string, options?: Data,
    ): Promise<Result>
    buildAttendanceReportSyncScheduledTriggerIdempotencyKey(cadence: string, date: string, now: Date, timezone: string): string
  }
}

export function createReportSyncJobWorld(pluginDir: string) {
  const plugin = require(resolve(pluginDir, 'index.cjs')) as Plugin
  const helpers = plugin.__attendanceReportFieldCatalogForTests
  const sessionOrg = require(resolve(pluginDir, 'lib/attendance-session-org.cjs'))
  const complete = sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE
  const handlers = new Map<string, Handler>()
  const schedulerJobs = new Map<string, Job>()
  let jobRow: Data | undefined
  let running = false
  let membershipUnavailable = false
  let calls: Call[] | undefined

  function mark(name: string, ...args: unknown[]) {
    if (!calls) return
    // Keep undefined properties and positional binds observable after serialization.
    const captured = JSON.parse(JSON.stringify(args, (_key, value) => value === undefined ? { $undefined: true } : value))
    calls.push([name, ...captured])
  }

  function updateJob(changes: Data) {
    jobRow = { ...jobRow, ...changes }
    return [jobRow]
  }

  async function query(sql: string, binds: unknown[] = []): Promise<Data[]> {
    mark(sql, binds)
    if (sql.includes('plugin_attendance_report_sync_jobs')) {
      if (sql.startsWith('INSERT')) {
        const [org_id, kind, status, mode, created_by, period, selection, cursor, totals, last, error, idempotency_key] = binds
        if (jobRow && idempotency_key && idempotency_key === jobRow.idempotency_key && org_id === jobRow.org_id) {
          throw Object.assign(new Error('Fixture duplicate key'), { code: '23505' })
        }
        if (jobRow) throw new Error('Fixture accepts one job')
        const decode = (value: unknown) => JSON.parse(String(value))
        return updateJob({
          id: jobId, org_id, kind, status, mode, created_by,
          period_source: decode(period), user_selection: decode(selection), cursor: decode(cursor),
          totals: decode(totals), last_result: decode(last), error, idempotency_key,
          locked_at: null, started_at: null, finished_at: null, created_at: jobTime, updated_at: jobTime,
        })
      }
      if (!jobRow) return []
      if (sql.includes('idempotency_key = $2')) {
        return binds[0] === jobRow.org_id && binds[1] === jobRow.idempotency_key ? [jobRow] : []
      }
      if (binds[0] !== jobRow.id || binds[1] !== jobRow.org_id) return []
      if (sql.includes("SET status = 'running'")) {
        if (jobRow.status === 'completed' || jobRow.status === 'canceled') return []
        return updateJob({ status: 'running', locked_at: binds[2], started_at: jobRow.started_at ?? binds[2], updated_at: binds[2] })
      }
      if (sql.includes('SET status = $3')) {
        const [, , status, cursor, totals, last, error, finished_at, updated_at] = binds
        return updateJob({
          status, cursor: JSON.parse(String(cursor)), totals: JSON.parse(String(totals)), last_result: JSON.parse(String(last)),
          error, locked_at: null, finished_at: finished_at ?? jobRow.finished_at, updated_at,
        })
      }
      return [jobRow]
    }
    if (sql.includes('FROM user_orgs uo')) {
      if (membershipUnavailable) throw Object.assign(new Error('Fixture membership relation unavailable'), { code: '42P01' })
      const active = people.filter(person => person.org === binds[0])
      if (sql.includes('COUNT(*)')) return [{ total: active.length }]
      if (sql.includes('LIMIT $2 OFFSET $3')) return active.map(person => ({ user_id: person.id }))
      if (!Array.isArray(binds[1])) throw new Error('Expected target IDs')
      const ids: unknown[] = binds[1]
      return active.filter(person => ids.includes(person.id)).map(person => ({
        org_id: person.org, user_id: person.id, user_name: person.name,
      }))
    }
    if (sql.includes('FROM users u')) {
      return people.filter(person => person.id === binds[0]).map(person => ({ user_name: person.name }))
    }
    if (sql === 'SELECT DISTINCT org_id FROM attendance_rules ORDER BY org_id') return [{ org_id: jobOrg }]
    if (sql.includes('FROM attendance_rules') && sql.includes('is_default = true')) return [{ org_id: binds[0], timezone: 'UTC' }]
    if (sql.includes('FROM system_configs')) return [{ value: JSON.stringify(settings) }]
    if (sql.includes('SELECT DISTINCT user_id') && sql.includes('FROM attendance_current_records')) {
      return sql.includes('COUNT(*)') ? [{ total: 1 }] : [{ user_id: foreign }]
    }
    return []
  }

  const shadow = require(resolve(pluginDir, 'lib/attendance-session-org-shadow.cjs')) as {
    HEARTBEAT_SQL: string
    INSERT_SAMPLE_SQL: string
  }
  const db = {
    query,
    poolHeadroom: () => ({ total: 2, idle: 2, waiting: 0, max: 20 }),
    // Shadow telemetry has its own transaction and is outside the business trace.
    transaction: (fn: (tx: { query: typeof query }) => Promise<unknown>) => fn({
      query: async sql => {
        if (sql === shadow.HEARTBEAT_SQL) return [{ db_now_ms: Date.now() }]
        if (sql === shadow.INSERT_SAMPLE_SQL) return [{ inserted: true }]
        return []
      },
    }),
  }
  const logger = {
    debug() {}, info() {},
    warn(...args: unknown[]) { mark('warn', ...args) },
    error(...args: unknown[]) { mark('error', ...args) },
  }
  const context = {
    api: {
      database: db,
      http: { addRoute(method: string, route: string, handler: Handler) { handlers.set(method + ' ' + route, handler) } },
      events: { emit: (name: string, payload: unknown) => mark('event', name, payload) },
      multitable: {
        provisioning: {
          ensureObject(input: { projectId: string; descriptor: { id: string } }) {
            mark('ensureObject', input)
            return { baseId: input.projectId, sheet: { id: input.projectId + '/' + input.descriptor.id } }
          },
          findObjectSheet(input: { projectId: string; objectId: string }) {
            mark('findObjectSheet', input)
            return { id: input.projectId + '/' + input.objectId, baseId: input.projectId }
          },
        },
        records: {
          queryRecords(input: Data) { mark('queryRecords', input); return [] },
          createRecord(input: Data) { mark('createRecord', input); return { id: 'created-record' } },
          patchRecord(input: Data) { mark('patchRecord', input); throw new Error('Fixture has no prior projection') },
        },
      },
    },
    services: {
      attendanceScheduler: {
        registerJob(job: Job) {
          schedulerJobs.set(job.name, job)
          return () => schedulerJobs.delete(job.name)
        },
      },
    },
    logger,
  }

  async function deactivate() {
    if (running) await plugin.deactivate()
    running = false
    sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = complete
    vi.unstubAllEnvs()
  }

  async function activate(mode: Mode) {
    await deactivate()
    vi.stubEnv('RBAC_BYPASS', 'true')
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', mode === 'enforce' ? 'true' : '')
    vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', mode === 'shadow' ? 'shadow' : '')
    vi.stubEnv('ATTENDANCE_REPORT_SYNC_SCHEDULED_TRIGGER_ENABLED', 'true')
    if (mode === 'enforce') sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
    plugin.resetAttendanceSettingsCacheForTests()
    running = true
    await plugin.activate(context)
  }

  async function request(route: string, body: Data) {
    const handler = handlers.get('POST ' + path + route)
    if (!handler) throw new Error('Fixture route not registered')
    const headers: Record<string, string> = {}
    const response = {
      statusCode: 200,
      bytes: '',
      status(code: number) { this.statusCode = code; return this },
      setHeader(name: string, value: string) { headers[name] = value; return this },
      json(value: unknown) { this.bytes = JSON.stringify(value); return this },
    }
    await handler({
      user: { id: 'admin-a' }, authenticatedTenantId: jobOrg,
      body, query: { orgId: jobOrg }, params: { id: jobId }, headers: {},
    }, response, () => undefined)
    if (!response.bytes) throw new Error('Fixture did not receive a response')
    return { status: response.statusCode, bytes: response.bytes, headers }
  }

  return {
    activate, deactivate,
    create: (selection: Data, options: Data = {}) => request('', {
      kind: 'period_summaries', ...jobDates, ...selection, ...options,
    }),
    run: (body: Data = {}) => request('/:id/run-next-page', body),
    runSeam: (options?: Data) => helpers.runAttendanceReportSyncJobNextPage(context, db, jobOrg, logger, jobId, options),
    runScheduler: () => {
      const job = schedulerJobs.get('attendance-report-sync-scheduled')
      if (!job) throw new Error('Fixture scheduler job not registered')
      return job.run()
    },
    plantPeriodJobUnderSchedulerKey: (userIds: string[]) => request('', {
      kind: 'period_summaries', mode: 'enqueue', ...jobDates, userIds,
      idempotencyKey: helpers.buildAttendanceReportSyncScheduledTriggerIdempotencyKey('daily', jobDates.from, new Date(), 'UTC'),
    }),
    disableMembershipRead() { membershipUnavailable = true },
    async capture<T>(action: () => Promise<T>): Promise<Stage<T>> {
      const captured: Call[] = []
      calls = captured
      try {
        return { result: await action(), row: structuredClone(jobRow ?? null), calls: captured }
      } finally {
        calls = undefined
      }
    },
  }
}

export async function replayReportSyncJobs(mode: 'off' | 'shadow', pluginDir: string) {
  const scenarios = {
    manual: async (world: ReturnType<typeof createReportSyncJobWorld>) => ({
      created: await world.capture(() => world.create({ userIds: [foreign, member, missing] })),
      ran: await world.capture(world.run),
    }),
    schedulerExisting: async (world: ReturnType<typeof createReportSyncJobWorld>) => ({
      queued: await world.capture(() => world.plantPeriodJobUnderSchedulerKey([foreign, member])),
      ran: await world.capture(world.runScheduler),
    }),
    schedulerDaily: async (world: ReturnType<typeof createReportSyncJobWorld>) => ({
      ran: await world.capture(world.runScheduler),
    }),
    missingSchema: async (world: ReturnType<typeof createReportSyncJobWorld>) => {
      world.disableMembershipRead()
      return {
        created: await world.capture(() => world.create({ allUsers: true })),
        ran: await world.capture(world.run),
      }
    },
  }
  const results: Record<string, Record<string, Stage>> = {}
  for (const [scenario, run] of Object.entries(scenarios)) {
    const world = createReportSyncJobWorld(pluginDir)
    try {
      await world.activate(mode)
      results[scenario] = await run(world)
    } finally {
      await world.deactivate()
    }
  }
  return results
}
