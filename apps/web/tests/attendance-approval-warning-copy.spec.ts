import { describe, expect, it } from 'vitest'
import {
  emptyApproverStepWarningCopy,
  noStepsWarningCopy,
} from '../src/views/attendance/attendanceApprovalWarningCopy'
import { attendanceGuideTopics } from '../src/views/attendance/attendanceAdminGuideContent'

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

const CJK = /[　-〿㐀-鿿豈-﫿＀-￯]/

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
    expect(zh).toContain('考勤审批权限')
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
