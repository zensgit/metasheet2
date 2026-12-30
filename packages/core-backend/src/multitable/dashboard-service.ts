/**
 * Dashboard Service — V2 (PostgreSQL-backed)
 *
 * Replaces in-memory Maps with Kysely queries against
 * multitable_charts and multitable_dashboards tables.
 * Aggregation still delegates to ChartAggregationService.
 */

import { randomUUID } from 'crypto'
import { CompiledQuery, sql } from 'kysely'
import { fenceOrgOf, type OrgBoundAccess } from '../org/object-org'

import type { ChartConfig, ChartCreateInput } from './charts'
import type {
  Dashboard,
  DashboardCreateInput,
  DashboardPanel,
  DashboardUpdateInput,
} from './dashboard'
import { ChartAggregationService } from './chart-aggregation-service'
import type { ChartData } from './chart-aggregation-service'
import { db } from '../db/db'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { assertSheetReferences, CrossOrgReferenceError } from '../org/reference-wall'

export type RecordProvider = (sheetId: string) => Promise<Array<{ data: Record<string, unknown> }>>

function dashboardWrite<T>(write: (tx: typeof db) => Promise<T>): Promise<T> {
  return isMultiOrgStrict() ? db.transaction().execute(write) : write(db)
}

type SheetReferences = Partial<Record<'meta_views' | 'meta_fields' | 'multitable_charts', unknown[]>>

/** `stored` is what the same chart or dashboard named before this write: of that, an id that nothing has any more may stay. */
async function assertSameSheet(
  tx: typeof db,
  sheetId: string,
  refs: SheetReferences,
  stored: SheetReferences = {},
): Promise<void> {
  let hasReferences = false
  for (const table of ['meta_views', 'meta_fields', 'multitable_charts'] as const) {
    const ids = [...new Set((refs[table] ?? []).filter(id => id != null))]
    if (ids.length === 0) continue
    hasReferences = true
    if (!ids.every((id): id is string => typeof id === 'string')) throw new CrossOrgReferenceError()
    const found = await tx.selectFrom(table).select('id')
      .where('sheet_id', '=', sheetId).where('id', 'in', ids).forShare().execute()
    if (found.length === ids.length) continue
    const here = new Set(found.map(row => row.id))
    const rest = ids.filter(id => !here.has(id))
    if (rest.some(id => !stored[table]?.includes(id))) throw new CrossOrgReferenceError()
    const elsewhere = await tx.selectFrom(table).select('id').where('id', 'in', rest).limit(1).execute()
    if (elsewhere.length) throw new CrossOrgReferenceError()
  }
  if (hasReferences) {
    await assertSheetReferences((text, params) => tx.executeQuery(CompiledQuery.raw(text, params)), { sheetId }, [sheetId])
  }
}

/** What a chart names. `strict` refuses a data source that is no object; what was stored before is read as far as it goes. */
function chartReferences(chart: Pick<ChartConfig, 'viewId' | 'dataSource'>, strict: boolean): SheetReferences {
  let source: unknown = chart.dataSource
  try {
    if (typeof source === 'string') source = JSON.parse(source)
  } catch (error) {
    if (strict) throw error
    source = null
  }
  if (Array.isArray(source) || typeof source === 'string') {
    if (strict) throw new CrossOrgReferenceError()
    source = null
  }
  const settings = (source ?? {}) as Record<string, unknown> & { aggregation?: { fieldId?: unknown } }
  const fields = Object.entries(settings).filter(([key]) => key.endsWith('FieldId')).map(([, id]) => id)
  return { meta_views: [chart.viewId], meta_fields: [...fields, settings.aggregation?.fieldId] }
}

async function assertChartReferences(tx: typeof db, chart: ChartConfig, stored?: ChartConfig): Promise<void> {
  if (!isMultiOrgStrict()) return
  await assertSameSheet(tx, chart.sheetId, chartReferences(chart, true), stored ? chartReferences(stored, false) : {})
}

/** What the panels of a dashboard name, as far as they can be read. */
function panelReferences(input: unknown): SheetReferences {
  let panels = input
  try {
    if (typeof panels === 'string') panels = JSON.parse(panels)
  } catch {
    panels = []
  }
  const charts: unknown[] = []
  const fields: unknown[] = []
  for (const panel of Array.isArray(panels) ? panels : []) {
    charts.push(panel?.chartId)
    fields.push(panel?.metricConfig?.valueFieldId, panel?.filterConfig?.fieldId)
  }
  return { multitable_charts: charts, meta_fields: fields }
}

// The driver encodes a JS array as a PostgreSQL array, which is no JSON. Panels may also arrive as text that is JSON.
function panelsValue(panels: DashboardPanel[]) {
  return sql<Record<string, unknown>[]>`${typeof panels === 'string' ? panels : JSON.stringify(panels)}::jsonb`
}

async function checkedPanels(tx: typeof db, sheetId: string, input: DashboardPanel[], stored?: unknown) {
  if (!isMultiOrgStrict()) return panelsValue(input)
  const panels = typeof input === 'string' ? JSON.parse(input) : input
  if (!Array.isArray(panels)) {
    // A legacy empty panel array can be stored as the JSON object {}.
    if (panels && typeof panels === 'object' && !Object.keys(panels).length) return panelsValue([])
    throw new CrossOrgReferenceError()
  }
  const charts: unknown[] = []
  const fields: unknown[] = []
  for (const panel of panels) {
    if (Array.isArray(panel) || Array.isArray(panel?.metricConfig) || Array.isArray(panel?.filterConfig)) {
      throw new CrossOrgReferenceError()
    }
    charts.push(panel?.chartId)
    fields.push(panel?.metricConfig?.valueFieldId, panel?.filterConfig?.fieldId)
  }
  await assertSameSheet(tx, sheetId, { multitable_charts: charts, meta_fields: fields }, panelReferences(stored))
  return panelsValue(panels)
}

export class DashboardService {
  private aggregationService = new ChartAggregationService()
  private recordProvider: RecordProvider | undefined

  /**
   * Optionally inject a record provider that fetches records for a sheet.
   * If not set, `getChartData` will return empty data.
   */
  setRecordProvider(provider: RecordProvider): void {
    this.recordProvider = provider
  }

  // -----------------------------------------------------------------------
  // Chart CRUD
  // -----------------------------------------------------------------------

  async createChart(sheetId: string, input: ChartCreateInput): Promise<ChartConfig> {
    const id = `chart_${randomUUID()}`
    const now = new Date().toISOString()
    const chart: ChartConfig = {
      id,
      name: input.name,
      type: input.type,
      sheetId,
      viewId: input.viewId,
      dataSource: input.dataSource,
      display: input.display ?? {},
      createdBy: input.createdBy ?? 'system',
      createdAt: now,
    }

    await dashboardWrite(async (tx) => {
      await assertChartReferences(tx, chart)
      await tx
        .insertInto('multitable_charts')
        .values({
          id: chart.id,
          name: chart.name,
          type: chart.type,
          sheet_id: chart.sheetId,
          view_id: chart.viewId ?? null,
          data_source: chart.dataSource as unknown as Record<string, unknown>,
          display: chart.display as Record<string, unknown>,
          created_by: chart.createdBy,
        })
        .execute()
    })

    return chart
  }

  async getChart(chartId: string): Promise<ChartConfig | undefined> {
    const row = await db
      .selectFrom('multitable_charts')
      .selectAll()
      .where('id', '=', chartId)
      .executeTakeFirst()

    return row ? toChartConfig(row) : undefined
  }

  async listCharts(sheetId: string): Promise<ChartConfig[]> {
    const rows = await db
      .selectFrom('multitable_charts')
      .selectAll()
      .where('sheet_id', '=', sheetId)
      .execute()

    return rows.map(toChartConfig)
  }

  async updateChart(chartId: string, input: Partial<ChartConfig>): Promise<ChartConfig> {
    const existing = await this.getChart(chartId)
    if (!existing) throw new Error(`Chart not found: ${chartId}`)

    const updated: ChartConfig = {
      ...existing,
      ...input,
      id: existing.id,
      sheetId: existing.sheetId,
      createdBy: existing.createdBy,
      createdAt: existing.createdAt,
      updatedAt: new Date().toISOString(),
    }

    await dashboardWrite(async (tx) => {
      await assertChartReferences(tx, updated, existing)
      await tx
        .updateTable('multitable_charts')
        .set({
          name: updated.name,
          type: updated.type,
          view_id: updated.viewId ?? null,
          data_source: updated.dataSource as unknown as Record<string, unknown>,
          display: updated.display as Record<string, unknown>,
        })
        .where('id', '=', chartId)
        .execute()
    })

    return updated
  }

  async deleteChart(chartId: string, access: OrgBoundAccess = {}): Promise<void> {
    const orgId = fenceOrgOf(access)
    if (orgId === null) return
    // The chart and the panels that show it go together, in compatibility mode as well.
    await db.transaction().execute(async (tx) => {
      await tx.deleteFrom('multitable_charts').where('id', '=', chartId).execute()

      // Also remove from any dashboard panels. In strict mode only from the ones of this organization, and only where
      // the panels that stay refer to nothing outside their sheet: otherwise the chart stays too.
      const dashboards = orgId === undefined
        ? await tx.selectFrom('multitable_dashboards').selectAll().execute()
        : (await sql<{ id: string; sheet_id: string; panels: unknown }>`SELECT d.id, d.sheet_id, d.panels
            FROM multitable_dashboards d JOIN meta_sheets s ON s.id = d.sheet_id JOIN meta_bases b ON b.id = s.base_id
            WHERE b.org_id = ${orgId} AND d.panels @> ${JSON.stringify([{ chartId }])}::jsonb
            ORDER BY d.id FOR UPDATE OF d`.execute(tx)).rows

      for (const dash of dashboards) {
        const panels = (typeof dash.panels === 'string'
          ? JSON.parse(dash.panels)
          : dash.panels) as DashboardPanel[]
        const filtered = panels.filter((p) => p.chartId !== chartId)
        if (filtered.length !== panels.length) {
          await tx
            .updateTable('multitable_dashboards')
            .set({ panels: await checkedPanels(tx, dash.sheet_id, filtered, panels) })
            .where('id', '=', dash.id)
            .execute()
        }
      }
    })
  }

  // -----------------------------------------------------------------------
  // Dashboard CRUD
  // -----------------------------------------------------------------------

  async createDashboard(input: DashboardCreateInput): Promise<Dashboard> {
    const id = `dash_${randomUUID()}`
    const now = new Date().toISOString()
    const dashboard: Dashboard = {
      id,
      name: input.name,
      sheetId: input.sheetId,
      panels: [],
      createdBy: input.createdBy ?? 'system',
      createdAt: now,
    }

    await db
      .insertInto('multitable_dashboards')
      .values({
        id: dashboard.id,
        name: dashboard.name,
        sheet_id: dashboard.sheetId,
        panels: panelsValue(dashboard.panels),
        created_by: dashboard.createdBy,
      })
      .execute()

    return dashboard
  }

  async getDashboard(dashboardId: string): Promise<Dashboard | undefined> {
    const row = await db
      .selectFrom('multitable_dashboards')
      .selectAll()
      .where('id', '=', dashboardId)
      .executeTakeFirst()

    return row ? toDashboard(row) : undefined
  }

  async listDashboards(sheetId: string): Promise<Dashboard[]> {
    const rows = await db
      .selectFrom('multitable_dashboards')
      .selectAll()
      .where('sheet_id', '=', sheetId)
      .execute()

    return rows.map(toDashboard)
  }

  async updateDashboard(dashboardId: string, input: DashboardUpdateInput): Promise<Dashboard> {
    const existing = await this.getDashboard(dashboardId)
    if (!existing) throw new Error(`Dashboard not found: ${dashboardId}`)

    const updated: Dashboard = {
      ...existing,
      name: input.name ?? existing.name,
      panels: input.panels ?? existing.panels,
      updatedAt: new Date().toISOString(),
    }

    await dashboardWrite(async (tx) => {
      const panels = await checkedPanels(tx, updated.sheetId, updated.panels, existing.panels)
      await tx
        .updateTable('multitable_dashboards')
        .set({ name: updated.name, panels })
        .where('id', '=', dashboardId)
        .execute()
    })

    return updated
  }

  async deleteDashboard(dashboardId: string): Promise<void> {
    await db
      .deleteFrom('multitable_dashboards')
      .where('id', '=', dashboardId)
      .execute()
  }

  // -----------------------------------------------------------------------
  // Chart data computation
  // -----------------------------------------------------------------------

  async getChartData(chartId: string, records?: Array<{ data: Record<string, unknown> }>): Promise<ChartData> {
    const chart = await this.getChart(chartId)
    if (!chart) throw new Error(`Chart not found: ${chartId}`)

    return this.computeChartDataForConfig(chart, records)
  }

  /**
   * Compute chart data. Callers SHOULD pass `records` already loaded with the actor's row-level
   * read-deny applied (the production route does this via loadChartRecords) so aggregation never leaks
   * over records the actor cannot read. When `records` is omitted, fall back to the injected
   * recordProvider (test wiring) or an empty set.
   */
  async computeChartDataForConfig(chart: ChartConfig, records?: Array<{ data: Record<string, unknown> }>): Promise<ChartData> {
    let recs = records
    if (!recs) {
      recs = this.recordProvider ? await this.recordProvider(chart.sheetId) : []
    }

    return this.aggregationService.computeChartData(chart, recs)
  }
}

// ── Row-to-domain mappers ───────────────────────────────────────────────────

function toChartConfig(row: Record<string, unknown>): ChartConfig {
  const dataSource = typeof row.data_source === 'string'
    ? JSON.parse(row.data_source)
    : row.data_source
  const display = typeof row.display === 'string'
    ? JSON.parse(row.display)
    : row.display
  return {
    id: row.id as string,
    name: row.name as string,
    type: row.type as ChartConfig['type'],
    sheetId: row.sheet_id as string,
    viewId: (row.view_id as string) ?? undefined,
    dataSource,
    display: display ?? {},
    createdBy: row.created_by as string,
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
    updatedAt: row.updated_at
      ? row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at)
      : undefined,
  }
}

function toDashboard(row: Record<string, unknown>): Dashboard {
  const panels = typeof row.panels === 'string'
    ? JSON.parse(row.panels)
    : row.panels
  return {
    id: row.id as string,
    name: row.name as string,
    sheetId: row.sheet_id as string,
    panels: panels ?? [],
    createdBy: row.created_by as string,
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
    updatedAt: row.updated_at
      ? row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at)
      : undefined,
  }
}
