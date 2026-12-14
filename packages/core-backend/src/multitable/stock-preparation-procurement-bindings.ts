import { getObjectFieldId } from './provisioning'
import { normalizeProperty } from './record-duplicate-guard'
import { readManualRowsHostRegistry, type ManualRowsQueryFn } from './stock-preparation-manual-rows-gate'
import { STOCK_PREPARATION_PROJECT_SHEET_PLUGIN } from './stock-preparation-project-sheet-schema-clamp'

const requiredShape = {
  projectNo: ['string', 'plm_system'],
  active: ['boolean', 'plm_system'],
  componentSourceId: ['string', 'plm_system'],
  componentCode: ['string', 'plm_system'],
  componentName: ['string', 'plm_system'],
  makeOrBuy: ['select', 'human_preserved'],
  procurementReply: ['string', 'human_preserved'],
  procurementDone: ['boolean', 'human_preserved'],
  procurementReplyDate: ['date', 'human_preserved'],
  warehouseDone: ['boolean', 'human_preserved'],
} as const

// Optional customer-pack columns are never part of the
// default assistant projection or a writable follow-up source.
const purchaseQueryShape = {
  ...requiredShape,
  ext_supplier: ['string', 'human_preserved'],
  ext_delivery_date: ['date', 'human_preserved'],
  ext_amount_cny: ['number', 'human_preserved'],
} as const

const bomReviewShape = {
  projectNo: requiredShape.projectNo,
  active: requiredShape.active,
  componentCode: requiredShape.componentCode,
  componentName: requiredShape.componentName,
  parentComponentCode: ['string', 'plm_system'],
  path: ['string', 'plm_system'],
} as const

const occurrenceShape = {
  ...bomReviewShape,
  idempotencyKey: ['string', 'plm_system'],
  componentSourceId: requiredShape.componentSourceId,
  parentSourceId: ['string', 'plm_system'],
  sourceVersion: ['string', 'plm_system'],
  lastPlmRefreshRunId: ['string', 'plm_system'],
  lastPlmRefreshAt: ['date', 'plm_system'],
} as const

type LogicalField = keyof typeof purchaseQueryShape | keyof typeof occurrenceShape
type FieldLike = { id: string; type: string; property?: unknown }

/** The native grid opened from an assistant evidence link must reject an inaccessible procurement view. */
export async function isRegisteredProcurementGrid(query: ManualRowsQueryFn, sheetId: string): Promise<boolean> {
  const host = await readManualRowsHostRegistry(query, sheetId)
  if (host.kind === 'unreadable') throw new Error('Cannot verify procurement grid registration')
  if (host.kind !== 'present' || host.row.pluginName !== STOCK_PREPARATION_PROJECT_SHEET_PLUGIN) return false
  const objectId = host.row.objectId
  return typeof objectId === 'string' && (objectId === 'plm_stock_preparation_main'
    || /^plm_stock_preparation_sandbox(?:_[a-zA-Z0-9_-]+)?$/.test(objectId))
}

/** Project and shared targets both use the host provisioning registry's hashed field IDs. */
export async function resolveProcurementFieldBindings(
  query: ManualRowsQueryFn,
  sheetId: string,
  fields: ReadonlyArray<FieldLike>,
  readableFieldIds: ReadonlySet<string>,
  purpose: 'procurement' | 'purchaseQuery' | 'bomReview' | 'bomOccurrence' = 'procurement',
): Promise<Partial<Record<LogicalField, string>>> {
  const host = await readManualRowsHostRegistry(query, sheetId)
  if (host.kind !== 'present' || host.row.pluginName !== STOCK_PREPARATION_PROJECT_SHEET_PLUGIN) return {}
  const { projectId, objectId } = host.row
  if (typeof projectId !== 'string' || !projectId || typeof objectId !== 'string' || !objectId) return {}

  const byId = new Map(fields.map(field => [field.id, field]))
  const bindings: Partial<Record<LogicalField, string>> = {}
  const shape = { procurement: requiredShape, purchaseQuery: purchaseQueryShape, bomReview: bomReviewShape, bomOccurrence: occurrenceShape }[purpose]
  for (const [logical, [type, ownership]] of Object.entries(shape)) {
    const key = logical as LogicalField
    const id = getObjectFieldId(projectId, objectId, key)
    if (!readableFieldIds.has(id)) continue
    const field = byId.get(id)
    const stanza = normalizeProperty(normalizeProperty(field?.property)?.stockPreparation)
    if (field?.type !== type || stanza?.ownership !== ownership) continue
    if (key.startsWith('ext_') && (stanza.extension !== true || stanza.preserveOnRefresh !== true
      || typeof stanza.packId !== 'string' || !/^[a-z][a-z0-9-]{1,31}$/.test(stanza.packId)
      || !Number.isSafeInteger(stanza.packVersion) || Number(stanza.packVersion) < 1)) continue
    if (key === 'makeOrBuy') {
      const source = normalizeProperty(stanza.optionSource)
      if (source?.type !== 'config_info' || source.key !== 'make_or_buy') continue
    }
    bindings[key] = id
  }
  return bindings
}
