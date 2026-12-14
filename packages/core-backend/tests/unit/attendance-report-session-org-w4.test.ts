import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  createAttendanceRecordOperationBoundaryV1,
  type AttendanceRecordOperationAdaptersV1,
} from '../../src/attendance/w4c3c-record-operation-boundary'
import { listActiveCurrentAttendanceRecordsForAnomalyListingV1 } from '../../src/attendance/w4c3c-active-current'
import { parseCanonicalAttendanceRolloutOrgKeyV1 } from '../../src/attendance/w4c0-identity'

const pluginDir = resolve(__dirname, '../../../../plugins/plugin-attendance')
const org = 'aBcdefab-0000-4000-8000-000000000001'
const actor = '11111111-1111-4111-8111-111111111111'
const record = '22222222-2222-4222-8222-222222222222'
const operation = '33333333-3333-4333-8333-333333333333'
const day = '2026-12-02'

type Handler = (req: unknown, res: unknown) => Promise<void>
type Call = { sql: string; params: readonly unknown[] }
const cases = [
  ['cleaning', '/report-records/:recordId/cleaning-apply', { expectedVersion: 1 }],
  ['manual edit with an operation', '/anomaly-result-edits', { recordId: record, targetStatus: 'normal', reason: 'review', idempotencyKey: operation }],
  ['manual edit without an operation', '/anomaly-result-edits', { recordId: record, targetStatus: 'normal', reason: 'review', idempotencyKey: 'review-key' }],
  ['recompute', '/records/:id/recompute', { operationId: operation, expectedCalculationId: null, expectedCalculationVersion: null }],
  ['retirement', '/records/:id/ops-retirement', { operationId: operation, expectedCalculationId: null, expectedCalculationVersion: null, ticket: 'review', reason: 'review' }],
] as const

describe.each(['off', 'enforce'] as const)('AOI-2 W4 text org keys / %s', (mode) => {
  const calls: Call[] = []
  const routes = new Map<string, Handler>()
  const posture = vi.fn(async (_trx: unknown, key: string) => {
    // Same canonical parser as the host posture reader.
    await query('rollout posture', [parseCanonicalAttendanceRolloutOrgKeyV1(key)])
    return { effectiveState: 'authoritative', referenceSegments: true }
  })
  let plugin: { deactivate(): Promise<void> }
  let retryOnce = false

  async function query(sql: string, params: readonly unknown[] = []) {
    calls.push({ sql, params })
    if (sql.startsWith('SAVEPOINT')) throw Object.assign(new Error('idle'), { code: '25P01' })
    if (sql.includes('FROM system_configs')) return [{ value: JSON.stringify({ attendanceMultitableCleaningPolicy: { enabled: true } }) }]
    if (sql.includes('SELECT registry.object_id, registry.sheet_id')) return [
      { object_id: 'attendance_report_field_catalog', sheet_id: 'sheet_catalog' },
      { object_id: 'attendance_report_records', sheet_id: 'sheet_records' },
    ]
    if (sql.includes('AS platform_admin')) return [{ platform_admin: true }]
    if (sql.includes('WHERE r.id = $1::uuid AND r.org_id = $2') && params[0] === record && params[1] === org) {
      if (retryOnce) {
        retryOnce = false
        throw Object.assign(new Error('retry record lookup'), { code: '40001' })
      }
      return [{ id: record, org_id: org, user_id: actor, work_date: day, status: 'late', visibility_state: 'active' }]
    }
    if (sql.includes('FROM users WHERE id = $1 AND is_active = true')) return [{}]
    if (sql.includes('FROM users u JOIN user_orgs uo') && sql.includes('u.id=ANY($2::text[])')) return [{ id: actor }]
    return []
  }
  function clearModules() {
    for (const key of Object.keys(require.cache)) if (key.startsWith(pluginDir + '/')) delete require.cache[key]
  }
  beforeAll(async () => {
    vi.stubEnv('RBAC_BYPASS', 'true')
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', mode === 'enforce' ? 'true' : '')
    vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', '')
    clearModules()
    if (mode === 'enforce') require(resolve(pluginDir, 'lib/attendance-session-org.cjs')).ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
    const runtime = require(resolve(pluginDir, 'index.cjs'))
    plugin = runtime
    await runtime.activate({
      api: {
        database: { query, transaction: (fn: (trx: { query: typeof query }) => Promise<unknown>) => fn({ query }) }, events: { emit() {} },
        http: { addRoute(verb: string, path: string, handler: Handler) { routes.set(verb + ' ' + path, handler) } },
      },
      services: {
        attendanceMultitableCleaningAuthority: {
          readSeed: async () => ({ requested: true, reason: 'review', canonicalRecordId: record,
            sourceFingerprint: 'fingerprint', sourceCalculationId: operation, sourceCalculationVersion: 1 }),
          readCompleted: async () => [],
        },
        attendanceW4SegmentCalculation: {
          activeCurrent: { listForAnomalyListing: listActiveCurrentAttendanceRecordsForAnomalyListingV1 },
          resolveOrgSegmentCalculationPosture: posture,
          createRecordOperationBoundary: (config: { adapters: AttendanceRecordOperationAdaptersV1 }) =>
            createAttendanceRecordOperationBoundaryV1({
              adapters: config.adapters,
              acquireConnection: async () => ({
                client: { query: async (sql, params) => ({ rows: await query(sql, params) }) },
                release() {},
              }),
            }),
        },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    })
  })
  afterAll(async () => {
    await plugin.deactivate()
    clearModules()
    vi.unstubAllEnvs()
  })

  it('P32092 keeps the anomaly rows and rollout posture in the exact text org', async () => {
    calls.length = 0
    posture.mockClear()
    const res = {
      statusCode: 200, ok: false,
      status(code: number) { this.statusCode = code; return this },
      json(result: { ok: boolean }) { this.ok = result.ok; return this },
    }
    await routes.get('GET /api/attendance/anomalies')!({
      user: { id: actor }, authenticatedTenantId: org, headers: {}, body: {},
      query: { orgId: org, from: day, to: day },
    }, res)
    expect(res).toMatchObject({ statusCode: 200, ok: true })
    const reads = calls.filter(call => call.sql.includes('FROM attendance_current_records'))
    expect(reads).toHaveLength(2)
    for (const read of reads) expect(read.params.slice(0, 2)).toEqual([actor, org])
    expect(posture).toHaveBeenCalledTimes(mode === 'off' ? 1 : 0)
    expect(calls.filter(call => call.params.includes(org.toLowerCase()))).toHaveLength(mode === 'off' ? 1 : 0)
  })

  it.each(cases)('%s keeps the exact org through record preparation and W4 preflight', async (name, path, body) => {
    calls.length = 0
    retryOnce = true
    const res = {
      statusCode: 200, code: '',
      status(code: number) { this.statusCode = code; return this },
      json(result: { error?: { code: string } }) { this.code = result.error?.code ?? ''; return this },
    }
    await routes.get('POST /api/attendance' + path)!({
      user: { id: actor }, authenticatedTenantId: org, query: { orgId: org }, headers: {},
      params: { recordId: 'rec_proposal', id: record }, body,
    }, res)
    const reads = calls.filter(call => call.sql.includes('WHERE r.id = $1::uuid AND r.org_id = $2'))
    expect(reads.length, res.code).toBeGreaterThanOrEqual(2)
    for (const read of reads) expect(read.params).toEqual([record, org])
    const lowerOrgBinds = calls.filter(call => call.params.includes(org.toLowerCase()))
    if (mode === 'enforce') {
      expect(lowerOrgBinds).toHaveLength(0)
      expect(res.code).toBe('W4C3C_RECORD_ORG_OUTSIDE_W4_DOMAIN')
      if (name === 'cleaning') expect(res.statusCode).toBe(422)
      expect(calls.filter(call => /^\s*(INSERT|UPDATE|DELETE)\b/.test(call.sql))).toEqual([])
    } else {
      // Historical W4 rollout/registry identity canonicalizes the same text to lowercase.
      expect(lowerOrgBinds.length).toBeGreaterThan(0)
      if (name === 'cleaning') {
        expect(res.statusCode).toBe(503)
        expect(res.code).toBe('ATTENDANCE_CLEANING_UNAVAILABLE')
      }
    }
  })
})
