import { isMultiOrgStrict } from '../org/multi-org-mode'
import type { ObjectOrgQuery } from '../org/object-org'
import { assertBaseReferences, assertSheetReferences, CrossOrgReferenceError } from '../org/reference-wall'
import { mapFieldType, normalizeJson } from './field-codecs'

export type PendingField = { id: string; type: string; property?: unknown }

const sheetKeys = ['foreignSheetId', 'foreignDatasheetId', 'datasheetId']
const linkKeys = ['linkFieldId', 'relatedLinkFieldId', 'linkedFieldId', 'sourceFieldId']
const targetKeys = ['targetFieldId', 'lookUpTargetFieldId', 'lookupTargetFieldId', 'lookupFieldId', 'mirrorFieldId', 'mirrorOf']

// JSON-path scans compare stored strings verbatim. Field readers also follow trimmed ids.
export function referenceIds(values: unknown[]): string[] {
  const ids = new Set<string>()
  for (const value of values) {
    if (typeof value !== 'string' || !value) continue
    ids.add(value)
    if (value.trim()) ids.add(value.trim())
  }
  return [...ids]
}

export function referencedSheetIds(config: Record<string, unknown>): string[] {
  return referenceIds(sheetKeys.map(key => config[key]))
}

/** Every stored spelling, even if another alias takes precedence when the field is read. */
export function relationReferences(property: unknown) {
  const config = normalizeJson(property)
  const links = referenceIds(linkKeys.map(key => config[key]))
  return {
    sheets: referencedSheetIds(config),
    bases: referenceIds([config.foreignBaseId]),
    links,
    fields: referenceIds([
      ...links,
      ...targetKeys.map(key => config[key]),
      ...['filters', 'conditions', 'filterConditions', 'visibilityRule', 'requiredWhen']
        .flatMap(key => config[key]).map(condition => normalizeJson(condition).fieldId),
      ...[config.aiShortcut].flat().flatMap(shortcut => normalizeJson(shortcut).sourceFieldIds),
    ]),
    viewId: config.assistantAuthoringViewId,
  }
}

/** `stored` is the property this field had before: what it named may be gone, but not of another organization. */
export async function assertRelationFieldReferences(
  query: ObjectOrgQuery, sheetId: string, type: string, property: unknown, pending: readonly PendingField[] = [], stored?: unknown,
): Promise<void> {
  if (!isMultiOrgStrict()) return
  const { sheets, bases, links, fields, viewId } = relationReferences(property)
  const before = relationReferences(stored)
  if (fields.length) {
    const result = await query('SELECT id, sheet_id, type, property FROM meta_fields WHERE id = ANY($1::text[])', [fields])
    const rows = result.rows as Array<PendingField & { sheet_id: string }>
    const byId = new Map(rows.map(row => [row.id, row]))
    const computed = type === 'lookup' || type === 'rollup'
    for (const id of fields) {
      const kept = before.fields.includes(id)
      // A single transaction can create a lookup before its link, or a rule before its controlling field.
      const row = byId.get(id)
      const field = row ?? pending.find(candidate => candidate.id === id)
      if (!field) {
        if (kept) continue
        throw new CrossOrgReferenceError()
      }
      const owner = row ? row.sheet_id : sheetId
      sheets.push(owner)
      if (!computed || !links.includes(id)) continue
      const link = relationReferences(field.property)
      if (owner === sheetId && mapFieldType(field.type) === 'link' && link.sheets.length) {
        // The target is what the link names, not what is added here.
        sheets.push(...link.sheets)
        before.sheets.push(...link.sheets)
        bases.push(...link.bases)
        before.bases.push(...link.bases)
      } else if (!kept) throw new CrossOrgReferenceError()
    }
  }
  if (typeof viewId === 'string' && viewId) {
    const { rows } = await query('SELECT sheet_id FROM meta_views WHERE id = $1', [viewId])
    const view = rows[0] as { sheet_id: string } | undefined
    if (view) sheets.push(view.sheet_id)
    else if (before.viewId !== viewId) throw new CrossOrgReferenceError()
  }
  await assertSheetReferences(query, { sheetId }, sheets, before.sheets)
  await assertBaseReferences(query, { sheetId }, bases, before.bases)
}
