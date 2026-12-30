/**
 * Where the values that history keeps came from (MO-H2).
 *
 * Revisions and the trash hold what a formula had computed at the time. The reads of stored values are masked by what the
 * fields name today, so once the formula was changed, or the link it used was removed, an old revision would show a result
 * that was computed from a sheet which now belongs to another organization. The configuration history keeps every earlier
 * definition of a field; a field that ever led to a sheet outside the organization is left out of stored history.
 *
 * A sheet that is gone counts as one outside. Definitions older than the configuration history are not known.
 */
import type { ObjectOrgQuery, OrgBoundAccess } from '../org/object-org'
import { fenceOrgOf, sheetsInsideFence } from '../org/object-org'
import { mapFieldType, normalizeJson } from './field-codecs'
import { namedFieldIds } from './formula-references'
import { relationReferences } from './relation-field-references'

const DEFINITIONS_SQL = `SELECT id, type, property FROM meta_fields WHERE sheet_id = $1
  UNION ALL
  SELECT entity_id, NULL, before -> 'property' FROM meta_config_revisions
   WHERE sheet_id = $1 AND entity_type = 'field' AND before ? 'property'`

/** Takes the fields out of `fieldIds` whose stored values may come from outside the organization. No statement in compatibility mode. */
export async function withholdFieldsOnceOutside(
  query: ObjectOrgQuery, access: OrgBoundAccess, sheetId: string, fieldIds: Set<string>,
): Promise<void> {
  if (fenceOrgOf(access) === undefined || fieldIds.size === 0) return
  const { rows } = await query(DEFINITIONS_SQL, [sheetId])
  const links = new Set<string>()
  const names = new Map<string, Set<string>>()
  const sheets = new Map<string, Set<string>>()
  const add = (to: Map<string, Set<string>>, id: string, values: Iterable<string>) => {
    const set = to.get(id) ?? new Set()
    for (const value of values) set.add(value)
    to.set(id, set)
  }
  for (const { id, type, property } of rows as Array<{ id: string; type: string | null; property: unknown }>) {
    // The ids of a link cell are filtered one by one where they are shown.
    if (type !== null && mapFieldType(type) === 'link') links.add(id)
    const { expression } = normalizeJson(property)
    const references = relationReferences(property)
    add(sheets, id, references.sheets)
    add(names, id, references.links)
    if (typeof expression === 'string') add(names, id, namedFieldIds(expression))
  }
  const inside = await sheetsInsideFence(query, [...new Set([...sheets.values()].flatMap(ids => [...ids]))], access)
  const outside = new Set([...sheets].filter(([, ids]) => [...ids].some(id => !inside.has(id))).map(([id]) => id))
  if (outside.size === 0) return
  for (let grew = true; grew;) {
    grew = false
    for (const [id, ids] of names) {
      if (outside.has(id) || ![...ids].some(name => outside.has(name))) continue
      outside.add(id)
      grew = true
    }
  }
  for (const id of outside) if (!links.has(id)) fieldIds.delete(id)
}
