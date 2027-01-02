import { isValidDateOnlyInput } from './date-time-wall-clock'

export type FillRole = {
  stepKey: string
  mine: boolean
  fields: {
    id: string
    type: string
    options?: ReadonlySet<string>
    leadTimeDays: boolean
  }[]
}

export function isValidLeadTimeDays(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function filled(field: FillRole['fields'][number], value: unknown, timeZone: string): boolean {
  if (value == null || (typeof value === 'string' && !value.trim())) return false
  switch (field.type) {
    case 'boolean': return typeof value === 'boolean'
    case 'number':
      return field.leadTimeDays ? isValidLeadTimeDays(value) : typeof value === 'number' && Number.isFinite(value)
    case 'date': return isValidDateOnlyInput(value, timeZone)
    case 'select': return typeof value === 'string' && field.options?.has(value) === true
    case 'string':
    case 'longText': return typeof value === 'string'
    default: return false
  }
}

// Only admitted rows and columns enter this projection. A present value (including false)
// is evidence of filling in a cell, never an approval, a handoff outcome or a completion flag.
export function projectLightFillProgress(
  sheetId: string,
  roles: readonly FillRole[],
  records: readonly { id: string; version: number; data: Record<string, unknown> }[],
  timeZone: string,
) {
  if (!records.length || !roles.length || roles.some((role) => !role.fields.length)) return { available: false }
  return {
    available: true,
    sheetId,
    rows: records.map(({ id, version }) => ({ id, version })),
    roles: roles.map(({ stepKey, mine, fields }) => ({
      stepKey,
      mine,
      fieldIds: fields.map(({ id }) => id),
      pendingIds: records
        .filter((row) => fields.some((field) => !filled(field, row.data[field.id], timeZone)))
        .map(({ id }) => id),
    })),
  }
}
