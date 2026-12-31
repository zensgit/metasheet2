import type { StockPrepFillHistoryRow } from '../api/client'
import type { MetaField, MetaRecord } from '../types'
import { isBulkFillEmpty, planBulkFill } from './bulk-fill-plan'
import { resolveSelectFieldOptions } from './field-config'
import type { RangeChange } from './grid-range-fill'
import type { FillHistoryLabelKey } from './meta-bulk-edit-labels'

type PreviousEntry = StockPrepFillHistoryRow['candidates'][number]

export interface FillHistorySession {
  targets: { row: MetaRecord; label: string }[]
  fields: MetaField[]
  current(): boolean
  read(signal: AbortSignal): Promise<StockPrepFillHistoryRow[]>
  commit(changes: RangeChange[]): Promise<unknown>
}

function previewEntry(row: MetaRecord, fields: MetaField[], blank: Set<string>, entry: PreviousEntry) {
  const missingOptions: string[] = []
  const values = fields.flatMap(field => {
    const value = entry.values[field.id]
    if (entry.missingOptionFieldIds.includes(field.id) || (field.type === 'select' && value != null
      && !(field.options ?? resolveSelectFieldOptions(field.property)).some(option => option.value === value))) {
      missingOptions.push(field.name)
      return []
    }
    if ((typeof value !== 'string' && !Number.isFinite(value)) || isBulkFillEmpty(value)) return []
    return [{ fieldId: field.id, name: field.name, value }]
  })
  // The server sees the unmasked target. The grid may also hold an unsaved edit.
  const offered = values.filter(value => blank.has(value.fieldId))
  const plan = offered.length ? planBulkFill({
    rows: [row], recordIds: [row.id], values: offered, fields, onlyEmpty: true, canEdit: true,
  }) : null
  const changes: RangeChange[] = (plan?.cells ?? []).map(({ recordId, fieldId, value, expectedVersion }) =>
    ({ recordId, fieldId, value, expectedVersion }))
  const cells = values.map(value => ({ ...value, fill: changes.some(cell => cell.fieldId === value.fieldId) }))
  const { projectNo, updatedAt, sameProject, componentName, componentSpec, specDiffers } = entry
  return { projectNo, updatedAt, sameProject, componentName, componentSpec, specDiffers, cells, changes, missingOptions }
}

export function previewFillHistory(session: FillHistorySession, rows: StockPrepFillHistoryRow[]) {
  const byId = new Map(rows.map(row => [row.recordId, row]))
  if (rows.length !== session.targets.length || byId.size !== rows.length) throw new Error('INVALID_FILL_HISTORY')
  return session.targets.map(({ row, label }) => {
    const source = byId.get(row.id)
    if (!source || !Array.isArray(source.candidates) || source.candidates.length > 3) throw new Error('INVALID_FILL_HISTORY')
    const reason: FillHistoryLabelKey | null = row.locked ? 'readonly' : source.version !== null && row.version !== source.version ? 'changed'
      : source.reason ?? (source.version === null ? 'readonly' : source.candidates.length ? null : 'no_history')
    const blank = new Set(source.blankFieldIds)
    const entries = reason ? [] : source.candidates
      .slice(0, session.targets.length === 1 ? 3 : 1)
      .map(entry => previewEntry(row, session.fields, blank, entry))
    return { id: row.id, label, reason, entries }
  })
}
