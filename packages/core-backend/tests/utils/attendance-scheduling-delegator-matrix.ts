import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { vi } from 'vitest'
import { routes } from './attendance-scheduling-session-org-matrix'

const require = createRequire(import.meta.url)
export const ORG_A = 'org-a'
export const ORG_B = 'org-b'
const DAY = '2026-12-02'
const SHIFT = '22222222-2222-4222-8222-222222222222'
const GROUP = '33333333-3333-4333-8333-333333333333'
const ROW = '44444444-4444-4444-8444-444444444444'
export const TARGET = 'shared-target'
export const GLOBAL_MARKER = 'global-prefetch-marker'
export const actors = ['admin', 'scope-a', 'scope-b', 'scope-both'] as const
export type Actor = typeof actors[number]
export const orgCases = { matching: ORG_A, foreign: ORG_B, blank: '   ', absent: undefined } as const
export type OrgCase = keyof typeof orgCases
export const keys = Object.keys(orgCases) as OrgCase[]
export type Mode = 'off' | 'enforce'
type Data = Record<string, unknown>
type Call = { sql: string; binds: unknown[]; inTransaction?: boolean }
type Output = { ok: boolean; data?: Data; error?: { code: string } }
type Handler = (req: unknown, res: unknown, next: () => void) => Promise<void>

type Scenario = {
  revokeAfterGate?: boolean
  missingUser?: boolean
  groupSelector?: boolean
  targetOnlyInB?: boolean
  groupOnlyInB?: boolean
  punchesOnlyInB?: boolean
  staleEvidence?: boolean
  replay?: boolean
  rotationRule?: 'local' | 'foreign'
  cap?: number
}

export function granted(actor: Actor, org: unknown) {
  return (org === ORG_A && (actor === 'scope-a' || actor === 'scope-both'))
    || (org === ORG_B && (actor === 'scope-b' || actor === 'scope-both'))
}

export async function startDelegatorHarness(mode: Mode, pluginDir: string) {
  vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', mode === 'enforce' ? 'true' : '')
  vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', '')
  vi.stubEnv('ATTENDANCE_AUTO_SHIFT_MATCHING_ENABLED', 'true')
  vi.stubEnv('RBAC_BYPASS', 'false')
  function clearPlugin() {
    for (const path of Object.keys(require.cache)) if (path.startsWith(pluginDir + '/')) delete require.cache[path]
  }
  clearPlugin()
  if (mode === 'enforce') require(resolve(pluginDir, 'lib/attendance-session-org.cjs')).ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
  const uuid = vi.spyOn(require('node:crypto'), 'randomUUID').mockReturnValue(ROW)
  const plugin = require(resolve(pluginDir, 'index.cjs'))
  const handlers = new Map<string, Handler>()
  const calls: Call[] = []
  const events: unknown[][] = []
  let actor: Actor = 'admin'
  let permissionReads = 0
  let scenario: Scenario = {}
  let assignmentInserted = false

  async function query(sql: string, binds: unknown[] = [], inTransaction = false): Promise<Data[]> {
    const { revokeAfterGate, missingUser, targetOnlyInB, staleEvidence, replay, groupOnlyInB, punchesOnlyInB, rotationRule, cap = 1200 } = scenario
    const call: Call = { sql, binds }
    calls.push(call)
    if (sql.startsWith('SELECT 1 FROM user_roles WHERE')) return []
    if (sql.startsWith('SELECT 1 FROM user_permissions WHERE')) {
      permissionReads++
      return (binds[1] === 'attendance:admin' && (actor === 'admin' || (revokeAfterGate && permissionReads === 1))) ? [{}] : []
    }
    if (sql.includes('SELECT uo.user_id') && sql.includes('uo.user_id = ANY($2::text[])')) {
      call.inTransaction = inTransaction
      const requested = binds[1]
      const orgMatches = !targetOnlyInB || binds[0] === ORG_B || !sql.includes('uo.org_id = $1')
      return !missingUser && orgMatches && Array.isArray(requested) && requested.includes(TARGET)
        ? [{ user_id: TARGET }] : []
    }
    if (sql.includes('FROM system_configs')) return [{ value: JSON.stringify({
      autoShiftMatching: { enabled: true, mode: 'apply' },
      shiftCompliance: { enforcement: 'block', dailyMaxMinutes: cap, ...(rotationRule && { weeklyMaxMinutes: 600 }) },
    }) }]
    if (sql.includes('FROM attendance_scheduler_scopes') && sql.includes('subject_ref = $2')) {
      const scopeOrgs = [ORG_A, ORG_B].filter(org => granted(actor, org))
      return scopeOrgs.filter(org => !sql.includes('org_id = $1') || org === binds[0]).map(org => ({
        subject_type: 'user', subject_ref: actor, org_id: org, is_active: true,
        actions: ['dispatch'], scope: { userIds: [TARGET], scheduleGroupIds: [GROUP] },
      }))
    }
    if (sql.includes('INSERT INTO attendance_scheduler_scopes')) {
      return [{ id: ROW, org_id: binds[0], subject_type: binds[1], subject_ref: binds[2], actions: binds[3], scope: binds[4] }]
    }
    // The actor recheck scenario has an effective schedule group. Its coverage makes a
    // successful dispatch check return an "already_scheduled" skip in the subsequent preview.
    if (sql.includes('SELECT DISTINCT m.schedule_group_id') && binds[1] === TARGET) {
      if (missingUser || (targetOnlyInB && !staleEvidence && binds[0] !== ORG_B)) return []
      return [{ schedule_group_id: GROUP }]
    }
    if (sql.includes('SELECT 1 WHERE') && sql.includes('attendance_schedule_group_members sgm') && revokeAfterGate) return [{}]
    if (sql.includes('FROM attendance_rules') && binds.length === 1) return [{ id: ROW, org_id: binds[0] }]
    const shift = { id: SHIFT, name: 'Shift', timezone: 'UTC', work_start_time: '09:00', work_end_time: '17:00', working_days: [1, 2, 3, 4, 5] }
    if (sql.includes('FROM attendance_shifts WHERE id = $1') && binds[0] === SHIFT) return [{ ...shift, org_id: binds[1] }]
    if (sql.includes('FROM attendance_shifts') && sql.includes('ORDER BY name ASC')) return [{ ...shift, org_id: binds[0] }]
    if (sql.includes('FROM attendance_shifts s') && sql.includes('s.id = ANY(')) return [{ ...shift, org_id: binds[0] }]
    if (sql.includes('FROM attendance_rotation_assignments a') && sql.includes('a.user_id = ANY(') && rotationRule) {
      const rotationDate = '2026-12-01'
      if (rotationRule === 'foreign' && sql.includes('r.org_id = a.org_id')) return []
      if (String(binds[2]) < rotationDate || String(binds[3]) > rotationDate) return []
      return [{ id: GROUP, org_id: binds[0], user_id: TARGET, rotation_rule_id: ROW, start_date: rotationDate,
        end_date: rotationDate, rotation_shift_sequence: [SHIFT], rotation_is_active: true, rotation_timezone: 'UTC' }]
    }
    if (replay && !missingUser && sql.includes('producer_key = $4') && binds[1] === TARGET) return [{ id: ROW }]
    if (sql.includes('SELECT DISTINCT user_id') && sql.includes('FROM attendance_group_members')
      && binds[0] === ORG_A && Array.isArray(binds[1]) && binds[1].includes(GROUP)) {
      return missingUser ? [] : [{ user_id: TARGET }]
    }
    if (sql.includes('SELECT g.attendance_type') && binds[1] === TARGET) {
      if (missingUser) return []
      if (((targetOnlyInB && !staleEvidence) || groupOnlyInB) && sql.includes('m.org_id = $1') && binds[0] !== ORG_B) return []
      return [{ attendance_type: 'scheduled_shift' }]
    }
    if (sql.includes('FROM attendance_events') && binds[1] === TARGET) {
      if (missingUser) return []
      if (((targetOnlyInB && !staleEvidence) || punchesOnlyInB) && sql.includes('org_id = $1') && binds[0] !== ORG_B) return []
      return ['in', 'out'].map((side, i) => ({
        id: side, event_type: 'check_' + side, occurred_at: DAY + (i === 0 ? 'T09:00:00Z' : 'T17:00:00Z'),
      }))
    }
    if (sql.includes('INSERT INTO attendance_shift_assignments')) {
      assignmentInserted = true
      return [{ id: binds[0], org_id: binds[1], user_id: binds[2], shift_id: binds[3], start_date: binds[4], end_date: binds[4] }]
    }
    if (sql.includes('FROM attendance_shift_assignments a') && sql.includes('ANY($2::text[])') && assignmentInserted) {
      return [{ id: ROW, org_id: binds[0], user_id: TARGET, shift_id: SHIFT, start_date: DAY, end_date: DAY,
        shift_name: shift.name, shift_timezone: shift.timezone, shift_work_start_time: shift.work_start_time,
        shift_work_end_time: shift.work_end_time, shift_working_days: shift.working_days }]
    }
    if (sql.includes('SELECT id, name, role FROM users')) return missingUser ? [] : [{ id: TARGET, name: GLOBAL_MARKER + '-name', role: GLOBAL_MARKER + '-role' }]
    if (sql.includes('SELECT ur.user_id, ur.role_id, r.name')) return missingUser ? [] : [{ user_id: TARGET, role_id: GLOBAL_MARKER + '-role-id', role_name: GLOBAL_MARKER + '-role-name' }]
    return []
  }

  await plugin.activate({
    api: {
      database: {
        query,
        transaction: (work: (trx: { query: typeof query }) => Promise<unknown>) =>
          work({ query: (sql, binds) => query(sql, binds, true) }),
      },
      events: { emit: (...args: unknown[]) => events.push(args) },
      http: { addRoute(method: string, path: string, handler: Handler) { handlers.set(method + ' ' + path, handler) } },
    },
    logger: { info() {}, debug() {}, warn() {}, error() {} },
  })
  return {
    async invoke(id: string, who: Actor, selector: OrgCase, claim: OrgCase, options: Scenario = {}) {
      const route = routes.find(row => row.id === id)!
      actor = who
      scenario = options
      plugin.resetAttendanceSettingsCacheForTests()
      permissionReads = 0
      assignmentInserted = false
      calls.length = events.length = 0
      const query = { ...route.query, ...(selector === 'absent' ? {} : { orgId: orgCases[selector] }) }
      let body = { ...route.body }
      if (id === 'P49435') body = options.groupSelector ? { from: DAY, attendanceGroupIds: [GROUP] } : { from: DAY, userIds: [TARGET] }
      if (id === 'P49502') body = { items: [{ userId: TARGET, workDate: DAY, candidateShiftId: SHIFT, evidence: { eventIds: ['in', 'out'] } }] }
      const response = {
        statusCode: 200, body: undefined as Output | undefined,
        status(code: number) { this.statusCode = code; return this },
        json(value: Output) { this.body = value; return this },
      }
      const handler = handlers.get(route.method + ' /api/attendance' + route.path)!
      await handler({
        headers: {}, params: { id: ROW }, query, body, user: { id: who, orgId: ORG_B },
        ...(claim === 'absent' ? {} : { authenticatedTenantId: orgCases[claim] }),
      }, response, () => {})
      if (!response.body) throw new Error(id + ' produced no response')
      return { status: response.statusCode, body: response.body, calls: calls.slice(), events: events.slice() }
    },
    async close() {
      await plugin.deactivate()
      clearPlugin()
      uuid.mockRestore()
      vi.unstubAllEnvs()
    },
  }
}

export type Result = Awaited<ReturnType<Awaited<ReturnType<typeof startDelegatorHarness>>['invoke']>>

// The full route oracle already pins bytes and SQL. The actor oracle pins the
// access decision plus observable scope, matching, persistence and event outcomes.
export function outcome(result: Result) {
  return {
    status: result.status,
    code: result.body.error?.code ?? null,
    actorOrgs: result.calls.filter(c => c.sql.includes('FROM attendance_scheduler_scopes') && c.sql.includes('subject_ref = $2')).map(c => c.binds[0]),
    targetOrgs: result.calls.filter(c => c.sql.includes('SELECT DISTINCT m.schedule_group_id')).map(c => c.binds[0]),
    matchOrgs: result.calls.filter(c => c.sql.includes('SELECT g.attendance_type')).map(c => c.binds[0]),
    writes: result.calls.filter(c => c.sql.includes('INSERT INTO attendance_shift_assignments')).map(c => c.binds.slice(1, 4)),
    events: result.events,
    skipped: result.body.data?.skipped ?? null,
  }
}

export async function captureDelegatorOutcomes(mode: Mode, pluginDir: string) {
  const harness = await startDelegatorHarness(mode, pluginDir)
  try {
    const results: Record<string, ReturnType<typeof outcome>> = {}
    for (const route of routes) for (const who of actors) for (const claim of keys) for (const selector of keys) {
      const key = [route.id, who, claim, selector].join('/')
      results[key] = outcome(await harness.invoke(route.id, who, selector, claim))
      if (route.id === 'P49502' && who !== 'admin') {
        results[key + '/recheck'] = outcome(await harness.invoke(route.id, who, selector, claim, { revokeAfterGate: true }))
      }
    }
    return results
  } finally {
    await harness.close()
  }
}


// These paths reach writes or authorization rechecks beyond the ordinary route fixtures.
// Hash each complete, ordered trace independently so the baseline stays small.
export async function captureDeepApplyTraces(pluginDir: string) {
  const cases: [string, Actor, Scenario][] = [
    ['assignment', 'admin', {}],
    ['dailyCapRefused', 'admin', { cap: 60 }],
    ['foreignRuleWeeklyCap', 'admin', { rotationRule: 'foreign' }],
    ['dispatchAllowed', 'scope-a', { revokeAfterGate: true }],
    ['dispatchForbidden', 'scope-b', { revokeAfterGate: true }],
    ['foreignUser', 'admin', { targetOnlyInB: true }],
    ['staleEvidence', 'admin', { targetOnlyInB: true, staleEvidence: true }],
    ['staleProducerReplay', 'admin', { targetOnlyInB: true, staleEvidence: true, replay: true }],
  ]
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(DAY + 'T03:04:05.000Z'))
  try {
    const harness = await startDelegatorHarness('off', pluginDir)
    try {
      const traces: Record<string, string> = {}
      for (const [name, actor, scenario] of cases) {
        const result = await harness.invoke('P49502', actor, 'matching', 'matching', scenario)
        traces[name] = createHash('sha256').update(JSON.stringify(result)).digest('hex')
      }
      return traces
    } finally {
      await harness.close()
    }
  } finally {
    vi.useRealTimers()
  }
}
