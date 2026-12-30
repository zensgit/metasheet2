import { isMultiOrgStrict } from '../org/multi-org-mode'
import type { ObjectOrgQuery } from '../org/object-org'
import { assertPrincipals } from '../org/principal-wall'
import { assertBaseReferences, assertSheetReferences, CrossOrgReferenceError } from '../org/reference-wall'
import { JS_TRIM_WHITESPACE } from '../utils/js-trim-whitespace'
import { VIEW_CONFIG_FIELD_ID_KEYED_OBJECT_KEYS, VIEW_CONFIG_FIELD_ID_LIST_KEYS } from './copy-sheet-remap'
import { isPlainObject, mapFieldType, normalizeJson } from './field-codecs'
import { resolveFormulaReferences, type FormulaReference } from './formula-references'
import { assertRelationFieldReferences, referencedSheetIds, referenceIds, type PendingField } from './relation-field-references'

function addedIds(values: unknown[], previous: unknown[]): string[] {
  const existing = new Set(referenceIds(previous))
  return referenceIds(values).filter(id => !existing.has(id))
}

function recipients(config: Record<string, unknown>): unknown[] {
  return [config.actionConfig].flat().flatMap(action => normalizeJson(action).userIds)
}

function personDefaults(config: Record<string, unknown>): unknown[] {
  return [config.defaultValue, config.defaultUserIds].flat().map(id => typeof id === 'number' ? String(id) : id)
}

/** Validate the property that will be stored. Formula writers reuse the resolved edges in the same transaction. */
export async function assertFieldReferences(
  query: ObjectOrgQuery, sheetId: string, type: string, property: unknown,
  { pending, previous, requested }: {
    pending?: readonly PendingField[]
    previous?: Pick<PendingField, 'type' | 'property'>
    requested?: unknown
  } = {},
): Promise<readonly FormulaReference[] | undefined> {
  if (!isMultiOrgStrict()) return
  const kind = mapFieldType(type)
  const config = normalizeJson(property)
  await assertRelationFieldReferences(query, sheetId, kind, config, pending)
  const before = previous && mapFieldType(previous.type) === kind ? normalizeJson(previous.property) : {}
  const userIds = addedIds(recipients(config), recipients(before))
  const groupIds = addedIds([config.restrictToMemberGroupIds].flat(), [before.restrictToMemberGroupIds].flat())
  if (kind === 'person') {
    // The HTTP and plugin patch codecs discard defaults. Provisioning and history can store them verbatim.
    const defaults = [...personDefaults(config), ...personDefaults(normalizeJson(requested))]
    userIds.push(...addedIds(defaults, personDefaults(before)))
  }
  await assertPrincipals(query, { sheetId }, { userIds, groupIds })
  if (kind === 'formula') {
    return config.expression ? resolveFormulaReferences(query, sheetId, String(config.expression), pending) : []
  }
}

/** Shared and personal views, and the fields named by conditional read rules. Filter values are literals; the people and
 *  groups of a form's sharing list have their own check (assertFormSharePrincipals). */
export async function assertConfigReferences(query: ObjectOrgQuery, sheetId: string, settings: unknown): Promise<void> {
  if (!isMultiOrgStrict()) return
  const fields: unknown[] = []
  const sheets: unknown[] = []
  const bases: unknown[] = []
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit)
    if (!isPlainObject(node)) return
    for (const [key, value] of Object.entries(node)) {
      if (key === 'value' || key === 'publicForm') continue
      if (key === 'fieldId' || key.endsWith('FieldId')) fields.push(value)
      else if (key === 'fieldIds' || key.endsWith('FieldIds') || key === 'fieldOrder' || VIEW_CONFIG_FIELD_ID_LIST_KEYS.has(key)) {
        if (Array.isArray(value)) for (const id of value) fields.push(id)
      } else if (VIEW_CONFIG_FIELD_ID_KEYED_OBJECT_KEYS.has(key) && isPlainObject(value)) {
        for (const id of Object.keys(value)) fields.push(id)
      } else if (key === 'foreignSheetId' || key === 'foreignDatasheetId' || key === 'datasheetId') sheets.push(value)
      else if (key === 'foreignBaseId') bases.push(value)
      else visit(value)
    }
  }
  const view = normalizeJson(settings)
  visit({ ...view, config: normalizeJson(view.config) })
  const ids = referenceIds(fields)
  if (ids.length) {
    const { rows } = await query('SELECT id, sheet_id FROM meta_fields WHERE id = ANY($1::text[])', [ids])
    if (rows.length !== ids.length) throw new CrossOrgReferenceError()
    for (const field of rows as Array<{ sheet_id: string }>) sheets.push(field.sheet_id)
  }
  await assertSheetReferences(query, { sheetId }, referenceIds(sheets))
  await assertBaseReferences(query, { sheetId }, referenceIds(bases))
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
