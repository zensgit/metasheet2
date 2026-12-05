// Authoring warnings for attendance approval flows. These are soft hints only: saving is never blocked.
// Facts behind the wording (plugins/plugin-attendance/index.cjs):
// - Requests are always created as pending; `approved` is written only by a decision.
// - With no steps or a static step with no approver, the attendance fallback assignment is used: the
//   admin role plus the attendance:approve and attendance:admin queues. With no flow at all it applies
//   only to the five generic types (missed_check_in, missed_check_out, time_correction, leave,
//   overtime) and to a shift_swap without an approvalFlowId (index.cjs:35314-35326). It does not apply
//   to schedule_dispatch (index.cjs:33536-33546), business_trip
//   (lib/attendance-business-trip-request-adapter.cjs:21), or outdoor_punch (index.cjs:34792-34795 for a
//   configured flow that is missing or inactive, :34803-34809 when there is not exactly one active
//   flow): those requests are rejected when no flow applies.
// - A schedule_dispatch request with zero steps is decided against the dispatch scheduling scope
//   (full attendance admins always pass that check). Non-admins must first pass the decision-actor
//   check (attendance:approve, or a scheduling scope whose actions include approve), then the
//   dispatch scope. A non-empty dispatch flow needs both the assignment and the dispatch scope,
//   except that full attendance admins do not need a scheduling scope.

export type WarningCopy = readonly [en: string, zh: string]

const SCHEDULE_DISPATCH_TYPE = 'schedule_dispatch'

const NO_STEPS_GENERIC: WarningCopy = [
  'No steps configured — requests of this type do not auto-pass. They go to the attendance fallback queue, handled by admins and people with the attendance approval permission.',
  '未配置任何步骤——该类型申请不会自动通过，会进入考勤兜底审批，由管理员和有考勤审批权限的人处理。',
]

const NO_STEPS_SCHEDULE_DISPATCH: WarningCopy = [
  'No steps configured — schedule dispatch requests do not auto-pass. They are decided by attendance admins, or by people who can approve attendance requests and whose scheduling scope covers the dispatch.',
  '未配置任何步骤——调度申请不会自动通过，由考勤管理员，或能审批考勤申请且排班范围覆盖该调度的人处理。',
]

const EMPTY_APPROVER_STEP: WarningCopy = [
  'This step has no approver — it does not auto-pass. This step goes to the attendance fallback queue, handled by admins and people with the attendance approval permission.',
  '本步骤未配置审批人——不会自动通过，这一步会进入考勤兜底审批，由管理员和有考勤审批权限的人处理。',
]

const EMPTY_APPROVER_STEP_SCHEDULE_DISPATCH: WarningCopy = [
  'This step has no approver — it does not auto-pass. This step goes to the attendance fallback queue; for schedule dispatch requests, anyone other than an attendance admin must also have a scheduling scope that covers the dispatch.',
  '本步骤未配置审批人——不会自动通过，这一步会进入考勤兜底审批；调度申请除考勤管理员外，还要求处理人的排班范围覆盖该调度。',
]

export function noStepsWarningCopy(requestType: string): WarningCopy {
  return requestType === SCHEDULE_DISPATCH_TYPE ? NO_STEPS_SCHEDULE_DISPATCH : NO_STEPS_GENERIC
}

export function emptyApproverStepWarningCopy(requestType?: string): WarningCopy {
  return requestType === SCHEDULE_DISPATCH_TYPE ? EMPTY_APPROVER_STEP_SCHEDULE_DISPATCH : EMPTY_APPROVER_STEP
}
