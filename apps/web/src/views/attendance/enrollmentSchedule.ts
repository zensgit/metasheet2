// Enrollment is a receipt of the committed work, not a prediction based on form selections.
export interface EnrollmentAttendance {
  group: { id: string; name?: string | null } | null
  defaultShift: { id: string; name?: string | null; assignmentId: string; startDate: string } | null
}
export type EnrollmentScheduleTarget =
  | { mode: 'view'; userId: string; assignmentId: string; date: string }
  | { mode: 'plan'; userId: string }

const section = 'attendance-admin-assignments'
export function enrollmentScheduleHref(userId?: string, receipt?: EnrollmentAttendance | null): string {
  if (!userId || !receipt) return ''
  const query = new URLSearchParams({ tab: 'admin', section, userId })
  if (receipt.defaultShift) {
    if (!receipt.defaultShift.assignmentId || !receipt.defaultShift.startDate) return ''
    query.set('employeeSchedule', 'view')
    query.set('assignmentId', receipt.defaultShift.assignmentId)
    query.set('date', receipt.defaultShift.startDate)
  } else if (receipt.group?.id) {
    query.set('employeeSchedule', 'plan')
  } else return ''
  return '/attendance?' + query.toString()
}

export function readEnrollmentSchedule(query: Record<string, unknown>): EnrollmentScheduleTarget | null {
  const { userId, assignmentId, date } = query
  if (query.tab !== 'admin' || query.section !== section || typeof userId !== 'string' || !userId.trim()) return null
  if (query.employeeSchedule === 'plan') return { mode: 'plan', userId }
  return query.employeeSchedule === 'view' && typeof assignmentId === 'string' && Boolean(assignmentId.trim())
    && typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? { mode: 'view', assignmentId, date, userId } : null
}

type PublishedRow = {
  assignment: { id: string; userId: string; startDate: string; endDate: string | null; isActive: boolean; publishStatus: string }
  shift: { name: string }
}

// Scope and authorization remain the existing server's; never search the organization's first page.
export async function loadEnrollmentSchedule(
  fetch: (path: string, options: RequestInit) => Promise<Response>,
  target: Extract<EnrollmentScheduleTarget, { mode: 'view' }>,
  orgId: string | undefined,
  signal: AbortSignal,
): Promise<PublishedRow | null> {
  const query = new URLSearchParams({ userId: target.userId, publishStatus: 'published', pageSize: '100' })
  if (orgId) query.set('orgId', orgId)
  for (let page = 1; ; page++) {
    query.set('page', String(page))
    const response = await fetch('/api/attendance/assignments?' + query, { signal })
    if (!response.ok) throw new Error('schedule read failed')
    const result = await response.json()
    if (result.ok !== true || !Array.isArray(result.data?.items)) throw new Error('schedule read failed')
    const rows: PublishedRow[] = result.data.items
    const row = rows.find(({ assignment: a }) => a.id === target.assignmentId && a.userId === target.userId
      && a.startDate === target.date && a.publishStatus === 'published')
    if (row) return row
    if (!rows.length || page * Number(result.data.pageSize || 100) >= Number(result.data.total || 0)) return null
  }
}
