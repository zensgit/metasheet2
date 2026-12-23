import { userDisplayNameOnly } from '../utils/user-display-name-only'
import type { MultitableField } from './field-codecs'
import type { MultitableRecordsQueryFn } from './query-service'

export function isActorField(field: MultitableField): boolean {
  return field.type === 'createdBy' || field.type === 'modifiedBy'
}

export function cellUserIds(value: unknown): string[] {
  const ids: string[] = []
  for (const item of Array.isArray(value) ? value : [value]) {
    if (typeof item === 'string' && item.trim()) ids.push(item.trim())
  }
  return ids
}

// Historical cells keep their attribution. Live comment authors have a separate active-user rule.
export async function loadCellUserNames(
  query: MultitableRecordsQueryFn,
  rows: Array<{ data: Record<string, unknown> }>,
  fields: MultitableField[],
): Promise<Map<string, string>> {
  const ids = new Set<string>()
  for (const row of rows) {
    for (const field of fields) {
      for (const id of cellUserIds(row.data[field.id])) ids.add(id)
    }
  }
  const names = new Map<string, string>()
  if (ids.size === 0) return names
  const result = await query('SELECT id, name FROM users WHERE id = ANY($1::text[])', [[...ids]])
  for (const row of result.rows as Array<{ id: string; name: unknown }>) {
    const display = userDisplayNameOnly(row.id, row.name)
    if (display) names.set(row.id, display)
  }
  return names
}
