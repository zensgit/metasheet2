import { isValidDateOnlyInput } from './date-time-wall-clock'
import { resolveMultitableBusinessTimezone } from './business-timezone'

const lists = ['link', 'person', 'attachment', 'multiSelect']

export function normalizeCheckboxInput(type: string, value: unknown): unknown {
  if (type !== 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return value
}

export function cellInputError(type: string, value: unknown): string | null {
  if (containsNull(value, type)) return 'Value contains a null character'
  if (type !== 'date' || value == null || value === '') return null
  return isValidDateOnlyInput(value, resolveMultitableBusinessTimezone()) ? null : 'Invalid date'
}

function containsNull(value: unknown, type: string): boolean {
  const hit = (item: unknown): boolean => {
    if (typeof item === 'string') return item.includes('\0')
    if (Array.isArray(item)) return item.some(hit)
    if (!item || typeof item !== 'object') return false
    const record = item as Record<string, unknown>
    return Object.keys(record).some(key => key.includes('\0') || hit(record[key]))
  }
  if (hit(value)) return true
  if (typeof value !== 'string' || !lists.includes(type)) return false
  // Link and attachment readers also accept JSON-encoded lists.
  try {
    let parsed: unknown = value
    while (typeof parsed === 'string') parsed = JSON.parse(parsed)
    return Array.isArray(parsed) && hit(parsed)
  } catch {
    return false
  }
}

/** The NUL rule alone (no date rule), for writers that check a value just before it is stored. */
export function cellHasNull(type: string, value: unknown): boolean {
  return containsNull(value, type)
}
