import { createRequire } from 'node:module'
import { Readable } from 'node:stream'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { validateAttendanceIanaTimezoneV1 } from '../../src/attendance/w4c1-strict-time'
import { parseCanonicalAttendanceUserIdV1 } from '../../src/attendance/w4c0-identity'
import {
  buildAttendanceImportAttributionFreezeV1,
  buildAttendanceImportPolicySourceProofV1,
} from '../../src/attendance/w4c3a-import-proof'
import { AttendanceSyncImportError } from '../../src/attendance/w4c3a-sync-import-kernel'

const require = createRequire(import.meta.url)
const fsp = require('node:fs/promises')
const fs = require('node:fs')
// These unit seams exercise scheduling/RBAC, not timezone source resolution.
// Supply the trusted guard collaborator; native runtime tests prove its SQL/locks.
const runtimeModule = require('../../../../plugins/plugin-attendance/lib/attendance-timezone-runtime.cjs')
const originalRuntimeFactory = runtimeModule.createAttendanceTimezoneRuntime
const verifyTimezoneSource = vi.fn(async () => {})
const prepareTimezoneSource = vi.fn(async (_trx: unknown, input: { orgId: string }) => {
  expect(input.orgId).toBeTruthy()
  return verifyTimezoneSource
})
runtimeModule.createAttendanceTimezoneRuntime = (deps: unknown) => ({
  ...originalRuntimeFactory(deps),
  prepareSourceChange: prepareTimezoneSource,
})
delete require.cache[require.resolve('../../../../plugins/plugin-attendance/index.cjs')]
const attendancePlugin = require('../../../../plugins/plugin-attendance/index.cjs')

runtimeModule.createAttendanceTimezoneRuntime = originalRuntimeFactory
afterAll(() => {
  const key = require.resolve('../../../../plugins/plugin-attendance/index.cjs')
  if (require.cache[key]?.exports === attendancePlugin) delete require.cache[key]
})

type RouteHandler = (req: any, res: any, next: any) => Promise<void>
type CommitSyncImportPlan = (input: unknown) => Promise<unknown>

const importEmployeeId = '00000000-0000-4000-8000-000000000421'
const importEmployeeIdentifiers = [importEmployeeId, 'worker@example.test', 'worker-login', '+86 138-0000-0000']

function syncImportResult(batchId: string, itemId: string) {
  return {
    batchId,
    imported: 1,
    processedRows: 1,
    failedRows: 0,
    elapsedMs: 1,
    engine: 'row',
    recordUpsertStrategy: 'row',
    items: [{
      id: itemId,
      userId: importEmployeeId,
      workDate: '2026-06-10',
      engine: null,
    }],
    itemsTruncated: false,
    skipped: [],
    csvWarnings: [],
    groupWarnings: [],
    meta: {},
  }
}

const originalRbacBypass = process.env.RBAC_BYPASS
const originalAsyncEnabled = process.env.ATTENDANCE_IMPORT_ASYNC_ENABLED
const originalDefaultNotificationChannel = process.env.ATTENDANCE_NOTIFICATION_DEFAULT_CHANNEL

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[name]
    return
  }
  process.env[name] = value
}

function createResponse() {
  return {
    statusCode: 200,
    body: undefined as unknown,
    headersSent: false,
    headers: {} as Record<string, string>,
    status(code: number) {
      this.statusCode = code
      return this
    },
    json(body: unknown) {
      this.body = body
      this.headersSent = true
      return this
    },
    send(body: unknown) {
      this.body = body
      this.headersSent = true
      return this
    },
    setHeader(name: string, value: string) {
      this.headers[name] = value
      return this
    },
  }
}

async function createHarness(
  rbacBypass = 'true',
  commitSyncImportPlan?: CommitSyncImportPlan,
  attendanceW4SegmentCalculation?: Record<string, unknown>,
  queue?: { add: ReturnType<typeof vi.fn> },
  cancelRoundEntry?: Record<string, unknown>,
) {
  process.env.RBAC_BYPASS = rbacBypass
  process.env.ATTENDANCE_IMPORT_ASYNC_ENABLED = 'false'

  const routes = new Map<string, RouteHandler>()
  const db = {
    __w4CanonicalTrx: true as const,
    query: vi.fn(async () => {
      throw new Error('db disabled in unit harness')
    }),
    transaction: vi.fn(async (callback: (client: unknown) => unknown) => callback(db)),
  }
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }
  const eventEmit = vi.fn()

  await attendancePlugin.activate({
    api: {
      database: db,
      events: { emit: eventEmit },
      http: {
        addRoute(method: string, path: string, handler: RouteHandler) {
          routes.set(`${method.toUpperCase()} ${path}`, handler)
        },
      },
    },
    services: {
      queue,
      // Product entry v2 phase A: plugin-attendance registers the two cancel-round routes only when
      // core lends it this port. A stub that must never be reached — every case below is answered
      // by the UUID guard before any lookup.
      approvalCancelRoundEntry: {
        canReadDocument: vi.fn(async () => {
          throw new Error('cancel-round entry port must not be reached in the unit harness')
        }),
        readRoundSummary: vi.fn(async () => {
          throw new Error('cancel-round entry port must not be reached in the unit harness')
        }),
        launch: vi.fn(async () => {
          throw new Error('cancel-round entry port must not be reached in the unit harness')
        }),
        // A2 / C2: the routes register only when all six methods are present.
        decide: vi.fn(async () => {
          throw new Error('cancel-round entry port must not be reached in the unit harness')
        }),
        withdraw: vi.fn(async () => {
          throw new Error('cancel-round entry port must not be reached in the unit harness')
        }),
        // C2: all six methods, or none of the cancel-round routes registers.
        listSeatedPendingRounds: vi.fn(async () => {
          throw new Error('cancel-round entry port must not be reached in the unit harness')
        }),
        ...(cancelRoundEntry ?? {}),
      },
      attendanceW4SegmentCalculation: {
        validateIanaTimezone: validateAttendanceIanaTimezoneV1,
        // This UUID/RBAC harness represents the default organization only.
        // Native approval-org tests exercise membership-based writer derivation.
        deriveApprovalInstanceOrgIdForAttendanceSubjectV1: async ({ requestNamedOrgId }: { requestNamedOrgId: string | null }) =>
          requestNamedOrgId === null || requestNamedOrgId === 'default'
            ? { ok: true, orgId: 'default' }
            : { ok: false, reason: 'selector_not_permitted' },

        resolveOrgSegmentCalculationPosture: async () => ({
          effectiveState: 'legacy',
          referenceSegments: false,
        }),
        createRequestOperationBoundary: ({ adapters }: { adapters: Record<string, any> }) => ({
          execute: async (input: Record<string, any>) => db.transaction(async (trx: any) => {
            const operation = {
              operationId: input.operationId ?? null,
              correlationId: input.correlationId,
              acceptedWritePosture: 'legacy_projection_only',
              // Mirror the real W4C-3b boundary's context shape (#4899 residual R4): the legacy
              // posture this double emulates resolves referenceSegments false.
              referenceSegments: false,
              routeVariant: input.routeVariant ?? null,
            }
            const adapter = adapters[input.kind]
            await adapter.prepareIdentity(trx, input.routeInput, operation)
            const prepared = await adapter.prepare(trx, input.routeInput, operation)
            const result = await adapter.execute(trx, prepared, operation)
            return { kind: 'legacy', response: result.response }
          }),
        }),
        ...(attendanceW4SegmentCalculation ?? {}),
        ...(commitSyncImportPlan ? {
            commitSyncImportPlan,
            buildImportAttributionFreeze: buildAttendanceImportAttributionFreezeV1,
            buildImportPolicySourceProof: buildAttendanceImportPolicySourceProofV1,
        } : {}),
      },
    },
    logger,
  })

  db.query.mockClear()
  db.transaction.mockClear()

  return { db, eventEmit, logger, routes }
}

async function invokeRoute(
  routes: Map<string, RouteHandler>,
  key: string,
  options: { params?: Record<string, string>; body?: unknown; query?: Record<string, unknown>; headers?: Record<string, unknown>; user?: Record<string, unknown>; authenticatedTenantId?: string } = {},
) {
  const handler = routes.get(key)
  expect(handler, key).toBeTypeOf('function')
  const res = createResponse()
  await handler?.(
    {
      params: options.params ?? {},
      body: options.body ?? {},
      query: options.query ?? {},
      headers: options.headers ?? {},
      user: options.user ?? { id: 'attendance-user-1', orgId: 'default' },
      authenticatedTenantId: options.authenticatedTenantId,
      ip: '127.0.0.1',
      get: vi.fn(() => undefined),
    },
    res,
    vi.fn(),
  )
  return res
}

const scheduleGroupId = '00000000-0000-4000-8000-000000000301'
const scheduleGroupMemberId = '00000000-0000-4000-8000-000000000302'
const shiftId = '00000000-0000-4000-8000-000000000303'
const shiftAssignmentId = '00000000-0000-4000-8000-000000000304'
const rotationRuleId = '00000000-0000-4000-8000-000000000305'
const rotationAssignmentId = '00000000-0000-4000-8000-000000000306'
const attendanceGroupId = '00000000-0000-4000-8000-000000000307'
const attendanceRequestId = '00000000-0000-4000-8000-000000000308'
const approvalInstanceId = 'apv_00000000-0000-4000-8000-000000000309'
const missedPunchRecordId = '00000000-0000-4000-8000-000000000310'
const missedPunchAlphaRecordId = '00000000-0000-4000-8000-000000000abc'
const missedPunchDeliveryId = '00000000-0000-4000-8000-000000000311'

function scheduleGroupRow(overrides: Record<string, unknown> = {}) {
  return {
    id: scheduleGroupId,
    org_id: 'default',
    name: 'Line A',
    code: 'line-a',
    description: null,
    attendance_group_id: null,
    parent_id: null,
    department_ref: null,
    source: 'manual',
    is_active: true,
    created_by: 'admin-1',
    updated_by: 'admin-1',
    created_at: '2026-05-30T10:00:00.000Z',
    updated_at: '2026-05-30T10:00:00.000Z',
    ...overrides,
  }
}

function schedulerScopeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'scope-1',
    org_id: 'default',
    subject_type: 'user',
    subject_ref: 'scheduler-1',
    actions: ['dispatch'],
    scope: {
      scheduleGroupIds: [scheduleGroupId],
      attendanceGroupIds: [],
      userIds: ['worker-1'],
      departments: [],
      roles: [],
      roleTags: [],
    },
    is_active: true,
    created_at: '2026-05-30T10:00:00.000Z',
    updated_at: '2026-05-30T10:00:00.000Z',
    ...overrides,
  }
}

function schedulerScopeEditRow(overrides: Record<string, unknown> = {}) {
  return schedulerScopeRow({
    actions: ['edit'],
    scope: {
      scheduleGroupIds: [scheduleGroupId],
      attendanceGroupIds: [],
      userIds: [],
      departments: [],
      roles: [],
      roleTags: [],
    },
    ...overrides,
  })
}

function schedulerScopeViewRow(overrides: Record<string, unknown> = {}) {
  return schedulerScopeRow({
    actions: ['view'],
    scope: {
      scheduleGroupIds: [scheduleGroupId],
      attendanceGroupIds: [],
      userIds: [],
      departments: [],
      roles: [],
      roleTags: [],
    },
    ...overrides,
  })
}

function schedulerScopeClearRow(overrides: Record<string, unknown> = {}) {
  return schedulerScopeRow({
    actions: ['clear'],
    scope: {
      scheduleGroupIds: [],
      attendanceGroupIds: [attendanceGroupId],
      userIds: [],
      departments: [],
      roles: [],
      roleTags: [],
    },
    ...overrides,
  })
}

function schedulerScopeFixedScheduleRow(actions: string[], overrides: Record<string, unknown> = {}) {
  return schedulerScopeRow({
    actions,
    scope: {
      scheduleGroupIds: [],
      attendanceGroupIds: [attendanceGroupId],
      userIds: [],
      departments: [],
      roles: [],
      roleTags: [],
    },
    ...overrides,
  })
}

function schedulerScopeApproveRow(overrides: Record<string, unknown> = {}) {
  return schedulerScopeRow({
    actions: ['approve'],
    scope: {
      scheduleGroupIds: [scheduleGroupId],
      attendanceGroupIds: [],
      userIds: [],
      departments: [],
      roles: [],
      roleTags: [],
    },
    ...overrides,
  })
}

function schedulerScopeExportRow(overrides: Record<string, unknown> = {}) {
  return schedulerScopeRow({
    actions: ['export'],
    scope: {
      scheduleGroupIds: [scheduleGroupId],
      attendanceGroupIds: [],
      userIds: [],
      departments: [],
      roles: [],
      roleTags: [],
    },
    ...overrides,
  })
}

function schedulerScopeImportRow(overrides: Record<string, unknown> = {}) {
  return schedulerScopeRow({
    actions: ['import'],
    scope: {
      scheduleGroupIds: [scheduleGroupId],
      attendanceGroupIds: [],
      userIds: [],
      departments: [],
      roles: [],
      roleTags: [],
    },
    ...overrides,
  })
}

function schedulerScopeRemindRow(overrides: Record<string, unknown> = {}) {
  return schedulerScopeRow({
    actions: ['remind'],
    scope: {
      scheduleGroupIds: [],
      attendanceGroupIds: [],
      userIds: ['worker-1'],
      departments: [],
      roles: [],
      roleTags: [],
    },
    ...overrides,
  })
}

function scheduleGroupMemberRow(overrides: Record<string, unknown> = {}) {
  return {
    id: scheduleGroupMemberId,
    org_id: 'default',
    schedule_group_id: scheduleGroupId,
    user_id: 'worker-1',
    effective_from: '2026-06-01',
    effective_to: null,
    role: 'member',
    source: 'manual',
    created_by: 'scheduler-1',
    updated_by: 'scheduler-1',
    created_at: '2026-05-30T10:00:00.000Z',
    updated_at: '2026-05-30T10:00:00.000Z',
    ...overrides,
  }
}

function shiftRow(overrides: Record<string, unknown> = {}) {
  return {
    id: shiftId,
    org_id: 'default',
    name: 'Day Shift',
    timezone: 'UTC',
    work_start_time: '09:00',
    work_end_time: '18:00',
    is_overnight: false,
    late_grace_minutes: 10,
    early_grace_minutes: 10,
    rounding_minutes: 5,
    working_days: [1, 2, 3, 4, 5],
    ...overrides,
  }
}

function shiftAssignmentRow(overrides: Record<string, unknown> = {}) {
  return {
    id: shiftAssignmentId,
    org_id: 'default',
    user_id: 'worker-1',
    shift_id: shiftId,
    start_date: '2026-06-10',
    end_date: null,
    is_active: true,
    created_at: '2026-05-30T10:00:00.000Z',
    updated_at: '2026-05-30T10:00:00.000Z',
    ...overrides,
  }
}

function shiftAssignmentListRow(overrides: Record<string, unknown> = {}) {
  return {
    ...shiftAssignmentRow(),
    shift_name: 'Day Shift',
    shift_timezone: 'UTC',
    shift_work_start_time: '09:00',
    shift_work_end_time: '18:00',
    shift_is_overnight: false,
    shift_late_grace_minutes: 10,
    shift_early_grace_minutes: 10,
    shift_rounding_minutes: 5,
    shift_working_days: [1, 2, 3, 4, 5],
    ...overrides,
  }
}

function rotationAssignmentRow(overrides: Record<string, unknown> = {}) {
  return {
    id: rotationAssignmentId,
    org_id: 'default',
    user_id: 'worker-1',
    rotation_rule_id: rotationRuleId,
    start_date: '2026-06-10',
    end_date: null,
    is_active: true,
    created_at: '2026-05-30T10:00:00.000Z',
    updated_at: '2026-05-30T10:00:00.000Z',
    ...overrides,
  }
}

function rotationAssignmentListRow(overrides: Record<string, unknown> = {}) {
  return {
    ...rotationAssignmentRow(),
    rotation_name: 'Weekly Rotation',
    rotation_timezone: 'UTC',
    rotation_shift_sequence: [shiftId],
    rotation_is_active: true,
    ...overrides,
  }
}

function attendanceGroupRow(overrides: Record<string, unknown> = {}) {
  return {
    id: attendanceGroupId,
    org_id: 'default',
    name: 'Ops Team',
    code: 'ops-team',
    timezone: 'UTC',
    rule_set_id: null,
    description: 'unit-test',
    attendance_type: 'fixed_shift',
    member_count: 1,
    created_at: '2026-05-29T20:00:00.000Z',
    updated_at: '2026-05-29T20:00:00.000Z',
    ...overrides,
  }
}

function attendanceRequestRow(overrides: Record<string, unknown> = {}) {
  return {
    id: attendanceRequestId,
    user_id: 'worker-1',
    org_id: 'default',
    work_date: '2026-06-10',
    request_type: 'leave',
    requested_in_at: null,
    requested_out_at: null,
    reason: 'annual leave',
    status: 'pending',
    approval_instance_id: approvalInstanceId,
    metadata: {
      minutes: 60,
      approvalFlow: {
        steps: [
          { name: 'Line lead', approverUserIds: ['scheduler-1'], approverRoleIds: [] },
          { name: 'HR', approverUserIds: ['hr-1'], approverRoleIds: [] },
        ],
        currentStep: 0,
      },
    },
    created_at: '2026-05-30T10:00:00.000Z',
    updated_at: '2026-05-30T10:00:00.000Z',
    ...overrides,
  }
}

function attendanceRecordRow(overrides: Record<string, unknown> = {}) {
  return {
    user_id: 'worker-1',
    org_id: 'default',
    work_date: '2026-06-10',
    timezone: 'UTC',
    first_in_at: '2026-06-10T09:00:00.000Z',
    last_out_at: '2026-06-10T18:00:00.000Z',
    work_minutes: 480,
    late_minutes: 0,
    early_leave_minutes: 0,
    status: 'normal',
    is_workday: true,
    meta: {},
    user_name: 'Worker One',
    username: 'worker1',
    employee_no: 'E001',
    department: 'Ops',
    position: 'Operator',
    hire_date: null,
    ...overrides,
  }
}

function approvalInstanceRow(overrides: Record<string, unknown> = {}) {
  return {
    id: approvalInstanceId,
    status: 'pending',
    version: 1,
    current_step: 0,
    current_node_key: 'attendance_request_step_0',
    metadata: {},
    created_at: '2026-05-30T10:00:00.000Z',
    updated_at: '2026-05-30T10:00:00.000Z',
    ...overrides,
  }
}

function fixedScheduleConfigRow(overrides: Record<string, unknown> = {}) {
  return {
    id: '00000000-0000-4000-8000-000000000399',
    org_id: 'default',
    group_id: attendanceGroupId,
    shift_id: shiftId,
    start_date: '2026-06-01',
    end_date: '2026-06-30',
    revision: 1,
    updated_by: 'admin-1',
    created_at: '2026-08-03T00:00:00.000Z',
    updated_at: '2026-08-03T00:00:00.000Z',
    ...overrides,
  }
}

function fixedScheduleQueryResult(sql: string, config = fixedScheduleConfigRow()) {
  if (sql.includes('SELECT id FROM attendance_groups WHERE id = $1')) return { handled: true, rows: [{ id: attendanceGroupId }] }
  if (sql.includes('SELECT * FROM attendance_groups WHERE id = $1')) return { handled: true, rows: [attendanceGroupRow()] }
  if (sql.includes('SELECT * FROM attendance_shifts WHERE id = $1')) return { handled: true, rows: [shiftRow()] }
  // W3 canonical assignability guard: shift FOR SHARE + persisted segment count.
  if (sql.includes('FROM attendance_shifts') && sql.includes('FOR SHARE')) return { handled: true, rows: [shiftRow()] }
  if (sql.includes('SELECT 1 AS present') && sql.includes('FROM attendance_group_members')) return { handled: true, rows: [{ present: 1 }] }
  if (sql.includes('FROM attendance_group_fixed_schedule_configs') && sql.includes('FOR UPDATE')) return { handled: true, rows: [config] }
  if (sql.includes('FROM attendance_shift_segments')) return { handled: true, rows: [{ total: 1 }] }
  if (sql.includes('SELECT DISTINCT user_id') && sql.includes('FROM attendance_group_members')) {
    return { handled: true, rows: [{ user_id: 'worker-1' }] }
  }
  if (sql.includes('pg_advisory_xact_lock')) return { handled: true, rows: [] }
  if (sql.includes('FROM attendance_shift_assignments') && sql.includes('producer_type = $2')) return { handled: true, rows: [] }
  if (sql.includes('FROM attendance_shift_assignments') && sql.includes('user_id = ANY')) return { handled: true, rows: [] }
  if (sql.includes('FROM attendance_rotation_assignments') && sql.includes('user_id = ANY')) return { handled: true, rows: [] }
  if (sql.includes('INSERT INTO attendance_shift_assignments')) return { handled: true, rows: [shiftAssignmentRow()] }
  return { handled: false, rows: [] }
}

function rbacQueryResult(sql: string, params: unknown[] = [], admin = false) {
  if (sql.includes('pg_advisory_xact_lock')) return []
  if (sql.includes('FROM user_roles') && sql.includes('role_id = $2')) return admin ? [{ ok: 1 }] : []
  if (sql.includes('FROM user_permissions')) return []
  if (sql.includes('JOIN role_permissions')) return []
  return undefined
}

function attendanceReadOnlyRbacQueryResult(sql: string, params: unknown[] = []) {
  if (sql.includes('FROM user_roles') && sql.includes('role_id = $2')) return []
  if (sql.includes('FROM user_permissions') && params[1] === 'attendance:read') return [{ ok: 1 }]
  if (sql.includes('FROM user_permissions')) return []
  if (sql.includes('JOIN role_permissions')) return []
  return undefined
}

function expectActiveOrgMemberPredicate(sql: string) {
  expect(sql).toContain('FROM user_orgs uo')
  expect(sql).toContain('JOIN users u ON u.id = uo.user_id')
  expect(sql).toContain('uo.org_id = $1')
  expect(sql).toContain('uo.user_id = ANY($2::text[])')
  expect(sql).toContain('uo.is_active = true')
  expect(sql).toContain('u.is_active = true')
  expect(sql).toContain('FOR SHARE OF uo, u')
}

function orgGateDetails(indexes: number[]) {
  return [{
    code: 'USER_NOT_IN_ORG',
    rejectedCount: indexes.length,
    indexes,
  }]
}

function groupManagerProbeResult(
  sql: string,
  params: unknown[] = [],
  options: { userId?: string; groupId?: string; managed?: boolean } = {},
) {
  if (!(sql.includes('FROM attendance_group_managers') && sql.includes('SELECT 1'))) return undefined
  expect(params).toEqual(['default', options.groupId ?? attendanceGroupId, options.userId ?? 'owner-user-1'])
  return options.managed === false ? [] : [{ ok: 1 }]
}

function importIdentifierQueryResult(sql: string, params: unknown[], identifier: string) {
  if (!sql.includes("normalize(COALESCE(u.email, ''), NFKC)")) return undefined
  expect(sql).toContain('uo.org_id = $1')
  expect(sql).toContain('uo.is_active = true')
  expect(sql).toContain('u.is_active = true')
  expect(params[0]).toBe('default')
  expect(params[1]).toEqual([identifier])
  return [{ id: importEmployeeId, email: 'worker@example.test', username: 'worker-login', mobile: '13800000000' }]
}

function actorContextQueryResult(sql: string) {
  if (sql.includes('SELECT name, role FROM users')) return [{ name: 'Scoped scheduler', role: null }]
  if (sql.includes('FROM attendance_group_members m')) return []
  if (sql.includes('SELECT ur.role_id')) return []
  return undefined
}

function requestDecisionIdentityQueryResult(
  sql: string,
  options: {
    platformAdmin?: boolean
    activeMembership?: boolean
    permissions?: string[]
    // Actors the request-party query reports as a party (counterparty or filer) of the request.
    requestParties?: string[]
  } = {},
  params?: unknown[],
) {
  if (sql === "SELECT org_id FROM attendance_requests WHERE id=$1 AND request_type='business_trip'") return []
  if (sql.includes('SELECT id, org_id, user_id, approval_instance_id, request_type')) {
    return [attendanceRequestRow()]
  }
  if (sql.includes('AS request_party')) {
    return [{ request_party: (options.requestParties ?? []).includes(String(params?.[1])) }]
  }
  if (sql.includes('AS platform_admin') && sql.includes('FROM users u')) {
    return [{ platform_admin: options.platformAdmin ?? false }]
  }
  if (sql.includes('SELECT 1 FROM user_orgs')) {
    return options.activeMembership === false ? [] : [{ ok: 1 }]
  }
  if (sql.includes('SELECT permission_code FROM user_permissions') && sql.includes('UNION')) {
    return (options.permissions ?? []).map(permission_code => ({ permission_code }))
  }
  if (sql.includes("SELECT COALESCE(to_jsonb(u)->'permissions'")) {
    return [{ permissions: [] }]
  }
  return undefined
}

afterEach(async () => {
  restoreEnv('RBAC_BYPASS', originalRbacBypass)
  restoreEnv('ATTENDANCE_IMPORT_ASYNC_ENABLED', originalAsyncEnabled)
  restoreEnv('ATTENDANCE_NOTIFICATION_DEFAULT_CHANNEL', originalDefaultNotificationChannel)
  await attendancePlugin.deactivate()
  vi.restoreAllMocks()
})

describe('attendance UUID route validation', () => {
  it('returns attendance group member counts on list and lookup routes', async () => {
    const { db, routes } = await createHarness()
    const groupId = '00000000-0000-4000-8000-000000000101'
    const groupRow = {
      id: groupId,
      org_id: 'default',
      name: 'Ops Team',
      code: 'ops-team',
      timezone: 'UTC',
      rule_set_id: null,
      description: 'unit-test',
      attendance_type: 'fixed_shift',
      member_count: 3,
      created_at: '2026-05-29T20:00:00.000Z',
      updated_at: '2026-05-29T20:00:00.000Z',
    }

    db.query
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([groupRow])

    const listRes = await invokeRoute(routes, 'GET /api/attendance/groups')

    expect(listRes.statusCode).toBe(200)
    expect(listRes.body).toMatchObject({
      ok: true,
      data: {
        items: [
          {
            id: groupId,
            memberCount: 3,
            member_count: 3,
          },
        ],
        total: 1,
      },
    })
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('attendance_group_members'),
      ['default', 50, 0],
    )

    db.query.mockClear()
    db.query
      .mockResolvedValueOnce([groupRow])
      .mockResolvedValueOnce([{ total: 4 }])

    const lookupRes = await invokeRoute(routes, 'GET /api/attendance/groups/:id', {
      params: { id: groupId },
    })

    expect(lookupRes.statusCode).toBe(200)
    expect(lookupRes.body).toMatchObject({
      ok: true,
      data: {
        id: groupId,
        memberCount: 4,
        member_count: 4,
      },
    })
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('attendance_group_members'),
      [groupId, 'default'],
    )
  })

  it('persists attendance group type on create and rejects type changes on update', async () => {
    const { db, routes } = await createHarness()
    const groupId = '00000000-0000-4000-8000-000000000101'
    const createdAt = '2026-05-29T20:00:00.000Z'
    const groupRow = {
      id: groupId,
      org_id: 'default',
      name: 'Ops Team',
      code: 'ops-team',
      timezone: 'UTC',
      rule_set_id: null,
      description: 'unit-test',
      attendance_type: 'scheduled_shift',
      created_at: createdAt,
      updated_at: createdAt,
    }

    db.query.mockResolvedValueOnce([groupRow])

    const createRes = await invokeRoute(routes, 'POST /api/attendance/groups', {
      body: {
        name: 'Ops Team',
        code: 'ops-team',
        timezone: 'UTC',
        attendanceType: 'scheduled-shift',
        description: 'unit-test',
      },
    })

    expect(createRes.statusCode).toBe(200)
    expect(createRes.body).toMatchObject({
      ok: true,
      data: {
        id: groupId,
        attendanceType: 'scheduled_shift',
        attendance_type: 'scheduled_shift',
      },
    })
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('attendance_type'),
      expect.arrayContaining(['scheduled_shift']),
    )

    db.query.mockClear()
    db.query.mockResolvedValueOnce([
      {
        ...groupRow,
        attendance_type: 'fixed_shift',
      },
    ])

    const updateRes = await invokeRoute(routes, 'PUT /api/attendance/groups/:id', {
      params: { id: groupId },
      body: {
        name: 'Ops Team',
        code: 'ops-team',
        timezone: 'UTC',
        attendanceType: 'free_time',
        description: 'unit-test',
      },
    })

    expect(updateRes.statusCode).toBe(409)
    expect(updateRes.body).toMatchObject({
      ok: false,
      error: {
        code: 'ATTENDANCE_GROUP_TYPE_LOCKED',
      },
    })
    expect(db.query).toHaveBeenCalledTimes(1)
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('SELECT * FROM attendance_groups'),
      [groupId, 'default'],
    )
  })

  it('manages attendance group owners separately from attendance members', async () => {
    const { db, routes } = await createHarness()
    const groupId = '00000000-0000-4000-8000-000000000101'
    const managerId = '00000000-0000-4000-8000-000000000201'
    const createdAt = '2026-05-29T22:00:00.000Z'
    const managerRow = {
      id: managerId,
      org_id: 'default',
      group_id: groupId,
      user_id: 'owner-user-1',
      role: 'owner',
      created_by: 'attendance-user-1',
      created_at: createdAt,
      updated_at: createdAt,
    }

    db.query
      .mockResolvedValueOnce([{ id: groupId }])
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([managerRow])

    const listRes = await invokeRoute(routes, 'GET /api/attendance/groups/:id/managers', {
      params: { id: groupId },
    })

    expect(listRes.statusCode).toBe(200)
    expect(listRes.body).toMatchObject({
      ok: true,
      data: {
        items: [
          {
            id: managerId,
            groupId,
            userId: 'owner-user-1',
            role: 'owner',
            createdBy: 'attendance-user-1',
          },
        ],
        total: 1,
      },
    })
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('attendance_group_managers'),
      ['default', groupId, 50, 0],
    )
    expect(db.query.mock.calls.map(call => String(call[0])).join('\n')).not.toContain('attendance_group_members')

    db.query.mockClear()
    db.query
      .mockResolvedValueOnce([{ id: groupId }])
      .mockResolvedValueOnce([{ user_id: 'owner-user-1' }])
      .mockResolvedValueOnce([{ ...managerRow, role: 'sub_owner' }])

    const createRes = await invokeRoute(routes, 'POST /api/attendance/groups/:id/managers', {
      params: { id: groupId },
      body: {
        userId: 'owner-user-1',
        role: 'sub-owner',
      },
    })

    expect(createRes.statusCode).toBe(200)
    expect(createRes.body).toMatchObject({
      ok: true,
      data: {
        id: managerId,
        groupId,
        userId: 'owner-user-1',
        role: 'sub_owner',
        createdBy: 'attendance-user-1',
      },
    })
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('attendance_group_managers'),
      ['default', groupId, 'owner-user-1', 'sub_owner', 'attendance-user-1'],
    )
    expectActiveOrgMemberPredicate(db.query.mock.calls.map(call => String(call[0])).join('\n'))

    db.query.mockClear()
    db.query
      .mockResolvedValueOnce([{ id: groupId }])
      .mockResolvedValueOnce([{ id: managerId }])

    const deleteRes = await invokeRoute(routes, 'DELETE /api/attendance/groups/:id/managers/:managerId', {
      params: { id: groupId, managerId },
    })

    expect(deleteRes.statusCode).toBe(200)
    expect(deleteRes.body).toMatchObject({
      ok: true,
      data: {
        id: managerId,
      },
    })
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('attendance_group_managers'),
      [managerId, 'default', groupId],
    )
  })

  it('rejects invalid attendance group manager roles before writing', async () => {
    const { db, routes } = await createHarness()
    const groupId = '00000000-0000-4000-8000-000000000101'

    const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/managers', {
      params: { id: groupId },
      body: {
        userId: 'owner-user-1',
        role: 'manager',
      },
    })

    expect(res.statusCode).toBe(400)
    expect(res.body).toMatchObject({
      ok: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'role must be owner or sub_owner',
      },
    })
    expect(db.query).not.toHaveBeenCalled()
  })

  it('lets an owner add members of a managed group and emits a values-free change event', async () => {
    const { db, eventEmit, routes } = await createHarness('false')
    const groupId = attendanceGroupId
    const ownerUserId = 'owner-user-1'
    const memberRow = {
      id: scheduleGroupMemberId,
      org_id: 'default',
      group_id: groupId,
      user_id: 'member-user-2',
      created_at: '2026-05-30T10:00:00.000Z',
      updated_at: '2026-05-30T10:00:00.000Z',
    }

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, false)
      if (rbac !== undefined) return rbac
      const probe = groupManagerProbeResult(sql, params, { userId: ownerUserId, groupId, managed: true })
      if (probe !== undefined) return probe
      if (sql.includes('SELECT id FROM attendance_groups WHERE id = $1')) {
        expect(params).toEqual([groupId, 'default'])
        return [{ id: groupId }]
      }
      if (sql.includes('FROM user_orgs uo') && sql.includes('JOIN users u')) {
        expect(params).toEqual(['default', ['member-user-2']])
        return [{ user_id: 'member-user-2' }]
      }
      if (sql.includes('INSERT INTO attendance_group_members')) {
        expect(params).toEqual(['default', groupId, 'member-user-2'])
        return [memberRow]
      }
      throw new Error(`unexpected SQL: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/members', {
      params: { id: groupId },
      body: { userId: 'member-user-2' },
      user: { id: ownerUserId, orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ ok: true, data: { items: [{ userId: 'member-user-2' }] } })
    expect(db.transaction).toHaveBeenCalledTimes(1)
    const sql = db.query.mock.calls.map(([text]) => String(text)).join('\n')
    expect(sql).toContain('FROM attendance_group_managers')
    expect(sql).toContain("role IN ('owner', 'sub_owner')")
    expectActiveOrgMemberPredicate(sql)
    expect(eventEmit).toHaveBeenCalledWith('attendance.group.members.changed', {
      orgId: 'default',
      groupId,
      actorId: ownerUserId,
      action: 'add',
      scope: 'managed',
      count: 1,
    })
  })

  // #6045 / #6047: inactive, other-org, and nonexistent ids are one predicate
  // (no active user_orgs ∩ users row). The route must not distinguish them, and
  // must not insert any roster row — including the valid ids in a mixed batch.
  describe('attendance group roster active-org gate', () => {
    const ownerUserId = 'owner-user-1'
    const memberRow = {
      id: scheduleGroupMemberId,
      org_id: 'default',
      group_id: attendanceGroupId,
      user_id: 'member-user-2',
      created_at: '2026-05-30T10:00:00.000Z',
      updated_at: '2026-05-30T10:00:00.000Z',
    }
    const managerId = '00000000-0000-4000-8000-000000000201'
    const createdAt = '2026-05-29T22:00:00.000Z'

    function installOwnerMemberWriteMock(
      db: { query: { mockImplementation: (impl: (sql: string, params?: unknown[]) => Promise<unknown>) => void } },
      activeUserIds: string[],
    ) {
      db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
        const rbac = rbacQueryResult(sql, params, false)
        if (rbac !== undefined) return rbac
        const probe = groupManagerProbeResult(sql, params, {
          userId: ownerUserId,
          groupId: attendanceGroupId,
          managed: true,
        })
        if (probe !== undefined) return probe
        if (sql.includes('SELECT id FROM attendance_groups WHERE id = $1')) return [{ id: attendanceGroupId }]
        if (sql.includes('FROM user_orgs uo') && sql.includes('JOIN users u')) {
          const requested = Array.isArray(params[1]) ? params[1].map(String) : []
          return requested
            .filter((userId) => activeUserIds.includes(userId))
            .map((user_id) => ({ user_id }))
        }
        if (sql.includes('INSERT INTO attendance_group_members')) {
          return [{ ...memberRow, user_id: params[2] }]
        }
        throw new Error(`unexpected SQL: ${sql}`)
      })
    }

    function installAdminManagerWriteMock(
      db: { query: { mockImplementation: (impl: (sql: string, params?: unknown[]) => Promise<unknown>) => void } },
      activeUserIds: string[],
    ) {
      db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('SELECT id FROM attendance_groups WHERE id = $1')) return [{ id: attendanceGroupId }]
        if (sql.includes('FROM user_orgs uo') && sql.includes('JOIN users u')) {
          const requested = Array.isArray(params[1]) ? params[1].map(String) : []
          return requested
            .filter((userId) => activeUserIds.includes(userId))
            .map((user_id) => ({ user_id }))
        }
        if (sql.includes('INSERT INTO attendance_group_managers')) {
          return [{
            id: managerId,
            org_id: 'default',
            group_id: attendanceGroupId,
            user_id: params[2],
            role: params[3],
            created_by: params[4],
            created_at: createdAt,
            updated_at: createdAt,
          }]
        }
        throw new Error(`unexpected SQL: ${sql}`)
      })
    }

    it.each([
      ['inactive user', 'inactive-user'],
      ['user from another org', 'other-org-user'],
      ['nonexistent user', 'missing-user'],
    ])('rejects an owner member add for %s without inserting', async (_label, userId) => {
      const { db, eventEmit, routes } = await createHarness('false')
      installOwnerMemberWriteMock(db, ['member-user-2'])

      const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/members', {
        params: { id: attendanceGroupId },
        body: { userId },
        user: { id: ownerUserId, orgId: 'default' },
      })

      expect(res.statusCode).toBe(404)
      expect(res.body).toEqual({
        ok: false,
        error: {
          code: 'USER_NOT_IN_ORG',
          message: 'Target user is not an active member of this org',
          details: orgGateDetails([0]),
        },
      })
      const sql = db.query.mock.calls.map(([text]) => String(text)).join('\n')
      expectActiveOrgMemberPredicate(sql)
      expect(sql).not.toContain('INSERT INTO attendance_group_members')
      expect(eventEmit).not.toHaveBeenCalled()
      expect(db.transaction).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['inactive user', 'inactive-user'],
      ['user from another org', 'other-org-user'],
      ['nonexistent user', 'missing-user'],
    ])('rejects an admin manager add for %s without inserting', async (_label, userId) => {
      const { db, routes } = await createHarness()
      installAdminManagerWriteMock(db, ['owner-user-1'])

      const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/managers', {
        params: { id: attendanceGroupId },
        body: { userId, role: 'owner' },
      })

      expect(res.statusCode).toBe(404)
      expect(res.body).toEqual({
        ok: false,
        error: {
          code: 'USER_NOT_IN_ORG',
          message: 'Target user is not an active member of this org',
          details: orgGateDetails([0]),
        },
      })
      const sql = db.query.mock.calls.map(([text]) => String(text)).join('\n')
      expectActiveOrgMemberPredicate(sql)
      expect(sql).not.toContain('INSERT INTO attendance_group_managers')
      expect(db.transaction).toHaveBeenCalledTimes(1)
    })

    it('rejects a mixed member batch before inserting the valid id', async () => {
      const { db, eventEmit, routes } = await createHarness('false')
      installOwnerMemberWriteMock(db, ['member-user-2'])

      const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/members', {
        params: { id: attendanceGroupId },
        body: { userIds: ['member-user-2', 'not-in-this-org'] },
        user: { id: ownerUserId, orgId: 'default' },
      })

      expect(res.statusCode).toBe(404)
      expect(res.body).toEqual({
        ok: false,
        error: {
          code: 'USER_NOT_IN_ORG',
          message: 'Target user is not an active member of this org',
          details: orgGateDetails([1]),
        },
      })
      const sql = db.query.mock.calls.map(([text]) => String(text)).join('\n')
      expectActiveOrgMemberPredicate(sql)
      const membershipCall = db.query.mock.calls.find(([text]) => String(text).includes('FROM user_orgs uo'))
      expect(membershipCall?.[1]).toEqual(['default', ['member-user-2', 'not-in-this-org']])
      expect(sql).not.toContain('INSERT INTO attendance_group_members')
      expect(eventEmit).not.toHaveBeenCalled()
    })

    it('lets an admin add an active org member as a group manager', async () => {
      const { db, routes } = await createHarness()
      installAdminManagerWriteMock(db, ['owner-user-1'])

      const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/managers', {
        params: { id: attendanceGroupId },
        body: { userId: 'owner-user-1', role: 'owner' },
      })

      expect(res.statusCode).toBe(200)
      expect(res.body).toMatchObject({
        ok: true,
        data: { userId: 'owner-user-1', role: 'owner', groupId: attendanceGroupId },
      })
      expect(db.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO attendance_group_managers'),
        ['default', attendanceGroupId, 'owner-user-1', 'owner', 'attendance-user-1'],
      )
      expectActiveOrgMemberPredicate(db.query.mock.calls.map(([text]) => String(text)).join('\n'))
    })
  })

  it('preserves group-manager authorization for the independent team-availability read', async () => {
    const { db, routes } = await createHarness('false')
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = attendanceReadOnlyRbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      if (sql.includes('FROM attendance_group_managers') && sql.includes('SELECT 1')) {
        expect(params).toEqual(['default', attendanceGroupId, 'owner-user-1'])
        return [{ ok: 1 }]
      }
      if (sql.includes('FROM attendance_groups')) return []
      throw new Error(`unexpected SQL: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/team-availability', {
      query: { groupId: attendanceGroupId, from: '2026-06-01', to: '2026-06-01' },
      user: { id: 'owner-user-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(404)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    expect(db.query.mock.calls.map(call => String(call[0])).join('\n')).toContain('FROM attendance_group_managers')
  })

  it('rejects non-manager member writes without touching membership rows', async () => {
    const { db, routes } = await createHarness('false')
    const groupId = '00000000-0000-4000-8000-000000000101'

    db.query.mockImplementation(async (sql: string) => {
      const text = String(sql)
      if (text.includes('FROM user_roles') && text.includes('role_id = $2')) return []
      if (text.includes('FROM user_permissions')) return []
      if (text.includes('JOIN role_permissions')) return []
      if (text.includes('FROM attendance_group_managers') && text.includes('SELECT 1')) return []
      throw new Error(`unexpected SQL: ${text}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/members', {
      params: { id: groupId },
      body: { userId: 'member-user-1' },
      user: { id: 'not-a-manager', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({
      ok: false,
      error: {
        code: 'FORBIDDEN',
      },
    })
    expect(db.transaction).not.toHaveBeenCalled()
    expect(db.query.mock.calls.map(call => String(call[0])).join('\n')).not.toContain('INSERT INTO attendance_group_members')
  })

  it('keeps attendance group owner roster management admin-only', async () => {
    const { db, routes } = await createHarness('false')
    const groupId = '00000000-0000-4000-8000-000000000101'

    db.query.mockImplementation(async (sql: string) => {
      const text = String(sql)
      if (text.includes('FROM user_roles') && text.includes('role_id = $2')) return []
      if (text.includes('FROM user_permissions')) return []
      if (text.includes('JOIN role_permissions')) return []
      throw new Error(`unexpected SQL: ${text}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/managers', {
      params: { id: groupId },
      body: {
        userId: 'owner-user-2',
        role: 'owner',
      },
      user: { id: 'owner-user-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({
      ok: false,
      error: {
        code: 'FORBIDDEN',
      },
    })
    expect(db.query.mock.calls.map(call => String(call[0])).join('\n')).not.toContain('INSERT INTO attendance_group_managers')
  })

  it('lists every attendance group for a full admin and stamps scope=org', async () => {
    const { db, routes } = await createHarness('false')
    const ownedGroupId = '00000000-0000-4000-8000-000000000101'
    const otherGroupId = '00000000-0000-4000-8000-000000000102'
    const groupRow = {
      id: ownedGroupId,
      org_id: 'default',
      name: 'Ops Team',
      code: 'ops-team',
      timezone: 'UTC',
      rule_set_id: null,
      description: 'unit-test',
      attendance_type: 'fixed_shift',
      member_count: 2,
      created_at: '2026-05-29T20:00:00.000Z',
      updated_at: '2026-05-29T20:00:00.000Z',
    }
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, true)
      if (rbac !== undefined) return rbac
      if (sql.includes('COUNT(*)::int AS total') && sql.includes('FROM attendance_groups') && !sql.includes('attendance_group_managers')) {
        return [{ total: 2 }]
      }
      if (sql.includes('FROM attendance_groups g') && !sql.includes('attendance_group_managers')) {
        return [groupRow, { ...groupRow, id: otherGroupId, name: 'Other' }]
      }
      throw new Error(`unexpected SQL: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/groups', {
      user: { id: 'admin-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({
      ok: true,
      data: { total: 2, scope: 'org' },
    })
    expect((res.body as { data: { items: Array<{ id: string }> } }).data.items.map((item) => item.id))
      .toEqual([ownedGroupId, otherGroupId])
    expect(db.query.mock.calls.map(([sql]) => String(sql)).join('\n')).not.toContain('FROM attendance_group_managers')
  })

  it('scopes GET /api/attendance/groups to owner/sub_owner rows for a non-admin manager', async () => {
    const { db, routes } = await createHarness('false')
    const ownedGroupId = '00000000-0000-4000-8000-000000000101'
    const groupRow = {
      id: ownedGroupId,
      org_id: 'default',
      name: 'Owned Team',
      code: 'owned',
      timezone: 'UTC',
      rule_set_id: null,
      description: 'unit-test',
      attendance_type: 'fixed_shift',
      member_count: 1,
      created_at: '2026-05-29T20:00:00.000Z',
      updated_at: '2026-05-29T20:00:00.000Z',
    }
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, false)
      if (rbac !== undefined) return rbac
      if (
        sql.includes('SELECT group_id')
        && sql.includes('FROM attendance_group_managers')
        && !sql.includes('FROM attendance_groups')
      ) {
        expect(params).toEqual(['default', 'owner-user-1'])
        return [{ group_id: ownedGroupId }]
      }
      if (sql.includes('COUNT(*)::int AS total') && sql.includes('FROM attendance_groups g') && sql.includes('attendance_group_managers')) {
        expect(params).toEqual(['default', 'owner-user-1'])
        return [{ total: 1 }]
      }
      if (sql.includes('FROM attendance_groups g') && sql.includes('attendance_group_managers') && sql.includes('LIMIT')) {
        expect(params).toEqual(['default', 'owner-user-1', 50, 0])
        return [groupRow]
      }
      throw new Error(`unexpected SQL: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/groups', {
      user: { id: 'owner-user-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({
      ok: true,
      data: {
        items: [{ id: ownedGroupId }],
        total: 1,
        scope: 'managed',
      },
    })
    const sql = db.query.mock.calls.map(([text]) => String(text)).join('\n')
    // Mutation target: dropping the managers predicate makes this assertion fail.
    expect(sql).toContain('FROM attendance_group_managers')
    expect(sql).toContain("m.role IN ('owner', 'sub_owner')")
  })

  it('returns 403 on GET /api/attendance/groups when the caller is neither admin nor a group manager', async () => {
    const { db, routes } = await createHarness('false')
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, false)
      if (rbac !== undefined) return rbac
      if (sql.includes('SELECT group_id') && sql.includes('FROM attendance_group_managers')) {
        return []
      }
      throw new Error(`unexpected SQL: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/groups', {
      user: { id: 'bystander-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } })
    expect(db.query.mock.calls.map(([sql]) => String(sql)).join('\n')).not.toContain('FROM attendance_groups')
  })

  it('returns 200 for GET /api/attendance/groups/:id when the caller manages that group', async () => {
    const { db, routes } = await createHarness('false')
    const groupRow = {
      id: attendanceGroupId,
      org_id: 'default',
      name: 'Owned Team',
      code: 'owned',
      timezone: 'UTC',
      rule_set_id: null,
      description: 'unit-test',
      attendance_type: 'fixed_shift',
      created_at: '2026-05-29T20:00:00.000Z',
      updated_at: '2026-05-29T20:00:00.000Z',
    }
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, false)
      if (rbac !== undefined) return rbac
      if (sql.includes('FROM attendance_group_managers') && sql.includes('SELECT 1')) {
        expect(params).toEqual(['default', attendanceGroupId, 'owner-user-1'])
        return [{ ok: 1 }]
      }
      if (sql.includes('FROM attendance_groups') && sql.includes('WHERE id = $1')) {
        return [groupRow]
      }
      if (sql.includes('COUNT(*)::int AS total') && sql.includes('attendance_group_members')) {
        return [{ total: 3 }]
      }
      throw new Error(`unexpected SQL: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/groups/:id', {
      params: { id: attendanceGroupId },
      user: { id: 'owner-user-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ ok: true, data: { id: attendanceGroupId, memberCount: 3 } })
  })

  it('returns 403 before 404 on GET /api/attendance/groups/:id for a group the caller does not manage', async () => {
    const { db, routes } = await createHarness('false')
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, false)
      if (rbac !== undefined) return rbac
      if (sql.includes('FROM attendance_group_managers') && sql.includes('SELECT 1')) {
        return []
      }
      throw new Error(`unexpected SQL: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/groups/:id', {
      params: { id: attendanceGroupId },
      user: { id: 'not-a-manager', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } })
    expect(db.query.mock.calls.map(([sql]) => String(sql)).join('\n')).not.toContain('FROM attendance_groups')
  })

  it('lists members for an owner of that group', async () => {
    const { db, routes } = await createHarness('false')
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, false)
      if (rbac !== undefined) return rbac
      const probe = groupManagerProbeResult(sql, params, { managed: true })
      if (probe !== undefined) return probe
      if (sql.includes('SELECT id FROM attendance_groups WHERE id = $1')) return [{ id: attendanceGroupId }]
      if (sql.includes('COUNT(*)::int AS total') && sql.includes('attendance_group_members')) return [{ total: 1 }]
      if (sql.includes('SELECT * FROM attendance_group_members')) {
        return [{
          id: scheduleGroupMemberId,
          org_id: 'default',
          group_id: attendanceGroupId,
          user_id: 'worker-1',
          created_at: '2026-05-30T10:00:00.000Z',
          updated_at: '2026-05-30T10:00:00.000Z',
        }]
      }
      throw new Error(`unexpected SQL: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/groups/:id/members', {
      params: { id: attendanceGroupId },
      user: { id: 'owner-user-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ ok: true, data: { total: 1, items: [{ userId: 'worker-1' }] } })
    expect(db.query.mock.calls.map(([text]) => String(text)).join('\n')).toContain('FROM attendance_group_managers')
  })

  it('returns 403 before 404 on GET members for a group the caller does not manage', async () => {
    const { db, routes } = await createHarness('false')
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, false)
      if (rbac !== undefined) return rbac
      const probe = groupManagerProbeResult(sql, params, { userId: 'not-a-manager', managed: false })
      if (probe !== undefined) return probe
      throw new Error(`unexpected SQL: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/groups/:id/members', {
      params: { id: attendanceGroupId },
      user: { id: 'not-a-manager', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } })
    expect(db.query.mock.calls.map(([text]) => String(text)).join('\n')).not.toContain('FROM attendance_groups')
    expect(db.query.mock.calls.map(([text]) => String(text)).join('\n')).not.toContain('attendance_group_members')
  })

  it('lets an owner remove a member of a managed group', async () => {
    const { db, eventEmit, routes } = await createHarness('false')
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, false)
      if (rbac !== undefined) return rbac
      const probe = groupManagerProbeResult(sql, params, { managed: true })
      if (probe !== undefined) return probe
      if (sql.includes('SELECT id FROM attendance_groups WHERE id = $1')) return [{ id: attendanceGroupId }]
      if (sql.includes('DELETE FROM attendance_group_members')) {
        expect(params).toEqual(['default', attendanceGroupId, 'worker-1'])
        return [{ id: scheduleGroupMemberId }]
      }
      throw new Error(`unexpected SQL: ${sql}`)
    })

    const res = await invokeRoute(routes, 'DELETE /api/attendance/groups/:id/members/:userId', {
      params: { id: attendanceGroupId, userId: 'worker-1' },
      user: { id: 'owner-user-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ ok: true, data: { id: scheduleGroupMemberId } })
    expect(eventEmit).toHaveBeenCalledWith('attendance.group.members.changed', {
      orgId: 'default',
      groupId: attendanceGroupId,
      actorId: 'owner-user-1',
      action: 'remove',
      scope: 'managed',
      count: 1,
    })
  })

  it('lists the owner roster for a manager of that group without allowing roster writes', async () => {
    const { db, routes } = await createHarness('false')
    const managerRow = {
      id: scheduleGroupMemberId,
      org_id: 'default',
      group_id: attendanceGroupId,
      user_id: 'owner-user-1',
      role: 'owner',
      created_by: 'admin-1',
      created_at: '2026-05-29T22:00:00.000Z',
      updated_at: '2026-05-29T22:00:00.000Z',
    }
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, false)
      if (rbac !== undefined) return rbac
      const probe = groupManagerProbeResult(sql, params, { managed: true })
      if (probe !== undefined) return probe
      if (sql.includes('SELECT id FROM attendance_groups WHERE id = $1')) return [{ id: attendanceGroupId }]
      if (sql.includes('COUNT(*)::int AS total') && sql.includes('attendance_group_managers')) return [{ total: 1 }]
      if (sql.includes('SELECT *') && sql.includes('FROM attendance_group_managers')) return [managerRow]
      throw new Error(`unexpected SQL: ${sql}`)
    })

    const listRes = await invokeRoute(routes, 'GET /api/attendance/groups/:id/managers', {
      params: { id: attendanceGroupId },
      user: { id: 'owner-user-1', orgId: 'default' },
    })
    expect(listRes.statusCode).toBe(200)
    expect(listRes.body).toMatchObject({ ok: true, data: { total: 1, items: [{ userId: 'owner-user-1', role: 'owner' }] } })

    db.query.mockClear()
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, false)
      if (rbac !== undefined) return rbac
      throw new Error(`unexpected SQL: ${sql}`)
    })
    const writeRes = await invokeRoute(routes, 'POST /api/attendance/groups/:id/managers', {
      params: { id: attendanceGroupId },
      body: { userId: 'owner-user-2', role: 'sub_owner' },
      user: { id: 'owner-user-1', orgId: 'default' },
    })
    expect(writeRes.statusCode).toBe(403)
    expect(db.query.mock.calls.map(([text]) => String(text)).join('\n')).not.toContain('INSERT INTO attendance_group_managers')
  })

  it('returns 403 before 404 on GET managers for a group the caller does not manage', async () => {
    const { db, routes } = await createHarness('false')
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, false)
      if (rbac !== undefined) return rbac
      const probe = groupManagerProbeResult(sql, params, { userId: 'not-a-manager', managed: false })
      if (probe !== undefined) return probe
      throw new Error(`unexpected SQL: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/groups/:id/managers', {
      params: { id: attendanceGroupId },
      user: { id: 'not-a-manager', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } })
    expect(db.query.mock.calls.map(([text]) => String(text)).join('\n')).not.toContain('FROM attendance_groups')
  })

  it('lets an owner preview a fixed schedule for a managed group without applying it', async () => {
    const { db, eventEmit, routes } = await createHarness('false')
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, false)
      if (rbac !== undefined) return rbac
      const probe = groupManagerProbeResult(sql, params, { managed: true })
      if (probe !== undefined) return probe
      const fixedSchedule = fixedScheduleQueryResult(sql)
      if (fixedSchedule.handled) return fixedSchedule.rows
      throw new Error(`unexpected SQL: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/fixed-schedule/preview', {
      params: { id: attendanceGroupId },
      body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' },
      user: { id: 'owner-user-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ ok: true })
    expect(db.transaction).not.toHaveBeenCalled()
    expect(eventEmit).not.toHaveBeenCalled()
    const sql = db.query.mock.calls.map(([text]) => String(text)).join('\n')
    expect(sql).toContain('FROM attendance_group_managers')
    expect(sql).not.toContain('INSERT INTO attendance_shift_assignments')
  })

  it('keeps group CRUD and fixed-schedule apply admin-or-scheduler-only for a group owner', async () => {
    const { db, routes } = await createHarness('false')
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, false)
      if (rbac !== undefined) return rbac
      throw new Error(`unexpected SQL: ${sql}`)
    })

    const putRes = await invokeRoute(routes, 'PUT /api/attendance/groups/:id', {
      params: { id: attendanceGroupId },
      body: { name: 'Renamed' },
      user: { id: 'owner-user-1', orgId: 'default' },
    })
    expect(putRes.statusCode).toBe(403)
    expect(db.query.mock.calls.map(([text]) => String(text)).join('\n')).not.toContain('UPDATE attendance_groups')

    db.query.mockClear()
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, false)
      if (rbac !== undefined) return rbac
      throw new Error(`unexpected SQL: ${sql}`)
    })
    const deleteRes = await invokeRoute(routes, 'DELETE /api/attendance/groups/:id', {
      params: { id: attendanceGroupId },
      user: { id: 'owner-user-1', orgId: 'default' },
    })
    expect(deleteRes.statusCode).toBe(403)
    expect(db.query.mock.calls.map(([text]) => String(text)).join('\n')).not.toContain('DELETE FROM attendance_groups')

    db.query.mockClear()
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, false)
      if (rbac !== undefined) return rbac
      if (sql.includes('SELECT id FROM attendance_groups')) return [{ id: attendanceGroupId }]
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return []
      throw new Error(`unexpected SQL: ${sql}`)
    })
    const applyRes = await invokeRoute(routes, 'POST /api/attendance/groups/:id/fixed-schedule/apply', {
      params: { id: attendanceGroupId },
      body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' },
      user: { id: 'owner-user-1', orgId: 'default' },
    })
    expect(applyRes.statusCode).toBe(403)
    expect(applyRes.body).toMatchObject({ ok: false, error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } })
    expect(db.transaction).not.toHaveBeenCalled()
  })

  it('returns 503 when attendance_group_managers is missing on a scoped member write', async () => {
    const { db, routes } = await createHarness('false')
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, false)
      if (rbac !== undefined) return rbac
      if (sql.includes('FROM attendance_group_managers')) {
        const error = new Error('relation "attendance_group_managers" does not exist')
        ;(error as { code?: string }).code = '42P01'
        throw error
      }
      throw new Error(`unexpected SQL: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/members', {
      params: { id: attendanceGroupId },
      body: { userId: 'member-user-2' },
      user: { id: 'owner-user-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(503)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'DB_NOT_READY' } })
    expect(db.transaction).not.toHaveBeenCalled()
  })

  it('returns 503 when attendance_group_managers is missing on scoped group get', async () => {
    const { db, routes } = await createHarness('false')
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, false)
      if (rbac !== undefined) return rbac
      if (sql.includes('FROM attendance_group_managers')) {
        const error = new Error('relation "attendance_group_managers" does not exist')
        ;(error as { code?: string }).code = '42P01'
        throw error
      }
      throw new Error(`unexpected SQL: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/groups/:id', {
      params: { id: attendanceGroupId },
      user: { id: 'owner-user-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(503)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'DB_NOT_READY' } })
  })

  it('rejects malformed route UUID params before hitting the database', async () => {
    const { db, routes } = await createHarness()
    const cases = [
      { key: 'GET /api/attendance/requests/:id' },
      { key: 'PUT /api/attendance/requests/:id' },
      { key: 'POST /api/attendance/requests/:id/approve' },
      { key: 'POST /api/attendance/requests/:id/reject' },
      { key: 'POST /api/attendance/requests/:id/cancel' },
      { key: 'GET /api/attendance/requests/:id/cancel-round' },
      { key: 'POST /api/attendance/requests/:id/cancel-round' },
      { key: 'POST /api/attendance/requests/:id/cancel-round/actions' },
      { key: 'POST /api/attendance/requests/:id/cancel-round/withdraw' },
      { key: 'DELETE /api/attendance/requests/:id' },
      { key: 'PUT /api/attendance/integrations/:id' },
      { key: 'DELETE /api/attendance/integrations/:id' },
      { key: 'GET /api/attendance/integrations/:id/runs' },
      { key: 'POST /api/attendance/integrations/:id/sync' },
      { key: 'GET /api/attendance/import/batches/:id' },
      { key: 'GET /api/attendance/import/batches/:id/items' },
      { key: 'GET /api/attendance/import/batches/:id/export.csv' },
      { key: 'POST /api/attendance/import/rollback/:id' },
      { key: 'DELETE /api/attendance/payroll-cycles/:id' },
      { key: 'GET /api/attendance/payroll-cycles/:id/summary' },
      { key: 'GET /api/attendance/payroll-cycles/:id/summary/export' },
      { key: 'GET /api/attendance/payroll-cycles/:id/export' },
      { key: 'GET /api/attendance/groups/:id/members' },
      {
        key: 'POST /api/attendance/groups/:id/members',
        body: {
          userId: 'member-user-1',
        },
      },
      {
        key: 'DELETE /api/attendance/groups/:id/members/:userId',
        params: {
          id: 'not-a-uuid',
          userId: 'member-user-1',
        },
      },
      { key: 'GET /api/attendance/groups/:id/managers' },
      {
        key: 'POST /api/attendance/groups/:id/managers',
        body: {
          userId: 'owner-user-1',
          role: 'owner',
        },
      },
      {
        key: 'DELETE /api/attendance/groups/:id/managers/:managerId',
        params: {
          id: 'not-a-uuid',
          managerId: '00000000-0000-4000-8000-000000000201',
        },
      },
      {
        key: 'POST /api/attendance/groups/:id/fixed-schedule/preview',
        body: {
          shiftId: '00000000-0000-4000-8000-000000000001',
          startDate: '2026-06-01',
          endDate: '2026-06-30',
        },
      },
      {
        key: 'POST /api/attendance/groups/:id/fixed-schedule/apply',
        body: {
          shiftId: '00000000-0000-4000-8000-000000000001',
          startDate: '2026-06-01',
          endDate: '2026-06-30',
        },
      },
      {
        key: 'POST /api/attendance/groups/:id/fixed-schedule/rebuild',
        body: {
          shiftId: '00000000-0000-4000-8000-000000000001',
          startDate: '2026-06-01',
          endDate: '2026-06-30',
        },
      },
      {
        key: 'POST /api/attendance/groups/:id/fixed-schedule/clear',
        body: {
          shiftId: '00000000-0000-4000-8000-000000000001',
          startDate: '2026-06-01',
          endDate: '2026-06-30',
        },
      },
      { key: 'GET /api/attendance/holidays/:id' },
      { key: 'PUT /api/attendance/holidays/:id' },
      { key: 'DELETE /api/attendance/holidays/:id' },
    ]

    for (const testCase of cases) {
      const res = await invokeRoute(routes, testCase.key, { params: { id: 'not-a-uuid' }, body: 'body' in testCase ? testCase.body : undefined })
      expect(res.statusCode, testCase.key).toBe(400)
      expect(res.body, testCase.key).toMatchObject({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'id must be a UUID',
        },
      })
    }

    expect(db.query).not.toHaveBeenCalled()
    expect(db.transaction).not.toHaveBeenCalled()
  })

  it('registers POST /:id/update as the same handler as each attendance PUT /:id', async () => {
    const { routes } = await createHarness()
    const putIdRoutes = [...routes.keys()].filter((key) => key.startsWith('PUT ') && key.endsWith('/:id'))
    expect(putIdRoutes).toContain('PUT /api/attendance/shifts/:id')
    expect(putIdRoutes.length).toBeGreaterThan(10)
    for (const key of putIdRoutes) {
      const path = key.slice('PUT '.length)
      const updateKey = `POST ${path}/update`
      expect(routes.get(updateKey), updateKey).toBe(routes.get(key))
    }
    // Collection writes are a different path shape and stay PUT/POST without an /update alias.
    expect(routes.has('POST /api/attendance/settings/update')).toBe(false)
    expect(routes.has('POST /api/attendance/shifts/update')).toBe(false)
    expect(routes.has('POST /api/attendance/rules/default/update')).toBe(false)
  })

  it('POST /api/attendance/shifts/:id/update answers the same validation failure as PUT', async () => {
    const { routes } = await createHarness()
    const input = { params: { id: 'not-a-uuid' }, body: { name: 'Day shift' } }
    const put = await invokeRoute(routes, 'PUT /api/attendance/shifts/:id', input)
    const post = await invokeRoute(routes, 'POST /api/attendance/shifts/:id/update', input)
    expect(post.statusCode).toBe(put.statusCode)
    expect(post.statusCode).toBeGreaterThanOrEqual(400)
    expect(post.body).toEqual(put.body)
  })

  it('rejects malformed attendance group manager ids before hitting the database', async () => {
    const { db, routes } = await createHarness()
    const groupId = '00000000-0000-4000-8000-000000000101'

    const res = await invokeRoute(routes, 'DELETE /api/attendance/groups/:id/managers/:managerId', {
      params: {
        id: groupId,
        managerId: 'not-a-uuid',
      },
    })

    expect(res.statusCode).toBe(400)
    expect(res.body).toMatchObject({
      ok: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'managerId must be a UUID',
      },
    })
    expect(db.query).not.toHaveBeenCalled()
    expect(db.transaction).not.toHaveBeenCalled()
  })

  it('rejects malformed attendance request reference UUIDs as validation errors', async () => {
    const { db, routes } = await createHarness()
    const workDate = '2026-05-26'
    const cases = [
      {
        field: 'leaveTypeId',
        body: {
          workDate,
          requestType: 'leave',
          leaveTypeId: 'not-a-uuid',
          minutes: 60,
        },
      },
      {
        field: 'overtimeRuleId',
        body: {
          workDate,
          requestType: 'overtime',
          overtimeRuleId: 'not-a-uuid',
          minutes: 60,
        },
      },
      {
        field: 'approvalFlowId',
        body: {
          workDate,
          requestType: 'time_correction',
          requestedInAt: '2026-05-26T09:00:00.000Z',
          approvalFlowId: 'not-a-uuid',
        },
      },
    ]

    for (const testCase of cases) {
      const res = await invokeRoute(routes, 'POST /api/attendance/requests', { body: testCase.body })
      expect(res.statusCode, testCase.field).toBe(400)
      expect(res.body, testCase.field).toMatchObject({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `${testCase.field} must be a UUID`,
          details: [{ field: testCase.field, message: 'Must be a UUID' }],
        },
      })
    }

    expect(db.query).not.toHaveBeenCalled()
    expect(db.transaction).not.toHaveBeenCalled()
  })

  it('forwards the edited request payload but rejects a missing W4 snapshot token before business DML', async () => {
    const appendEdit = vi.fn(async (input: Record<string, unknown>) => {
      expect(input).toMatchObject({
        requestId: attendanceRequestId,
        currentRequestType: 'time_correction',
        requestType: 'time_correction',
        expectedSnapshotVersion: undefined,
        expectedSnapshotFingerprint: undefined,
        payload: {
          schemaVersion: 1,
          workDate: '2026-06-11',
          reason: 'corrected',
        },
      })
      const error = new Error('Request snapshot version conflict') as Error & {
        code: string
        statusCode: number
      }
      error.code = 'W4C3B_REQUEST_SNAPSHOT_EXPECTED_VERSION_CONFLICT'
      error.statusCode = 409
      throw error
    })
    const buildPayload = vi.fn((input: Record<string, unknown>) => ({
      schemaVersion: 1,
      workDate: input.workDate,
      requestedInAt: input.requestedInAt ?? null,
      requestedOutAt: input.requestedOutAt ?? null,
      reason: input.reason ?? null,
      minutes: input.minutes ?? null,
      leaveTypeCode: input.leaveTypeCode ?? null,
      outdoorPunch: input.outdoorPunch ?? null,
    }))
    const { db, routes } = await createHarness('true', undefined, {
      appendRequestCalculationSnapshotOnEdit: appendEdit,
      buildRequestCalculationPayloadFromRequestRow: buildPayload,
    })

    db.query.mockImplementation(async (sql: string) => {
      if (sql === "SELECT org_id FROM attendance_requests WHERE id=$1 AND request_type='business_trip'") return []
      if (sql.includes('FROM user_roles') && sql.includes('role_id = $2')) return [{ ok: 1 }]
      if (sql.includes('SELECT role_id FROM user_roles')) return []
      if (sql.includes('FROM user_permissions')) return []
      if (sql.includes('JOIN role_permissions')) return []
      if (sql.includes('SELECT id, org_id, user_id, approval_instance_id, request_type')) {
        return [attendanceRequestRow({
          user_id: 'worker-1',
          request_type: 'time_correction',
          metadata: {},
        })]
      }
      if (sql.includes('SELECT * FROM attendance_requests WHERE id = $1')) {
        return [attendanceRequestRow({
          user_id: 'worker-1',
          request_type: 'time_correction',
          metadata: {},
        })]
      }
      if (sql.includes('FROM attendance_approval_flows')) return []
      if (sql.includes('pg_advisory_xact_lock')) return []
      if (sql.includes('FROM attendance_requests') && sql.includes('id <> $5')) return []
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'PUT /api/attendance/requests/:id', {
      params: { id: attendanceRequestId },
      body: {
        workDate: '2026-06-11',
        requestType: 'time_correction',
        requestedInAt: '2026-06-11T09:05:00.000Z',
        reason: 'corrected',
      },
      user: { id: 'worker-1', orgId: 'default' },
    })

    expect(res.statusCode, JSON.stringify(res.body)).toBe(409)
    expect(res.body, JSON.stringify(res.body)).toMatchObject({
      ok: false,
      error: { code: 'W4C3B_REQUEST_SNAPSHOT_EXPECTED_VERSION_CONFLICT' },
    })
    expect(buildPayload).toHaveBeenCalledTimes(1)
    expect(appendEdit).toHaveBeenCalledTimes(1)
    const statements = db.query.mock.calls.map(([sql]) => String(sql))
    expect(statements.some(sql => sql.includes('INSERT INTO approval_instances'))).toBe(false)
    expect(statements.some(sql => sql.includes('UPDATE attendance_requests'))).toBe(false)
  })

  it.each(['approve', 'reject'])('does not let an applicant %s their own attendance request', async action => {
    const { db, routes } = await createHarness('true', undefined, {
      lockRequestSnapshotBeforeTerminalDecision: async () => ({ kind: 'missing_shadow_allowed', writePosture: 'shadow' }),
      bindRequestSnapshotOnTerminalDecision: async () => undefined,
    })
    db.query.mockImplementation(async (sql: string) => {
      const identity = requestDecisionIdentityQueryResult(sql, { platformAdmin: true })
      if (identity !== undefined) return identity
      if (sql.includes('SELECT * FROM attendance_requests')) return [attendanceRequestRow()]
      if (sql.includes('SELECT * FROM approval_instances')) return [approvalInstanceRow()]
      if (sql.includes('FROM user_roles') || sql.includes('FROM approval_assignments')) return [{ ok: 1 }]
      if (sql.includes('RETURNING id')) return [{ id: approvalInstanceId }]
      return []
    })
    const result = await invokeRoute(routes, 'POST /api/attendance/requests/:id/' + action, {
      params: { id: attendanceRequestId }, body: { comment: 'Decision' }, user: { id: 'worker-1', orgId: 'default' },
    })
    expect(result.statusCode, JSON.stringify(result.body)).toBe(403)
    expect(result.body).toEqual({ ok: false, error: { code: 'FORBIDDEN', message: 'Not authorized for this approval step' } })
    expect(db.query.mock.calls.some(([sql]) => /^\s*(INSERT|UPDATE|DELETE) /i.test(String(sql)))).toBe(false)
  })

  it.each(['approve', 'reject'])('does not let the shift-swap counterparty or the filer %s the attendance request', async action => {
    const { db, routes } = await createHarness('true', undefined, {
      lockRequestSnapshotBeforeTerminalDecision: async () => ({ kind: 'missing_shadow_allowed', writePosture: 'shadow' }),
      bindRequestSnapshotOnTerminalDecision: async () => undefined,
    })
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const identity = requestDecisionIdentityQueryResult(sql, { platformAdmin: true, requestParties: ['party-1'] }, params)
      if (identity !== undefined) return identity
      if (sql.includes('SELECT * FROM attendance_requests')) return [attendanceRequestRow()]
      if (sql.includes('SELECT * FROM approval_instances')) return [approvalInstanceRow()]
      if (sql.includes('FROM user_roles') || sql.includes('FROM approval_assignments')) return [{ ok: 1 }]
      if (sql.includes('RETURNING id')) return [{ id: approvalInstanceId }]
      return []
    })
    const partyQueryParams = () => db.query.mock.calls
      .filter(([sql]) => String(sql).includes('AS request_party'))
      .map(([, params]) => params)
    const writes = () => db.query.mock.calls.filter(([sql]) => /^\s*(INSERT|UPDATE|DELETE) /i.test(String(sql)))

    const refused = await invokeRoute(routes, 'POST /api/attendance/requests/:id/' + action, {
      params: { id: attendanceRequestId }, body: { comment: 'Decision' }, user: { id: 'party-1', orgId: 'default' },
    })
    expect(refused.statusCode, JSON.stringify(refused.body)).toBe(403)
    expect(refused.body).toEqual({ ok: false, error: { code: 'FORBIDDEN', message: 'Not authorized for this approval step' } })
    expect(partyQueryParams()[0]).toEqual([attendanceRequestId, 'party-1'])
    expect(writes()).toEqual([])

    db.query.mockClear()
    const decided = await invokeRoute(routes, 'POST /api/attendance/requests/:id/' + action, {
      params: { id: attendanceRequestId }, body: { comment: 'Decision' }, user: { id: 'approver-2', orgId: 'default' },
    })
    expect(decided.statusCode, JSON.stringify(decided.body)).toBe(200)
    expect(partyQueryParams().length).toBeGreaterThan(0)
    expect(partyQueryParams().every(params => params?.[1] === 'approver-2')).toBe(true)
    expect(writes().length).toBeGreaterThan(0)
  })

  it.each(['approve', 'reject'])('checks the request parties again after locking the request before letting anyone %s it', async action => {
    // The actor becomes a party between preparation and the locked execution; with flipAfterLock false
    // the same decision succeeds, so the refusal comes from the check made after the lock.
    for (const flipAfterLock of [true, false]) {
      const { db, routes } = await createHarness('true', undefined, {
        lockRequestSnapshotBeforeTerminalDecision: async () => ({ kind: 'missing_shadow_allowed', writePosture: 'shadow' }),
        bindRequestSnapshotOnTerminalDecision: async () => undefined,
      })
      let locked = false
      db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
        if (sql === 'SELECT * FROM attendance_requests WHERE id = $1 FOR UPDATE') locked = true
        const requestParties = flipAfterLock && locked ? ['approver-2'] : []
        const identity = requestDecisionIdentityQueryResult(sql, { platformAdmin: true, requestParties }, params)
        if (identity !== undefined) return identity
        if (sql.includes('SELECT * FROM attendance_requests')) return [attendanceRequestRow()]
        if (sql.includes('SELECT * FROM approval_instances')) return [approvalInstanceRow()]
        if (sql.includes('FROM user_roles') || sql.includes('FROM approval_assignments')) return [{ ok: 1 }]
        if (sql.includes('RETURNING id')) return [{ id: approvalInstanceId }]
        return []
      })
      const writes = () => db.query.mock.calls.filter(([sql]) => /^\s*(INSERT|UPDATE|DELETE) /i.test(String(sql)))
      const result = await invokeRoute(routes, 'POST /api/attendance/requests/:id/' + action, {
        params: { id: attendanceRequestId }, body: { comment: 'Decision' }, user: { id: 'approver-2', orgId: 'default' },
      })
      expect(locked).toBe(true)
      if (flipAfterLock) {
        expect(result.statusCode, JSON.stringify(result.body)).toBe(403)
        expect(result.body).toEqual({ ok: false, error: { code: 'FORBIDDEN', message: 'Not authorized for this approval step' } })
        expect(writes()).toEqual([])
      } else {
        expect(result.statusCode, JSON.stringify(result.body)).toBe(200)
        expect(writes().length).toBeGreaterThan(0)
      }
      await attendancePlugin.deactivate()
    }
  })

  it.each([
    {
      route: 'POST /api/attendance/business-trip-requests',
      forOther: { userId: 'worker-1', destinationTimezone: 'Asia/Tokyo', startAt: '2049-06-01T09:00:00.000Z', endAt: '2049-06-02T09:00:00.000Z' },
      own: { destinationTimezone: 'Asia/Tokyo', startAt: '2049-06-01T09:00:00.000Z', endAt: '2049-06-02T09:00:00.000Z' },
      next: 'ATTENDANCE_TRIP_APPROVAL_FLOW_REQUIRED',
    },
    {
      route: 'POST /api/attendance/schedule-dispatch-requests',
      forOther: { userId: 'worker-1', targetScheduleGroupId: attendanceGroupId, targetShiftId: shiftId, startDate: '2049-06-01', endDate: '2049-06-02' },
      own: { userId: 'admin-1', targetScheduleGroupId: attendanceGroupId, targetShiftId: shiftId, startDate: '2049-06-01', endDate: '2049-06-02' },
      next: 'NOT_FOUND',
    },
    {
      route: 'POST /api/attendance/shift-swap-requests',
      forOther: { requesterAssignmentId: '00000000-0000-4000-8000-000000000a01', counterpartyAssignmentId: '00000000-0000-4000-8000-000000000a02' },
      own: { requesterAssignmentId: '00000000-0000-4000-8000-000000000a03', counterpartyAssignmentId: '00000000-0000-4000-8000-000000000a02' },
      next: 'SHIFT_SWAP_ASSIGNMENT_NOT_FOUND',
    },
  ])('requires an operation id when $route files a request for another employee', async ({ route, forOther, own, next }) => {
    const { db, routes } = await createHarness()
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM attendance_shift_assignments') && sql.includes('WHERE id = $1::uuid AND org_id = $2')) {
        return [{ user_id: params[0] === '00000000-0000-4000-8000-000000000a03' ? 'admin-1' : 'worker-1' }]
      }
      return []
    })
    const user = { id: 'admin-1', orgId: 'default' }
    const writes = () => db.query.mock.calls.filter(([sql]) => /^\s*(INSERT|UPDATE|DELETE) /i.test(String(sql)))

    const refused = await invokeRoute(routes, route, { body: forOther, user })
    expect(refused.statusCode, JSON.stringify(refused.body)).toBe(422)
    expect(refused.body).toMatchObject({ ok: false, error: { code: 'W4C0_OPERATION_ID_REQUIRED' } })
    expect(writes()).toEqual([])

    const identified = await invokeRoute(routes, route, {
      body: { ...forOther, operationId: '00000000-0000-4000-8000-000000000b01' }, user,
    })
    // With an operation id, or for the caller's own request, the request goes on to the next check.
    expect((identified.body as { error?: { code?: string } }).error?.code, JSON.stringify(identified.body)).toBe(next)
    const ownRequest = await invokeRoute(routes, route, { body: own, user })
    expect((ownRequest.body as { error?: { code?: string } }).error?.code, JSON.stringify(ownRequest.body)).toBe(next)
    expect(writes()).toEqual([])
  })

  it('fails a terminal request decision when approval_records RETURNING id is absent', async () => {
    const lockSnapshot = vi.fn(async () => ({
      kind: 'missing_shadow_allowed',
      writePosture: 'shadow',
    }))
    const bindSnapshot = vi.fn()
    const { db, routes } = await createHarness('true', undefined, {
      lockRequestSnapshotBeforeTerminalDecision: lockSnapshot,
      bindRequestSnapshotOnTerminalDecision: bindSnapshot,
    })

    db.query.mockImplementation(async (sql: string) => {
      const identity = requestDecisionIdentityQueryResult(sql, { platformAdmin: true })
      if (identity !== undefined) return identity
      if (sql.includes('FROM user_roles') && sql.includes('role_id = $2')) return [{ ok: 1 }]
      if (sql.includes('SELECT role_id FROM user_roles')) return []
      if (sql.includes('FROM user_permissions')) return []
      if (sql.includes('JOIN role_permissions')) return []
      if (sql.includes('SELECT * FROM attendance_requests WHERE id = $1')) {
        return [attendanceRequestRow({
          user_id: 'worker-1',
          request_type: 'time_correction',
          metadata: {},
        })]
      }
      if (sql.includes('SELECT * FROM approval_instances WHERE id = $1')) {
        return [approvalInstanceRow()]
      }
      if (sql.includes('FROM approval_assignments')) return []
      if (sql.includes('UPDATE approval_instances')) return [{ id: approvalInstanceId }]
      if (sql.includes('UPDATE approval_assignments')) return []
      if (sql.includes('INSERT INTO approval_records')) return []
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/requests/:id/reject', {
      params: { id: attendanceRequestId },
      body: { comment: 'reject' },
      user: { id: 'approver-1', orgId: 'default', roles: ['admin'] },
    })

    expect(res.statusCode, JSON.stringify(res.body)).toBe(500)
    expect(res.body, JSON.stringify(res.body)).toMatchObject({
      ok: false,
      error: { code: 'APPROVAL_RECORD_ID_MISSING' },
    })
    expect(lockSnapshot).toHaveBeenCalledTimes(1)
    expect(bindSnapshot).not.toHaveBeenCalled()
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('UPDATE attendance_requests'))).toBe(false)
  })

  it.each(['approve', 'reject'])('does not let the requester %s the cancel round of their own leave', async action => {
    const decide = vi.fn(async () => ({ ok: true, round: { roundId: 'apr_round-1', outcome: 'pending', status: 'pending' } }))
    const { db, routes } = await createHarness('true', undefined, undefined, undefined, { decide })
    db.query.mockImplementation(async (sql: string) => {
      if (sql === "SELECT org_id FROM attendance_requests WHERE id=$1 AND request_type='business_trip'") return []
      if (sql.includes('SELECT id, user_id, status, request_type, approval_instance_id FROM attendance_requests')) {
        return [{ id: attendanceRequestId, user_id: 'worker-1', status: 'approved', request_type: 'leave', approval_instance_id: approvalInstanceId }]
      }
      throw new Error(`unexpected query: ${sql}`)
    })
    const body = { action, comment: 'Decision' }
    const refused = await invokeRoute(routes, 'POST /api/attendance/requests/:id/cancel-round/actions', {
      params: { id: attendanceRequestId }, body, user: { id: 'worker-1', orgId: 'default' },
    })
    expect(refused.statusCode, JSON.stringify(refused.body)).toBe(403)
    expect(refused.body).toEqual({
      ok: false,
      error: { code: 'APPROVAL_ASSIGNMENT_REQUIRED', message: 'Approval assignment not found for actor' },
    })
    expect(decide).not.toHaveBeenCalled()

    const decided = await invokeRoute(routes, 'POST /api/attendance/requests/:id/cancel-round/actions', {
      params: { id: attendanceRequestId }, body, user: { id: 'approver-2', orgId: 'default' },
    })
    expect(decided.statusCode, JSON.stringify(decided.body)).toBe(200)
    expect(decide).toHaveBeenCalledTimes(1)
    expect(decide.mock.calls[0][0]).toBe(approvalInstanceId)
  })

  it('blocks a non-assignee attendance:approve holder from resolving a request under S7-0', async () => {
    // S7-0 (RATIFIED S7 lock §3.1/§3.2) makes the ACTIVE approval_assignments set the action-
    // authorization source of truth for BOTH approve and reject. approver-1 holds attendance:approve
    // (so it still passes the broad scheduler-scope gate via canAccessOtherUsers) but is NOT in the
    // current node's active assignment set and is not admin — so reject must now 403 where the
    // pre-S7-0 "holding attendance:approve authorizes resolution" contract used to return 200. This
    // is intended positive evidence for the tightening; deliberately NOT seeded with an assignment.
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const identity = requestDecisionIdentityQueryResult(sql, {
        permissions: ['attendance:approve'],
      })
      if (identity !== undefined) return identity
      if (sql.includes('FROM user_roles') && sql.includes('role_id = $2')) return []
      // S7-0 actor-role-ids loader (distinct from the isAdmin role_id=$2 probe): approver-1 has no roles.
      if (sql.includes('SELECT role_id FROM user_roles')) return []
      if (sql.includes('FROM user_permissions') && params[1] === 'attendance:approve') return [{ ok: 1 }]
      if (sql.includes('FROM user_permissions')) return []
      if (sql.includes('JOIN role_permissions')) return []
      if (sql.includes('SELECT * FROM attendance_requests WHERE id = $1')) return [attendanceRequestRow()]
      if (sql.includes('SELECT * FROM approval_instances WHERE id = $1')) return [approvalInstanceRow()]
      // S7-0 assignment probe: NO active assignment matches approver-1 at the current node → denied.
      if (sql.includes('FROM approval_assignments')) return []
      if (sql.includes('UPDATE approval_instances')) return [{ id: approvalInstanceId }]
      if (sql.includes('UPDATE approval_assignments')) return []
      if (sql.includes('INSERT INTO approval_records')) return []
      if (sql.includes('UPDATE attendance_requests')) return []
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/requests/:id/reject', {
      params: { id: attendanceRequestId },
      body: { comment: 'Not enough context' },
      user: { id: 'approver-1', orgId: 'default' },
    })

    expect(res.statusCode, JSON.stringify(res.body)).toBe(403)
    expect(res.body, JSON.stringify(res.body)).toMatchObject({
      ok: false,
      error: { code: 'FORBIDDEN' },
    })
    // The broad gate was satisfied by attendance:approve, so the scheduler-scope path is never
    // consulted — the 403 is the S7-0 assignment check (FORBIDDEN), not SCHEDULER_SCOPE_FORBIDDEN.
    expect(db.query).not.toHaveBeenCalledWith(expect.stringContaining('FROM attendance_scheduler_scopes'), expect.anything())
    // The check runs inside the transaction and throws before any mutation → nothing is written.
    expect(db.transaction).toHaveBeenCalledTimes(1)
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('UPDATE attendance_requests'))).toBe(false)
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('INSERT INTO approval_records'))).toBe(false)
  })

  it('lets scoped non-admin schedulers approve requests inside their scheduler scope', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const identity = requestDecisionIdentityQueryResult(sql)
      if (identity !== undefined) return identity
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      // S7-0 actor-role-ids loader (rbacQueryResult only knows the isAdmin role_id=$2 probe): the
      // scheduler holds no roles; its assignment match comes from the user-type assignment below.
      if (sql.includes('SELECT role_id FROM user_roles')) return []
      if (sql.includes('SELECT * FROM attendance_requests WHERE id = $1')) return [attendanceRequestRow()]
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeApproveRow()]
      if (sql.includes('SELECT DISTINCT group_id') && sql.includes('FROM attendance_group_members')) return []
      if (sql.includes('SELECT DISTINCT m.schedule_group_id')) {
        return [{ schedule_group_id: scheduleGroupId, department_ref: 'factory-1' }]
      }
      if (sql.includes('SELECT * FROM approval_instances WHERE id = $1')) return [approvalInstanceRow()]
      // S7-0 assignment probe: scheduler-1 IS the active assignee for the current node → authorized
      // by the per-type match (no admin override needed), so approve proceeds exactly as before.
      if (sql.includes('FROM approval_assignments')) return [{ ok: 1 }]
      if (sql.includes('UPDATE approval_instances')) return [{ id: approvalInstanceId }]
      if (sql.includes('UPDATE approval_assignments')) return []
      if (sql.includes('INSERT INTO approval_assignments')) return []
      if (sql.includes('INSERT INTO approval_records')) return [{ id: 'approval-record-1' }]
      if (sql.includes('UPDATE attendance_requests')) return [{ id: attendanceRequestId }]
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/requests/:id/approve', {
      params: { id: attendanceRequestId },
      body: { comment: 'Looks good' },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode, JSON.stringify(res.body)).toBe(200)
    expect(res.body, JSON.stringify(res.body)).toMatchObject({
      ok: true,
      data: {
        requestId: attendanceRequestId,
        status: 'pending',
        approvalStep: { index: 1, total: 2 },
      },
    })
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM attendance_scheduler_scopes'),
      ['default', 'scheduler-1', [], []],
    )
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('SELECT DISTINCT m.schedule_group_id'),
      ['default', 'worker-1', '2026-06-10', '2026-06-10'],
    )
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('INSERT INTO approval_records'))).toBe(true)
  })

  it('rejects scoped request approval outside scheduler scope before writing', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const identity = requestDecisionIdentityQueryResult(sql)
      if (identity !== undefined) return identity
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      if (sql.includes('SELECT * FROM attendance_requests WHERE id = $1')) return [attendanceRequestRow()]
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) {
        return [schedulerScopeApproveRow({
          scope: {
            scheduleGroupIds: ['00000000-0000-4000-8000-000000009999'],
            attendanceGroupIds: [],
            userIds: [],
            departments: [],
            roles: [],
            roleTags: [],
          },
        })]
      }
      if (sql.includes('SELECT DISTINCT group_id') && sql.includes('FROM attendance_group_members')) return []
      if (sql.includes('SELECT DISTINCT m.schedule_group_id')) {
        return [{ schedule_group_id: scheduleGroupId, department_ref: 'factory-1' }]
      }
      if (sql.includes('SELECT * FROM approval_instances WHERE id = $1')) return [approvalInstanceRow()]
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/requests/:id/approve', {
      params: { id: attendanceRequestId },
      body: { comment: 'Looks good' },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode, JSON.stringify(res.body)).toBe(403)
    expect(res.body, JSON.stringify(res.body)).toMatchObject({ ok: false, error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } })
    const statements = db.query.mock.calls.map(([sql]) => String(sql))
    expect(statements.some(sql => sql.includes('SELECT * FROM approval_instances'))).toBe(true)
    expect(statements.some(sql => sql.includes('SELECT * FROM approval_instances') && sql.includes('FOR UPDATE'))).toBe(false)
    expect(statements.some(sql => sql.includes('UPDATE approval_instances'))).toBe(false)
    expect(statements.some(sql => sql.includes('INSERT INTO approval_records'))).toBe(false)
    expect(statements.some(sql => sql.includes('UPDATE attendance_requests'))).toBe(false)
  })

  it('lets scoped non-admin schedulers export records inside their scheduler export scope', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('SELECT u.id FROM users u JOIN user_orgs') && sql.includes('ANY($2::text[])')) {
        expect(params).toEqual(['default',['scheduler-1','worker-1']])
        return [{id:'scheduler-1'},{id:'worker-1'}]
      }
      if (sql.includes('FROM attendance_timezone_context_companions')) return []

      const rbac = attendanceReadOnlyRbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeExportRow()]
      if (sql.includes('SELECT DISTINCT group_id') && sql.includes('FROM attendance_group_members')) return []
      if (sql.includes('SELECT DISTINCT m.schedule_group_id')) {
        return [{ schedule_group_id: scheduleGroupId, department_ref: 'factory-1' }]
      }
      if (sql.includes('FROM attendance_current_records ar')) return [attendanceRecordRow()]
      if (sql.includes('FROM attendance_requests') && sql.includes("status = 'approved'") && sql.includes('AS segmentation')) return []
      if (sql.includes('FROM attendance_leave_types')) return []
      if (sql.includes('FROM attendance_overtime_rules')) return []
      if (sql.includes('SELECT value FROM system_configs')) return []
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/export', {
      query: {
        userId: 'worker-1',
        from: '2026-06-01',
        to: '2026-06-30',
        format: 'json',
      },
      user: { id: 'scheduler-1', orgId: 'default' },
      authenticatedTenantId: 'default',
    })

    expect(res.statusCode, JSON.stringify(res.body)).toBe(200)
    expect(res.body, JSON.stringify(res.body)).toMatchObject({
      ok: true,
      data: {
        total: 1,
        from: '2026-06-01',
        to: '2026-06-30',
        format: 'json',
      },
    })
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM attendance_scheduler_scopes'),
      ['default', 'scheduler-1', [], []],
    )
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('SELECT DISTINCT m.schedule_group_id'),
      ['default', 'worker-1', '2026-06-01', '2026-06-30'],
    )
    const scheduleScopeSql = db.query.mock.calls
      .map(([sql]) => String(sql))
      .find(sql => sql.includes('SELECT DISTINCT m.schedule_group_id')) ?? ''
    expect(scheduleScopeSql).toContain("COALESCE(m.effective_from, DATE '0001-01-01') <= $3::date")
    expect(scheduleScopeSql).toContain("COALESCE(m.effective_to, DATE '9999-12-31') >= $4::date")
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM attendance_current_records ar'),
      ['worker-1', 'default', '2026-06-01', '2026-06-30', 1000],
    )
  })

  it('rejects scoped attendance export outside scheduler scope before reading records', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = attendanceReadOnlyRbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) {
        return [schedulerScopeExportRow({
          scope: {
            scheduleGroupIds: ['00000000-0000-4000-8000-000000009999'],
            attendanceGroupIds: [],
            userIds: [],
            departments: [],
            roles: [],
            roleTags: [],
          },
        })]
      }
      if (sql.includes('SELECT DISTINCT group_id') && sql.includes('FROM attendance_group_members')) return []
      if (sql.includes('SELECT DISTINCT m.schedule_group_id')) {
        return [{ schedule_group_id: scheduleGroupId, department_ref: 'factory-1' }]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/export', {
      query: {
        userId: 'worker-1',
        from: '2026-06-01',
        to: '2026-06-30',
        format: 'json',
      },
      user: { id: 'scheduler-1', orgId: 'default' },
      authenticatedTenantId: 'default',
    })

    expect(res.statusCode, JSON.stringify(res.body)).toBe(403)
    expect(res.body, JSON.stringify(res.body)).toMatchObject({ ok: false, error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } })
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('FROM attendance_current_records ar'))).toBe(false)
  })

  it('lets scoped non-admin schedulers prepare import tokens when they have import scope', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeImportRow()]
      if (sql.includes('DELETE FROM attendance_import_tokens')) return []
      if (sql.includes('INSERT INTO attendance_import_tokens')) return []
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/import/prepare', {
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({
      ok: true,
      data: {
        ttlSeconds: 600,
      },
    })
    expect((res.body as any).data.commitToken).toEqual(expect.any(String))
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM attendance_scheduler_scopes'),
      ['default', 'scheduler-1', [], []],
    )
  })

  it.each(importEmployeeIdentifiers)('lets scoped non-admin schedulers preview import rows inside their import scope (%s)', async (identifier) => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const identity = importIdentifierQueryResult(sql, params, identifier)
      if (identity !== undefined) return identity
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeImportRow()]
      if (sql.includes('SELECT DISTINCT group_id') && sql.includes('FROM attendance_group_members')) return []
      if (sql.includes('SELECT DISTINCT m.schedule_group_id')) {
        return [{ schedule_group_id: scheduleGroupId, department_ref: 'factory-1' }]
      }
      if (sql.includes('FROM attendance_rules')) return []
      if (sql.includes('SELECT value FROM system_configs')) return []
      if (sql.includes('SELECT name, code, rule_set_id FROM attendance_groups')) return []
      if (sql.includes('FROM attendance_holidays')) return []
      if (sql.includes('FROM attendance_rotation_assignments')) return []
      if (sql.includes('FROM attendance_shift_assignments')) return []
      if (sql.includes('FROM attendance_timezone_context_companions')) return []
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/import/preview', {
      body: {
        rows: [
          {
            userId: identifier,
            workDate: '2026-06-10',
            fields: {
              firstInAt: '2026-06-10T09:00:00.000Z',
              lastOutAt: '2026-06-10T18:00:00.000Z',
            },
          },
        ],
      },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(db.query.mock.calls.filter(([sql]) => String(sql).includes("normalize(COALESCE(u.email, ''), NFKC)"))).toHaveLength(identifier === importEmployeeId ? 0 : 1)
    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({
      ok: true,
      data: {
        total: 1,
        rowCount: 1,
        items: [
          {
            userId: importEmployeeId,
            workDate: '2026-06-10',
          },
        ],
      },
    })
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('SELECT DISTINCT m.schedule_group_id'),
      ['default', importEmployeeId, '2026-06-10', '2026-06-10'],
    )
  })

  it.each(['preview', 'commit', ''])('AOI-8 import %s checks every possible local date and subject before reporting a missing rule', async suffix => {
    const orgPolicy = require('../../../../plugins/plugin-attendance/lib/attendance-session-org.cjs')
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'true')
    const buildComplete = orgPolicy.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE
    orgPolicy.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
    try {
      const { db, routes } = await createHarness('false')
      let denyNextDay = true
      const secondEmployee = '00000000-0000-4000-8000-000000000422'
      const checked: unknown[][] = []
      Object.assign(db, { query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeImportRow()]
        if (sql.includes('SELECT DISTINCT m.schedule_group_id')) {
          checked.push(params.slice(1))
          if (denyNextDay && params[2] === '2026-06-11') return []
          return [{ schedule_group_id: scheduleGroupId }]
        }
        return actorContextQueryResult(sql) ?? []
      } })
      const route = 'POST /api/attendance/import' + (suffix ? '/' + suffix : '')
      const request = { body: { commitToken: 'fixture', rows: [
        { userId: importEmployeeId, workDate: '2026-06-10T22:30:00Z', fields: {} },
        { userId: secondEmployee, workDate: '2026-06-14', fields: {} },
      ] }, user: { id: 'scheduler-1', orgId: 'default' } }

      const denied = await invokeRoute(routes, route, request)
      expect(denied).toMatchObject({ statusCode: 403, body: { error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } } })
      checked.length = 0
      denyNextDay = false
      const authorized = await invokeRoute(routes, route, request)
      expect(authorized).toMatchObject({ statusCode: 422, body: { error: { code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED' } } })
      expect(checked).toEqual([
        [importEmployeeId, '2026-06-09', '2026-06-09'],
        [importEmployeeId, '2026-06-10', '2026-06-10'],
        [importEmployeeId, '2026-06-11', '2026-06-11'],
        [secondEmployee, '2026-06-14', '2026-06-14'],
      ])
      expect(db.transaction).not.toHaveBeenCalled()
    } finally {
      orgPolicy.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = buildComplete
      vi.unstubAllEnvs()
    }
  })

  it.each([true, false])('AOI-8 integration sync checks scheduler scope before reporting a missing rule (enforce %s)', async enforce => {
    const orgPolicy = require('../../../../plugins/plugin-attendance/lib/attendance-session-org.cjs')
    const buildComplete = orgPolicy.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE
    orgPolicy.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', String(enforce))
    vi.stubEnv('DINGTALK_ALLOWED_CORP_IDS', '')
    const instant = '2026-06-10T22:30:00Z'
    const column = { column_vo: { id: 'in' }, column_vals: [{ date: instant, value: instant }] }
    const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) =>
      Response.json(init?.method === 'POST' ? { result: { column_vals: [column] } } : { access_token: importEmployeeId }))
    try {
      const { db, routes } = await createHarness('false')
      const integrationId = '00000000-0000-4000-8000-000000000423'
      const scopeDates: unknown[] = []
      let importPermission: 'missing' | 'entry-only' | 'granted' = 'missing'
      let deniedDate: string | null = enforce ? '2026-06-11' : '2026-06-10'
      Object.assign(db, { query: async (sql: string, params: unknown[] = []) => {
        // The route wrapper and the actor lookup read the grant separately. A
        // revocation between them leaves the actor subject to scheduler scope.
        if (sql.includes('FROM user_permissions') && params[1] === 'attendance:import') {
          if (importPermission === 'missing') return []
          if (importPermission === 'entry-only') importPermission = 'missing'
          return [{ ok: 1 }]
        }
        if (sql.includes('FROM attendance_integrations')) return [{
          id: integrationId, org_id: 'default', type: 'dingtalk', status: 'active',
          config: { appKey: integrationId, appSecret: integrationId, userIds: [importEmployeeId], columnIds: ['in'] },
        }]
        if (sql.includes('INSERT INTO attendance_integration_runs')) return [{ id: 'sync-run' }]
        if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeImportRow()]
        if (sql.includes('SELECT DISTINCT m.schedule_group_id')) {
          expect(params[1]).toBe(importEmployeeId)
          scopeDates.push(params[2])
          return params[2] === deniedDate ? [] : [{ schedule_group_id: scheduleGroupId }]
        }
        return actorContextQueryResult(sql) ?? []
      } })
      const sync = () => invokeRoute(routes, 'POST /api/attendance/integrations/:id/sync', {
        params: { id: integrationId }, body: { dryRun: true }, user: { id: 'scheduler-1', orgId: 'default' },
      })
      const refused = await sync()
      expect(refused).toMatchObject({ statusCode: 403, body: { error: { code: 'FORBIDDEN' } } })
      expect(fetched).not.toHaveBeenCalled()
      importPermission = 'entry-only'
      const denied = await sync()
      expect(denied).toMatchObject({ statusCode: 403, body: { error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } } })
      importPermission = 'entry-only'
      deniedDate = null
      scopeDates.length = 0
      const allowed = await sync()
      if (enforce) {
        expect(allowed).toMatchObject({ statusCode: 422, body: { error: { code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED' } } })
        expect(scopeDates).toEqual(['2026-06-09', '2026-06-10', '2026-06-11'])
      } else {
        expect(allowed).toMatchObject({ statusCode: 200, body: { ok: true, data: { dryRun: true } } })
        expect(scopeDates).toEqual(['2026-06-10'])
      }
      importPermission = 'granted'
      scopeDates.length = 0
      const fullAccess = await sync()
      expect(fullAccess.statusCode).toBe(allowed.statusCode)
      expect(fullAccess.body).toEqual(allowed.body)
      expect(scopeDates).toEqual([])
      expect(db.transaction).not.toHaveBeenCalled()
    } finally {
      orgPolicy.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = buildComplete
      vi.unstubAllEnvs()
      fetched.mockRestore()
    }
  })

  it('rejects scoped import preview outside scheduler scope before rule evaluation', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) {
        return [schedulerScopeImportRow({
          scope: {
            scheduleGroupIds: ['00000000-0000-4000-8000-000000009999'],
            attendanceGroupIds: [],
            userIds: [],
            departments: [],
            roles: [],
            roleTags: [],
          },
        })]
      }
      if (sql.includes('SELECT DISTINCT group_id') && sql.includes('FROM attendance_group_members')) return []
      if (sql.includes('SELECT DISTINCT m.schedule_group_id')) {
        return [{ schedule_group_id: scheduleGroupId, department_ref: 'factory-1' }]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/import/preview', {
      body: {
        rows: [
          {
            userId: importEmployeeId,
            workDate: '2026-06-10',
            fields: {
              firstInAt: '2026-06-10T09:00:00.000Z',
              lastOutAt: '2026-06-10T18:00:00.000Z',
            },
          },
        ],
      },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } })
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('SELECT DISTINCT m.schedule_group_id'),
      ['default', importEmployeeId, '2026-06-10', '2026-06-10'],
    )
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('FROM attendance_rules'))).toBe(false)
  })

  it.each(importEmployeeIdentifiers)('lets scoped non-admin schedulers commit import rows inside their import scope (%s)', async (identifier) => {
    const commitSyncImportPlan = vi.fn(async (input: unknown) => {
      const plan = input as { recordWrites: Array<{ userId: unknown }> }
      for (const record of plan.recordWrites) parseCanonicalAttendanceUserIdV1(record.userId)
      return syncImportResult(
        '00000000-0000-4000-8000-000000000411',
        '00000000-0000-4000-8000-000000000401',
      )
    })
    const { db, routes } = await createHarness('false', commitSyncImportPlan)

    db.query.mockImplementation(async (query: unknown, paramsArg: unknown[] = []) => {
      const sql = typeof query === 'string' ? query : String((query as { text?: unknown })?.text ?? query)
      const params = typeof query === 'string'
        ? paramsArg
        : ((query as { values?: unknown[] })?.values ?? paramsArg)
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const identity = importIdentifierQueryResult(sql, params, identifier)
      if (identity !== undefined) return identity
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeImportRow()]
      if (sql.includes('SELECT DISTINCT group_id') && sql.includes('FROM attendance_group_members')) return []
      if (sql.includes('SELECT DISTINCT m.schedule_group_id')) {
        return [{ schedule_group_id: scheduleGroupId, department_ref: 'factory-1' }]
      }
      if (sql.includes('FROM attendance_rules')) return []
      if (sql.includes('SELECT value FROM system_configs')) return []
      if (sql.includes('SELECT name, code, rule_set_id FROM attendance_groups')) return []
      if (sql.includes('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE')) return []
      if (sql.includes('SET LOCAL statement_timeout')) return []
      if (sql.includes('INSERT INTO attendance_import_batches')) return []
      if (sql.includes('FROM attendance_holidays')) return []
      if (sql.includes('FROM attendance_shift_assignments')) return []
      if (sql.includes('FROM attendance_timezone_context_companions')) return []
      if (sql.includes('FROM attendance_rotation_assignments')) return []
      if (sql.includes('FROM attendance_records') && sql.includes('last_out_at IS NULL')) return []
      if (sql.includes('FROM attendance_requests') && sql.includes("request_type = 'overtime'")) return []
      if (sql.includes('FROM attendance_records ar')) return []
      if (sql.includes('INSERT INTO attendance_records')) {
        return [{
          id: '00000000-0000-4000-8000-000000000401',
          user_id: importEmployeeId,
          work_date: '2026-06-10',
        }]
      }
      if (sql.includes('INSERT INTO attendance_import_items')) return []
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/import/commit', {
      body: {
        rows: [
          {
            userId: identifier,
            workDate: '2026-06-10',
            fields: {
              firstInAt: '2026-06-10T09:00:00.000Z',
              lastOutAt: '2026-06-10T18:00:00.000Z',
            },
          },
        ],
      },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(db.query.mock.calls.filter(([sql]) => String(sql).includes("normalize(COALESCE(u.email, ''), NFKC)"))).toHaveLength(identifier === importEmployeeId ? 0 : 1)
    // Read to admit the importer and for the rows; the import then writes the day that was checked, so not once more.
    expect(db.query.mock.calls.filter(([sql]) => String(sql).includes('FROM attendance_scheduler_scopes'))).toHaveLength(2)
    // One read of the frozen zones for the whole import.
    expect(db.query.mock.calls.filter(([sql]) => String(sql).includes('FROM attendance_timezone_context_companions\n    WHERE org_id=$1 AND (user_id,work_date) IN'))).toHaveLength(1)
    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({
      ok: true,
      success: true,
      data: {
        imported: 1,
        processedRows: 1,
        failedRows: 0,
        items: [
          {
            id: '00000000-0000-4000-8000-000000000401',
            userId: importEmployeeId,
            workDate: '2026-06-10',
          },
        ],
      },
    })
    expect(commitSyncImportPlan).toHaveBeenCalledWith(expect.objectContaining({
      recordWrites: [expect.objectContaining({ userId: importEmployeeId })],
    }))
    expect(db.transaction).toHaveBeenCalledTimes(1)
    expect(db.query).not.toHaveBeenCalledWith(
      'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE',
    )
    expect(commitSyncImportPlan).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'default',
      actorId: 'scheduler-1',
      actorPosture: 'attendance_admin',
      tokenSubjectUserId: 'scheduler-1',
    }))
    expect(db.query.mock.calls.map(([query]) => typeof query === 'string' ? query : String((query as { text?: unknown })?.text ?? query))
      .some(sql => sql.includes('INSERT INTO attendance_records'))).toBe(false)
  })

  describe('import apply refused because records changed after prepare', () => {
    const planChangedCode = 'ATTENDANCE_IMPORT_LEGACY_PLAN_PRECONDITION_CHANGED'

    function answerPrepareQueries(db: Awaited<ReturnType<typeof createHarness>>['db']) {
      db.query.mockImplementation(async (query: unknown, paramsArg: unknown[] = []) => {
        const sql = typeof query === 'string' ? query : String((query as { text?: unknown })?.text ?? query)
        const params = typeof query === 'string'
          ? paramsArg
          : ((query as { values?: unknown[] })?.values ?? paramsArg)
        const rbac = rbacQueryResult(sql, params)
        if (rbac !== undefined) return rbac
        const identity = importIdentifierQueryResult(sql, params, importEmployeeId)
        if (identity !== undefined) return identity
        const actor = actorContextQueryResult(sql)
        if (actor !== undefined) return actor
        if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeImportRow()]
        if (sql.includes('SELECT DISTINCT group_id') && sql.includes('FROM attendance_group_members')) return []
        if (sql.includes('SELECT DISTINCT m.schedule_group_id')) {
          return [{ schedule_group_id: scheduleGroupId, department_ref: 'factory-1' }]
        }
        if (sql.includes('FROM attendance_rules')) return []
        if (sql.includes('SELECT value FROM system_configs')) return []
        if (sql.includes('SELECT name, code, rule_set_id FROM attendance_groups')) return []
        if (sql.includes('SET LOCAL statement_timeout')) return []
        if (sql.includes('FROM attendance_holidays')) return []
        if (sql.includes('FROM attendance_shift_assignments')) return []
        if (sql.includes('FROM attendance_timezone_context_companions')) return []
        if (sql.includes('FROM attendance_rotation_assignments')) return []
        if (sql.includes('FROM attendance_records') && sql.includes('last_out_at IS NULL')) return []
        if (sql.includes('FROM attendance_requests') && sql.includes("request_type = 'overtime'")) return []
        if (sql.includes('FROM attendance_records ar')) return []
        if (sql.includes('FROM attendance_records WHERE user_id = $1')) return []
        throw new Error(`unexpected query: ${sql}`)
      })
    }

    it.each([
      'POST /api/attendance/import/commit',
      'POST /api/attendance/import',
    ])('%s answers 409 with the code when core refuses the apply', async (key) => {
      const commitSyncImportPlan = vi.fn(async () => {
        throw new AttendanceSyncImportError(planChangedCode)
      })
      const { db, logger, routes } = await createHarness('false', commitSyncImportPlan)
      answerPrepareQueries(db)

      const res = await invokeRoute(routes, key, {
        body: {
          rows: [
            {
              userId: importEmployeeId,
              workDate: '2026-06-10',
              fields: {
                firstInAt: '2026-06-10T09:00:00.000Z',
                lastOutAt: '2026-06-10T18:00:00.000Z',
              },
            },
          ],
        },
        user: { id: 'scheduler-1', orgId: 'default' },
      })

      expect(commitSyncImportPlan).toHaveBeenCalledTimes(1)
      expect(res.statusCode).toBe(409)
      expect(res.body).toEqual({ ok: false, error: { code: planChangedCode, message: planChangedCode } })
      expect(logger.error).not.toHaveBeenCalled()
    })

    it('integration sync answers 409 with the code when core refuses the apply', async () => {
      vi.stubEnv('DINGTALK_ALLOWED_CORP_IDS', '')
      const instant = '2026-06-10T09:00:00Z'
      const column = { column_vo: { id: 'in' }, column_vals: [{ date: instant, value: instant }] }
      const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) =>
        Response.json(init?.method === 'POST' ? { result: { column_vals: [column] } } : { access_token: importEmployeeId }))
      try {
        const integrationId = '00000000-0000-4000-8000-000000000424'
        const commitSyncImportPlan = vi.fn(async () => {
          throw new AttendanceSyncImportError(planChangedCode)
        })
        const { db, logger, routes } = await createHarness('false', commitSyncImportPlan)
        answerPrepareQueries(db)
        const answerPrepare = db.query.getMockImplementation()!
        const runUpdates: unknown[][] = []
        db.query.mockImplementation(async (query: unknown, paramsArg: unknown[] = []) => {
          const sql = typeof query === 'string' ? query : String((query as { text?: unknown })?.text ?? query)
          // The integration route is gated by the attendance:import grant.
          if (sql.includes('FROM user_permissions') && paramsArg[1] === 'attendance:import') return [{ ok: 1 }]
          if (sql.includes('FROM attendance_integrations')) return [{
            id: integrationId, org_id: 'default', type: 'dingtalk', status: 'active',
            config: {
              appKey: integrationId, appSecret: integrationId, userIds: [importEmployeeId],
              columnIds: ['in'], columns: [{ id: 'in', alias: 'firstInAt' }],
              userMapKeyField: 'userId', userMapSourceFields: ['userId'],
            },
          }]
          if (sql.includes('INSERT INTO attendance_integration_runs')) return [{ id: 'sync-run' }]
          if (sql.includes('UPDATE attendance_integration_runs')) {
            runUpdates.push(paramsArg)
            return [{ id: 'sync-run' }]
          }
          return answerPrepare(query, paramsArg)
        })

        const res = await invokeRoute(routes, 'POST /api/attendance/integrations/:id/sync', {
          params: { id: integrationId },
          body: { from: '2026-06-10', to: '2026-06-10' },
          user: { id: 'scheduler-1', orgId: 'default' },
        })

        expect(commitSyncImportPlan).toHaveBeenCalledTimes(1)
        expect(res.statusCode).toBe(409)
        expect(res.body).toEqual({ ok: false, error: { code: planChangedCode, message: planChangedCode } })
        expect(runUpdates.length).toBeGreaterThan(0)
        expect(logger.error).not.toHaveBeenCalled()
      } finally {
        vi.unstubAllEnvs()
        fetched.mockRestore()
      }
    })
  })

  it('rejects scoped import commit outside scheduler scope before token consumption or writes', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('information_schema.columns') && sql.includes('attendance_import_batches')) return [{ ok: 1 }]
      if (sql.includes('FROM attendance_import_batches')) {
        return [{ id: 'external-batch-1', meta: { idempotencyKey: 'external-key' } }]
      }
      if (sql.includes('FROM attendance_import_items')) return [{ imported: 7, skipped: 1 }]
      if (sql.includes('FROM attendance_scheduler_scopes')) {
        return [schedulerScopeImportRow({
          scope: {
            scheduleGroupIds: ['00000000-0000-4000-8000-000000009999'],
            attendanceGroupIds: [],
            userIds: [],
            departments: [],
            roles: [],
            roleTags: [],
          },
        })]
      }
      if (sql.includes('SELECT DISTINCT group_id') && sql.includes('FROM attendance_group_members')) return []
      if (sql.includes('SELECT DISTINCT m.schedule_group_id')) {
        return [{ schedule_group_id: scheduleGroupId, department_ref: 'factory-1' }]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/import/commit', {
      body: {
        idempotencyKey: 'external-key',
        commitToken: 'commit-token-1',
        rows: [
          {
            userId: importEmployeeId,
            workDate: '2026-06-10',
            fields: {
              firstInAt: '2026-06-10T09:00:00.000Z',
              lastOutAt: '2026-06-10T18:00:00.000Z',
            },
          },
        ],
      },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } })
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('SELECT DISTINCT m.schedule_group_id'),
      ['default', importEmployeeId, '2026-06-10', '2026-06-10'],
    )
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('DELETE FROM attendance_import_tokens'))).toBe(false)
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('FROM attendance_import_batches'))).toBe(false)
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('FROM attendance_import_items'))).toBe(false)
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('FROM attendance_rules'))).toBe(false)
    expect(db.transaction).not.toHaveBeenCalled()
  })

  it('replays scoped import commit idempotency only after target scope and creator checks', async () => {
    const { db, routes } = await createHarness('false')
    let batchLookups = 0

    db.query.mockImplementation(async (query: unknown, paramsArg: unknown[] = []) => {
      const sql = typeof query === 'string' ? query : String((query as { text?: unknown })?.text ?? query)
      const params = typeof query === 'string'
        ? paramsArg
        : ((query as { values?: unknown[] })?.values ?? paramsArg)
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeImportRow()]
      if (sql.includes('SELECT DISTINCT group_id') && sql.includes('FROM attendance_group_members')) return []
      if (sql.includes('SELECT DISTINCT m.schedule_group_id')) {
        return [{ schedule_group_id: scheduleGroupId, department_ref: 'factory-1' }]
      }
      if (sql.includes('information_schema.columns') && sql.includes('attendance_import_batches')) return [{ ok: 1 }]
      if (sql.includes('FROM attendance_import_batches')) {
        batchLookups += 1
        expect(sql).toContain('created_by = $4')
        expect(params).toEqual(['default', 'repeat-scope', 'committed', 'scheduler-1'])
        return [{ id: 'batch-scope-1', meta: { idempotencyKey: 'repeat-scope' } }]
      }
      if (sql.includes('FROM attendance_import_items')) {
        expect(params).toEqual(['batch-scope-1', 'default'])
        return [{ imported: 3, skipped: 1 }]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/import/commit', {
      body: {
        idempotencyKey: 'repeat-scope',
        rows: [
          {
            userId: importEmployeeId,
            workDate: '2026-06-10',
            fields: {
              firstInAt: '2026-06-10T09:00:00.000Z',
              lastOutAt: '2026-06-10T18:00:00.000Z',
            },
          },
        ],
      },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({
      ok: true,
      data: {
        batchId: 'batch-scope-1',
        imported: 3,
        processedRows: 3,
        failedRows: 1,
        idempotent: true,
      },
    })
    expect(batchLookups).toBe(1)
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('SELECT DISTINCT m.schedule_group_id'),
      ['default', importEmployeeId, '2026-06-10', '2026-06-10'],
    )
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('DELETE FROM attendance_import_tokens'))).toBe(false)
    expect(db.transaction).not.toHaveBeenCalled()
  })

  it('keeps full import admins on idempotent commit replay without row scope hydration', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (query: unknown, paramsArg: unknown[] = []) => {
      const sql = typeof query === 'string' ? query : String((query as { text?: unknown })?.text ?? query)
      const params = typeof query === 'string'
        ? paramsArg
        : ((query as { values?: unknown[] })?.values ?? paramsArg)
      const rbac = rbacQueryResult(sql, params, true)
      if (rbac !== undefined) return rbac
      if (sql.includes('information_schema.columns') && sql.includes('attendance_import_batches')) return [{ ok: 1 }]
      if (sql.includes('FROM attendance_import_batches')) {
        expect(sql).not.toContain('created_by = $4')
        expect(params).toEqual(['default', 'repeat-admin', 'committed'])
        return [{ id: 'batch-admin-1', meta: { idempotencyKey: 'repeat-admin' } }]
      }
      if (sql.includes('FROM attendance_import_items')) {
        expect(params).toEqual(['batch-admin-1', 'default'])
        return [{ imported: 5, skipped: 2 }]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/import/commit', {
      body: { idempotencyKey: 'repeat-admin' },
      user: { id: 'admin-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({
      ok: true,
      data: {
        batchId: 'batch-admin-1',
        imported: 5,
        processedRows: 5,
        failedRows: 2,
        idempotent: true,
      },
    })
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('FROM attendance_scheduler_scopes'))).toBe(false)
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('SELECT DISTINCT m.schedule_group_id'))).toBe(false)
    expect(db.transaction).not.toHaveBeenCalled()
  })

  it.each(importEmployeeIdentifiers)('lets scoped non-admin schedulers run legacy import rows inside their import scope (%s)', async (identifier) => {
    const commitSyncImportPlan = vi.fn(async (input: unknown) => {
      const plan = input as { recordWrites: Array<{ userId: unknown }> }
      for (const record of plan.recordWrites) parseCanonicalAttendanceUserIdV1(record.userId)
      return syncImportResult(
        '00000000-0000-4000-8000-000000000412',
        '00000000-0000-4000-8000-000000000402',
      )
    })
    const { db, routes } = await createHarness('false', commitSyncImportPlan)

    db.query.mockImplementation(async (query: unknown, paramsArg: unknown[] = []) => {
      const sql = typeof query === 'string' ? query : String((query as { text?: unknown })?.text ?? query)
      const params = typeof query === 'string'
        ? paramsArg
        : ((query as { values?: unknown[] })?.values ?? paramsArg)
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const identity = importIdentifierQueryResult(sql, params, identifier)
      if (identity !== undefined) return identity
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeImportRow()]
      if (sql.includes('SELECT DISTINCT group_id') && sql.includes('FROM attendance_group_members')) return []
      if (sql.includes('SELECT DISTINCT m.schedule_group_id')) {
        return [{ schedule_group_id: scheduleGroupId, department_ref: 'factory-1' }]
      }
      if (sql.includes('FROM attendance_rules')) return []
      if (sql.includes('SELECT value FROM system_configs')) return []
      if (sql.includes('SELECT name, code, rule_set_id FROM attendance_groups')) return []
      if (sql.includes('SET LOCAL statement_timeout')) return []
      if (sql.includes('FROM attendance_holidays')) return []
      if (sql.includes('FROM attendance_shift_assignments')) return []
      if (sql.includes('FROM attendance_timezone_context_companions')) return []
      if (sql.includes('FROM attendance_rotation_assignments')) return []
      if (sql.includes('FROM attendance_records') && sql.includes('last_out_at IS NULL')) return []
      if (sql.includes('FROM attendance_requests') && sql.includes("request_type = 'overtime'")) return []
      if (sql.includes('FROM attendance_records ar')) return []
      if (sql.includes('FROM attendance_records WHERE user_id = $1')) return []
      if (sql.includes('INSERT INTO attendance_records')) {
        return [{
          id: '00000000-0000-4000-8000-000000000402',
          user_id: importEmployeeId,
          work_date: '2026-06-10',
        }]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/import', {
      body: {
        rows: [
          {
            userId: identifier,
            workDate: '2026-06-10',
            fields: {
              firstInAt: '2026-06-10T09:00:00.000Z',
              lastOutAt: '2026-06-10T18:00:00.000Z',
            },
          },
        ],
      },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(db.query.mock.calls.filter(([sql]) => String(sql).includes("normalize(COALESCE(u.email, ''), NFKC)"))).toHaveLength(identifier === importEmployeeId ? 0 : 1)
    // Read to admit the importer and for the rows; the import then writes the day that was checked, so not once more.
    expect(db.query.mock.calls.filter(([sql]) => String(sql).includes('FROM attendance_scheduler_scopes'))).toHaveLength(2)
    // One read of the frozen zones for the whole import.
    expect(db.query.mock.calls.filter(([sql]) => String(sql).includes('FROM attendance_timezone_context_companions\n    WHERE org_id=$1 AND (user_id,work_date) IN'))).toHaveLength(1)
    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({
      ok: true,
      data: {
        imported: 1,
        processedRows: 1,
        failedRows: 0,
        batchId: null,
        items: [
          {
            id: '00000000-0000-4000-8000-000000000402',
            userId: importEmployeeId,
            workDate: '2026-06-10',
          },
        ],
      },
    })
    expect(commitSyncImportPlan).toHaveBeenCalledWith(expect.objectContaining({
      recordWrites: [expect.objectContaining({ userId: importEmployeeId })],
    }))
    expect(db.transaction).toHaveBeenCalledTimes(1)
    expect(commitSyncImportPlan).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'default',
      actorId: 'scheduler-1',
      actorPosture: 'attendance_admin',
      tokenSubjectUserId: 'scheduler-1',
    }))
    expect(db.query.mock.calls.map(([query]) => typeof query === 'string' ? query : String((query as { text?: unknown })?.text ?? query))
      .some(sql => sql.includes('INSERT INTO attendance_records'))).toBe(false)
  })

  it('refuses a legacy import that would move a frozen record to another zone before core gets a plan', async () => {
    // Wiring tripwire for the import flush guard. The frozen-day lookup sees no companion
    // (as if the day was frozen after it ran), so only the flush guard can refuse.
    const frozenRecordId = '00000000-0000-4000-8000-000000000431'
    const commitSyncImportPlan = vi.fn(async () => syncImportResult(
      '00000000-0000-4000-8000-000000000412',
      frozenRecordId,
    ))
    const { db, routes } = await createHarness('false', commitSyncImportPlan)
    const guardCalls: unknown[][] = []

    db.query.mockImplementation(async (query: unknown, paramsArg: unknown[] = []) => {
      const sql = typeof query === 'string' ? query : String((query as { text?: unknown })?.text ?? query)
      const params = typeof query === 'string'
        ? paramsArg
        : ((query as { values?: unknown[] })?.values ?? paramsArg)
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const identity = importIdentifierQueryResult(sql, params, importEmployeeId)
      if (identity !== undefined) return identity
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeImportRow()]
      if (sql.includes('SELECT DISTINCT group_id') && sql.includes('FROM attendance_group_members')) return []
      if (sql.includes('SELECT DISTINCT m.schedule_group_id')) {
        return [{ schedule_group_id: scheduleGroupId, department_ref: 'factory-1' }]
      }
      if (sql.includes('FROM attendance_rules')) return []
      if (sql.includes('SELECT value FROM system_configs')) return []
      if (sql.includes('SELECT name, code, rule_set_id FROM attendance_groups')) return []
      if (sql.includes('SET LOCAL statement_timeout')) return []
      if (sql.includes('FROM attendance_holidays')) return []
      if (sql.includes('FROM attendance_shift_assignments')) return []
      if (sql.includes('unnest($2::text[],$3::date[],$4::text[])')) {
        guardCalls.push(params)
        return [{ record_id: frozenRecordId }]
      }
      if (sql.includes('FROM attendance_timezone_context_companions')) return []
      if (sql.includes('FROM attendance_rotation_assignments')) return []
      if (sql.includes('FROM attendance_records') && sql.includes('last_out_at IS NULL')) return []
      if (sql.includes('FROM attendance_requests') && sql.includes("request_type = 'overtime'")) return []
      if (sql.includes('FROM attendance_records ar') && sql.includes('FOR UPDATE')) {
        return [{ id: frozenRecordId, user_id: importEmployeeId, org_id: 'default', work_date: '2026-06-10', timezone: 'Asia/Tokyo' }]
      }
      if (sql.includes('FROM attendance_records ar')) return []
      if (sql.includes('FROM attendance_records WHERE user_id = $1')) return []
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/import', {
      body: {
        rows: [
          {
            userId: importEmployeeId,
            workDate: '2026-06-10',
            fields: {
              firstInAt: '2026-06-10T09:00:00.000Z',
              lastOutAt: '2026-06-10T18:00:00.000Z',
            },
          },
        ],
      },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(409)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'ATTENDANCE_TIMEZONE_FROZEN_CONTEXT_CONFLICT' } })
    expect(guardCalls).toEqual([['default', [importEmployeeId], ['2026-06-10'], [expect.any(String)]]])
    expect(commitSyncImportPlan).not.toHaveBeenCalled()
  })

  it('rejects scoped legacy import outside scheduler scope before rule evaluation or writes', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) {
        return [schedulerScopeImportRow({
          scope: {
            scheduleGroupIds: ['00000000-0000-4000-8000-000000009999'],
            attendanceGroupIds: [],
            userIds: [],
            departments: [],
            roles: [],
            roleTags: [],
          },
        })]
      }
      if (sql.includes('SELECT DISTINCT group_id') && sql.includes('FROM attendance_group_members')) return []
      if (sql.includes('SELECT DISTINCT m.schedule_group_id')) {
        return [{ schedule_group_id: scheduleGroupId, department_ref: 'factory-1' }]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/import', {
      body: {
        rows: [
          {
            userId: importEmployeeId,
            workDate: '2026-06-10',
            fields: {
              firstInAt: '2026-06-10T09:00:00.000Z',
              lastOutAt: '2026-06-10T18:00:00.000Z',
            },
          },
        ],
      },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } })
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('SELECT DISTINCT m.schedule_group_id'),
      ['default', importEmployeeId, '2026-06-10', '2026-06-10'],
    )
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('FROM attendance_rules'))).toBe(false)
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('INSERT INTO attendance_records'))).toBe(false)
    expect(db.transaction).not.toHaveBeenCalled()
  })

  describe('csv import group-member active-org gate', () => {
    const memberWarning = 'Target user is not an active member of this org'

    function importAssignRow(userId: string, workDate = '2026-06-10', extras: Record<string, unknown> = {}) {
      return {
        userId,
        workDate,
        fields: {
          attendanceGroup: 'Day Shift',
          firstInAt: `${workDate}T09:00:00.000Z`,
          lastOutAt: `${workDate}T18:00:00.000Z`,
        },
        ...extras,
      }
    }

    function sqlText(query: unknown) {
      return typeof query === 'string' ? query : String((query as { text?: unknown })?.text ?? query)
    }

    function queryParams(query: unknown, paramsArg: unknown[]) {
      return typeof query === 'string'
        ? paramsArg
        : ((query as { values?: unknown[] })?.values ?? paramsArg)
    }

    function installImportPipelineMock(
      db: { query: { mockImplementation: (impl: (query: unknown, params?: unknown[]) => Promise<unknown>) => void } },
      activeUserIds: string[] | null,
      options: { groups?: Array<{ id: string; name: string }>; aliases?: Array<{ id: string; email?: string; username?: string; mobile?: string }> } = {},
    ) {
      db.query.mockImplementation(async (query: unknown, paramsArg: unknown[] = []) => {
        const sql = sqlText(query)
        const params = queryParams(query, paramsArg)
        const rbac = rbacQueryResult(sql, params, true)
        if (rbac !== undefined) return rbac
        const actor = actorContextQueryResult(sql)
        if (actor !== undefined) return actor
        if (sql.includes('FROM users u') && sql.includes('JOIN user_orgs uo')) return options.aliases ?? []
        if (sql.includes('FROM user_orgs uo') && sql.includes('JOIN users u')) {
          if (activeUserIds === null) throw new Error(`unexpected membership query: ${sql}`)
          const requested = Array.isArray(params[1]) ? params[1].map(String) : []
          const active = new Set(activeUserIds)
          return requested.filter((userId) => active.has(userId)).map((user_id) => ({ user_id }))
        }
        if (sql.includes('SELECT id, name, code, rule_set_id FROM attendance_groups')) {
          return (options.groups ?? []).map((group) => ({
            id: group.id,
            name: group.name,
            code: null,
            rule_set_id: null,
          }))
        }
        if (sql.includes('FROM attendance_scheduler_scopes')) return []
        if (sql.includes('SELECT DISTINCT group_id') && sql.includes('FROM attendance_group_members')) return []
        if (sql.includes('SELECT DISTINCT m.schedule_group_id')) return []
        if (sql.includes('FROM attendance_rules')) return []
        if (sql.includes('SELECT value FROM system_configs')) return []
        if (sql.includes('SELECT name, code, rule_set_id FROM attendance_groups')) return []
        if (sql.includes('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE')) return []
        if (sql.includes('SET LOCAL statement_timeout')) return []
        if (sql.includes('INSERT INTO attendance_import_batches')) return []
        if (sql.includes('FROM attendance_holidays')) return []
        if (sql.includes('FROM attendance_shift_assignments')) return []
        if (sql.includes('FROM attendance_timezone_context_companions')) return []
        if (sql.includes('FROM attendance_rotation_assignments')) return []
        if (sql.includes('FROM attendance_records') && sql.includes('last_out_at IS NULL')) return []
        if (sql.includes('FROM attendance_requests') && sql.includes("request_type = 'overtime'")) return []
        if (sql.includes('FROM attendance_records ar')) return []
        if (sql.includes('INSERT INTO attendance_records')) {
          return [{
            id: '00000000-0000-4000-8000-000000000401',
            user_id: '00000000-0000-4000-8000-000000000421',
            work_date: '2026-06-10',
          }]
        }
        if (sql.includes('INSERT INTO attendance_import_items')) return []
        if (sql.includes('INSERT INTO attendance_group_members')) {
          throw new Error('attendance_group_members insert must not run before the org gate')
        }
        throw new Error(`unexpected query: ${sql}`)
      })
    }

    function expectMemberNotInOrg(res: { statusCode: number; body: unknown }, indexes: number[]) {
      expect(res.statusCode).toBe(404)
      expect(res.body).toMatchObject({
        ok: false,
        error: {
          code: 'USER_NOT_IN_ORG',
          message: memberWarning,
          details: orgGateDetails(indexes),
        },
      })
      expect(JSON.stringify(res.body)).not.toContain('userId')
    }

    it.each([
      ['inactive user', '00000000-0000-4000-8000-000000000423'],
      ['user from another org', '00000000-0000-4000-8000-000000000424'],
      ['nonexistent user', '00000000-0000-4000-8000-000000000422'],
    ])('preview rejects auto-assign for %s with a per-row warning and does not succeed', async (_label, userId) => {
      const { db, routes } = await createHarness('true')
      installImportPipelineMock(db, [])

      const res = await invokeRoute(routes, 'POST /api/attendance/import/preview', {
        body: {
          rows: [importAssignRow(userId)],
          groupSync: { autoCreate: true, autoAssignMembers: true },
        },
        user: { id: 'admin-1', orgId: 'default' },
      })

      expectMemberNotInOrg(res, [0])
      const sql = db.query.mock.calls.map(([query]) => sqlText(query)).join('\n')
      expectActiveOrgMemberPredicate(sql)
      expect(sql).not.toContain('FROM attendance_holidays')
      expect(sql).not.toContain('INSERT INTO attendance_group_members')
    })

    it('preview rejects a mixed auto-assign batch and reports only the rejected rows', async () => {
      const { db, routes } = await createHarness('true')
      installImportPipelineMock(db, ['00000000-0000-4000-8000-000000000421'])

      const res = await invokeRoute(routes, 'POST /api/attendance/import/preview', {
        body: {
          rows: [
            importAssignRow('00000000-0000-4000-8000-000000000421', '2026-06-10'),
            importAssignRow('00000000-0000-4000-8000-000000000425', '2026-06-11'),
            importAssignRow('00000000-0000-4000-8000-000000000425', '2026-06-12'),
          ],
          groupSync: { autoCreate: true, autoAssignMembers: true },
        },
        user: { id: 'admin-1', orgId: 'default' },
      })

      expectMemberNotInOrg(res, [1, 2])
      expect(db.query).toHaveBeenCalledWith(
        expect.stringContaining('uo.user_id = ANY($2::text[])'),
        ['default', ['00000000-0000-4000-8000-000000000421', '00000000-0000-4000-8000-000000000425']],
      )
    })

    it('preview reports one skipped-row detail when the same inactive user is duplicated', async () => {
      const { db, routes } = await createHarness('true')
      installImportPipelineMock(db, [])

      const res = await invokeRoute(routes, 'POST /api/attendance/import/preview', {
        body: {
          rows: [
            importAssignRow('00000000-0000-4000-8000-000000000422'),
            importAssignRow('00000000-0000-4000-8000-000000000422'),
          ],
          groupSync: { autoCreate: true, autoAssignMembers: true },
        },
        user: { id: 'admin-1', orgId: 'default' },
      })

      expectMemberNotInOrg(res, [0])
    })

    it('preview does not gate a row that would not be assigned', async () => {
      const { db, routes } = await createHarness('true')
      installImportPipelineMock(db, null)

      const res = await invokeRoute(routes, 'POST /api/attendance/import/preview', {
        body: {
          rows: [{
            userId: '00000000-0000-4000-8000-000000000422',
            workDate: '2026-06-10',
            fields: {
              firstInAt: '2026-06-10T09:00:00.000Z',
              lastOutAt: '2026-06-10T18:00:00.000Z',
            },
          }],
          groupSync: { autoCreate: true, autoAssignMembers: true },
        },
        user: { id: 'admin-1', orgId: 'default' },
      })

      expect(res.statusCode).toBe(200)
      expect(res.body).toMatchObject({
        ok: true,
        data: {
          items: [{ userId: '00000000-0000-4000-8000-000000000422', workDate: '2026-06-10' }],
        },
      })
    })

    it('preview leaves unknown groups ungated when auto-create is off', async () => {
      const { db, routes } = await createHarness('true')
      installImportPipelineMock(db, null)

      const res = await invokeRoute(routes, 'POST /api/attendance/import/preview', {
        body: {
          rows: [importAssignRow('00000000-0000-4000-8000-000000000422')],
          groupSync: { autoAssignMembers: true },
        },
        user: { id: 'admin-1', orgId: 'default' },
      })

      expect(res.statusCode).toBe(200)
      expect(res.body).toMatchObject({
        ok: true,
        data: {
          groupWarnings: ['Attendance group not found: Day Shift'],
        },
      })
    })

    it('preview still gates an existing group when auto-create is off', async () => {
      const { db, routes } = await createHarness('true')
      installImportPipelineMock(db, [], { groups: [{ id: attendanceGroupId, name: 'Day Shift' }] })

      const res = await invokeRoute(routes, 'POST /api/attendance/import/preview', {
        body: {
          rows: [importAssignRow('00000000-0000-4000-8000-000000000422')],
          groupSync: { autoAssignMembers: true },
        },
        user: { id: 'admin-1', orgId: 'default' },
      })

      expectMemberNotInOrg(res, [0])
    })

    it('rejects preview when the org selector is not the authenticated org', async () => {
      const { db, routes } = await createHarness('true')
      installImportPipelineMock(db, ['00000000-0000-4000-8000-000000000421'])

      const res = await invokeRoute(routes, 'POST /api/attendance/import/preview', {
        body: {
          orgId: 'org-b',
          rows: [importAssignRow('00000000-0000-4000-8000-000000000421')],
          groupSync: { autoCreate: true, autoAssignMembers: true },
        },
        user: { id: 'admin-1', orgId: 'org-a' },
      })

      expect(res.statusCode).toBe(404)
      expect(res.body).toMatchObject({
        ok: false,
        error: { code: 'NOT_FOUND', message: 'Organization not found' },
      })
      const sql = db.query.mock.calls.map(([query]) => sqlText(query)).join('\n')
      expect(sql).not.toContain('FROM user_orgs uo')

      const queryRes = await invokeRoute(routes, 'POST /api/attendance/import/preview', {
        body: {
          rows: [importAssignRow('00000000-0000-4000-8000-000000000421')],
          groupSync: { autoCreate: true, autoAssignMembers: true },
        },
        query: { orgId: 'org-b' },
        user: { id: 'admin-1', orgId: 'org-a' },
      })
      expect(queryRes.statusCode).toBe(404)
      expect(queryRes.body).toMatchObject({
        ok: false,
        error: { code: 'NOT_FOUND' },
      })
    })

    it('preview accepts an active org member for auto-assign', async () => {
      const { db, routes } = await createHarness('true')
      installImportPipelineMock(db, ['00000000-0000-4000-8000-000000000421'])

      const res = await invokeRoute(routes, 'POST /api/attendance/import/preview', {
        body: {
          rows: [importAssignRow('00000000-0000-4000-8000-000000000421')],
          groupSync: { autoCreate: true, autoAssignMembers: true },
        },
        user: { id: 'admin-1', orgId: 'default' },
      })

      expect(res.statusCode).toBe(200)
      expect(res.body).toMatchObject({
        ok: true,
        data: {
          items: [{ userId: '00000000-0000-4000-8000-000000000421', workDate: '2026-06-10' }],
        },
      })
      const sql = db.query.mock.calls.map(([query]) => sqlText(query)).join('\n')
      expectActiveOrgMemberPredicate(sql)
    })

    it.each([
      ['inactive user', '00000000-0000-4000-8000-000000000423'],
      ['user from another org', '00000000-0000-4000-8000-000000000424'],
      ['nonexistent user', '00000000-0000-4000-8000-000000000422'],
    ])('commit rejects auto-assign for %s before the sync plan and inserts no members', async (_label, userId) => {
      const commitSyncImportPlan = vi.fn(async () => syncImportResult(
        '00000000-0000-4000-8000-000000000411',
        '00000000-0000-4000-8000-000000000401',
      ))
      const { db, routes } = await createHarness('true', commitSyncImportPlan)
      installImportPipelineMock(db, [])

      const res = await invokeRoute(routes, 'POST /api/attendance/import/commit', {
        body: {
          rows: [importAssignRow(userId)],
          groupSync: { autoCreate: true, autoAssignMembers: true },
        },
        user: { id: 'admin-1', orgId: 'default' },
      })

      expectMemberNotInOrg(res, [0])
      expect(commitSyncImportPlan).not.toHaveBeenCalled()
      const sql = db.query.mock.calls.map(([query]) => sqlText(query)).join('\n')
      expect(sql).not.toContain('INSERT INTO attendance_group_members')
      expect(sql).not.toContain('INSERT INTO attendance_records')
    })

    it('commit rejects a mixed auto-assign batch with no partial member plan', async () => {
      const commitSyncImportPlan = vi.fn(async () => syncImportResult(
        '00000000-0000-4000-8000-000000000411',
        '00000000-0000-4000-8000-000000000401',
      ))
      const { db, routes } = await createHarness('true', commitSyncImportPlan)
      installImportPipelineMock(db, ['00000000-0000-4000-8000-000000000421'])

      const res = await invokeRoute(routes, 'POST /api/attendance/import/commit', {
        body: {
          rows: [
            importAssignRow('00000000-0000-4000-8000-000000000421', '2026-06-10'),
            importAssignRow('00000000-0000-4000-8000-000000000425', '2026-06-11'),
          ],
          groupSync: { autoCreate: true, autoAssignMembers: true },
        },
        user: { id: 'admin-1', orgId: 'default' },
      })

      expectMemberNotInOrg(res, [1])
      expect(commitSyncImportPlan).not.toHaveBeenCalled()
      expect(db.query.mock.calls.map(([query]) => sqlText(query)).some((sql) => sql.includes('INSERT INTO attendance_group_members'))).toBe(false)
    })

    it('commit still plans ensure_member for an active org member', async () => {
      const commitSyncImportPlan = vi.fn(async () => syncImportResult(
        '00000000-0000-4000-8000-000000000411',
        '00000000-0000-4000-8000-000000000401',
      ))
      const { db, routes } = await createHarness('true', commitSyncImportPlan)
      installImportPipelineMock(db, ['00000000-0000-4000-8000-000000000421'])

      const res = await invokeRoute(routes, 'POST /api/attendance/import/commit', {
        body: {
          rows: [
            importAssignRow('00000000-0000-4000-8000-000000000421'),
            importAssignRow('00000000-0000-4000-8000-000000000421', '2026-06-11', { fields: { firstInAt: '2026-06-11T09:00:00.000Z', lastOutAt: '2026-06-11T18:00:00.000Z' } }),
            importAssignRow('00000000-0000-4000-8000-000000000421'),
            importAssignRow('00000000-0000-4000-8000-000000000421', '2026-06-12'),
          ],
          groupSync: { autoCreate: true, autoAssignMembers: true },
        },
        user: { id: 'admin-1', orgId: 'default' },
      })

      expect(res.statusCode).toBe(200)
      expect(commitSyncImportPlan).toHaveBeenCalledWith(expect.objectContaining({
        groupEffects: expect.arrayContaining([
          expect.objectContaining({
            kind: 'ensure_member',
            userId: '00000000-0000-4000-8000-000000000421',
            groupRef: 'day shift',
            sourceOrdinals: [0, 3],
          }),
        ]),
      }))
      const sql = db.query.mock.calls.map(([query]) => sqlText(query)).join('\n')
      expectActiveOrgMemberPredicate(sql)
      expect(sql).not.toContain('INSERT INTO attendance_group_members')
    })

    it.each([
      [false, false, true],
      [true, true, true],
      [true, false, false],
    ])('uploaded async preview streams only when autoAssign=%s (active=%s)', async (autoAssignMembers, active, enqueued) => {
      const queue = { add: vi.fn(async () => undefined) }
      const { db, routes } = await createHarness('true', undefined, undefined, queue)
      installImportPipelineMock(db, active ? ['00000000-0000-4000-8000-000000000421'] : [])
      const pipelineQuery = db.query.getMockImplementation()!
      db.query.mockImplementation(async (query: unknown, params: unknown[] = []) => {
        const sql = sqlText(query)
        if (sql.includes('INSERT INTO attendance_import_jobs')) return []
        if (sql.includes('FROM attendance_import_jobs AS job')) {
          return [{ id: params[0], org_id: 'default', status: 'queued', total: 4, payload: {} }]
        }
        return pipelineQuery(query, params)
      })
      const csv = [
        'userId,workDate,attendanceGroup,firstInAt,lastOutAt',
        '00000000-0000-4000-8000-000000000421,2026-06-10,Day Shift,2026-06-10T09:00:00.000Z,2026-06-10T18:00:00.000Z',
        '00000000-0000-4000-8000-000000000421,2026-06-11,,2026-06-11T09:00:00.000Z,2026-06-11T18:00:00.000Z',
        '00000000-0000-4000-8000-000000000421,2026-06-10,Day Shift,2026-06-10T09:00:00.000Z,2026-06-10T18:00:00.000Z',
        '00000000-0000-4000-8000-000000000421,2026-06-12,Day Shift,2026-06-12T09:00:00.000Z,2026-06-12T18:00:00.000Z',
      ].join('\n')
      const readFile = vi.spyOn(fsp, 'readFile').mockImplementation(async (file: unknown) => {
        if (String(file).endsWith('.json')) return JSON.stringify({ rowCount: 4, kind: 'csv' })
        return csv
      })
      const stream = vi.spyOn(fs, 'createReadStream').mockImplementation(() => Readable.from([csv]))

      const res = await invokeRoute(routes, 'POST /api/attendance/import/preview-async', {
        body: {
          csvFileId: '00000000-0000-4000-8000-000000000499',
          csvOptions: { headerRowIndex: 0 },
          groupSync: { autoCreate: true, autoAssignMembers },
        },
        user: { id: 'admin-1', orgId: 'default' },
      })

      if (enqueued) {
        expect(res.statusCode).toBe(200)
        expect(res.body).toMatchObject({ ok: true, data: { job: { status: 'queued', total: 4 } } })
        expect(queue.add).toHaveBeenCalledTimes(1)
      } else {
        expectMemberNotInOrg(res, [0, 3])
        expect(queue.add).not.toHaveBeenCalled()
      }
      expect(readFile.mock.calls.filter(([file]) => String(file).endsWith('.csv'))).toEqual([])
      expect(stream).toHaveBeenCalledTimes(autoAssignMembers ? 2 : 0)
      const sql = db.query.mock.calls.map(([query]) => sqlText(query)).join('\n')
      if (autoAssignMembers) expectActiveOrgMemberPredicate(sql)
      else expect(sql).not.toContain('FROM user_orgs uo')
      expect(sql.includes('INSERT INTO attendance_import_jobs')).toBe(enqueued)
    })

    it.each([
      ['POST /api/attendance/import/preview', 'worker@example.test'],
      ['POST /api/attendance/import/preview', 'worker-login'],
      ['POST /api/attendance/import/preview', '+86 138-0000-0000'],
      ['POST /api/attendance/import/commit', 'worker@example.test'],
      ['POST /api/attendance/import/commit', 'worker-login'],
      ['POST /api/attendance/import/commit', '+86 138-0000-0000'],
      ['POST /api/attendance/import/preview-async', 'worker@example.test'],
      ['POST /api/attendance/import/preview-async', 'worker-login'],
      ['POST /api/attendance/import/preview-async', '+86 138-0000-0000'],
    ])('uses the canonical member id for auto-assignment (%s, %s)', async (route, identifier) => {
      const queue = { add: vi.fn(async () => undefined) }
      const commit = vi.fn(async () => syncImportResult(attendanceGroupId, importEmployeeId))
      const { db, routes } = await createHarness('true', commit, undefined, queue)
      installImportPipelineMock(db, [importEmployeeId], {
        aliases: [{ id: importEmployeeId, email: 'worker@example.test', username: 'worker-login', mobile: '+86 13800000000' }],
      })
      const pipelineQuery = db.query.getMockImplementation()!
      db.query.mockImplementation(async (query: unknown, params: unknown[] = []) => {
        const sql = sqlText(query)
        if (sql.includes('INSERT INTO attendance_import_jobs')) return []
        if (sql.includes('FROM attendance_import_jobs AS job')) return [{ id: params[0], org_id: 'default', status: 'queued', total: 1, payload: {} }]
        return pipelineQuery(query, params)
      })
      const res = await invokeRoute(routes, route, {
        body: { rows: [importAssignRow(identifier)], groupSync: { autoCreate: true, autoAssignMembers: true } },
        user: { id: 'admin-1', orgId: 'default' },
      })
      expect(res.statusCode).toBe(200)
      const membershipCalls = db.query.mock.calls.filter(([query]) => sqlText(query).includes('FROM user_orgs uo'))
      expect(membershipCalls.length).toBeGreaterThan(0)
      for (const [query, params] of membershipCalls) expect(queryParams(query, params)).toEqual(['default', [importEmployeeId]])
      if (route.endsWith('preview-async')) expect(queue.add).toHaveBeenCalledTimes(1)
      else if (route.endsWith('commit')) expect(commit).toHaveBeenCalledWith(expect.objectContaining({
        groupEffects: expect.arrayContaining([expect.objectContaining({ kind: 'ensure_member', userId: importEmployeeId, sourceOrdinals: [0] })]),
      }))
      else expect(res.body).toMatchObject({ ok: true, data: { items: [{ userId: importEmployeeId }] } })
    })

    it.each([
      'POST /api/attendance/import/preview',
      'POST /api/attendance/import/commit',
      'POST /api/attendance/import/preview-async',
    ])('rechecks membership after alias lookup before auto-assignment (%s)', async (route) => {
      const queue = { add: vi.fn(async () => undefined) }
      const commit = vi.fn()
      const { db, routes } = await createHarness('true', commit, undefined, queue)
      installImportPipelineMock(db, [], { aliases: [{ id: importEmployeeId, email: 'worker@example.test' }] })
      const res = await invokeRoute(routes, route, {
        body: { rows: [importAssignRow('worker@example.test')], groupSync: { autoCreate: true, autoAssignMembers: true } },
        user: { id: 'admin-1', orgId: 'default' },
      })
      expectMemberNotInOrg(res, [0])
      expect(commit).not.toHaveBeenCalled()
      expect(queue.add).not.toHaveBeenCalled()
      expect(db.query.mock.calls.some(([query]) => sqlText(query).includes('INSERT INTO attendance_group_members'))).toBe(false)
    })

    it('async preview rejects an inactive auto-assign user before inserting a job', async () => {
      const { db, routes } = await createHarness('true')
      installImportPipelineMock(db, [])

      const res = await invokeRoute(routes, 'POST /api/attendance/import/preview-async', {
        body: {
          rows: [importAssignRow('00000000-0000-4000-8000-000000000422')],
          groupSync: { autoCreate: true, autoAssignMembers: true },
        },
        user: { id: 'admin-1', orgId: 'default' },
      })

      expectMemberNotInOrg(res, [0])
      const sql = db.query.mock.calls.map(([query]) => sqlText(query)).join('\n')
      expectActiveOrgMemberPredicate(sql)
      expect(sql).not.toContain('INSERT INTO attendance_import_jobs')
      expect(sql).not.toContain('INSERT INTO attendance_group_members')
    })
  })

  it.each([
    'POST /api/attendance/import/preview',
    'POST /api/attendance/import/commit',
    'POST /api/attendance/import',
  ])('rejects unresolved, inactive, foreign, or ambiguous aliases before import work (%s)', async (route) => {
    for (const reason of ['missing', 'inactive-user', 'inactive-membership', 'foreign-org', 'ambiguous']) {
      const commitSyncImportPlan = vi.fn()
      const { db, routes } = await createHarness('false', commitSyncImportPlan)
      const identifier = 'blocked@example.test'
      db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
        const rbac = rbacQueryResult(sql, params)
        if (rbac !== undefined) return rbac
        const actor = actorContextQueryResult(sql)
        if (actor !== undefined) return actor
        if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeImportRow()]
        if (sql.includes("normalize(COALESCE(u.email, ''), NFKC)")) {
          expect(sql).toContain('uo.org_id = $1')
          expect(sql).toContain('uo.is_active = true')
          expect(sql).toContain('u.is_active = true')
          expect(params[0]).toBe('default')
          const candidates = reason === 'missing' ? [] : [
            { id: importEmployeeId, email: identifier, username: null, mobile: null, orgId: reason === 'foreign-org' ? 'another-org' : 'default', userActive: reason !== 'inactive-user', membershipActive: reason !== 'inactive-membership' },
            ...(reason === 'ambiguous' ? [{ id: '00000000-0000-4000-8000-000000000422', email: null, username: identifier, mobile: null, orgId: 'default', userActive: true, membershipActive: true }] : []),
          ]
          return candidates.filter(user => user.orgId === params[0] && user.userActive && user.membershipActive)
        }
        throw new Error(`unexpected query: ${sql}`)
      })
      const res = await invokeRoute(routes, route, {
        body: { commitToken: 'must-not-consume', rows: [
          { userId: importEmployeeId, workDate: '2026-06-10', fields: {} },
          { userId: identifier, workDate: '2026-06-10', fields: {} },
        ] },
        user: { id: 'scheduler-1', orgId: 'default' },
      })
      expect(res.statusCode, `${route}: ${reason}`).toBe(403)
      expect(res.body).toEqual({ ok: false, error: { code: 'SCHEDULER_SCOPE_FORBIDDEN', message: 'Scheduler scope does not allow this attendance scheduling action' } })
      expect(db.query.mock.calls.some(([sql]) => String(sql).includes('SELECT DISTINCT m.schedule_group_id'))).toBe(false)
      expect(db.query.mock.calls.some(([sql]) => String(sql).includes('FROM attendance_rules'))).toBe(false)
      expect(db.query.mock.calls.some(([sql]) => String(sql).includes('DELETE FROM attendance_import_tokens'))).toBe(false)
      expect(db.query.mock.calls.some(([sql]) => /INSERT|UPDATE|DELETE/.test(String(sql)))).toBe(false)
      expect(db.transaction).not.toHaveBeenCalled()
      expect(commitSyncImportPlan).not.toHaveBeenCalled()
      await attendancePlugin.deactivate()
    }
  })

  it.each([
    'POST /api/attendance/import/preview',
    'POST /api/attendance/import/commit',
    'POST /api/attendance/import',
  ])('rejects missing identity authorization schema with a fixed response (%s)', async (route) => {
    const commitSyncImportPlan = vi.fn()
    const { db, routes } = await createHarness('false', commitSyncImportPlan)
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeImportRow()]
      if (sql.includes("normalize(COALESCE(u.email, ''), NFKC)")) {
        throw Object.assign(new Error('private database error'), { code: '42703' })
      }
      throw new Error(`unexpected query: ${sql}`)
    })
    const res = await invokeRoute(routes, route, {
      body: { rows: [{ userId: 'worker@example.test', workDate: '2026-06-10', fields: {} }] },
      user: { id: 'scheduler-1', orgId: 'default' },
    })
    expect(res.statusCode).toBe(503)
    expect(res.body).toEqual({ ok: false, error: { code: 'DB_NOT_READY', message: 'Attendance scheduling tables missing' } })
    expect(db.query.mock.calls.filter(([sql]) => String(sql).includes("normalize(COALESCE(u.email, ''), NFKC)"))).toHaveLength(1)
    expect(db.query.mock.calls.some(([sql]) => /INSERT|UPDATE|DELETE/.test(String(sql)))).toBe(false)
    expect(db.transaction).not.toHaveBeenCalled()
    expect(commitSyncImportPlan).not.toHaveBeenCalled()
  })

  it.each([
    'POST /api/attendance/import/preview',
    'POST /api/attendance/import/commit',
    'POST /api/attendance/import',
  ])('rejects unknown opaque targets before scope or W4 writes (%s)', async (route) => {
    const commitSyncImportPlan = vi.fn(async (input: unknown) => {
      const plan = input as { recordWrites: Array<{ userId: unknown }> }
      for (const record of plan.recordWrites) parseCanonicalAttendanceUserIdV1(record.userId)
      return syncImportResult('00000000-0000-4000-8000-000000000441', '00000000-0000-4000-8000-000000000442')
    })
    const { db, routes } = await createHarness('false', commitSyncImportPlan)
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeImportRow()]
      if (sql.includes("normalize(COALESCE(u.email, ''), NFKC)")) {
        expect(params[0]).toBe('default')
        expect(params[1]).toEqual(['worker-1'])
        return []
      }
      throw new Error(`unexpected query: ${sql}`)
    })
    const res = await invokeRoute(routes, route, {
      body: { commitToken: 'must-not-consume', rows: [{ userId: 'worker-1', workDate: '2026-06-10', fields: {} }] },
      user: { id: 'scheduler-1', orgId: 'default' },
    })
    expect(res.statusCode).toBe(403)
    expect(res.body).toEqual({
      ok: false,
      error: { code: 'SCHEDULER_SCOPE_FORBIDDEN', message: 'Scheduler scope does not allow this attendance scheduling action' },
    })
    expect(db.query.mock.calls.filter(([sql]) => String(sql).includes("normalize(COALESCE(u.email, ''), NFKC)"))).toHaveLength(1)
    expect(db.query.mock.calls.some(([sql]) => String(sql).includes('SELECT DISTINCT m.schedule_group_id'))).toBe(false)
    expect(db.query.mock.calls.some(([sql]) => /INSERT|UPDATE|DELETE/.test(String(sql)))).toBe(false)
    expect(db.transaction).not.toHaveBeenCalled()
    expect(commitSyncImportPlan).not.toHaveBeenCalled()
    // The current W4 host contract is the counter-control for the remote passthrough rationale.
    expect(() => parseCanonicalAttendanceUserIdV1('worker-1')).toThrowError('W4C0_USER_ID_INVALID')
  })

  it.each([
    'POST /api/attendance/import/preview',
    'POST /api/attendance/import/commit',
    'POST /api/attendance/import',
  ])('checks actor import capability before querying aliases (%s)', async (route) => {
    const { db, routes } = await createHarness('false')
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return []
      throw new Error(`unexpected query: ${sql}`)
    })
    const res = await invokeRoute(routes, route, {
      body: { rows: [{ userId: 'worker@example.test', workDate: '2026-06-10', fields: {} }] },
      user: { id: 'scheduler-1', orgId: 'default' },
    })
    expect(res.statusCode).toBe(403)
    expect(db.query.mock.calls.some(([sql]) => String(sql).includes("normalize(COALESCE(u.email, ''), NFKC)"))).toBe(false)
    expect(db.transaction).not.toHaveBeenCalled()
  })

  it.each([
    'POST /api/attendance/import/preview',
    'POST /api/attendance/import/commit',
    'POST /api/attendance/import',
  ])('uses the uploaded CSV for scope and execution when rows are also supplied (%s)', async (route) => {
    const uploadDir = await mkdtemp(join(tmpdir(), 'attendance-import-source-'))
    const originalUploadDir = process.env.ATTENDANCE_IMPORT_UPLOAD_DIR
    process.env.ATTENDANCE_IMPORT_UPLOAD_DIR = uploadDir
    const fileId = '00000000-0000-4000-8000-000000000431'
    const outsideUserId = '00000000-0000-4000-8000-000000000432'
    await mkdir(join(uploadDir, 'default'))
    try {
      for (const { csvAllowed, rowCount } of [{ csvAllowed: false, rowCount: 1 }, { csvAllowed: true, rowCount: 1 }, { csvAllowed: true, rowCount: 500001 }]) {
        const csvUserId = csvAllowed ? importEmployeeId : outsideUserId
        const rowUserId = csvAllowed ? outsideUserId : importEmployeeId
        const csvText = `UserId,Date,ClockIn,ClockOut\n${csvUserId},2026-06-10,2026-06-10 09:00,2026-06-10 18:00\n`
        await writeFile(join(uploadDir, 'default', `${fileId}.csv`), csvText)
        await writeFile(join(uploadDir, 'default', `${fileId}.json`), JSON.stringify({ createdAt: new Date().toISOString(), rowCount, bytes: Buffer.byteLength(csvText) }))
        const commitSyncImportPlan = vi.fn(async () => syncImportResult('00000000-0000-4000-8000-000000000433', '00000000-0000-4000-8000-000000000434'))
        const { db, routes } = await createHarness('false', commitSyncImportPlan)
        db.query.mockImplementation(async (query: unknown, paramsArg: unknown[] = []) => {
          const sql = typeof query === 'string' ? query : String((query as { text?: unknown })?.text ?? query)
          const params = typeof query === 'string' ? paramsArg : ((query as { values?: unknown[] })?.values ?? paramsArg)
          const rbac = rbacQueryResult(sql, params)
          if (rbac !== undefined) return rbac
          const actor = actorContextQueryResult(sql)
          if (actor !== undefined) return actor
          if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeImportRow()]
          if (sql.includes('SELECT DISTINCT group_id') && sql.includes('FROM attendance_group_members')) return []
          if (sql.includes('SELECT DISTINCT m.schedule_group_id')) {
            expect(params[1]).toBe(csvUserId)
            return csvAllowed ? [{ schedule_group_id: scheduleGroupId, department_ref: 'factory-1' }] : []
          }
          if (/^SET LOCAL statement_timeout = [0-9]+$/.test(sql)) return []
          if (sql.includes('FROM attendance_rules')) return []
          if (sql.includes('SELECT value FROM system_configs')) return []
          if (sql.includes('SELECT name, code, rule_set_id FROM attendance_groups')) return []
          if (sql.includes('FROM attendance_holidays')) return []
          if (sql.includes('FROM attendance_shift_assignments')) return []
          if (sql.includes('FROM attendance_timezone_context_companions')) return []
          if (sql.includes('FROM attendance_rotation_assignments')) return []
          if (sql.includes('FROM attendance_records') && sql.includes('last_out_at IS NULL')) return []
          if (sql.includes('FROM attendance_requests') && sql.includes("request_type = 'overtime'")) return []
          if (sql.includes('FROM attendance_records ar')) return []
          throw new Error(`unexpected query: ${sql}`)
        })
        const res = await invokeRoute(routes, route, {
          body: { csvFileId: fileId, rows: [{ userId: rowUserId, workDate: '2026-06-10', fields: {} }] },
          user: { id: 'scheduler-1', orgId: 'default' },
        })
        expect(res.statusCode, `${route}: CSV allowed ${csvAllowed}, rows ${rowCount}`).toBe(rowCount > 1 ? 400 : (csvAllowed ? 200 : 403))
        if (!csvAllowed || rowCount > 1) {
          expect(res.body).toMatchObject({ ok: false, error: { code: rowCount > 1 ? 'CSV_TOO_LARGE' : 'SCHEDULER_SCOPE_FORBIDDEN' } })
          expect(db.query.mock.calls.some(([sql]) => /INSERT|UPDATE|DELETE/.test(String(sql)))).toBe(false)
          expect(db.transaction).not.toHaveBeenCalled()
          expect(commitSyncImportPlan).not.toHaveBeenCalled()
        } else if (route.endsWith('/preview')) {
          expect(res.body).toMatchObject({ ok: true, data: { items: [expect.objectContaining({ userId: importEmployeeId })] } })
        } else {
          expect(commitSyncImportPlan).toHaveBeenCalledWith(expect.objectContaining({ recordWrites: [expect.objectContaining({ userId: importEmployeeId })] }))
        }
        await attendancePlugin.deactivate()
      }
    } finally {
      await attendancePlugin.deactivate()
      restoreEnv('ATTENDANCE_IMPORT_UPLOAD_DIR', originalUploadDir)
      await rm(uploadDir, { recursive: true, force: true })
    }
  })

  it('counts entries when an empty CSV string is also supplied', async () => {
    const { db, routes } = await createHarness('false')
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeImportRow()]
      throw new Error(`unexpected query: ${sql}`)
    })
    const res = await invokeRoute(routes, 'POST /api/attendance/import/preview', {
      body: { csvText: '', entries: Array.from({ length: 50001 }, () => ({})) },
      user: { id: 'scheduler-1', orgId: 'default' },
    })
    expect(res.statusCode).toBe(400)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'IMPORT_TOO_LARGE_FOR_SYNC' } })
    expect(db.query.mock.calls.some(([sql]) => /INSERT|UPDATE|DELETE/.test(String(sql)))).toBe(false)
    expect(db.transaction).not.toHaveBeenCalled()

  })

  it('lets full attendance admins add schedule group members without scheduler scopes', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, true)
      if (rbac !== undefined) return rbac
      if (sql.includes('pg_advisory_xact_lock')) return []
      if (sql.includes('FROM user_orgs uo') && sql.includes('JOIN users u')) {
        return [{ user_id: 'worker-1' }]
      }
      if (sql.includes('FROM attendance_schedule_group_members') && sql.includes('LIMIT 1')) return []
      if (sql.includes('INSERT INTO attendance_schedule_group_members')) return [scheduleGroupMemberRow()]
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/schedule-groups/:id/members', {
      params: { id: scheduleGroupId },
      body: { userIds: ['worker-1'], effectiveFrom: '2026-06-01' },
      user: { id: 'admin-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ ok: true, data: { items: [{ userId: 'worker-1' }] } })
    expect(db.query).not.toHaveBeenCalledWith(expect.stringContaining('FROM attendance_scheduler_scopes'), expect.anything())
    expect(db.transaction).toHaveBeenCalledTimes(1)
    const membershipSql = db.query.mock.calls.map(([text]) => String(text)).find((text) => text.includes('FROM user_orgs uo'))
    expect(membershipSql).toEqual(expect.any(String))
    expectActiveOrgMemberPredicate(String(membershipSql))
  })

  it('lets scoped non-admin schedulers add members inside their scheduler scope', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeRow()]
      if (sql.includes('pg_advisory_xact_lock')) return []
      if (sql.includes('FROM user_orgs uo') && sql.includes('JOIN users u')) {
        return [{ user_id: 'worker-1' }]
      }
      if (sql.includes('FROM attendance_schedule_group_members') && sql.includes('LIMIT 1')) return []
      if (sql.includes('INSERT INTO attendance_schedule_group_members')) return [scheduleGroupMemberRow()]
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/schedule-groups/:id/members', {
      params: { id: scheduleGroupId },
      body: { userIds: ['worker-1'], effectiveFrom: '2026-06-01' },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ ok: true, data: { items: [{ userId: 'worker-1' }] } })
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM attendance_scheduler_scopes'),
      ['default', 'scheduler-1', [], []],
    )
    expect(db.transaction).toHaveBeenCalledTimes(1)
    const membershipSql = db.query.mock.calls.map(([text]) => String(text)).find((text) => text.includes('FROM user_orgs uo'))
    expect(membershipSql).toEqual(expect.any(String))
    expectActiveOrgMemberPredicate(String(membershipSql))
  })

  describe('schedule group member active-org gate', () => {
    function installScheduleMemberWriteMock(
      db: { query: { mockImplementation: (impl: (sql: string, params?: unknown[]) => Promise<unknown>) => void } },
      activeUserIds: string[],
    ) {
      db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
        const rbac = rbacQueryResult(sql, params, true)
        if (rbac !== undefined) return rbac
        if (sql.includes('FROM user_orgs uo') && sql.includes('JOIN users u')) {
          const requested = Array.isArray(params[1]) ? params[1].map(String) : []
          const active = new Set(activeUserIds)
          return requested.filter((userId) => active.has(userId)).map((user_id) => ({ user_id }))
        }
        if (sql.includes('pg_advisory_xact_lock')) return []
        if (sql.includes('FROM attendance_schedule_group_members') && sql.includes('LIMIT 1')) return []
        if (sql.includes('INSERT INTO attendance_schedule_group_members')) {
          return [scheduleGroupMemberRow({ user_id: params[2] })]
        }
        throw new Error(`unexpected query: ${sql}`)
      })
    }

    it.each([
      ['inactive user', 'inactive-user'],
      ['user from another org', 'other-org-user'],
      ['nonexistent user', 'missing-user'],
    ])('rejects a schedule-group member add for %s without inserting', async (_label, userId) => {
      const { db, routes } = await createHarness('false')
      installScheduleMemberWriteMock(db, [])

      const res = await invokeRoute(routes, 'POST /api/attendance/schedule-groups/:id/members', {
        params: { id: scheduleGroupId },
        body: { userIds: [userId], effectiveFrom: '2026-06-01' },
        user: { id: 'admin-1', orgId: 'default' },
      })

      expect(res.statusCode).toBe(404)
      expect(res.body).toMatchObject({
        ok: false,
        error: {
          code: 'USER_NOT_IN_ORG',
          message: 'Target user is not an active member of this org',
          details: orgGateDetails([0]),
        },
      })
      const sql = db.query.mock.calls.map(([text]) => String(text)).join('\n')
      expectActiveOrgMemberPredicate(sql)
      expect(sql).not.toContain('INSERT INTO attendance_schedule_group_members')
      expect(db.transaction).toHaveBeenCalledTimes(1)
    })

    it('rejects a mixed schedule-group member batch before inserting the valid id', async () => {
      const { db, routes } = await createHarness('false')
      installScheduleMemberWriteMock(db, ['worker-1'])

      const res = await invokeRoute(routes, 'POST /api/attendance/schedule-groups/:id/members', {
        params: { id: scheduleGroupId },
        body: { userIds: ['worker-1', 'not-in-this-org'], effectiveFrom: '2026-06-01' },
        user: { id: 'admin-1', orgId: 'default' },
      })

      expect(res.statusCode).toBe(404)
      expect(res.body).toMatchObject({
        ok: false,
        error: {
          code: 'USER_NOT_IN_ORG',
          details: orgGateDetails([1]),
        },
      })
      expect(db.query).toHaveBeenCalledWith(
        expect.stringContaining('uo.user_id = ANY($2::text[])'),
        ['default', ['worker-1', 'not-in-this-org']],
      )
      expect(db.query.mock.calls.map(([text]) => String(text)).some((text) => text.includes('INSERT INTO attendance_schedule_group_members'))).toBe(false)
    })
  })

  it('rejects member dispatch outside scheduler scope and does not write', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) {
        return [schedulerScopeRow({ scope: { scheduleGroupIds: [scheduleGroupId], userIds: ['someone-else'] } })]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/schedule-groups/:id/members', {
      params: { id: scheduleGroupId },
      body: { userIds: ['worker-1'], effectiveFrom: '2026-06-01' },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } })
    expect(db.transaction).not.toHaveBeenCalled()
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('INSERT INTO attendance_schedule_group_members'))).toBe(false)
  })

  it('checks existing member targets before scoped scheduler deletes', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      if (sql.includes('SELECT user_id') && sql.includes('FROM attendance_schedule_group_members')) {
        return [{ user_id: 'worker-1' }]
      }
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) {
        return [schedulerScopeRow({ scope: { scheduleGroupIds: [scheduleGroupId], userIds: ['someone-else'] } })]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'DELETE /api/attendance/schedule-groups/:id/members/:memberId', {
      params: { id: scheduleGroupId, memberId: scheduleGroupMemberId },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } })
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('DELETE FROM attendance_schedule_group_members'))).toBe(false)
  })

  it('lets scoped non-admin schedulers delete members inside their scheduler scope', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      if (sql.includes('SELECT user_id') && sql.includes('FROM attendance_schedule_group_members')) {
        return [{ user_id: 'worker-1' }]
      }
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeRow()]
      if (sql.includes('DELETE FROM attendance_schedule_group_members')) return [{ id: scheduleGroupMemberId }]
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'DELETE /api/attendance/schedule-groups/:id/members/:memberId', {
      params: { id: scheduleGroupId, memberId: scheduleGroupMemberId },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({ ok: true, data: { id: scheduleGroupMemberId } })
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('DELETE FROM attendance_schedule_group_members'))).toBe(true)
  })

  it('filters schedule group lists for scoped view actors before pagination', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeViewRow()]
      if (sql.includes('COUNT(*)::int AS total') && sql.includes('FROM attendance_schedule_groups g')) {
        expect(sql).toContain('g.id = ANY')
        expect(params).toEqual(['default', [scheduleGroupId]])
        return [{ total: 1 }]
      }
      if (sql.includes('FROM attendance_schedule_groups g') && sql.includes('ORDER BY g.is_active')) {
        expect(sql).toContain('g.id = ANY')
        expect(params).toEqual(['default', [scheduleGroupId], 50, 0])
        return [scheduleGroupRow()]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/schedule-groups', {
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ ok: true, data: { total: 1, items: [{ id: scheduleGroupId }] } })
  })

  it('lets attendance admins read missed-punch reminder candidates without writing deliveries', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, true)
      if (rbac !== undefined) return rbac
      if (sql.includes('FROM attendance_current_records r')) {
        return [
          attendanceRecordRow({
            id: 'record-1',
            status: 'partial',
            first_in_at: null,
            last_out_at: '2026-06-10T18:00:00.000Z',
          }),
        ]
      }
      if (sql.includes('FROM attendance_requests')) {
        return [attendanceRequestRow({ id: 'request-1', status: 'pending', request_type: 'missed_check_in' })]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/manual-missed-punch-reminders/candidates', {
      query: { from: '2026-06-10', to: '2026-06-10' },
      user: { id: 'admin-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({
      ok: true,
      data: {
        total: 1,
        items: [
          {
            recordId: 'record-1',
            userId: 'worker-1',
            workDate: '2026-06-10',
            missingSide: 'check_in',
            selectedByDefault: false,
            pendingRequest: { id: 'request-1', status: 'pending', requestType: 'missed_check_in' },
          },
        ],
      },
    })
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('attendance_notification_deliveries'))).toBe(false)
  })

  it('filters missed-punch reminder candidates by scoped remind authority before pagination', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeRemindRow()]
      if (sql.includes('FROM attendance_current_records r')) {
        return [
          attendanceRecordRow({
            id: 'record-out-of-scope',
            user_id: 'worker-2',
            status: 'partial',
            first_in_at: null,
            last_out_at: '2026-06-10T18:00:00.000Z',
          }),
          attendanceRecordRow({
            id: 'record-in-scope',
            user_id: 'worker-1',
            status: 'partial',
            first_in_at: '2026-06-10T09:00:00.000Z',
            last_out_at: null,
          }),
        ]
      }
      if (sql.includes('SELECT DISTINCT group_id') && sql.includes('FROM attendance_group_members')) return []
      if (sql.includes('SELECT DISTINCT m.schedule_group_id')) return []
      if (sql.includes('FROM attendance_requests')) {
        expect(params).toEqual(['default', ['worker-1'], '2026-06-10', '2026-06-10'])
        return []
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/manual-missed-punch-reminders/candidates', {
      query: { from: '2026-06-10', to: '2026-06-10', pageSize: '1' },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({
      ok: true,
      data: {
        total: 1,
        pageSize: 1,
        items: [
          {
            recordId: 'record-in-scope',
            userId: 'worker-1',
            missingSide: 'check_out',
            selectedByDefault: true,
          },
        ],
      },
    })
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('attendance_notification_deliveries'))).toBe(false)
  })

  it('rejects attendance-read-only actors from the missed-punch reminder candidate pool', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = attendanceReadOnlyRbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return []
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/manual-missed-punch-reminders/candidates', {
      query: { from: '2026-06-10', to: '2026-06-10' },
      user: { id: 'reader-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } })
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('FROM attendance_current_records r'))).toBe(false)
  })

  it('rejects invalid owed-punch anomaly filters before querying records', async () => {
    const { db, routes } = await createHarness()

    const res = await invokeRoute(routes, 'GET /api/attendance/anomalies', {
      query: { from: '2026-06-10', to: '2026-06-10', filter: 'late' },
      user: { id: 'worker-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(400)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } })
    expect(db.query).not.toHaveBeenCalled()
  })

  it('enqueues missed-punch reminders idempotently through the C5 outbox', async () => {
    const { db, routes } = await createHarness('false')
    let insertCalls = 0
    let deliveryPayload: Record<string, unknown> | null = null
    let sourceKey = ''

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, true)
      if (rbac !== undefined) return rbac
      if (sql.includes('FROM attendance_records r')) {
        return [
          attendanceRecordRow({
            id: missedPunchRecordId,
            status: 'partial',
            first_in_at: null,
            last_out_at: new Date('2026-06-10T18:00:00.000Z'),
          }),
        ]
      }
      if (sql.includes('FROM attendance_requests')) return []
      if (sql.includes('INSERT INTO attendance_notification_deliveries')) {
        insertCalls += 1
        sourceKey = String(params[3])
        deliveryPayload = JSON.parse(String(params[6])) as Record<string, unknown>
        return insertCalls === 1 ? [{ id: missedPunchDeliveryId }] : []
      }
      if (sql.includes('FROM attendance_notification_deliveries') && sql.includes('source_type = $2')) {
        return insertCalls > 0 ? [{
          id: missedPunchDeliveryId,
          org_id: 'default',
          source_type: 'manual_missed_punch_reminder',
          source_id: 'manual_missed_punch_reminder:key-1',
          source_key: sourceKey,
          recipient_user_id: 'worker-1',
          recipient_role: 'subject',
          channel: 'dingtalk_work_notification',
          status: 'pending',
          payload: deliveryPayload,
        }] : []
      }
      if (sql.includes('FROM attendance_notification_deliveries') && sql.includes('source_key = ANY')) {
        return [{
          id: missedPunchDeliveryId,
          org_id: 'default',
          source_type: 'manual_missed_punch_reminder',
          source_id: 'manual_missed_punch_reminder:key-1',
          source_key: sourceKey,
          recipient_user_id: 'worker-1',
          recipient_role: 'subject',
          channel: 'dingtalk_work_notification',
          status: 'pending',
          payload: deliveryPayload,
        }]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const payload = {
      recordIds: [missedPunchRecordId],
      message: 'Please fix your missed punch.',
      idempotencyKey: 'key-1',
    }
    const first = await invokeRoute(routes, 'POST /api/attendance/manual-missed-punch-reminders/enqueue', {
      body: payload,
      user: { id: 'admin-1', orgId: 'default' },
    })
    expect(first.statusCode).toBe(202)
    expect(first.body).toMatchObject({
      ok: true,
      data: {
        created: 1,
        existing: 0,
        deliveries: [
          {
            id: missedPunchDeliveryId,
            sourceType: 'manual_missed_punch_reminder',
            recipientUserId: 'worker-1',
            recipientRole: 'subject',
            channel: 'dingtalk_work_notification',
            status: 'pending',
          },
        ],
      },
    })
    expect(deliveryPayload).toMatchObject({
      kind: 'manual_missed_punch_reminder',
      body: 'Please fix your missed punch.',
      actorUserId: 'admin-1',
      recipientUserId: 'worker-1',
      recordIds: [missedPunchRecordId],
    })

    const replay = await invokeRoute(routes, 'POST /api/attendance/manual-missed-punch-reminders/enqueue', {
      body: payload,
      user: { id: 'admin-1', orgId: 'default' },
    })
    expect(replay.statusCode).toBe(202)
    expect(replay.body).toMatchObject({ ok: true, data: { created: 0, existing: 1 } })
    expect(insertCalls).toBe(1)
    expect(sourceKey).toBe('manual_missed_punch_reminder:key-1:recipient:worker-1:channel:dingtalk_work_notification')
    const sqlCalls = db.query.mock.calls.map(([sql]) => String(sql))
    const lockIndex = sqlCalls.findIndex(sql => sql.includes('pg_advisory_xact_lock'))
    const sourceReplayIndex = sqlCalls.findIndex(sql => sql.includes('FROM attendance_notification_deliveries') && sql.includes('source_type = $2'))
    expect(lockIndex).toBeGreaterThanOrEqual(0)
    expect(sourceReplayIndex).toBeGreaterThan(lockIndex)
    expect(sqlCalls.filter(sql => sql.includes('FROM attendance_records r'))).toHaveLength(1)
    expect(sqlCalls.find(sql => sql.includes('FROM attendance_records r'))).toContain('FOR UPDATE OF r')
  })

  it('replays existing missed-punch reminders even when the candidate is no longer remindable', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, true)
      if (rbac !== undefined) return rbac
      if (sql.includes('FROM attendance_notification_deliveries') && sql.includes('source_type = $2')) {
        return [{
          id: missedPunchDeliveryId,
          org_id: 'default',
          source_type: 'manual_missed_punch_reminder',
          source_id: 'manual_missed_punch_reminder:key-1',
          source_key: 'manual_missed_punch_reminder:key-1:recipient:worker-1:channel:dingtalk_work_notification',
          recipient_user_id: 'worker-1',
          recipient_role: 'subject',
          channel: 'dingtalk_work_notification',
          status: 'pending',
          payload: {
            kind: 'manual_missed_punch_reminder',
            sourceType: 'manual_missed_punch_reminder',
            idempotencyKey: 'key-1',
            body: 'Please fix your missed punch.',
            actorUserId: 'admin-1',
            recipientUserId: 'worker-1',
            recipientRole: 'subject',
            channel: 'dingtalk_work_notification',
            recordIds: [missedPunchRecordId],
            candidates: [{ recordId: missedPunchRecordId, userId: 'worker-1', workDate: '2026-06-10', missingSide: 'check_in' }],
          },
        }]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const replay = await invokeRoute(routes, 'POST /api/attendance/manual-missed-punch-reminders/enqueue', {
      body: {
        recordIds: [missedPunchRecordId],
        message: 'Please fix your missed punch.',
        idempotencyKey: 'key-1',
      },
      user: { id: 'admin-1', orgId: 'default' },
    })

    expect(replay.statusCode).toBe(202)
    expect(replay.body).toMatchObject({ ok: true, data: { created: 0, existing: 1 } })
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('FROM attendance_records r'))).toBe(false)
  })

  it('normalizes missed-punch reminder record UUID casing for idempotent replay', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, true)
      if (rbac !== undefined) return rbac
      if (sql.includes('FROM attendance_notification_deliveries') && sql.includes('source_type = $2')) {
        return [{
          id: missedPunchDeliveryId,
          org_id: 'default',
          source_type: 'manual_missed_punch_reminder',
          source_id: 'manual_missed_punch_reminder:key-alpha',
          source_key: 'manual_missed_punch_reminder:key-alpha:recipient:worker-1:channel:dingtalk_work_notification',
          recipient_user_id: 'worker-1',
          recipient_role: 'subject',
          channel: 'dingtalk_work_notification',
          status: 'pending',
          payload: {
            kind: 'manual_missed_punch_reminder',
            sourceType: 'manual_missed_punch_reminder',
            idempotencyKey: 'key-alpha',
            body: 'Please fix your missed punch.',
            actorUserId: 'admin-1',
            recipientUserId: 'worker-1',
            recipientRole: 'subject',
            channel: 'dingtalk_work_notification',
            recordIds: [missedPunchAlphaRecordId],
            candidates: [{ recordId: missedPunchAlphaRecordId, userId: 'worker-1', workDate: '2026-06-10', missingSide: 'check_in' }],
          },
        }]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const replay = await invokeRoute(routes, 'POST /api/attendance/manual-missed-punch-reminders/enqueue', {
      body: {
        recordIds: [missedPunchAlphaRecordId.toUpperCase()],
        message: 'Please fix your missed punch.',
        idempotencyKey: 'key-alpha',
      },
      user: { id: 'admin-1', orgId: 'default' },
    })

    expect(replay.statusCode).toBe(202)
    expect(replay.body).toMatchObject({ ok: true, data: { created: 0, existing: 1 } })
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('FROM attendance_records r'))).toBe(false)
  })

  it('routes missed-punch reminders through the configured default delivery channel allowlist', async () => {
    process.env.ATTENDANCE_NOTIFICATION_DEFAULT_CHANNEL = 'email_smtp'
    const { db, routes } = await createHarness('false')
    let insertedChannel = ''
    let deliveryPayload: Record<string, unknown> | null = null
    let sourceKey = ''

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, true)
      if (rbac !== undefined) return rbac
      if (sql.includes('FROM attendance_records r')) {
        return [
          attendanceRecordRow({
            id: missedPunchRecordId,
            status: 'absent',
            first_in_at: null,
            last_out_at: null,
          }),
        ]
      }
      if (sql.includes('FROM attendance_requests')) return []
      if (sql.includes('INSERT INTO attendance_notification_deliveries')) {
        sourceKey = String(params[3])
        insertedChannel = String(params[5])
        deliveryPayload = JSON.parse(String(params[6])) as Record<string, unknown>
        return [{ id: missedPunchDeliveryId }]
      }
      if (sql.includes('FROM attendance_notification_deliveries') && sql.includes('source_type = $2')) {
        return deliveryPayload ? [{
          id: missedPunchDeliveryId,
          org_id: 'default',
          source_type: 'manual_missed_punch_reminder',
          source_id: 'manual_missed_punch_reminder:key-email',
          source_key: sourceKey,
          recipient_user_id: 'worker-1',
          recipient_role: 'subject',
          channel: insertedChannel,
          status: 'pending',
          payload: deliveryPayload,
        }] : []
      }
      if (sql.includes('FROM attendance_notification_deliveries') && sql.includes('source_key = ANY')) {
        return [{
          id: missedPunchDeliveryId,
          org_id: 'default',
          source_type: 'manual_missed_punch_reminder',
          source_id: 'manual_missed_punch_reminder:key-email',
          source_key: sourceKey,
          recipient_user_id: 'worker-1',
          recipient_role: 'subject',
          channel: insertedChannel,
          status: 'pending',
          payload: deliveryPayload,
        }]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/manual-missed-punch-reminders/enqueue', {
      body: {
        recordIds: [missedPunchRecordId],
        message: 'Please fix your missed punch.',
        idempotencyKey: 'key-email',
      },
      user: { id: 'admin-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(202)
    expect(res.body).toMatchObject({
      ok: true,
      data: {
        channel: 'email_smtp',
        deliveries: [{ channel: 'email_smtp' }],
      },
    })
    expect(insertedChannel).toBe('email_smtp')

    process.env.ATTENDANCE_NOTIFICATION_DEFAULT_CHANNEL = 'not_supported'
    const replay = await invokeRoute(routes, 'POST /api/attendance/manual-missed-punch-reminders/enqueue', {
      body: {
        recordIds: [missedPunchRecordId],
        message: 'Please fix your missed punch.',
        idempotencyKey: 'key-email',
      },
      user: { id: 'admin-1', orgId: 'default' },
    })
    expect(replay.statusCode).toBe(202)
    expect(replay.body).toMatchObject({ ok: true, data: { channel: 'email_smtp', created: 0, existing: 1 } })
    expect(sourceKey).toBe('manual_missed_punch_reminder:key-email:recipient:worker-1:channel:email_smtp')
  })

  it('rejects missed-punch reminder idempotency-key payload conflicts', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, true)
      if (rbac !== undefined) return rbac
      if (sql.includes('FROM attendance_notification_deliveries') && sql.includes('source_type = $2')) {
        return [{
          id: missedPunchDeliveryId,
          org_id: 'default',
          source_type: 'manual_missed_punch_reminder',
          source_id: 'manual_missed_punch_reminder:key-1',
          source_key: 'manual_missed_punch_reminder:key-1:recipient:worker-1:channel:dingtalk_work_notification',
          recipient_user_id: 'worker-1',
          recipient_role: 'subject',
          channel: 'dingtalk_work_notification',
          status: 'pending',
          payload: { kind: 'manual_missed_punch_reminder', body: 'different' },
        }]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/manual-missed-punch-reminders/enqueue', {
      body: {
        recordIds: [missedPunchRecordId],
        message: 'Please fix your missed punch.',
        idempotencyKey: 'key-1',
      },
      user: { id: 'admin-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(409)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'MISSED_PUNCH_REMINDER_IDEMPOTENCY_CONFLICT' } })
  })

  it('rejects stale missed-punch reminder candidates before writing deliveries', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, true)
      if (rbac !== undefined) return rbac
      if (sql.includes('FROM attendance_notification_deliveries') && sql.includes('source_type = $2')) return []
      if (sql.includes('FROM attendance_records r')) return []
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/manual-missed-punch-reminders/enqueue', {
      body: {
        recordIds: [missedPunchRecordId],
        message: 'Please fix your missed punch.',
        idempotencyKey: 'key-1',
      },
      user: { id: 'admin-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(409)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'MISSED_PUNCH_REMINDER_CANDIDATE_STALE' } })
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('INSERT INTO attendance_notification_deliveries'))).toBe(false)
  })

  it('rejects scoped missed-punch reminder enqueue outside remind scope before writing deliveries', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeRemindRow()]
      if (sql.includes('FROM attendance_notification_deliveries') && sql.includes('source_type = $2')) return []
      if (sql.includes('FROM attendance_records r')) {
        return [
          attendanceRecordRow({
            id: missedPunchRecordId,
            user_id: 'worker-2',
            status: 'partial',
            first_in_at: null,
            last_out_at: '2026-06-10T18:00:00.000Z',
          }),
        ]
      }
      if (sql.includes('SELECT DISTINCT group_id') && sql.includes('FROM attendance_group_members')) return []
      if (sql.includes('SELECT DISTINCT m.schedule_group_id')) return []
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/manual-missed-punch-reminders/enqueue', {
      body: {
        recordIds: [missedPunchRecordId],
        message: 'Please fix your missed punch.',
        idempotencyKey: 'key-1',
      },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } })
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('INSERT INTO attendance_notification_deliveries'))).toBe(false)
  })

  it('does not disclose schedule group lookup outside scoped view targets', async () => {
    const { db, routes } = await createHarness('false')
    const otherGroupId = '00000000-0000-4000-8000-000000000399'

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) {
        return [schedulerScopeViewRow({ scope: { scheduleGroupIds: [otherGroupId] } })]
      }
      if (sql.includes('SELECT * FROM attendance_schedule_groups WHERE id = $1')) return [scheduleGroupRow()]
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/schedule-groups/:id', {
      params: { id: scheduleGroupId },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } })
  })

  it('filters schedule group member lists by scoped view user targets', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) {
        return [schedulerScopeViewRow({
          scope: {
            scheduleGroupIds: [scheduleGroupId],
            attendanceGroupIds: [],
            userIds: ['worker-1'],
            departments: [],
            roles: [],
            roleTags: [],
          },
        })]
      }
      if (sql.includes('SELECT * FROM attendance_schedule_groups WHERE id = $1')) return [scheduleGroupRow()]
      if (sql.includes('COUNT(*)::int AS total') && sql.includes('FROM attendance_schedule_group_members')) {
        expect(sql).toContain('user_id = ANY')
        expect(params).toEqual(['default', scheduleGroupId, ['worker-1']])
        return [{ total: 1 }]
      }
      if (sql.includes('FROM attendance_schedule_group_members') && sql.includes('ORDER BY effective_from')) {
        expect(sql).toContain('user_id = ANY')
        expect(params).toEqual(['default', scheduleGroupId, ['worker-1'], 50, 0])
        return [scheduleGroupMemberRow()]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/schedule-groups/:id/members', {
      params: { id: scheduleGroupId },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ ok: true, data: { total: 1, items: [{ userId: 'worker-1' }] } })
  })

  it('filters shift assignment lists through scoped schedule group membership windows', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeViewRow()]
      if (sql.includes('COUNT(*)::int AS total') && sql.includes('FROM attendance_shift_assignments a')) {
        expect(sql).toContain('EXISTS')
        expect(sql).toContain('attendance_schedule_group_members')
        expect(params).toEqual(['default', [scheduleGroupId]])
        return [{ total: 1 }]
      }
      if (sql.includes('FROM attendance_shift_assignments a') && sql.includes('JOIN attendance_shifts')) {
        expect(sql).toContain('EXISTS')
        expect(sql).toContain('m.schedule_group_id = ANY')
        expect(sql).toContain('a.producer_type')
        expect(sql).not.toContain('a.producer_ref_id')
        expect(sql).not.toContain('a.producer_key')
        expect(sql).not.toContain('a.producer_run_id')
        expect(params).toEqual(['default', [scheduleGroupId], 50, 0])
        return [shiftAssignmentListRow({
          producer_type: 'attendance_group_fixed_schedule',
        })]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/assignments', {
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({
      ok: true,
      data: {
        total: 1,
        items: [{
          assignment: {
            userId: 'worker-1',
            shiftId,
            producerType: 'attendance_group_fixed_schedule',
            producerRefId: null,
            producerKey: null,
            producerRunId: null,
          },
        }],
      },
    })
  })

  it('filters rotation assignment lists through scoped schedule group membership windows', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeViewRow()]
      if (sql.includes('COUNT(*)::int AS total') && sql.includes('FROM attendance_rotation_assignments a')) {
        expect(sql).toContain('attendance_schedule_group_members')
        expect(params).toEqual(['default', [scheduleGroupId]])
        return [{ total: 1 }]
      }
      if (sql.includes('FROM attendance_rotation_assignments a') && sql.includes('JOIN attendance_rotation_rules')) {
        expect(sql).toContain('m.schedule_group_id = ANY')
        expect(params).toEqual(['default', [scheduleGroupId], 50, 0])
        return [rotationAssignmentListRow()]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/rotation-assignments', {
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({
      ok: true,
      data: { total: 1, items: [{ assignment: { userId: 'worker-1', rotationRuleId } }] },
    })
  })

  it('keeps full attendance admin assignment lists unfiltered by scheduler scopes', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, true)
      if (rbac !== undefined) return rbac
      if (sql.includes('COUNT(*)::int AS total') && sql.includes('FROM attendance_shift_assignments a')) {
        expect(sql).not.toContain('attendance_schedule_group_members')
        expect(params).toEqual(['default'])
        return [{ total: 1 }]
      }
      if (sql.includes('FROM attendance_shift_assignments a') && sql.includes('JOIN attendance_shifts')) {
        expect(sql).not.toContain('attendance_schedule_group_members')
        expect(params).toEqual(['default', 50, 0])
        return [shiftAssignmentListRow()]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/assignments', {
      user: { id: 'admin-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ ok: true, data: { total: 1 } })
    expect(db.query).not.toHaveBeenCalledWith(expect.stringContaining('FROM attendance_scheduler_scopes'), expect.anything())
  })

  it('lets full attendance admins clear fixed schedule managed rows without scheduler scopes', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, true)
      if (rbac !== undefined) return rbac
      if (sql.includes('SELECT id FROM attendance_groups WHERE id = $1')) return [{ id: attendanceGroupId }]
      if (sql.includes('FROM attendance_shift_assignments') && sql.includes('producer_type = $2')) {
        expect(params).toEqual([
          'default',
          'attendance_group_fixed_schedule',
          attendanceGroupId,
          `attendance_group_fixed_schedule:${attendanceGroupId}:${shiftId}:2026-06-01:2026-06-30`,
        ])
        return []
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/fixed-schedule/clear', {
      params: { id: attendanceGroupId },
      body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' },
      user: { id: 'admin-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({
      ok: true,
      data: {
        cleared: true,
        producer: {
          type: 'attendance_group_fixed_schedule',
          refId: attendanceGroupId,
        },
      },
    })
    expect(db.transaction).toHaveBeenCalledTimes(1)
    expect(db.query).not.toHaveBeenCalledWith(expect.stringContaining('FROM attendance_scheduler_scopes'), expect.anything())
  })

  it('lets scoped non-admin schedulers clear fixed schedule rows inside their attendance group scope', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('SELECT id FROM attendance_groups')) return [{ id: attendanceGroupId }]
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeClearRow()]
      if (sql.includes('FROM attendance_shift_assignments') && sql.includes('producer_type = $2')) return []
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/fixed-schedule/clear', {
      params: { id: attendanceGroupId },
      body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ ok: true, data: { cleared: true } })
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM attendance_scheduler_scopes'),
      ['default', 'scheduler-1', [], []],
    )
    expect(db.transaction).toHaveBeenCalledTimes(1)
  })

  it('rejects scoped fixed schedule clears outside the attendance group scope and does not clear', async () => {
    const { db, routes } = await createHarness('false')
    const otherAttendanceGroupId = '00000000-0000-4000-8000-000000000398'

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('SELECT id FROM attendance_groups')) return [{ id: attendanceGroupId }]
      if (sql.includes('FROM attendance_scheduler_scopes')) {
        return [schedulerScopeClearRow({ scope: { attendanceGroupIds: [otherAttendanceGroupId] } })]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/fixed-schedule/clear', {
      params: { id: attendanceGroupId },
      body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } })
    expect(db.transaction).not.toHaveBeenCalled()
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('producer_type = $2'))).toBe(false)
  })

  it('lets full attendance admins apply fixed schedules without scheduler scopes', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, true)
      if (rbac !== undefined) return rbac
      const fixedSchedule = fixedScheduleQueryResult(sql)
      if (fixedSchedule.handled) return fixedSchedule.rows
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/fixed-schedule/apply', {
      params: { id: attendanceGroupId },
      body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' },
      user: { id: 'admin-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(201)
    expect(res.body).toMatchObject({
      ok: true,
      data: {
        applied: true,
        created: [{ userId: 'worker-1', shiftId }],
      },
    })
    expect(db.transaction).toHaveBeenCalledTimes(1)
    expect(db.query).not.toHaveBeenCalledWith(expect.stringContaining('FROM attendance_scheduler_scopes'), expect.anything())
  })

  it('returns the typed config-changed 409 before assignment writes for a stale apply revision', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, true)
      if (rbac !== undefined) return rbac
      const fixedSchedule = fixedScheduleQueryResult(sql, fixedScheduleConfigRow({ revision: 2 }))
      if (fixedSchedule.handled) return fixedSchedule.rows
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/fixed-schedule/apply', {
      params: { id: attendanceGroupId },
      body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30', expectedConfigRevision: 1 },
      user: { id: 'admin-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(409)
    expect(res.body).toMatchObject({
      ok: false,
      error: { code: 'ATTENDANCE_FIXED_SCHEDULE_CONFIG_CHANGED' },
    })
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('INSERT INTO attendance_shift_assignments'))).toBe(false)
  })

  it('lets scoped non-admin schedulers apply fixed schedules inside their attendance group dispatch scope', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('SELECT id FROM attendance_groups')) return [{ id: attendanceGroupId }]
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeFixedScheduleRow(['dispatch'])]
      const fixedSchedule = fixedScheduleQueryResult(sql)
      if (fixedSchedule.handled) return fixedSchedule.rows
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/fixed-schedule/apply', {
      params: { id: attendanceGroupId },
      body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(201)
    expect(res.body).toMatchObject({ ok: true, data: { applied: true } })
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM attendance_scheduler_scopes'),
      ['default', 'scheduler-1', [], []],
    )
    expect(db.transaction).toHaveBeenCalledTimes(1)
  })

  it('rejects scoped fixed schedule applies without dispatch scope and does not apply', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('SELECT id FROM attendance_groups')) return [{ id: attendanceGroupId }]
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeFixedScheduleRow(['clear'])]
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/fixed-schedule/apply', {
      params: { id: attendanceGroupId },
      body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } })
    expect(db.transaction).not.toHaveBeenCalled()
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('INSERT INTO attendance_shift_assignments'))).toBe(false)
  })

  it('requires both clear and dispatch scope before scoped fixed schedule rebuilds', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('SELECT id FROM attendance_groups')) return [{ id: attendanceGroupId }]
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeFixedScheduleRow(['clear', 'dispatch'])]
      const fixedSchedule = fixedScheduleQueryResult(sql)
      if (fixedSchedule.handled) return fixedSchedule.rows
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/fixed-schedule/rebuild', {
      params: { id: attendanceGroupId },
      body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ ok: true, data: { rebuilt: true } })
    expect(db.transaction).toHaveBeenCalledTimes(1)
  })

  it('rejects scoped fixed schedule rebuilds without clear scope and does not rebuild', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('SELECT id FROM attendance_groups')) return [{ id: attendanceGroupId }]
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeFixedScheduleRow(['dispatch'])]
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/fixed-schedule/rebuild', {
      params: { id: attendanceGroupId },
      body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } })
    expect(db.transaction).not.toHaveBeenCalled()
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('INSERT INTO attendance_shift_assignments'))).toBe(false)
  })

  it('keeps schedule group creation admin-only because new groups have no scoped target id yet', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/schedule-groups', {
      body: { name: 'Line B' },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('INSERT INTO attendance_schedule_groups'))).toBe(false)
  })

  it('lets full attendance admins edit schedule groups without scheduler scopes', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, true)
      if (rbac !== undefined) return rbac
      if (sql.includes('SELECT * FROM attendance_schedule_groups WHERE id = $1')) return [scheduleGroupRow()]
      if (sql.includes('pg_advisory_xact_lock')) return []
      if (sql.includes('UPDATE attendance_schedule_groups') && sql.includes('SET name = $3')) {
        return [scheduleGroupRow({ name: 'Line A Prime', updated_by: params[10] })]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'PUT /api/attendance/schedule-groups/:id', {
      params: { id: scheduleGroupId },
      body: { name: 'Line A Prime' },
      user: { id: 'admin-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ ok: true, data: { id: scheduleGroupId, name: 'Line A Prime' } })
    expect(db.query).not.toHaveBeenCalledWith(expect.stringContaining('FROM attendance_scheduler_scopes'), expect.anything())
  })

  it('lets scoped non-admin schedulers edit schedule groups inside their scheduler scope', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      if (sql.includes('SELECT * FROM attendance_schedule_groups WHERE id = $1')) return [scheduleGroupRow()]
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeEditRow()]
      if (sql.includes('pg_advisory_xact_lock')) return []
      if (sql.includes('UPDATE attendance_schedule_groups') && sql.includes('SET name = $3')) {
        return [scheduleGroupRow({ name: 'Line A Prime', updated_by: params[10] })]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'PUT /api/attendance/schedule-groups/:id', {
      params: { id: scheduleGroupId },
      body: { name: 'Line A Prime' },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ ok: true, data: { id: scheduleGroupId, name: 'Line A Prime' } })
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM attendance_scheduler_scopes'),
      ['default', 'scheduler-1', [], []],
    )
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE attendance_schedule_groups'),
      [
        scheduleGroupId,
        'default',
        'Line A Prime',
        'line-a',
        null,
        null,
        null,
        null,
        'manual',
        true,
        'scheduler-1',
      ],
    )
  })

  it('rejects scoped schedule group edits without edit action and does not write', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      if (sql.includes('SELECT * FROM attendance_schedule_groups WHERE id = $1')) return [scheduleGroupRow()]
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeRow()]
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'PUT /api/attendance/schedule-groups/:id', {
      params: { id: scheduleGroupId },
      body: { name: 'Line A Prime' },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } })
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('UPDATE attendance_schedule_groups'))).toBe(false)
  })

  it('lets scoped non-admin schedulers deactivate schedule groups inside their scheduler scope', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      if (sql.includes('SELECT * FROM attendance_schedule_groups WHERE id = $1')) return [scheduleGroupRow()]
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeEditRow()]
      if (sql.includes('pg_advisory_xact_lock')) return []
      if (sql.includes('FROM attendance_schedule_groups') && sql.includes('parent_id = $2')) return []
      if (sql.includes('UPDATE attendance_schedule_groups') && sql.includes('SET is_active = false')) {
        return [scheduleGroupRow({ is_active: false, updated_by: params[2] })]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'DELETE /api/attendance/schedule-groups/:id', {
      params: { id: scheduleGroupId },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ ok: true, data: { id: scheduleGroupId, isActive: false } })
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('SET is_active = false'),
      [scheduleGroupId, 'default', 'scheduler-1'],
    )
  })

  it('does not disclose missing schedule groups to scoped non-admin schedulers', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      if (sql.includes('SELECT * FROM attendance_schedule_groups WHERE id = $1')) return []
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'DELETE /api/attendance/schedule-groups/:id', {
      params: { id: scheduleGroupId },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } })
    expect(db.query).not.toHaveBeenCalledWith(expect.stringContaining('FROM attendance_scheduler_scopes'), expect.anything())
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('UPDATE attendance_schedule_groups'))).toBe(false)
  })

  it('lets full attendance admins create shift assignments without scheduler scopes', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, true)
      if (rbac !== undefined) return rbac
      if (sql.includes('SELECT * FROM attendance_shifts')) return [shiftRow()]
      // W3 canonical assignability guard: shift FOR SHARE + persisted segment count.
      if (sql.includes('FROM attendance_shifts') && sql.includes('FOR SHARE')) return [shiftRow()]
      if (sql.includes('FROM attendance_shift_segments')) return [{ total: 1 }]
      if (sql.includes('pg_advisory_xact_lock')) return []
      if (sql.includes('FROM attendance_shift_assignments')) return []
      if (sql.includes('FROM attendance_rotation_assignments')) return []
      if (sql.includes('INSERT INTO attendance_shift_assignments')) return [shiftAssignmentRow()]
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/assignments', {
      body: { userId: 'worker-1', shiftId, startDate: '2026-06-10' },
      user: { id: 'admin-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(201)
    expect(res.body).toMatchObject({ ok: true, data: { assignment: { userId: 'worker-1', shiftId } } })
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('SELECT DISTINCT m.schedule_group_id'))).toBe(false)
    expect(db.query).not.toHaveBeenCalledWith(expect.stringContaining('FROM attendance_scheduler_scopes'), expect.anything())
  })

  it('lets scoped non-admin schedulers create shift assignments inside resolved schedule group scope', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      if (sql.includes('SELECT DISTINCT m.schedule_group_id')) return [{ schedule_group_id: scheduleGroupId }]
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeRow()]
      if (sql.includes('SELECT * FROM attendance_shifts')) return [shiftRow()]
      // W3 canonical assignability guard: shift FOR SHARE + persisted segment count.
      if (sql.includes('FROM attendance_shifts') && sql.includes('FOR SHARE')) return [shiftRow()]
      if (sql.includes('FROM attendance_shift_segments')) return [{ total: 1 }]
      if (sql.includes('pg_advisory_xact_lock')) return []
      if (sql.includes('FROM attendance_shift_assignments')) return []
      if (sql.includes('FROM attendance_rotation_assignments')) return []
      if (sql.includes('INSERT INTO attendance_shift_assignments')) return [shiftAssignmentRow()]
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/assignments', {
      body: { userId: 'worker-1', shiftId, startDate: '2026-06-10' },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(201)
    expect(res.body).toMatchObject({ ok: true, data: { assignment: { userId: 'worker-1', shiftId } } })
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('SELECT DISTINCT m.schedule_group_id'),
      ['default', 'worker-1', '2026-06-10', null],
    )
    expect(db.transaction).toHaveBeenCalledTimes(1)
  })

  it('rejects scoped shift assignment dispatch without resolved schedule group membership', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      if (sql.includes('SELECT DISTINCT m.schedule_group_id')) return []
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/assignments', {
      body: { userId: 'worker-1', shiftId, startDate: '2026-06-10' },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } })
    expect(db.transaction).not.toHaveBeenCalled()
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('INSERT INTO attendance_shift_assignments'))).toBe(false)
  })

  it('requires scoped shift assignment updates to cover both existing and next targets', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      if (sql.includes('SELECT * FROM attendance_shift_assignments WHERE id = $1')) return [shiftAssignmentRow()]
      if (sql.includes('SELECT DISTINCT m.schedule_group_id')) return [{ schedule_group_id: scheduleGroupId }]
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeRow()]
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'PUT /api/attendance/assignments/:id', {
      params: { id: shiftAssignmentId },
      body: { userId: 'worker-2' },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } })
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('SELECT DISTINCT m.schedule_group_id'),
      ['default', 'worker-1', '2026-06-10', null],
    )
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('SELECT DISTINCT m.schedule_group_id'),
      ['default', 'worker-2', '2026-06-10', null],
    )
    expect(db.transaction).not.toHaveBeenCalled()
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('UPDATE attendance_shift_assignments'))).toBe(false)
  })

  it('lets scoped non-admin schedulers delete rotation assignments inside resolved schedule group scope', async () => {
    const { db, routes } = await createHarness('false')

    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      if (sql.includes('SELECT * FROM attendance_rotation_assignments WHERE id = $1')) return [rotationAssignmentRow()]
      if (sql.includes('SELECT DISTINCT m.schedule_group_id')) return [{ schedule_group_id: scheduleGroupId }]
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeRow()]
      if (sql.includes('DELETE FROM attendance_rotation_assignments')) return [{ id: rotationAssignmentId }]
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'DELETE /api/attendance/rotation-assignments/:id', {
      params: { id: rotationAssignmentId },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({ ok: true, data: { id: rotationAssignmentId } })
    expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('DELETE FROM attendance_rotation_assignments'))).toBe(true)
  })

  it('does not relabel handler failures as permission check failures', async () => {
    const { db, routes } = await createHarness('false')
    const dbFailure = new Error('request lookup failed')

    db.query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('FROM user_roles') && params?.[1] === 'admin') return []
      if (sql.includes('FROM user_permissions') && params?.[1] === 'attendance:write') return [{ ok: 1 }]
      if (sql.includes('FROM attendance_leave_types')) throw dbFailure
      return []
    })

    const handler = routes.get('POST /api/attendance/requests')
    expect(handler).toBeTypeOf('function')
    const res = createResponse()

    await handler?.(
      {
        params: {},
        body: {
          workDate: '2026-05-26',
          requestType: 'leave',
          leaveTypeId: '00000000-0000-4000-8000-000000000312',
          minutes: 60,
        },
        query: {},
        headers: {},
        user: { id: 'attendance-user-1', orgId: 'default' },
        ip: '127.0.0.1',
        get: vi.fn(() => undefined),
      },
      res,
      vi.fn(),
    )
    expect(res.statusCode).toBe(500)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    expect((res.body as { error?: { message?: string } } | undefined)?.error?.message).not.toBe('Permission check failed')
  })

  it('fails closed on forged organizations across the R0 group-route inventory before scoped SQL', async () => {
    const cases = [
      { key: 'POST /api/attendance/groups', body: { name: 'Scoped group' } },
      { key: 'PUT /api/attendance/groups/:id', body: { name: 'Scoped group' } },
      { key: 'DELETE /api/attendance/groups/:id' },
      { key: 'GET /api/attendance/groups/:id' },
      { key: 'GET /api/attendance/groups/:id/members' },
      { key: 'POST /api/attendance/groups/:id/members', body: { userId: 'worker-1' } },
      { key: 'DELETE /api/attendance/groups/:id/members/:userId', params: { id: attendanceGroupId, userId: 'worker-1' } },
      { key: 'GET /api/attendance/groups/:id/managers' },
      { key: 'POST /api/attendance/groups/:id/managers', body: { userId: 'manager-1', role: 'owner' } },
      { key: 'DELETE /api/attendance/groups/:id/managers/:managerId', params: { id: attendanceGroupId, managerId: scheduleGroupMemberId } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/preview', body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' }, expectedStatus: 403 },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/apply', body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' }, expectedStatus: 403 },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/rebuild', body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' }, expectedStatus: 403 },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/clear', body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' }, expectedStatus: 403 },
      { key: 'GET /api/attendance/rule-sets' },
      { key: 'POST /api/attendance/rule-sets/preview', body: { config: {} } },
      { key: 'GET /api/attendance/advanced-scheduling/workbench' },
      { key: 'GET /api/attendance/shifts' },
      { key: 'GET /api/attendance/assignments' },
      { key: 'GET /api/attendance/holidays' },
      { key: 'GET /api/attendance/rule-sets/:id' },
      { key: 'POST /api/attendance/rule-sets', body: { name: 'Scoped rules' } },
      { key: 'PUT /api/attendance/rule-sets/:id', body: { name: 'Scoped rules' } },
      { key: 'DELETE /api/attendance/rule-sets/:id' },
      { key: 'POST /api/attendance/shifts', body: { name: 'Day shift' } },
      { key: 'PUT /api/attendance/shifts/:id', body: { name: 'Day shift' } },
      { key: 'POST /api/attendance/shifts/:id/update', body: { name: 'Day shift' } },
      { key: 'DELETE /api/attendance/shifts/:id' },
      { key: 'POST /api/attendance/assignments', body: { userId: 'worker-1', shiftId, startDate: '2026-06-01' } },
      { key: 'PUT /api/attendance/assignments/:id', body: { isActive: true } },
      { key: 'DELETE /api/attendance/assignments/:id' },
      { key: 'GET /api/attendance/team-availability', query: { groupId: attendanceGroupId, from: '2026-06-01', to: '2026-06-02' } },
      { key: 'GET /api/attendance/effective-calendar', query: { groupId: attendanceGroupId, from: '2026-06-01', to: '2026-06-02' } },
      { key: 'POST /api/attendance/effective-calendar/preview', body: { groupId: attendanceGroupId, from: '2026-06-01', to: '2026-06-02' } },
      { key: 'POST /api/attendance/holidays', body: { date: '2026-06-01', name: 'Scoped holiday' } },
      { key: 'PUT /api/attendance/holidays/:id', body: { name: 'Scoped holiday' } },
      { key: 'DELETE /api/attendance/holidays/:id' },
      { key: 'GET /api/attendance/rule-templates' },
      { key: 'GET /api/attendance/rule-templates/versions/:versionId', params: { versionId: 'version-1' } },
      { key: 'PUT /api/attendance/rule-templates', body: { templates: [] } },
      { key: 'POST /api/attendance/rule-templates/restore', body: { versionId: 'version-1' } },
      { key: 'GET /api/attendance/rule-sets/template' },
      { key: 'GET /api/attendance/groups' },
      { key: 'GET /api/attendance/rules/default' },
      { key: 'GET /api/attendance/rotation-rules' },
      { key: 'GET /api/attendance/rotation-assignments' },
      { key: 'GET /api/attendance/rotation-rules/:id' },
      { key: 'POST /api/attendance/rotation-rules', body: { name: 'Scoped rotation', shiftSequence: [shiftId] } },
      { key: 'PUT /api/attendance/rotation-rules/:id', body: { isActive: true } },
      { key: 'DELETE /api/attendance/rotation-rules/:id' },
      { key: 'POST /api/attendance/schedule-drafts/rotation-assignments', body: { userId: 'worker-1', rotationRuleId: attendanceGroupId, startDate: '2026-06-01' } },
      { key: 'PUT /api/attendance/schedule-drafts/rotation-assignments/:id', body: { isActive: true } },
      { key: 'DELETE /api/attendance/schedule-drafts/rotation-assignments/:id' },
      { key: 'POST /api/attendance/rotation-assignments', body: { userId: 'worker-1', rotationRuleId: attendanceGroupId, startDate: '2026-06-01' } },
      { key: 'PUT /api/attendance/rotation-assignments/:id', body: { isActive: true } },
      { key: 'DELETE /api/attendance/rotation-assignments/:id' },
      { key: 'GET /api/attendance/schedule-dispatch-requests' },
      { key: 'GET /api/attendance/approval-flows' },
      {
        key: 'POST /api/attendance/schedule-dispatch-requests',
        body: {
          userId: 'worker-1',
          targetScheduleGroupId: attendanceGroupId,
          targetShiftId: shiftId,
          startDate: '2026-06-01',
          endDate: '2026-06-02',
        },
      },
      { key: 'GET /api/attendance/schedule-groups' },
      { key: 'GET /api/attendance/schedule-groups/:id' },
      { key: 'POST /api/attendance/schedule-groups', body: { name: 'Scoped schedule group' } },
      { key: 'PUT /api/attendance/schedule-groups/:id', body: { name: 'Scoped schedule group' } },
      { key: 'DELETE /api/attendance/schedule-groups/:id' },
      { key: 'GET /api/attendance/schedule-groups/:id/members' },
      { key: 'POST /api/attendance/schedule-groups/:id/members', body: { userIds: ['worker-1'] } },
      {
        key: 'DELETE /api/attendance/schedule-groups/:id/members/:memberId',
        params: { id: attendanceGroupId, memberId: scheduleGroupMemberId },
      },
      { key: 'POST /api/attendance/schedule-drafts/assignments', body: { userId: 'worker-1', shiftId, startDate: '2026-06-01' } },
      { key: 'PUT /api/attendance/schedule-drafts/assignments/:id', body: { isActive: true } },
      { key: 'DELETE /api/attendance/schedule-drafts/assignments/:id' },
      { key: 'POST /api/attendance/schedule-publications', body: { assignmentIds: [scheduleGroupMemberId] } },
      { key: 'POST /api/attendance/comprehensive-hours/preview', body: {} },
    ]
    const selectors = [
      { name: 'body', body: { orgId: 'other-org' } },
      { name: 'query', query: { orgId: 'other-org' } },
      { name: 'header', headers: { 'x-org-id': 'other-org' } },
    ]

    for (const testCase of cases) {
      for (const selector of selectors) {
        const label = `${testCase.key} (${selector.name})`
        const { db, routes } = await createHarness('false')
        db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
          const rbac = rbacQueryResult(sql, params, true)
          if (rbac !== undefined) return rbac
          throw new Error(`unexpected scoped SQL: ${sql}`)
        })
        const res = await invokeRoute(routes, testCase.key, {
          params: testCase.params ?? { id: attendanceGroupId },
          body: { ...(testCase.body ?? {}), ...(selector.body ?? {}) },
          query: { ...(testCase.query ?? {}), ...(selector.query ?? {}) },
          headers: selector.headers,
          user: { id: 'admin-1', orgId: 'default' },
        })
        const expectedStatus = 'expectedStatus' in testCase ? testCase.expectedStatus : 404
        expect(res.statusCode, label).toBe(expectedStatus)
        expect(res.body, label).toEqual(expectedStatus === 403
          ? { ok: false, error: { code: 'FORBIDDEN', message: 'Insufficient permissions' } }
          : { ok: false, error: { code: 'NOT_FOUND', message: 'Group not found' } })
        expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('attendance_')), label).toBe(false)
        expect(db.transaction, label).not.toHaveBeenCalled()
      }
    }
  })

  it('rejects missing authenticated organizations and does not fall back to DEFAULT_ORG_ID', async () => {
    const cases = [
      { key: 'POST /api/attendance/groups', body: { name: 'Scoped group' } },
      { key: 'PUT /api/attendance/groups/:id', body: { name: 'Scoped group' } },
      { key: 'DELETE /api/attendance/groups/:id' },
      { key: 'GET /api/attendance/groups/:id' },
      { key: 'GET /api/attendance/groups/:id/members' },
      { key: 'POST /api/attendance/groups/:id/members', body: { userId: 'worker-1' } },
      { key: 'DELETE /api/attendance/groups/:id/members/:userId', params: { id: attendanceGroupId, userId: 'worker-1' } },
      { key: 'GET /api/attendance/groups/:id/managers' },
      { key: 'POST /api/attendance/groups/:id/managers', body: { userId: 'manager-1', role: 'owner' } },
      { key: 'DELETE /api/attendance/groups/:id/managers/:managerId', params: { id: attendanceGroupId, managerId: scheduleGroupMemberId } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/preview', body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/apply', body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/rebuild', body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/clear', body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' } },
      { key: 'GET /api/attendance/rule-sets' },
      { key: 'POST /api/attendance/rule-sets/preview', body: { config: {} } },
      { key: 'GET /api/attendance/advanced-scheduling/workbench' },
      { key: 'GET /api/attendance/shifts' },
      { key: 'GET /api/attendance/assignments' },
      { key: 'GET /api/attendance/holidays' },
      { key: 'GET /api/attendance/rule-sets/:id' },
      { key: 'POST /api/attendance/rule-sets', body: { name: 'Scoped rules' } },
      { key: 'PUT /api/attendance/rule-sets/:id', body: { name: 'Scoped rules' } },
      { key: 'DELETE /api/attendance/rule-sets/:id' },
      { key: 'POST /api/attendance/shifts', body: { name: 'Day shift' } },
      { key: 'PUT /api/attendance/shifts/:id', body: { name: 'Day shift' } },
      { key: 'POST /api/attendance/shifts/:id/update', body: { name: 'Day shift' } },
      { key: 'DELETE /api/attendance/shifts/:id' },
      { key: 'POST /api/attendance/assignments', body: { userId: 'worker-1', shiftId, startDate: '2026-06-01' } },
      { key: 'PUT /api/attendance/assignments/:id', body: { isActive: true } },
      { key: 'DELETE /api/attendance/assignments/:id' },
      { key: 'GET /api/attendance/team-availability', query: { groupId: attendanceGroupId, from: '2026-06-01', to: '2026-06-02' } },
      { key: 'GET /api/attendance/effective-calendar', query: { groupId: attendanceGroupId, from: '2026-06-01', to: '2026-06-02' } },
      { key: 'POST /api/attendance/effective-calendar/preview', body: { groupId: attendanceGroupId, from: '2026-06-01', to: '2026-06-02' } },
      { key: 'POST /api/attendance/holidays', body: { date: '2026-06-01', name: 'Scoped holiday' } },
      { key: 'PUT /api/attendance/holidays/:id', body: { name: 'Scoped holiday' } },
      { key: 'DELETE /api/attendance/holidays/:id' },
      { key: 'GET /api/attendance/rule-templates' },
      { key: 'GET /api/attendance/rule-templates/versions/:versionId', params: { versionId: 'version-1' } },
      { key: 'PUT /api/attendance/rule-templates', body: { templates: [] } },
      { key: 'POST /api/attendance/rule-templates/restore', body: { versionId: 'version-1' } },
      { key: 'GET /api/attendance/rule-sets/template' },
      { key: 'GET /api/attendance/groups' },
      { key: 'GET /api/attendance/rules/default' },
      { key: 'GET /api/attendance/rotation-rules' },
      { key: 'GET /api/attendance/rotation-assignments' },
      { key: 'GET /api/attendance/rotation-rules/:id' },
      { key: 'POST /api/attendance/rotation-rules', body: { name: 'Scoped rotation', shiftSequence: [shiftId] } },
      { key: 'PUT /api/attendance/rotation-rules/:id', body: { isActive: true } },
      { key: 'DELETE /api/attendance/rotation-rules/:id' },
      { key: 'POST /api/attendance/schedule-drafts/rotation-assignments', body: { userId: 'worker-1', rotationRuleId: attendanceGroupId, startDate: '2026-06-01' } },
      { key: 'PUT /api/attendance/schedule-drafts/rotation-assignments/:id', body: { isActive: true } },
      { key: 'DELETE /api/attendance/schedule-drafts/rotation-assignments/:id' },
      { key: 'POST /api/attendance/rotation-assignments', body: { userId: 'worker-1', rotationRuleId: attendanceGroupId, startDate: '2026-06-01' } },
      { key: 'PUT /api/attendance/rotation-assignments/:id', body: { isActive: true } },
      { key: 'DELETE /api/attendance/rotation-assignments/:id' },
      { key: 'GET /api/attendance/schedule-dispatch-requests' },
      { key: 'GET /api/attendance/approval-flows' },
      {
        key: 'POST /api/attendance/schedule-dispatch-requests',
        body: {
          userId: 'worker-1',
          targetScheduleGroupId: attendanceGroupId,
          targetShiftId: shiftId,
          startDate: '2026-06-01',
          endDate: '2026-06-02',
        },
      },
      { key: 'GET /api/attendance/schedule-groups' },
      { key: 'GET /api/attendance/schedule-groups/:id' },
      { key: 'POST /api/attendance/schedule-groups', body: { name: 'Scoped schedule group' } },
      { key: 'PUT /api/attendance/schedule-groups/:id', body: { name: 'Scoped schedule group' } },
      { key: 'DELETE /api/attendance/schedule-groups/:id' },
      { key: 'GET /api/attendance/schedule-groups/:id/members' },
      { key: 'POST /api/attendance/schedule-groups/:id/members', body: { userIds: ['worker-1'] } },
      {
        key: 'DELETE /api/attendance/schedule-groups/:id/members/:memberId',
        params: { id: attendanceGroupId, memberId: scheduleGroupMemberId },
      },
      { key: 'POST /api/attendance/schedule-drafts/assignments', body: { userId: 'worker-1', shiftId, startDate: '2026-06-01' } },
      { key: 'PUT /api/attendance/schedule-drafts/assignments/:id', body: { isActive: true } },
      { key: 'DELETE /api/attendance/schedule-drafts/assignments/:id' },
      { key: 'POST /api/attendance/schedule-publications', body: { assignmentIds: [scheduleGroupMemberId] } },
      { key: 'POST /api/attendance/comprehensive-hours/preview', body: {} },
    ]

    for (const testCase of cases) {
      const { db, routes } = await createHarness('false')
      db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
        const rbac = rbacQueryResult(sql, params, true)
        if (rbac !== undefined) return rbac
        throw new Error(`unexpected scoped SQL: ${sql}`)
      })
      const res = await invokeRoute(routes, testCase.key, {
        params: testCase.params ?? { id: attendanceGroupId },
        body: testCase.body,
        query: testCase.query,
        user: { id: 'admin-1', tenantId: 'header-fallback-must-not-count' },
      })
      expect(res.statusCode, testCase.key).toBe(403)
      expect(res.body, testCase.key).toEqual({
        ok: false,
        error: { code: 'FORBIDDEN', message: 'Authenticated organization not found' },
      })
      expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('attendance_')), testCase.key).toBe(false)
      expect(db.transaction, testCase.key).not.toHaveBeenCalled()
    }
  })

  it('admits attendance admins through the route-mounted surface reads for the authenticated organization', async () => {
    const cases = [
      { key: 'GET /api/attendance/rule-sets' },
      { key: 'POST /api/attendance/rule-sets/preview', body: { config: {}, orgId: 'default' } },
      { key: 'GET /api/attendance/advanced-scheduling/workbench' },
      { key: 'GET /api/attendance/shifts' },
      { key: 'GET /api/attendance/assignments' },
      { key: 'GET /api/attendance/holidays' },
      { key: 'GET /api/attendance/rule-templates' },
      { key: 'GET /api/attendance/approval-flows' },
    ]

    for (const testCase of cases) {
      const { db, routes } = await createHarness('false')
      db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
        const rbac = rbacQueryResult(sql, params, true)
        if (rbac !== undefined) return rbac
        if (sql.includes('COUNT(*)::int AS total')) return [{ total: 0 }]
        return []
      })

      const res = await invokeRoute(routes, testCase.key, {
        body: testCase.body,
        query: { orgId: 'default' },
        headers: { 'x-org-id': 'default' },
        user: { id: 'admin-1' },
        authenticatedTenantId: 'default',
      })

      expect(res.statusCode, testCase.key).toBe(200)
      expect(res.body, testCase.key).toMatchObject({ ok: true })
      expect(
        db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('attendance_')),
        testCase.key,
      ).toBe(true)
    }
  })

  it('returns the same neutral 404 for a foreign group id before any child-table SQL', async () => {
    const cases = [
      { key: 'GET /api/attendance/groups/:id' },
      { key: 'GET /api/attendance/groups/:id/members' },
      { key: 'POST /api/attendance/groups/:id/members', body: { userId: 'worker-1' } },
      { key: 'DELETE /api/attendance/groups/:id/members/:userId', params: { id: attendanceGroupId, userId: 'worker-1' } },
      { key: 'GET /api/attendance/groups/:id/managers' },
      { key: 'POST /api/attendance/groups/:id/managers', body: { userId: 'manager-1', role: 'owner' } },
      { key: 'DELETE /api/attendance/groups/:id/managers/:managerId', params: { id: attendanceGroupId, managerId: scheduleGroupMemberId } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/preview', body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/apply', body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/rebuild', body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/clear', body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' } },
    ]

    for (const testCase of cases) {
      const { db, routes } = await createHarness('false')
      db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
        const rbac = rbacQueryResult(sql, params, true)
        if (rbac !== undefined) return rbac
        if (sql.includes('FROM attendance_groups')) {
          expect(sql, testCase.key).not.toContain('attendance_group_members')
          expect(params.slice(0, 2), testCase.key).toEqual([attendanceGroupId, 'default'])
          return []
        }
        throw new Error(`unexpected child-table SQL: ${sql}`)
      })

      const res = await invokeRoute(routes, testCase.key, {
        params: testCase.params ?? { id: attendanceGroupId },
        body: testCase.body,
        user: { id: 'admin-1', orgId: 'default' },
      })

      expect(res.statusCode, testCase.key).toBe(404)
      expect(res.body, testCase.key).toEqual({
        ok: false,
        error: { code: 'NOT_FOUND', message: 'Group not found' },
      })
      const scopedSql = db.query.mock.calls
        .map(([sql]) => String(sql))
        .filter(sql => sql.includes('attendance_'))
      expect(scopedSql, testCase.key).toHaveLength(1)
      expect(scopedSql[0], testCase.key).toContain('FROM attendance_groups')
      expect(scopedSql[0], testCase.key).not.toContain('attendance_group_members')
    }
  })

  it('checks foreign fixed-schedule groups before scheduler-scope SQL for non-admin actors', async () => {
    const cases = [
      { key: 'PUT /api/attendance/groups/:groupId/fixed-schedule/config', params: { groupId: attendanceGroupId } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/apply', params: { id: attendanceGroupId } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/rebuild', params: { id: attendanceGroupId } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/clear', params: { id: attendanceGroupId } },
    ]

    for (const testCase of cases) {
      const { db, routes } = await createHarness('false')
      db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
        const rbac = rbacQueryResult(sql, params)
        if (rbac !== undefined) return rbac
        if (sql.includes('SELECT id FROM attendance_groups')) {
          expect(params, testCase.key).toEqual([attendanceGroupId, 'default'])
          return []
        }
        throw new Error(`unexpected scoped SQL: ${sql}`)
      })

      const res = await invokeRoute(routes, testCase.key, {
        params: testCase.params,
        body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' },
        user: { id: 'scheduler-1', orgId: 'default' },
      })

      expect(res.statusCode, testCase.key).toBe(404)
      expect(res.body, testCase.key).toEqual({
        ok: false,
        error: { code: 'NOT_FOUND', message: 'Group not found' },
      })
      const attendanceSql = db.query.mock.calls
        .map(([sql]) => String(sql))
        .filter(sql => sql.includes('attendance_'))
      expect(attendanceSql, testCase.key).toHaveLength(1)
      expect(attendanceSql[0], testCase.key).toContain('FROM attendance_groups')
      expect(attendanceSql[0], testCase.key).not.toContain('attendance_scheduler_scopes')
      expect(db.transaction, testCase.key).not.toHaveBeenCalled()
    }
  })

  it('keeps fixed-schedule preview closed for a non-manager before group SQL', async () => {
    const { db, eventEmit, routes } = await createHarness('false')
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const probe = groupManagerProbeResult(sql, params, { userId: 'scheduler-1', managed: false })
      if (probe !== undefined) return probe
      throw new Error(`unexpected scoped SQL: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/fixed-schedule/preview', {
      params: { id: attendanceGroupId },
      body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toEqual({
      ok: false,
      error: { code: 'FORBIDDEN', message: 'Insufficient permissions for this group' },
    })
    const sql = db.query.mock.calls.map(([text]) => String(text)).join('\n')
    expect(sql).toContain('FROM attendance_group_managers')
    expect(sql).not.toContain('FROM attendance_groups')
    expect(db.transaction).not.toHaveBeenCalled()
    expect(eventEmit).not.toHaveBeenCalled()
  })

  it('admits attendance admins through every R0 group-route endpoint without scheduler scope', async () => {
    const cases = [
      { key: 'GET /api/attendance/groups/:id', status: 200 },
      { key: 'GET /api/attendance/groups/:id/members', status: 200 },
      { key: 'POST /api/attendance/groups/:id/members', status: 200, body: { userId: 'worker-1' } },
      { key: 'DELETE /api/attendance/groups/:id/members/:userId', status: 200, params: { id: attendanceGroupId, userId: 'worker-1' } },
      { key: 'GET /api/attendance/groups/:id/managers', status: 200 },
      { key: 'POST /api/attendance/groups/:id/managers', status: 200, body: { userId: 'manager-1', role: 'owner' } },
      { key: 'DELETE /api/attendance/groups/:id/managers/:managerId', status: 200, params: { id: attendanceGroupId, managerId: scheduleGroupMemberId } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/preview', status: 200, body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/apply', status: 201, body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/rebuild', status: 200, body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/clear', status: 200, body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' } },
    ]
    const memberRow = {
      id: scheduleGroupMemberId,
      org_id: 'default',
      group_id: attendanceGroupId,
      user_id: 'worker-1',
      created_at: '2026-05-30T10:00:00.000Z',
      updated_at: '2026-05-30T10:00:00.000Z',
    }
    const managerRow = {
      ...memberRow,
      user_id: 'manager-1',
      role: 'owner',
      created_by: 'admin-1',
    }

    for (const testCase of cases) {
      const { db, routes } = await createHarness('false')
      db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
        const rbac = rbacQueryResult(sql, params, true)
        if (rbac !== undefined) return rbac
        const fixedSchedule = fixedScheduleQueryResult(sql)
        if (fixedSchedule.handled) return fixedSchedule.rows
        if (sql.includes('SELECT id FROM attendance_groups WHERE id = $1')) return [{ id: attendanceGroupId }]
        if (sql.includes('FROM attendance_groups g')) return [attendanceGroupRow()]
        if (sql.includes('SELECT *') && sql.includes('FROM attendance_groups')) return [attendanceGroupRow()]
        if (sql.includes('COUNT(*)::int AS total') && sql.includes('attendance_group_members')) return [{ total: 0 }]
        if (sql.includes('SELECT * FROM attendance_group_members')) return []
        if (sql.includes('FROM user_orgs uo') && sql.includes('JOIN users u')) {
          const requested = Array.isArray(params[1]) ? params[1] : []
          return requested.map((userId) => ({ user_id: userId }))
        }
        if (sql.includes('INSERT INTO attendance_group_members')) return [memberRow]
        if (sql.includes('DELETE FROM attendance_group_members')) return [{ id: scheduleGroupMemberId }]
        if (sql.includes('COUNT(*)::int AS total') && sql.includes('attendance_group_managers')) return [{ total: 0 }]
        if (sql.includes('SELECT *') && sql.includes('FROM attendance_group_managers')) return []
        if (sql.includes('INSERT INTO attendance_group_managers')) return [managerRow]
        if (sql.includes('DELETE FROM attendance_group_managers')) return [{ id: scheduleGroupMemberId }]
        throw new Error(`unexpected query: ${sql}`)
      })

      const res = await invokeRoute(routes, testCase.key, {
        params: testCase.params ?? { id: attendanceGroupId },
        body: testCase.body,
        user: { id: 'admin-1', orgId: 'default' },
      })

      expect(res.statusCode, testCase.key).toBe(testCase.status)
      expect(db.query.mock.calls.map(([sql]) => String(sql)).some(sql => sql.includes('FROM attendance_scheduler_scopes')), testCase.key).toBe(false)
    }
  })

  it('uses the authenticated organization for the group probe and keeps role authorization independent', async () => {
    const { db, routes } = await createHarness('false')
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, true)
      if (rbac !== undefined) return rbac
      if (sql.includes('FROM attendance_groups')) {
        expect(params).toEqual([attendanceGroupId, 'default'])
        return [attendanceGroupRow()]
      }
      if (sql.includes('COUNT(*)::int AS total') && sql.includes('attendance_group_members')) {
        expect(params).toEqual([attendanceGroupId, 'default'])
        return [{ total: 0 }]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'GET /api/attendance/groups/:id', {
      params: { id: attendanceGroupId },
      query: { orgId: 'default' },
      headers: { 'x-org-id': 'default' },
      user: { id: 'admin-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ ok: true, data: { id: attendanceGroupId } })
  })

  it('saves fixed-schedule desired config through dispatch authorization without assignment writes', async () => {
    const { db, eventEmit, routes } = await createHarness('false')
    const configId = '00000000-0000-4000-8000-000000000399'
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, true)
      if (rbac !== undefined) return rbac
      if (sql.includes('SELECT id FROM attendance_groups')) return [{ id: attendanceGroupId }]
      if (sql.includes('SELECT id FROM attendance_shifts')) return [{ id: shiftId }]
      if (sql.includes('INSERT INTO attendance_group_fixed_schedule_configs')) {
        expect(params).toEqual(['default', attendanceGroupId, shiftId, '2026-06-01', '2026-06-30', 'admin-1'])
        return [{
          id: configId,
          org_id: 'default',
          group_id: attendanceGroupId,
          shift_id: shiftId,
          start_date: '2026-06-01',
          end_date: '2026-06-30',
          revision: 1,
          updated_by: 'admin-1',
          created_at: '2026-08-03T00:00:00.000Z',
          updated_at: '2026-08-03T00:00:00.000Z',
        }]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'PUT /api/attendance/groups/:groupId/fixed-schedule/config', {
      params: { groupId: attendanceGroupId },
      body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' },
      user: { id: 'admin-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ ok: true, data: { id: configId, revision: 1, updatedBy: 'admin-1' } })
    expect(db.transaction).toHaveBeenCalledTimes(1)
    const sql = db.query.mock.calls.map(([statement]) => String(statement)).join('\n')
    expect(sql).not.toContain('attendance_shift_assignments')
    expect(sql).not.toContain('attendance_notification')
    expect(sql).not.toContain('attendance_outbox')
    expect(eventEmit).not.toHaveBeenCalled()
  })

  it('lets a dispatch-scoped non-admin scheduler save fixed-schedule desired config', async () => {
    const { db, eventEmit, routes } = await createHarness('false')
    const configId = '00000000-0000-4000-8000-000000000399'
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('SELECT id FROM attendance_groups')) return [{ id: attendanceGroupId }]
      if (sql.includes('FROM attendance_scheduler_scopes')) {
        expect(params).toEqual(['default', 'scheduler-1', [], []])
        return [schedulerScopeFixedScheduleRow(['dispatch'])]
      }
      if (sql.includes('SELECT id FROM attendance_shifts')) {
        expect(params).toEqual([shiftId, 'default'])
        return [{ id: shiftId }]
      }
      if (sql.includes('INSERT INTO attendance_group_fixed_schedule_configs')) {
        expect(params).toEqual(['default', attendanceGroupId, shiftId, '2026-06-01', '2026-06-30', 'scheduler-1'])
        return [{
          id: configId,
          org_id: 'default',
          group_id: attendanceGroupId,
          shift_id: shiftId,
          start_date: '2026-06-01',
          end_date: '2026-06-30',
          revision: 1,
          updated_by: 'scheduler-1',
          created_at: '2026-08-03T00:00:00.000Z',
          updated_at: '2026-08-03T00:00:00.000Z',
        }]
      }
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'PUT /api/attendance/groups/:groupId/fixed-schedule/config', {
      params: { groupId: attendanceGroupId },
      body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({
      ok: true,
      data: { id: configId, orgId: 'default', updatedBy: 'scheduler-1' },
    })
    expect(db.transaction).toHaveBeenCalledTimes(1)
    expect(eventEmit).not.toHaveBeenCalled()
  })

  it('requires fixed-schedule dispatch authority before saving desired config', async () => {
    const { db, routes } = await createHarness('false')
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      const actor = actorContextQueryResult(sql)
      if (actor !== undefined) return actor
      if (sql.includes('SELECT id FROM attendance_groups')) return [{ id: attendanceGroupId }]
      if (sql.includes('FROM attendance_scheduler_scopes')) return [schedulerScopeFixedScheduleRow(['clear'])]
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'PUT /api/attendance/groups/:groupId/fixed-schedule/config', {
      params: { groupId: attendanceGroupId },
      body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' },
      user: { id: 'scheduler-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'SCHEDULER_SCOPE_FORBIDDEN' } })
    expect(db.transaction).not.toHaveBeenCalled()
  })

  it('rejects fixed-schedule actor and organization spoofing before scoped SQL', async () => {
    const cases = [
      { name: 'body org', options: { body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30', orgId: 'other-org' } } },
      { name: 'query org', options: { query: { orgId: 'other-org' } } },
      { name: 'header org', options: { headers: { 'x-org-id': 'other-org' } } },
      { name: 'header user', options: { headers: { 'x-user-id': 'other-user' } } },
    ]
    const defaultBody = { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' }

    for (const testCase of cases) {
      const { db, routes } = await createHarness()
      const res = await invokeRoute(routes, 'PUT /api/attendance/groups/:groupId/fixed-schedule/config', {
        params: { groupId: attendanceGroupId },
        body: defaultBody,
        ...testCase.options,
        user: { id: 'admin-1', orgId: 'default' },
      })
      expect(res.statusCode, testCase.name).toBe(403)
      expect(db.query, testCase.name).not.toHaveBeenCalled()
      expect(db.transaction, testCase.name).not.toHaveBeenCalled()
    }
  })

  it('rejects every forged actor selector on every existing fixed-schedule route', async () => {
    // Mutation proof: moving fixed-schedule actor resolution behind scoped work makes
    // the effectiveness GET leg call db.query before its 403 assertion.
    const cases = [
      { key: 'GET /api/attendance/groups/:groupId/fixed-schedule/effectiveness', params: { groupId: attendanceGroupId } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/preview', params: { id: attendanceGroupId } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/apply', params: { id: attendanceGroupId } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/rebuild', params: { id: attendanceGroupId } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/clear', params: { id: attendanceGroupId } },
    ]
    const body = { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' }
    const selectors = [
      { name: 'body org', body: { orgId: 'other-org' } },
      { name: 'query org', query: { orgId: 'other-org' } },
      { name: 'header org', headers: { 'x-org-id': 'other-org' } },
      { name: 'header user', headers: { 'x-user-id': 'forged-user' } },
    ]

    for (const testCase of cases) {
      for (const selector of selectors) {
        const label = `${testCase.key} (${selector.name})`
        const { db, routes } = await createHarness('false')
        const res = await invokeRoute(routes, testCase.key, {
          params: testCase.params,
          body: { ...body, ...(selector.body ?? {}) },
          query: selector.query,
          headers: selector.headers,
          user: { id: 'admin-1', orgId: 'default' },
        })
        expect(res.statusCode, label).toBe(403)
        expect(db.query, label).not.toHaveBeenCalled()
        expect(db.transaction, label).not.toHaveBeenCalled()
      }
    }
  })

  it('admits a real RBAC attendance admin to preview only after trusted actor resolution', async () => {
    const { db, routes } = await createHarness('false')
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, true)
      if (rbac !== undefined) return rbac
      throw new Error(`unexpected query: ${sql}`)
    })

    const res = await invokeRoute(routes, 'POST /api/attendance/groups/:id/fixed-schedule/preview', {
      params: { id: 'not-a-uuid' },
      body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' },
      user: { id: 'admin-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(400)
    expect(db.query).toHaveBeenCalled()
    expect(db.transaction).not.toHaveBeenCalled()
  })

  it('fails every fixed-schedule route closed when authenticated actor context is incomplete', async () => {
    const cases = [
      { key: 'PUT /api/attendance/groups/:groupId/fixed-schedule/config', params: { groupId: attendanceGroupId } },
      { key: 'GET /api/attendance/groups/:groupId/fixed-schedule/effectiveness', params: { groupId: attendanceGroupId } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/preview', params: { id: attendanceGroupId } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/apply', params: { id: attendanceGroupId } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/rebuild', params: { id: attendanceGroupId } },
      { key: 'POST /api/attendance/groups/:id/fixed-schedule/clear', params: { id: attendanceGroupId } },
    ]
    const body = { shiftId, startDate: '2026-06-01', endDate: '2026-06-30' }

    for (const testCase of cases) {
      const { db: missingUserDb, routes: missingUserRoutes } = await createHarness('false')
      const missingUser = await invokeRoute(missingUserRoutes, testCase.key, {
        params: testCase.params,
        body,
        headers: { 'x-user-id': 'forged-header-user' },
        user: { orgId: 'default' },
      })
      expect(missingUser.statusCode, `${testCase.key} (missing user)`).toBe(401)
      expect(missingUserDb.query, `${testCase.key} (missing user)`).not.toHaveBeenCalled()
      expect(missingUserDb.transaction, `${testCase.key} (missing user)`).not.toHaveBeenCalled()

      const { db: missingOrgDb, routes: missingOrgRoutes } = await createHarness('false')
      const missingOrg = await invokeRoute(missingOrgRoutes, testCase.key, {
        params: testCase.params,
        body,
        user: { id: 'admin-1' },
      })
      expect(missingOrg.statusCode, `${testCase.key} (missing org)`).toBe(403)
      expect(missingOrg.body, `${testCase.key} (missing org)`).toMatchObject({
        error: { message: 'Authenticated organization not found' },
      })
      expect(missingOrgDb.query, `${testCase.key} (missing org)`).not.toHaveBeenCalled()
      expect(missingOrgDb.transaction, `${testCase.key} (missing org)`).not.toHaveBeenCalled()
    }
  })

  it('fails the effectiveness route closed for missing schema after trusted actor resolution', async () => {
    // Mutation proof: removing the route's schema-error branch changes this 503 to 500.
    const { db, routes } = await createHarness()
    db.query.mockRejectedValue(Object.assign(new Error('relation does not exist'), { code: '42P01' }))

    const res = await invokeRoute(routes, 'GET /api/attendance/groups/:groupId/fixed-schedule/effectiveness', {
      params: { groupId: attendanceGroupId },
      user: { id: 'admin-1', orgId: 'default' },
    })

    expect(res.statusCode).toBe(503)
    expect(res.body).toMatchObject({ error: { code: 'DB_NOT_READY' } })
    expect(db.query).toHaveBeenCalledTimes(1)
  })

  it('requires attendance admin permission for effectiveness reads and admits an authenticated admin', async () => {
    const invokeEffectiveness = async (admin: boolean) => {
      const { db, routes } = await createHarness('false')
      db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
        const rbac = rbacQueryResult(sql, params, admin)
        if (rbac !== undefined) return rbac
        if (sql.includes('SELECT id FROM attendance_groups')) return [{ id: attendanceGroupId }]
        if (sql.includes('FROM attendance_group_fixed_schedule_configs')) return []
        if (sql.includes('FROM attendance_group_members')) return []
        if (sql.includes('FROM attendance_shift_assignments')) return []
        throw new Error(`unexpected query: ${sql}`)
      })
      const res = await invokeRoute(routes, 'GET /api/attendance/groups/:groupId/fixed-schedule/effectiveness', {
        params: { groupId: attendanceGroupId },
        user: { id: 'admin-1', orgId: 'default' },
      })
      return { db, res }
    }

    const denied = await invokeEffectiveness(false)
    expect(denied.res.statusCode).toBe(403)
    expect(denied.res.body).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } })
    expect(denied.db.query.mock.calls.some(([sql]) => String(sql).includes('attendance_groups'))).toBe(false)

    const allowed = await invokeEffectiveness(true)
    expect(allowed.res.statusCode).toBe(200)
    expect(allowed.res.body).toMatchObject({ ok: true, data: { state: 'not_configured' } })
    expect(allowed.db.query.mock.calls.some(([sql]) => String(sql).includes('attendance_groups'))).toBe(true)
  })

  describe('import-chain authenticated org', () => {
    const batchId = '00000000-0000-4000-8000-000000000901'
    const integrationId = '00000000-0000-4000-8000-000000000902'
    const reads: Array<{ key: string; params?: Record<string, string>; body?: unknown }> = [
      { key: 'GET /api/attendance/import/jobs/:id', params: { id: 'job-1' } },
      { key: 'GET /api/attendance/import/batches' },
      { key: 'GET /api/attendance/import/batches/:id', params: { id: batchId } },
      { key: 'GET /api/attendance/import/batches/:id/items', params: { id: batchId } },
      { key: 'GET /api/attendance/import/batches/:id/export.csv', params: { id: batchId } },
      { key: 'GET /api/attendance/import/template-prefs' },
      { key: 'GET /api/attendance/integrations' },
      { key: 'GET /api/attendance/integrations/:id/runs', params: { id: integrationId } },
    ]

    async function invokeImport(
      key: string,
      extra: { params?: Record<string, string>; body?: unknown; query?: Record<string, unknown>; headers?: Record<string, unknown>; user?: Record<string, unknown> },
    ) {
      const { db, routes } = await createHarness('true')
      const res = await invokeRoute(routes, key, extra)
      return { db, res }
    }

    it.each(reads)('$key rejects a query org override before reading import data', async ({ key, params }) => {
      const { db, res } = await invokeImport(key, {
        params,
        query: { orgId: 'org-b' },
        user: { id: 'admin-1', orgId: 'org-a' },
      })
      expect(res.statusCode).toBe(404)
      expect(res.body).toMatchObject({
        ok: false,
        error: { code: 'NOT_FOUND', message: 'Organization not found' },
      })
      expect(db.query).not.toHaveBeenCalled()
    })

    it.each(reads)('$key rejects a body org override before reading import data', async ({ key, params }) => {
      const { db, res } = await invokeImport(key, {
        params,
        body: { orgId: 'org-b' },
        user: { id: 'admin-1', orgId: 'org-a' },
      })
      expect(res.statusCode).toBe(404)
      expect(res.body).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
      expect(db.query).not.toHaveBeenCalled()
    })

    it.each(reads)('$key rejects an x-org-id override before reading import data', async ({ key, params }) => {
      const { db, res } = await invokeImport(key, {
        params,
        headers: { 'x-org-id': 'org-b' },
        user: { id: 'admin-1', orgId: 'org-a' },
      })
      expect(res.statusCode).toBe(404)
      expect(res.body).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
      expect(db.query).not.toHaveBeenCalled()
    })

    it.each(reads)('$key rejects a caller with import permission and no authenticated org', async ({ key, params }) => {
      const { db, res } = await invokeImport(key, {
        params,
        user: { id: 'admin-1' },
      })
      expect(res.statusCode).toBe(403)
      expect(res.body).toMatchObject({
        ok: false,
        error: { code: 'FORBIDDEN', message: 'Authenticated organization not found' },
      })
      expect(db.query).not.toHaveBeenCalled()
    })

    it('prepare, legacy import, upload, and rollback use the same selector contract', async () => {
      const { db, routes } = await createHarness('true')
      const user = { id: 'admin-1', orgId: 'org-a' }
      const cases: Array<{ key: string; params?: Record<string, string>; body?: unknown; query?: Record<string, unknown>; headers?: Record<string, unknown> }> = [
        { key: 'POST /api/attendance/import/prepare', query: { orgId: 'org-b' } },
        { key: 'POST /api/attendance/import/prepare', body: { orgId: 'org-b' } },
        { key: 'POST /api/attendance/import/prepare', headers: { 'x-org-id': 'org-b' } },
        { key: 'POST /api/attendance/import/upload', query: { orgId: 'org-b' } },
        { key: 'POST /api/attendance/import/upload-artifact', headers: { 'x-org-id': 'org-b' } },
        {
          key: 'POST /api/attendance/import',
          body: {
            orgId: 'org-b',
            rows: [{ userId: 'worker-1', workDate: '2026-06-10', fields: {} }],
          },
        },
        {
          key: 'POST /api/attendance/import/rollback/:id',
          params: { id: batchId },
          query: { orgId: 'org-b' },
        },
      ]
      for (const entry of cases) {
        db.query.mockClear()
        const res = await invokeRoute(routes, entry.key, { ...entry, user })
        expect(res.statusCode, entry.key).toBe(404)
        expect(res.body).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
        const sql = db.query.mock.calls.map(([query]) => String(query)).join('\n')
        expect(sql, entry.key).not.toContain('org-b')
        expect(sql, entry.key).not.toContain('attendance_import_jobs')
        expect(sql, entry.key).not.toContain('attendance_import_batches')
      }
    })

    function captureImportQueries(db: { query: { mockImplementation: (fn: (sql: string, params?: unknown[]) => Promise<unknown[]>) => void } }) {
      const calls: Array<{ sql: string; params: unknown[] }> = []
      db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
        calls.push({ sql: String(sql), params: Array.isArray(params) ? [...params] : [] })
        return []
      })
      return calls
    }

    function expectTokenTenant(calls: Array<{ params: unknown[] }>, label: string) {
      const params = calls.flatMap((call) => call.params)
      expect(params, label).toContain('org-tenant')
      expect(params, label).not.toContain('default')
    }

    const legacyRows = {
      ruleSetId: '00000000-0000-4000-8000-0000000009aa',
      rows: [{ userId: 'worker-1', workDate: '2026-06-10', fields: {} }],
    }

    it('prepare, legacy import, and integration sync use the token tenant when no org selector is sent', async () => {
      const { db, routes } = await createHarness('true')
      const calls = captureImportQueries(db)
      const tokenOnly = { id: 'admin-1' }
      const blankOrgClaim = { id: 'admin-1', orgId: '' }
      const cases: Array<{ label: string; key: string; params?: Record<string, string>; body?: unknown; user: Record<string, unknown> }> = [
        { label: 'prepare absent org claim', key: 'POST /api/attendance/import/prepare', user: tokenOnly },
        { label: 'prepare blank org claim', key: 'POST /api/attendance/import/prepare', user: blankOrgClaim },
        { label: 'legacy import absent org claim', key: 'POST /api/attendance/import', body: legacyRows, user: tokenOnly },
        { label: 'legacy import blank org claim', key: 'POST /api/attendance/import', body: legacyRows, user: blankOrgClaim },
        {
          label: 'integration sync absent org claim',
          key: 'POST /api/attendance/integrations/:id/sync',
          params: { id: integrationId },
          body: { dryRun: true },
          user: tokenOnly,
        },
        {
          label: 'integration sync blank org claim',
          key: 'POST /api/attendance/integrations/:id/sync',
          params: { id: integrationId },
          body: { dryRun: true },
          user: blankOrgClaim,
        },
      ]
      for (const entry of cases) {
        calls.length = 0
        const res = await invokeRoute(routes, entry.key, {
          params: entry.params,
          body: entry.body,
          user: entry.user,
          authenticatedTenantId: 'org-tenant',
        })
        expect(res.body, entry.label).not.toMatchObject({
          error: { message: 'Authenticated organization not found' },
        })
        expect(res.body, entry.label).not.toMatchObject({
          error: { message: 'Organization not found' },
        })
        expectTokenTenant(calls, entry.label)
        if (entry.key.endsWith('/prepare')) expect(res.statusCode, entry.label).toBe(200)
      }
    })

    it('an empty-string org selector stays on the token tenant', async () => {
      const { db, routes } = await createHarness('true')
      const calls = captureImportQueries(db)
      const user = { id: 'admin-1' }
      const selectors: Array<{ label: string; query?: Record<string, unknown>; body?: Record<string, unknown>; headers?: Record<string, unknown> }> = [
        { label: 'query', query: { orgId: '' } },
        { label: 'body', body: { orgId: '' } },
        { label: 'header', headers: { 'x-org-id': '' } },
      ]
      const routesUnderTest: Array<{ key: string; params?: Record<string, string>; body?: Record<string, unknown> }> = [
        { key: 'POST /api/attendance/import/prepare' },
        { key: 'POST /api/attendance/import', body: legacyRows },
        {
          key: 'POST /api/attendance/integrations/:id/sync',
          params: { id: integrationId },
          body: { dryRun: true },
        },
      ]
      for (const route of routesUnderTest) {
        for (const selector of selectors) {
          calls.length = 0
          const label = `${route.key} ${selector.label}`
          const res = await invokeRoute(routes, route.key, {
            params: route.params,
            query: selector.query,
            body: { ...(route.body ?? {}), ...(selector.body ?? {}) },
            headers: selector.headers,
            user,
            authenticatedTenantId: 'org-tenant',
          })
          expect(res.body, label).not.toMatchObject({
            error: { message: 'Organization not found' },
          })
          expect(res.body, label).not.toMatchObject({
            error: { message: 'Authenticated organization not found' },
          })
          expectTokenTenant(calls, label)
          if (route.key.endsWith('/prepare')) expect(res.statusCode, label).toBe(200)
        }
      }

      calls.length = 0
      const unbound = await invokeRoute(routes, 'POST /api/attendance/import/prepare', {
        query: { orgId: '' },
        user,
      })
      expect(unbound.statusCode).toBe(403)
      expect(unbound.body).toMatchObject({
        ok: false,
        error: { code: 'FORBIDDEN', message: 'Authenticated organization not found' },
      })
      expect(calls).toEqual([])
    })
  })
})

// Reviewer finding F3 (2026-10-08): the leave cancel-round launch flag follows the AGENTS.md red line —
// default OFF, ON only for the exact literal 'true' (no trim, no case folding, no '1' / 'yes'). The launch
// route is the flag's gate; the summary read and the 201 body report the same function's value, so this
// matrix pins the one reader every call site shares. Each spelling is its own case, so a lenient reader
// shows WHICH spellings it lets through.
describe('cancel-round launch flag ATTENDANCE_CANCEL_ROUND_ENTRY_ENABLED: exact literal true only', () => {
  const FLAG = 'ATTENDANCE_CANCEL_ROUND_ENTRY_ENABLED'
  const LAUNCH = 'POST /api/attendance/requests/:id/cancel-round'
  const leaveRequestId = '00000000-0000-4000-8000-00000000c401'
  const NOT_FOUND = { ok: false, error: { code: 'NOT_FOUND', message: 'Request not found' } }
  const originalFlag = process.env[FLAG]

  afterEach(() => {
    restoreEnv(FLAG, originalFlag)
  })

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['false', 'false'],
    ['upper case TRUE', 'TRUE'],
    ['title case True', 'True'],
    ['leading space', ' true'],
    ['trailing space', 'true '],
    ['trailing newline', 'true\n'],
    ['1', '1'],
    ['yes', 'yes'],
    ['YES', 'YES'],
    ['on', 'on'],
  ] as Array<[string, string | undefined]>)('%s keeps the launch OFF: the not-found body, before any read', async (_label, value) => {
    const { db, routes } = await createHarness()
    if (value === undefined) delete process.env[FLAG]
    else process.env[FLAG] = value
    const res = await invokeRoute(routes, LAUNCH, { params: { id: leaveRequestId }, body: { reason: 'plans changed' } })
    expect(res.statusCode).toBe(404)
    expect(res.body).toEqual(NOT_FOUND)
    expect(db.query).not.toHaveBeenCalled()
    expect(db.transaction).not.toHaveBeenCalled()
  })

  it('the exact literal true is the positive control: the gate is passed and the leave row is read', async () => {
    const { db, routes } = await createHarness()
    process.env[FLAG] = 'true'
    const res = await invokeRoute(routes, LAUNCH, { params: { id: leaveRequestId }, body: { reason: 'plans changed' } })
    // the first thing after the gate is the org-scoped read of the leave row
    expect(db.query).toHaveBeenCalledTimes(1)
    const [sql, params] = db.query.mock.calls[0] as unknown as [string, unknown[]]
    expect(sql).toContain('FROM attendance_requests')
    expect(params[0]).toBe(leaveRequestId)
    // the unit harness's database refuses every query, so the route answers its own 500 — not the gate's 404
    expect(res.statusCode).toBe(500)
    expect(res.body).not.toEqual(NOT_FOUND)
  })
})


// This is the fresh-hook defense after boundary preflight, not a claim that
// a real caller can bypass preflight's original organization authorization.
describe('generic request fresh authority congruence', () => {
  it('refuses a derived organization outside the already claimed identity before target reads or DML', async () => {
    type CreateAdapter = {
      prepareIdentity: (trx: unknown, input: unknown, operation: unknown) => Promise<{orgId:string}>
      prepareFreshTimezoneContext: (trx: unknown, identity: unknown, input: unknown, operation: unknown) => Promise<void>
    }
    let capturedAdapters: {request_create:CreateAdapter} | undefined
    const derivedOrg = '22222222-2222-4222-8222-222222222222'
    const derive = vi.fn(async () => ({ ok: true, orgId: derivedOrg }))
    const { db } = await createHarness('true', undefined, {
      deriveApprovalInstanceOrgIdForAttendanceSubjectV1: derive,
      createRequestOperationBoundary: ({ adapters }: { adapters: {request_create:CreateAdapter} }) => {
        capturedAdapters = adapters
        return { execute: vi.fn() }
      },
    })
    const rawInput = {
      orgId: '11111111-1111-4111-8111-111111111111', actorId: 'unit-applicant',
      tokenSubjectUserId: 'unit-applicant', requesterName: 'Unit applicant',
      requestId: null, requestNamedOrgId: null,
      requestBody: { requestType: 'leave', workDate: '2026-10-12' },
    }
    const operation = { operationId: '33333333-3333-4333-8333-333333333333', routeVariant: 'generic' }
    const adapter = capturedAdapters!.request_create
    const identity = await adapter.prepareIdentity(db, rawInput, operation)
    expect(identity.orgId).toBe(rawInput.orgId)
    expect(derive).not.toHaveBeenCalled()
    await expect(adapter.prepareFreshTimezoneContext(db, identity, rawInput, operation))
      .rejects.toMatchObject({ status: 409, code: 'W4C3B_REQUEST_IDENTITY_CHANGED' })
    expect(derive).toHaveBeenCalledTimes(1)
    expect(db.query).not.toHaveBeenCalled()
  })
})


describe('fixed-schedule editor and config save alias', () => {
  it('registers config POST update with the identical validated and authorized PUT handler', async () => {
    const { routes } = await createHarness('false')
    expect(routes.get('POST /api/attendance/groups/:groupId/fixed-schedule/config/update'))
      .toBe(routes.get('PUT /api/attendance/groups/:groupId/fixed-schedule/config'))
  })

  it.each([-1, 0.5, null, '1', Number.MAX_SAFE_INTEGER + 1])('rejects invalid save expectedConfigRevision %s before scoped SQL', async (expectedConfigRevision) => {
    const { routes, db } = await createHarness('true')
    db.query.mockClear()
    const res = await invokeRoute(routes, 'POST /api/attendance/groups/:groupId/fixed-schedule/config/update', {
      params: { groupId: attendanceGroupId },
      body: { shiftId, startDate: '2026-06-01', endDate: '2026-06-30', expectedConfigRevision },
      user: { id: 'admin-1', orgId: 'default' },
    })
    expect(res.statusCode).toBe(400)
    expect(db.query).not.toHaveBeenCalled()
  })

  it.each([
    { headers: { 'x-org-id': 'foreign' } },
    { query: { orgId: 'foreign' } },
    { headers: { 'x-user-id': 'foreign' } },
  ])('rejects forged editor selectors before any SQL or posture reads', async (selectors) => {
    const posture = vi.fn()
    const { routes, db } = await createHarness('true', undefined, { resolveOrgSegmentCalculationPosture: posture })
    db.query.mockClear()
    const res = await invokeRoute(routes, 'GET /api/attendance/groups/:groupId/fixed-schedule/editor', {
      params: { groupId: attendanceGroupId }, user: { id: 'admin-1', orgId: 'default' }, ...selectors,
    })
    expect(res.statusCode).toBe(403)
    expect(db.query).not.toHaveBeenCalled()
    expect(posture).not.toHaveBeenCalled()
  })

  it.each(['invalid', [shiftId], { value: shiftId }])('rejects malformed selected shift %s', async (selectedShift) => {
    const { routes, db } = await createHarness('true')
    db.query.mockClear()
    const res = await invokeRoute(routes, 'GET /api/attendance/groups/:groupId/fixed-schedule/editor', {
      params: { groupId: attendanceGroupId }, query: { shiftId: selectedShift }, user: { id: 'admin-1', orgId: 'default' },
    })
    expect(res.statusCode).toBe(400)
    expect(db.query).not.toHaveBeenCalled()
  })

  it('denies non-managers before any config, assignment or posture facts', async () => {
    const posture = vi.fn()
    const { routes, db } = await createHarness('false', undefined, { resolveOrgSegmentCalculationPosture: posture })
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params)
      if (rbac !== undefined) return rbac
      if (sql.includes('attendance_group_managers')) return []
      throw new Error('Facts read before authorization')
    })
    const res = await invokeRoute(routes, 'GET /api/attendance/groups/:groupId/fixed-schedule/editor', {
      params: { groupId: attendanceGroupId }, user: { id: 'member-1', orgId: 'default' },
    })
    expect(res.statusCode).toBe(403)
    expect(db.transaction).not.toHaveBeenCalled()
    expect(posture).not.toHaveBeenCalled()
  })

  it('proves same-org group existence before desired, assignment and posture reads', async () => {
    const posture = vi.fn()
    const { routes, db } = await createHarness('true', undefined, { resolveOrgSegmentCalculationPosture: posture })
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      expect(sql).toContain('SELECT id FROM attendance_groups')
      expect(params).toEqual([attendanceGroupId, 'default'])
      return []
    })
    const res = await invokeRoute(routes, 'GET /api/attendance/groups/:groupId/fixed-schedule/editor', {
      params: { groupId: attendanceGroupId }, query: { shiftId }, user: { id: 'admin-1', orgId: 'default' },
    })
    expect(res.statusCode).toBe(404)
    expect(posture).not.toHaveBeenCalled()
  })

  it.each([false, true, undefined, 'error'])('projects candidate eligibility from canonical transaction posture %s', async (referenceSegments) => {
    const posture = vi.fn(async (trx: unknown, org: string) => {
      expect(trx).toBe(db)
      expect(org).toBe('default')
      if (referenceSegments === 'error') throw new Error('unreadable')
      return { referenceSegments }
    })
    const { routes, db } = await createHarness('true', undefined, { resolveOrgSegmentCalculationPosture: referenceSegments === undefined ? undefined : posture })
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('SELECT id FROM attendance_groups')) return [{ id: attendanceGroupId }]
      if (sql.includes('attendance_group_fixed_schedule_configs')) return []
      if (sql.includes('attendance_group_members')) return []
      if (sql.includes('attendance_shift_assignments')) return []
      if (sql.includes('SELECT id FROM attendance_shifts')) {
        expect(params).toEqual([shiftId, 'default'])
        return [{ id: shiftId }]
      }
      if (sql.includes('attendance_shift_segments')) return [{ total: 2 }]
      throw new Error('Unexpected SQL')
    })
    const res = await invokeRoute(routes, 'GET /api/attendance/groups/:groupId/fixed-schedule/editor', {
      params: { groupId: attendanceGroupId }, query: { shiftId }, user: { id: 'admin-1', orgId: 'default' },
    })
    if (referenceSegments === 'error') {
      expect(res.statusCode).toBe(503)
      return
    }
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({ ok: true, data: {
      groupId: attendanceGroupId, state: 'not_configured', reasonCodes: ['NO_DESIRED_CONFIG'], desired: null,
      drift: { managedSets: [] }, referenceEligibility: {
        shiftId, allowed: referenceSegments === true,
        reasonCode: referenceSegments === true ? null : 'ATTENDANCE_SHIFT_MULTI_SEGMENT_CALCULATION_DISABLED',
      },
    } })
    expect(db.transaction).toHaveBeenCalledTimes(1)
  })
})


describe('fixed-schedule editor manager positive controls', () => {
  it.each(['owner-user-1', 'sub-owner-user-1'])('allows %s to read their same-org managed group with RBAC bypass disabled', async (userId) => {
    const { db, routes } = await createHarness('false')
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, false)
      if (rbac !== undefined) return rbac
      const manager = groupManagerProbeResult(sql, params, { userId, managed: true })
      if (manager !== undefined) {
        expect(sql).toContain("role IN ('owner', 'sub_owner')")
        return manager
      }
      if (sql.includes('SELECT id FROM attendance_groups')) {
        expect(params).toEqual([attendanceGroupId, 'default'])
        return [{ id: attendanceGroupId }]
      }
      if (sql.includes('attendance_group_fixed_schedule_configs') || sql.includes('attendance_group_members') || sql.includes('attendance_shift_assignments')) {
        expect(params).toEqual(['default', attendanceGroupId])
        return []
      }
      throw new Error('Unexpected SQL')
    })
    const res = await invokeRoute(routes, 'GET /api/attendance/groups/:groupId/fixed-schedule/editor', {
      params: { groupId: attendanceGroupId }, user: { id: userId, orgId: 'default' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({ ok: true, data: {
      groupId: attendanceGroupId, state: 'not_configured', reasonCodes: ['NO_DESIRED_CONFIG'], desired: null,
      drift: { managedSets: [] }, referenceEligibility: null,
    } })
    const queries = db.query.mock.calls.map(([statement]) => String(statement))
    expect(queries.findIndex(sql => sql.includes('attendance_group_managers'))).toBeLessThan(queries.findIndex(sql => sql.includes('SELECT id FROM attendance_groups')))
  })

  it('denies a manager requesting another group before any configuration facts', async () => {
    const otherGroup = '00000000-0000-4000-8000-000000000499'
    const { db, routes } = await createHarness('false')
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rbac = rbacQueryResult(sql, params, false)
      if (rbac !== undefined) return rbac
      const manager = groupManagerProbeResult(sql, params, { userId: 'owner-user-1', groupId: otherGroup, managed: false })
      if (manager !== undefined) return manager
      throw new Error('Read facts outside managed group')
    })
    const res = await invokeRoute(routes, 'GET /api/attendance/groups/:groupId/fixed-schedule/editor', {
      params: { groupId: otherGroup }, user: { id: 'owner-user-1', orgId: 'default' },
    })
    expect(res.statusCode).toBe(403)
    expect(db.transaction).not.toHaveBeenCalled()
  })
})
