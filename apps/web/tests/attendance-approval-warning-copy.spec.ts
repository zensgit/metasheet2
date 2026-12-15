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
    expect(zh).toBe('本步骤未配置审批人——不会自动通过，这一步会进入考勤兜底审批；调度申请除考勤管理员外，还要求处理人的排班范围覆盖该调度。')
  })

  it('pins the approval-center attendance entry card body in both languages', () => {
    expect(CENTER_ZH.attendanceBody).toBe('分给你的考勤审批（补卡、请假、加班等）也会出现在「待我处理」并计入待办数，点开后到考勤模块处理。')
    expect(CENTER_EN.attendanceBody).toBe('Attendance approvals assigned to you (missed punches, leave, overtime and more) also appear under "Waiting for me" and count toward your to-do total. Open one to handle it in the attendance module.')
    expect(CENTER_EN.attendanceBody).not.toContain('not counted')
    expect(CENTER_ZH.attendanceBody).not.toContain('不计入')
    expect(CENTER_ZH.attendanceBodyCenter).toBe('分给你的考勤审批（补卡、请假、加班等）也会出现在「待我处理」并计入待办数，点开后在审批中心的考勤分类查看申请、办理审批和撤销。')
    expect(CENTER_EN.attendanceBodyCenter).toBe('Attendance approvals assigned to you (missed punches, leave, overtime and more) also appear under "Waiting for me" and count toward your to-do total. Open one to review and decide it in the approval center\'s attendance category, where cancellations are handled too.')
    for (const text of [CENTER_ZH.attendanceBodyCenter, CENTER_EN.attendanceBodyCenter]) {
      expect(text).not.toContain('不计入')
      expect(text).not.toContain('not counted')
      expect(text).not.toContain('考勤模块')
      expect(text).not.toContain('attendance module')
    }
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

describe('admin guide wording of the approval notes', () => {
  const approvals = attendanceGuideTopics.find(topic => topic.id === 'approvals')!
  const stepNote = (pathEn: string) => {
    const hits = approvals.steps.filter(step => step.path[0] === pathEn)
    expect(hits.length).toBe(1)
    return hits[0].detail
  }

  it('the approval-steps note quotes the page warnings and the dispatch exception', () => {
    const [en, zh] = stepNote('Admin → Approval flows → steps')
    const generic = noStepsWarningCopy('leave')
    const dispatch = noStepsWarningCopy('schedule_dispatch')
    expect(en).toContain(`The page warns "${generic[0]}" when there are no steps.`)
    expect(en).toContain(`For schedule dispatch the page warns "${dispatch[0]}" instead.`)
    expect(en).toContain('For schedule dispatch, anyone other than an attendance admin also needs a scheduling scope that covers the dispatch.')
    expect(zh).toContain(`页面警告「${generic[1]}」`)
    expect(zh).toContain(`调度申请的页面警告是「${dispatch[1]}」。`)
    expect(zh).toContain('调度申请除考勤管理员外，处理人还要排班范围覆盖该调度。')
  })

  it('the leave example quotes the generic page warning in both languages', () => {
    const [en, zh] = stepNote('Example: leave goes to the direct manager')
    const generic = noStepsWarningCopy('leave')
    expect(en).toContain(`The page warning "${generic[0]}" does not approve the request by itself.`)
    expect(zh).toContain(`页面警告「${generic[1]}」本身不会把申请批掉。`)
  })

  it('the FAQ answer is pinned word for word, including the schedule dispatch exception', () => {
    const hits = approvals.faqs.filter(faq => faq.q[0] === 'Does a flow with no steps approve requests by itself?')
    expect(hits.length).toBe(1)
    expect(hits[0].a[0]).toBe('No. The request is stored as pending and goes to the attendance fallback queue (the admin role and the attendance:approve and attendance:admin queues); one approval there finishes it (a shift swap also needs the other employee to accept first). Schedule dispatch is the exception: with no steps it is decided by attendance admins, or by people who can approve attendance requests and whose scheduling scope covers the dispatch; with steps, anyone other than an attendance admin also needs that scheduling scope. A static step with nobody named goes to the same queue. Dynamic steps that cannot be resolved are rejected instead.')
    expect(hits[0].a[1]).toBe('不会。申请保存为待处理，进入考勤兜底审批（管理员角色，以及 attendance:approve 和 attendance:admin 的队列），在那里通过一次就办结（换班还要对方先同意）。调度申请例外：没有步骤时由考勤管理员，或能审批考勤申请且排班范围覆盖该调度的人处理；有步骤时，除考勤管理员外，处理人还要排班范围覆盖该调度。静态步骤没有点名的人时进入同一个队列。解析不了的动态步骤会被拒绝。')
  })
})
