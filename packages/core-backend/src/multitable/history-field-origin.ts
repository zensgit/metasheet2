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

interface Definition { id: string; type: string | null; property: unknown }

/** Earlier definitions are read this many at a time, in the order in which they were replaced. */
const DEFINITIONS_PER_READ = 500

const EARLIER_SQL = `SELECT r.entity_id AS id, NULL AS type, r.before -> 'property' AS property, r.created_at::text AS at, r.id AS revision
   FROM meta_config_revisions r
  WHERE r.sheet_id = $1 AND r.entity_type = 'field' AND r.before ? 'property' AND (r.created_at, r.id) > ($2::timestamptz, $3::uuid)
  ORDER BY r.created_at, r.id LIMIT ${DEFINITIONS_PER_READ}`

/** The definitions the fields of a sheet have, and those they had before. */
async function* definitionsOf(query: ObjectOrgQuery, sheetId: string): AsyncGenerator<readonly Definition[]> {
  yield (await query('SELECT id, type, property FROM meta_fields WHERE sheet_id = $1', [sheetId])).rows as Definition[]
  let [at, revision] = ['-infinity', '00000000-0000-0000-0000-000000000000']
  for (;;) {
    const rows = (await query(EARLIER_SQL, [sheetId, at, revision])).rows as Array<Definition & { at: string; revision: string }>
    yield rows
    if (rows.length < DEFINITIONS_PER_READ) return
    const last = rows[rows.length - 1]!
    at = last.at
    revision = last.revision
  }
}

/** Takes the fields out of `fieldIds` whose stored values may come from outside the organization. No statement in compatibility mode. */
export async function withholdFieldsOnceOutside(
  query: ObjectOrgQuery, access: OrgBoundAccess, sheetId: string, fieldIds: Set<string>,
): Promise<void> {
  if (fenceOrgOf(access) === undefined || fieldIds.size === 0) return
  const links = new Set<string>()
  const names = new Map<string, Set<string>>()
  const sheets = new Map<string, Set<string>>()
  const add = (to: Map<string, Set<string>>, id: string, values: Iterable<string>) => {
    const set = to.get(id) ?? new Set()
    for (const value of values) set.add(value)
    to.set(id, set)
  }
  for await (const definitions of definitionsOf(query, sheetId)) {
    for (const { id, type, property } of definitions) {
      // The ids of a link cell are filtered one by one where they are shown.
      if (type !== null && mapFieldType(type) === 'link') links.add(id)
      const { expression } = normalizeJson(property)
      const references = relationReferences(property)
      add(sheets, id, references.sheets)
      add(names, id, references.links)
      if (typeof expression === 'string') add(names, id, namedFieldIds(expression))
    }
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
