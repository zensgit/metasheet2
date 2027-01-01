/**
 * Wave 2 WP5 slice 1 — SLA / approval-duration observability.
 *
 * Per-instance metrics pipeline. Writes are driven by hooks in
 * ApprovalProductService; all hooks are guarded (log-and-swallow) so
 * metrics failures cannot break the parent approval flow.
 *
 * Query API is injected via the `Query` type so unit tests can mock
 * the pg pool without needing a live database.
 */

import { pool } from '../db/pg'
import { pgClientCleanup } from '../db/pg-client-cleanup'
import { Logger } from '../core/logger'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { approvalInstanceOrgCondition, fenceOrgOf, type OrgBoundAccess } from '../org/object-org'
import {
  getWorkdayCalendarRegistry,
  computeWorkdayDeadline,
  WORKDAY_SEARCH_CAP_DAYS,
} from '../core/workday-calendar-port'

const calendarSlaLogger = new Logger('ApprovalCalendarSla')

/**
 * T3-2 calendar SLA descriptor threaded from the caller into a node-activation stamp. Present ONLY when
 * the activating node opted into a business-time SLA (`NodeTimeoutConfig.unit === 'business'`). `orgId`
 * is the calendar org resolved from the requester/org snapshot at instance start (falls back to 'default').
 */
export interface CalendarSlaInput {
  afterMinutes: number
  orgId: string
}

/**
 * The armed calendar deadline: the absolute business-time due instant and the resolved timezone it was
 * computed in (persisted for audit). Fully snapshotted at the activation instant — a later calendar edit
 * never moves an already-armed deadline.
 */
interface ResolvedCalendarDeadline {
  dueAt: Date
  timezone: string
  orgId: string
}

export type Query = <T = unknown>(
  sql: string,
  params?: unknown[],
) => Promise<{ rows: T[]; rowCount?: number | null }>

export type TransactionRunner = <T>(
  fn: (query: Query) => Promise<T>,
) => Promise<T>

export type ApprovalTerminalState = 'approved' | 'rejected' | 'revoked' | 'returned'

export interface NodeBreakdownEntry {
  nodeKey: string
  activatedAt: string | null
  decidedAt: string | null
  durationSeconds: number | null
  approverIds: string[]
}

export interface ApprovalMetricsRow {
  id: string
  instance_id: string
  template_id: string | null
  tenant_id: string
  started_at: string
  terminal_at: string | null
  terminal_state: ApprovalTerminalState | null
  duration_seconds: number | null
  sla_hours: number | null
  sla_breached: boolean
  sla_breached_at: string | null
  node_breakdown: NodeBreakdownEntry[]
  // T3-2 calendar SLA (nullable / absent on legacy + non-calendar rows).
  sla_calendar_org_id?: string | null
  sla_timezone?: string | null
  sla_due_at?: string | null
  sla_unit?: 'wall_clock' | 'business' | null
  created_at: string
  updated_at: string
}

export interface MetricsSummaryTemplateRow {
  templateId: string | null
  total: number
  approved: number
  rejected: number
  revoked: number
  avgDurationSeconds: number | null
  slaBreachRate: number
}

// T2-3 person/team analytics: the per-template summary shape, regrouped by the requester
// (person) or the requester's frozen department (team). `key` is the requester id or the
// department string; `name` is a representative display name (requester) or the department
// string itself (team). A null `key` is the "(unattributed)" bucket.
export interface MetricsDimensionRow {
  key: string | null
  name: string | null
  total: number
  approved: number
  rejected: number
  revoked: number
  avgDurationSeconds: number | null
  slaBreachRate: number
}

export interface MetricsSummary {
  total: number
  approved: number
  rejected: number
  revoked: number
  returned: number
  running: number
  avgDurationSeconds: number | null
  p50DurationSeconds: number | null
  p95DurationSeconds: number | null
  slaBreachCount: number
  slaCandidateCount: number
  slaBreachRate: number
  byTemplate: MetricsSummaryTemplateRow[]
}

export interface MetricsTopInstanceRow {
  instanceId: string
  templateId: string | null
  startedAt: string
  terminalAt: string | null
  terminalState: ApprovalTerminalState | null
  durationSeconds: number
  slaHours: number | null
  slaBreached: boolean
  slaBreachedAt: string | null
}

export interface MetricsTopTemplateRow {
  templateId: string | null
  total: number
  slaCandidateCount: number
  slaBreachCount: number
  slaBreachRate: number
  avgDurationSeconds: number | null
  p95DurationSeconds: number | null
}

export interface MetricsReport {
  summary: MetricsSummary
  slowestInstances: MetricsTopInstanceRow[]
  breachedTemplates: MetricsTopTemplateRow[]
}

export interface ApprovalBreachContext {
  instanceId: string
  /** Strict mode: the organization of the approval, if it has one that is active. */
  orgId?: string
  templateId: string | null
  templateName: string | null
  currentNodeKey: string | null
  requesterName: string | null
  startedAt: string
  slaHours: number | null
  breachedAt: string | null
}

export interface MetricsSummaryQuery extends OrgBoundAccess {
  tenantId?: string
  since?: Date | string
  until?: Date | string
  limit?: number
}

const DEFAULT_TENANT_ID = 'default'

function resolveTenantId(tenantId?: string | null): string {
  const normalized = typeof tenantId === 'string' ? tenantId.trim() : ''
  return normalized.length > 0 ? normalized : DEFAULT_TENANT_ID
}

/**
 * The rows of one organization. In strict organization mode the approval says whose a row is: `tenant_id` holds what
 * the requester's token named when it was started, or 'default'.
 */
function metricsOwnerCondition(input: MetricsSummaryQuery, params: unknown[], alias?: 'm'): string {
  const organization = fenceOrgOf(input)
  if (organization === undefined) {
    params.push(resolveTenantId(input.tenantId))
    return `${alias ? 'm.' : ''}tenant_id = $1`
  }
  return `EXISTS (SELECT 1 FROM approval_instances owner
        WHERE owner.id = ${alias ?? 'approval_metrics'}.instance_id${approvalInstanceOrgCondition(organization, 'owner', params)})`
}

function normalizeDate(value: Date | string | undefined | null): Date | null {
  if (!value) return null
  if (value instanceof Date) return value
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) ? parsed : null
}

function clampReportLimit(value: number | undefined | null): number {
  return Math.max(1, Math.min(Number.isFinite(value) ? Number(value) : 10, 50))
}

function toNodeBreakdown(raw: unknown): NodeBreakdownEntry[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((entry): entry is NodeBreakdownEntry => {
    return Boolean(entry) && typeof entry === 'object' && 'nodeKey' in (entry as Record<string, unknown>)
  })
}

export class ApprovalMetricsService {
  private readonly transaction: TransactionRunner

  constructor(
    private readonly query: Query = defaultQuery,
    transaction?: TransactionRunner,
  ) {
    this.transaction = transaction ?? (
      query === defaultQuery
        ? defaultTransaction
        : ((fn) => fn(query))
    )
  }

  /**
   * Insert a metrics row when a new approval instance is created. Idempotent:
   * a duplicate instance_id is a no-op (approval flow may retry internally).
   */
  async recordInstanceStart(input: {
    instanceId: string
    templateId: string | null
    tenantId?: string | null
    startedAt: Date
    slaHours?: number | null
    initialNodeKey?: string | null
    // T1-1: when the FIRST (initial) node declares a timeout, stamp its deadline + effect right at
    // instance start — this is the one activation path that does NOT flow through recordNodeActivation.
    timeoutDeadline?: Date | null
    timeoutEffect?: string | null
    // T3-2: present when the initial node opted into a business-time SLA. Computes sla_due_at via the
    // WorkdayCalendarPort (snapshot asOf startedAt; fail-open to wall-clock); its due instant also drives
    // current_node_deadline_at so the node-timeout effect fires at the business deadline.
    calendarSla?: CalendarSlaInput | null
  }): Promise<void> {
    const tenantId = resolveTenantId(input.tenantId)
    const initialBreakdown: NodeBreakdownEntry[] = input.initialNodeKey
      ? [{
        nodeKey: input.initialNodeKey,
        activatedAt: input.startedAt.toISOString(),
        decidedAt: null,
        durationSeconds: null,
        approverIds: [],
      }]
      : []
    const calendar = input.calendarSla
      ? await this.resolveCalendarDeadline(input.calendarSla, input.startedAt, input.instanceId)
      : null
    const deadline = calendar ? calendar.dueAt : (input.timeoutDeadline ?? null)
    await this.query(
      `INSERT INTO approval_metrics
         (instance_id, template_id, tenant_id, started_at, sla_hours, node_breakdown,
          current_node_deadline_at, current_node_timeout_effect,
          sla_due_at, sla_timezone, sla_calendar_org_id, sla_unit)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (instance_id) DO NOTHING`,
      [
        input.instanceId,
        input.templateId,
        tenantId,
        input.startedAt.toISOString(),
        input.slaHours ?? null,
        JSON.stringify(initialBreakdown),
        deadline ? deadline.toISOString() : null,
        input.timeoutEffect ?? null,
        calendar ? calendar.dueAt.toISOString() : null,
        calendar ? calendar.timezone : null,
        calendar ? calendar.orgId : null,
        calendar ? 'business' : null,
      ],
    )
  }

  /**
   * Append a fresh entry to node_breakdown marking the node's activation.
   * If the node already has an open entry (same key, no decidedAt), leave it
   * alone — ApprovalProductService may re-emit on retries.
   */
  async recordNodeActivation(input: {
    instanceId: string
    nodeKey: string
    activatedAt: Date
    // T1-1: when the activating node has a timeout, stamp its deadline + effect; otherwise the
    // columns are cleared so the previous node's deadline can never linger on the new node.
    timeoutDeadline?: Date | null
    timeoutEffect?: string | null
    // T3-2: present when the activating node opted into a business-time SLA. sla_due_at is computed via
    // the WorkdayCalendarPort (snapshot asOf activatedAt; fail-open to wall-clock) and also drives
    // current_node_deadline_at. Absent → the calendar columns are cleared (like the T1-1 deadline).
    calendarSla?: CalendarSlaInput | null
  }): Promise<void> {
    let added = false
    await this.mutateBreakdown(input.instanceId, (breakdown) => {
      const hasOpen = breakdown.some(
        (entry) => entry.nodeKey === input.nodeKey && !entry.decidedAt,
      )
      if (hasOpen) return null
      added = true
      breakdown.push({
        nodeKey: input.nodeKey,
        activatedAt: input.activatedAt.toISOString(),
        decidedAt: null,
        durationSeconds: null,
        approverIds: [],
      })
      return breakdown
    })
    // T1-1 node-timeout: (re)set the deadline columns ONLY when a NEW node was actually activated —
    // to the new node's deadline if it has a timeout, else NULL (clearing the prior node's). A
    // retry / re-emit (an open entry already exists → `added` stays false) is a strict no-op, so it
    // can never push out or clear an existing deadline. Best-effort, like every metrics write.
    //
    // T3-2: on a business-time node the calendar due instant replaces the naive deadline (so the effect
    // fires at the business time) and populates the sla_* columns; a wall-clock / no-timeout node clears
    // them, so a prior node's calendar deadline can never linger on the new node.
    if (added) {
      const calendar = input.calendarSla
        ? await this.resolveCalendarDeadline(input.calendarSla, input.activatedAt, input.instanceId)
        : null
      const deadline = calendar ? calendar.dueAt : (input.timeoutDeadline ?? null)
      await this.query(
        `UPDATE approval_metrics
           SET current_node_deadline_at = $2,
               current_node_timeout_effect = $3,
               sla_due_at = $4,
               sla_timezone = $5,
               sla_calendar_org_id = $6,
               sla_unit = $7
         WHERE instance_id = $1`,
        [
          input.instanceId,
          deadline ? deadline.toISOString() : null,
          input.timeoutEffect ?? null,
          calendar ? calendar.dueAt.toISOString() : null,
          calendar ? calendar.timezone : null,
          calendar ? calendar.orgId : null,
          calendar ? 'business' : null,
        ],
      )
    }
  }

  /**
   * T3-2 — resolve the business-time due instant for a calendar-typed node SLA, fully snapshotted at
   * the activation instant. Consults the WorkdayCalendarPort registry:
   *   - provider bound + calendar for org → walk `afterMinutes` of counting time forward (Q3/Q6);
   *   - provider UNBOUND, provider THROWS, or org UNRESOLVED (`resolve` → null) → FAIL OPEN to natural
   *     elapsed arithmetic (activatedAt + afterMinutes, wall-clock), timezone APP_TIMEZONE → UTC, log (Q4);
   *   - forward search capped at 366 days (Q10) — an all-non-working calendar clamps + logs.
   * NEVER throws — a calendar failure must not block approval creation or disable SLA tracking.
   */
  private async resolveCalendarDeadline(
    input: CalendarSlaInput,
    activatedAt: Date,
    instanceId: string,
  ): Promise<ResolvedCalendarDeadline> {
    const orgId = input.orgId
    const fallbackTimezone = process.env.APP_TIMEZONE || 'UTC'
    const naiveDueAt = new Date(activatedAt.getTime() + input.afterMinutes * 60_000)
    const provider = getWorkdayCalendarRegistry().get()
    if (!provider) {
      calendarSlaLogger.warn(
        `Calendar SLA fail-open for ${instanceId}: no WorkdayCalendarPort provider bound — using wall-clock elapsed`,
      )
      return { dueAt: naiveDueAt, timezone: fallbackTimezone, orgId }
    }
    try {
      const calendar = await provider.resolve(orgId, activatedAt)
      if (!calendar) {
        calendarSlaLogger.warn(
          `Calendar SLA fail-open for ${instanceId}: provider returned no calendar for org '${orgId}' — using wall-clock elapsed`,
        )
        return { dueAt: naiveDueAt, timezone: fallbackTimezone, orgId }
      }
      const timezone = typeof calendar.timezone === 'string' && calendar.timezone.trim().length > 0
        ? calendar.timezone
        : fallbackTimezone
      const { dueAt, clamped } = computeWorkdayDeadline(activatedAt, input.afterMinutes, calendar)
      if (clamped) {
        calendarSlaLogger.warn(
          `Calendar SLA search cap for ${instanceId}: no working time found within ${WORKDAY_SEARCH_CAP_DAYS} days for org '${orgId}' — clamped to horizon`,
        )
      }
      return { dueAt, timezone, orgId }
    } catch (error) {
      calendarSlaLogger.warn(
        `Calendar SLA fail-open for ${instanceId}: provider threw (${error instanceof Error ? error.message : String(error)}) — using wall-clock elapsed`,
      )
      return { dueAt: naiveDueAt, timezone: fallbackTimezone, orgId }
    }
  }

  /**
   * Close the most recent open entry for `nodeKey`. If no open entry exists
   * (e.g. metrics were wired mid-flight), synthesize a zero-duration entry
   * so the audit trail isn't silently dropped.
   */
  async recordNodeDecision(input: {
    instanceId: string
    nodeKey: string
    decidedAt: Date
    approverIds: string[]
  }): Promise<void> {
    await this.mutateBreakdown(input.instanceId, (breakdown) => {
      const openIndex = [...breakdown].reverse().findIndex(
        (entry) => entry.nodeKey === input.nodeKey && !entry.decidedAt,
      )
      if (openIndex >= 0) {
        const trueIndex = breakdown.length - 1 - openIndex
        const entry = breakdown[trueIndex]
        const activatedMs = entry.activatedAt ? Date.parse(entry.activatedAt) : NaN
        const duration = Number.isFinite(activatedMs)
          ? Math.max(0, Math.floor((input.decidedAt.getTime() - activatedMs) / 1000))
          : null
        breakdown[trueIndex] = {
          ...entry,
          decidedAt: input.decidedAt.toISOString(),
          durationSeconds: duration,
          approverIds: input.approverIds,
        }
      } else {
        breakdown.push({
          nodeKey: input.nodeKey,
          activatedAt: null,
          decidedAt: input.decidedAt.toISOString(),
          durationSeconds: null,
          approverIds: input.approverIds,
        })
      }
      return breakdown
    })
    // T1-1: the node is decided — clear ITS timeout deadline so the scanner won't fire for it.
    //
    // RACE FIX: this clear and the following node's `recordNodeActivation` deadline-set are separate,
    // unawaited best-effort metrics calls (both fire post-commit via safeMetricsCall). An UNCONDITIONAL
    // instance-wide clear here can therefore land AFTER the new node's activation write and WIPE the fresh
    // deadline — silently losing the new node's timeout (affects remind + transfer/jump alike). Scope the
    // clear to "the instance is still at the decided node": the forward transition already updated
    // `approval_instances.current_node_key` to the NEXT node inside the committed transaction, so once the
    // flow has advanced this clear is a safe no-op and the activation write is the sole owner of the
    // deadline. On a terminal outcome `recordTerminal` clears unconditionally, so nothing is missed.
    // T3-2: the calendar SLA columns are cleared alongside the T1-1 deadline (same scoped guard) so a
    // decided node's business due can never linger; the next node's activation is the sole owner of them.
    await this.query(
      `UPDATE approval_metrics
         SET current_node_deadline_at = NULL, current_node_timeout_effect = NULL,
             sla_due_at = NULL, sla_timezone = NULL, sla_calendar_org_id = NULL, sla_unit = NULL
       WHERE instance_id = $1
         AND EXISTS (
           SELECT 1 FROM approval_instances i
            WHERE i.id = $1 AND i.current_node_key = $2
         )`,
      [input.instanceId, input.nodeKey],
    )
  }

  /**
   * Mark the instance terminal: set terminal_at, terminal_state, and
   * duration_seconds = terminal_at - started_at. Overwrites any previously
   * set terminal fields — callers should only invoke when the approval
   * instance actually enters a terminal status (approved/rejected/revoked),
   * or when 'returned' is a deliberate close-out.
   */
  async recordTerminal(input: {
    instanceId: string
    terminalState: ApprovalTerminalState
    terminalAt: Date
  }): Promise<void> {
    await this.query(
      `UPDATE approval_metrics
         SET terminal_at = $2,
             terminal_state = $3,
             duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM ($2::timestamptz - started_at))::INTEGER),
             current_node_deadline_at = NULL,
             current_node_timeout_effect = NULL
       WHERE instance_id = $1`,
      [input.instanceId, input.terminalAt.toISOString(), input.terminalState],
    )
  }

  /**
   * T1-1 node-timeout scan: rows whose current node has passed its deadline and not yet fired
   * (deadline NULL after firing/decision => excluded by the partial index). Single-shot is
   * enforced by `markNodeTimeoutFired` clearing the deadline.
   * In strict mode only rows of an active organization, with that organization: the others keep their deadline.
   */
  async scanNodeTimeouts(now: Date): Promise<Array<{ instanceId: string; effect: string; actingOrgId?: string }>> {
    const result = await this.query<{ instance_id: string; current_node_timeout_effect: string | null; org_id?: string }>(
      isMultiOrgStrict() ? `SELECT m.instance_id, m.current_node_timeout_effect, i.org_id
         FROM approval_metrics m
         JOIN approval_instances i ON i.id = m.instance_id
         JOIN orgs o ON o.org_id = i.org_id AND o.status = 'active'
        WHERE m.terminal_at IS NULL
          AND m.current_node_deadline_at IS NOT NULL
          AND m.current_node_deadline_at < $1` : `SELECT instance_id, current_node_timeout_effect
         FROM approval_metrics
        WHERE terminal_at IS NULL
          AND current_node_deadline_at IS NOT NULL
          AND current_node_deadline_at < $1`,
      [now.toISOString()],
    )
    return result.rows.map((r) => ({
      instanceId: r.instance_id, effect: r.current_node_timeout_effect ?? 'remind', ...(r.org_id ? { actingOrgId: r.org_id } : {}),
    }))
  }

  /** Mark a node-timeout as fired (clear deadline + effect) so it can never re-fire for this activation. */
  async markNodeTimeoutFired(instanceId: string): Promise<void> {
    await this.query(
      `UPDATE approval_metrics
         SET current_node_deadline_at = NULL, current_node_timeout_effect = NULL
       WHERE instance_id = $1`,
      [instanceId],
    )
  }

  /**
   * Find all active rows where started_at + sla_hours has elapsed and mark
   * them breached. Returns the list of newly-breached instance ids so the
   * caller can emit audit events / notifications.
   */
  async checkSlaBreaches(now: Date): Promise<string[]> {
    // LEGACY path (unchanged, byte-identical): `sla_hours` elapsed since started_at. Served by the
    // preserved partial index idx_approval_metrics_sla_scan — do NOT modify this predicate.
    const result = await this.query<{ instance_id: string }>(
      `UPDATE approval_metrics
         SET sla_breached = TRUE,
             sla_breached_at = $1
       WHERE terminal_at IS NULL
         AND sla_hours IS NOT NULL
         AND sla_breached = FALSE
         AND started_at + (sla_hours * interval '1 hour') < $1
       RETURNING instance_id`,
      [now.toISOString()],
    )
    // T3-2 CALENDAR path (§6): rebase overdue detection on the actual business-time `sla_due_at`. A
    // separate UPDATE keeps the legacy predicate untouched and lets Postgres use the NEW partial index
    // idx_approval_metrics_sla_due_scan. Rows with sla_due_at NULL (legacy / non-calendar) are untouched.
    const calendar = await this.query<{ instance_id: string }>(
      `UPDATE approval_metrics
         SET sla_breached = TRUE,
             sla_breached_at = $1
       WHERE terminal_at IS NULL
         AND sla_due_at IS NOT NULL
         AND sla_breached = FALSE
         AND sla_due_at < $1
       RETURNING instance_id`,
      [now.toISOString()],
    )
    const ids = new Set<string>()
    for (const row of result.rows) ids.add(row.instance_id)
    for (const row of calendar.rows) ids.add(row.instance_id)
    return [...ids]
  }

  async getMetricsSummary(input: MetricsSummaryQuery = {}): Promise<MetricsSummary> {
    const since = normalizeDate(input.since)
    const until = normalizeDate(input.until)

    const params: unknown[] = []
    const conditions: string[] = [metricsOwnerCondition(input, params)]
    if (since) {
      params.push(since.toISOString())
      conditions.push(`started_at >= $${params.length}`)
    }
    if (until) {
      params.push(until.toISOString())
      conditions.push(`started_at <= $${params.length}`)
    }
    const where = `WHERE ${conditions.join(' AND ')}`

    const overall = await this.query<{
      total: string
      approved: string
      rejected: string
      revoked: string
      returned: string
      running: string
      avg_duration: string | null
      p50_duration: string | null
      p95_duration: string | null
      sla_breach_count: string
      sla_candidate_count: string
    }>(
      `SELECT
         COUNT(*)::text AS total,
         COUNT(*) FILTER (WHERE terminal_state = 'approved')::text AS approved,
         COUNT(*) FILTER (WHERE terminal_state = 'rejected')::text AS rejected,
         COUNT(*) FILTER (WHERE terminal_state = 'revoked')::text AS revoked,
         COUNT(*) FILTER (WHERE terminal_state = 'returned')::text AS returned,
         COUNT(*) FILTER (WHERE terminal_state IS NULL)::text AS running,
         AVG(duration_seconds) FILTER (WHERE duration_seconds IS NOT NULL)::text AS avg_duration,
         PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY duration_seconds)
           FILTER (WHERE duration_seconds IS NOT NULL)::text AS p50_duration,
         PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_seconds)
           FILTER (WHERE duration_seconds IS NOT NULL)::text AS p95_duration,
         COUNT(*) FILTER (WHERE sla_breached = TRUE)::text AS sla_breach_count,
         COUNT(*) FILTER (WHERE sla_hours IS NOT NULL OR sla_due_at IS NOT NULL)::text AS sla_candidate_count
       FROM approval_metrics
       ${where}`,
      params,
    )
    const row = overall.rows[0]
    const total = Number.parseInt(row?.total ?? '0', 10) || 0
    const approved = Number.parseInt(row?.approved ?? '0', 10) || 0
    const rejected = Number.parseInt(row?.rejected ?? '0', 10) || 0
    const revoked = Number.parseInt(row?.revoked ?? '0', 10) || 0
    const returned = Number.parseInt(row?.returned ?? '0', 10) || 0
    const running = Number.parseInt(row?.running ?? '0', 10) || 0
    const slaBreachCount = Number.parseInt(row?.sla_breach_count ?? '0', 10) || 0
    const slaCandidateCount = Number.parseInt(row?.sla_candidate_count ?? '0', 10) || 0

    const perTemplate = await this.query<{
      template_id: string | null
      total: string
      approved: string
      rejected: string
      revoked: string
      avg_duration: string | null
      sla_breach_count: string
      sla_candidate_count: string
    }>(
      `SELECT
         template_id,
         COUNT(*)::text AS total,
         COUNT(*) FILTER (WHERE terminal_state = 'approved')::text AS approved,
         COUNT(*) FILTER (WHERE terminal_state = 'rejected')::text AS rejected,
         COUNT(*) FILTER (WHERE terminal_state = 'revoked')::text AS revoked,
         AVG(duration_seconds) FILTER (WHERE duration_seconds IS NOT NULL)::text AS avg_duration,
         COUNT(*) FILTER (WHERE sla_breached = TRUE)::text AS sla_breach_count,
         COUNT(*) FILTER (WHERE sla_hours IS NOT NULL OR sla_due_at IS NOT NULL)::text AS sla_candidate_count
       FROM approval_metrics
       ${where}
       GROUP BY template_id
       ORDER BY COUNT(*) DESC, template_id ASC
       LIMIT 100`,
      params,
    )

    return {
      total,
      approved,
      rejected,
      revoked,
      returned,
      running,
      avgDurationSeconds: parseNullableNumber(row?.avg_duration),
      p50DurationSeconds: parseNullableNumber(row?.p50_duration),
      p95DurationSeconds: parseNullableNumber(row?.p95_duration),
      slaBreachCount,
      slaCandidateCount,
      slaBreachRate: slaCandidateCount > 0 ? slaBreachCount / slaCandidateCount : 0,
      byTemplate: perTemplate.rows.map((tpl) => {
        const tplCandidate = Number.parseInt(tpl.sla_candidate_count ?? '0', 10) || 0
        const tplBreach = Number.parseInt(tpl.sla_breach_count ?? '0', 10) || 0
        return {
          templateId: tpl.template_id,
          total: Number.parseInt(tpl.total ?? '0', 10) || 0,
          approved: Number.parseInt(tpl.approved ?? '0', 10) || 0,
          rejected: Number.parseInt(tpl.rejected ?? '0', 10) || 0,
          revoked: Number.parseInt(tpl.revoked ?? '0', 10) || 0,
          avgDurationSeconds: parseNullableNumber(tpl.avg_duration),
          slaBreachRate: tplCandidate > 0 ? tplBreach / tplCandidate : 0,
        }
      }),
    }
  }

  /**
   * T2-3 person/team analytics. The per-template summary shape, regrouped by the approval
   * REQUESTER (`dimension='requester'`) or the requester's frozen DEPARTMENT
   * (`dimension='department'` — `directoryDepartment` with a `department` fallback). Read-only,
   * admin-only (enforced at the route), Top-100 by volume; a null group key is the unattributed
   * bucket. Extends the same `approval_metrics m LEFT JOIN approval_instances i` join +
   * `requester_snapshot` JSONB read as `listBreachContextByIds`, with the GROUP key swapped.
   */
  async getMetricsByDimension(
    dimension: 'requester' | 'department',
    input: MetricsSummaryQuery = {},
  ): Promise<MetricsDimensionRow[]> {
    const since = normalizeDate(input.since)
    const until = normalizeDate(input.until)

    const params: unknown[] = []
    const conditions: string[] = [metricsOwnerCondition(input, params, 'm')]
    if (since) {
      params.push(since.toISOString())
      conditions.push(`m.started_at >= $${params.length}`)
    }
    if (until) {
      params.push(until.toISOString())
      conditions.push(`m.started_at <= $${params.length}`)
    }
    const where = `WHERE ${conditions.join(' AND ')}`

    // requester → group by id, pick a representative display name; department → the key IS the name.
    const keyExpr = dimension === 'requester'
      ? `i.requester_snapshot->>'id'`
      : `COALESCE(i.requester_snapshot->>'directoryDepartment', i.requester_snapshot->>'department')`
    const nameSelect = dimension === 'requester'
      ? `MIN(i.requester_snapshot->>'name')`
      : keyExpr

    const result = await this.query<{
      dim_key: string | null
      dim_name: string | null
      total: string
      approved: string
      rejected: string
      revoked: string
      avg_duration: string | null
      sla_breach_count: string
      sla_candidate_count: string
    }>(
      `SELECT
         ${keyExpr} AS dim_key,
         ${nameSelect} AS dim_name,
         COUNT(*)::text AS total,
         COUNT(*) FILTER (WHERE m.terminal_state = 'approved')::text AS approved,
         COUNT(*) FILTER (WHERE m.terminal_state = 'rejected')::text AS rejected,
         COUNT(*) FILTER (WHERE m.terminal_state = 'revoked')::text AS revoked,
         AVG(m.duration_seconds) FILTER (WHERE m.duration_seconds IS NOT NULL)::text AS avg_duration,
         COUNT(*) FILTER (WHERE m.sla_breached = TRUE)::text AS sla_breach_count,
         COUNT(*) FILTER (WHERE m.sla_hours IS NOT NULL OR m.sla_due_at IS NOT NULL)::text AS sla_candidate_count
       FROM approval_metrics m
       LEFT JOIN approval_instances i ON i.id = m.instance_id
       ${where}
       GROUP BY ${keyExpr}
       ORDER BY COUNT(*) DESC, ${keyExpr} ASC
       LIMIT 100`,
      params,
    )

    return result.rows.map((r) => {
      const candidate = Number.parseInt(r.sla_candidate_count ?? '0', 10) || 0
      const breach = Number.parseInt(r.sla_breach_count ?? '0', 10) || 0
      return {
        key: r.dim_key,
        name: r.dim_name,
        total: Number.parseInt(r.total ?? '0', 10) || 0,
        approved: Number.parseInt(r.approved ?? '0', 10) || 0,
        rejected: Number.parseInt(r.rejected ?? '0', 10) || 0,
        revoked: Number.parseInt(r.revoked ?? '0', 10) || 0,
        avgDurationSeconds: parseNullableNumber(r.avg_duration),
        slaBreachRate: candidate > 0 ? breach / candidate : 0,
      }
    })
  }

  async getMetricsByRequester(input: MetricsSummaryQuery = {}): Promise<MetricsDimensionRow[]> {
    return this.getMetricsByDimension('requester', input)
  }

  async getMetricsByDepartment(input: MetricsSummaryQuery = {}): Promise<MetricsDimensionRow[]> {
    return this.getMetricsByDimension('department', input)
  }

  async getMetricsReport(input: MetricsSummaryQuery = {}): Promise<MetricsReport> {
    const summary = await this.getMetricsSummary(input)
    const since = normalizeDate(input.since)
    const until = normalizeDate(input.until)
    const limit = clampReportLimit(input.limit)

    const params: unknown[] = []
    const conditions: string[] = [metricsOwnerCondition(input, params)]
    if (since) {
      params.push(since.toISOString())
      conditions.push(`started_at >= $${params.length}`)
    }
    if (until) {
      params.push(until.toISOString())
      conditions.push(`started_at <= $${params.length}`)
    }
    const where = `WHERE ${conditions.join(' AND ')}`

    const slowestLimitParam = [...params, limit]
    const slowestInstances = await this.query<{
      instance_id: string
      template_id: string | null
      started_at: string
      terminal_at: string | null
      terminal_state: ApprovalTerminalState | null
      duration_seconds: string | number
      sla_hours: string | number | null
      sla_breached: boolean
      sla_breached_at: string | null
    }>(
      `SELECT
         instance_id,
         template_id,
         started_at,
         terminal_at,
         terminal_state,
         duration_seconds,
         sla_hours,
         sla_breached,
         sla_breached_at
       FROM approval_metrics
       ${where}
         AND duration_seconds IS NOT NULL
       ORDER BY duration_seconds DESC, terminal_at DESC NULLS LAST
       LIMIT $${slowestLimitParam.length}`,
      slowestLimitParam,
    )

    const templateLimitParam = [...params, limit]
    const breachedTemplates = await this.query<{
      template_id: string | null
      total: string
      sla_candidate_count: string
      sla_breach_count: string
      avg_duration: string | null
      p95_duration: string | null
    }>(
      `SELECT
         template_id,
         COUNT(*)::text AS total,
         COUNT(*) FILTER (WHERE sla_hours IS NOT NULL OR sla_due_at IS NOT NULL)::text AS sla_candidate_count,
         COUNT(*) FILTER (WHERE sla_breached = TRUE)::text AS sla_breach_count,
         AVG(duration_seconds) FILTER (WHERE duration_seconds IS NOT NULL)::text AS avg_duration,
         PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_seconds)
           FILTER (WHERE duration_seconds IS NOT NULL)::text AS p95_duration
       FROM approval_metrics
       ${where}
       GROUP BY template_id
       HAVING COUNT(*) FILTER (WHERE sla_hours IS NOT NULL OR sla_due_at IS NOT NULL) > 0
       ORDER BY
         (COUNT(*) FILTER (WHERE sla_breached = TRUE))::float
           / NULLIF(COUNT(*) FILTER (WHERE sla_hours IS NOT NULL OR sla_due_at IS NOT NULL), 0) DESC,
         COUNT(*) FILTER (WHERE sla_breached = TRUE) DESC,
         COUNT(*) DESC
       LIMIT $${templateLimitParam.length}`,
      templateLimitParam,
    )

    return {
      summary,
      slowestInstances: slowestInstances.rows.map((row) => ({
        instanceId: row.instance_id,
        templateId: row.template_id,
        startedAt: row.started_at,
        terminalAt: row.terminal_at,
        terminalState: row.terminal_state,
        durationSeconds: Number(row.duration_seconds) || 0,
        slaHours: row.sla_hours === null ? null : Number(row.sla_hours),
        slaBreached: row.sla_breached,
        slaBreachedAt: row.sla_breached_at,
      })),
      breachedTemplates: breachedTemplates.rows.map((row) => {
        const slaCandidateCount = Number.parseInt(row.sla_candidate_count ?? '0', 10) || 0
        const slaBreachCount = Number.parseInt(row.sla_breach_count ?? '0', 10) || 0
        return {
          templateId: row.template_id,
          total: Number.parseInt(row.total ?? '0', 10) || 0,
          slaCandidateCount,
          slaBreachCount,
          slaBreachRate: slaCandidateCount > 0 ? slaBreachCount / slaCandidateCount : 0,
          avgDurationSeconds: parseNullableNumber(row.avg_duration),
          p95DurationSeconds: parseNullableNumber(row.p95_duration),
        }
      }),
    }
  }

  async getInstanceMetrics(instanceId: string): Promise<ApprovalMetricsRow | null> {
    const result = await this.query<ApprovalMetricsRow>(
      `SELECT * FROM approval_metrics WHERE instance_id = $1`,
      [instanceId],
    )
    const row = result.rows[0]
    if (!row) return null
    return { ...row, node_breakdown: toNodeBreakdown(row.node_breakdown) }
  }

  /**
   * Wave 2 WP5 follow-up — list instance ids whose breach has not yet been
   * successfully notified. Used by the scheduler tick to retry failed
   * dispatches across restarts and leader takeovers.
   *
   * Ordering: oldest breach first so the longest-overdue rows resurface
   * before newer breaches when we hit the limit. NULLS FIRST keeps any
   * legacy rows where `sla_breached_at` was never recorded at the front
   * rather than starving them.
   *
   * Strict mode: only the approvals of `orgIds`, the organizations that have a
   * channel. Nothing else can be sent now, so it takes no place in the list.
   * The organizations take turns, each with its oldest breach first, and the
   * list has at least one place for each of them: every one of them is in every
   * list, however many reminders of others wait or fail. So with more such
   * organizations than `limit`, or than the cap of 1,000, the list is as long as
   * they are many, and one tick of the scheduler sends that many reminders.
   */
  async listBreachesPendingNotification(limit: number = 200, orgIds: readonly string[] = []): Promise<string[]> {
    const clamped = Math.max(1, Math.min(Number.isFinite(limit) ? limit : 200, 1000))
    const strict = isMultiOrgStrict()
    if (strict && orgIds.length === 0) return []
    const result = await this.query<{ instance_id: string }>(
      strict ? `SELECT m.instance_id
         FROM approval_metrics m
         JOIN approval_instances i ON i.id = m.instance_id
        WHERE m.sla_breached = TRUE
          AND m.breach_notified_at IS NULL
          AND i.org_id = ANY($2::text[])
        ORDER BY row_number() OVER (PARTITION BY i.org_id ORDER BY m.sla_breached_at NULLS FIRST, m.started_at),
                 m.sla_breached_at NULLS FIRST, m.started_at ASC
        LIMIT $1` : `SELECT instance_id
         FROM approval_metrics
        WHERE sla_breached = TRUE
          AND breach_notified_at IS NULL
        ORDER BY sla_breached_at NULLS FIRST, started_at ASC
        LIMIT $1`,
      strict ? [Math.max(clamped, orgIds.length), [...orgIds]] : [clamped],
    )
    return result.rows.map((row) => row.instance_id)
  }

  /**
   * Wave 2 WP5 follow-up — record successful notification dispatch.
   * Filters `breach_notified_at IS NULL` so a re-run can never overwrite
   * an existing timestamp (preserves the earliest notify time on retries
   * that race with a previous tick).
   */
  async markBreachNotified(instanceIds: string[], notifiedAt: Date = new Date()): Promise<void> {
    if (!Array.isArray(instanceIds) || instanceIds.length === 0) return
    await this.query(
      `UPDATE approval_metrics
          SET breach_notified_at = $2
        WHERE instance_id = ANY($1::text[])
          AND breach_notified_at IS NULL`,
      [instanceIds, notifiedAt.toISOString()],
    )
  }

  async listActiveBreaches(input: MetricsSummaryQuery = {}): Promise<ApprovalMetricsRow[]> {
    const params: unknown[] = []
    const owner = metricsOwnerCondition(input, params)
    const limit = Math.max(1, Math.min(input.limit ?? 50, 200))
    const result = await this.query<ApprovalMetricsRow>(
      `SELECT * FROM approval_metrics
       WHERE ${owner}
         AND sla_breached = TRUE
         AND terminal_at IS NULL
       ORDER BY sla_breached_at DESC NULLS LAST, started_at ASC
       LIMIT $2`,
      [...params, limit],
    )
    return result.rows.map((row) => ({ ...row, node_breakdown: toNodeBreakdown(row.node_breakdown) }))
  }

  /**
   * Wave 2 WP5 — breach notifier support. Returns per-instance context the
   * notifier needs to compose human-readable messages: template name, current
   * node, requester display name, started_at, sla_hours.
   *
   * The JOINs are LEFT so a missing template / instance row degrades to
   * `null` rather than silently dropping a breach from the notification batch.
   */
  async listBreachContextByIds(instanceIds: string[]): Promise<ApprovalBreachContext[]> {
    if (!Array.isArray(instanceIds) || instanceIds.length === 0) return []
    const strict = isMultiOrgStrict()
    const result = await this.query<{
      instance_id: string
      org_id?: string | null
      template_id: string | null
      template_name: string | null
      instance_title: string | null
      current_node_key: string | null
      requester_snapshot: unknown
      started_at: string
      sla_hours: string | number | null
      sla_breached_at: string | null
    }>(
      `SELECT m.instance_id,
              m.template_id,
              m.started_at,
              m.sla_hours,
              m.sla_breached_at,
              t.name AS template_name,
              i.title AS instance_title,
              i.current_node_key,
              i.requester_snapshot${strict ? ', o.org_id' : ''}
         FROM approval_metrics m
         LEFT JOIN approval_instances i ON i.id = m.instance_id
         LEFT JOIN approval_templates t ON t.id = m.template_id${strict ? `
         LEFT JOIN orgs o ON o.org_id = i.org_id AND o.status = 'active'` : ''}
        WHERE m.instance_id = ANY($1::text[])`,
      [instanceIds],
    )
    return result.rows.map((row) => {
      const requester = row.requester_snapshot && typeof row.requester_snapshot === 'object'
        ? row.requester_snapshot as Record<string, unknown>
        : null
      const requesterName = typeof requester?.name === 'string' && requester.name.trim().length > 0
        ? requester.name.trim()
        : typeof requester?.id === 'string' && requester.id.trim().length > 0
          ? requester.id.trim()
          : null
      const slaHours = row.sla_hours === null || row.sla_hours === undefined
        ? null
        : Number(row.sla_hours)
      return {
        instanceId: row.instance_id,
        ...(row.org_id ? { orgId: row.org_id } : {}),
        templateId: row.template_id,
        templateName: row.template_name ?? row.instance_title ?? null,
        currentNodeKey: row.current_node_key,
        requesterName,
        startedAt: row.started_at,
        slaHours: Number.isFinite(slaHours) ? (slaHours as number) : null,
        breachedAt: row.sla_breached_at,
      }
    })
  }

  private async mutateBreakdown(
    instanceId: string,
    mutate: (breakdown: NodeBreakdownEntry[]) => NodeBreakdownEntry[] | null,
  ): Promise<void> {
    await this.transaction(async (query) => {
      const row = await this.loadBreakdown(instanceId, query)
      if (!row) return
      const next = mutate(row.breakdown)
      if (!next) return
      await query(
        `UPDATE approval_metrics SET node_breakdown = $2::jsonb WHERE instance_id = $1`,
        [instanceId, JSON.stringify(next)],
      )
    })
  }

  private async loadBreakdown(instanceId: string, query: Query): Promise<{ breakdown: NodeBreakdownEntry[] } | null> {
    const result = await query<{ node_breakdown: unknown }>(
      `SELECT node_breakdown FROM approval_metrics WHERE instance_id = $1 FOR UPDATE`,
      [instanceId],
    )
    const row = result.rows[0]
    if (!row) return null
    return { breakdown: toNodeBreakdown(row.node_breakdown) }
  }
}

function parseNullableNumber(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : null
}

async function defaultQuery<T = unknown>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount?: number | null }> {
  if (!pool) throw new Error('Database not available')
  const result = await pool.query<T>(sql, params)
  return { rows: result.rows, rowCount: result.rowCount }
}

async function defaultTransaction<T>(fn: (query: Query) => Promise<T>): Promise<T> {
  if (!pool) throw new Error('Database not available')
  const client = await pool.connect()
  const cleanup = pgClientCleanup(client)
  const txQuery: Query = async <R = unknown>(sqlText: string, params: unknown[] = []) => {
    const result = await client.query<R>(sqlText, params)
    return { rows: result.rows, rowCount: result.rowCount }
  }
  try {
    await client.query('BEGIN')
    const result = await fn(txQuery)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await cleanup.rollbackAfterError()
    throw error
  } finally {
    cleanup.release()
  }
}

let sharedInstance: ApprovalMetricsService | null = null
export function getApprovalMetricsService(): ApprovalMetricsService {
  if (!sharedInstance) sharedInstance = new ApprovalMetricsService()
  return sharedInstance
}

export function resetApprovalMetricsServiceForTesting(): void {
  sharedInstance = null
}
