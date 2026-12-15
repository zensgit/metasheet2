import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { compareMetaSortValue, evaluateMetaFilterCondition } from '../routes/univer-meta'
import type { MultitableCapabilities, ResolvedRequestAccess } from './access'
import { authorizeBase, createStructure, EmptyTableError, type EmptyTablePlatform } from './business-assistant-empty-table'
import { assistantFollowUpSourceSchema, AssistantProcurementSourceUnavailable, resolveAssistantProcurementSource, type AssistantProcurementDisclosure, type AssistantFollowUpSource } from './business-assistant-procurement-source'
import { isCleanDisplayName } from './display-name-hygiene'
import { deriveFieldPermissions, deriveViewPermissions, deriveRecordPermissions, type FieldLike } from './permission-derivation'
import { deriveRecordRowActions, loadFieldPermissionScopeMap, loadRecordPermissionScopeMap, loadViewPermissionScopeMap, resolveSheetCapabilitiesForAccess } from './permission-service'
import { evaluateRecordDenied, parseConditionalRules } from './permission-rule-evaluator'
import { fetchPersonalViewConfigsForViews, isPersonalViewsEnabled } from './personal-view-config'
import type { MultitableProvisioningQueryFn as Query } from './provisioning'
import { isHiddenSystemSheet } from './system-sheet-predicate'

const id = z.string().trim().min(1).max(50)
const statusValues = ['待处理', '跟进中', '已完成'] as const
// Only tables created with a dedicated date column can disclose or edit a deadline.
const workFieldIds = z.object({ status: id, owner: id, note: id, dueDate: id.optional() }).strict()
const workKeys = workFieldIds.keyof().options
type WorkKey = typeof workKeys[number]
const workTypes = { status: 'select', owner: 'string', note: 'longText', dueDate: 'date' } as const
// PostgreSQL has no year zero. Dates stay calendar strings without a timezone conversion.
const calendarDay = z.string().date().refine(day => !day.startsWith('0000-'))
// Private work records have only the bound scalar cells. A target view that needs another
// field, a nested filter, or grouped rendering cannot safely be presented as this flat list.
const targetFilter = z.object({
  conjunction: z.enum(['and', 'or']).optional(),
  conditions: z.array(z.object({
    fieldId: id, operator: z.enum(['is', 'isNot', 'contains', 'doesNotContain', 'isEmpty', 'isNotEmpty']),
    value: z.string().optional(),
  }).strict()).max(30).optional(),
}).strict()
const targetSort = z.object({ rules: z.array(z.object({ fieldId: id, desc: z.boolean().optional() }).strict()).max(workKeys.length).optional() }).strict()
const ungrouped = z.object({ fieldId: z.union([z.literal(''), z.null()]).optional(), fieldIds: z.array(z.never()).optional() }).strict()
export const followUpDraftSchema = z.object({
  baseId: id, name: z.string().trim().min(1).max(100).refine(isCleanDisplayName), source: z.lazy(() => assistantFollowUpSourceSchema),
}).strict()
export const followUpPatchSchema = z.object({
  viewId: id, version: z.number().int().positive().safe(),
  status: z.enum(statusValues).optional(),
  owner: z.string().trim().max(100).refine(s => !s.includes('\0')).optional(),
  note: z.string().max(2000).refine(s => !s.includes('\0')).optional(),
  dueDate: calendarDay.nullable().optional(),
}).strict().refine(v => workKeys.some(key => v[key] !== undefined))
type DraftInput = z.infer<typeof followUpDraftSchema>
type Patch = z.infer<typeof followUpPatchSchema>

function unavailable(): never { throw new EmptyTableError(404, 'NOT_FOUND', 'The resource is unavailable') }
function tenantOf(session: ResolvedRequestAccess) {
  if (!session.authenticatedTenantId) unavailable()
  return session.authenticatedTenantId
}
type Frozen = DraftInput & {
  targetStamp: string; sourceStamp: string; selection: Array<{ id: string; version: number }>
}
export async function previewFollowUp(query: Query, session: ResolvedRequestAccess, input: DraftInput) {
  const tenant = tenantOf(session)
  const base = await authorizeBase(query, input.baseId, session, true)
  const scope = await resolveAssistantProcurementSource(query, session, input.source)
  if (!scope.records.length) throw new EmptyTableError(409, 'FOLLOW_UP_EMPTY', 'The authorized scope contains no matching items')
  if (scope.records.length > 200) throw new EmptyTableError(413, 'FOLLOW_UP_TOO_LARGE', 'Reduce the scope and preview again')
  await query(`DELETE FROM business_assistant_follow_up_drafts WHERE id IN (
    SELECT id FROM business_assistant_follow_up_drafts WHERE definition IS NOT NULL AND expires_at <= clock_timestamp()
    ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED)`)
  const draftId = randomUUID()
  const definition: Frozen = { ...input, targetStamp: base.stamp, sourceStamp: scope.stamp, selection: scope.records.map(({ id, version }) => ({ id, version })) }
  const row = (await query(`INSERT INTO business_assistant_follow_up_drafts
    (id,actor_id,tenant_id,base_id,definition,expires_at) VALUES ($1,$2,$3,$4,$5::jsonb,clock_timestamp()+interval '30 minutes')
    RETURNING expires_at`, [draftId, session.userId, tenant, input.baseId, JSON.stringify(definition)])).rows[0] as { expires_at: Date }
  return { draftId, version: 1, baseId: input.baseId, baseName: base.name, name: input.name,
    recordCount: scope.records.length, expiresAt: row.expires_at.toISOString(),
    audience: scope.disclosure.personalActorId ? 'actor_only' : 'source_and_target', items: scope.records.map(({ label }) => ({ label })) }
}

export async function commitFollowUp(query: Query, platform: EmptyTablePlatform, session: ResolvedRequestAccess, draftId: string, version: number) {
  const tenant = tenantOf(session)
  const row = (await query(`SELECT base_id, definition, expires_at<=clock_timestamp() AS expired, sheet_id, view_id
    FROM business_assistant_follow_up_drafts WHERE id=$1 AND actor_id=$2 AND tenant_id=$3 FOR UPDATE`,
  [draftId, session.userId, tenant])).rows[0] as { base_id: string; definition: Frozen | null; expired: boolean; sheet_id: string; view_id: string } | undefined
  if (!row) unavailable()
  if (version !== 1) throw new EmptyTableError(409, 'DRAFT_VERSION_CHANGED', 'Preview the current version')
  if (row.sheet_id && row.view_id) {
    const target = await targetAccess(query, session, row.sheet_id, row.view_id, false)
    if (row.base_id !== target.config.base_id) unavailable()
    const isPosition = target.config.source.intent === 'bom_occurrence'
    const replaySource = await resolveAssistantProcurementSource(query, session, target.config.source,
      isPosition ? target.config.disclosure.recordIdentities.map(([id]) => id) : [], target.config.disclosure)
    if (isPosition && replaySource.records.length !== 1) unavailable()
    return { baseId: row.base_id, sheetId: row.sheet_id, viewId: row.view_id, replayed: true }
  }
  if (row.expired) throw new EmptyTableError(410, 'DRAFT_EXPIRED', 'Preview the scope again')
  const draft = row.definition
  if (!draft || draft.baseId !== row.base_id) unavailable()
  const base = await authorizeBase(query, draft.baseId, session, true)
  if (base.stamp !== draft.targetStamp) throw new EmptyTableError(409, 'DRAFT_TARGET_CHANGED', 'The target changed. Preview again.')
  const scope = await resolveAssistantProcurementSource(query, session, assistantFollowUpSourceSchema.parse(draft.source))
  const unchanged = scope.records.length === draft.selection.length && scope.records.every((record, index) =>
    record.id === draft.selection[index].id && record.version === draft.selection[index].version)
  const sameSource = scope.stamp === draft.sourceStamp || (scope.legacyStamp !== undefined && scope.legacyStamp === draft.sourceStamp)
  if (!unchanged || !sameSource) throw new EmptyTableError(409, 'DRAFT_SOURCE_CHANGED', 'The source changed. Preview again.')
  const result = await createStructure(query, platform, {
    kind: 'emptyTable', baseId: draft.baseId, name: draft.name,
    fields: [
      { name: '状态', type: 'select', options: [...statusValues] }, { name: '负责人', type: 'string' },
      { name: '复核意见', type: 'longText' }, { name: '跟进截止日', type: 'date' },
    ],
  }, session.userId, draftId)
  const fields = {
    status: result.fieldIds.get('状态'), owner: result.fieldIds.get('负责人'),
    note: result.fieldIds.get('复核意见'), dueDate: result.fieldIds.get('跟进截止日'),
  }
  const createdFields = (await query(
    'SELECT id, EXTRACT(EPOCH FROM created_at)::text AS birth FROM meta_fields WHERE sheet_id=$1 AND id=ANY($2::text[])',
    [result.sheetId, Object.values(fields)],
  )).rows as Array<{ id: string; birth: string }>
  if (createdFields.length !== workKeys.length || createdFields.some(field => !field.birth)) unavailable()
  const targetFieldIdentities = Object.fromEntries(createdFields.map(field => [field.id, field.birth]))
  await query(`INSERT INTO business_assistant_follow_up_tables (sheet_id,view_id,tenant_id,actor_id,source,disclosure,field_ids)
    VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb)`,
  [result.sheetId, result.viewId, tenant, session.userId, JSON.stringify(draft.source), JSON.stringify({ ...scope.disclosure, targetFieldIdentities }), JSON.stringify(fields)])
  await query(`INSERT INTO business_assistant_follow_up_items (id,sheet_id,source_record_id,position)
    SELECT gen_random_uuid(),$1,record_id,ordinality-1
    FROM unnest($2::text[]) WITH ORDINALITY AS x(record_id,ordinality)`, [result.sheetId, scope.records.map(r => r.id)])
  const claim = await query(`UPDATE business_assistant_follow_up_drafts SET definition=NULL,sheet_id=$2,view_id=$3
    WHERE id=$1 AND expires_at>clock_timestamp() RETURNING id`, [draftId, result.sheetId, result.viewId])
  if (!claim.rows.length) throw new EmptyTableError(410, 'DRAFT_EXPIRED', 'Preview the scope again')
  return { baseId: row.base_id, sheetId: result.sheetId, viewId: result.viewId, replayed: false }
}

type Config = {
  base_id: string; actor_id: string; source: AssistantFollowUpSource; disclosure: AssistantProcurementDisclosure & { targetFieldIdentities?: Record<string, string> }
  field_ids: unknown; hidden_field_ids: string[]; system_kind: string | null; description: string | null
  row_level_read_permissions_enabled: boolean; conditional_read_rules: unknown
  filter_info: unknown; sort_info: unknown; group_info: unknown; grid_export_open: boolean
}
type Item = { id: string; source_record_id: string; version: number; dueDate: string | null } & Record<Exclude<WorkKey, 'dueDate'>, string>

async function targetAccess(query: Query, session: ResolvedRequestAccess, sheetId: string, viewId: string, exporting: boolean) {
  const config = (await query(`SELECT s.base_id,t.actor_id,t.source,t.disclosure,t.field_ids,v.hidden_field_ids,
      s.system_kind,s.description,s.row_level_read_permissions_enabled,s.conditional_read_rules,
      v.filter_info,v.sort_info,v.group_info,s.grid_export_closure IS NULL AS grid_export_open
    FROM business_assistant_follow_up_tables t JOIN meta_sheets s ON s.id=t.sheet_id JOIN meta_views v ON v.id=t.view_id AND v.sheet_id=s.id
    WHERE t.tenant_id=$1 AND s.id=$2 AND v.id=$3 AND v.type='grid' AND s.deleted_at IS NULL AND NOT s.business_assistant_disabled
    FOR SHARE OF s,v,t`, [tenantOf(session), sheetId, viewId])).rows[0] as Config | undefined
  if (!config || isHiddenSystemSheet(config)) unavailable()
  const ids = workFieldIds.safeParse(config.field_ids)
  if (!ids.success) unavailable()
  const bindings = workKeys.flatMap(key => {
    const fieldId = ids.data[key]
    return fieldId ? [{ key, fieldId }] : []
  })
  const identities = config.disclosure?.targetFieldIdentities
  if (!identities || Object.keys(identities).length !== bindings.length) unavailable()
  const { fresh } = await authorizeBase(query, config.base_id, session, false)
  const viewScope = await loadViewPermissionScopeMap(query, [viewId], session.userId)
  const fieldScope = await loadFieldPermissionScopeMap(query, sheetId, session.userId)
  const fields = (await query('SELECT id,type,property,EXTRACT(EPOCH FROM created_at)::text AS birth FROM meta_fields WHERE sheet_id=$1 AND id=ANY($2::text[]) FOR SHARE',
    [sheetId, Object.values(ids.data)])).rows as Array<FieldLike & { birth: string }>
  // Working values belong to the original columns. Never reinterpret old notes or conditional
  // memberships under a replaced column, or a receipt that cannot establish the original column.
  if (fields.length !== bindings.length || fields.some(field => !field.birth || identities[field.id] !== field.birth)) unavailable()
  const overlay = isPersonalViewsEnabled() ? (await fetchPersonalViewConfigsForViews(query, [viewId], session.userId)).get(viewId) : undefined
  // A personal view may reveal a shared-hidden column on screen. Export needs both projections.
  const hiddenFieldIds = exporting
    ? [...(config.hidden_field_ids ?? []), ...(overlay?.hiddenFieldIds ?? [])]
    : overlay?.hiddenFieldIds ?? config.hidden_field_ids
  const rights: Array<{ access: ResolvedRequestAccess; capabilities: MultitableCapabilities;
    fields: ReturnType<typeof deriveFieldPermissions>; rowAction: ReturnType<typeof deriveRecordRowActions> }> = []
  for (const access of [session, { ...fresh, authenticatedTenantId: session.authenticatedTenantId }]) {
    const { capabilities, sheetScope, sheetLiveness } = await resolveSheetCapabilitiesForAccess(query, sheetId, access)
    if (sheetLiveness !== 'live' || !deriveViewPermissions([{ id: viewId }], capabilities, viewScope)[viewId]?.canAccess) unavailable()
    rights.push({ access, capabilities, fields: deriveFieldPermissions(fields, capabilities, { fieldScopeMap: fieldScope, hiddenFieldIds }),
      rowAction: deriveRecordRowActions(capabilities, sheetScope, access, config.actor_id) })
  }
  const fieldById = Object.fromEntries(fields.map(field => [field.id, field]))
  const visible = bindings.filter(({ key, fieldId }) => fieldById[fieldId]?.type === workTypes[key] && rights.every(right => right.fields[fieldId]?.visible))
  const statusOptions = fieldById[ids.data.status]?.property?.options
  const statusChoicesAvailable = Array.isArray(statusOptions) && statusValues.every(value =>
    statusOptions.some(option => option === value || option?.value === value))
  const editable = visible.filter(({ key, fieldId }) => (key !== 'status' || statusChoicesAvailable)
    && rights.every(right => right.rowAction.canEdit && right.fields[fieldId]?.readOnly === false)).map(({ key }) => key)
  const conditional = parseConditionalRules(config.conditional_read_rules)
  const filter = targetFilter.safeParse(overlay?.filterInfo ?? config.filter_info ?? {})
  const sort = targetSort.safeParse(overlay?.sortInfo ?? config.sort_info ?? {})
  if (!filter.success || !sort.success || !ungrouped.safeParse(overlay?.groupInfo ?? config.group_info ?? {}).success) unavailable()
  const workById = new Map(visible.map(({ fieldId, key }) => [fieldId, key]))
  const conditions = filter.data.conditions ?? []
  const sorts = sort.data.rules ?? []
  for (const condition of conditions) {
    const key = workById.get(condition.fieldId)
    if (!key) unavailable()
    if (['isEmpty', 'isNotEmpty'].includes(condition.operator)) continue
    if (condition.value === undefined) unavailable()
    // Unsupported text operators on date fields are otherwise treated as a match-all.
    if (key === 'dueDate' && (!['is', 'isNot'].includes(condition.operator) || !calendarDay.safeParse(condition.value).success)) unavailable()
  }
  if (sorts.some(s => !workById.has(s.fieldId))) unavailable()
  const matchesView = (item: Item) => {
    const matches = conditions.map(condition => {
      const key = workById.get(condition.fieldId)!
      return evaluateMetaFilterCondition(workTypes[key], item[key], { fieldId: condition.fieldId, operator: condition.operator, value: condition.value }, Date.now())
    })
    return !matches.length || (filter.data.conjunction === 'or' ? matches.some(Boolean) : matches.every(Boolean))
  }
  const compareItems = (a: Item, b: Item) => {
    for (const rule of sorts) {
      const key = workById.get(rule.fieldId)!
      const cmp = compareMetaSortValue(workTypes[key], a[key], b[key], rule.desc === true)
      if (cmp) return cmp
    }
    return 0 // stable: the SQL already sorted ties in frozen selection order.
  }
  return { config, rights, bindings, visible, editable, conditional, fieldById, matchesView, compareItems,
    canExport: config.grid_export_open === true && rights.every(right => right.capabilities.canExport) }
}

async function scopedItems(query: Query, session: ResolvedRequestAccess, sheetId: string, viewId: string, itemId?: string, exporting = false) {
  const target = await targetAccess(query, session, sheetId, viewId, exporting)
  const items = (await query(`SELECT id,source_record_id,version,status,owner,note,to_char(due_date::timestamp,'YYYY-MM-DD') AS "dueDate"
    FROM business_assistant_follow_up_items
    WHERE sheet_id=$1 AND ($2::uuid IS NULL OR id=$2) ORDER BY position`, [sheetId, itemId ?? null])).rows as Item[]
  let source: Awaited<ReturnType<typeof resolveAssistantProcurementSource>>
  try {
    source = await resolveAssistantProcurementSource(query, session, target.config.source,
      items.map(item => item.source_record_id), target.config.disclosure, exporting)
  } catch (error) {
    if (!(error instanceof AssistantProcurementSourceUnavailable)) throw error
    return { target, canExport: false, sourceBaseId: null, items: [] }
  }
  const labels = new Map(source.records.map(record => [record.id, record.label]))
  const scopes = await loadRecordPermissionScopeMap(query, sheetId, items.map(item => item.id), session.userId)
  const rows = items.sort(target.compareItems).flatMap(item => {
    if (!labels.has(item.source_record_id) || !target.matchesView(item)) return []
    const data = Object.fromEntries(target.bindings.map(({ key, fieldId }) => [fieldId, item[key]]))
    const rowRights = target.rights.map(right => {
      const deny = !right.access.isAdminRole && target.config.row_level_read_permissions_enabled
      return { deny, permissions: deriveRecordPermissions(item.id, right.capabilities, scopes, deny) }
    })
    if (rowRights.some(r => !r.permissions.canRead || (r.deny && (target.conditional.rejected.length > 0
      || evaluateRecordDenied({ data }, target.conditional.rules, target.fieldById).denied)))) return []
    const editableFields = rowRights.every(right => right.permissions.canEdit) ? target.editable : []
    return [{ sourceId: item.source_record_id, data: {
      id: item.id, version: item.version, label: labels.get(item.source_record_id) ?? null, editableFields,
      ...Object.fromEntries(target.visible.map(({ key }) => [key, item[key]])),
    } }]
  })
  return { target, sourceBaseId: source.baseId, canExport: source.canExport && target.canExport, items: rows }
}

export async function listFollowUp(query: Query, session: ResolvedRequestAccess, sheetId: string, viewId: string, exporting: boolean) {
  const list = await scopedItems(query, session, sheetId, viewId, undefined, exporting)
  if (exporting && !list.canExport) throw new EmptyTableError(403, 'FORBIDDEN', 'Export is unavailable')
  return { viewId, canExport: list.canExport, items: list.items.map(item => item.data) }
}

export async function openFollowUpSource(query: Query, session: ResolvedRequestAccess, sheetId: string, viewId: string, itemId: string) {
  const list = await scopedItems(query, session, sheetId, viewId, itemId)
  const item = list.items[0]
  if (!item || !list.sourceBaseId) unavailable()
  return { baseId: list.sourceBaseId, sheetId: list.target.config.source.sheetId, viewId: list.target.config.source.viewId, recordId: item.sourceId }
}

export async function patchFollowUpItem(query: Query, session: ResolvedRequestAccess, sheetId: string, itemId: string, patch: Patch) {
  const list = await scopedItems(query, session, sheetId, patch.viewId, itemId)
  const item = list.items[0]?.data
  if (!item) unavailable()
  const changes = workKeys.filter(key => patch[key] !== undefined)
  if (changes.some(key => !item.editableFields.includes(key))) throw new EmptyTableError(403, 'FORBIDDEN', 'This work field is not editable')
  const update = await query(`UPDATE business_assistant_follow_up_items SET status=coalesce($4,status),
    owner=coalesce($5,owner),note=coalesce($6,note),
    due_date=CASE WHEN $7::boolean THEN $8::date ELSE due_date END,version=version+1
    WHERE sheet_id=$1 AND id=$2 AND version=$3 RETURNING id,version`,
  [sheetId, itemId, patch.version, patch.status ?? null, patch.owner ?? null, patch.note ?? null,
    patch.dueDate !== undefined, patch.dueDate ?? null])
  if (!update.rows.length) throw new EmptyTableError(409, 'VERSION_CONFLICT', 'The item changed. Read it again.')
  return update.rows[0] as { id: string; version: number }
}
