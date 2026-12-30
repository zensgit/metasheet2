import { createHash } from 'node:crypto'
import type { Request } from 'express'
import type { StockPreparationReadDependencies } from '../routes/stock-preparation-row-handoffs'
import { createTenantPrincipalDirectoryBoundaryV1 } from './tenant-principal-directory-boundary'
import type { ResolvedRequestAccess } from '../multitable/access'
import { serializeFieldRow, type MultitableField } from '../multitable/field-codecs'
import { tryResolveView } from '../multitable/loaders'
import {
  deriveFieldPermissions, deriveViewPermissions, type MultitableFieldPermission, type ViewPermissionScope,
} from '../multitable/permission-derivation'
import {
  ensureRecordWriteAllowed, loadDeniedRecordIds, loadFieldPermissionScopeMap, loadViewPermissionScopeMap,
  resolveReadableSheetIds, resolveSheetReadableCapabilities, rowLevelReadDenyEnabledForSheet, type QueryFn,
} from '../multitable/permission-service'
import { getObjectSheetId } from '../multitable/provisioning'
import { applyPersonalViewOverlay, fetchPersonalViewConfigsForViews, isPersonalViewsEnabled } from '../multitable/personal-view-config'
import { canEditWhileLocked, lockableFromRow } from '../multitable/record-lock'
import { SheetNotLiveError } from '../multitable/sheet-liveness'
import {
  bindHistoryFields, blankHistoryFields, fillHistoryKeys, historyCandidatesByRecord, historyFieldIds, historyMatch,
  type HistoryFields, type HistorySource, type MatchedHistoryTarget,
} from './stock-preparation-fill-history'
import { stockPrepProjectSheetsEnabledForManualRows } from '../multitable/stock-preparation-manual-rows-gate'
import { isStockPreparationProjectSheetObjectId } from '../multitable/stock-preparation-project-sheet-grant-contract'
import { STOCK_PREPARATION_PROJECT_SHEET_PLUGIN } from '../multitable/stock-preparation-project-sheet-schema-clamp'
import { HandoffRefusal } from '../multitable/stock-preparation-row-handoff'

type Registration = {
  sheet_id: string
  project_id: string
  object_id: string
  tenant_id: string | null
  project_no: string | null
  enabled: boolean
  base_id: string
}
const maxSheets = 1024
const stagingSuffix = ':integration-core'

// Keep status and ownership checks outside the LEFT JOIN. An archived or
// mismatched registration must never look like an unregistered shared sheet.
const registrationSql = `
  SELECT h.sheet_id,h.project_id,h.object_id,t.tenant_id,t.project_no,s.row_level_read_permissions_enabled AS enabled,s.base_id
    FROM plugin_multitable_object_registry h
    JOIN meta_sheets s ON s.id=h.sheet_id AND s.deleted_at IS NULL
    JOIN meta_bases b ON b.id=s.base_id AND b.deleted_at IS NULL
    LEFT JOIN integration_stock_prep_project_target t ON t.sheet_id=h.sheet_id
   WHERE h.plugin_name=$1
     AND (h.object_id='plm_stock_preparation_main' OR h.object_id ~ '^plm_stock_preparation_sandbox([_-][a-zA-Z0-9_-]+)?$')
     AND (t.sheet_id IS NULL OR (t.object_id=h.object_id AND t.status='active'))`

function bindRegistration(row: Registration) {
  const { project_id: projectId, object_id: object, project_no: project } = row
  if (!projectId.trim() || getObjectSheetId(projectId, object) !== row.sheet_id) return null
  // Shared sheets have no project target. Their host staging project is the
  // only tenant binding. Never infer one from a request header or the actor.
  const stagingTenant = projectId.endsWith(stagingSuffix) ? projectId.slice(0, -stagingSuffix.length) : null
  const tenantId = row.tenant_id ?? stagingTenant
  if (!tenantId || tenantId !== tenantId.trim() || (stagingTenant !== null && stagingTenant !== tenantId)) return null
  // Adopted sandboxes keep the registered project filter. Dedicated sheets
  // also require their tenant/project hash and cannot be used as shared sheets.
  if (project !== null && (!stockPrepProjectSheetsEnabledForManualRows() || !project.trim() || project !== project.trim())) return null
  if (object.startsWith('plm_stock_preparation_sandbox_p_') && (
    !project || !isStockPreparationProjectSheetObjectId(object) ||
    !object.endsWith(createHash('sha256').update(tenantId + ':' + project).digest('hex').slice(0, 24))
  )) return null
  return { ...row, tenant_id: tenantId, ids: historyFieldIds(projectId, object) }
}
type Registered = NonNullable<ReturnType<typeof bindRegistration>>

async function targetRegistration(query: QueryFn, sheetId: string, access: ResolvedRequestAccess) {
  if (!access.userId) return null
  const { rows } = await query(`${registrationSql} AND h.sheet_id=$2`, [STOCK_PREPARATION_PROJECT_SHEET_PLUGIN, sheetId])
  if (rows.length !== 1) return null
  const target = bindRegistration(rows[0] as Registration)
  if (!target || (access.authenticatedTenantId && access.authenticatedTenantId !== target.tenant_id)) return null
  // As in the fill route's governedScope, even a platform admin must be an active member.
  const { member } = await createTenantPrincipalDirectoryBoundaryV1({ query })
    .verifyTenantMembership({ userId: access.userId, tenantId: target.tenant_id })
  return member ? target : null
}

async function sourceRegistrations(query: QueryFn, target: Registered) {
  const { rows } = await query(
    `${registrationSql} AND h.project_id=$2 AND (t.tenant_id=$3 OR (t.sheet_id IS NULL AND h.project_id=$4))
      LIMIT $5`,
    [STOCK_PREPARATION_PROJECT_SHEET_PLUGIN, target.project_id, target.tenant_id, target.tenant_id + stagingSuffix, maxSheets + 1],
  )
  if (rows.length > maxSheets) throw new Error('HISTORY_UNAVAILABLE')
  return (rows as Registration[]).map(bindRegistration).filter((sheet): sheet is Registered => !!sheet)
}

/** Display hint only. The preview resolves the selection and all grants again. */
export async function fillHistoryContext(
  query: QueryFn, sheetId: string, access: ResolvedRequestAccess, fields: MultitableField[],
  allowed: Set<string>, permissions: Record<string, MultitableFieldPermission>,
  viewScopes: ReadonlyMap<string, ViewPermissionScope>,
) {
  const sheet = await targetRegistration(query, sheetId, access)
  const bound = sheet && bindHistoryFields(sheet.ids, fields, allowed, permissions)
  if (!bound) return null
  const readOnlyViewIds = [...viewScopes].flatMap(([id, scope]) => scope.canRead && !scope.canWrite ? [id] : [])
  const fieldIds = fillHistoryKeys.map(key => bound[key]).filter((id): id is string => !!id)
  return { fieldIds, ...(readOnlyViewIds.length ? { readOnlyViewIds } : {}) }
}

function forbidden(): never {
  throw new HandoffRefusal(403, 'FORBIDDEN', '无法参考历史填写')
}

async function targetFields(
  req: Request, query: QueryFn, deps: StockPreparationReadDependencies, target: Registered,
  auth: Awaited<ReturnType<typeof resolveSheetReadableCapabilities>>, viewId?: string,
) {
  const { access, capabilities } = auth
  let hidden: string[] = []
  if (!viewId) {
    const first = await query("SELECT id FROM meta_views WHERE sheet_id=$1 AND type='grid' ORDER BY created_at,id LIMIT 1",
      [target.sheet_id])
    viewId = (first.rows[0] as { id: string } | undefined)?.id
  }
  if (viewId) {
    const view = await tryResolveView(query, viewId, new Map())
    if (!view || view.sheetId !== target.sheet_id || view.type !== 'grid') forbidden()
    const scopes = await loadViewPermissionScopeMap(query, [viewId], access.userId)
    if (!deriveViewPermissions([view], capabilities, scopes, access.isAdminRole)[viewId]?.canAccess ||
      scopes.get(viewId)?.canWrite === false) forbidden()
    const personal = isPersonalViewsEnabled()
      ? (await fetchPersonalViewConfigsForViews(query, [viewId], access.userId)).get(viewId) : undefined
    hidden = applyPersonalViewOverlay(view, personal).hiddenFieldIds ?? []
  }
  const ctx = await deps.context(req, query, target.sheet_id, access, capabilities)
  if (!ctx) forbidden()
  const allowed = new Set(ctx.readableEchoFieldIds)
  await deps.withhold(req, query, target.sheet_id, allowed, ctx.fields)
  // The grid normally hides active. View visibility only restricts the cells offered for writing.
  const writable = { ...ctx.fieldPermissions }
  for (const id of hidden) delete writable[id]
  const fields = bindHistoryFields(target.ids, ctx.fields, allowed, writable)
  if (!fields) forbidden()
  const options = new Map<string, string[]>()
  for (const id of Object.values(fields)) {
    if (id) options.set(id, ctx.fieldById.get(id)?.options ?? [])
  }
  return { fields, options }
}

type Selected = {
  id: string; version: number; data: Record<string, unknown>
  created_by: string | null; locked: boolean; locked_by: string | null; blocked: boolean
}
type Selection =
  | { recordId: string; reason: 'missing_code' | 'inactive' | 'readonly'; target?: never }
  | { recordId: string; reason?: never; target: MatchedHistoryTarget }

async function selectedRows(
  query: QueryFn, auth: Awaited<ReturnType<typeof resolveSheetReadableCapabilities>>,
  sheet: Registered, fields: HistoryFields, recordIds: string[],
) {
  const { access, capabilities, sheetScope } = auth
  const denied = !access.isAdminRole && rowLevelReadDenyEnabledForSheet(sheet)
    ? await loadDeniedRecordIds(query, [sheet.sheet_id], access.userId, recordIds) : new Set<string>()
  const { rows } = await query(
    `SELECT r.id,r.version,r.created_by,r.locked,r.locked_by,
            (SELECT jsonb_object_agg(f.id,r.data->f.id) FROM unnest($3::text[]) AS f(id)) AS data,
            (EXISTS (SELECT 1 FROM multitable_record_approval_submissions a
              WHERE a.sheet_id=r.sheet_id AND a.record_id=r.id AND a.status IN ('creating','pending','approved'))
             OR EXISTS (SELECT 1 FROM stock_prep_row_handoff_items i
              WHERE i.sheet_id=r.sheet_id AND i.record_id=r.id AND i.status<>'withdrawn' AND i.project_sealed_at IS NULL)) AS blocked
       FROM meta_records r WHERE r.sheet_id=$1 AND r.id=ANY($2::text[])`,
    [sheet.sheet_id, recordIds.filter(id => !denied.has(id)), Object.values(fields).filter(Boolean)],
  )
  const found = new Map((rows as Selected[]).map(row => [row.id, row]))
  return recordIds.map((recordId): Selection => {
    const row = found.get(recordId)
    // Match the ordinary /patch writer: no special grant, including on manual rows.
    if (!row || row.blocked || !Number.isSafeInteger(row.version) || row.version < 0 ||
      !ensureRecordWriteAllowed(capabilities, sheetScope, access, row.created_by, 'edit') ||
      (row.locked && !canEditWhileLocked(access.userId, lockableFromRow(row))) ||
      (sheet.project_no && row.data[fields.projectNo] !== sheet.project_no)) {
      return { recordId, reason: 'readonly' }
    }
    if (row.data[fields.active] !== true) return { recordId, reason: 'inactive' }
    const match = historyMatch(fields, row.data)
    if (!match) return { recordId, reason: 'missing_code' }
    return { recordId, target: { recordId, match, version: row.version, data: row.data } }
  })
}

type SourceSheet = {
  sheet_id: string; project_no: string | null; gated: boolean; fields: HistoryFields
}
async function sourceSheets(query: QueryFn, access: ResolvedRequestAccess, destination: Registered, target: HistoryFields) {
  const sheets = await sourceRegistrations(query, destination)
  const readable = await resolveReadableSheetIds(undefined, query, sheets.map(sheet => sheet.sheet_id), access)
  const sources = sheets.filter(sheet => readable.has(sheet.sheet_id))
  const fieldScopeMap = await loadFieldPermissionScopeMap(query, [...readable], access.userId)
  const { rows } = await query(
    'SELECT sheet_id,id,type,property FROM meta_fields WHERE sheet_id=ANY($1::text[]) AND id=ANY($2::text[])',
    [[...readable], sources.flatMap(sheet => Object.values(sheet.ids))],
  )
  const bySheet = new Map<string, MultitableField[]>()
  for (const row of rows as Array<{ sheet_id: string }>) {
    const fields = bySheet.get(row.sheet_id) ?? []
    fields.push(serializeFieldRow(row))
    bySheet.set(row.sheet_id, fields)
  }
  const result: SourceSheet[] = []
  for (const sheet of sources) {
    const meta = bySheet.get(sheet.sheet_id) ?? []
    const perms = deriveFieldPermissions(meta, { canCreateRecord: false, canEditRecord: false }, { fieldScopeMap })
    const allowed = new Set(meta.filter(field => perms[field.id]?.visible).map(field => field.id))
    for (const key of fillHistoryKeys) if (!target[key]) allowed.delete(sheet.ids[key])
    const fields = bindHistoryFields(sheet.ids, meta, allowed)
    if (!fields) continue
    result.push({
      sheet_id: sheet.sheet_id, project_no: sheet.project_no, fields,
      gated: !access.isAdminRole && rowLevelReadDenyEnabledForSheet(sheet),
    })
  }
  return result
}

// Pass the same trim characters as String.trim(). PostgreSQL's btrim(text) alone
// would miss e.g. tabs and ideographic spaces. No case folding or numeric casts.
const trimChars = ' \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'

// One cursor per batch of keys. COALESCE gives each source exactly one key:
// a matching material is already considered in the first pass, and a different
// material can never appear in the drawing pass. Only uncoded sources get d:.
// Four visible records cover self-exclusion. Only unrestricted rows can be
// cut off before the central grant and conditional-rule checks.
const historyCursor = `
  DECLARE stock_fill_matches NO SCROLL CURSOR FOR
  WITH matched AS (
    SELECT r.sheet_id,r.id,r.updated_at,s.gated,k.match_key
      FROM jsonb_to_recordset($1::jsonb) AS s(sheet_id text,project_no text,gated boolean,fields jsonb)
      JOIN meta_records r ON r.sheet_id=s.sheet_id
      CROSS JOIN LATERAL (SELECT COALESCE(
        CASE WHEN jsonb_typeof(r.data->(s.fields->>'ext_materialCode'))='string'
          THEN 'm:'||NULLIF(btrim(r.data->>(s.fields->>'ext_materialCode'),$3),'') END,
        CASE WHEN jsonb_typeof(r.data->(s.fields->>'componentCode'))='string'
          THEN 'd:'||NULLIF(btrim(r.data->>(s.fields->>'componentCode'),$3),'') END
      ) COLLATE "C" AS match_key) k
     WHERE k.match_key=ANY($2::text[])
       AND COALESCE(jsonb_typeof(r.data->(s.fields->>'ext_materialCode')),'null') IN ('null','string')
       AND r.id<>'' AND r.id=btrim(r.id,$3)
       AND r.data->(s.fields->>'active')='true'::jsonb
       AND jsonb_typeof(r.data->(s.fields->>'projectNo'))='string'
       AND btrim(r.data->>(s.fields->>'projectNo'),$3)<>''
       AND (s.project_no IS NULL OR r.data->>(s.fields->>'projectNo')=s.project_no)
       AND r.updated_at IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM unnest($4::text[]) AS f(key)
          WHERE CASE WHEN f.key='leadTimeDays' THEN jsonb_typeof(r.data->(s.fields->>f.key))='number'
                ELSE jsonb_typeof(r.data->(s.fields->>f.key))='string'
                  AND btrim(r.data->>(s.fields->>f.key),$3)<>'' END
       )
  ), ranked AS (
    SELECT *,row_number() OVER (PARTITION BY match_key,gated ORDER BY updated_at DESC,id COLLATE "C") AS pos
      FROM matched
  )
  SELECT sheet_id,id,match_key,gated FROM ranked WHERE gated OR pos<=4
   ORDER BY updated_at DESC,id COLLATE "C"`

type Match = { sheet_id: string; id: string; match_key: string; gated: boolean }

async function visibleMatches(query: QueryFn, actor: string, sheets: SourceSheet[], keys: string[]) {
  await query(historyCursor, [JSON.stringify(sheets), keys, trimChars, fillHistoryKeys])
  const selected = new Map<string, Match[]>()
  const pending = new Set(keys)
  for (let page = 0; page < 32; page++) {
    // On the final page a one-ID lookahead distinguishes an exact fit from truncation.
    const pageRows = (await query(page === 31
      ? 'FETCH FORWARD 1025 FROM stock_fill_matches'
      : 'FETCH FORWARD 1024 FROM stock_fill_matches')).rows as Match[]
    const exhausted = pageRows.length < (page === 31 ? 1025 : 1024)
    if (pageRows.length > 1024) pageRows.pop()
    const restricted = pageRows.filter(row => row.gated && pending.has(row.match_key))
    const denied = restricted.length
      ? await loadDeniedRecordIds(query, [...new Set(restricted.map(row => row.sheet_id))], actor, restricted.map(row => row.id))
      : new Set<string>()
    for (const row of pageRows) {
      if (!pending.has(row.match_key) || denied.has(row.id)) continue
      const bucket = selected.get(row.match_key) ?? []
      bucket.push(row)
      selected.set(row.match_key, bucket)
      if (bucket.length === 4) pending.delete(row.match_key)
    }
    if (exhausted || !pending.size) return selected
  }
  // Refuse rather than present an incomplete ranking.
  throw new Error('HISTORY_UNAVAILABLE')
}

async function readSources(query: QueryFn, actor: string, sheets: SourceSheet[], keys: string[]) {
  const matches = await visibleMatches(query, actor, sheets, keys)
  await query('CLOSE stock_fill_matches')
  const result = new Map<string, HistorySource[]>()
  if (!matches.size) return result
  const bySheet = new Map(sheets.map(sheet => [sheet.sheet_id, sheet.fields]))
  const selected = [...matches.values()].flat().map(({ id, sheet_id }) => ({ id, sheet_id, fields: bySheet.get(sheet_id) }))
  // At most 800 small projections. No record identifier or unapproved field
  // crosses the response boundary, even for entries from the target sheet.
  const { rows } = await query(
    `SELECT r.id,r.updated_at,r.data->>(s.fields->>'projectNo') AS project,
            r.data->>(s.fields->>'componentSpec') AS spec,
            (SELECT jsonb_object_agg(f.key,r.data->(s.fields->>f.key))
               FROM unnest($2::text[]) AS f(key)) AS cells
       FROM jsonb_to_recordset($1::jsonb) AS s(id text,sheet_id text,fields jsonb)
       JOIN meta_records r ON r.sheet_id=s.sheet_id AND r.id=s.id`,
    [JSON.stringify(selected), fillHistoryKeys],
  )
  type Projection = { id: string; project: string; updated_at: Date; spec: string | null; cells: HistorySource['values'] }
  const values = new Map((rows as Projection[]).map(row => [row.id, row]))
  for (const [key, entries] of matches) {
    result.set(key, entries.map(({ id, sheet_id }) => {
      const row = values.get(id)!
      return {
        id, projectNo: row.project, updatedAt: row.updated_at.toISOString(), values: row.cells,
        spec: bySheet.get(sheet_id)?.componentSpec ? row.spec ?? '' : undefined,
      }
    }))
  }
  return result
}

export async function readStockPreparationFillHistory(
  req: Request, query: QueryFn, deps: StockPreparationReadDependencies, recordIds: string[], viewId?: string,
) {
  const sheetId = req.params.sheetId
  const auth = await resolveSheetReadableCapabilities(req, query, sheetId)
  if (!auth.access.userId || !auth.capabilities.canRead || !auth.capabilities.canEditRecord) forbidden()
  if (auth.sheetLiveness !== 'live') throw new SheetNotLiveError(sheetId, auth.sheetLiveness)
  const sheet = await targetRegistration(query, sheetId, auth.access)
  if (!sheet) forbidden()
  const { fields, options } = await targetFields(req, query, deps, sheet, auth, viewId)
  const selection = await selectedRows(query, auth, sheet, fields, recordIds)
  const targets = selection.flatMap(row => row.target ? [row.target] : [])
  const sheets = targets.length ? await sourceSheets(query, auth.access, sheet, fields) : []
  const byRecord = await historyCandidatesByRecord(targets, fields, options,
    keys => readSources(query, auth.access.userId, sheets, keys))
  return {
    rows: selection.map(({ recordId, reason, target }) => {
      if (!target) return { recordId, version: null, reason, blankFieldIds: [], candidates: [] }
      const candidates = byRecord.get(recordId) ?? []
      return {
        recordId, version: target.version, blankFieldIds: blankHistoryFields(fields, target.data), candidates,
        ...(candidates.length ? {} : { reason: 'no_history' }),
      }
    }),
  }
}
