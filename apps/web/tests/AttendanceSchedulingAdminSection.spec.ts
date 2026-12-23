import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, reactive, type App, type Ref, ref, nextTick } from 'vue'
import { attendanceSessionGuardKey, createAttendanceSessionGuard } from '../src/composables/useAttendanceSessionGuard'
import AttendanceSchedulingAdminSection from '../src/views/attendance/AttendanceSchedulingAdminSection.vue'
import type {
  AttendanceAssignmentItem,
  AttendanceRotationAssignmentItem,
  AttendanceRotationRule,
  AttendanceShift,
} from '../src/views/attendance/useAttendanceAdminScheduling'
import type { CalendarEffectiveChip } from '../src/services/attendance/effectiveCalendar'

type Translate = (en: string, zh: string) => string

type MaybePromise<T> = T | Promise<T>

interface RuleFormState {
  name: string
  timezone: string
  workStartTime: string
  workEndTime: string
  lateGraceMinutes: number
  earlyGraceMinutes: number
  roundingMinutes: number
  workingDays: string
}

interface RotationRuleFormState {
  name: string
  timezone: string
  shiftSequence: string
  isActive: boolean
}

interface RotationAssignmentFormState {
  userId: string
  rotationRuleId: string
  startDate: string
  endDate: string
  isActive: boolean
}

interface ShiftFormState {
  name: string
  timezone: string
  workStartTime: string
  workEndTime: string
  isOvernight: boolean
  lateGraceMinutes: number
  earlyGraceMinutes: number
  roundingMinutes: number
  workingDays: string
}

interface AssignmentFormState {
  userId: string
  shiftId: string
  startDate: string
  endDate: string
  isActive: boolean
}

interface SchedulingBindings {
  loadRule: () => MaybePromise<void>
  ruleForm: RuleFormState
  ruleLoading: Ref<boolean>
  savedRuleTimezone?: Ref<string | null>
  saveRule: () => MaybePromise<void>
  rotationRules: Ref<AttendanceRotationRule[]>
  rotationRuleLoading: Ref<boolean>
  rotationRuleSaving: Ref<boolean>
  rotationRuleEditingId: Ref<string | null>
  rotationRuleForm: RotationRuleFormState
  resetRotationRuleForm: () => MaybePromise<void>
  editRotationRule: (rule: AttendanceRotationRule) => MaybePromise<void>
  loadRotationRules: () => MaybePromise<void>
  saveRotationRule: () => MaybePromise<void>
  deleteRotationRule: (id: string) => MaybePromise<void>
  rotationAssignments: Ref<AttendanceRotationAssignmentItem[]>
  rotationAssignmentLoading: Ref<boolean>
  rotationAssignmentSaving: Ref<boolean>
  rotationAssignmentEditingId: Ref<string | null>
  rotationAssignmentForm: RotationAssignmentFormState
  resetRotationAssignmentForm: () => MaybePromise<void>
  editRotationAssignment: (item: AttendanceRotationAssignmentItem) => MaybePromise<void>
  loadRotationAssignments: () => MaybePromise<void>
  saveRotationAssignment: () => MaybePromise<void>
  deleteRotationAssignment: (id: string) => MaybePromise<void>
  shifts: Ref<AttendanceShift[]>
  shiftLoading: Ref<boolean>
  shiftSaving: Ref<boolean>
  shiftEditingId: Ref<string | null>
  shiftForm: ShiftFormState
  resetShiftForm: () => MaybePromise<void>
  editShift: (shift: AttendanceShift) => MaybePromise<void>
  loadShifts: () => MaybePromise<void>
  saveShift: () => MaybePromise<void>
  deleteShift: (id: string) => MaybePromise<void>
  assignments: Ref<AttendanceAssignmentItem[]>
  assignmentLoading: Ref<boolean>
  assignmentSaving: Ref<boolean>
  assignmentEditingId: Ref<string | null>
  assignmentForm: AssignmentFormState
  resetAssignmentForm: () => MaybePromise<void>
  editAssignment: (item: AttendanceAssignmentItem) => MaybePromise<void>
  loadAssignments: () => MaybePromise<void>
  saveAssignment: () => MaybePromise<void>
  deleteAssignment: (id: string) => MaybePromise<void>
}

function flushUi(): Promise<void> {
  return Promise.resolve().then(() => nextTick()).then(() => nextTick())
}

function createSchedulingBindings(overrides: Partial<SchedulingBindings> = {}): SchedulingBindings {
  return {
    loadRule: vi.fn(),
    ruleForm: reactive<RuleFormState>({
      name: 'Default',
      timezone: 'UTC',
      workStartTime: '09:00',
      workEndTime: '18:00',
      lateGraceMinutes: 10,
      earlyGraceMinutes: 10,
      roundingMinutes: 5,
      workingDays: '1,2,3,4,5',
    }),
    ruleLoading: ref(false),
    savedRuleTimezone: ref('UTC'),
    saveRule: vi.fn(),
    rotationRules: ref<AttendanceRotationRule[]>([
      {
        id: 'rot-1',
        name: 'Two shift',
        timezone: 'UTC',
        shiftSequence: ['shift-a', 'shift-b'],
        isActive: true,
      },
    ]),
    rotationRuleLoading: ref(false),
    rotationRuleSaving: ref(false),
    rotationRuleEditingId: ref('rot-1'),
    rotationRuleForm: reactive<RotationRuleFormState>({
      name: 'Two shift',
      timezone: 'UTC',
      shiftSequence: 'shift-a, shift-b',
      isActive: true,
    }),
    resetRotationRuleForm: vi.fn(),
    editRotationRule: vi.fn(),
    loadRotationRules: vi.fn(),
    saveRotationRule: vi.fn(),
    deleteRotationRule: vi.fn(),
    rotationAssignments: ref<AttendanceRotationAssignmentItem[]>([
      {
        assignment: {
          id: 'rotation-assignment-1',
          userId: 'user-7',
          rotationRuleId: 'rot-1',
          startDate: '2026-03-01',
          endDate: null,
          isActive: true,
        },
        rotation: {
          id: 'rot-1',
          name: 'Two shift',
          timezone: 'UTC',
          shiftSequence: ['shift-a', 'shift-b'],
          isActive: true,
        },
      },
    ]),
    rotationAssignmentLoading: ref(false),
    rotationAssignmentSaving: ref(false),
    rotationAssignmentEditingId: ref('rotation-assignment-1'),
    rotationAssignmentForm: reactive<RotationAssignmentFormState>({
      userId: 'user-7',
      rotationRuleId: 'rot-1',
      startDate: '2026-03-01',
      endDate: '',
      isActive: true,
    }),
    resetRotationAssignmentForm: vi.fn(),
    editRotationAssignment: vi.fn(),
    loadRotationAssignments: vi.fn(),
    saveRotationAssignment: vi.fn(),
    deleteRotationAssignment: vi.fn(),
    shifts: ref<AttendanceShift[]>([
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
    ]),
    shiftLoading: ref(false),
    shiftSaving: ref(false),
    shiftEditingId: ref('shift-a'),
    shiftForm: reactive<ShiftFormState>({
      name: 'Day shift',
      timezone: 'UTC',
      workStartTime: '09:00',
      workEndTime: '18:00',
      isOvernight: false,
      lateGraceMinutes: 10,
      earlyGraceMinutes: 10,
      roundingMinutes: 5,
      workingDays: '1,2,3,4,5',
    }),
    resetShiftForm: vi.fn(),
    editShift: vi.fn(),
    loadShifts: vi.fn(),
    saveShift: vi.fn(),
    deleteShift: vi.fn(),
    assignments: ref<AttendanceAssignmentItem[]>([
      {
        assignment: {
          id: 'assignment-1',
          userId: 'user-9',
          shiftId: 'shift-a',
          startDate: '2026-03-01',
          endDate: null,
          isActive: true,
        },
        shift: {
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
      },
    ]),
    assignmentLoading: ref(false),
    assignmentSaving: ref(false),
    assignmentEditingId: ref('assignment-1'),
    assignmentForm: reactive<AssignmentFormState>({
      userId: 'user-9',
      shiftId: 'shift-a',
      startDate: '2026-03-01',
      endDate: '',
      isActive: true,
    }),
    resetAssignmentForm: vi.fn(),
    editAssignment: vi.fn(),
    loadAssignments: vi.fn(),
    saveAssignment: vi.fn(),
    deleteAssignment: vi.fn(),
    ...overrides,
  }
}

describe('AttendanceSchedulingAdminSection', () => {
  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null

  const tr = (en: string, _zh: string) => en

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    vi.clearAllMocks()
  })

  it('shows table counts and editing summaries for each scheduling section', async () => {
    const scheduling = createSchedulingBindings()

    app = createApp(AttendanceSchedulingAdminSection, {
      tr,
      scheduling,
    })
    app.provide(attendanceSessionGuardKey, createAttendanceSessionGuard('org-1', () => 'epoch'))
    app.mount(container!)
    await flushUi()

    expect(container!.textContent).toContain('Rotation rules: 1')
    expect(container!.textContent).toContain('Editing rotation rule: Two shift')
    expect(container!.textContent).toContain('Rotation assignments: 1')
    expect(container!.textContent).toContain('Editing rotation assignment: user-7 → rot-1')
    expect(container!.textContent).toContain('Shifts: 1')
    expect(container!.textContent).toContain('Editing shift: Day shift')
    expect(container!.textContent).toContain('Shift assignments: 1')
    expect(container!.textContent).toContain('Editing shift assignment: user-9 → shift-a')
  })

  it('shows schedule conflict diagnostics for overlapping assignments', async () => {
    const scheduling = createSchedulingBindings({
      rotationAssignments: ref<AttendanceRotationAssignmentItem[]>([
        {
          assignment: {
            id: 'rotation-assignment-1',
            userId: 'user-9',
            rotationRuleId: 'rot-1',
            startDate: '2026-03-05',
            endDate: null,
            isActive: true,
          },
          rotation: {
            id: 'rot-1',
            name: 'Two shift',
            timezone: 'UTC',
            shiftSequence: ['shift-a', 'shift-b'],
            isActive: true,
          },
        },
      ]),
      assignments: ref<AttendanceAssignmentItem[]>([
        {
          assignment: {
            id: 'assignment-1',
            userId: 'user-9',
            shiftId: 'shift-a',
            startDate: '2026-03-01',
            endDate: null,
            isActive: true,
          },
          shift: {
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
        },
        {
          assignment: {
            id: 'assignment-2',
            userId: 'user-9',
            shiftId: 'shift-b',
            startDate: '2026-03-10',
            endDate: null,
            isActive: true,
          },
          shift: {
            id: 'shift-b',
            name: 'Night shift',
            timezone: 'UTC',
            workStartTime: '22:00',
            workEndTime: '06:00',
            isOvernight: true,
            lateGraceMinutes: 10,
            earlyGraceMinutes: 10,
            roundingMinutes: 5,
            workingDays: [1, 2, 3, 4, 5],
          },
        },
      ]),
      assignmentEditingId: ref(null),
      assignmentForm: reactive<AssignmentFormState>({
        userId: '',
        shiftId: '',
        startDate: '2026-03-01',
        endDate: '',
        isActive: true,
      }),
      rotationAssignmentEditingId: ref(null),
      rotationAssignmentForm: reactive<RotationAssignmentFormState>({
        userId: '',
        rotationRuleId: '',
        startDate: '2026-03-01',
        endDate: '',
        isActive: true,
      }),
    })

    app = createApp(AttendanceSchedulingAdminSection, {
      tr,
      scheduling,
    })
    app.provide(attendanceSessionGuardKey, createAttendanceSessionGuard('org-1', () => 'epoch'))
    app.mount(container!)
    await flushUi()

    const diagnostics = container!.querySelector('[data-attendance-schedule-conflict-diagnostics]')
    expect(diagnostics).toBeTruthy()
    expect(diagnostics?.textContent).toContain('Schedule conflict checks')
    expect(diagnostics?.textContent).toContain('User user-9')
    expect(diagnostics?.textContent).toContain('rotation wins')
    expect(container!.querySelector('[data-schedule-conflict-diagnostic="shift_assignment_overlap"]')).toBeTruthy()
    expect(container!.querySelector('[data-schedule-conflict-diagnostic="rotation_overrides_shift"]')).toBeTruthy()
  })

  it('renders rotation sequence preview and missing-shift diagnostics', async () => {
    const scheduling = createSchedulingBindings({
      shifts: ref<AttendanceShift[]>([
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
        {
          id: 'shift-b',
          name: 'Night shift',
          timezone: 'UTC',
          workStartTime: '22:00',
          workEndTime: '06:00',
          isOvernight: true,
          lateGraceMinutes: 10,
          earlyGraceMinutes: 10,
          roundingMinutes: 5,
          workingDays: [1, 2, 3, 4, 5],
        },
      ]),
      rotationRuleForm: reactive<RotationRuleFormState>({
        name: 'Three day cycle',
        timezone: 'UTC',
        shiftSequence: 'shift-a, shift-b, missing-shift',
        isActive: true,
      }),
    })

    app = createApp(AttendanceSchedulingAdminSection, {
      tr,
      scheduling,
    })
    app.provide(attendanceSessionGuardKey, createAttendanceSessionGuard('org-1', () => 'epoch'))
    app.mount(container!)
    await flushUi()

    const preview = container!.querySelector('[data-attendance-rotation-sequence-preview]')
    expect(preview).toBeTruthy()
    expect(preview?.textContent).toContain('Cycle preview')
    expect(preview?.textContent).toContain('Day 1')
    expect(preview?.textContent).toContain('Day shift (shift-a)')
    expect(preview?.textContent).toContain('Night shift (shift-b)')
    expect(preview?.textContent).toContain('22:00 -> 06:00')
    expect(preview?.textContent).toContain('Overnight')
    expect(preview?.textContent).toContain('Unresolved shift')
    expect(container!.querySelector('[data-attendance-rotation-sequence-missing]')?.textContent).toContain('missing-shift')
  })

  it('renders rotation assignment date impact preview from the selected rule', async () => {
    const scheduling = createSchedulingBindings({
      shifts: ref<AttendanceShift[]>([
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
        {
          id: 'shift-b',
          name: 'Night shift',
          timezone: 'UTC',
          workStartTime: '22:00',
          workEndTime: '06:00',
          isOvernight: true,
          lateGraceMinutes: 10,
          earlyGraceMinutes: 10,
          roundingMinutes: 5,
          workingDays: [1, 2, 3, 4, 5],
        },
      ]),
      rotationAssignmentForm: reactive<RotationAssignmentFormState>({
        userId: 'user-7',
        rotationRuleId: 'rot-1',
        startDate: '2026-03-01',
        endDate: '2026-03-03',
        isActive: true,
      }),
    })

    app = createApp(AttendanceSchedulingAdminSection, {
      tr,
      scheduling,
      rotationAssignmentCalendarChips: [
        {
          id: 'calendar-1',
          date: '2026-03-02',
          name: 'Org rest override',
          isWorkingDay: false,
          effective: { isWorkingDay: false, source: 'org', label: 'Org rest override', policyId: 'policy-1' },
          base: { isWorkingDay: true, source: 'rotation' },
          layers: [
            { kind: 'base_rule', source: 'rotation', isWorkingDay: true, label: 'Rotation workday' },
            { kind: 'calendar_policy', source: 'org', isWorkingDay: false, label: 'Org rest override', refId: 'policy-1' },
          ],
          overlays: [],
        } satisfies CalendarEffectiveChip,
      ],
    })
    app.provide(attendanceSessionGuardKey, createAttendanceSessionGuard('org-1', () => 'epoch'))
    app.mount(container!)
    await flushUi()

    const preview = container!.querySelector('[data-attendance-rotation-assignment-preview]')
    expect(preview).toBeTruthy()
    expect(preview?.textContent).toContain('Assignment impact preview')
    expect(preview?.textContent).toContain('Two shift')
    expect(preview?.textContent).toContain('2026-03-01')
    expect(preview?.textContent).toContain('Day 1')
    expect(preview?.textContent).toContain('Day shift (shift-a)')
    expect(preview?.textContent).toContain('2026-03-02')
    expect(preview?.textContent).toContain('Night shift (shift-b)')
    expect(preview?.textContent).toContain('22:00 -> 06:00')
    expect(preview?.textContent).toContain('Overnight')
    expect(preview?.textContent).toContain('Org rest override')
    const calendarChip = container!.querySelector('[data-calendar-source="org"]')
    expect(calendarChip).toBeTruthy()
    expect(calendarChip?.getAttribute('data-calendar-working-day')).toBe('false')
    expect(calendarChip?.getAttribute('data-calendar-override')).toBe('true')
    expect(calendarChip?.getAttribute('title')).toContain('Layers:')
    expect(container!.querySelector('[data-attendance-rotation-assignment-missing]')).toBeFalsy()
  })

  it('renders shift assignment date impact preview from the selected shift', async () => {
    const scheduling = createSchedulingBindings({
      assignmentForm: reactive<AssignmentFormState>({
        userId: 'user-9',
        shiftId: 'shift-a',
        startDate: '2026-03-01',
        endDate: '2026-03-03',
        isActive: true,
      }),
    })

    app = createApp(AttendanceSchedulingAdminSection, {
      tr,
      scheduling,
      shiftAssignmentCalendarChips: [
        {
          id: 'calendar-2',
          date: '2026-03-02',
          name: 'Org rest override',
          isWorkingDay: false,
          effective: { isWorkingDay: false, source: 'org', label: 'Org rest override', policyId: 'policy-2' },
          base: { isWorkingDay: true, source: 'shift' },
          layers: [
            { kind: 'base_rule', source: 'shift', isWorkingDay: true, label: 'Shift workday' },
            { kind: 'calendar_policy', source: 'org', isWorkingDay: false, label: 'Org rest override', refId: 'policy-2' },
          ],
          overlays: [],
        } satisfies CalendarEffectiveChip,
      ],
    })
    app.provide(attendanceSessionGuardKey, createAttendanceSessionGuard('org-1', () => 'epoch'))
    app.mount(container!)
    await flushUi()

    const preview = container!.querySelector('[data-attendance-shift-assignment-preview]')
    expect(preview).toBeTruthy()
    expect(preview?.textContent).toContain('Assignment impact preview')
    expect(preview?.textContent).toContain('Day shift')
    expect(preview?.textContent).toContain('2026-03-01')
    expect(preview?.textContent).toContain('Day 1')
    expect(preview?.textContent).toContain('09:00 -> 18:00')
    expect(preview?.textContent).toContain('2026-03-02')
    expect(preview?.textContent).toContain('Org rest override')
    const calendarChip = preview!.querySelector('[data-calendar-source="org"]')
    expect(calendarChip).toBeTruthy()
    expect(calendarChip?.getAttribute('data-calendar-working-day')).toBe('false')
    expect(calendarChip?.getAttribute('data-calendar-override')).toBe('true')
    expect(container!.querySelector('[data-attendance-shift-assignment-missing]')).toBeFalsy()
  })

  it('falls back to plain counts when nothing is being edited', async () => {
    const scheduling = createSchedulingBindings({
      rotationRuleEditingId: ref(null),
      rotationAssignmentEditingId: ref(null),
      shiftEditingId: ref(null),
      assignmentEditingId: ref(null),
    })

    app = createApp(AttendanceSchedulingAdminSection, {
      tr,
      scheduling,
    })
    app.provide(attendanceSessionGuardKey, createAttendanceSessionGuard('org-1', () => 'epoch'))
    app.mount(container!)
    await flushUi()

    expect(container!.textContent).toContain('Rotation rules: 1')
    expect(container!.textContent).not.toContain('Editing rotation rule:')
    expect(container!.textContent).not.toContain('Editing rotation assignment:')
    expect(container!.textContent).not.toContain('Editing shift:')
    expect(container!.textContent).not.toContain('Editing shift assignment:')
  })

  it('shows overnight shift summaries and the overnight toggle', async () => {
    const scheduling = createSchedulingBindings({
      shifts: ref<AttendanceShift[]>([
        {
          id: 'shift-night',
          name: 'Night shift',
          timezone: 'UTC',
          workStartTime: '22:00',
          workEndTime: '06:00',
          isOvernight: true,
          lateGraceMinutes: 10,
          earlyGraceMinutes: 10,
          roundingMinutes: 5,
          workingDays: [1, 2, 3, 4, 5],
        },
      ]),
      shiftForm: reactive<ShiftFormState>({
        name: 'Night shift',
        timezone: 'UTC',
        workStartTime: '22:00',
        workEndTime: '06:00',
        isOvernight: true,
        lateGraceMinutes: 10,
        earlyGraceMinutes: 10,
        roundingMinutes: 5,
        workingDays: '1,2,3,4,5',
      }),
      shiftEditingId: ref('shift-night'),
    })

    app = createApp(AttendanceSchedulingAdminSection, {
      tr,
      scheduling,
    })
    app.provide(attendanceSessionGuardKey, createAttendanceSessionGuard('org-1', () => 'epoch'))
    app.mount(container!)
    await flushUi()

    expect(container!.textContent).toContain('Overnight shift')
    expect(container!.textContent).toContain('Schedule')
    expect(container!.textContent).toContain('22:00 → 06:00 · Overnight')
  })

  it('renders timezone selectors with UTC offset labels across scheduling forms', async () => {
    const scheduling = createSchedulingBindings()

    app = createApp(AttendanceSchedulingAdminSection, {
      tr,
      scheduling,
    })
    app.provide(attendanceSessionGuardKey, createAttendanceSessionGuard('org-1', () => 'epoch'))
    app.mount(container!)
    await flushUi()

    const defaultRuleTimezone = container!.querySelector<HTMLInputElement>('#attendance-rule-timezone')
    const rotationTimezone = container!.querySelector<HTMLSelectElement>('#attendance-rotation-timezone')
    const shiftTimezone = container!.querySelector<HTMLSelectElement>('#attendance-shift-timezone')

    expect(defaultRuleTimezone).toBeTruthy()
    expect(rotationTimezone).toBeTruthy()
    expect(shiftTimezone).toBeTruthy()
    expect(defaultRuleTimezone!.value).toBe('+00:00')
    expect(rotationTimezone!.value).toBe('+00:00')
    expect(shiftTimezone!.value).toBe('+00:00')
    expect(defaultRuleTimezone!.value).not.toMatch(/utc|gmt/i)
    expect(rotationTimezone!.value).not.toMatch(/utc|gmt/i)
    expect(shiftTimezone!.value).not.toMatch(/utc|gmt/i)
    expect(defaultRuleTimezone!.closest('[data-attendance-timezone-field]')!.querySelector('select')).toBeNull()
    defaultRuleTimezone!.dispatchEvent(new Event('focus'))
    await flushUi()
    const menu = defaultRuleTimezone!.closest('[data-attendance-timezone-field]')!
    expect(menu.querySelector('[data-attendance-timezone-menu]')?.textContent).toContain('Common timezones')
    expect(menu.querySelector('[data-attendance-timezone-menu]')?.textContent).toContain('Asia')
    expect(menu.textContent).toContain('+00:00')
  })
})
