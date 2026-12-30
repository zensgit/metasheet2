import { isMultiOrgStrict } from '../org/multi-org-mode'
import type { ObjectOrgQuery } from '../org/object-org'
import { assertSheetReferences } from '../org/reference-wall'
import { mapFieldType } from './field-codecs'
import { parseRelationAggregationCall } from './relation-aggregation'
import { assertRelationFieldReferences, type PendingField } from './relation-field-references'

export type FormulaReference = { sheetId: string; fieldId: string }

const FORMULA_REF = /\{(fld_[a-zA-Z0-9_-]+)\}/g
export function extractFormulaRefs(expression: string): string[] {
  const refs: string[] = []
  const pattern = new RegExp(FORMULA_REF.source, 'g')
  let m: RegExpExecArray | null
  while ((m = pattern.exec(expression)) !== null) if (!refs.includes(m[1])) refs.push(m[1])
  return refs
}

/**
 * Field ids are globally unique. Resolve the link even if no target field exists.
 * Unknown ids stay in the expression and have no resolved dependency to store.
 */
export async function resolveFormulaReferences(
  query: ObjectOrgQuery,
  sheetId: string,
  expression: string,
  pending: readonly PendingField[] = [],
): Promise<FormulaReference[]> {
  if (!isMultiOrgStrict()) return []
  const ids = new Set(extractFormulaRefs(expression))
  const relation = parseRelationAggregationCall(expression.startsWith('=') ? expression.slice(1) : expression)
  if (relation) {
    ids.add(relation.linkFieldId)
    ids.add(relation.targetFieldId)
    ids.add(relation.criteria.fieldId)
  }
  if (!ids.size) return []

  const { rows } = await query('SELECT id, sheet_id, type, property FROM meta_fields WHERE id = ANY($1::text[])', [[...ids]])
  const inputs = new Map((rows as Array<PendingField & { sheet_id: string }>).map(row => [row.id, row]))
  // A copy can write a formula before the remapped link or local input.
  for (const field of pending) {
    if (ids.has(field.id) && !inputs.has(field.id)) inputs.set(field.id, { ...field, sheet_id: sheetId })
  }
  const references = [...inputs.values()].map(row => ({ fieldId: row.id, sheetId: row.sheet_id }))
  await assertSheetReferences(query, { sheetId }, references.map(ref => ref.sheetId))
  for (const input of inputs.values()) {
    const type = mapFieldType(input.type)
    if (type === 'link' || type === 'lookup' || type === 'rollup') {
      await assertRelationFieldReferences(query, input.sheet_id, type, input.property, input.sheet_id === sheetId ? pending : [])
    }
  }
  return references
}

/** The dependencies of a field after it was written: those of its expression, none for a field that is no formula. */
export async function replaceResolvedFormulaDependencies(
  query: ObjectOrgQuery, sheetId: string, fieldId: string, references: readonly FormulaReference[] = [],
): Promise<void> {
  await query('DELETE FROM formula_dependencies WHERE sheet_id = $1 AND field_id = $2', [sheetId, fieldId])
  await insertResolvedFormulaDependencies(query, sheetId, fieldId, references)
}

export async function insertResolvedFormulaDependencies(
  query: ObjectOrgQuery,
  sheetId: string,
  fieldId: string,
  references: readonly FormulaReference[],
): Promise<void> {
  await assertSheetReferences(query, { sheetId }, references.map(ref => ref.sheetId))
  for (const ref of references) {
    await query(
      `INSERT INTO formula_dependencies (sheet_id, field_id, depends_on_field_id, depends_on_sheet_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT ON CONSTRAINT uq_formula_dep DO NOTHING`,
      [sheetId, fieldId, ref.fieldId, ref.sheetId],
    )
  }
}
