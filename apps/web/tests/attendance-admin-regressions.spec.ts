import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, type App } from 'vue'
import { routerKey } from 'vue-router'
import AttendanceView from '../src/views/AttendanceView.vue'
import AttendanceAdminCenter from '../src/views/attendance/AttendanceAdminCenter.vue'
import { apiFetch } from '../src/utils/api'
import { useLocale } from '../src/composables/useLocale'
import {
  canRunBatchAnomalyResolution,
  runBatchAnomalyResolution,
  summarizeBatchAnomalyOutcome,
  type BatchAnomalyRowResult,
  type BatchAnomalyRowSnapshot,
} from '../src/views/attendance/batchAnomalyResolution'
import {
  attendanceDefaultRuleTimezoneStatus,
  classifyAttendanceDefaultRule,
} from '../src/views/attendance/attendanceDefaultRuleSource'
import { attendanceTimezoneErrorMessage } from '../src/views/attendance/attendanceTimezoneError'

function missingDefaultRuleCopy(locale: string): string {
  const copy = attendanceTimezoneErrorMessage(
    'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED',
    (en, zh) => (locale === 'zh-CN' ? zh : en),
  )
  if (!copy) throw new Error('expected fixed copy for ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED')
  return copy
}

type MockPlugin = { name: string; status: 'active' | 'inactive' | 'failed' }
const pluginHarness = vi.hoisted(() => ({
  initialPlugins: [{ name: 'plugin-attendance', status: 'active' }] as MockPlugin[],
  plugins: null as { value: MockPlugin[] } | null,
  fetchPlugins: vi.fn(),
}))

vi.mock('../src/composables/usePlugins', () => ({
  usePlugins: () => {
    const plugins = ref<MockPlugin[]>(pluginHarness.initialPlugins)
    pluginHarness.plugins = plugins
    return {
      plugins,
      views: ref([]),
      navItems: ref([]),
      loading: ref(false),
      error: ref(null),
      fetchPlugins: pluginHarness.fetchPlugins,
    }
  },
}))

vi.mock('../src/utils/api', () => ({
  apiFetch: vi.fn(),
}))

function jsonResponse(status: number, payload: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
    blob: async () => new Blob([JSON.stringify(payload)], { type: 'application/json' }),
  } as unknown as Response
}

function textResponse(status: number, text: string, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => JSON.parse(text),
    text: async () => text,
    blob: async () => new Blob([text], { type: headers['Content-Type'] || 'text/plain' }),
  } as unknown as Response
}

async function flushUi(cycles = 6): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function setInput(container: HTMLElement, selector: string, value: string): void {
  const input = container.querySelector<HTMLInputElement>(selector)
  expect(input, `expected input ${selector}`).toBeTruthy()
  input!.value = value
  input!.dispatchEvent(new Event('input', { bubbles: true }))
}

function selectUserPicker(container: HTMLElement, selector: string, userId: string): void {
  const searchInput = container.querySelector<HTMLInputElement>(selector)
  expect(searchInput, `expected user picker ${selector}`).toBeTruthy()
  const field = searchInput!.closest('.attendance__field')
  expect(field, `expected user picker field ${selector}`).toBeTruthy()
  const select = field!.querySelector<HTMLSelectElement>('select')
  expect(select, `expected user picker select ${selector}`).toBeTruthy()
  if (!Array.from(select!.options).some((option) => option.value === userId)) {
    select!.appendChild(new Option(userId, userId))
  }
  select!.value = userId
  select!.dispatchEvent(new Event('change', { bubbles: true }))
}

// GATE-5097 P2-1: selectUserPicker() (above) FABRICATES the <option> it then selects, which
// makes the underlying search -> API -> render path invisible to the test — a mutation that
// makes the picker render zero real options (e.g. a 403) survives every test that only uses
// selectUserPicker. loadUserIntoPicker() drives the picker for real instead: types into the
// search box, clicks "Search users", waits for the mocked endpoint's response to render, and
// asserts a REAL <option> for the target id exists before selecting it — so an endpoint that
// returns nothing (403, empty, wrong shape) fails this helper's own assertion, not silently.
function userSearchResponse(users: Array<{ id: string; email?: string; name?: string | null }>) {
  return jsonResponse(200, {
    ok: true,
    data: {
      items: users.map((user) => ({
        id: user.id,
        email: user.email ?? `${user.id}@uiwalk.local`,
        name: user.name ?? null,
        role: 'user',
        is_active: true,
        is_admin: false,
        last_login_at: null,
        created_at: '',
      })),
      page: 1,
      pageSize: 20,
      total: users.length,
    },
  })
}

async function loadUserIntoPicker(container: HTMLElement, selector: string, userId: string): Promise<void> {
  const searchInput = container.querySelector<HTMLInputElement>(selector)
  expect(searchInput, `expected user picker ${selector}`).toBeTruthy()
  const field = searchInput!.closest('.attendance__field')
  expect(field, `expected user picker field ${selector}`).toBeTruthy()
  // Locale-independent: the search button is the only <button> inside the picker's controls
  // row (AttendanceUserPickerField.vue's `.attendance__user-picker-controls`); its label text
  // is locale-routed ("Search users" / "搜索用户") so matching by text would break under zh-CN.
  const searchButton = field!.querySelector<HTMLButtonElement>('.attendance__user-picker-controls button')
  expect(searchButton, `expected the picker's search button for ${selector}`).toBeTruthy()
  searchInput!.value = userId
  searchInput!.dispatchEvent(new Event('input'))
  searchButton!.click()
  await flushUi(4)
  const select = field!.querySelector<HTMLSelectElement>('select')
  expect(select, `expected user picker select ${selector}`).toBeTruthy()
  const option = Array.from(select!.options).find((candidate) => candidate.value === userId)
  expect(
    option,
    `expected a REAL <option value="${userId}"> in ${selector} after searching — the mocked search endpoint did not return it (this is the live data path, not a fabricated option)`,
  ).toBeTruthy()
  select!.value = userId
  select!.dispatchEvent(new Event('change', { bubbles: true }))
}

function selectMultipleOptions(container: HTMLElement, selector: string, values: string[]): void {
  const select = container.querySelector<HTMLSelectElement>(selector)
  expect(select, `expected multi-select ${selector}`).toBeTruthy()
  for (const option of Array.from(select!.options)) {
    option.selected = values.includes(option.value)
  }
  select!.dispatchEvent(new Event('change', { bubbles: true }))
}

function setViewportWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  })
  window.dispatchEvent(new Event('resize'))
}

function emptyAttendanceResponse(): Response {
  return jsonResponse(200, {
    ok: true,
    data: {
      items: [],
      summary: null,
    },
  })
}

// A router-less AttendanceView mount hits useRouter()'s bare inject(routerKey). Vue warns
// on every mount, and vitest ships each warn to the main thread on the worker RPC. This file
// is one worker's whole job (144 mounts). On a slow runner those calls, plus the 1s hero-clock
// re-render, sit unanswered longer than birpc's 60s onTaskUpdate timeout — the guard goes red
// with every assertion green. Providing the key as undefined keeps the location.assign fallback.
function createAttendanceApp(...args: Parameters<typeof createApp>): ReturnType<typeof createApp> {
  const instance = createApp(...args)
  instance.provide(routerKey, undefined)
  return instance
}

// Vitest debounces onTaskUpdate by 10ms and the worker only reads the ack on a macrotask.
// flushUi() is microtasks, so a stretch of mounts can pass 60s of wall clock without a poll
// phase. Yielding here lets the previous test's update ack land before the next mount.
const WORKER_RPC_DRAIN_MS = 20

function drainWorkerRpc(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, WORKER_RPC_DRAIN_MS)
  })
}

const nativeSetInterval = window.setInterval.bind(window)
const nativeResolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions
let heroClockSilenced = false

function silenceAttendanceHeroClock(): void {
  if (heroClockSilenced) return
  heroClockSilenced = true
  window.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    if (typeof handler === 'function' && timeout === 1000) {
      const source = String(handler)
      if (source.includes('heroClockNow')) {
        return 0 as unknown as ReturnType<typeof setInterval>
      }
    }
    return nativeSetInterval(handler, timeout as number, ...(args as []))
  }) as typeof window.setInterval
}

function restoreAttendanceHeroClock(): void {
  if (!heroClockSilenced) return
  window.setInterval = nativeSetInterval
  heroClockSilenced = false
}

describe('Attendance admin regressions', () => {
  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null
  let originalScrollIntoView: PropertyDescriptor | undefined
  let restoreBrowserZone: (() => void) | null = null
  let exportReportFieldFingerprint = 'records-unit-test-fingerprint'
  let exportReportFieldCodes = 'work_date,employee_name'
  let exportReportFieldCount = '2'
  let exportReportFieldProjectId = 'default:attendance'
  let exportReportFieldObjectId = 'attendance_report_field_catalog'
  let exportReportFieldSheetId = 'sheet-1'
  let exportReportFieldViewId = 'fields_by_category'
  let attendanceSettingsData: Record<string, unknown> | null = null
  let attendanceSettingsFail = false
  let attendanceSettingsSaveData: Record<string, unknown> | null = null
  let attendanceApprovalFlowsData: unknown[] | null = null
  let attendanceGroupsData: unknown[] | null = null
  let scheduleGroupsData: unknown[] | null = null
  let scheduleDispatchRequestsData: Record<string, unknown> | null = null
  let attendanceRequestsData: unknown[] | null = null
  let attendanceAnomaliesData: unknown[] | null = null
  let attendanceAnomaliesResponseQueue: Array<() => Promise<Response>> = []
  let attendanceResultEditPosts: Array<Record<string, unknown>> = []
  // #3530 batch: recordIds in this set get a 422 from the anomaly-result-edit route,
  // so partial-failure batches can be exercised without a real backend.
  let attendanceResultEditFailRecordIds = new Set<string>()
  let autoShiftPreviewStatus = 200
  let autoShiftPreviewData: Record<string, unknown> | null = null
  let autoShiftApplyStatus = 200
  let autoShiftApplyData: Record<string, unknown> | null = null
  let autoShiftAutoWriteRunsData: Record<string, unknown> | null = null
  let attendanceNotificationDeliveriesData: Record<string, unknown> | null = null

  beforeEach(async () => {
    await drainWorkerRpc()
    silenceAttendanceHeroClock()
    vi.clearAllMocks()
    const resolvedOptionsSpy = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function (this: Intl.DateTimeFormat) {
      return { ...nativeResolvedOptions.call(this), timeZone: 'Asia/Shanghai' }
    })
    restoreBrowserZone = () => resolvedOptionsSpy.mockRestore()
    pluginHarness.initialPlugins = [{ name: 'plugin-attendance', status: 'active' }]
    if (pluginHarness.plugins) pluginHarness.plugins.value = pluginHarness.initialPlugins
    pluginHarness.fetchPlugins.mockReset()
    pluginHarness.fetchPlugins.mockResolvedValue(undefined)
    attendanceSettingsData = null
    attendanceSettingsFail = false
    attendanceSettingsSaveData = null
    attendanceApprovalFlowsData = null
    attendanceGroupsData = null
    scheduleGroupsData = null
    scheduleDispatchRequestsData = null
    attendanceRequestsData = null
    attendanceAnomaliesData = null
    attendanceAnomaliesResponseQueue = []
    attendanceResultEditPosts = []
    attendanceResultEditFailRecordIds = new Set<string>()
    autoShiftPreviewStatus = 200
    autoShiftPreviewData = null
    autoShiftApplyStatus = 200
    autoShiftApplyData = null
    autoShiftAutoWriteRunsData = null
    attendanceNotificationDeliveriesData = null
    exportReportFieldFingerprint = 'records-unit-test-fingerprint'
    exportReportFieldCodes = 'work_date,employee_name'
    exportReportFieldCount = '2'
    exportReportFieldProjectId = 'default:attendance'
    exportReportFieldObjectId = 'attendance_report_field_catalog'
    exportReportFieldSheetId = 'sheet-1'
    exportReportFieldViewId = 'fields_by_category'
    window.localStorage.clear()
    window.localStorage.setItem('metasheet_locale', 'en')
    window.history.replaceState({}, '', '/attendance')
    setViewportWidth(1280)

    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/rule-sets/preview')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            ruleSetId: 'rule-set-1',
            totalEvents: 2,
            config: {
              source: 'manual',
              rule: {
                timezone: 'Asia/Shanghai',
                workStartTime: '09:00',
                workEndTime: '18:00',
                lateGraceMinutes: 10,
                earlyGraceMinutes: 10,
                workingDays: [1, 2, 3, 4, 5],
                overtimeThresholdMinutes: 60,
              },
            },
            notes: ['Preview normalized overtime threshold.'],
            preview: [
              {
                userId: 'user-1',
                workDate: '2026-03-28',
                firstInAt: '2026-03-28T09:17:00.000Z',
                lastOutAt: '2026-03-28T18:02:00.000Z',
                workMinutes: 465,
                lateMinutes: 17,
                earlyLeaveMinutes: 0,
                status: 'late',
                isWorkingDay: true,
                source: {
                  eventIds: ['evt-1', 'evt-2'],
                },
              },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/rule-templates/versions/version-1')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            id: 'version-1',
            version: 7,
            createdAt: '2026-03-28T08:00:00.000Z',
            createdBy: 'ops-admin',
            sourceVersionId: 'version-6',
            itemCount: 2,
            templates: [
              { name: 'Night Shift', rules: [] },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/rule-templates')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            system: [],
            library: [],
            versions: [
              {
                id: 'version-1',
                version: 7,
                createdAt: '2026-03-28T08:00:00.000Z',
                createdBy: 'ops-admin',
                itemCount: 2,
                sourceVersionId: 'version-6',
              },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/rule-sets')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'rule-set-1',
                name: 'Ops Rules',
                scope: 'org',
                version: 3,
                config: {
                  source: 'manual',
                  rule: {
                    timezone: 'Asia/Shanghai',
                    workStartTime: '09:00',
                    workEndTime: '18:00',
                    workingDays: [1, 2, 3, 4, 5],
                  },
                },
                isDefault: true,
              },
            ],
            total: (attendanceGroupsData ?? [null]).length,
          },
        })
      }
      if (url.includes('/api/attendance/groups/group-a/managers')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'manager-1',
                groupId: 'group-a',
                userId: 'owner-1',
                role: 'owner',
                createdBy: 'ops-admin',
                createdAt: '2026-03-28T08:10:00.000Z',
              },
              {
                id: 'manager-2',
                groupId: 'group-a',
                userId: 'owner-2',
                role: 'sub_owner',
                createdBy: 'ops-admin',
                createdAt: '2026-03-28T08:20:00.000Z',
              },
            ],
            total: 2,
          },
        })
      }
      if (url.includes('/api/attendance/groups/group-a/members')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'member-1',
                groupId: 'group-a',
                userId: 'user-1',
                createdAt: '2026-03-28T08:00:00.000Z',
              },
            ],
            total: 1,
          },
        })
      }
      if (url.includes('/api/attendance/schedule-groups')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: scheduleGroupsData ?? [],
            total: scheduleGroupsData?.length ?? 0,
            page: 1,
            pageSize: 200,
          },
        })
      }
      if (url.includes('/api/attendance/schedule-dispatch-requests')) {
        const method = String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase()
        if (method === 'POST') {
          const body = JSON.parse(String((init as { body?: string } | undefined)?.body || '{}'))
          return jsonResponse(201, {
            ok: true,
            data: {
              scheduleDispatch: {
                id: 'dispatch-created',
                requestId: 'request-created',
                requestStatus: 'pending',
                publishStatus: 'pending',
                assignmentIds: [],
                membershipId: null,
                finalizedAt: null,
                ...body,
              },
            },
          })
        }
        return jsonResponse(200, {
          ok: true,
          data: scheduleDispatchRequestsData ?? { items: [], total: 0, page: 1, pageSize: 200 },
        })
      }
      if (url.includes('/api/attendance/groups')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: attendanceGroupsData ?? [
              {
                id: 'group-a',
                name: 'Ops Team',
                code: 'ops-team',
                timezone: 'Asia/Shanghai',
                ruleSetId: 'rule-set-1',
                attendanceType: 'fixed_shift',
                description: 'Operations attendance group',
                memberCount: 1,
                createdAt: '2026-03-28T08:00:00.000Z',
                updatedAt: '2026-03-28T08:30:00.000Z',
              },
            ],
            total: 1,
          },
        })
      }
      if (url.includes('/api/attendance/advanced-scheduling/workbench')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            range: { from: '2026-05-01', to: '2026-05-31' },
            summary: {
              scheduleGroups: 1,
              scheduleGroupMembers: 2,
              schedulerScopes: 1,
              shifts: 2,
              rotationRules: 1,
              shiftAssignments: 1,
              rotationAssignments: 9,
              assignedUsers: 10,
              diagnostics: 1,
              groupsWithoutMembers: 0,
              assignmentUsersWithoutScheduleGroup: 1,
              usersWithMultipleScheduleGroups: 0,
              usersWithBothAssignmentKinds: 0,
            },
            scheduleGroups: {
              total: 1,
              items: [
                {
                  id: 'sg-1',
                  name: 'Line A',
                  code: 'line-a',
                  source: 'manual',
                  memberCount: 2,
                  assignedUserCount: 1,
                  shiftAssignmentCount: 1,
                  rotationAssignmentCount: 1,
                  isActive: true,
                },
              ],
            },
            diagnostics: [
              {
                code: 'assignment_without_schedule_group',
                severity: 'warning',
                message: 'Active shift or rotation assignments reference users without an effective schedule-group membership in this range.',
                count: 1,
                userIds: ['user-3'],
                scheduleGroupIds: [],
              },
            ],
            metadata: {
              readOnly: true,
              source: 'attendance_advanced_scheduling_workbench',
              truncation: {
                assignmentLimit: 500,
                shiftAssignments: true,
                rotationAssignments: false,
                truncated: true,
              },
              sampling: {
                assignmentLimit: 500,
                sampled: true,
                shiftAssignments: {
                  visible: 1,
                  total: 1,
                  truncated: true,
                },
                rotationAssignments: {
                  visible: 1,
                  total: 9,
                  truncated: false,
                },
              },
            },
          },
        })
      }
      if (url.includes('/api/attendance/comprehensive-hours/preview')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            readOnly: true,
            period: {
              type: 'month',
              key: '2026-05',
              from: '2026-05-01',
              to: '2026-05-31',
              label: 'May 2026',
            },
            metric: 'planned',
            enforcement: 'warn',
            capMinutes: 9600,
            scope: {
              userIds: ['user-1'],
            },
            aggregate: {
              users: 1,
              ok: 0,
              warning: 0,
              violation: 1,
              totalMinutes: 10200,
              totalExcessMinutes: 600,
              totalRemainingMinutes: 0,
              status: 'violation',
            },
            rows: [
              {
                userId: 'user-1',
                minutes: 10200,
                plannedMinutes: 10200,
                capMinutes: 9600,
                remainingMinutes: 0,
                excessMinutes: 600,
                status: 'violation',
                source: 'effective_calendar',
                days: 31,
                workingDays: 22,
              },
            ],
            degraded: false,
          },
        })
      }
      if (url.includes('/api/attendance/leave-types')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'leave-type-1',
                code: 'annual_leave',
                name: 'Annual Leave',
                paid: true,
                requiresApproval: true,
                requiresAttachment: false,
                defaultMinutesPerDay: 480,
                isActive: true,
              },
            ],
            total: 1,
          },
        })
      }
      if (url.includes('/api/attendance/import/batches/batch-1/items')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            total: 1,
            items: [
              {
                id: 'item-1',
                userId: 'user-1',
                workDate: '2026-03-28',
                recordId: null,
                createdAt: '2026-03-28T09:00:00.000Z',
                previewSnapshot: {
                  metrics: {
                    status: 'warning',
                    workMinutes: 470,
                    lateMinutes: 12,
                    earlyLeaveMinutes: 0,
                    leaveMinutes: 0,
                    overtimeMinutes: 30,
                    warnings: ['Missing downstream record'],
                  },
                  policy: {
                    matchedRuleSet: 'Default policy',
                  },
                  engine: {
                    adapter: 'bulk',
                  },
                },
              },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/import/batches')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'batch-1',
                status: 'completed',
                rowCount: 3,
                source: 'csv',
                createdBy: 'ops-admin',
                createdAt: '2026-03-28T08:30:00.000Z',
                updatedAt: '2026-03-28T09:00:00.000Z',
                ruleSetId: '',
                mapping: {
                  firstInAt: '1_on_duty_user_check_time',
                  lastOutAt: '1_off_duty_user_check_time',
                },
                meta: {
                  engine: 'bulk',
                  chunkConfig: {
                    itemsChunkSize: 200,
                    recordsChunkSize: 100,
                  },
                },
              },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/import/template')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            payloadExample: {
              source: 'dingtalk',
              mode: 'override',
              columns: ['userId', 'workDate', 'firstInAt', 'lastOutAt'],
              requiredFields: ['userId', 'workDate'],
              ruleSetId: '<ruleSetId>',
              userId: '<userId>',
            },
            mappingProfiles: [
              {
                id: 'default-profile',
                name: 'Default profile',
                description: 'Default import mapping',
                requiredFields: ['userId'],
                mapping: {
                  firstInAt: { sourceField: '1_on_duty_user_check_time' },
                },
              },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/shifts')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'shift-day',
                name: 'Day Shift',
                code: 'day-shift',
                workStartTime: '09:00',
                workEndTime: '18:00',
                workingDays: [1, 2, 3, 4, 5],
                startTime: '09:00',
                endTime: '18:00',
                breakMinutes: 60,
                isActive: true,
              },
            ],
            total: 1,
          },
        })
      }
      if (url.includes('/api/attendance/records')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'record-1',
                work_date: '2026-05-13',
                user_id: 'user-1',
                user_name: 'Ada',
                first_in_at: '2026-05-13T09:00:00.000Z',
                last_out_at: '2026-05-13T18:00:00.000Z',
                work_minutes: 480,
                late_minutes: 0,
                early_leave_minutes: 0,
                status: 'normal',
                is_workday: true,
                meta: {},
              },
            ],
            total: 1,
            reportFields: [
              { code: 'work_date', name: '日期', sortOrder: 1000 },
              { code: 'employee_name', name: '姓名', sortOrder: 1010 },
            ],
            reportFieldConfig: {
              multitable: {
                available: true,
                degraded: false,
                projectId: 'default:attendance',
                objectId: 'attendance_report_field_catalog',
                sheetId: 'sheet-1',
                viewId: 'fields_by_category',
              },
              fieldsFingerprint: {
                algorithm: 'sha1',
                value: 'records-unit-test-fingerprint',
                fieldCount: 2,
                codes: ['work_date', 'employee_name'],
              },
            },
          },
        })
      }
      if (url.includes('/api/attendance/export')) {
        return textResponse(200, '日期,姓名\n2026-05-13,Ada\n', {
          'Content-Type': 'text/csv',
          'Content-Disposition': 'attachment; filename="attendance-export.csv"',
          'X-Attendance-Report-Fields-Fingerprint-Algorithm': 'sha1',
          'X-Attendance-Report-Fields-Fingerprint': exportReportFieldFingerprint,
          'X-Attendance-Report-Fields-Count': exportReportFieldCount,
          'X-Attendance-Report-Fields-Codes': exportReportFieldCodes,
          'X-Attendance-Report-Fields-Project-Id': exportReportFieldProjectId,
          'X-Attendance-Report-Fields-Object-Id': exportReportFieldObjectId,
          'X-Attendance-Report-Fields-Sheet-Id': exportReportFieldSheetId,
          'X-Attendance-Report-Fields-View-Id': exportReportFieldViewId,
        })
      }
      if (url.includes('/api/attendance/settings')) {
        const settingsMethod = String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase()
        if (settingsMethod !== 'GET') {
          return jsonResponse(200, { ok: true, data: attendanceSettingsSaveData ?? {} })
        }
        if (attendanceSettingsFail) {
          return jsonResponse(500, { ok: false, error: { code: 'INTERNAL_ERROR', message: 'settings unavailable' } })
        }
        return jsonResponse(200, { ok: true, data: attendanceSettingsData ?? {} })
      }
      if (url.includes('/api/attendance/requests')
        && !url.includes('/api/attendance/requests/')
        && String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase() === 'GET') {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: attendanceRequestsData ?? [],
            total: attendanceRequestsData?.length ?? 0,
          },
        })
      }
      if (url.includes('/api/attendance/anomalies')) {
        const queued = attendanceAnomaliesResponseQueue.shift()
        if (queued) return queued()
        return jsonResponse(200, {
          ok: true,
          data: {
            items: attendanceAnomaliesData ?? [],
            total: attendanceAnomaliesData?.length ?? 0,
            page: 1,
            pageSize: 50,
          },
        })
      }
      if (url.includes('/api/attendance/anomaly-result-edits')) {
        const body = JSON.parse(String((init as { body?: string } | undefined)?.body || '{}')) as Record<string, unknown>
        attendanceResultEditPosts.push(body)
        if (attendanceResultEditFailRecordIds.has(String(body.recordId))) {
          return jsonResponse(422, {
            ok: false,
            error: { code: 'ATTENDANCE_RESULT_EDIT_SOURCE_NOT_EDITABLE', message: 'source not editable' },
          })
        }
        return jsonResponse(200, {
          ok: true,
          data: {
            alreadyApplied: false,
            edit: {
              id: `edit-${String(body.recordId)}`,
              beforeStatus: 'late',
              afterStatus: body.targetStatus,
              notificationDeliveryId: 'delivery-1',
              notificationSkippedReason: null,
            },
            record: { id: body.recordId, status: body.targetStatus },
          },
        })
      }
      if (url.includes('/api/attendance/auto-shift-matching/apply')) {
        if (autoShiftApplyStatus >= 400) {
          return jsonResponse(autoShiftApplyStatus, {
            ok: false,
            error: { code: 'AUTO_SHIFT_MATCHING_APPLY_FAILED', message: 'Auto shift matching apply failed' },
          })
        }
        return jsonResponse(200, {
          ok: true,
          data: autoShiftApplyData ?? { runId: 'apply-run-1', applied: [], skipped: [] },
        })
      }
      if (url.includes('/api/attendance/auto-shift-matching/auto-write-runs')) {
        return jsonResponse(200, {
          ok: true,
          data: autoShiftAutoWriteRunsData ?? { items: [], total: 0, page: 1, pageSize: 5 },
        })
      }
      if (url.includes('/api/attendance/notification-deliveries')) {
        const parsedUrl = new URL(url, 'http://localhost')
        const status = parsedUrl.searchParams.get('status')
        const data = attendanceNotificationDeliveriesData ?? {
          items: [],
          total: 0,
          page: 1,
          pageSize: 50,
          counters: { pending: 0, sending: 0, sent: 0, retrying: 0, failed: 0, skipped: 0 },
        }
        if (status && status !== 'all' && attendanceNotificationDeliveriesData) {
          const items = Array.isArray(data.items) ? data.items.filter((item: any) => item.status === status) : []
          return jsonResponse(200, { ok: true, data: { ...data, items, total: items.length } })
        }
        return jsonResponse(200, { ok: true, data })
      }
      if (url.includes('/api/attendance/auto-shift-matching/preview')) {
        if (autoShiftPreviewStatus >= 400) {
          return jsonResponse(autoShiftPreviewStatus, {
            ok: false,
            error: { code: 'AUTO_SHIFT_MATCHING_DISABLED', message: 'Auto shift matching preview is disabled' },
          })
        }
        return jsonResponse(200, {
          ok: true,
          data: autoShiftPreviewData ?? { items: [], skipped: [] },
        })
      }
      if (url.includes('/api/attendance/approval-flows')
        && String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase() === 'GET') {
        // Default [] keeps existing behaviour (loadApprovalFlows reads data.data.items || []); the outdoor
        // flow-select test seeds this to assert the active-outdoor_punch filter.
        return jsonResponse(200, { ok: true, data: { items: attendanceApprovalFlowsData ?? [] } })
      }
      if (url.includes('/api/attendance/scheduler-scopes')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'scope-1',
                subjectType: 'user',
                subjectRef: 'Alice',
                actions: ['view', 'edit'],
                scope: {
                  scheduleGroupIds: ['sg-1'],
                  attendanceGroupIds: [],
                  userIds: [],
                  departments: ['dept-eng'],
                  roles: [],
                  roleTags: [],
                },
                isActive: true,
              },
            ],
            total: 1,
            page: 1,
            pageSize: 20,
          },
        })
      }
      return emptyAttendanceResponse()
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    if (app) app.unmount()
    restoreBrowserZone?.()
    restoreBrowserZone = null
    restoreAttendanceHeroClock()
    if (container) container.remove()
    if (originalScrollIntoView) {
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView)
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    }
    app = null
    container = null
  })

  type ShiftWrite = {
    url: string
    method: string
    body: Record<string, unknown>
  }

  function attendanceShiftFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id: 'shift-day',
      name: 'Day shift',
      timezone: 'Asia/Shanghai',
      workStartTime: '09:00',
      workEndTime: '18:00',
      isOvernight: false,
      lateGraceMinutes: 10,
      earlyGraceMinutes: 10,
      roundingMinutes: 5,
      workingDays: [1, 2, 3, 4, 5],
      ...overrides,
    }
  }

  function installShiftSegmentApi(shifts: Array<Record<string, unknown>>): ShiftWrite[] {
    const writes: ShiftWrite[] = []
    const fallback = vi.mocked(apiFetch).getMockImplementation()
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = String(init?.method || 'GET').toUpperCase()
      if (/^\/api\/attendance\/shifts(?:\?.*)?$/.test(url) && method === 'GET') {
        return jsonResponse(200, { ok: true, data: { items: shifts, total: shifts.length } })
      }
      if (url === '/api/attendance/shifts' && method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        writes.push({ url, method, body })
        return jsonResponse(201, { ok: true, data: { shift: { id: 'shift-created', ...body } } })
      }
      if (/^\/api\/attendance\/shifts\/[^/]+\/update$/.test(url) && method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        writes.push({ url, method, body })
        const id = url.slice('/api/attendance/shifts/'.length, -'/update'.length)
        return jsonResponse(200, { ok: true, data: { shift: { id, ...body } } })
      }
      if (/^\/api\/attendance\/shifts\/[^/]+$/.test(url) && method === 'DELETE') {
        writes.push({ url, method, body: {} })
        return jsonResponse(200, { ok: true, data: { deleted: true } })
      }
      return fallback ? fallback(input, init) : emptyAttendanceResponse()
    })
    return writes
  }

  async function mountShiftAdmin(): Promise<HTMLElement> {
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    const shiftsNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-shifts"]')
    expect(shiftsNav).toBeTruthy()
    shiftsNav!.click()
    await flushUi(4)
    const section = container!.querySelector<HTMLElement>('#attendance-admin-shifts')
    expect(section).toBeTruthy()
    return section!
  }

  it('shift save: duplicate-like failures keep the server reason without a settings retry', async () => {
    useLocale().setLocale('zh-CN')
    installShiftSegmentApi([])
    const fallback = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url === '/api/attendance/shifts' && String(init?.method || 'GET').toUpperCase() === 'POST') {
        return jsonResponse(409, { ok: false, error: { code: 'ALREADY_EXISTS', message: '同名班次已存在' } })
      }
      return fallback(input, init)
    })
    const section = await mountShiftAdmin()
    section.querySelector<HTMLButtonElement>('.attendance__admin-actions .attendance__btn--primary')!.click()
    await flushUi(6)

    const status = container!.querySelector<HTMLElement>('.attendance__status-block--admin')!
    expect(status.textContent).toContain('同名班次已存在')
    expect(status.querySelector('button')).toBeNull()
    expect(status.textContent).not.toContain('重试保存设置')
    useLocale().setLocale('en')
  })

  it('shift save: started-shift timezone conflicts use the fixed message', async () => {
    useLocale().setLocale('zh-CN')
    installShiftSegmentApi([])
    const fallback = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url === '/api/attendance/shifts' && String(init?.method || 'GET').toUpperCase() === 'POST') {
        return jsonResponse(409, { ok: false, error: {
          code: 'ATTENDANCE_TIMEZONE_STARTED_CONTEXT_CONFLICT',
          message: 'ATTENDANCE_TIMEZONE_STARTED_CONTEXT_CONFLICT',
        } })
      }
      return fallback(input, init)
    })
    const section = await mountShiftAdmin()
    section.querySelector<HTMLButtonElement>('.attendance__admin-actions .attendance__btn--primary')!.click()
    await flushUi(6)

    const status = container!.querySelector<HTMLElement>('.attendance__status-block--admin')!
    expect(status.textContent).toContain('有员工的班次已经开始（按当前或修改后的设置计算），这项改动会影响这些班次，系统已拒绝保存，没有做任何修改。请在这些班次结束后再保存。')
    expect(status.textContent).not.toContain('ATTENDANCE_TIMEZONE_STARTED_CONTEXT_CONFLICT')
    useLocale().setLocale('en')
  })

  it('group save: started-shift timezone conflicts use the fixed message', async () => {
    useLocale().setLocale('zh-CN')
    attendanceGroupsData = []
    const fallback = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url === '/api/attendance/groups' && String(init?.method || 'GET').toUpperCase() === 'POST') {
        return jsonResponse(409, { ok: false, error: {
          code: 'ATTENDANCE_TIMEZONE_STARTED_CONTEXT_CONFLICT',
          message: 'ATTENDANCE_TIMEZONE_STARTED_CONTEXT_CONFLICT',
        } })
      }
      return fallback(input, init)
    })
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-groups"]')!.click()
    await flushUi(4)

    const section = container!.querySelector<HTMLElement>('#attendance-admin-groups')!
    setInput(section, '#attendance-group-name', '新考勤组')
    const saveButton = Array.from(section.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.trim() === '创建考勤组')
    expect(saveButton).toBeTruthy()
    saveButton!.click()
    await flushUi(6)

    const status = container!.querySelector<HTMLElement>('.attendance__status-block--admin')!
    expect(status.textContent).toContain('有员工的班次已经开始（按当前或修改后的设置计算），这项改动会影响这些班次，系统已拒绝保存，没有做任何修改。请在这些班次结束后再保存。')
    expect(status.textContent).not.toContain('ATTENDANCE_TIMEZONE_STARTED_CONTEXT_CONFLICT')
    useLocale().setLocale('en')
  })

  it('shift save: a missing-default timezone code keeps the server wording', async () => {
    const previousLocale = useLocale().locale.value
    useLocale().setLocale('zh-CN')
    try {
      installShiftSegmentApi([])
      const fallback = vi.mocked(apiFetch).getMockImplementation()!
      vi.mocked(apiFetch).mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : input.url
        if (url === '/api/attendance/shifts' && String(init?.method || 'GET').toUpperCase() === 'POST') {
          return jsonResponse(409, { ok: false, error: {
            code: 'ATTENDANCE_TIMEZONE_DEFAULT_MISSING',
            message: 'ATTENDANCE_TIMEZONE_DEFAULT_MISSING',
          } })
        }
        return fallback(input, init)
      })
      const section = await mountShiftAdmin()
      section.querySelector<HTMLButtonElement>('.attendance__admin-actions .attendance__btn--primary')!.click()
      await flushUi(6)

      const status = container!.querySelector<HTMLElement>('.attendance__status-block--admin')!
      const helperWording = attendanceTimezoneErrorMessage('ATTENDANCE_TIMEZONE_DEFAULT_MISSING', (_en, zh) => zh)
      expect(status.textContent).toContain('ATTENDANCE_TIMEZONE_DEFAULT_MISSING')
      expect(status.textContent).not.toContain(helperWording)
    } finally {
      useLocale().setLocale(previousLocale)
    }
  })

  it('group save: a missing-default timezone code keeps the server wording', async () => {
    const previousLocale = useLocale().locale.value
    useLocale().setLocale('zh-CN')
    try {
      attendanceGroupsData = []
      const fallback = vi.mocked(apiFetch).getMockImplementation()!
      vi.mocked(apiFetch).mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : input.url
        if (url === '/api/attendance/groups' && String(init?.method || 'GET').toUpperCase() === 'POST') {
          return jsonResponse(409, { ok: false, error: {
            code: 'ATTENDANCE_TIMEZONE_DEFAULT_MISSING',
            message: 'ATTENDANCE_TIMEZONE_DEFAULT_MISSING',
          } })
        }
        return fallback(input, init)
      })
      app = createAttendanceApp(AttendanceView, { mode: 'admin' })
      app.mount(container!)
      await flushUi(8)
      container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-groups"]')!.click()
      await flushUi(4)

      const section = container!.querySelector<HTMLElement>('#attendance-admin-groups')!
      setInput(section, '#attendance-group-name', '新考勤组')
      const saveButton = Array.from(section.querySelectorAll<HTMLButtonElement>('button'))
        .find(button => button.textContent?.trim() === '创建考勤组')
      expect(saveButton).toBeTruthy()
      saveButton!.click()
      await flushUi(6)

      const status = container!.querySelector<HTMLElement>('.attendance__status-block--admin')!
      const helperWording = attendanceTimezoneErrorMessage('ATTENDANCE_TIMEZONE_DEFAULT_MISSING', (_en, zh) => zh)
      expect(status.textContent).toContain('ATTENDANCE_TIMEZONE_DEFAULT_MISSING')
      expect(status.textContent).not.toContain(helperWording)
    } finally {
      useLocale().setLocale(previousLocale)
    }
  })

  it('normalizes legacy shifts, preserves ordered segments on edit, and exposes preview-only limits', async () => {
    const splitShift = attendanceShiftFixture({
      id: 'shift-split',
      name: 'Split shift',
      workStartTime: '08:00',
      workEndTime: '17:00',
      segments: [
        { id: 'segment-b', segmentIndex: 1, startTime: '13:00', startDayOffset: 0, endTime: '17:00', endDayOffset: 0 },
        { id: 'segment-a', segmentIndex: 0, startTime: '08:00', startDayOffset: 0, endTime: '12:00', endDayOffset: 0 },
      ],
      plannedMinutes: 480,
      capabilities: {
        segmentCalculation: {
          enabled: false,
          authoritativeResults: false,
          multiSegmentAuthoring: 'preview_only',
        },
      },
    })
    const writes = installShiftSegmentApi([
      attendanceShiftFixture(),
      splitShift,
    ])
    const section = await mountShiftAdmin()

    const rows = Array.from(section.querySelectorAll<HTMLTableRowElement>('tbody tr'))
    expect(rows).toHaveLength(2)
    expect(rows[0]!.querySelector('[data-attendance-shift-list-segments]')?.textContent).toContain('09:00-18:00')
    expect(rows[1]!.querySelector('[data-attendance-shift-list-segments]')?.textContent).toContain('08:00-12:00 / 13:00-17:00')
    expect(rows[1]!.querySelector('[data-attendance-shift-list-preview-only]')?.textContent).toContain('Preview only')

    const editButton = Array.from(rows[1]!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.trim() === 'Edit')
    expect(editButton).toBeTruthy()
    editButton!.click()
    await flushUi(3)

    expect(section.querySelectorAll('[data-attendance-shift-segment-row]')).toHaveLength(2)
    expect(section.querySelector<HTMLInputElement>('[data-attendance-shift-segment-start="0"]')?.value).toBe('08:00')
    expect(section.querySelector<HTMLInputElement>('[data-attendance-shift-segment-start="1"]')?.value).toBe('13:00')
    const preview = section.querySelector<HTMLElement>('[data-attendance-shift-segment-preview]')
    expect(preview?.dataset.plannedMinutes).toBe('480')
    expect(preview?.dataset.gapMinutes).toBe('60')
    const warning = section.querySelector<HTMLElement>('[data-attendance-shift-segment-preview-only]')
    expect(warning?.textContent).toContain('assigned, rotated, swapped, dispatched, published, or auto-matched')

    section.querySelector<HTMLButtonElement>('.attendance__admin-actions .attendance__btn--primary')!.click()
    await flushUi(6)
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({
      url: '/api/attendance/shifts/shift-split/update',
      method: 'POST',
      body: {
        name: 'Split shift',
        timezone: 'Asia/Shanghai',
        segments: [
          { segmentIndex: 0, startTime: '08:00', startDayOffset: 0, endTime: '12:00', endDayOffset: 0 },
          { segmentIndex: 1, startTime: '13:00', startDayOffset: 0, endTime: '17:00', endDayOffset: 0 },
        ],
      },
    })
    expect(writes[0]!.body).not.toHaveProperty('workStartTime')
    expect(writes[0]!.body).not.toHaveProperty('workEndTime')
    expect(writes[0]!.body).not.toHaveProperty('isOvernight')
  })

  it('adds, reorders, and removes shift segments while calculating paid time without gaps', async () => {
    installShiftSegmentApi([])
    const section = await mountShiftAdmin()
    setInput(section, '[data-attendance-shift-segment-start="0"]', '08:00')
    setInput(section, '[data-attendance-shift-segment-end="0"]', '12:00')
    section.querySelector<HTMLButtonElement>('[data-attendance-shift-segment-add]')!.click()
    await flushUi(2)
    setInput(section, '[data-attendance-shift-segment-start="1"]', '13:00')
    setInput(section, '[data-attendance-shift-segment-end="1"]', '17:00')
    await flushUi(2)

    const preview = section.querySelector<HTMLElement>('[data-attendance-shift-segment-preview]')
    expect(preview?.dataset.plannedMinutes).toBe('480')
    expect(preview?.dataset.gapMinutes).toBe('60')
    expect(section.querySelector('[data-attendance-shift-segment-preview-only]')).toBeTruthy()

    section.querySelector<HTMLButtonElement>('[data-attendance-shift-segment-up="1"]')!.click()
    await flushUi(2)
    expect(section.querySelector<HTMLInputElement>('[data-attendance-shift-segment-start="0"]')?.value).toBe('13:00')
    expect(section.querySelector<HTMLInputElement>('[data-attendance-shift-segment-start="1"]')?.value).toBe('08:00')

    section.querySelector<HTMLButtonElement>('[data-attendance-shift-segment-remove="1"]')!.click()
    await flushUi(2)
    expect(section.querySelectorAll('[data-attendance-shift-segment-row]')).toHaveLength(1)
    expect(section.querySelector<HTMLButtonElement>('[data-attendance-shift-segment-remove="0"]')?.disabled).toBe(true)
  })

  it('blocks overlapping segments before any write and emits the exact create payload after correction', async () => {
    const writes = installShiftSegmentApi([])
    const section = await mountShiftAdmin()
    setInput(section, '#attendance-shift-name', 'Split shift')
    const timezone = section.querySelector<HTMLSelectElement>('#attendance-shift-timezone')
    expect(timezone).toBeTruthy()
    timezone!.value = 'Asia/Shanghai'
    timezone!.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(section, '[data-attendance-shift-segment-start="0"]', '09:00')
    setInput(section, '[data-attendance-shift-segment-end="0"]', '12:00')
    section.querySelector<HTMLButtonElement>('[data-attendance-shift-segment-add]')!.click()
    await flushUi(2)
    setInput(section, '[data-attendance-shift-segment-start="1"]', '11:00')
    setInput(section, '[data-attendance-shift-segment-end="1"]', '17:00')
    await flushUi(2)

    expect(section.querySelector('[data-attendance-shift-segment-errors]')?.textContent).toContain('overlaps or is out of order')
    section.querySelector<HTMLButtonElement>('.attendance__admin-actions .attendance__btn--primary')!.click()
    await flushUi(3)
    expect(writes).toEqual([])

    setInput(section, '[data-attendance-shift-segment-start="1"]', '13:00')
    await flushUi(2)
    expect(section.querySelector('[data-attendance-shift-segment-errors]')).toBeNull()
    section.querySelector<HTMLButtonElement>('.attendance__admin-actions .attendance__btn--primary')!.click()
    await flushUi(6)

    expect(writes).toHaveLength(1)
    expect(writes[0]).toEqual({
      url: '/api/attendance/shifts',
      method: 'POST',
      body: {
        name: 'Split shift',
        timezone: 'Asia/Shanghai',
        segments: [
          { segmentIndex: 0, startTime: '09:00', startDayOffset: 0, endTime: '12:00', endDayOffset: 0 },
          { segmentIndex: 1, startTime: '13:00', startDayOffset: 0, endTime: '17:00', endDayOffset: 0 },
        ],
        flexPolicy: { mode: 'strict' },
        lateGraceMinutes: 10,
        earlyGraceMinutes: 10,
        roundingMinutes: 5,
        workingDays: [1, 2, 3, 4, 5],
      },
    })
  })

  it('states the reference-blocking shift deletion contract before calling the API', async () => {
    const writes = installShiftSegmentApi([attendanceShiftFixture()])
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const section = await mountShiftAdmin()
    const deleteButton = Array.from(section.querySelectorAll<HTMLButtonElement>('tbody tr button'))
      .find(button => button.textContent?.trim() === 'Delete')
    expect(deleteButton).toBeTruthy()
    deleteButton!.click()
    await flushUi(2)

    expect(confirm).toHaveBeenCalledWith(expect.stringContaining(
      'blocked while assignments, rotation rules, pending swaps, or pending/published dispatches',
    ))
    expect(writes).toEqual([])
    confirm.mockRestore()
  })

  it('does not preload admin-only attendance data on the employee overview surface', async () => {
    app = createAttendanceApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi()

    const requestedUrls = vi.mocked(apiFetch).mock.calls.map(call => String(call[0]))
    const overviewReadOnlyCatalogLoads = new Set([
      '/api/attendance/leave-types?isActive=true',
      '/api/attendance/overtime-rules?isActive=true',
    ])
    const forbiddenAdminLoads = [
      '/api/attendance-admin/',
      '/api/attendance/settings',
      '/api/attendance/rule-templates',
      '/api/attendance/rule-sets',
      '/api/attendance/groups',
      '/api/attendance/import/batches',
      '/api/attendance/report-fields',
      // NOTE: leave-types / overtime-rules are intentionally NOT in this forbidden list.
      // As of #2066 (self-service leave policies) the employee overview refresh loads the
      // ACTIVE leave-types and overtime-rules (?isActive=true) so the self-service leave /
      // overtime request form can populate its dropdowns (AttendanceView.vue:
      // requestForm.leaveTypeId / requestForm.overtimeRuleId). Those are employee-facing
      // reference reads, not admin-only preloads — the full admin lists stay showAdmin-gated.
      '/api/attendance/payroll-templates',
      '/api/attendance/approval-flows',
      '/api/attendance/payroll-cycles',
      '/api/attendance/advanced-scheduling/workbench',
      '/api/attendance/shifts',
      '/api/attendance/rotation-assignments',
      '/api/attendance/assignments',
      '/api/attendance/rotation-rules',
      '/api/attendance/scheduler-scopes',
    ]

    expect(requestedUrls.length).toBeGreaterThan(0)
    expect(
      requestedUrls.filter(url =>
        !overviewReadOnlyCatalogLoads.has(url)
        && forbiddenAdminLoads.some(prefix => url.startsWith(prefix))
      ),
    ).toEqual([])
    expect(container!.querySelector('[data-missed-punch-reminder-admin]')).toBeNull()
    expect(container!.querySelector('[data-missed-punch-reminder-toolbar]')).toBeNull()
  })

  it('overview result-edit rows stay probe-only until admin capability is checked', async () => {
    attendanceAnomaliesData = [
      {
        recordId: 'record-a',
        expectedCalculationId: '00000000-0000-4000-8000-00000000000a',
        expectedCalculationVersion: 7,
        workDate: '2026-05-13',
        status: 'late',
        firstInAt: '2026-05-13T09:12:00.000Z',
        lastOutAt: '2026-05-13T18:00:00.000Z',
        workMinutes: 480,
        lateMinutes: 12,
        earlyLeaveMinutes: 0,
        warnings: ['late'],
        state: 'open',
        request: null,
        suggestedRequestType: 'time_correction',
      },
    ]

    app = createAttendanceApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(12)

    expect(container!.querySelector('[data-attendance-result-edit-open]')).toBeNull()
    const probe = container!.querySelector<HTMLButtonElement>('[data-attendance-result-edit-probe]')
    expect(probe).toBeTruthy()
    expect(container!.querySelector('[data-attendance-result-edit-disabled-reason]')?.textContent).toContain('Check admin permission')
    expect(
      vi.mocked(apiFetch).mock.calls.some(([url]) => String(url).includes('/api/attendance/settings')),
    ).toBe(false)

    probe!.click()
    await flushUi(12)

    expect(
      vi.mocked(apiFetch).mock.calls.some(([url]) => String(url).includes('/api/attendance/settings')),
    ).toBe(true)
    expect(container!.querySelector('[data-attendance-result-edit-modal]')).toBeTruthy()
  })

  it('overview result-edit probe fails closed when admin capability cannot be verified', async () => {
    attendanceSettingsFail = true
    attendanceAnomaliesData = [
      {
        recordId: 'record-a',
        expectedCalculationId: '00000000-0000-4000-8000-00000000000a',
        expectedCalculationVersion: 7,
        workDate: '2026-05-13',
        status: 'late',
        firstInAt: '2026-05-13T09:12:00.000Z',
        lastOutAt: '2026-05-13T18:00:00.000Z',
        workMinutes: 480,
        lateMinutes: 12,
        earlyLeaveMinutes: 0,
        warnings: ['late'],
        state: 'open',
        request: null,
        suggestedRequestType: 'time_correction',
      },
    ]

    app = createAttendanceApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(12)

    const probe = container!.querySelector<HTMLButtonElement>('[data-attendance-result-edit-probe]')
    expect(probe).toBeTruthy()
    probe!.click()
    await flushUi(12)

    expect(
      vi.mocked(apiFetch).mock.calls.some(([url]) => String(url).includes('/api/attendance/settings')),
    ).toBe(true)
    expect(container!.querySelector('[data-attendance-result-edit-modal]')).toBeNull()
    expect(attendanceResultEditPosts).toHaveLength(0)
  })

  it('overview result-edit submit uses the modal snapshot and does not refresh admin deliveries', async () => {
    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array) => {
        bytes.fill(0x11)
        return bytes
      },
    })
    attendanceSettingsData = {
      attendanceResultEditPolicy: {
        enabled: true,
        requireReason: true,
        notifyAffectedEmployee: true,
      },
    }
    attendanceAnomaliesData = [
      {
        recordId: 'record-a',
        expectedCalculationId: '00000000-0000-4000-8000-00000000000a',
        expectedCalculationVersion: 7,
        workDate: '2026-05-13',
        status: 'late',
        firstInAt: '2026-05-13T09:12:00.000Z',
        lastOutAt: '2026-05-13T18:00:00.000Z',
        workMinutes: 480,
        lateMinutes: 12,
        earlyLeaveMinutes: 0,
        warnings: ['late'],
        state: 'open',
        request: null,
        suggestedRequestType: 'time_correction',
      },
    ]

    app = createAttendanceApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(12)

    container!.querySelector<HTMLButtonElement>('[data-attendance-result-edit-probe]')!.click()
    await flushUi(12)
    expect(container!.querySelector('[data-attendance-result-edit-modal]')).toBeTruthy()

    attendanceAnomaliesData = [
      {
        recordId: 'record-b',
        workDate: '2026-05-14',
        status: 'absent',
        firstInAt: null,
        lastOutAt: null,
        workMinutes: 0,
        lateMinutes: 0,
        earlyLeaveMinutes: 0,
        warnings: ['absent'],
        state: 'open',
        request: null,
        suggestedRequestType: 'time_correction',
      },
    ]
    setInput(container!, '[data-attendance-result-edit-reason]', 'corrected from manager review')
    await flushUi(2)
    container!.querySelector<HTMLButtonElement>('[data-attendance-result-edit-submit]')!.click()
    await flushUi(16)

    expect(attendanceResultEditPosts).toHaveLength(1)
    expect(attendanceResultEditPosts[0]).toMatchObject({
      recordId: 'record-a',
      expectedCalculationId: '00000000-0000-4000-8000-00000000000a',
      expectedCalculationVersion: 7,
      targetStatus: 'normal',
      reason: 'corrected from manager review',
      idempotencyKey: expect.any(String),
    })
    expect(attendanceResultEditPosts[0].idempotencyKey).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    )
    expect(attendanceResultEditPosts[0].idempotencyKey).toBe('11111111-1111-4111-9111-111111111111')
    expect(attendanceResultEditPosts[0]).not.toHaveProperty('overrideMetrics')
    expect(
      vi.mocked(apiFetch).mock.calls.some(([url]) => String(url).includes('/api/attendance/notification-deliveries')),
    ).toBe(false)
  })

  it('overview result-edit modal clears when anomalies reload starts', async () => {
    attendanceSettingsData = {
      attendanceResultEditPolicy: {
        enabled: true,
        requireReason: false,
      },
    }
    attendanceAnomaliesData = [
      {
        recordId: 'record-a',
        workDate: '2026-05-13',
        status: 'late',
        firstInAt: '2026-05-13T09:12:00.000Z',
        lastOutAt: '2026-05-13T18:00:00.000Z',
        workMinutes: 480,
        lateMinutes: 12,
        earlyLeaveMinutes: 0,
        warnings: ['late'],
        state: 'open',
        request: null,
        suggestedRequestType: 'time_correction',
      },
    ]

    app = createAttendanceApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(12)

    container!.querySelector<HTMLButtonElement>('[data-attendance-result-edit-probe]')!.click()
    await flushUi(12)
    expect(container!.querySelector('[data-attendance-result-edit-modal]')).toBeTruthy()

    const reloadButton = Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Reload anomalies'))
    expect(reloadButton).toBeTruthy()
    reloadButton!.click()
    await flushUi(2)

    expect(container!.querySelector('[data-attendance-result-edit-modal]')).toBeNull()
  })

  // ===== #3530 batch anomaly resolution =====
  function makeBatchAnomaly(recordId: string, over: Record<string, unknown> = {}) {
    return {
      recordId,
      expectedCalculationId: '00000000-0000-4000-8000-00000000000b',
      expectedCalculationVersion: 7,
      workDate: '2026-05-13',
      status: 'late',
      firstInAt: '2026-05-13T09:12:00.000Z',
      lastOutAt: '2026-05-13T18:00:00.000Z',
      workMinutes: 480,
      lateMinutes: 12,
      earlyLeaveMinutes: 0,
      warnings: ['late'],
      state: 'open',
      request: null,
      suggestedRequestType: 'time_correction',
      ...over,
    }
  }
  async function mountBatchAdmin(
    rows: unknown[],
    settings: Record<string, unknown> = { attendanceResultEditPolicy: { enabled: true, requireReason: false } },
  ) {
    attendanceSettingsData = settings
    attendanceAnomaliesData = rows
    app = createAttendanceApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(12)
    // Probe admin capability through the batch toolbar → checkboxes become enabled.
    container!.querySelector<HTMLButtonElement>('[data-attendance-batch-probe]')!.click()
    await flushUi(12)
  }
  const batchCheckboxes = () =>
    Array.from(container!.querySelectorAll<HTMLInputElement>('[data-attendance-batch-select]'))

  it('#3530 batch: only eligible anomaly rows are selectable', async () => {
    await mountBatchAdmin([
      makeBatchAnomaly('record-a'),
      makeBatchAnomaly('record-pending', { state: 'pending' }),
      makeBatchAnomaly('record-nonedit', { status: 'normal' }),
    ])
    const boxes = batchCheckboxes()
    expect(boxes).toHaveLength(3)
    expect(boxes[0].disabled).toBe(false)
    expect(boxes[1].disabled).toBe(true)
    expect(boxes[2].disabled).toBe(true)
  })

  it('#3530 batch: selecting more than 50 rows disables the batch submit', async () => {
    await mountBatchAdmin(Array.from({ length: 51 }, (_, i) => makeBatchAnomaly(`record-${i}`)))
    for (const box of batchCheckboxes()) box.click()
    await flushUi(3)
    const submit = container!.querySelector<HTMLButtonElement>('[data-attendance-batch-resolve]')!
    expect(submit.disabled).toBe(true)
    expect(container!.querySelector('[data-attendance-batch-disabled-reason]')?.textContent).toContain('at most 50')
  })

  it('#3530 batch: N selected rows produce N POSTs with frozen recordIds + distinct keys, no overrideMetrics', async () => {
    await mountBatchAdmin([makeBatchAnomaly('record-a'), makeBatchAnomaly('record-b'), makeBatchAnomaly('record-c')])
    const boxes = batchCheckboxes()
    boxes[0].click()
    boxes[2].click()
    await flushUi(3)
    container!.querySelector<HTMLButtonElement>('[data-attendance-batch-resolve]')!.click()
    await flushUi(4)
    expect(container!.querySelector('[data-attendance-batch-modal]')).toBeTruthy()
    container!.querySelector<HTMLButtonElement>('[data-attendance-batch-submit]')!.click()
    await flushUi(16)
    expect(attendanceResultEditPosts).toHaveLength(2)
    expect(attendanceResultEditPosts.map(p => p.recordId).sort()).toEqual(['record-a', 'record-c'])
    expect(attendanceResultEditPosts.map(p => p.expectedCalculationVersion)).toEqual([7, 7])
    expect(attendanceResultEditPosts.map(p => p.expectedCalculationId)).toEqual([
      '00000000-0000-4000-8000-00000000000b',
      '00000000-0000-4000-8000-00000000000b',
    ])
    expect(new Set(attendanceResultEditPosts.map(p => p.idempotencyKey)).size).toBe(2)
    for (const post of attendanceResultEditPosts) {
      expect(post.idempotencyKey).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      )
    }
    expect(attendanceResultEditPosts[0]).not.toHaveProperty('overrideMetrics')
  })

  it('#3530 batch: partial failure renders mixed per-row results and never claims full success', async () => {
    attendanceResultEditFailRecordIds = new Set(['record-b'])
    await mountBatchAdmin([makeBatchAnomaly('record-a'), makeBatchAnomaly('record-b')])
    const boxes = batchCheckboxes()
    boxes[0].click()
    boxes[1].click()
    await flushUi(3)
    container!.querySelector<HTMLButtonElement>('[data-attendance-batch-resolve]')!.click()
    await flushUi(4)
    container!.querySelector<HTMLButtonElement>('[data-attendance-batch-submit]')!.click()
    await flushUi(16)
    expect(attendanceResultEditPosts).toHaveLength(2)
    expect(container!.querySelector('[data-attendance-batch-row-state="ok"]')).toBeTruthy()
    expect(container!.querySelector('[data-attendance-batch-row-state="error"]')).toBeTruthy()
    expect(container!.querySelector('[data-attendance-batch-outcome-error]')).toBeTruthy()
  })

  function installResultEditCodeRefusal(byRecordId: Record<string, { code: string; message: string }>) {
    const base = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/anomaly-result-edits')) {
        const body = JSON.parse(String((init as { body?: string } | undefined)?.body || '{}')) as { recordId?: string }
        const refusal = byRecordId[String(body.recordId)]
        if (refusal) {
          return jsonResponse(422, { ok: false, error: { code: refusal.code, message: refusal.message } })
        }
      }
      return base(input, init)
    })
  }

  function resultEditAnomaly(recordId: string) {
    return {
      recordId,
      expectedCalculationId: '00000000-0000-4000-8000-00000000000a',
      expectedCalculationVersion: 7,
      workDate: '2026-05-13',
      status: 'late',
      firstInAt: '2026-05-13T09:12:00.000Z',
      lastOutAt: '2026-05-13T18:00:00.000Z',
      workMinutes: 480,
      lateMinutes: 12,
      earlyLeaveMinutes: 0,
      warnings: ['late'],
      state: 'open',
      request: null,
      suggestedRequestType: 'time_correction',
    }
  }

  it.each(['en', 'zh-CN'])('result edit: the single modal shows the missing-default-rule copy (%s)', async (locale) => {
    const previousLocale = useLocale().locale.value
    useLocale().setLocale(locale)
    try {
      const copy = missingDefaultRuleCopy(locale)
      installResultEditCodeRefusal({
        'record-default-required': { code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED', message: 'PRIVATE_SENTINEL' },
      })
      attendanceSettingsData = { attendanceResultEditPolicy: { enabled: true, requireReason: false } }
      attendanceAnomaliesData = [resultEditAnomaly('record-default-required')]
      app = createAttendanceApp(AttendanceView, { mode: 'overview' })
      app.mount(container!)
      await flushUi(12)
      container!.querySelector<HTMLButtonElement>('[data-attendance-result-edit-probe]')!.click()
      await flushUi(12)
      expect(container!.querySelector('[data-attendance-result-edit-modal]')).toBeTruthy()
      container!.querySelector<HTMLButtonElement>('[data-attendance-result-edit-submit]')!.click()
      await flushUi(16)
      expect(container!.querySelector('[data-attendance-result-edit-error]')?.textContent?.trim()).toBe(copy)
      expect(container!.textContent).not.toContain('PRIVATE_SENTINEL')
    } finally {
      useLocale().setLocale(previousLocale)
    }
  })

  it('result edit: the single modal shows the invalid-zone copy', async () => {
    useLocale().setLocale('en')
    const copy = attendanceTimezoneErrorMessage('ATTENDANCE_TIMEZONE_INVALID_ZONE', (en, _zh) => en)
    if (!copy) throw new Error('expected fixed copy for ATTENDANCE_TIMEZONE_INVALID_ZONE')
    installResultEditCodeRefusal({
      'record-invalid-zone': { code: 'ATTENDANCE_TIMEZONE_INVALID_ZONE', message: 'PRIVATE_SENTINEL' },
    })
    attendanceSettingsData = { attendanceResultEditPolicy: { enabled: true, requireReason: false } }
    attendanceAnomaliesData = [resultEditAnomaly('record-invalid-zone')]
    app = createAttendanceApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(12)
    container!.querySelector<HTMLButtonElement>('[data-attendance-result-edit-probe]')!.click()
    await flushUi(12)
    expect(container!.querySelector('[data-attendance-result-edit-modal]')).toBeTruthy()
    container!.querySelector<HTMLButtonElement>('[data-attendance-result-edit-submit]')!.click()
    await flushUi(16)
    expect(container!.querySelector('[data-attendance-result-edit-error]')?.textContent?.trim()).toBe(copy)
    expect(container!.textContent).not.toContain('PRIVATE_SENTINEL')
  })

  it('result edit: an unknown code still shows today\'s message fallback', async () => {
    useLocale().setLocale('en')
    installResultEditCodeRefusal({
      'record-unknown': { code: 'RESULT_EDIT_UNKNOWN', message: 'today-fallback-text' },
    })
    attendanceSettingsData = { attendanceResultEditPolicy: { enabled: true, requireReason: false } }
    attendanceAnomaliesData = [resultEditAnomaly('record-unknown')]
    app = createAttendanceApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(12)
    container!.querySelector<HTMLButtonElement>('[data-attendance-result-edit-probe]')!.click()
    await flushUi(12)
    container!.querySelector<HTMLButtonElement>('[data-attendance-result-edit-submit]')!.click()
    await flushUi(16)
    expect(container!.querySelector('[data-attendance-result-edit-error]')?.textContent?.trim()).toBe('today-fallback-text')
    expect(container!.textContent).not.toContain(missingDefaultRuleCopy('en'))
  })

  it('result edit: a batch row shows the missing-default-rule copy and an unknown code keeps today\'s message', async () => {
    useLocale().setLocale('en')
    const copy = missingDefaultRuleCopy('en')
    installResultEditCodeRefusal({
      'record-default-required': { code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED', message: 'PRIVATE_SENTINEL' },
      'record-unknown': { code: 'RESULT_EDIT_UNKNOWN', message: 'today-fallback-text' },
    })
    await mountBatchAdmin([
      makeBatchAnomaly('record-default-required'),
      makeBatchAnomaly('record-unknown'),
    ])
    const boxes = batchCheckboxes()
    boxes[0].click()
    boxes[1].click()
    await flushUi(3)
    container!.querySelector<HTMLButtonElement>('[data-attendance-batch-resolve]')!.click()
    await flushUi(4)
    container!.querySelector<HTMLButtonElement>('[data-attendance-batch-submit]')!.click()
    await flushUi(16)
    const errors = Array.from(container!.querySelectorAll('[data-attendance-batch-row-state="error"]'))
      .map(node => node.textContent?.trim() ?? '')
    expect(errors).toEqual(expect.arrayContaining([copy, 'today-fallback-text']))
    expect(container!.textContent).not.toContain('PRIVATE_SENTINEL')
  })

  it('result edit: a batch row shows the invalid-zone copy', async () => {
    useLocale().setLocale('en')
    const copy = attendanceTimezoneErrorMessage('ATTENDANCE_TIMEZONE_INVALID_ZONE', (en, _zh) => en)
    if (!copy) throw new Error('expected fixed copy for ATTENDANCE_TIMEZONE_INVALID_ZONE')
    installResultEditCodeRefusal({
      'record-invalid-zone': { code: 'ATTENDANCE_TIMEZONE_INVALID_ZONE', message: 'PRIVATE_SENTINEL' },
    })
    await mountBatchAdmin([makeBatchAnomaly('record-invalid-zone')])
    batchCheckboxes()[0].click()
    await flushUi(3)
    container!.querySelector<HTMLButtonElement>('[data-attendance-batch-resolve]')!.click()
    await flushUi(4)
    container!.querySelector<HTMLButtonElement>('[data-attendance-batch-submit]')!.click()
    await flushUi(16)
    const errors = Array.from(container!.querySelectorAll('[data-attendance-batch-row-state="error"]'))
      .map(node => node.textContent?.trim() ?? '')
    expect(errors).toEqual([copy])
    expect(container!.textContent).not.toContain('PRIVATE_SENTINEL')
  })

  it('#3530 batch: selection + modal clear when anomalies reload (stale-state gate)', async () => {
    await mountBatchAdmin([makeBatchAnomaly('record-a'), makeBatchAnomaly('record-b')])
    batchCheckboxes()[0].click()
    await flushUi(3)
    container!.querySelector<HTMLButtonElement>('[data-attendance-batch-resolve]')!.click()
    await flushUi(4)
    expect(container!.querySelector('[data-attendance-batch-modal]')).toBeTruthy()
    const reloadButton = Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Reload anomalies'))
    reloadButton!.click()
    await flushUi(4)
    expect(container!.querySelector('[data-attendance-batch-modal]')).toBeNull()
    expect(container!.querySelector('[data-attendance-batch-selected-count]')?.textContent).toContain('0')
  })

  it('#3531 owed-punch filter defaults to all anomalies without sending a filter', async () => {
    attendanceAnomaliesData = [makeBatchAnomaly('record-a')]

    app = createAttendanceApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(12)

    const anomalyUrls = vi.mocked(apiFetch).mock.calls
      .map(call => String(call[0]))
      .filter(url => url.includes('/api/attendance/anomalies'))
    expect(anomalyUrls.length).toBeGreaterThan(0)
    expect(anomalyUrls.every(url => !url.includes('filter='))).toBe(true)
    expect(container!.querySelector('[data-attendance-anomaly-filter-value="all"]')?.className).toContain('attendance__filter-pill--active')
  })

  it('#3531 owed-punch filter clears stale rows while loading and preserves pending request chips', async () => {
    attendanceAnomaliesData = [makeBatchAnomaly('record-late')]

    app = createAttendanceApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(12)

    expect(container!.querySelectorAll('[data-attendance-batch-select]')).toHaveLength(1)

    let resolveOwed!: (response: Response) => void
    attendanceAnomaliesResponseQueue.push(() => new Promise<Response>((resolve) => { resolveOwed = resolve }))
    container!.querySelector<HTMLButtonElement>('[data-attendance-anomaly-filter-value="owed_punch"]')!.click()
    await flushUi(2)

    const anomalyUrls = vi.mocked(apiFetch).mock.calls
      .map(call => String(call[0]))
      .filter(url => url.includes('/api/attendance/anomalies'))
    expect(anomalyUrls.some(url => url.includes('filter=owed_punch'))).toBe(true)
    expect(container!.querySelectorAll('[data-attendance-batch-select]')).toHaveLength(0)
    expect(container!.textContent).toContain('Loading anomalies')

    resolveOwed(jsonResponse(200, {
      ok: true,
      data: {
        items: [
          makeBatchAnomaly('record-owed', {
            status: 'partial',
            firstInAt: null,
            lastOutAt: '2026-05-13T18:00:00.000Z',
            owedPunch: true,
            missingSide: 'check_in',
            owedPunchReason: 'partial_missing_check_in',
            state: 'pending',
            request: { id: 'request-owed', status: 'pending', requestType: 'missed_check_in' },
            suggestedRequestType: 'missed_check_in',
          }),
        ],
        total: 1,
        page: 1,
        pageSize: 50,
      },
    }))
    await flushUi(12)

    expect(container!.querySelectorAll('[data-attendance-batch-select]')).toHaveLength(1)
    expect(container!.textContent).toContain('Pending')
    expect(
      vi.mocked(apiFetch).mock.calls.some(([url]) => String(url).includes('/api/attendance/manual-missed-punch-reminders/enqueue')),
    ).toBe(false)
    expect(
      vi.mocked(apiFetch).mock.calls.some(([url]) => String(url).includes('/api/attendance/notification-deliveries')),
    ).toBe(false)
  })

  it('overview self-service — the annual leave card reads the token-locked /me balance (no userId param)', async () => {
    vi.mocked(apiFetch).mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/attendance/leave-balances/me')) {
        return jsonResponse(200, { ok: true, data: { userId: 'self', summary: { leaveTypeCode: 'annual', grantedMinutes: 2400, remainingMinutes: 1800, exhaustedMinutes: 600, expiredMinutes: 0 }, activeLots: [], recentEvents: [], eventLimit: 50 } })
      }
      return emptyAttendanceResponse()
    })
    app = createAttendanceApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(10)
    const card = container!.querySelector('[data-selfservice-card="annual-balance"]')
    expect(card).toBeTruthy()
    expect(card!.querySelector('[data-annual-self-balance]')?.textContent).toContain('3 days 6h') // remaining 1800 min → 3d 6h
    // the request hits the token-locked /me endpoint and carries NO userId param (self-service, server-forced subject)
    const meCall = vi.mocked(apiFetch).mock.calls.map(c => String(c[0])).find(u => u.includes('/leave-balances/me'))
    expect(meCall).toBeTruthy()
    expect(meCall).not.toContain('userId=')
  })

  it('W3/4353 admin-forbidden: a 403 admin surface shows the permission notice and never renders the task home (charter §7)', async () => {
    const defaultImpl = vi.mocked(apiFetch).getMockImplementation()
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance') || url.includes('/api/admin') || url.includes('/api/permissions')) {
        return jsonResponse(403, { ok: false, error: { code: 'FORBIDDEN', message: 'forbidden' } })
      }
      if (!defaultImpl) return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
      return defaultImpl(input, init)
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(32)

    expect(container!.textContent).toContain('Admin permissions required to manage attendance settings.')
    expect(container!.querySelector('[data-admin-task-home]')).toBeNull()
    expect(container!.querySelector('[data-admin-task-action]')).toBeNull()
  })

  it('W3/4353 wiring: the management-home return control is gone and the open section stays put', async () => {
    const onClearSection = vi.fn()
    app = createAttendanceApp(AttendanceAdminCenter, {
      initialSectionId: 'attendance-admin-groups',
      onClearSection,
    })
    app.mount(container!)
    await flushUi(16)

    const homeContext = container!.querySelector('[data-admin-home-context]') as HTMLElement
    expect(homeContext).toBeTruthy()
    expect(homeContext.style.display).toBe('none')
    expect(container!.querySelector('[data-admin-task-home-return]')).toBeNull()
    const returnHome = [...container!.querySelectorAll('button')].find(b => (b.textContent || '').includes('Management home'))
    expect(returnHome).toBeUndefined()
    expect(onClearSection).not.toHaveBeenCalled()
    expect(homeContext.style.display).toBe('none')
  })

  it('admin notification deliveries — reminds selected owed-punch candidates with an authoritative confirm snapshot', async () => {
    const candidateCalls: string[] = []
    const enqueueCalls: Array<{ url: string; body: Record<string, unknown> }> = []
    let enqueueStatus = 202
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/api/attendance/manual-missed-punch-reminders/candidates')) {
        candidateCalls.push(url)
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                recordId: '00000000-0000-4000-8000-000000000abc',
                userId: 'worker-1',
                workDate: '2026-06-10',
                status: 'absent',
                missingSide: 'both',
                selectedByDefault: true,
                pendingRequest: null,
                latestRequest: null,
              },
              {
                recordId: '00000000-0000-4000-8000-000000000def',
                userId: 'worker-2',
                workDate: '2026-06-11',
                status: 'partial',
                missingSide: 'check_in',
                selectedByDefault: false,
                pendingRequest: { id: 'request-pending', status: 'pending', requestType: 'missed_check_in' },
                latestRequest: { id: 'request-pending', status: 'pending', requestType: 'missed_check_in' },
              },
            ],
            total: 2,
            page: 1,
            pageSize: 50,
          },
        })
      }
      if (url.includes('/api/attendance/manual-missed-punch-reminders/enqueue')) {
        const body = JSON.parse(String((init as RequestInit | undefined)?.body ?? '{}')) as Record<string, unknown>
        enqueueCalls.push({ url, body })
        if (enqueueStatus >= 400) {
          return jsonResponse(enqueueStatus, { ok: false, error: { code: 'MISSED_PUNCH_REMINDER_CANDIDATE_STALE', message: 'candidate stale' } })
        }
        return jsonResponse(202, {
          ok: true,
          data: {
            channel: 'dingtalk_work_notification',
            created: 1,
            existing: 0,
            deliveries: [{ id: 'delivery-1', status: 'pending' }],
          },
        })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const nav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-notification-deliveries"]')
    expect(nav).toBeTruthy()
    nav!.click()
    await flushUi(4)
    const section = container!.querySelector<HTMLElement>('#attendance-admin-notification-deliveries')
    expect(section).toBeTruthy()

    section!.querySelector<HTMLButtonElement>('[data-missed-punch-reminder-load]')!.click()
    await flushUi(8)

    expect(candidateCalls).toHaveLength(1)
    expect(candidateCalls[0]).toContain('pageSize=50')
    expect(section!.textContent).toContain('2026-06-10')
    expect(section!.textContent).toContain('2026-06-11')

    const rowCheckboxes = section!.querySelectorAll<HTMLInputElement>('[data-missed-punch-reminder-row]')
    expect(rowCheckboxes).toHaveLength(2)
    expect(rowCheckboxes[0]!.checked).toBe(true)
    expect(rowCheckboxes[1]!.checked).toBe(false)

    setInput(section!, '[data-missed-punch-reminder-message]', 'snapshot message')
    const openConfirm = section!.querySelector<HTMLButtonElement>('[data-missed-punch-reminder-open-confirm]')
    expect(openConfirm).toBeTruthy()
    openConfirm!.click()
    await flushUi(2)
    expect(section!.querySelector('[data-missed-punch-reminder-confirm]')).toBeTruthy()

    setInput(section!, '[data-missed-punch-reminder-message]', 'edited after confirm')
    section!.querySelector<HTMLButtonElement>('[data-missed-punch-reminder-submit]')!.click()
    await flushUi(8)

    expect(enqueueCalls).toHaveLength(1)
    expect(enqueueCalls[0]!.url).toContain('/api/attendance/manual-missed-punch-reminders/enqueue')
    expect(enqueueCalls[0]!.body).toEqual({
      recordIds: ['00000000-0000-4000-8000-000000000abc'],
      message: 'snapshot message',
      idempotencyKey: expect.any(String),
    })
    expect(enqueueCalls[0]!.body).not.toHaveProperty('orgId')
    expect(section!.querySelector('[data-missed-punch-reminder-result]')?.textContent).toContain('Created')

    enqueueStatus = 409
    const retryRow = section!.querySelector<HTMLInputElement>('[data-missed-punch-reminder-row]')
    expect(retryRow).toBeTruthy()
    retryRow!.checked = true
    retryRow!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)
    setInput(section!, '[data-missed-punch-reminder-message]', 'second snapshot')
    openConfirm!.click()
    await flushUi(2)
    section!.querySelector<HTMLButtonElement>('[data-missed-punch-reminder-submit]')!.click()
    await flushUi(8)

    expect(enqueueCalls).toHaveLength(2)
    expect(section!.querySelector('[data-missed-punch-reminder-result]')).toBeNull()
    expect(section!.querySelector('[data-missed-punch-reminder-error]')?.textContent).toContain('candidate stale')
  })

  it.each([
    { type: 'shift_swap', label: 'Shift-swap request', name: 'Shift swap approval' },
    { type: 'business_trip', label: 'Business trip request', name: 'Business trip approval' },
  ])('exposes $type as an approval-flow type and saves it through the admin form', async ({ type, label, name: flowName }) => {
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const name = container!.querySelector<HTMLInputElement>('#attendance-approval-name')
    const requestType = container!.querySelector<HTMLSelectElement>('#attendance-approval-type')
    expect(name).toBeTruthy()
    expect(requestType).toBeTruthy()
    const typeValues = Array.from(requestType!.options).map(option => option.value)
    expect(typeValues).toContain(type)
    expect(typeValues).not.toContain('unsupported_request_type')
    expect(Array.from(requestType!.options).find(option => option.value === type)?.textContent).toBe(label)
    if (type === 'business_trip') {
      useLocale().setLocale('zh-CN')
      await flushUi(2)
      expect(Array.from(requestType!.options).find(option => option.value === type)?.textContent).toBe('出差申请')
      useLocale().setLocale('en')
      await flushUi(2)
    }
    // A1 wire-level fix: the dropdown must now expose every backend REQUEST_TYPE,
    // including the two that were missing (outdoor_punch / schedule_dispatch).
    expect(typeValues).toContain('outdoor_punch')
    expect(typeValues).toContain('schedule_dispatch')
    // A1 structured editor + preview replace the raw JSON textarea.
    expect(container!.querySelector('[data-testid="attendance-approval-steps-editor"]')).toBeTruthy()
    expect(container!.querySelector('[data-testid="attendance-approval-steps-preview"]')).toBeTruthy()
    expect(container!.querySelector('#attendance-approval-steps')).toBeNull()

    name!.value = flowName
    name!.dispatchEvent(new Event('input', { bubbles: true }))
    requestType!.value = type
    requestType!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const createFlow = Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => (button.textContent || '').includes('Create flow'))
    expect(createFlow).toBeTruthy()
    createFlow!.click()
    await flushUi(6)

    const postCall = vi.mocked(apiFetch).mock.calls.find(([url, init]) =>
      String(url) === '/api/attendance/approval-flows'
      && String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase() === 'POST',
    )
    expect(postCall).toBeTruthy()
    expect(JSON.parse(String((postCall![1] as RequestInit | undefined)?.body || '{}'))).toEqual({
      name: flowName,
      requestType: type,
      steps: [],
      isActive: true,
    })
  })

  it('renders scheduler scopes as a read-only registry under scheduling admin', async () => {
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)

    const scopesNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-scheduler-scopes"]')
    expect(scopesNav).toBeTruthy()
    scopesNav!.click()
    await flushUi(4)

    const section = container!.querySelector<HTMLElement>('#attendance-admin-scheduler-scopes')
    expect(section).toBeTruthy()
    expect(window.getComputedStyle(section!).display).not.toBe('none')
    // The intent banner must ship — it keeps partial enforcement and deferred surfaces honest.
    const schedulerScopeIntentText = section!.querySelector('[data-attendance-scheduler-scopes-intent]')?.textContent || ''
    expect(schedulerScopeIntentText).toContain('selected runtime paths')
    expect(schedulerScopeIntentText).toContain('Async import jobs')
    // The mocked scope row renders by subjectRef (real wire render, not a vacuous mount).
    expect(section!.querySelector('[data-attendance-scheduler-scopes-list]')?.textContent || '').toContain('Alice')
    // Request the full first page so the registry is not silently capped at the backend default (no-silent-caps).
    const scopeCall = vi.mocked(apiFetch).mock.calls.map(call => String(call[0])).find(url => url.includes('/api/attendance/scheduler-scopes'))
    expect(scopeCall).toBeTruthy()
    expect(scopeCall).toContain('page=1')
    expect(scopeCall).toContain('pageSize=200')
  })

  it('flags truncation when scheduler scopes exceed the fetched page (no silent caps)', async () => {
    vi.mocked(apiFetch).mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/attendance/scheduler-scopes')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 's1',
                subjectType: 'user',
                subjectRef: 'Alice',
                actions: ['view'],
                scope: { scheduleGroupIds: [], attendanceGroupIds: [], userIds: ['u1'], departments: [], roles: [], roleTags: [] },
                isActive: true,
              },
            ],
            total: 250,
            page: 1,
            pageSize: 200,
          },
        })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)

    const scopesNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-scheduler-scopes"]')
    scopesNav!.click()
    await flushUi(4)

    const hint = container!.querySelector('[data-attendance-scheduler-scopes-truncated]')
    expect(hint).toBeTruthy()
    expect(hint?.textContent || '').toContain('250')
  })

  it('clears a prior annual-leave balance when a new query fails (no stale balance from another user)', async () => {
    window.localStorage.setItem('tenantId', 'default')
    vi.mocked(apiFetch).mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/attendance-admin/users/search')) {
        if (url.includes('q=userA')) return userSearchResponse([{ id: 'userA', name: '备料一线测试账号' }])
        if (url.includes('q=userB')) return userSearchResponse([{ id: 'userB' }])
        return userSearchResponse([])
      }
      if (url.includes('/api/attendance/leave-balances')) {
        if (url.includes('userId=userA')) {
          return jsonResponse(200, {
            ok: true,
            data: {
              userId: 'userA',
              summary: { leaveTypeCode: 'annual', grantedMinutes: 4800, remainingMinutes: 3000, exhaustedMinutes: 1800, expiredMinutes: 0 },
              activeLots: [],
              recentEvents: [],
              eventLimit: 50,
            },
          })
        }
        // userB → failure
        return jsonResponse(500, { ok: false, error: { code: 'INTERNAL_ERROR', message: 'boom' } })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)

    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-annual-leave-balance"]')!.click()
    await flushUi(4)
    const section = container!.querySelector<HTMLElement>('#attendance-admin-annual-leave-balance')
    expect(section).toBeTruthy()
    // A6 / GATE-5097 P2-1: swapped for AttendanceUserPickerField; drive it for real via
    // loadUserIntoPicker (search -> mocked endpoint -> real <option> -> select), not a fabricated
    // option, so a defect in that path (e.g. a 403) fails here instead of passing silently.
    const loadBtn = section!.querySelector<HTMLButtonElement>('.attendance__admin-actions button')
    expect(section!.querySelector('#attendance-annual-balance-user')).toBeTruthy()
    expect(loadBtn).toBeTruthy()

    // (A) query userA → success → A's balance renders, tied to userA.
    await loadUserIntoPicker(section!, '#attendance-annual-balance-user', 'userA')
    await flushUi(2)
    loadBtn!.click()
    await flushUi(4)
    const shown = section!.querySelector('.attendance__annual-balance')
    expect(shown).toBeTruthy()
    expect(shown?.textContent || '').toContain('备料一线测试账号')
    expect(shown?.textContent || '').toContain('userA')

    // (B) query userB → failure → A's balance MUST disappear (cleared up front; the view renders on v-if).
    await loadUserIntoPicker(section!, '#attendance-annual-balance-user', 'userB')
    await flushUi(2)
    loadBtn!.click()
    await flushUi(4)
    expect(section!.querySelector('.attendance__annual-balance')).toBeNull()
  })

  it('GATE-5097 P1-1/P2-1: a delegated attendance admin (attendance:admin, not platform admin) can still search and select a user for the annual-leave-balance picker', async () => {
    window.localStorage.setItem('tenantId', 'default')
    vi.mocked(apiFetch).mockImplementation(async (input) => {
      const url = String(input)
      // The picker is wired to the attendance-scoped search route, not the platform-admin one —
      // if this regresses back to /api/admin/users, this mock returns nothing for it and the
      // loadUserIntoPicker assertion below fails on a missing real <option>.
      if (url.includes('/api/admin/users')) {
        return jsonResponse(403, { ok: false, error: { code: 'FORBIDDEN', message: 'Admin permissions required' } })
      }
      if (url.includes('/api/attendance-admin/users/search')) {
        return userSearchResponse([{ id: 'delegated-target-user', email: 'delegated-target@uiwalk.local' }])
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)

    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-annual-leave-balance"]')!.click()
    await flushUi(4)
    const section = container!.querySelector<HTMLElement>('#attendance-admin-annual-leave-balance')
    expect(section).toBeTruthy()

    // GATE-5097 P2-4: this used to also assert that /api/admin/users WAS called (i.e. that the
    // other pre-existing AttendanceUserPickerField sites on the same page — all 34 admin sections
    // mount simultaneously via v-show, not v-if — are still on the unfixed default endpoint).
    // That encoded "the follow-up hasn't happened yet" as a passing precondition: applying this
    // PR's own prescribed follow-up (adding the endpoint override to those sites too) turned it
    // into a false assertion and failed this test for an unrelated reason. Removed — the
    // load-bearing proof that THIS section's picker works is the real-<option> assertion inside
    // loadUserIntoPicker() below plus the attendance-scoped-only assertion at the end of this test.
    await loadUserIntoPicker(section!, '#attendance-annual-balance-user', 'delegated-target-user')
    const select = section!.querySelector<HTMLSelectElement>('#attendance-annual-balance-user')?.closest('.attendance__field')?.querySelector('select')
    expect(select?.value).toBe('delegated-target-user')
    expect(section!.querySelector('.attendance__field-hint--error')).toBeNull()

    // The annual-balance search itself never went through the platform-admin-only route.
    const annualBalanceSearchCalls = vi.mocked(apiFetch).mock.calls
      .map(([requested]) => String(requested))
      .filter((requested) => requested.includes('/api/attendance-admin/users/search'))
    expect(annualBalanceSearchCalls.length).toBeGreaterThan(0)
  })

  it('GATE-5097 P2-1: a 403 from the picker\'s search endpoint surfaces a visible error, never a silently empty picker', async () => {
    window.localStorage.setItem('tenantId', 'default')
    vi.mocked(apiFetch).mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/attendance-admin/users/search')) {
        return jsonResponse(403, { ok: false, error: { code: 'FORBIDDEN', message: 'Admin permissions required' } })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)

    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-annual-leave-balance"]')!.click()
    await flushUi(4)
    const section = container!.querySelector<HTMLElement>('#attendance-admin-annual-leave-balance')
    expect(section).toBeTruthy()

    const searchInput = section!.querySelector<HTMLInputElement>('#attendance-annual-balance-user')
    expect(searchInput).toBeTruthy()
    const field = searchInput!.closest('.attendance__field')
    const searchButton = field!.querySelector<HTMLButtonElement>('.attendance__user-picker-controls button')
    expect(searchButton).toBeTruthy()
    searchInput!.value = 'anyone'
    searchInput!.dispatchEvent(new Event('input'))
    searchButton!.click()
    await flushUi(4)

    const select = field!.querySelector<HTMLSelectElement>('select')
    // Only the placeholder "Select user" option remains — no real results, and (unlike the old
    // selectUserPicker helper) nothing fabricated to paper over the failure.
    expect(Array.from(select!.options).map((option) => option.value)).toEqual([''])
    const errorHint = field!.querySelector('.attendance__field-hint--error')
    expect(errorHint).toBeTruthy()
    expect(errorHint!.textContent).toContain('Admin permissions required')
  })

  it('annual-leave policy: hydrates from first-screen settings; first save (no Reload) keeps the real policy; blocks malformed ladder', async () => {
    let savedPayload: any = null
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/api/attendance/settings') && (init?.method ?? 'GET') === 'PUT') {
        savedPayload = JSON.parse(String(init!.body))
        return jsonResponse(200, { ok: true, data: {} })
      }
      if (url.includes('/api/attendance/settings')) {
        return jsonResponse(200, {
          ok: true,
          data: { annualLeavePolicy: { enabled: true, tenureMode: 'cumulative_service', standardDayMinutes: 480, tiers: [{ minYears: 1, maxYears: null, days: 5 }], carryover: { enabled: true }, timezone: 'Asia/Shanghai' } },
        })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8) // loadSettings() on admin init must hydrate the policy form (no manual Reload)

    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-annual-leave-policy"]')!.click()
    await flushUi(4)
    const section = container!.querySelector<HTMLElement>('#attendance-admin-annual-leave-policy')
    expect(section).toBeTruthy()
    useLocale().setLocale('en')
    const help = section!.querySelector('[data-attendance-help="annual-policy"]')?.textContent ?? ''
    expect(help).toContain('Attendance help')
    expect(help).toContain('a zero offset (+00:00)')
    expect(help).not.toMatch(/utc|gmt/i)
    expect(section!.textContent).toContain('ATTENDANCE_SCHEDULER_ENABLED')
    const tzInput = section!.querySelector<HTMLInputElement>('#attendance-annual-policy-tz')!
    expect(tzInput.getAttribute('data-attendance-timezone-value')).toBe('Asia/Shanghai') // hydrated on first screen via loadSettings, NOT a Reload click
    const saveBtn = Array.from(section!.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('Save policy'))!

    // FIRST save WITHOUT ever clicking Reload → must PUT the real (hydrated) policy, never the local defaults.
    saveBtn.click()
    await flushUi(4)
    expect(savedPayload?.annualLeavePolicy?.enabled).toBe(true)
    expect(savedPayload?.annualLeavePolicy?.timezone).toBe('Asia/Shanghai')
    expect(savedPayload?.annualLeavePolicy?.carryover?.enabled).toBe(true)
    expect(savedPayload?.annualLeavePolicy?.tiers).toEqual([{ minYears: 1, maxYears: null, days: 5 }])

    // enabled + empty timezone → blocked client-side (no PUT).
    savedPayload = null
    tzInput.value = ''
    tzInput.dispatchEvent(new Event('change'))
    await flushUi(2)
    saveBtn.click()
    await flushUi(4)
    expect(savedPayload).toBeNull()

    // restore timezone but make the ladder malformed (a closed last band) → blocked client-side, surfacing what the
    // backend would otherwise silently revert to the statutory preset with a 200 "saved".
    tzInput.value = 'Asia/Shanghai'
    tzInput.dispatchEvent(new Event('change'))
    const maxYearsInput = section!.querySelector<HTMLInputElement>('tbody tr td:nth-child(2) input')!
    maxYearsInput.value = '10'
    maxYearsInput.dispatchEvent(new Event('input'))
    await flushUi(2)
    saveBtn.click()
    await flushUi(4)
    expect(savedPayload).toBeNull()
  })

  it('annual-leave policy: an explicit empty tier ladder round-trips (not reverted to the default ladder)', async () => {
    let savedPayload: any = null
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/api/attendance/settings') && (init?.method ?? 'GET') === 'PUT') {
        savedPayload = JSON.parse(String(init!.body))
        return jsonResponse(200, { ok: true, data: {} })
      }
      if (url.includes('/api/attendance/settings')) {
        return jsonResponse(200, {
          ok: true,
          data: { annualLeavePolicy: { enabled: false, tenureMode: 'cumulative_service', standardDayMinutes: 480, tiers: [], carryover: { enabled: false }, timezone: null } },
        })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)

    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-annual-leave-policy"]')!.click()
    await flushUi(4)
    const section = container!.querySelector<HTMLElement>('#attendance-admin-annual-leave-policy')!
    // the explicit empty ladder must hydrate as [] (no tier rows), NOT fall back to the 3-band default.
    expect(section.querySelectorAll('tbody tr').length).toBe(0)
    const saveBtn = Array.from(section.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('Save policy'))!

    // save (disabled engine, no edits) → PUT must keep tiers: [], not re-inject defaults.
    saveBtn.click()
    await flushUi(4)
    expect(savedPayload?.annualLeavePolicy?.tiers).toEqual([])
  })

  // S3 scheduler trigger switch (design-lock attendance-annual-leave-accrual-scheduler-s3-design-lock-20260710 §G7).
  it('annual-leave policy: scheduledTrigger.enabled hydrates from settings and round-trips both directions on save', async () => {
    let savedPayload: any = null
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/api/attendance/settings') && (init?.method ?? 'GET') === 'PUT') {
        savedPayload = JSON.parse(String(init!.body))
        return jsonResponse(200, { ok: true, data: {} })
      }
      if (url.includes('/api/attendance/settings')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            annualLeavePolicy: {
              enabled: true, tenureMode: 'cumulative_service', standardDayMinutes: 480,
              tiers: [{ minYears: 1, maxYears: null, days: 5 }], carryover: { enabled: false },
              timezone: 'Asia/Shanghai', scheduledTrigger: { enabled: true },
            },
          },
        })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)

    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-annual-leave-policy"]')!.click()
    await flushUi(4)
    const section = container!.querySelector<HTMLElement>('#attendance-admin-annual-leave-policy')!
    const toggle = section.querySelector<HTMLInputElement>('[data-annual-policy="scheduled-trigger"]')!
    expect(toggle.checked).toBe(true) // hydrated from settings, not the local `false` default
    const saveBtn = Array.from(section.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('Save policy'))!

    saveBtn.click()
    await flushUi(4)
    expect(savedPayload?.annualLeavePolicy?.scheduledTrigger).toEqual({ enabled: true })

    // toggling off and saving again round-trips false too (not stuck sticky-true).
    toggle.checked = false
    toggle.dispatchEvent(new Event('change'))
    await flushUi(2)
    saveBtn.click()
    await flushUi(4)
    expect(savedPayload?.annualLeavePolicy?.scheduledTrigger).toEqual({ enabled: false })
  })

  // ===== L5c admin operations =====
  const enabledPolicySettings = () => jsonResponse(200, {
    ok: true,
    data: { annualLeavePolicy: { enabled: true, tenureMode: 'cumulative_service', standardDayMinutes: 480, tiers: [{ minYears: 1, maxYears: null, days: 5 }], carryover: { enabled: false }, timezone: 'Asia/Shanghai' } },
  })
  const openOpsSection = async () => {
    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-annual-leave-operations"]')!.click()
    await flushUi(4)
    return container!.querySelector<HTMLElement>('#attendance-admin-annual-leave-operations')!
  }

  it('annual operations — manual adjustment: preview, in-DOM confirm, POST with idempotency key, result shows id', async () => {
    let adjustBody: any = null
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/api/attendance/annual-leave-manual-adjustment')) {
        adjustBody = JSON.parse(String(init!.body))
        return jsonResponse(200, { ok: true, data: { id: 'adj-1', delta: 240, applied: true, alreadyApplied: false } })
      }
      if (url.includes('/api/attendance/leave-balances')) {
        return jsonResponse(200, { ok: true, data: { userId: 'u1', summary: { grantedMinutes: 1000, remainingMinutes: 1000, exhaustedMinutes: 0, expiredMinutes: 0 }, activeLots: [], recentEvents: [], eventLimit: 50 } })
      }
      if (url.includes('/api/attendance/settings')) return enabledPolicySettings()
      return emptyAttendanceResponse()
    })
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    const section = await openOpsSection()
    const card = section.querySelector<HTMLElement>('[data-annual-ops-card="adjust"]')!
    const inputs = card.querySelectorAll<HTMLInputElement>('input')
    inputs[0].value = '没有此人'
    inputs[0].dispatchEvent(new Event('input'))
    await flushUi(6)
    expect(card.querySelector('[data-annual-ops-adjust-person-menu] [data-attendance-search-empty]')?.textContent).toContain('No matches')
    inputs[0].value = ''
    inputs[0].dispatchEvent(new Event('input'))
    await flushUi(2)
    expect(card.querySelector('[data-attendance-search-empty]')).toBeNull()
    inputs[0].value = 'u1'; inputs[0].dispatchEvent(new Event('input'))
    inputs[1].value = '240'; inputs[1].dispatchEvent(new Event('input'))
    inputs[2].value = 'comp grant'; inputs[2].dispatchEvent(new Event('input'))
    await flushUi(2)
    Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('Adjust balance'))!.click()
    await flushUi(2)
    expect(section.querySelector('[data-annual-ops-confirm]')).toBeTruthy() // in-DOM confirm, not window.confirm
    section.querySelector<HTMLButtonElement>('[data-annual-ops-confirm-submit]')!.click()
    await flushUi(4)
    expect(adjustBody?.userId).toBe('u1')
    expect(adjustBody?.deltaMinutes).toBe(240)
    expect(adjustBody?.reason).toBe('comp grant')
    expect(typeof adjustBody?.idempotencyKey).toBe('string')
    expect(adjustBody.idempotencyKey.length).toBeGreaterThan(0)
    expect(card.querySelector('[data-annual-ops-result-adjust]')?.textContent).toContain('adj-1')
  })

  it('annual operations — expiry backfill: dry-run renders the code→count table, commit sends dryRun:false', async () => {
    const bodies: any[] = []
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/api/attendance/annual-leave-expiry-backfill')) {
        const b = JSON.parse(String(init!.body)); bodies.push(b)
        return jsonResponse(200, { ok: true, data: { scanned: 10, updated: 7, skipped: 3, dryRun: b.dryRun, reasons: { ALREADY_SET: 2, NON_ACCRUAL_SOURCE: 1 } } })
      }
      if (url.includes('/api/attendance/settings')) return enabledPolicySettings()
      return emptyAttendanceResponse()
    })
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    const section = await openOpsSection()
    const card = section.querySelector<HTMLElement>('[data-annual-ops-card="backfill"]')!
    Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('Dry-run'))!.click()
    await flushUi(4)
    const result = card.querySelector('[data-annual-ops-result-backfill]')
    expect(result?.textContent).toContain('ALREADY_SET')
    expect(result?.textContent).toContain('NON_ACCRUAL_SOURCE') // reasons rendered as a code→count table (object, not array)
    expect(bodies[0].dryRun).toBe(true)
    Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('Commit backfill'))!.click()
    await flushUi(2)
    section.querySelector<HTMLButtonElement>('[data-annual-ops-confirm-submit]')!.click()
    await flushUi(4)
    expect(bodies[1].dryRun).toBe(false)
  })

  it('annual operations — accrual run: an off-year period requires the extra confirm before committing', async () => {
    const bodies: any[] = []
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/api/attendance/annual-leave-accrual/run')) {
        const b = JSON.parse(String(init!.body)); bodies.push(b)
        return jsonResponse(200, { ok: true, data: { runId: 'run-1', periodKey: `annual:${b.period}`, asOf: '2026-01-01', dryRun: b.dryRun, granted: 3, skipped: 1, grantedMinutes: 7200, lotsCreated: b.dryRun ? 0 : 3, alreadyGranted: 0, skipReasons: { NOT_YET_HIRED: 1 } } })
      }
      if (url.includes('/api/attendance/settings')) return enabledPolicySettings()
      return emptyAttendanceResponse()
    })
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    const section = await openOpsSection()
    const card = section.querySelector<HTMLElement>('[data-annual-ops-card="accrual"]')!
    const periodInput = card.querySelector<HTMLInputElement>('input[type="number"]')!
    periodInput.value = '2000'; periodInput.dispatchEvent(new Event('input')) // an off-year (not current/next)
    await flushUi(2)
    expect(card.querySelector('[data-annual-ops-accrual-offyear]')).toBeTruthy()
    Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('Dry-run'))!.click()
    await flushUi(4)
    expect(bodies[0].dryRun).toBe(true)
    expect(bodies[0].period).toBe(2000)
    // accrual skipReasons render as a code→count table (object map, not an array)
    expect(card.querySelector('[data-annual-ops-result-accrual]')?.textContent).toContain('NOT_YET_HIRED')
    Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('Commit accrual'))!.click()
    await flushUi(2)
    const confirmSubmit = section.querySelector<HTMLButtonElement>('[data-annual-ops-confirm-submit]')!
    expect(section.querySelector('[data-annual-ops-extra-confirm]')).toBeTruthy()
    expect(confirmSubmit.disabled).toBe(true) // blocked until the off-year box is checked
    const extra = section.querySelector<HTMLInputElement>('[data-annual-ops-extra-confirm] input[type="checkbox"]')!
    extra.checked = true; extra.dispatchEvent(new Event('change'))
    await flushUi(2)
    confirmSubmit.click()
    await flushUi(4)
    expect(bodies[1].dryRun).toBe(false)
    expect(bodies[1].period).toBe(2000)
  })

  it('annual operations — policy off: all three cards are disabled and none can POST a mutation (design-lock §6)', async () => {
    const writePosts: string[] = []
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if ((url.includes('annual-leave-manual-adjustment') || url.includes('annual-leave-expiry-backfill') || url.includes('annual-leave-accrual/run')) && init?.method === 'POST') {
        writePosts.push(url)
        return jsonResponse(200, { ok: true, data: {} })
      }
      if (url.includes('/api/attendance/settings')) {
        return jsonResponse(200, { ok: true, data: { annualLeavePolicy: { enabled: false, tenureMode: 'cumulative_service', standardDayMinutes: 480, tiers: [], carryover: { enabled: false }, timezone: null } } })
      }
      return emptyAttendanceResponse()
    })
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    const section = await openOpsSection()
    expect(section.querySelector('[data-annual-ops-policy-off]')).toBeTruthy()
    const btn = (cardSel: string, text: string) =>
      Array.from(section.querySelector<HTMLElement>(cardSel)!.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes(text))!
    const actions = [
      btn('[data-annual-ops-card="adjust"]', 'Adjust balance'),
      btn('[data-annual-ops-card="backfill"]', 'Dry-run'),
      btn('[data-annual-ops-card="backfill"]', 'Commit backfill'),
      btn('[data-annual-ops-card="accrual"]', 'Dry-run'),
      btn('[data-annual-ops-card="accrual"]', 'Commit accrual'),
    ]
    // every mutating action across all three cards is proactively disabled (accrual load-bearing; adjust/backfill consistency)
    actions.forEach(b => expect(b.disabled).toBe(true))
    // and no write can reach the backend (disabled buttons + the annualOpsPost handler guard)
    actions.forEach(b => b.click())
    await flushUi(4)
    expect(writePosts).toEqual([])
  })

  it('annual operations — accrual: the submitted period is the snapshot at confirm time, not the live form (no TOCTOU)', async () => {
    const bodies: any[] = []
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/api/attendance/annual-leave-accrual/run')) {
        const b = JSON.parse(String(init!.body)); bodies.push(b)
        return jsonResponse(200, { ok: true, data: { runId: 'run-1', periodKey: `annual:${b.period}`, asOf: '', dryRun: b.dryRun, granted: 1, skipped: 0, grantedMinutes: 2400, lotsCreated: b.dryRun ? 0 : 1, alreadyGranted: 0, skipReasons: {} } })
      }
      if (url.includes('/api/attendance/settings')) return enabledPolicySettings()
      return emptyAttendanceResponse()
    })
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    const section = await openOpsSection()
    const card = section.querySelector<HTMLElement>('[data-annual-ops-card="accrual"]')!
    const periodInput = card.querySelector<HTMLInputElement>('input[type="number"]')!
    const currentYear = new Date().getFullYear()
    // dry-run a SAFE (current-year) period → confirm opens with no off-year extra-confirm
    periodInput.value = String(currentYear); periodInput.dispatchEvent(new Event('input'))
    await flushUi(2)
    Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('Dry-run'))!.click()
    await flushUi(4)
    expect(bodies[0].period).toBe(currentYear)
    Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('Commit accrual'))!.click()
    await flushUi(2)
    expect(section.querySelector('[data-annual-ops-confirm]')).toBeTruthy()
    // tamper the period to an off-year WHILE the confirm panel is open
    periodInput.value = '2000'; periodInput.dispatchEvent(new Event('input'))
    await flushUi(2)
    section.querySelector<HTMLButtonElement>('[data-annual-ops-confirm-submit]')!.click()
    await flushUi(4)
    expect(bodies[1].dryRun).toBe(false)
    expect(bodies[1].period).toBe(currentYear) // the snapshot wins — the tampered off-year is NOT submitted
  })

  it('annual operations — manual adjustment maps a backend error code to a human line', async () => {
    vi.mocked(apiFetch).mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/attendance/annual-leave-manual-adjustment')) {
        return jsonResponse(404, { ok: false, error: { code: 'USER_NOT_IN_ORG', message: 'raw' } })
      }
      if (url.includes('/api/attendance/leave-balances')) {
        return jsonResponse(200, { ok: true, data: { userId: 'u9', summary: { grantedMinutes: 0, remainingMinutes: 0, exhaustedMinutes: 0, expiredMinutes: 0 }, activeLots: [], recentEvents: [], eventLimit: 50 } })
      }
      if (url.includes('/api/attendance/settings')) return enabledPolicySettings()
      return emptyAttendanceResponse()
    })
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    const section = await openOpsSection()
    const card = section.querySelector<HTMLElement>('[data-annual-ops-card="adjust"]')!
    const inputs = card.querySelectorAll<HTMLInputElement>('input')
    inputs[0].value = 'u9'; inputs[0].dispatchEvent(new Event('input'))
    inputs[1].value = '60'; inputs[1].dispatchEvent(new Event('input'))
    inputs[2].value = 'x'; inputs[2].dispatchEvent(new Event('input'))
    await flushUi(2)
    Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('Adjust balance'))!.click()
    await flushUi(2)
    section.querySelector<HTMLButtonElement>('[data-annual-ops-confirm-submit]')!.click()
    await flushUi(4)
    // the structured code maps to its human line, not a raw "raw"/generic failure
    expect(card.querySelector('[data-annual-ops-error-adjust]')?.textContent || '').toContain('not an active member')
  })

  // ===== OD-W5-7 comp_time balance UI leaveTypeCode parameterization =====
  // docs/development/attendance-vnext-wave5-explainability-data-contract-lock-20260722.md §9
  // backlog table, decision (b): parameterize the three `leaveTypeCode='annual'` hardcodes
  // (loadAnnualSelfBalance, loadAnnualLeaveBalance, previewAnnualAdjust) so a future caller
  // (W5-1 comp_time UI) can request a non-annual leave-type balance through the SAME read path.
  // No UI exists yet to drive a non-'annual' code (that wiring is W5-1's, out of scope here) —
  // the three functions are defineExpose'd from AttendanceView.vue for this reason only; the
  // "byte-stable" tests below still exercise the real UI triggers (mount / button clicks) with
  // ZERO arguments to prove the default path is untouched end-to-end.
  describe('OD-W5-7 leaveTypeCode parameterization', () => {
    const balanceSummaryPayload = (leaveTypeCode: string, userId: string) => ({
      ok: true,
      data: {
        userId,
        summary: { leaveTypeCode, grantedMinutes: 2400, remainingMinutes: 1800, exhaustedMinutes: 600, expiredMinutes: 0 },
        activeLots: [],
        recentEvents: [],
        eventLimit: 50,
      },
    })

    // -- site 1: loadAnnualSelfBalance (self-service /me, mount auto-fetch) --

    it('byte-stable: overview mount auto-fetch (zero args) issues the exact pre-parameterization /me URL', async () => {
      vi.mocked(apiFetch).mockImplementation(async (input) => {
        const url = String(input)
        if (url.includes('/api/attendance/leave-balances/me')) return jsonResponse(200, balanceSummaryPayload('annual', 'self'))
        return emptyAttendanceResponse()
      })
      app = createAttendanceApp(AttendanceView, { mode: 'overview' })
      app.mount(container!)
      await flushUi(10)
      const meCalls = vi.mocked(apiFetch).mock.calls.map(c => String(c[0])).filter(u => u.includes('/leave-balances/me'))
      expect(meCalls).toEqual(['/api/attendance/leave-balances/me?leaveTypeCode=annual'])
    })

    it('comp_time channel: loadAnnualSelfBalance(\'comp_time\') issues the exact comp_time /me URL (mock-layer assertion)', async () => {
      vi.mocked(apiFetch).mockImplementation(async (input) => {
        const url = String(input)
        if (url.includes('/api/attendance/leave-balances/me')) {
          const parsed = new URL(url, 'http://localhost')
          return jsonResponse(200, balanceSummaryPayload(parsed.searchParams.get('leaveTypeCode') || '', 'self'))
        }
        return emptyAttendanceResponse()
      })
      app = createAttendanceApp(AttendanceView, { mode: 'overview' })
      const vm: any = app.mount(container!)
      await flushUi(10) // let the mount-time default ('annual') auto-fetch settle first
      vi.mocked(apiFetch).mockClear()
      await vm.loadAnnualSelfBalance('comp_time')
      await flushUi(4)
      const meCalls = vi.mocked(apiFetch).mock.calls.map(c => String(c[0])).filter(u => u.includes('/leave-balances/me'))
      expect(meCalls).toEqual(['/api/attendance/leave-balances/me?leaveTypeCode=comp_time'])
    })

    // -- site 2: loadAnnualLeaveBalance (admin console lookup) --

    it('admin lookup button click (zero args) issues the exact organization-scoped annual query', async () => {
      window.localStorage.setItem('tenantId', 'default')
      vi.mocked(apiFetch).mockImplementation(async (input) => {
        const url = String(input)
        if (url.includes('/api/attendance-admin/users/search')) return userSearchResponse([{ id: 'u1' }])
        if (url.includes('/api/attendance/leave-balances')) return jsonResponse(200, balanceSummaryPayload('annual', 'u1'))
        return emptyAttendanceResponse()
      })
      app = createAttendanceApp(AttendanceView, { mode: 'admin' })
      app.mount(container!)
      await flushUi(8)
      container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-annual-leave-balance"]')!.click()
      await flushUi(4)
      const section = container!.querySelector<HTMLElement>('#attendance-admin-annual-leave-balance')!
      // A6 / GATE-5097 P2-1: swapped for AttendanceUserPickerField; driven for real.
      await loadUserIntoPicker(section, '#attendance-annual-balance-user', 'u1')
      await flushUi(2)
      section.querySelector<HTMLButtonElement>('.attendance__admin-actions button')!.click()
      await flushUi(4)
      const balanceCalls = vi.mocked(apiFetch).mock.calls.map(c => String(c[0])).filter(u => u.startsWith('/api/attendance/leave-balances?'))
      expect(balanceCalls).toEqual(['/api/attendance/leave-balances?orgId=default&userId=u1&leaveTypeCode=annual'])
    })

    it('comp_time channel: loadAnnualLeaveBalance(\'comp_time\') issues the exact organization-scoped comp_time query', async () => {
      window.localStorage.setItem('tenantId', 'default')
      vi.mocked(apiFetch).mockImplementation(async (input) => {
        const url = String(input)
        if (url.includes('/api/attendance-admin/users/search')) return userSearchResponse([{ id: 'u1' }])
        if (url.includes('/api/attendance/leave-balances')) {
          const parsed = new URL(url, 'http://localhost')
          return jsonResponse(200, balanceSummaryPayload(parsed.searchParams.get('leaveTypeCode') || '', 'u1'))
        }
        return emptyAttendanceResponse()
      })
      app = createAttendanceApp(AttendanceView, { mode: 'admin' })
      const vm: any = app.mount(container!)
      await flushUi(8)
      container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-annual-leave-balance"]')!.click()
      await flushUi(4)
      const section = container!.querySelector<HTMLElement>('#attendance-admin-annual-leave-balance')!
      // A6 / GATE-5097 P2-1: swapped for AttendanceUserPickerField; driven for real.
      await loadUserIntoPicker(section, '#attendance-annual-balance-user', 'u1')
      await flushUi(2)
      vi.mocked(apiFetch).mockClear()
      await vm.loadAnnualLeaveBalance('comp_time')
      await flushUi(4)
      const balanceCalls = vi.mocked(apiFetch).mock.calls.map(c => String(c[0])).filter(u => u.startsWith('/api/attendance/leave-balances?'))
      expect(balanceCalls).toEqual(['/api/attendance/leave-balances?orgId=default&userId=u1&leaveTypeCode=comp_time'])
    })

    // -- site 3: previewAnnualAdjust (manual-adjustment card, client preview) --

    it('byte-stable: manual-adjust Preview click (zero args) issues the exact pre-parameterization query', async () => {
      vi.mocked(apiFetch).mockImplementation(async (input) => {
        const url = String(input)
        if (url.includes('/api/attendance/leave-balances')) return jsonResponse(200, balanceSummaryPayload('annual', 'u2'))
        if (url.includes('/api/attendance/settings')) return enabledPolicySettings()
        return emptyAttendanceResponse()
      })
      app = createAttendanceApp(AttendanceView, { mode: 'admin' })
      app.mount(container!)
      await flushUi(8)
      const section = await openOpsSection()
      const card = section.querySelector<HTMLElement>('[data-annual-ops-card="adjust"]')!
      const inputs = card.querySelectorAll<HTMLInputElement>('input')
      inputs[0].value = 'u2'; inputs[0].dispatchEvent(new Event('input'))
      await flushUi(2)
      Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('Preview'))!.click()
      await flushUi(4)
      const balanceCalls = vi.mocked(apiFetch).mock.calls.map(c => String(c[0])).filter(u => u.startsWith('/api/attendance/leave-balances?'))
      expect(balanceCalls).toEqual(['/api/attendance/leave-balances?userId=u2&leaveTypeCode=annual'])
    })

    it('comp_time channel: previewAnnualAdjust(\'comp_time\') issues the exact comp_time preview query (mock-layer assertion)', async () => {
      vi.mocked(apiFetch).mockImplementation(async (input) => {
        const url = String(input)
        if (url.includes('/api/attendance/leave-balances')) {
          const parsed = new URL(url, 'http://localhost')
          return jsonResponse(200, balanceSummaryPayload(parsed.searchParams.get('leaveTypeCode') || '', 'u2'))
        }
        if (url.includes('/api/attendance/settings')) return enabledPolicySettings()
        return emptyAttendanceResponse()
      })
      app = createAttendanceApp(AttendanceView, { mode: 'admin' })
      const vm: any = app.mount(container!)
      await flushUi(8)
      const section = await openOpsSection()
      const card = section.querySelector<HTMLElement>('[data-annual-ops-card="adjust"]')!
      const inputs = card.querySelectorAll<HTMLInputElement>('input')
      inputs[0].value = 'u2'; inputs[0].dispatchEvent(new Event('input'))
      await flushUi(2)
      vi.mocked(apiFetch).mockClear()
      await vm.previewAnnualAdjust('comp_time')
      await flushUi(4)
      const balanceCalls = vi.mocked(apiFetch).mock.calls.map(c => String(c[0])).filter(u => u.startsWith('/api/attendance/leave-balances?'))
      expect(balanceCalls).toEqual(['/api/attendance/leave-balances?userId=u2&leaveTypeCode=comp_time'])
    })
  })

  // ===== #3925 S6 bulk annual-leave balance adjustment (design-lock 2026-07-10) =====
  function addAnnualBulkAdjustTargetUser(section: HTMLElement, userId: string) {
    selectUserPicker(section, '#attendance-annual-bulk-adjust-user-picker', userId)
    section.querySelector<HTMLButtonElement>('[data-attendance-annual-bulk-adjust-add-user]')!.click()
  }

  function setAnnualBulkAdjustSharedFields(card: HTMLElement, deltaMinutes: string, reason: string) {
    setInput(card, '[data-attendance-annual-bulk-adjust-delta]', deltaMinutes)
    setInput(card, '[data-attendance-annual-bulk-adjust-reason]', reason)
  }

  it('bulk balance adjust: confirm gate — opening the confirm never posts; only confirm submit does', async () => {
    const bodies: any[] = []
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/api/attendance/annual-leave-manual-adjustment') && init?.method === 'POST') {
        bodies.push(JSON.parse(String(init!.body)))
        return jsonResponse(200, { ok: true, data: { id: `adj-${bodies.length}`, delta: 120, applied: true, alreadyApplied: false } })
      }
      if (url.includes('/api/attendance/settings')) return enabledPolicySettings()
      return emptyAttendanceResponse()
    })
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    const section = await openOpsSection()
    const card = section.querySelector<HTMLElement>('[data-annual-ops-card="bulk-adjust"]')!
    addAnnualBulkAdjustTargetUser(card, 'user-bulk-1')
    await flushUi(2)
    setAnnualBulkAdjustSharedFields(card, '120', 'batch fix')
    await flushUi(2)

    card.querySelector<HTMLButtonElement>('[data-attendance-annual-bulk-adjust-request]')!.click()
    await flushUi(4)

    expect(section.querySelector('[data-annual-ops-confirm]')).toBeTruthy() // in-DOM confirm, not window.confirm
    expect(bodies).toHaveLength(0)

    section.querySelector<HTMLButtonElement>('[data-annual-ops-confirm-submit]')!.click()
    await flushUi(4)

    expect(bodies).toHaveLength(1)
  })

  it('bulk balance adjust: N selected users produce N POSTs sharing delta/reason with distinct idempotencyKeys', async () => {
    const bodies: any[] = []
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/api/attendance/annual-leave-manual-adjustment') && init?.method === 'POST') {
        const body = JSON.parse(String(init!.body))
        bodies.push(body)
        return jsonResponse(200, { ok: true, data: { id: `adj-${bodies.length}`, delta: body.deltaMinutes, applied: true, alreadyApplied: false } })
      }
      if (url.includes('/api/attendance/settings')) return enabledPolicySettings()
      return emptyAttendanceResponse()
    })
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    const section = await openOpsSection()
    const card = section.querySelector<HTMLElement>('[data-annual-ops-card="bulk-adjust"]')!
    addAnnualBulkAdjustTargetUser(card, 'user-a')
    await flushUi(2)
    addAnnualBulkAdjustTargetUser(card, 'user-b')
    await flushUi(2)
    setAnnualBulkAdjustSharedFields(card, '120', 'batch fix')
    await flushUi(2)

    card.querySelector<HTMLButtonElement>('[data-attendance-annual-bulk-adjust-request]')!.click()
    await flushUi(4)
    section.querySelector<HTMLButtonElement>('[data-annual-ops-confirm-submit]')!.click()
    await flushUi(8)

    expect(bodies).toEqual([
      { userId: 'user-a', deltaMinutes: 120, reason: 'batch fix', idempotencyKey: expect.any(String) },
      { userId: 'user-b', deltaMinutes: 120, reason: 'batch fix', idempotencyKey: expect.any(String) },
    ])
    expect(new Set(bodies.map(b => b.idempotencyKey)).size).toBe(2)
    expect(card.querySelector('[data-attendance-annual-bulk-adjust-summary]')?.textContent).toContain('2 applied, 0 failed')
  })

  it('bulk balance adjust: a >50-user selection disables the request button, never silently truncating', async () => {
    vi.mocked(apiFetch).mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/attendance/settings')) return enabledPolicySettings()
      return emptyAttendanceResponse()
    })
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    const section = await openOpsSection()
    const card = section.querySelector<HTMLElement>('[data-annual-ops-card="bulk-adjust"]')!
    for (let i = 0; i < 51; i += 1) {
      addAnnualBulkAdjustTargetUser(card, `user-${i}`)
      await flushUi(1)
    }
    setAnnualBulkAdjustSharedFields(card, '60', 'cap test')
    await flushUi(2)

    const requestButton = card.querySelector<HTMLButtonElement>('[data-attendance-annual-bulk-adjust-request]')!
    expect(requestButton.disabled).toBe(true)
    expect(card.querySelector('[data-attendance-annual-bulk-adjust-disabled-reason]')?.textContent).toContain('at most 50')
    expect(section.querySelector('[data-annual-ops-confirm]')).toBeNull()
  })

  it('bulk balance adjust: partial failure shows distinct per-row state/error-kind and never claims full success; retry only resubmits the failed user', async () => {
    const bodies: any[] = []
    let failAttempts = 0
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/api/attendance/annual-leave-manual-adjustment') && init?.method === 'POST') {
        const body = JSON.parse(String(init!.body))
        bodies.push(body)
        if (body.userId === 'user-fail') {
          failAttempts += 1
          if (failAttempts === 1) {
            return jsonResponse(422, { ok: false, error: { code: 'ANNUAL_LEAVE_BALANCE_INSUFFICIENT', message: 'insufficient' } })
          }
        }
        return jsonResponse(200, { ok: true, data: { id: `adj-${bodies.length}`, delta: body.deltaMinutes, applied: true, alreadyApplied: false } })
      }
      if (url.includes('/api/attendance/settings')) return enabledPolicySettings()
      return emptyAttendanceResponse()
    })
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    const section = await openOpsSection()
    const card = section.querySelector<HTMLElement>('[data-annual-ops-card="bulk-adjust"]')!
    addAnnualBulkAdjustTargetUser(card, 'user-fail')
    await flushUi(2)
    addAnnualBulkAdjustTargetUser(card, 'user-ok')
    await flushUi(2)
    setAnnualBulkAdjustSharedFields(card, '-60', 'deduction')
    await flushUi(2)

    card.querySelector<HTMLButtonElement>('[data-attendance-annual-bulk-adjust-request]')!.click()
    await flushUi(4)
    // negative delta gets the extra G3 irreversibility note on the shared confirm panel
    expect(section.querySelector('[data-annual-ops-confirm]')?.textContent).toContain('reverse adjustment')
    section.querySelector<HTMLButtonElement>('[data-annual-ops-confirm-submit]')!.click()
    await flushUi(8)

    expect(bodies).toHaveLength(2)
    expect(card.querySelector('[data-attendance-annual-bulk-adjust-row-state="ok"]')).toBeTruthy()
    expect(card.querySelector('[data-attendance-annual-bulk-adjust-row-state="error"]')).toBeTruthy()
    expect(card.querySelector('[data-attendance-annual-bulk-adjust-row-error-kind="insufficient"]')).toBeTruthy()
    expect(card.querySelector('[data-attendance-annual-bulk-adjust-outcome-error]')).toBeTruthy()
    expect(card.querySelector('[data-attendance-annual-bulk-adjust-summary]')?.textContent).toContain('1 applied, 1 failed')

    const retryButton = card.querySelector<HTMLButtonElement>('[data-attendance-annual-bulk-adjust-retry]')!
    await vi.waitFor(() => expect(retryButton.disabled).toBe(false), { timeout: 1000 })
    retryButton.click()
    await flushUi(8)

    expect(bodies).toHaveLength(3)
    expect(bodies.filter(b => b.userId === 'user-ok')).toHaveLength(1)
    expect(bodies.filter(b => b.userId === 'user-fail')).toHaveLength(2)
    // the retry must reuse the snapshot-frozen idempotency key — regenerating it would
    // double-apply a delta whose first response was lost after the server had already
    // committed (source_key is the only server-side dedupe key for balance deltas)
    const failBodies = bodies.filter(b => b.userId === 'user-fail')
    expect(failBodies[0].idempotencyKey).toBeTruthy()
    expect(failBodies[1].idempotencyKey).toBe(failBodies[0].idempotencyKey)
    expect(card.querySelector('[data-attendance-annual-bulk-adjust-outcome-error]')).toBeNull()
    expect(card.querySelector('[data-attendance-annual-bulk-adjust-summary]')?.textContent).toContain('2 applied, 0 failed')
  })

  it('bulk balance adjust: policy off disables the request button and no write reaches the backend', async () => {
    const writePosts: string[] = []
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('annual-leave-manual-adjustment') && init?.method === 'POST') {
        writePosts.push(url)
        return jsonResponse(200, { ok: true, data: {} })
      }
      if (url.includes('/api/attendance/settings')) {
        return jsonResponse(200, { ok: true, data: { annualLeavePolicy: { enabled: false, tenureMode: 'cumulative_service', standardDayMinutes: 480, tiers: [], carryover: { enabled: false }, timezone: null } } })
      }
      return emptyAttendanceResponse()
    })
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    const section = await openOpsSection()
    const card = section.querySelector<HTMLElement>('[data-annual-ops-card="bulk-adjust"]')!
    addAnnualBulkAdjustTargetUser(card, 'user-a')
    await flushUi(2)
    setAnnualBulkAdjustSharedFields(card, '60', 'policy off test')
    await flushUi(2)

    const requestButton = card.querySelector<HTMLButtonElement>('[data-attendance-annual-bulk-adjust-request]')!
    expect(requestButton.disabled).toBe(true)
    requestButton.click()
    await flushUi(4)
    expect(section.querySelector('[data-annual-ops-confirm]')).toBeNull()
    expect(writePosts).toEqual([])
  })

  it('warns when the attendance-group picker source is capped (no silent caps)', async () => {
    vi.mocked(apiFetch).mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/attendance/scheduler-scopes')) {
        return jsonResponse(200, { ok: true, data: { items: [], total: 0, page: 1, pageSize: 200 } })
      }
      if (url.includes('/api/attendance/groups')) {
        // Real COUNT(*) total 4 but only 1 item came back (the loader caps at pageSize) -> a group
        // past the cap would be silently un-pickable in the target <select> without this hint.
        return jsonResponse(200, { ok: true, data: { items: [
          { id: 'ag-1', name: 'AG 1', timezone: 'Asia/Shanghai' },
        ], total: 4 } })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-scheduler-scopes"]')!.click()
    await flushUi(4)
    const section = container!.querySelector<HTMLElement>('#attendance-admin-scheduler-scopes')!

    const hint = section.querySelector('[data-attendance-scheduler-scope-attendance-groups-truncated]')
    expect(hint).toBeTruthy()
    expect(hint?.textContent || '').toContain('of 4') // "Showing first 1 of 4 attendance groups …"
  })

  it('creates a scheduler scope, mapping each picker/chip target field to its scope key', async () => {
    const created: Array<Record<string, unknown>> = []
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      const method = String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase()
      if (url.startsWith('/api/attendance-admin/users/search')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              { id: 'user-x', email: 'user-x@example.com', name: 'User X', role: 'employee', is_active: true, is_admin: false, last_login_at: null, created_at: '2026-05-30T00:00:00.000Z' },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/scheduler-scopes') && method === 'POST') {
        created.push(JSON.parse(String((init as { body?: string } | undefined)?.body || '{}')))
        return jsonResponse(200, { ok: true, data: { id: 'scope-new' } })
      }
      if (url.includes('/api/attendance/scheduler-scopes')) {
        return jsonResponse(200, { ok: true, data: { items: [], total: 0, page: 1, pageSize: 200 } })
      }
      if (url.includes('/api/attendance/groups/group-a/')) {
        return emptyAttendanceResponse()
      }
      if (url.includes('/api/attendance/groups')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              { id: 'group-a', name: 'Ops Team', code: 'ops-team', timezone: 'Asia/Shanghai', attendanceType: 'fixed_shift', memberCount: 1 },
            ],
            total: 1,
          },
        })
      }
      if (url.includes('/api/attendance/advanced-scheduling/workbench')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            summary: {
              scheduleGroups: 1,
              scheduleGroupMembers: 0,
              schedulerScopes: 0,
              shifts: 0,
              rotationRules: 0,
              shiftAssignments: 0,
              rotationAssignments: 0,
              assignedUsers: 0,
              diagnostics: 0,
              groupsWithoutMembers: 0,
              assignmentUsersWithoutScheduleGroup: 0,
              usersWithMultipleScheduleGroups: 0,
              usersWithBothAssignmentKinds: 0,
            },
            scheduleGroups: {
              items: [{ id: 'sg-1', name: 'Line A', code: 'line-a', source: 'manual', memberCount: 0, assignedUserCount: 0, shiftAssignmentCount: 0, rotationAssignmentCount: 0, isActive: true }],
              total: 1,
            },
            diagnostics: [],
            metadata: { readOnly: true },
          },
        })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-scheduler-scopes"]')!.click()
    await flushUi(4)

    const section = container!.querySelector<HTMLElement>('#attendance-admin-scheduler-scopes')!
    const subjectType = section.querySelector<HTMLSelectElement>('#attendance-scheduler-scope-subject-type')!
    subjectType.value = 'role'
    subjectType.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)
    const subjectRef = section.querySelector<HTMLInputElement>('#attendance-scheduler-scope-subject-ref')!
    subjectRef.value = 'attendance_admin'
    subjectRef.dispatchEvent(new Event('input', { bubbles: true }))
    section.querySelector<HTMLInputElement>('[data-attendance-scheduler-scope-actions] input[data-action="view"]')!.click()
    await flushUi(1)
    const remindAction = section.querySelector<HTMLInputElement>('[data-attendance-scheduler-scope-actions] input[data-action="remind"]')!
    expect(remindAction.closest('label')?.textContent || '').toContain('Remind')
    remindAction.click()
    await flushUi(1)

    // Distinct sentinel per target field — catches a field wired to the wrong scope key
    // (the backend normalizer silently drops unknown keys; this is the A2 round-trip guard).
    const addTextTarget = (key: string, id: string, value: string): void => {
      const el = section.querySelector<HTMLInputElement>(`#${id}`)!
      el.value = value
      el.dispatchEvent(new Event('input', { bubbles: true }))
      section.querySelector<HTMLButtonElement>(`[data-attendance-scheduler-scope-target-add="${key}"]`)!.click()
    }
    addTextTarget('departments', 'attendance-scheduler-scope-target-departments', 'dept-x')
    selectMultipleOptions(section, '#attendance-scheduler-scope-target-attendance-groups', ['group-a'])
    selectMultipleOptions(section, '#attendance-scheduler-scope-target-schedule-groups', ['sg-1'])
    selectUserPicker(section, '#attendance-scheduler-scope-target-users', 'user-x')
    await flushUi(2)
    section.querySelector<HTMLButtonElement>('[data-attendance-scheduler-scope-target-user-add]')!.click()
    addTextTarget('roles', 'attendance-scheduler-scope-target-roles', 'role-x')
    addTextTarget('roleTags', 'attendance-scheduler-scope-target-role-tags', 'tag-x')
    await flushUi(2)

    section.querySelector<HTMLButtonElement>('[data-attendance-scheduler-scope-create]')!.click()
    await flushUi(4)

    expect(created).toHaveLength(1)
    // toEqual (not toMatchObject) so an extra body key — e.g. a re-added orgId, which the
    // backend's .strict() schema rejects with 400 — fails the test instead of slipping through.
    expect(created[0]).toEqual({
      subjectType: 'role',
      subjectRef: 'attendance_admin',
      actions: ['view', 'remind'],
      scope: {
        departments: ['dept-x'],
        attendanceGroupIds: ['group-a'],
        scheduleGroupIds: ['sg-1'],
        userIds: ['user-x'],
        roles: ['role-x'],
        roleTags: ['tag-x'],
      },
    })
    const calledUrls = vi.mocked(apiFetch).mock.calls.map(call => String(call[0]))
    expect(calledUrls.some(url => url.includes('/roles/assign'))).toBe(false)
    expect(calledUrls.some(url => url === '/api/permissions/grant')).toBe(false)
    expect(calledUrls.some(url => url.startsWith('/api/permissions/user/'))).toBe(false)
  })

  it('refuses to create a scheduler scope without a target and explains why', async () => {
    const posts: unknown[] = []
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      const method = String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase()
      if (url.includes('/api/attendance/scheduler-scopes') && method === 'POST') {
        posts.push(1)
        return jsonResponse(200, { ok: true, data: {} })
      }
      if (url.includes('/api/attendance/scheduler-scopes')) {
        return jsonResponse(200, { ok: true, data: { items: [], total: 0, page: 1, pageSize: 200 } })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-scheduler-scopes"]')!.click()
    await flushUi(4)

    const section = container!.querySelector<HTMLElement>('#attendance-admin-scheduler-scopes')!
    const subjectType = section.querySelector<HTMLSelectElement>('#attendance-scheduler-scope-subject-type')!
    subjectType.value = 'role'
    subjectType.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)
    const subjectRef = section.querySelector<HTMLInputElement>('#attendance-scheduler-scope-subject-ref')!
    subjectRef.value = 'attendance_admin'
    subjectRef.dispatchEvent(new Event('input', { bubbles: true }))
    section.querySelector<HTMLInputElement>('[data-attendance-scheduler-scope-actions] input[data-action="view"]')!.click()
    await flushUi(2)

    // No targets entered → client guard blocks the POST.
    section.querySelector<HTMLButtonElement>('[data-attendance-scheduler-scope-create]')!.click()
    await flushUi(4)

    expect(posts).toEqual([])
    expect(container!.textContent).toContain('Add at least one scope target')
  })

  it('clears the scheduler scope subject ref when the subject type changes', async () => {
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-scheduler-scopes"]')!.click()
    await flushUi(4)

    const section = container!.querySelector<HTMLElement>('#attendance-admin-scheduler-scopes')!
    const subjectType = section.querySelector<HTMLSelectElement>('#attendance-scheduler-scope-subject-type')!
    subjectType.value = 'role'
    subjectType.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)
    const subjectRef = section.querySelector<HTMLInputElement>('#attendance-scheduler-scope-subject-ref')!
    subjectRef.value = 'some-role'
    subjectRef.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi(1)

    subjectType.value = 'role_tag'
    subjectType.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    expect(section.querySelector<HTMLInputElement>('#attendance-scheduler-scope-subject-ref')!.value).toBe('')
  })

  it('edits a scope: prefills the form then PUTs the full strict body to the scope id', async () => {
    const puts: Array<{ url: string; body: Record<string, unknown> }> = []
    const existing = {
      id: 'scope-7',
      subjectType: 'role',
      subjectRef: 'attendance_admin',
      actions: ['view', 'edit'],
      scope: { scheduleGroupIds: [], attendanceGroupIds: [], userIds: [], departments: ['dept-x'], roles: [], roleTags: [] },
      isActive: true,
    }
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      const method = String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase()
      if (url.includes('/api/attendance/scheduler-scopes/scope-7/update') && method === 'POST') {
        puts.push({ url, body: JSON.parse(String((init as { body?: string } | undefined)?.body || '{}')) })
        return jsonResponse(200, { ok: true, data: { ...existing } })
      }
      if (url.includes('/api/attendance/scheduler-scopes')) {
        return jsonResponse(200, { ok: true, data: { items: [existing], total: 1, page: 1, pageSize: 200 } })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-scheduler-scopes"]')!.click()
    await flushUi(4)
    const section = container!.querySelector<HTMLElement>('#attendance-admin-scheduler-scopes')!

    section.querySelector<HTMLButtonElement>('[data-attendance-scheduler-scope-item] [data-attendance-scheduler-scope-edit]')!.click()
    await flushUi(2)
    const deptChips = section.querySelector<HTMLElement>('[data-attendance-scheduler-scope-target-chips="departments"]')!
    expect(deptChips.textContent).toContain('dept-x') // prefilled from the existing scope
    deptChips.querySelector<HTMLButtonElement>('[data-attendance-scheduler-scope-target-remove="departments"]')!.click()
    const dept = section.querySelector<HTMLInputElement>('#attendance-scheduler-scope-target-departments')!
    dept.value = 'dept-y'
    dept.dispatchEvent(new Event('input', { bubbles: true }))
    section.querySelector<HTMLButtonElement>('[data-attendance-scheduler-scope-target-add="departments"]')!.click()
    await flushUi(2)

    section.querySelector<HTMLButtonElement>('[data-attendance-scheduler-scope-create]')!.click()
    await flushUi(4)

    expect(puts).toHaveLength(1)
    expect(puts[0].url).toContain('/api/attendance/scheduler-scopes/scope-7/update')
    // toEqual: no orgId (rides the query) and no isActive (backend merge preserves the flag).
    expect(puts[0].body).toEqual({
      subjectType: 'role',
      subjectRef: 'attendance_admin',
      actions: ['view', 'edit'],
      scope: {
        scheduleGroupIds: [],
        attendanceGroupIds: [],
        userIds: [],
        departments: ['dept-y'],
        roles: [],
        roleTags: [],
      },
    })
  })

  it('keeps the user subject ref through edit hydration (PUTs the original UUID, not blank)', async () => {
    const uuid = '11111111-1111-1111-1111-111111111111'
    const puts: Array<Record<string, unknown>> = []
    const existing = {
      id: 'scope-u',
      subjectType: 'user',
      subjectRef: uuid,
      actions: ['view'],
      scope: { scheduleGroupIds: [], attendanceGroupIds: [], userIds: ['u-1'], departments: [], roles: [], roleTags: [] },
      isActive: true,
    }
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      const method = String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase()
      if (url.includes('/api/attendance/scheduler-scopes/scope-u/update') && method === 'POST') {
        puts.push(JSON.parse(String((init as { body?: string } | undefined)?.body || '{}')))
        return jsonResponse(200, { ok: true, data: { ...existing } })
      }
      if (url.includes('/api/attendance/scheduler-scopes')) {
        return jsonResponse(200, { ok: true, data: { items: [existing], total: 1, page: 1, pageSize: 200 } })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-scheduler-scopes"]')!.click()
    await flushUi(4)
    const section = container!.querySelector<HTMLElement>('#attendance-admin-scheduler-scopes')!

    section.querySelector<HTMLButtonElement>('[data-attendance-scheduler-scope-item] [data-attendance-scheduler-scope-edit]')!.click()
    await flushUi(4) // hydration nextTick + the subjectType watcher must both flush

    // Submit unchanged. If the hydration guard had let the watcher wipe subjectRef, it would be ''
    // and client validation would block the PUT. A PUT carrying the original UUID proves the guard.
    section.querySelector<HTMLButtonElement>('[data-attendance-scheduler-scope-create]')!.click()
    await flushUi(4)

    expect(puts).toHaveLength(1)
    expect(puts[0].subjectType).toBe('user')
    expect(puts[0].subjectRef).toBe(uuid)
  })

  it('deactivates a scope: DELETEs its id and drops it from the active list', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const deletes: string[] = []
    let items: Array<Record<string, unknown>> = [
      { id: 'scope-d', subjectType: 'role', subjectRef: 'r1', actions: ['view'], scope: { scheduleGroupIds: [], attendanceGroupIds: [], userIds: [], departments: ['d1'], roles: [], roleTags: [] }, isActive: true },
    ]
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      const method = String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase()
      if (url.includes('/api/attendance/scheduler-scopes/scope-d') && method === 'DELETE') {
        deletes.push(url)
        items = [] // soft-deactivated rows leave the active-only list
        return jsonResponse(200, { ok: true, data: { id: 'scope-d', isActive: false } })
      }
      if (url.includes('/api/attendance/scheduler-scopes')) {
        return jsonResponse(200, { ok: true, data: { items, total: items.length, page: 1, pageSize: 200 } })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-scheduler-scopes"]')!.click()
    await flushUi(4)
    const section = container!.querySelector<HTMLElement>('#attendance-admin-scheduler-scopes')!
    expect(section.querySelector('[data-attendance-scheduler-scope-item]')).toBeTruthy()

    section.querySelector<HTMLButtonElement>('[data-attendance-scheduler-scope-item] [data-attendance-scheduler-scope-deactivate]')!.click()
    await flushUi(4)

    expect(confirmSpy).toHaveBeenCalled() // gated behind a confirm, like the file's other destructive admin actions
    expect(deletes).toHaveLength(1)
    expect(deletes[0]).toContain('/api/attendance/scheduler-scopes/scope-d') // the specific id, not just "a DELETE"
    // reactivation / an inactive view is a follow-up slice — the deactivated row is gone here.
    await vi.waitFor(() => expect(section.querySelector('[data-attendance-scheduler-scope-item]')).toBeNull(), { timeout: 1000 })
    confirmSpy.mockRestore()
  })

  it('does not deactivate a scope when the confirmation is dismissed', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const deletes: string[] = []
    const items = [
      { id: 'scope-d', subjectType: 'role', subjectRef: 'r1', actions: ['view'], scope: { scheduleGroupIds: [], attendanceGroupIds: [], userIds: [], departments: ['d1'], roles: [], roleTags: [] }, isActive: true },
    ]
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      const method = String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase()
      if (url.includes('/api/attendance/scheduler-scopes/scope-d') && method === 'DELETE') {
        deletes.push(url)
        return jsonResponse(200, { ok: true, data: { id: 'scope-d', isActive: false } })
      }
      if (url.includes('/api/attendance/scheduler-scopes')) {
        return jsonResponse(200, { ok: true, data: { items, total: items.length, page: 1, pageSize: 200 } })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-scheduler-scopes"]')!.click()
    await flushUi(4)
    const section = container!.querySelector<HTMLElement>('#attendance-admin-scheduler-scopes')!

    section.querySelector<HTMLButtonElement>('[data-attendance-scheduler-scope-item] [data-attendance-scheduler-scope-deactivate]')!.click()
    await flushUi(4)

    expect(confirmSpy).toHaveBeenCalled() // the confirm IS consulted...
    expect(deletes).toHaveLength(0) // ...and dismissing it sends no DELETE
    expect(section.querySelector('[data-attendance-scheduler-scope-item]')).toBeTruthy() // the row stays in the active list
    confirmSpy.mockRestore()
  })

  it('keeps the clicked admin section focused and retires the show-all toggle', async () => {
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi()

    const settings = container!.querySelector<HTMLElement>('#attendance-admin-settings')
    const attendanceGroups = container!.querySelector<HTMLElement>('#attendance-admin-groups')
    expect(settings).toBeTruthy()
    expect(attendanceGroups).toBeTruthy()
    expect(window.getComputedStyle(settings!).display).not.toBe('none')
    expect(window.getComputedStyle(attendanceGroups!).display).toBe('none')

    const attendanceGroupsNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-groups"]')
    expect(attendanceGroupsNav).toBeTruthy()
    attendanceGroupsNav!.click()
    await flushUi(2)

    expect(container!.querySelector('[data-admin-focus-toggle="true"]')).toBeNull()
    expect(window.getComputedStyle(settings!).display).toBe('none')
    expect(window.getComputedStyle(attendanceGroups!).display).not.toBe('none')
    expect(container!.querySelector('[data-admin-shortcut="attendance-admin-groups"]')?.textContent).toContain('Organization · Attendance groups')
    expect(container!.querySelector('[data-attendance-group-manager]')).toBeTruthy()
    expect(container!.textContent).toContain('New group')
  })

  it('blocks empty manual payroll cycles and selects a newly saved cycle for summary', async () => {
    const savedCycle = {
      id: 'cycle-new',
      templateId: null,
      name: 'Manual May',
      startDate: '2026-05-01',
      endDate: '2026-05-31',
      status: 'open',
    }
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase()
      if (url.includes('/api/attendance/payroll-cycles/cycle-new/summary')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            summary: {
              total_days: 20,
              total_minutes: 9600,
              normal_days: 20,
              late_days: 0,
              early_leave_days: 0,
              late_early_days: 0,
              partial_days: 0,
              absent_days: 0,
              adjusted_days: 0,
              off_days: 8,
            },
          },
        })
      }
      if (url === '/api/attendance/payroll-cycles' && method === 'POST') {
        return jsonResponse(200, { ok: true, data: savedCycle })
      }
      if (url.includes('/api/attendance/payroll-cycles')) {
        return jsonResponse(200, { ok: true, data: { items: [savedCycle] } })
      }
      if (url.includes('/api/attendance/payroll-templates')) {
        return jsonResponse(200, { ok: true, data: { items: [] } })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi()

    const dataPayrollHeader = Array.from(container!.querySelectorAll<HTMLButtonElement>('.attendance__admin-nav-group-header'))
      .find(button => button.textContent?.includes('Data & Payroll'))
    expect(dataPayrollHeader).toBeTruthy()
    if (dataPayrollHeader!.getAttribute('aria-expanded') === 'false') {
      dataPayrollHeader!.click()
      await flushUi(2)
    }

    const payrollCyclesNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-payroll-cycles"]')
    expect(payrollCyclesNav).toBeTruthy()
    payrollCyclesNav!.click()
    await flushUi(2)

    const payrollCyclesSection = container!.querySelector<HTMLElement>('[data-admin-section="attendance-admin-payroll-cycles"]')
    expect(payrollCyclesSection).toBeTruthy()
    const createButton = Array.from(payrollCyclesSection!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Create cycle'))
    expect(createButton).toBeTruthy()
    expect(createButton!.disabled).toBe(true)
    expect(payrollCyclesSection!.querySelector('[data-payroll-cycle-validation-hint]')?.textContent).toContain('start and end dates')
    expect(payrollCyclesSection!.querySelector<HTMLInputElement>('#attendance-payroll-cycle-start')?.getAttribute('aria-invalid')).toBe('true')

    setInput(payrollCyclesSection!, '#attendance-payroll-cycle-name', 'Manual May')
    setInput(payrollCyclesSection!, '#attendance-payroll-cycle-start', '2026-05-01')
    setInput(payrollCyclesSection!, '#attendance-payroll-cycle-end', '2026-05-31')
    await flushUi(2)

    expect(createButton!.disabled).toBe(false)
    createButton!.click()
    await flushUi(6)

    const postCall = vi.mocked(apiFetch).mock.calls.find(call =>
      String(call[0]) === '/api/attendance/payroll-cycles' &&
      String((call[1] as { method?: string } | undefined)?.method || '').toUpperCase() === 'POST'
    )
    expect(postCall).toBeTruthy()
    expect(JSON.parse(String((postCall![1] as { body?: string }).body))).toMatchObject({
      name: 'Manual May',
      startDate: '2026-05-01',
      endDate: '2026-05-31',
    })

    const loadSummaryButton = Array.from(payrollCyclesSection!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Load summary'))
    await vi.waitFor(() => expect(loadSummaryButton?.disabled).toBe(false), { timeout: 1000 })
    loadSummaryButton!.click()
    await flushUi(6)

    expect(vi.mocked(apiFetch).mock.calls.some(call =>
      String(call[0]).includes('/api/attendance/payroll-cycles/cycle-new/summary')
    )).toBe(true)
    expect(payrollCyclesSection!.textContent).toContain('Cycle total minutes')
    expect(payrollCyclesSection!.textContent).toContain('9600')
  })

  describe('payroll cycle edit sends only changed fields', () => {
    const PAYROLL_ORG_ID = 'payroll-fixture'
    const CYCLE_LIST_URL = `/api/attendance/payroll-cycles?orgId=${PAYROLL_ORG_ID}`

    type CycleRow = {
      id: string
      orgId: string
      templateId: string | null
      name: string | null
      startDate: string
      endDate: string
      status: string
      metadata: Record<string, unknown>
    }
    type CycleUpdate = { url: string; body: Record<string, unknown> }

    const mayCycle = (overrides: Partial<CycleRow> = {}): CycleRow => ({
      id: 'cycle-a',
      orgId: PAYROLL_ORG_ID,
      templateId: null,
      name: 'May payroll',
      startDate: '2026-05-01',
      endDate: '2026-05-31',
      status: 'open',
      metadata: {},
      ...overrides,
    })
    const juneCycle = (overrides: Partial<CycleRow> = {}): CycleRow => ({
      id: 'cycle-b',
      orgId: PAYROLL_ORG_ID,
      templateId: null,
      name: 'June payroll',
      startDate: '2026-06-01',
      endDate: '2026-06-30',
      status: 'open',
      metadata: {},
      ...overrides,
    })

    let cycleRows: CycleRow[] = []
    let cycleUpdates: CycleUpdate[] = []
    let cycleListRequests: string[] = []
    let unexpectedCycleRequests: string[] = []
    let cycleListFails = false
    let cycleUpdateResponder: ((update: CycleUpdate) => Response) | null = null

    // Server-like merge: fields present in the body replace the stored row, the rest keep their values.
    function applyCycleUpdate(id: string, body: Record<string, unknown>): Response {
      const row = cycleRows.find(item => item.id === id)
      if (!row) return jsonResponse(404, { ok: false, error: { code: 'NOT_FOUND', message: 'Payroll cycle not found' } })
      for (const field of ['templateId', 'name', 'startDate', 'endDate', 'status'] as const) {
        if (body[field] !== undefined) (row as Record<string, unknown>)[field] = body[field]
      }
      return jsonResponse(200, { ok: true, data: { ...row } })
    }

    beforeEach(() => {
      cycleRows = [mayCycle(), juneCycle()]
      cycleUpdates = []
      cycleListRequests = []
      unexpectedCycleRequests = []
      cycleListFails = false
      cycleUpdateResponder = null
      vi.mocked(apiFetch).mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : input.url
        const method = String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase()
        const updateMatch = /^\/api\/attendance\/payroll-cycles\/([^/?]+)\/update$/.exec(url)
        if (updateMatch && method === 'POST') {
          const update = { url, body: JSON.parse(String((init as { body?: string }).body)) as Record<string, unknown> }
          cycleUpdates.push(update)
          return cycleUpdateResponder ? cycleUpdateResponder(update) : applyCycleUpdate(updateMatch[1]!, update.body)
        }
        if (url.startsWith('/api/attendance/payroll-cycles?') && method === 'GET') {
          cycleListRequests.push(url)
          if (cycleListFails) {
            return jsonResponse(500, { ok: false, error: { code: 'INTERNAL_ERROR', message: 'Payroll cycle list unavailable' } })
          }
          return jsonResponse(200, { ok: true, data: { items: cycleRows.map(row => ({ ...row })) } })
        }
        if (url.includes('/api/attendance/payroll-cycles')) {
          unexpectedCycleRequests.push(`${method} ${url}`)
          return jsonResponse(500, { ok: false, error: { code: 'UNEXPECTED', message: `unexpected ${method} ${url}` } })
        }
        if (url.includes('/api/attendance/payroll-templates')) {
          return jsonResponse(200, { ok: true, data: { items: [] } })
        }
        return emptyAttendanceResponse()
      })
    })

    // Called as the last step of every test in this group. Kept out of afterEach so a failure here
    // cannot skip the outer afterEach cleanup (unmount, container removal, global restores).
    function expectCycleTrafficScoped(): void {
      expect(unexpectedCycleRequests).toEqual([])
      // Every cycle list read was scoped to the fixture org.
      expect(cycleListRequests.length).toBeGreaterThan(0)
      expect(cycleListRequests.every(url => url === CYCLE_LIST_URL)).toBe(true)
    }

    async function openPayrollCycles(): Promise<HTMLElement> {
      window.localStorage.setItem('tenantId', PAYROLL_ORG_ID)
      app = createAttendanceApp(AttendanceView, { mode: 'admin' })
      app.mount(container!)
      // Drain the mount-time admin loads so a late cycle list read cannot land mid-test.
      await flushUi(16)

      const dataPayrollHeader = Array.from(container!.querySelectorAll<HTMLButtonElement>('.attendance__admin-nav-group-header'))
        .find(button => button.textContent?.includes('Data & Payroll'))
      expect(dataPayrollHeader).toBeTruthy()
      if (dataPayrollHeader!.getAttribute('aria-expanded') === 'false') {
        dataPayrollHeader!.click()
        await flushUi(2)
      }
      const payrollCyclesNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-payroll-cycles"]')
      expect(payrollCyclesNav).toBeTruthy()
      payrollCyclesNav!.click()
      await flushUi(2)

      const section = container!.querySelector<HTMLElement>('[data-admin-section="attendance-admin-payroll-cycles"]')
      expect(section).toBeTruthy()
      expect(cycleListRequests).toContain(CYCLE_LIST_URL)
      await vi.waitFor(() => expect(section!.querySelectorAll('tbody tr')).toHaveLength(cycleRows.length), { timeout: 1000 })
      return section!
    }

    function sectionButton(section: HTMLElement, label: string): HTMLButtonElement {
      const button = Array.from(section.querySelectorAll<HTMLButtonElement>('button'))
        .find(candidate => candidate.textContent?.trim() === label)
      expect(button, `expected payroll cycle button "${label}"`).toBeTruthy()
      return button!
    }

    async function editCycle(section: HTMLElement, rowName: string): Promise<void> {
      const row = Array.from(section.querySelectorAll<HTMLTableRowElement>('tbody tr'))
        .find(candidate => candidate.querySelector('td')?.textContent?.trim() === rowName)
      expect(row, `expected payroll cycle row "${rowName}"`).toBeTruthy()
      const editButton = Array.from(row!.querySelectorAll<HTMLButtonElement>('button'))
        .find(candidate => candidate.textContent?.trim() === 'Edit')
      expect(editButton, `expected Edit on payroll cycle row "${rowName}"`).toBeTruthy()
      editButton!.click()
      await flushUi(2)
      expect(sectionButton(section, 'Update cycle')).toBeTruthy()
    }

    function setCycleStatus(section: HTMLElement, value: string): void {
      const select = section.querySelector<HTMLSelectElement>('#attendance-payroll-cycle-status')
      expect(select).toBeTruthy()
      select!.value = value
      select!.dispatchEvent(new Event('change', { bubbles: true }))
    }

    function inputValue(section: HTMLElement, selector: string): string {
      const input = section.querySelector<HTMLInputElement | HTMLSelectElement>(selector)
      expect(input, `expected input ${selector}`).toBeTruthy()
      return input!.value
    }

    async function clickUpdate(section: HTMLElement): Promise<void> {
      const button = sectionButton(section, 'Update cycle')
      expect(button.disabled).toBe(false)
      button.click()
      await flushUi(8)
      await vi.waitFor(() => expect(sectionButton(section, 'Update cycle').disabled).toBe(false), { timeout: 1000 })
    }

    it('rename only sends name and orgId', async () => {
      const section = await openPayrollCycles()
      await editCycle(section, 'May payroll')
      setInput(section, '#attendance-payroll-cycle-name', 'May payroll (revised)')
      await flushUi(2)
      await clickUpdate(section)

      // toEqual (not toMatchObject): untouched startDate/endDate/status/templateId must not ride along.
      expect(cycleUpdates).toEqual([
        { url: '/api/attendance/payroll-cycles/cycle-a/update', body: { name: 'May payroll (revised)', orgId: PAYROLL_ORG_ID } },
      ])
      expectCycleTrafficScoped()
    })

    it('status only sends status and orgId', async () => {
      const section = await openPayrollCycles()
      await editCycle(section, 'May payroll')
      setCycleStatus(section, 'closed')
      await flushUi(2)
      await clickUpdate(section)

      expect(cycleUpdates).toEqual([
        { url: '/api/attendance/payroll-cycles/cycle-a/update', body: { status: 'closed', orgId: PAYROLL_ORG_ID } },
      ])
      expectCycleTrafficScoped()
    })

    it('date only sends that date and orgId, and the next save diffs against the saved row', async () => {
      const section = await openPayrollCycles()
      await editCycle(section, 'May payroll')
      setInput(section, '#attendance-payroll-cycle-end', '2026-05-30')
      await flushUi(2)
      await clickUpdate(section)
      expect(cycleUpdates).toEqual([
        { url: '/api/attendance/payroll-cycles/cycle-a/update', body: { endDate: '2026-05-30', orgId: PAYROLL_ORG_ID } },
      ])

      setInput(section, '#attendance-payroll-cycle-start', '2026-05-02')
      await flushUi(2)
      await clickUpdate(section)
      expect(cycleUpdates).toHaveLength(2)
      expect(cycleUpdates[1]).toEqual({
        url: '/api/attendance/payroll-cycles/cycle-a/update',
        body: { startDate: '2026-05-02', orgId: PAYROLL_ORG_ID },
      })
      expectCycleTrafficScoped()
    })

    it('switching cycles compares against the newly selected cycle', async () => {
      const section = await openPayrollCycles()
      await editCycle(section, 'May payroll')
      setInput(section, '#attendance-payroll-cycle-name', 'Unsaved draft name')
      await flushUi(2)

      await editCycle(section, 'June payroll')
      expect(inputValue(section, '#attendance-payroll-cycle-name')).toBe('June payroll')
      setCycleStatus(section, 'closed')
      await flushUi(2)
      await clickUpdate(section)

      expect(cycleUpdates).toEqual([
        { url: '/api/attendance/payroll-cycles/cycle-b/update', body: { status: 'closed', orgId: PAYROLL_ORG_ID } },
      ])
      expectCycleTrafficScoped()
    })

    it('cancel and an empty diff make no request and show the not-modified notice', async () => {
      const section = await openPayrollCycles()
      await editCycle(section, 'May payroll')
      setInput(section, '#attendance-payroll-cycle-name', 'Discarded name')
      await flushUi(2)
      sectionButton(section, 'Cancel edit').click()
      await flushUi(2)
      expect(sectionButton(section, 'Create cycle')).toBeTruthy()
      expect(inputValue(section, '#attendance-payroll-cycle-name')).toBe('')

      // Re-selecting after cancel starts from the stored row, not the discarded input.
      await editCycle(section, 'May payroll')
      expect(inputValue(section, '#attendance-payroll-cycle-name')).toBe('May payroll')
      sectionButton(section, 'Update cycle').click()
      await flushUi(4)
      expect(cycleUpdates).toEqual([])
      expect(container!.textContent).toContain('Payroll cycle not modified.')

      // Changed and changed back, whitespace-only difference, and an emptied input: all net zero.
      setInput(section, '#attendance-payroll-cycle-name', 'Something else')
      await flushUi(2)
      setInput(section, '#attendance-payroll-cycle-name', 'May payroll ')
      setCycleStatus(section, 'closed')
      await flushUi(2)
      setCycleStatus(section, 'open')
      await flushUi(2)
      sectionButton(section, 'Update cycle').click()
      await flushUi(4)
      setInput(section, '#attendance-payroll-cycle-name', '')
      await flushUi(2)
      sectionButton(section, 'Update cycle').click()
      await flushUi(4)
      expect(cycleUpdates).toEqual([])
      expect(container!.textContent).toContain('Payroll cycle not modified.')
      expectCycleTrafficScoped()
    })

    it('a failed save keeps the typed input and the original baseline', async () => {
      cycleRows = [mayCycle({ status: 'closed' }), juneCycle()]
      cycleUpdateResponder = () => jsonResponse(409, {
        ok: false,
        error: { code: 'CONFLICT', message: 'Could not update this payroll cycle.' },
      })
      const section = await openPayrollCycles()
      await editCycle(section, 'May payroll')
      setCycleStatus(section, 'open')
      await flushUi(2)
      await clickUpdate(section)

      expect(cycleUpdates).toEqual([
        { url: '/api/attendance/payroll-cycles/cycle-a/update', body: { status: 'open', orgId: PAYROLL_ORG_ID } },
      ])
      expect(container!.querySelector('.attendance__status--error')).toBeTruthy()
      expect(inputValue(section, '#attendance-payroll-cycle-status')).toBe('open')
      expect(cycleRows[0]!.status).toBe('closed')

      // Saving again without typing sends the same diff: the failure did not move the baseline to the input.
      await clickUpdate(section)
      expect(cycleUpdates).toHaveLength(2)
      expect(cycleUpdates[1]!.body).toEqual({ status: 'open', orgId: PAYROLL_ORG_ID })

      // Back to the stored status plus a rename: only the rename differs from the original baseline.
      cycleUpdateResponder = null
      setCycleStatus(section, 'closed')
      setInput(section, '#attendance-payroll-cycle-name', 'May payroll (closed)')
      await flushUi(2)
      await clickUpdate(section)
      expect(cycleUpdates).toHaveLength(3)
      expect(cycleUpdates[2]).toEqual({
        url: '/api/attendance/payroll-cycles/cycle-a/update',
        body: { name: 'May payroll (closed)', orgId: PAYROLL_ORG_ID },
      })
      expectCycleTrafficScoped()
    })

    it('a list reload while editing does not resend the stale form fields', async () => {
      const section = await openPayrollCycles()
      await editCycle(section, 'May payroll')
      // Another admin moves the end date; this page reloads the list but keeps its open form.
      cycleRows[0]!.endDate = '2026-05-29'
      const listReadsBefore = cycleListRequests.length
      sectionButton(section, 'Reload cycles').click()
      await flushUi(4)
      expect(cycleListRequests.length).toBeGreaterThan(listReadsBefore)
      await vi.waitFor(() => expect(section.querySelector('tbody')?.textContent).toContain('2026-05-29'), { timeout: 1000 })
      expect(inputValue(section, '#attendance-payroll-cycle-end')).toBe('2026-05-31')

      setInput(section, '#attendance-payroll-cycle-name', 'May payroll (renamed)')
      await flushUi(2)
      await clickUpdate(section)

      expect(cycleUpdates).toEqual([
        { url: '/api/attendance/payroll-cycles/cycle-a/update', body: { name: 'May payroll (renamed)', orgId: PAYROLL_ORG_ID } },
      ])
      expect(cycleRows[0]!.endDate).toBe('2026-05-29')
      expectCycleTrafficScoped()
    })

    it('refreshes the saved form from the newer list row before diffing the next update', async () => {
      const section = await openPayrollCycles()
      await editCycle(section, 'May payroll')
      setInput(section, '#attendance-payroll-cycle-name', 'May payroll (renamed)')
      await flushUi(2)

      cycleUpdateResponder = ({ body }) => {
        const savedResponse = applyCycleUpdate('cycle-a', body)
        cycleRows[0]!.endDate = '2026-05-30'
        cycleUpdateResponder = null
        return savedResponse
      }
      await clickUpdate(section)

      expect(inputValue(section, '#attendance-payroll-cycle-end')).toBe('2026-05-30')

      setInput(section, '#attendance-payroll-cycle-end', '2026-05-31')
      await flushUi(2)
      await clickUpdate(section)

      expect(cycleUpdates).toEqual([
        { url: '/api/attendance/payroll-cycles/cycle-a/update', body: { name: 'May payroll (renamed)', orgId: PAYROLL_ORG_ID } },
        { url: '/api/attendance/payroll-cycles/cycle-a/update', body: { endDate: '2026-05-31', orgId: PAYROLL_ORG_ID } },
      ])
      expectCycleTrafficScoped()
    })

    it('a successful save with a failing list refresh takes the baseline from the save response', async () => {
      const section = await openPayrollCycles()
      await editCycle(section, 'May payroll')
      setInput(section, '#attendance-payroll-cycle-name', 'May payroll v2')
      await flushUi(2)
      cycleListFails = true
      const listReadsBefore = cycleListRequests.length
      await clickUpdate(section)

      expect(cycleUpdates).toEqual([
        { url: '/api/attendance/payroll-cycles/cycle-a/update', body: { name: 'May payroll v2', orgId: PAYROLL_ORG_ID } },
      ])
      // The refresh after the save ran and failed, so the in-page list still holds the pre-save row.
      expect(cycleListRequests.length).toBeGreaterThan(listReadsBefore)
      expect(section.querySelector('tbody')?.textContent).toContain('May payroll')
      expect(section.querySelector('tbody')?.textContent).not.toContain('May payroll v2')
      // The form reflects the saved row, not the stale list row.
      expect(inputValue(section, '#attendance-payroll-cycle-name')).toBe('May payroll v2')

      sectionButton(section, 'Update cycle').click()
      await flushUi(4)
      expect(cycleUpdates).toHaveLength(1)
      expect(container!.textContent).toContain('Payroll cycle not modified.')

      setCycleStatus(section, 'closed')
      await flushUi(2)
      await clickUpdate(section)
      expect(cycleUpdates).toHaveLength(2)
      expect(cycleUpdates[1]).toEqual({
        url: '/api/attendance/payroll-cycles/cycle-a/update',
        body: { status: 'closed', orgId: PAYROLL_ORG_ID },
      })
      expectCycleTrafficScoped()
    })

    // The rows above have no template and the template list is empty (the template select is disabled), so they
    // never compare a template. Here the list has two templates and May is bound to one of them.
    describe('a cycle bound to a payroll template', () => {
      const PAYROLL_TEMPLATES_URL = `/api/attendance/payroll-templates?orgId=${PAYROLL_ORG_ID}`
      const payrollTemplate = (id: string, name: string, isDefault: boolean) => ({
        id,
        orgId: PAYROLL_ORG_ID,
        name,
        timezone: 'UTC',
        startDay: 1,
        endDay: 31,
        endMonthOffset: 0,
        autoGenerate: false,
        isDefault,
        config: {},
      })
      let templateListRequests: string[] = []

      // Runs after the outer beforeEach: same cycle and fallback mocks, plus a template list.
      beforeEach(() => {
        cycleRows = [mayCycle({ templateId: 'tpl-a' }), juneCycle()]
        templateListRequests = []
        const outer = vi.mocked(apiFetch).getMockImplementation()
        expect(outer).toBeTruthy()
        vi.mocked(apiFetch).mockImplementation(async (input, init) => {
          const url = typeof input === 'string' ? input : input.url
          const method = String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase()
          if (url.startsWith('/api/attendance/payroll-templates?') && method === 'GET') {
            templateListRequests.push(url)
            return jsonResponse(200, {
              ok: true,
              data: { items: [payrollTemplate('tpl-a', 'Template A', true), payrollTemplate('tpl-b', 'Template B', false)] },
            })
          }
          return outer!(input, init)
        })
      })

      function templateOptions(section: HTMLElement): string[] {
        const select = section.querySelector<HTMLSelectElement>('#attendance-payroll-cycle-template')
        expect(select).toBeTruthy()
        return Array.from(select!.options).map(option => option.value)
      }

      function setCycleTemplate(section: HTMLElement, value: string): void {
        expect(templateOptions(section)).toContain(value)
        const select = section.querySelector<HTMLSelectElement>('#attendance-payroll-cycle-template')!
        select.value = value
        select.dispatchEvent(new Event('change', { bubbles: true }))
      }

      // Opens the section and selects May; fails unless the form really holds May's template.
      async function editTemplatedMay(): Promise<HTMLElement> {
        const section = await openPayrollCycles()
        expect(templateListRequests).toContain(PAYROLL_TEMPLATES_URL)
        const select = section.querySelector<HTMLSelectElement>('#attendance-payroll-cycle-template')
        expect(select).toBeTruthy()
        await vi.waitFor(() => expect(select!.disabled).toBe(false), { timeout: 1000 })
        expect(templateOptions(section)).toEqual(['', 'tpl-a', 'tpl-b'])
        await editCycle(section, 'May payroll')
        expect(inputValue(section, '#attendance-payroll-cycle-template')).toBe('tpl-a')
        return section
      }

      function expectTemplateTrafficScoped(): void {
        expect(templateListRequests.length).toBeGreaterThan(0)
        expect(templateListRequests.every(url => url === PAYROLL_TEMPLATES_URL)).toBe(true)
      }

      it('a rename sends only name and orgId, never the unchanged template', async () => {
        const section = await editTemplatedMay()
        setInput(section, '#attendance-payroll-cycle-name', 'May payroll (revised)')
        await flushUi(2)
        await clickUpdate(section)

        expect(cycleUpdates).toEqual([
          { url: '/api/attendance/payroll-cycles/cycle-a/update', body: { name: 'May payroll (revised)', orgId: PAYROLL_ORG_ID } },
        ])
        expect(cycleRows[0]!.templateId).toBe('tpl-a')
        expectTemplateTrafficScoped()
        expectCycleTrafficScoped()
      })

      it('changing only the template sends the new templateId and orgId, and the next save diffs against the saved template', async () => {
        const section = await editTemplatedMay()
        setCycleTemplate(section, 'tpl-b')
        await flushUi(2)
        await clickUpdate(section)
        expect(cycleUpdates).toEqual([
          { url: '/api/attendance/payroll-cycles/cycle-a/update', body: { templateId: 'tpl-b', orgId: PAYROLL_ORG_ID } },
        ])
        expect(inputValue(section, '#attendance-payroll-cycle-template')).toBe('tpl-b')

        // The saved row is the new baseline: saving again without a change makes no request.
        sectionButton(section, 'Update cycle').click()
        await flushUi(4)
        expect(cycleUpdates).toHaveLength(1)
        expect(container!.textContent).toContain('Payroll cycle not modified.')

        // A rename after it does not send the template again.
        setInput(section, '#attendance-payroll-cycle-name', 'May payroll on B')
        await flushUi(2)
        await clickUpdate(section)
        expect(cycleUpdates).toHaveLength(2)
        expect(cycleUpdates[1]).toEqual({
          url: '/api/attendance/payroll-cycles/cycle-a/update',
          body: { name: 'May payroll on B', orgId: PAYROLL_ORG_ID },
        })
        expect(cycleRows[0]!.templateId).toBe('tpl-b')
        expectTemplateTrafficScoped()
        expectCycleTrafficScoped()
      })

      it('going back to the stored template, or to Manual, sends nothing; a cycle without a template diffs against Manual', async () => {
        const section = await editTemplatedMay()
        setCycleTemplate(section, 'tpl-b')
        await flushUi(2)
        setCycleTemplate(section, 'tpl-a')
        await flushUi(2)
        sectionButton(section, 'Update cycle').click()
        await flushUi(4)
        expect(cycleUpdates).toEqual([])
        expect(container!.textContent).toContain('Payroll cycle not modified.')

        // Manual ('') is an emptied input and stays unsent, like the other fields: an edit cannot clear a template.
        setCycleTemplate(section, '')
        await flushUi(2)
        sectionButton(section, 'Update cycle').click()
        await flushUi(4)
        expect(cycleUpdates).toEqual([])

        // June has no template, so its baseline is Manual: closing it sends no templateId.
        await editCycle(section, 'June payroll')
        expect(inputValue(section, '#attendance-payroll-cycle-template')).toBe('')
        setCycleStatus(section, 'closed')
        await flushUi(2)
        await clickUpdate(section)
        expect(cycleUpdates).toEqual([
          { url: '/api/attendance/payroll-cycles/cycle-b/update', body: { status: 'closed', orgId: PAYROLL_ORG_ID } },
        ])
        expect(cycleRows[0]!.templateId).toBe('tpl-a')
        expectTemplateTrafficScoped()
        expectCycleTrafficScoped()
      })
    })
  })

  it('renders attendance groups as a list-detail manager with people inside the selected group', async () => {
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)

    const groupsNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-groups"]')
    expect(groupsNav).toBeTruthy()
    groupsNav!.click()
    await flushUi(4)

    const groupsSection = container!.querySelector<HTMLElement>('#attendance-admin-groups')
    expect(groupsSection).toBeTruthy()
    expect(window.getComputedStyle(groupsSection!).display).not.toBe('none')

    expect(groupsSection!.matches('[data-attendance-group-manager]')).toBe(true)
    expect(groupsSection!.querySelector('[data-attendance-group-list]')?.textContent).toContain('Ops Team')
    expect(groupsSection!.querySelector('[data-attendance-group-detail]')?.textContent).toContain('Basic info')
    const workflow = groupsSection!.querySelector<HTMLElement>('[aria-label="Attendance group setup stages"]')
    expect(workflow).toBeTruthy()
    expect(workflow!.querySelectorAll('[data-attendance-group-workflow-step]')).toHaveLength(4)
    expect(workflow!.textContent).toContain('Basic info')
    expect(workflow!.textContent).toContain('People')
    expect(workflow!.textContent).toContain('Work time')
    expect(workflow!.textContent).toContain('Rules')
    expect(groupsSection!.querySelector('#attendance-group-stage-basics')).toBeTruthy()
    expect(groupsSection!.querySelector('#attendance-group-stage-people')).toBeTruthy()
    expect(groupsSection!.querySelector('#attendance-group-stage-policies')).toBeTruthy()
    expect(groupsSection!.querySelector('#attendance-group-stage-schedule')).toBeTruthy()
    const basicsStage = workflow!.querySelector<HTMLButtonElement>('[data-attendance-group-workflow-step="basics"]')!
    const workTimeStage = workflow!.querySelector<HTMLButtonElement>('[data-attendance-group-workflow-step="schedule"]')!
    expect(basicsStage.getAttribute('aria-current')).toBe('step')
    expect(workTimeStage.getAttribute('aria-current')).toBeNull()
    workTimeStage.click()
    await flushUi(2)
    expect(groupsSection!.querySelector<HTMLElement>('#attendance-group-stage-basics')?.style.display).toBe('none')
    expect(groupsSection!.querySelector<HTMLElement>('#attendance-group-stage-schedule')?.style.display).not.toBe('none')
    expect(basicsStage.getAttribute('aria-current')).toBeNull()
    expect(workTimeStage.getAttribute('aria-current')).toBe('step')
    const rulesStage = workflow!.querySelector<HTMLButtonElement>('[data-attendance-group-workflow-step="policies"]')!
    rulesStage.click()
    await flushUi(2)
    expect(groupsSection!.querySelector<HTMLElement>('#attendance-group-stage-policies')?.style.display).not.toBe('none')
    expect(groupsSection!.querySelector('[data-attendance-group-people]')?.textContent).toContain('User picker')
    expect(groupsSection!.querySelector('[data-attendance-group-people]')?.textContent).toContain('Append selected user')
    expect(groupsSection!.querySelector('[data-attendance-group-people]')?.textContent).toContain('user-1')
    expect(groupsSection!.querySelector('[data-attendance-group-managers]')?.textContent).toContain('Owners')
    expect(groupsSection!.querySelector('[data-attendance-group-managers]')?.textContent).toContain('owner-1')
    expect(groupsSection!.querySelector('[data-attendance-group-managers]')?.textContent).toContain('Sub-owner')
    expect(groupsSection!.querySelector('[data-attendance-group-managers]')?.textContent).toContain('Owners are not counted as attendance people')
    expect(groupsSection!.querySelector('[data-attendance-group-manager-count]')?.textContent).toContain('1 owner')
    const summaryGrid = groupsSection!.querySelector<HTMLElement>('[data-attendance-group-summaries]')
    expect(summaryGrid).toBeTruthy()
    const rulePolicyCard = summaryGrid!.querySelector<HTMLElement>('[data-attendance-group-summary-card="rule-policy"]')
    expect(rulePolicyCard?.textContent).toContain('Ops Rules')
    expect(rulePolicyCard?.querySelector('[data-attendance-group-policy-line="work-window"]')?.textContent).toContain('09:00 - 18:00')
    expect(rulePolicyCard?.querySelector('[data-attendance-group-policy-line="working-days"]')?.textContent).toContain('Mon')
    expect(summaryGrid!.querySelector('[data-attendance-group-summary-card="work-time"]')?.textContent).toContain('Fixed shift')
    expect(groupsSection!.querySelector<HTMLSelectElement>('[data-attendance-group-type]')?.disabled).toBe(true)
    // A2 (A-class batch 2, 2026-08-22): the server does not reject a timezone change on an
    // existing group (unlike type, which 409s), so the field stays editable — locking it would be
    // a product decision this task was told not to make unilaterally. A same-risk-class warning
    // appears instead once a group is saved.
    expect(groupsSection!.querySelector<HTMLSelectElement>('[data-attendance-group-timezone]')?.disabled).toBe(false)
    // GATE-5097 P2-3: copy corrected to not claim shift times get reinterpreted (the live
    // calculation path never reads attendance_groups.timezone — see the code comment).
    expect(groupsSection!.querySelector('[data-attendance-group-timezone-change-warning]')?.textContent).toContain('Days already recorded keep the timezone they saved.')
    expect(summaryGrid!.querySelector('[data-attendance-group-summary-card="scheduling-coverage"]')?.textContent).toContain('Advanced scheduling owns rotation and coverage checks')
    expect(summaryGrid!.querySelector('[data-attendance-group-summary-card="comprehensive-hours"]')?.textContent).toContain('Review and reporting live in their own admin surface')
    expect(summaryGrid!.querySelector('[data-attendance-group-summary-card="punch-method"]')?.textContent).toContain('applies to all attendance groups')
    expect(summaryGrid!.querySelector('[data-attendance-group-summary-card="advanced-controls"]')?.textContent).toContain('No disabled fake controls')
    expect(summaryGrid!.querySelectorAll('input, textarea, select').length).toBe(0)
    expect(Array.from(summaryGrid!.querySelectorAll('button')).every(button => button.textContent?.trim().startsWith('Open'))).toBe(true)

    const beforeRuleDrawerCalls = vi.mocked(apiFetch).mock.calls.length
    const openRulePolicy = summaryGrid!.querySelector<HTMLButtonElement>('[data-attendance-group-summary-action="open-rule-policy-drawer"]')
    expect(openRulePolicy).toBeTruthy()
    openRulePolicy!.click()
    await flushUi(2)

    const ruleDrawer = groupsSection!.querySelector<HTMLElement>('[data-attendance-group-rule-policy-drawer]')
    expect(ruleDrawer).toBeTruthy()
    expect(ruleDrawer!.querySelector('[data-attendance-group-rule-policy-scope]')?.textContent).toContain('Group rule link')
    expect(ruleDrawer!.querySelector('[data-attendance-group-rule-policy-line="rule-set"]')?.textContent).toContain('Ops Rules')
    expect(ruleDrawer!.querySelector('[data-attendance-group-rule-policy-line="work-window"]')?.textContent).toContain('09:00 - 18:00')
    expect(ruleDrawer!.querySelector('[data-attendance-group-rule-policy-line="working-days"]')?.textContent).toContain('Mon')
    expect(ruleDrawer!.querySelector('[data-attendance-group-rule-policy-priority]')?.textContent).toContain('Date-specific priority preview')
    expect(ruleDrawer!.querySelector('[data-attendance-group-rule-policy-boundary]')?.textContent).toContain('Group-owned rule editing deferred')
    expect(ruleDrawer!.querySelectorAll('input, select, textarea').length).toBe(0)
    expect(vi.mocked(apiFetch).mock.calls.slice(beforeRuleDrawerCalls)).toHaveLength(0)

    ruleDrawer!.querySelector<HTMLButtonElement>('[data-attendance-group-rule-policy-close]')!.click()
    await flushUi(2)
    expect(groupsSection!.querySelector('[data-attendance-group-rule-policy-drawer]')).toBeNull()

    const beforeSavedDrawerCalls = vi.mocked(apiFetch).mock.calls.length
    const openWorkTime = summaryGrid!.querySelector<HTMLButtonElement>('[data-attendance-group-summary-action="open-work-time-drawer"]')
    expect(openWorkTime).toBeTruthy()
    openWorkTime!.click()
    await flushUi(2)

    const savedDrawer = groupsSection!.querySelector<HTMLElement>('[data-attendance-group-work-time-drawer]')
    expect(savedDrawer).toBeTruthy()
    expect(savedDrawer!.querySelectorAll('[data-attendance-group-work-time-option]').length).toBe(3)
    expect(savedDrawer!.querySelector('[data-attendance-group-work-time-selected]')?.textContent).toContain('Fixed shift')
    expect(savedDrawer!.querySelector('[data-attendance-group-work-time-lock]')?.textContent).toContain('Type changes are blocked')
    expect(savedDrawer!.querySelector<HTMLButtonElement>('[data-attendance-group-work-time-option="free_time"]')?.disabled).toBe(true)
    // A8: the drawer used to duplicate the "schedule" stage's weekly shift matrix verbatim; that
    // render is now removed from the drawer (the stage panel, covered separately below and in
    // "restores the live user picker, structured rule builder, and holiday month calendar
    // interactions", stays the single canonical place for it).
    expect(savedDrawer!.querySelector('[data-attendance-group-work-time-week-matrix]')).toBeNull()
    expect(savedDrawer!.querySelectorAll('[data-attendance-group-work-time-week-day]').length).toBe(0)
    expect(savedDrawer!.querySelector('[data-attendance-group-work-time-holidays]')?.textContent).toContain('Holiday calendar')
    expect(vi.mocked(apiFetch).mock.calls.slice(beforeSavedDrawerCalls)).toHaveLength(0)

    savedDrawer!.querySelector<HTMLButtonElement>('[data-attendance-group-work-time-close]')!.click()
    await flushUi(2)
    expect(groupsSection!.querySelector('[data-attendance-group-work-time-drawer]')).toBeNull()

    const newGroupButton = Array.from(groupsSection!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('New group'))
    expect(newGroupButton).toBeTruthy()
    newGroupButton!.click()
    await flushUi(2)

    expect(groupsSection!.querySelector('[data-attendance-group-detail]')?.textContent).toContain('New attendance group')
    expect(groupsSection!.querySelector<HTMLSelectElement>('[data-attendance-group-type]')?.disabled).toBe(false)
    // A2: timezone stays editable while creating a new group, and the change-warning (which is
    // scoped to editing an EXISTING group) does not show for a not-yet-saved one.
    expect(groupsSection!.querySelector<HTMLSelectElement>('[data-attendance-group-timezone]')?.disabled).toBe(false)
    expect(groupsSection!.querySelector('[data-attendance-group-timezone-change-warning]')).toBeNull()
    expect(groupsSection!.querySelector('[data-attendance-group-people]')?.textContent).toContain('Save the group before adding people.')
    expect(groupsSection!.querySelector('[data-attendance-group-managers]')?.textContent).toContain('Save the group before adding owners.')
    expect(groupsSection!.querySelector('[data-attendance-group-summary-card="rule-policy"]')?.textContent).toContain('Choose or save a group first')

    workTimeStage.click()
    await flushUi(2)
    const createSchedulePlaceholder = groupsSection!.querySelector<HTMLElement>('[data-attendance-group-schedule-create-placeholder]')
    expect(createSchedulePlaceholder?.textContent).toContain('Save basic info to unlock schedule preview')
    createSchedulePlaceholder!.querySelector<HTMLButtonElement>('[data-attendance-group-schedule-create-basics]')!.click()
    await flushUi(2)
    expect(groupsSection!.querySelector<HTMLElement>('#attendance-group-stage-basics')?.style.display).not.toBe('none')

    const draftOpenWorkTime = groupsSection!.querySelector<HTMLButtonElement>('[data-attendance-group-summary-action="open-work-time-drawer"]')
    expect(draftOpenWorkTime).toBeTruthy()
    draftOpenWorkTime!.click()
    await flushUi(2)

    const draftDrawer = groupsSection!.querySelector<HTMLElement>('[data-attendance-group-work-time-drawer]')
    expect(draftDrawer).toBeTruthy()
    const freeTimeOption = draftDrawer!.querySelector<HTMLButtonElement>('[data-attendance-group-work-time-option="free_time"]')
    expect(freeTimeOption).toBeTruthy()
    expect(freeTimeOption!.disabled).toBe(false)
    freeTimeOption!.click()
    await flushUi(2)

    expect(groupsSection!.querySelector<HTMLSelectElement>('[data-attendance-group-type]')?.value).toBe('free_time')
    expect(draftDrawer!.querySelector('[data-attendance-group-work-time-selected]')?.textContent).toContain('Free time')
    expect(draftDrawer!.querySelector('[data-attendance-group-work-time-draft]')?.textContent).toContain('selected type')
    // A8: the week-matrix markup is gone from the drawer for every type now (see the fixed-shift
    // assertion above), not just non-fixed-shift types — nothing left to assert null-for-type here.
    expect(draftDrawer!.querySelector('[data-attendance-group-work-time-holidays]')).toBeNull()
  })

  it('manages attendance group owners separately from attendance members', async () => {
    window.localStorage.setItem('tenantId', 'default')
    const managerUserId = 'manager-user-1'
    const existingOwnerId = 'owner-user-1'
    const managerPostBodies: Array<Record<string, unknown>> = []
    const deletedManagerIds: string[] = []
    const managers = [
      {
        id: 'manager-owner',
        groupId: 'group-a',
        userId: existingOwnerId,
        role: 'owner',
        createdBy: 'ops-admin',
        createdAt: '2026-05-29T08:00:00.000Z',
      },
    ]

    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = String(init?.method || 'GET').toUpperCase()
      if (url.startsWith('/api/attendance-admin/users/search')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              { id: managerUserId, email: 'manager@example.com', name: 'Manager User', role: 'employee', is_active: true, is_admin: false, last_login_at: null, created_at: '2026-05-29T00:00:00.000Z' },
              { id: existingOwnerId, email: 'owner@example.com', name: 'Ops Owner', role: 'employee', is_active: true, is_admin: false, last_login_at: null, created_at: '2026-05-29T00:00:00.000Z' },
            ],
          },
        })
      }
      if (url === '/api/attendance-admin/users/batch/resolve') {
        const body = JSON.parse(String(init?.body || '{}')) as { userIds?: string[] }
        const requested = Array.isArray(body.userIds) ? body.userIds : []
        return jsonResponse(200, {
          ok: true,
          data: {
            items: requested.map((userId) => ({
              id: userId,
              email: userId === managerUserId ? 'manager@example.com' : 'owner@example.com',
              name: userId === managerUserId ? 'Manager User' : 'Ops Owner',
              is_active: true,
            })),
          },
        })
      }
      if (url.includes('/api/attendance/rule-sets')) {
        return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
      }
      if (url.startsWith('/api/attendance/groups?') && method === 'GET') {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'group-a',
                name: 'Ops Team',
                code: 'ops-team',
                timezone: 'Asia/Shanghai',
                ruleSetId: null,
                attendanceType: 'fixed_shift',
                description: null,
                memberCount: 1,
              },
            ],
            total: 1,
          },
        })
      }
      if (url === '/api/attendance/groups/group-a/members' && method === 'GET') {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'member-1',
                groupId: 'group-a',
                userId: 'member-user-1',
                createdAt: '2026-05-29T08:00:00.000Z',
              },
            ],
            total: 1,
          },
        })
      }
      if (url === '/api/attendance/groups/group-a/managers' && method === 'GET') {
        return jsonResponse(200, { ok: true, data: { items: [...managers], total: managers.length } })
      }
      if (url === '/api/attendance/groups/group-a/managers' && method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        managerPostBodies.push(body)
        managers.push({
          id: 'manager-sub-owner',
          groupId: 'group-a',
          userId: String(body.userId),
          role: String(body.role || 'owner'),
          createdBy: 'ops-admin',
          createdAt: '2026-05-29T08:30:00.000Z',
        })
        return jsonResponse(200, { ok: true, data: managers.at(-1) })
      }
      if (url === '/api/attendance/groups/group-a/managers/manager-owner' && method === 'DELETE') {
        deletedManagerIds.push('manager-owner')
        const index = managers.findIndex(manager => manager.id === 'manager-owner')
        if (index >= 0) managers.splice(index, 1)
        return jsonResponse(200, { ok: true, data: { id: 'manager-owner' } })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)

    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-groups"]')!.click()
    await flushUi(4)

    const groupsSection = container!.querySelector<HTMLElement>('#attendance-admin-groups')!
    const managersSection = groupsSection.querySelector<HTMLElement>('[data-attendance-group-managers]')!
    expect(managersSection.textContent).toContain('Ops Owner')
    expect(groupsSection.querySelector('[data-attendance-group-list-member-count]')?.textContent).toContain('1 member')

    selectUserPicker(managersSection, '#attendance-group-manager-user-picker', managerUserId)
    const roleSelect = managersSection.querySelector<HTMLSelectElement>('[data-attendance-group-manager-role]')!
    roleSelect.value = 'sub_owner'
    roleSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)
    managersSection.querySelector<HTMLButtonElement>('[data-attendance-group-manager-add]')!.click()
    await flushUi(8)

    expect(managerPostBodies).toEqual([
      expect.objectContaining({
        userId: managerUserId,
        role: 'sub_owner',
      }),
    ])
    expect(managersSection.textContent).toContain('Manager User')
    expect(managersSection.textContent).toContain('Sub-owner')

    const existingOwnerRow = Array.from(managersSection.querySelectorAll<HTMLElement>('[data-attendance-group-manager-row]'))
      .find(row => row.textContent?.includes('Ops Owner'))
    expect(existingOwnerRow).toBeTruthy()
    existingOwnerRow!.querySelector<HTMLButtonElement>('[data-attendance-group-manager-remove]')!.click()
    await flushUi(8)

    expect(deletedManagerIds).toEqual(['manager-owner'])
    expect(Array.from(managersSection.querySelectorAll<HTMLElement>('[data-attendance-group-manager-row]')).some(row =>
      row.textContent?.includes('Ops Owner')
    )).toBe(false)
    expect(groupsSection.querySelector('[data-attendance-group-list-member-count]')?.textContent).toContain('1 member')
    expect(vi.mocked(apiFetch).mock.calls.some(([input, init]) =>
      String(input).includes('/api/attendance/groups/group-a/members')
      && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(init?.method || 'GET').toUpperCase())
    )).toBe(false)
  })

  it('filters, exports, copies, and deletes attendance groups from the list tools', async () => {
    const originalCreateObjectURL = URL.createObjectURL
    const originalRevokeObjectURL = URL.revokeObjectURL
    const createObjectURL = vi.fn(() => 'blob:attendance-groups')
    const revokeObjectURL = vi.fn()
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL })

    const savedGroups = [
      {
        id: 'group-a',
        name: 'Ops Team',
        code: 'ops-team',
        timezone: 'Asia/Shanghai',
        ruleSetId: 'rule-set-1',
        attendanceType: 'fixed_shift',
        description: 'Operations attendance group',
        memberCount: 3,
        createdAt: '2026-03-28T08:00:00.000Z',
        updatedAt: '2026-03-28T08:30:00.000Z',
      },
      {
        id: 'group-b',
        name: 'QA Team',
        code: 'qa-team',
        timezone: 'Asia/Shanghai',
        ruleSetId: null,
        attendanceType: 'scheduled_shift',
        description: 'Quality attendance group',
        memberCount: 0,
        createdAt: '2026-03-29T08:00:00.000Z',
        updatedAt: '2026-03-29T08:30:00.000Z',
      },
    ]
    const copyBodies: Array<Record<string, unknown>> = []
    const deletedGroupIds: string[] = []

    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = String(init?.method || 'GET').toUpperCase()
      if (url.includes('/api/attendance/rule-sets')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'rule-set-1',
                name: 'Ops Rules',
                scope: 'org',
                version: 3,
                config: {},
                isDefault: true,
              },
            ],
            total: 1,
          },
        })
      }
      if (url.startsWith('/api/attendance/groups?') && method === 'GET') {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [...savedGroups],
            total: savedGroups.length,
          },
        })
      }
      if (url === '/api/attendance/groups' && method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        copyBodies.push(body)
        const copied = {
          id: 'group-copy',
          name: String(body.name || 'Copied group'),
          code: 'ops-team-copy',
          timezone: String(body.timezone || 'Asia/Shanghai'),
          ruleSetId: typeof body.ruleSetId === 'string' ? body.ruleSetId : null,
          attendanceType: String(body.attendanceType || 'fixed_shift'),
          description: typeof body.description === 'string' ? body.description : null,
          memberCount: 0,
          createdAt: '2026-03-30T08:00:00.000Z',
          updatedAt: '2026-03-30T08:00:00.000Z',
        }
        savedGroups.unshift(copied)
        return jsonResponse(200, { ok: true, data: copied })
      }
      if (url === '/api/attendance/groups/group-b' && method === 'DELETE') {
        deletedGroupIds.push('group-b')
        const index = savedGroups.findIndex(group => group.id === 'group-b')
        if (index >= 0) savedGroups.splice(index, 1)
        return jsonResponse(200, { ok: true, data: { id: 'group-b' } })
      }
      if (url === '/api/attendance/groups/group-a/members') {
        return jsonResponse(200, { ok: true, data: { items: [], total: 3 } })
      }
      if (url === '/api/attendance/groups/group-copy/members') {
        return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
      }
      return emptyAttendanceResponse()
    })

    try {
      app = createAttendanceApp(AttendanceView, { mode: 'admin' })
      app.mount(container!)
      await flushUi(8)

      container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-groups"]')!.click()
      await flushUi(4)

      const groupsSection = container!.querySelector<HTMLElement>('#attendance-admin-groups')!
      const list = groupsSection.querySelector<HTMLElement>('[data-attendance-group-list]')!
      expect(list.textContent).toContain('2 groups')

      setInput(groupsSection, '#attendance-group-search', 'qa')
      await flushUi(2)
      expect(list.textContent).toContain('QA Team')
      expect(list.textContent).not.toContain('Ops Team')
      expect(list.textContent).toContain('1 of 2 groups')

      const ruleFilter = groupsSection.querySelector<HTMLSelectElement>('#attendance-group-rule-filter')!
      ruleFilter.value = 'rule-set-1'
      ruleFilter.dispatchEvent(new Event('change', { bubbles: true }))
      await flushUi(2)
      expect(list.textContent).toContain('No groups match')

      groupsSection.querySelector<HTMLButtonElement>('.attendance__group-list-tool-actions button:nth-child(2)')!.click()
      await flushUi(2)
      expect(list.textContent).toContain('Ops Team')
      expect(list.textContent).toContain('QA Team')

      const typeFilter = groupsSection.querySelector<HTMLSelectElement>('#attendance-group-type-filter')!
      typeFilter.value = 'fixed_shift'
      typeFilter.dispatchEvent(new Event('change', { bubbles: true }))
      await flushUi(2)
      expect(list.textContent).toContain('Ops Team')
      expect(list.textContent).not.toContain('QA Team')
      expect(list.textContent).toContain('1 of 2 groups')

      groupsSection.querySelector<HTMLButtonElement>('.attendance__group-list-tool-actions button:nth-child(2)')!.click()
      await flushUi(2)
      expect(list.textContent).toContain('Ops Team')
      expect(list.textContent).toContain('QA Team')

      groupsSection.querySelector<HTMLButtonElement>('[data-attendance-group-list-tools] .attendance__btn')!.click()
      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:attendance-groups')

      const qaRow = Array.from(groupsSection.querySelectorAll<HTMLElement>('[data-attendance-group-row]'))
        .find(row => row.textContent?.includes('QA Team'))
      expect(qaRow).toBeTruthy()
      expect(qaRow!.querySelector<HTMLButtonElement>('[data-attendance-group-row-edit]')?.textContent).toContain('Edit')
      const beforeEditCalls = vi.mocked(apiFetch).mock.calls.length
      qaRow!.querySelector<HTMLButtonElement>('[data-attendance-group-row-edit]')!.click()
      await flushUi(2)
      expect(vi.mocked(apiFetch).mock.calls.slice(beforeEditCalls).filter(([, init]) =>
        ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(init?.method || 'GET').toUpperCase())
      )).toEqual([])
      expect(groupsSection.querySelector('[data-attendance-group-schedule-type-placeholder]')?.textContent).toContain('Scheduled shift')
      expect(groupsSection.querySelector('[data-attendance-group-fixed-schedule-preview]')).toBeNull()

      const opsRow = Array.from(groupsSection.querySelectorAll<HTMLElement>('[data-attendance-group-row]'))
        .find(row => row.textContent?.includes('Ops Team'))
      expect(opsRow).toBeTruthy()
      expect(opsRow!.querySelector('[data-attendance-group-list-member-count]')?.textContent).toContain('3 members')
      opsRow!.querySelector<HTMLButtonElement>('[data-attendance-group-copy]')!.click()
      await flushUi(8)

      expect(copyBodies).toEqual([
        expect.objectContaining({
          name: 'Ops Team copy',
          code: null,
          timezone: 'Asia/Shanghai',
          ruleSetId: 'rule-set-1',
          attendanceType: 'fixed_shift',
          description: 'Operations attendance group',
        }),
      ])
      expect(list.textContent).toContain('Ops Team copy')
      expect(groupsSection.querySelector('[data-attendance-group-detail]')?.textContent).toContain('Ops Team copy')

      const qaRowForDelete = Array.from(groupsSection.querySelectorAll<HTMLElement>('[data-attendance-group-row]'))
        .find(row => row.textContent?.includes('QA Team'))
      expect(qaRowForDelete).toBeTruthy()
      qaRowForDelete!.querySelector<HTMLButtonElement>('[data-attendance-group-row-delete]')!.click()
      await flushUi(8)

      expect(confirmSpy).toHaveBeenCalledTimes(1)
      expect(deletedGroupIds).toEqual(['group-b'])
      expect(list.textContent).not.toContain('QA Team')
      expect(groupsSection.querySelector('[data-attendance-group-detail]')?.textContent).toContain('Ops Team copy')
      expect(vi.mocked(apiFetch).mock.calls.some(([input, init]) =>
        String(input).includes('/api/attendance/groups/group-b/members')
        && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(init?.method || 'GET').toUpperCase())
      )).toBe(false)
      expect(vi.mocked(apiFetch).mock.calls.some(([input, init]) =>
        String(input).includes('/api/attendance/assignments')
        && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(init?.method || 'GET').toUpperCase())
      )).toBe(false)
    } finally {
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: originalCreateObjectURL })
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: originalRevokeObjectURL })
      confirmSpy.mockRestore()
    }
  })

  it('loads route members and managers when plugin activation follows group hydration', async () => {
    const routeGroup = {
      id: 'group-a',
      name: 'Cold route group',
      code: 'cold',
      timezone: 'Asia/Shanghai',
      ruleSetId: 'rule-set-1',
      attendanceType: 'fixed_shift',
      description: 'Cold route activation',
      memberCount: 1,
    }
    attendanceGroupsData = [routeGroup]
    pluginHarness.initialPlugins = []
    pluginHarness.fetchPlugins.mockImplementation(async () => {
      pluginHarness.plugins!.value = [{ name: 'plugin-attendance', status: 'active' }]
    })

    app = createAttendanceApp(AttendanceView, {
      mode: 'admin',
      routeGroupContext: {
        group: routeGroup,
        step: 'schedule',
        surface: null,
        returnTo: '/attendance?tab=admin&section=attendance-admin-groups',
      },
    })
    app.mount(container!)
    await flushUi(10)

    const requestedUrls = vi.mocked(apiFetch).mock.calls.map(([input]) => String(input))
    expect(requestedUrls).toContain('/api/attendance/groups/group-a/members')
    expect(requestedUrls).toContain('/api/attendance/groups/group-a/managers')
  })

  it('keeps a direct group route authoritative through delayed list hydration and stable prop rerenders', async () => {
    const listedGroup = {
      id: 'group-a',
      name: 'Fresh listed group',
      code: 'fresh',
      timezone: 'Asia/Shanghai',
      ruleSetId: 'rule-set-1',
      attendanceType: 'fixed_shift',
      description: 'Fresh list value',
      memberCount: 1,
    }
    const routeGroupContext = ref({
      group: {
        ...listedGroup,
        name: 'Probe snapshot',
        code: 'probe',
        description: 'Probe value',
      },
      step: 'schedule' as const,
      surface: null,
      returnTo: '/attendance?tab=admin&section=attendance-admin-groups',
    })
    attendanceGroupsData = [listedGroup]
    const fallback = vi.mocked(apiFetch).getMockImplementation()!
    let resolveGroups!: (response: Response) => void
    const delayedGroups = new Promise<Response>((resolve) => {
      resolveGroups = resolve
    })
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = String(init?.method || 'GET').toUpperCase()
      if (url.startsWith('/api/attendance/groups?') && method === 'GET') {
        return delayedGroups
      }
      return fallback(input, init)
    })

    const Root = defineComponent({
      setup() {
        return () => h(AttendanceView, {
          mode: 'admin',
          routeGroupContext: routeGroupContext.value,
        })
      },
    })
    app = createAttendanceApp(Root)
    app.mount(container!)
    await flushUi(8)

    const requestedUrls = vi.mocked(apiFetch).mock.calls.map(([input]) => String(input))
    expect(requestedUrls).toContain('/api/attendance/groups/group-a/members')
    expect(requestedUrls).toContain('/api/attendance/groups/group-a/managers')

    resolveGroups(jsonResponse(200, {
      ok: true,
      data: { items: [listedGroup], total: 1 },
    }))
    await flushUi(8)

    const nameInput = container!.querySelector<HTMLInputElement>('#attendance-group-name')!
    expect(nameInput.value).toBe('Fresh listed group')
    expect(container!.querySelector('[data-attendance-group-workflow-step="schedule"]')?.getAttribute('aria-current')).toBe('step')

    nameInput.value = 'Unsaved operator edit'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    routeGroupContext.value = {
      ...routeGroupContext.value,
      group: { ...routeGroupContext.value.group },
    }
    await flushUi(4)

    expect(nameInput.value).toBe('Unsaved operator edit')
    expect(container!.querySelector('[data-attendance-group-workflow-step="schedule"]')?.getAttribute('aria-current')).toBe('step')
  })

  it('keeps route group A authoritative after a stale list selection changes the editor to group B', async () => {
    const routeGroup = {
      id: 'group-a',
      name: 'Route group A',
      code: 'route-a',
      timezone: 'Asia/Shanghai',
      ruleSetId: 'rule-set-1',
      attendanceType: 'fixed_shift',
      description: 'Route-owned group',
      memberCount: 1,
    }
    const staleGroup = {
      ...routeGroup,
      id: 'group-b',
      name: 'Stale list group B',
      code: 'route-b',
    }
    attendanceGroupsData = [routeGroup, staleGroup]
    const openGroupRoute = vi.fn()

    app = createAttendanceApp(AttendanceView, {
      mode: 'admin',
      routeGroupContext: {
        group: routeGroup,
        step: 'schedule',
        surface: null,
        returnTo: '/attendance?tab=admin&section=attendance-admin-groups',
      },
      onOpenGroupRoute: openGroupRoute,
    })
    app.mount(container!)
    await flushUi(8)

    const staleRow = Array.from(container!.querySelectorAll<HTMLElement>('[data-attendance-group-row]'))
      .find(row => row.textContent?.includes('Stale list group B'))
    expect(staleRow).toBeTruthy()
    staleRow!.querySelector<HTMLButtonElement>('.attendance__group-list-main')!.click()
    await flushUi(4)

    container!.querySelector<HTMLButtonElement>('[data-attendance-group-workflow-step="schedule"]')!.click()
    await flushUi(2)
    container!.querySelector<HTMLButtonElement>('[data-attendance-group-fixed-schedule-assignments-open]')!.click()
    await flushUi(2)

    expect(openGroupRoute).toHaveBeenCalledWith({
      groupId: 'group-a',
      step: 'schedule',
      surface: 'assignments',
    })
  })

  it('preserves the route group and stage after save or copy and leaves after deleting the route group', async () => {
    const routeGroup = {
      id: 'group-a',
      name: 'Route group',
      code: 'route',
      timezone: 'Asia/Shanghai',
      ruleSetId: 'rule-set-1',
      attendanceType: 'fixed_shift',
      description: 'Route-owned group',
      memberCount: 1,
    }
    attendanceGroupsData = [routeGroup]
    const fallback = vi.mocked(apiFetch).getMockImplementation()!
    const clearSection = vi.fn()
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = String(init?.method || 'GET').toUpperCase()
      if (url === '/api/attendance/groups/group-a/update' && method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        Object.assign(routeGroup, body)
        return jsonResponse(200, { ok: true, data: { ...routeGroup } })
      }
      if (url === '/api/attendance/groups' && method === 'POST') {
        const copied = { ...routeGroup, id: 'group-copy', name: 'Route group copy' }
        attendanceGroupsData = [copied, routeGroup]
        return jsonResponse(200, { ok: true, data: copied })
      }
      if (url === '/api/attendance/groups/group-a' && method === 'DELETE') {
        attendanceGroupsData = []
        return jsonResponse(200, { ok: true, data: { id: 'group-a' } })
      }
      return fallback(input, init)
    })

    try {
      app = createAttendanceApp(AttendanceView, {
        mode: 'admin',
        routeGroupContext: {
          group: { ...routeGroup },
          step: 'schedule',
          surface: null,
          returnTo: '/attendance?tab=admin&section=attendance-admin-groups',
        },
        onClearSection: clearSection,
      })
      app.mount(container!)
      await flushUi(8)

      setInput(container!, '#attendance-group-name', 'Saved route group')
      container!.querySelector<HTMLButtonElement>('#attendance-group-stage-basics .attendance__btn--primary')!.click()
      await flushUi(8)

      expect(container!.querySelector<HTMLInputElement>('#attendance-group-name')?.value).toBe('Saved route group')
      expect(container!.querySelector('[data-attendance-group-workflow-step="schedule"]')?.getAttribute('aria-current')).toBe('step')

      const routeRow = Array.from(container!.querySelectorAll<HTMLElement>('[data-attendance-group-row]'))
        .find(row => row.textContent?.includes('Saved route group'))
      routeRow!.querySelector<HTMLButtonElement>('[data-attendance-group-copy]')!.click()
      await flushUi(8)

      expect(container!.querySelector<HTMLInputElement>('#attendance-group-name')?.value).toBe('Saved route group')
      expect(container!.querySelector('[data-attendance-group-workflow-step="schedule"]')?.getAttribute('aria-current')).toBe('step')

      const listCallsBeforeDelete = vi.mocked(apiFetch).mock.calls.filter(([input, init]) =>
        String(input).startsWith('/api/attendance/groups?')
        && String(init?.method || 'GET').toUpperCase() === 'GET'
      ).length
      container!.querySelector<HTMLButtonElement>('[data-attendance-group-delete]')!.click()
      await flushUi(6)

      expect(clearSection).toHaveBeenCalledTimes(1)
      expect(vi.mocked(apiFetch).mock.calls.filter(([input, init]) =>
        String(input).startsWith('/api/attendance/groups?')
        && String(init?.method || 'GET').toUpperCase() === 'GET'
      )).toHaveLength(listCallsBeforeDelete)
    } finally {
      confirmSpy.mockRestore()
    }
  })

  it('keeps the saved response authoritative when the route group is outside the first list page', async () => {
    const routeGroup = {
      id: 'group-a',
      name: 'Probe snapshot',
      code: 'probe',
      timezone: 'Asia/Shanghai',
      ruleSetId: 'rule-set-1',
      attendanceType: 'fixed_shift',
      description: 'Outside first page',
      memberCount: 1,
    }
    const savedNames: string[] = []
    const fallback = vi.mocked(apiFetch).getMockImplementation()!
    let listCalls = 0
    let resolveOldestList!: (response: Response) => void
    const oldestList = new Promise<Response>((resolve) => {
      resolveOldestList = resolve
    })
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = String(init?.method || 'GET').toUpperCase()
      if (url.startsWith('/api/attendance/groups?') && method === 'GET') {
        listCalls += 1
        if (listCalls === 1) return oldestList
        return jsonResponse(200, { ok: true, data: { items: [], total: 250, page: 1, pageSize: 200 } })
      }
      if (url === '/api/attendance/groups/group-a/update' && method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        savedNames.push(String(body.name))
        return jsonResponse(200, { ok: true, data: { ...routeGroup, ...body } })
      }
      return fallback(input, init)
    })

    app = createAttendanceApp(AttendanceView, {
      mode: 'admin',
      routeGroupContext: {
        group: routeGroup,
        step: 'schedule',
        surface: null,
        returnTo: '/attendance?tab=admin&section=attendance-admin-groups',
      },
    })
    app.mount(container!)
    await flushUi(8)

    const save = () => container!
      .querySelector<HTMLButtonElement>('#attendance-group-stage-basics .attendance__btn--primary')!
      .click()
    setInput(container!, '#attendance-group-name', 'First saved value')
    save()
    await flushUi(8)
    expect(container!.querySelector<HTMLInputElement>('#attendance-group-name')?.value).toBe('First saved value')

    resolveOldestList(jsonResponse(200, {
      ok: true,
      data: { items: [routeGroup], total: 250, page: 1, pageSize: 200 },
    }))
    await flushUi(8)
    expect(container!.querySelector<HTMLInputElement>('#attendance-group-name')?.value).toBe('First saved value')

    setInput(container!, '#attendance-group-name', 'Second saved value')
    save()
    await flushUi(8)
    expect(savedNames).toEqual(['First saved value', 'Second saved value'])
    expect(container!.querySelector<HTMLInputElement>('#attendance-group-name')?.value).toBe('Second saved value')
  })

  it('keeps attendance setup flows on user pickers and resolved labels instead of UUID handoffs', async () => {
    window.localStorage.setItem('tenantId', 'default')
    const memberUserId = '11111111-1111-4111-8111-111111111111'
    const shiftUserId = '22222222-2222-4222-8222-222222222222'
    const rotationUserId = '33333333-3333-4333-8333-333333333333'
    const memberPostBodies: unknown[] = []
    const resolvedUsers = new Map([
      [memberUserId, { id: memberUserId, email: 'mei.member@example.com', name: 'Mei Member', is_active: true }],
      [shiftUserId, { id: shiftUserId, email: 'shift.owner@example.com', name: 'Shift Owner', is_active: true }],
      [rotationUserId, { id: rotationUserId, email: 'rotation.owner@example.com', name: 'Rotation Owner', is_active: true }],
    ])
    const groupMembers: Array<{ id: string, groupId: string, userId: string, createdAt: string }> = []

    vi.mocked(apiFetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = String(init?.method || 'GET').toUpperCase()
      if (url.startsWith('/api/attendance-admin/users/search')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              { id: memberUserId, email: 'mei.member@example.com', name: 'Mei Member', role: 'employee', is_active: true, is_admin: false, last_login_at: null, created_at: '2026-05-28T00:00:00.000Z' },
              { id: shiftUserId, email: 'shift.owner@example.com', name: 'Shift Owner', role: 'employee', is_active: true, is_admin: false, last_login_at: null, created_at: '2026-05-28T00:00:00.000Z' },
              { id: rotationUserId, email: 'rotation.owner@example.com', name: 'Rotation Owner', role: 'employee', is_active: true, is_admin: false, last_login_at: null, created_at: '2026-05-28T00:00:00.000Z' },
            ],
          },
        })
      }
      if (url === '/api/attendance-admin/users/batch/resolve') {
        const body = JSON.parse(String(init?.body || '{}')) as { userIds?: string[] }
        const requested = Array.isArray(body.userIds) ? body.userIds : []
        return jsonResponse(200, {
          ok: true,
          data: {
            requested: requested.length,
            items: requested.map((userId) => resolvedUsers.get(userId)).filter(Boolean),
            missingUserIds: requested.filter((userId) => !resolvedUsers.has(userId)),
            inactiveUserIds: [],
          },
        })
      }
      if (url === '/api/attendance/groups/group-a/members' && method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}'))
        memberPostBodies.push(body)
        const createdUserIds = Array.isArray(body.userIds) ? body.userIds : []
        groupMembers.splice(0, groupMembers.length, ...createdUserIds.map((userId: string, index: number) => ({
          id: `member-${index}`,
          groupId: 'group-a',
          userId,
          createdAt: '2026-05-28T08:00:00.000Z',
        })))
        return jsonResponse(200, { ok: true, data: { items: groupMembers, total: groupMembers.length } })
      }
      if (url === '/api/attendance/groups/group-a/members') {
        return jsonResponse(200, { ok: true, data: { items: groupMembers, total: groupMembers.length } })
      }
      if (url.startsWith('/api/attendance/groups?')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              { id: 'group-a', name: 'Operations floor', code: 'ops_floor', timezone: 'Asia/Shanghai', ruleSetId: null },
            ],
            total: 1,
          },
        })
      }
      if (url.includes('/api/attendance/shifts')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              { id: 'shift-a', name: 'Day shift', timezone: 'UTC', workStartTime: '09:00', workEndTime: '18:00', isOvernight: false, lateGraceMinutes: 10, earlyGraceMinutes: 10, roundingMinutes: 5, workingDays: [1, 2, 3, 4, 5] },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/rotation-rules')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              { id: 'rot-1', name: 'Two shift', timezone: 'UTC', shiftSequence: ['shift-a'], isActive: true },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/assignments')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                assignment: { id: 'assignment-a', userId: shiftUserId, shiftId: 'shift-a', startDate: '2026-05-01', endDate: null, isActive: true },
                shift: { id: 'shift-a', name: 'Day shift', timezone: 'UTC', workStartTime: '09:00', workEndTime: '18:00', isOvernight: false, lateGraceMinutes: 10, earlyGraceMinutes: 10, roundingMinutes: 5, workingDays: [1, 2, 3, 4, 5] },
              },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/rotation-assignments')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                assignment: { id: 'rotation-assignment-a', userId: rotationUserId, rotationRuleId: 'rot-1', startDate: '2026-05-01', endDate: null, isActive: true },
                rotation: { id: 'rot-1', name: 'Two shift', timezone: 'UTC', shiftSequence: ['shift-a'], isActive: true },
              },
            ],
          },
        })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(10)

    const groupsNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-groups"]')
    expect(groupsNav).toBeTruthy()
    groupsNav!.click()
    await flushUi(4)

    const people = container!.querySelector<HTMLElement>('[data-attendance-group-people]')
    expect(people).toBeTruthy()
    selectUserPicker(people!, '#attendance-group-member-user-picker', memberUserId)
    await flushUi(2)

    const addButton = Array.from(people!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Add members'))
    expect(addButton).toBeTruthy()
    expect(addButton!.disabled).toBe(false)
    addButton!.click()
    await flushUi(10)

    expect(memberPostBodies).toEqual([{ userIds: [memberUserId] }])
    expect(people!.querySelector('[data-attendance-group-member-label]')?.textContent).toContain('Mei Member')
    expect(people!.querySelector('[data-attendance-group-member-secondary]')?.textContent).toContain('mei.member@example.com')

    const assignmentsSection = container!.querySelector<HTMLElement>('#attendance-admin-assignments')
    expect(assignmentsSection).toBeTruthy()
    expect(assignmentsSection!.querySelector('[data-attendance-assignment-user-label]')?.textContent).toContain('Shift Owner')
    expect(assignmentsSection!.querySelector('[data-attendance-assignment-user-secondary]')?.textContent).toContain('shift.owner@example.com')

    const rotationsSection = container!.querySelector<HTMLElement>('#attendance-admin-rotation-assignments')
    expect(rotationsSection).toBeTruthy()
    expect(rotationsSection!.querySelector('[data-attendance-rotation-assignment-user-label]')?.textContent).toContain('Rotation Owner')
    expect(rotationsSection!.querySelector('[data-attendance-rotation-assignment-user-secondary]')?.textContent).toContain('rotation.owner@example.com')
  })

  async function openAttendanceGroupPunchCard(): Promise<HTMLElement> {
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-groups"]')!.click()
    await flushUi(4)
    const card = container!.querySelector<HTMLElement>('[data-attendance-group-summary-card="punch-method"]')
    expect(card).toBeTruthy()
    return card!
  }

  it('surfaces live workspace-level punch policy in the group punch-method card', async () => {
    attendanceSettingsData = {
      ipAllowlist: ['10.0.0.0/8', '192.168.0.0/16'],
      geoFence: { lat: 31.2, lng: 121.5, radiusMeters: 200 },
      minPunchIntervalMinutes: 5,
    }
    const card = await openAttendanceGroupPunchCard()
    // PM2: explicit workspace-level framing; never group-specific
    expect(card.textContent).toContain('applies to all attendance groups')
    expect(card.textContent).not.toContain("this group's punch")
    // PM1: live values rendered per field
    expect(card.querySelector('[data-attendance-group-punch-line="ip"]')?.textContent).toContain('Restricted to 2 address range(s)')
    expect(card.querySelector('[data-attendance-group-punch-line="geofence"]')?.textContent).toContain('Geofence enabled · 200 m radius')
    expect(card.querySelector('[data-attendance-group-punch-line="interval"]')?.textContent).toContain('5 minutes')
    // raw IP ranges are never exposed (count only)
    expect(card.textContent).not.toContain('10.0.0.0/8')
    expect(card.textContent).not.toContain('192.168.0.0/16')
  })

  it('opens a read-only group punch-method drawer without issuing API writes', async () => {
    attendanceSettingsData = {
      ipAllowlist: ['10.0.0.0/8', '192.168.0.0/16'],
      geoFence: { lat: 31.2, lng: 121.5, radiusMeters: 200 },
      minPunchIntervalMinutes: 5,
    }
    const card = await openAttendanceGroupPunchCard()
    const openDrawer = card.querySelector<HTMLButtonElement>('[data-attendance-group-summary-action="open-punch-method-drawer"]')
    expect(openDrawer).toBeTruthy()

    const beforeCalls = vi.mocked(apiFetch).mock.calls.length
    openDrawer!.click()
    await flushUi(2)

    const drawer = container!.querySelector<HTMLElement>('[data-attendance-group-punch-method-drawer]')
    expect(drawer).toBeTruthy()
    expect(drawer!.querySelector('[data-attendance-group-punch-method-scope]')?.textContent).toContain('Workspace-level policy')
    expect(drawer!.querySelector('[data-attendance-group-punch-method-line="ip"]')?.textContent).toContain('Restricted to 2 address range(s)')
    expect(drawer!.querySelector('[data-attendance-group-punch-method-line="geofence"]')?.textContent).toContain('Geofence enabled · 200 m radius')
    expect(drawer!.querySelector('[data-attendance-group-punch-method-line="interval"]')?.textContent).toContain('5 minutes')
    expect(drawer!.querySelector('[data-attendance-group-punch-method-boundary]')?.textContent).toContain('Group-owned controls deferred')
    expect(drawer!.querySelectorAll('input, select, textarea').length).toBe(0)
    expect(drawer!.textContent).not.toContain('10.0.0.0/8')
    expect(drawer!.textContent).not.toContain('192.168.0.0/16')
    expect(vi.mocked(apiFetch).mock.calls.slice(beforeCalls)).toHaveLength(0)

    drawer!.querySelector<HTMLButtonElement>('[data-attendance-group-punch-method-close]')!.click()
    await flushUi(2)
    expect(container!.querySelector('[data-attendance-group-punch-method-drawer]')).toBeNull()
  })

  it('renders default punch policy as unrestricted in the group punch-method card', async () => {
    attendanceSettingsData = null
    const card = await openAttendanceGroupPunchCard()
    // PM3: a successfully-loaded (empty) settings object is a real workspace default
    expect(card.querySelector('[data-attendance-group-punch-line="ip"]')?.textContent).toContain('No IP restriction')
    expect(card.querySelector('[data-attendance-group-punch-line="geofence"]')?.textContent).toContain('No geofence')
    expect(card.querySelector('[data-attendance-group-punch-line="interval"]')?.textContent).toContain('1 minute')
  })

  it('shows a neutral punch policy (not unrestricted) when workspace settings are unavailable', async () => {
    // F1: settings failed/forbidden/not-loaded must NOT be reported as a confident
    // "No IP restriction / No geofence" policy (design §5.1 honesty constraint).
    attendanceSettingsFail = true
    const card = await openAttendanceGroupPunchCard()
    expect(card.textContent).not.toContain('No IP restriction')
    expect(card.textContent).not.toContain('No geofence')
    expect(card.querySelector('[data-attendance-group-punch-line="ip"]')).toBeNull()
    expect(card.querySelector('[data-attendance-group-punch-line="status"]')?.textContent).toContain('Unavailable')
    // workspace-level framing still present; only the values are withheld
    expect(card.textContent).toContain('applies to all attendance groups')
  })

  it('refreshes the punch card after saving workspace settings without a reload (F2)', async () => {
    attendanceSettingsData = {
      ipAllowlist: ['10.0.0.0/8'],
      geoFence: { lat: 1, lng: 2, radiusMeters: 100 },
      minPunchIntervalMinutes: 2,
    }
    const card = await openAttendanceGroupPunchCard()
    // old policy visible
    expect(card.querySelector('[data-attendance-group-punch-line="ip"]')?.textContent).toContain('Restricted to 1 address range(s)')
    expect(card.querySelector('[data-attendance-group-punch-line="geofence"]')?.textContent).toContain('100 m radius')
    expect(card.querySelector('[data-attendance-group-punch-line="interval"]')?.textContent).toContain('2 minutes')

    // save new settings through the only edit path (Settings surface)
    attendanceSettingsSaveData = {
      ipAllowlist: ['10.0.0.0/8', '192.168.0.0/16'],
      geoFence: { lat: 1, lng: 2, radiusMeters: 300 },
      minPunchIntervalMinutes: 7,
    }
    const saveButton = Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Save settings'))
    expect(saveButton).toBeTruthy()
    saveButton!.click()
    await flushUi(4)

    // punch card reflects the saved policy immediately (no admin reload)
    const refreshed = container!.querySelector<HTMLElement>('[data-attendance-group-summary-card="punch-method"]')!
    expect(refreshed.querySelector('[data-attendance-group-punch-line="ip"]')?.textContent).toContain('Restricted to 2 address range(s)')
    expect(refreshed.querySelector('[data-attendance-group-punch-line="geofence"]')?.textContent).toContain('300 m radius')
    expect(refreshed.querySelector('[data-attendance-group-punch-line="interval"]')?.textContent).toContain('7 minutes')
    expect(refreshed.textContent).not.toContain('100 m radius')
  })

  it('loads shiftCompliance into the config card, edits/clears caps, and PUTs only { shiftCompliance }', async () => {
    attendanceSettingsData = {
      shiftCompliance: { enforcement: 'block', dailyMaxMinutes: 480, weeklyMaxMinutes: null, monthlyMaxMinutes: null },
    }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    // Drain BOTH admin loads — fetchPlugins→loadAdminData and the orgId-watch reload — before reading or
    // editing, so settingsLoading has settled (a late load would otherwise disable the save button and
    // reset the form).
    await flushUi(16)

    // Load: existing shiftCompliance maps into the card (number → string; null → '').
    const daily = container!.querySelector<HTMLInputElement>('[data-shift-compliance="daily"]')
    const weekly = container!.querySelector<HTMLInputElement>('[data-shift-compliance="weekly"]')
    const monthly = container!.querySelector<HTMLInputElement>('[data-shift-compliance="monthly"]')
    const enforcement = container!.querySelector<HTMLSelectElement>('[data-shift-compliance="enforcement"]')
    expect(Boolean(daily && weekly && monthly && enforcement)).toBe(true)
    expect(daily!.value).toBe('480')
    expect(weekly!.value).toBe('')
    expect(monthly!.value).toBe('')
    expect(enforcement!.value).toBe('block')

    // Edit: clear the daily cap (empty = not enforced) and set a weekly cap; leave enforcement = block.
    daily!.value = ''
    daily!.dispatchEvent(new Event('input'))
    weekly!.value = '1200'
    weekly!.dispatchEvent(new Event('input'))
    await flushUi(2)

    // Sanity: the edit survived (no late load reset it) before we save.
    expect(weekly!.value).toBe('1200')
    const saveButton = container!.querySelector<HTMLButtonElement>('[data-shift-compliance="save"]')
    expect(saveButton).toBeTruthy()
    saveButton!.click()
    await flushUi(6)

    // The PUT body must be EXACTLY { shiftCompliance: {...} } — toEqual (not toMatchObject) so any other
    // policy key (autoAbsence / punchPolicy / …) leaking in would fail. Cleared cap -> null; edited -> int.
    const settingsPuts = vi.mocked(apiFetch).mock.calls.filter(([url, init]) =>
      String(url).includes('/api/attendance/settings')
      && String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase() === 'PUT')
    expect(settingsPuts).toHaveLength(1)
    const body = JSON.parse(String((settingsPuts[0][1] as { body?: string } | undefined)?.body || '{}'))
    expect(body).toEqual({
      shiftCompliance: {
        enforcement: 'block',
        dailyMaxMinutes: null,
        weeklyMaxMinutes: 1200,
        monthlyMaxMinutes: null,
      },
    })
  })

  it('loads overtimeBankPolicy into the config card, toggles a source, and PUTs only { overtimeBankPolicy }', async () => {
    attendanceSettingsData = {
      overtimeBankPolicy: { enabled: true, pooledSources: ['restday'], maxMinutesPerPeriod: 600, validityDays: 90 },
    }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const enabled = container!.querySelector<HTMLInputElement>('[data-overtime-bank="enabled"]')
    const workday = container!.querySelector<HTMLInputElement>('[data-overtime-bank-source="workday"]')
    const restday = container!.querySelector<HTMLInputElement>('[data-overtime-bank-source="restday"]')
    const cap = container!.querySelector<HTMLInputElement>('[data-overtime-bank="cap"]')
    const validity = container!.querySelector<HTMLInputElement>('[data-overtime-bank="validity"]')
    expect(Boolean(enabled && workday && restday && cap && validity)).toBe(true)
    expect(enabled!.checked).toBe(true)
    expect(restday!.checked).toBe(true)
    expect(workday!.checked).toBe(false)
    expect(cap!.value).toBe('600')
    expect(validity!.value).toBe('90')
    // §6 legal floor: statutory_holiday is never offered in the UI.
    expect(container!.querySelector('[data-overtime-bank-source="statutory_holiday"]')).toBeNull()

    // Edit: add workday to the pool, clear the cap (→ 0 = no cap), shorten validity to 30 days.
    workday!.click()
    cap!.value = ''
    cap!.dispatchEvent(new Event('input'))
    validity!.value = '30'
    validity!.dispatchEvent(new Event('input'))
    await flushUi(2)
    expect(workday!.checked).toBe(true)

    const saveButton = container!.querySelector<HTMLButtonElement>('[data-overtime-bank="save"]')
    expect(saveButton).toBeTruthy()
    saveButton!.click()
    await flushUi(6)

    // PUT body must be EXACTLY { overtimeBankPolicy: {...} } — toEqual so any other policy leaking in fails.
    const settingsPuts = vi.mocked(apiFetch).mock.calls.filter(([url, init]) =>
      String(url).includes('/api/attendance/settings')
      && String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase() === 'PUT')
    expect(settingsPuts).toHaveLength(1)
    const body = JSON.parse(String((settingsPuts[0][1] as { body?: string } | undefined)?.body || '{}'))
    expect(body).toEqual({
      overtimeBankPolicy: {
        enabled: true,
        pooledSources: ['restday', 'workday'],
        maxMinutesPerPeriod: 0,
        validityDays: 30,
      },
    })
  })

  it('loads leaveBalanceDeductionPolicy into the rules editor, adds a rule, and PUTs only { leaveBalanceDeductionPolicy }', async () => {
    attendanceSettingsData = {
      leaveBalanceDeductionPolicy: {
        enabled: true,
        rules: [{ requestLeaveType: 'personal_leave', deductFrom: ['comp_time'], insufficient: 'partial_unpaid_absence' }],
      },
    }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    // Load: the existing rule maps into a row (deductFrom array → single-pool select).
    const enabled = container!.querySelector<HTMLInputElement>('[data-leave-offset="enabled"]')
    expect(enabled!.checked).toBe(true)
    const rule0Type = container!.querySelector<HTMLInputElement>('[data-leave-offset-rule="0"] [data-leave-offset-rule-type]')
    const rule0Pool = container!.querySelector<HTMLSelectElement>('[data-leave-offset-rule="0"] [data-leave-offset-rule-pool]')
    const rule0Ins = container!.querySelector<HTMLSelectElement>('[data-leave-offset-rule="0"] [data-leave-offset-rule-insufficient]')
    expect(Boolean(rule0Type && rule0Pool && rule0Ins)).toBe(true)
    expect(rule0Type!.value).toBe('personal_leave')
    expect(rule0Pool!.value).toBe('comp_time')
    expect(rule0Ins!.value).toBe('partial_unpaid_absence')

    // Add a second rule and fill it (sick_leave → annual, block).
    container!.querySelector<HTMLButtonElement>('[data-leave-offset="add"]')!.click()
    await flushUi(2)
    const rule1Type = container!.querySelector<HTMLInputElement>('[data-leave-offset-rule="1"] [data-leave-offset-rule-type]')
    const rule1Pool = container!.querySelector<HTMLSelectElement>('[data-leave-offset-rule="1"] [data-leave-offset-rule-pool]')
    expect(Boolean(rule1Type && rule1Pool)).toBe(true)
    rule1Type!.value = 'sick_leave'
    rule1Type!.dispatchEvent(new Event('input'))
    rule1Pool!.value = 'annual'
    rule1Pool!.dispatchEvent(new Event('change'))
    await flushUi(2)

    container!.querySelector<HTMLButtonElement>('[data-leave-offset="save"]')!.click()
    await flushUi(6)

    // PUT body must be EXACTLY { leaveBalanceDeductionPolicy: {...} }; each rule's single pool wrapped to [pool].
    const settingsPuts = vi.mocked(apiFetch).mock.calls.filter(([url, init]) =>
      String(url).includes('/api/attendance/settings')
      && String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase() === 'PUT')
    expect(settingsPuts).toHaveLength(1)
    const body = JSON.parse(String((settingsPuts[0][1] as { body?: string } | undefined)?.body || '{}'))
    expect(body).toEqual({
      leaveBalanceDeductionPolicy: {
        enabled: true,
        rules: [
          { requestLeaveType: 'personal_leave', deductFrom: ['comp_time'], insufficient: 'partial_unpaid_absence' },
          { requestLeaveType: 'sick_leave', deductFrom: ['annual'], insufficient: 'block' },
        ],
      },
    })
  })

  it('loads attendanceBonusPolicy into the 满勤 card, toggles a break, and PUTs only { attendanceBonusPolicy }', async () => {
    attendanceSettingsData = {
      attendanceBonusPolicy: { enabled: true, anyLeaveBreaksFullAttendance: true, lateBeyondThresholdBreaksFullAttendance: false },
    }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const enabled = container!.querySelector<HTMLInputElement>('[data-bonus-policy="enabled"]')
    const leaveBreaks = container!.querySelector<HTMLInputElement>('[data-bonus-policy="leave-breaks"]')
    const lateBreaks = container!.querySelector<HTMLInputElement>('[data-bonus-policy="late-breaks"]')
    expect(Boolean(enabled && leaveBreaks && lateBreaks)).toBe(true)
    expect(enabled!.checked).toBe(true)
    expect(leaveBreaks!.checked).toBe(true)
    expect(lateBreaks!.checked).toBe(false)

    // Re-enable the late-break toggle, then save.
    lateBreaks!.click()
    await flushUi(2)
    expect(lateBreaks!.checked).toBe(true)
    container!.querySelector<HTMLButtonElement>('[data-bonus-policy="save"]')!.click()
    await flushUi(6)

    const settingsPuts = vi.mocked(apiFetch).mock.calls.filter(([url, init]) =>
      String(url).includes('/api/attendance/settings')
      && String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase() === 'PUT')
    expect(settingsPuts).toHaveLength(1)
    const body = JSON.parse(String((settingsPuts[0][1] as { body?: string } | undefined)?.body || '{}'))
    expect(body).toEqual({
      attendanceBonusPolicy: { enabled: true, anyLeaveBreaksFullAttendance: true, lateBeyondThresholdBreaksFullAttendance: true },
    })
  })

  it('loads attendanceReportDigestPolicy on first screen, blocks invalid recipients, and PUTs only the digest policy', async () => {
    attendanceSettingsData = {
      attendanceReportDigestPolicy: {
        enabled: true,
        timezone: 'America/Los_Angeles',
        channel: 'email_smtp',
        cadences: {
          daily: { enabled: true, sendAt: '18:45', recipients: ['self'] },
          weekly: { enabled: true, weekday: 5, sendAt: '09:15', recipients: ['self', 'owner'] },
          monthly: { enabled: false, dayOfMonth: 31, sendAt: '08:45', recipients: ['sub_owner'] },
        },
      },
    }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-report-digest-policy"]')!.click()
    await flushUi(4)

    const section = container!.querySelector<HTMLElement>('[data-attendance-report-digest-policy]')
    expect(section).toBeTruthy()
    const enabled = section!.querySelector<HTMLInputElement>('[data-report-digest="enabled"]')
    const timezone = section!.querySelector<HTMLInputElement>('[data-report-digest="timezone"]')
    const channel = section!.querySelector<HTMLSelectElement>('[data-report-digest="channel"]')
    const dailySendAt = section!.querySelector<HTMLInputElement>('[data-report-digest-daily="send-at"]')
    const weeklyWeekday = section!.querySelector<HTMLInputElement>('[data-report-digest-weekly="weekday"]')
    const weeklySendAt = section!.querySelector<HTMLInputElement>('[data-report-digest-weekly="send-at"]')
    const monthlyDay = section!.querySelector<HTMLInputElement>('[data-report-digest-monthly="day"]')
    const monthlySubOwner = section!.querySelector<HTMLInputElement>('[data-report-digest-monthly-recipient="sub_owner"]')
    expect(Boolean(enabled && timezone && channel && dailySendAt && weeklyWeekday && weeklySendAt && monthlyDay && monthlySubOwner)).toBe(true)

    // Hydrated by loadSettings() on the first screen; no "reload section" action is required.
    expect(enabled!.checked).toBe(true)
    expect(timezone!.getAttribute('data-attendance-timezone-value')).toBe('America/Los_Angeles')
    expect(timezone!.value).toContain('America/Los_Angeles')
    expect(timezone!.closest('[data-attendance-timezone-field]')!.querySelector('select')).toBeNull()
    expect(channel!.value).toBe('email_smtp')
    expect(dailySendAt!.value).toBe('18:45')
    expect(weeklyWeekday!.value).toBe('5')
    expect(weeklySendAt!.value).toBe('09:15')
    expect(monthlyDay!.value).toBe('31')
    expect(monthlySubOwner!.checked).toBe(true)

    // Invalid: each cadence must keep at least one recipient. This must stop before PUT.
    const dailySelf = section!.querySelector<HTMLInputElement>('[data-report-digest-daily-recipient="self"]')
    expect(dailySelf).toBeTruthy()
    dailySelf!.click()
    await flushUi(2)
    section!.querySelector<HTMLButtonElement>('[data-report-digest="save"]')!.click()
    await flushUi(6)
    const settingsPutsAfterInvalid = vi.mocked(apiFetch).mock.calls.filter(([url, init]) =>
      String(url).includes('/api/attendance/settings')
      && String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase() === 'PUT')
    expect(settingsPutsAfterInvalid).toHaveLength(0)

    dailySelf!.click()
    channel!.value = 'work_notification'
    channel!.dispatchEvent(new Event('change'))
    await flushUi(2)
    section!.querySelector<HTMLButtonElement>('[data-report-digest="save"]')!.click()
    await flushUi(6)

    expect(lastSettingsPutBody()).toEqual({
      attendanceReportDigestPolicy: {
        enabled: true,
        timezone: 'America/Los_Angeles',
        channel: 'work_notification',
        cadences: {
          daily: { enabled: true, sendAt: '18:45', recipients: ['self'] },
          weekly: { enabled: true, sendAt: '09:15', recipients: ['self', 'owner'], weekday: 5 },
          monthly: { enabled: false, sendAt: '08:45', recipients: ['sub_owner'], dayOfMonth: 31 },
        },
      },
    })
  })

  it('loads makeupPunchPolicy into the admin card and PUTs ONLY { makeupPunchPolicy }', async () => {
    attendanceSettingsData = {
      attendanceBonusPolicy: {
        enabled: true,
        anyLeaveBreaksFullAttendance: false,
        lateBeyondThresholdBreaksFullAttendance: true,
      },
      makeupPunchPolicy: {
        enabled: true,
        timezone: 'America/Los_Angeles',
        cycle: { type: 'calendar_month', startDay: 15 },
        quota: {
          maxRequestsPerCycle: 5,
          countStatuses: ['pending', 'approved'],
          principal: 'self_service_user',
        },
        submitWindow: { unit: 'calendar_day', days: 14 },
        allowedAnomalyTypes: ['missing_check_in', 'late', 'normal'],
        allowedRequestTypes: ['missed_check_in', 'time_correction'],
        requireReason: false,
        requireAttachment: true,
      },
    }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-makeup-punch-policy"]')!.click()
    await flushUi(4)

    const section = container!.querySelector<HTMLElement>('[data-attendance-makeup-punch-policy]')
    expect(section).toBeTruthy()
    const enabled = section!.querySelector<HTMLInputElement>('[data-makeup-punch="enabled"]')
    const timezone = section!.querySelector<HTMLInputElement>('[data-makeup-punch="timezone"]')
    // A9 (A-class batch 2, 2026-08-22): cycle type / quota principal / submit-window unit used to
    // be disabled <select> elements with exactly one option and no v-model — pure decoration, since
    // the save payload below always hardcodes their one legal enum value regardless of UI state.
    // They are now plain read-only text (no <select>, nothing to be "disabled").
    const cycleType = section!.querySelector<HTMLElement>('[data-makeup-punch="cycle-type-fixed"]')
    const cycleStartDay = section!.querySelector<HTMLInputElement>('[data-makeup-punch="cycle-start-day"]')
    const quotaMax = section!.querySelector<HTMLInputElement>('[data-makeup-punch="quota-max"]')
    const countPending = section!.querySelector<HTMLInputElement>('[data-makeup-punch-count-status="pending"]')
    const countApproved = section!.querySelector<HTMLInputElement>('[data-makeup-punch-count-status="approved"]')
    const quotaPrincipal = section!.querySelector<HTMLElement>('[data-makeup-punch="quota-principal-fixed"]')
    const windowUnit = section!.querySelector<HTMLElement>('[data-makeup-punch="window-unit-fixed"]')
    const windowDays = section!.querySelector<HTMLInputElement>('[data-makeup-punch="window-days"]')
    const missingCheckIn = section!.querySelector<HTMLInputElement>('[data-makeup-punch-anomaly-type="missing_check_in"]')
    const earlyLeave = section!.querySelector<HTMLInputElement>('[data-makeup-punch-anomaly-type="early_leave"]')
    const normal = section!.querySelector<HTMLInputElement>('[data-makeup-punch-anomaly-type="normal"]')
    const requestTypesReadonly = section!.querySelector<HTMLElement>('[data-makeup-punch="request-types-readonly"]')
    const requestTypeInputs = section!.querySelectorAll<HTMLInputElement>('[data-makeup-punch-request-type] input, input[data-makeup-punch-request-type]')
    const missedCheckIn = section!.querySelector<HTMLElement>('[data-makeup-punch-request-type="missed_check_in"]')
    const missedCheckOut = section!.querySelector<HTMLElement>('[data-makeup-punch-request-type="missed_check_out"]')
    const timeCorrection = section!.querySelector<HTMLElement>('[data-makeup-punch-request-type="time_correction"]')
    const requireReason = section!.querySelector<HTMLInputElement>('[data-makeup-punch="require-reason"]')
    const requireAttachment = section!.querySelector<HTMLInputElement>('[data-makeup-punch="require-attachment"]')
    expect(Boolean(enabled && timezone && cycleType && cycleStartDay && quotaMax && countPending && countApproved && quotaPrincipal && windowUnit && windowDays && missingCheckIn && earlyLeave && normal && requestTypesReadonly && missedCheckIn && missedCheckOut && timeCorrection && requireReason && requireAttachment)).toBe(true)

    expect(enabled!.checked).toBe(true)
    expect(timezone!.getAttribute('data-attendance-timezone-value')).toBe('America/Los_Angeles')
    expect(timezone!.value).toContain('America/Los_Angeles')
    expect(timezone!.closest('[data-attendance-timezone-field]')!.querySelector('select')).toBeNull()
    expect(cycleType!.textContent).toContain('Calendar month')
    expect(cycleStartDay!.value).toBe('15')
    expect(quotaMax!.value).toBe('5')
    expect(countPending!.checked).toBe(true)
    expect(countApproved!.checked).toBe(true)
    expect(quotaPrincipal!.textContent).toContain('Self-service user')
    expect(windowUnit!.textContent).toContain('Calendar day')
    expect(windowDays!.value).toBe('14')
    // No fake disabled <select> controls remain anywhere in this section (A9).
    expect(section!.querySelectorAll('select[disabled]').length).toBe(0)
    expect(missingCheckIn!.checked).toBe(true)
    expect(earlyLeave!.checked).toBe(false)
    expect(normal!.checked).toBe(true)
    expect(requestTypeInputs).toHaveLength(0)
    expect(requireReason!.checked).toBe(false)
    expect(requireAttachment!.checked).toBe(true)

    quotaMax!.value = '7'
    quotaMax!.dispatchEvent(new Event('input', { bubbles: true }))
    earlyLeave!.checked = true
    earlyLeave!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(1)
    normal!.checked = false
    normal!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(1)
    countApproved!.checked = false
    countApproved!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(1)
    requireReason!.checked = true
    requireReason!.dispatchEvent(new Event('change', { bubbles: true }))
    requireAttachment!.checked = false
    requireAttachment!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)
    section!.querySelector<HTMLButtonElement>('[data-makeup-punch="save"]')!.click()
    await flushUi(6)

    expect(lastSettingsPutBody()).toEqual({
      makeupPunchPolicy: {
        enabled: true,
        timezone: 'America/Los_Angeles',
        cycle: { type: 'calendar_month', startDay: 15 },
        quota: {
          maxRequestsPerCycle: 7,
          countStatuses: ['pending'],
          principal: 'self_service_user',
        },
        submitWindow: { unit: 'calendar_day', days: 14 },
        allowedAnomalyTypes: ['missing_check_in', 'late', 'early_leave'],
        allowedRequestTypes: ['missed_check_in', 'missed_check_out', 'time_correction'],
        requireReason: true,
        requireAttachment: false,
      },
    })
  })

  it('blocks invalid makeupPunchPolicy saves before PUT', async () => {
    attendanceSettingsData = {
      makeupPunchPolicy: {
        enabled: true,
        timezone: 'Asia/Shanghai',
        cycle: { type: 'calendar_month', startDay: 1 },
        quota: {
          maxRequestsPerCycle: 3,
          countStatuses: ['pending', 'approved'],
          principal: 'self_service_user',
        },
        submitWindow: { unit: 'calendar_day', days: 30 },
        allowedAnomalyTypes: ['late'],
        allowedRequestTypes: ['time_correction'],
        requireReason: true,
        requireAttachment: false,
      },
    }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-makeup-punch-policy"]')!.click()
    await flushUi(4)

    const section = container!.querySelector<HTMLElement>('[data-attendance-makeup-punch-policy]')
    expect(section).toBeTruthy()
    const timezone = section!.querySelector<HTMLInputElement>('[data-makeup-punch="timezone"]')
    expect(timezone).toBeTruthy()
    expect(timezone!.closest('[data-attendance-timezone-field]')!.querySelector('select')).toBeNull()
    timezone!.value = 'Not/AZone'
    timezone!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)
    section!.querySelector<HTMLButtonElement>('[data-makeup-punch="save"]')!.click()
    await flushUi(6)

    let settingsPuts = vi.mocked(apiFetch).mock.calls.filter(([url, init]) =>
      String(url).includes('/api/attendance/settings')
      && String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase() === 'PUT')
    expect(settingsPuts).toHaveLength(0)

    timezone!.value = 'Asia/Shanghai'
    timezone!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi(2)
    const late = section!.querySelector<HTMLInputElement>('[data-makeup-punch-anomaly-type="late"]')
    expect(late).toBeTruthy()
    late!.click()
    await flushUi(2)
    section!.querySelector<HTMLButtonElement>('[data-makeup-punch="save"]')!.click()
    await flushUi(6)

    settingsPuts = vi.mocked(apiFetch).mock.calls.filter(([url, init]) =>
      String(url).includes('/api/attendance/settings')
      && String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase() === 'PUT')
    expect(settingsPuts).toHaveLength(0)
  })

  it('loads multiShiftDay into the config card and PUTs ONLY { multiShiftDay }', async () => {
    attendanceSettingsData = {
      multiShiftDay: { enabled: true, maxSlots: 3 },
    }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const enabled = container!.querySelector<HTMLInputElement>('[data-multishift="enabled"]')
    const maxSlots = container!.querySelector<HTMLInputElement>('[data-multishift="max-slots"]')
    expect(Boolean(enabled && maxSlots)).toBe(true)
    expect(enabled!.checked).toBe(true)
    expect(maxSlots!.value).toBe('3')

    maxSlots!.value = '2'
    maxSlots!.dispatchEvent(new Event('input'))
    await flushUi(2)
    container!.querySelector<HTMLButtonElement>('[data-multishift="save"]')!.click()
    await flushUi(6)

    expect(lastSettingsPutBody()).toEqual({
      multiShiftDay: { enabled: true, maxSlots: 2 },
    })
  })

  it('shows the slot editor when multiShiftDay is enabled, preserves the assignment payload, and renders slot chips', async () => {
    const assignmentWrites: unknown[] = []
    attendanceSettingsData = {
      multiShiftDay: { enabled: true, maxSlots: 3 },
    }
    vi.mocked(apiFetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = String(init?.method || 'GET').toUpperCase()
      if (url.startsWith('/api/attendance-admin/users/search')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              { id: 'user-multi', email: 'multi@example.com', name: 'Multi Slot User', role: 'employee', is_active: true, is_admin: false, last_login_at: null, created_at: '2026-06-10T00:00:00.000Z' },
            ],
          },
        })
      }
      if (url === '/api/attendance-admin/users/batch/resolve') {
        return jsonResponse(200, {
          ok: true,
          data: {
            requested: 1,
            items: [{ id: 'user-multi', email: 'multi@example.com', name: 'Multi Slot User', is_active: true }],
            missingUserIds: [],
            inactiveUserIds: [],
          },
        })
      }
      if (url.includes('/api/attendance/settings')) {
        if (method !== 'GET') {
          return jsonResponse(200, { ok: true, data: attendanceSettingsData ?? {} })
        }
        return jsonResponse(200, { ok: true, data: attendanceSettingsData ?? {} })
      }
      if (url.includes('/api/attendance/shifts')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              { id: 'shift-morning', name: 'Morning slot', timezone: 'UTC', workStartTime: '08:00', workEndTime: '12:00', isOvernight: false, lateGraceMinutes: 10, earlyGraceMinutes: 10, roundingMinutes: 5, workingDays: [1, 2, 3, 4, 5] },
              { id: 'shift-evening', name: 'Evening slot', timezone: 'UTC', workStartTime: '13:00', workEndTime: '17:00', isOvernight: false, lateGraceMinutes: 10, earlyGraceMinutes: 10, roundingMinutes: 5, workingDays: [1, 2, 3, 4, 5] },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/comprehensive-hours/preview')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            status: 'ok',
            rows: [],
            totals: { minutes: 0, plannedMinutes: 0 },
            degraded: false,
          },
        })
      }
      if (url === '/api/attendance/assignments' && method === 'POST') {
        assignmentWrites.push(JSON.parse(String(init?.body || '{}')))
        return jsonResponse(201, { ok: true, data: { id: 'assignment-new' } })
      }
      if (url.includes('/api/attendance/assignments')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                assignment: { id: 'assignment-slot-0', userId: 'user-multi', shiftId: 'shift-morning', slotIndex: 0, startDate: '2026-06-10', endDate: null, isActive: true },
                shift: { id: 'shift-morning', name: 'Morning slot', timezone: 'UTC', workStartTime: '08:00', workEndTime: '12:00', isOvernight: false, lateGraceMinutes: 10, earlyGraceMinutes: 10, roundingMinutes: 5, workingDays: [1, 2, 3, 4, 5] },
              },
              {
                assignment: { id: 'assignment-slot-1', userId: 'user-multi', shiftId: 'shift-evening', slotIndex: 1, startDate: '2026-06-10', endDate: null, isActive: true },
                shift: { id: 'shift-evening', name: 'Evening slot', timezone: 'UTC', workStartTime: '13:00', workEndTime: '17:00', isOvernight: false, lateGraceMinutes: 10, earlyGraceMinutes: 10, roundingMinutes: 5, workingDays: [1, 2, 3, 4, 5] },
              },
            ],
          },
        })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const assignmentsNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-assignments"]')
    expect(assignmentsNav).toBeTruthy()
    assignmentsNav!.click()
    await flushUi(4)

    const section = container!.querySelector<HTMLElement>('#attendance-admin-assignments')!
    const slotInput = section.querySelector<HTMLInputElement>('[data-multishift="assignment-slot"]')
    expect(slotInput).toBeTruthy()
    selectUserPicker(section, '#attendance-assignment-user-id', 'user-multi')
    const shiftSelect = section.querySelector<HTMLSelectElement>('#attendance-assignment-shift-id')!
    shiftSelect.value = 'shift-evening'
    shiftSelect.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(section, '#attendance-assignment-start-date', '2026-06-10')
    setInput(section, '#attendance-assignment-end-date', '2026-06-10')
    slotInput!.value = '1'
    slotInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi(2)

    const createButton = Array.from(section.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Create assignment'))
    expect(createButton).toBeTruthy()
    createButton!.click()
    await flushUi(8)

    expect(assignmentWrites).toEqual([
      {
        userId: 'user-multi',
        shiftId: 'shift-evening',
        startDate: '2026-06-10',
        endDate: '2026-06-10',
        isActive: true,
        slotIndex: 1,
      },
    ])
    const slotChips = Array.from(section.querySelectorAll<HTMLElement>('[data-attendance-assignment-slot-chip]'))
      .map(item => item.textContent?.trim())
    expect(slotChips).toEqual(['Slot 0', 'Slot 1'])
  })

  // ② S3-2 外勤打卡审批 (outdoor approval) admin config card.
  const lastSettingsPutBody = (): unknown => {
    const puts = vi.mocked(apiFetch).mock.calls.filter(([url, init]) =>
      String(url).includes('/api/attendance/settings')
      && String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase() === 'PUT')
    expect(puts).toHaveLength(1)
    return JSON.parse(String((puts[0][1] as { body?: string } | undefined)?.body || '{}'))
  }

  const lastAutoShiftPreviewBody = (): unknown => {
    const posts = vi.mocked(apiFetch).mock.calls.filter(([url, init]) =>
      String(url).includes('/api/attendance/auto-shift-matching/preview')
      && String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase() === 'POST')
    expect(posts).toHaveLength(1)
    return JSON.parse(String((posts[0][1] as { body?: string } | undefined)?.body || '{}'))
  }

  const lastAutoShiftApplyBody = (): unknown => {
    const posts = vi.mocked(apiFetch).mock.calls.filter(([url, init]) =>
      String(url).includes('/api/attendance/auto-shift-matching/apply')
      && String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase() === 'POST')
    expect(posts).toHaveLength(1)
    return JSON.parse(String((posts[0][1] as { body?: string } | undefined)?.body || '{}'))
  }

  it('loads autoShiftMatching into the preview card and PUTs ONLY { autoShiftMatching }', async () => {
    attendanceSettingsData = {
      autoShiftMatching: {
        enabled: true,
        mode: 'apply',
        maxToleranceMinutes: 90,
        minConfidenceToApply: 'medium',
      },
    }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const enabled = container!.querySelector<HTMLInputElement>('[data-auto-shift="enabled"]')
    const mode = container!.querySelector<HTMLSelectElement>('[data-auto-shift="mode"]')
    const tolerance = container!.querySelector<HTMLInputElement>('[data-auto-shift="tolerance"]')
    const confidence = container!.querySelector<HTMLSelectElement>('[data-auto-shift="confidence"]')
    expect(Boolean(enabled && mode && tolerance && confidence)).toBe(true)
    expect(enabled!.checked).toBe(true)
    expect(mode!.value).toBe('apply')
    expect(tolerance!.value).toBe('90')
    expect(confidence!.value).toBe('medium')

    enabled!.checked = false
    enabled!.dispatchEvent(new Event('change'))
    tolerance!.value = '75'
    tolerance!.dispatchEvent(new Event('input'))
    confidence!.value = 'low'
    confidence!.dispatchEvent(new Event('change'))
    await flushUi(2)
    container!.querySelector<HTMLButtonElement>('[data-auto-shift="save-settings"]')!.click()
    await flushUi(6)

    expect(lastSettingsPutBody()).toEqual({
      autoShiftMatching: {
        enabled: false,
        mode: 'apply',
        maxToleranceMinutes: 75,
        minConfidenceToApply: 'low',
      },
    })
  })

  it('posts auto shift preview filters, renders suggestions/skips, and does not apply until a suggestion is selected', async () => {
    attendanceSettingsData = {
      autoShiftMatching: {
        enabled: true,
        mode: 'apply',
        maxToleranceMinutes: 120,
        minConfidenceToApply: 'high',
      },
    }
    attendanceGroupsData = [
      {
        id: 'group-scheduled',
        name: 'Scheduled Ops',
        code: 'scheduled-ops',
        timezone: 'Asia/Shanghai',
        attendanceType: 'scheduled_shift',
        memberCount: 2,
      },
      {
        id: 'group-fixed',
        name: 'Fixed Team',
        code: 'fixed-team',
        timezone: 'Asia/Shanghai',
        attendanceType: 'fixed_shift',
        memberCount: 1,
      },
    ]
    autoShiftPreviewData = {
      items: [
        {
          userId: 'user-1',
          workDate: '2026-06-03',
          candidateShiftId: 'shift-1',
          candidateShiftName: 'Morning Shift',
          confidence: 'high',
          score: 12,
          reasons: ['check_in_delta:5', 'check_out_delta:7'],
          evidence: {
            firstInAt: '2026-06-03T01:05:00.000Z',
            lastOutAt: '2026-06-03T10:07:00.000Z',
            eventIds: ['evt-in', 'evt-out'],
          },
        },
      ],
      skipped: [
        { userId: 'user-2', workDate: '2026-06-03', reason: 'already_scheduled' },
      ],
    }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const from = container!.querySelector<HTMLInputElement>('[data-auto-shift="from"]')!
    const to = container!.querySelector<HTMLInputElement>('[data-auto-shift="to"]')!
    const groups = container!.querySelector<HTMLSelectElement>('[data-auto-shift="groups"]')!
    const tolerance = container!.querySelector<HTMLInputElement>('[data-auto-shift="tolerance"]')!
    const confidence = container!.querySelector<HTMLSelectElement>('[data-auto-shift="confidence"]')!
    expect(Array.from(groups.options).map(option => option.value)).toEqual(['group-scheduled'])
    from.value = '2026-06-03'
    from.dispatchEvent(new Event('input'))
    to.value = '2026-06-03'
    to.dispatchEvent(new Event('input'))
    Array.from(groups.options).forEach((option) => {
      option.selected = option.value === 'group-scheduled'
    })
    groups.dispatchEvent(new Event('change'))
    tolerance.value = '45'
    tolerance.dispatchEvent(new Event('input'))
    confidence.value = 'medium'
    confidence.dispatchEvent(new Event('change'))
    await flushUi(2)

    container!.querySelector<HTMLButtonElement>('[data-auto-shift="preview"]')!.click()
    await flushUi(8)

    expect(lastAutoShiftPreviewBody()).toEqual({
      from: '2026-06-03',
      to: '2026-06-03',
      attendanceGroupIds: ['group-scheduled'],
      userIds: [],
      maxToleranceMinutes: 45,
      minConfidenceToApply: 'medium',
    })
    const suggestions = container!.querySelector<HTMLElement>('[data-auto-shift="suggestions"]')
    const skipped = container!.querySelector<HTMLElement>('[data-auto-shift="skipped"]')
    expect(suggestions?.textContent || '').toContain('Morning Shift')
    expect(suggestions?.textContent || '').toContain('high · 12')
    expect(skipped?.textContent || '').toContain('already_scheduled')
    const applyButton = container!.querySelector<HTMLButtonElement>('[data-auto-shift="apply"]')
    expect(applyButton).toBeTruthy()
    expect(applyButton!.disabled).toBe(true)
    expect(
      vi.mocked(apiFetch).mock.calls.some(([url, init]) =>
        String(url).includes('/api/attendance/auto-shift-matching/apply')
        && String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase() === 'POST',
      ),
    ).toBe(false)
    expect(
      vi.mocked(apiFetch).mock.calls.some(([url, init]) =>
        String(url).includes('/api/attendance/assignments')
        && ['POST', 'PUT', 'DELETE'].includes(String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase()),
      ),
    ).toBe(false)
  })

  it('applies only selected auto shift suggestions through the dedicated apply endpoint', async () => {
    attendanceSettingsData = {
      autoShiftMatching: {
        enabled: true,
        mode: 'apply',
        maxToleranceMinutes: 120,
        minConfidenceToApply: 'high',
      },
    }
    attendanceGroupsData = [
      {
        id: 'group-scheduled',
        name: 'Scheduled Ops',
        code: 'scheduled-ops',
        timezone: 'Asia/Shanghai',
        attendanceType: 'scheduled_shift',
        memberCount: 2,
      },
    ]
    autoShiftPreviewData = {
      items: [
        {
          userId: 'user-1',
          workDate: '2026-06-03',
          candidateShiftId: 'shift-1',
          candidateShiftName: 'Morning Shift',
          confidence: 'high',
          score: 12,
          reasons: ['check_in_delta:5', 'check_out_delta:7'],
          evidence: {
            firstInAt: '2026-06-03T01:05:00.000Z',
            lastOutAt: '2026-06-03T10:07:00.000Z',
            eventIds: ['evt-in', 'evt-out'],
          },
        },
      ],
      skipped: [],
    }
    autoShiftApplyData = {
      runId: 'apply-run-1',
      applied: [{ userId: 'user-1', workDate: '2026-06-03', candidateShiftId: 'shift-1' }],
      skipped: [{ userId: 'user-2', workDate: '2026-06-03', candidateShiftId: 'shift-2', reason: 'already_scheduled' }],
    }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const from = container!.querySelector<HTMLInputElement>('[data-auto-shift="from"]')!
    const to = container!.querySelector<HTMLInputElement>('[data-auto-shift="to"]')!
    const groups = container!.querySelector<HTMLSelectElement>('[data-auto-shift="groups"]')!
    const tolerance = container!.querySelector<HTMLInputElement>('[data-auto-shift="tolerance"]')!
    const confidence = container!.querySelector<HTMLSelectElement>('[data-auto-shift="confidence"]')!
    from.value = '2026-06-03'
    from.dispatchEvent(new Event('input'))
    to.value = '2026-06-03'
    to.dispatchEvent(new Event('input'))
    Array.from(groups.options).forEach((option) => {
      option.selected = option.value === 'group-scheduled'
    })
    groups.dispatchEvent(new Event('change'))
    tolerance.value = '45'
    tolerance.dispatchEvent(new Event('input'))
    confidence.value = 'medium'
    confidence.dispatchEvent(new Event('change'))
    await flushUi(2)

    container!.querySelector<HTMLButtonElement>('[data-auto-shift="preview"]')!.click()
    await flushUi(8)

    const applyButton = container!.querySelector<HTMLButtonElement>('[data-auto-shift="apply"]')!
    expect(applyButton.disabled).toBe(true)
    const checkbox = container!.querySelector<HTMLInputElement>('[data-auto-shift="select-suggestion"]')!
    checkbox.checked = true
    checkbox.dispatchEvent(new Event('change'))
    await flushUi(2)
    expect(applyButton.disabled).toBe(false)
    applyButton.click()
    await flushUi(8)

    expect(lastAutoShiftApplyBody()).toEqual({
      items: [
        {
          userId: 'user-1',
          workDate: '2026-06-03',
          candidateShiftId: 'shift-1',
          evidence: { eventIds: ['evt-in', 'evt-out'] },
        },
      ],
      maxToleranceMinutes: 45,
      minConfidenceToApply: 'medium',
    })
    expect(container!.querySelector('[data-auto-shift="apply-result"]')?.textContent || '').toContain('Applied 1; skipped 1.')
    expect(
      vi.mocked(apiFetch).mock.calls.some(([url, init]) =>
        String(url).includes('/api/attendance/assignments')
        && ['POST', 'PUT', 'DELETE'].includes(String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase()),
      ),
    ).toBe(false)
  })

  it('shows disabled feedback when the auto shift preview endpoint rejects the preview gate', async () => {
    autoShiftPreviewStatus = 403
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const from = container!.querySelector<HTMLInputElement>('[data-auto-shift="from"]')!
    const to = container!.querySelector<HTMLInputElement>('[data-auto-shift="to"]')!
    const userIds = container!.querySelector<HTMLTextAreaElement>('[data-auto-shift="user-ids"]')!
    from.value = '2026-06-03'
    from.dispatchEvent(new Event('input'))
    to.value = '2026-06-03'
    to.dispatchEvent(new Event('input'))
    userIds.value = 'user-1'
    userIds.dispatchEvent(new Event('input'))
    await flushUi(2)

    container!.querySelector<HTMLButtonElement>('[data-auto-shift="preview"]')!.click()
    await flushUi(8)

    expect(lastAutoShiftPreviewBody()).toEqual({
      from: '2026-06-03',
      to: '2026-06-03',
      attendanceGroupIds: [],
      userIds: ['user-1'],
      maxToleranceMinutes: 120,
      minConfidenceToApply: 'high',
    })
    expect(container!.querySelector('[data-auto-shift="error"]')?.textContent || '').toContain('Auto shift matching preview is disabled')
    expect(container!.querySelector('[data-auto-shift="suggestion-row"]')).toBeNull()
    expect(container!.querySelector('[data-auto-shift="apply"]')).toBeNull()
  })

  it('loads A2 auto-write settings and PUTs ONLY the auto-write gates/sub-config', async () => {
    attendanceSettingsData = {
      autoShiftMatching: {
        enabled: true,
        mode: 'auto',
        maxToleranceMinutes: 80,
        minConfidenceToApply: 'medium',
        autoWrite: {
          enabled: true,
          lookaheadDays: 3,
          maxAssignmentsPerRun: 40,
          minConfidence: 'high',
        },
      },
    }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const enabled = container!.querySelector<HTMLInputElement>('[data-auto-shift-auto="enabled"]')
    const autoWriteEnabled = container!.querySelector<HTMLInputElement>('[data-auto-shift-auto="auto-write-enabled"]')
    const lookahead = container!.querySelector<HTMLInputElement>('[data-auto-shift-auto="lookahead-days"]')
    const maxAssignments = container!.querySelector<HTMLInputElement>('[data-auto-shift-auto="max-assignments"]')
    const minConfidence = container!.querySelector<HTMLSelectElement>('[data-auto-shift-auto="min-confidence"]')
    expect(Boolean(enabled && autoWriteEnabled && lookahead && maxAssignments && minConfidence)).toBe(true)
    expect(enabled!.checked).toBe(true)
    expect(autoWriteEnabled!.checked).toBe(true)
    expect(lookahead!.value).toBe('3')
    expect(maxAssignments!.value).toBe('40')
    expect(minConfidence!.value).toBe('high')

    autoWriteEnabled!.checked = false
    autoWriteEnabled!.dispatchEvent(new Event('change'))
    lookahead!.value = '2'
    lookahead!.dispatchEvent(new Event('input'))
    maxAssignments!.value = '12'
    maxAssignments!.dispatchEvent(new Event('input'))
    await flushUi(2)
    container!.querySelector<HTMLButtonElement>('[data-auto-shift-auto="save"]')!.click()
    await flushUi(8)

    expect(lastSettingsPutBody()).toEqual({
      autoShiftMatching: {
        enabled: true,
        mode: 'auto',
        autoWrite: {
          enabled: false,
          lookaheadDays: 2,
          maxAssignmentsPerRun: 12,
          minConfidence: 'high',
        },
      },
    })
  })

  it('renders A2 auto-write run summaries and skipped reasons from the operations route', async () => {
    autoShiftAutoWriteRunsData = {
      items: [
        {
          id: 'run-a2-1',
          status: 'partial',
          targetFrom: '2026-06-15',
          targetTo: '2026-06-16',
          scannedCount: 8,
          candidateCount: 4,
          appliedCount: 2,
          skippedCount: 2,
          errorCount: 1,
          startedAt: '2026-06-14T00:00:00.000Z',
          skipReasons: [
            { reason: 'scheduler_scope_forbidden', count: 2 },
            { reason: 'max_assignments_per_run', count: 1 },
          ],
        },
      ],
      total: 3,
      page: 1,
      pageSize: 5,
    }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const runsTable = container!.querySelector<HTMLElement>('[data-auto-shift-auto="runs"]')
    expect(runsTable).toBeTruthy()
    const text = runsTable!.textContent || ''
    expect(text).toContain('2026-06-15 - 2026-06-16')
    expect(text).toContain('scheduler_scope_forbidden × 2')
    expect(text).toContain('max_assignments_per_run × 1')
    expect(text).toContain('scanned 8; candidates 4; applied 2; skipped 2; errors 1')
    expect(text).toContain(new Date('2026-06-14T00:00:00.000Z').toLocaleString('en'))
    expect(container!.querySelector('[data-auto-shift-auto="runs-cap"]')?.textContent || '').toContain('Showing first 1 of 3')
    expect(
      vi.mocked(apiFetch).mock.calls.some(([url]) =>
        String(url).includes('/api/attendance/auto-shift-matching/auto-write-runs')
        && String(url).includes('page=1')
        && String(url).includes('pageSize=5'),
      ),
    ).toBe(true)
  })

  it.each(['switch', 'empty', 'reload'] as const)('C5 notification delivery failure on %s', async (label) => {
    const startEmpty = label === 'empty'
    const reloadSame = label === 'reload'
    const chosenStatus = reloadSame ? 'all' : 'failed'
    attendanceNotificationDeliveriesData = {
      items: startEmpty ? [] : [{
        id: 'delivery-1',
        sourceType: 'unscheduled_reminder',
        sourceId: 'dispatch-1',
        sourceKey: 'unscheduled:dispatch-1:recipient:recipient-1:channel:dingtalk_work_notification',
        recipientUserId: 'recipient-1',
        recipientRole: 'owner',
        channel: 'dingtalk_work_notification',
        status: 'sent',
        attemptCount: 1,
        lastError: 'channel_not_ready',
        updatedAt: '2026-06-11T09:00:00.000Z',
      }],
      total: startEmpty ? 0 : 3,
      page: 1,
      pageSize: 50,
      counters: { pending: 0, sending: 0, sent: startEmpty ? 0 : 1, retrying: 0, failed: 4, skipped: 0 },
    }

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)
    const nav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-notification-deliveries"]')
    expect(nav).toBeTruthy()
    nav!.click()
    await flushUi(4)

    const section = container!.querySelector<HTMLElement>('#attendance-admin-notification-deliveries')
    expect(section).toBeTruthy()
    const rows = () => section!.querySelectorAll('[data-attendance-notification-delivery-row]')
    const cap = () => section!.querySelector('[data-attendance-notification-deliveries-cap]')
    const failedStrong = () => section!.querySelector('[data-attendance-notification-deliveries-counter="failed"] strong')?.textContent?.trim()
    if (startEmpty) {
      expect(rows().length).toBe(0)
      expect(cap()).toBeNull()
      expect(section!.querySelector('[data-attendance-notification-deliveries-empty]')).toBeTruthy()
    } else {
      expect(rows().length).toBe(1)
      expect(rows()[0]?.textContent || '').toContain('channel_not_ready')
      expect(cap()?.textContent?.trim()).toBe('Showing first 1 of 3')
    }
    expect(failedStrong()).toBe('4')
    expect(section!.querySelector('[data-attendance-notification-deliveries-error]')).toBeNull()

    const original = vi.mocked(apiFetch).getMockImplementation()!
    const deliveryUrls: string[] = []
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = String(init?.method ?? 'GET').toUpperCase()
      if (method === 'GET' && url.includes('/api/attendance/notification-deliveries')) {
        deliveryUrls.push(url)
        if (deliveryUrls.length === 1) {
          await pending
          return jsonResponse(503, { ok: false, error: { message: 'delivery unavailable' } })
        }
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [],
            total: 0,
            page: 1,
            pageSize: 50,
            counters: { pending: 1, sending: 0, sent: 0, retrying: 0, failed: 9, skipped: 0 },
          },
        })
      }
      return original(input, init)
    })

    const filter = section!.querySelector<HTMLSelectElement>('[data-attendance-notification-deliveries-status-filter]')
    expect(filter).toBeTruthy()
    if (reloadSame) {
      section!.querySelector<HTMLButtonElement>('[data-attendance-notification-deliveries-reload]')!.click()
    } else {
      filter!.value = 'failed'
      filter!.dispatchEvent(new Event('change', { bubbles: true }))
    }
    await flushUi(8)

    const notice = () => section!.querySelector('[data-attendance-notification-deliveries-previous]')
    try {
      expect(rows()).toHaveLength(startEmpty ? 0 : 1)
      expect(failedStrong()).toBe('4')
      if (startEmpty) {
        expect(notice()).toBeNull()
      } else {
        expect(notice()?.getAttribute('role')).toBe('status')
        expect(notice()?.textContent?.trim()).toBe('The table still shows the previous results while loading.')
        expect(cap()?.textContent?.trim()).toBe('Showing first 1 of 3')
        useLocale().setLocale('zh-CN')
        await flushUi(2)
        expect(notice()?.textContent?.trim()).toBe('加载中，表格仍显示上次查询结果。')
      }
    } finally {
      useLocale().setLocale('en')
      release()
      await flushUi(8)
    }
    expect(notice()).toBeNull()

    const statusOf = (url: string) => new URLSearchParams(url.split('?')[1]).get('status') ?? 'all'
    expect(deliveryUrls).toHaveLength(1)
    expect(statusOf(deliveryUrls[0] || '')).toBe(chosenStatus)
    expect(section!.querySelector('[data-attendance-notification-deliveries-error]')?.textContent?.trim()).toBe('delivery unavailable')
    expect(container!.querySelector('.attendance__status-block--admin .attendance__status--error')?.textContent?.trim()).toBe('delivery unavailable')
    expect(section!.querySelector('[data-attendance-notification-deliveries-empty]')).toBeNull()
    expect(failedStrong()).toBe('4')
    if (reloadSame) {
      expect(rows().length).toBe(1)
      expect(cap()?.textContent?.trim()).toBe('Showing first 1 of 3')
    } else {
      expect(rows().length).toBe(0)
      expect(cap()).toBeNull()
    }

    section!.querySelector<HTMLButtonElement>('[data-attendance-notification-deliveries-reload]')!.click()
    await flushUi(8)

    expect(deliveryUrls).toHaveLength(2)
    expect(statusOf(deliveryUrls[1] || '')).toBe(chosenStatus)
    const consistency = vi.mocked(apiFetch).mock.calls.map(([input]) => typeof input === 'string' ? input : input.url)
      .filter(url => url.includes('/api/attendance/notification-deliveries?'))
      .map(url => new URLSearchParams(url.split('?')[1]).get('consistency'))
    expect(consistency).toEqual(['snapshot', 'snapshot', 'snapshot'])
    expect(section!.querySelector<HTMLSelectElement>('[data-attendance-notification-deliveries-status-filter]')!.value).toBe(chosenStatus)
    expect(section!.querySelector('[data-attendance-notification-deliveries-error]')).toBeNull()
    expect(container!.querySelector('.attendance__status-block--admin .attendance__status--error')).toBeNull()
    expect(section!.querySelector('[data-attendance-notification-deliveries-empty]')).toBeTruthy()
    expect(rows().length).toBe(0)
    expect(cap()).toBeNull()
    expect(failedStrong()).toBe('9')
    vi.mocked(apiFetch).mockImplementation(original)
  })

  it.each(['before copy', 'while hidden', 'after copy', 'after return'])('C5 reload preserves a status from the rule template library on failure %s', async timing => {
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const openSection = async (id: string, group: string) => {
      const anchor = () => container!.querySelector<HTMLButtonElement>(`[data-admin-anchor="${id}"]`)
      if (!anchor()) {
        const header = Array.from(container!.querySelectorAll<HTMLButtonElement>('.attendance__admin-nav-group-header'))
          .find(button => button.textContent?.includes(group))!
        expect(header.getAttribute('aria-expanded')).toBe('false')
        header.click()
        await flushUi(2)
      }
      anchor()!.click()
      await flushUi(4)
      const section = container!.querySelector<HTMLElement>(`[data-admin-section="${id}"]`)!
      expect(window.getComputedStyle(section).display).not.toBe('none')
      return section
    }
    const deliveriesId = 'attendance-admin-notification-deliveries'
    const reload = '[data-attendance-notification-deliveries-reload]'
    const localError = '[data-attendance-notification-deliveries-error]'
    const status = () => container!.querySelector('.attendance__status-block--admin .attendance__status')?.textContent?.trim()
    await openSection(deliveriesId, 'Workspace')

    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    let deliveryReads = 0
    const defaultImpl = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (!url.includes('/api/attendance/notification-deliveries?')) return defaultImpl(input, init)
      expect(String(init?.method || 'GET').toUpperCase()).toBe('GET')
      deliveryReads += 1
      if (deliveryReads === 1) await pending
      return deliveryReads === 1
        ? jsonResponse(503, { ok: false, error: { message: 'delivery read failed' } })
        : jsonResponse(200, { ok: true, data: {
          items: [], total: 0, page: 1, pageSize: 50,
          counters: { pending: 0, sending: 0, sent: 0, retrying: 0, failed: 0, skipped: 0 },
        } })
    })

    try {
      container!.querySelector<HTMLButtonElement>(reload)!.click()
      await flushUi(8)
      expect(deliveryReads).toBe(1)
      if (timing === 'before copy') {
        release()
        await flushUi(8)
        expect(status()).toBe('delivery read failed')
      }

      const library = await openSection('attendance-admin-rule-template-library', 'Policies')
      if (timing === 'while hidden') {
        const prior = status()
        release()
        await flushUi(8)
        expect(status()).toBe(prior)
      }
      const callsBeforeCopy = vi.mocked(apiFetch).mock.calls.length
      const copy = Array.from(library.querySelectorAll('button'))
        .find(button => button.textContent?.trim() === 'Copy system to library')!
      expect(copy.disabled).toBe(false)
      copy.click()
      await flushUi(4)
      expect(vi.mocked(apiFetch).mock.calls).toHaveLength(callsBeforeCopy)
      expect(status()).toBe('System templates copied to library.')

      if (timing === 'after copy') {
        release()
        await flushUi(8)
        expect(status()).toBe('System templates copied to library.')
      }
      const deliveries = await openSection(deliveriesId, 'Workspace')
      if (timing === 'after return') {
        release()
        await flushUi(8)
        expect(status()).toBe('System templates copied to library.')
      }
      expect(deliveries.querySelector(localError)?.textContent?.trim()).toBe('delivery read failed')
      deliveries.querySelector<HTMLButtonElement>(reload)!.click()
      await flushUi(8)
      expect(deliveryReads).toBe(2)
      expect(deliveries.querySelector(localError)).toBeNull()
      expect(deliveries.querySelector('[data-attendance-notification-deliveries-empty]')).not.toBeNull()
      expect(status(), 'C5 success must preserve the unrelated admin status').toBe('System templates copied to library.')
    } finally {
      release()
      vi.mocked(apiFetch).mockImplementation(defaultImpl)
    }
  })

  it('C5 does not restore a denied list when a later admin settings read succeeds', async () => {
    attendanceNotificationDeliveriesData = {
      items: [{ id: 'previous', status: 'failed' }], total: 3, page: 1, pageSize: 50,
      counters: { pending: 0, sending: 0, sent: 0, retrying: 0, failed: 3, skipped: 0, outcome_unknown: 1 },
    }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)
    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-notification-deliveries"]')!.click()
    await flushUi(4)

    const section = () => container!.querySelector<HTMLElement>('#attendance-admin-notification-deliveries')!
    const rows = () => section().querySelectorAll('[data-attendance-notification-delivery-row]')
    const count = () => section().querySelector('[data-attendance-notification-deliveries-counter="failed"] strong')?.textContent
    const error = () => section().querySelector('[data-attendance-notification-deliveries-error]')
    const cap = () => section().querySelector('[data-attendance-notification-deliveries-cap]')
    expect(rows()).toHaveLength(1)
    expect(count()).toBe('3')
    expect(cap()).not.toBeNull()

    let finishSettings!: () => void
    const settings = new Promise<void>(resolve => { finishSettings = resolve })
    const original = vi.mocked(apiFetch).getMockImplementation()!
    const reads: string[] = []
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/settings')) {
        reads.push('settings')
        await settings
      }
      if (url.includes('/api/attendance/notification-deliveries?')) {
        reads.push(String(init?.method ?? 'GET'))
        if (reads.length === 2) {
          return jsonResponse(403, { ok: false, error: { code: 'FORBIDDEN', message: 'do not display' } })
        }
      }
      return original(input, init)
    })
    try {
      container!.querySelector<HTMLButtonElement>('[data-admin-section-workspace] [data-admin-reload]')!.click()
      await flushUi(16)
      expect(reads).toEqual(['settings', 'GET'])
      finishSettings()
      await flushUi(8)
      expect(rows()).toHaveLength(0)
      expect(cap()).toBeNull()
      expect(count()).toBe('0')
      const counters = section().querySelectorAll('[data-attendance-notification-deliveries-counter] strong')
      expect(Array.from(counters, item => item.textContent)).toEqual(['0', '0', '0', '0', '0', '0', '0'])
      expect(section().querySelector('[data-attendance-notification-deliveries-empty]')).toBeNull()
      expect(error()?.textContent?.trim()).toBe('You do not have permission to view notification deliveries.')

      section().querySelector<HTMLButtonElement>('[data-attendance-notification-deliveries-reload]')!.click()
      await flushUi(8)
      expect(reads).toEqual(['settings', 'GET', 'GET'])
      expect(error()).toBeNull()
      expect(rows()).toHaveLength(1)
      expect(count()).toBe('3')
      expect(cap()).not.toBeNull()
    } finally {
      finishSettings()
      vi.mocked(apiFetch).mockImplementation(original)
    }
  })

  it.each([
    'stale 403',
    'stale success',
    'current 403',
    'denied after failure',
    'current failure',
    'current empty',
    'network rejection',
    'delayed json body',
    'older completion while latest pending',
  ])('C5 notification deliveries respect the latest status filter with %s', async (scenario) => {
    const listBody = (id: string, status: string, total: number, failed: number) => ({
      ok: true,
      data: {
        items: [{
          id,
          sourceType: 'unscheduled_reminder',
          sourceId: `dispatch-${id}`,
          recipientRole: 'owner',
          channel: 'dingtalk_work_notification',
          status,
          attemptCount: 1,
          lastError: id,
          updatedAt: '2026-01-01T00:00:00.000Z',
        }],
        total,
        page: 1,
        pageSize: 50,
        counters: { pending: 0, sending: 0, sent: 0, retrying: 0, failed, skipped: 0 },
      },
    })
    const latestBody = listBody('delivery-failed-latest', 'failed', 6, 3)
    const olderBody = listBody('delivery-sent-older', 'sent', 11, 8)
    const forbiddenNotice = 'Admin permissions required to manage attendance settings.'
    attendanceNotificationDeliveriesData = listBody('delivery-initial-row', 'pending', 2, 1).data

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)
    const nav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-notification-deliveries"]')
    expect(nav).toBeTruthy()
    nav!.click()
    await flushUi(4)

    let releaseSent: (response: Response) => void = () => {}
    let rejectSent: (reason?: unknown) => void = () => {}
    const sentGate = new Promise<Response>((resolve, reject) => {
      releaseSent = resolve
      rejectSent = reject
    })
    let releaseFailed: (response: Response) => void = () => {}
    const failedGate = new Promise<Response>((resolve) => {
      releaseFailed = resolve
    })
    const defaultImpl = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = String(init?.method || 'GET').toUpperCase()
      if (method === 'GET' && url.includes('/api/attendance/notification-deliveries') && url.includes('status=sent')) return sentGate
      if (method === 'GET' && url.includes('/api/attendance/notification-deliveries') && url.includes('status=failed')) return failedGate
      return defaultImpl(input, init)
    })

    const cap = '[data-attendance-notification-deliveries-cap]'
    const counter = '[data-attendance-notification-deliveries-counter="failed"] strong'
    const reload = '[data-attendance-notification-deliveries-reload]'
    const sectionOf = () => container!.querySelector<HTMLElement>('#attendance-admin-notification-deliveries')
    const chooseStatus = async (status: string) => {
      const section = sectionOf()
      expect(section).toBeTruthy()
      const filter = section!.querySelector<HTMLSelectElement>('[data-attendance-notification-deliveries-status-filter]')
      expect(filter).toBeTruthy()
      filter!.value = status
      filter!.dispatchEvent(new Event('change', { bubbles: true }))
      await flushUi(8)
      const requests = vi.mocked(apiFetch).mock.calls.filter(([url]) =>
        String(url).includes('/api/attendance/notification-deliveries') && String(url).includes(`status=${status}`),
      )
      expect(requests).toHaveLength(1)
    }

    const expectNoFault = (section: HTMLElement) => {
      expect(section.querySelector('[data-attendance-notification-deliveries-error]')?.textContent?.trim() || '').toBe('')
      expect(container!.textContent || '').not.toContain(forbiddenNotice)
      expect(container!.textContent || '').not.toContain('notification-deliveries-offline')
      expect(container!.textContent || '').not.toContain('Failed to load notification deliveries')
      expect(container!.textContent || '').not.toContain('加载通知投递失败')
    }

    try {
      await chooseStatus('sent')
      if (scenario === 'denied after failure') {
        releaseSent(jsonResponse(503, { ok: false, error: { message: 'earlier list failure' } }))
        await flushUi(8)
        const banner = '.attendance__status-block--admin .attendance__status'
        expect(container!.querySelector(banner)?.textContent?.trim()).toBe('earlier list failure')
        await chooseStatus('failed')
        releaseFailed(jsonResponse(403, { ok: false }))
        await flushUi(8)
        expect(container!.textContent).toContain(forbiddenNotice)
        expect(container!.querySelector(banner)).toBeNull()
        expect(sectionOf()).toBeNull()

        const readAgain = container!.querySelector<HTMLButtonElement>(reload)
        expect(readAgain).not.toBeNull()
        const before = vi.mocked(apiFetch).mock.calls.length
        let finish!: (response: Response) => void
        vi.mocked(apiFetch).mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
        readAgain!.click()
        await flushUi(4)
        expect(readAgain!.disabled).toBe(true)
        expect(sectionOf()).toBeNull()
        const calls = vi.mocked(apiFetch).mock.calls.slice(before)
        expect(calls).toHaveLength(1)
        expect(String(calls[0]?.[0])).toContain('/api/attendance/notification-deliveries?')
        expect(String(calls[0]?.[0])).toContain('status=failed')
        expect(calls[0]?.[1]?.method ?? 'GET').toBe('GET')
        finish(jsonResponse(200, latestBody))
        await flushUi(8)
        // Restoring the other admin panels also re-reads their data.
        const restored = vi.mocked(apiFetch).mock.calls.slice(before + 1)
        expect(restored.map(([input, init]) => [
          init?.method ?? 'GET', (typeof input === 'string' ? input : input.url).split('?')[0],
        ])).toEqual([
          ['GET', '/api/attendance/report-fields'],
          ['GET', '/api/attendance/holidays'],
          ['GET', '/api/attendance/groups'],
        ])
        expect(sectionOf()?.textContent).toContain('delivery-failed-latest')
        expect(sectionOf()?.querySelector(counter)?.textContent?.trim()).toBe('3')
        expectNoFault(sectionOf()!)
        return
      }
      let releaseOlderJson!: (value: unknown) => void
      if (scenario === 'delayed json body') {
        const olderJson = new Promise<unknown>((resolve) => { releaseOlderJson = resolve })
        const response = jsonResponse(200, null)
        response.json = vi.fn(() => olderJson)
        releaseSent(response)
        await flushUi(8)
        expect(response.json).toHaveBeenCalledTimes(1)
      }
      await chooseStatus('failed')
      if (scenario === 'older completion while latest pending') {
        releaseSent(jsonResponse(200, olderBody))
        await flushUi(8)
        const pending = sectionOf()
        expect(pending).toBeTruthy()
        expect(pending!.querySelector<HTMLButtonElement>(reload)?.disabled).toBe(true)
        expect(pending!.textContent || '').not.toContain('delivery-sent-older')
        expect(pending!.querySelector(cap)?.textContent?.trim()).toBe('Showing first 1 of 2')
        expect(pending!.querySelector(counter)?.textContent?.trim()).toBe('1')
        expectNoFault(pending!)
        releaseFailed(jsonResponse(200, latestBody))
        await flushUi(8)
      } else if (scenario.startsWith('current')) {
        if (scenario === 'current 403') releaseFailed(jsonResponse(403, { ok: false }))
        else if (scenario === 'current failure') releaseFailed(jsonResponse(503, { ok: false, error: { message: 'current failure' } }))
        else releaseFailed(jsonResponse(200, { ok: true, data: { ...latestBody.data, items: [], total: 0 } }))
        await flushUi(8)
        releaseSent(jsonResponse(200, olderBody))
        await flushUi(8)
        expect(container!.textContent).not.toContain('delivery-sent-older')
        if (scenario === 'current 403') expect(container!.textContent).toContain(forbiddenNotice)
        else if (scenario === 'current failure') {
          expect(sectionOf()!.querySelector('[data-attendance-notification-deliveries-error]')?.textContent?.trim()).toBe('current failure')
          expect(container!.querySelector('.attendance__status-block--admin .attendance__status--error')?.textContent?.trim()).toBe('current failure')
          expect(sectionOf()!.querySelector<HTMLButtonElement>(reload)?.disabled).toBe(false)
        } else {
          expect(sectionOf()!.querySelector('[data-attendance-notification-deliveries-empty]')).not.toBeNull()
          expect(sectionOf()!.querySelector(cap)).toBeNull()
          expect(sectionOf()!.querySelector(counter)?.textContent?.trim()).toBe('3')
          expectNoFault(sectionOf()!)
        }
        return
      } else {
        releaseFailed(jsonResponse(200, latestBody))
        await flushUi(8)
        if (scenario === 'delayed json body') releaseOlderJson(olderBody)
        else if (scenario === 'stale success') releaseSent(jsonResponse(200, olderBody))
        else if (scenario === 'stale 403') releaseSent(jsonResponse(403, { ok: false, error: { code: 'FORBIDDEN', message: 'forbidden' } }))
        else rejectSent(new Error('notification-deliveries-offline'))
        await flushUi(8)
      }

      const section = sectionOf()
      expect(section).toBeTruthy()
      expect(section!.querySelector<HTMLSelectElement>('[data-attendance-notification-deliveries-status-filter]')?.value).toBe('failed')
      const rowText = Array.from(section!.querySelectorAll('[data-attendance-notification-delivery-row]')).map((row) => row.textContent || '').join('\n')
      expect(section!.querySelectorAll('[data-attendance-notification-delivery-row]').length).toBe(1)
      expect(rowText).toContain('delivery-failed-latest')
      expect(rowText).not.toContain('delivery-sent-older')
      expect(rowText).not.toContain('delivery-initial-row')
      expect(section!.querySelector(cap)?.textContent?.trim()).toBe('Showing first 1 of 6')
      expect(section!.querySelector(counter)?.textContent?.trim()).toBe('3')
      expect(section!.querySelector<HTMLButtonElement>(reload)?.disabled).toBe(false)
      expect(section!.querySelector('[data-attendance-notification-deliveries-empty]')).toBeNull()
      expectNoFault(section!)
    } finally {
      vi.mocked(apiFetch).mockImplementation(defaultImpl)
    }
  })

  async function openDeliveryHistory(data: Record<string, unknown>) {
    attendanceNotificationDeliveriesData = data
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)
    const nav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-notification-deliveries"]')!
    nav.click()
    await flushUi(4)
    const section = container!.querySelector<HTMLElement>('#attendance-admin-notification-deliveries')!
    expect(window.getComputedStyle(section).display).not.toBe('none')
    return section
  }

  it.each([
    {},
    { items: null },
    { items: 'pending' },
    { items: [null] },
    { items: [{ status: 'pending' }] },
    { items: [{ id: '   ', status: 'failed' }] },
    { items: [{ id: 'd1' }] },
    { items: [{ id: 'd1', status: 'unknown' }] },
    { items: [{ id: 'd1', status: 'PENDING' }] },
    { items: [{ id: 'd1', status: ' pending' }] },
    { items: [{ id: 'd1', status: 0 }] },
    { items: [{ id: 'd1', status: ['pending'] }] },
    { items: [{ id: 'd1', status: 'failed' }, { id: 'd2', status: 'not-a-status' }] },
    { items: [{ id: 'd1', status: 'sent' }, null] },
    { items: [{ id: ['d1'], status: 'sent' }] },
  ])('delivery snapshot validation rejects malformed page %#', async (snapshot) => {
    const section = await openDeliveryHistory(snapshot)
    expect(section.querySelector('[data-attendance-notification-deliveries-error]')?.textContent?.trim()).toBe('Failed to load notification deliveries')
    expect(section.querySelector('[data-attendance-notification-delivery-row]')).toBeNull()
    expect(section.querySelector('[data-attendance-notification-deliveries-empty]')).toBeNull()
  })

  it('delivery snapshot validation shows the empty indicator for an empty items array', async () => {
    const section = await openDeliveryHistory({ items: [] })
    expect(section.querySelector('[data-attendance-notification-deliveries-error]')).toBeNull()
    expect(section.querySelector('[data-attendance-notification-delivery-row]')).toBeNull()
    expect(section.querySelector('[data-attendance-notification-deliveries-empty]')).not.toBeNull()
  })

  it('delivery snapshot validation renders all allowed statuses', async () => {
    const statuses = ['pending', 'sending', 'sent', 'retrying', 'failed', 'skipped', 'outcome_unknown']
    const section = await openDeliveryHistory({
      items: statuses.map((status, index) => ({ id: `d${index + 1}`, status })),
      total: statuses.length,
    })
    expect(section.querySelector('[data-attendance-notification-deliveries-error]')).toBeNull()
    expect(section.querySelector('[data-attendance-notification-deliveries-empty]')).toBeNull()
    expect(section.querySelectorAll('[data-attendance-notification-delivery-row]')).toHaveLength(statuses.length)
    expect([...section.querySelectorAll('[data-attendance-notification-delivery-status]')].map((element) => element.getAttribute('data-attendance-notification-delivery-status'))).toEqual(statuses)
  })

  it('delivery snapshot validation keeps the previous rows and counts on malformed reloads', async () => {
    const section = await openDeliveryHistory({
      items: [{ id: 'first', status: 'sent' }], counters: { sent: 3 }, total: 3,
    })
    const original = vi.mocked(apiFetch).getMockImplementation()!
    let ok: unknown = 'true'
    const data = { items: [{ id: 'next', status: 'failed' }], counters: { sent: 0 }, total: 1 }
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      return url.includes('/api/attendance/notification-deliveries')
        ? jsonResponse(200, { ok, data }) : original(input, init)
    })
    async function reload() {
      section.querySelector<HTMLButtonElement>('[data-attendance-notification-deliveries-reload]')!.click()
      await flushUi(12)
    }
    const error = () => section.querySelector('[data-attendance-notification-deliveries-error]')
    const row = () => section.querySelector('[data-attendance-notification-delivery-status]')?.getAttribute('data-attendance-notification-delivery-status')
    const count = () => section.querySelector('[data-attendance-notification-deliveries-counter="sent"] strong')?.textContent?.trim()
    const expectRetained = () => {
      expect(error()?.textContent?.trim()).toBe('Failed to load notification deliveries')
      expect(row()).toBe('sent')
      expect(count()).toBe('3')
      expect(section.textContent).toContain('Showing first 1 of 3')
    }
    await reload()
    expectRetained()
    ok = true
    data.items[0]!.status = 'invalid'
    await reload()
    expectRetained()
    data.items[0]!.status = 'failed'
    await reload()
    expect(error()).toBeNull()
    expect(row()).toBe('failed')
    expect(count()).toBe('0')
  })

  it('renders C5 notification delivery counters and read-only delivery rows without retry controls', async () => {
    const counters = { pending: 1, sending: 0, sent: 1, retrying: 2, failed: 1, skipped: 0 }
    attendanceNotificationDeliveriesData = {
      items: [
        {
          id: 'delivery-failed-1',
          sourceType: 'unscheduled_reminder',
          sourceId: 'dispatch-1',
          sourceKey: 'unscheduled:dispatch-1:recipient:owner-1:channel:dingtalk_work_notification',
          recipientUserId: 'owner-1',
          recipientRole: 'owner',
          channel: 'dingtalk_work_notification',
          status: 'failed',
          attemptCount: 5,
          lastError: 'dingtalk_recipient_not_bound',
          updatedAt: '2026-06-11T09:00:00.000Z',
        },
        {
          id: 'delivery-sent-1',
          sourceType: 'comp_time_expiry_reminder',
          sourceId: 'balance-1',
          sourceKey: 'comp_time_expiry_reminder:balance-1:2026-06-20:recipient:user-1:channel:dingtalk_work_notification',
          recipientUserId: 'user-1',
          recipientRole: 'subject',
          channel: 'dingtalk_work_notification',
          status: 'sent',
          attemptCount: 1,
          deliveredAt: '2026-06-11T09:01:00.000Z',
          updatedAt: '2026-06-11T09:01:00.000Z',
        },
        {
          id: 'delivery-unknown-1',
          sourceType: 'unscheduled_reminder',
          sourceId: 'dispatch-2',
          recipientUserId: 'user-2',
          recipientRole: 'subject',
          channel: 'wecom_work_notification',
          status: 'outcome_unknown',
          attemptCount: 1,
        },
      ],
      total: 8,
      page: 1,
      pageSize: 50,
      counters: { ...counters, outcome_unknown: 3 },
    }

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const nav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-notification-deliveries"]')
    expect(nav).toBeTruthy()
    nav!.click()
    await flushUi(4)

    const section = container!.querySelector<HTMLElement>('#attendance-admin-notification-deliveries')
    expect(section).toBeTruthy()
    expect(window.getComputedStyle(section!).display).not.toBe('none')
    const text = section!.textContent || ''
    expect(text).toContain('Read-only delivery truth')
    expect(text).toContain('Unscheduled reminder')
    expect(text).toContain('Comp-time expiry')
    expect(text).toContain('owner-1')
    expect(text).toContain('dingtalk_recipient_not_bound')
    expect(text).toContain('Showing first 3 of 8')
    expect(Array.from(section!.querySelectorAll('[data-attendance-notification-delivery-status]'))
      .map(chip => chip.textContent?.trim())).toEqual(['Failed', 'Sent', 'Outcome unknown'])
    const unknownStatus = '[data-attendance-notification-delivery-status="outcome_unknown"]'
    const unknownCounter = '[data-attendance-notification-deliveries-counter="outcome_unknown"]'
    expect(section!.querySelector(unknownCounter)?.querySelector('span')?.textContent).toBe('Outcome unknown')
    expect(section!.querySelector(unknownCounter)?.querySelector('strong')?.textContent).toBe('3')
    expect(section!.querySelector('[data-attendance-notification-deliveries-counter="pending"] strong')?.textContent).toBe('1')
    expect(section!.querySelector('[data-attendance-notification-deliveries-counter="failed"]')?.textContent).toContain('1')
    expect(section!.querySelector('[data-attendance-notification-deliveries-counter="retrying"]')?.textContent).toContain('2')
    expect(
      Array.from(section!.querySelectorAll('button')).map(button => button.textContent || '').filter(label => /retry|resend|redeliver|replay/i.test(label)),
    ).toEqual([])
    expect(
      vi.mocked(apiFetch).mock.calls.some(([url]) =>
        String(url).includes('/api/attendance/notification-deliveries')
        && String(url).includes('page=1')
        && String(url).includes('pageSize=50'),
      ),
    ).toBe(true)

    const filter = section!.querySelector<HTMLSelectElement>('[data-attendance-notification-deliveries-status-filter]')
    expect(filter).toBeTruthy()
    const unknownOption = Array.from(filter!.options).find(option => option.value === 'outcome_unknown')
    expect(unknownOption?.textContent).toBe('Outcome unknown')
    filter!.value = 'outcome_unknown'
    filter!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(8)

    const deliveryCalls = vi.mocked(apiFetch).mock.calls.filter(([url]) => String(url).includes('/notification-deliveries'))
    expect(deliveryCalls.some(([url]) =>
      String(url).includes('/api/attendance/notification-deliveries') && String(url).includes('status=outcome_unknown'),
    )).toBe(true)
    const filteredRows = section!.querySelectorAll('[data-attendance-notification-delivery-row]')
    expect(filteredRows.length).toBe(1)
    expect(filteredRows[0]?.querySelector(unknownStatus)?.textContent).toBe('Outcome unknown')
    expect(filteredRows[0]?.textContent).toContain('WeCom work notification')
    expect(section!.querySelector(unknownCounter)?.querySelector('strong')?.textContent).toBe('3')
    expect(section!.querySelector('[data-attendance-notification-deliveries-counter="failed"] strong')?.textContent).toBe('1')

    try {
      useLocale().setLocale('zh-CN')
      await flushUi(2)
      expect(filteredRows[0]?.querySelector(unknownStatus)?.textContent).toBe('结果未知')
      expect(filteredRows[0]?.textContent).toContain('企业微信应用消息')
      expect(section!.querySelector(unknownCounter)?.querySelector('span')?.textContent).toBe('结果未知')
      expect(unknownOption?.textContent).toBe('结果未知')
    } finally {
      useLocale().setLocale('en')
      await flushUi(2)
    }

    attendanceNotificationDeliveriesData.counters = counters
    filter!.value = 'failed'
    filter!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(8)

    const calls = vi.mocked(apiFetch).mock.calls.map(([url]) => String(url))
    expect(calls.some(url => url.includes('/api/attendance/notification-deliveries') && url.includes('status=failed'))).toBe(true)
    const rows = section!.querySelectorAll('[data-attendance-notification-delivery-row]')
    expect(rows.length).toBe(1)
    expect(rows[0]?.textContent || '').toContain('dingtalk_recipient_not_bound')
    expect(section!.querySelector(unknownCounter)?.querySelector('strong')?.textContent).toBe('0')
    expect(vi.mocked(apiFetch).mock.calls
      .filter(([url]) => String(url).includes('/notification-deliveries'))
      .every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true)
  })

  it('loads punchPolicy.outdoor into the card and PUTs ONLY { punchPolicy: { outdoor } } (flow id round-trips)', async () => {
    attendanceSettingsData = {
      punchPolicy: { outdoor: { requireApproval: true, requireNote: true, requirePhoto: false, approvalFlowId: 'flow-out-7' } },
    }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const requireApproval = container!.querySelector<HTMLInputElement>('[data-outdoor="require-approval"]')
    const requireNote = container!.querySelector<HTMLInputElement>('[data-outdoor="require-note"]')
    const requirePhoto = container!.querySelector<HTMLInputElement>('[data-outdoor="require-photo"]')
    const flow = container!.querySelector<HTMLSelectElement>('[data-outdoor="approval-flow"]')
    expect(Boolean(requireApproval && requireNote && requirePhoto && flow)).toBe(true)
    // load: booleans → checkboxes; the saved flow id round-trips via the preserve-option even when it is not
    // in the active-flow list (so a previously-saved flow is never silently reset to '').
    expect(requireApproval!.checked).toBe(true)
    expect(requireNote!.checked).toBe(true)
    expect(requirePhoto!.checked).toBe(false)
    expect(flow!.value).toBe('flow-out-7')

    const saveButton = container!.querySelector<HTMLButtonElement>('[data-outdoor="save"]')
    expect(saveButton).toBeTruthy()
    saveButton!.click()
    await flushUi(6)

    // EXACTLY { punchPolicy: { outdoor: { requireApproval, requireNote, requirePhoto, approvalFlowId } } }:
    // no orgId, no sibling settings. toEqual (not toMatchObject) so any leak fails.
    expect(lastSettingsPutBody()).toEqual({
      punchPolicy: { outdoor: { requireApproval: true, requireNote: true, requirePhoto: false, approvalFlowId: 'flow-out-7' } },
    })
  })

  it('toggling the outdoor require-photo checkbox sends requirePhoto: true in the save payload', async () => {
    attendanceSettingsData = {
      punchPolicy: { outdoor: { requireApproval: true, requireNote: false, requirePhoto: false, approvalFlowId: 'flow-out-7' } },
    }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const requirePhoto = container!.querySelector<HTMLInputElement>('[data-outdoor="require-photo"]')
    expect(requirePhoto).toBeTruthy()
    expect(requirePhoto!.checked).toBe(false)
    requirePhoto!.checked = true
    requirePhoto!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(4)

    const saveButton = container!.querySelector<HTMLButtonElement>('[data-outdoor="save"]')
    saveButton!.click()
    await flushUi(6)

    expect(lastSettingsPutBody()).toEqual({
      punchPolicy: { outdoor: { requireApproval: true, requireNote: false, requirePhoto: true, approvalFlowId: 'flow-out-7' } },
    })
  })

  it('loads punchPolicy.merge into the in/out merge card and PUTs ONLY { punchPolicy: { merge } }', async () => {
    attendanceSettingsData = {
      punchPolicy: { merge: { internalWinsOnIn: true, externalWinsOnOut: true } },
    }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const internalWinsOnIn = container!.querySelector<HTMLInputElement>('[data-merge="internal-wins-on-in"]')
    const externalWinsOnOut = container!.querySelector<HTMLInputElement>('[data-merge="external-wins-on-out"]')
    expect(Boolean(internalWinsOnIn && externalWinsOnOut)).toBe(true)
    // load: persisted booleans → checkboxes (catches a missing applyInOutMergeToForm wire in the load flow).
    expect(internalWinsOnIn!.checked).toBe(true)
    expect(externalWinsOnOut!.checked).toBe(true)

    const saveButton = container!.querySelector<HTMLButtonElement>('[data-merge="save"]')
    expect(saveButton).toBeTruthy()
    saveButton!.click()
    await flushUi(6)

    // EXACTLY { punchPolicy: { merge: { internalWinsOnIn, externalWinsOnOut } } }: no orgId, no sibling
    // settings (outdoor / unscheduled ride the backend per-sub-key preserve). toEqual so any leak fails.
    expect(lastSettingsPutBody()).toEqual({
      punchPolicy: { merge: { internalWinsOnIn: true, externalWinsOnOut: true } },
    })
  })

  it('toggles one merge key from off and PUTs the exact partial body (asymmetric, default-off)', async () => {
    attendanceSettingsData = { punchPolicy: { merge: { internalWinsOnIn: false, externalWinsOnOut: false } } }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const internalWinsOnIn = container!.querySelector<HTMLInputElement>('[data-merge="internal-wins-on-in"]')
    const externalWinsOnOut = container!.querySelector<HTMLInputElement>('[data-merge="external-wins-on-out"]')
    // default off = both unchecked (no regression to existing append behaviour)
    expect(internalWinsOnIn!.checked).toBe(false)
    expect(externalWinsOnOut!.checked).toBe(false)
    internalWinsOnIn!.checked = true
    internalWinsOnIn!.dispatchEvent(new Event('change'))
    await flushUi(2)
    container!.querySelector<HTMLButtonElement>('[data-merge="save"]')!.click()
    await flushUi(6)

    // one key on, one off — the body carries both keys explicitly with the chosen booleans.
    expect(lastSettingsPutBody()).toEqual({
      punchPolicy: { merge: { internalWinsOnIn: true, externalWinsOnOut: false } },
    })
  })

  it('enabling outdoor approval from off PUTs requireApproval/requireNote=true + auto (empty) flow', async () => {
    attendanceSettingsData = { punchPolicy: { outdoor: { requireApproval: false, requireNote: false, approvalFlowId: '' } } }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const requireApproval = container!.querySelector<HTMLInputElement>('[data-outdoor="require-approval"]')
    const requireNote = container!.querySelector<HTMLInputElement>('[data-outdoor="require-note"]')
    expect(requireApproval!.checked).toBe(false)
    requireApproval!.checked = true
    requireApproval!.dispatchEvent(new Event('change'))
    requireNote!.checked = true
    requireNote!.dispatchEvent(new Event('change'))
    await flushUi(2)
    container!.querySelector<HTMLButtonElement>('[data-outdoor="save"]')!.click()
    await flushUi(6)

    expect(lastSettingsPutBody()).toEqual({
      punchPolicy: { outdoor: { requireApproval: true, requireNote: true, requirePhoto: false, approvalFlowId: '' } },
    })
  })

  it('disabling requireApproval PUTs requireApproval=false (default-off, no regression)', async () => {
    attendanceSettingsData = { punchPolicy: { outdoor: { requireApproval: true, requireNote: false, approvalFlowId: '' } } }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const requireApproval = container!.querySelector<HTMLInputElement>('[data-outdoor="require-approval"]')
    expect(requireApproval!.checked).toBe(true)
    requireApproval!.checked = false
    requireApproval!.dispatchEvent(new Event('change'))
    await flushUi(2)
    container!.querySelector<HTMLButtonElement>('[data-outdoor="save"]')!.click()
    await flushUi(6)

    expect(lastSettingsPutBody()).toEqual({
      punchPolicy: { outdoor: { requireApproval: false, requireNote: false, requirePhoto: false, approvalFlowId: '' } },
    })
  })

  it('the approval-flow select lists ONLY active outdoor_punch flows and saves the chosen id', async () => {
    attendanceApprovalFlowsData = [
      { id: 'flow-out-active', name: 'Outdoor Active', requestType: 'outdoor_punch', isActive: true, steps: [] },
      { id: 'flow-out-inactive', name: 'Outdoor Inactive', requestType: 'outdoor_punch', isActive: false, steps: [] },
      { id: 'flow-leave', name: 'Leave Flow', requestType: 'leave', isActive: true, steps: [] },
    ]
    attendanceSettingsData = { punchPolicy: { outdoor: { requireApproval: true, requireNote: false, approvalFlowId: '' } } }
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const flow = container!.querySelector<HTMLSelectElement>('[data-outdoor="approval-flow"]')
    expect(flow).toBeTruthy()
    // The select offers '' (auto) + ONLY the active outdoor_punch flow — the inactive outdoor flow and the
    // non-outdoor (leave) flow are filtered out by outdoorApprovalFlowOptions.
    expect(Array.from(flow!.querySelectorAll('option')).map((o) => o.value)).toEqual(['', 'flow-out-active'])

    // Choose the active outdoor flow and save → the chosen id is in the PUT body.
    flow!.value = 'flow-out-active'
    flow!.dispatchEvent(new Event('change'))
    await flushUi(2)
    container!.querySelector<HTMLButtonElement>('[data-outdoor="save"]')!.click()
    await flushUi(6)
    expect(lastSettingsPutBody()).toEqual({
      punchPolicy: { outdoor: { requireApproval: true, requireNote: false, requirePhoto: false, approvalFlowId: 'flow-out-active' } },
    })
  })

  it('keeps the group punch-method card read-only with only an Open drawer action', async () => {
    const card = await openAttendanceGroupPunchCard()
    // PM4: no inputs/toggles/save controls inside the punch card
    expect(card.querySelectorAll('input, select, textarea').length).toBe(0)
    const buttons = Array.from(card.querySelectorAll<HTMLButtonElement>('button'))
    expect(buttons.length).toBe(1)
    expect(buttons[0].textContent?.trim().startsWith('Open')).toBe(true)
    expect(buttons.every(button => button.type !== 'submit')).toBe(true)
    // PM5: T2 capabilities are honest not-available text, never controls
    expect(card.textContent).toContain('not available')
    expect(card.textContent?.toLowerCase()).toContain('wi-fi')
    expect(card.textContent?.toLowerCase()).toContain('face')
  })

  it('does not write punch policy or touch clock events from the group detail', async () => {
    const card = await openAttendanceGroupPunchCard()
    const openDrawer = card.querySelector<HTMLButtonElement>('[data-attendance-group-summary-action="open-punch-method-drawer"]')
    expect(openDrawer).toBeTruthy()
    openDrawer!.click()
    await flushUi(2)

    const drawer = container!.querySelector<HTMLElement>('[data-attendance-group-punch-method-drawer]')
    expect(drawer).toBeTruthy()
    const settingsAction = drawer!.querySelector<HTMLButtonElement>('[data-attendance-group-punch-method-settings-open]')
    expect(settingsAction).toBeTruthy()
    settingsAction!.click()
    await flushUi(2)

    const calls = vi.mocked(apiFetch).mock.calls
    // PM6: no settings write, no punch-policy POST/PUT
    const settingsWrites = calls.filter(([url, init]) =>
      String(url).includes('/api/attendance/settings')
      && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase()))
    expect(settingsWrites).toEqual([])
    // PM9: the punch card / group-detail flow neither punches nor writes events/records.
    // (A baseline GET /api/attendance/records overview load on admin mount is unrelated to this feature.)
    const punchEventCalls = calls.filter(([url]) => String(url).includes('/api/attendance/punch'))
    expect(punchEventCalls).toEqual([])
    const recordWrites = calls.filter(([url, init]) =>
      String(url).includes('/api/attendance/records')
      && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase()))
    expect(recordWrites).toEqual([])
    expect(container!.querySelector('[data-attendance-group-punch-method-drawer]')).toBeNull()
  })

  it('navigates from attendance group summary cards without issuing API writes', async () => {
    const openGroupRoute = vi.fn()
    app = createAttendanceApp(AttendanceView, { mode: 'admin', onOpenGroupRoute: openGroupRoute })
    app.mount(container!)
    await flushUi(8)

    const groupsNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-groups"]')
    expect(groupsNav).toBeTruthy()
    groupsNav!.click()
    await flushUi(4)

    const summaryGrid = container!.querySelector<HTMLElement>('[data-attendance-group-summaries]')
    expect(summaryGrid).toBeTruthy()
    expect(summaryGrid!.querySelectorAll('[data-attendance-group-summary-action]').length).toBe(9)

    const beforeCalls = vi.mocked(apiFetch).mock.calls.length
    const openWorkTime = summaryGrid!.querySelector<HTMLButtonElement>('[data-attendance-group-summary-action="open-work-time-drawer"]')
    expect(openWorkTime).toBeTruthy()
    openWorkTime!.click()
    await flushUi(2)
    expect(container!.querySelector('[data-attendance-group-work-time-drawer]')).toBeTruthy()
    expect(vi.mocked(apiFetch).mock.calls.slice(beforeCalls)).toHaveLength(0)

    container!.querySelector<HTMLButtonElement>('[data-attendance-group-work-time-close]')!.click()
    await flushUi(2)

    const beforeNavCalls = vi.mocked(apiFetch).mock.calls.length
    const expectedRoutes = [
      ['open-shifts', { groupId: 'group-a', step: 'schedule', surface: 'shifts' }],
      ['open-assignments', { groupId: 'group-a', step: 'schedule', surface: 'assignments' }],
      ['open-advanced-scheduling', { groupId: 'group-a', step: 'schedule', surface: 'advanced-scheduling' }],
      ['open-rule-sets', { groupId: 'group-a', step: 'rules', surface: 'rule-sets' }],
    ] as const
    for (const [actionKey] of expectedRoutes) {
      const action = summaryGrid!.querySelector<HTMLButtonElement>(
        `[data-attendance-group-summary-action="${actionKey}"]`,
      )
      expect(action).toBeTruthy()
      action!.click()
      await flushUi(2)
    }

    const newCalls = vi.mocked(apiFetch).mock.calls.slice(beforeNavCalls)
    expect(newCalls).toHaveLength(0)
    expect(openGroupRoute.mock.calls.map(([target]) => target)).toEqual(expectedRoutes.map(([, target]) => target))
    expect(window.getComputedStyle(container!.querySelector<HTMLElement>('#attendance-admin-groups')!).display).not.toBe('none')
  })

  it('opens the Holidays surface from the fixed-shift work-time drawer without writes', async () => {
    const openGroupRoute = vi.fn()
    app = createAttendanceApp(AttendanceView, { mode: 'admin', onOpenGroupRoute: openGroupRoute })
    app.mount(container!)
    await flushUi(8)

    const groupsNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-groups"]')
    expect(groupsNav).toBeTruthy()
    groupsNav!.click()
    await flushUi(4)

    const openWorkTime = container!.querySelector<HTMLButtonElement>('[data-attendance-group-summary-action="open-work-time-drawer"]')
    expect(openWorkTime).toBeTruthy()
    openWorkTime!.click()
    await flushUi(2)

    const drawer = container!.querySelector<HTMLElement>('[data-attendance-group-work-time-drawer]')
    expect(drawer).toBeTruthy()
    expect(drawer!.querySelector('[data-attendance-group-work-time-holidays]')?.textContent).toContain('Holiday calendar')

    const beforeCalls = vi.mocked(apiFetch).mock.calls.length
    const openHolidays = drawer!.querySelector<HTMLButtonElement>('[data-attendance-group-work-time-holidays-open]')
    expect(openHolidays).toBeTruthy()
    openHolidays!.click()
    await flushUi(4)

    expect(vi.mocked(apiFetch).mock.calls.slice(beforeCalls)).toHaveLength(0)
    expect(container!.querySelector('[data-attendance-group-work-time-drawer]')).toBeNull()
    expect(openGroupRoute).toHaveBeenCalledWith({ groupId: 'group-a', step: 'calendar', surface: null })
    expect(window.getComputedStyle(container!.querySelector<HTMLElement>('#attendance-admin-groups')!).display).not.toBe('none')
  })

  it('routes the fixed-shift drawer and schedule-stage controls through the group route event', async () => {
    const openGroupRoute = vi.fn()
    app = createAttendanceApp(AttendanceView, { mode: 'admin', onOpenGroupRoute: openGroupRoute })
    app.mount(container!)
    await flushUi(8)

    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-groups"]')!.click()
    await flushUi(4)
    const beforeCalls = vi.mocked(apiFetch).mock.calls.length

    const openWorkTimeAction = () => {
      container!.querySelector<HTMLButtonElement>(
        '[data-attendance-group-summary-action="open-work-time-drawer"]',
      )!.click()
    }
    for (const [selector, target] of [
      ['[data-attendance-group-work-time-shifts-open]', { groupId: 'group-a', step: 'schedule', surface: 'shifts' }],
      ['[data-attendance-group-work-time-assignments-open]', { groupId: 'group-a', step: 'schedule', surface: 'assignments' }],
      ['[data-attendance-group-work-time-advanced-scheduling-open]', { groupId: 'group-a', step: 'schedule', surface: 'advanced-scheduling' }],
    ] as const) {
      openWorkTimeAction()
      await flushUi(2)
      container!.querySelector<HTMLButtonElement>(selector)!.click()
      await flushUi(2)
      expect(openGroupRoute).toHaveBeenLastCalledWith(target)
      expect(container!.querySelector('[data-attendance-group-work-time-drawer]')).toBeNull()
    }

    const openRulePolicyAction = () => {
      container!.querySelector<HTMLButtonElement>(
        '[data-attendance-group-summary-action="open-rule-policy-drawer"]',
      )!.click()
    }
    for (const [selector, target] of [
      ['[data-attendance-group-rule-policy-rule-sets-open]', { groupId: 'group-a', step: 'rules', surface: 'rule-sets' }],
      ['[data-attendance-group-rule-policy-holidays-open]', { groupId: 'group-a', step: 'calendar', surface: null }],
    ] as const) {
      openRulePolicyAction()
      await flushUi(2)
      container!.querySelector<HTMLButtonElement>(selector)!.click()
      await flushUi(2)
      expect(openGroupRoute).toHaveBeenLastCalledWith(target)
      expect(container!.querySelector('[data-attendance-group-rule-policy-drawer]')).toBeNull()
    }

    container!.querySelector<HTMLButtonElement>('[data-attendance-group-workflow-step="schedule"]')!.click()
    await flushUi(2)
    container!.querySelector<HTMLButtonElement>('[data-attendance-group-fixed-schedule-assignments-open]')!.click()
    await flushUi(2)
    expect(openGroupRoute).toHaveBeenLastCalledWith({
      groupId: 'group-a',
      step: 'schedule',
      surface: 'assignments',
    })
    expect(vi.mocked(apiFetch).mock.calls.slice(beforeCalls)).toHaveLength(0)
  })

  // A3 as originally worded (schedule STAGE silently does nothing on an unsaved group) is NOT
  // REAL — a runtime UI walk confirmed the schedule stage already shows "Save basic info to
  // unlock schedule preview and assignment actions" + a "Complete basic info" button for an
  // unsaved group (see the placeholder assertion in "restores the live user picker..." above).
  // A narrower, adjacent defect IS real: the group-editing DRAWERS (opened from the policies
  // stage's summary-card actions, reachable even before the group is saved) have jump-off
  // buttons — "Open Shifts" / "Open Assignments" / "Open Advanced scheduling" / "Open Rule
  // sets" / "Open Holidays" — that silently did nothing on an unsaved group.
  it('surfaces a visible message when a group-editing drawer jump-off button is used on an unsaved group (A3, narrowed)', async () => {
    const openGroupRoute = vi.fn()
    app = createAttendanceApp(AttendanceView, { mode: 'admin', onOpenGroupRoute: openGroupRoute })
    app.mount(container!)
    await flushUi(8)

    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-groups"]')!.click()
    await flushUi(4)

    const groupsSection = container!.querySelector<HTMLElement>('[data-attendance-group-manager]')
    expect(groupsSection).toBeTruthy()
    const newGroupButton = Array.from(groupsSection!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('New group'))
    expect(newGroupButton).toBeTruthy()
    newGroupButton!.click()
    await flushUi(2)
    expect(groupsSection!.querySelector('[data-attendance-group-detail]')?.textContent).toContain('New attendance group')

    // Before the fix, clicking any of these jump-off actions on an unsaved group returned early
    // with zero feedback. Confirm the drawer path (work-time drawer's "Open Shifts").
    const openWorkTime = groupsSection!.querySelector<HTMLButtonElement>(
      '[data-attendance-group-summary-action="open-work-time-drawer"]',
    )
    expect(openWorkTime).toBeTruthy()
    openWorkTime!.click()
    await flushUi(2)
    const draftDrawer = groupsSection!.querySelector<HTMLElement>('[data-attendance-group-work-time-drawer]')
    expect(draftDrawer).toBeTruthy()

    draftDrawer!.querySelector<HTMLButtonElement>('[data-attendance-group-work-time-shifts-open]')!.click()
    await flushUi(2)

    expect(openGroupRoute).not.toHaveBeenCalled()
    const status = container!.querySelector('.attendance__status-block--admin .attendance__status')
    expect(status).toBeTruthy()
    expect(status!.classList.contains('attendance__status--error')).toBe(true)
    expect(status!.textContent).toContain('Save the attendance group before opening this.')
  })

  it('routes the non-fixed schedule-stage control to advanced scheduling', async () => {
    attendanceGroupsData = [{
      id: 'group-a',
      name: 'Rotation Team',
      code: 'rotation-team',
      timezone: 'Asia/Shanghai',
      ruleSetId: 'rule-set-1',
      attendanceType: 'scheduled_shift',
      description: 'Rotation schedule group',
      memberCount: 1,
    }]
    const openGroupRoute = vi.fn()
    app = createAttendanceApp(AttendanceView, { mode: 'admin', onOpenGroupRoute: openGroupRoute })
    app.mount(container!)
    await flushUi(8)

    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-groups"]')!.click()
    await flushUi(4)
    container!.querySelector<HTMLButtonElement>('[data-attendance-group-workflow-step="schedule"]')!.click()
    await flushUi(2)
    container!.querySelector<HTMLButtonElement>('[data-attendance-group-advanced-scheduling-open]')!.click()
    await flushUi(2)

    expect(openGroupRoute).toHaveBeenCalledWith({
      groupId: 'group-a',
      step: 'schedule',
      surface: 'advanced-scheduling',
    })
  })

  it('previews fixed schedule coverage and disables apply when blocking conflicts exist', async () => {
    const previewBodies: unknown[] = []
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/groups/group-a/fixed-schedule/editor')) {
        return jsonResponse(200, { ok: true, data: {
          groupId: 'group-a', state: 'pending_apply', reasonCodes: ['TARGET_MEMBER_MISSING'],
          desired: { shiftId: 'shift-a', startDate: '2026-06-01', endDate: '2026-06-30', revision: 3 },
          drift: { managedSets: [] },
          referenceEligibility: { shiftId: 'shift-a', allowed: false, reasonCode: 'ATTENDANCE_SHIFT_MULTI_SEGMENT_CALCULATION_DISABLED' },
        } })
      }
      if (url.includes('/api/attendance/rule-sets')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              { id: 'rule-set-1', name: 'Ops Rules', scope: 'org', version: 3, isDefault: true },
            ],
            total: 1,
          },
        })
      }
      if (url.includes('/api/attendance/groups/group-a/fixed-schedule/preview') && init?.method === 'POST') {
        previewBodies.push(JSON.parse(String(init.body || '{}')))
        return jsonResponse(200, {
          ok: true,
          data: {
            group: {
              id: 'group-a',
              name: 'Ops Team',
              timezone: 'Asia/Shanghai',
            },
            shift: {
              id: 'shift-a',
              name: 'Day shift',
                segments: [{ startTime: '08:00', endTime: '12:00', endDayOffset: 0 }, { startTime: '13:00', endTime: '17:00', endDayOffset: 0 }],
              timezone: 'Asia/Shanghai',
              workStartTime: '09:00',
              workEndTime: '18:00',
              lateGraceMinutes: 10,
              earlyGraceMinutes: 5,
              roundingMinutes: 5,
              workingDays: [1, 2, 3, 4, 5],
            },
            window: { startDate: '2026-06-01', endDate: '2026-06-30' },
            target: { total: 3, userIds: ['user-create', 'user-skip', 'user-conflict'] },
            wouldCreate: [
              { userId: 'user-create', shiftId: 'shift-a', startDate: '2026-06-01', endDate: '2026-06-30', isActive: true },
            ],
            skipped: [
              { assignmentId: 'assignment-skip', userId: 'user-skip', shiftId: 'shift-a', startDate: '2026-06-01', endDate: '2026-06-30' },
            ],
            blockingConflicts: [
              {
                conflictType: 'shift_assignment_overlap',
                draftKind: 'shift',
                existingKind: 'shift',
                assignmentId: 'assignment-conflict',
                userId: 'user-conflict',
                startDate: '2026-06-01',
                endDate: '2026-06-30',
                existingStartDate: '2026-06-10',
                existingEndDate: '2026-06-20',
                message: 'Shift assignment overlaps an active shift assignment for the same user',
              },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/groups/group-a/members')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              { id: 'member-1', groupId: 'group-a', userId: 'user-create', createdAt: '2026-03-28T08:00:00.000Z' },
            ],
            total: 3,
          },
        })
      }
      if (url.includes('/api/attendance/groups')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'group-a',
                name: 'Ops Team',
                code: 'ops-team',
                timezone: 'Asia/Shanghai',
                ruleSetId: 'rule-set-1',
                description: 'Operations attendance group',
              },
            ],
            total: 1,
          },
        })
      }
      if (url.includes('/api/attendance/shifts')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'shift-a',
                name: 'Day shift',
                segments: [{ startTime: '08:00', endTime: '12:00', endDayOffset: 0 }, { startTime: '13:00', endTime: '17:00', endDayOffset: 0 }],
                timezone: 'Asia/Shanghai',
                workStartTime: '09:00',
                workEndTime: '18:00',
                lateGraceMinutes: 10,
                earlyGraceMinutes: 5,
                roundingMinutes: 5,
                workingDays: [1, 2, 3, 4, 5],
              },
            ],
          },
        })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)

    const groupsNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-groups"]')
    expect(groupsNav).toBeTruthy()
    groupsNav!.click()
    await flushUi(4)

    const previewPanel = container!.querySelector<HTMLElement>('[data-attendance-group-fixed-schedule-preview]')
    expect(previewPanel).toBeTruthy()
    const shiftSelect = previewPanel!.querySelector<HTMLSelectElement>('[data-attendance-group-fixed-schedule-shift]')
    expect(shiftSelect).toBeTruthy()
    shiftSelect!.value = 'shift-a'
    shiftSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(previewPanel!, '[data-attendance-group-fixed-schedule-start]', '2026-06-01')
    setInput(previewPanel!, '[data-attendance-group-fixed-schedule-end]', '2026-06-30')
    await flushUi(2)

    const weekMatrix = previewPanel!.querySelector<HTMLElement>('[data-attendance-group-fixed-schedule-week-matrix]')
    expect(weekMatrix).toBeTruthy()
    expect(weekMatrix!.textContent).toContain('Day shift')
    expect(weekMatrix!.textContent).toContain('08:00-12:00 / 13:00-17:00')
    expect(shiftSelect!.textContent).toContain('08:00-12:00 / 13:00-17:00')
    expect(weekMatrix!.textContent).toContain('Sun')
    expect(weekMatrix!.textContent).toContain('Rest')

    expect(previewPanel!.querySelector<HTMLButtonElement>('[data-attendance-group-fixed-schedule-rebuild-submit]')?.disabled).toBe(true)
    expect(previewPanel!.querySelector('[data-attendance-group-fixed-schedule-eligibility]')?.textContent).toContain('cannot apply or rebuild multi-segment')
    const previewButton = previewPanel!.querySelector<HTMLButtonElement>('[data-attendance-group-fixed-schedule-preview-submit]')
    expect(previewButton).toBeTruthy()
    previewButton!.click()
    await flushUi(8)

    expect(previewBodies).toEqual([
      {
        shiftId: 'shift-a',
        startDate: '2026-06-01',
        endDate: '2026-06-30',
      },
    ])
    expect(previewPanel!.querySelector('[data-attendance-group-fixed-schedule-preview-summary]')?.textContent).toContain('3 target members')
    expect(previewPanel!.querySelector('[data-attendance-group-fixed-schedule-preview-create]')?.textContent).toContain('1')
    expect(previewPanel!.querySelector('[data-attendance-group-fixed-schedule-preview-skip]')?.textContent).toContain('1')
    expect(previewPanel!.querySelector('[data-attendance-group-fixed-schedule-preview-conflict]')?.textContent).toContain('1')
    expect(previewPanel!.querySelector<HTMLButtonElement>('[data-attendance-group-fixed-schedule-apply-submit]')?.disabled).toBe(true)
    expect(vi.mocked(apiFetch).mock.calls.some(([input, init]) =>
      String(input) === '/api/attendance/assignments' && init?.method === 'POST'
    )).toBe(false)
  })

  it('applies a fixed schedule preview through the group route without posting individual assignments', async () => {
    const previewBodies: unknown[] = []
    const applyBodies: unknown[] = []
    const previewData = {
      group: {
        id: 'group-a',
        name: 'Ops Team',
        timezone: 'Asia/Shanghai',
      },
      shift: {
        id: 'shift-a',
        name: 'Day shift',
        segments: [{ startTime: '08:00', endTime: '12:00', endDayOffset: 0 }, { startTime: '13:00', endTime: '17:00', endDayOffset: 0 }],
        timezone: 'Asia/Shanghai',
        workStartTime: '09:00',
        workEndTime: '18:00',
        lateGraceMinutes: 10,
        earlyGraceMinutes: 5,
        roundingMinutes: 5,
        workingDays: [1, 2, 3, 4, 5],
      },
      window: { startDate: '2026-06-01', endDate: '2026-06-30' },
      target: { total: 2, userIds: ['user-create', 'user-skip'] },
      wouldCreate: [
        { userId: 'user-create', shiftId: 'shift-a', startDate: '2026-06-01', endDate: '2026-06-30', isActive: true },
      ],
      skipped: [
        { assignmentId: 'assignment-skip', userId: 'user-skip', shiftId: 'shift-a', startDate: '2026-06-01', endDate: '2026-06-30' },
      ],
      blockingConflicts: [],
    }
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/groups/group-a/fixed-schedule/editor')) {
        return jsonResponse(200, { ok: true, data: {
          groupId: 'group-a', state: 'pending_apply', reasonCodes: ['TARGET_MEMBER_MISSING'],
          desired: { shiftId: 'shift-a', startDate: '2026-06-01', endDate: '2026-06-30', revision: 3 },
          drift: { managedSets: [] },
          referenceEligibility: { shiftId: 'shift-a', allowed: true, reasonCode: null },
        } })
      }
      if (url.includes('/api/attendance/rule-sets')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              { id: 'rule-set-1', name: 'Ops Rules', scope: 'org', version: 3, isDefault: true },
            ],
            total: 1,
          },
        })
      }
      if (url.includes('/api/attendance/groups/group-a/fixed-schedule/preview') && init?.method === 'POST') {
        previewBodies.push(JSON.parse(String(init.body || '{}')))
        return jsonResponse(200, { ok: true, data: previewData })
      }
      if (url.includes('/api/attendance/groups/group-a/fixed-schedule/apply') && init?.method === 'POST') {
        applyBodies.push(JSON.parse(String(init.body || '{}')))
        return jsonResponse(201, {
          ok: true,
          data: {
            ...previewData,
            applied: true,
            created: [
              { id: 'assignment-created', userId: 'user-create', shiftId: 'shift-a', startDate: '2026-06-01', endDate: '2026-06-30', isActive: true },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/groups/group-a/members')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              { id: 'member-1', groupId: 'group-a', userId: 'user-create', createdAt: '2026-03-28T08:00:00.000Z' },
            ],
            total: 2,
          },
        })
      }
      if (url.includes('/api/attendance/groups')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'group-a',
                name: 'Ops Team',
                code: 'ops-team',
                timezone: 'Asia/Shanghai',
                ruleSetId: 'rule-set-1',
                description: 'Operations attendance group',
              },
            ],
            total: 1,
          },
        })
      }
      if (url.includes('/api/attendance/shifts')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'shift-a',
                name: 'Day shift',
        segments: [{ startTime: '08:00', endTime: '12:00', endDayOffset: 0 }, { startTime: '13:00', endTime: '17:00', endDayOffset: 0 }],
                timezone: 'Asia/Shanghai',
                workStartTime: '09:00',
                workEndTime: '18:00',
                lateGraceMinutes: 10,
                earlyGraceMinutes: 5,
                roundingMinutes: 5,
                workingDays: [1, 2, 3, 4, 5],
              },
            ],
          },
        })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)

    const groupsNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-groups"]')
    expect(groupsNav).toBeTruthy()
    groupsNav!.click()
    await flushUi(4)

    const previewPanel = container!.querySelector<HTMLElement>('[data-attendance-group-fixed-schedule-preview]')
    expect(previewPanel).toBeTruthy()
    const shiftSelect = previewPanel!.querySelector<HTMLSelectElement>('[data-attendance-group-fixed-schedule-shift]')
    expect(shiftSelect).toBeTruthy()
    shiftSelect!.value = 'shift-a'
    shiftSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(previewPanel!, '[data-attendance-group-fixed-schedule-start]', '2026-06-01')
    setInput(previewPanel!, '[data-attendance-group-fixed-schedule-end]', '2026-06-30')
    await flushUi(2)

    previewPanel!.querySelector<HTMLButtonElement>('[data-attendance-group-fixed-schedule-preview-submit]')!.click()
    await flushUi(8)
    const applyButton = previewPanel!.querySelector<HTMLButtonElement>('[data-attendance-group-fixed-schedule-apply-submit]')
    expect(applyButton).toBeTruthy()
    expect(applyButton!.disabled).toBe(false)
    applyButton!.click()
    await flushUi(8)

    const expectedBody = {
      shiftId: 'shift-a',
      startDate: '2026-06-01',
      endDate: '2026-06-30',
    }
    expect(previewBodies).toEqual([expectedBody])
    expect(applyBodies).toEqual([{ ...expectedBody, expectedConfigRevision: 3 }])
    expect(previewPanel!.querySelector('[data-attendance-group-fixed-schedule-apply-created]')?.textContent).toContain('1')
    expect(applyButton!.disabled).toBe(true)
    applyButton!.click()
    await flushUi(2)
    expect(applyBodies).toEqual([{ ...expectedBody, expectedConfigRevision: 3 }])
    expect(vi.mocked(apiFetch).mock.calls.some(([input, init]) =>
      String(input) === '/api/attendance/assignments' && init?.method === 'POST'
    )).toBe(false)
  })

  it('rebuilds and clears managed fixed schedule rows through group routes', async () => {
    const rebuildBodies: unknown[] = []
    const clearBodies: unknown[] = []
    let captureAssignmentRefresh = false
    let resolveOldAssignmentRefresh!: (response: Response) => void
    const oldAssignmentRefresh = new Promise<Response>((resolve) => { resolveOldAssignmentRefresh = resolve })
    const confirmSpy = vi.spyOn(window, 'confirm')
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true)
    const rebuiltData = {
      group: { id: 'group-a', name: 'Ops Team', timezone: 'Asia/Shanghai' },
      shift: {
        id: 'shift-a',
        name: 'Day shift',
        timezone: 'Asia/Shanghai',
        workStartTime: '09:00',
        workEndTime: '18:00',
        lateGraceMinutes: 10,
        earlyGraceMinutes: 5,
        roundingMinutes: 5,
        workingDays: [1, 2, 3, 4, 5],
      },
      window: { startDate: '2026-06-01', endDate: '2026-06-30' },
      target: { total: 2, userIds: ['user-create', 'user-stale'] },
      wouldCreate: [
        { userId: 'user-create', shiftId: 'shift-a', startDate: '2026-06-01', endDate: '2026-06-30', isActive: true },
      ],
      skipped: [],
      skippedManaged: [],
      skippedUnmanaged: [],
      skippedExternalManaged: [],
      blockingConflicts: [],
      rebuilt: true,
      created: [
        { id: 'assignment-created', userId: 'user-create', shiftId: 'shift-a', startDate: '2026-06-01', endDate: '2026-06-30', isActive: true },
      ],
      deactivated: [
        { id: 'assignment-stale', userId: 'user-stale', shiftId: 'shift-a', startDate: '2026-06-01', endDate: '2026-06-30', isActive: false },
      ],
    }

    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.startsWith('/api/attendance/assignments?') && captureAssignmentRefresh) {
        captureAssignmentRefresh = false
        return oldAssignmentRefresh
      }
      if (url.includes('/api/attendance/groups/group-a/fixed-schedule/editor')) {
        return jsonResponse(200, { ok: true, data: {
          groupId: 'group-a', state: 'pending_apply', reasonCodes: ['TARGET_MEMBER_MISSING'],
          desired: { shiftId: 'shift-a', startDate: '2026-06-01', endDate: '2026-06-30', revision: 3 },
          drift: { managedSets: [] },
          referenceEligibility: { shiftId: 'shift-a', allowed: true, reasonCode: null },
        } })
      }
      if (url.includes('/api/attendance/rule-sets')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              { id: 'rule-set-1', name: 'Ops Rules', scope: 'org', version: 3, isDefault: true },
            ],
            total: 1,
          },
        })
      }
      if (url.includes('/api/attendance/groups/group-a/fixed-schedule/rebuild') && init?.method === 'POST') {
        rebuildBodies.push(JSON.parse(String(init.body || '{}')))
        return jsonResponse(200, { ok: true, data: rebuiltData })
      }
      if (url.includes('/api/attendance/groups/group-a/fixed-schedule/clear') && init?.method === 'POST') {
        clearBodies.push(JSON.parse(String(init.body || '{}')))
        return jsonResponse(200, {
          ok: true,
          data: {
            producer: {
              type: 'attendance_group_fixed_schedule',
              refId: 'group-a',
              key: 'attendance_group_fixed_schedule:group-a:shift-a:2026-06-01:2026-06-30',
            },
            deactivated: [
              { id: 'assignment-created', userId: 'user-create', shiftId: 'shift-a', startDate: '2026-06-01', endDate: '2026-06-30', isActive: false },
              { id: 'assignment-stale', userId: 'user-stale', shiftId: 'shift-a', startDate: '2026-06-01', endDate: '2026-06-30', isActive: false },
            ],
            cleared: true,
          },
        })
      }
      if (url.includes('/api/attendance/groups/group-a/members')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              { id: 'member-1', groupId: 'group-a', userId: 'user-create', createdAt: '2026-03-28T08:00:00.000Z' },
            ],
            total: 2,
          },
        })
      }
      if (url.includes('/api/attendance/groups')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'group-a',
                name: 'Ops Team',
                code: 'ops-team',
                timezone: 'Asia/Shanghai',
                ruleSetId: 'rule-set-1',
                description: 'Operations attendance group',
              },
            ],
            total: 1,
          },
        })
      }
      if (url.includes('/api/attendance/shifts')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'shift-a',
                name: 'Day shift',
                timezone: 'Asia/Shanghai',
                workStartTime: '09:00',
                workEndTime: '18:00',
                lateGraceMinutes: 10,
                earlyGraceMinutes: 5,
                roundingMinutes: 5,
                workingDays: [1, 2, 3, 4, 5],
              },
            ],
          },
        })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)

    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-groups"]')!.click()
    await flushUi(4)

    const previewPanel = container!.querySelector<HTMLElement>('[data-attendance-group-fixed-schedule-preview]')
    expect(previewPanel).toBeTruthy()
    const shiftSelect = previewPanel!.querySelector<HTMLSelectElement>('[data-attendance-group-fixed-schedule-shift]')
    expect(shiftSelect).toBeTruthy()
    shiftSelect!.value = 'shift-a'
    shiftSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(previewPanel!, '[data-attendance-group-fixed-schedule-start]', '2026-06-01')
    setInput(previewPanel!, '[data-attendance-group-fixed-schedule-end]', '2026-06-30')
    await flushUi(2)

    const expectedBody = {
      shiftId: 'shift-a',
      startDate: '2026-06-01',
      endDate: '2026-06-30',
    }
    const rebuildButton = previewPanel!.querySelector<HTMLButtonElement>('[data-attendance-group-fixed-schedule-rebuild-submit]')
    const clearButton = previewPanel!.querySelector<HTMLButtonElement>('[data-attendance-group-fixed-schedule-clear-submit]')
    expect(rebuildButton).toBeTruthy()
    expect(clearButton).toBeTruthy()
    expect(rebuildButton!.disabled).toBe(false)
    expect(clearButton!.disabled).toBe(false)

    try {
      rebuildButton!.click()
      await flushUi(8)

      await vi.waitFor(() => expect(clearButton!.disabled).toBe(false))
      expect(rebuildBodies).toEqual([{ ...expectedBody, expectedConfigRevision: 3 }])
      expect(previewPanel!.querySelector('[data-attendance-group-fixed-schedule-rebuild-created]')?.textContent).toContain('1')
      expect(previewPanel!.querySelector('[data-attendance-group-fixed-schedule-deactivated]')?.textContent).toContain('1')

      clearButton!.click()
      await flushUi(2)
      expect(confirmSpy).toHaveBeenCalledTimes(1)
      expect(clearBodies).toEqual([])

      clearButton!.click()
      await flushUi(8)

      expect(clearBodies).toEqual([expectedBody])
      expect(previewPanel!.querySelector('[data-attendance-group-fixed-schedule-preview-result]')).toBeNull()
      await vi.waitFor(() => expect(container!.textContent).toContain('Cleared 2 managed fixed schedule rows.'))
      await vi.waitFor(() => expect(rebuildButton!.disabled).toBe(false))
      captureAssignmentRefresh = true
      rebuildButton!.click()
      await vi.waitFor(() => expect(captureAssignmentRefresh).toBe(false))
      const schedulingGroup = container!.querySelector<HTMLButtonElement>('[data-admin-anchor-group="scheduling"] > button')
      expect(schedulingGroup).toBeTruthy()
      expect(schedulingGroup!.getAttribute('aria-expanded')).toBe('false')
      schedulingGroup!.click()
      await flushUi(2)
      const assignmentsNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-assignments"]')
      expect(assignmentsNav).toBeTruthy()
      assignmentsNav!.click()
      await flushUi(4)
      const filter = container!.querySelector<HTMLSelectElement>('#attendance-assignment-publish-status-filter')!
      filter.value = 'published'
      filter.dispatchEvent(new Event('change', { bubbles: true }))
      await flushUi(8)
      resolveOldAssignmentRefresh(jsonResponse(200, { ok: true, data: { items: [{
        assignment: { ...rebuiltData.created[0], id: 'stale-scope-assignment', userId: 'stale-scope-user' },
        shift: rebuiltData.shift,
      }] } }))
      await flushUi(12)
      expect(container!.querySelector('[data-attendance-assignment-user-id]')).toBeNull()
      expect(container!.textContent).not.toContain('stale-scope-user')
      expect(vi.mocked(apiFetch).mock.calls.some(([input, init]) =>
        String(input) === '/api/attendance/assignments' && init?.method === 'POST'
      )).toBe(false)
    } finally {
      confirmSpy.mockRestore()
    }
  })

  it('shows a clear-first hint when a managed fixed schedule blocks the selected window', async () => {
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/groups/group-a/fixed-schedule/editor')) {
        return jsonResponse(200, { ok: true, data: {
          groupId: 'group-a', state: 'pending_apply', reasonCodes: ['TARGET_MEMBER_MISSING'],
          desired: { shiftId: 'shift-a', startDate: '2026-06-01', endDate: '2026-06-30', revision: 3 },
          drift: { managedSets: [] },
          referenceEligibility: { shiftId: 'shift-a', allowed: true, reasonCode: null },
        } })
      }
      if (url.includes('/api/attendance/rule-sets')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              { id: 'rule-set-1', name: 'Ops Rules', scope: 'org', version: 3, isDefault: true },
            ],
            total: 1,
          },
        })
      }
      if (url.includes('/api/attendance/groups/group-a/fixed-schedule/preview') && init?.method === 'POST') {
        return jsonResponse(200, {
          ok: true,
          data: {
            group: { id: 'group-a', name: 'Ops Team', timezone: 'Asia/Shanghai' },
            shift: {
              id: 'shift-a',
              name: 'Day shift',
              timezone: 'Asia/Shanghai',
              workStartTime: '09:00',
              workEndTime: '18:00',
              lateGraceMinutes: 10,
              earlyGraceMinutes: 5,
              roundingMinutes: 5,
              workingDays: [1, 2, 3, 4, 5],
            },
            window: { startDate: '2026-06-01', endDate: '2026-06-30' },
            target: { total: 1, userIds: ['user-a'] },
            wouldCreate: [],
            skipped: [],
            blockingConflicts: [
              {
                conflictType: 'shift_assignment_overlap',
                draftKind: 'shift',
                existingKind: 'shift',
                assignmentId: 'assignment-managed-old-window',
                userId: 'user-a',
                startDate: '2026-06-01',
                endDate: '2026-06-30',
                existingStartDate: '2026-05-15',
                existingEndDate: '2026-06-15',
                managedScheduleAction: 'clear_existing_managed_schedule_first',
                message: 'Shift assignment overlaps an active shift assignment for the same user',
              },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/groups/group-a/members')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              { id: 'member-1', groupId: 'group-a', userId: 'user-a', createdAt: '2026-03-28T08:00:00.000Z' },
            ],
            total: 1,
          },
        })
      }
      if (url.includes('/api/attendance/groups')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'group-a',
                name: 'Ops Team',
                code: 'ops-team',
                timezone: 'Asia/Shanghai',
                ruleSetId: 'rule-set-1',
                description: 'Operations attendance group',
              },
            ],
            total: 1,
          },
        })
      }
      if (url.includes('/api/attendance/shifts')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'shift-a',
                name: 'Day shift',
                timezone: 'Asia/Shanghai',
                workStartTime: '09:00',
                workEndTime: '18:00',
                lateGraceMinutes: 10,
                earlyGraceMinutes: 5,
                roundingMinutes: 5,
                workingDays: [1, 2, 3, 4, 5],
              },
            ],
          },
        })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)

    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-groups"]')!.click()
    await flushUi(4)

    const previewPanel = container!.querySelector<HTMLElement>('[data-attendance-group-fixed-schedule-preview]')
    expect(previewPanel).toBeTruthy()
    const shiftSelect = previewPanel!.querySelector<HTMLSelectElement>('[data-attendance-group-fixed-schedule-shift]')
    expect(shiftSelect).toBeTruthy()
    shiftSelect!.value = 'shift-a'
    shiftSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(previewPanel!, '[data-attendance-group-fixed-schedule-start]', '2026-06-01')
    setInput(previewPanel!, '[data-attendance-group-fixed-schedule-end]', '2026-06-30')
    await flushUi(2)

    previewPanel!.querySelector<HTMLButtonElement>('[data-attendance-group-fixed-schedule-preview-submit]')!.click()
    await flushUi(8)

    expect(previewPanel!.querySelector('[data-attendance-group-fixed-schedule-clear-first-hint]')?.textContent).toContain('Clear the existing managed rows first')
    expect(previewPanel!.querySelector<HTMLButtonElement>('[data-attendance-group-fixed-schedule-apply-submit]')?.disabled).toBe(true)
  })

  it('moves effective calendar overrides off Settings and saves them from Holidays on the same settings API', async () => {
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi()

    const settings = container!.querySelector<HTMLElement>('#attendance-admin-settings')
    expect(settings).toBeTruthy()
    expect(window.getComputedStyle(settings!).display).not.toBe('none')
    expect(settings!.querySelector('[data-attendance-calendar-policy-quick-add]')).toBeNull()
    expect(settings!.querySelector('[data-calendar-policy-override-date]')).toBeNull()
    expect(settings!.querySelector('[data-attendance-calendar-policy-jump]')?.textContent).toContain('Holidays')
    const jump = settings!.querySelector<HTMLAnchorElement>('[data-attendance-calendar-policy-open-holidays]')
    expect(jump?.getAttribute('href')).toBe('#attendance-admin-holidays')
    jump!.click()
    await flushUi(4)

    const holidays = container!.querySelector<HTMLElement>('#attendance-admin-holidays')
    expect(holidays).toBeTruthy()
    expect(window.getComputedStyle(holidays!).display).not.toBe('none')
    expect(window.getComputedStyle(settings!).display).toBe('none')
    expect(window.location.hash).toBe('#attendance-admin-holidays')
    expect(holidays!.querySelector('[data-attendance-calendar-policy-host="holidays"]')).toBeTruthy()
    expect(holidays!.querySelector('[data-attendance-calendar-policy-quick-add]')).toBeTruthy()
    expect(holidays!.textContent).toContain('Effective calendar overrides')

    holidays!.querySelector<HTMLButtonElement>('[data-attendance-calendar-policy-save]')!.click()
    await flushUi(6)

    const put = vi.mocked(apiFetch).mock.calls.find((call) => {
      const url = String(call[0])
      const init = call[1] as { method?: string } | undefined
      return url.includes('/api/attendance/settings') && String(init?.method || '').toUpperCase() === 'PUT'
    })
    expect(put, 'calendar rules still save through PUT /api/attendance/settings').toBeTruthy()
    const body = JSON.parse(String((put![1] as { body?: string }).body))
    expect(body.calendarPolicy).toEqual({ overrides: [] })
  })

  it('renders the production calendar-policy quick-add panel and appends a group day-index row', async () => {
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi()

    const settings = container!.querySelector<HTMLElement>('#attendance-admin-settings')
    expect(settings!.querySelector('[data-attendance-calendar-policy-quick-add]')).toBeNull()
    settings!.querySelector<HTMLAnchorElement>('[data-attendance-calendar-policy-open-holidays]')!.click()
    await flushUi(4)

    const holidays = container!.querySelector<HTMLElement>('#attendance-admin-holidays')
    expect(holidays).toBeTruthy()
    expect(window.getComputedStyle(holidays!).display).not.toBe('none')
    expect(holidays!.querySelector('[data-attendance-calendar-policy-quick-add]')).toBeTruthy()

    setInput(holidays!, '[data-calendar-policy-quick-holiday]', 'National Day')
    setInput(holidays!, '[data-calendar-policy-quick-group]', 'day-shift')
    await flushUi(2)

    const quickAddButton = holidays!.querySelector<HTMLButtonElement>('button[data-calendar-policy-quick-add]')
    expect(quickAddButton).toBeTruthy()
    expect(quickAddButton!.disabled).toBe(false)
    quickAddButton!.click()
    await flushUi(4)

    expect(holidays!.textContent).toContain('Will add a group workday exception for holiday day 4-5.')
    const policyRows = holidays!.querySelectorAll('template, tbody tr')
    expect(policyRows.length).toBeGreaterThan(0)
    const groupInputs = Array.from(holidays!.querySelectorAll<HTMLInputElement>('[data-calendar-policy-override-attendance-groups]'))
    expect(groupInputs.some(input => input.value === 'day-shift')).toBe(true)
    const dayIndexStartInputs = Array.from(holidays!.querySelectorAll<HTMLInputElement>('[data-calendar-policy-override-day-index-start]'))
    const dayIndexEndInputs = Array.from(holidays!.querySelectorAll<HTMLInputElement>('[data-calendar-policy-override-day-index-end]'))
    expect(dayIndexStartInputs.some(input => input.value === '4')).toBe(true)
    expect(dayIndexEndInputs.some(input => input.value === '5')).toBe(true)
  })

  it('renders the production quick-add panel and appends a longer-rest date range row', async () => {
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi()

    const settings = container!.querySelector<HTMLElement>('#attendance-admin-settings')
    expect(settings!.querySelector('[data-attendance-calendar-policy-quick-add]')).toBeNull()
    settings!.querySelector<HTMLAnchorElement>('[data-attendance-calendar-policy-open-holidays]')!.click()
    await flushUi(4)

    const holidays = container!.querySelector<HTMLElement>('#attendance-admin-holidays')
    expect(holidays).toBeTruthy()
    expect(window.getComputedStyle(holidays!).display).not.toBe('none')
    expect(holidays!.querySelector('[data-attendance-calendar-policy-quick-add]')).toBeTruthy()

    setInput(holidays!, '[data-calendar-policy-quick-holiday]', 'National Day')
    setInput(holidays!, '[data-calendar-policy-quick-group]', 'long-rest-shift')
    setInput(holidays!, '[data-calendar-policy-quick-base-days]', '3')
    setInput(holidays!, '[data-calendar-policy-quick-target-days]', '5')
    setInput(holidays!, '[data-calendar-policy-quick-base-start-date]', '2026-10-01')
    await flushUi(2)

    const quickAddButton = holidays!.querySelector<HTMLButtonElement>('button[data-calendar-policy-quick-add]')
    expect(quickAddButton).toBeTruthy()
    expect(quickAddButton!.disabled).toBe(false)
    quickAddButton!.click()
    await flushUi(4)

    expect(holidays!.textContent).toContain('Will add a group rest exception from 2026-10-04 to 2026-10-05.')
    const groupInputs = Array.from(holidays!.querySelectorAll<HTMLInputElement>('[data-calendar-policy-override-attendance-groups]'))
    expect(groupInputs.some(input => input.value === 'long-rest-shift')).toBe(true)
    const fromInputs = Array.from(holidays!.querySelectorAll<HTMLInputElement>('[data-calendar-policy-override-from]'))
    const toInputs = Array.from(holidays!.querySelectorAll<HTMLInputElement>('[data-calendar-policy-override-to]'))
    expect(fromInputs.some(input => input.value === '2026-10-04')).toBe(true)
    expect(toInputs.some(input => input.value === '2026-10-05')).toBe(true)
    const dayIndexStartInputs = Array.from(holidays!.querySelectorAll<HTMLInputElement>('[data-calendar-policy-override-day-index-start]'))
    const dayIndexEndInputs = Array.from(holidays!.querySelectorAll<HTMLInputElement>('[data-calendar-policy-override-day-index-end]'))
    expect(dayIndexStartInputs.some(input => input.value === '4')).toBe(false)
    expect(dayIndexEndInputs.some(input => input.value === '5')).toBe(false)
  })

  it('passes the selected CSV header mode when exporting report records', async () => {
    const originalCreateObjectURL = URL.createObjectURL
    const originalRevokeObjectURL = URL.revokeObjectURL
    const createObjectURL = vi.fn(() => 'blob:attendance-export')
    const revokeObjectURL = vi.fn()
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL })

    try {
      app = createAttendanceApp(AttendanceView, { mode: 'reports' })
      app.mount(container!)
      await flushUi()

      const headerSelect = container!.querySelector<HTMLSelectElement>('#attendance-record-export-header')
      expect(headerSelect).toBeTruthy()
      expect(headerSelect!.value).toBe('label')
      headerSelect!.value = 'code'
      headerSelect!.dispatchEvent(new Event('change', { bubbles: true }))
      await flushUi(2)
      expect(headerSelect!.value).toBe('code')

      const exportButton = Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
        .find(button => button.textContent?.includes('Export CSV'))
      expect(exportButton).toBeTruthy()
      exportButton!.click()
      await flushUi(6)

      const exportCall = vi.mocked(apiFetch).mock.calls
        .map(call => String(call[0]))
        .find(url => url.includes('/api/attendance/export?'))
      expect(exportCall).toContain('header=code')
      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(clickSpy).toHaveBeenCalledTimes(1)
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:attendance-export')
      expect(container!.querySelector('[data-record-export-config]')?.textContent).toContain('Last CSV export')
      expect(container!.querySelector('[data-record-export-config-detail="headerMode"]')?.textContent).toContain('Field codes')
      expect(container!.querySelector('[data-record-export-config-detail="evidenceStatus"]')?.textContent).toContain('Complete')
      expect(container!.querySelector('[data-record-export-config-detail="evidenceStatus"]')?.classList.contains('attendance__report-config-item--ok')).toBe(true)
      expect(container!.querySelector('[data-record-export-config-detail="range"]')?.textContent).toContain(' - ')
      expect(container!.querySelector('[data-record-export-config-detail="rangeMatch"]')?.textContent).toContain('Current range')
      expect(container!.querySelector('[data-record-export-config-detail="rangeMatch"]')?.classList.contains('attendance__report-config-item--ok')).toBe(true)
      expect(container!.querySelector('[data-record-export-config-detail="fieldCount"]')?.textContent).toContain('2')
      expect(container!.querySelector('[data-record-export-config-detail="fieldCountMatch"]')?.textContent).toContain('Matches records')
      expect(container!.querySelector('[data-record-export-config-detail="fieldCountMatch"]')?.classList.contains('attendance__report-config-item--ok')).toBe(true)
      expect(container!.querySelector('[data-record-export-config-detail="configMatch"]')?.textContent).toContain('Matches records')
      expect(container!.querySelector('[data-record-export-config-detail="configMatch"]')?.classList.contains('attendance__report-config-item--ok')).toBe(true)
      expect(container!.querySelector('[data-record-export-config-detail="fieldCodesMatch"]')?.textContent).toContain('Matches records')
      expect(container!.querySelector('[data-record-export-config-detail="fieldCodesMatch"]')?.classList.contains('attendance__report-config-item--ok')).toBe(true)
      expect(container!.querySelector('[data-record-export-config-detail="backingMatch"]')?.textContent).toContain('Matches records')
      expect(container!.querySelector('[data-record-export-config-detail="backingMatch"]')?.classList.contains('attendance__report-config-item--ok')).toBe(true)
      expect(container!.querySelector('[data-record-export-config-detail="projectId"]')?.textContent).toContain('default:attendance')
      expect(container!.querySelector('[data-record-export-config-detail="objectId"]')?.textContent).toContain('attendance_report_field_catalog')
      expect(container!.querySelector('[data-record-export-config-detail="sheetId"]')?.textContent).toContain('sheet-1')
      expect(container!.querySelector('[data-record-export-config-detail="viewId"]')?.textContent).toContain('fields_by_category')
      expect(container!.querySelector('[data-record-export-config-detail="fingerprintAlgorithm"]')?.textContent).toContain('sha1')
      expect(container!.querySelector('[data-record-export-config-detail="fingerprint"]')?.textContent).toContain('records-unit-test-fingerprint')
      expect(container!.querySelector('[data-record-export-config-detail="fieldCodes"]')?.textContent).toContain('work_date, employee_name')
      expect(container!.querySelector('[data-record-export-config-detail="filename"]')?.textContent).toContain('attendance-export.csv')

      const fromInput = container!.querySelector<HTMLInputElement>('#attendance-from-date')
      expect(fromInput).toBeTruthy()
      fromInput!.value = '2026-01-01'
      fromInput!.dispatchEvent(new Event('input', { bubbles: true }))
      fromInput!.dispatchEvent(new Event('change', { bubbles: true }))
      await flushUi(2)
      expect(container!.querySelector('[data-record-export-config-detail="rangeMatch"]')?.textContent).toContain('Different range')
      expect(container!.querySelector('[data-record-export-config-detail="rangeMatch"]')?.classList.contains('attendance__report-config-item--warn')).toBe(true)
    } finally {
      clickSpy.mockRestore()
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: originalCreateObjectURL })
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: originalRevokeObjectURL })
    }
  })

  it('warns when the CSV export field config differs from the loaded records', async () => {
    exportReportFieldFingerprint = 'csv-mismatch-fingerprint'
    const originalCreateObjectURL = URL.createObjectURL
    const originalRevokeObjectURL = URL.revokeObjectURL
    const createObjectURL = vi.fn(() => 'blob:attendance-export')
    const revokeObjectURL = vi.fn()
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL })

    try {
      app = createAttendanceApp(AttendanceView, { mode: 'reports' })
      app.mount(container!)
      await flushUi()

      const exportButton = Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
        .find(button => button.textContent?.includes('Export CSV'))
      expect(exportButton).toBeTruthy()
      await vi.waitFor(() => expect(exportButton!.disabled).toBe(false), { timeout: 1000 })
      exportButton!.click()
      await flushUi(6)

      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(clickSpy).toHaveBeenCalledTimes(1)
      expect(container!.querySelector('[data-record-export-config-detail="configMatch"]')?.textContent).toContain('Differs from records')
      expect(container!.querySelector('[data-record-export-config-detail="configMatch"]')?.classList.contains('attendance__report-config-item--warn')).toBe(true)
      expect(container!.querySelector('[data-record-export-config-detail="fieldCountMatch"]')?.textContent).toContain('Matches records')
      expect(container!.querySelector('[data-record-export-config-detail="fieldCountMatch"]')?.classList.contains('attendance__report-config-item--ok')).toBe(true)
      expect(container!.querySelector('[data-record-export-config-detail="fieldCodesMatch"]')?.textContent).toContain('Matches records')
      expect(container!.querySelector('[data-record-export-config-detail="fieldCodesMatch"]')?.classList.contains('attendance__report-config-item--ok')).toBe(true)
      expect(container!.querySelector('[data-record-export-config-detail="fingerprint"]')?.textContent).toContain('csv-mismatch-fingerprint')
      expect(container!.querySelector('[data-record-export-config-detail="fieldCodes"]')?.textContent).toContain('work_date, employee_name')
    } finally {
      clickSpy.mockRestore()
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: originalCreateObjectURL })
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: originalRevokeObjectURL })
    }
  })

  it('warns when the CSV export field codes differ from the loaded records', async () => {
    exportReportFieldCodes = 'employee_name,work_date'
    const originalCreateObjectURL = URL.createObjectURL
    const originalRevokeObjectURL = URL.revokeObjectURL
    const createObjectURL = vi.fn(() => 'blob:attendance-export')
    const revokeObjectURL = vi.fn()
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL })

    try {
      app = createAttendanceApp(AttendanceView, { mode: 'reports' })
      app.mount(container!)
      await flushUi()

      const exportButton = Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
        .find(button => button.textContent?.includes('Export CSV'))
      expect(exportButton).toBeTruthy()
      await vi.waitFor(() => expect(exportButton!.disabled).toBe(false), { timeout: 1000 })
      exportButton!.click()
      await flushUi(6)

      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(clickSpy).toHaveBeenCalledTimes(1)
      expect(container!.querySelector('[data-record-export-config-detail="configMatch"]')?.textContent).toContain('Matches records')
      expect(container!.querySelector('[data-record-export-config-detail="configMatch"]')?.classList.contains('attendance__report-config-item--ok')).toBe(true)
      expect(container!.querySelector('[data-record-export-config-detail="fieldCountMatch"]')?.textContent).toContain('Matches records')
      expect(container!.querySelector('[data-record-export-config-detail="fieldCountMatch"]')?.classList.contains('attendance__report-config-item--ok')).toBe(true)
      expect(container!.querySelector('[data-record-export-config-detail="fieldCodesMatch"]')?.textContent).toContain('Differs from records')
      expect(container!.querySelector('[data-record-export-config-detail="fieldCodesMatch"]')?.classList.contains('attendance__report-config-item--warn')).toBe(true)
      expect(container!.querySelector('[data-record-export-config-detail="fieldCodes"]')?.textContent).toContain('employee_name, work_date')
    } finally {
      clickSpy.mockRestore()
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: originalCreateObjectURL })
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: originalRevokeObjectURL })
    }
  })

  it('warns when the CSV export field count differs from the loaded records', async () => {
    exportReportFieldCount = '3'
    const originalCreateObjectURL = URL.createObjectURL
    const originalRevokeObjectURL = URL.revokeObjectURL
    const createObjectURL = vi.fn(() => 'blob:attendance-export')
    const revokeObjectURL = vi.fn()
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL })

    try {
      app = createAttendanceApp(AttendanceView, { mode: 'reports' })
      app.mount(container!)
      await flushUi()

      const exportButton = Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
        .find(button => button.textContent?.includes('Export CSV'))
      expect(exportButton).toBeTruthy()
      await vi.waitFor(() => expect(exportButton!.disabled).toBe(false), { timeout: 1000 })
      exportButton!.click()
      await flushUi(6)

      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(clickSpy).toHaveBeenCalledTimes(1)
      expect(container!.querySelector('[data-record-export-config-detail="fieldCount"]')?.textContent).toContain('3')
      expect(container!.querySelector('[data-record-export-config-detail="fieldCountMatch"]')?.textContent).toContain('Differs from records')
      expect(container!.querySelector('[data-record-export-config-detail="fieldCountMatch"]')?.classList.contains('attendance__report-config-item--warn')).toBe(true)
      expect(container!.querySelector('[data-record-export-config-detail="configMatch"]')?.textContent).toContain('Matches records')
      expect(container!.querySelector('[data-record-export-config-detail="fieldCodesMatch"]')?.textContent).toContain('Matches records')
    } finally {
      clickSpy.mockRestore()
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: originalCreateObjectURL })
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: originalRevokeObjectURL })
    }
  })

  it('warns when the CSV export backing differs from the loaded records', async () => {
    exportReportFieldSheetId = 'sheet-from-other-catalog'
    const originalCreateObjectURL = URL.createObjectURL
    const originalRevokeObjectURL = URL.revokeObjectURL
    const createObjectURL = vi.fn(() => 'blob:attendance-export')
    const revokeObjectURL = vi.fn()
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL })

    try {
      app = createAttendanceApp(AttendanceView, { mode: 'reports' })
      app.mount(container!)
      await flushUi()

      const exportButton = Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
        .find(button => button.textContent?.includes('Export CSV'))
      expect(exportButton).toBeTruthy()
      await vi.waitFor(() => expect(exportButton!.disabled).toBe(false), { timeout: 1000 })
      exportButton!.click()
      await flushUi(6)

      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(clickSpy).toHaveBeenCalledTimes(1)
      expect(container!.querySelector('[data-record-export-config-detail="configMatch"]')?.textContent).toContain('Matches records')
      expect(container!.querySelector('[data-record-export-config-detail="fieldCountMatch"]')?.textContent).toContain('Matches records')
      expect(container!.querySelector('[data-record-export-config-detail="fieldCodesMatch"]')?.textContent).toContain('Matches records')
      expect(container!.querySelector('[data-record-export-config-detail="backingMatch"]')?.textContent).toContain('Differs from records')
      expect(container!.querySelector('[data-record-export-config-detail="backingMatch"]')?.classList.contains('attendance__report-config-item--warn')).toBe(true)
      expect(container!.querySelector('[data-record-export-config-detail="sheetId"]')?.textContent).toContain('sheet-from-other-catalog')
    } finally {
      clickSpy.mockRestore()
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: originalCreateObjectURL })
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: originalRevokeObjectURL })
    }
  })

  it('warns when CSV export field evidence headers are incomplete', async () => {
    exportReportFieldFingerprint = ''
    exportReportFieldCount = ''
    exportReportFieldCodes = ''
    const originalCreateObjectURL = URL.createObjectURL
    const originalRevokeObjectURL = URL.revokeObjectURL
    const createObjectURL = vi.fn(() => 'blob:attendance-export')
    const revokeObjectURL = vi.fn()
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL })

    try {
      app = createAttendanceApp(AttendanceView, { mode: 'reports' })
      app.mount(container!)
      await flushUi()

      const exportButton = Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
        .find(button => button.textContent?.includes('Export CSV'))
      expect(exportButton).toBeTruthy()
      await vi.waitFor(() => expect(exportButton!.disabled).toBe(false), { timeout: 1000 })
      exportButton!.click()
      await flushUi(6)

      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(clickSpy).toHaveBeenCalledTimes(1)
      expect(container!.querySelector('[data-record-export-config-detail="evidenceStatus"]')?.textContent).toContain('Missing: field count, fingerprint, field codes')
      expect(container!.querySelector('[data-record-export-config-detail="evidenceStatus"]')?.classList.contains('attendance__report-config-item--warn')).toBe(true)
      expect(container!.querySelector('[data-record-export-config-detail="fieldCount"]')).toBeNull()
      expect(container!.querySelector('[data-record-export-config-detail="fieldCountMatch"]')).toBeNull()
      expect(container!.querySelector('[data-record-export-config-detail="configMatch"]')).toBeNull()
      expect(container!.querySelector('[data-record-export-config-detail="fieldCodesMatch"]')).toBeNull()
    } finally {
      clickSpy.mockRestore()
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: originalCreateObjectURL })
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: originalRevokeObjectURL })
    }
  })

  it('shows the active record report field config fingerprint', async () => {
    app = createAttendanceApp(AttendanceView, { mode: 'reports' })
    app.mount(container!)
    await flushUi()

    expect(container!.querySelector('[data-record-report-config]')?.textContent).toContain('Field config')
    expect(container!.querySelector('[data-record-report-config-detail="backing"]')?.textContent).toContain('Connected')
    expect(container!.querySelector('[data-record-report-config-detail="fieldCount"]')?.textContent).toContain('2')
    expect(container!.querySelector('[data-record-report-config-detail="fingerprintAlgorithm"]')?.textContent).toContain('sha1')
    expect(container!.querySelector('[data-record-report-config-detail="fingerprint"]')?.textContent).toContain('records-unit-test-fingerprint')
    expect(container!.querySelector('[data-record-report-config-detail="fieldCodes"]')?.textContent).toContain('work_date, employee_name')
    expect(container!.querySelector('[data-record-report-config-detail="projectId"]')?.textContent).toContain('default:attendance')
  })

  it('keeps edit buttons visible for the active section while focused mode hides inactive sections', async () => {
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi()

    const ruleSetNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-rule-sets"]')
    const leaveTypeSection = container!.querySelector<HTMLElement>('#attendance-admin-leave-types')
    expect(ruleSetNav).toBeTruthy()
    expect(leaveTypeSection).toBeTruthy()

    ruleSetNav!.click()
    await flushUi(2)

    const ruleSetSection = container!.querySelector<HTMLElement>('#attendance-admin-rule-sets')
    const visibleEditButton = Array.from(ruleSetSection!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Edit'))
    expect(ruleSetSection).toBeTruthy()
    expect(window.getComputedStyle(ruleSetSection!).display).not.toBe('none')
    expect(visibleEditButton).toBeTruthy()
    expect(container!.querySelector('[data-admin-focus-toggle="true"]')).toBeNull()
    expect(window.getComputedStyle(leaveTypeSection!).display).toBe('none')
    const actionCell = visibleEditButton?.closest('td')
    expect(actionCell).toBeTruthy()
    expect(actionCell?.classList.contains('attendance__table-actions')).toBe(true)
    expect(window.getComputedStyle(actionCell!).display).toBe('table-cell')
  })

  it('renders the advanced scheduling snapshot with the small-organization cockpit', async () => {
    scheduleGroupsData = [
      {
        id: 'sg-1',
        name: 'Line A',
        code: 'line-a',
        parentId: null,
        departmentRef: 'dept-line-a',
        attendanceGroupId: 'group-a',
        source: 'manual',
        isActive: true,
      },
    ]
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi()

    const workbenchNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-advanced-scheduling-workbench"]')
    expect(workbenchNav).toBeTruthy()
    workbenchNav!.click()
    await flushUi(2)

    const section = container!.querySelector<HTMLElement>('[data-attendance-advanced-scheduling-workbench]')
    expect(section).toBeTruthy()
    expect(window.getComputedStyle(section!).display).not.toBe('none')
    expect(section!.textContent).toContain('Read-only snapshot')
    expect(section!.querySelector('[data-attendance-advanced-scheduling-truncation]')?.textContent).toContain('Shift assignment detail rows are capped at 500')
    expect(section!.querySelector('[data-attendance-advanced-scheduling-truncation]')?.textContent).toContain('top metrics use full aggregate counts')
    expect(section!.querySelector('[data-attendance-advanced-scheduling-metric="schedule-groups"]')?.textContent).toContain('1')
    expect(section!.querySelector('[data-attendance-advanced-scheduling-metric="assignments"]')?.textContent).toContain('10')
    expect(section!.querySelector('[data-attendance-advanced-scheduling-diagnostic="assignment_without_schedule_group"]')?.textContent).toContain('1')
    expect(section!.querySelector('[data-attendance-advanced-scheduling-groups]')?.textContent).toContain('Line A')
    expect(section!.querySelector('[data-attendance-small-org-cockpit]')?.textContent).toContain('Small scheduling organizations')
    expect(section!.querySelector('[data-attendance-small-org-groups]')?.textContent).toContain('dept-line-a')
    expect(section!.querySelector('[data-attendance-small-org-groups]')?.textContent).toContain('manual')
    const buttons = Array.from(section!.querySelectorAll<HTMLButtonElement>('button')).map(button => button.textContent || '')
    expect(buttons.join(' ')).toContain('Reload workbench')
    expect(buttons.join(' ')).toContain('Create schedule group')
    expect(buttons.join(' ')).toContain('Edit')
    expect(buttons.join(' ')).toContain('Deactivate')
  })

  it('creates a daily schedule-dispatch request with strict body mapping and no silent caps', async () => {
    attendanceSettingsData = { multiShiftDay: { enabled: true, maxSlots: 2 } }
    scheduleGroupsData = [
      {
        id: 'sg-dispatch',
        name: 'Branch A',
        code: 'branch-a',
        parentId: null,
        departmentRef: 'dept-branch-a',
        attendanceGroupId: 'group-a',
        source: 'manual',
        isActive: true,
      },
      {
        id: 'sg-inactive',
        name: 'Inactive Branch',
        code: 'inactive-branch',
        source: 'manual',
        isActive: false,
      },
    ]
    attendanceApprovalFlowsData = [
      { id: 'flow-dispatch-active', name: 'Dispatch Flow', requestType: 'schedule_dispatch', isActive: true, steps: [] },
      { id: 'flow-dispatch-inactive', name: 'Inactive Dispatch Flow', requestType: 'schedule_dispatch', isActive: false, steps: [] },
      { id: 'flow-leave', name: 'Leave Flow', requestType: 'leave', isActive: true, steps: [] },
    ]
    scheduleDispatchRequestsData = {
      items: [
        {
          requestId: 'dispatch-existing',
          requestStatus: 'approved',
          userId: 'user-existing',
          targetScheduleGroupId: 'sg-dispatch',
          targetShiftId: 'shift-day',
          slotIndex: 0,
          startDate: '2026-06-18',
          endDate: '2026-06-19',
          publishStatus: 'published',
          assignmentIds: ['assignment-a', 'assignment-b'],
          request: { status: 'approved', reason: 'Previous coverage' },
        },
        {
          requestId: 'dispatch-deleted-shift',
          requestStatus: 'cancelled',
          userId: 'user-history',
          targetScheduleGroupId: 'sg-dispatch',
          targetShiftId: '00000000-0000-4000-8000-000000000321',
          slotIndex: 0,
          startDate: '2026-06-17',
          endDate: '2026-06-17',
          publishStatus: 'cancelled',
          assignmentIds: [],
          request: { status: 'cancelled', reason: 'Historical coverage' },
        },
      ],
      total: 250,
      page: 1,
      pageSize: 200,
    }

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)

    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-advanced-scheduling-workbench"]')!.click()
    await flushUi(4)

    const section = container!.querySelector<HTMLElement>('[data-attendance-schedule-dispatch]')!
    expect(section).toBeTruthy()
    expect(section.textContent).toContain('Daily schedule dispatch')
    expect(section.textContent).toContain('Hourly support and cost allocation are not part of v1')
    const dispatchListCalls = vi.mocked(apiFetch).mock.calls.filter(([input, init]) => {
      const parsed = new URL(String(input), 'http://localhost')
      return parsed.pathname === '/api/attendance/schedule-dispatch-requests'
        && String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase() === 'GET'
    })
    expect(dispatchListCalls.length).toBeGreaterThan(0)
    expect(dispatchListCalls.some(([input]) => {
      const parsed = new URL(String(input), 'http://localhost')
      return parsed.searchParams.get('page') === '1'
        && parsed.searchParams.get('pageSize') === '200'
    })).toBe(true)
    expect(section.querySelector('[data-attendance-schedule-dispatch-cap]')?.textContent).toContain('Showing first 2 of 250')
    const dispatchRows = section.querySelectorAll<HTMLElement>('[data-attendance-schedule-dispatch-row]')
    expect(dispatchRows[0]?.textContent).toContain('Branch A')
    expect(dispatchRows[0]?.textContent).toContain('Day Shift')
    expect(dispatchRows[0]?.textContent).toContain('assignment-a, assignment-b')
    expect(dispatchRows[1]?.textContent).toContain('Deleted or unavailable shift')
    expect(dispatchRows[1]?.textContent).not.toContain('00000000-0000-4000-8000-000000000321')

    const groupSelect = section.querySelector<HTMLSelectElement>('[data-attendance-schedule-dispatch-group]')!
    expect(Array.from(groupSelect.options).map(option => option.value)).toEqual(['', 'sg-dispatch'])
    const flowSelect = section.querySelector<HTMLSelectElement>('[data-attendance-schedule-dispatch-flow]')!
    expect(Array.from(flowSelect.options).map(option => option.value)).toEqual(['', 'flow-dispatch-active'])

    setInput(section, '[data-attendance-schedule-dispatch-user]', 'user-dispatch')
    groupSelect.value = 'sg-dispatch'
    groupSelect.dispatchEvent(new Event('change', { bubbles: true }))
    const shiftSelect = section.querySelector<HTMLSelectElement>('[data-attendance-schedule-dispatch-shift]')!
    shiftSelect.value = 'shift-day'
    shiftSelect.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(section, '[data-attendance-schedule-dispatch-start]', '2026-06-20')
    setInput(section, '[data-attendance-schedule-dispatch-end]', '2026-06-21')
    setInput(section, '[data-attendance-schedule-dispatch-slot]', '1')
    flowSelect.value = 'flow-dispatch-active'
    flowSelect.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(section, '[data-attendance-schedule-dispatch-reason]', 'Cover Branch A')

    section.querySelector<HTMLButtonElement>('[data-attendance-schedule-dispatch-create]')!.click()
    await flushUi(8)

    const createCalls = vi.mocked(apiFetch).mock.calls.filter(([input, init]) =>
      String(input).includes('/api/attendance/schedule-dispatch-requests')
      && String((init as { method?: string } | undefined)?.method || '').toUpperCase() === 'POST'
    )
    expect(createCalls).toHaveLength(1)
    const createCall = createCalls[0]
    const createUrl = new URL(String(createCall![0]), 'http://localhost')
    expect(createUrl.pathname).toBe('/api/attendance/schedule-dispatch-requests')
    expect(createUrl.search).toBe('')
    // The first and only create request already carries the operation id.
    expect(JSON.parse(String((createCall![1] as RequestInit).body))).toEqual({
      userId: 'user-dispatch',
      targetScheduleGroupId: 'sg-dispatch',
      targetShiftId: 'shift-day',
      startDate: '2026-06-20',
      endDate: '2026-06-21',
      slotIndex: 1,
      approvalFlowId: 'flow-dispatch-active',
      reason: 'Cover Branch A',
      operationId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
    })
  })

  it('schedule dispatch: duplicate requests keep the request-list hint', async () => {
    useLocale().setLocale('zh-CN')
    attendanceSettingsData = { multiShiftDay: { enabled: true, maxSlots: 2 } }
    scheduleGroupsData = [{
      id: 'sg-dispatch',
      name: 'Branch A',
      code: 'branch-a',
      attendanceGroupId: 'group-a',
      source: 'manual',
      isActive: true,
    }]
    attendanceApprovalFlowsData = [
      { id: 'flow-dispatch-active', name: 'Dispatch Flow', requestType: 'schedule_dispatch', isActive: true, steps: [] },
    ]
    const fallback = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/schedule-dispatch-requests') && String(init?.method || 'GET').toUpperCase() === 'POST') {
        return jsonResponse(409, { ok: false, error: { code: 'DUPLICATE_SCHEDULE_DISPATCH_REQUEST', message: '已有相同调度申请' } })
      }
      return fallback(input, init)
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-advanced-scheduling-workbench"]')!.click()
    await flushUi(4)

    const section = container!.querySelector<HTMLElement>('[data-attendance-schedule-dispatch]')!
    setInput(section, '[data-attendance-schedule-dispatch-user]', 'user-dispatch')
    const groupSelect = section.querySelector<HTMLSelectElement>('[data-attendance-schedule-dispatch-group]')!
    groupSelect.value = 'sg-dispatch'
    groupSelect.dispatchEvent(new Event('change', { bubbles: true }))
    const shiftSelect = section.querySelector<HTMLSelectElement>('[data-attendance-schedule-dispatch-shift]')!
    shiftSelect.value = 'shift-day'
    shiftSelect.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(section, '[data-attendance-schedule-dispatch-start]', '2026-06-20')
    setInput(section, '[data-attendance-schedule-dispatch-end]', '2026-06-21')
    const flowSelect = section.querySelector<HTMLSelectElement>('[data-attendance-schedule-dispatch-flow]')!
    flowSelect.value = 'flow-dispatch-active'
    flowSelect.dispatchEvent(new Event('change', { bubbles: true }))
    section.querySelector<HTMLButtonElement>('[data-attendance-schedule-dispatch-create]')!.click()
    await flushUi(8)

    const status = container!.querySelector<HTMLElement>('.attendance__status-block--admin')!
    expect(status.textContent).toContain('请刷新申请列表，并基于已有申请继续处理。')
    useLocale().setLocale('en')
  })

  it('shows employee schedule-dispatch requests read-only without loading the admin dispatch endpoint', async () => {
    attendanceRequestsData = [
      {
        id: 'request-dispatch-employee',
        work_date: '2026-06-20',
        request_type: 'schedule_dispatch',
        requested_in_at: null,
        requested_out_at: null,
        reason: 'Temporary branch support',
        status: 'pending',
          metadata: {
            scheduleDispatch: {
              targetScheduleGroupId: 'sg-branch-a',
              targetShiftId: '00000000-0000-4000-8000-000000000654',
              startDate: '2026-06-20',
              endDate: '2026-06-21',
            slotIndex: 1,
          },
        },
      },
      {
        id: 'request-leave',
        work_date: '2026-06-20',
        request_type: 'leave',
        requested_in_at: null,
        requested_out_at: null,
        reason: 'Annual leave',
        status: 'pending',
        metadata: {},
      },
      {
        id: 'request-dispatch-deleted-shift',
        work_date: '2026-06-22',
        request_type: 'schedule_dispatch',
        requested_in_at: null,
        requested_out_at: null,
        reason: 'Historical dispatch',
        status: 'cancelled',
        metadata: {
          scheduleDispatch: {
            targetScheduleGroupId: 'sg-branch-a',
            targetShiftId: null,
            targetShiftLabel: 'Deleted or unavailable shift',
            targetShiftStatus: 'deleted',
            startDate: '2026-06-22',
            endDate: '2026-06-22',
            slotIndex: 0,
          },
        },
      },
    ]

    app = createAttendanceApp(AttendanceView, { mode: 'overview' })
    app.mount(container!)
    await flushUi(8)

    const section = container!.querySelector<HTMLElement>('[data-schedule-dispatch-requests]')!
    expect(section).toBeTruthy()
    expect(section.querySelectorAll('[data-schedule-dispatch-request-row]')).toHaveLength(2)
    expect(section.textContent).toContain('2026-06-20 - 2026-06-21')
    expect(section.textContent).toContain('sg-branch-a')
    const employeeDispatchRows = section.querySelectorAll<HTMLElement>('[data-schedule-dispatch-request-row]')
    expect(employeeDispatchRows[0]?.textContent).toContain('Deleted or unavailable shift')
    expect(employeeDispatchRows[0]?.textContent).not.toContain('00000000-0000-4000-8000-000000000654')
    expect(section.textContent).toContain('Temporary branch support')
    expect(section.textContent).toContain('Deleted or unavailable shift')
    expect(section.textContent).not.toContain('Annual leave')
    const buttons = Array.from(section.querySelectorAll<HTMLButtonElement>('button')).map(button => button.textContent || '')
    expect(buttons.join(' ')).toContain('Reload')
    expect(buttons.join(' ')).not.toContain('Create')
    expect(buttons.join(' ')).not.toContain('Cancel')

    const requestedUrls = vi.mocked(apiFetch).mock.calls.map(call => String(call[0]))
    expect(requestedUrls.some(url => url.includes('/api/attendance/schedule-dispatch-requests'))).toBe(false)
  })

  it('saves and deactivates schedule groups with exact strict bodies and no silent caps', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const posts: Array<Record<string, unknown>> = []
    const puts: Array<Record<string, unknown>> = []
    const deletes: Array<{ url: string; body?: unknown }> = []
    const groupGets: string[] = []
    let groups = [
      {
        id: 'sg-root',
        name: 'Line A Root',
        code: 'line-a-root',
        parentId: null,
        attendanceGroupId: null,
        departmentRef: 'dept-root',
        description: null,
        source: 'manual',
        isActive: true,
      },
      {
        id: 'sg-child',
        name: 'Line A Child',
        code: 'line-a-child',
        parentId: 'sg-root',
        attendanceGroupId: 'group-a',
        departmentRef: 'dept-child',
        description: 'Child team',
        source: 'manual',
        isActive: true,
      },
    ]
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      const method = String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase()
      if (url.includes('/api/attendance/groups')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              { id: 'group-a', name: 'Ops Team', code: 'ops-team', timezone: 'Asia/Shanghai', attendanceType: 'scheduled_shift', memberCount: 1 },
            ],
            total: 1,
          },
        })
      }
      if (url.includes('/api/attendance/advanced-scheduling/workbench')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            summary: {
              scheduleGroups: groups.length,
              scheduleGroupMembers: 2,
              schedulerScopes: 0,
              shifts: 0,
              rotationRules: 0,
              shiftAssignments: 1,
              rotationAssignments: 1,
              assignedUsers: 1,
              diagnostics: 0,
              groupsWithoutMembers: 0,
              assignmentUsersWithoutScheduleGroup: 0,
              usersWithMultipleScheduleGroups: 0,
              usersWithBothAssignmentKinds: 0,
            },
            scheduleGroups: {
              items: groups.map(group => ({
                ...group,
                memberCount: group.id === 'sg-child' ? 2 : 0,
                assignedUserCount: group.id === 'sg-child' ? 1 : 0,
                shiftAssignmentCount: group.id === 'sg-child' ? 1 : 0,
                rotationAssignmentCount: group.id === 'sg-child' ? 1 : 0,
              })),
              total: groups.length,
            },
            diagnostics: [],
            metadata: { readOnly: true },
          },
        })
      }
      if (url.includes('/api/attendance/schedule-groups/sg-child/update') && method === 'POST') {
        const body = JSON.parse(String((init as { body?: string } | undefined)?.body || '{}'))
        puts.push(body)
        groups = groups.map(group => group.id === 'sg-child' ? { ...group, ...body } : group)
        return jsonResponse(200, { ok: true, data: groups.find(group => group.id === 'sg-child') })
      }
      if (url.includes('/api/attendance/schedule-groups/sg-child') && method === 'DELETE') {
        deletes.push({ url, body: (init as { body?: unknown } | undefined)?.body })
        groups = groups.map(group => group.id === 'sg-child' ? { ...group, isActive: false } : group)
        return jsonResponse(200, { ok: true, data: groups.find(group => group.id === 'sg-child') })
      }
      if (url.includes('/api/attendance/schedule-groups') && method === 'POST') {
        const body = JSON.parse(String((init as { body?: string } | undefined)?.body || '{}'))
        posts.push(body)
        const created = { id: 'sg-new', source: 'manual', ...body }
        groups = [...groups, created]
        return jsonResponse(200, { ok: true, data: created })
      }
      if (url.includes('/api/attendance/schedule-groups') && method === 'GET') {
        groupGets.push(url)
        return jsonResponse(200, { ok: true, data: { items: groups, total: 250, page: 1, pageSize: 200 } })
      }
      return emptyAttendanceResponse()
    })

    try {
      app = createAttendanceApp(AttendanceView, { mode: 'admin' })
      app.mount(container!)
      await flushUi(8)
      container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-advanced-scheduling-workbench"]')!.click()
      await flushUi(4)

      const section = container!.querySelector<HTMLElement>('[data-attendance-small-org-cockpit]')!
      expect(section).toBeTruthy()
      expect(groupGets.some(url => url.includes('pageSize=200') && url.includes('includeInactive=true'))).toBe(true)
      expect(section.querySelector('[data-attendance-small-org-groups-cap]')?.textContent).toContain('Showing first 2 of 250')

      const childRow = Array.from(section.querySelectorAll<HTMLElement>('[data-attendance-small-org-row]'))
        .find(row => row.textContent?.includes('Line A Child'))
      expect(childRow).toBeTruthy()
      childRow!.querySelector<HTMLButtonElement>('[data-attendance-small-org-edit]')!.click()
      await flushUi(2)
      setInput(section, '#attendance-small-org-name', 'Line A Child Prime')
      setInput(section, '#attendance-small-org-code', 'line-a-child-prime')
      setInput(section, '#attendance-small-org-department', 'dept-child-prime')
      setInput(section, '#attendance-small-org-description', 'Prime child team')
      section.querySelector<HTMLButtonElement>('[data-attendance-small-org-save]')!.click()
      await flushUi(12)

      expect(puts).toHaveLength(1)
      expect(puts[0]).toEqual({
        name: 'Line A Child Prime',
        code: 'line-a-child-prime',
        description: 'Prime child team',
        attendanceGroupId: 'group-a',
        parentId: 'sg-root',
        departmentRef: 'dept-child-prime',
        isActive: true,
      })

      section.querySelector<HTMLButtonElement>('[data-attendance-small-org-new]')!.click()
      await flushUi(2)
      setInput(section, '#attendance-small-org-name', 'Line B')
      setInput(section, '#attendance-small-org-code', 'line-b')
      setInput(section, '#attendance-small-org-department', 'dept-line-b')
      const parent = section.querySelector<HTMLSelectElement>('#attendance-small-org-parent')!
      parent.value = 'sg-root'
      parent.dispatchEvent(new Event('change', { bubbles: true }))
      const attendanceGroup = section.querySelector<HTMLSelectElement>('#attendance-small-org-attendance-group')!
      attendanceGroup.value = 'group-a'
      attendanceGroup.dispatchEvent(new Event('change', { bubbles: true }))
      section.querySelector<HTMLButtonElement>('[data-attendance-small-org-save]')!.click()
      await flushUi(12)

      expect(posts).toHaveLength(1)
      expect(posts[0]).toEqual({
        name: 'Line B',
        code: 'line-b',
        description: null,
        attendanceGroupId: 'group-a',
        parentId: 'sg-root',
        departmentRef: 'dept-line-b',
        isActive: true,
      })

      const updatedChildRow = Array.from(section.querySelectorAll<HTMLElement>('[data-attendance-small-org-row]'))
        .find(row => row.textContent?.includes('Line A Child Prime'))
      expect(updatedChildRow).toBeTruthy()
      updatedChildRow!.querySelector<HTMLButtonElement>('[data-attendance-small-org-deactivate]')!.click()
      await flushUi(12)

      expect(confirmSpy).toHaveBeenCalled()
      expect(deletes).toHaveLength(1)
      expect(deletes[0].url).toContain('/api/attendance/schedule-groups/sg-child')
      expect(deletes[0].body).toBeUndefined()
    } finally {
      confirmSpy.mockRestore()
    }
  })

  it('manages date-aware schedule group members with exact POST and DELETE requests', async () => {
    const memberGets: string[] = []
    const posts: Array<Record<string, unknown>> = []
    const deletes: Array<{ url: string; body?: unknown }> = []
    let members = [
      {
        id: 'member-1',
        scheduleGroupId: 'sg-child',
        userId: 'user-1',
        role: 'lead',
        effectiveFrom: '2026-06-01',
        effectiveTo: null,
        source: 'manual',
      },
    ]
    const groups = [
      {
        id: 'sg-child',
        name: 'Line A Child',
        code: 'line-a-child',
        parentId: null,
        attendanceGroupId: null,
        departmentRef: 'dept-child',
        source: 'manual',
        isActive: true,
      },
    ]
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      const method = String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase()
      if (url.includes('/api/attendance/advanced-scheduling/workbench')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            summary: {
              scheduleGroups: 1,
              scheduleGroupMembers: members.length,
              schedulerScopes: 0,
              shifts: 0,
              rotationRules: 0,
              shiftAssignments: 0,
              rotationAssignments: 0,
              assignedUsers: 0,
              diagnostics: 0,
              groupsWithoutMembers: 0,
              assignmentUsersWithoutScheduleGroup: 0,
              usersWithMultipleScheduleGroups: 0,
              usersWithBothAssignmentKinds: 0,
            },
            scheduleGroups: {
              items: groups.map(group => ({ ...group, memberCount: members.length, assignedUserCount: 0, shiftAssignmentCount: 0, rotationAssignmentCount: 0 })),
              total: groups.length,
            },
            diagnostics: [],
            metadata: { readOnly: true },
          },
        })
      }
      if (url.includes('/api/attendance/schedule-groups/sg-child/members/member-1') && method === 'DELETE') {
        deletes.push({ url, body: (init as { body?: unknown } | undefined)?.body })
        members = members.filter(member => member.id !== 'member-1')
        return jsonResponse(200, { ok: true, data: { id: 'member-1' } })
      }
      if (url.includes('/api/attendance/schedule-groups/sg-child/members') && method === 'POST') {
        const body = JSON.parse(String((init as { body?: string } | undefined)?.body || '{}'))
        posts.push(body)
        members = [
          ...members,
          ...((body.userIds as string[]) || []).map((userId, index) => ({
            id: `created-${index}`,
            scheduleGroupId: 'sg-child',
            userId,
            role: body.role,
            effectiveFrom: body.effectiveFrom,
            effectiveTo: body.effectiveTo,
            source: 'manual',
          })),
        ]
        return jsonResponse(200, { ok: true, data: { items: members.slice(1) } })
      }
      if (url.includes('/api/attendance/schedule-groups/sg-child/members') && method === 'GET') {
        memberGets.push(url)
        return jsonResponse(200, { ok: true, data: { items: members, total: 250, page: 1, pageSize: 200 } })
      }
      if (url.includes('/api/attendance/schedule-groups') && method === 'GET') {
        return jsonResponse(200, { ok: true, data: { items: groups, total: groups.length, page: 1, pageSize: 200 } })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-advanced-scheduling-workbench"]')!.click()
    await flushUi(4)

    const section = container!.querySelector<HTMLElement>('[data-attendance-small-org-cockpit]')!
    const row = section.querySelector<HTMLElement>('[data-attendance-small-org-row]')!
    row.querySelector<HTMLButtonElement>('[data-attendance-small-org-members]')!.click()
    await flushUi(4)
    const panel = section.querySelector<HTMLElement>('[data-attendance-small-org-members-panel]')!
    expect(panel).toBeTruthy()
    expect(memberGets.some(url => url.includes('pageSize=200'))).toBe(true)
    expect(panel.querySelector('[data-attendance-small-org-members-cap]')?.textContent).toContain('Showing first 1 of 250')

    setInput(panel, '#attendance-small-org-member-user-ids', 'user-2\nuser-3')
    const role = panel.querySelector<HTMLSelectElement>('#attendance-small-org-member-role')!
    role.value = 'backup'
    role.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(panel, '#attendance-small-org-member-from', '2026-06-10')
    setInput(panel, '#attendance-small-org-member-to', '2026-06-30')
    panel.querySelector<HTMLButtonElement>('[data-attendance-small-org-member-add]')!.click()
    await flushUi(6)

    expect(posts).toHaveLength(1)
    expect(posts[0]).toEqual({
      userIds: ['user-2', 'user-3'],
      role: 'backup',
      effectiveFrom: '2026-06-10',
      effectiveTo: '2026-06-30',
      source: 'manual',
    })

    panel.querySelector<HTMLButtonElement>('[data-attendance-small-org-member-remove]')!.click()
    await flushUi(6)

    expect(deletes).toHaveLength(1)
    expect(deletes[0].url).toContain('/api/attendance/schedule-groups/sg-child/members/member-1')
    expect(deletes[0].body).toBeUndefined()
  })

  it('does not deactivate a schedule group when confirmation is dismissed', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const deletes: string[] = []
    const groups = [
      {
        id: 'sg-child',
        name: 'Line A Child',
        code: 'line-a-child',
        parentId: null,
        departmentRef: 'dept-child',
        source: 'manual',
        isActive: true,
      },
    ]
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      const method = String((init as { method?: string } | undefined)?.method || 'GET').toUpperCase()
      if (url.includes('/api/attendance/advanced-scheduling/workbench')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            summary: {
              scheduleGroups: 1,
              scheduleGroupMembers: 0,
              schedulerScopes: 0,
              shifts: 0,
              rotationRules: 0,
              shiftAssignments: 0,
              rotationAssignments: 0,
              assignedUsers: 0,
              diagnostics: 0,
              groupsWithoutMembers: 0,
              assignmentUsersWithoutScheduleGroup: 0,
              usersWithMultipleScheduleGroups: 0,
              usersWithBothAssignmentKinds: 0,
            },
            scheduleGroups: {
              items: groups.map(group => ({ ...group, memberCount: 0, assignedUserCount: 0, shiftAssignmentCount: 0, rotationAssignmentCount: 0 })),
              total: groups.length,
            },
            diagnostics: [],
            metadata: { readOnly: true },
          },
        })
      }
      if (url.includes('/api/attendance/schedule-groups/sg-child') && method === 'DELETE') {
        deletes.push(url)
        return jsonResponse(200, { ok: true, data: { ...groups[0], isActive: false } })
      }
      if (url.includes('/api/attendance/schedule-groups') && method === 'GET') {
        return jsonResponse(200, { ok: true, data: { items: groups, total: groups.length, page: 1, pageSize: 200 } })
      }
      return emptyAttendanceResponse()
    })

    try {
      app = createAttendanceApp(AttendanceView, { mode: 'admin' })
      app.mount(container!)
      await flushUi(8)
      container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-advanced-scheduling-workbench"]')!.click()
      await flushUi(4)

      const section = container!.querySelector<HTMLElement>('[data-attendance-small-org-cockpit]')!
      const row = section.querySelector<HTMLElement>('[data-attendance-small-org-row]')!
      row.querySelector<HTMLButtonElement>('[data-attendance-small-org-deactivate]')!.click()
      await flushUi(4)

      expect(confirmSpy).toHaveBeenCalled()
      expect(deletes).toEqual([])
      expect(row.textContent).toContain('Active')
    } finally {
      confirmSpy.mockRestore()
    }
  })

  it('runs the read-only comprehensive hours preview without write controls', async () => {
    window.localStorage.setItem('tenantId', 'default')
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi()

    const previewNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-comprehensive-hours-preview"]')
    expect(previewNav).toBeTruthy()
    previewNav!.click()
    await flushUi(2)

    const section = container!.querySelector<HTMLElement>('[data-attendance-comprehensive-hours-preview]')
    expect(section).toBeTruthy()
    expect(window.getComputedStyle(section!).display).not.toBe('none')

    expect(section!.querySelector('[data-attendance-comprehensive-hours-empty]')?.textContent).toContain('Not previewed yet')
    expect(section!.querySelector('[data-attendance-comprehensive-hours-aggregate]')).toBeNull()
    expect(section!.querySelector('.attendance__admin-section-header [data-attendance-comprehensive-hours-preview-run]')).toBeNull()
    expect(section!.querySelector('.attendance__form-actions [data-attendance-comprehensive-hours-preview-run]')).toBeTruthy()
    expect(section!.querySelector('.attendance__admin-grid [data-attendance-comprehensive-hours-save-block-mode]')).toBeNull()
    expect(section!.querySelector('[data-attendance-comprehensive-hours-save-block-mode]')?.textContent).toContain('Save-time strong control')
    const nameInput = section!.querySelector<HTMLInputElement>('#attendance-comprehensive-hours-user-id')
    expect(nameInput).toBeTruthy()
    expect(nameInput?.getAttribute('placeholder')).toContain('Type a name')
    expect(nameInput?.closest('.attendance__field')?.textContent).toContain('Employee name')
    expect(nameInput?.closest('.attendance__user-picker')?.classList.contains('attendance__user-picker--typeahead')).toBe(true)
    expect(section!.textContent).not.toContain('User ID')

    const previousFetch = vi.mocked(apiFetch).getMockImplementation()
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/api/attendance-admin/users/search')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [{
              id: 'user-1',
              name: '张三',
              email: 'zhang@example.com',
              role: 'user',
              is_active: true,
              is_admin: false,
              last_login_at: null,
              created_at: '',
            }],
          },
        })
      }
      if (previousFetch) return previousFetch(input, init)
      return emptyAttendanceResponse()
    })
    nameInput!.value = '张三'
    nameInput!.dispatchEvent(new Event('input'))
    nameInput!.closest('.attendance__field')!.querySelector<HTMLButtonElement>('.attendance__user-picker-controls button')!.click()
    await flushUi(4)
    const nameSelect = nameInput!.closest('.attendance__field')!.querySelector<HTMLSelectElement>('select')
    expect(nameSelect).toBeTruthy()
    nameSelect!.value = 'user-1'
    nameSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)
    expect(nameInput!.value).toContain('张三')
    expect(nameInput!.value).not.toContain('user-1')

    const runButton = section!.querySelector<HTMLButtonElement>('[data-attendance-comprehensive-hours-preview-run]')
    expect(runButton).toBeTruthy()
    expect(runButton!.disabled).toBe(false)
    runButton!.click()
    await flushUi(4)

    const previewCall = vi.mocked(apiFetch).mock.calls.find(([input]) =>
      String(input).includes('/api/attendance/comprehensive-hours/preview')
    )
    expect(previewCall).toBeTruthy()
    const requestBody = JSON.parse(String((previewCall![1] as RequestInit).body))
    expect(requestBody).toMatchObject({
      policyDraft: { capHours: 160, enforcement: 'warn' },
      scope: { userId: 'user-1' },
      period: { type: 'month' },
      metric: 'planned',
    })

    expect(section!.textContent).toContain('Read-only preview')
    expect(section!.querySelector('[data-attendance-comprehensive-hours-empty]')).toBeNull()
    expect(section!.querySelector('[data-attendance-comprehensive-hours-status]')?.textContent).toContain('No policy was saved')
    expect(section!.querySelector('[data-attendance-comprehensive-hours-aggregate-item="ok"]')).toBeNull()
    expect(section!.querySelector('[data-attendance-comprehensive-hours-aggregate-item="warning"]')).toBeNull()
    expect(section!.querySelector('[data-attendance-comprehensive-hours-aggregate-item="violation"]')?.textContent).toContain('1')
    expect(section!.querySelector('[data-attendance-comprehensive-hours-rows]')?.textContent).toContain('user-1')
    expect(section!.querySelector('[data-attendance-comprehensive-hours-rows]')?.textContent).toContain('Violation')

    const buttons = Array.from(section!.querySelectorAll<HTMLButtonElement>('button')).map(button => button.textContent || '')
    expect(buttons.join(' ')).toContain('Preview comprehensive hours')
    expect(buttons.join(' ')).not.toContain('Save')
    expect(buttons.join(' ')).not.toContain('Apply')
    expect(buttons.join(' ')).not.toContain('Enforce')
    expect(buttons.join(' ')).not.toContain('Create')
    expect(buttons.join(' ')).not.toContain('Edit')
    expect(buttons.join(' ')).not.toContain('Delete')
  })

  // #7072: the shift-assignment preview puts the shift's own zone next to the zone the
  // effective calendar says governs the employee's day, with its source.
  describe('#7072 shift timezone vs effective day timezone in the assignment preview', () => {
    const taipeiShift = {
      id: 'shift-tpe',
      name: 'Taipei day',
      timezone: 'Asia/Taipei',
      workStartTime: '09:00',
      workEndTime: '18:00',
      isOvernight: false,
      lateGraceMinutes: 10,
      earlyGraceMinutes: 10,
      roundingMinutes: 5,
      workingDays: [1, 2, 3, 4, 5],
    }
    const dayContext = (date: string, patch: Record<string, unknown> = {}) => ({
      targetWorkDate: date,
      effectiveTimezone: 'UTC',
      timezoneSource: 'system_default',
      mode: 'default_only',
      policyVersion: 0,
      contextFingerprint: 'd'.repeat(64),
      frozen: false,
      ...patch,
    })
    const calendarDay = (date: string, attendanceTimeContext: unknown) => ({
      date,
      base: { isWorkingDay: true, source: 'rule', name: null },
      effective: { isWorkingDay: true, source: 'rule' },
      layers: [],
      overlays: [],
      attendanceTimeContext,
    })

    async function openAssignmentPreview(userId: string): Promise<HTMLElement> {
      app = createAttendanceApp(AttendanceView, { mode: 'admin' })
      app.mount(container!)
      await flushUi()
      container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-assignments"]')!.click()
      await flushUi(2)
      const section = container!.querySelector<HTMLElement>('#attendance-admin-assignments')!
      expect(section).toBeTruthy()
      const shiftSelect = section.querySelector<HTMLSelectElement>('#attendance-assignment-shift-id')!
      shiftSelect.value = 'shift-tpe'
      shiftSelect.dispatchEvent(new Event('change', { bubbles: true }))
      setInput(section, '#attendance-assignment-start-date', '2026-05-04')
      setInput(section, '#attendance-assignment-end-date', '2026-05-05')
      selectUserPicker(section, '#attendance-assignment-user-id', userId)
      await flushUi(8)
      return section
    }

    function timezoneLines(section: HTMLElement): Array<{ state: string | null; text: string }> {
      return Array.from(section.querySelectorAll<HTMLElement>('[data-attendance-shift-assignment-preview] [data-shift-assignment-timezone]'))
        .map(line => ({ state: line.getAttribute('data-shift-assignment-timezone-state'), text: line.textContent?.trim() ?? '' }))
    }

    it('shows the shift zone, the day zone and its source when they differ, and clears them for the next employee', async () => {
      let releaseUserB: (() => void) | null = null
      vi.mocked(apiFetch).mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : input.url
        if (url.includes('/api/attendance/shifts')) {
          return jsonResponse(200, { ok: true, data: { items: [taipeiShift] } })
        }
        if (url.startsWith('/api/attendance/effective-calendar?')) {
          const userId = new URL(url, 'http://fixture.invalid').searchParams.get('userId')
          if (userId === 'user-a') {
            return jsonResponse(200, { ok: true, data: { items: [
              calendarDay('2026-05-04', dayContext('2026-05-04')),
              // An unparseable context for the day reads as unavailable, never as a guess.
              calendarDay('2026-05-05', dayContext('2026-05-04')),
            ] } })
          }
          if (userId === 'user-b') {
            await new Promise<void>((resolve) => { releaseUserB = resolve })
            const group = { effectiveTimezone: 'Asia/Taipei', timezoneSource: 'calculation_group', mode: 'multi_timezone', policyVersion: 4 }
            return jsonResponse(200, { ok: true, data: { items: [
              calendarDay('2026-05-04', dayContext('2026-05-04', group)),
              calendarDay('2026-05-05', dayContext('2026-05-05', group)),
            ] } })
          }
        }
        return emptyAttendanceResponse()
      })

      const section = await openAssignmentPreview('user-a')
      expect(timezoneLines(section)).toEqual([
        {
          state: 'different',
          text: 'Shift setting: +08:00 · Asia/Taipei; attendance that day: +00:00, source: System default (multi-timezone off)',
        },
        {
          state: 'unavailable',
          text: 'Shift setting: +08:00 · Asia/Taipei; attendance that day: attendance timezone unavailable',
        },
      ])

      // While employee B's calendar loads, employee A's zones must not stay on screen.
      selectUserPicker(section, '#attendance-assignment-user-id', 'user-b')
      await flushUi(4)
      expect(releaseUserB).toBeTruthy()
      expect(timezoneLines(section)).toEqual([])

      releaseUserB!()
      await flushUi(8)
      expect(timezoneLines(section)).toEqual([
        { state: 'same', text: 'Shift setting and attendance that day use the same timezone: +08:00 · Asia/Taipei, source: Attendance group' },
        { state: 'same', text: 'Shift setting and attendance that day use the same timezone: +08:00 · Asia/Taipei, source: Attendance group' },
      ])

      // Clearing the employee leaves the preview rows but no employee zone under them.
      selectUserPicker(section, '#attendance-assignment-user-id', '')
      await flushUi(4)
      expect(section.querySelectorAll('[data-attendance-shift-assignment-preview] li')).toHaveLength(2)
      expect(timezoneLines(section)).toEqual([])
    })

    it('says the day zone is unavailable when the effective calendar cannot be read', async () => {
      vi.mocked(apiFetch).mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : input.url
        if (url.includes('/api/attendance/shifts')) {
          return jsonResponse(200, { ok: true, data: { items: [taipeiShift] } })
        }
        if (url.startsWith('/api/attendance/effective-calendar?')) {
          return jsonResponse(503, { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_SOURCE_UNAVAILABLE' } })
        }
        return emptyAttendanceResponse()
      })

      const section = await openAssignmentPreview('user-a')
      expect(timezoneLines(section)).toEqual([
        { state: 'unavailable', text: 'Shift setting: +08:00 · Asia/Taipei; attendance that day: attendance timezone unavailable' },
        { state: 'unavailable', text: 'Shift setting: +08:00 · Asia/Taipei; attendance that day: attendance timezone unavailable' },
      ])
    })

    it("drops employee A's late response after employee B's calendar has loaded", async () => {
      let releaseUserA: (() => void) | null = null
      let userACalls = 0
      vi.mocked(apiFetch).mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : input.url
        if (url.includes('/api/attendance/shifts')) {
          return jsonResponse(200, { ok: true, data: { items: [taipeiShift] } })
        }
        if (url.startsWith('/api/attendance/effective-calendar?')) {
          const userId = new URL(url, 'http://fixture.invalid').searchParams.get('userId')
          if (userId === 'user-a') {
            userACalls += 1
            await new Promise<void>((resolve) => { releaseUserA = resolve })
            return jsonResponse(200, { ok: true, data: { items: [
              calendarDay('2026-05-04', dayContext('2026-05-04')),
              calendarDay('2026-05-05', dayContext('2026-05-05')),
            ] } })
          }
          if (userId === 'user-b') {
            const group = { effectiveTimezone: 'Asia/Taipei', timezoneSource: 'calculation_group', mode: 'multi_timezone', policyVersion: 4 }
            return jsonResponse(200, { ok: true, data: { items: [
              calendarDay('2026-05-04', dayContext('2026-05-04', group)),
              calendarDay('2026-05-05', dayContext('2026-05-05', group)),
            ] } })
          }
        }
        return emptyAttendanceResponse()
      })

      const section = await openAssignmentPreview('user-a')
      expect(userACalls).toBe(1)
      expect(timezoneLines(section)).toEqual([])

      selectUserPicker(section, '#attendance-assignment-user-id', 'user-b')
      await flushUi(8)
      const userBLines = [
        { state: 'same', text: 'Shift setting and attendance that day use the same timezone: +08:00 · Asia/Taipei, source: Attendance group' },
        { state: 'same', text: 'Shift setting and attendance that day use the same timezone: +08:00 · Asia/Taipei, source: Attendance group' },
      ]
      expect(timezoneLines(section)).toEqual(userBLines)

      // A's request finishes last; it must not repaint B's preview with A's default-only zone.
      releaseUserA!()
      await flushUi(8)
      expect(timezoneLines(section)).toEqual(userBLines)
    })

    it('drops a late response after the employee is cleared', async () => {
      let releaseUserA: (() => void) | null = null
      vi.mocked(apiFetch).mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : input.url
        if (url.includes('/api/attendance/shifts')) {
          return jsonResponse(200, { ok: true, data: { items: [taipeiShift] } })
        }
        if (url.startsWith('/api/attendance/effective-calendar?')) {
          await new Promise<void>((resolve) => { releaseUserA = resolve })
          return jsonResponse(200, { ok: true, data: { items: [
            { ...calendarDay('2026-05-04', dayContext('2026-05-04')),
              base: { isWorkingDay: false, source: 'manual', name: 'Late holiday A' },
              effective: { isWorkingDay: false, source: 'manual' } },
            calendarDay('2026-05-05', dayContext('2026-05-05')),
          ] } })
        }
        return emptyAttendanceResponse()
      })

      const section = await openAssignmentPreview('user-a')
      selectUserPicker(section, '#attendance-assignment-user-id', '')
      await flushUi(8)
      expect(timezoneLines(section)).toEqual([])

      // A's request finishes after the employee was cleared; it must not repaint the preview.
      releaseUserA!()
      await flushUi(8)
      expect(section.textContent).not.toContain('Late holiday A')
      expect(timezoneLines(section)).toEqual([])
    })

    it('reads the preview again after the timezone policy is saved', async () => {
      window.localStorage.setItem('tenantId', 'default')
      let policyEnabled = false
      let userACalls = 0
      const policyBody = () => ({ ok: true, data: {
        enabled: policyEnabled,
        version: policyEnabled ? 1 : 0,
        systemDefault: { orgId: 'default', referenceId: 'rule-default', timezone: 'UTC', version: 1 },
      } })
      vi.mocked(apiFetch).mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : input.url
        const method = String(init?.method || 'GET').toUpperCase()
        if (url.includes('/api/attendance/shifts')) {
          return jsonResponse(200, { ok: true, data: { items: [taipeiShift] } })
        }
        if (url === '/api/attendance/timezone-policy/preview' && method === 'POST') {
          return jsonResponse(200, { ok: true, data: {
            currentVersion: 0, proposedEnabled: true, evaluatedUsers: 1, affectedUsers: 1, conflictingUsers: 0,
            conflictCounts: { startedContext: 0, tripContext: 0, invalidTargetContext: 0 },
          } })
        }
        if (url === '/api/attendance/timezone-policy' && method === 'PUT') {
          policyEnabled = true
          return jsonResponse(200, { ok: true, data: { enabled: true, version: 1 } })
        }
        if (url === '/api/attendance/timezone-policy') {
          return jsonResponse(200, policyBody())
        }
        if (url.startsWith('/api/attendance/effective-calendar?')
          && new URL(url, 'http://fixture.invalid').searchParams.get('userId') === 'user-a') {
          userACalls += 1
          const patch = policyEnabled
            ? { effectiveTimezone: 'Asia/Taipei', timezoneSource: 'calculation_group', mode: 'multi_timezone', policyVersion: 1 }
            : {}
          return jsonResponse(200, { ok: true, data: { items: [
            calendarDay('2026-05-04', dayContext('2026-05-04', patch)),
            calendarDay('2026-05-05', dayContext('2026-05-05', patch)),
          ] } })
        }
        return emptyAttendanceResponse()
      })

      const section = await openAssignmentPreview('user-a')
      expect(userACalls).toBe(1)
      expect(timezoneLines(section).map(line => line.state)).toEqual(['different', 'different'])
      expect(timezoneLines(section)[0]!.text).toContain('(multi-timezone off)')

      // The settings section stays mounted (v-show); drive the real panel inside it.
      const panel = container!.querySelector<HTMLElement>('[data-attendance-timezone-policy]')!
      expect(panel).toBeTruthy()
      panel.querySelector<HTMLButtonElement>('button')!.click()
      await flushUi(6)
      expect(panel.querySelector('[data-timezone-enabled]')?.textContent?.trim()).toBe('Disabled')
      const proposed = panel.querySelector<HTMLInputElement>('[data-timezone-proposed]')!
      proposed.checked = true
      proposed.dispatchEvent(new Event('change', { bubbles: true }))
      await flushUi(2)
      panel.querySelector<HTMLButtonElement>('[data-timezone-preview]')!.click()
      await flushUi(6)
      panel.querySelector<HTMLButtonElement>('[data-timezone-save]')!.click()
      await flushUi(10)
      expect(panel.querySelector('[data-timezone-enabled]')?.textContent?.trim()).toBe('Enabled')

      // Same employee and dates: without invalidation the cached read would still say multi-timezone off.
      expect(userACalls).toBe(2)
      expect(timezoneLines(section)).toEqual([
        { state: 'same', text: 'Shift setting and attendance that day use the same timezone: +08:00 · Asia/Taipei, source: Attendance group' },
        { state: 'same', text: 'Shift setting and attendance that day use the same timezone: +08:00 · Asia/Taipei, source: Attendance group' },
      ])
    })

    // #7113 follow-up: the rotation preview caches the same effective-calendar read and has to be
    // read again after a policy save too. It renders calendar chips, not a timezone line, so the
    // fixture's rest-day name stands in for "what the calendar returned".
    describe('rotation preview after a timezone-policy save', () => {
      const restDay = (date: string, name: string) => ({
        ...calendarDay(date, dayContext(date)),
        base: { isWorkingDay: false, source: 'manual', name },
        effective: { isWorkingDay: false, source: 'manual' },
      })

      // `rotationRead` answers the rotation employee's effective-calendar read; every other
      // effective-calendar read (the shift preview has no employee here) gets the empty default.
      function mockRotationFixture(rotationRead: (policyEnabled: boolean, call: number) => Promise<Response> | Response) {
        window.localStorage.setItem('tenantId', 'default')
        const state = { policyEnabled: false, rotationCalls: 0 }
        vi.mocked(apiFetch).mockImplementation(async (input, init) => {
          const url = typeof input === 'string' ? input : input.url
          const method = String(init?.method || 'GET').toUpperCase()
          if (url.includes('/api/attendance/shifts')) {
            return jsonResponse(200, { ok: true, data: { items: [taipeiShift] } })
          }
          if (url.includes('/api/attendance/rotation-rules')) {
            return jsonResponse(200, { ok: true, data: { items: [
              { id: 'rot-tpe', name: 'Taipei rotation', timezone: 'Asia/Taipei', shiftSequence: ['shift-tpe'], isActive: true },
            ] } })
          }
          if (url === '/api/attendance/timezone-policy/preview' && method === 'POST') {
            return jsonResponse(200, { ok: true, data: {
              currentVersion: 0, proposedEnabled: true, evaluatedUsers: 1, affectedUsers: 1, conflictingUsers: 0,
              conflictCounts: { startedContext: 0, tripContext: 0, invalidTargetContext: 0 },
            } })
          }
          if (url === '/api/attendance/timezone-policy' && method === 'PUT') {
            state.policyEnabled = true
            return jsonResponse(200, { ok: true, data: { enabled: true, version: 1 } })
          }
          if (url === '/api/attendance/timezone-policy') {
            return jsonResponse(200, { ok: true, data: {
              enabled: state.policyEnabled,
              version: state.policyEnabled ? 1 : 0,
              systemDefault: { orgId: 'default', referenceId: 'rule-default', timezone: 'UTC', version: 1 },
            } })
          }
          if (url.startsWith('/api/attendance/effective-calendar?')
            && new URL(url, 'http://fixture.invalid').searchParams.get('userId') === 'user-r') {
            state.rotationCalls += 1
            return rotationRead(state.policyEnabled, state.rotationCalls)
          }
          return emptyAttendanceResponse()
        })
        return state
      }

      async function openRotationPreview(): Promise<HTMLElement> {
        app = createAttendanceApp(AttendanceView, { mode: 'admin' })
        app.mount(container!)
        await flushUi()
        const section = container!.querySelector<HTMLElement>('#attendance-admin-rotation-assignments')!
        expect(section).toBeTruthy()
        selectUserPicker(section, '#attendance-rotation-user', 'user-r')
        const ruleSelect = section.querySelector<HTMLSelectElement>('#attendance-rotation-rule')!
        ruleSelect.value = 'rot-tpe'
        ruleSelect.dispatchEvent(new Event('change', { bubbles: true }))
        setInput(section, '#attendance-rotation-start', '2026-06-01')
        setInput(section, '#attendance-rotation-end', '2026-06-02')
        await flushUi(8)
        expect(section.querySelectorAll('[data-attendance-rotation-assignment-preview] li')).toHaveLength(2)
        return section
      }

      async function saveTimezonePolicyThroughPanel(): Promise<void> {
        // The settings section stays mounted (v-show); drive the real panel inside it.
        const panel = container!.querySelector<HTMLElement>('[data-attendance-timezone-policy]')!
        expect(panel).toBeTruthy()
        panel.querySelector<HTMLButtonElement>('button')!.click()
        await flushUi(6)
        expect(panel.querySelector('[data-timezone-enabled]')?.textContent?.trim()).toBe('Disabled')
        const proposed = panel.querySelector<HTMLInputElement>('[data-timezone-proposed]')!
        proposed.checked = true
        proposed.dispatchEvent(new Event('change', { bubbles: true }))
        await flushUi(2)
        panel.querySelector<HTMLButtonElement>('[data-timezone-preview]')!.click()
        await flushUi(6)
        panel.querySelector<HTMLButtonElement>('[data-timezone-save]')!.click()
        await flushUi(10)
        expect(panel.querySelector('[data-timezone-enabled]')?.textContent?.trim()).toBe('Enabled')
      }

      function rotationChips(section: HTMLElement): string[] {
        return Array.from(section.querySelectorAll<HTMLElement>(
          '[data-attendance-rotation-assignment-preview] .attendance__rotation-assignment-calendar-chip',
        )).map(chip => chip.textContent?.trim() ?? '')
      }

      it('reads the rotation preview again after the timezone policy is saved', async () => {
        const state = mockRotationFixture(policyEnabled => jsonResponse(200, { ok: true, data: { items: [
          restDay('2026-06-01', policyEnabled ? 'Rest day after the policy save' : 'Rest day before the policy save'),
          calendarDay('2026-06-02', dayContext('2026-06-02')),
        ] } }))

        const section = await openRotationPreview()
        expect(state.rotationCalls).toBe(1)
        expect(rotationChips(section)).toEqual(['Rest day before the policy save'])

        await saveTimezonePolicyThroughPanel()

        // Same employee, rule and dates: without invalidation the cached read would stay on screen.
        expect(rotationChips(section)).toEqual(['Rest day after the policy save'])
        expect(state.rotationCalls).toBe(2)
      })

      it('drops a rotation read that was still in flight when the timezone policy was saved', async () => {
        let releaseBeforeSave: (() => void) | null = null
        const state = mockRotationFixture(async (_policyEnabled, call) => {
          if (call === 1) {
            await new Promise<void>((resolve) => { releaseBeforeSave = resolve })
            return jsonResponse(200, { ok: true, data: { items: [restDay('2026-06-01', 'Rest day before the policy save')] } })
          }
          return jsonResponse(200, { ok: true, data: { items: [restDay('2026-06-01', 'Rest day after the policy save')] } })
        })

        const section = await openRotationPreview()
        expect(state.rotationCalls).toBe(1)
        expect(releaseBeforeSave).toBeTruthy()
        expect(rotationChips(section)).toEqual([])

        await saveTimezonePolicyThroughPanel()
        expect(rotationChips(section)).toEqual(['Rest day after the policy save'])
        expect(state.rotationCalls).toBe(2)

        // The read started before the save finishes last; it must not repaint the newer answer.
        releaseBeforeSave!()
        await flushUi(8)
        expect(rotationChips(section)).toEqual(['Rest day after the policy save'])
        expect(state.rotationCalls).toBe(2)
      })

      it('drops the read a policy save started once the employee is cleared', async () => {
        let releaseAfterSave: (() => void) | null = null
        const state = mockRotationFixture(async (_policyEnabled, call) => {
          if (call === 1) {
            return jsonResponse(200, { ok: true, data: { items: [restDay('2026-06-01', 'Rest day before the policy save')] } })
          }
          await new Promise<void>((resolve) => { releaseAfterSave = resolve })
          return jsonResponse(200, { ok: true, data: { items: [restDay('2026-06-01', 'Rest day after the policy save')] } })
        })

        const section = await openRotationPreview()
        expect(rotationChips(section)).toEqual(['Rest day before the policy save'])

        await saveTimezonePolicyThroughPanel()
        expect(state.rotationCalls).toBe(2)
        expect(releaseAfterSave).toBeTruthy()

        // Clearing the employee keeps the rule and dates, so the preview rows stay, with no chips.
        selectUserPicker(section, '#attendance-rotation-user', '')
        await flushUi(8)
        expect(section.querySelectorAll('[data-attendance-rotation-assignment-preview] li')).toHaveLength(2)
        expect(rotationChips(section)).toEqual([])

        // The held read answers after the employee is gone; it must not repaint the cleared preview.
        releaseAfterSave!()
        await flushUi(8)
        expect(rotationChips(section)).toEqual([])
        expect(state.rotationCalls).toBe(2)
      })
    })
  })

  it('runs a weak comprehensive-hours advisory before saving shift assignments without blocking save', async () => {
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/shifts')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'shift-a',
                name: 'Day shift',
                timezone: 'UTC',
                workStartTime: '09:00',
                workEndTime: '18:00',
                isOvernight: false,
                lateGraceMinutes: 10,
                earlyGraceMinutes: 10,
                roundingMinutes: 5,
                workingDays: [1, 2, 3, 4, 5],
              },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/comprehensive-hours/preview')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            readOnly: true,
            period: { type: 'custom_range', from: '2026-05-01', to: '2026-05-10' },
            metric: 'planned',
            enforcement: 'warn',
            capMinutes: 9600,
            scope: { userIds: ['user-9'] },
            aggregate: {
              users: 1,
              ok: 0,
              warning: 0,
              violation: 1,
              totalMinutes: 10200,
              totalExcessMinutes: 600,
              totalRemainingMinutes: 0,
              status: 'violation',
            },
            rows: [
              {
                userId: 'user-9',
                minutes: 10200,
                plannedMinutes: 10200,
                capMinutes: 9600,
                remainingMinutes: 0,
                excessMinutes: 600,
                status: 'violation',
                source: 'effective_calendar',
              },
            ],
            degraded: false,
          },
        })
      }
      if (url === '/api/attendance/assignments' && init?.method === 'POST') {
        return jsonResponse(200, { ok: true })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi()

    const assignmentsNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-assignments"]')
    expect(assignmentsNav).toBeTruthy()
    assignmentsNav!.click()
    await flushUi(2)

    const section = container!.querySelector<HTMLElement>('#attendance-admin-assignments')
    expect(section).toBeTruthy()
    selectUserPicker(section!, '#attendance-assignment-user-id', 'user-9')
    const shiftSelect = section!.querySelector<HTMLSelectElement>('#attendance-assignment-shift-id')
    expect(shiftSelect).toBeTruthy()
    shiftSelect!.value = 'shift-a'
    shiftSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(section!, '#attendance-assignment-start-date', '2026-05-01')
    setInput(section!, '#attendance-assignment-end-date', '2026-05-10')
    await flushUi(2)

    const createButton = Array.from(section!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Create assignment'))
    expect(createButton).toBeTruthy()
    expect(createButton!.disabled).toBe(false)
    createButton!.click()
    await flushUi(8)

    const previewCallIndex = vi.mocked(apiFetch).mock.calls.findIndex(([input]) =>
      String(input).includes('/api/attendance/comprehensive-hours/preview')
    )
    const saveCallIndex = vi.mocked(apiFetch).mock.calls.findIndex(([input, init]) =>
      String(input) === '/api/attendance/assignments' && init?.method === 'POST'
    )
    expect(previewCallIndex).toBeGreaterThanOrEqual(0)
    expect(saveCallIndex).toBeGreaterThan(previewCallIndex)
    const previewBody = JSON.parse(String(vi.mocked(apiFetch).mock.calls[previewCallIndex]![1]!.body))
    expect(previewBody).toMatchObject({
      policyDraft: { capHours: 160, enforcement: 'warn' },
      scope: { userId: 'user-9' },
      period: { type: 'custom_range', from: '2026-05-01', to: '2026-05-10' },
      metric: 'planned',
    })
    expect(previewBody).not.toHaveProperty('allUsers')
    expect(section!.querySelector('[data-attendance-comprehensive-hours-assignment-advisory="shift"]')?.textContent)
      .toContain('Saving is still allowed')
    await vi.waitFor(() => expect(container!.textContent?.includes('Assignment created.')).toBe(true), { timeout: 1000 })
  })

  it('saves a shift assignment draft through the draft route without the immediate-save preview', async () => {
    const draftBodies: unknown[] = []
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = String(init?.method || 'GET').toUpperCase()
      if (url.includes('/api/attendance/shifts')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'shift-draft',
                name: 'Draft shift',
                timezone: 'UTC',
                workStartTime: '09:00',
                workEndTime: '18:00',
                isOvernight: false,
                lateGraceMinutes: 10,
                earlyGraceMinutes: 10,
                roundingMinutes: 5,
                workingDays: [1, 2, 3, 4, 5],
              },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/comprehensive-hours/preview')) {
        return jsonResponse(500, { ok: false, error: { code: 'UNEXPECTED_PREVIEW', message: 'draft save should not preview' } })
      }
      if (url === '/api/attendance/schedule-drafts/assignments' && method === 'POST') {
        draftBodies.push(JSON.parse(String(init?.body || '{}')))
        return jsonResponse(201, {
          ok: true,
          data: {
            assignment: {
              id: 'assignment-draft',
              userId: 'user-draft',
              shiftId: 'shift-draft',
              startDate: '2026-06-12',
              endDate: null,
              isActive: true,
              publishStatus: 'draft',
            },
          },
        })
      }
      if (url === '/api/attendance/assignments' && method === 'POST') {
        return jsonResponse(500, { ok: false, error: { code: 'UNEXPECTED_IMMEDIATE_SAVE', message: 'draft save should not call immediate save' } })
      }
      if (url.includes('/api/attendance/assignments')) {
        return jsonResponse(200, { ok: true, data: { items: [] } })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)

    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-assignments"]')!.click()
    await flushUi(2)
    const section = container!.querySelector<HTMLElement>('#attendance-admin-assignments')!
    selectUserPicker(section, '#attendance-assignment-user-id', 'user-draft')
    const shiftSelect = section.querySelector<HTMLSelectElement>('#attendance-assignment-shift-id')!
    shiftSelect.value = 'shift-draft'
    shiftSelect.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(section, '#attendance-assignment-start-date', '2026-06-12')
    setInput(section, '#attendance-assignment-end-date', '')
    await flushUi(2)

    section.querySelector<HTMLButtonElement>('[data-attendance-assignment-save-draft]')!.click()
    await flushUi(8)

    expect(draftBodies).toEqual([
      {
        userId: 'user-draft',
        shiftId: 'shift-draft',
        startDate: '2026-06-12',
        endDate: null,
        isActive: true,
      },
    ])
    expect(vi.mocked(apiFetch).mock.calls.some(([input]) =>
      String(input).includes('/api/attendance/comprehensive-hours/preview')
    )).toBe(false)
    expect(vi.mocked(apiFetch).mock.calls.some(([input, init]) =>
      String(input) === '/api/attendance/assignments' && init?.method === 'POST'
    )).toBe(false)
    expect(container!.textContent).toContain('Assignment draft saved.')
  })

  // ===== #3616 bulk-apply schedule assignment (D1-A checkbox-list + D2-A draft-then-publish) =====
  function bulkApplyShiftCatalogResponse() {
    return jsonResponse(200, {
      ok: true,
      data: {
        items: [
          {
            id: 'shift-bulk',
            name: 'Bulk shift',
            timezone: 'UTC',
            workStartTime: '09:00',
            workEndTime: '18:00',
            isOvernight: false,
            lateGraceMinutes: 10,
            earlyGraceMinutes: 10,
            roundingMinutes: 5,
            workingDays: [1, 2, 3, 4, 5],
          },
        ],
      },
    })
  }

  async function mountBulkApplyAdmin() {
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)
    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-assignments"]')!.click()
    await flushUi(2)
    return container!.querySelector<HTMLElement>('#attendance-admin-assignments')!
  }

  function addBulkApplyTargetUser(section: HTMLElement, userId: string) {
    selectUserPicker(section, '#attendance-bulk-apply-user-picker', userId)
    section.querySelector<HTMLButtonElement>('[data-attendance-bulk-apply-add-user]')!.click()
  }

  function setBulkApplyRange(section: HTMLElement, startDate: string, endDate: string, shiftId: string) {
    setInput(section, '#attendance-bulk-apply-start-date', startDate)
    setInput(section, '#attendance-bulk-apply-end-date', endDate)
    const shiftSelect = section.querySelector<HTMLSelectElement>('#attendance-bulk-apply-shift')!
    shiftSelect.value = shiftId
    shiftSelect.dispatchEvent(new Event('change', { bubbles: true }))
  }

  it('bulk-apply: confirm gate — opening the modal never posts; only the modal submit does', async () => {
    const draftBodies: Array<Record<string, unknown>> = []
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = String(init?.method || 'GET').toUpperCase()
      if (url.includes('/api/attendance/shifts')) return bulkApplyShiftCatalogResponse()
      if (url === '/api/attendance/schedule-drafts/assignments' && method === 'POST') {
        draftBodies.push(JSON.parse(String(init?.body || '{}')))
        return jsonResponse(201, { ok: true, data: { assignment: { id: `assignment-${draftBodies.length}`, publishStatus: 'draft' } } })
      }
      if (url.includes('/api/attendance/assignments')) return jsonResponse(200, { ok: true, data: { items: [] } })
      return emptyAttendanceResponse()
    })

    const section = await mountBulkApplyAdmin()
    addBulkApplyTargetUser(section, 'user-bulk-1')
    await flushUi(2)
    setBulkApplyRange(section, '2026-07-06', '2026-07-07', 'shift-bulk')
    await flushUi(2)

    const cellBoxes = Array.from(section.querySelectorAll<HTMLInputElement>('[data-attendance-bulk-apply-cell-select]'))
    expect(cellBoxes).toHaveLength(2)
    cellBoxes.forEach(box => box.click())
    await flushUi(2)

    section.querySelector<HTMLButtonElement>('[data-attendance-bulk-apply-open]')!.click()
    await flushUi(4)

    expect(container!.querySelector('[data-attendance-bulk-apply-modal]')).toBeTruthy()
    // The confirm gate: building the snapshot must never itself write anything.
    expect(draftBodies).toHaveLength(0)

    container!.querySelector<HTMLButtonElement>('[data-attendance-bulk-apply-submit]')!.click()
    await flushUi(8)

    expect(draftBodies).toHaveLength(2)
  })

  it('bulk-apply: N selected (user,date) cells produce N schedule-drafts POSTs with the exact draft body and distinct idempotencyKeys, never the immediate-save route', async () => {
    const draftBodies: Array<Record<string, unknown>> = []
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = String(init?.method || 'GET').toUpperCase()
      if (url.includes('/api/attendance/shifts')) return bulkApplyShiftCatalogResponse()
      if (url === '/api/attendance/schedule-drafts/assignments' && method === 'POST') {
        draftBodies.push(JSON.parse(String(init?.body || '{}')))
        return jsonResponse(201, { ok: true, data: { assignment: { id: `assignment-${draftBodies.length}`, publishStatus: 'draft' } } })
      }
      if (url === '/api/attendance/assignments' && method === 'POST') {
        return jsonResponse(500, { ok: false, error: { code: 'UNEXPECTED_IMMEDIATE_SAVE', message: 'bulk apply must never call the immediate-save route' } })
      }
      if (url.includes('/api/attendance/assignments')) return jsonResponse(200, { ok: true, data: { items: [] } })
      return emptyAttendanceResponse()
    })

    const section = await mountBulkApplyAdmin()
    addBulkApplyTargetUser(section, 'user-bulk-a')
    await flushUi(2)
    addBulkApplyTargetUser(section, 'user-bulk-b')
    await flushUi(2)
    setBulkApplyRange(section, '2026-07-06', '2026-07-06', 'shift-bulk')
    await flushUi(2)

    section.querySelector<HTMLButtonElement>('[data-attendance-bulk-apply-select-all]')!.click()
    await flushUi(2)
    section.querySelector<HTMLButtonElement>('[data-attendance-bulk-apply-open]')!.click()
    await flushUi(4)
    container!.querySelector<HTMLButtonElement>('[data-attendance-bulk-apply-submit]')!.click()
    await flushUi(8)

    expect(draftBodies).toEqual([
      { userId: 'user-bulk-a', shiftId: 'shift-bulk', startDate: '2026-07-06', endDate: '2026-07-06', isActive: true, idempotencyKey: expect.any(String) },
      { userId: 'user-bulk-b', shiftId: 'shift-bulk', startDate: '2026-07-06', endDate: '2026-07-06', isActive: true, idempotencyKey: expect.any(String) },
    ])
    expect(new Set(draftBodies.map(b => b.idempotencyKey)).size).toBe(2)
    expect(vi.mocked(apiFetch).mock.calls.some(([input, init]) =>
      String(input) === '/api/attendance/assignments' && init?.method === 'POST'
    )).toBe(false)
  })

  it('bulk-apply: a >50-cell candidate selection disables the open-modal button, never silently truncating', async () => {
    vi.mocked(apiFetch).mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/shifts')) return bulkApplyShiftCatalogResponse()
      if (url.includes('/api/attendance/assignments')) return jsonResponse(200, { ok: true, data: { items: [] } })
      return emptyAttendanceResponse()
    })

    const section = await mountBulkApplyAdmin()
    addBulkApplyTargetUser(section, 'user-cap')
    await flushUi(2)
    // 2026-01-01 .. 2026-02-20 inclusive = 31 + 20 = 51 days x 1 user = 51 candidate cells.
    setBulkApplyRange(section, '2026-01-01', '2026-02-20', 'shift-bulk')
    await flushUi(2)

    expect(section.querySelectorAll('[data-attendance-bulk-apply-cell-select]')).toHaveLength(51)
    section.querySelector<HTMLButtonElement>('[data-attendance-bulk-apply-select-all]')!.click()
    await flushUi(2)

    const openButton = section.querySelector<HTMLButtonElement>('[data-attendance-bulk-apply-open]')!
    expect(openButton.disabled).toBe(true)
    expect(section.querySelector('[data-attendance-bulk-apply-disabled-reason]')?.textContent).toContain('at most 50')
  })

  it('bulk-apply: partial failure shows distinct per-cell state/error-kind and never claims full success; retry only resubmits the failed cell', async () => {
    const draftBodies: Array<Record<string, unknown>> = []
    let failUserAttempts = 0
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = String(init?.method || 'GET').toUpperCase()
      if (url.includes('/api/attendance/shifts')) return bulkApplyShiftCatalogResponse()
      if (url === '/api/attendance/schedule-drafts/assignments' && method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}'))
        draftBodies.push(body)
        if (body.userId === 'user-fail') {
          failUserAttempts += 1
          if (failUserAttempts === 1) {
            return jsonResponse(409, { ok: false, error: { code: 'ATTENDANCE_SCHEDULE_ASSIGNMENT_CONFLICT', message: 'conflict' } })
          }
        }
        return jsonResponse(201, { ok: true, data: { assignment: { id: `assignment-${draftBodies.length}`, publishStatus: 'draft' } } })
      }
      if (url.includes('/api/attendance/assignments')) return jsonResponse(200, { ok: true, data: { items: [] } })
      return emptyAttendanceResponse()
    })

    const section = await mountBulkApplyAdmin()
    addBulkApplyTargetUser(section, 'user-fail')
    await flushUi(2)
    addBulkApplyTargetUser(section, 'user-ok')
    await flushUi(2)
    setBulkApplyRange(section, '2026-07-06', '2026-07-06', 'shift-bulk')
    await flushUi(2)

    section.querySelector<HTMLButtonElement>('[data-attendance-bulk-apply-select-all]')!.click()
    await flushUi(2)
    section.querySelector<HTMLButtonElement>('[data-attendance-bulk-apply-open]')!.click()
    await flushUi(4)
    container!.querySelector<HTMLButtonElement>('[data-attendance-bulk-apply-submit]')!.click()
    // submitBulkApplyModal keeps `submitting` true until the post-run loadAssignments() also
    // resolves (mirrors submitBatchAnomalyModal's Promise.all([loadRecords(), loadSummary()])
    // precedent) — flush enough cycles for that follow-up GET to settle before asserting/retrying.
    await flushUi(16)

    expect(draftBodies).toHaveLength(2)
    expect(container!.querySelector('[data-attendance-bulk-apply-cell-state="ok"]')).toBeTruthy()
    expect(container!.querySelector('[data-attendance-bulk-apply-cell-state="error"]')).toBeTruthy()
    expect(container!.querySelector('[data-attendance-bulk-apply-cell-error-kind="conflict"]')).toBeTruthy()
    expect(container!.querySelector('[data-attendance-bulk-apply-outcome-error]')).toBeTruthy()
    expect(container!.textContent).toContain('Bulk apply: 1 applied, 1 failed.')
    expect(container!.textContent).not.toContain('Bulk apply: 2 applied, 0 failed.')

    const retryButton = container!.querySelector<HTMLButtonElement>('[data-attendance-bulk-apply-submit]')!
    expect(retryButton.disabled).toBe(false)

    // Retry from the same modal: user-ok (already ok) must be skipped; only user-fail resubmits.
    retryButton.click()
    await flushUi(16)

    expect(draftBodies).toHaveLength(3)
    expect(draftBodies.filter(b => b.userId === 'user-ok')).toHaveLength(1)
    expect(draftBodies.filter(b => b.userId === 'user-fail')).toHaveLength(2)
    expect(container!.querySelector('[data-attendance-bulk-apply-outcome-error]')).toBeNull()
  })

  it('saves a temporary shift replacement draft from a published regular assignment', async () => {
    const draftBodies: unknown[] = []
    const baseShift = {
      id: 'shift-base',
      name: 'Base shift',
      timezone: 'UTC',
      workStartTime: '09:00',
      workEndTime: '18:00',
      isOvernight: false,
      lateGraceMinutes: 10,
      earlyGraceMinutes: 10,
      roundingMinutes: 5,
      workingDays: [1, 2, 3, 4, 5],
    }
    const temporaryShift = {
      ...baseShift,
      id: 'shift-temp',
      name: 'Temporary shift',
      workStartTime: '10:00',
      workEndTime: '19:00',
    }
    const assignmentItems = [
      {
        assignment: {
          id: 'assignment-base',
          userId: 'user-temp',
          shiftId: 'shift-base',
          startDate: '2026-06-15',
          endDate: '2026-06-20',
          isActive: true,
          slotIndex: 0,
          publishStatus: 'published',
          assignmentKind: 'regular',
        },
        shift: baseShift,
      },
      {
        assignment: {
          id: 'assignment-draft',
          userId: 'user-draft',
          shiftId: 'shift-base',
          startDate: '2026-06-15',
          endDate: null,
          isActive: true,
          slotIndex: 0,
          publishStatus: 'draft',
          assignmentKind: 'regular',
        },
        shift: baseShift,
      },
      {
        assignment: {
          id: 'assignment-existing-temp',
          userId: 'user-temp',
          shiftId: 'shift-temp',
          startDate: '2026-06-16',
          endDate: '2026-06-16',
          isActive: true,
          slotIndex: 0,
          publishStatus: 'published',
          assignmentKind: 'temporary',
          temporaryMode: 'replace',
          temporaryReplacesKind: 'shift',
          temporaryReplacesAssignmentId: 'assignment-base',
          temporaryReason: 'existing coverage',
        },
        shift: temporaryShift,
      },
    ]
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = String(init?.method || 'GET').toUpperCase()
      if (url.includes('/api/attendance/shifts')) {
        return jsonResponse(200, { ok: true, data: { items: [baseShift, temporaryShift] } })
      }
      if (url === '/api/attendance/schedule-drafts/assignments' && method === 'POST') {
        draftBodies.push(JSON.parse(String(init?.body || '{}')))
        return jsonResponse(201, {
          ok: true,
          data: {
            assignment: {
              id: 'assignment-temp-draft',
              userId: 'user-temp',
              shiftId: 'shift-temp',
              startDate: '2026-06-16',
              endDate: '2026-06-16',
              isActive: true,
              slotIndex: 0,
              publishStatus: 'draft',
              assignmentKind: 'temporary',
              temporaryMode: 'replace',
              temporaryReplacesKind: 'shift',
              temporaryReplacesAssignmentId: 'assignment-base',
              temporaryReason: 'one-day coverage',
            },
          },
        })
      }
      if (url === '/api/attendance/assignments' && method === 'POST') {
        return jsonResponse(500, { ok: false, error: { code: 'UNEXPECTED_IMMEDIATE_SAVE', message: 'temporary draft should not call immediate save' } })
      }
      if (url.includes('/api/attendance/comprehensive-hours/preview')) {
        return jsonResponse(500, { ok: false, error: { code: 'UNEXPECTED_PREVIEW', message: 'temporary draft should not preview' } })
      }
      if (url.includes('/api/attendance/assignments')) {
        return jsonResponse(200, { ok: true, data: { items: assignmentItems } })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)

    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-assignments"]')!.click()
    await flushUi(2)
    const section = container!.querySelector<HTMLElement>('#attendance-admin-assignments')!
    const replacementSelect = section.querySelector<HTMLSelectElement>('#attendance-temporary-shift-replacement-assignment')!
    expect(replacementSelect).toBeTruthy()
    expect(Array.from(replacementSelect.options).map(option => option.value)).toEqual(['', 'assignment-base'])
    expect(section.querySelector('[data-attendance-assignment-temporary-marker]')?.textContent).toContain('Temporary')

    replacementSelect.value = 'assignment-base'
    replacementSelect.dispatchEvent(new Event('change', { bubbles: true }))
    const shiftSelect = section.querySelector<HTMLSelectElement>('#attendance-temporary-shift-replacement-shift')!
    shiftSelect.value = 'shift-temp'
    shiftSelect.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(section, '#attendance-temporary-shift-work-date', '2026-06-16')
    setInput(section, '#attendance-temporary-shift-reason', 'one-day coverage')
    await flushUi(2)

    section.querySelector<HTMLButtonElement>('[data-attendance-temporary-shift-save-draft]')!.click()
    await flushUi(8)

    expect(draftBodies).toEqual([
      {
        userId: 'user-temp',
        shiftId: 'shift-temp',
        startDate: '2026-06-16',
        endDate: '2026-06-16',
        isActive: true,
        slotIndex: 0,
        assignmentKind: 'temporary',
        temporaryMode: 'replace',
        temporaryReplacesKind: 'shift',
        temporaryReplacesAssignmentId: 'assignment-base',
        temporaryReason: 'one-day coverage',
      },
    ])
    expect(vi.mocked(apiFetch).mock.calls.some(([input]) =>
      String(input).includes('/api/attendance/comprehensive-hours/preview')
    )).toBe(false)
    expect(vi.mocked(apiFetch).mock.calls.some(([input, init]) =>
      String(input) === '/api/attendance/assignments' && init?.method === 'POST'
    )).toBe(false)
    expect(container!.textContent).toContain('Temporary shift draft saved.')
  })

  it('does not post a temporary shift draft outside the replaced assignment date range', async () => {
    const draftBodies: unknown[] = []
    const baseShift = {
      id: 'shift-base',
      name: 'Base shift',
      timezone: 'UTC',
      workStartTime: '09:00',
      workEndTime: '18:00',
      isOvernight: false,
      lateGraceMinutes: 10,
      earlyGraceMinutes: 10,
      roundingMinutes: 5,
      workingDays: [1, 2, 3, 4, 5],
    }
    const temporaryShift = {
      ...baseShift,
      id: 'shift-temp',
      name: 'Temporary shift',
      workStartTime: '10:00',
      workEndTime: '19:00',
    }
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = String(init?.method || 'GET').toUpperCase()
      if (url.includes('/api/attendance/shifts')) {
        return jsonResponse(200, { ok: true, data: { items: [baseShift, temporaryShift] } })
      }
      if (url === '/api/attendance/schedule-drafts/assignments' && method === 'POST') {
        draftBodies.push(JSON.parse(String(init?.body || '{}')))
        return jsonResponse(500, { ok: false, error: { code: 'UNEXPECTED_POST', message: 'out-of-range work date should not post' } })
      }
      if (url.includes('/api/attendance/assignments')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                assignment: {
                  id: 'assignment-base',
                  userId: 'user-temp',
                  shiftId: 'shift-base',
                  startDate: '2026-06-15',
                  endDate: '2026-06-20',
                  isActive: true,
                  slotIndex: 0,
                  publishStatus: 'published',
                  assignmentKind: 'regular',
                },
                shift: baseShift,
              },
            ],
          },
        })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(8)

    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-assignments"]')!.click()
    await flushUi(2)
    const section = container!.querySelector<HTMLElement>('#attendance-admin-assignments')!
    const workDateInput = section.querySelector<HTMLInputElement>('#attendance-temporary-shift-work-date')!
    expect(workDateInput.min).toBe('2026-06-15')
    expect(workDateInput.max).toBe('2026-06-20')
    const shiftSelect = section.querySelector<HTMLSelectElement>('#attendance-temporary-shift-replacement-shift')!
    shiftSelect.value = 'shift-temp'
    shiftSelect.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(section, '#attendance-temporary-shift-work-date', '2026-06-21')
    await flushUi(2)

    section.querySelector<HTMLButtonElement>('[data-attendance-temporary-shift-save-draft]')!.click()
    await flushUi(4)

    expect(draftBodies).toEqual([])
    expect(container!.textContent).toContain('Work date must fall within the selected assignment range')
  })

  it('publishes selected direct and rotation schedule drafts with an exact request body', async () => {
    const publicationBodies: unknown[] = []
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = String(init?.method || 'GET').toUpperCase()
      if (url.includes('/api/attendance/shifts')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              { id: 'shift-pub', name: 'Publish shift', timezone: 'UTC', workStartTime: '09:00', workEndTime: '18:00', isOvernight: false, lateGraceMinutes: 10, earlyGraceMinutes: 10, roundingMinutes: 5, workingDays: [1, 2, 3, 4, 5] },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/rotation-rules')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              { id: 'rotation-pub', name: 'Publish rotation', timezone: 'UTC', shiftSequence: ['shift-pub'], isActive: true },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/rotation-assignments')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                assignment: {
                  id: 'rotation-draft',
                  userId: 'rotation-user',
                  rotationRuleId: 'rotation-pub',
                  startDate: '2026-06-12',
                  endDate: null,
                  isActive: true,
                  publishStatus: 'draft',
                },
                rotation: { id: 'rotation-pub', name: 'Publish rotation', timezone: 'UTC', shiftSequence: ['shift-pub'], isActive: true },
              },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/assignments')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                assignment: {
                  id: 'assignment-draft',
                  userId: 'shift-user',
                  shiftId: 'shift-pub',
                  startDate: '2026-06-12',
                  endDate: null,
                  isActive: true,
                  publishStatus: 'draft',
                },
                shift: { id: 'shift-pub', name: 'Publish shift', timezone: 'UTC', workStartTime: '09:00', workEndTime: '18:00', isOvernight: false, lateGraceMinutes: 10, earlyGraceMinutes: 10, roundingMinutes: 5, workingDays: [1, 2, 3, 4, 5] },
              },
            ],
          },
        })
      }
      if (url === '/api/attendance/schedule-publications' && method === 'POST') {
        publicationBodies.push(JSON.parse(String(init?.body || '{}')))
        return jsonResponse(200, {
          ok: true,
          data: {
            publishBatchId: 'batch-1',
            totalPublished: 2,
            assignments: [],
            rotationAssignments: [],
          },
        })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(10)

    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-assignments"]')!.click()
    await flushUi(2)
    const assignmentSection = container!.querySelector<HTMLElement>('#attendance-admin-assignments')!
    assignmentSection.querySelector<HTMLInputElement>('[data-attendance-assignment-draft-select]')!.click()
    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-rotation-assignments"]')!.click()
    await flushUi(2)
    const rotationSection = container!.querySelector<HTMLElement>('#attendance-admin-rotation-assignments')!
    rotationSection.querySelector<HTMLInputElement>('[data-attendance-rotation-assignment-draft-select]')!.click()
    container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-assignments"]')!.click()
    await flushUi(2)
    assignmentSection.querySelector<HTMLButtonElement>('[data-attendance-schedule-publication-publish]')!.click()
    await flushUi(8)

    expect(publicationBodies).toEqual([
      {
        preflightOnly: false,
        assignmentIds: ['assignment-draft'],
        rotationAssignmentIds: ['rotation-draft'],
      },
    ])
    expect(container!.textContent).toContain('Published 2 schedule drafts.')
  })

  it('runs a weak comprehensive-hours advisory before saving rotation assignments without blocking save', async () => {
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/rotation-rules')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'rot-1',
                name: 'Two shift',
                timezone: 'UTC',
                shiftSequence: ['shift-a', 'shift-b'],
                isActive: true,
              },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/comprehensive-hours/preview')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            readOnly: true,
            period: { type: 'custom_range', from: '2026-05-01', to: '2026-05-10' },
            metric: 'planned',
            enforcement: 'warn',
            capMinutes: 9600,
            scope: { userIds: ['user-7'] },
            aggregate: {
              users: 1,
              ok: 0,
              warning: 1,
              violation: 0,
              totalMinutes: 9500,
              totalExcessMinutes: 0,
              totalRemainingMinutes: 100,
              status: 'warning',
            },
            rows: [
              {
                userId: 'user-7',
                minutes: 9500,
                plannedMinutes: 9500,
                capMinutes: 9600,
                remainingMinutes: 100,
                excessMinutes: 0,
                status: 'warning',
                source: 'effective_calendar',
              },
            ],
            degraded: false,
          },
        })
      }
      if (url === '/api/attendance/rotation-assignments' && init?.method === 'POST') {
        return jsonResponse(200, { ok: true })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi()

    const section = container!.querySelector<HTMLElement>('#attendance-admin-rotation-assignments')
    expect(section).toBeTruthy()
    selectUserPicker(section!, '#attendance-rotation-user', 'user-7')
    const rotationSelect = section!.querySelector<HTMLSelectElement>('#attendance-rotation-rule')
    expect(rotationSelect).toBeTruthy()
    rotationSelect!.value = 'rot-1'
    rotationSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(section!, '#attendance-rotation-start', '2026-05-01')
    setInput(section!, '#attendance-rotation-end', '2026-05-10')
    await flushUi(2)

    const createButton = Array.from(section!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Create assignment'))
    expect(createButton).toBeTruthy()
    createButton!.click()
    await flushUi(8)

    const previewCallIndex = vi.mocked(apiFetch).mock.calls.findIndex(([input]) =>
      String(input).includes('/api/attendance/comprehensive-hours/preview')
    )
    const saveCallIndex = vi.mocked(apiFetch).mock.calls.findIndex(([input, init]) =>
      String(input) === '/api/attendance/rotation-assignments' && init?.method === 'POST'
    )
    expect(previewCallIndex).toBeGreaterThanOrEqual(0)
    expect(saveCallIndex).toBeGreaterThan(previewCallIndex)
    const previewBody = JSON.parse(String(vi.mocked(apiFetch).mock.calls[previewCallIndex]![1]!.body))
    expect(previewBody).toMatchObject({
      policyDraft: { capHours: 160, enforcement: 'warn' },
      scope: { userId: 'user-7' },
      period: { type: 'custom_range', from: '2026-05-01', to: '2026-05-10' },
      metric: 'planned',
    })
    expect(previewBody).not.toHaveProperty('allUsers')
    expect(section!.querySelector('[data-attendance-comprehensive-hours-assignment-advisory="rotation"]')?.textContent)
      .toContain('Saving is still allowed')
    await vi.waitFor(() => expect(container!.textContent?.includes('Rotation assignment created.')).toBe(true), { timeout: 1000 })
  })

  it('keeps shift assignment save available when the weak comprehensive-hours advisory preview fails', async () => {
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/shifts')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'shift-a',
                name: 'Day shift',
                timezone: 'UTC',
                workStartTime: '09:00',
                workEndTime: '18:00',
                isOvernight: false,
                lateGraceMinutes: 10,
                earlyGraceMinutes: 10,
                roundingMinutes: 5,
                workingDays: [1, 2, 3, 4, 5],
              },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/comprehensive-hours/preview')) {
        return jsonResponse(503, {
          ok: false,
          error: { code: 'DB_NOT_READY', message: 'schema not ready' },
        })
      }
      if (url === '/api/attendance/assignments' && init?.method === 'POST') {
        return jsonResponse(200, { ok: true })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi()

    const section = container!.querySelector<HTMLElement>('#attendance-admin-assignments')
    expect(section).toBeTruthy()
    selectUserPicker(section!, '#attendance-assignment-user-id', 'user-9')
    const shiftSelect = section!.querySelector<HTMLSelectElement>('#attendance-assignment-shift-id')
    expect(shiftSelect).toBeTruthy()
    shiftSelect!.value = 'shift-a'
    shiftSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(section!, '#attendance-assignment-start-date', '2026-05-01')
    setInput(section!, '#attendance-assignment-end-date', '2026-05-10')
    await flushUi(2)

    const createButton = Array.from(section!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Create assignment'))
    expect(createButton).toBeTruthy()
    createButton!.click()
    await flushUi(8)

    expect(vi.mocked(apiFetch).mock.calls.some(([input, init]) =>
      String(input) === '/api/attendance/assignments' && init?.method === 'POST'
    )).toBe(true)
    expect(section!.querySelector('[data-attendance-comprehensive-hours-assignment-advisory="shift"]')?.textContent)
      .toContain('saving is still allowed')
    await vi.waitFor(() => expect(container!.textContent?.includes('Assignment created.')).toBe(true), { timeout: 1000 })
  })

  it('PR5 strong-control blocks shift assignment save when preview returns violation', async () => {
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/shifts')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'shift-a',
                name: 'Day shift',
                timezone: 'UTC',
                workStartTime: '09:00',
                workEndTime: '18:00',
                isOvernight: false,
                lateGraceMinutes: 10,
                earlyGraceMinutes: 10,
                roundingMinutes: 5,
                workingDays: [1, 2, 3, 4, 5],
              },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/comprehensive-hours/preview')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            readOnly: true,
            period: { type: 'custom_range', from: '2026-05-01', to: '2026-05-10' },
            metric: 'planned',
            enforcement: 'block',
            capMinutes: 9600,
            scope: { userIds: ['user-9'] },
            aggregate: {
              users: 1,
              ok: 0,
              warning: 0,
              violation: 1,
              totalMinutes: 10200,
              totalExcessMinutes: 600,
              totalRemainingMinutes: 0,
              status: 'violation',
            },
            rows: [
              {
                userId: 'user-9',
                minutes: 10200,
                plannedMinutes: 10200,
                capMinutes: 9600,
                remainingMinutes: 0,
                excessMinutes: 600,
                status: 'violation',
                source: 'effective_calendar',
              },
            ],
            degraded: false,
          },
        })
      }
      if (url === '/api/attendance/assignments' && init?.method === 'POST') {
        return jsonResponse(200, { ok: true })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi()

    const strongModeCheckbox = container!.querySelector<HTMLInputElement>('#attendance-comprehensive-hours-save-block-mode')
    expect(strongModeCheckbox).toBeTruthy()
    strongModeCheckbox!.checked = true
    strongModeCheckbox!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const section = container!.querySelector<HTMLElement>('#attendance-admin-assignments')
    expect(section).toBeTruthy()
    selectUserPicker(section!, '#attendance-assignment-user-id', 'user-9')
    const shiftSelect = section!.querySelector<HTMLSelectElement>('#attendance-assignment-shift-id')
    expect(shiftSelect).toBeTruthy()
    shiftSelect!.value = 'shift-a'
    shiftSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(section!, '#attendance-assignment-start-date', '2026-05-01')
    setInput(section!, '#attendance-assignment-end-date', '2026-05-10')
    await flushUi(2)

    const createButton = Array.from(section!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Create assignment'))
    expect(createButton).toBeTruthy()
    createButton!.click()
    await flushUi(8)

    const previewBody = JSON.parse(String(vi.mocked(apiFetch).mock.calls.find(([input]) =>
      String(input).includes('/api/attendance/comprehensive-hours/preview')
    )![1]!.body))
    expect(previewBody).toMatchObject({
      policyDraft: { capHours: 160, enforcement: 'block' },
      scope: { userId: 'user-9' },
      period: { type: 'custom_range', from: '2026-05-01', to: '2026-05-10' },
      metric: 'planned',
    })
    expect(previewBody).not.toHaveProperty('allUsers')

    const savePosted = vi.mocked(apiFetch).mock.calls.some(([input, init]) =>
      String(input) === '/api/attendance/assignments' && init?.method === 'POST'
    )
    expect(savePosted).toBe(false)
    expect(container!.textContent).not.toContain('Assignment created.')

    const advisory = section!.querySelector<HTMLElement>('[data-attendance-comprehensive-hours-assignment-advisory="shift"]')
    expect(advisory).toBeTruthy()
    expect(advisory!.dataset.attendanceComprehensiveHoursAssignmentAdvisoryKind).toBe('block')
    const advisoryText = advisory!.textContent || ''
    expect(advisoryText).toContain('strong-control')
    expect(advisoryText).toContain('save blocked')
    expect(advisoryText).not.toContain('cannot save')
    expect(advisoryText).not.toContain('policy enforced')
    expect(advisoryText).not.toContain('violation prevented')
    expect(advisoryText).not.toContain('禁止保存')
    expect(advisoryText).not.toContain('已强制策略')
    expect(advisoryText).not.toContain('已阻止违规')
  })

  it('PR5 strong-control allows shift assignment save when preview returns warning', async () => {
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/shifts')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'shift-a',
                name: 'Day shift',
                timezone: 'UTC',
                workStartTime: '09:00',
                workEndTime: '18:00',
                isOvernight: false,
                lateGraceMinutes: 10,
                earlyGraceMinutes: 10,
                roundingMinutes: 5,
                workingDays: [1, 2, 3, 4, 5],
              },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/comprehensive-hours/preview')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            readOnly: true,
            period: { type: 'custom_range', from: '2026-05-01', to: '2026-05-10' },
            metric: 'planned',
            enforcement: 'block',
            capMinutes: 9600,
            scope: { userIds: ['user-9'] },
            aggregate: {
              users: 1,
              ok: 0,
              warning: 1,
              violation: 0,
              totalMinutes: 9500,
              totalExcessMinutes: 0,
              totalRemainingMinutes: 100,
              status: 'warning',
            },
            rows: [
              {
                userId: 'user-9',
                minutes: 9500,
                plannedMinutes: 9500,
                capMinutes: 9600,
                remainingMinutes: 100,
                excessMinutes: 0,
                status: 'warning',
                source: 'effective_calendar',
              },
            ],
            degraded: false,
          },
        })
      }
      if (url === '/api/attendance/assignments' && init?.method === 'POST') {
        return jsonResponse(200, { ok: true })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi()

    const strongModeCheckbox = container!.querySelector<HTMLInputElement>('#attendance-comprehensive-hours-save-block-mode')
    expect(strongModeCheckbox).toBeTruthy()
    strongModeCheckbox!.checked = true
    strongModeCheckbox!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const section = container!.querySelector<HTMLElement>('#attendance-admin-assignments')
    expect(section).toBeTruthy()
    selectUserPicker(section!, '#attendance-assignment-user-id', 'user-9')
    const shiftSelect = section!.querySelector<HTMLSelectElement>('#attendance-assignment-shift-id')
    shiftSelect!.value = 'shift-a'
    shiftSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(section!, '#attendance-assignment-start-date', '2026-05-01')
    setInput(section!, '#attendance-assignment-end-date', '2026-05-10')
    await flushUi(2)

    const createButton = Array.from(section!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Create assignment'))
    expect(createButton).toBeTruthy()
    createButton!.click()
    await flushUi(8)

    const previewBody = JSON.parse(String(vi.mocked(apiFetch).mock.calls.find(([input]) =>
      String(input).includes('/api/attendance/comprehensive-hours/preview')
    )![1]!.body))
    expect(previewBody.policyDraft.enforcement).toBe('block')

    const savePosted = vi.mocked(apiFetch).mock.calls.some(([input, init]) =>
      String(input) === '/api/attendance/assignments' && init?.method === 'POST'
    )
    expect(savePosted).toBe(true)
    await vi.waitFor(() => expect(container!.textContent?.includes('Assignment created.')).toBe(true), { timeout: 1000 })

    const advisory = section!.querySelector<HTMLElement>('[data-attendance-comprehensive-hours-assignment-advisory="shift"]')
    expect(advisory?.dataset.attendanceComprehensiveHoursAssignmentAdvisoryKind).toBe('warn')
    expect(advisory?.textContent).toContain('Saving is still allowed')
  })

  it('PR5 strong-control allows shift assignment save when preview returns ok', async () => {
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/shifts')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'shift-a',
                name: 'Day shift',
                timezone: 'UTC',
                workStartTime: '09:00',
                workEndTime: '18:00',
                isOvernight: false,
                lateGraceMinutes: 10,
                earlyGraceMinutes: 10,
                roundingMinutes: 5,
                workingDays: [1, 2, 3, 4, 5],
              },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/comprehensive-hours/preview')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            readOnly: true,
            period: { type: 'custom_range', from: '2026-05-01', to: '2026-05-10' },
            metric: 'planned',
            enforcement: 'block',
            capMinutes: 9600,
            scope: { userIds: ['user-9'] },
            aggregate: {
              users: 1,
              ok: 1,
              warning: 0,
              violation: 0,
              totalMinutes: 5000,
              totalExcessMinutes: 0,
              totalRemainingMinutes: 4600,
              status: 'ok',
            },
            rows: [
              {
                userId: 'user-9',
                minutes: 5000,
                plannedMinutes: 5000,
                capMinutes: 9600,
                remainingMinutes: 4600,
                excessMinutes: 0,
                status: 'ok',
                source: 'effective_calendar',
              },
            ],
            degraded: false,
          },
        })
      }
      if (url === '/api/attendance/assignments' && init?.method === 'POST') {
        return jsonResponse(200, { ok: true })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi()

    const strongModeCheckbox = container!.querySelector<HTMLInputElement>('#attendance-comprehensive-hours-save-block-mode')
    strongModeCheckbox!.checked = true
    strongModeCheckbox!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const section = container!.querySelector<HTMLElement>('#attendance-admin-assignments')
    selectUserPicker(section!, '#attendance-assignment-user-id', 'user-9')
    const shiftSelect = section!.querySelector<HTMLSelectElement>('#attendance-assignment-shift-id')
    shiftSelect!.value = 'shift-a'
    shiftSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(section!, '#attendance-assignment-start-date', '2026-05-01')
    setInput(section!, '#attendance-assignment-end-date', '2026-05-10')
    await flushUi(2)

    const createButton = Array.from(section!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Create assignment'))
    createButton!.click()
    await flushUi(8)

    expect(vi.mocked(apiFetch).mock.calls.some(([input, init]) =>
      String(input) === '/api/attendance/assignments' && init?.method === 'POST'
    )).toBe(true)
    await vi.waitFor(() => expect(container!.textContent?.includes('Assignment created.')).toBe(true), { timeout: 1000 })

    const advisory = section!.querySelector<HTMLElement>('[data-attendance-comprehensive-hours-assignment-advisory="shift"]')
    expect(advisory?.textContent || '').toBe('')
  })

  it('PR5 strong-control allows shift assignment save when preview fails with 503', async () => {
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/shifts')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'shift-a',
                name: 'Day shift',
                timezone: 'UTC',
                workStartTime: '09:00',
                workEndTime: '18:00',
                isOvernight: false,
                lateGraceMinutes: 10,
                earlyGraceMinutes: 10,
                roundingMinutes: 5,
                workingDays: [1, 2, 3, 4, 5],
              },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/comprehensive-hours/preview')) {
        return jsonResponse(503, {
          ok: false,
          error: { code: 'DB_NOT_READY', message: 'schema not ready' },
        })
      }
      if (url === '/api/attendance/assignments' && init?.method === 'POST') {
        return jsonResponse(200, { ok: true })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi()

    const strongModeCheckbox = container!.querySelector<HTMLInputElement>('#attendance-comprehensive-hours-save-block-mode')
    strongModeCheckbox!.checked = true
    strongModeCheckbox!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const section = container!.querySelector<HTMLElement>('#attendance-admin-assignments')
    selectUserPicker(section!, '#attendance-assignment-user-id', 'user-9')
    const shiftSelect = section!.querySelector<HTMLSelectElement>('#attendance-assignment-shift-id')
    shiftSelect!.value = 'shift-a'
    shiftSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(section!, '#attendance-assignment-start-date', '2026-05-01')
    setInput(section!, '#attendance-assignment-end-date', '2026-05-10')
    await flushUi(2)

    const createButton = Array.from(section!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Create assignment'))
    createButton!.click()
    await flushUi(8)

    expect(vi.mocked(apiFetch).mock.calls.some(([input, init]) =>
      String(input) === '/api/attendance/assignments' && init?.method === 'POST'
    )).toBe(true)
    await vi.waitFor(() => expect(container!.textContent?.includes('Assignment created.')).toBe(true), { timeout: 1000 })

    const advisory = section!.querySelector<HTMLElement>('[data-attendance-comprehensive-hours-assignment-advisory="shift"]')
    expect(advisory?.dataset.attendanceComprehensiveHoursAssignmentAdvisoryKind).toBe('error')
    expect(advisory?.textContent).toContain('saving is still allowed')
  })

  it('PR5 strong-control blocks rotation assignment save when preview returns violation', async () => {
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/rotation-rules')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'rot-1',
                name: 'Two shift',
                timezone: 'UTC',
                shiftSequence: ['shift-a', 'shift-b'],
                isActive: true,
              },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/comprehensive-hours/preview')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            readOnly: true,
            period: { type: 'custom_range', from: '2026-05-01', to: '2026-05-10' },
            metric: 'planned',
            enforcement: 'block',
            capMinutes: 9600,
            scope: { userIds: ['user-7'] },
            aggregate: {
              users: 1,
              ok: 0,
              warning: 0,
              violation: 1,
              totalMinutes: 10500,
              totalExcessMinutes: 900,
              totalRemainingMinutes: 0,
              status: 'violation',
            },
            rows: [
              {
                userId: 'user-7',
                minutes: 10500,
                plannedMinutes: 10500,
                capMinutes: 9600,
                remainingMinutes: 0,
                excessMinutes: 900,
                status: 'violation',
                source: 'effective_calendar',
              },
            ],
            degraded: false,
          },
        })
      }
      if (url === '/api/attendance/rotation-assignments' && init?.method === 'POST') {
        return jsonResponse(200, { ok: true })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi()

    const strongModeCheckbox = container!.querySelector<HTMLInputElement>('#attendance-comprehensive-hours-save-block-mode')
    strongModeCheckbox!.checked = true
    strongModeCheckbox!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const section = container!.querySelector<HTMLElement>('#attendance-admin-rotation-assignments')
    expect(section).toBeTruthy()
    selectUserPicker(section!, '#attendance-rotation-user', 'user-7')
    const rotationSelect = section!.querySelector<HTMLSelectElement>('#attendance-rotation-rule')
    rotationSelect!.value = 'rot-1'
    rotationSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(section!, '#attendance-rotation-start', '2026-05-01')
    setInput(section!, '#attendance-rotation-end', '2026-05-10')
    await flushUi(2)

    const createButton = Array.from(section!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Create assignment'))
    createButton!.click()
    await flushUi(8)

    const previewBody = JSON.parse(String(vi.mocked(apiFetch).mock.calls.find(([input]) =>
      String(input).includes('/api/attendance/comprehensive-hours/preview')
    )![1]!.body))
    expect(previewBody).toMatchObject({
      policyDraft: { capHours: 160, enforcement: 'block' },
      scope: { userId: 'user-7' },
      period: { type: 'custom_range', from: '2026-05-01', to: '2026-05-10' },
      metric: 'planned',
    })
    expect(previewBody).not.toHaveProperty('allUsers')

    expect(vi.mocked(apiFetch).mock.calls.some(([input, init]) =>
      String(input) === '/api/attendance/rotation-assignments' && init?.method === 'POST'
    )).toBe(false)
    expect(container!.textContent).not.toContain('Rotation assignment created.')

    const advisory = section!.querySelector<HTMLElement>('[data-attendance-comprehensive-hours-assignment-advisory="rotation"]')
    expect(advisory?.dataset.attendanceComprehensiveHoursAssignmentAdvisoryKind).toBe('block')
    expect(advisory?.textContent).toContain('strong-control')
    expect(advisory?.textContent).toContain('save blocked')
  })

  it('PR5 strong-control does NOT block shift assignment save when preview is degraded even if status is violation', async () => {
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/shifts')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'shift-a',
                name: 'Day shift',
                timezone: 'UTC',
                workStartTime: '09:00',
                workEndTime: '18:00',
                isOvernight: false,
                lateGraceMinutes: 10,
                earlyGraceMinutes: 10,
                roundingMinutes: 5,
                workingDays: [1, 2, 3, 4, 5],
              },
            ],
          },
        })
      }
      if (url.includes('/api/attendance/comprehensive-hours/preview')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            readOnly: true,
            period: { type: 'custom_range', from: '2026-05-01', to: '2026-05-10' },
            metric: 'planned',
            enforcement: 'block',
            capMinutes: 9600,
            scope: { userIds: ['user-9'] },
            aggregate: {
              users: 1,
              ok: 0,
              warning: 0,
              violation: 1,
              totalMinutes: 10200,
              totalExcessMinutes: 600,
              totalRemainingMinutes: 0,
              status: 'violation',
            },
            rows: [
              {
                userId: 'user-9',
                minutes: 10200,
                plannedMinutes: 10200,
                capMinutes: 9600,
                remainingMinutes: 0,
                excessMinutes: 600,
                status: 'violation',
                source: 'effective_calendar',
              },
            ],
            degraded: true,
          },
        })
      }
      if (url === '/api/attendance/assignments' && init?.method === 'POST') {
        return jsonResponse(200, { ok: true })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi()

    const strongModeCheckbox = container!.querySelector<HTMLInputElement>('#attendance-comprehensive-hours-save-block-mode')
    strongModeCheckbox!.checked = true
    strongModeCheckbox!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const section = container!.querySelector<HTMLElement>('#attendance-admin-assignments')
    selectUserPicker(section!, '#attendance-assignment-user-id', 'user-9')
    const shiftSelect = section!.querySelector<HTMLSelectElement>('#attendance-assignment-shift-id')
    shiftSelect!.value = 'shift-a'
    shiftSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(section!, '#attendance-assignment-start-date', '2026-05-01')
    setInput(section!, '#attendance-assignment-end-date', '2026-05-10')
    await flushUi(2)

    const createButton = Array.from(section!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Create assignment'))
    createButton!.click()
    await flushUi(8)

    expect(vi.mocked(apiFetch).mock.calls.some(([input, init]) =>
      String(input) === '/api/attendance/assignments' && init?.method === 'POST'
    )).toBe(true)
    await vi.waitFor(() => expect(container!.textContent?.includes('Assignment created.')).toBe(true), { timeout: 1000 })

    const advisory = section!.querySelector<HTMLElement>('[data-attendance-comprehensive-hours-assignment-advisory="shift"]')
    expect(advisory?.dataset.attendanceComprehensiveHoursAssignmentAdvisoryKind).toBe('warn')
    const advisoryText = advisory?.textContent || ''
    expect(advisoryText).toContain('degraded')
    expect(advisoryText).toContain('saving is still allowed')
    expect(advisoryText).not.toContain('save blocked')
  })

  it('PR5 inactive shift assignment skips the preview call in both modes', async () => {
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/shifts')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              {
                id: 'shift-a',
                name: 'Day shift',
                timezone: 'UTC',
                workStartTime: '09:00',
                workEndTime: '18:00',
                isOvernight: false,
                lateGraceMinutes: 10,
                earlyGraceMinutes: 10,
                roundingMinutes: 5,
                workingDays: [1, 2, 3, 4, 5],
              },
            ],
          },
        })
      }
      if (url === '/api/attendance/assignments' && init?.method === 'POST') {
        return jsonResponse(200, { ok: true })
      }
      return emptyAttendanceResponse()
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi()

    const strongModeCheckbox = container!.querySelector<HTMLInputElement>('#attendance-comprehensive-hours-save-block-mode')
    strongModeCheckbox!.checked = true
    strongModeCheckbox!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const section = container!.querySelector<HTMLElement>('#attendance-admin-assignments')
    selectUserPicker(section!, '#attendance-assignment-user-id', 'user-9')
    const shiftSelect = section!.querySelector<HTMLSelectElement>('#attendance-assignment-shift-id')
    shiftSelect!.value = 'shift-a'
    shiftSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    setInput(section!, '#attendance-assignment-start-date', '2026-05-01')
    setInput(section!, '#attendance-assignment-end-date', '2026-05-10')

    const activeCheckbox = section!.querySelector<HTMLInputElement>('#attendance-assignment-active')
    expect(activeCheckbox).toBeTruthy()
    activeCheckbox!.checked = false
    activeCheckbox!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const createButton = Array.from(section!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Create assignment'))
    createButton!.click()
    await flushUi(8)

    const previewCalled = vi.mocked(apiFetch).mock.calls.some(([input]) =>
      String(input).includes('/api/attendance/comprehensive-hours/preview')
    )
    expect(previewCalled).toBe(false)

    expect(vi.mocked(apiFetch).mock.calls.some(([input, init]) =>
      String(input) === '/api/attendance/assignments' && init?.method === 'POST'
    )).toBe(true)
    expect(container!.textContent).toContain('Assignment created.')

    const advisory = section!.querySelector<HTMLElement>('[data-attendance-comprehensive-hours-assignment-advisory="shift"]')
    expect(advisory?.textContent || '').toBe('')
  })

  it('restores the run21 holiday calendar, rule builder, and import template guidance', async () => {
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi()

    const holidayNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-holidays"]')
    const ruleSetNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-rule-sets"]')
    const importNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-import"]')
    expect(holidayNav).toBeTruthy()
    expect(ruleSetNav).toBeTruthy()
    expect(importNav).toBeTruthy()

    holidayNav!.click()
    await flushUi(2)
    expect(container!.textContent).toContain('Holiday management now follows a month calendar.')
    expect(container!.textContent).toContain('Selected date')

    ruleSetNav!.click()
    await flushUi(2)
    expect(container!.textContent).toContain('Structured rule builder')
    expect(container!.textContent).toContain('engine.templates[].rules[]')
    expect(container!.textContent).toContain('Apply builder to JSON')
    expect(container!.textContent).toContain('Draft preview')
    expect(container!.textContent).toContain('Sample event builder')
    expect(container!.querySelector('.attendance__rule-set-workbench')).toBeTruthy()
    expect(container!.querySelector('.attendance__rule-set-basics')).toBeTruthy()
    expect(container!.querySelector('.attendance__rule-builder-shell')).toBeTruthy()
    expect(container!.querySelector('.attendance__rule-set-advanced')).toBeTruthy()

    const previewButton = Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Preview rule set'))
    expect(previewButton).toBeTruthy()
    previewButton!.click()
    await flushUi(4)

    expect(container!.textContent).toContain('Rows affected')
    expect(container!.textContent).toContain('Raise late grace')
    expect(container!.textContent).toContain('Selected preview row')
    expect(container!.textContent).toContain('Source payload')

    importNav!.click()
    await flushUi(2)
    const importSection = container!.querySelector<HTMLElement>('[data-admin-section="attendance-admin-import"]')
    expect(importSection).toBeTruthy()
    const buttons = Array.from(importSection!.querySelectorAll<HTMLButtonElement>('button'))
    const loadTemplateButton = buttons.find(button => button.textContent?.includes('Load template'))
    expect(loadTemplateButton).toBeTruthy()
    loadTemplateButton!.click()
    await flushUi(2)

    const mappingProfileSelect = container!.querySelector<HTMLSelectElement>('#attendance-import-profile')
    expect(mappingProfileSelect).toBeTruthy()
    await vi.waitFor(() => expect(Array.from(mappingProfileSelect!.options).some(option => option.value === 'default-profile')).toBe(true), { timeout: 1000 })
    mappingProfileSelect!.value = 'default-profile'
    mappingProfileSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    expect(container!.textContent).toContain('Template guide')
    expect(container!.textContent).toContain('Field meanings')
    expect(container!.textContent).toContain('Selected mapping profile')
    expect(container!.textContent).toContain('Single-user quick start')
    expect(container!.textContent).toContain('Suggested CSV header')
    expect(container!.textContent).toContain('日期,上班1打卡时间,下班1打卡时间')
  })

  it('restores template version details and import batch diagnostics from the split admin sections', async () => {
    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi()

    const templateLibraryNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-rule-template-library"]')
    expect(templateLibraryNav).toBeTruthy()
    templateLibraryNav!.click()
    await flushUi(2)

    const templateSection = container!.querySelector<HTMLElement>('[data-admin-section="attendance-admin-rule-template-library"]')
    expect(templateSection).toBeTruthy()
    const viewVersionButton = Array.from(templateSection!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.trim() === 'View')
    expect(viewVersionButton).toBeTruthy()
    viewVersionButton!.click()
    await flushUi(2)

    await vi.waitFor(() => expect(container!.textContent?.includes('Selected version')).toBe(true), { timeout: 1000 })
    expect(container!.textContent).toContain('ops-admin')
    expect(container!.textContent).toContain('Night Shift')

    const dataPayrollHeader = Array.from(container!.querySelectorAll<HTMLButtonElement>('.attendance__admin-nav-group-header'))
      .find(button => button.textContent?.includes('Data & Payroll'))
    expect(dataPayrollHeader).toBeTruthy()
    if (dataPayrollHeader!.getAttribute('aria-expanded') === 'false') {
      dataPayrollHeader!.click()
      await flushUi(2)
    }

    const importBatchesNav = container!.querySelector<HTMLButtonElement>('[data-admin-anchor="attendance-admin-import-batches"]')
    expect(importBatchesNav).toBeTruthy()
    importBatchesNav!.click()
    await flushUi(2)

    const importBatchesSection = container!.querySelector<HTMLElement>('[data-admin-section="attendance-admin-import-batches"]')
    expect(importBatchesSection).toBeTruthy()

    const viewItemsButton = Array.from(importBatchesSection!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('View items'))
    expect(viewItemsButton).toBeTruthy()
    viewItemsButton!.click()
    await flushUi(6)

    expect(importBatchesSection!.textContent).toContain('Rollback impact estimate')
    expect(importBatchesSection!.textContent).toContain('Retry guidance')
    expect(importBatchesSection!.textContent).toContain('Mapping viewer')
    expect(importBatchesSection!.textContent).toContain('Selected item detail')
    expect(importBatchesSection!.textContent).toContain('Engine: bulk')
  })

  it('default rule: a default-missing 503 does not add an outage hint', async () => {
    useLocale().setLocale('zh-CN')
    window.localStorage.setItem('tenantId', 'org-1')
    const defaultImpl = vi.mocked(apiFetch).getMockImplementation()
    const rule = {
      id: 'rule-org-1',
      orgId: 'org-1',
      name: 'Default',
      timezone: 'Asia/Shanghai',
      workStartTime: '09:00',
      workEndTime: '18:00',
      lateGraceMinutes: 10,
      earlyGraceMinutes: 10,
      roundingMinutes: 5,
      workingDays: [1, 2, 3, 4, 5],
      isDefault: true,
    }
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.startsWith('/api/attendance/rules/default')) {
        if (String(init?.method ?? 'GET').toUpperCase() === 'PUT') {
          return jsonResponse(503, { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_DEFAULT_MISSING' } })
        }
        return jsonResponse(200, { ok: true, data: rule })
      }
      if (!defaultImpl) return emptyAttendanceResponse()
      return defaultImpl(input, init)
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const section = container!.querySelector('#attendance-rule-timezone')!.closest<HTMLElement>('.attendance__admin-section')!
    const saveButton = Array.from(section.querySelectorAll<HTMLButtonElement>('button'))
      .find(candidate => (candidate.textContent || '').trim() === '保存规则')
    expect(saveButton).toBeTruthy()
    saveButton!.click()
    await flushUi(8)

    const status = container!.querySelector<HTMLElement>('.attendance__status-block--admin')!
    expect(status.textContent).toContain('已有考勤配置需要升级检查，暂时无法补建默认考勤规则。请管理员检查升级前置条件。')
    expect(status.textContent).not.toContain('服务可能正在预热或临时不可用，请稍后重试。')
    useLocale().setLocale('en')
  })

  it('default rule: a started-shift timezone refusal shows the fixed reason and retry hint', async () => {
    const previousLocale = useLocale().locale.value
    useLocale().setLocale('zh-CN')
    try {
      window.localStorage.setItem('tenantId', 'org-1')
      const defaultImpl = vi.mocked(apiFetch).getMockImplementation()
      const rule = {
        id: 'rule-org-1',
        orgId: 'org-1',
        name: 'Default',
        timezone: 'Asia/Shanghai',
        workStartTime: '09:00',
        workEndTime: '18:00',
        lateGraceMinutes: 10,
        earlyGraceMinutes: 10,
        roundingMinutes: 5,
        workingDays: [1, 2, 3, 4, 5],
        isDefault: true,
      }
      vi.mocked(apiFetch).mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : input.url
        if (url.startsWith('/api/attendance/rules/default')) {
          if (String(init?.method ?? 'GET').toUpperCase() === 'PUT') {
            return jsonResponse(409, { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_STARTED_CONTEXT_CONFLICT' } })
          }
          return jsonResponse(200, { ok: true, data: rule })
        }
        if (!defaultImpl) return emptyAttendanceResponse()
        return defaultImpl(input, init)
      })

      app = createAttendanceApp(AttendanceView, { mode: 'admin' })
      app.mount(container!)
      await flushUi(16)

      const section = container!.querySelector('#attendance-rule-timezone')!.closest<HTMLElement>('.attendance__admin-section')!
      const saveButton = Array.from(section.querySelectorAll<HTMLButtonElement>('button'))
        .find(candidate => (candidate.textContent || '').trim() === '保存规则')
      expect(saveButton).toBeTruthy()
      saveButton!.click()
      await flushUi(8)

      const status = container!.querySelector<HTMLElement>('.attendance__status-block--admin')
      expect(status).toBeTruthy()
      expect(status!.textContent).toContain('有员工的班次已经开始（按当前或修改后的设置计算），这项改动会影响这些班次，系统已拒绝保存，没有做任何修改。请在这些班次结束后再保存。')
      expect(status!.textContent).toContain('可在全部员工下班后（例如没有排班的夜间或周末）再保存。')
      expect(status!.querySelector('button')?.textContent?.trim()).toBe('重试保存规则')
      expect(status!.textContent).not.toContain('申请列表')
    } finally {
      useLocale().setLocale(previousLocale)
    }
  })

  it('default rule: without an organization hint a read rule is unconfirmed, and a successful save is the saved rule', async () => {
    // No tenantId: the page sends no ?orgId and the server picks the organization from the session.
    const defaultImpl = vi.mocked(apiFetch).getMockImplementation()
    const ruleBase = {
      name: 'Default',
      workStartTime: '09:00',
      workEndTime: '18:00',
      lateGraceMinutes: 10,
      earlyGraceMinutes: 10,
      roundingMinutes: 5,
      workingDays: [1, 2, 3, 4, 5],
      isDefault: true,
    }
    const ruleRequests: Array<{ method: string; url: string }> = []
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.startsWith('/api/attendance/rules/default')) {
        const method = String(init?.method ?? 'GET').toUpperCase()
        ruleRequests.push({ method, url })
        if (method === 'PUT') {
          return jsonResponse(200, { ok: true, data: { ...ruleBase, id: 'rule-org-a', orgId: 'org-a', timezone: 'Asia/Shanghai' } })
        }
        return jsonResponse(200, { ok: true, data: { ...ruleBase, id: 'rule-platform', orgId: 'default', timezone: 'Asia/Shanghai' } })
      }
      if (!defaultImpl) return emptyAttendanceResponse()
      return defaultImpl(input, init)
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const section = container!.querySelector('#attendance-rule-timezone')!.closest<HTMLElement>('.attendance__admin-section')!
    const line = () => section.querySelector<HTMLElement>('[data-attendance-default-rule-source]')!
    const firstGet = ruleRequests.find(request => request.method === 'GET')
    expect(firstGet).toBeTruthy()
    expect(firstGet!.url).not.toContain('orgId=')
    expect(line().dataset.source).toBe('unconfirmed')
    expect(line().textContent).not.toContain('Saved:')

    ;[...section.querySelectorAll('button')].find(candidate => (candidate.textContent || '').trim() === 'Save rule')!.click()
    await flushUi(8)
    expect(ruleRequests.some(request => request.method === 'PUT')).toBe(true)
    expect(line().dataset.source).toBe('stored')
    expect(line().textContent).toMatch(/^Saved: \+08:00/)
  })

  it('default rule: the timezone line says whether a default rule is saved, borrowed, or the built-in UTC fallback', async () => {
    window.localStorage.setItem('tenantId', 'org-1')
    const defaultImpl = vi.mocked(apiFetch).getMockImplementation()
    const ruleBase = {
      name: 'Default',
      workStartTime: '09:00',
      workEndTime: '18:00',
      lateGraceMinutes: 10,
      earlyGraceMinutes: 10,
      roundingMinutes: 5,
      workingDays: [1, 2, 3, 4, 5],
      isDefault: true,
    }
    // Shapes of GET /api/attendance/rules/default: the built-in rule has no id; the platform
    // default organization's rule carries that organization's id.
    let ruleGet: 'builtin' | 'borrowed' | 'fail' = 'builtin'
    let savePut: 'ok' | 'refuse' = 'ok'
    const ruleRequests: Array<{ method: string; url: string }> = []
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.startsWith('/api/attendance/rules/default')) {
        const method = String(init?.method ?? 'GET').toUpperCase()
        ruleRequests.push({ method, url })
        if (method === 'PUT') {
          if (savePut === 'refuse') {
            return jsonResponse(409, {
              ok: false,
              error: { code: 'ATTENDANCE_TIMEZONE_DEFAULT_RECOVERY_SOURCE_AMBIGUOUS', message: 'synthetic-sensitive-value' },
            })
          }
          return jsonResponse(200, { ok: true, data: { ...ruleBase, id: 'rule-org-1', orgId: 'org-1', timezone: 'Asia/Shanghai' } })
        }
        if (ruleGet === 'fail') return jsonResponse(500, { ok: false, error: { code: 'INTERNAL_ERROR', message: 'boom' } })
        if (ruleGet === 'borrowed') {
          return jsonResponse(200, { ok: true, data: { ...ruleBase, id: 'rule-platform', orgId: 'default', timezone: 'Asia/Shanghai' } })
        }
        return jsonResponse(200, { ok: true, data: { ...ruleBase, orgId: 'org-1', timezone: 'UTC' } })
      }
      if (!defaultImpl) return emptyAttendanceResponse()
      return defaultImpl(input, init)
    })

    app = createAttendanceApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(16)

    const field = container!.querySelector('#attendance-rule-timezone')
    expect(field).toBeTruthy()
    const section = field!.closest<HTMLElement>('.attendance__admin-section')!
    const line = () => section.querySelector<HTMLElement>('[data-attendance-default-rule-source]')!
    const button = (label: string) => [...section.querySelectorAll('button')]
      .find(candidate => (candidate.textContent || '').trim() === label)!
    expect(ruleRequests.some(request => request.method === 'GET' && request.url.includes('orgId=org-1'))).toBe(true)

    // Nothing saved: the browser's place zone is only a prefill, never a saved organization value.
    expect(line().dataset.source).toBe('builtin')
    expect(line().textContent).toContain('This organization has no saved default rule yet.')
    expect(line().textContent).toContain("prefilled from your computer's location")
    expect(line().textContent).not.toContain('Saved:')

    ruleGet = 'borrowed'
    button('Reload rule').click()
    await flushUi(8)
    expect(line().dataset.source).toBe('borrowed')
    expect(line().textContent).toContain("prefilled from the platform default organization's rule")
    expect(line().textContent).toContain('+08:00')
    expect(line().textContent).toContain("New punches need this organization's own default rule")

    // A successful save makes the organization's own rule the saved one.
    button('Save rule').click()
    await flushUi(8)
    expect(ruleRequests.some(request => request.method === 'PUT')).toBe(true)
    expect(line().dataset.source).toBe('stored')
    expect(line().textContent).toMatch(/^Saved: \+08:00/)

    // A known timezone refusal on save says why, and keeps the saved state as it was.
    savePut = 'refuse'
    button('Save rule').click()
    await flushUi(8)
    expect(container!.textContent).toContain('Nearby attendance assignments need a verified historical context')
    expect(container!.textContent).not.toContain('synthetic-sensitive-value')
    const status = container!.querySelector<HTMLElement>('.attendance__status-block--admin')
    expect(status!.textContent).not.toContain('Refresh the data and try again.')
    expect(status!.textContent).not.toContain('Refresh the request list')
    expect(line().dataset.source).toBe('stored')

    // A failed reload never leaves a stale "Saved" claim next to the form value.
    ruleGet = 'fail'
    button('Reload rule').click()
    await flushUi(8)
    expect(line().dataset.source).toBe('load-failed')
    expect(line().textContent).toContain('could not be read')
    expect(line().textContent).not.toContain('Saved:')
  })
})

describe('#3530 batch anomaly resolution (pure)', () => {
  const snap = (recordId: string): BatchAnomalyRowSnapshot => ({
    recordId,
    expectedCalculationId: null,
    expectedCalculationVersion: null,
    workDate: '2026-05-13',
    targetUserId: 'user-1',
    sourceStatus: 'late',
    request: null,
    warnings: [],
    idempotencyKey: `key-${recordId}`,
  })

  it('canRunBatchAnomalyResolution enforces the 1..50 cap', () => {
    expect(canRunBatchAnomalyResolution(0)).toBe(false)
    expect(canRunBatchAnomalyResolution(1)).toBe(true)
    expect(canRunBatchAnomalyResolution(50)).toBe(true)
    expect(canRunBatchAnomalyResolution(51)).toBe(false)
  })

  it('summarizeBatchAnomalyOutcome: all ok => completed; any error => completed_with_errors', () => {
    expect(summarizeBatchAnomalyOutcome([])).toBe('idle')
    expect(summarizeBatchAnomalyOutcome([{ recordId: 'a', state: 'submitting' }])).toBe('running')
    expect(summarizeBatchAnomalyOutcome([{ recordId: 'a', state: 'ok' }])).toBe('completed')
    expect(
      summarizeBatchAnomalyOutcome([{ recordId: 'a', state: 'ok' }, { recordId: 'b', state: 'error' }]),
    ).toBe('completed_with_errors')
  })

  it('runBatchAnomalyResolution: sequential, skips already-ok rows, records each per-row outcome', async () => {
    const calls: string[] = []
    const current = new Map<string, BatchAnomalyRowResult>([['a', { recordId: 'a', state: 'ok' }]])
    const results = await runBatchAnomalyResolution(
      [snap('a'), snap('b'), snap('c')],
      current,
      async (row) => {
        calls.push(row.recordId)
        return row.recordId === 'b'
          ? { ok: false as const, errorMessage: 'boom' }
          : { ok: true as const, result: { editId: `e-${row.recordId}` } }
      },
    )
    // 'a' was already ok → not re-submitted; b then c in order.
    expect(calls).toEqual(['b', 'c'])
    expect(results.get('a')?.state).toBe('ok')
    expect(results.get('b')?.state).toBe('error')
    expect(results.get('b')?.errorMessage).toBe('boom')
    expect(results.get('c')?.state).toBe('ok')
    expect(results.get('c')?.editId).toBe('e-c')
  })
})

describe('default rule source (pure)', () => {
  const tr = (en: string, _zh: string) => en
  const zone = (timezone: string) => `<${timezone}>`

  it('classifies the GET response by id and organization', () => {
    expect(classifyAttendanceDefaultRule({ orgId: 'org-1', timezone: 'UTC' }, 'org-1'))
      .toEqual({ source: 'builtin', timezone: 'UTC' })
    expect(classifyAttendanceDefaultRule({ id: 'r1', orgId: 'default', timezone: 'Asia/Shanghai' }, 'org-1'))
      .toEqual({ source: 'borrowed', timezone: 'Asia/Shanghai' })
    expect(classifyAttendanceDefaultRule({ id: 'r1', orgId: 'org-1', timezone: 'Asia/Shanghai' }, 'org-1'))
      .toEqual({ source: 'stored', timezone: 'Asia/Shanghai' })
    // The platform default organization's own rule is its saved rule, not a borrowed one.
    expect(classifyAttendanceDefaultRule({ id: 'r1', orgId: 'default', timezone: 'UTC' }, 'default'))
      .toEqual({ source: 'stored', timezone: 'UTC' })
    expect(classifyAttendanceDefaultRule({ id: '  ', orgId: 'org-1', timezone: 'UTC' }, 'org-1')?.source).toBe('builtin')
    // Without this page's organization a borrowed row cannot be told from a saved one.
    expect(classifyAttendanceDefaultRule({ id: 'r1', orgId: 'default', timezone: 'UTC' }, undefined))
      .toEqual({ source: 'unconfirmed', timezone: 'UTC' })
    expect(classifyAttendanceDefaultRule({ id: 'r1', orgId: 'org-1', timezone: 'UTC' }, '  ')?.source).toBe('unconfirmed')
    expect(classifyAttendanceDefaultRule({ orgId: 'org-1', timezone: 'UTC' }, undefined)?.source).toBe('builtin')
    expect(classifyAttendanceDefaultRule(null, 'org-1')).toBeNull()
    expect(classifyAttendanceDefaultRule([], 'org-1')).toBeNull()
  })

  it('describes the saved state, never the form value', () => {
    expect(attendanceDefaultRuleTimezoneStatus({ source: 'stored', timezone: 'Asia/Shanghai' }, false, zone, tr))
      .toBe('Saved: <Asia/Shanghai>')
    const borrowed = attendanceDefaultRuleTimezoneStatus({ source: 'borrowed', timezone: 'Asia/Shanghai' }, false, zone, tr)
    expect(borrowed).toContain("prefilled from the platform default organization's rule (<Asia/Shanghai>)")
    const builtin = attendanceDefaultRuleTimezoneStatus({ source: 'builtin', timezone: 'UTC' }, false, zone, tr, 'Asia/Bangkok')
    expect(builtin).toBe("This organization has no saved default rule yet. The timezone is prefilled from your computer's location (<Asia/Bangkok>); check it and save.")
    expect(attendanceDefaultRuleTimezoneStatus({ source: 'builtin', timezone: 'UTC' }, false, zone, tr, ''))
      .toBe('This organization has no saved default rule yet. Choose the timezone of its location and save.')
    // A borrowed place zone or built-in rule only prefills the form; new punches need a saved rule.
    expect(borrowed).toContain("New punches need this organization's own default rule")
    for (const text of [borrowed, builtin]) {
      expect(text).not.toMatch(/currently uses|falls back/)
    }
    expect(attendanceDefaultRuleTimezoneStatus({ source: 'unconfirmed', timezone: 'Asia/Tokyo' }, false, zone, tr))
      .toBe("Rule read: <Asia/Tokyo>. This page cannot confirm that it is this organization's own saved rule.")
    expect(attendanceDefaultRuleTimezoneStatus(null, true, zone, tr)).toContain('could not be read')
    expect(attendanceDefaultRuleTimezoneStatus(null, false, zone, tr)).toContain('has not been read yet')
    expect(attendanceDefaultRuleTimezoneStatus({ source: 'stored', timezone: '' }, false, zone, tr)).toBe('Saved: --')
  })
})
