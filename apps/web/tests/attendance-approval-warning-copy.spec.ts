import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  emptyApproverStepWarningCopy,
  noStepsWarningCopy,
} from '../src/views/attendance/attendanceApprovalWarningCopy'
import { attendanceGuideTopics } from '../src/views/attendance/attendanceAdminGuideContent'
import { CENTER_EN, CENTER_ZH } from '../src/views/approval/approvalCenterLabels'

// Mirrors REQUEST_TYPES in plugins/plugin-attendance/index.cjs.
const REQUEST_TYPES = [
  'missed_check_in',
  'missed_check_out',
  'time_correction',
  'leave',
  'overtime',
  'outdoor_punch',
  'shift_swap',
  'schedule_dispatch',
  'business_trip',
]

const CJK = /[\u3000-\u303F\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/

it('the CJK matcher sees kana, hangul and han, and ignores ASCII', () => {
  expect(CJK.test('あ')).toBe(true)
  expect(CJK.test('ア')).toBe(true)
  expect(CJK.test('한')).toBe(true)
  expect(CJK.test('中')).toBe(true)
  expect(CJK.test('a')).toBe(false)
})

function expectNoAutoPass([en, zh]: readonly [string, string]) {
  expect(zh).toContain('不会自动通过')
  expect(zh).not.toContain('可能自动通过')
  expect(en).toContain('not auto-pass')
  expect(en).not.toContain('may auto-pass')
  expect(CJK.test(en)).toBe(false)
}

describe('attendance approval warning copy', () => {
  for (const requestType of REQUEST_TYPES) {
    it(`no-steps warning for ${requestType} says the request does not auto-pass`, () => {
      expectNoAutoPass(noStepsWarningCopy(requestType))
    })
  }

  it('uses a distinct no-steps sentence for schedule dispatch', () => {
    const dispatch = noStepsWarningCopy('schedule_dispatch')
    const generic = noStepsWarningCopy('leave')
    expect(dispatch[0]).not.toBe(generic[0])
    expect(dispatch[1]).not.toBe(generic[1])
    for (const requestType of REQUEST_TYPES.filter(type => type !== 'schedule_dispatch')) {
      expect(noStepsWarningCopy(requestType)).toEqual(generic)
    }
  })

  it('empty-approver step warning says the step does not auto-pass', () => {
    expectNoAutoPass(emptyApproverStepWarningCopy())
  })

  it('empty-approver warning without an argument matches the generic wording for non-dispatch types', () => {
    const generic = emptyApproverStepWarningCopy()
    expect(emptyApproverStepWarningCopy(undefined)).toEqual(generic)
    expect(emptyApproverStepWarningCopy('')).toEqual(generic)
    for (const requestType of REQUEST_TYPES.filter(type => type !== 'schedule_dispatch')) {
      expect(emptyApproverStepWarningCopy(requestType)).toEqual(generic)
    }
  })

  it('uses a distinct empty-approver sentence for schedule dispatch that mentions the scheduling scope', () => {
    const generic = emptyApproverStepWarningCopy()
    const dispatch = emptyApproverStepWarningCopy('schedule_dispatch')
    expect(dispatch[0]).not.toBe(generic[0])
    expect(dispatch[1]).not.toBe(generic[1])
    expect(dispatch[1]).toContain('排班范围')
    expectNoAutoPass(dispatch)
  })

  it('the no-steps schedule dispatch sentence mentions the scheduling scope and the approve permission', () => {
    const [en, zh] = noStepsWarningCopy('schedule_dispatch')
    expect(zh).toContain('排班范围')
    expect(zh).toContain('能审批考勤申请')
    expect(en).toContain('scheduling scope')
  })

  it('the admin guide never says a warning may auto-pass', () => {
    const strings: string[] = []
    const walk = (value: unknown) => {
      if (typeof value === 'string') strings.push(value)
      else if (Array.isArray(value)) value.forEach(walk)
      else if (value && typeof value === 'object') Object.values(value).forEach(walk)
    }
    walk(attendanceGuideTopics)
    expect(strings.length).toBeGreaterThan(100)
    for (const text of strings) {
      expect(text).not.toContain('可能自动通过')
      expect(text).not.toContain('may auto-pass')
    }
  })
})

describe('attendance approval warning copy: exact wording', () => {
  it('pins the generic no-steps sentence', () => {
    expect(noStepsWarningCopy('leave')[0]).toBe('No steps configured — requests of this type do not auto-pass. They go to the attendance fallback queue, handled by admins and people with the attendance approval permission.')
    expect(noStepsWarningCopy('leave')[1]).toBe('未配置任何步骤——该类型申请不会自动通过，会进入考勤兜底审批，由管理员和有考勤审批权限的人处理。')
  })

  it('pins the schedule dispatch no-steps sentence', () => {
    const [en, zh] = noStepsWarningCopy('schedule_dispatch')
    expect(en).toBe('No steps configured — schedule dispatch requests do not auto-pass. They are decided by attendance admins, or by people who can approve attendance requests and whose scheduling scope covers the dispatch.')
    expect(zh).toBe('未配置任何步骤——调度申请不会自动通过，由考勤管理员，或能审批考勤申请且排班范围覆盖该调度的人处理。')
  })

  it('pins the generic empty-approver sentence', () => {
    const [en, zh] = emptyApproverStepWarningCopy()
    expect(en).toBe('This step has no approver — it does not auto-pass. This step goes to the attendance fallback queue, handled by admins and people with the attendance approval permission.')
    expect(zh).toBe('本步骤未配置审批人——不会自动通过，这一步会进入考勤兜底审批，由管理员和有考勤审批权限的人处理。')
  })

  it('pins the schedule dispatch empty-approver sentence (attendance admins need no scheduling scope)', () => {
    const [en, zh] = emptyApproverStepWarningCopy('schedule_dispatch')
    expect(en).toBe('This step has no approver — it does not auto-pass. This step goes to the attendance fallback queue; for schedule dispatch requests, anyone other than an attendance admin must also have a scheduling scope that covers the dispatch.')
    expect(zh).toBe('本步骤未配置审批人——不会自动通过，这一步会进入考勤兜底审批；调度申请除考勤管理员外，处理人还要求排班范围覆盖该调度。')
  })

  it('pins the approval-center attendance entry card body in both languages', () => {
    expect(CENTER_ZH.attendanceBody).toBe('分给你的考勤审批（补卡、请假、加班等）也会出现在「待我处理」并计入待办数，点开后到考勤模块处理。')
    expect(CENTER_EN.attendanceBody).toBe('Attendance approvals assigned to you (missed punches, leave, overtime and more) also appear under Waiting for me and count toward your to-do total. Open one to handle it in the attendance module.')
    expect(CENTER_EN.attendanceBody).not.toContain('not counted')
    expect(CENTER_ZH.attendanceBody).not.toContain('不计入')
  })
})

describe('AttendanceView.vue wiring of the approval hints', () => {
  const source = readFileSync(resolve(__dirname, '../src/views/AttendanceView.vue'), 'utf8')

  it('the no_steps branch renders noStepsWarningCopy for the selected request type', () => {
    expect(source).toMatch(/warn\.code === 'no_steps'">\{\{ tr\(\.\.\.noStepsWarningCopy\(approvalFlowForm\.requestType\)\) \}\}<\/template>/)
  })

  it('the steps editor tag receives the selected request type', () => {
    const tags = source.match(/<AttendanceApprovalFlowStepsEditor[^>]*>/g) ?? []
    expect(tags.length).toBe(1)
    expect(tags[0]).toContain(':request-type="approvalFlowForm.requestType"')
  })

  it('never says a missing step may auto-pass', () => {
    expect(source).not.toContain('可能自动通过')
    expect(source).not.toContain('may auto-pass')
  })
})
