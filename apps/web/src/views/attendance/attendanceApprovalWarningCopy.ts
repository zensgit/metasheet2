// Authoring warnings for attendance approval flows. These are soft hints only: saving is never blocked.
// Facts behind the wording (plugins/plugin-attendance/index.cjs):
// - Requests are always created as pending; `approved` is written only by a decision.
// - With no flow, no steps, or a static step with no approver, the attendance fallback assignment is
//   used: the admin role plus the attendance:approve and attendance:admin queues.
// - A schedule_dispatch request with zero steps is decided against the dispatch scheduling scope
//   (full attendance admins always pass that check).

export type WarningCopy = readonly [en: string, zh: string]

const SCHEDULE_DISPATCH_TYPE = 'schedule_dispatch'

const NO_STEPS_GENERIC: WarningCopy = [
  'No steps configured — requests of this type do not auto-pass. They go to the attendance fallback queue, handled by admins and people with the attendance approval permission.',
  '未配置任何步骤——该类型申请不会自动通过，会进入考勤兜底审批，由管理员和有考勤审批权限的人处理。',
]

const NO_STEPS_SCHEDULE_DISPATCH: WarningCopy = [
  'No steps configured — schedule dispatch requests do not auto-pass. They are decided by people whose scheduling scope covers the dispatch, or by attendance admins.',
  '未配置任何步骤——调度申请不会自动通过，由排班范围覆盖该调度的人或考勤管理员处理。',
]

const EMPTY_APPROVER_STEP: WarningCopy = [
  'This step has no approver — it does not auto-pass. This step goes to the attendance fallback queue, handled by admins and people with the attendance approval permission.',
  '本步骤未配置审批人——不会自动通过，这一步会进入考勤兜底审批，由管理员和有考勤审批权限的人处理。',
]

export function noStepsWarningCopy(requestType: string): WarningCopy {
  return requestType === SCHEDULE_DISPATCH_TYPE ? NO_STEPS_SCHEDULE_DISPATCH : NO_STEPS_GENERIC
}

export function emptyApproverStepWarningCopy(): WarningCopy {
  return EMPTY_APPROVER_STEP
}
