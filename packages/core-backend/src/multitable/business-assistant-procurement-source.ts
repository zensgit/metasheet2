import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  collectLeafConditions, compareMetaSortValue, evaluateFilterNode, evaluateMetaFilterCondition,
  parseMetaFilterInfo, parseMetaSortRules,
} from '../routes/univer-meta'
import type { ResolvedRequestAccess } from './access'
import { EmptyTableError } from './business-assistant-empty-table'
import type { AssistantPurchaseQuery } from './business-assistant-purchase-query'
import { assistantSessionAuthorityCurrent, isBusinessAssistantEnabled, readBusinessAssistantMode } from './business-assistant-policy'
import { changedAssistantShortcutFieldIds } from './ai-shortcut-config'
import { normalizeJson } from './field-codecs'
import { loadFieldsForSheet, loadSheetRow, tryResolveView } from './loaders'
import { deriveFieldPermissions, deriveViewPermissions } from './permission-derivation'
import {
  loadDeniedRecordIds, loadFieldPermissionScopeMap, loadRowLevelReadDenyEnabledStrict,
  loadViewPermissionScopeMap, resolveSheetCapabilitiesForAccess, type QueryFn,
} from './permission-service'
import { applyPersonalViewOverlay, fetchPersonalViewConfigsForViews, isPersonalViewsEnabled } from './personal-view-config'
import { getObjectSheetId, getObjectViewId } from './provisioning'
import { readManualRowsHostRegistry } from './stock-preparation-manual-rows-gate'
import { findBomOccurrenceTarget, matchesBomOccurrence, resolveRegisteredOccurrence } from './stock-preparation-bom-occurrence'
import { resolveProcurementFieldBindings } from './stock-preparation-procurement-bindings'
import { STOCK_PREPARATION_PROJECT_SHEET_PLUGIN } from './stock-preparation-project-sheet-schema-clamp'

const objectId = z.string().min(1).max(50)
export const assistantProcurementSourceSchema = z.object({
  sheetId: objectId, viewId: objectId, projectNo: z.string().trim().min(1).max(200),
  purchaseOption: z.string().min(1).max(256),
  intent: z.enum(['unanswered_purchases', 'unfinished_purchases', 'unanswered_unfinished_purchases']),
}).strict()
export type AssistantProcurementSource = z.infer<typeof assistantProcurementSourceSchema>
export const assistantFollowUpSourceSchema = z.union([assistantProcurementSourceSchema, z.object({
  sheetId: objectId, viewId: objectId, projectNo: z.string().trim().min(1).max(200),
  intent: z.literal('bom_occurrence'), reviewKey: z.string().regex(/^[0-9a-f]{32}$/),
}).strict()])
export type AssistantFollowUpSource = z.infer<typeof assistantFollowUpSourceSchema>
export type AssistantProcurementDisclosure = {
  occurrenceStamp?: string
  fieldIds: string[]
  fieldIdentities: Array<[string, string]>
  personalActorId: string | null
  targetIdentity: string
  recordIdentities: Array<[string, string]>
}
export class AssistantProcurementSourceUnavailable extends Error {
  constructor() { super('Procurement source currently unavailable') }
}
function unavailable(): never { throw new AssistantProcurementSourceUnavailable() }

export const procurementPageSize = 200
const scanLimit = 10000
// A computed, relational, or person-display ordering requires materialization with its own ACLs.
// Follow-up creation accepts only filters and sort keys that the grid evaluates on stored scalar values.
const storedScalars = new Set(['string', 'longText', 'select', 'boolean', 'number', 'date', 'dateTime', 'currency', 'rating', 'percent', 'duration'])
const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const label = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null
const needsUnfinished = (intent: AssistantFollowUpSource['intent'] | 'all_purchases') =>
  intent === 'unfinished_purchases' || intent === 'unanswered_unfinished_purchases'

export async function resolveAssistantProcurementContext(
  query: QueryFn, session: ResolvedRequestAccess, source: AssistantFollowUpSource | AssistantPurchaseQuery,
  original?: AssistantProcurementDisclosure,
) {
  const { sheetId, viewId, projectNo, intent } = source
  const tenant = session.authenticatedTenantId
  if (!isBusinessAssistantEnabled() || !tenant || !await assistantSessionAuthorityCurrent(query, session)) unavailable()
  if (original?.personalActorId && original.personalActorId !== session.userId) unavailable()
  const { capabilities, sheetLiveness } = await resolveSheetCapabilitiesForAccess(query, sheetId, session)
  if (!capabilities.canRead || sheetLiveness !== 'live' || await readBusinessAssistantMode(query, sheetId) !== 'inherit') unavailable()

  const host = await readManualRowsHostRegistry(query, sheetId)
  const projectId = tenant + ':integration-core'
  if (host.kind !== 'present' || host.row.projectId !== projectId || host.row.pluginName !== STOCK_PREPARATION_PROJECT_SHEET_PLUGIN
    || typeof host.row.objectId !== 'string' || getObjectSheetId(projectId, host.row.objectId) !== sheetId) unavailable()
  const object = host.row.objectId
  if (object.startsWith('plm_stock_preparation_sandbox_p_')) {
    const projectHash = createHash('sha256').update(tenant + ':' + projectNo).digest('hex').slice(0, 24)
    if (object !== 'plm_stock_preparation_sandbox_p_' + projectHash) unavailable()
  } else if (object !== 'plm_stock_preparation_main' && !/^plm_stock_preparation_sandbox(?:_[a-zA-Z0-9_-]+)?$/.test(object)) unavailable()
  // The project board selects the fill view when provisioned, the object's default otherwise.
  // The explicit per-call cache also avoids transaction reads seeing another request's view metadata.
  const viewCache = new Map()
  const fillView = await tryResolveView(query, getObjectViewId(projectId, object, 'prep-fill'), viewCache)
  const sharedView = fillView ?? await tryResolveView(query, getObjectViewId(projectId, object, 'default'), viewCache)
  const sheet = await loadSheetRow(query, sheetId, undefined, session)
  if (!sheet?.baseId || sharedView?.sheetId !== sheetId || sharedView.id !== viewId) unavailable()
  const viewScope = await loadViewPermissionScopeMap(query, [viewId], session.userId)
  const viewPermission = deriveViewPermissions([sharedView], capabilities, viewScope)[viewId]
  if (!viewPermission?.canAccess) unavailable()
  const overlay = isPersonalViewsEnabled()
    ? (await fetchPersonalViewConfigsForViews(query, [viewId], session.userId)).get(viewId) : undefined
  const view = applyPersonalViewOverlay(sharedView, overlay)
  const fields = await loadFieldsForSheet(query, sheetId, undefined, session)
  const scope = await loadFieldPermissionScopeMap(query, sheetId, session.userId)
  const security = deriveFieldPermissions(fields, capabilities, { hiddenFieldIds: [], fieldScopeMap: scope })
  const display = deriveFieldPermissions(fields, capabilities, { hiddenFieldIds: view.hiddenFieldIds ?? [], fieldScopeMap: scope })
  const changedShortcuts = await changedAssistantShortcutFieldIds(query, sheetId)
  const readable = new Set(fields.filter(field => !changedShortcuts.has(field.id) && security[field.id]?.visible && storedScalars.has(field.type) && field.property?.aiShortcut === undefined).map(field => field.id))
  const occurrenceRead = source.intent === 'bom_occurrence'
  const declaration = occurrenceRead ? findBomOccurrenceTarget(source.reviewKey) : null
  const occurrence = declaration ? await resolveRegisteredOccurrence(query, session, declaration) : null
  if (occurrenceRead && (!occurrence || occurrence.sheetId !== sheetId || occurrence.viewId !== viewId || occurrence.projectNo !== projectNo)) unavailable()
  const aggregate = 'filters' in source
  const purpose = occurrenceRead ? 'bomOccurrence' : aggregate ? 'purchaseQuery' : 'procurement'
  const bindings = await resolveProcurementFieldBindings(query, sheetId, fields, readable, purpose)
  const required = occurrenceRead
    ? [bindings.projectNo, bindings.active, bindings.componentCode, bindings.componentSourceId, bindings.parentSourceId, bindings.path,
      bindings.sourceVersion, bindings.lastPlmRefreshRunId, bindings.idempotencyKey, ...(occurrence?.lastPlmRefreshAt ? [bindings.lastPlmRefreshAt] : [])]
    : [bindings.projectNo, bindings.active, bindings.makeOrBuy]
  if (!occurrenceRead && intent !== 'all_purchases') required.push(bindings.procurementReply)
  if (aggregate) {
    const extra = []
    if (source.filters.report) {
      extra.push(bindings.procurementDone, bindings.procurementReply, bindings.ext_delivery_date)
      if (source.filters.report === 'suppliers') extra.push(bindings.ext_supplier)
    }
    if (source.filters.supplier || source.filters.groupSupplier) extra.push(bindings.ext_supplier)
    if (source.filters.replyDateFrom || source.filters.replyDateTo) extra.push(bindings.procurementReplyDate)
    if (source.filters.deliveryWindow || source.filters.deliveryFrom || source.filters.deliveryTo) extra.push(bindings.ext_delivery_date)
    if (source.filters.deliveryWindow === 'overdue') extra.push(bindings.procurementDone)
    if (source.filters.sumCny) extra.push(bindings.ext_amount_cny)
    if (extra.some(id => !id || !display[id]?.visible)) {
      throw new EmptyTableError(422, 'PURCHASE_FILTER_UNAVAILABLE', 'A requested purchase filter is unavailable')
    }
    required.push(...extra)
  }
  if (needsUnfinished(intent)) required.push(bindings.procurementDone, bindings.procurementReplyDate)
  const visible = occurrenceRead ? [bindings.projectNo, bindings.componentCode] : required.filter(id => id !== bindings.active)
  if (required.some(id => !id) || visible.some(id => !id || !display[id]?.visible)) unavailable()
  const fieldMap = new Map(fields.map(f => [f.id, f]))
  const options = fieldMap.get(bindings.makeOrBuy!)?.options?.map(option => option.value) ?? []
  if (!occurrenceRead && (options.some(value => typeof value !== 'string' || !value.trim()) || new Set(options).size !== options.length
    || !options.includes(source.purchaseOption)
    || (aggregate && (source.projectFieldId !== bindings.projectNo || source.fieldId !== bindings.makeOrBuy)))) {
    if (aggregate) throw new EmptyTableError(409, 'PURCHASE_CHOICE_CHANGED', 'Choose the current purchase option again')
    unavailable()
  }
  const filter = parseMetaFilterInfo(view.filterInfo)
  const sort = parseMetaSortRules(view.sortInfo)
  const deps = [...new Set([
    ...(required as string[]), ...collectLeafConditions(filter).map(c => c.fieldId), ...sort.map(rule => rule.fieldId),
  ])].sort()
  if (deps.some(id => !readable.has(id)) || original?.fieldIds.some(id => !readable.has(id))) unavailable()
  const tracked = [...new Set([...deps, ...(original?.fieldIds ?? [])])]
  const { rows: fieldRows } = await query(
    'SELECT id, EXTRACT(EPOCH FROM created_at)::text AS birth FROM meta_fields WHERE sheet_id = $1 AND id = ANY($2::text[])',
    [sheetId, tracked],
  )
  const births = new Map((fieldRows as Array<{ id: string; birth: string }>).map(f => [f.id, f.birth]))
  if (tracked.some(id => !births.get(id))) unavailable()
  const originalBirths = new Map(original?.fieldIdentities)
  if (original?.fieldIds.some(id => originalBirths.get(id) !== births.get(id))) unavailable()
  const identity = await query(
    `SELECT EXTRACT(EPOCH FROM s.created_at)::text AS sheet_birth, EXTRACT(EPOCH FROM v.created_at)::text AS view_birth
     FROM meta_sheets s JOIN meta_views v ON v.sheet_id = s.id WHERE s.id = $1 AND v.id = $2 AND s.deleted_at IS NULL`,
    [sheetId, viewId],
  )
  const incarnation = identity.rows[0] as { sheet_birth?: string; view_birth?: string } | undefined
  if (!incarnation?.sheet_birth || !incarnation.view_birth) unavailable()
  const targetIdentity = digest([sheet.baseId, sheetId, viewId, incarnation])
  if (original && original.targetIdentity !== targetIdentity) unavailable()
  const disclosure: AssistantProcurementDisclosure = {
    fieldIds: deps, fieldIdentities: deps.map(id => [id, births.get(id)!]), personalActorId: overlay ? session.userId : null, targetIdentity, recordIdentities: [],
  }
  const stampInputs = [tenant, source, object, sheet.baseId, view.filterInfo, view.sortInfo, view.hiddenFieldIds, bindings, options]
  let legacyContextStamp: string | undefined
  if (occurrence && declaration) {
    // Hash the identity and the attested write. A retry can confirm them under a new execution ID.
    const receiptSource = 'sourceContentDigest' in declaration
      ? [declaration.externalSystemId, declaration.sourceContentDigest, declaration.sourceLineId, declaration.sourceLineConfig]
      : null
    disclosure.occurrenceStamp = 'v2:' + digest([
      occurrence.key, occurrence.tenantId, occurrence.projectNo, occurrence.sheetId, occurrence.viewId,
      occurrence.recordId, occurrence.componentSourceId, occurrence.parentSourceId, occurrence.path, occurrence.sourceVersion,
      occurrence.lastPlmRefreshRunId, occurrence.lastPlmRefreshAt, occurrence.idempotencyKey, receiptSource,
    ])
    // Old tables and pending drafts retained only a digest of the original JSON property order.
    // Recreate those exact bytes; current authorization, field births and source batch still apply.
    const legacyOccurrenceStamp = digest({ ...occurrence, executionId: undefined })
    if (original && original.occurrenceStamp !== disclosure.occurrenceStamp && original.occurrenceStamp !== legacyOccurrenceStamp) unavailable()
    legacyContextStamp = digest([...stampInputs, { ...disclosure, occurrenceStamp: legacyOccurrenceStamp }])
  }
  const stamp = digest([...stampInputs, disclosure])
  return {
    sheet, capabilities, view, viewPermission, filter, sort, fieldMap, display, bindings, options, disclosure, stamp, legacyContextStamp, occurrence,
    sharedHiddenFieldIds: sharedView.hiddenFieldIds ?? [],
  }
}

type ProcurementContext = Awaited<ReturnType<typeof resolveAssistantProcurementContext>>

export async function loadProcurementViewRows(
  query: QueryFn, session: ResolvedRequestAccess, context: ProcurementContext,
  source: Pick<AssistantProcurementSource, 'sheetId' | 'projectNo'>,
  selection: 'aggregate' | 'draft' | readonly string[],
) {
  const { sheetId, projectNo } = source
  const { filter, sort, fieldMap, bindings } = context
  const selected = typeof selection === 'string' ? undefined : selection
  const result = selected
    ? await query('SELECT id, version, data, created_at, EXTRACT(EPOCH FROM created_at)::text AS birth FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[]) ORDER BY created_at, id', [sheetId, selected])
    : await query('SELECT id, version, data, created_at, EXTRACT(EPOCH FROM created_at)::text AS birth FROM meta_records WHERE sheet_id = $1 ORDER BY created_at, id LIMIT $2', [sheetId, scanLimit + 1])
  if (result.rows.length > scanLimit) {
    if (selection === 'aggregate') throw new EmptyTableError(413, 'ASSISTANT_VIEW_TOO_LARGE', 'View exceeds the assistant processing limit')
    unavailable()
  }
  const now = Date.now()
  let rows = (result.rows as Array<{id: string; version: number; data: unknown; created_at: Date | null; birth: string | null}>)
    .map(row => ({ ...row, data: normalizeJson(row.data) }))
    .filter(row => evaluateMetaFilterCondition('string', row.data[bindings.projectNo!],
      { fieldId: bindings.projectNo!, operator: 'is', value: projectNo })
      && (!filter || evaluateFilterNode(filter, c => evaluateMetaFilterCondition(fieldMap.get(c.fieldId)!.type, row.data[c.fieldId], c, now))))
  if (!selected && sort.length) {
    rows.sort((left, right) => {
      for (const key of sort) {
        const result = compareMetaSortValue(fieldMap.get(key.fieldId)!.type, left.data[key.fieldId], right.data[key.fieldId], key.desc)
        if (result) return result
      }
      if (left.created_at && right.created_at) {
        const delta = left.created_at.getTime() - right.created_at.getTime()
        if (delta) return delta
      }
      return left.id.localeCompare(right.id)
    })
  }
  // Drafts use the first project window, taken before per-row permissions.
  // Only allow a full-view answer to offer that action if both scopes coincide.
  const fitsDraftWindow = rows.length <= procurementPageSize
  if (selection === 'draft') rows = rows.slice(0, procurementPageSize)
  const deny = !session.isAdminRole && await loadRowLevelReadDenyEnabledStrict(query, sheetId)
    ? await loadDeniedRecordIds(query, sheetId, session.userId, rows.map(row => row.id)) : new Set<string>()
  return { rows: rows.filter(row => !deny.has(row.id) && label(row.data[bindings.projectNo!]) === projectNo), fitsDraftWindow }
}

export async function resolveAssistantProcurementSource(
  query: QueryFn, session: ResolvedRequestAccess, source: AssistantFollowUpSource,
  recordIds?: readonly string[], original?: AssistantProcurementDisclosure, exporting = false,
) {
  if (recordIds && (recordIds.length > procurementPageSize || !original)) unavailable()
  const { intent } = source
  const context = await resolveAssistantProcurementContext(query, session, source, original)
  const { sheet, capabilities, display, bindings, disclosure, stamp, legacyContextStamp, occurrence, sharedHiddenFieldIds } = context
  // Personal views can reveal columns omitted from the shared grid's export.
  const visibleField = (id?: string) => id && display[id]?.visible === true ? id : null
  const nameField = occurrence ? null : visibleField(bindings.componentName)
  const codeField = visibleField(bindings.componentCode)
  const includeName = nameField && (!exporting || !sharedHiddenFieldIds.includes(nameField))
  const includeCode = codeField && (!exporting || !sharedHiddenFieldIds.includes(codeField))
  const selected = occurrence ? [occurrence.recordId].filter(id => !recordIds || recordIds.includes(id)) : recordIds
  const { rows } = await loadProcurementViewRows(query, session, context, source, selected ?? 'draft')
  const births = new Map(original?.recordIdentities)
  const records = rows.flatMap(row => {
    if (original && (!row.birth || births.get(row.id) !== row.birth)) return []
    // After creation the task can survive a reply. The record still has to be readable in the
    // original project and the viewer's current view, including all dependencies of its original selection.
    if (occurrence) {
      const key = row.data[bindings.idempotencyKey!]
      if (typeof key !== 'string' || !key || key.startsWith('manual:') || !matchesBomOccurrence(occurrence, row, bindings)) return []
    } else if (!recordIds && source.intent !== 'bom_occurrence') {
      const reply = row.data[bindings.procurementReply!]
      if (row.data[bindings.active!] === false || row.data[bindings.makeOrBuy!] !== source.purchaseOption
        || (reply != null && typeof reply !== 'string')) return []
      if (needsUnfinished(intent) && row.data[bindings.procurementDone!] !== false) return []
      if (intent !== 'unfinished_purchases' && label(reply)) return []
    }
    // A BOM position still requires a readable, nonblank code before export masking.
    const visibleCode = codeField ? label(row.data[codeField]) : null
    if (occurrence && !visibleCode) return []
    const name = includeName ? label(row.data[nameField]) : null
    const code = includeCode ? visibleCode : null
    if (!row.birth) unavailable()
    disclosure.recordIdentities.push([row.id, row.birth])
    const itemLabel = name && code && name !== code ? `${name} · ${code}` : name ?? code
    return [{ id: row.id, version: Number(row.version), label: itemLabel }]
  })
  const sourceStamp = digest([stamp, disclosure.recordIdentities])
  return {
    baseId: sheet.baseId, stamp: occurrence ? 'v2:' + sourceStamp : sourceStamp,
    legacyStamp: legacyContextStamp && digest([legacyContextStamp, disclosure.recordIdentities]),
    records, disclosure, canExport: capabilities.canExport === true,
  }
}
