import type { MetaField } from '../types'
import { businessTimezoneLabel } from './business-timezone'
import { dateTimeFieldTimezone, formatFieldDisplay } from './field-display'

const assignmentTimeField: MetaField = { id: 'assignedAt', name: 'Assigned', type: 'dateTime' }

export function formatLearningResultsAssignmentTime(value: string, isZh: boolean): string {
  const timezone = dateTimeFieldTimezone(assignmentTimeField)
  const time = formatFieldDisplay({ field: assignmentTimeField, value, isZh })
  return `${time} · ${businessTimezoneLabel(timezone, isZh, new Date(value))}`
}
