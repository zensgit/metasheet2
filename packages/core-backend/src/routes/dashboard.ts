/**
 * Dashboard & Chart REST API routes.
 *
 * Mount point: `/api/multitable` (via index.ts).
 *
 * Endpoints:
 *   Charts:
 *     GET    /api/multitable/sheets/:sheetId/charts
 *     POST   /api/multitable/sheets/:sheetId/charts
 *     GET    /api/multitable/sheets/:sheetId/charts/:id
 *     PATCH  /api/multitable/sheets/:sheetId/charts/:id
 *     DELETE /api/multitable/sheets/:sheetId/charts/:id
 *     GET    /api/multitable/sheets/:sheetId/charts/:id/data
 *
 *   Dashboards:
 *     GET    /api/multitable/sheets/:sheetId/dashboards
 *     POST   /api/multitable/sheets/:sheetId/dashboards
 *     GET    /api/multitable/sheets/:sheetId/dashboards/:id
 *     PATCH  /api/multitable/sheets/:sheetId/dashboards/:id
 *     DELETE /api/multitable/sheets/:sheetId/dashboards/:id
 *
 * Response shapes for list endpoints:
 *   GET .../charts     → { charts: ChartConfig[] }
 *   GET .../dashboards → { dashboards: Dashboard[] }
 * These match apps/web/src/multitable/api/client.ts expectations.
 */

import type { Request, Response } from 'express'
import { Router } from 'express'
import { randomUUID } from 'crypto'
import { readAttendanceSessionOrgEnforceFlagV1 } from '../attendance/notification-membership'
import { poolManager } from '../integration/db/connection-pool'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import type { MultitableCapabilities } from '../multitable/access'
import type { AggregationFunction, ChartConfig, ChartCreateInput, ChartType } from '../multitable/charts'
import { assertScatterFields, assertSeriesConstraints } from '../multitable/charts'
import type { ChartData, DashboardFilter } from '../multitable/chart-aggregation-service'
import { applyDashboardFilter } from '../multitable/chart-aggregation-service'
import { DashboardService } from '../multitable/dashboard-service'
import type { MultitableField } from '../multitable/field-codecs'
import { loadFieldsForSheet } from '../multitable/loaders'
import { deriveFieldPermissions, isFieldPermissionHidden } from '../multitable/permission-derivation'
import {
  loadDeniedRecordIds,
  loadFieldPermissionScopeMap,
  loadRowLevelReadDenyEnabled,
  resolveSheetCapabilities,
  resolveSheetReadableCapabilities,
  type QueryFn,
} from '../multitable/permission-service'
import type { ResolvedRequestAccess } from '../multitable/access'
// #5807 — the People-sheet read-side quantity bound. Imported for the RESOLVER only: this file's
// refusal keeps ITS OWN 403 body (see requireSheetRead), so the shared `refuseBoundedSheetBulkRead`
// (which sends univer-meta's body) is deliberately not used here.
import { resolvePeopleSheetReadBound } from '../multitable/people-sheet-read-bound'
import { isSheetOutsideFence, sendSheetNotLive } from '../multitable/sheet-refusals'
import { CrossOrgReferenceError } from '../org/reference-wall'

const dashboardService = new DashboardService()
const CHART_TYPES = new Set<ChartType>(['bar', 'line', 'pie', 'number', 'table', 'area', 'funnel', 'gauge', 'scatter'])
const AGGREGATION_FUNCTIONS = new Set<AggregationFunction>(['count', 'sum', 'avg', 'min', 'max', 'count_distinct'])
const AGGREGATIONS_REQUIRING_FIELD = new Set<AggregationFunction>(['sum', 'avg', 'min', 'max', 'count_distinct'])
const DATE_GROUPINGS = new Set(['day', 'week', 'month', 'quarter', 'year'])

/** Expose the shared service for tests or external wiring. */
export function getDashboardService(): DashboardService {
  return dashboardService
}

function getQuery(): QueryFn {
  const pool = poolManager.get()
  return pool.query.bind(pool) as QueryFn
}

function sendUnauthorized(res: Response): void {
  res.status(401).json({
    error: {
      code: 'UNAUTHORIZED',
      message: 'Authentication required',
    },
  })
}

function sendForbidden(res: Response): void {
  res.status(403).json({
    error: {
      code: 'FORBIDDEN',
      message: 'Forbidden',
    },
  })
}

function sendWriteError(res: Response, err: unknown, status: number): void {
  if (err instanceof CrossOrgReferenceError) {
    res.status(err.statusCode).json({ ok: false, error: { code: err.code, message: err.message } })
    return
  }
  res.status(status).json({ error: (err as Error).message })
}

type SheetAuthContext = {
  query: QueryFn
  userId: string
  capabilities: MultitableCapabilities
  access: ResolvedRequestAccess
}

/**
 * Load the records that feed chart aggregation, with the SAME row-level read-deny the live read
 * surfaces apply (grant-deny ∪ conditional-rule-deny via loadDeniedRecordIds), so chart totals/series
 * never aggregate over records the actor cannot read. Admin-bypass + flag-off inert mirror /view +
 * /view-aggregate exactly. (Field-level masking is handled separately at the route via
 * loadAllowedFieldIds + isChartDataRestricted — a chart over a non-visible field is refused wholesale.)
 */
async function loadChartRecords(
  query: QueryFn,
  sheetId: string,
  access: ResolvedRequestAccess,
  allowedFieldIds: Set<string>,
): Promise<Array<{ data: Record<string, unknown> }>> {
  const rowsRes = await query('SELECT id, data FROM meta_records WHERE sheet_id = $1', [sheetId])
  let rows = rowsRes.rows as Array<{ id?: unknown; data?: unknown }>
  if (!access.isAdminRole && access.userId && await loadRowLevelReadDenyEnabled(query, sheetId)) {
    const denied = await loadDeniedRecordIds(query, sheetId, access.userId)
    if (denied.size > 0) rows = rows.filter((r) => typeof r.id === 'string' && !denied.has(r.id))
  }
  // Field mask: project each row to ONLY the actor's allowed fields BEFORE it reaches the aggregation
  // engine — defense-in-depth so a denied field's value can never be aggregated/leaked, independent of
  // the route's isChartDataRestricted gate. (Also keeps this off the raw-record-data egress surface.)
  return rows.map((row) => {
    const src = row.data && typeof row.data === 'object' ? (row.data as Record<string, unknown>) : {}
    const masked: Record<string, unknown> = {}
    for (const fid of allowedFieldIds) {
      if (Object.prototype.hasOwnProperty.call(src, fid)) masked[fid] = src[fid]
    }
    return { data: masked }
  })
}

/**
 * The two sheet gates every chart/dashboard route passes through. Order: 401 → 403 → liveness 404.
 *
 * LIVENESS: charts and dashboards are keyed by `sheet_id`, and `loadChartRecords` reads `meta_records`
 * without joining `meta_sheets`, so a soft-deleted sheet used to stay fully addressable here — chart
 * data was still aggregated over its records and charts/dashboards could still be created, edited and
 * deleted. The refusal comes AFTER the capability check so an unauthorized caller gets the same 403
 * for a live and a deleted sheet (no liveness oracle). (Sheet-liveness closed world:
 * tests/unit/multitable-sheet-liveness-closure-all-routes.guard.test.ts.)
 *
 * #5807 PEOPLE-SHEET BOUND (third gate). Every read route in this file passes through here, and two of
 * them publish the whole sheet in ONE response with no window at all: `POST …/charts/preview-data`
 * takes a CALLER-SUPPLIED chart config (no saved chart, no extra authority) and
 * `GET …/charts/:id/data` runs a saved one — both feed `loadChartRecords` (an unlimited
 * `SELECT … FROM meta_records WHERE sheet_id = $1`) into `groupRecords`, which emits ONE
 * `{label,value}` per distinct group-by value. Point that at the People sheet's `Name` column and the
 * labels ARE the roster; point it at the user-id column and they are the ids. That is `view-aggregate`'s
 * and `POST /dashboard/query`'s twin on the SAME `/api/multitable` mount behind the SAME bare
 * `canRead` — refusing those two and leaving these open would have closed the front door onto a side
 * door. A clamped bucket list is a wrong aggregate, so these REFUSE rather than truncate, like the
 * other two.
 *
 * Refusing in this chokepoint (rather than per route) also covers the chart/dashboard CONFIG readers
 * here: the People sheet is a hidden system sheet no chart UI targets, so there is nothing to keep
 * working, and a read route added to this file tomorrow is bound by construction.
 *
 * SHAPE: it sends THIS file's `sendForbidden` — byte-identical to the authority refusal three lines
 * above — not the shared values-free one, so the bound answer cannot be told apart from the gate's
 * answer on this route (the two bodies differ between files). ORDER: after 401/403/404, so it adds no
 * oracle; a caller who may not read the sheet already got that same 403 without this query running.
 */
async function requireSheetRead(
  req: Request,
  res: Response,
  sheetId: string,
): Promise<SheetAuthContext | null> {
  const query = getQuery()
  const { access, capabilities, sheetLiveness } = await resolveSheetReadableCapabilities(req, query, sheetId)
  if (!access.userId) {
    sendUnauthorized(res)
    return null
  }
  if (!capabilities.canRead) {
    if (isSheetOutsideFence(sheetLiveness)) sendSheetNotLive(res, sheetLiveness)
    else sendForbidden(res)
    return null
  }
  if (sheetLiveness !== 'live') {
    sendSheetNotLive(res, sheetLiveness)
    return null
  }
  const peopleSheetReadBound = await resolvePeopleSheetReadBound(query, sheetId)
  if (peopleSheetReadBound.bounded) {
    sendForbidden(res)
    return null
  }
  return { query, userId: access.userId, capabilities, access }
}

async function requireSheetManageViews(
  req: Request,
  res: Response,
  sheetId: string,
): Promise<SheetAuthContext | null> {
  const query = getQuery()
  const { access, capabilities, sheetLiveness } = await resolveSheetCapabilities(req, query, sheetId)
  if (!access.userId) {
    sendUnauthorized(res)
    return null
  }
  if (!capabilities.canManageViews) {
    if (isSheetOutsideFence(sheetLiveness)) sendSheetNotLive(res, sheetLiveness)
    else sendForbidden(res)
    return null
  }
  if (sheetLiveness !== 'live') {
    sendSheetNotLive(res, sheetLiveness)
    return null
  }
  return { query, userId: access.userId, capabilities, access }
}

async function chartViewOnSheet(query: QueryFn, sheetId: string, viewId: unknown): Promise<boolean> {
  if (viewId == null) return true
  return typeof viewId === 'string' && (await query(
    'SELECT 1 FROM meta_views WHERE id = $1 AND sheet_id = $2', [viewId, sheetId],
  )).rows.length > 0
}

function filterVisiblePropertyFields(fields: MultitableField[]): MultitableField[] {
  return fields.filter((field) => !isFieldPermissionHidden(field))
}

async function loadAllowedFieldIds(
  query: QueryFn,
  sheetId: string,
  userId: string,
  capabilities: MultitableCapabilities,
  req: Request,
): Promise<Set<string>> {
  const [fields, fieldScopeMap] = await Promise.all([
    loadFieldsForSheet(query, sheetId),
    loadFieldPermissionScopeMap(query, sheetId, userId),
  ])
  const visibleFields = filterVisiblePropertyFields(fields)
  const fieldPermissions = deriveFieldPermissions(visibleFields, capabilities, {
    hiddenFieldIds: [],
    fieldScopeMap,
  })
  const allowed = new Set(
    visibleFields
      .filter((field) => fieldPermissions[field.id]?.visible !== false)
      .map((field) => field.id),
  )
  // AOI-16: under enforcement, chart data reads the mirror verdict. A field whose values come from an attendance
  // mirror the session's organization may not read (resolveAttendanceMirrorWithheldFieldIds) is not allowed, so a
  // chart over it answers like a chart over a field the caller cannot see. The organization is the verified claim
  // only (`req.authenticatedTenantId`, trimmed). Switch off: the set above, no import and no statement.
  if (readAttendanceSessionOrgEnforceFlagV1()) {
    const { resolveAttendanceMirrorWithheldFieldIds } = await import('./univer-meta')
    const sessionOrgId = typeof req.authenticatedTenantId === 'string' ? req.authenticatedTenantId.trim() : undefined
    for (const fieldId of await resolveAttendanceMirrorWithheldFieldIds(query, sheetId, fields, sessionOrgId)) allowed.delete(fieldId)
  }
  return allowed
}

function chartReferencedFieldIds(chart: ChartConfig): string[] {
  const source = chart.dataSource
  const ids = [
    source.aggregation?.fieldId,
    source.groupByFieldId,
    source.seriesByFieldId, // v2-d: a denied series field must restrict, not leak its values as series names
    source.dateFieldId,
    source.filterFieldId,
    // r12 scatter: a denied x/y/color/size field must restrict too (its values feed point coords/category).
    source.xFieldId,
    source.yFieldId,
    source.colorFieldId,
    source.sizeFieldId,
  ]
  return ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
}

/**
 * B4: a dashboard-level filter on a field the actor cannot read is a side-channel — answering "how
 * many records have hidden-field = X" leaks the hidden column by probing. So a dashboard filter
 * referencing a non-allowed field RESTRICTS the whole chart (same wholesale-refuse discipline as a
 * chart that references a denied field), and this is checked BEFORE any record is loaded or filtered.
 */
function isChartDataRestricted(
  chart: ChartConfig,
  allowedFieldIds: Set<string>,
  dashboardFilters: DashboardFilter[] = [],
): boolean {
  if (chartReferencedFieldIds(chart).some((fieldId) => !allowedFieldIds.has(fieldId))) return true
  return dashboardFilters.some((f) => !allowedFieldIds.has(f.fieldId))
}

function restrictedChartData(chart: ChartConfig): ChartData {
  return {
    chartId: chart.id,
    chartType: chart.type,
    dataPoints: [],
    total: 0,
    metadata: {
      restricted: true,
      recordCount: 0,
    },
  }
}

// v2-d-b1: sanitize barMode off a loosely-typed display object (unknown values → undefined = stacked).
function readBarMode(display: unknown): 'stacked' | 'grouped' | undefined {
  const mode = (display as { barMode?: unknown } | null | undefined)?.barMode
  return mode === 'grouped' || mode === 'stacked' ? mode : undefined
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/**
 * B4: parse the dashboard-level filter(s) off a request. Accepts:
 *   - GET  /charts/:id/data        → a `dashboardFilter` query param holding URL-encoded JSON
 *   - POST /charts/:id/preview-data → a `dashboardFilter` body value (already JSON-parsed by express)
 * Either form normalizes to a list of `{ fieldId, value }`. An entry is kept ONLY when `fieldId` is a
 * non-empty string and `value` is present and non-empty (an empty/"All" selection contributes no
 * constraint and is dropped here, so the aggregation is unconstrained). Malformed input → [] (treated
 * as "no filter", never an error — a filter is an optional narrowing, not a contract field). The field
 * is NOT permission-checked here; the route's restricted gate does that against allowedFieldIds.
 */
function parseDashboardFilters(raw: unknown): DashboardFilter[] {
  let value = raw
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return []
    }
  }
  if (!Array.isArray(value)) return []
  const out: DashboardFilter[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue
    const fieldId = readString((entry as { fieldId?: unknown }).fieldId)
    if (!fieldId) continue
    const v = (entry as { value?: unknown }).value
    // Drop empty selections: undefined/null/'' = the "All" option = no constraint.
    if (v === undefined || v === null || v === '') continue
    out.push({ fieldId, value: v })
  }
  return out
}

function buildPreviewChart(sheetId: string, userId: string, body: unknown): ChartConfig {
  const input = (body ?? {}) as Partial<ChartCreateInput> & {
    chartType?: unknown
    type?: unknown
    displayConfig?: unknown
    display?: unknown
  }
  const chartType = readString(input.type) ?? readString(input.chartType)
  if (!chartType || !CHART_TYPES.has(chartType as ChartType)) {
    throw new Error('Invalid chart type')
  }
  const source = input.dataSource
  if (!source || typeof source !== 'object') {
    throw new Error('dataSource is required')
  }
  // r12 scatter: a per-record x/y projection — NOT a grouped aggregation. It requires xFieldId +
  // yFieldId and IGNORES aggregation / groupBy / date / series (so the grouped-path requirements below
  // do not apply). Branch out early once the type+source are valid.
  if (chartType === 'scatter') {
    const xFieldId = readString((source as ChartConfig['dataSource']).xFieldId)
    const yFieldId = readString((source as ChartConfig['dataSource']).yFieldId)
    if (!xFieldId || !yFieldId) {
      throw new Error('scatter requires xFieldId and yFieldId')
    }
    const now = new Date().toISOString()
    return {
      id: `chart_preview_${randomUUID()}`,
      name: readString(input.name) ?? 'Preview chart',
      type: chartType as ChartType,
      sheetId,
      viewId: readString(input.viewId),
      dataSource: source as ChartConfig['dataSource'],
      display: (input.display ?? input.displayConfig ?? {}) as ChartConfig['display'],
      createdBy: userId,
      createdAt: now,
    }
  }
  const aggregation = (source as ChartConfig['dataSource']).aggregation
  if (!aggregation || typeof aggregation !== 'object') {
    throw new Error('aggregation is required')
  }
  const aggregationFunction = readString(aggregation.function)
  if (!aggregationFunction || !AGGREGATION_FUNCTIONS.has(aggregationFunction as AggregationFunction)) {
    throw new Error('Invalid aggregation function')
  }
  const dateFieldId = readString((source as ChartConfig['dataSource']).dateFieldId)
  const dateGrouping = readString((source as ChartConfig['dataSource']).dateGrouping)
  const groupByFieldId = readString((source as ChartConfig['dataSource']).groupByFieldId)
  if (dateGrouping && !DATE_GROUPINGS.has(dateGrouping)) {
    throw new Error('Invalid date grouping')
  }
  if ((!dateFieldId || !dateGrouping) && !groupByFieldId) {
    throw new Error('groupByFieldId or date grouping is required')
  }
  if (AGGREGATIONS_REQUIRING_FIELD.has(aggregationFunction as AggregationFunction) && !readString(aggregation.fieldId)) {
    throw new Error('value field is required for this aggregation')
  }
  assertSeriesConstraints(source as ChartConfig['dataSource'], chartType as ChartType, readBarMode(input.display ?? input.displayConfig))
  const now = new Date().toISOString()
  return {
    id: `chart_preview_${randomUUID()}`,
    name: readString(input.name) ?? 'Preview chart',
    type: chartType as ChartType,
    sheetId,
    viewId: readString(input.viewId),
    dataSource: source as ChartConfig['dataSource'],
    display: (input.display ?? input.displayConfig ?? {}) as ChartConfig['display'],
    createdBy: userId,
    createdAt: now,
  }
}

export function dashboardRouter() {
  const router = Router()

  // -----------------------------------------------------------------------
  // Chart routes
  // -----------------------------------------------------------------------

  /** GET /api/multitable/sheets/:sheetId/charts — list charts */
  router.get('/sheets/:sheetId/charts', async (req: Request, res: Response) => {
    try {
      const auth = await requireSheetRead(req, res, req.params.sheetId)
      if (!auth) return
      const charts = await dashboardService.listCharts(req.params.sheetId)
      res.json({ charts })
    } catch (err: unknown) {
      res.status(500).json({ error: (err as Error).message })
    }
  })

  /** POST /api/multitable/sheets/:sheetId/charts — create chart */
  router.post('/sheets/:sheetId/charts', async (req: Request, res: Response) => {
    try {
      const auth = await requireSheetManageViews(req, res, req.params.sheetId)
      if (!auth) return
      // F4: validate `type` against CHART_TYPES on the PERSISTED path too — the column is TEXT NOT
      // NULL with no CHECK, and only preview-data validated it before. Reject an unknown type BEFORE
      // the service is touched (enum reuse, not a new contract). createChart requires a type.
      if (!CHART_TYPES.has(req.body?.type as ChartType)) {
        throw new Error('Invalid chart type')
      }
      // v2-d: validate series constraints on the persisted path too — the UI is never the sole guard.
      assertSeriesConstraints(req.body?.dataSource as ChartConfig['dataSource'] | undefined, req.body?.type as ChartType, readBarMode(req.body?.display))
      // r12 M3: scatter requires x/y on the persisted path too (not just preview + config UI).
      assertScatterFields(req.body?.dataSource as ChartConfig['dataSource'] | undefined, req.body?.type as ChartType)
      if (isMultiOrgStrict() && !await chartViewOnSheet(auth.query, req.params.sheetId, req.body?.viewId)) {
        res.status(404).json({ error: 'View not found' })
        return
      }
      const chart = await dashboardService.createChart(req.params.sheetId, {
        ...req.body,
        createdBy: auth.userId,
      })
      res.status(201).json(chart)
    } catch (err: unknown) {
      sendWriteError(res, err, 400)
    }
  })

  /** POST /api/multitable/sheets/:sheetId/charts/preview-data — compute unsaved chart preview data */
  router.post('/sheets/:sheetId/charts/preview-data', async (req: Request, res: Response) => {
    try {
      const auth = await requireSheetRead(req, res, req.params.sheetId)
      if (!auth) return
      const chart = buildPreviewChart(req.params.sheetId, auth.userId, req.body)
      // B4: a metric card refetches through preview-data, so the dashboard filter rides on the body.
      const dashboardFilters = parseDashboardFilters((req.body as { dashboardFilter?: unknown } | undefined)?.dashboardFilter)
      const allowedFieldIds = await loadAllowedFieldIds(
        auth.query,
        req.params.sheetId,
        auth.userId,
        auth.capabilities,
        req,
      )
      if (isChartDataRestricted(chart, allowedFieldIds, dashboardFilters)) {
        res.json(restrictedChartData(chart))
        return
      }
      const records = await loadChartRecords(auth.query, req.params.sheetId, auth.access, allowedFieldIds)
      const data = await dashboardService.computeChartDataForConfig(chart, applyDashboardFilter(records, dashboardFilters))
      res.json(data)
    } catch (err: unknown) {
      res.status(400).json({ error: (err as Error).message })
    }
  })

  /** GET /api/multitable/sheets/:sheetId/charts/:id — get chart config */
  router.get('/sheets/:sheetId/charts/:id', async (req: Request, res: Response) => {
    try {
      const auth = await requireSheetRead(req, res, req.params.sheetId)
      if (!auth) return
      const chart = await dashboardService.getChart(req.params.id)
      if (!chart || chart.sheetId !== req.params.sheetId) {
        res.status(404).json({ error: 'Chart not found' })
        return
      }
      res.json(chart)
    } catch (err: unknown) {
      res.status(500).json({ error: (err as Error).message })
    }
  })

  /** PATCH /api/multitable/sheets/:sheetId/charts/:id — update chart */
  router.patch('/sheets/:sheetId/charts/:id', async (req: Request, res: Response) => {
    try {
      const auth = await requireSheetManageViews(req, res, req.params.sheetId)
      if (!auth) return
      const chart = await dashboardService.getChart(req.params.id)
      if (!chart || chart.sheetId !== req.params.sheetId) {
        res.status(404).json({ error: 'Chart not found' })
        return
      }
      // F4: validate the EFFECTIVE `type` against CHART_TYPES (updateChart shallow-merges
      // `{...existing,...input}`). A patch that introduces a new type is rejected; a patch with no
      // `type` re-validates the already-stored (always-valid) type, a harmless no-op.
      const effectiveType = (req.body?.type ?? chart.type) as ChartType
      if (!CHART_TYPES.has(effectiveType)) {
        throw new Error('Invalid chart type')
      }
      // v2-d: validate the EFFECTIVE config (updateChart shallow-merges `{...existing,...input}`),
      // so a patch that introduces a series field or changes type/aggregation is checked.
      assertSeriesConstraints(
        (req.body?.dataSource ?? chart.dataSource) as ChartConfig['dataSource'],
        effectiveType,
        readBarMode(req.body?.display ?? chart.display),
      )
      // r12 M3: scatter requires x/y on the effective (merged) config.
      assertScatterFields((req.body?.dataSource ?? chart.dataSource) as ChartConfig['dataSource'], effectiveType)
      if (isMultiOrgStrict() && !await chartViewOnSheet(auth.query, req.params.sheetId, req.body?.viewId)) {
        res.status(404).json({ error: 'View not found' })
        return
      }
      const updated = await dashboardService.updateChart(req.params.id, req.body)
      res.json(updated)
    } catch (err: unknown) {
      sendWriteError(res, err, 400)
    }
  })

  /** DELETE /api/multitable/sheets/:sheetId/charts/:id — delete chart */
  router.delete('/sheets/:sheetId/charts/:id', async (req: Request, res: Response) => {
    try {
      const auth = await requireSheetManageViews(req, res, req.params.sheetId)
      if (!auth) return
      const chart = await dashboardService.getChart(req.params.id)
      if (!chart || chart.sheetId !== req.params.sheetId) {
        res.status(404).json({ error: 'Chart not found' })
        return
      }
      await dashboardService.deleteChart(req.params.id, auth.access)
      res.status(204).send()
    } catch (err: unknown) {
      sendWriteError(res, err, 500)
    }
  })

  /** GET /api/multitable/sheets/:sheetId/charts/:id/data — get computed chart data */
  router.get('/sheets/:sheetId/charts/:id/data', async (req: Request, res: Response) => {
    try {
      const auth = await requireSheetRead(req, res, req.params.sheetId)
      if (!auth) return
      const chart = await dashboardService.getChart(req.params.id)
      if (!chart || chart.sheetId !== req.params.sheetId) {
        res.status(404).json({ error: 'Chart not found' })
        return
      }
      // B4: an optional dashboard-level filter (one filter widget → every data panel). Parsed off the
      // query; AND-combined with the chart's own filter. A denied filter field restricts wholesale.
      const dashboardFilters = parseDashboardFilters(req.query.dashboardFilter)
      const allowedFieldIds = await loadAllowedFieldIds(
        auth.query,
        req.params.sheetId,
        auth.userId,
        auth.capabilities,
        req,
      )
      if (isChartDataRestricted(chart, allowedFieldIds, dashboardFilters)) {
        res.json(restrictedChartData(chart))
        return
      }
      const records = await loadChartRecords(auth.query, req.params.sheetId, auth.access, allowedFieldIds)
      // B4: narrow the ALREADY-masked + row-denied record set by the dashboard filter BEFORE aggregation.
      // computeChartData then runs the chart's own filterRecords on the narrowed set → AND for free, and
      // every chart type (number/scatter/grouped) is covered uniformly (it's a record-level pre-filter).
      const data = await dashboardService.getChartData(req.params.id, applyDashboardFilter(records, dashboardFilters))
      res.json(data)
    } catch (err: unknown) {
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // -----------------------------------------------------------------------
  // Dashboard routes
  // -----------------------------------------------------------------------

  /** GET /api/multitable/sheets/:sheetId/dashboards — list dashboards */
  router.get('/sheets/:sheetId/dashboards', async (req: Request, res: Response) => {
    try {
      const auth = await requireSheetRead(req, res, req.params.sheetId)
      if (!auth) return
      const dashboards = await dashboardService.listDashboards(req.params.sheetId)
      res.json({ dashboards })
    } catch (err: unknown) {
      res.status(500).json({ error: (err as Error).message })
    }
  })

  /** POST /api/multitable/sheets/:sheetId/dashboards — create dashboard */
  router.post('/sheets/:sheetId/dashboards', async (req: Request, res: Response) => {
    try {
      const auth = await requireSheetManageViews(req, res, req.params.sheetId)
      if (!auth) return
      const dashboard = await dashboardService.createDashboard({
        name: req.body.name,
        sheetId: req.params.sheetId,
        createdBy: auth.userId,
      })
      res.status(201).json(dashboard)
    } catch (err: unknown) {
      res.status(400).json({ error: (err as Error).message })
    }
  })

  /** GET /api/multitable/sheets/:sheetId/dashboards/:id — get dashboard */
  router.get('/sheets/:sheetId/dashboards/:id', async (req: Request, res: Response) => {
    try {
      const auth = await requireSheetRead(req, res, req.params.sheetId)
      if (!auth) return
      const dashboard = await dashboardService.getDashboard(req.params.id)
      if (!dashboard || dashboard.sheetId !== req.params.sheetId) {
        res.status(404).json({ error: 'Dashboard not found' })
        return
      }
      res.json(dashboard)
    } catch (err: unknown) {
      res.status(500).json({ error: (err as Error).message })
    }
  })

  /** PATCH /api/multitable/sheets/:sheetId/dashboards/:id — update dashboard */
  router.patch('/sheets/:sheetId/dashboards/:id', async (req: Request, res: Response) => {
    try {
      const auth = await requireSheetManageViews(req, res, req.params.sheetId)
      if (!auth) return
      const dashboard = await dashboardService.getDashboard(req.params.id)
      if (!dashboard || dashboard.sheetId !== req.params.sheetId) {
        res.status(404).json({ error: 'Dashboard not found' })
        return
      }
      const updated = await dashboardService.updateDashboard(req.params.id, req.body)
      res.json(updated)
    } catch (err: unknown) {
      sendWriteError(res, err, 400)
    }
  })

  /** DELETE /api/multitable/sheets/:sheetId/dashboards/:id — delete dashboard */
  router.delete('/sheets/:sheetId/dashboards/:id', async (req: Request, res: Response) => {
    try {
      const auth = await requireSheetManageViews(req, res, req.params.sheetId)
      if (!auth) return
      const dashboard = await dashboardService.getDashboard(req.params.id)
      if (!dashboard || dashboard.sheetId !== req.params.sheetId) {
        res.status(404).json({ error: 'Dashboard not found' })
        return
      }
      await dashboardService.deleteDashboard(req.params.id)
      res.status(204).send()
    } catch (err: unknown) {
      res.status(500).json({ error: (err as Error).message })
    }
  })

  return router
}
