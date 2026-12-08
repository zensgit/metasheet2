import type { ApprovalRequesterSnapshot, ApprovalSubjectSnapshot } from '../../types/approval'

const text = (value: unknown) => typeof value === 'string' ? value.trim() : ''

export function attendanceRequesterLabel(name: unknown, id: unknown, tr: (en: string, zh: string) => string): string {
  const displayName = text(name)
  if (displayName) return displayName
  const userId = text(id)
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
  const name = (subjectId === id && text(row.subject?.userName))
    || (formId === id && text(row.formSnapshot?.userName))
    || (requesterId === id && text(row.requester?.name))
  return { id, name: name === id ? '' : name || '' }
}
