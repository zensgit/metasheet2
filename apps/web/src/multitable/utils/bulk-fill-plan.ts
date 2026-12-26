import type { CellChange, MetaField, MetaRecord } from '../types'
import { isFieldAlwaysReadOnly, isFieldBulkEditable } from './field-permissions'
import { isRequiredEmpty } from './grid-range-fill'

export interface BulkFillValue { fieldId: string; value: unknown }
export interface BulkFillPreviewCell extends CellChange { before: unknown; expectedVersion: number }
export interface BulkFillPlan {
  cells: BulkFillPreviewCell[]
  recordIds: string[]
  skipped: Array<{ recordId: string; reason: 'missing' | 'readonly' | 'unchanged' }>
  skippedRequiredFields: boolean
}

export function isBulkFillEmpty(value: unknown): boolean {
  return value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0)
}

function copy(value: unknown): unknown {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

export function planBulkFill(input: {
  rows: MetaRecord[]
  recordIds: string[]
  fields: MetaField[]
  values: BulkFillValue[]
  onlyEmpty: boolean
  canEdit: boolean
  fieldPermissions?: Record<string, { readOnly?: boolean }>
}): BulkFillPlan {
  if (!input.values.length || new Set(input.values.map(value => value.fieldId)).size !== input.values.length) {
    throw new Error('INVALID_FIELDS')
  }
  const fields = new Map(input.fields.map(field => [field.id, field]))
  const values = input.values.filter(({ fieldId, value }) => {
    const field = fields.get(fieldId)
    if (!field || isFieldAlwaysReadOnly(field) || !isFieldBulkEditable({
      field, canEdit: input.canEdit, fieldPermission: input.fieldPermissions?.[field.id],
    })) throw new Error('READONLY_FIELD')
    return !isRequiredEmpty(field, value)
  })
  const rows = new Map(input.rows.map(row => [row.id, row]))
  const plan: BulkFillPlan = { cells: [], recordIds: [], skipped: [], skippedRequiredFields: values.length < input.values.length }
  for (const recordId of new Set(input.recordIds)) {
    const row = rows.get(recordId)
    if (!row || !Number.isSafeInteger(row.version) || row.version < 0) {
      plan.skipped.push({ recordId, reason: 'missing' })
      continue
    }
    if (row.locked) {
      plan.skipped.push({ recordId, reason: 'readonly' })
      continue
    }
    const cells = values.flatMap(({ fieldId, value }) => {
      const before = row.data[fieldId]
      if (input.onlyEmpty && !isBulkFillEmpty(before)) return []
      if (JSON.stringify(before ?? null) === JSON.stringify(value ?? null)) return []
      return [{ recordId, fieldId, value: copy(value), before: copy(before), expectedVersion: row.version }]
    })
    if (!cells.length) plan.skipped.push({ recordId, reason: 'unchanged' })
    else { plan.cells.push(...cells); plan.recordIds.push(recordId) }
  }
  return plan
}

export function bulkFillChanges(plan: BulkFillPlan, recordIds = plan.recordIds): CellChange[] {
  const selected = new Set(recordIds)
  return plan.cells.filter(cell => selected.has(cell.recordId)).map(({ before: _before, ...change }) => ({ ...change, value: copy(change.value) }))
}
