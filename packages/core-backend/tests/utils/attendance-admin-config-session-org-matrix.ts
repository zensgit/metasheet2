import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import express from 'express'
import type { Request, Response } from 'express'
import { expect, vi } from 'vitest'

const require = createRequire(import.meta.url)
export const SESSION = 'org-session'
export const MIXED_CASE_SESSION = 'aBcDeF12-1234-4AbC-bCdE-12345aBcDeF6'
export const PROFILE = 'org-profile'
const SELECTOR = 'org-selected'
export const ID = '11111111-1111-4111-8111-111111111111'
export const DAY = '2026-12-02'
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

const variants = [
  'unnamed', 'selector', 'claimless', 'headerPrincipal', 'headerSelector', 'bodySelector',
  'numericSelector', 'blankSelector', 'defaultClaim', 'arraySelector', 'matching', 'blankBody', 'matchingBody', 'noPrincipal',
  'bodyNumber', 'bodyArray', 'bodyObject', 'bodyNull',
] as const

export type Variant = typeof variants[number] | 'mixedCaseClaim' | 'foreignRow' | 'missingRow'
  | 'invalidForeign' | 'invalidMatching' | 'foreignTemplate' | 'missingTemplate' | 'defaultTemplate' | 'plain' | 'closedMatching' | 'closedUnnamed'
  | 'retainedForeignTemplate'

export function byId(route: Route) {
  return route.path.includes('/:id')
}

export function cases(route: Route): Variant[] {
  const result: Variant[] = [...variants, 'mixedCaseClaim', 'plain']
  if (byId(route)) result.push('foreignRow', 'missingRow')
  if (route.invalid || byId(route)) result.push('invalidForeign', 'invalidMatching')
  if (route.body?.templateId) result.push('foreignTemplate', 'missingTemplate', 'defaultTemplate', 'closedMatching', 'closedUnnamed')
  if (route.id === 'P46419' || route.id === 'P46419-post') result.push('retainedForeignTemplate')
  return result
}

function request(route: Route, key: Variant) {
  const invalid = key === 'invalidForeign' || key === 'invalidMatching'
  const headers: Data = {}
  const query: Data = {}
  const body = { ...(invalid && route.invalid ? route.invalid : route.body) }
  if (key === 'defaultTemplate' || key === 'retainedForeignTemplate') delete body.templateId
  if (key === 'closedMatching' || key === 'closedUnnamed') body.status = 'closed'
  if (key === 'headerPrincipal') headers['x-user-id'] = 'actor'
  if (key === 'headerSelector') headers['x-org-id'] = SELECTOR
  if (key === 'selector' || key === 'invalidForeign') query.orgId = SELECTOR
  if (['matching', 'invalidMatching', 'missingRow', 'foreignTemplate', 'missingTemplate', 'defaultTemplate', 'closedMatching', 'retainedForeignTemplate'].includes(key)) query.orgId = SESSION
  if (key === 'mixedCaseClaim') query.orgId = MIXED_CASE_SESSION
  if (key === 'numericSelector') query.orgId = 17
  if (key === 'arraySelector') query.orgId = [SESSION, SELECTOR]
  if (key === 'blankSelector') query.orgId = '   '
  if (key === 'bodySelector') body.orgId = SELECTOR
  if (key === 'blankBody') body.orgId = '  '
  if (key === 'matchingBody') body.orgId = SESSION
  if (key === 'bodyNumber') body.orgId = 17
  if (key === 'bodyArray') body.orgId = [SESSION]
  if (key === 'bodyObject') body.orgId = { org: SESSION }
  if (key === 'bodyNull') body.orgId = null
  const profile = ['unnamed', 'selector', 'bodySelector', 'numericSelector', 'blankSelector', 'foreignRow', 'bodyNull'].includes(key)
  const claim = key === 'defaultClaim' ? 'default' : key === 'mixedCaseClaim' ? MIXED_CASE_SESSION : SESSION
  return {
    user: key === 'headerPrincipal' || key === 'noPrincipal' ? undefined : { id: 'actor', ...(profile ? { orgId: PROFILE } : {}) },
    authenticatedTenantId: key === 'claimless' ? undefined : claim,
    params: { id: invalid && !route.invalid ? 'invalid' : ID },
    query, body, headers, get: () => undefined, ip: null, correlationId: 'matrix-request',
  }
}

export type Call = [string, ...unknown[]]
export type Run = { status: number; bytes: string; headers: Record<string, string>; calls: Call[] }
export type Delta = { routeFamily: string; outcome: string; count: number; categories: Record<string, string> }
type Recorder = {
  flush(): Promise<{ ok: boolean }>
  whenIdleForTesting(): Promise<void>
  snapshotForTesting(): { calibrated: boolean; deltas: Delta[] }
}
type Cell = { run: Run; deltas: Delta[]; sharesPutHandler: boolean; foreignRowsUnchanged: boolean }
export type Outputs = Record<string, Partial<Record<Variant, Cell>>>
type Handler = (req: unknown, res: unknown, next: () => void) => Promise<unknown>
type RouteMatch = { path: string; handler: Handler }
type ProbeResponse = Response<unknown, { matched: (route: RouteMatch) => void }>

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

export async function runMatrix(mode: 'off' | 'shadow' | 'enforce' | 'upper', pluginDir: string): Promise<Outputs> {
  vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', mode === 'enforce' ? 'true' : mode === 'upper' ? 'TRUE' : '')
  vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', mode === 'shadow' ? 'shadow' : '')
  vi.stubEnv('ATTENDANCE_JOB_ORG_FANOUT_V1', '')
  vi.stubEnv('RBAC_BYPASS', 'true')
  let nextId = 0
  const uuid = vi.spyOn(require('node:crypto'), 'randomUUID').mockImplementation(() => {
    nextId += 1
    return '22222222-2222-4222-8222-' + String(nextId).padStart(12, '0')
  })
  function clearModules() {
    for (const key of Object.keys(require.cache)) if (key.startsWith(pluginDir + '/')) delete require.cache[key]
  }
  clearModules()
  if (mode === 'enforce' || mode === 'upper') {
    require(resolve(pluginDir, 'lib/attendance-session-org.cjs')).ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
  }

  const scope = new AsyncLocalStorage<Call[]>()
  function mark(name: string, ...args: unknown[]) {
    // Preserve an explicitly undefined property or bind through the JSON oracle.
    // The synthetic inputs contain only JSON values, Dates and undefined.
    const calls = scope.getStore()
    if (!calls) return
    const captured = JSON.stringify(args, function (key, value) {
      if (value === undefined) return { $undefined: true }
      if (this[key] instanceof Date) return { $date: this[key].toISOString() }
      return value
    })
    calls.push([name, ...JSON.parse(captured)])
  }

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
    mark(sql, params)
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
  const db = {
    query,
    transaction: async (fn: (trx: { query: typeof query }) => Promise<unknown>) => {
      mark('BEGIN')
      try {
        const result = await fn({ query })
        mark('COMMIT')
        return result
      } catch (error) {
        mark('ROLLBACK')
        throw error
      }
    },
  }
  let recorder: Recorder | undefined
  if (mode === 'shadow') {
    const shadow = require(resolve(pluginDir, 'lib/attendance-session-org-shadow.cjs'))
    const create = shadow.createAttendanceSessionOrgShadowRecorderV1
    shadow.createAttendanceSessionOrgShadowRecorderV1 = (options: object) => {
      recorder = create({ ...options, db: {
        poolHeadroom: () => ({ total: 2, idle: 2, waiting: 0, max: 20 }),
        transaction: async (fn: (trx: unknown) => Promise<unknown>) => fn({ query: async (sql: string) => {
          if (sql === shadow.HEARTBEAT_SQL) return [{ db_now_ms: Date.now() }]
          if (sql === shadow.INSERT_SAMPLE_SQL) return [{ inserted: true }]
          return []
        } }),
      } })
      return recorder
    }
  }
  const handlers = new Map<string, Handler>()
  const duplicates: string[] = []
  // Core mounts in registration order with Express's default case and slash matching.
  const router = express.Router()
  const plugin = require(resolve(pluginDir, 'index.cjs'))
  const outputs: Outputs = {}

  try {
    await plugin.activate({
      api: {
        database: db,
        events: { emit: (name: string, data: unknown) => mark(name, data) },
        http: {
          addRoute: (method: string, path: string, handler: Handler) => {
            const key = method.toUpperCase() + ' ' + path
            if (handlers.has(key)) duplicates.push(key)
            else handlers.set(key, handler)
            const verb = method.toLowerCase() as 'get' | 'post' | 'put' | 'delete' | 'patch'
            router[verb](path, (_req, res: ProbeResponse) => {
              res.locals.matched({ path, handler })
            })
          },
        },
      },
      services: {},
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    })
    const inScope = new Set(routes.map(route => route.method + ' /api/attendance' + route.path))
    expect(duplicates.filter(key => inScope.has(key)), mode + ' duplicate admin config mounts').toEqual([])
    for (const route of routes) {
      const path = '/api/attendance' + route.path
      const key = route.method + ' ' + path
      const census = handlers.get(key)
      if (!census) throw new Error('Unregistered ' + route.id)
      const url = path.replace(/:\w+/g, ID)
      const first = await new Promise<RouteMatch | undefined>((matched, reject) => {
        const req = { method: route.method, url } as Request
        const res = { locals: { matched } } as ProbeResponse
        router(req, res, error => {
          if (error) reject(error)
          else matched(undefined)
        })
      })
      expect(first?.handler, `${mode} ${key} should reach its census handler first (matched ${first?.path ?? 'no route'})`).toBe(census)
    }
    if (recorder) {
      expect(await recorder.flush()).toMatchObject({ ok: true })
      expect(recorder.snapshotForTesting().calibrated).toBe(true)
    }
    for (const route of routes) {
      const handler = handlers.get(route.method + ' /api/attendance' + route.path)!
      const sharesPutHandler = route.path.endsWith('/update')
        && handler === handlers.get('PUT /api/attendance' + route.path.slice(0, -7))
      outputs[route.id] = {}
      for (const key of cases(route)) {
        plugin.resetAttendanceSettingsCacheForTests()
        nextId = 0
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
        const foreignRowsBefore = JSON.stringify(rows.filter(row => row.org_id === PROFILE))
        const calls: Call[] = []
        const headers: Record<string, string> = {}
        const response = {
          statusCode: 200, bytes: '', headersSent: false,
          status(code: number) { this.statusCode = code; return this },
          json(data: unknown) { return this.send(JSON.stringify(data)) },
          setHeader(name: string, value: string) { headers[name] = value },
          send(bytes: string) { this.bytes = bytes; this.headersSent = true; return this },
        }
        await scope.run(calls, () => handler(request(route, key), response, () => undefined))
        expect(response.headersSent, route.id + ' ' + key).toBe(true)
        const foreignRowsUnchanged = JSON.stringify(rows.filter(row => row.org_id === PROFILE)) === foreignRowsBefore
        let deltas: Delta[] = []
        if (recorder) {
          await recorder.whenIdleForTesting()
          deltas = recorder.snapshotForTesting().deltas
          expect(await recorder.flush()).toMatchObject({ ok: true })
        }
        outputs[route.id][key] = {
          run: { status: response.statusCode, bytes: response.bytes, headers, calls },
          deltas, sharesPutHandler, foreignRowsUnchanged,
        }
      }
    }
    return outputs
  } finally {
    await plugin.deactivate()
    clearModules()
    uuid.mockRestore()
    vi.unstubAllEnvs()
  }
}
