import { isMultiOrgStrict } from '../org/multi-org-mode'
import type { ObjectOrgQuery } from '../org/object-org'
import { assertSheetReferences, CrossOrgReferenceError } from '../org/reference-wall'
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

/** Explicit field ids, including links and criteria used by relation formulas. */
function namedFieldIds(expression: string): Set<string> {
  const ids = new Set(extractFormulaRefs(expression))
  const relation = parseRelationAggregationCall(expression.startsWith('=') ? expression.slice(1) : expression)
  if (relation) {
    ids.add(relation.linkFieldId)
    ids.add(relation.targetFieldId)
    ids.add(relation.criteria.fieldId)
  }
  return ids
}

/** The inputs of a formula that exist. One that is gone is refused unless the stored expression named it. */
export async function resolveFormulaReferences(
  query: ObjectOrgQuery,
  sheetId: string,
  expression: string,
  pending: readonly PendingField[] = [],
  storedExpression = '',
): Promise<FormulaReference[]> {
  if (!isMultiOrgStrict()) return []
  const ids = namedFieldIds(expression)
  if (!ids.size) return []

  const { rows } = await query('SELECT id, sheet_id, type, property FROM meta_fields WHERE id = ANY($1::text[])', [[...ids]])
  const inputs = new Map((rows as Array<PendingField & { sheet_id: string }>).map(row => [row.id, row]))
  // A copy can write a formula before the remapped link or local input.
  for (const field of pending) {
    if (ids.has(field.id) && !inputs.has(field.id)) inputs.set(field.id, { ...field, sheet_id: sheetId })
  }
  if (inputs.size !== ids.size) {
    const before = namedFieldIds(storedExpression)
    for (const id of ids) if (!inputs.has(id) && !before.has(id)) throw new CrossOrgReferenceError()
  }
  const references = [...inputs.values()].map(row => ({ fieldId: row.id, sheetId: row.sheet_id }))
  await assertSheetReferences(query, { sheetId }, references.map(ref => ref.sheetId))
  for (const input of inputs.values()) {
    const type = mapFieldType(input.type)
    if (type === 'link' || type === 'lookup' || type === 'rollup') {
      // The formula adds the input, not what the settings of the input name.
      await assertRelationFieldReferences(
        query, input.sheet_id, type, input.property, input.sheet_id === sheetId ? pending : [], input.property,
      )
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

// Exported apart from its declaration: the writers' pinned digests read the declaration's text.
export { namedFieldIds }
