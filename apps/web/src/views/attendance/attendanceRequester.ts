import type { ApprovalRequesterSnapshot, ApprovalSubjectSnapshot } from '../../types/approval'

const text = (value: unknown) => typeof value === 'string' ? value.trim() : ''

export function attendanceRequesterLabel(name: unknown, id: unknown, tr: (en: string, zh: string) => string): string {
  const displayName = text(name)
  const userId = text(id)
  if (displayName) return userId ? displayName + ' (' + userId + ')' : displayName
  return userId ? tr('User', '用户') + ' ' + userId : '--'
}

export function platformAttendanceRequester(row: {
  subject?: ApprovalSubjectSnapshot | null
  formSnapshot?: Record<string, unknown> | null
  requester?: ApprovalRequesterSnapshot | null
}) {
  const subjectId = text(row.subject?.userId)
  const formId = text(row.formSnapshot?.userId)
  const requesterId = text(row.requester?.id)
  const id = subjectId || formId || requesterId
  // requester.name on historical attendance mirrors can be the operator's label.
  return { id, name: subjectId === id ? text(row.subject?.userName) : '' }
}
