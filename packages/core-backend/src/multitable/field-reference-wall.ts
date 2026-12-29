import { isMultiOrgStrict } from '../org/multi-org-mode'
import { actingForSheet, type ObjectOrgQuery } from '../org/object-org'
import { filterActiveMembers } from '../org/org-membership'
import { assertSheetReferences, CrossOrgReferenceError } from '../org/reference-wall'
import { JS_TRIM_WHITESPACE } from '../utils/js-trim-whitespace'
import { mapFieldType, normalizeJson } from './field-codecs'
import { resolveFormulaReferences, type FormulaReference } from './formula-references'
import { assertRelationFieldReferences, referencedSheetIds, referenceIds, type PendingField } from './relation-field-references'

/** Validate the property that will be stored. Formula writers reuse the resolved edges in the same transaction. */
export async function assertFieldReferences(
  query: ObjectOrgQuery, sheetId: string, type: string, property: unknown, pending?: readonly PendingField[],
): Promise<readonly FormulaReference[] | undefined> {
  if (!isMultiOrgStrict()) return
  const kind = mapFieldType(type)
  const config = normalizeJson(property)
  await assertRelationFieldReferences(query, sheetId, kind, config, pending)
  const users = referenceIds([config.actionConfig].flat().flatMap(action => normalizeJson(action).userIds))
  const groups = referenceIds([config.restrictToMemberGroupIds].flat())
  if (users.length || groups.length) {
    const { actingOrgId } = await actingForSheet(query, sheetId)
    if (!actingOrgId || (await filterActiveMembers(query, actingOrgId, users)).length !== users.length) {
      throw new CrossOrgReferenceError()
    }
    if (groups.length) {
      // A member group without an organization cannot supply a scoped restriction.
      const { rows } = await query(
        "SELECT id FROM platform_member_groups g WHERE g.id::text = ANY($1::text[]) AND to_jsonb(g) ->> 'org_id' = $2",
        [groups, actingOrgId],
      )
      if (rows.length !== groups.length) throw new CrossOrgReferenceError()
    }
  }
  if (kind === 'formula') {
    return config.expression ? resolveFormulaReferences(query, sheetId, String(config.expression), pending) : []
  }
}

/** A sheet can materialize a previously unresolved target, including one with an explicit base claim. */
export async function assertIncomingFieldReferences(
  query: ObjectOrgQuery, sheetId: string, baseId: string | null,
): Promise<void> {
  if (!isMultiOrgStrict()) return
  const { rows } = await query(
    `SELECT sheet_id, property FROM meta_fields
      WHERE NOT EXISTS (SELECT 1 FROM meta_sheets WHERE id = $1)
        AND (jsonb_typeof(property) IN ('string', 'array')
             OR $1 IN (property ->> 'foreignSheetId', property ->> 'foreignDatasheetId', property ->> 'datasheetId',
                       btrim(property ->> 'foreignSheetId', $2), btrim(property ->> 'foreignDatasheetId', $2),
                       btrim(property ->> 'datasheetId', $2)))`,
    [sheetId, JS_TRIM_WHITESPACE],
  )
  // Legacy rows can hold a JSON string. Decode them just as the reader does, including invalid JSON.
  const sources = (rows as { sheet_id: string; property: unknown }[])
    .filter(row => [row.property].flat().some(value => referencedSheetIds(normalizeJson(value)).includes(sheetId)))
    .map(row => row.sheet_id)
  if (!sources.length) return
  if (!baseId) throw new CrossOrgReferenceError()
  await assertSheetReferences(query, { baseId }, sources)
}
