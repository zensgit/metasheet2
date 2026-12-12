import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { expect, vi } from 'vitest'

const require = createRequire(import.meta.url)
export const SESSION = 'org-session'
export const MIXED_CASE_SESSION = 'Org-Session'
const PROFILE = 'org-profile'
const SELECTOR = 'org-selected'
export const ID = '11111111-1111-4111-8111-111111111111'
const OP = '22222222-2222-4222-8222-222222222222'
export const DAY = '2026-12-02'
const dates = { from: DAY, to: DAY }
const operation = { operationId: OP, expectedCalculationId: null, expectedCalculationVersion: null }
type Data = Record<string, unknown>
type Route = { id: string; method: string; path: string; body?: Data; invalid?: Data; invalidQuery?: Data }
export const routes: Route[] = [
  { id: 'P31768', method: 'GET', path: '/manual-missed-punch-reminders/candidates', invalidQuery: { from: '' } },
  { id: 'P31859', method: 'POST', path: '/manual-missed-punch-reminders/enqueue',
    body: { recordIds: [ID], message: 'reminder', idempotencyKey: 'reminder-key' }, invalid: {} },
  { id: 'P32092', method: 'GET', path: '/anomalies', invalidQuery: { filter: 'invalid' } },
  { id: 'P32383', method: 'POST', path: '/report-records/:recordId/cleaning-apply', body: { expectedVersion: 1 }, invalid: {} },
  { id: 'P32391', method: 'POST', path: '/anomaly-result-edits',
    body: { recordId: ID, targetStatus: 'normal', reason: 'reviewed', idempotencyKey: 'edit-key' }, invalid: {} },
  { id: 'P32524', method: 'POST', path: '/records/:id/recompute', body: operation, invalid: {} },
  { id: 'P32587', method: 'POST', path: '/records/:id/ops-retirement', body: { ...operation, reason: 'reviewed', ticket: 'case' }, invalid: {} },
  { id: 'P32652', method: 'GET', path: '/summary', invalidQuery: { from: 'invalid' } },
  { id: 'P32720', method: 'GET', path: '/reports/requests', invalidQuery: { from: 'invalid' } },
  { id: 'P46616', method: 'GET', path: '/payroll-cycles/:id/summary' },
  { id: 'P46842', method: 'GET', path: '/payroll-cycles/:id/summary/export' },
  { id: 'P46848', method: 'GET', path: '/payroll-cycles/:id/export' },
  { id: 'P48672', method: 'GET', path: '/notification-deliveries', invalidQuery: { status: 'invalid' } },
  { id: 'P51835', method: 'GET', path: '/report-fields' },
  { id: 'P51855', method: 'POST', path: '/report-fields/sync' },
  { id: 'P51877', method: 'POST', path: '/report-sync-jobs', body: { kind: 'daily_records', ...dates, allUsers: true }, invalid: {} },
  { id: 'P51910', method: 'GET', path: '/report-sync-jobs', invalidQuery: { kind: 'invalid' } },
  { id: 'P51936', method: 'POST', path: '/report-sync-jobs/:id/run-next-page' },
  { id: 'P51970', method: 'POST', path: '/report-sync-jobs/:id/cancel' },
  { id: 'P52002', method: 'GET', path: '/report-sync-jobs/:id' },
  { id: 'P52028', method: 'POST', path: '/report-records/sync', body: { ...dates, allUsers: true }, invalid: {} },
  { id: 'P52128', method: 'POST', path: '/report-period-summaries/sync', body: { ...dates, allUsers: true }, invalid: {} },
  { id: 'P52259', method: 'POST', path: '/report-fields/formula/preview', body: { expression: '1' }, invalid: {} },
  { id: 'P52293', method: 'PATCH', path: '/report-fields/:code/formula', body: { formulaEnabled: false }, invalid: { name: '' } },
]

const variants = [
  'unnamed', 'selector', 'claimless', 'headerPrincipal', 'headerSelector', 'bodySelector',
  'numericSelector', 'blankSelector', 'defaultClaim', 'arraySelector', 'matching', 'blankBody', 'matchingBody', 'noPrincipal',
  'bodyNumber', 'bodyArray', 'bodyObject', 'bodyNull',
] as const
const w4Routes = new Set(['P32092', 'P32383', 'P32391', 'P32524', 'P32587'])
export type Variant = typeof variants[number] | 'foreignRow' | 'missingRow' | 'invalidForeign' | 'invalidMatching' | 'mixedCaseClaim'
export function byId(route: Route) {
  return route.path.includes('/:') || route.id === 'P32391'
}
export function cases(route: Route): Variant[] {
  const result: Variant[] = [...variants]
  if (!w4Routes.has(route.id)) result.push('mixedCaseClaim')
  if (byId(route)) result.push('foreignRow', 'missingRow')
  if (route.invalid || route.invalidQuery || route.path.includes('/:id')) result.push('invalidForeign', 'invalidMatching')
  return result
}

function request(route: Route, key: Variant) {
  const invalid = key === 'invalidForeign' || key === 'invalidMatching'
  const headers: Data = {}
  const query: Data = { ...dates, ...(invalid ? route.invalidQuery : {}) }
  const body = { ...(invalid && route.invalid ? route.invalid : route.body) }
  if (key === 'headerPrincipal') headers['x-user-id'] = 'actor'
  if (key === 'headerSelector') headers['x-org-id'] = SELECTOR
  if (key === 'selector' || key === 'invalidForeign') query.orgId = SELECTOR
  if (['matching', 'invalidMatching', 'missingRow'].includes(key)) query.orgId = SESSION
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
    params: { id: invalid && !route.invalid ? 'invalid' : ID, recordId: 'rec_review', code: 'custom_review' },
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
type Cell = { run: Run; deltas: Delta[] }
export type Outputs = Record<string, Partial<Record<Variant, Cell>>>
type Handler = (req: unknown, res: unknown, next: () => void) => Promise<unknown>
const sheet = (org: string) => org + ':attendance/attendance_report_field_catalog'

export async function runMatrix(mode: 'off' | 'shadow' | 'enforce', pluginDir: string): Promise<Outputs> {
  vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', mode === 'enforce' ? 'true' : '')
  vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', mode === 'shadow' ? 'shadow' : '')
  vi.stubEnv('ATTENDANCE_JOB_ORG_FANOUT_V1', '')
  const uuid = vi.spyOn(require('node:crypto'), 'randomUUID').mockReturnValue(OP)
  function clearModules() {
    for (const key of Object.keys(require.cache)) if (key.startsWith(pluginDir + '/')) delete require.cache[key]
  }
  clearModules()
  if (mode === 'enforce') {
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
  let rowOrg: string | undefined
  let delivery: Data | undefined
  let formulaRows: { id: string; sheetId: string; data: Data }[] = []
  const job = (orgId: unknown, status: unknown) => ({
    id: ID, org_id: orgId, status, kind: 'daily_records', user_selection: { allUsers: true }, period_source: dates,
  })
  async function query(sql: string, params: unknown[] = []) {
    mark(sql, params)
    if (sql.includes('AS platform_admin') && sql.includes('FOR KEY SHARE')) return [{ platform_admin: false }]
    if (sql.startsWith('SELECT 1 FROM user_orgs') && sql.includes('FOR KEY SHARE')) return [{ allowed: true }]
    if (sql.includes('SELECT 1 FROM user_permissions') && sql.includes('permission_code = ANY')) return [{ allowed: true }]
    if (sql.includes('FROM attendance_records r') && sql.includes('latest_calc ON TRUE')) {
      return rowOrg && params[0] === ID && params[1] === rowOrg ? [{
        id: ID, org_id: rowOrg, user_id: 'actor', work_date: DAY, status: 'late', visibility_state: 'active',
      }] : []
    }
    if (sql.includes('FROM users u JOIN user_orgs uo') && sql.includes('u.id=ANY($2::text[])') && params[0] === rowOrg) {
      return [{ id: 'actor' }]
    }
    if (sql.includes('FROM user_orgs uo') && params[0] === rowOrg) {
      if (sql.includes('u.name AS user_name') && Array.isArray(params[1]) && params[1].includes('actor')) {
        return [{ org_id: rowOrg, user_id: 'actor' }]
      }
      return sql.includes('COUNT(*)') ? [{ total: 1 }] : [{ user_id: 'actor' }]
    }
    if (sql.includes('SELECT ar.id AS canonical_record_id') && params[1] === rowOrg) {
      return [{ canonical_record_id: ID, user_id: 'actor', org_id: rowOrg, work_date: DAY, report_work_date: DAY, status: 'normal' }]
    }
    if (sql.includes('FROM system_configs')) return [{ value: JSON.stringify({ attendanceMultitableCleaningPolicy: { enabled: true } }) }]
    if (sql.includes('FROM attendance_scheduler_scopes')) return [{ org_id: params[0], subject_type: 'user', subject_ref: 'actor', actions: ['remind'], scope: { userIds: ['actor'] } }]
    if (sql.includes('FROM attendance_payroll_cycles WHERE id = $1')) {
      return rowOrg && params[0] === ID && params[1] === rowOrg
        ? [{ id: ID, org_id: rowOrg, name: 'payroll-' + rowOrg, start_date: DAY, end_date: DAY }] : []
    }
    if (sql.includes('attendance_report_sync_jobs')) {
      if (sql.startsWith('INSERT')) return [job(params[0], 'queued')]
      if (rowOrg && params[0] === ID && params[1] === rowOrg) {
        const status = sql.includes("SET status = 'running'") ? 'running'
          : sql.includes("SET status = 'canceled'") ? 'canceled' : params[2] ?? 'queued'
        return [job(rowOrg, status)]
      }
    }
    if (sql.includes('INSERT INTO attendance_notification_deliveries')) {
      delivery = { id: OP, org_id: params[0], source_key: params[3], recipient_user_id: params[4], channel: params[5],
        payload: JSON.parse(String(params[6])), status: 'pending' }
      return [{ id: OP }]
    }
    if (sql.includes('AND source_key = ANY') && delivery?.org_id === params[0]) return delivery ? [delivery] : []
    if ((sql.includes('FROM attendance_records r') && sql.includes('FOR UPDATE OF r')
      || sql.includes('SELECT r.*') && sql.includes('FROM attendance_current_records r')) && params[0] === rowOrg) {
      return [{ id: ID, org_id: rowOrg, user_id: 'actor', work_date: DAY, status: 'absent' }]
    }
    return []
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
  const plugin = require(resolve(pluginDir, 'index.cjs'))
  const outputs: Outputs = {}
  const multitable = {
    provisioning: {
      ensureObject(input: { projectId: string; descriptor: { id: string } }) {
        mark('ensureObject', input)
        return { baseId: input.projectId, sheet: { id: input.projectId + '/' + input.descriptor.id } }
      },
      findObjectSheet(input: { projectId: string; objectId: string }) {
        mark('findObjectSheet', input)
        return { id: input.projectId + '/' + input.objectId, baseId: input.projectId }
      },
      isSheetOwnedByProject(sheetId: string, projectId: string) {
        mark('isSheetOwnedByProject', sheetId, projectId)
        return sheetId.startsWith(projectId + '/')
      },
      getFieldId(projectId: string, objectId: string, code: string) {
        mark('getFieldId', projectId, objectId, code)
        return 'fld_' + code
      },
      resolveFieldIds(input: { fieldIds: string[] }) {
        mark('resolveFieldIds', input)
        return Object.fromEntries(input.fieldIds.map(code => [code, code]))
      },
    },
    records: {
      queryRecords(input: { sheetId: string }) {
        mark('queryRecords', input)
        return formulaRows.filter(row => row.sheetId === input.sheetId)
      },
      createRecord(input: { sheetId: string; data: Data }) {
        mark('createRecord', input)
        const row = { id: 'rec_created_' + formulaRows.filter(row => row.sheetId === input.sheetId).length, ...input }
        formulaRows.push(row)
        return row
      },
      patchRecord(input: { sheetId: string; recordId: string; changes: Data }) {
        mark('patchRecord', input)
        const target = formulaRows.find(row => row.id === input.recordId && row.sheetId === input.sheetId)
        if (!target) throw new Error('Unexpected formula row')
        target.data = { ...target.data, ...input.changes }
        return target
      },
    },
  }
  const authority = {
    refresh: async (input: Data) => { mark('refresh', input) },
    assertActor: async (input: Data) => { mark('assertActor', input) },
    readSeed: async (input: Data) => {
      mark('readSeed', input)
      if (input.orgId !== rowOrg) throw new Error('ATTENDANCE_CLEANING_UNAVAILABLE')
      return { requested: true, reason: 'reviewed', sourceFingerprint: 'fixture', canonicalRecordId: ID }
    },
    readCompleted: async (input: Data) => { mark('readCompleted', input); return [] },
  }
  type Adapter = { prepareIdentity(trx: { query: typeof query }, input: Data): Promise<unknown> }
  function createRecordOperationBoundary({ adapters }: { adapters: Record<string, Adapter> }) {
    return {
      execute: async (command: { kind: string; routeInput: Data }) => {
        mark('execute', command)
        // Run the production adapter's membership check and composite record lookup.
        // The dedicated database suite continues through the real W4 executor and commit.
        await adapters[command.kind].prepareIdentity(db, command.routeInput)
        return { kind: 'legacy', response: { ok: true, data: { id: ID } } }
      },
      executeAttendanceCleaning: async (command: Data) => {
        mark('executeAttendanceCleaning', command)
        return { kind: 'replay', response: { ok: true, data: { id: ID } } }
      },
    }
  }
  try {
    await plugin.activate({
      api: {
        database: db, multitable,
        formula: { calculateFormula(expression: string) { mark('calculateFormula', expression); return 1 } },
        events: { emit: (name: string, data: unknown) => mark(name, data) },
        http: { addRoute(method: string, path: string, handler: Handler) { handlers.set(method + ' ' + path, handler) } },
      },
      services: {
        attendanceMultitableCleaningAuthority: authority,
        attendanceW4SegmentCalculation: {
          activeCurrent: {
            listForAnomalyListing: async (_db: unknown, options: Data) => { mark('listForAnomalyListing', options); return [] },
          },
          resolveOrgSegmentCalculationPosture: async (_trx: unknown, org: unknown) => {
            mark('resolveOrgSegmentCalculationPosture', org)
            return { effectiveState: 'legacy', referenceSegments: false }
          },
          createRecordOperationBoundary,
        },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    })
    if (recorder) {
      expect(await recorder.flush()).toMatchObject({ ok: true })
      expect(recorder.snapshotForTesting().calibrated).toBe(true)
    }
    for (const route of routes) {
      const handler = handlers.get(route.method + ' /api/attendance' + route.path)
      if (!handler) throw new Error('Unregistered ' + route.id)
      // Use a scoped scheduler for reminders so the actor's own org reaches SQL.
      vi.stubEnv('RBAC_BYPASS', route.path.startsWith('/manual-missed-') ? 'false' : 'true')
      outputs[route.id] = {}
      for (const key of cases(route)) {
        plugin.resetAttendanceSettingsCacheForTests()
        delivery = undefined
        rowOrg = key === 'missingRow' ? undefined : key === 'foreignRow' ? PROFILE
          : key === 'mixedCaseClaim' ? MIXED_CASE_SESSION : SESSION
        formulaRows = route.id === 'P52293' && rowOrg ? [{
          id: 'rec_formula', sheetId: sheet(rowOrg), data: { field_code: 'custom_review', source: 'custom' },
        }] : []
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
        let deltas: Delta[] = []
        if (recorder) {
          await recorder.whenIdleForTesting()
          deltas = recorder.snapshotForTesting().deltas
          expect(await recorder.flush()).toMatchObject({ ok: true })
        }
        outputs[route.id][key] = { run: { status: response.statusCode, bytes: response.bytes, headers, calls }, deltas }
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
