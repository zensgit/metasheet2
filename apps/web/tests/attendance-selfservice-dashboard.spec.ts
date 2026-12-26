import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
const handlingMode = vi.hoisted(() => ({ enabled: false }))
// Company-zone display (2026-12-17): pin the device zone so the hero local-time line does not
// depend on the host zone; a test that needs a traveller's device sets it.
const deviceZone = vi.hoisted(() => ({ value: 'Asia/Shanghai' as string | null }))
vi.mock('../src/views/attendance/attendanceCompanyZoneDisplay', async importOriginal => ({
  ...await importOriginal<typeof import('../src/views/attendance/attendanceCompanyZoneDisplay')>(),
  readDeviceTimezone: () => deviceZone.value,
}))
vi.mock('../src/stores/featureFlags', async importOriginal => {
  const original = await importOriginal<typeof import('../src/stores/featureFlags')>()
  return { ...original, useFeatureFlags: () => {
    const flags = original.useFeatureFlags()
    return { ...flags, hasFeature: (key: Parameters<typeof flags.hasFeature>[0]) =>
      key === 'attendanceApprovalCenter' ? handlingMode.enabled : flags.hasFeature(key) }
  } }
})
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, reactive, ref, type App } from 'vue'
import { routeLocationKey, type RouteLocationNormalizedLoaded } from 'vue-router'
import AttendanceApprovalWorkspace from '../src/views/approval/AttendanceApprovalWorkspace.vue'
import AttendanceView from '../src/views/AttendanceView.vue'
import { useLocale } from '../src/composables/useLocale'
import { apiFetch } from '../src/utils/api'
import { ATTENDANCE_RULES_ME_OMIT_HEADERS } from '../src/views/attendance/rulesMeContract'
import { resolveMakeupPunchRequestStatusCopy } from '../src/views/attendance/makeupPunchRequestStatus'
import { attendanceTimezoneErrorMessage } from '../src/views/attendance/attendanceTimezoneError'

function missingDefaultRuleCopy(locale: string): string {
  const copy = attendanceTimezoneErrorMessage(
    'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED',
    (en, zh) => (locale === 'zh-CN' ? zh : en),
  )
  if (!copy) throw new Error('expected fixed copy for ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED')
  return copy
}

function expectMissingDefaultRuleBanner(root: HTMLElement, locale: string): void {
  const copy = missingDefaultRuleCopy(locale)
  const banner = root.querySelector<HTMLElement>('.attendance__status-block')
  expect(banner, 'expected status banner').toBeTruthy()
  expect(banner!.querySelector('.attendance__status--error')?.textContent?.trim()).toBe(copy)
  expect(banner!.textContent).toContain('ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED')
  expect(banner!.textContent).toContain(locale === 'zh-CN' ? '代码:' : 'Code:')
  expect(banner!.querySelector('button')).toBeNull()
  expect(banner!.textContent).not.toContain('PRIVATE_SENTINEL')
  expect(root.textContent).not.toContain('PRIVATE_SENTINEL')
}

const authMockState = vi.hoisted(() => ({
  currentUserId: 'swap-user-a',
  sessionOrgId: '',
  identityPending: null as Promise<string> | null,
  pluginsPending: null as Promise<void> | null,
  // Absent (null) by default, like the rest of this file assumes: no getAccessSnapshot on the auth mock.
  accessSnapshot: null as { isAdmin: boolean; permissions: string[] } | null,
}))

vi.mock('../src/composables/usePlugins', () => ({
  usePlugins: () => ({
    plugins: ref([
      {
        name: 'plugin-attendance',
        status: 'active',
      },
    ]),
    views: ref([]),
    navItems: ref([]),
    loading: ref(false),
    error: ref(null),
    fetchPlugins: vi.fn(() => authMockState.pluginsPending ?? Promise.resolve()),
  }),
}))

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getCurrentUserId: vi.fn(() => authMockState.identityPending ?? Promise.resolve(authMockState.currentUserId)),
    buildAuthHeaders: () => authMockState.sessionOrgId ? { 'x-tenant-id': authMockState.sessionOrgId } : {},
    ...(authMockState.accessSnapshot ? { getAccessSnapshot: () => authMockState.accessSnapshot } : {}),
  }),
}))

vi.mock('../src/utils/api', () => ({
  apiFetch: vi.fn(),
}))

function jsonResponse(status: number, payload: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    clone: () => jsonResponse(status, payload),
    text: async () => JSON.stringify(payload),
    blob: async () => new Blob([JSON.stringify(payload)], { type: 'application/json' }),
  } as unknown as Response
}

// The fixture server follows this legacy suite's fake timer, not production wall time.
function rulesClockFixture(url = '') {
  const resolvedAt = new Date().toISOString()
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US-u-ca-iso8601-nu-latn', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(resolvedAt)).map(part => [part.type, part.value]))
  const currentLocalDate = parts.year + '-' + parts.month + '-' + parts.day
  return {
    resolvedAt,
    resolvedForDate: new URL(url || '/api/attendance/rules/me', 'http://fixture.invalid').searchParams.get('asOf')
      ?? currentLocalDate,
    attendanceTimeContext: {
      resolvedForInstant: resolvedAt,
      effectiveTimezone: 'Asia/Shanghai',
      timezoneSource: 'system_default',
      mode: 'default_only',
      policyVersion: 0,
      referenceId: 'fixture-current-time-context',
      version: 1,
      currentLocalDate,
      nextEffectiveBoundary: null,
    },
  }
}

function requestTimezoneFixture(url: string) {
  const workDate = new URL(url, 'http://fixture.invalid').searchParams.get('workDate') ?? ''
  return jsonResponse(200, {
    ok: true,
    data: {
      orgId: authMockState.sessionOrgId,
      userId: authMockState.currentUserId,
      workDate,
      timezone: 'Asia/Shanghai',
      contextFingerprint: 'c'.repeat(64),
      frozen: false,
      referenceId: null,
      provenance: null,
      window: { startAt: workDate + 'T01:00:00.000Z', endAt: workDate + 'T10:00:00.000Z' },
      rule: { workStartTime: '09:00', workEndTime: '18:00' },
      isWorkingDay: true,
    },
  })
}

async function flushUi(cycles = 16): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function findButton(container: HTMLElement, label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === label
  )
  expect(button, `expected button "${label}"`).toBeTruthy()
  return button as HTMLButtonElement
}

function findAnomalyCreateRequestButton(container: HTMLElement): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('.attendance__table-actions button')).find(
    candidate => candidate.textContent?.trim() === 'Create request',
  )
  expect(button, 'expected anomaly-row Create request button').toBeTruthy()
  return button as HTMLButtonElement
}

const DEFAULT_OVERVIEW_ANOMALY = {
  recordId: 'record-today',
  workDate: '2026-04-15',
  status: 'late_early',
  isWorkday: true,
  firstInAt: '2026-04-15T09:18:00+08:00',
  lastOutAt: '2026-04-15T17:42:00+08:00',
  workMinutes: 444,
  lateMinutes: 18,
  earlyLeaveMinutes: 18,
  warnings: ['missing punch review'],
  state: 'open',
  request: null,
  suggestedRequestType: 'missed_check_in',
}

function installOverviewMock(options?: { anomalyItems?: Array<Record<string, unknown>> }): void {
  vi.mocked(apiFetch).mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input.url

    if (url.includes('/api/attendance/summary?')) {
      return jsonResponse(200, {
        ok: true,
        data: {
          total_days: 10,
          total_minutes: 4320,
          total_late_minutes: 32,
          total_early_leave_minutes: 18,
          normal_days: 4,
          late_days: 1,
          early_leave_days: 0,
          late_early_days: 2,
          partial_days: 1,
          absent_days: 0,
          adjusted_days: 1,
          off_days: 2,
          leave_minutes: 480,
          overtime_minutes: 120,
        },
      })
    }
    if (url.includes('/api/attendance/records?')) {
      return jsonResponse(200, {
        ok: true,
        data: {
          items: [
            {
              id: 'record-today',
              work_date: '2026-04-15',
              first_in_at: '2026-04-15T09:18:00+08:00',
              last_out_at: '2026-04-15T17:42:00+08:00',
              work_minutes: 444,
              late_minutes: 18,
              early_leave_minutes: 18,
              status: 'late_early',
              approvedPunchCorrections: [
                { requestId: 'checkout-correction', requestType: 'missed_check_out', requestedInAt: null, requestedOutAt: '2026-04-15T17:42:00+08:00' },
              ],
              meta: { manual_result_edit: { auditId: 'legacy-edit' } },
              workday_context: { timezone: 'Asia/Shanghai' },
            },
            {
              id: 'record-yesterday',
              work_date: '2026-04-14',
              first_in_at: '2026-04-14T09:00:00+08:00',
              last_out_at: '2026-04-14T18:06:00+08:00',
              work_minutes: 486,
              late_minutes: 0,
              early_leave_minutes: 0,
              status: 'adjusted',
              meta: {},
              workday_context: { timezone: 'Asia/Shanghai' },
            },
          ],
          total: 2,
        },
      })
    }
    if (url.endsWith(`/api/attendance/requests/request-focused?orgId=${encodeURIComponent(authMockState.sessionOrgId)}`)) {
      return jsonResponse(200, {
        ok: true,
        data: {
          approvalCursor: { version: 4, node: 'attendance_request_step_0' },
          request: {
            id: 'request-focused',
            work_date: '2026-04-16',
            request_type: 'time_correction',
            requested_in_at: '2026-04-16T09:05:00+08:00',
            requested_out_at: '2026-04-16T18:02:00+08:00',
            reason: 'Approval-center pending item',
            status: 'pending',
            metadata: {},
          },
        },
      })
    }
    if (url.endsWith(`/api/attendance/requests/request-missing?orgId=${encodeURIComponent(authMockState.sessionOrgId)}`)) {
      return jsonResponse(404, {
        ok: false,
        error: { message: 'Focused request is no longer available.' },
      })
    }
    if (url.includes('/api/attendance/requests?')) {
      return jsonResponse(200, {
        ok: true,
        data: {
          items: [
            {
              id: 'request-pending',
              work_date: '2026-04-15',
              request_type: 'leave',
              requested_in_at: '2026-04-15T09:00:00+08:00',
              requested_out_at: '2026-04-15T18:00:00+08:00',
              reason: 'Family medical appointment',
              status: 'pending',
              metadata: { minutes: 480 },
            },
            {
              id: 'request-approved',
              work_date: '2026-04-10',
              request_type: 'overtime',
              requested_in_at: '2026-04-10T18:30:00+08:00',
              requested_out_at: '2026-04-10T21:30:00+08:00',
              status: 'approved',
              // Older row shape: no metadata.resolution, so the decision time falls back to the column.
              resolved_at: '2026-04-11T12:00:00.000Z',
              metadata: { minutes: 180 },
            },
            {
              id: 'request-rejected',
              work_date: '2026-04-09',
              request_type: 'missed_check_in',
              requested_in_at: '2026-04-09T09:00:00+08:00',
              requested_out_at: null,
              reason: 'Forgot to check in at the lobby kiosk',
              status: 'rejected',
              // Deliberately different from resolution.resolvedAt: the list must show the decision
              // instant from metadata.resolution, not this column.
              resolved_at: '2026-04-20T12:00:00.000Z',
              metadata: {
                resolution: {
                  action: 'reject',
                  status: 'rejected',
                  comment: 'Please attach lobby access evidence.',
                  resolvedAt: '2026-04-09T12:00:00.000Z',
                },
              },
            },
          ],
        },
      })
    }
    if (url.includes('/api/attendance/anomalies?')) {
      return jsonResponse(200, {
        ok: true,
        data: {
          items: options?.anomalyItems ?? [DEFAULT_OVERVIEW_ANOMALY],
        },
      })
    }
    if (url.includes('/api/attendance/reports/requests?')) {
      return jsonResponse(200, { ok: true, data: { items: [] } })
    }
    if (url.includes('/api/attendance/effective-calendar?')) {
      return jsonResponse(200, {
        ok: true,
        data: {
          mode: 'userId',
          from: '2026-03-30',
          to: '2026-05-03',
          timezone: 'Asia/Shanghai',
          items: [
            {
              date: '2026-04-05',
              base: { isWorkingDay: false, source: 'national', name: '清明节-1', holidayId: 'h_qm', dayIndex: 1 },
              effective: { isWorkingDay: false, source: 'national', label: '清明节-1' },
              layers: [{ kind: 'holiday', source: 'national', isWorkingDay: false, label: '清明节-1' }],
              overlays: [],
            },
            {
              date: '2026-04-10',
              base: { isWorkingDay: true, source: 'rule' },
              effective: { isWorkingDay: true, source: 'rule' },
              layers: [{ kind: 'base_rule', source: 'rule', isWorkingDay: true }],
              overlays: [
                { kind: 'overtime', source: 'attendance_requests', requestType: 'overtime', minutes: 180, status: 'approved', refId: 'request-approved' },
              ],
            },
          ],
        },
      })
    }
    if (url.includes('/api/attendance/holidays?')) {
      return jsonResponse(200, { ok: true, data: { items: [] } })
    }
    if (url.includes('/api/attendance/settings')) {
      return jsonResponse(200, { ok: true, data: {} })
    }
    if (url.includes('/api/attendance/employee-quick-action-icons')) {
      return jsonResponse(200, {
        ok: true,
        data: { makeup: 'clock-plus', leave: 'calendar', overtime: 'moon', swap: 'swap' },
      })
    }
    if (url.includes('/api/attendance/timezone-context/me?')) {
      return requestTimezoneFixture(url)
    }
    if (url.includes('/api/attendance/rules/me')) {
      return jsonResponse(200, {
        ok: true,
        data: {
          userId: 'swap-user-a',
          orgId: 'default',
          ...rulesClockFixture(url),
          assignment: {
            attendanceGroups: [{ id: 'group-a', name: 'Shanghai Store A', attendanceType: 'scheduled_shift' }],
            scheduleGroups: [{ id: 'schedule-a', name: 'Morning rotation', effectiveFrom: '2026-04-01', effectiveTo: null }],
          },
          runtimeRule: {
            name: 'Morning rule',
            timezone: 'Asia/Shanghai',
            workStartTime: '09:00',
            workEndTime: '18:00',
            workingDays: [1, 2, 3, 4, 5],
            lateGraceMinutes: 5,
            earlyGraceMinutes: 5,
            severeLateThresholdMinutes: 30,
            absenceLateThresholdMinutes: 60,
            geofence: 'raw-geofence-secret',
          },
          configuredGroupRule: { groupId: 'group-a', ruleSetId: 'rule-set-a', enforcement: 'not_user_calc_chain' },
          punchPolicy: {
            source: 'org_settings',
            unscheduledMode: 'block',
            outdoorApprovalRequired: true,
            outdoorNoteRequired: true,
            approvalFlowId: 'approval-flow-secret',
            geofence: { latitude: 31.2304, longitude: 121.4737 },
            wifiAllowlist: ['wifi-secret'],
            integrationConfig: { webhookToken: 'integration-secret' },
            merge: { internalWinsOnIn: true, externalWinsOnOut: true },
          },
          warnings: [{ code: 'GROUP_RULE_SET_PREVIEW_DIVERGENCE' }],
        },
      })
    }
    if (url.includes('/api/attendance/rules/default')) {
      return jsonResponse(200, { ok: true, data: {} })
    }
    if (url.includes('/api/attendance/rule-templates')) {
      return jsonResponse(200, { ok: true, data: { system: [], library: [], versions: [] } })
    }
    if (url.includes('/api/attendance/leave-types')) {
      return jsonResponse(200, { ok: true, data: { items: [{ id: 'leave-annual', name: 'Annual Leave' }] } })
    }
    if (url.includes('/api/attendance/overtime-rules')) {
      return jsonResponse(200, { ok: true, data: { items: [{ id: 'ot-default', name: 'Standard Overtime' }] } })
    }
    if (
      url.includes('/api/attendance/requests/request-focused/approve')
      || url.includes('/api/attendance/requests/request-focused/reject')
    ) {
      return jsonResponse(200, { ok: true, data: { requestId: 'request-focused', status: 'approved' } })
    }

    return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
  })
}

function installZeroStateMock(): void {
  vi.mocked(apiFetch).mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input.url

    if (url.includes('/api/attendance/summary?')) {
      return jsonResponse(200, {
        ok: true,
        data: {
          total_days: 0,
          total_minutes: 0,
          total_late_minutes: 0,
          total_early_leave_minutes: 0,
          normal_days: 0,
          late_days: 0,
          early_leave_days: 0,
          late_early_days: 0,
          partial_days: 0,
          absent_days: 0,
          adjusted_days: 0,
          off_days: 0,
          leave_minutes: 0,
          overtime_minutes: 0,
        },
      })
    }
    if (url.includes('/api/attendance/records?')) {
      return jsonResponse(200, {
        ok: true,
        data: {
          items: [],
          total: 0,
        },
      })
    }
    if (url.includes('/api/attendance/requests?')) {
      return jsonResponse(200, {
        ok: true,
        data: {
          items: [],
        },
      })
    }
    if (url.includes('/api/attendance/anomalies?')) {
      return jsonResponse(200, {
        ok: true,
        data: {
          items: [],
        },
      })
    }
    if (url.includes('/api/attendance/reports/requests?')) {
      return jsonResponse(200, { ok: true, data: { items: [] } })
    }
    if (url.includes('/api/attendance/effective-calendar?')) {
      return jsonResponse(200, {
        ok: true,
        data: {
          mode: 'userId',
          from: '2026-03-30',
          to: '2026-05-03',
          timezone: 'Asia/Shanghai',
          items: [],
        },
      })
    }
    if (url.includes('/api/attendance/holidays?')) {
      return jsonResponse(200, { ok: true, data: { items: [] } })
    }
    if (url.includes('/api/attendance/settings')) {
      return jsonResponse(200, { ok: true, data: {} })
    }
    if (url.includes('/api/attendance/employee-quick-action-icons')) {
      return jsonResponse(200, {
        ok: true,
        data: { makeup: 'clock-plus', leave: 'calendar', overtime: 'moon', swap: 'swap' },
      })
    }
    if (url.includes('/api/attendance/rules/me')) {
      return jsonResponse(200, {
        ok: true,
        data: {
          userId: 'swap-user-a',
          orgId: 'default',
          ...rulesClockFixture(url),
          assignment: { attendanceGroups: [], scheduleGroups: [] },
          runtimeRule: { timezone: 'Asia/Shanghai' },
          punchPolicy: { unscheduledMode: 'allow', outdoorApprovalRequired: false, merge: {} },
          warnings: [{ code: 'NO_ATTENDANCE_GROUP' }, { code: 'DEFAULT_RULE_FALLBACK' }],
        },
      })
    }
    if (url.includes('/api/attendance/rules/default')) {
      return jsonResponse(200, { ok: true, data: {} })
    }
    if (url.includes('/api/attendance/rule-templates')) {
      return jsonResponse(200, { ok: true, data: { system: [], library: [], versions: [] } })
    }
    if (url.includes('/api/attendance/leave-types')) {
      return jsonResponse(200, { ok: true, data: { items: [] } })
    }
    if (url.includes('/api/attendance/overtime-rules')) {
      return jsonResponse(200, { ok: true, data: { items: [] } })
    }

    return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
  })
}

function installShiftSwapSelfServiceMock(options: { actorUserId?: string } = {}) {
  const defaultImpl = vi.mocked(apiFetch).getMockImplementation()
  const createBodies: unknown[] = []
  const acceptCalls: string[] = []
  const rejectCalls: string[] = []
  const cancelCalls: string[] = []
  const actorUserId = options.actorUserId ?? 'swap-user-a'
  vi.mocked(apiFetch).mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    const method = String((init as RequestInit | undefined)?.method || 'GET').toUpperCase()

    if (url.includes('/api/attendance/assignments?')) {
      return jsonResponse(200, {
        ok: true,
        data: {
          items: [
            {
              assignment: {
                id: 'assignment-generated',
                userId: 'swap-user-a',
                shiftId: 'shift-generated',
                startDate: '2026-04-15',
                endDate: '2026-04-15',
                isActive: true,
                publishStatus: 'published',
                assignmentKind: 'regular',
                producerType: 'attendance_group_fixed_schedule',
                slotIndex: 0,
              },
              shift: { id: 'shift-generated', name: 'Generated', timezone: 'Asia/Shanghai', workStartTime: '09:00', workEndTime: '18:00', lateGraceMinutes: 10, earlyGraceMinutes: 5, roundingMinutes: 5, workingDays: [1, 2, 3, 4, 5] },
            },
            {
              assignment: {
                id: 'assignment-a',
                userId: 'swap-user-a',
                shiftId: 'shift-a',
                startDate: '2026-04-15',
                endDate: '2026-04-15',
                isActive: true,
                publishStatus: 'published',
                assignmentKind: 'regular',
                producerType: null,
                slotIndex: 0,
              },
              shift: { id: 'shift-a', name: 'Morning', timezone: 'Asia/Shanghai', workStartTime: '09:00', workEndTime: '18:00', lateGraceMinutes: 10, earlyGraceMinutes: 5, roundingMinutes: 5, workingDays: [1, 2, 3, 4, 5] },
            },
            {
              assignment: {
                id: 'assignment-b',
                userId: 'swap-user-b',
                shiftId: 'shift-b',
                startDate: '2026-04-16',
                endDate: '2026-04-16',
                isActive: true,
                publishStatus: 'published',
                assignmentKind: 'regular',
                producerType: null,
                slotIndex: 0,
              },
              shift: { id: 'shift-b', name: 'Evening', timezone: 'Asia/Shanghai', workStartTime: '13:00', workEndTime: '22:00', lateGraceMinutes: 10, earlyGraceMinutes: 5, roundingMinutes: 5, workingDays: [1, 2, 3, 4, 5] },
            },
            {
              assignment: {
                id: 'assignment-multi-day',
                userId: 'swap-user-b',
                shiftId: 'shift-multi-day',
                startDate: '2026-04-16',
                endDate: '2026-04-17',
                isActive: true,
                publishStatus: 'published',
                assignmentKind: 'regular',
                producerType: null,
                slotIndex: 0,
              },
              shift: { id: 'shift-multi-day', name: 'Multi-day', timezone: 'Asia/Shanghai', workStartTime: '13:00', workEndTime: '22:00', lateGraceMinutes: 10, earlyGraceMinutes: 5, roundingMinutes: 5, workingDays: [1, 2, 3, 4, 5] },
            },
          ],
          total: 4,
        },
      })
    }

    if (url.includes('/api/attendance/shift-swap-requests?')) {
      return jsonResponse(200, {
        ok: true,
        data: {
          items: [
            {
              requestId: 'swap-request-1',
              requestStatus: 'pending',
              requesterUserId: 'swap-user-a',
              counterpartyUserId: 'swap-user-b',
              counterpartyStatus: 'pending',
              requesterAssignmentId: 'assignment-a',
              counterpartyAssignmentId: 'assignment-b',
              requesterWorkDate: '2026-04-15',
              counterpartyWorkDate: '2026-04-16',
            },
          ].filter(item => item.requesterUserId === actorUserId || item.counterpartyUserId === actorUserId),
          total: actorUserId === 'swap-user-a' || actorUserId === 'swap-user-b' ? 1 : 0,
        },
      })
    }

    if (url.endsWith('/api/attendance/shift-swap-requests') && method === 'POST') {
      createBodies.push(JSON.parse(String((init as RequestInit | undefined)?.body || '{}')))
      return jsonResponse(201, {
        ok: true,
        data: {
          request: { id: 'swap-request-1', request_type: 'shift_swap', status: 'pending', work_date: '2026-04-15', metadata: {} },
          shiftSwap: { requestId: 'swap-request-1', counterpartyStatus: 'pending' },
        },
      })
    }

    if (url.endsWith('/api/attendance/shift-swap-requests/swap-request-1/accept') && method === 'POST') {
      acceptCalls.push(url)
      return jsonResponse(200, {
        ok: true,
        data: {
          shiftSwap: {
            requestId: 'swap-request-1',
            requestStatus: 'pending',
            requesterUserId: 'swap-user-a',
            counterpartyUserId: 'swap-user-b',
            counterpartyStatus: 'accepted',
          },
        },
      })
    }

    if (url.endsWith('/api/attendance/shift-swap-requests/swap-request-1/reject') && method === 'POST') {
      rejectCalls.push(url)
      return jsonResponse(200, {
        ok: true,
        data: {
          shiftSwap: {
            requestId: 'swap-request-1',
            requestStatus: 'rejected',
            requesterUserId: 'swap-user-a',
            counterpartyUserId: 'swap-user-b',
            counterpartyStatus: 'rejected',
          },
        },
      })
    }

    if (url.endsWith('/api/attendance/shift-swap-requests/swap-request-1/cancel') && method === 'POST') {
      cancelCalls.push(url)
      return jsonResponse(200, {
        ok: true,
        data: {
          shiftSwap: {
            requestId: 'swap-request-1',
            requestStatus: 'cancelled',
            requesterUserId: 'swap-user-a',
            counterpartyUserId: 'swap-user-b',
            counterpartyStatus: 'pending',
          },
        },
      })
    }

    if (defaultImpl) return defaultImpl(input, init)
    return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
  })

  return { createBodies, acceptCalls, rejectCalls, cancelCalls }
}

// MP-5: wrap the default overview mock so POST /api/attendance/requests returns a
// makeup-punch policy rejection (and capture each POST body). `succeedAfter`
// lets a retry succeed after N rejections (used by the attachment-retry test).
function installMakeupRejectMock(options: { code: string; status?: number; succeedAfter?: number }) {
  const defaultImpl = vi.mocked(apiFetch).getMockImplementation()
  const createBodies: Array<Record<string, unknown>> = []
  vi.mocked(apiFetch).mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    const method = String((init as RequestInit | undefined)?.method || 'GET').toUpperCase()
    if (url.endsWith('/api/attendance/requests') && method === 'POST') {
      createBodies.push(JSON.parse(String((init as RequestInit | undefined)?.body || '{}')))
      if (options.succeedAfter !== undefined && createBodies.length > options.succeedAfter) {
        return jsonResponse(200, { ok: true, data: { request: { id: 'req-new', status: 'pending' } } })
      }
      return jsonResponse(options.status ?? 422, {
        ok: false,
        error: { code: options.code, message: options.code },
      })
    }
    if (defaultImpl) return defaultImpl(input, init)
    return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
  })
  return { createBodies }
}

function latestRequestPostBody(): Record<string, unknown> | undefined {
  const call = [...vi.mocked(apiFetch).mock.calls].reverse().find(([url, init]) =>
    String(url).endsWith('/api/attendance/requests')
    && String((init as RequestInit | undefined)?.method || 'GET').toUpperCase() === 'POST',
  )
  if (!call) return undefined
  return JSON.parse(String((call[1] as RequestInit | undefined)?.body || '{}')) as Record<string, unknown>
}

function installHistoricalOnlyRecords(
  record: Record<string, unknown>,
  anomalyItems?: Array<Record<string, unknown>>,
): void {
  const baseImpl = vi.mocked(apiFetch).getMockImplementation()
  vi.mocked(apiFetch).mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    if (url.includes('/api/attendance/records?')) {
      return jsonResponse(200, { ok: true, data: { items: [record], total: 1 } })
    }
    if (anomalyItems && url.includes('/api/attendance/anomalies?')) {
      return jsonResponse(200, { ok: true, data: { items: anomalyItems } })
    }
    if (url.includes('/api/attendance/leave-types')) {
      return jsonResponse(200, {
        ok: true,
        data: { items: [{ id: 'leave-annual', name: 'Annual Leave', defaultMinutesPerDay: 480 }] },
      })
    }
    if (!baseImpl) return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
    return baseImpl(input, init)
  })
}

function setFormValue(root: HTMLElement, selector: string, value: string): void {
  const el = root.querySelector<HTMLInputElement | HTMLSelectElement>(selector)
  expect(el, `expected ${selector}`).toBeTruthy()
  el!.value = value
  el!.dispatchEvent(new Event(el!.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
}

function requestPostCount(): number {
  return vi.mocked(apiFetch).mock.calls.filter(([url, init]) =>
    String(url).endsWith('/api/attendance/requests')
    && String((init as RequestInit | undefined)?.method || 'GET').toUpperCase() === 'POST',
  ).length
}

function requestListGetCount(): number {
  return vi.mocked(apiFetch).mock.calls.filter(([url]) =>
    typeof url === 'string' && url.includes('/api/attendance/requests?'),
  ).length
}

function settingsFetchCount(): number {
  return vi.mocked(apiFetch).mock.calls.filter(([url]) =>
    typeof url === 'string' && url.includes('/api/attendance/settings'),
  ).length
}

describe('MP-5 makeup-punch request status copy (pure)', () => {
  const tr = (en: string) => en

  it('maps all seven MAKEUP_PUNCH_* codes with correct message/action', () => {
    const quota = resolveMakeupPunchRequestStatusCopy('MAKEUP_PUNCH_QUOTA_EXCEEDED', tr)
    expect(quota?.message).toBe('Makeup-punch quota for this cycle has been used.')
    expect(quota?.action).toBe('reload-requests')

    const window = resolveMakeupPunchRequestStatusCopy('MAKEUP_PUNCH_WINDOW_EXPIRED', tr)
    expect(window?.message).toContain('outside the allowed makeup-punch window')
    expect(window?.action).toBeUndefined()

    const future = resolveMakeupPunchRequestStatusCopy('MAKEUP_PUNCH_FUTURE_DATE_UNSUPPORTED', tr)
    expect(future?.message).toContain('Future work dates cannot be submitted')
    expect(future?.action).toBeUndefined()

    const type = resolveMakeupPunchRequestStatusCopy('MAKEUP_PUNCH_TYPE_NOT_ALLOWED', tr)
    expect(type?.message).toContain('not eligible under the current makeup-punch policy')
    expect(type?.action).toBeUndefined()
    // Must not claim an anomaly definitely does not exist.
    expect(String(type?.hint)).not.toMatch(/no anomaly (exists|is present|was found)/i)
    expect(String(type?.hint)).toContain('anomaly quick action if available')

    const reason = resolveMakeupPunchRequestStatusCopy('MAKEUP_PUNCH_REASON_REQUIRED', tr)
    expect(reason?.message).toContain('A reason is required')
    expect(reason?.action).toBe('retry-submit-request')

    const attachment = resolveMakeupPunchRequestStatusCopy('MAKEUP_PUNCH_ATTACHMENT_REQUIRED', tr)
    expect(attachment?.message).toContain('An attachment is required')
    expect(attachment?.action).toBe('retry-submit-request')

    // CROSS_USER is PUT-only: covered by the pure mapper, never a faked POST.
    const crossUser = resolveMakeupPunchRequestStatusCopy('MAKEUP_PUNCH_CROSS_USER_FORBIDDEN', tr)
    expect(crossUser?.message).toContain('cannot be edited for another user')
    expect(crossUser?.action).toBeUndefined()
  })

  it('returns null for non-makeup codes', () => {
    expect(resolveMakeupPunchRequestStatusCopy('PUNCH_TOO_SOON', tr)).toBeNull()
    expect(resolveMakeupPunchRequestStatusCopy('FORBIDDEN', tr)).toBeNull()
    expect(resolveMakeupPunchRequestStatusCopy('', tr)).toBeNull()
  })

  it('renders Chinese copy when tr picks the zh string', () => {
    const zh = (_en: string, zhText: string) => zhText
    const quota = resolveMakeupPunchRequestStatusCopy('MAKEUP_PUNCH_QUOTA_EXCEEDED', zh)
    expect(quota?.message).toContain('补卡')
  })
})

describe('Attendance self-service dashboard', () => {
  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null
  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView

  beforeEach(() => {
    handlingMode.enabled = false
    deviceZone.value = 'Asia/Shanghai'
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-04-15T08:00:00Z'))
    // Legacy midnight fixtures advance both server sample and monotonic time with the fake timer.
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now())
    authMockState.currentUserId = 'swap-user-a'
    authMockState.sessionOrgId = 'default'
    authMockState.identityPending = null
    authMockState.pluginsPending = null
    authMockState.accessSnapshot = null
    HTMLElement.prototype.scrollIntoView = vi.fn()
    window.localStorage.clear()
    window.localStorage.setItem('metasheet_locale', 'en')
    useLocale().setLocale('en')
    window.history.replaceState({}, '', '/attendance')
    installOverviewMock()
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    HTMLElement.prototype.scrollIntoView = originalScrollIntoView
    useLocale().setLocale('en')
    vi.restoreAllMocks()
    vi.useRealTimers()
    app = null
    container = null
  })

  it('rules/me is called with the COMPLETE SR-1 forbidden-header omit set (human-tail finding 2026-08-19)', async () => {
    // The server rejects subject-override headers on PRESENCE (index.cjs
    // ATTENDANCE_RULES_ME_FORBIDDEN_HEADER_KEYS, 7 keys); authHeaders() injects
    // x-tenant-id globally, so the call site MUST pass omitHeaders with the full set —
    // a partial copy leaves the 400 banner reachable for the missed hint type, and
    // reverting the fix left every required check green until this leg existed
    // (#5012 gate P2-1).
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const rulesCalls = vi.mocked(apiFetch).mock.calls.filter(([input]) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      return url.includes('/api/attendance/rules/me')
    })
    expect(rulesCalls.length).toBeGreaterThan(0)
    for (const [, init] of rulesCalls) {
      const omitted = (init as { omitHeaders?: readonly string[] } | undefined)?.omitHeaders ?? []
      expect([...omitted].sort()).toEqual([...ATTENDANCE_RULES_ME_OMIT_HEADERS].sort())
    }
  })


  /** The zone sentence of the overview card with this heading. */
  function cardZoneHint(title: string): string | undefined {
    const card = Array.from(container!.querySelectorAll('.attendance__card')).find(node => node.querySelector('h3')?.textContent?.trim() === title)
    return card?.querySelector('small.attendance__field-hint')?.textContent?.trim()
  }
  /** The zone sentence above the recent-requests list, the one overview list with clock times. */
  function requestsZoneHint(): string | undefined {
    return container!.querySelector('.attendance__requests [data-attendance-requests-zone-hint]')?.textContent?.trim()
  }

  it('renders self-service cards with status, request summaries, quick actions, and status guide', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    expect(container?.querySelector('[data-selfservice-card="status"]')?.textContent).toContain('Late + Early')
    expect(container?.querySelector('[data-attendance-adjustment]')?.textContent).toContain('Approved requests (Missed check-out)')
    expect(container?.querySelector('[data-attendance-adjustment]')?.textContent).toContain('Administrator edit history')
    expect(container?.querySelector('[data-selfservice-card="status"]')?.textContent).toContain('Both a late arrival and an early departure')
    // Employee-overview task-first design-lock (RATIFIED 2026-07-21) §4.2: ONE
    // canonical attention item replaces the old focus-list + primary-action
    // "two competing copies" (data-selfservice-focus-list / -primary-action).
    expect(container?.querySelector('[data-attendance-overview-attention]')?.textContent).toContain('Resolve anomaly reminders')
    expect(container?.querySelector('[data-attendance-overview-attention]')?.getAttribute('data-attendance-overview-attention-key')).toBe('anomaly')
    expect(container?.querySelector('[data-selfservice-card="requests"]')?.textContent).toContain('Pending · 1')
    expect(container?.querySelector('[data-selfservice-card="requests"]')?.textContent).toContain('Approved · 1')
    expect(container?.querySelector('[data-selfservice-card="requests"]')?.textContent).toContain('Rejected · 1')
    expect(container?.querySelector('[data-selfservice-request-followup]')?.textContent).toContain('Pending follow-up')
    expect(container?.querySelector('[data-selfservice-card="rules"]')?.textContent).toContain('Shanghai Store A')
    expect(container?.querySelector('[data-selfservice-card="rules"]')?.textContent).toContain('Morning rotation')
    expect(container?.querySelector('[data-selfservice-card="rules"]')?.textContent).toContain('09:00-18:00 · +08:00 · Asia/Shanghai')
    // One sentence per card: the cards that count days say so, only the list of times says "below".
    for (const title of ['Summary', 'Calendar', 'Anomalies']) {
      expect(cardZoneHint(title), title).toBe('Counted in the company timezone: +08:00 · Asia/Shanghai')
    }
    expect(requestsZoneHint()).toBe('Times below are in the company timezone: +08:00 · Asia/Shanghai')
    expect(container?.textContent?.match(/Times below are in the company timezone/g)).toHaveLength(1)
    expect(container?.textContent).not.toContain('Summary timezone context')
    expect(container?.textContent).not.toContain('Calendar timezone context')
    expect(container?.textContent).toContain('Request timezone context: +08:00 · Asia/Shanghai')
    expect(container?.querySelector('[data-selfservice-card="rules"]')?.textContent).toContain('Mon, Tue, Wed, Thu, Fri')
    expect(container?.querySelector('[data-selfservice-card="rules"]')?.textContent).toContain('Late 5m / Early 5m')
    expect(container?.querySelector('[data-selfservice-card="rules"]')?.textContent).toContain('Severe 30m / Absence 60m')
    expect(container?.querySelector('[data-selfservice-rules-warnings]')?.textContent).toContain('Group rule is preview-only')
    const rulesCard = container?.querySelector('[data-selfservice-card="rules"]')?.textContent ?? ''
    expect(rulesCard).not.toContain('raw-geofence-secret')
    expect(rulesCard).not.toContain('approvalFlowId')
    expect(rulesCard).not.toContain('approval-flow-secret')
    expect(rulesCard).not.toContain('wifi-secret')
    expect(rulesCard).not.toContain('integration-secret')
    expect(container?.querySelector('[data-selfservice-action="missing-punch"]')).toBeTruthy()
    expect(container?.querySelector('[data-selfservice-action="leave"]')).toBeTruthy()
    expect(container?.querySelector('[data-selfservice-card="actions"] [data-selfservice-action="overtime"]')).toBeTruthy()
    expect(container?.querySelector('[data-selfservice-card="actions"] [data-selfservice-action="shift-swap"]')).toBeTruthy()
    expect(container?.querySelector('[data-selfservice-card="actions"]')?.textContent).toContain('Makeup punch')
    expect(container?.querySelector('[data-selfservice-card="actions"]')?.textContent).toContain('Overtime')
    expect(container?.querySelector('[data-selfservice-card="actions"]')?.textContent).toContain('Shift swap')
    expect(container?.querySelector('[data-selfservice-card="actions"]')?.textContent).not.toContain('Fix missing punch')
    const tileIcons = container!.querySelectorAll('.attendance-ew__tile-icon')
    expect(tileIcons).toHaveLength(4)
    for (const icon of tileIcons) {
      expect(icon.textContent?.trim(), 'tiles use filled pictograms, not 补/假/加/换 glyphs').toBe('')
    }
    expect(container?.querySelector('[data-selfservice-card="guide"]')?.textContent).toContain('Adjusted')
    expect(container?.querySelector('[data-selfservice-card="guide"]')?.textContent).toContain('manual correction')
  })

  it('renders report context and punch instants in the resolved record timezone', async () => {
    app = createApp(AttendanceView, { mode: 'reports' })
    app.mount(container!)
    await flushUi(12)

    expect(container!.textContent).toContain('Counted in the company timezone: +08:00 · Asia/Shanghai')
    expect(container!.querySelector('[data-attendance-records-zone-hint]')?.textContent)
      .toMatch(/Times below are in the company timezone: \+08:00 · Asia\/Shanghai\s+·/)
    expect(container!.querySelector('[data-attendance-record-zone]')).toBeNull()
    expect(container!.textContent).toContain('09:18')
    expect(container!.textContent).not.toContain('9:18:00 AM')
    expect(container!.textContent).not.toContain('1:18:00 AM')
  })

  it('does not substitute another record or the current rule when one report row lacks historical timezone evidence', async () => {
    const defaultImpl = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/punch/events?')) {
        const workDate = url.includes('from=2026-04-15') ? '2026-04-15' : '2026-04-14'
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [{
              id: `event-${workDate}`,
              userId: 'swap-user-a',
              workDate,
              eventType: 'check_in',
              occurredAt: workDate === '2026-04-15'
                ? '2026-04-15T01:18:00.000Z'
                : '2026-04-14T00:34:00.000Z',
              source: 'terminal',
              timezone: null,
            }],
          },
        })
      }
      if (url.includes('/api/attendance/records?')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'record-with-timezone',
                work_date: '2026-04-15',
                first_in_at: '2026-04-15T01:18:00.000Z',
                last_out_at: '2026-04-15T09:42:00.000Z',
                work_minutes: 504,
                late_minutes: 0,
                early_leave_minutes: 0,
                status: 'normal',
                meta: {},
                workday_context: { timezone: 'Asia/Shanghai' },
              },
              {
                id: 'record-without-timezone',
                work_date: '2026-04-14',
                first_in_at: '2026-04-14T00:34:00.000Z',
                last_out_at: '2026-04-14T08:56:00.000Z',
                work_minutes: 502,
                late_minutes: 0,
                early_leave_minutes: 0,
                status: 'normal',
                meta: {},
                workday_context: null,
                approvedPunchCorrections: [{
                  requestId: 'correction-without-zone', requestType: 'missed_check_in',
                  requestedInAt: '2026-04-14T00:34:00.000Z', requestedOutAt: null,
                }],
              },
            ],
            total: 2,
            reportFields: [
              { code: 'work_date', name: 'Date', sortOrder: 1000 },
              { code: 'punch_times', name: 'Punch times', sortOrder: 2000 },
            ],
          },
        })
      }
      return defaultImpl(input, init)
    })

    app = createApp(AttendanceView, { mode: 'reports' })
    app.mount(container!)
    await flushUi(12)

    // The page knows the company zone (Asia/Shanghai here), yet it never stands in for a missing one.
    expect(vi.mocked(apiFetch).mock.calls.map(([input]) => String(input)).filter(url => url.includes('/api/attendance/rules/me')))
      .toEqual(['/api/attendance/rules/me'])
    expect(container!.textContent).toContain('Some report record timezones are unavailable')
    const recordRows = container!.querySelectorAll('[data-report-card="records"] tbody > tr')
    expect(recordRows).toHaveLength(2)
    expect(recordRows[0]?.textContent).toContain('09:18')
    expect(recordRows[0]?.textContent).not.toContain('9:18:00 AM')
    expect(recordRows[1]?.textContent).toContain('--')
    expect(recordRows[1]?.textContent).not.toContain('8:34:00 AM')

    const detailsButtons = Array.from(container!.querySelectorAll<HTMLButtonElement>('[data-report-card="records"] button'))
      .filter(button => button.textContent?.trim() === 'Details')
    expect(detailsButtons).toHaveLength(2)
    detailsButtons[0]!.click()
    await flushUi()
    expect(container!.querySelector('.attendance__timeline-item')?.textContent).toContain('9:18:00 AM')

    findButton(container!, 'Hide').click()
    await flushUi()
    const remainingDetails = Array.from(container!.querySelectorAll<HTMLButtonElement>('[data-report-card="records"] button'))
      .filter(button => button.textContent?.trim() === 'Details')
    remainingDetails[1]!.click()
    await flushUi()
    const missingTimezoneTimeline = container!.querySelector('.attendance__timeline-item')?.textContent ?? ''
    expect(missingTimezoneTimeline).toContain('--')
    expect(missingTimezoneTimeline).not.toContain('8:34:00 AM')
    const correction = container!.querySelector('.attendance__record-adjustments')!.textContent
    expect(correction).toMatch(/Check-in --.*Check-out --/)
    expect(correction).toContain('Requested check-in --')
  })

  describe('report records and today\'s punches: a stored day keeps its own zone', () => {
    const tokyoDay = {
      id: 'record-tokyo', work_date: '2026-04-15', first_in_at: '2026-04-15T01:18:00.000Z', last_out_at: '2026-04-15T09:42:00.000Z',
      work_minutes: 504, late_minutes: 0, early_leave_minutes: 0, status: 'adjusted', meta: {}, workday_context: { timezone: 'Asia/Tokyo' },
      approvedPunchCorrections: [{ requestId: 'correction-tokyo', requestType: 'missed_check_in', requestedInAt: '2026-04-15T01:00:00.000Z', requestedOutAt: null }],
    }
    const day = (work_date: string, timezone: string, first_in_at: string, last_out_at: string | null) => ({
      ...tokyoDay, id: `record-${work_date}`, work_date, first_in_at, last_out_at, status: 'normal',
      workday_context: { timezone }, approvedPunchCorrections: [],
    })
    const companyRules = (zone: string, orgId = 'default') => jsonResponse(200, { ok: true, data: {
      userId: 'swap-user-a', orgId, ...rulesClockFixture(),
      attendanceTimeContext: {
        ...rulesClockFixture().attendanceTimeContext, effectiveTimezone: zone,
        currentLocalDate: new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date()),
      },
    } })

    function installRecords(items: unknown[], zoneRead?: () => Promise<Response>, eventZone = 'Asia/Shanghai') {
      const base = vi.mocked(apiFetch).getMockImplementation()!
      vi.mocked(apiFetch).mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : input.url
        if (zoneRead && url.includes('/api/attendance/rules/me')) return zoneRead()
        if (url.includes('/api/attendance/punch/events?')) {
          return jsonResponse(200, { ok: true, data: { items: [{
            id: 'event-1', userId: 'swap-user-a', workDate: '2026-04-15', eventType: 'check_in',
            occurredAt: '2026-04-15T01:18:00.000Z', source: 'terminal', timezone: eventZone,
          }] } })
        }
        if (url.includes('/api/attendance/records?')) {
          return jsonResponse(200, { ok: true, data: { items, total: items.length, reportFields: [
            { code: 'work_date', name: 'Date', sortOrder: 1000 },
            { code: 'punch_times', name: 'Punch times', sortOrder: 2000 },
          ] } })
        }
        return base(input, init)
      })
    }

    async function mountReports(): Promise<void> {
      app = createApp(AttendanceView, { mode: 'reports' })
      app.mount(container!)
      await flushUi(12)
    }
    const recordRows = () => Array.from(container!.querySelectorAll<HTMLElement>('[data-report-card="records"] tbody > tr'))
    const punchCell = (index: number) => recordRows()[index]!.querySelectorAll<HTMLElement>('td')[1]!
    const zoneLabel = (index: number) => punchCell(index).querySelector('[data-attendance-record-zone]')?.textContent ?? null
    const sentence = () => container!.querySelector('[data-attendance-records-zone-hint]')?.textContent?.replace(/\s+/g, ' ').trim()

    it('labels a day saved in another zone, and only that day', async () => {
      installRecords([tokyoDay, day('2026-04-14', 'Asia/Taipei', '2026-04-14T01:00:00.000Z', '2026-04-14T10:00:00.000Z')])
      await mountReports()
      expect(sentence()).toContain('Times below are in the company timezone: +08:00 · Asia/Shanghai, except where another timezone is shown beside the time')
      expect(punchCell(0).textContent).toContain('10:18 / 18:42')
      expect(zoneLabel(0)).toBe('+09:00 · Asia/Tokyo')
      expect(punchCell(0).title).toBe('4/15/2026, 10:18:00 AM (+09:00 · Asia/Tokyo) / 4/15/2026, 6:42:00 PM (+09:00 · Asia/Tokyo)')
      // Taipei has the company's offset: nothing to mark.
      expect(punchCell(1).textContent).toContain('09:00 / 18:00')
      expect(zoneLabel(1)).toBeNull()

      findButton(container!, 'Details').click()
      await flushUi()
      const detail = container!.querySelector<HTMLElement>('.attendance__table-row--meta')!.textContent!.replace(/\s+/g, ' ')
      expect(detail).toContain('Check-in 4/15/2026, 10:18:00 AM (+09:00 · Asia/Tokyo)')
      expect(detail).toContain('Check-out 4/15/2026, 6:42:00 PM (+09:00 · Asia/Tokyo)')
      expect(detail).toContain('Requested check-in 4/15/2026, 10:00:00 AM (+09:00 · Asia/Tokyo)')
      // The punch was made in Shanghai: the day's zone first, its own reading on the next line.
      expect(container!.querySelector('.attendance__timeline-primary')?.textContent).toContain('4/15/2026, 10:18:00 AM (+09:00 · Asia/Tokyo)')
      expect(container!.querySelector('[data-attendance-punch-zone]')?.textContent?.trim())
        .toBe('Punch zone: 4/15/2026, 9:18:00 AM (+08:00 · Asia/Shanghai)')
      expect(container!.querySelector('[data-report-card="records"]')?.textContent).not.toMatch(/utc|gmt/i)
    })

    it('shows no second punch line when the punch has the day\'s offset, and keeps another place as a note', async () => {
      installRecords([tokyoDay], undefined, 'Asia/Seoul')
      await mountReports()
      findButton(container!, 'Details').click()
      await flushUi()
      expect(container!.querySelector('[data-attendance-punch-zone]')).toBeNull()
      expect(container!.querySelector('.attendance__timeline-item small')?.textContent?.trim()).toBe('terminal · +09:00 · Asia/Seoul')
    })

    it('gives each clock its own offset for a night shift across a clock change', async () => {
      installRecords([
        day('2026-10-31', 'America/New_York', '2026-11-01T03:00:00.000Z', '2026-11-01T11:00:00.000Z'),
        day('2026-07-07', 'America/New_York', '2026-07-07T13:00:00.000Z', '2026-07-07T22:00:00.000Z'),
      ], async () => companyRules('America/New_York'))
      await mountReports()
      expect(sentence()).toMatch(/^Times below are in the company timezone: America\/New_York · 2 of 2/)
      expect(punchCell(0).textContent).toContain('23:00 / 06:00')
      expect(zoneLabel(0)).toBe('-04:00 · America/New_York / -05:00 · America/New_York')
      expect(zoneLabel(1)).toBeNull()
      expect(punchCell(1).title).toBe('7/7/2026, 9:00:00 AM (-04:00 · America/New_York) / 7/7/2026, 6:00:00 PM (-04:00 · America/New_York)')
    })

    it.each([
      ['not set', () => companyRules('UTC'), "The company timezone is not set yet. Times below use each record's attendance timezone."],
      ['never saved', () => jsonResponse(422, { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED' } }),
        "The company timezone is not set yet. Times below use each record's attendance timezone."],
      ['not readable', () => jsonResponse(503, { ok: false }), "The company timezone could not be read. Times below use each record's attendance timezone."],
      ['for another organization', () => companyRules('Asia/Shanghai', 'org-other'), "The company timezone could not be read. Times below use each record's attendance timezone."],
    ])('names the zone on every day when the company zone is %s', async (label, answer, expected) => {
      if (label === 'for another organization') authMockState.sessionOrgId = 'default'
      if (label === 'never saved') {
        // This answer names no organization: it counts for the one the session is in.
        localStorage.setItem('auth_token', 'synthetic-session')
        const base = vi.mocked(apiFetch).getMockImplementation()!
        vi.mocked(apiFetch).mockImplementation(async (input, init) => input === '/api/auth/session-orgs'
          ? jsonResponse(200, { success: true, data: { orgs: ['default'], currentOrgId: 'default' } })
          : base(input, init))
      }
      installRecords([tokyoDay, day('2026-04-14', 'Asia/Shanghai', '2026-04-14T01:00:00.000Z', null)], async () => answer())
      await mountReports()
      expect(sentence()).toContain(expected)
      expect([zoneLabel(0), zoneLabel(1)]).toEqual(['+09:00 · Asia/Tokyo', '+08:00 · Asia/Shanghai'])
      expect(punchCell(0).textContent).toContain('10:18 / 18:42')
    })

    it('shows the day\'s own time at once while the company zone is read, and reads again on reload only after a failure', async () => {
      let release!: (value: Response) => void
      let answer: () => Promise<Response> = () => new Promise(resolve => { release = resolve })
      installRecords([tokyoDay], () => answer())
      await mountReports()
      expect(punchCell(0).textContent).toContain('10:18 / 18:42')
      expect(zoneLabel(0)).toBeNull()
      expect(sentence()).toContain('Records timezone context: +09:00 · Asia/Tokyo')
      release(jsonResponse(503, { ok: false }))
      await flushUi(12)
      expect(sentence()).toContain('could not be read')

      const reads = () => vi.mocked(apiFetch).mock.calls.filter(([url]) => String(url).includes('/api/attendance/rules/me')).length
      const reload = () => container!.querySelector<HTMLButtonElement>('.attendance__filters > button.attendance__btn')!.click()
      answer = async () => companyRules('Asia/Tokyo')
      const before = reads()
      reload()
      await flushUi(12)
      expect(reads()).toBe(before + 1)
      expect(sentence()).toContain('Times below are in the company timezone: +09:00 · Asia/Tokyo')
      expect(container!.textContent).toContain('Counted in the company timezone: +09:00 · Asia/Tokyo')
      reload()
      await flushUi(12)
      expect(reads()).toBe(before + 1)
    })

    it('reads a company zone that failed again on the next page', async () => {
      let answer = () => jsonResponse(503, { ok: false })
      installRecords(Array.from({ length: 21 }, (_, index) => ({ ...tokyoDay, id: `record-${index}` })), async () => answer())
      await mountReports()
      expect(sentence()).toContain('could not be read')
      answer = () => companyRules('Asia/Shanghai')
      container!.querySelector<HTMLButtonElement>('[data-report-card="records"] .attendance__pagination button:last-of-type')!.click()
      await flushUi(12)
      expect(sentence()).toContain('Times below are in the company timezone: +08:00 · Asia/Shanghai')
    })

    it.each([
      ['Asia/Shanghai', 'Times in the company timezone: +08:00 · Asia/Shanghai'],
      ['Asia/Tokyo', 'Records timezone context: +09:00 · Asia/Tokyo'],
    ])('names the company zone in the page message only when no listed day has another (%s)', async (timezone, expected) => {
      installRecords(Array.from({ length: 21 }, (_, index) => ({ ...tokyoDay, id: `record-${index}`, workday_context: { timezone } })))
      await mountReports()
      container!.querySelector<HTMLButtonElement>('[data-report-card="records"] .attendance__pagination button:last-of-type')!.click()
      await flushUi(12)
      expect(container!.querySelector('.attendance__status')?.textContent?.trim()).toBe(`Records page 2/2 loaded. · ${expected}`)
    })

    it.each([
      ['en', 'Asia/Shanghai', 'Counted in the company timezone: +08:00 · Asia/Shanghai · '],
      ['en', 'Asia/Tokyo', 'Records timezone context: +09:00 · Asia/Tokyo · '],
      ['en', 'Mars/Base', 'Records timezone context: '],
      ['zh-CN', 'Asia/Shanghai', '按公司时区 +08:00 · 北京 统计 · '],
      ['zh-CN', 'Asia/Tokyo', '记录时区上下文: +09:00 · 东京 · '],
    ] as const)('names the company zone after a reload only when no listed day has another (%s, %s)', async (locale, timezone, expected) => {
      useLocale().setLocale(locale)
      installRecords([{ ...tokyoDay, workday_context: { timezone } }])
      await mountReports()
      container!.querySelector<HTMLButtonElement>('.attendance__filters > button.attendance__btn')!.click()
      await flushUi(12)
      const message = container!.querySelector('.attendance__status')?.textContent?.trim()
      expect(message).toMatch(locale === 'en' ? /^Reports refreshed/ : /^报表已刷新/)
      expect(message?.split('. · ').at(-1)?.split('。 · ').at(-1)).toContain(expected)
    })

    it('uses the company zone only for the organization in the Org ID box, during the read and after it', async () => {
      let release!: (value: Response) => void
      installRecords([tokyoDay], () => new Promise(resolve => { release = resolve }))
      await mountReports()
      const setOrg = async (value: string) => {
        setFormValue(container!, '#attendance-org-id', value)
        await flushUi(12)
      }
      await setOrg('org-other')
      expect(sentence()).toContain('Records timezone context: +09:00 · Asia/Tokyo')
      release(companyRules('Asia/Tokyo'))
      await flushUi(12)
      expect(sentence()).toContain('The company timezone could not be read.')
      expect(zoneLabel(0)).toBe('+09:00 · Asia/Tokyo')
      await setOrg('default')
      expect(sentence()).toContain('Times below are in the company timezone: +09:00 · Asia/Tokyo')
      expect(zoneLabel(0)).toBeNull()
      await setOrg('org-other')
      expect(sentence()).toContain('The company timezone could not be read.')
      expect(zoneLabel(0)).toBe('+09:00 · Asia/Tokyo')
    })

    describe('for an organization with additional display zones', () => {
      const withZones = async () => {
        const body = await companyRules('Asia/Shanghai').json()
        return jsonResponse(200, { ...body, data: { ...body.data, displayTimezones: ['Asia/Tokyo', 'Europe/London'] } })
      }
      const zoneReads = () => vi.mocked(apiFetch).mock.calls.filter(([url]) => String(url).includes('/api/attendance/rules/me')).length

      it('shows only the company zone and the zone of a day in the reports, from one read', async () => {
        installRecords([tokyoDay], withZones)
        await mountReports()
        expect(sentence()).toContain('Times below are in the company timezone: +08:00 · Asia/Shanghai, except where another timezone is shown beside the time')
        expect(zoneLabel(0)).toBe('+09:00 · Asia/Tokyo')
        expect(container!.querySelector('[data-attendance-other-zones]')).toBeNull()
        expect(container!.textContent).not.toMatch(/Other zones|London/)
        expect(zoneReads()).toBe(1)
      })

      it('keeps the zone of today\'s punches beside the clock in the listed zones, from one read', async () => {
        installRecords([{ ...tokyoDay, status: 'normal' }], withZones)
        app = createApp(AttendanceView, { mode: 'overview' })
        app.mount(container!)
        await flushUi()
        expect(container!.querySelector('[data-testid="attendance-hero-timeline"]')?.textContent).toContain('10:18')
        expect(container!.querySelector('[data-attendance-hero-timeline-zone]')?.textContent).toBe('Punch times in +09:00 · Asia/Tokyo')
        expect(container!.querySelector('[data-testid="attendance-hero-punch"] [data-attendance-other-zones]')?.textContent?.replace(/\s/g, ' '))
          .toMatch(/^Other zones: Tokyo \d{2}:\d{2} · London \d{2}:\d{2}$/)
        expect(zoneReads()).toBe(1)
      })
    })

    it('shows the records report in Chinese', async () => {
      useLocale().setLocale('zh-CN')
      installRecords([tokyoDay, day('2026-04-14', 'Asia/Shanghai', '2026-04-14T01:00:00.000Z', '2026-04-14T10:00:00.000Z')])
      await mountReports()
      expect(sentence()).toContain('以下时间为公司时区 +08:00 · 北京，旁边标注了其他时区的除外')
      expect([zoneLabel(0), zoneLabel(1)]).toEqual(['+09:00 · 东京', null])
      expect(punchCell(0).title).toBe('2026/4/15 10:18:00 (+09:00 · 东京) / 2026/4/15 18:42:00 (+09:00 · 东京)')
      findButton(container!, '详情').click()
      await flushUi()
      expect(container!.querySelector('[data-attendance-punch-zone]')?.textContent?.trim())
        .toBe('打卡时区 2026/4/15 09:18:00（+08:00 · 北京）')
      expect(container!.querySelector('[data-report-card="records"]')?.textContent).not.toMatch(/utc|gmt/i)
    })

    it('stops waiting for a company zone that does not answer, and still uses a late answer', async () => {
      let release!: (value: Response) => void
      installRecords([tokyoDay], () => new Promise(resolve => { release = resolve }))
      await mountReports()
      await vi.advanceTimersByTimeAsync(7_000)
      expect(sentence()).toContain('Records timezone context: +09:00 · Asia/Tokyo')
      await vi.advanceTimersByTimeAsync(1_500)
      expect(sentence()).toContain('The company timezone could not be read.')
      expect(zoneLabel(0)).toBe('+09:00 · Asia/Tokyo')
      release(companyRules('Asia/Tokyo'))
      await flushUi(12)
      expect(sentence()).toContain('Times below are in the company timezone: +09:00 · Asia/Tokyo')
      expect(zoneLabel(0)).toBeNull()
    })

    it.each([
      ['Asia/Shanghai', 'Asia/Tokyo', '10:18', '+09:00 · Asia/Tokyo'],
      ['Asia/Shanghai', 'Asia/Taipei', '09:18', null],
      ['UTC', 'Asia/Tokyo', '10:18', '+09:00 · Asia/Tokyo'],
    ])(
      'keeps today\'s punches in the zone of the day (company %s, day %s)', async (company, timezone, clock, label) => {
        const base = vi.mocked(apiFetch).getMockImplementation()!
        vi.mocked(apiFetch).mockImplementation(async (input, init) => String(input).includes('/api/attendance/records?')
          ? jsonResponse(200, { ok: true, data: { items: [{ ...tokyoDay, status: 'normal', workday_context: { timezone } }], total: 1 } })
          : String(input).includes('/api/attendance/rules/me') ? companyRules(company) : base(input, init))
        app = createApp(AttendanceView, { mode: 'overview' })
        app.mount(container!)
        await flushUi()
        expect(container!.querySelector('[data-testid="attendance-hero-timeline"]')?.textContent).toContain(clock)
        expect(container!.querySelector('[data-attendance-hero-timeline-zone]')?.textContent ?? null)
          .toBe(label && `Punch times in ${label}`)
      })

    it('shows the employee\'s own decision trace in the company zone', async () => {
      const base = vi.mocked(apiFetch).getMockImplementation()!
      let zoneRead: Promise<Response> | null = null
      vi.mocked(apiFetch).mockImplementation(async (input, init) => zoneRead && String(input).includes('/api/attendance/rules/me')
        ? zoneRead
        : String(input).startsWith('/api/attendance/decision-trace?')
          ? jsonResponse(200, { ok: true, data: {
            category: 'today_status', reasonCode: 'late', confidence: 'partial',
            conclusion: { workDate: '2026-04-15', status: 'late', isWorkday: true, workMinutes: 480, lateMinutes: 12, earlyLeaveMinutes: 0 },
            basis: [{ source: { kind: 'record', ref: 'attendance_records' }, version: { posture: 'snapshot_frozen', asOf: '2026-04-15T10:00:00.000Z' } }],
          } })
          : base(input, init))
      deviceZone.value = 'America/New_York'
      const openTrace = async () => {
        app = createApp(AttendanceView, { mode: 'overview' })
        app.mount(container!)
        await flushUi()
        container!.querySelector<HTMLButtonElement>('[data-decision-trace-self-load]')!.click()
        await flushUi()
      }
      const text = () => container!.querySelector('[data-attendance-decision-trace]')?.textContent
      await openTrace()
      expect(text()).toContain('4/15/2026, 6:00:00 PM (+08:00 · Asia/Shanghai)')

      // While the zone is read there is no time, and after a failure the device zone is named.
      app!.unmount()
      let release!: (value: Response) => void
      zoneRead = new Promise(resolve => { release = resolve })
      await openTrace()
      expect(text()).toContain('…')
      expect(text()).not.toContain('4/15/2026,')
      release(jsonResponse(503, { ok: false }))
      await flushUi(12)
      expect(text()).toContain('4/15/2026, 6:00:00 AM (-04:00 · America/New_York)')
    })
  })

  // ---- Employee-overview task-first design-lock (RATIFIED 2026-07-21) ----
  // docs/development/attendance-employee-overview-task-first-design-lock-20260716.md
  // AttendanceEmployeeWorkspace.vue mounted coverage: Today/attention/tools
  // band order (§4, §9.2), OD-O1 first-match precedence surfaced through the
  // mount, OD-O2 collapsed-by-default history disclosure + expand without
  // reset, OD-O3 requests/quick-actions-before-balance/rules ordering, and
  // the statusMessage visibility guard (§5: "not part of the disclosure").

  function domOrderIndex(container: HTMLElement, selector: string): number {
    const el = container.querySelector(selector)
    expect(el, `expected an element for ${selector}`).toBeTruthy()
    return Array.from(container.querySelectorAll('*')).indexOf(el as Element)
  }

  it('W2/4355 DOM order: Today -> Needs-attention -> tools bands, and exactly one primary attention action', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const heroIndex = domOrderIndex(container!, '[data-testid="attendance-hero-punch"]')
    const todayStatusIndex = domOrderIndex(container!, '[data-selfservice-card="status"]')
    const attentionIndex = domOrderIndex(container!, '[data-attendance-overview-attention]')
    const requestsIndex = domOrderIndex(container!, '[data-selfservice-card="requests"]')
    const actionsIndex = domOrderIndex(container!, '[data-selfservice-card="actions"]')
    const balanceIndex = domOrderIndex(container!, '[data-selfservice-card="annual-balance"]')
    const rulesIndex = domOrderIndex(container!, '[data-selfservice-card="rules"]')
    const filtersIndex = domOrderIndex(container!, '[data-attendance-history-filters]')
    const summaryIndex = domOrderIndex(container!, '#attendance-overview-requests')
    const guideIndex = domOrderIndex(container!, '[data-selfservice-card="guide"]')

    expect(heroIndex).toBeLessThan(todayStatusIndex)
    expect(todayStatusIndex).toBeLessThan(attentionIndex)
    expect(attentionIndex).toBeLessThan(requestsIndex)
    // OD-O3: request status + quick actions ahead of annual balance/rules.
    expect(requestsIndex).toBeLessThan(actionsIndex)
    expect(actionsIndex).toBeLessThan(balanceIndex)
    expect(balanceIndex).toBeLessThan(rulesIndex)
    expect(rulesIndex).toBeLessThan(filtersIndex)
    // lock §5: the history disclosure sits immediately before historical content.
    expect(filtersIndex).toBeLessThan(summaryIndex)
    // lock §4.3 item 6: status guide is the last, lowest-frequency surface — pinned against EVERY
    // historical section, not just the requests summary (review NIT: under-pinned order).
    const anomaliesIndex = domOrderIndex(container!, '#attendance-overview-anomalies')
    const requestReportIndex = domOrderIndex(container!, '#attendance-overview-request-report')
    expect(summaryIndex).toBeLessThan(guideIndex)
    expect(anomaliesIndex).toBeLessThan(guideIndex)
    expect(requestReportIndex).toBeLessThan(guideIndex)

    // §9.2: exactly one primary recommended action across the whole page.
    expect(container!.querySelectorAll('[data-attendance-overview-attention-action]')).toHaveLength(1)
    expect(container!.querySelector('[data-attendance-overview-attention]')?.getAttribute('data-attendance-overview-attention-key')).toBe('anomaly')
  })

  it('W2/4355 OD-O1: an actionable punch failure outranks anomaly/pending in the attention band, with no second retry control', async () => {
    const defaultImpl = vi.mocked(apiFetch).getMockImplementation()
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/punch')) {
        return jsonResponse(400, { ok: false, error: { code: 'PUNCH_TOO_SOON', message: 'PUNCH_TOO_SOON' } })
      }
      if (!defaultImpl) return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
      return defaultImpl(input, init)
    })

    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    findButton(container!, 'Check Out').click()
    await flushUi(4)

    const attention = container!.querySelector('[data-attendance-overview-attention]')
    expect(attention?.getAttribute('data-attendance-overview-attention-key')).toBe('punch_failure')
    expect(attention?.textContent).not.toContain('Resolve anomaly reminders')
    // The status banner (Today band) carries the one real retry for this
    // state; the attention band must not render a second actionable control.
    expect(container!.querySelectorAll('[data-attendance-overview-attention-action]')).toHaveLength(0)
    expect(container!.textContent).toContain('Retry refresh')
  })

  it('W2/4355 negative scoping: a NON-punch error must never occupy the punch_failure attention slot', async () => {
    // Review P3-a: punchFailureActive = statusKind==='error' AND statusSource==='punch'. The shared
    // status banner is reused by refresh/admin/import/save paths with source=null — a regression that
    // widens statusSource to every error must turn THIS leg red (the sibling punch test alone cannot:
    // it only ever drives a punch error).
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    // After a clean mount, make every attendance GET fail, then drive the overview Refresh action —
    // a non-punch setStatus(error) path (source=null) through the SHARED banner.
    vi.mocked(apiFetch).mockImplementation(async () =>
      jsonResponse(500, { ok: false, error: { code: 'INTERNAL', message: 'refresh boom' } }))

    const details = container!.querySelector('[data-attendance-history-filters]') as HTMLDetailsElement
    details.open = true
    details.dispatchEvent(new Event('toggle'))
    await flushUi()
    findButton(container!, 'Refresh').click()
    await flushUi(4)

    // Positive control INSIDE the negative test: the refresh failure genuinely reached the shared
    // banner (its retry control renders the refresh-overview action label) — without this the leg
    // could pass vacuously with no error at all.
    await vi.waitFor(() => expect(container!.textContent).toContain('Retry refresh'), { timeout: 1000 })

    const attention = container!.querySelector('[data-attendance-overview-attention]')
    expect(attention).toBeTruthy()
    expect(attention?.getAttribute('data-attendance-overview-attention-key')).not.toBe('punch_failure')
  })

  describe('AOI-6a Org ID fields', () => {
    const membershipList = (...orgs: string[]) => jsonResponse(200, {
      success: true, data: { orgs, currentOrgId: null },
    })

    function mockMemberships(reply: Response | Promise<Response>) {
      localStorage.setItem('auth_token', 'synthetic-session')
      const overview = vi.mocked(apiFetch).getMockImplementation()!
      vi.mocked(apiFetch).mockImplementation(async (input, init) => {
        if (input === '/api/auth/session-orgs') return reply
        if (String(input).startsWith('/api/attendance/decision-trace?')) {
          return jsonResponse(400, { ok: false, error: { code: 'ORG_ID_REQUIRED' } })
        }
        return overview(input, init)
      })
    }

    async function mountMode(mode: 'overview' | 'reports') {
      app?.unmount()
      app = createApp(AttendanceView, { mode })
      app.mount(container!)
      await flushUi()
      return container!
    }

    function expectField(root: ParentNode, id: string, shown: boolean) {
      expect.soft(Boolean(root.querySelector(`label[for="${id}"]`)), `${id} label`).toBe(shown)
      expect.soft(Boolean(root.querySelector(`input#${id}`)), `${id} input`).toBe(shown)
    }

    const orgIdQueries = (endpoint: string) => vi.mocked(apiFetch).mock.calls
      .map(([input]) => String(input))
      .filter(url => url.startsWith(endpoint))
      .map(url => new URLSearchParams(url.slice(endpoint.length)))
      .filter(query => query.get('pageSize') !== '1')
    const orgIdInput = (root: ParentNode, scope: string) =>
      root.querySelector<HTMLInputElement>(`${scope} #attendance-org-id`)

    it.each([
      { state: 'zero memberships', prefill: '', reply: membershipList(), shown: false },
      { state: 'one membership', prefill: 'org-a', reply: membershipList('org-a'), shown: false },
      { state: 'two memberships', prefill: 'org-a', reply: membershipList('org-a', 'org-b'), shown: true },
      { state: 'pending membership request', prefill: '', reply: new Promise<Response>(() => {}), shown: true },
      { state: 'failed membership request', prefill: '', reply: jsonResponse(503, {}), shown: true },
      { state: 'unavailable membership list', prefill: '', reply: jsonResponse(200, { success: true, data: {} }), shown: true },
    ])('gates both Org ID filters and keeps the server-requested trace org field with $state', async ({ prefill, reply, shown }) => {
      authMockState.sessionOrgId = prefill
      mockMemberships(reply)
      const reports = await mountMode('reports')
      expect(vi.mocked(apiFetch).mock.calls.some(([input]) => input === '/api/auth/session-orgs')).toBe(true)
      const moreFilters = reports.querySelector('.attendance__filters-more')!
      expect(moreFilters.querySelector('#attendance-user-id')).not.toBeNull()
      expectField(moreFilters, 'attendance-org-id', shown)

      const overview = await mountMode('overview')
      const historyFilters = overview.querySelector('[data-attendance-history-filters]')!
      expect(historyFilters.querySelector('#attendance-user-id')).not.toBeNull()
      expectField(historyFilters, 'attendance-org-id', shown)
      expect(overview.querySelector('[data-decision-trace-self-org]')).toBeNull()
      overview.querySelector<HTMLButtonElement>('[data-decision-trace-self-load]')!.click()
      await flushUi()
      expect(overview.querySelector('[data-trace-error-kind="org_required"]')).not.toBeNull()
      // Shown only because the server answered ORG_ID_REQUIRED; never hidden by the membership count.
      expectField(overview, 'attendance-decision-trace-self-org', true)
    })

    it('one membership with a different prefill still sends the prefill on report and history requests', async () => {
      authMockState.sessionOrgId = 'org-z'
      mockMemberships(membershipList('org-a'))
      for (const { mode, button, endpoint } of [
        { mode: 'reports', button: 'Reload report', endpoint: '/api/attendance/reports/requests?' },
        { mode: 'overview', button: 'Refresh', endpoint: '/api/attendance/records?' },
      ] as const) {
        const root = await mountMode(mode)
        vi.mocked(apiFetch).mockClear()
        findButton(root, button).click()
        await flushUi()
        const queries = orgIdQueries(endpoint)
        expect(queries.length, mode).toBeGreaterThan(0)
        for (const query of queries) expect.soft(query.getAll('orgId'), mode).toEqual(['org-z'])
      }
    })

    it('one membership with a different prefill keeps the box on both surfaces with that value', async () => {
      authMockState.sessionOrgId = 'org-z'
      mockMemberships(membershipList('org-a'))
      const reports = await mountMode('reports')
      expect.soft(orgIdInput(reports, '.attendance__filters-more')?.value, 'reports box').toBe('org-z')
      const overview = await mountMode('overview')
      expect.soft(orgIdInput(overview, '[data-attendance-history-filters]')?.value, 'overview box').toBe('org-z')
    })

    it('a value typed while the membership list is pending is still sent and keeps the box', async () => {
      authMockState.sessionOrgId = ''
      let release!: (reply: Response) => void
      mockMemberships(new Promise<Response>(done => { release = done }))
      const reports = await mountMode('reports')
      const input = orgIdInput(reports, '.attendance__filters-more')
      expect(input, 'box shown while pending').not.toBeNull()
      input!.value = 'org-typo'
      input!.dispatchEvent(new Event('input'))
      await flushUi()
      input!.focus()
      release(membershipList('org-a'))
      await flushUi()
      expect(orgIdInput(reports, '.attendance__filters-more')).toBe(input)
      expect(document.activeElement).toBe(input)
      vi.mocked(apiFetch).mockClear()
      findButton(reports, 'Reload report').click()
      await flushUi()
      const queries = orgIdQueries('/api/attendance/reports/requests?')
      expect(queries.length).toBeGreaterThan(0)
      for (const query of queries) expect.soft(query.getAll('orgId'), 'typed value still sent').toEqual(['org-typo'])
      expect.soft(orgIdInput(reports, '.attendance__filters-more')?.value, 'typed box kept').toBe('org-typo')
    })

    it('a box kept for a non-member value stays mounted while it is cleared or set to the membership', async () => {
      authMockState.sessionOrgId = 'org-z'
      mockMemberships(membershipList('org-a'))
      const reports = await mountMode('reports')
      const input = orgIdInput(reports, '.attendance__filters-more')
      expect(input, 'precondition: a differing prefill keeps the box').not.toBeNull()
      for (const next of ['', 'org-a']) {
        input!.value = next
        input!.dispatchEvent(new Event('input'))
        await flushUi()
        expect.soft(orgIdInput(reports, '.attendance__filters-more'), `still mounted after typing '${next}'`).not.toBeNull()
      }
    })

    it.each([
      { label: 'prefill equals the membership', prefill: 'org-a', orgs: ['org-a'] },
      { label: 'empty prefill and one membership', prefill: '', orgs: ['org-a'] },
      { label: 'empty prefill and zero memberships', prefill: '', orgs: [] as string[] },
    ])('hides both Org ID filters when $label', async ({ prefill, orgs }) => {
      authMockState.sessionOrgId = prefill
      mockMemberships(membershipList(...orgs))
      const reports = await mountMode('reports')
      expectField(reports.querySelector('.attendance__filters-more')!, 'attendance-org-id', false)
      const overview = await mountMode('overview')
      expectField(overview.querySelector('[data-attendance-history-filters]')!, 'attendance-org-id', false)
    })

    it('shows the Org ID box for zero memberships when the prefill is non-empty', async () => {
      authMockState.sessionOrgId = 'default'
      mockMemberships(membershipList())
      const reports = await mountMode('reports')
      expectField(reports.querySelector('.attendance__filters-more')!, 'attendance-org-id', true)
      const overview = await mountMode('overview')
      expectField(overview.querySelector('[data-attendance-history-filters]')!, 'attendance-org-id', true)
    })

    it('hiding a matching prefill does not clear it from report and history requests', async () => {
      authMockState.sessionOrgId = 'org-a'
      mockMemberships(membershipList('org-a'))
      for (const { mode, button, endpoint } of [
        { mode: 'reports', button: 'Reload report', endpoint: '/api/attendance/reports/requests?' },
        { mode: 'overview', button: 'Refresh', endpoint: '/api/attendance/records?' },
      ] as const) {
        const root = await mountMode(mode)
        vi.mocked(apiFetch).mockClear()
        findButton(root, button).click()
        await flushUi()
        const queries = orgIdQueries(endpoint)
        expect(queries.length, mode).toBeGreaterThan(0)
        for (const query of queries) expect.soft(query.getAll('orgId'), mode).toEqual(['org-a'])
        if (mode === 'reports') {
          vi.mocked(apiFetch).mockClear()
          findButton(root, 'Export CSV').click()
          await flushUi()
          findButton(root, 'Export Excel').click()
          await flushUi()
          const exports = orgIdQueries('/api/attendance/export?')
          expect(exports.length, 'export requests').toBeGreaterThan(0)
          for (const query of exports) expect.soft(query.getAll('orgId'), 'export').toEqual(['org-a'])
        }
      }
    })

    it.each([
      { hint: 'synthetic-tenant-hint', expected: ['synthetic-tenant-hint'] },
      { hint: '', expected: [] },
    ])('preserves report and history orgId with one membership and tenant hint $hint', async ({ hint, expected }) => {
      authMockState.sessionOrgId = hint
      mockMemberships(membershipList('org-a'))
      for (const { mode, button, endpoint } of [
        { mode: 'reports', button: 'Reload report', endpoint: '/api/attendance/reports/requests?' },
        { mode: 'overview', button: 'Refresh', endpoint: '/api/attendance/records?' },
      ] as const) {
        const root = await mountMode(mode)
        vi.mocked(apiFetch).mockClear()
        findButton(root, button).click()
        await flushUi()
        const queries = vi.mocked(apiFetch).mock.calls
          .map(([input]) => String(input))
          .filter(url => url.startsWith(endpoint))
          .map(url => new URLSearchParams(url.slice(endpoint.length)))
          .filter(query => query.get('pageSize') !== '1') // Exclude the separate today-only lookup.
        expect(queries.length, mode).toBeGreaterThan(0)
        for (const query of queries) expect.soft(query.getAll('orgId'), mode).toEqual(expected)
      }
    })
  })

  it('W2/4355 OD-O2: history filters start collapsed, expand without resetting values or firing new requests', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const details = container!.querySelector('[data-attendance-history-filters]') as HTMLDetailsElement
    expect(details).toBeTruthy()
    expect(details.open).toBe(false)

    const orgInput = container!.querySelector<HTMLInputElement>('input[name="orgId"]')
    expect(orgInput).toBeTruthy()
    orgInput!.value = 'collapsed-entry-org'
    orgInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    const callsBeforeExpand = vi.mocked(apiFetch).mock.calls.length
    const summary = details.querySelector('summary') as HTMLElement
    summary.click()
    await flushUi()

    expect(details.open).toBe(true)
    expect(orgInput!.value).toBe('collapsed-entry-org')
    expect(vi.mocked(apiFetch).mock.calls.length).toBe(callsBeforeExpand)

    summary.click()
    await flushUi()
    expect(details.open).toBe(false)
    expect(orgInput!.value).toBe('collapsed-entry-org')
    expect(vi.mocked(apiFetch).mock.calls.length).toBe(callsBeforeExpand)
  })

  it('below-fold IA: history range is visible while collapsed; request/makeup is a secondary disclosure', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const filters = container!.querySelector('[data-attendance-history-filters]') as HTMLDetailsElement
    const range = container!.querySelector('[data-attendance-history-filter-range]')
    const history = container!.querySelector('[data-attendance-overview-history]')
    const calendar = container!.querySelector('.attendance__card--calendar')
    const requestTools = container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement
    const form = container!.querySelector('#attendance-request-work-date')
    const summary = container!.querySelector('#attendance-overview-requests')
    const anomalies = container!.querySelector('#attendance-overview-request-report')

    expect(filters).toBeTruthy()
    expect(filters.open).toBe(false)
    expect(range?.textContent).toMatch(/\d{4}-\d{2}-\d{2}\s+–\s+\d{4}-\d{2}-\d{2}/)
    expect(history).toBeTruthy()
    expect(history?.classList.contains('attendance__grid--overview-history')).toBe(true)
    expect(calendar).toBeTruthy()
    expect(requestTools).toBeTruthy()
    expect(requestTools.open).toBe(false)
    expect(requestTools.contains(form)).toBe(true)
    expect(requestTools.contains(calendar)).toBe(false)
    expect(container!.querySelectorAll('#attendance-request-work-date')).toHaveLength(1)
    expect(container!.querySelectorAll('[data-attendance-request-tools]')).toHaveLength(1)

    const order = [
      '[data-attendance-history-filters]',
      '#attendance-overview-requests',
      '.attendance__card--calendar',
      '[data-attendance-request-tools]',
      '#attendance-overview-request-report',
    ].map(selector => domOrderIndex(container!, selector))
    expect(order[0]).toBeLessThan(order[1])
    expect(order[1]).toBeLessThan(order[2])
    expect(order[2]).toBeLessThan(order[3])
    expect(order[3]).toBeLessThan(order[4])
    expect(summary).toBeTruthy()
    expect(anomalies).toBeTruthy()
  })

  it('below-fold IA: expanding history filters keeps the request/makeup disclosure closed and does not refetch', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const filters = container!.querySelector('[data-attendance-history-filters]') as HTMLDetailsElement
    const requestTools = container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement
    const orgInput = container!.querySelector<HTMLInputElement>('input[name="orgId"]')!
    const fromInput = container!.querySelector<HTMLInputElement>('input[name="fromDate"]')!
    const rangeBefore = container!.querySelector('[data-attendance-history-filter-range]')?.textContent
    orgInput.value = 'kept-org'
    orgInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    const callsBefore = vi.mocked(apiFetch).mock.calls.length
    filters.querySelector('summary')!.click()
    await flushUi()

    expect(filters.open).toBe(true)
    expect(requestTools.open).toBe(false)
    expect(orgInput.value).toBe('kept-org')
    expect(fromInput.value).toBeTruthy()
    expect(container!.querySelector('[data-attendance-history-filter-range]')?.textContent).toContain('kept-org')
    expect(container!.querySelector('[data-attendance-history-filter-range]')?.textContent).toContain(rangeBefore?.split(' · ')[0] || '')
    expect(vi.mocked(apiFetch).mock.calls.length).toBe(callsBefore)
  })

  it('我的申请 deep link (section=attendance-overview-requests, no requestId) opens the request/makeup disclosure', async () => {
    app = createApp(AttendanceView, {
      mode: 'overview',
      initialSectionId: 'attendance-overview-requests',
    })
    app.mount(container!)
    await flushUi(8)

    const requestTools = container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement
    const form = container!.querySelector<HTMLInputElement>('#attendance-request-work-date')
    expect(requestTools).toBeTruthy()
    expect(requestTools.open, '我的申请 entry must open the request/makeup disclosure').toBe(true)
    expect(form).toBeTruthy()
    expect(requestTools.contains(form)).toBe(true)
    expect(container!.querySelectorAll('#attendance-request-work-date')).toHaveLength(1)
    expect(container!.querySelector('#attendance-overview-requests')).toBeTruthy()
  })

  it('shift-swap tile opens the dedicated swap card below 常用 and leaves the shared disclosure closed', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const requestTools = container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement
    expect(requestTools.open).toBe(false)

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="shift-swap"]')!.click()
    await flushUi(3)

    const card = container!.querySelector('[data-attendance-shift-swap-request-card]')
    const common = container!.querySelector('[data-selfservice-card="actions"]')
    expect(card).toBeTruthy()
    expect(common?.nextElementSibling).toBe(card)
    expect(card?.querySelector('#attendance-shift-swap-card-title')?.textContent).toContain('Shift-swap request')
    expect(card?.querySelector('[data-shift-swap-card-requester]')).toBeTruthy()
    expect(card?.querySelector('[data-shift-swap-card-counterparty]')).toBeTruthy()
    expect(card?.querySelector('[data-shift-swap-card-reason]')).toBeTruthy()
    expect(requestTools.open).toBe(false)
    expect(container!.querySelectorAll('#attendance-request-work-date')).toHaveLength(1)
    expect(container!.querySelector<HTMLSelectElement>('#attendance-request-type')?.value).toBe('shift_swap')
    expect(container!.querySelector('[data-attendance-leave-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-makeup-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-overtime-request-card]')).toBeNull()
  })


  it.each([
    { locale: 'en', code: 'ATTENDANCE_TIMEZONE_REQUEST_RANGE_CONFLICT', message: 'This leave spans multiple attendance dates or shifts. Please split it into separate requests.', rangeConflict: true, hint: null },
    { locale: 'zh-CN', code: 'ATTENDANCE_TIMEZONE_REQUEST_RANGE_CONFLICT', message: '该请假跨越多个考勤日期或班次，请拆分申请', rangeConflict: true, hint: null },
    { locale: 'en', code: 'DUPLICATE_REQUEST', message: 'A request for the same date and type already exists.', rangeConflict: false, hint: 'Refresh the request list and continue from the existing item.' },
    { locale: 'zh-CN', code: 'DUPLICATE_REQUEST', message: '同一天同类型的申请已存在。', rangeConflict: false, hint: '请刷新申请列表，并基于已有申请继续处理。' },
  ])('renders $locale leave-card $code copy without mixing range and duplicate conflicts', async ({ locale, code, message, rangeConflict, hint }) => {
    useLocale().setLocale(locale)
    const baseMock = vi.mocked(apiFetch).getMockImplementation()!
    const bodies: Array<Record<string, unknown>> = []
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      if (String(input) === '/api/attendance/requests' && init?.method === 'POST') {
        bodies.push(JSON.parse(String(init.body)))
        return jsonResponse(409, { ok: false, error: { code, message: code } })
      }
      return baseMock(input, init)
    })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()
    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="leave"]')!.click()
    await flushUi()
    const card = container!.querySelector<HTMLElement>('[data-attendance-leave-request-card]')!
    setFormValue(card, '[data-leave-card-type]', 'leave-annual')
    setFormValue(card, '[data-leave-card-start]', '2026-04-15T09:00')
    setFormValue(card, '[data-leave-card-end]', rangeConflict ? '2026-04-16T18:00' : '2026-04-15T11:00')
    await flushUi()
    const submit = card.querySelector<HTMLButtonElement>('[data-leave-card-submit]')!
    expect(submit.disabled).toBe(false)
    submit.click()
    await flushUi()
    expect(bodies).toHaveLength(1)
    expect(bodies[0]).toEqual({
      workDate: '2026-04-15', requestType: 'leave', requestedInAt: '2026-04-15T01:00:00.000Z',
      requestedOutAt: rangeConflict ? '2026-04-16T10:00:00.000Z' : '2026-04-15T03:00:00.000Z',
      expectedTimezoneContextFingerprint: 'c'.repeat(64), leaveTypeId: 'leave-annual',
      minutes: rangeConflict ? 1980 : 120, orgId: 'default',
    })
    const banner = container!.querySelector<HTMLElement>('.attendance__status-block')!
    expect(banner.querySelector('.attendance__status--error')?.textContent?.trim()).toBe(message)
    expect(banner.textContent).toContain(code)
    if (hint) expect(banner.textContent).toContain(hint)
    expect(container!.querySelector('[data-attendance-leave-request-card]')).toBe(card)
    expect(submit.disabled).toBe(false)
    if (rangeConflict) {
      expect(banner.querySelector('button')).toBeNull()
      expect(banner.textContent).not.toContain(locale === 'en' ? 'already exists' : '申请已存在')
    }
    await flushUi()
    expect(bodies).toHaveLength(1)
  })

  it.each(['en', 'zh-CN'])('shows the missing-default-rule copy on leave submit (%s)', async (locale) => {
    const previousLocale = useLocale().locale.value
    useLocale().setLocale(locale)
    try {
      const baseMock = vi.mocked(apiFetch).getMockImplementation()!
      vi.mocked(apiFetch).mockImplementation(async (input, init) => {
        if (String(input) === '/api/attendance/requests' && init?.method === 'POST') {
          return jsonResponse(422, {
            ok: false,
            error: { code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED', message: 'PRIVATE_SENTINEL' },
          })
        }
        return baseMock(input, init)
      })
      app = createApp(AttendanceView, { mode: 'overview' })
      app.mount(container!)
      await flushUi()
      container!.querySelector<HTMLButtonElement>('[data-selfservice-action="leave"]')!.click()
      await flushUi()
      const card = container!.querySelector<HTMLElement>('[data-attendance-leave-request-card]')!
      setFormValue(card, '[data-leave-card-type]', 'leave-annual')
      setFormValue(card, '[data-leave-card-start]', '2026-04-15T09:00')
      setFormValue(card, '[data-leave-card-end]', '2026-04-15T11:00')
      await flushUi()
      const submit = card.querySelector<HTMLButtonElement>('[data-leave-card-submit]')!
      expect(submit.disabled).toBe(false)
      submit.click()
      await flushUi()
      expectMissingDefaultRuleBanner(container!, locale)
      expect(container!.querySelector('.attendance__status-block')?.textContent).not.toContain(
        locale === 'zh-CN' ? '重试提交申请' : 'Retry submit request',
      )
    } finally {
      useLocale().setLocale(previousLocale)
    }
  })

  // Helper codes with no classifyStatusError branch of their own. Excluded:
  // ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED (the narrow banner) and
  // ATTENDANCE_TIMEZONE_STARTED_CONTEXT_CONFLICT (its own branch).
  // ATTENDANCE_TIMEZONE_REQUEST_RANGE_CONFLICT has its own branch and is not a helper code.
  it.each([
    ['en', 'ATTENDANCE_TIMEZONE_DEFAULT_MISSING'],
    ['en', 'ATTENDANCE_TIMEZONE_FROZEN_CONTEXT_MIGRATION_REQUIRED'],
    ['en', 'ATTENDANCE_TIMEZONE_DEFAULT_RECOVERY_SOURCE_AMBIGUOUS'],
    ['en', 'ATTENDANCE_TIMEZONE_REPAIR_POSTURE_UNSUPPORTED'],
    ['en', 'ATTENDANCE_TIMEZONE_INVALID_ZONE'],
    ['en', 'ATTENDANCE_TIMEZONE_MULTIPLE_DEFAULTS'],
    ['en', 'ATTENDANCE_TIMEZONE_INVALID_REVISION'],
    ['en', 'ATTENDANCE_TIMEZONE_MEMBER_REQUIRED'],
    ['zh-CN', 'ATTENDANCE_TIMEZONE_DEFAULT_MISSING'],
    ['zh-CN', 'ATTENDANCE_TIMEZONE_FROZEN_CONTEXT_MIGRATION_REQUIRED'],
    ['zh-CN', 'ATTENDANCE_TIMEZONE_DEFAULT_RECOVERY_SOURCE_AMBIGUOUS'],
    ['zh-CN', 'ATTENDANCE_TIMEZONE_REPAIR_POSTURE_UNSUPPORTED'],
    ['zh-CN', 'ATTENDANCE_TIMEZONE_INVALID_ZONE'],
    ['zh-CN', 'ATTENDANCE_TIMEZONE_MULTIPLE_DEFAULTS'],
    ['zh-CN', 'ATTENDANCE_TIMEZONE_INVALID_REVISION'],
    ['zh-CN', 'ATTENDANCE_TIMEZONE_MEMBER_REQUIRED'],
  ] as const)('keeps the leave-submit retry outside the narrow banner (%s, %s)', async (locale, code) => {
    const previousLocale = useLocale().locale.value
    useLocale().setLocale(locale)
    try {
      const copy = attendanceTimezoneErrorMessage(code, (en, zh) => (locale === 'zh-CN' ? zh : en))
      if (!copy) throw new Error(`expected fixed copy for ${code}`)
      const baseMock = vi.mocked(apiFetch).getMockImplementation()!
      vi.mocked(apiFetch).mockImplementation(async (input, init) => {
        if (String(input) === '/api/attendance/requests' && init?.method === 'POST') {
          return jsonResponse(422, { ok: false, error: { code, message: code } })
        }
        return baseMock(input, init)
      })
      app = createApp(AttendanceView, { mode: 'overview' })
      app.mount(container!)
      await flushUi()
      container!.querySelector<HTMLButtonElement>('[data-selfservice-action="leave"]')!.click()
      await flushUi()
      const card = container!.querySelector<HTMLElement>('[data-attendance-leave-request-card]')!
      setFormValue(card, '[data-leave-card-type]', 'leave-annual')
      setFormValue(card, '[data-leave-card-start]', '2026-04-15T09:00')
      setFormValue(card, '[data-leave-card-end]', '2026-04-15T11:00')
      await flushUi()
      const submit = card.querySelector<HTMLButtonElement>('[data-leave-card-submit]')!
      expect(submit.disabled).toBe(false)
      submit.click()
      await flushUi()
      const banner = container!.querySelector<HTMLElement>('.attendance__status-block')
      expect(banner, 'expected status banner').toBeTruthy()
      expect(banner!.textContent).not.toContain(copy)
      expect(banner!.querySelector('button')?.textContent?.trim()).toBe(
        locale === 'zh-CN' ? '重试提交申请' : 'Retry submit request',
      )
    } finally {
      useLocale().setLocale(previousLocale)
    }
  })

  it('leave tile opens the dedicated leave card below 常用 and leaves the shared disclosure closed', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const requestTools = container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement
    expect(requestTools.open).toBe(false)

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="leave"]')!.click()
    await flushUi(3)

    const card = container!.querySelector('[data-attendance-leave-request-card]')
    const common = container!.querySelector('[data-selfservice-card="actions"]')
    expect(card).toBeTruthy()
    expect(common?.nextElementSibling).toBe(card)
    expect(requestTools.open).toBe(false)
    expect(container!.querySelectorAll('#attendance-request-work-date')).toHaveLength(1)
    expect(container!.querySelector<HTMLSelectElement>('#attendance-request-type')?.value).toBe('leave')
    expect(container!.querySelector('[data-attendance-makeup-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-overtime-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-shift-swap-request-card]')).toBeNull()
  })

  it('makeup tile opens the dedicated makeup card below 常用 and leaves the shared disclosure closed', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const requestTools = container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement
    expect(requestTools.open).toBe(false)

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="missing-punch"]')!.click()
    await flushUi(3)

    const card = container!.querySelector('[data-attendance-makeup-request-card]')
    const common = container!.querySelector('[data-selfservice-card="actions"]')
    expect(card).toBeTruthy()
    expect(common?.nextElementSibling).toBe(card)
    expect(card?.querySelector('#attendance-makeup-card-title')?.textContent).toContain('Makeup punch request')
    expect(card?.querySelector<HTMLSelectElement>('[data-makeup-card-anomaly]')?.value).toBe('record-today::2026-04-15')
    expect(card?.querySelector('[data-makeup-card-anomaly]')?.textContent).toContain('Today · Missing check-in')
    expect(requestTools.open).toBe(false)
    expect(container!.querySelectorAll('#attendance-request-work-date')).toHaveLength(1)
    expect(container!.querySelector<HTMLSelectElement>('#attendance-request-type')?.value).toBe('missed_check_in')
    expect(container!.querySelector('[data-attendance-overtime-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-shift-swap-request-card]')).toBeNull()
  })

  it('overtime tile opens the dedicated overtime card below 常用 and leaves the shared disclosure closed', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const requestTools = container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement
    expect(requestTools.open).toBe(false)

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="overtime"]')!.click()
    await flushUi(3)

    const card = container!.querySelector('[data-attendance-overtime-request-card]')
    const common = container!.querySelector('[data-selfservice-card="actions"]')
    expect(card).toBeTruthy()
    expect(common?.nextElementSibling).toBe(card)
    expect(card?.querySelector('#attendance-overtime-card-title')?.textContent).toContain('Overtime request')
    expect(card?.querySelector<HTMLSelectElement>('[data-overtime-card-rule]')?.value).toBe('ot-default')
    expect(card?.querySelector('[data-overtime-card-rule]')?.textContent).toContain('Standard Overtime')
    expect(requestTools.open).toBe(false)
    expect(container!.querySelectorAll('#attendance-request-work-date')).toHaveLength(1)
    expect(container!.querySelector<HTMLSelectElement>('#attendance-request-type')?.value).toBe('overtime')
    expect(container!.querySelector('[data-attendance-leave-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-makeup-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-shift-swap-request-card]')).toBeNull()
  })

  it.each([
    { recordId: 'record-yesterday', workDate: '2026-04-14', label: 'date and type' },
    { recordId: 'record-today-check-out', workDate: '2026-04-15', label: 'type only' },
  ])('reopening the makeup card clears timestamps when its anomaly prefill changes by $label', async ({ recordId, workDate }) => {
    installOverviewMock({
      anomalyItems: [
        DEFAULT_OVERVIEW_ANOMALY,
        {
          ...DEFAULT_OVERVIEW_ANOMALY,
          recordId,
          workDate,
          suggestedRequestType: 'missed_check_out',
        },
      ],
    })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const openMakeupCard = async (): Promise<HTMLElement> => {
      container!.querySelector<HTMLButtonElement>('[data-selfservice-action="missing-punch"]')!.click()
      await flushUi(3)
      return container!.querySelector<HTMLElement>('[data-attendance-makeup-request-card]')!
    }

    let card = await openMakeupCard()
    setFormValue(card, '[data-makeup-card-anomaly]', `${recordId}::${workDate}`)
    await flushUi(2)
    setFormValue(card, '[data-makeup-card-time]', `${workDate}T18:00`)
    await flushUi(2)
    expect(container!.querySelector<HTMLInputElement>('#attendance-request-out')?.value).toBe(`${workDate}T18:00`)

    card.querySelector<HTMLButtonElement>('[data-makeup-card-cancel="header"]')!.click()
    await flushUi()
    card = await openMakeupCard()

    expect(container!.querySelector<HTMLSelectElement>('#attendance-request-type')?.value).toBe('missed_check_in')
    expect(card.querySelector<HTMLInputElement>('[data-makeup-card-time]')?.value).toBe('')
    expect(container!.querySelector<HTMLInputElement>('#attendance-request-out')?.value).toBe('')

    setFormValue(card, '[data-makeup-card-time]', '2026-04-15T09:00')
    card.querySelector<HTMLButtonElement>('[data-makeup-card-cancel="header"]')!.click()
    await flushUi()
    card = await openMakeupCard()

    expect(card.querySelector<HTMLInputElement>('[data-makeup-card-time]')?.value).toBe('2026-04-15T09:00')
  })

  it('reopening the same makeup type on a different date clears its timestamp draft', async () => {
    installOverviewMock({
      anomalyItems: [
        DEFAULT_OVERVIEW_ANOMALY,
        {
          ...DEFAULT_OVERVIEW_ANOMALY,
          recordId: 'record-yesterday-check-in',
          workDate: '2026-04-14',
          suggestedRequestType: 'missed_check_in',
        },
      ],
    })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const openMakeupCard = async (): Promise<HTMLElement> => {
      container!.querySelector<HTMLButtonElement>('[data-selfservice-action="missing-punch"]')!.click()
      await flushUi(3)
      return container!.querySelector<HTMLElement>('[data-attendance-makeup-request-card]')!
    }

    let card = await openMakeupCard()
    setFormValue(card, '[data-makeup-card-anomaly]', 'record-yesterday-check-in::2026-04-14')
    await flushUi(2)
    setFormValue(card, '[data-makeup-card-time]', '2026-04-14T09:00')
    expect(card.querySelector<HTMLInputElement>('[data-makeup-card-time]')?.value).toBe('2026-04-14T09:00')

    card.querySelector<HTMLButtonElement>('[data-makeup-card-cancel="header"]')!.click()
    await flushUi()
    card = await openMakeupCard()

    expect(container!.querySelector<HTMLSelectElement>('#attendance-request-type')?.value).toBe('missed_check_in')
    expect(container!.querySelector<HTMLInputElement>('#attendance-request-in')?.value).toBe('')
    expect(card.querySelector<HTMLInputElement>('[data-makeup-card-time]')?.value).toBe('')
  })

  it('below-fold overflow contract: history surfaces stay within 1440 and 390', async () => {
    // jsdom does not paint CSS grid, so this is a layout-contract pin (classes + source
    // rules), not a browser screenshot of scrollWidth. A real 1440/390 paint check
    // still needs a browser.
    const viewCss = readFileSync(resolve(process.cwd(), 'src/views/AttendanceView.vue'), 'utf8')
    const workspaceCss = readFileSync(resolve(process.cwd(), 'src/views/attendance/AttendanceEmployeeWorkspace.vue'), 'utf8')
    expect(viewCss).toMatch(/\.attendance__grid--overview-history\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/)
    expect(viewCss).toMatch(/\.attendance__grid--overview-history\s*>\s*\*\s*\{[^}]*min-width:\s*0/)
    expect(viewCss).toMatch(/\.attendance--overview\s+\.attendance__calendar-header\s*\{[^}]*flex-wrap:\s*wrap/)
    expect(workspaceCss).toMatch(/\.attendance-ew__history-filters-panel\s*\{[^}]*minmax\(140px,\s*1fr\)/)
    expect(workspaceCss).toMatch(/\.attendance-ew__history-filters-panel\s+\.attendance__field[\s\S]*?max-width:\s*100%/)

    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const selectors = [
      '[data-attendance-history-filters]',
      '[data-attendance-overview-history]',
      '.attendance__card--calendar',
      '[data-attendance-request-tools]',
      '#attendance-overview-requests',
      '#attendance-overview-request-report',
    ]

    for (const width of [1440, 390] as const) {
      container!.style.width = `${width}px`
      container!.style.maxWidth = `${width}px`
      container!.style.minWidth = '0'

      for (const selector of selectors) {
        const el = container!.querySelector<HTMLElement>(selector)
        expect(el, `${selector} at ${width}`).toBeTruthy()
        expect(el!.getAttribute('style') || '', `${selector} inline style at ${width}`).not.toMatch(/min-width:\s*(?:[4-9]\d{2}|[1-9]\d{3})px/)
        expect(el!.className).not.toMatch(/w-\[\d{4}px\]/)
      }
    }
  })

  it('W2/4355 statusMessage visibility guard: stays outside the disclosure and visible while filters are collapsed', async () => {
    const defaultImpl = vi.mocked(apiFetch).getMockImplementation()
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/punch')) {
        return jsonResponse(400, { ok: false, error: { code: 'PUNCH_TOO_SOON', message: 'PUNCH_TOO_SOON' } })
      }
      if (!defaultImpl) return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
      return defaultImpl(input, init)
    })

    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const details = container!.querySelector('[data-attendance-history-filters]') as HTMLDetailsElement
    expect(details.open).toBe(false)

    findButton(container!, 'Check Out').click()
    await flushUi(4)

    expect(container!.textContent).toContain('Punch interval is too short. Try again shortly.')
    const statusBlock = container!.querySelector('.attendance__status-block')
    expect(statusBlock).toBeTruthy()
    expect(details.contains(statusBlock)).toBe(false)
    expect(details.open).toBe(false)
  })

  it('W2/4355 compatibility: the five reused state signals still surface through their preserved anchors', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    // Today's attendance row — Today status card, unchanged anchor.
    expect(container!.querySelector('[data-selfservice-card="status"]')?.textContent).toContain('Late + Early')
    // heroTodayTimeline — unchanged data-testid.
    expect(container!.querySelector('[data-testid="attendance-hero-timeline"]')).toBeTruthy()
    // selfServiceRequestFollowup — unchanged anchor, still request-card-owned.
    expect(container!.querySelector('[data-selfservice-request-followup]')?.textContent).toContain('Pending follow-up')
    // selfServiceFocusItems / selfServicePrimaryAction — deliberately
    // consolidated (lock §4.2) into the single attention-band anchor; the
    // underlying facts (anomaly count) still surface, just once.
    expect(container!.querySelector('[data-attendance-overview-attention]')?.textContent).toContain('Resolve anomaly reminders')
    expect(container!.querySelector('[data-selfservice-focus-list]')).toBeNull()
    expect(container!.querySelector('[data-selfservice-primary-action]')).toBeNull()
  })

  it('W2/4355 first viewport: punch, status, and attention share the primary band; filters stay below', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const primary = container!.querySelector('[data-attendance-overview-primary]')
    expect(primary).toBeTruthy()
    expect(primary!.querySelector('[data-testid="attendance-hero-punch"]')).toBeTruthy()
    expect(primary!.querySelector('[data-selfservice-card="status"]')).toBeTruthy()
    expect(primary!.querySelector('[data-attendance-overview-attention]')).toBeTruthy()
    expect(primary!.querySelector('[data-selfservice-card="requests"]')).toBeTruthy()
    expect(primary!.querySelector('[data-selfservice-card="actions"]')).toBeNull()
    expect(primary!.querySelector('[data-attendance-history-filters]')).toBeNull()
    expect(container!.querySelector('[data-attendance-leave-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-makeup-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-overtime-request-card]')).toBeNull()

    const aside = container!.querySelector('[data-attendance-overview-header-aside]')
    expect(aside).toBeTruthy()
    expect(aside!.childElementCount).toBe(0)

    expect(container!.querySelector('.attendance--overview')).toBeTruthy()
    expect(container!.querySelector('[data-attendance-history-filters]')?.closest('[data-attendance-overview-primary]')).toBeNull()
    expect(container!.querySelector('[data-attendance-overview-greeting]')?.textContent).toMatch(/Good (morning|afternoon|evening)/)
    expect(container!.querySelector('[data-attendance-overview-greeting]')?.textContent).not.toMatch(/Focus |关注/)
    expect(container!.querySelector('[data-attendance-overview-attention-action]')?.textContent).toContain('Go handle')
    const todoMark = container!.querySelector('[data-attendance-overview-attention] .attendance-ew__todo-mark')
    expect(todoMark?.textContent?.trim(), '待办 mark is the makeup 面性 icon, not 缺').toBe('')
    expect(todoMark?.querySelector('svg')).toBeTruthy()
  })

  it('renders four read-only 常用 tiles with default pictograms and no employee customize control', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const actions = container!.querySelector('[data-selfservice-card="actions"]')
    expect(actions).toBeTruthy()
    expect(container!.querySelector('[data-attendance-ew-customize]')).toBeNull()
    expect(container!.querySelector('[data-attendance-ew-icon-picker]')).toBeNull()
    expect(container!.querySelector('[data-attendance-employee-quick-icons]')).toBeNull()
    expect(actions!.textContent).toContain('Makeup punch')
    expect(actions!.textContent).toContain('Leave')
    expect(actions!.textContent).toContain('Overtime')
    expect(actions!.textContent).toContain('Shift swap')
    expect(container!.querySelector('[data-selfservice-action="missing-punch"]')?.getAttribute('data-attendance-ew-icon')).toBe('clock-plus')
    expect(vi.mocked(apiFetch).mock.calls.some(([url]) => (
      typeof url === 'string' && url.includes('/api/attendance/employee-quick-action-icons')
    ))).toBe(true)
    expect(settingsFetchCount()).toBe(0)
    expect(container!.querySelector('[data-selfservice-action="leave"]')?.getAttribute('data-attendance-ew-icon')).toBe('calendar')
    expect(container!.querySelector('[data-selfservice-action="overtime"]')?.getAttribute('data-attendance-ew-icon')).toBe('moon')
    expect(container!.querySelector('[data-selfservice-action="shift-swap"]')?.getAttribute('data-attendance-ew-icon')).toBe('swap')
    for (const icon of container!.querySelectorAll('.attendance-ew__tile-icon')) {
      expect(icon.textContent?.trim(), 'tiles use filled pictograms, not 补/假/加/换 glyphs').toBe('')
    }
  })

  it('W2/4355 late/early without anomaly: attention offers a records review action', async () => {
    const defaultImpl = vi.mocked(apiFetch).getMockImplementation()
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/anomalies?')) {
        return jsonResponse(200, { ok: true, data: { items: [] } })
      }
      if (url.includes('/api/attendance/requests?')) {
        return jsonResponse(200, { ok: true, data: { items: [] } })
      }
      if (!defaultImpl) return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
      return defaultImpl(input, init)
    })

    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const attention = container!.querySelector('[data-attendance-overview-attention]')
    expect(attention?.getAttribute('data-attendance-overview-attention-key')).toBe('record_review')
    expect(attention?.textContent).toContain('Review the focus workday')
    expect(container!.querySelector('[data-attendance-overview-attention-action]')?.textContent).toContain('Go handle')
  })

  it('W2/4355 pending-request without anomaly: attention tracks approval and never exposes approve/reject', async () => {
    const defaultImpl = vi.mocked(apiFetch).getMockImplementation()
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/anomalies?')) {
        return jsonResponse(200, { ok: true, data: { items: [] } })
      }
      if (url.includes('/api/attendance/records?')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [{
              id: 'record-today',
              work_date: '2026-04-15',
              first_in_at: '2026-04-15T09:00:00+08:00',
              last_out_at: '2026-04-15T18:00:00+08:00',
              work_minutes: 480,
              late_minutes: 0,
              early_leave_minutes: 0,
              status: 'normal',
              meta: {},
            }],
            total: 1,
          },
        })
      }
      if (!defaultImpl) return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
      return defaultImpl(input, init)
    })

    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const attention = container!.querySelector('[data-attendance-overview-attention]')
    expect(attention?.getAttribute('data-attendance-overview-attention-key')).toBe('request_pending')
    expect(attention?.textContent).toContain('Track pending approvals')
    expect(container!.querySelector('[data-attendance-overview-attention-action]')?.textContent).toContain('Go handle')
    const attentionButtons = Array.from(attention!.querySelectorAll('button')).map((button) => button.textContent?.trim())
    expect(attentionButtons).not.toContain('Approve')
    expect(attentionButtons).not.toContain('Reject')
  })

  it('W2/4355 all-clear: normal day has an explicit caught-up state and no fabricated CTA', async () => {
    const defaultImpl = vi.mocked(apiFetch).getMockImplementation()
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/anomalies?')) {
        return jsonResponse(200, { ok: true, data: { items: [] } })
      }
      if (url.includes('/api/attendance/requests?')) {
        return jsonResponse(200, { ok: true, data: { items: [] } })
      }
      if (url.includes('/api/attendance/records?')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [{
              id: 'record-today',
              work_date: '2026-04-15',
              first_in_at: '2026-04-15T09:00:00+08:00',
              last_out_at: '2026-04-15T18:00:00+08:00',
              work_minutes: 480,
              late_minutes: 0,
              early_leave_minutes: 0,
              status: 'normal',
              meta: {},
            }],
            total: 1,
          },
        })
      }
      if (!defaultImpl) return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
      return defaultImpl(input, init)
    })

    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const attention = container!.querySelector('[data-attendance-overview-attention]')
    expect(attention?.getAttribute('data-attendance-overview-attention-key')).toBe('all_clear')
    expect(attention?.textContent).toContain('You are caught up')
    expect(container!.querySelector('[data-attendance-overview-attention-action]')).toBeNull()
    expect(container!.querySelector('[data-testid="attendance-hero-punch"]')).toBeTruthy()
  })

  it('updates self-service rules weekday labels when the locale changes', async () => {
    useLocale().setLocale('en')
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const rulesCard = () => container?.querySelector('[data-selfservice-card="rules"]')?.textContent ?? ''
    expect(rulesCard()).toContain('Mon, Tue, Wed, Thu, Fri')

    useLocale().setLocale('zh-CN')
    await flushUi(4)

    expect(rulesCard()).toContain('周一, 周二, 周三, 周四, 周五')
    expect(rulesCard()).not.toContain('Mon, Tue, Wed, Thu, Fri')
  })

  // #7072 review: the current instant's source may differ from today's rule (e.g. a trip that
  // starts after the shift), so the work window shows the zone only; the hero line carries the source.
  it('keeps the work window to the rule zone without a timezone source', async () => {
    useLocale().setLocale('en')
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const workWindowText = () => Array.from(container?.querySelectorAll('[data-selfservice-card="rules"] .attendance__summary-item') ?? [])
      .find(entry => ['Work window', '工作时间'].includes(entry.querySelector('span')?.textContent?.trim() ?? ''))
      ?.querySelector('strong')?.textContent?.trim()
    expect(workWindowText()).toBe('09:00-18:00 · +08:00 · Asia/Shanghai')
    expect(workWindowText()).not.toMatch(/utc|gmt/i)
    useLocale().setLocale('zh-CN')
    await flushUi(4)
    expect(workWindowText()).toBe('09:00-18:00 · +08:00 · 北京')
    expect(workWindowText()).not.toMatch(/utc|gmt/i)
    useLocale().setLocale('en')
  })

  it('clears stale self-service rules while a reload is in flight', async () => {
    installOverviewMock()
    const baseImpl = vi.mocked(apiFetch).getMockImplementation()
    let rulesCallCount = 0
    let resolveSecondRules: ((response: Response) => void) | null = null
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/rules/me')) {
        rulesCallCount += 1
        if (rulesCallCount === 1) {
          return jsonResponse(200, {
            ok: true,
            data: {
              userId: 'swap-user-a',
              orgId: 'default',
              ...rulesClockFixture(url),
              assignment: { attendanceGroups: [{ id: 'group-a', name: 'Store A' }], scheduleGroups: [] },
              runtimeRule: { timezone: 'Asia/Shanghai', workStartTime: '09:00', workEndTime: '18:00', workingDays: [1, 2, 3, 4, 5] },
              punchPolicy: { unscheduledMode: 'block', outdoorApprovalRequired: false, merge: {} },
              warnings: [],
            },
          })
        }
        return new Promise<Response>((resolve) => {
          resolveSecondRules = resolve
        })
      }
      if (baseImpl) return baseImpl(input, init)
      return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
    })

    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(12)
    expect(container?.querySelector('[data-selfservice-card="rules"]')?.textContent).toContain('Store A')

    findButton(container!, 'Refresh').click()
    await flushUi(2)
    const rulesCardDuringLoad = container?.querySelector('[data-selfservice-card="rules"]')?.textContent ?? ''
    expect(rulesCardDuringLoad).not.toContain('Store A')
    expect(rulesCardDuringLoad).toContain('Loading...')

    expect(resolveSecondRules).toBeTruthy()
    resolveSecondRules!(jsonResponse(200, {
      ok: true,
      data: {
        userId: 'swap-user-a',
        orgId: 'default',
        ...rulesClockFixture(),
        assignment: { attendanceGroups: [{ id: 'group-b', name: 'Store B' }], scheduleGroups: [] },
        runtimeRule: { timezone: 'Asia/Shanghai', workStartTime: '10:00', workEndTime: '19:00', workingDays: [2, 3, 4] },
        punchPolicy: { unscheduledMode: 'allow', outdoorApprovalRequired: false, merge: {} },
        warnings: [],
      },
    }))
    await flushUi(12)
    expect(container?.querySelector('[data-selfservice-card="rules"]')?.textContent).toContain('Store B')
  })

  it('clears stale self-service rules when a reload fails', async () => {
    installOverviewMock()
    const baseImpl = vi.mocked(apiFetch).getMockImplementation()
    let rulesCallCount = 0
    let resolveSecondRules: ((response: Response) => void) | null = null
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/rules/me')) {
        rulesCallCount += 1
        if (rulesCallCount === 1) {
          return jsonResponse(200, {
            ok: true,
            data: {
              userId: 'swap-user-a',
              orgId: 'default',
              ...rulesClockFixture(url),
              assignment: { attendanceGroups: [{ id: 'group-a', name: 'Store A' }], scheduleGroups: [] },
              runtimeRule: { timezone: 'Asia/Shanghai', workStartTime: '09:00', workEndTime: '18:00', workingDays: [1, 2, 3, 4, 5] },
              punchPolicy: { unscheduledMode: 'block', outdoorApprovalRequired: false, merge: {} },
              warnings: [],
            },
          })
        }
        return new Promise<Response>((resolve) => {
          resolveSecondRules = resolve
        })
      }
      if (baseImpl) return baseImpl(input, init)
      return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
    })

    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(12)
    expect(container?.querySelector('[data-selfservice-card="rules"]')?.textContent).toContain('Store A')

    findButton(container!, 'Refresh').click()
    await flushUi(2)
    const rulesCardDuringLoad = container?.querySelector('[data-selfservice-card="rules"]')?.textContent ?? ''
    expect(rulesCardDuringLoad).not.toContain('Store A')
    expect(rulesCardDuringLoad).toContain('Loading...')

    expect(resolveSecondRules).toBeTruthy()
    resolveSecondRules!(jsonResponse(500, { ok: false, error: { message: 'rules failed' } }))
    await flushUi(12)
    const rulesCardAfterFailure = container?.querySelector('[data-selfservice-card="rules"]')?.textContent ?? ''
    expect(rulesCardAfterFailure).toContain('Server time or today’s attendance rules unavailable')
    expect(rulesCardAfterFailure).not.toContain('Store A')
  })

  it('renders effective-calendar holiday anchors and approved overlays in the personal calendar', async () => {
    useLocale().setLocale('zh-CN')
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(12)

    const targetInput = container?.querySelector('input[name="targetUserId"]') as HTMLInputElement | null
    expect(targetInput).toBeTruthy()
    targetInput!.value = 'user-self'
    targetInput!.dispatchEvent(new Event('input', { bubbles: true }))
    findButton(container!, '刷新').click()
    await flushUi(12)

    const chips = Array.from(container!.querySelectorAll('.attendance__calendar-holiday')) as HTMLElement[]
    const statutoryChip = chips.find((chip) => chip.textContent?.includes('清明节'))
    expect(statutoryChip).toBeTruthy()
    expect(statutoryChip!.textContent).toContain('休')
    expect(statutoryChip!.textContent?.includes('清明节-1')).toBe(false)
    expect(statutoryChip!.classList.contains('calendar-source--national')).toBe(true)

    const overtimeChip = chips.find((chip) => chip.textContent?.includes('加 3h'))
    expect(overtimeChip).toBeTruthy()
    expect(overtimeChip!.textContent).toContain('班')
    expect(overtimeChip!.getAttribute('title') ?? '').toContain('加班 · 180m')
  })

  it('surfaces anomaly-driven follow-up guidance and request backlog detail', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const requestsCard = container!.querySelector('[data-selfservice-card="requests"]')?.textContent ?? ''
    const actionsCard = container!.querySelector('[data-selfservice-card="actions"]')?.textContent ?? ''
    const attentionBand = container!.querySelector('[data-attendance-overview-attention]')?.textContent ?? ''

    // Employee-overview task-first design-lock (RATIFIED 2026-07-21) §4.1:
    // Today's status card is narrowed to exactly latest-punch/work-minutes/
    // late-early — the anomaly count/copy moves to the single Needs-attention
    // item (§4.2), which is anomaly (priority 2) here, never a second
    // competing "Track pending approvals" copy for the same fixture.
    expect(attentionBand).toContain('Resolve anomaly reminders')
    expect(attentionBand).not.toContain('Track pending approvals')
    expect(requestsCard).toContain('My applications')
    expect(requestsCard).not.toContain('Summarizes the current request backlog from the visible date range.')
    expect(requestsCard).not.toContain('汇总当前可见日期区间')
    expect(requestsCard).toContain('Pending follow-up')
    expect(requestsCard).toContain('waiting for approval')
    expect(requestsCard).toContain('Pending · 1')
    expect(requestsCard).toContain('Approved · 1')
    expect(requestsCard).toContain('Rejected · 1')
    expect(requestsCard).toContain('In:')
    expect(requestsCard).toContain('Out:')
    expect(requestsCard).toContain('Reason: Family medical appointment')
    expect(requestsCard).toContain('Reason: Forgot to check in at the lobby kiosk')
    expect(requestsCard).toContain('Rejection note: Please attach lobby access evidence.')
    expect(requestsCard).toContain('has already been approved')
    expect(requestsCard).toContain('was rejected')
    expect(actionsCard).toContain('Start with missing-punch handling to resolve the current anomaly reminder.')
  })

  it('shows the decision time of each decided request, preferring metadata.resolution.resolvedAt over resolved_at', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const row = (id: string) => container!.querySelector(`[data-attendance-request-id="${id}"]`)
    const decisions = (id: string) => Array.from(row(id)?.querySelectorAll('[data-attendance-request-decision]') ?? [])
      .map(node => [node.getAttribute('data-attendance-request-decision'), node.textContent?.trim() ?? ''])

    expect(row('request-pending')?.querySelector('[data-attendance-request-decision-times]')).toBeNull()

    const approved = decisions('request-approved')
    expect(approved.map(([kind]) => kind)).toEqual(['approved'])
    expect(approved[0][1]).toMatch(/^Approved at: /)
    expect(approved[0][1]).toContain('4/11/2026')
    // The offset it is shown in is on screen (a fall-back hour repeats wall times), and it is the
    // attendance zone's (Asia/Shanghai in this fixture), not the browser's.
    expect(approved[0][1]).toMatch(/ \(\+08:00 · Asia\/Shanghai\)$/)

    const rejected = decisions('request-rejected')
    expect(rejected.map(([kind]) => kind)).toEqual(['rejected'])
    expect(rejected[0][1]).toMatch(/^Rejected at: /)
    expect(rejected[0][1]).toContain('4/9/2026')
    expect(rejected[0][1]).not.toContain('4/20/2026')
    expect(rejected[0][1]).toMatch(/ \(\+08:00 · Asia\/Shanghai\)$/)

    // The In/Out lines next to them carry the same attendance-zone offset, on the request list and
    // on the self-service card subtitle.
    const inOut = (id: string) => ['in', 'out'].map(side =>
      row(id)?.querySelector(`[data-attendance-request-${side}]`)?.textContent?.trim() ?? '')
    expect(inOut('request-approved')).toEqual([
      expect.stringMatching(/^In: 4\/10\/2026, 6:30:00 PM \(\+08:00 · Asia\/Shanghai\)$/),
      expect.stringMatching(/^Out: 4\/10\/2026, 9:30:00 PM \(\+08:00 · Asia\/Shanghai\)$/),
    ])
    const requestsCard = container!.querySelector('[data-selfservice-card="requests"]')?.textContent ?? ''
    expect(requestsCard).toMatch(/In: 4\/10\/2026, 6:30:00 PM \(\+08:00 · Asia\/Shanghai\) · Out: 4\/10\/2026, 9:30:00 PM \(\+08:00 · Asia\/Shanghai\)/)
  })

  describe('company-zone display (owner ruling 2026-12-17)', () => {
    function withRequests(items: Record<string, unknown>[]) {
      const baseImpl = vi.mocked(apiFetch).getMockImplementation()!
      vi.mocked(apiFetch).mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : (input as Request).url
        if (url.includes('/api/attendance/requests?')) return jsonResponse(200, { ok: true, data: { items } })
        return baseImpl(input, init)
      })
    }
    const zoned = (id: string, timezone: string | null) => ({
      id, work_date: '2026-04-15', request_type: 'leave', status: 'pending',
      requested_in_at: '2026-04-15T09:00:00+08:00', requested_out_at: '2026-04-15T18:00:00+08:00',
      metadata: timezone ? { minutes: 480, timezoneContextV1: { timezone } } : { minutes: 480 },
    })
    const zoneLine = (id: string) => container!.querySelector(`[data-attendance-request-id="${id}"] [data-attendance-request-zone]`)?.textContent?.trim() ?? null

    it('labels a request saved in another zone, in English, and hides the line for a same-offset zone', async () => {
      withRequests([zoned('request-tokyo', 'Asia/Tokyo'), zoned('request-taipei', 'Asia/Taipei'), zoned('request-plain', null)])
      app = createApp(AttendanceView, { mode: 'overview' })
      app.mount(container!)
      await flushUi()

      const row = container!.querySelector('[data-attendance-request-id="request-tokyo"]')
      expect(row?.querySelector('[data-attendance-request-in]')?.textContent?.trim()).toBe('In: 4/15/2026, 9:00:00 AM (+08:00 · Asia/Shanghai)')
      expect(zoneLine('request-tokyo')).toBe('Request zone: 4/15/2026, 10:00:00 AM – 4/15/2026, 7:00:00 PM (+09:00 · Asia/Tokyo)')
      expect(zoneLine('request-taipei')).toBeNull()
      expect(zoneLine('request-plain')).toBeNull()
    })

    it('labels a request saved in another zone in Chinese', async () => {
      useLocale().setLocale('zh-CN')
      withRequests([zoned('request-tokyo', 'Asia/Tokyo')])
      app = createApp(AttendanceView, { mode: 'overview' })
      app.mount(container!)
      await flushUi()

      expect(zoneLine('request-tokyo')).toBe('申请时区 2026/4/15 10:00:00 – 2026/4/15 19:00:00（+09:00 · 东京）')
      for (const title of ['汇总', '日历', '异常']) expect(cardZoneHint(title), title).toBe('按公司时区 +08:00 · 北京 统计')
      expect(requestsZoneHint()).toBe('以下时间为公司时区 +08:00 · 北京')
    })

    it('an empty recent-requests list carries no sentence about times below', async () => {
      withRequests([])
      app = createApp(AttendanceView, { mode: 'overview' })
      app.mount(container!)
      await flushUi()
      expect(cardZoneHint('Summary')).toBe('Counted in the company timezone: +08:00 · Asia/Shanghai')
      expect(requestsZoneHint()).toBeUndefined()
      expect(container!.textContent).not.toContain('Times below are in the company timezone')
    })

    // The sentence stands above every time in the list, so the cancel-round stamps (no label of
    // their own) must be in the same zone. The process and device zones are other ones.
    it('a New York company: request times, cancel-round stamps and the sentence agree on both sides of the change', async () => {
      useLocale().setLocale('zh-CN')
      deviceZone.value = 'Asia/Kolkata'
      withRequests([
        { ...zoned('request-winter', null), requested_in_at: '2026-01-15T14:00:00.000Z', requested_out_at: '2026-01-15T23:00:00.000Z' },
        { ...zoned('request-summer', null), status: 'approved', user_id: 'employee-7' },
      ])
      const withItems = vi.mocked(apiFetch).getMockImplementation()!
      vi.mocked(apiFetch).mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : (input as Request).url
        if (url.includes('/api/attendance/rules/me')) {
          const clock = rulesClockFixture(url)
          return jsonResponse(200, { ok: true, data: { ...clock,
            attendanceTimeContext: { ...clock.attendanceTimeContext, effectiveTimezone: 'America/New_York' } } })
        }
        if (url.endsWith('/api/attendance/requests/request-summer/cancel-round')) {
          return jsonResponse(200, { ok: true, data: { requestId: 'request-summer', documentInstanceId: 'apv-1', entryEnabled: false, round: {
            roundId: 'round-1', engineInstanceId: 'cr-1', outcome: 'pending', status: 'cancellation_pending_approval',
            startedAt: '2026-04-15T01:00:00.000Z', endedAt: null, closeReason: null, blockCode: null, closedBySystem: false,
            canWithdraw: false, withdrawBlockedReason: 'APPROVAL_REVOKE_FORBIDDEN', cancellationOutcome: null,
            deliveries: [{ channelType: 'dingtalk_todo', status: 'delivered', attempts: 1, createdAt: '2026-04-15T01:00:00.000Z',
              lastAttemptAt: '2026-04-15T01:00:00.000Z', updatedAt: '2026-04-15T01:00:00.000Z' }],
          } } })
        }
        return withItems(input, init)
      })
      app = createApp(AttendanceView, { mode: 'overview' })
      app.mount(container!)
      await flushUi(16)

      const row = (id: string) => container!.querySelector(`[data-attendance-request-id="${id}"]`)!
      const requestedIn = (id: string) => row(id).querySelector('[data-attendance-request-in]')?.textContent?.trim()
      expect(requestsZoneHint()).toBe('以下时间为公司时区 纽约')
      expect(cardZoneHint('汇总')).toBe('按公司时区 纽约 统计')
      expect(requestedIn('request-winter')).toBe('入: 2026/1/15 09:00:00 (-05:00 · 纽约)')
      expect(requestedIn('request-summer')).toBe('入: 2026/4/14 21:00:00 (-04:00 · 纽约)')
      expect(row('request-summer').querySelector('[data-cancel-round-delivery-created]')?.textContent?.trim()).toBe('创建于 2026/4/14 21:00:00')
    })

    // What the overview says about its zone: the three cards, the sentence above the recent
    // requests, and the banner after each of the three buttons that print one.
    async function overviewZoneTexts(zone: string) {
      useLocale().setLocale('zh-CN')
      withRequests([zoned('request-plain', null)])
      const withItems = vi.mocked(apiFetch).getMockImplementation()!
      vi.mocked(apiFetch).mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : (input as Request).url
        if (!url.includes('/api/attendance/rules/me')) return withItems(input, init)
        const clock = rulesClockFixture(url)
        return jsonResponse(200, { ok: true, data: { ...clock,
          attendanceTimeContext: { ...clock.attendanceTimeContext, effectiveTimezone: zone } } })
      })
      app = createApp(AttendanceView, { mode: 'overview' })
      app.mount(container!)
      await flushUi(16)
      const banner = async (label: string) => {
        Array.from(container!.querySelectorAll('button')).find(button => button.textContent?.trim() === label)!.click()
        await flushUi(16)
        return container!.querySelector('.attendance__status')?.textContent?.trim().split(' · ').slice(1).join(' · ')
      }
      return {
        cards: ['汇总', '日历', '异常'].map(cardZoneHint),
        requests: requestsZoneHint(),
        requestedIn: container!.querySelector('[data-attendance-request-id="request-plain"] [data-attendance-request-in]')?.textContent?.trim(),
        refresh: await banner('刷新'),
        anomalies: await banner('重载异常'),
        calendar: await banner('下月'),
      }
    }

    it.each([
      ['a New York company, without the offset of today', 'America/New_York', '纽约', '入: 2026/4/14 21:00:00 (-04:00 · 纽约)'],
      ['a company at offset zero all year', 'Africa/Abidjan', '+00:00 · Africa/Abidjan', '入: 2026/4/15 01:00:00 (+00:00 · Africa/Abidjan)'],
    ])('cards and banners name the company zone the same way: %s', async (_name, zone, label, requestedIn) => {
      expect(await overviewZoneTexts(zone)).toEqual({
        cards: Array(3).fill(`按公司时区 ${label} 统计`),
        requests: `以下时间为公司时区 ${label}`,
        requestedIn,
        refresh: `时间按公司时区 ${label}`,
        anomalies: `时间按公司时区 ${label}`,
        calendar: `时间按公司时区 ${label}`,
      })
    })

    it('a default rule still saved as UTC is not called the company zone; the times stay as they were', async () => {
      expect(await overviewZoneTexts('UTC')).toEqual({
        cards: ['汇总时区上下文: +00:00', '日历时区上下文: +00:00', '异常时区上下文: +00:00'],
        requests: undefined,
        requestedIn: '入: 2026/4/15 01:00:00 (+00:00)',
        refresh: '总览时区上下文: +00:00',
        anomalies: '异常时区上下文: +00:00',
        calendar: '日历时区上下文: +00:00',
      })
    })

    it('adds the request-zone line to the compact recent-requests card subtitle', async () => {
      withRequests([zoned('request-tokyo', 'Asia/Tokyo'), zoned('request-taipei', 'Asia/Taipei')])
      app = createApp(AttendanceView, { mode: 'overview' })
      app.mount(container!)
      await flushUi()

      const card = container!.querySelector('[data-selfservice-card="requests"]')?.textContent ?? ''
      expect(card).toContain('In: 4/15/2026, 9:00:00 AM (+08:00 · Asia/Shanghai) · Out: 4/15/2026, 6:00:00 PM (+08:00 · Asia/Shanghai) · Request zone: 4/15/2026, 10:00:00 AM – 4/15/2026, 7:00:00 PM (+09:00 · Asia/Tokyo)')
      expect(card.match(/Request zone:/g)).toHaveLength(1)
    })

    it('appends a status-banner clause, not the "times below" hint, to anomaly status sentences', async () => {
      app = createApp(AttendanceView, { mode: 'overview' })
      app.mount(container!)
      await flushUi()
      const pill = container!.querySelector<HTMLElement>('[data-attendance-anomaly-filter-value="owed_punch"]')
      expect(pill).not.toBeNull()
      pill!.click()
      await flushUi()

      const status = Array.from(container!.querySelectorAll('.attendance__status-block'))
        .map(node => node.textContent ?? '').join(' ')
      expect(status).toMatch(/Anomalies loaded \([^)]*\)\. · Times in the company timezone: \+08:00 · Asia\/Shanghai/)
      expect(status).not.toContain('Times below')
    })

    it('shows the device-local line under the hero clock only when the device offset differs', async () => {
      deviceZone.value = 'Asia/Tokyo'
      app = createApp(AttendanceView, { mode: 'overview' })
      app.mount(container!)
      await flushUi()

      const local = container!.querySelector('[data-attendance-hero-local-time]')?.textContent?.trim() ?? ''
      expect(local).toMatch(/^Local \d{2}:\d{2} \(Asia\/Tokyo\)$/)
      expect(container!.querySelector('[data-attendance-hero-timezone]')?.textContent).toContain('+08:00 · Asia/Shanghai')
      expect(container!.querySelector('[data-testid="attendance-hero-punch"]')?.textContent ?? '').not.toMatch(/UTC|GMT/)
    })

    it('hides the device-local line when the device is on the company offset', async () => {
      deviceZone.value = 'Asia/Taipei'
      app = createApp(AttendanceView, { mode: 'overview' })
      app.mount(container!)
      await flushUi()

      expect(container!.querySelector('[data-testid="attendance-hero-time"]')?.textContent).toMatch(/^\d{2}:\d{2}:\d{2}$/)
      expect(container!.querySelector('[data-attendance-hero-local-time]')).toBeNull()
    })

    describe('other display zones of the organization', () => {
      const plain = (node: Element | null | undefined) => node?.textContent?.replace(/\s/g, ' ') ?? null
      const row = (id: string) => container!.querySelector(`[data-attendance-request-id="${id}"]`)!
      const otherZones = (id: string) => plain(row(id).querySelector('[data-attendance-other-zones]'))
      const requestsCard = () => plain(container!.querySelector('[data-selfservice-card="requests"]'))
      const sent = () => vi.mocked(apiFetch).mock.calls.map(([input]) => String(input))

      async function open(items: Record<string, unknown>[], displayTimezones?: string[], companyZone = 'Asia/Shanghai') {
        const base = vi.mocked(apiFetch).getMockImplementation()!
        vi.mocked(apiFetch).mockImplementation(async (input, init) => {
          const url = typeof input === 'string' ? input : (input as Request).url
          if (url.includes('/api/attendance/requests?')) return jsonResponse(200, { ok: true, data: { items } })
          if (url.includes('/api/attendance/rules/me')) {
            const clock = rulesClockFixture(url)
            return jsonResponse(200, { ok: true, data: { ...clock, orgId: 'org-a', ...(displayTimezones ? { displayTimezones } : {}),
              attendanceTimeContext: { ...clock.attendanceTimeContext, effectiveTimezone: companyZone } } })
          }
          return base(input, init)
        })
        app = createApp(AttendanceView, { mode: 'overview' })
        app.mount(container!)
        await flushUi()
        vi.mocked(apiFetch).mockImplementation(base)
      }

      it('without a list: no new element, and the same requests and card as with one', async () => {
        const items = [zoned('request-tokyo', 'Asia/Tokyo'), zoned('request-plain', null)]
        await open(items)
        expect(container!.querySelectorAll('[data-attendance-other-zones]')).toHaveLength(0)
        const card = requestsCard()
        const children = row('request-plain').childElementCount
        const reads = sent()
        app!.unmount()
        vi.mocked(apiFetch).mockClear()

        await open(items, ['Asia/Tokyo', 'Europe/London'])
        // The clock and the two rows; the compact card stays as it was.
        expect(container!.querySelectorAll('[data-attendance-other-zones]')).toHaveLength(3)
        expect(row('request-plain').childElementCount).toBe(children + 1)
        expect(requestsCard()).toBe(card)
        expect(requestsCard()).not.toContain('Other zones')
        expect(sent()).toEqual(reads)
      })

      it('every request shows the same zones, also next to its own request zone', async () => {
        await open([zoned('request-tokyo', 'Asia/Tokyo'), zoned('request-plain', null)], ['Asia/Tokyo', 'Europe/London'])
        const line = 'Other zones: Tokyo 10:00 AM – 7:00 PM · London 2:00 AM – 11:00 AM'
        expect(zoneLine('request-tokyo')).toBe('Request zone: 4/15/2026, 10:00:00 AM – 4/15/2026, 7:00:00 PM (+09:00 · Asia/Tokyo)')
        expect(plain(row('request-tokyo').querySelector('[data-attendance-request-zone]')?.nextElementSibling)).toBe(line)
        expect(zoneLine('request-plain')).toBeNull()
        expect(plain(row('request-plain').querySelector('[data-attendance-request-in]')?.parentElement?.nextElementSibling)).toBe(line)
      })

      it('a request of another organization, which the Org ID filter can list, gets no line', async () => {
        await open([
          { ...zoned('request-own', null), org_id: 'org-a' },
          { ...zoned('request-foreign', null), org_id: 'org-b' },
          zoned('request-unnamed', null),
        ], ['Europe/London'])
        const line = 'Other zones: London 2:00 AM – 11:00 AM'
        expect([otherZones('request-own'), otherZones('request-foreign'), otherZones('request-unnamed')]).toEqual([line, null, line])
      })

      it('a New York company: each request is converted at its own instant', async () => {
        useLocale().setLocale('zh-CN')
        await open([
          { ...zoned('request-winter', null), requested_in_at: '2026-01-15T14:00:00.000Z', requested_out_at: '2026-01-15T23:00:00.000Z' },
          { ...zoned('request-summer', null), requested_in_at: '2026-07-06T13:00:00.000Z', requested_out_at: '2026-07-06T22:00:00.000Z' },
          { ...zoned('request-in-only', null), requested_in_at: '2026-03-16T13:00:00.000Z', requested_out_at: null },
          { ...zoned('request-timeless', null), requested_in_at: null, requested_out_at: null },
        ], ['Europe/London', 'Asia/Kolkata'], 'America/New_York')
        expect(otherZones('request-winter')).toBe('其他时区：伦敦 01/15 14:00 – 23:00 · 加尔各答 01/15 19:30 – 01/16 04:30')
        expect(otherZones('request-summer')).toBe('其他时区：伦敦 07/06 14:00 – 23:00 · 加尔各答 07/06 18:30 – 07/07 03:30')
        expect(otherZones('request-in-only')).toBe('其他时区：伦敦 13:00 · 加尔各答 18:30')
        expect(otherZones('request-timeless')).toBeNull()
      })

      it('drops the device line only when a listed zone already shows the same wall time', async () => {
        deviceZone.value = 'Asia/Seoul'
        await open([], ['Asia/Tokyo'])
        const heroLine = () => plain(container!.querySelector('[data-testid="attendance-hero-punch"] [data-attendance-other-zones]'))
        expect(heroLine()).toMatch(/^Other zones: Tokyo \d{2}:\d{2}$/)
        expect(container!.querySelector('[data-attendance-hero-local-time]')).toBeNull()
        app!.unmount()

        await open([], ['Europe/London'])
        expect(heroLine()).toMatch(/^Other zones: London \d{2}:\d{2}$/)
        expect(plain(container!.querySelector('[data-attendance-hero-local-time]'))).toMatch(/^Local \d{2}:\d{2} \(Asia\/Seoul\)$/)
      })

      it('a default rule still saved as UTC is no company zone: no line, and the device line stays', async () => {
        deviceZone.value = 'Asia/Seoul'
        await open([zoned('request-plain', null)], ['Asia/Tokyo'], 'UTC')
        expect(container!.querySelectorAll('[data-attendance-other-zones]')).toHaveLength(0)
        expect(plain(container!.querySelector('[data-attendance-hero-local-time]'))).toMatch(/^Local \d{2}:\d{2} \(Asia\/Seoul\)$/)
      })
    })
  })

  it('hides approval actions from employee self-service request cards', async () => {
    handlingMode.enabled = true
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    expect(container!.textContent).toContain('Open in approval center')
    expect(Array.from(container!.querySelectorAll('button')).some(
      candidate => candidate.textContent?.trim() === 'Approve'
    )).toBe(false)
    expect(Array.from(container!.querySelectorAll('button')).some(
      candidate => candidate.textContent?.trim() === 'Reject'
    )).toBe(false)
    expect(vi.mocked(apiFetch).mock.calls.some(call =>
      /\/api\/attendance\/requests\/request-pending\/(?:approve|reject)/.test(String(call[0]))
    )).toBe(false)
  })

  it('links a foreign pending request to the center for review', async () => {
    handlingMode.enabled = true
    const baseImpl = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      if (url.includes('/api/attendance/requests?')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'request-foreign-pending',
                work_date: '2026-04-15',
                request_type: 'leave',
                requested_in_at: '2026-04-15T09:00:00+08:00',
                requested_out_at: '2026-04-15T18:00:00+08:00',
                reason: 'Foreign owner pending request',
                status: 'pending',
                user_id: 'other-admin-x',
                metadata: {},
              },
            ],
          },
        })
      }
      return baseImpl(input, init)
    })

    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const row = container!.querySelector<HTMLElement>('[data-attendance-request-id="request-foreign-pending"]')
    expect(row).toBeTruthy()
    expect(row?.textContent).toContain('Open in approval center')
    expect(row?.textContent).not.toContain('Approve')
    expect(row?.textContent).not.toContain('Reject')
  })

  it('still hides approve/reject for a pending request the viewer owns themselves, even with an explicit user_id (fix 2)', async () => {
    const baseImpl = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      if (url.includes('/api/attendance/requests?')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'request-self-pending',
                work_date: '2026-04-15',
                request_type: 'leave',
                requested_in_at: '2026-04-15T09:00:00+08:00',
                requested_out_at: '2026-04-15T18:00:00+08:00',
                reason: 'Self-owned pending request',
                status: 'pending',
                user_id: authMockState.currentUserId,
                metadata: {},
              },
            ],
          },
        })
      }
      return baseImpl(input, init)
    })

    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const row = container!.querySelector<HTMLElement>('[data-attendance-request-id="request-self-pending"]')
    expect(row).toBeTruthy()
    expect(row?.textContent).not.toContain('Approve')
    expect(row?.textContent).not.toContain('Reject')
  })

  it.each([
    { label: 'tells a viewer who can decide attendance requests why their own request has no review actions', permissions: ['attendance:read', 'attendance:approve'], shown: true },
    { label: 'does not show that note to an employee who cannot decide attendance requests', permissions: ['attendance:read'], shown: false },
  ])('$label while the approval center is off', async ({ permissions, shown }) => {
    authMockState.accessSnapshot = { isAdmin: false, permissions }
    const baseImpl = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      if (url.includes('/api/attendance/requests?')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [{
              id: 'request-self-note',
              work_date: '2026-04-15',
              request_type: 'leave',
              requested_in_at: '2026-04-15T09:00:00+08:00',
              requested_out_at: '2026-04-15T18:00:00+08:00',
              reason: 'Own pending request',
              status: 'pending',
              user_id: authMockState.currentUserId,
              metadata: {},
            }],
          },
        })
      }
      return baseImpl(input, init)
    })

    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const row = container!.querySelector<HTMLElement>('[data-attendance-request-id="request-self-note"]')
    expect(row).toBeTruthy()
    expect(row?.textContent).not.toContain('Approve')
    const note = 'You cannot review attendance requests that involve you.'
    if (shown) expect(row?.textContent).toContain(note)
    else expect(row?.textContent).not.toContain(note)
  })

  function mountCenter(id: string) {
    authMockState.accessSnapshot ??= { isAdmin: false, permissions: ['attendance:approve'] }
    const route = reactive({ query: { requestId: id, tab: 'pending' } })
    app = createApp(AttendanceApprovalWorkspace)
    app.provide(routeLocationKey, route as unknown as RouteLocationNormalizedLoaded)
    app.mount(container!)
    return route
  }

  it('opens a focused attendance approval request from approval center and exposes review actions', async () => {
    mountCenter('request-focused')
    await flushUi(12)

    expect(vi.mocked(apiFetch).mock.calls.some(call =>
      String(call[0]).endsWith(`/api/attendance/requests/request-focused?orgId=${encodeURIComponent(authMockState.sessionOrgId)}`),
    )).toBe(true)

    const focusedItem = container!.querySelector('article')
    expect(focusedItem?.textContent).toContain('Time correction')
    expect(focusedItem?.textContent).toContain('Approval-center pending item')
    expect(focusedItem?.textContent).toContain('Approve')
    expect(focusedItem?.textContent).toContain('Reject')

    findButton(container!, 'Approve').click()
    await flushUi(12)

    expect(vi.mocked(apiFetch).mock.calls.some(call =>
      String(call[0]).includes('/api/attendance/requests/request-focused/approve'),
    )).toBe(true)
  })

  it('keeps the request list available when the focused approval request cannot be loaded', async () => {
    app = createApp(AttendanceView, {
      mode: 'overview',
      initialSectionId: 'attendance-overview-requests',
      initialRequestId: 'request-missing',
    })
    app.mount(container!)
    await flushUi(12)

    expect(vi.mocked(apiFetch).mock.calls.some(call =>
      String(call[0]).endsWith(`/api/attendance/requests/request-missing?orgId=${encodeURIComponent(authMockState.sessionOrgId)}`),
    )).toBe(true)

    expect(container!.textContent).toContain('Focused request is no longer available.')
    expect(container!.textContent).toContain('Family medical appointment')
    expect(container!.querySelector('[data-attendance-request-focused="true"]')).toBeNull()
  })

  // The approval center is off by default; the workbench keeps its own approve / reject / cancel
  // actions. Organizations on the canonical write boundary refuse an unidentified command with
  // 422 W4C0_OPERATION_ID_REQUIRED; the workbench then resends it with an operation id and the
  // version read from the request detail.
  function negotiatedWrites(pathPart: string, base: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
    const bodies: Array<Record<string, unknown>> = []
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      if (url.includes(pathPart) && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
        bodies.push(body)
        if (!body.operationId) {
          return jsonResponse(422, { ok: false, error: { code: 'W4C0_OPERATION_ID_REQUIRED', message: 'W4C0_OPERATION_ID_REQUIRED' } })
        }
      }
      return base(input as RequestInfo, init)
    })
    return bodies
  }

  it('shows approve/reject for a pending request owned by someone else in the workbench while the approval center is off', async () => {
    const baseImpl = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      if (url.includes('/api/attendance/requests?')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [{
              id: 'request-foreign-pending',
              work_date: '2026-04-15',
              request_type: 'leave',
              requested_in_at: '2026-04-15T09:00:00+08:00',
              requested_out_at: '2026-04-15T18:00:00+08:00',
              reason: 'Foreign owner pending request',
              status: 'pending',
              user_id: 'other-admin-x',
              metadata: {},
            }],
          },
        })
      }
      if (url.includes('/api/attendance/requests/request-foreign-pending?')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            request: { id: 'request-foreign-pending', user_id: 'other-admin-x', status: 'pending' },
            approvalCursor: { version: 2, node: 'attendance_request_step_0' },
          },
        })
      }
      if (url.includes('/api/attendance/requests/request-foreign-pending/approve')) {
        return jsonResponse(200, { ok: true, data: { requestId: 'request-foreign-pending', status: 'approved' } })
      }
      return baseImpl(input, init)
    })
    const bodies = negotiatedWrites('/api/attendance/requests/request-foreign-pending/approve', vi.mocked(apiFetch).getMockImplementation()!)

    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const row = container!.querySelector<HTMLElement>('[data-attendance-request-id="request-foreign-pending"]')
    expect(row).toBeTruthy()
    expect(row?.textContent).toContain('Approve')
    expect(row?.textContent).toContain('Reject')
    expect(row?.textContent).not.toContain('Open in approval center')

    const approveButton = Array.from(row!.querySelectorAll<HTMLButtonElement>('button'))
      .find(candidate => candidate.textContent?.trim() === 'Approve')
    expect(approveButton).toBeTruthy()
    approveButton!.click()
    await flushUi(12)

    expect(bodies).toEqual([
      {},
      {
        expectedApprovalVersion: 2,
        expectedApprovalNode: 'attendance_request_step_0',
        operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      },
    ])
  })

  // The unidentified approve is refused with W4C0_OPERATION_ID_REQUIRED. The missing-default
  // 422 is the identified command that follows, once the detail cursor is on the body.
  it.each(['en', 'zh-CN'])('shows the missing-default-rule copy when final approve fails while the approval center is off (%s)', async (locale) => {
    const previousLocale = useLocale().locale.value
    try {
      useLocale().setLocale(locale)
      const baseImpl = vi.mocked(apiFetch).getMockImplementation()!
      vi.mocked(apiFetch).mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : (input as Request).url
        if (url.includes('/api/attendance/requests?')) {
          return jsonResponse(200, {
            ok: true,
            data: {
              items: [{
                id: 'request-foreign-pending',
                work_date: '2026-04-15',
                request_type: 'leave',
                requested_in_at: '2026-04-15T09:00:00+08:00',
                requested_out_at: '2026-04-15T18:00:00+08:00',
                reason: 'Foreign owner pending request',
                status: 'pending',
                user_id: 'other-admin-x',
                metadata: {},
              }],
            },
          })
        }
        if (url.includes('/api/attendance/requests/request-foreign-pending?')) {
          return jsonResponse(200, {
            ok: true,
            data: {
              request: { id: 'request-foreign-pending', user_id: 'other-admin-x', status: 'pending' },
              approvalCursor: { version: 2, node: 'attendance_request_step_0' },
            },
          })
        }
        if (url.includes('/api/attendance/requests/request-foreign-pending/approve')) {
          return jsonResponse(422, {
            ok: false,
            error: { code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED', message: 'PRIVATE_SENTINEL' },
          })
        }
        return baseImpl(input, init)
      })
      negotiatedWrites('/api/attendance/requests/request-foreign-pending/approve', vi.mocked(apiFetch).getMockImplementation()!)

      app = createApp(AttendanceView, { mode: 'overview' })
      app.mount(container!)
      await flushUi()

      const row = container!.querySelector<HTMLElement>('[data-attendance-request-id="request-foreign-pending"]')
      expect(row).toBeTruthy()
      const approveLabel = locale === 'zh-CN' ? '批准' : 'Approve'
      const approveButton = Array.from(row!.querySelectorAll<HTMLButtonElement>('button'))
        .find(candidate => candidate.textContent?.trim() === approveLabel)
      expect(approveButton).toBeTruthy()
      approveButton!.click()
      await flushUi(12)
      // A single flushUi(12) returns with the status block still unmounted. Four more
      // cycles paint the live banner (measured: 0 blocks after 12, copy present after 16).
      await flushUi(4)
      expectMissingDefaultRuleBanner(container!, locale)
      const banner = container!.querySelector<HTMLElement>('.attendance__status-block')
      expect(banner, 'expected status banner').toBeTruthy()
      expect(banner!.textContent).not.toContain(locale === 'zh-CN' ? '重载申请' : 'Reload requests')
    } finally {
      useLocale().setLocale(previousLocale)
    }
  })

  it('opens a focused approval request in the workbench while the approval center is off and exposes review actions', async () => {
    app = createApp(AttendanceView, {
      mode: 'overview',
      initialSectionId: 'attendance-overview-requests',
      initialRequestId: 'request-focused',
    })
    app.mount(container!)
    await flushUi(12)

    expect(vi.mocked(apiFetch).mock.calls.some(call =>
      String(call[0]).endsWith(`/api/attendance/requests/request-focused?orgId=${encodeURIComponent(authMockState.sessionOrgId)}`),
    )).toBe(true)

    const focusedItem = container!.querySelector<HTMLElement>('[data-attendance-request-id="request-focused"]')
    expect(focusedItem).toBeTruthy()
    expect(focusedItem?.dataset.attendanceRequestFocused).toBe('true')
    expect(focusedItem?.textContent).toContain('Opened from Approval Center')
    expect(focusedItem?.textContent).toContain('Time correction')
    expect(focusedItem?.textContent).toContain('Approval-center pending item')
    expect(focusedItem?.textContent).toContain('Approve')
    expect(focusedItem?.textContent).toContain('Reject')

    findButton(container!, 'Approve').click()
    await flushUi(12)

    const approveCalls = vi.mocked(apiFetch).mock.calls.filter(call =>
      String(call[0]).includes('/api/attendance/requests/request-focused/approve'))
    expect(approveCalls).toHaveLength(1)
    expect(approveCalls[0][1]?.method).toBe('POST')
  })

  it('cancels an own pending request in the workbench with an operation id when required', async () => {
    const bodies = negotiatedWrites('/api/attendance/requests/request-pending/cancel', vi.mocked(apiFetch).getMockImplementation()!)
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const row = container!.querySelector<HTMLElement>('[data-attendance-request-id="request-pending"]')
    expect(row).toBeTruthy()
    const cancel = Array.from(row!.querySelectorAll<HTMLButtonElement>('button'))
      .find(candidate => candidate.textContent?.trim() === 'Cancel')
    expect(cancel).toBeTruthy()
    cancel!.click()
    await flushUi(12)

    expect(bodies).toEqual([
      {},
      {
        expectedSnapshotVersion: 0,
        expectedSnapshotFingerprint: '0'.repeat(64),
        operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      },
    ])
  })

  // 撤销锁增补 P-11 (a): a cancel round's todo item links to the ORIGINAL leave with the same deep link
  // the approval center uses (`?section=attendance-overview-requests&requestId=<id>`). The page must
  // locate that leave (loaded, first, focused), open the collapsed request tools, and mount the
  // cancel-round block on the focused row so the round's progress shows there.
  it('a cancel-round todo deep link lands on the focused approved leave with its cancel-round progress', async () => {
    const baseImpl = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      if (url.endsWith(`/api/attendance/requests/request-leave-focused?orgId=${encodeURIComponent(authMockState.sessionOrgId)}`)) {
        return jsonResponse(200, {
          ok: true,
          data: {
            request: {
              id: 'request-leave-focused',
              work_date: '2026-04-20',
              request_type: 'leave',
              requested_in_at: '2026-04-20T09:00:00+08:00',
              requested_out_at: '2026-04-20T18:00:00+08:00',
              reason: 'Leave with a pending cancellation',
              status: 'approved',
              user_id: 'employee-7',
              metadata: {},
            },
          },
        })
      }
      if (url.endsWith('/api/attendance/requests/request-leave-focused/cancel-round')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            requestId: 'request-leave-focused',
            documentInstanceId: 'apv-original',
            entryEnabled: false,
            round: {
              roundId: 'round-1', engineInstanceId: 'cr-1', outcome: 'pending', status: 'cancellation_pending_approval',
              startedAt: '2026-04-15T01:00:00.000Z', endedAt: null, closeReason: null, blockCode: null,
              closedBySystem: false, canWithdraw: false, withdrawBlockedReason: 'APPROVAL_REVOKE_FORBIDDEN',
              cancellationOutcome: null, deliveries: [],
            },
          },
        })
      }
      return baseImpl(input, init)
    })

    mountCenter('request-leave-focused')
    await flushUi(16)
    expect(vi.mocked(apiFetch).mock.calls.some(call =>
      String(call[0]).endsWith('/api/attendance/requests/request-leave-focused/cancel-round'),
    )).toBe(true)
    const block = container!.querySelector<HTMLElement>('[data-attendance-cancel-round="request-leave-focused"]')
    expect(block).toBeTruthy()
    expect(block!.querySelector('[data-cancel-round-status]')?.textContent).toBe('Cancellation pending approval')
  })

  // An approver with nothing to decide (e.g. the launch flag is OFF and no round was ever launched) sees no
  // approver card on the overview at all: the list is read, comes back empty, and nothing is rendered.
  it('an approver with no pending cancellation sees no approver card on the overview', async () => {
    authMockState.accessSnapshot = { isAdmin: false, permissions: ['attendance:read', 'attendance:approve'] }
    const baseImpl = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      if (url.endsWith(`/api/attendance/cancel-rounds/pending?orgId=${encodeURIComponent(authMockState.sessionOrgId)}`)) {
        return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
      }
      return baseImpl(input, init)
    })

    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(16)

    const pendingReads = vi.mocked(apiFetch).mock.calls.filter(call =>
      String(call[0]).endsWith(`/api/attendance/cancel-rounds/pending?orgId=${encodeURIComponent(authMockState.sessionOrgId)}`))
    expect(pendingReads).toHaveLength(1)
    expect(container!.querySelector('[data-attendance-request-tools]')).toBeTruthy()
    expect(container!.querySelector('[data-cancel-round-pending]')).toBeNull()
    expect(container!.textContent).not.toContain('Cancellation requests awaiting my approval')
    expect(container!.textContent).not.toContain('No cancellation requests are waiting for your approval')
  })

  // The person who follows a cancel round's todo item is usually an APPROVER of that round (not the
  // requester). The decision lives in the attendance-side 「待我审批的撤销申请」 card, whose deep-linked row
  // is marked and ends up in view — the page's own scroll to the request tools does not leave it behind.
  it('a cancel-round todo deep link followed by an approver ends with the approver row marked and in view', async () => {
    authMockState.accessSnapshot = { isAdmin: false, permissions: ['attendance:read', 'attendance:approve'] }
    const baseImpl = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      if (url.endsWith(`/api/attendance/cancel-rounds/pending?orgId=${encodeURIComponent(authMockState.sessionOrgId)}`)) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                requestId: 'request-other', roundId: 'round-0', engineInstanceId: 'cr-0', requesterUserId: 'employee-8',
                requesterName: 'Other', requestType: 'leave', startAt: null, endAt: null, launchedAt: null,
              },
              {
                requestId: 'request-leave-focused', roundId: 'round-1', engineInstanceId: 'cr-1', requesterUserId: 'employee-7',
                requesterName: 'Employee Seven', requestType: 'leave', startAt: '2026-04-20T01:00:00.000Z',
                endAt: '2026-04-20T10:00:00.000Z', launchedAt: '2026-04-15T01:00:00.000Z',
              },
            ],
            total: 2,
          },
        })
      }
      if (url.endsWith(`/api/attendance/requests/request-leave-focused?orgId=${encodeURIComponent(authMockState.sessionOrgId)}`)) {
        return jsonResponse(200, {
          ok: true,
          data: {
            request: {
              id: 'request-leave-focused', work_date: '2026-04-20', request_type: 'leave',
              requested_in_at: '2026-04-20T09:00:00+08:00', requested_out_at: '2026-04-20T18:00:00+08:00',
              reason: 'Leave with a pending cancellation', status: 'approved', user_id: 'employee-7', metadata: {},
            },
          },
        })
      }
      if (url.endsWith('/api/attendance/requests/request-leave-focused/cancel-round')) {
        return jsonResponse(404, { ok: false, error: { code: 'NOT_FOUND', message: 'x' } })
      }
      return baseImpl(input, init)
    })

    mountCenter('request-leave-focused')
    await flushUi(16)

    const card = container!.querySelector<HTMLElement>('[data-cancel-round-pending]')
    expect(card?.dataset.cancelRoundPendingState).toBe('ready')
    const marked = [...card!.querySelectorAll<HTMLElement>('[data-cancel-round-pending-focused="true"]')]
    expect(marked.map(row => row.dataset.cancelRoundPendingItem)).toEqual(['request-leave-focused'])
    expect(marked[0]!.querySelector('[data-cancel-round-pending-approve]')).toBeTruthy()
    const scroll = vi.mocked(HTMLElement.prototype.scrollIntoView)
    expect(scroll.mock.instances.at(-1)).toBe(marked[0])
  })

  // The other order: the approver row has already landed for this request id when the page's own
  // deep-link section scroll (re-)runs. Constructed here by adding the `section` query after the card
  // has landed (same request id); the page's scroll to the request tools must not pull the view away.
  it('a section scroll that re-runs after the approver row landed for the same request id leaves that row in view', async () => {
    authMockState.accessSnapshot = { isAdmin: false, permissions: ['attendance:read', 'attendance:approve'] }
    const baseImpl = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      if (url.endsWith(`/api/attendance/cancel-rounds/pending?orgId=${encodeURIComponent(authMockState.sessionOrgId)}`)) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                requestId: 'request-leave-focused', roundId: 'round-1', engineInstanceId: 'cr-1', requesterUserId: 'employee-7',
                requesterName: 'Employee Seven', requestType: 'leave', startAt: '2026-04-20T01:00:00.000Z',
                endAt: '2026-04-20T10:00:00.000Z', launchedAt: '2026-04-15T01:00:00.000Z',
              },
            ],
            total: 1,
          },
        })
      }
      if (url.endsWith(`/api/attendance/requests/request-leave-focused?orgId=${encodeURIComponent(authMockState.sessionOrgId)}`)) {
        return jsonResponse(200, {
          ok: true,
          data: {
            request: {
              id: 'request-leave-focused', work_date: '2026-04-20', request_type: 'leave',
              requested_in_at: '2026-04-20T09:00:00+08:00', requested_out_at: '2026-04-20T18:00:00+08:00',
              reason: 'Leave with a pending cancellation', status: 'approved', user_id: 'employee-7', metadata: {},
            },
          },
        })
      }
      if (url.endsWith('/api/attendance/requests/request-leave-focused/cancel-round')) {
        return jsonResponse(404, { ok: false, error: { code: 'NOT_FOUND', message: 'x' } })
      }
      return baseImpl(input, init)
    })

    const route = mountCenter('request-leave-focused')
    await flushUi(16)
    const scroll = vi.mocked(HTMLElement.prototype.scrollIntoView)
    const markedRow = () => container!.querySelector<HTMLElement>(
      '[data-cancel-round-pending] [data-cancel-round-pending-focused="true"]',
    )
    expect(markedRow()?.dataset.cancelRoundPendingItem).toBe('request-leave-focused')
    expect(scroll.mock.instances.at(-1)).toBe(markedRow())
    route.query.requestId = 'request-not-in-approver-list'
    await flushUi(16)
    expect(markedRow()).toBeNull()
  })

  it('keeps focused attendance rejection comment required before calling the API', async () => {
    const original = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (url, options) => {
      if (String(url).includes('/request-focused/reject') && !JSON.parse(String(options?.body)).operationId) {
        return jsonResponse(422, { error: { code: 'W4C0_OPERATION_ID_REQUIRED' } })
      }
      return original(url, options)
    })
    mountCenter('request-focused')
    await flushUi(16)
    expect(findButton(container!, 'Reject').disabled).toBe(true)
    const field = container!.querySelector('textarea')!
    field.value = 'Need evidence'
    field.dispatchEvent(new Event('input'))
    await flushUi()
    findButton(container!, 'Reject').click()
    await flushUi(16)
    const rejectCall = vi.mocked(apiFetch).mock.calls.filter(call =>
      String(call[0]).includes('/api/attendance/requests/request-focused/reject'),
    ).at(-1)
    expect(rejectCall).toBeTruthy()
    expect(JSON.parse(String(rejectCall?.[1]?.body ?? '{}'))).toEqual({
      comment: 'Need evidence', operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      expectedApprovalVersion: 4, expectedApprovalNode: 'attendance_request_step_0',
    })
  })

  it('prefills the request form from quick actions without leaving overview', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const requestType = container!.querySelector<HTMLSelectElement>('#attendance-request-type')
    const workDate = container!.querySelector<HTMLInputElement>('#attendance-request-work-date')
    const leaveButton = container!.querySelector<HTMLButtonElement>('[data-selfservice-action="leave"]')
    const missingPunchButton = container!.querySelector<HTMLButtonElement>('[data-selfservice-action="missing-punch"]')

    expect(requestType).toBeTruthy()
    expect(workDate).toBeTruthy()
    expect(leaveButton).toBeTruthy()
    expect(missingPunchButton).toBeTruthy()

    leaveButton!.click()
    await flushUi(3)
    expect(requestType?.value).toBe('leave')
    expect(workDate?.value).toBe('2026-04-15')
    expect(container!.querySelector('[data-attendance-leave-request-card]')).toBeTruthy()
    expect(container!.querySelector('[data-attendance-makeup-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-overtime-request-card]')).toBeNull()

    missingPunchButton!.click()
    await flushUi(3)
    expect(requestType?.value).toBe('missed_check_in')
    expect(workDate?.value).toBe('2026-04-15')
    expect(container!.querySelector('[data-attendance-leave-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-makeup-request-card]')).toBeTruthy()
    expect(container!.querySelector('[data-attendance-overtime-request-card]')).toBeNull()

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="overtime"]')!.click()
    await flushUi(3)
    expect(requestType?.value).toBe('overtime')
    expect(workDate?.value).toBe('2026-04-15')
    expect(container!.querySelector('[data-attendance-leave-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-makeup-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-overtime-request-card]')).toBeTruthy()
  })

  it('loads active leave and overtime policies into self-service request selectors', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    expect(vi.mocked(apiFetch).mock.calls.some(call =>
      String(call[0]) === '/api/attendance/leave-types?orgId=default&isActive=true'
    )).toBe(true)
    expect(vi.mocked(apiFetch).mock.calls.some(call =>
      String(call[0]) === '/api/attendance/overtime-rules?orgId=default&isActive=true'
    )).toBe(true)

    const requestType = container!.querySelector<HTMLSelectElement>('#attendance-request-type')
    expect(requestType).toBeTruthy()
    requestType!.value = 'leave'
    requestType!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const leaveType = container!.querySelector<HTMLSelectElement>('#attendance-request-leave-type')
    expect(leaveType).toBeTruthy()
    expect(leaveType!.disabled).toBe(false)
    expect(leaveType!.value).toBe('leave-annual')
    expect(leaveType!.textContent).toContain('Annual Leave')

    requestType!.value = 'overtime'
    requestType!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const overtimeRule = container!.querySelector<HTMLSelectElement>('#attendance-request-overtime-rule')
    expect(overtimeRule).toBeTruthy()
    expect(overtimeRule!.disabled).toBe(false)
    expect(overtimeRule!.value).toBe('ot-default')
    expect(overtimeRule!.textContent).toContain('Standard Overtime')
  })

  it('preserves a stale outdoor-note draft and sends nothing when punch is invoked programmatically', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()
    const state = app._instance!.setupState as unknown as {
      attendanceSessionGuard: { invalidate: () => void }
      punchOutdoorNoteDraft: string
      punchOutdoorNoteRequired: boolean
      punch: (event: string, note: string) => Promise<void>
    }
    state.punchOutdoorNoteDraft = 'Synthetic unsaved note'
    state.punchOutdoorNoteRequired = true
    state.attendanceSessionGuard.invalidate()
    const before = vi.mocked(apiFetch).mock.calls.length
    await state.punch('check_in', state.punchOutdoorNoteDraft)
    expect(vi.mocked(apiFetch).mock.calls).toHaveLength(before)
    expect(state.punchOutdoorNoteDraft).toBe('Synthetic unsaved note')
    expect(state.punchOutdoorNoteRequired).toBe(true)
  })

  it.each(['identity', 'plugins-resolve', 'plugins-reject'])('ignores stale mount continuation: %s', async phase => {
    let finishIdentity!: (id: string) => void
    let finishPlugins!: () => void
    let rejectPlugins!: (error: Error) => void
    authMockState.identityPending = new Promise(resolve => { finishIdentity = resolve })
    authMockState.pluginsPending = new Promise((resolve, reject) => { finishPlugins = resolve; rejectPlugins = reject })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()
    const state = app._instance!.setupState as unknown as {
      attendanceSessionGuard: { invalidate: () => void }
      currentUserId: string; committedCalendarUserId: string; pluginsLoaded: boolean
    }
    const before = [state.currentUserId, state.committedCalendarUserId, state.pluginsLoaded]
    const sent = vi.mocked(apiFetch).mock.calls.length
    state.attendanceSessionGuard.invalidate()
    if (phase === 'identity') finishIdentity('late-synthetic-user')
    else if (phase === 'plugins-resolve') finishPlugins()
    else rejectPlugins(new Error('Synthetic plugin failure'))
    await flushUi()
    expect([state.currentUserId, state.committedCalendarUserId, state.pluginsLoaded]).toEqual(before)
    expect(vi.mocked(apiFetch).mock.calls).toHaveLength(sent)
    finishIdentity('late-synthetic-user')
    finishPlugins()
    await flushUi()
  })

  it.each(['resolve', 'reject'])('preserves the sent punch draft after session change and late body %s', async outcome => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()
    const state = app._instance!.setupState as unknown as {
      attendanceSessionGuard: { invalidate: () => void }
      punchOutdoorNoteDraft: string; punchOutdoorNoteRequired: boolean
      statusMessage: string; punching: boolean
      punch: (event: string, note: string) => Promise<void>
    }
    let resolveBody!: (value: unknown) => void
    let rejectBody!: (error: Error) => void
    vi.mocked(apiFetch).mockResolvedValueOnce({ ok: true, status: 200,
      json: () => new Promise((resolve, reject) => { resolveBody = resolve; rejectBody = reject }),
    } as Response)
    state.punchOutdoorNoteDraft = 'Synthetic sent note'
    state.punchOutdoorNoteRequired = true
    const attempt = state.punch('check_in', state.punchOutdoorNoteDraft)
    await flushUi()
    expect(resolveBody).toBeTypeOf('function')
    expect(vi.mocked(apiFetch).mock.lastCall?.[0]).toBe('/api/attendance/punch')
    const sent = vi.mocked(apiFetch).mock.calls.length
    const message = state.statusMessage
    state.attendanceSessionGuard.invalidate()
    if (outcome === 'reject') rejectBody(new Error('Synthetic body failure'))
    else resolveBody({ ok: true, data: {} })
    await attempt
    await flushUi()
    expect(state.punchOutdoorNoteDraft).toBe('Synthetic sent note')
    expect(state.punchOutdoorNoteRequired).toBe(true)
    expect(state.statusMessage).toBe(message)
    expect(state.punching).toBe(false)
    expect(vi.mocked(apiFetch).mock.calls).toHaveLength(sent)
  })

  it('submits shift-swap requests through the dedicated route with exact assignment ids', async () => {
    authMockState.currentUserId = 'swap-user-a'
    const { createBodies } = installShiftSwapSelfServiceMock({ actorUserId: 'swap-user-a' })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const requestType = container!.querySelector<HTMLSelectElement>('#attendance-request-type')
    expect(requestType).toBeTruthy()
    requestType!.value = 'shift_swap'
    requestType!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(3)

    const requesterAssignment = container!.querySelector<HTMLSelectElement>('#attendance-shift-swap-requester-assignment')
    const counterpartyAssignment = container!.querySelector<HTMLSelectElement>('#attendance-shift-swap-counterparty-assignment')
    expect(requesterAssignment).toBeTruthy()
    expect(counterpartyAssignment).toBeTruthy()
    await vi.waitFor(() => {
      expect(requesterAssignment!.value).toBe('assignment-a')
      expect(counterpartyAssignment!.value).toBe('assignment-b')
    }, { timeout: 1000 })
    expect(Array.from(requesterAssignment!.options).map(option => option.value).filter(Boolean)).toEqual(['assignment-a'])
    expect(Array.from(counterpartyAssignment!.options).map(option => option.value).filter(Boolean)).toEqual(['assignment-b'])

    const reason = container!.querySelector<HTMLInputElement>('#attendance-request-reason')
    expect(reason).toBeTruthy()
    reason!.value = 'Need to swap with evening shift'
    reason!.dispatchEvent(new Event('input', { bubbles: true }))

    findButton(container!, 'Submit request').click()
    await flushUi()

    // The first and only create request already carries the operation id.
    expect(createBodies).toEqual([
      {
        requesterAssignmentId: 'assignment-a',
        orgId: 'default',
        counterpartyAssignmentId: 'assignment-b',
        reason: 'Need to swap with evening shift',
        operationId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
      },
    ])
    const genericRequestPosts = vi.mocked(apiFetch).mock.calls.filter(([url, init]) =>
      String(url).endsWith('/api/attendance/requests')
      && String((init as RequestInit | undefined)?.method || 'GET').toUpperCase() === 'POST',
    )
    expect(genericRequestPosts).toEqual([])
  })

  it('lets the counterparty accept a pending shift-swap request from the dedicated list', async () => {
    authMockState.currentUserId = 'swap-user-b'
    const { acceptCalls } = installShiftSwapSelfServiceMock({ actorUserId: 'swap-user-b' })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const shiftSwapSection = container!.querySelector<HTMLElement>('[data-shift-swap-requests]')
    expect(shiftSwapSection).toBeTruthy()
    expect(shiftSwapSection!.textContent).toContain('Counterparty pending')
    expect(shiftSwapSection!.textContent).toContain('swap-user-a')
    expect(shiftSwapSection!.textContent).toContain('swap-user-b')
    expect(shiftSwapSection!.textContent).toContain('Accept swap')
    expect(shiftSwapSection!.textContent).toContain('Reject swap')
    expect(shiftSwapSection!.textContent).not.toContain('Cancel')

    findButton(container!, 'Accept swap').click()
    await flushUi(4)

    expect(acceptCalls).toEqual(['/api/attendance/shift-swap-requests/swap-request-1/accept'])
  })

  it('lets the counterparty reject a pending shift-swap request through the dedicated route', async () => {
    authMockState.currentUserId = 'swap-user-b'
    const { rejectCalls } = installShiftSwapSelfServiceMock({ actorUserId: 'swap-user-b' })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const shiftSwapSection = container!.querySelector<HTMLElement>('[data-shift-swap-requests]')
    expect(shiftSwapSection).toBeTruthy()
    expect(shiftSwapSection!.textContent).toContain('Reject swap')
    expect(shiftSwapSection!.textContent).not.toContain('Cancel')

    findButton(container!, 'Reject swap').click()
    await flushUi(4)

    expect(rejectCalls).toEqual(['/api/attendance/shift-swap-requests/swap-request-1/reject'])
  })

  it('lets the requester cancel a pending shift-swap request through the dedicated route while the approval center is off', async () => {
    authMockState.currentUserId = 'swap-user-a'
    const { cancelCalls } = installShiftSwapSelfServiceMock({ actorUserId: 'swap-user-a' })
    const bodies: Array<Record<string, unknown>> = []
    const swapImpl = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      if (url.endsWith('/api/attendance/shift-swap-requests/swap-request-1/cancel') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
        bodies.push(body)
        if (!body.operationId) {
          return jsonResponse(422, { ok: false, error: { code: 'W4C0_OPERATION_ID_REQUIRED', message: 'W4C0_OPERATION_ID_REQUIRED' } })
        }
      }
      return swapImpl(input, init)
    })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const shiftSwapSection = container!.querySelector<HTMLElement>('[data-shift-swap-requests]')
    expect(shiftSwapSection).toBeTruthy()
    expect(shiftSwapSection!.textContent).toContain('Cancel')
    expect(shiftSwapSection!.textContent).not.toContain('Open in approval center')
    expect(shiftSwapSection!.textContent).not.toContain('Accept swap')
    expect(shiftSwapSection!.textContent).not.toContain('Reject swap')

    const cancel = Array.from(shiftSwapSection!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.trim() === 'Cancel')
    expect(cancel).toBeTruthy()
    cancel!.click()
    await flushUi(12)

    expect(cancelCalls).toEqual(['/api/attendance/shift-swap-requests/swap-request-1/cancel'])
    expect(bodies).toEqual([
      {},
      expect.objectContaining({ operationId: expect.stringMatching(/^[0-9a-f-]{36}$/) }),
    ])
    expect(Object.keys(bodies[1]).sort()).toEqual(['expectedSnapshotFingerprint', 'expectedSnapshotVersion', 'operationId'])
  })

  it('links the requester to the center to withdraw a pending shift swap', async () => {
    handlingMode.enabled = true
    authMockState.currentUserId = 'swap-user-a'
    const { cancelCalls } = installShiftSwapSelfServiceMock({ actorUserId: 'swap-user-a' })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const shiftSwapSection = container!.querySelector<HTMLElement>('[data-shift-swap-requests]')
    expect(shiftSwapSection).toBeTruthy()
    expect(shiftSwapSection!.textContent).toContain('Open in approval center')
    expect(shiftSwapSection!.textContent).not.toContain('Accept swap')
    expect(shiftSwapSection!.textContent).not.toContain('Reject swap')
    expect(cancelCalls).toEqual([])
  })

  it('explains zero-data onboarding when no attendance records exist yet', async () => {
    installZeroStateMock()
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const statusCard = container!.querySelector('[data-selfservice-card="status"]')?.textContent ?? ''
    const setupHint = container!.querySelector('[data-selfservice-setup-hint]')?.textContent ?? ''
    const attentionBand = container!.querySelector('[data-attendance-overview-attention]')?.textContent ?? ''
    const attentionKey = container!.querySelector('[data-attendance-overview-attention]')?.getAttribute('data-attendance-overview-attention-key')
    const actionsCard = container!.querySelector('[data-selfservice-card="actions"]')?.textContent ?? ''

    expect(statusCard).toContain('No attendance data is available in this range yet.')
    expect(setupHint).toContain('you may not be assigned to an attendance group yet')
    expect(setupHint).toContain('confirm your group and shift setup')
    // Employee-overview task-first design-lock §4.2 row 6 (setup_needed):
    // the single canonical attention item reuses this same setup guidance —
    // no fabricated CTA and no second competing "primary action" copy.
    expect(attentionKey).toBe('setup_needed')
    expect(attentionBand).toContain('Check attendance setup')
    expect(container!.querySelector('[data-attendance-overview-attention-action]')).toBeNull()
    expect(actionsCard).toContain('confirm your group and shift setup')

    const requestType = container!.querySelector<HTMLSelectElement>('#attendance-request-type')
    expect(requestType).toBeTruthy()
    requestType!.value = 'leave'
    requestType!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const leaveType = container!.querySelector<HTMLSelectElement>('#attendance-request-leave-type')
    expect(leaveType).toBeTruthy()
    expect(leaveType!.disabled).toBe(true)
    expect(container!.textContent).toContain('Ask an attendance admin to enable an active leave type')

    requestType!.value = 'overtime'
    requestType!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const overtimeRule = container!.querySelector<HTMLSelectElement>('#attendance-request-overtime-rule')
    expect(overtimeRule).toBeTruthy()
    expect(overtimeRule!.disabled).toBe(true)
    expect(container!.textContent).toContain('Ask an attendance admin to enable an active overtime rule')
  })

  it('surfaces punch-too-soon failures with status code, hint, and retry affordance', async () => {
    const defaultImpl = vi.mocked(apiFetch).getMockImplementation()
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/punch')) {
        expect((init as RequestInit | undefined)?.method).toBe('POST')
        return jsonResponse(400, {
          ok: false,
          error: {
            code: 'PUNCH_TOO_SOON',
            message: 'PUNCH_TOO_SOON',
          },
        })
      }
      if (!defaultImpl) return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
      return defaultImpl(input, init)
    })

    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    findButton(container!, 'Check Out').click()
    await flushUi(4)

    const pageText = container!.textContent ?? ''
    expect(pageText).toContain('Punch interval is too short. Try again shortly.')
    expect(pageText).toContain('Code: PUNCH_TOO_SOON')
    expect(pageText).toContain('Minimum punch interval is enforced by policy. Retry after the interval.')
    expect(pageText).toContain('Retry refresh')
  })

  it.each(['en', 'zh-CN'])('shows the missing-default-rule copy on punch (%s)', async (locale) => {
    const previousLocale = useLocale().locale.value
    useLocale().setLocale(locale)
    try {
      const defaultImpl = vi.mocked(apiFetch).getMockImplementation()
      vi.mocked(apiFetch).mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : input.url
        if (url.includes('/api/attendance/punch')) {
          expect((init as RequestInit | undefined)?.method).toBe('POST')
          return jsonResponse(422, {
            ok: false,
            error: { code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED', message: 'PRIVATE_SENTINEL' },
          })
        }
        if (!defaultImpl) return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
        return defaultImpl(input, init)
      })

      app = createApp(AttendanceView, { mode: 'overview' })
      app.mount(container!)
      await flushUi()

      findButton(container!, locale === 'zh-CN' ? '下班打卡' : 'Check Out').click()
      await flushUi(4)
      expectMissingDefaultRuleBanner(container!, locale)
      expect(container!.querySelector('.attendance__status-block')?.textContent).not.toContain(
        locale === 'zh-CN' ? '重试刷新' : 'Retry refresh',
      )
    } finally {
      useLocale().setLocale(previousLocale)
    }
  })

  // PR2 review fix (Codex Blocking #1): the personal calendar must read a
  // userId committed at Refresh-time, NOT the live v-model value of the
  // targetUserId input. This test types into the input without refreshing
  // and asserts that no new effective-calendar fetch fired for the typed
  // value; then clicks Refresh and asserts the fetch URL carries the typed
  // userId — same commit point as summary/records/requests.
  it('PR2 review #1: typing targetUserId does not request effective-calendar until Refresh commits it', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const effectiveCalls = () => vi.mocked(apiFetch).mock.calls.filter((call) =>
      typeof call[0] === 'string' && call[0].includes('/api/attendance/effective-calendar'),
    )
    const baselineCalls = effectiveCalls().length
    expect(effectiveCalls().some((call) => String(call[0]).includes('userId=typed-user-pr2'))).toBe(false)

    const targetInput = container?.querySelector('input[name="targetUserId"]') as HTMLInputElement | null
    expect(targetInput).toBeTruthy()
    targetInput!.value = 'typed-user-pr2'
    targetInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    // Typing must NOT have produced a new effective-calendar fetch
    expect(effectiveCalls().length).toBe(baselineCalls)
    expect(effectiveCalls().some((call) => String(call[0]).includes('userId=typed-user-pr2'))).toBe(false)

    findButton(container!, 'Refresh').click()
    await flushUi(12)

    const afterRefresh = effectiveCalls()
    expect(afterRefresh.length).toBeGreaterThan(baselineCalls)
    expect(afterRefresh.some((call) => String(call[0]).includes('userId=typed-user-pr2'))).toBe(true)
  })

  // ---- MP-5 makeup-punch request-side UX runtime ----

  it('MP-5 no-success-on-reject: anomaly-prefilled draft rejected with QUOTA_EXCEEDED shows failure, appends no row', async () => {
    const { createBodies } = installMakeupRejectMock({ code: 'MAKEUP_PUNCH_QUOTA_EXCEEDED', status: 409 })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    // Anomaly quick action = per-anomaly "Create request" button → prefill only, no POST.
    findAnomalyCreateRequestButton(container!).click()
    await flushUi(12)
    expect(container!.querySelector<HTMLSelectElement>('#attendance-request-type')?.value).toBe('missed_check_in')
    expect(requestPostCount()).toBe(0)

    const listGetsBefore = requestListGetCount()
    setFormValue(container!, '#attendance-request-in', '2026-04-15T09:00')
    findButton(container!, 'Submit request').click()
    await flushUi()

    const pageText = container!.textContent ?? ''
    expect(pageText).toContain('Makeup-punch quota for this cycle has been used.')
    expect(pageText).toContain('Code: MAKEUP_PUNCH_QUOTA_EXCEEDED')
    expect(pageText).toContain('Reload requests')
    expect(pageText).not.toContain('Request submitted.')
    expect(createBodies).toHaveLength(1)
    // Reject must not reload the request list → no fake row appended for this date.
    expect(requestListGetCount()).toBe(listGetsBefore)
  })

  it('MP-5 mapper: WINDOW_EXPIRED direct submit shows localized message + code, no action button', async () => {
    installMakeupRejectMock({ code: 'MAKEUP_PUNCH_WINDOW_EXPIRED', status: 422 })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    setFormValue(container!, '#attendance-request-type', 'missed_check_in')
    await flushUi(2)
    setFormValue(container!, '#attendance-request-work-date', '2026-04-01')
    await flushUi(12)
    setFormValue(container!, '#attendance-request-in', '2026-04-01T09:00')
    findButton(container!, 'Submit request').click()
    await flushUi()

    const pageText = container!.textContent ?? ''
    expect(pageText).toContain('This work date is outside the allowed makeup-punch window.')
    expect(pageText).toContain('Code: MAKEUP_PUNCH_WINDOW_EXPIRED')
    expect(pageText).not.toContain('Request submitted.')
  })

  it('MP-5 mapper: FUTURE_DATE_UNSUPPORTED direct submit shows localized message + code', async () => {
    installMakeupRejectMock({ code: 'MAKEUP_PUNCH_FUTURE_DATE_UNSUPPORTED', status: 422 })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    setFormValue(container!, '#attendance-request-type', 'missed_check_in')
    await flushUi(2)
    setFormValue(container!, '#attendance-request-work-date', '2026-05-01')
    await flushUi(12)
    setFormValue(container!, '#attendance-request-in', '2026-05-01T09:00')
    findButton(container!, 'Submit request').click()
    await flushUi()

    const pageText = container!.textContent ?? ''
    expect(pageText).toContain('Future work dates cannot be submitted for makeup punch.')
    expect(pageText).toContain('Code: MAKEUP_PUNCH_FUTURE_DATE_UNSUPPORTED')
    expect(pageText).not.toContain('Request submitted.')
  })

  it('MP-5 mapper: TYPE_NOT_ALLOWED hint points to policy eligibility, never "no anomaly exists"', async () => {
    installMakeupRejectMock({ code: 'MAKEUP_PUNCH_TYPE_NOT_ALLOWED', status: 422 })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    findAnomalyCreateRequestButton(container!).click()
    await flushUi(12)
    setFormValue(container!, '#attendance-request-in', '2026-04-15T09:00')
    findButton(container!, 'Submit request').click()
    await flushUi()

    const pageText = container!.textContent ?? ''
    expect(pageText).toContain('The selected date/type is not eligible under the current makeup-punch policy.')
    expect(pageText).toContain('Code: MAKEUP_PUNCH_TYPE_NOT_ALLOWED')
    expect(pageText).toContain('anomaly quick action if available')
    expect(pageText).not.toMatch(/no anomaly (exists|is present|was found)/i)
    expect(pageText).not.toContain('Request submitted.')
  })

  it('MP-5 mapper: REASON_REQUIRED keeps a submit-focused retry action', async () => {
    installMakeupRejectMock({ code: 'MAKEUP_PUNCH_REASON_REQUIRED', status: 422 })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    setFormValue(container!, '#attendance-request-type', 'missed_check_in')
    await flushUi(2)
    setFormValue(container!, '#attendance-request-work-date', '2026-04-13')
    await flushUi(12)
    setFormValue(container!, '#attendance-request-in', '2026-04-13T09:00')
    findButton(container!, 'Submit request').click()
    await flushUi()

    const pageText = container!.textContent ?? ''
    expect(pageText).toContain('A reason is required by the makeup-punch policy.')
    expect(pageText).toContain('Code: MAKEUP_PUNCH_REASON_REQUIRED')
    expect(pageText).toContain('Retry submit request')
    expect(pageText).not.toContain('Request submitted.')
  })

  it('MP-5 attachment gate: ATTACHMENT_REQUIRED exposes the input; retry after filling sends attachmentUrl', async () => {
    const { createBodies } = installMakeupRejectMock({
      code: 'MAKEUP_PUNCH_ATTACHMENT_REQUIRED',
      status: 422,
      succeedAfter: 1,
    })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    setFormValue(container!, '#attendance-request-type', 'time_correction')
    await flushUi(2)
    // Attachment field is exposed for makeup request types (broadened v-if).
    const attachments = container!.querySelectorAll('#attendance-request-attachment')
    expect(attachments).toHaveLength(1) // no duplicate DOM id
    setFormValue(container!, '#attendance-request-work-date', '2026-04-13')
    await flushUi(12)
    setFormValue(container!, '#attendance-request-in', '2026-04-13T09:00')
    findButton(container!, 'Submit request').click()
    await flushUi()

    const afterReject = container!.textContent ?? ''
    expect(afterReject).toContain('An attachment is required by the makeup-punch policy.')
    expect(afterReject).toContain('Code: MAKEUP_PUNCH_ATTACHMENT_REQUIRED')
    expect(afterReject).toContain('Retry submit request')
    expect(afterReject).not.toContain('Request submitted.')
    expect(createBodies).toHaveLength(1)
    expect(createBodies[0].attachmentUrl).toBeUndefined()

    // Fill the attachment URL and retry → succeeds and carries attachmentUrl.
    setFormValue(container!, '#attendance-request-attachment', 'https://example.com/proof.png')
    findButton(container!, 'Submit request').click()
    await flushUi()

    expect(createBodies).toHaveLength(2)
    expect(createBodies[1].attachmentUrl).toBe('https://example.com/proof.png')
  })

  it('dedicated makeup card recovers MAKEUP_PUNCH_ATTACHMENT_REQUIRED without opening the shared disclosure', async () => {
    const { createBodies } = installMakeupRejectMock({
      code: 'MAKEUP_PUNCH_ATTACHMENT_REQUIRED',
      status: 422,
      succeedAfter: 1,
    })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    expect(container!.querySelector('[data-attendance-overview-primary]')).toBeTruthy()
    expect(container!.querySelector('[data-attendance-makeup-request-card]')).toBeNull()

    const requestTools = container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement
    expect(requestTools.open).toBe(false)

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="missing-punch"]')!.click()
    await flushUi(12)

    const card = container!.querySelector<HTMLElement>('[data-attendance-makeup-request-card]')
    expect(card).toBeTruthy()
    expect(requestTools.open).toBe(false)
    expect(card!.querySelector('#attendance-makeup-card-attachment')).toBeTruthy()
    expect(card!.querySelector('#attendance-request-attachment')).toBeNull()
    expect(container!.querySelectorAll('#attendance-makeup-card-attachment')).toHaveLength(1)
    expect(container!.querySelectorAll('#attendance-request-attachment')).toHaveLength(1)

    setFormValue(card!, '[data-makeup-card-time]', '2026-04-15T09:00')
    card!.querySelector<HTMLButtonElement>('[data-makeup-card-submit]')!.click()
    await flushUi(8)

    const afterReject = container!.textContent ?? ''
    expect(afterReject).toContain('An attachment is required by the makeup-punch policy.')
    expect(afterReject).toContain('Code: MAKEUP_PUNCH_ATTACHMENT_REQUIRED')
    expect(afterReject).not.toContain('Request submitted.')
    expect(container!.querySelector('[data-attendance-makeup-request-card]')).toBeTruthy()
    expect(requestTools.open).toBe(false)
    expect(createBodies).toEqual([
      {
        workDate: '2026-04-15',
        orgId: 'default',
        requestType: 'missed_check_in',
        requestedInAt: '2026-04-15T01:00:00.000Z',
        expectedTimezoneContextFingerprint: 'c'.repeat(64),
        leaveTypeId: 'leave-annual',
        overtimeRuleId: 'ot-default',
      },
    ])

    setFormValue(card!, '[data-makeup-card-attachment]', 'https://example.com/proof.png')
    card!.querySelector<HTMLButtonElement>('[data-makeup-card-submit]')!.click()
    await flushUi(8)

    expect(createBodies).toEqual([
      {
        workDate: '2026-04-15',
        orgId: 'default',
        requestType: 'missed_check_in',
        requestedInAt: '2026-04-15T01:00:00.000Z',
        expectedTimezoneContextFingerprint: 'c'.repeat(64),
        leaveTypeId: 'leave-annual',
        overtimeRuleId: 'ot-default',
      },
      {
        workDate: '2026-04-15',
        orgId: 'default',
        requestType: 'missed_check_in',
        requestedInAt: '2026-04-15T01:00:00.000Z',
        expectedTimezoneContextFingerprint: 'c'.repeat(64),
        leaveTypeId: 'leave-annual',
        overtimeRuleId: 'ot-default',
        attachmentUrl: 'https://example.com/proof.png',
      },
    ])
    await vi.waitFor(() => expect(container!.querySelector('[data-attendance-makeup-request-card]')).toBeNull())
    expect(requestTools.open).toBe(false)
    expect(container!.textContent).toContain('Request submitted.')
  })

  it('MP-5 shared path: missing-punch quick action (with anomaly) posts exactly one request, none during prefill', async () => {
    const { createBodies } = installMakeupRejectMock({ code: 'IGNORED', succeedAfter: 0 })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="missing-punch"]')!.click()
    await flushUi(3)
    const card = container!.querySelector<HTMLElement>('[data-attendance-makeup-request-card]')
    expect(card).toBeTruthy()
    expect(container!.querySelector<HTMLSelectElement>('#attendance-request-type')?.value).toBe('missed_check_in')
    expect(requestPostCount()).toBe(0)

    setFormValue(card!, '[data-makeup-card-time]', '2026-04-15T09:00')
    card!.querySelector<HTMLButtonElement>('[data-makeup-card-submit]')!.click()
    await flushUi(8)

    expect(requestPostCount()).toBe(1)
    expect(createBodies).toHaveLength(1)
    expect(createBodies[0].requestType).toBe('missed_check_in')
    expect(createBodies[0].requestedInAt).toBe('2026-04-15T01:00:00.000Z')
    expect(createBodies[0].workDate).toBe('2026-04-15')
    await vi.waitFor(() => expect(container!.querySelector('[data-attendance-makeup-request-card]')).toBeNull())
  })

  it('MP-5 shared path: missing-punch quick action with no anomaly still posts one request', async () => {
    installOverviewMock()
    const baseImpl = vi.mocked(apiFetch).getMockImplementation()
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/anomalies?')) {
        return jsonResponse(200, { ok: true, data: { items: [] } })
      }
      if (baseImpl) return baseImpl(input, init)
      return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
    })
    const { createBodies } = installMakeupRejectMock({ code: 'IGNORED', succeedAfter: 0 })

    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="missing-punch"]')!.click()
    await flushUi(3)
    const card = container!.querySelector<HTMLElement>('[data-attendance-makeup-request-card]')
    expect(card).toBeTruthy()
    expect(container!.querySelector<HTMLSelectElement>('#attendance-request-type')?.value).toBe('missed_check_in')
    expect(container!.querySelector<HTMLInputElement>('#attendance-request-work-date')?.value).toBeTruthy()
    expect(card!.querySelector<HTMLSelectElement>('[data-makeup-card-anomaly]')?.disabled).toBe(true)
    expect(card!.querySelector<HTMLInputElement>('[data-makeup-card-time]')?.value).toBe('')
    expect(card!.querySelector<HTMLInputElement>('[data-makeup-card-reason]')?.value).toBe('')
    expect(requestPostCount()).toBe(0)

    setFormValue(card!, '[data-makeup-card-time]', '2026-04-15T09:00')
    card!.querySelector<HTMLButtonElement>('[data-makeup-card-submit]')!.click()
    await flushUi(4)

    expect(requestPostCount()).toBe(1)
    expect(createBodies).toHaveLength(1)
    expect(createBodies[0].requestType).toBe('missed_check_in')
    expect(createBodies[0].requestedInAt).toBe('2026-04-15T01:00:00.000Z')
  })

  it('MP-5 no settings leak: the employee MP-5 flow makes no GET /api/attendance/settings', async () => {
    installMakeupRejectMock({ code: 'MAKEUP_PUNCH_QUOTA_EXCEEDED', status: 409 })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    findAnomalyCreateRequestButton(container!).click()
    await flushUi(3)
    setFormValue(container!, '#attendance-request-in', '2026-04-15T09:00')
    findButton(container!, 'Submit request').click()
    await flushUi()
    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="missing-punch"]')!.click()
    await flushUi(3)

    expect(settingsFetchCount()).toBe(0)
  })

  it('MP-5 stale-error: a new prefill clears a prior request-submit rejection banner', async () => {
    installMakeupRejectMock({ code: 'MAKEUP_PUNCH_QUOTA_EXCEEDED', status: 409 })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    findAnomalyCreateRequestButton(container!).click()
    await flushUi(12)
    setFormValue(container!, '#attendance-request-in', '2026-04-15T09:00')
    findButton(container!, 'Submit request').click()
    await flushUi()
    expect(container!.textContent).toContain('Makeup-punch quota for this cycle has been used.')
    expect(container!.textContent).toContain('Code: MAKEUP_PUNCH_QUOTA_EXCEEDED')

    // A fresh prefill must drop the stale request-submit rejection banner.
    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="missing-punch"]')!.click()
    await flushUi(3)
    expect(container!.textContent).not.toContain('Makeup-punch quota for this cycle has been used.')
    expect(container!.textContent).not.toContain('Code: MAKEUP_PUNCH_QUOTA_EXCEEDED')
  })

  it('MP-5 stale-error: manually CHANGING the draft (work date) clears a prior request-submit rejection', async () => {
    // §6 gate-4 is "changing OR refilling"; this covers the changing half — a hand edit
    // of a form field, with no fresh prefill, must still drop a prior MAKEUP_PUNCH_* banner.
    installMakeupRejectMock({ code: 'MAKEUP_PUNCH_QUOTA_EXCEEDED', status: 409 })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    findAnomalyCreateRequestButton(container!).click()
    await flushUi(3)
    setFormValue(container!, '#attendance-request-in', '2026-04-15T09:00')
    findButton(container!, 'Submit request').click()
    await flushUi()
    expect(container!.textContent).toContain('Makeup-punch quota for this cycle has been used.')
    expect(container!.textContent).toContain('Code: MAKEUP_PUNCH_QUOTA_EXCEEDED')

    // Manually edit the work-date field only (no quick action / no prefill).
    setFormValue(container!, '#attendance-request-work-date', '2026-04-20')
    await flushUi(2)
    expect(container!.textContent).not.toContain('Makeup-punch quota for this cycle has been used.')
    expect(container!.textContent).not.toContain('Code: MAKEUP_PUNCH_QUOTA_EXCEEDED')
  })

  it('MP-5 stale-error: manually CHANGING the request type clears a prior request-submit rejection', async () => {
    installMakeupRejectMock({ code: 'MAKEUP_PUNCH_QUOTA_EXCEEDED', status: 409 })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    findAnomalyCreateRequestButton(container!).click()
    await flushUi(12)
    setFormValue(container!, '#attendance-request-in', '2026-04-15T09:00')
    findButton(container!, 'Submit request').click()
    await flushUi()
    expect(container!.textContent).toContain('Code: MAKEUP_PUNCH_QUOTA_EXCEEDED')

    setFormValue(container!, '#attendance-request-type', 'time_correction')
    await flushUi(2)
    expect(container!.textContent).not.toContain('Makeup-punch quota for this cycle has been used.')
    expect(container!.textContent).not.toContain('Code: MAKEUP_PUNCH_QUOTA_EXCEEDED')
  })

  it('UI-P0 hero punch card: live clock renders and punch buttons keep their contract', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const hero = container!.querySelector('[data-testid="attendance-hero-punch"]') as HTMLElement | null
    expect(hero, 'expected hero punch card in overview mode').toBeTruthy()
    const time = hero!.querySelector('[data-testid="attendance-hero-time"]') as HTMLElement
    expect(time.textContent).toMatch(/^\d{2}:\d{2}:\d{2}$/)

    const checkIn = Array.from(hero!.querySelectorAll('button')).find(
      candidate => candidate.textContent?.trim() === 'Check In'
    )
    expect(checkIn, 'Check In stays findable by copy').toBeTruthy()
    expect(checkIn!.classList.contains('attendance__btn')).toBe(true)
    expect(checkIn!.classList.contains('attendance__btn--primary')).toBe(true)
    expect(checkIn!.classList.contains('attendance__btn--hero')).toBe(true)
    const checkOut = Array.from(hero!.querySelectorAll('button')).find(
      candidate => candidate.textContent?.trim() === 'Check Out'
    )
    expect(checkOut, 'Check Out stays findable by copy').toBeTruthy()
    expect(checkOut!.classList.contains('attendance__btn')).toBe(true)
  })

  it('UI-P0 hero clock and work date follow the rule timezone across a browser-day boundary', async () => {
    vi.setSystemTime(new Date('2026-04-15T16:30:00.000Z'))
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    expect(container!.querySelector('[data-testid="attendance-hero-time"]')?.textContent).toBe('00:30:00')
    expect(container!.querySelector('[data-attendance-overview-greeting]')?.textContent).toContain('2026-04-16')
  })

  it.each([false, true])('#5986: historical filters keep accurate self today status (complete=%s)', async (complete) => {
    authMockState.sessionOrgId = 'session-org-b'
    const baseMock = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/attendance/records') {
        const dedicated = url.searchParams.get('pageSize') === '1'
        const date = dedicated ? '2026-04-15' : '2026-04-01'
        return jsonResponse(200, { ok: true, data: { items: [{
          id: dedicated ? 'self-today' : 'other-history', work_date: date,
          first_in_at: `${date}T09:18:00+08:00`,
          last_out_at: complete || !dedicated ? `${date}T17:42:00+08:00` : null,
          work_minutes: complete || !dedicated ? 444 : 0, status: 'normal',
          workday_context: { timezone: 'Asia/Shanghai' },
        }], total: 1 } })
      }
      return baseMock(input, init)
    })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(16)
    vi.mocked(apiFetch).mockClear()
    setFormValue(container!, '#attendance-from-date', '2026-04-01')
    setFormValue(container!, '#attendance-to-date', '2026-04-02')
    setFormValue(container!, '#attendance-org-id', 'history-org-other')
    setFormValue(container!, 'input[name="targetUserId"]', 'history-user-other')
    // The existing org filter watcher refreshes immediately; count this explicit refresh only.
    await flushUi(16)
    vi.mocked(apiFetch).mockClear()
    findButton(container!, 'Refresh').click()
    await flushUi(16)
    const status = container!.querySelector('.attendance-ew__clock-status')?.textContent
    expect(status).toContain(complete ? 'Clocked out' : 'Clocked in')
    expect(status).not.toContain('Not clocked in yet')
    expect(container!.querySelector('[data-testid="attendance-hero-timeline"]')?.textContent).toContain('09:18')
    expect(container!.querySelector<HTMLInputElement>('#attendance-from-date')?.value).toBe('2026-04-01')
    expect(container!.querySelector<HTMLInputElement>('#attendance-to-date')?.value).toBe('2026-04-02')
    const todayCalls = vi.mocked(apiFetch).mock.calls.map(([input]) => new URL(String(input), 'http://localhost'))
      .filter(url => url.pathname === '/api/attendance/records' && url.searchParams.get('pageSize') === '1')
    expect(todayCalls).toHaveLength(1)
    expect(Object.fromEntries(todayCalls[0].searchParams)).toEqual({
      from: '2026-04-15', to: '2026-04-15', page: '1', pageSize: '1', orgId: 'session-org-b',
    })
  })

  it('#5986: failed self today read stays unknown and can be retried', async () => {
    const baseMock = vi.mocked(apiFetch).getMockImplementation()!
    let failToday = true
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/attendance/records' && url.searchParams.get('pageSize') === '1') {
        return failToday
          ? jsonResponse(503, { ok: false, error: { code: 'UNAVAILABLE' } })
          : jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
      }
      return baseMock(input, init)
    })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()
    setFormValue(container!, '#attendance-from-date', '2026-04-01')
    setFormValue(container!, '#attendance-to-date', '2026-04-02')
    findButton(container!, 'Refresh').click()
    await flushUi(16)
    expect(container!.querySelector('.attendance-ew__clock-status')?.textContent).toContain('Unable to load today')
    expect(container!.querySelector('[data-attendance-hero-next="true"]')).toBeNull()
    expect(container!.querySelector('[data-testid="attendance-hero-timeline"]')).toBeNull()
    expect(container!.querySelector('[data-selfservice-card="status"]')?.textContent).not.toContain('No attendance record for today yet.')
    expect(findButton(container!, 'Check In').disabled).toBe(false)
    failToday = false
    findButton(container!, 'Refresh').click()
    await flushUi(16)
    expect(container!.querySelector('.attendance-ew__clock-status')?.textContent).toContain('Not clocked in yet')
  })

  it('#5986: workbench history response cannot replace a fresh midnight self read', async () => {
    vi.setSystemTime(new Date('2026-04-15T15:59:58Z'))
    const baseMock = vi.mocked(apiFetch).getMockImplementation()!
    let holdHistory = false
    let releaseHistory!: () => void
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/attendance/records' && url.searchParams.get('pageSize') === '1') {
        return jsonResponse(200, { ok: true, data: { items: [{
          id: 'fresh-next-day', work_date: '2026-04-16', first_in_at: '2026-04-16T00:00:00+08:00', last_out_at: null,
          work_minutes: 0, status: 'partial', workday_context: { timezone: 'Asia/Shanghai' },
        }], total: 1 } })
      }
      if (holdHistory && url.pathname === '/api/attendance/records') {
        const response = await baseMock(input, init)
        return new Promise<Response>(resolve => { releaseHistory = () => resolve(response) })
      }
      return baseMock(input, init)
    })
    app = createApp(AttendanceView, {
      mode: 'overview', initialSectionId: 'attendance-overview-requests', initialRequestId: 'request-focused',
    })
    app.mount(container!)
    await flushUi(16)
    setFormValue(container!, '#attendance-to-date', '2026-04-16')
    holdHistory = true
    findButton(container!, 'Refresh').click()
    await flushUi(48)
    expect(releaseHistory).toBeTypeOf('function')
    expect(vi.mocked(apiFetch).mock.calls.some(([url]) => String(url).endsWith('/api/attendance/requests/request-focused/approve'))).toBe(false)
    await vi.advanceTimersByTimeAsync(2000)
    await flushUi(16)
    expect(container!.querySelector('.attendance-ew__clock-status')?.textContent).toContain('Clocked in')
    releaseHistory()
    await flushUi(16)
    expect(container!.querySelector('.attendance-ew__clock-status')?.textContent).toContain('Clocked in')
  })

  it('#5986: late refresh completion cannot replace a fresh midnight read with pre-midnight history', async () => {
    vi.setSystemTime(new Date('2026-04-15T15:59:58Z'))
    const baseMock = vi.mocked(apiFetch).getMockImplementation()!
    let holdSummary = false
    let releaseSummary!: () => void
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost')
      if (holdSummary && url.pathname === '/api/attendance/summary') {
        const response = await baseMock(input, init)
        return new Promise<Response>(resolve => { releaseSummary = () => resolve(response) })
      }
      if (url.pathname === '/api/attendance/records' && url.searchParams.get('pageSize') === '1') {
        return jsonResponse(200, { ok: true, data: { items: [{
          id: 'fresh-next-day', work_date: '2026-04-16', first_in_at: '2026-04-16T00:00:00+08:00', last_out_at: null,
          work_minutes: 0, status: 'partial', workday_context: { timezone: 'Asia/Shanghai' },
        }], total: 1 } })
      }
      return baseMock(input, init)
    })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(16)
    setFormValue(container!, '#attendance-to-date', '2026-04-16')
    holdSummary = true
    findButton(container!, 'Refresh').click()
    await flushUi(16)
    expect(releaseSummary).toBeTypeOf('function')
    await vi.advanceTimersByTimeAsync(2000)
    await flushUi(16)
    expect(container!.querySelector('.attendance-ew__clock-status')?.textContent).toContain('Clocked in')
    releaseSummary()
    await flushUi(16)
    expect(container!.querySelector('.attendance-ew__clock-status')?.textContent).toContain('Clocked in')
  })

  it('#5986: midnight invalidates an in-flight yesterday read and drops its late response', async () => {
    vi.setSystemTime(new Date('2026-04-15T15:59:58Z'))
    const baseMock = vi.mocked(apiFetch).getMockImplementation()!
    const pending = new Map<string, (response: Response) => void>()
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/attendance/records' && url.searchParams.get('pageSize') === '1') {
        return new Promise<Response>(resolve => pending.set(url.searchParams.get('from')!, resolve))
      }
      return baseMock(input, init)
    })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(16)
    expect(container!.querySelector('.attendance-ew__clock-status')?.textContent).toContain('Clocked out')
    setFormValue(container!, '#attendance-from-date', '2026-04-01')
    setFormValue(container!, '#attendance-to-date', '2026-04-02')
    findButton(container!, 'Refresh').click()
    await flushUi(16)
    expect(pending.has('2026-04-15')).toBe(true)
    expect(container!.querySelector('.attendance-ew__clock-status')?.textContent).toContain('Loading today')
    expect(container!.querySelector('[data-attendance-hero-next="true"]')).toBeNull()
    await vi.advanceTimersByTimeAsync(2000)
    await flushUi(16)
    expect(pending.has('2026-04-16')).toBe(true)
    expect(container!.querySelector('[data-testid="attendance-hero-timeline"]')).toBeNull()
    pending.get('2026-04-16')!(jsonResponse(200, { ok: true, data: { items: [{
      id: 'next-day', work_date: '2026-04-16', first_in_at: '2026-04-16T00:00:00+08:00', last_out_at: null,
      work_minutes: 0, status: 'partial', workday_context: { timezone: 'Asia/Shanghai' },
    }], total: 1 } }))
    await flushUi(16)
    expect(container!.querySelector('.attendance-ew__clock-status')?.textContent).toContain('Clocked in')
    pending.get('2026-04-15')!(jsonResponse(200, { ok: true, data: { items: [], total: 0 } }))
    await flushUi(16)
    expect(container!.querySelector('.attendance-ew__clock-status')?.textContent).toContain('Clocked in')
    expect(container!.querySelector('[data-testid="attendance-hero-timeline"]')?.textContent).toContain('00:00')
    expect(container!.querySelector('[data-attendance-hero-cta="check_out"]')?.getAttribute('data-attendance-hero-next')).toBe('true')
  })

  it('#5986: malformed current timezone context leaves today unknown without guessing or querying a day', async () => {
    const baseMock = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      if (String(input).includes('/api/attendance/rules/me')) {
        const clock = rulesClockFixture()
        return jsonResponse(200, { ok: true, data: {
          ...clock,
          attendanceTimeContext: { ...clock.attendanceTimeContext, effectiveTimezone: 'Mars/Olympus' },
          runtimeRule: { timezone: 'Asia/Shanghai' },
        } })
      }
      return baseMock(input, init)
    })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(16)
    expect(container!.querySelector('.attendance-ew__clock-status')?.textContent).toContain('rule timezone unavailable')
    expect(container!.querySelector('[data-attendance-hero-next="true"]')).toBeNull()
    expect(container!.querySelector('[data-testid="attendance-hero-timeline"]')).toBeNull()
    expect(vi.mocked(apiFetch).mock.calls.filter(([input]) => String(input).includes('/api/attendance/records?')
      && new URL(String(input), 'http://localhost').searchParams.get('pageSize') === '1')).toHaveLength(0)
  })

  it('#5986: an open page stops treating the completed row as today after rule-zone midnight', async () => {
    vi.setSystemTime(new Date('2026-04-15T15:59:59Z'))
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()
    expect(container!.querySelector('.attendance-ew__clock-status')?.textContent).toContain('Clocked out')
    await vi.advanceTimersByTimeAsync(1000)
    await flushUi()
    expect(container!.querySelector('[data-attendance-overview-greeting]')?.textContent).toContain('2026-04-16')
    expect(container!.querySelector('.attendance-ew__clock-status')?.textContent).toContain('Not clocked in yet')
    expect(container!.querySelector('[data-testid="attendance-hero-timeline"]')).toBeNull()
    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="leave"]')!.click()
    await flushUi()
    expect(container!.querySelector<HTMLInputElement>('#attendance-request-work-date')?.value).toBe('2026-04-16')
  })

  it('UI-P0 does not guess a browser timezone when the rule timezone is unavailable', async () => {
    vi.mocked(apiFetch).mockImplementation(async () =>
      jsonResponse(200, { ok: true, data: { items: [], summary: null } }))
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    expect(container!.querySelector('[data-testid="attendance-hero-time"]')?.textContent).toBe('Server time unavailable')
    expect(container!.textContent).toContain('Rule timezone unavailable')
  })

  it('UI-P0 hero punch card: absent outside overview mode', async () => {
    const apiFetchMock = vi.mocked(apiFetch)
    apiFetchMock.mockImplementation(async () => jsonResponse(200, { ok: true, data: { items: [], summary: null } }))

    app = createApp(AttendanceView, { mode: 'reports' })
    app.mount(container!)
    await flushUi(4)

    expect(container!.querySelector('[data-testid="attendance-hero-punch"]')).toBeNull()
  })

  it('UI-P1: hero today timeline renders both punches from the current-day record', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const timeline = container!.querySelector('[data-testid="attendance-hero-timeline"]') as HTMLElement | null
    expect(timeline, 'expected today timeline in hero card').toBeTruthy()
    expect(timeline!.textContent).toContain('09:18')
    expect(timeline!.textContent).toContain('17:42')
    expect(timeline!.querySelectorAll('.attendance__hero-timeline-node--pending')).toHaveLength(0)
  })

  it('UI-P1: stat cards keep their copy and color late/early as warning', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    // Employee-overview task-first design-lock (RATIFIED 2026-07-21) §4.1:
    // Today's status card narrows to exactly latest-punch/work-minutes/
    // late-early — no fourth "Attention items" stat (that signal now lives
    // solely in the Needs-attention band, §4.2, avoiding a second copy).
    const summary = container!.querySelector('.attendance__summary--workbench') as HTMLElement
    expect(summary.textContent).toContain('Hours · 4/15/2026')
    expect(summary.textContent).toContain('7h 24m')
    expect(summary.textContent).not.toContain('444')
    expect(summary.textContent).toContain('Late / Early')
    expect(summary.textContent).not.toContain('Work minutes')
    expect(summary.textContent).not.toContain('Attention items')
    const warning = summary.querySelector('.attendance__summary-value--warning') as HTMLElement | null
    expect(warning, 'late/early 18/18 should color as warning').toBeTruthy()
    expect(warning!.textContent).toContain('18m / 18m')
  })

  it('UI-P1 / #5986: no today row does not present yesterday\'s completed pair as today', async () => {
    installHistoricalOnlyRecords({
      id: 'record-yesterday',
      work_date: '2026-04-14',
      first_in_at: '2026-04-14T09:00:00+08:00',
      last_out_at: '2026-04-14T18:06:00+08:00',
      work_minutes: 486,
      late_minutes: 0,
      early_leave_minutes: 0,
      status: 'adjusted',
      meta: {},
      workday_context: { timezone: 'Asia/Shanghai' },
    })

    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const hero = container!.querySelector('[data-testid="attendance-hero-punch"]')
    expect(hero?.textContent).toContain('Not clocked in yet')
    expect(hero?.textContent).not.toContain('Clocked out')
    expect(hero?.textContent).not.toContain('09:00')
    expect(hero?.textContent).not.toContain('18:06')
    expect(container!.querySelector('[data-testid="attendance-hero-timeline"]')).toBeNull()
    expect(container!.querySelector('[data-attendance-clock-state]')?.getAttribute('data-attendance-clock-state')).toBe('check_in')
    expect(container!.querySelector('[data-attendance-hero-cta="check_in"]')?.getAttribute('data-attendance-hero-next')).toBe('true')
    expect(container!.querySelector('[data-attendance-hero-cta="check_out"]')?.getAttribute('data-attendance-hero-next')).toBeNull()
    expect(container!.querySelector('[data-selfservice-card="status"]')?.textContent).toContain('No attendance record for today yet.')
  })

  it('#5986: yesterday missing checkout stays off today\'s punch emphasis and in the anomaly todo', async () => {
    installHistoricalOnlyRecords({
      id: 'record-yesterday',
      work_date: '2026-04-14',
      first_in_at: '2026-04-14T09:00:00+08:00',
      last_out_at: null,
      work_minutes: 0,
      late_minutes: 0,
      early_leave_minutes: 0,
      status: 'partial',
      meta: {},
      workday_context: { timezone: 'Asia/Shanghai' },
    }, [{
      ...DEFAULT_OVERVIEW_ANOMALY,
      recordId: 'record-yesterday',
      workDate: '2026-04-14',
      status: 'partial',
      firstInAt: '2026-04-14T09:00:00+08:00',
      lastOutAt: null,
      suggestedRequestType: 'missed_check_out',
      state: 'open',
    }])

    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    expect(container!.querySelector('.attendance-ew__clock-status')?.textContent).toContain('Not clocked in yet')
    expect(container!.querySelector('[data-attendance-clock-state]')?.getAttribute('data-attendance-clock-state')).toBe('check_in')
    expect(container!.querySelector('[data-attendance-hero-cta="check_out"]')?.getAttribute('data-attendance-hero-next')).toBeNull()
    expect(container!.querySelector('[data-attendance-overview-attention]')?.getAttribute('data-attendance-overview-attention-key')).toBe('anomaly')
  })

  it('#5990: leave and overtime drafts use today when no today attendance row exists', async () => {
    installHistoricalOnlyRecords({
      id: 'record-yesterday',
      work_date: '2026-04-14',
      first_in_at: '2026-04-14T09:00:00+08:00',
      last_out_at: '2026-04-14T18:06:00+08:00',
      work_minutes: 486,
      late_minutes: 0,
      early_leave_minutes: 0,
      status: 'adjusted',
      meta: {},
      workday_context: { timezone: 'Asia/Shanghai' },
    }, [])

    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="leave"]')!.click()
    await flushUi(3)

    expect(container!.querySelector<HTMLInputElement>('#attendance-request-work-date')?.value).toBe('2026-04-15')
    const preset = container!.querySelector<HTMLButtonElement>('[data-leave-card-preset="full_day"]')
    expect(preset?.disabled).toBe(false)
    preset!.click()
    await flushUi(2)
    expect(container!.querySelector<HTMLInputElement>('[data-leave-card-start]')?.value.startsWith('2026-04-15T')).toBe(true)
    expect(container!.querySelector<HTMLInputElement>('[data-leave-card-end]')?.value.startsWith('2026-04-15T')).toBe(true)

    container!.querySelector<HTMLButtonElement>('[data-leave-card-submit]')!.click()
    await flushUi(8)
    expect(latestRequestPostBody()?.workDate).toBe('2026-04-15')

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="overtime"]')!.click()
    await flushUi(3)
    expect(container!.querySelector<HTMLInputElement>('#attendance-request-work-date')?.value).toBe('2026-04-15')
    setFormValue(container!, '[data-overtime-card-start]', '2026-04-15T18:00')
    setFormValue(container!, '[data-overtime-card-end]', '2026-04-15T20:00')
    container!.querySelector<HTMLButtonElement>('[data-overtime-card-submit]')!.click()
    await flushUi(8)
    expect(latestRequestPostBody()?.workDate).toBe('2026-04-15')
    expect(latestRequestPostBody()?.requestedInAt).toBe('2026-04-15T01:00:00.000Z')
  })

  it('#5990: makeup without a qualifying anomaly falls back to today, not the historical work_date', async () => {
    installHistoricalOnlyRecords({
      id: 'record-yesterday',
      work_date: '2026-04-14',
      first_in_at: '2026-04-14T09:00:00+08:00',
      last_out_at: '2026-04-14T18:06:00+08:00',
      work_minutes: 486,
      late_minutes: 0,
      early_leave_minutes: 0,
      status: 'adjusted',
      meta: {},
      workday_context: { timezone: 'Asia/Shanghai' },
    }, [{
      ...DEFAULT_OVERVIEW_ANOMALY,
      state: 'pending',
      workDate: '2026-04-14',
      suggestedRequestType: 'missed_check_out',
    }])

    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="missing-punch"]')!.click()
    await flushUi(3)
    expect(container!.querySelector<HTMLInputElement>('#attendance-request-work-date')?.value).toBe('2026-04-15')
  })

  it('#5990: makeup with a qualifying anomaly still uses that anomaly work date', async () => {
    installHistoricalOnlyRecords({
      id: 'record-yesterday',
      work_date: '2026-04-14',
      first_in_at: '2026-04-14T09:00:00+08:00',
      last_out_at: null,
      work_minutes: 0,
      late_minutes: 0,
      early_leave_minutes: 0,
      status: 'partial',
      meta: {},
      workday_context: { timezone: 'Asia/Shanghai' },
    }, [{
      ...DEFAULT_OVERVIEW_ANOMALY,
      recordId: 'record-yesterday',
      workDate: '2026-04-14',
      state: 'open',
      suggestedRequestType: 'missed_check_out',
    }])

    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="missing-punch"]')!.click()
    await flushUi(3)
    expect(container!.querySelector<HTMLInputElement>('#attendance-request-work-date')?.value).toBe('2026-04-14')
  })

  it('#5990: default history to-date includes rule-timezone today across a browser-day boundary', async () => {
    vi.setSystemTime(new Date('2026-04-15T16:30:00.000Z'))
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(16)

    expect(container!.querySelector<HTMLInputElement>('input[name="toDate"]')?.value).toBe('2026-04-16')
    const fromValue = container!.querySelector<HTMLInputElement>('input[name="fromDate"]')?.value ?? ''
    expect(fromValue <= '2026-04-16').toBe(true)
  })

  it('UI-P1 768px targets exist: stat-card container class + filter fields (selector-preservation guard)', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    // The 768px media rules key off these; assert the selectors' DOM targets
    // survive (the media query itself is verified on-device per E4).
    expect(container!.querySelector('.attendance__summary--stat'), 'stat-card container').toBeTruthy()
    const filterFields = container!.querySelectorAll('.attendance__filters .attendance__field')
    expect(filterFields.length, 'filter fields present').toBeGreaterThan(0)
    expect(container!.querySelector('.attendance__hero-timeline'), 'hero timeline present').toBeTruthy()
  })

  it('pending-only anomalies stay hand-fill and do not invent a makeup type', async () => {
    installOverviewMock({
      anomalyItems: [{
        ...DEFAULT_OVERVIEW_ANOMALY,
        state: 'pending',
        suggestedRequestType: 'missed_check_out',
        request: { id: 'req-pending', status: 'pending', requestType: 'missed_check_out' },
      }],
    })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="missing-punch"]')!.click()
    await flushUi(3)

    const card = container!.querySelector<HTMLElement>('[data-attendance-makeup-request-card]')
    expect(card).toBeTruthy()
    expect(card!.querySelector<HTMLSelectElement>('[data-makeup-card-anomaly]')?.disabled).toBe(true)
    expect(card!.querySelector<HTMLSelectElement>('[data-makeup-card-anomaly]')?.querySelectorAll('option:not([disabled])')).toHaveLength(0)
    expect(card!.querySelector<HTMLInputElement>('[data-makeup-card-time]')?.value).toBe('')
    expect(card!.querySelector<HTMLInputElement>('[data-makeup-card-reason]')?.value).toBe('')
    expect(container!.querySelector<HTMLSelectElement>('#attendance-request-type')?.value).toBe('missed_check_in')
    expect(card!.querySelector('[data-makeup-card-hint]')?.textContent).toContain('Pending requests are not prefilled')
  })

  it('header cancel closes the makeup card without opening the shared disclosure', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="missing-punch"]')!.click()
    await flushUi(3)
    const requestTools = container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement
    expect(container!.querySelector('[data-attendance-makeup-request-card]')).toBeTruthy()
    expect(requestTools.open).toBe(false)

    container!.querySelector<HTMLButtonElement>('[data-makeup-card-cancel="header"]')!.click()
    await flushUi()

    expect(container!.querySelector('[data-attendance-makeup-request-card]')).toBeNull()
    expect(requestTools.open).toBe(false)
  })

  it('opening leave or overtime closes the dedicated makeup card', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="missing-punch"]')!.click()
    await flushUi(3)
    expect(container!.querySelector('[data-attendance-makeup-request-card]')).toBeTruthy()
    setFormValue(container!, '[data-makeup-card-time]', '2026-04-15T09:00')
    await flushUi(2)

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="leave"]')!.click()
    await flushUi(3)
    expect(container!.querySelector('[data-attendance-makeup-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-leave-request-card]')).toBeTruthy()
    expect((container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement).open).toBe(false)
    expect(container!.querySelector<HTMLSelectElement>('#attendance-request-type')?.value).toBe('leave')
    expect(container!.querySelector<HTMLInputElement>('#attendance-request-in')?.value).toBe('')

    setFormValue(container!, '[data-leave-card-start]', '2026-04-15T09:00')
    setFormValue(container!, '[data-leave-card-end]', '2026-04-15T17:00')
    await flushUi(2)
    expect(container!.querySelector<HTMLInputElement>('#attendance-request-minutes')?.value).toBe('480')

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="overtime"]')!.click()
    await flushUi(3)
    expect(container!.querySelector('[data-attendance-leave-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-makeup-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-overtime-request-card]')).toBeTruthy()
    expect((container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement).open).toBe(false)
    expect(container!.querySelector<HTMLSelectElement>('#attendance-request-type')?.value).toBe('overtime')
    expect(container!.querySelector<HTMLInputElement>('#attendance-request-in')?.value).toBe('')
    expect(container!.querySelector<HTMLInputElement>('#attendance-request-out')?.value).toBe('')
    expect(container!.querySelector<HTMLInputElement>('#attendance-request-minutes')?.value).toBe('')
  })

  it('header cancel closes the overtime card without opening the shared disclosure', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="overtime"]')!.click()
    await flushUi(3)
    const requestTools = container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement
    expect(container!.querySelector('[data-attendance-overtime-request-card]')).toBeTruthy()
    expect(requestTools.open).toBe(false)

    container!.querySelector<HTMLButtonElement>('[data-overtime-card-cancel="header"]')!.click()
    await flushUi()

    expect(container!.querySelector('[data-attendance-overtime-request-card]')).toBeNull()
    expect(requestTools.open).toBe(false)
  })

  it('opening leave, makeup, or shift-swap closes the dedicated overtime card', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="overtime"]')!.click()
    await flushUi(3)
    expect(container!.querySelector('[data-attendance-overtime-request-card]')).toBeTruthy()
    setFormValue(container!, '[data-overtime-card-start]', '2026-04-15T18:00')
    setFormValue(container!, '[data-overtime-card-end]', '2026-04-15T20:00')
    await flushUi(2)
    expect(container!.querySelector<HTMLInputElement>('#attendance-request-minutes')?.value).toBe('120')

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="leave"]')!.click()
    await flushUi(3)
    expect(container!.querySelector('[data-attendance-overtime-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-leave-request-card]')).toBeTruthy()
    expect((container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement).open).toBe(false)
    expect(container!.querySelector<HTMLSelectElement>('#attendance-request-type')?.value).toBe('leave')
    expect(container!.querySelector<HTMLInputElement>('#attendance-request-in')?.value).toBe('')
    expect(container!.querySelector<HTMLInputElement>('#attendance-request-minutes')?.value).toBe('')

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="overtime"]')!.click()
    await flushUi(3)
    expect(container!.querySelector('[data-attendance-overtime-request-card]')).toBeTruthy()

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="missing-punch"]')!.click()
    await flushUi(3)
    expect(container!.querySelector('[data-attendance-overtime-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-makeup-request-card]')).toBeTruthy()
    expect((container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement).open).toBe(false)

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="overtime"]')!.click()
    await flushUi(3)
    expect(container!.querySelector('[data-attendance-overtime-request-card]')).toBeTruthy()

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="shift-swap"]')!.click()
    await flushUi(3)
    expect(container!.querySelector('[data-attendance-overtime-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-leave-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-makeup-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-shift-swap-request-card]')).toBeTruthy()
    expect((container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement).open).toBe(false)
    expect(container!.querySelector<HTMLSelectElement>('#attendance-request-type')?.value).toBe('shift_swap')
  })

  it('header cancel closes the shift-swap card without opening the shared disclosure', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="shift-swap"]')!.click()
    await flushUi(3)
    const requestTools = container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement
    expect(container!.querySelector('[data-attendance-shift-swap-request-card]')).toBeTruthy()
    expect(requestTools.open).toBe(false)

    container!.querySelector<HTMLButtonElement>('[data-shift-swap-card-cancel="header"]')!.click()
    await flushUi()

    expect(container!.querySelector('[data-attendance-shift-swap-request-card]')).toBeNull()
    expect(requestTools.open).toBe(false)
  })

  it('opening leave, makeup, or overtime closes the dedicated shift-swap card', async () => {
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="shift-swap"]')!.click()
    await flushUi(3)
    expect(container!.querySelector('[data-attendance-shift-swap-request-card]')).toBeTruthy()
    expect((container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement).open).toBe(false)

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="leave"]')!.click()
    await flushUi(3)
    expect(container!.querySelector('[data-attendance-shift-swap-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-leave-request-card]')).toBeTruthy()
    expect((container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement).open).toBe(false)
    expect(container!.querySelector<HTMLSelectElement>('#attendance-request-type')?.value).toBe('leave')

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="shift-swap"]')!.click()
    await flushUi(3)
    expect(container!.querySelector('[data-attendance-shift-swap-request-card]')).toBeTruthy()

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="missing-punch"]')!.click()
    await flushUi(3)
    expect(container!.querySelector('[data-attendance-shift-swap-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-makeup-request-card]')).toBeTruthy()
    expect((container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement).open).toBe(false)

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="shift-swap"]')!.click()
    await flushUi(3)
    expect(container!.querySelector('[data-attendance-shift-swap-request-card]')).toBeTruthy()

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="overtime"]')!.click()
    await flushUi(3)
    expect(container!.querySelector('[data-attendance-shift-swap-request-card]')).toBeNull()
    expect(container!.querySelector('[data-attendance-overtime-request-card]')).toBeTruthy()
    expect((container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement).open).toBe(false)
    expect(container!.querySelector<HTMLSelectElement>('#attendance-request-type')?.value).toBe('overtime')
  })

  it('dedicated shift-swap card submits through POST /api/attendance/shift-swap-requests with exact assignment ids', async () => {
    authMockState.currentUserId = 'swap-user-a'
    const { createBodies } = installShiftSwapSelfServiceMock({ actorUserId: 'swap-user-a' })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="shift-swap"]')!.click()
    await flushUi(3)
    const card = container!.querySelector<HTMLElement>('[data-attendance-shift-swap-request-card]')
    expect(card).toBeTruthy()
    expect((container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement).open).toBe(false)

    const requesterAssignment = card!.querySelector<HTMLSelectElement>('[data-shift-swap-card-requester]')
    const counterpartyAssignment = card!.querySelector<HTMLSelectElement>('[data-shift-swap-card-counterparty]')
    expect(requesterAssignment).toBeTruthy()
    expect(counterpartyAssignment).toBeTruthy()
    await vi.waitFor(() => {
      expect(requesterAssignment!.value).toBe('assignment-a')
      expect(counterpartyAssignment!.value).toBe('assignment-b')
    }, { timeout: 1000 })
    expect(Array.from(requesterAssignment!.options).map(option => option.value).filter(Boolean)).toEqual(['assignment-a'])
    expect(Array.from(counterpartyAssignment!.options).map(option => option.value).filter(Boolean)).toEqual(['assignment-b'])

    setFormValue(card!, '[data-shift-swap-card-reason]', 'Need to swap with evening shift')
    card!.querySelector<HTMLButtonElement>('[data-shift-swap-card-submit]')!.click()
    await flushUi(4)

    // The first and only create request already carries the operation id.
    expect(createBodies).toEqual([
      {
        requesterAssignmentId: 'assignment-a',
        orgId: 'default',
        counterpartyAssignmentId: 'assignment-b',
        reason: 'Need to swap with evening shift',
        operationId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
      },
    ])
    const genericRequestPosts = vi.mocked(apiFetch).mock.calls.filter(([url, init]) =>
      String(url).endsWith('/api/attendance/requests')
      && String((init as RequestInit | undefined)?.method || 'GET').toUpperCase() === 'POST',
    )
    expect(genericRequestPosts).toEqual([])
    await vi.waitFor(() => expect(container!.querySelector('[data-attendance-shift-swap-request-card]')).toBeNull())
    expect((container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement).open).toBe(false)
    expect(container!.textContent).toContain('Shift-swap request submitted.')
  })

  it('dedicated overtime card submits through POST /api/attendance/requests with start/end minutes', async () => {
    const { createBodies } = installMakeupRejectMock({ code: 'IGNORED', succeedAfter: 0 })
    app = createApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-selfservice-action="overtime"]')!.click()
    await flushUi(3)
    const card = container!.querySelector<HTMLElement>('[data-attendance-overtime-request-card]')
    expect(card).toBeTruthy()
    expect(requestPostCount()).toBe(0)

    setFormValue(card!, '[data-overtime-card-start]', '2026-04-15T18:00')
    setFormValue(card!, '[data-overtime-card-end]', '2026-04-15T20:30')
    setFormValue(card!, '[data-overtime-card-reason]', '项目赶工')
    await flushUi(2)
    expect(card!.querySelector('[data-overtime-card-duration-value]')?.textContent).toContain('2.5')
    expect(container!.querySelector<HTMLInputElement>('#attendance-request-minutes')?.value).toBe('150')

    card!.querySelector<HTMLButtonElement>('[data-overtime-card-submit]')!.click()
    await flushUi(8)

    expect(requestPostCount()).toBe(1)
    expect(createBodies).toEqual([
      {
        workDate: '2026-04-15',
        orgId: 'default',
        requestType: 'overtime',
        requestedInAt: '2026-04-15T10:00:00.000Z',
        expectedTimezoneContextFingerprint: 'c'.repeat(64),
        requestedOutAt: '2026-04-15T12:30:00.000Z',
        reason: '项目赶工',
        overtimeRuleId: 'ot-default',
        minutes: 150,
      },
    ])
    await vi.waitFor(() => expect(container!.querySelector('[data-attendance-overtime-request-card]')).toBeNull())
    expect((container!.querySelector('[data-attendance-request-tools]') as HTMLDetailsElement).open).toBe(false)
    expect(container!.textContent).toContain('Request submitted.')
  })
})
