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

/** Check every stored spelling, even if another alias takes precedence when the field is read. */
export async function assertRelationFieldReferences(
  query: ObjectOrgQuery, sheetId: string, type: string, property: unknown, pending: readonly PendingField[] = [],
): Promise<void> {
  if (!isMultiOrgStrict()) return
  const config = normalizeJson(property)
  const sheets = referencedSheetIds(config)
  const bases = referenceIds([config.foreignBaseId])
  const links = referenceIds(linkKeys.map(key => config[key]))
  const fields = new Set([
    ...links, ...referenceIds(targetKeys.map(key => config[key])),
    ...referenceIds(['filters', 'conditions', 'filterConditions', 'visibilityRule', 'requiredWhen']
      .flatMap(key => config[key]).map(condition => normalizeJson(condition).fieldId)),
    ...referenceIds([config.aiShortcut].flat().flatMap(shortcut => normalizeJson(shortcut).sourceFieldIds)),
  ])
  if (fields.size) {
    const result = await query('SELECT id, sheet_id, type, property FROM meta_fields WHERE id = ANY($1::text[])', [[...fields]])
    const rows = result.rows as Array<PendingField & { sheet_id: string }>
    const byId = new Map(rows.map(row => [row.id, row]))
    const computed = type === 'lookup' || type === 'rollup'
    for (const id of fields) {
      // A single transaction can create a lookup before its link, or a rule before its controlling field.
      const stored = byId.get(id)
      const field = stored ?? pending.find(row => row.id === id)
      if (!field) throw new CrossOrgReferenceError()
      const owner = stored ? stored.sheet_id : sheetId
      sheets.push(owner)
      if (computed && links.includes(id)) {
        if (owner !== sheetId || mapFieldType(field.type) !== 'link') throw new CrossOrgReferenceError()
        const link = normalizeJson(field.property)
        const targets = referencedSheetIds(link)
        if (!targets.length) throw new CrossOrgReferenceError()
        sheets.push(...targets)
        bases.push(...referenceIds([link.foreignBaseId]))
      }
    }
  }
  if (typeof config.assistantAuthoringViewId === 'string' && config.assistantAuthoringViewId) {
    const { rows } = await query('SELECT sheet_id FROM meta_views WHERE id = $1', [config.assistantAuthoringViewId])
    const view = rows[0] as { sheet_id: string } | undefined
    if (!view) throw new CrossOrgReferenceError()
    sheets.push(view.sheet_id)
  }
  await assertSheetReferences(query, { sheetId }, sheets)
  await assertBaseReferences(query, { sheetId }, bases)
}
