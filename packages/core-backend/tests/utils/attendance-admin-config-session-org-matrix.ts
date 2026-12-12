import { captureOrgMatrix, DAY, ID, MIXED_CASE_SESSION, PROFILE, selectorRequest, selectorVariants, SESSION } from './attendance-session-org-matrix-harness'
import type { MatrixMode, MatrixOutputs } from './attendance-session-org-matrix-harness'

export { DAY, ID, MIXED_CASE_SESSION, PROFILE, SESSION }
export type { Run } from './attendance-session-org-matrix-harness'
export type Outputs = MatrixOutputs<Variant>
export const SETTLEMENT_USER = 'settlement-user'

export const TEMPLATE_ID = '33333333-3333-4333-8333-333333333333'
type Data = Record<string, unknown>
type Route = { id: string; method: string; path: string; body?: Data; invalid?: Data }
const leave = { code: 'review', name: 'Review' }
const overtime = { name: 'Review' }
const approval = { name: 'Review', requestType: 'leave', steps: [] }
const template = { name: 'Review', isDefault: true }
const cycle = { templateId: TEMPLATE_ID, anchorDate: DAY, name: 'Review' }
export const routes: Route[] = [
  { id: 'P40354', method: 'GET', path: '/leave-types' },
  { id: 'P40426', method: 'GET', path: '/leave-types/:id' },
  { id: 'P40458', method: 'POST', path: '/leave-types', body: leave, invalid: { name: '' } },
  { id: 'P40521', method: 'PUT', path: '/leave-types/:id', body: leave, invalid: { name: '' } },
  { id: 'P40521-post', method: 'POST', path: '/leave-types/:id/update', body: leave, invalid: { name: '' } },
  { id: 'P40607', method: 'DELETE', path: '/leave-types/:id' },
  { id: 'P40640', method: 'GET', path: '/overtime-rules' },
  { id: 'P40712', method: 'GET', path: '/overtime-rules/:id' },
  { id: 'P40741', method: 'POST', path: '/overtime-rules', body: overtime, invalid: { name: '' } },
  { id: 'P40797', method: 'PUT', path: '/overtime-rules/:id', body: overtime, invalid: { name: '' } },
  { id: 'P40797-post', method: 'POST', path: '/overtime-rules/:id/update', body: overtime, invalid: { name: '' } },
  { id: 'P40875', method: 'DELETE', path: '/overtime-rules/:id' },
  { id: 'P40982', method: 'GET', path: '/approval-flows/:id' },
  { id: 'P41011', method: 'POST', path: '/approval-flows', body: approval, invalid: { steps: [{ kind: 17 }] } },
  { id: 'P41069', method: 'PUT', path: '/approval-flows/:id', body: approval, invalid: { steps: [{ kind: 17 }] } },
  { id: 'P41069-post', method: 'POST', path: '/approval-flows/:id/update', body: approval, invalid: { steps: [{ kind: 17 }] } },
  { id: 'P41145', method: 'DELETE', path: '/approval-flows/:id' },
  { id: 'P45819', method: 'GET', path: '/payroll-templates' },
  { id: 'P45860', method: 'GET', path: '/payroll-templates/:id' },
  { id: 'P45892', method: 'POST', path: '/payroll-templates', body: template, invalid: { name: '' } },
  { id: 'P45967', method: 'PUT', path: '/payroll-templates/:id', body: template, invalid: { name: '' } },
  { id: 'P45967-post', method: 'POST', path: '/payroll-templates/:id/update', body: template, invalid: { name: '' } },
  { id: 'P46061', method: 'DELETE', path: '/payroll-templates/:id' },
  { id: 'P46094', method: 'GET', path: '/payroll-cycles' },
  { id: 'P46156', method: 'GET', path: '/payroll-cycles/:id' },
  { id: 'P46189', method: 'POST', path: '/payroll-cycles', body: cycle, invalid: { templateId: 'invalid' } },
  { id: 'P46305', method: 'POST', path: '/payroll-cycles/generate', body: { templateId: TEMPLATE_ID, anchorDate: DAY, count: 2 }, invalid: { count: 0 } },
  { id: 'P46419', method: 'PUT', path: '/payroll-cycles/:id', body: cycle, invalid: { templateId: 'invalid' } },
  { id: 'P46419-post', method: 'POST', path: '/payroll-cycles/:id/update', body: cycle, invalid: { templateId: 'invalid' } },
  { id: 'P46567', method: 'DELETE', path: '/payroll-cycles/:id' },
  { id: 'P49224', method: 'GET', path: '/shifts/:id' },
  { id: 'P51425', method: 'GET', path: '/holidays/:id' },
]

export type Variant = typeof selectorVariants[number] | 'mixedCaseClaim' | 'foreignRow' | 'missingRow'
  | 'invalidForeign' | 'invalidMatching' | 'foreignTemplate' | 'missingTemplate' | 'defaultTemplate' | 'plain' | 'closedMatching' | 'closedUnnamed'
  | 'retainedForeignTemplate'

export function byId(route: Route) {
  return route.path.includes('/:id')
}

export function cases(route: Route): Variant[] {
  const result: Variant[] = [...selectorVariants, 'mixedCaseClaim', 'plain']
  if (byId(route)) result.push('foreignRow', 'missingRow')
  if (route.invalid || byId(route)) result.push('invalidForeign', 'invalidMatching')
  if (route.body?.templateId) result.push('foreignTemplate', 'missingTemplate', 'defaultTemplate', 'closedMatching', 'closedUnnamed')
  if (route.id === 'P46419' || route.id === 'P46419-post') result.push('retainedForeignTemplate')
  return result
}

function request(route: Route, key: Variant) {
  const invalid = key === 'invalidForeign' || key === 'invalidMatching'
  const body = { ...(invalid && route.invalid ? route.invalid : route.body) }
  if (key === 'defaultTemplate' || key === 'retainedForeignTemplate') delete body.templateId
  if (key === 'closedMatching' || key === 'closedUnnamed') body.status = 'closed'
  const query: Data = {}
  if (['foreignTemplate', 'missingTemplate', 'defaultTemplate', 'closedMatching', 'retainedForeignTemplate'].includes(key)) query.orgId = SESSION
  return selectorRequest(key, body, query, invalid && !route.invalid ? 'invalid' : ID)
}

function settlementInputs(orgId: string, work: number, overtime: number, balance: number): Data[] {
  const owner = { org_id: orgId, user_id: SETTLEMENT_USER }
  return [
    { ...owner, table: 'attendance_current_records', work_date: DAY, status: 'normal', work_minutes: work },
    {
      ...owner,
      table: 'attendance_requests',
      work_date: DAY,
      request_type: 'overtime',
      status: 'approved',
      total_minutes: overtime,
      segmentation: {
        version: 1,
        engine: 'attendance_overtime_segmentation_v1',
        segments: { workdayMinutes: overtime },
      },
    },
    {
      ...owner,
      table: 'attendance_leave_balances',
      leave_type_code: 'comp_time',
      status: 'active',
      overtime_source: 'workday',
      remaining_minutes: balance,
    },
  ]
}

export async function runMatrix(mode: MatrixMode, pluginDir: string): Promise<Outputs> {
  let rows: Data[] = []
  function selectRows(sql: string, params: unknown[]) {
    const table = sql.match(/(?:FROM|INTO|UPDATE) (attendance_\w+)/)?.[1]
    // Read the actual predicate positions. Dropping the org predicate includes the other org's rows.
    return rows.filter(row => row.table === table && ['id', 'org_id', 'user_id', 'cycle_id'].every(column => {
      const match = sql.match(new RegExp('\\b' + column + ' = \\$([0-9]+)'))
      return !match || row[column] === params[Number(match[1]) - 1]
    }))
  }

  function inPeriod(row: Data, from: unknown, to: unknown) {
    return typeof row.work_date === 'string' && row.work_date >= String(from) && row.work_date <= String(to)
  }

  async function query(sql: string, params: unknown[] = []) {
    if (sql.startsWith('SELECT DISTINCT user_id FROM (')) {
      const branches = sql.split(/\bUNION\b/)
      const records = selectRows(branches[0], params).filter(row => inPeriod(row, params[1], params[2]))
      const requests = selectRows(branches[1], params).filter(row => row.status === 'approved' && inPeriod(row, params[1], params[2]))
      const balances = selectRows(branches[2], params).filter(row => row.leave_type_code === 'comp_time'
        && row.status === 'active' && Number(row.remaining_minutes) > 0)
      return [...new Set([...records, ...requests, ...balances].map(row => row.user_id))].map(user_id => ({ user_id }))
    }
    const table = sql.match(/(?:FROM|INTO|UPDATE) (attendance_\w+)/)?.[1]
    if (!table) return []
    const selected = selectRows(sql, params)
    if (table === 'attendance_current_records') {
      const records = selected.filter(row => inPeriod(row, params[2], params[3]))
      return [{ total_days: records.length, total_minutes: records.reduce((sum, row) => sum + Number(row.work_minutes), 0) }]
    }
    if (table === 'attendance_requests') {
      return selected.filter(row => row.status === 'approved' && inPeriod(row, params[2], params[3]))
    }
    if (table === 'attendance_leave_balances') {
      const totals = new Map<unknown, number>()
      for (const row of selected) {
        if (row.status !== 'active' || row.leave_type_code !== 'comp_time') continue
        const source = row.overtime_source ?? 'legacy_unsourced'
        totals.set(source, (totals.get(source) ?? 0) + Number(row.remaining_minutes))
      }
      return [...totals].map(([source, remaining]) => ({ source, remaining }))
    }
    if (sql.includes('COUNT(*)')) return [{ total: selected.length }]
    if (sql.startsWith('INSERT INTO attendance_payroll_cycle_settlements')) {
      const [org_id, cycle_id, period_start_date, period_end_date, user_id, source, convertible_minutes, must_pay_minutes, snapshot] = params
      rows.push({ table, org_id, cycle_id, period_start_date, period_end_date, user_id, source, convertible_minutes, must_pay_minutes, snapshot })
      return []
    }
    if (sql.startsWith('INSERT')) {
      const columns = sql.match(/INSERT INTO \w+\s+\(([^)]+)\)/)?.[1].split(', ') ?? []
      const row = Object.fromEntries(columns.map((name, index) => [name, params[index]]))
      rows.push({ ...row, table })
      return [row]
    }
    if (sql.startsWith('DELETE')) rows = rows.filter(row => !selected.includes(row))
    if (sql.startsWith('UPDATE')) {
      for (const match of sql.matchAll(/(\w+) = \$(\d+)/g)) {
        for (const row of selected) row[match[1]] = params[Number(match[2]) - 1]
      }
    }
    return structuredClone(selected)
  }
  function seed(route: Route, key: Variant) {
    const family = route.path.split('/')[1].replaceAll('-', '_')
    const org = key === 'mixedCaseClaim' ? MIXED_CASE_SESSION : SESSION
    const rowOrg = key === 'foreignRow' ? PROFILE : org
    const retainedForeignTemplate = key === 'retainedForeignTemplate'
    const templateOrg = key === 'foreignTemplate' || key === 'foreignRow' || retainedForeignTemplate ? PROFILE : org
    rows = []
    if (key !== 'missingRow') {
      rows.push({
        table: 'attendance_' + family, id: ID, org_id: rowOrg, name: 'Stored', code: 'stored',
        requires_approval: true, requires_attachment: false, default_minutes_per_day: 480, is_active: true,
        min_minutes: 0, rounding_minutes: 15, max_minutes_per_day: 600,
        request_type: 'leave', status: 'open', start_date: DAY, end_date: DAY, holiday_date: DAY,
        timezone: 'UTC', work_start_time: '09:00', work_end_time: '18:00',
        ...(retainedForeignTemplate ? { template_id: TEMPLATE_ID } : {}),
      })
    }
    if (route.body?.templateId && key !== 'missingTemplate') {
      rows.push({ table: 'attendance_payroll_templates', id: TEMPLATE_ID, org_id: templateOrg, name: 'Template', is_default: true })
    }
    if (key === 'closedMatching' || key === 'closedUnnamed') {
      rows.push(...settlementInputs(SESSION, 480, 120, 45), ...settlementInputs(PROFILE, 240, 480, 300))
    }
  }

  return captureOrgMatrix(mode, pluginDir, {
    routes, cases, request, seed, query,
    foreignSnapshot: () => JSON.stringify(rows.filter(row => row.org_id === PROFILE)),
  })
}
