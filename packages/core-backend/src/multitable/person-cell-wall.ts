import { isMultiOrgStrict } from '../org/multi-org-mode'
import type { ObjectOrgQuery } from '../org/object-org'
import { assertPrincipals } from '../org/principal-wall'
import { mapFieldType, normalizeJson, normalizeJsonArray } from './field-codecs'
import { personRestrictGroupIds } from './person-field-restriction'
import { isSystemPeopleSheetDescription, SYSTEM_PEOPLE_SHEET_KIND } from './system-sheet-predicate'

export interface CellField { id: string; type: string; name?: string; property?: unknown }
interface CellWrite {
  data: Record<string, unknown>
  /** The cells before an edit. */
  previous?: Record<string, unknown>
  /** The cells as they were stored here, when they are copied or restored: people who have left may stay in them. */
  stored?: Record<string, unknown>
}

export class PersonFieldRestrictionError extends Error {
  constructor() {
    super('One or more people are not assignable to this field')
  }
}

function personIds(value: unknown): string[] {
  return normalizeJsonArray(Array.isArray(value) ? value : [value])
}

/** Compare each cell to its own locked value before combining the ids for one membership check. */
export async function assertPersonCells(
  query: ObjectOrgQuery,
  sheetId: string,
  writes: readonly CellWrite[],
  fields: readonly CellField[],
  resolveAllowed?: (groups: string[]) => Promise<Set<string>>,
): Promise<void> {
  if (!isMultiOrgStrict() || !writes.length) return
  // The directory mirrors account ids in a string column. Its rows can also be edited or duplicated.
  let directory = false
  if (fields.some(field => field.name?.trim() === 'User ID' && writes.some(write => Object.hasOwn(write.data, field.id)))) {
    const { rows } = await query('SELECT system_kind, description FROM meta_sheets WHERE id = $1', [sheetId])
    const sheet = rows[0] as { system_kind: unknown; description: unknown } | undefined
    directory = sheet?.system_kind === SYSTEM_PEOPLE_SHEET_KIND || isSystemPeopleSheetDescription(sheet?.description)
  }
  const additions = new Map<string, Set<string>>()
  const fresh = new Set<string>()
  for (const field of fields) {
    if (mapFieldType(field.type) !== 'person' && !(directory && field.name?.trim() === 'User ID')) continue
    const people = new Set<string>()
    for (const { data, previous, stored } of writes) {
      if (!Object.hasOwn(data, field.id)) continue
      const old = new Set(personIds(previous?.[field.id]))
      const kept = new Set(personIds(stored?.[field.id]))
      for (const id of personIds(data[field.id])) {
        if (old.has(id)) continue
        people.add(id)
        if (!kept.has(id)) fresh.add(id)
      }
    }
    if (people.size) additions.set(field.id, people)
  }
  if (!additions.size) return
  const userIds = [...additions.values()].flatMap(ids => [...ids])
  const here = new Set((await assertPrincipals(query, { sheetId }, { userIds }, { userIds: userIds.filter(id => !fresh.has(id)) })).userIds)
  if (!resolveAllowed) return
  for (const field of fields) {
    const ids = additions.get(field.id)
    if (!ids || mapFieldType(field.type) !== 'person') continue
    const allowed = await resolveAllowed(personRestrictGroupIds({ property: normalizeJson(field.property) }))
    for (const id of ids) if (here.has(id) && !allowed.has(id)) throw new PersonFieldRestrictionError()
  }
}
