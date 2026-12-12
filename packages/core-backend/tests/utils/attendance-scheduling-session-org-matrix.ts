import { vi } from 'vitest'
import {
  captureOrgMatrix, DAY, ID, MIXED_CASE_SESSION, PROFILE, selectorRequest, selectorVariants, SESSION,
} from './attendance-session-org-matrix-harness'
import type { MatrixData, MatrixMode, MatrixOutputs, MatrixRoute } from './attendance-session-org-matrix-harness'

const target = 'balance-target'
const priorLot = '44444444-4444-4444-8444-444444444444'
const scopeBody = { subjectType: 'user', subjectRef: 'scope-subject', actions: ['dispatch'], scope: { userIds: [target] } }
const item = { userId: target, workDate: DAY, candidateShiftId: ID, evidence: { eventIds: ['punch'] } }
type Route = MatrixRoute & { query?: MatrixData; invalidAfter?: MatrixData }
export const routes: Route[] = [
  { id: 'P48734', method: 'GET', path: '/scheduler-scopes' },
  { id: 'P48769', method: 'POST', path: '/scheduler-scopes', body: scopeBody, invalid: {}, invalidAfter: { ...scopeBody, scope: {} } },
  { id: 'P48820', method: 'PUT', path: '/scheduler-scopes/:id', body: scopeBody, invalid: { isActive: 1 } },
  { id: 'P48820-post', method: 'POST', path: '/scheduler-scopes/:id/update', body: scopeBody, invalid: { isActive: 1 } },
  { id: 'P48884', method: 'DELETE', path: '/scheduler-scopes/:id' },
  { id: 'P49374', method: 'GET', path: '/auto-shift-matching/auto-write-runs' },
  { id: 'P49435', method: 'POST', path: '/auto-shift-matching/preview', body: { from: DAY, userIds: [target] }, invalid: {}, invalidAfter: { from: DAY } },
  { id: 'P49502', method: 'POST', path: '/auto-shift-matching/apply', body: { items: [item] }, invalid: { items: [] }, invalidAfter: { items: [{ ...item, workDate: 'invalid' }] } },
  { id: 'P52481', method: 'GET', path: '/leave-balances', query: { userId: target }, invalid: {} },
  { id: 'P52640', method: 'POST', path: '/annual-leave-manual-adjustment', body: { userId: target, deltaMinutes: 30, reason: 'manual', runId: ID }, invalid: {} },
  { id: 'P52696', method: 'POST', path: '/annual-leave-expiry-backfill', body: {}, invalid: { dryRun: 1 } },
  { id: 'P52726', method: 'POST', path: '/annual-leave-accrual/run', body: { period: 2026, asOf: DAY }, invalid: {} },
]

export type Variant = typeof selectorVariants[number] | 'mixedCaseClaim' | 'plain'
  | 'foreignRow' | 'missingRow' | 'foreignUser' | 'missingUser' | 'foreignRun' | 'missingRun'
  | 'invalidForeign' | 'invalidMatching' | 'invalidAfterForeign' | 'invalidAfterMatching'
  | 'zeroForeign' | 'zeroMatching' | 'dryUnnamed' | 'dryMatching'
export type Outputs = MatrixOutputs<Variant>

export function cases(route: Route): Variant[] {
  const keys: Variant[] = [...selectorVariants, 'mixedCaseClaim', 'plain']
  if (route.invalid) keys.push('invalidForeign', 'invalidMatching')
  if (route.invalidAfter || route.path.includes('/:id')) keys.push('invalidAfterForeign', 'invalidAfterMatching')
  if (route.path.includes('/:id')) keys.push('foreignRow', 'missingRow')
  if (route.id === 'P52640') keys.push('zeroForeign', 'zeroMatching')
  if (['P52481', 'P52640', 'P49435', 'P49502'].includes(route.id)) keys.push('foreignUser', 'missingUser')
  if (['P49374', 'P52640'].includes(route.id)) keys.push('foreignRun', 'missingRun')
  if (['P52696', 'P52726'].includes(route.id)) keys.push('dryUnnamed', 'dryMatching')
  return keys
}

function request(route: Route, key: Variant) {
  const before = key === 'invalidMatching' || key === 'invalidForeign'
  const after = key === 'invalidAfterMatching' || key === 'invalidAfterForeign'
  const body = { ...(before ? route.invalid : after && route.invalidAfter ? route.invalidAfter : route.body) }
  const query = { ...(before ? undefined : route.query) }
  if (key === 'dryUnnamed' || key === 'dryMatching') body.dryRun = true
  if (key === 'zeroForeign' || key === 'zeroMatching') body.deltaMinutes = 0
  const req = selectorRequest(key, body, query, after && route.path.includes('/:id') ? 'invalid' : ID)
  if (['foreignUser', 'missingUser', 'foreignRun', 'missingRun', 'zeroMatching', 'dryMatching'].includes(key)) req.query.orgId = SESSION
  if (key === 'zeroForeign') req.query.orgId = PROFILE
  return req
}

export async function runMatrix(mode: MatrixMode, pluginDir: string): Promise<Outputs> {
  vi.stubEnv('ATTENDANCE_AUTO_SHIFT_MATCHING_ENABLED', 'true')
  let rows: MatrixData[] = []
  function seed(route: Route, key: Variant) {
    const org = key === 'mixedCaseClaim' ? MIXED_CASE_SESSION : SESSION
    const userOrg = key === 'foreignUser' ? PROFILE : org
    const runOrg = key === 'foreignRun' ? PROFILE : org
    rows = []
    if (key !== 'missingRow') rows.push({
      table: 'attendance_scheduler_scopes', id: ID, org_id: key === 'foreignRow' ? PROFILE : org, subject_type: 'user',
      subject_ref: 'stored-subject', actions: ['view'], scope: { userIds: [target] }, is_active: true,
    })
    if (key !== 'missingRun') rows.push(
      { table: 'attendance_auto_shift_auto_write_runs', id: ID, org_id: runOrg, status: 'completed' },
      { table: 'attendance_auto_shift_auto_write_run_items', run_id: ID, org_id: runOrg, reason: 'no_punch', count: 1 },
      { table: 'attendance_leave_accrual_runs', id: ID, org_id: runOrg },
    )
    // A transfer can leave a balance and its grant event in SESS even though
    // the target now belongs only to PROFILE.
    if (key === 'foreignUser' && route.id === 'P52481') rows.push(
      { table: 'attendance_leave_balances', user_id: target, id: priorLot, org_id: org, remaining_minutes: 45, leave_type_code: 'annual' },
      { table: 'attendance_leave_balance_events', user_id: target, balance_id: priorLot, org_id: org, event_type: 'grant', delta_minutes: 45 },
    )
    if (key !== 'missingUser') rows.push(
      { table: 'user_orgs', user_id: target, org_id: userOrg },
      { table: 'attendance_group_members', user_id: target, org_id: userOrg, attendance_type: 'scheduled_shift' },
      { table: 'attendance_leave_balances', user_id: target, id: ID, org_id: userOrg, remaining_minutes: 30, leave_type_code: 'annual' },
      { table: 'attendance_leave_balance_events', user_id: target, balance_id: ID, org_id: userOrg, event_type: 'grant', delta_minutes: 30 },
    )
  }

  // Look up rows using the positions in the actual SQL, including org and target
  // predicates. The capture also compares the complete SQL and bind list with base.
  async function query(raw: string, params: unknown[]): Promise<MatrixData[]> {
    const sql = raw.replace(/\s+/g, ' ').trim()
    if (sql.startsWith('SELECT value FROM system_configs')) return [{ value: JSON.stringify({
      autoShiftMatching: { enabled: true, mode: 'apply' },
      annualLeavePolicy: { enabled: true, timezone: 'UTC' },
    }) }]
    if (sql.startsWith('SELECT EXISTS(SELECT 1 FROM attendance_shift_assignments')) return [{ present: false }]
    const table = sql.match(/(?:FROM|INTO|UPDATE) (\w+)/)?.[1]
    const where = sql.split(' WHERE ')[1] ?? ''
    const member = rows.some(row => row.table === 'user_orgs' && row.org_id === params[0] && row.user_id === params[1])
    if (sql.includes('AND EXISTS (SELECT 1 FROM user_orgs') && !member) return []
    const selected = rows.filter(row => row.table === table && ['org_id', 'user_id', 'id'].every(column => {
      const bind = where.match(new RegExp('\\b' + column + '\\s*=\\s*\\$(\\d+)'))?.[1]
      return !bind || row[column] === params[Number(bind) - 1]
    }))
    if (table === 'attendance_scheduler_scopes') {
      if (sql.startsWith('INSERT')) {
        const [org_id, subject_type, subject_ref, actions, scope, is_active, created_by] = params
        const row = { table, id: ID, org_id, subject_type, subject_ref, actions, scope, is_active, created_by, updated_by: created_by }
        rows.push(row)
        return [row]
      }
      if (sql.startsWith('UPDATE')) {
        for (const row of selected) {
          if (sql.includes('SET is_active = false')) Object.assign(row, { is_active: false, updated_by: params[2] })
          else {
            const [, , subject_type, subject_ref, actions, scope, is_active, updated_by] = params
            Object.assign(row, { subject_type, subject_ref, actions, scope, is_active, updated_by })
          }
        }
      }
    }
    if (table === 'user_orgs' && sql.includes('uo.user_id = ANY(')) {
      return selected.filter(row => Array.isArray(params[1]) && params[1].includes(row.user_id))
    }
    if (table === 'user_orgs' && sql.startsWith('SELECT u.id')) {
      return selected.map(row => ({ id: row.user_id, hire_date: '2020-01-01', cumulative_service_start_date: '2020-01-01' }))
    }
    if (table === 'attendance_leave_balance_events' && sql.startsWith('SELECT')) {
      if (sql.includes('AS granted,')) return [{ granted: selected.reduce((sum, row) => sum + Number(row.delta_minutes), 0) }]
      return selected.map(({ event_type, delta_minutes, balance_id }) => ({ event_type, delta_minutes, balance_id }))
    }
    if (table === 'attendance_leave_balances') {
      if (sql.includes('LEFT JOIN attendance_leave_accrual_run_items')) return [] // no pre-expiry lots in this fixture
      if (sql.includes('SUM(remaining_minutes)')) return [{ remaining: selected.reduce((n, row) => n + Number(row.remaining_minutes), 0) }]
      if (sql.startsWith('SELECT id, leave_type_code')) {
        return selected.map(({ id, leave_type_code, remaining_minutes }) => ({ id, leave_type_code, remaining_minutes }))
      }
    }
    if (sql.startsWith('INSERT') && sql.includes('RETURNING id')) return [{ id: ID }]
    if (sql.includes('COUNT(*)') && sql.includes(' AS total ')) return [{ total: selected.length }]
    if (table === 'attendance_auto_shift_auto_write_run_items') {
      return selected.filter(row => Array.isArray(params[1]) && params[1].includes(row.run_id))
    }
    return structuredClone(selected)
  }

  return captureOrgMatrix(mode, pluginDir, {
    routes, cases, request, seed, query,
    services: mark => ({
      attendanceW4SegmentCalculation: {
        acquireTimezoneRuntimeLocks: async (_trx: unknown, input: unknown) => mark('acquireTimezoneRuntimeLocks', input),
      },
    }),
    foreignSnapshot: () => JSON.stringify(rows.filter(row => row.org_id === PROFILE)),
  })
}
