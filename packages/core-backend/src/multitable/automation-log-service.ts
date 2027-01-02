/**
 * Automation Execution Log Service — V2 (PostgreSQL-backed)
 * Replaces the in-memory circular buffer with Kysely queries
 * against the multitable_automation_executions table.
 */

import { sql } from 'kysely'
import { db } from '../db/db'
import { toJsonValue } from '../db/type-helpers'
import type { OrgBoundAccess } from '../org/object-org'
import { executionSheetIdsInFence } from './automation-execution-names'
import { AUTOMATION_EXECUTION_SCHEMA_VERSION } from './automation-executor'
import type { AutomationExecution, AutomationStepResult } from './automation-executor'
import { redactString, redactValue } from './automation-log-redact'
import { buildStepOutput } from './automation-step-outputs'
import type { StepsPreviewLogEntry } from '../integration/automation-steps-preview'

/**
 * Rows that are not rule executions and stay out of the rule-monitoring reads (getRecent, listExecutions):
 * button runs (B1-S1 D0-A §6), synthetic integration previews (C1/S2) and step previews (iPaaS S4-d). All remain readable by getById.
 */
const NON_RULE_EXECUTION_TRIGGERS = ['button', 'integration_preview', 'steps_preview']

const batchLabels = {
  open: '等待合并', sealed: '等待发送', sending: '正在发送', sent: '已发送',
  partly: '部分发送', failed: '发送失败', cancelled: '已取消', unknown: '发送结果待核实',
}

const batchReasons: Record<string, string> = {
  sheet_deleted: '数据表已删除', rule_deleted: '规则已删除', rule_disabled: '规则已停用',
  action_removed: '消息动作已删除', action_changed: '消息动作已更改', merge_disabled: '已关闭合并多行',
  view_unavailable: '视图不可用', records_deleted: '记录已删除', no_readable_rows: '没有可以查看的行',
  creator_unauthorized: '规则创建人已无权限', no_recipients: '没有接收人', member_group_missing: '成员组不存在',
  roster_unavailable: '无法读取成员名单', recipient_not_authorized: '接收人不在可选人员范围内',
  dingtalk_not_linked: '未绑定可用的钉钉账号', dingtalk_unavailable: '钉钉暂不可用',
  dingtalk_refused: '钉钉拒绝发送', dingtalk_unknown: '无法确认钉钉是否收到消息，未自动重发',
  approval_template_changed: '批量下推流程或发布版本已变化或不可用，请重新选择流程',
  approval_rule_changed: '合并审批规则已更改', approval_rows_changed: '本批记录已变化，请重新核对',
  approval_failed: '审批未发起，请检查流程设置和发起权限',
  approval_pending: '上一个审批还没结束，已跳过',
  internal_error: '系统出错，多次重试仍未成功',
}

/** Only the authorized rule log needs the live result. Never enrich the stored retry input. */
async function withBatchResults(ruleId: string, executions: AutomationExecution[]) {
  const references = new Map<string, AutomationStepResult[]>()
  for (const execution of executions) {
    for (const step of execution.steps ?? []) {
      if (step.actionType !== 'send_notification' && step.actionType !== 'send_dingtalk_person_message'
        && step.actionType !== 'send_dingtalk_group_message' && step.actionType !== 'start_approval') continue
      const output = step.output as { batchId?: unknown; message?: unknown } | null
      const id = output?.batchId
      if (output?.message !== '已加入批次' || typeof id !== 'string'
        || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) continue
      const steps = references.get(id) ?? []
      steps.push(step)
      references.set(id, steps)
    }
  }
  if (!references.size) return executions
  const batches = await db.selectFrom('meta_automation_batches')
    .select(['id', 'action_type', 'approval_instance_id', 'status', 'reason', 'next_attempt_at',
      'row_count', 'sent_count', 'failed_count', 'skipped_count', 'unknown_count'])
    .where('rule_id', '=', ruleId).where('id', 'in', [...references.keys()]).execute()
  for (const batch of batches) {
    const approval = batch.action_type === 'start_approval'
    const result = {
      status: batch.status,
      label: batch.next_attempt_at ? '等待重试'
        : approval && batch.status === 'sent' ? '已发起审批'
          : approval && batch.status === 'failed' ? '审批发起失败' : batchLabels[batch.status],
      ...(approval && batch.approval_instance_id ? { instanceId: batch.approval_instance_id } : {}),
      reason: batch.reason,
      reasonText: batch.next_attempt_at && batch.reason === 'internal_error'
        ? '系统出错' : batch.reason ? batchReasons[batch.reason] : undefined,
      rows: batch.row_count, sent: batch.sent_count, failed: batch.failed_count,
      skipped: batch.skipped_count, unknown: batch.unknown_count,
    }
    for (const step of references.get(batch.id) ?? []) {
      if (step.actionType !== batch.action_type) continue
      step.output = { message: '已加入批次', batchId: batch.id, batchResult: result }
    }
  }
  return executions
}

/** Minimal query surface a transaction client satisfies (pg `QueryResult` shape). */
export type ExecutionLogQueryFn = (
  sql: string,
  params?: unknown[],
) => Promise<{ rows: unknown[]; rowCount?: number | null }>

/** The only shape `recordSyntheticPreviewSummary` accepts (fixed ids, enums and counts). */
export type SyntheticPreviewLogEntry = Readonly<{
  executionId: string
  ruleId: string
  sheetId: string
  actorId: string
  triggeredAt: string
  finishedAt: string
  summary: Readonly<{
    outcome: string
    operation: Readonly<{ id: string; version: number }>
    consumer: string
    fixtureId: string
    mappingPresetId: string
    counts: Readonly<{ pages: number; rows: number; bytes: number }>
    durationMs: number
    steps: readonly Readonly<{ stepId: string; type: string; status: string; durationMs: number }>[]
  }>
}>

export interface AutomationStats {
  total: number
  success: number
  failed: number
  skipped: number
  avgDuration: number
}

/** A run whose rule is on a sheet of another organization by now belongs to neither. A rule that is gone says nothing. */
function readableExecutions(access: OrgBoundAccess) {
  const runs = db.selectFrom('multitable_automation_executions')
  const visible = executionSheetIdsInFence(access)
  return visible
    ? runs.where('sheet_id', 'in', visible).where(({ not, exists, selectFrom }) => not(exists(selectFrom('automation_rules as r').select('r.id')
      .whereRef('r.id', '=', 'multitable_automation_executions.rule_id').where('r.sheet_id', 'not in', visible))))
    : runs
}

export class AutomationLogService {
  /**
   * Record an execution log by inserting into the database.
   */
  async record(execution: AutomationExecution): Promise<void> {
    const persisted = toPersistedExecutionValues(execution)
    await db
      .insertInto('multitable_automation_executions')
      .values({
        id: execution.id,
        rule_id: execution.ruleId,
        triggered_by: execution.triggeredBy,
        triggered_at: execution.triggeredAt,
        status: execution.status,
        steps: persisted.stepsJsonb,
        error: persisted.error,
        duration: execution.duration ?? null,
        sheet_id: execution.sheetId ?? null,
        trigger_event: persisted.triggerEventJsonb,
        rule_snapshot: persisted.ruleSnapshotJsonb,
        finished_at: execution.finishedAt ?? null,
        schema_version: execution.schemaVersion ?? AUTOMATION_EXECUTION_SCHEMA_VERSION,
        // #4196 §4: a values-free sha256 of the RAW action identities — NOT redacted (no business values).
        // Wired in BOTH insert paths (this kysely one and recordWithQuery's raw SQL) — missing it here left
        // every production execution with a NULL fingerprint, silently disarming the retry RULE_CHANGED
        // guard (caught by the real-DB suspend/resume T2 immutability golden in CI).
        rule_action_fingerprint: execution.ruleActionFingerprint ?? null,
        // A5 retry provenance — plain identifiers, NOT redacted (an execution id / a user id).
        rerun_of_execution_id: execution.rerunOfExecutionId ?? null,
        initiated_by: execution.initiatedBy ?? null,
      })
      .execute()
  }

  /**
   * Record an execution log on a CALLER-SUPPLIED query client (B1-S1 D0-A).
   *
   * Same redaction as `record()` — it scrubs the SAME four secret channels (steps /
   * trigger_event / rule_snapshot / error) via the SAME `redactValue`/`redactString`
   * helpers, so the redaction CANNOT drift from the kysely path. The difference is
   * ONLY the execution channel: the INSERT runs on the passed client (a transaction
   * client) so the audit row commits or rolls back atomically WITH the side effect
   * it audits. The button route uses this to make the audit a HARD precondition (a
   * failed audit rolls back the notification write — no "sent but unaudited" state).
   *
   * NOTE: it does NOT route through `toPersistedExecutionValues` because that wraps
   * the jsonb values in kysely `RawBuilder`s (for `.values()` interpolation), which
   * `JSON.stringify` cannot serialize — it would persist empty `{}` content. Here
   * the jsonb columns are the redacted PLAIN values passed as `JSON.stringify(...)`
   * text + `$n::jsonb` casts (node-postgres would otherwise coerce a JS array to a
   * PostgreSQL array literal).
   */
  async recordWithQuery(query: ExecutionLogQueryFn, execution: AutomationExecution): Promise<void> {
    await query(
      `INSERT INTO multitable_automation_executions (
         id, rule_id, triggered_by, triggered_at, status, steps, error, duration,
         sheet_id, trigger_event, rule_snapshot, finished_at, schema_version,
         rerun_of_execution_id, initiated_by, rule_action_fingerprint
       ) VALUES (
         $1, $2, $3, $4, $5, $6::jsonb, $7, $8,
         $9, $10::jsonb, $11::jsonb, $12, $13,
         $14, $15, $16
       )`,
      [
        execution.id,
        execution.ruleId,
        execution.triggeredBy,
        execution.triggeredAt,
        execution.status,
        JSON.stringify(redactValue(execution.steps)),
        execution.error != null ? redactString(execution.error) : null,
        execution.duration ?? null,
        execution.sheetId ?? null,
        execution.triggerEvent == null ? null : JSON.stringify(redactValue(execution.triggerEvent)),
        execution.ruleSnapshot == null ? null : JSON.stringify(redactValue(execution.ruleSnapshot)),
        execution.finishedAt ?? null,
        execution.schemaVersion ?? AUTOMATION_EXECUTION_SCHEMA_VERSION,
        execution.rerunOfExecutionId ?? null,
        execution.initiatedBy ?? null,
        // #4196 §4: a values-free sha256 of the RAW action identities — NOT redacted (no business values).
        execution.ruleActionFingerprint ?? null,
      ],
    )
  }

  /**
   * Synthetic integration preview (C1/S2 first slice): persist ONE values-free summary row.
   *
   * It accepts only the dedicated `SyntheticPreviewLogEntry` (fixed ids, a fixed outcome code, counts and
   * durations, all rebuilt by the host from enums and counts — integration/automation-synthetic-preview.ts
   * buildSyntheticPreviewSummary). It never takes an AutomationExecution, a step output, a provider page,
   * a compiler result or an error object, so no raw preview value can reach the insert. trigger_event and
   * rule_snapshot stay NULL, so the unchanged retry gates refuse the row (MISSING_TRIGGER_EVENT when failed,
   * NOT_RETRYABLE when successful), and there is no suspension, job or outbox row to resume. The existing
   * redactor is not what keeps values out: the entry type is.
   */
  async recordSyntheticPreviewSummary(query: ExecutionLogQueryFn, entry: SyntheticPreviewLogEntry): Promise<void> {
    await query(
      `INSERT INTO multitable_automation_executions (
         id, rule_id, triggered_by, triggered_at, status, steps, error, duration,
         sheet_id, trigger_event, rule_snapshot, finished_at, schema_version, initiated_by
       ) VALUES (
         $1, $2, 'integration_preview', $3, $4, $5::jsonb, $6, $7,
         $8, NULL, NULL, $9, $10, $11
       )`,
      [
        entry.executionId,
        entry.ruleId,
        entry.triggeredAt,
        entry.summary.outcome === 'OK' ? 'success' : 'failed',
        JSON.stringify(entry.summary.steps.map((step) => ({
          actionType: step.type,
          status: step.status,
          durationMs: step.durationMs,
          output: step.type === 'integration_preview_read'
            ? {
              operationId: entry.summary.operation.id,
              operationVersion: entry.summary.operation.version,
              fixtureId: entry.summary.fixtureId,
              pages: entry.summary.counts.pages,
              rows: entry.summary.counts.rows,
              bytes: entry.summary.counts.bytes,
            }
            : { consumer: entry.summary.consumer, mappingPresetId: entry.summary.mappingPresetId },
        }))),
        entry.summary.outcome === 'OK' ? null : `INTEGRATION_PREVIEW_${entry.summary.outcome}`,
        entry.summary.durationMs,
        entry.sheetId,
        entry.finishedAt,
        AUTOMATION_EXECUTION_SCHEMA_VERSION,
        entry.actorId,
      ],
    )
  }

  /**
   * iPaaS S4-d: one values-free row for a manual step preview. A step's output is the closed structure of
   * buildStepOutput (codes and counts). trigger_event and rule_snapshot are not written and
   * stay NULL, so no retry gate accepts the row.
   */
  async recordStepsPreviewSummary(query: ExecutionLogQueryFn, entry: StepsPreviewLogEntry): Promise<void> {
    await query(
      `INSERT INTO multitable_automation_executions (
         id, rule_id, triggered_by, triggered_at, status, steps, error, duration,
         sheet_id, finished_at, schema_version, initiated_by
       ) VALUES ($1, $2, 'steps_preview', $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11)`,
      [
        entry.executionId, entry.ruleId, entry.triggeredAt, entry.error === null ? 'success' : 'failed',
        JSON.stringify(entry.steps.map(({ type, output }) => ({
          actionType: type, status: output.outcome === 'completed' ? 'success' : 'failed', durationMs: output.durationMs, output: buildStepOutput(output),
        }))),
        entry.error, entry.durationMs, entry.sheetId, entry.finishedAt, AUTOMATION_EXECUTION_SCHEMA_VERSION, entry.actorId,
      ],
    )
  }

  /**
   * Update an already-inserted execution row. A6-1 uses this after pre-creating
   * the parent execution before job/action side effects, so job rows never become
   * invisible orphans just because final execution persistence is delayed.
   */
  async updateRecordedExecution(execution: AutomationExecution): Promise<void> {
    const persisted = toPersistedExecutionValues(execution)
    await db
      .updateTable('multitable_automation_executions')
      .set({
        status: execution.status,
        steps: persisted.stepsJsonb,
        error: persisted.error,
        duration: execution.duration ?? null,
        sheet_id: execution.sheetId ?? null,
        trigger_event: persisted.triggerEventJsonb,
        rule_snapshot: persisted.ruleSnapshotJsonb,
        finished_at: execution.finishedAt ?? null,
        schema_version: execution.schemaVersion ?? AUTOMATION_EXECUTION_SCHEMA_VERSION,
        // #4196 §4: rule_action_fingerprint is captured at INSERT (execution start) and is IMMUTABLE. It is
        // deliberately NOT in this UPDATE set — resume / approval-bridge continuations pass execution objects
        // rebuilt from suspension/bridge state that may not carry the field, and setting it here would NULL a
        // previously-captured fingerprint, silently disarming the retry RULE_CHANGED guard for that execution.
        rerun_of_execution_id: execution.rerunOfExecutionId ?? null,
        initiated_by: execution.initiatedBy ?? null,
      })
      .where('id', '=', execution.id)
      .execute()
  }

  /**
   * Get executions for a specific rule, newest first. The newest one is shown as the rule's last run, so a
   * steps preview (iPaaS S4-d) is left out.
   */
  async getByRule(ruleId: string, limit = 50, access: OrgBoundAccess = {}): Promise<AutomationExecution[]> {
    const rows = await readableExecutions(access)
      .selectAll()
      .where('rule_id', '=', ruleId)
      .where('triggered_by', '!=', 'steps_preview')
      .orderBy('created_at', 'desc')
      .limit(limit)
      .execute()

    return withBatchResults(ruleId, rows.map(toExecution))
  }

  /**
   * Get recent executions across all rules, newest first.
   *
   * EXCLUDES triggered_by='button' rows (B1-S1 D0-A §6): a button run is a
   * record-scoped side effect, NOT a rule execution, so it must not pollute the
   * DF-N1 rule-monitoring stream. It remains retrievable by getById for audit.
   */
  async getRecent(limit = 50): Promise<AutomationExecution[]> {
    // C1/S2: a synthetic integration preview runs none of the rule's actions either; same exclusion.
    const rows = await db
      .selectFrom('multitable_automation_executions')
      .selectAll()
      .where('triggered_by', 'not in', NON_RULE_EXECUTION_TRIGGERS)
      .orderBy('created_at', 'desc')
      .limit(limit)
      .execute()

    return rows.map(toExecution)
  }

  /**
   * List executions across rules with optional filters (A2 read-only runs API).
   * `status` is the LEGACY stored value — the route resolves C1↔legacy (and the
   * "future-state → empty" case) before calling, so this stays a plain equality.
   * `excludeSheetIds` (AOI-13): leave out the executions of these sheets; executions without a sheet stay in.
   * Empty or absent adds nothing to the statement.
   */
  async listExecutions(
    filters: { sheetId?: string; ruleId?: string; status?: string; limit?: number; excludeSheetIds?: readonly string[] } = {},
    access: OrgBoundAccess = {},
  ): Promise<AutomationExecution[]> {
    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200)
    let q = readableExecutions(access).selectAll()
    // EXCLUDE triggered_by='button' (B1-S1 D0-A §6) — button runs are record-scoped
    // side effects, not rule executions; they stay out of the rule-monitoring reads
    // but remain retrievable by getById.
    // Synthetic integration previews (C1/S2) likewise.
    q = q.where('triggered_by', 'not in', NON_RULE_EXECUTION_TRIGGERS)
    if (filters.sheetId) q = q.where('sheet_id', '=', filters.sheetId)
    if (filters.ruleId) q = q.where('rule_id', '=', filters.ruleId)
    if (filters.status) q = q.where('status', '=', filters.status)
    const excluded = filters.excludeSheetIds ?? []
    if (excluded.length > 0) {
      // `NOT IN` alone would also drop the NULL-sheet rows (NULL NOT IN (...) is not true).
      q = q.where((eb) => eb.or([eb('sheet_id', 'is', null), eb('sheet_id', 'not in', [...excluded])]))
    }
    const rows = await q.orderBy('created_at', 'desc').limit(limit).execute()
    return rows.map(toExecution)
  }

  /**
   * Get a specific execution by ID. Strict organization mode answers one of the organization of `reader` only, and nothing
   * to a reader who names none. 'continuation' is work that has found the run by other means: what goes on with it, and a
   * retry that looks up the runs it descends from.
   */
  async getById(executionId: string, reader: OrgBoundAccess | 'continuation' = {}): Promise<AutomationExecution | undefined> {
    const runs = reader === 'continuation' ? db.selectFrom('multitable_automation_executions') : readableExecutions(reader)
    const row = await runs.selectAll().where('id', '=', executionId).executeTakeFirst()
    return row ? toExecution(row) : undefined
  }

  /**
   * Get aggregate stats for a rule.
   */
  async getStats(ruleId: string, access: OrgBoundAccess = {}): Promise<AutomationStats> {
    const row = await readableExecutions(access)
      .select([
        sql<number>`COUNT(*)::int`.as('total'),
        sql<number>`COUNT(*) FILTER (WHERE status = 'success')::int`.as('success'),
        sql<number>`COUNT(*) FILTER (WHERE status = 'failed')::int`.as('failed'),
        sql<number>`COUNT(*) FILTER (WHERE status = 'skipped')::int`.as('skipped'),
        sql<number>`COALESCE(AVG(duration) FILTER (WHERE duration > 0), 0)::int`.as('avg_duration'),
      ])
      .where('rule_id', '=', ruleId)
      // C1/S2, iPaaS S4-d: a preview is not a rule execution; button rows keep their behaviour here.
      .where('triggered_by', 'not in', ['integration_preview', 'steps_preview'])
      .executeTakeFirst()

    if (!row) {
      return { total: 0, success: 0, failed: 0, skipped: 0, avgDuration: 0 }
    }

    return {
      total: Number(row.total),
      success: Number(row.success),
      failed: Number(row.failed),
      skipped: Number(row.skipped),
      avgDuration: Math.round(Number(row.avg_duration)),
    }
  }

  /**
   * Remove execution logs older than the given retention period.
   */
  async cleanup(retentionDays = 30): Promise<number> {
    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000)
    const result = await db
      .deleteFrom('multitable_automation_executions')
      .where('created_at', '<', cutoff)
      .executeTakeFirst()

    return Number(result.numDeletedRows ?? 0)
  }
}

function toPersistedExecutionValues(execution: AutomationExecution): {
  stepsJsonb: Record<string, unknown>[]
  triggerEventJsonb: Record<string, unknown> | null
  ruleSnapshotJsonb: Record<string, unknown> | null
  error: string | null
} {
  // Redact secret-shaped values out of ALL FOUR free-form channels BEFORE they
  // hit the DB (they ride into the runs UI and would survive any future replay):
  // steps (recursive — covers step.output/step.error), trigger_event,
  // rule_snapshot, and the execution-level error. Business field values are
  // preserved — this is secret-shaped value scrubbing only.
  // node-postgres treats JS arrays as PostgreSQL array literals unless we cast explicit JSON text.
  const stepsJsonb = toJsonValue(redactValue(execution.steps)) as unknown as Record<string, unknown>[]
  const triggerEventJsonb =
    execution.triggerEvent == null
      ? null
      : (toJsonValue(redactValue(execution.triggerEvent)) as unknown as Record<string, unknown>)
  const ruleSnapshotJsonb =
    execution.ruleSnapshot == null
      ? null
      : (toJsonValue(redactValue(execution.ruleSnapshot)) as unknown as Record<string, unknown>)
  return {
    stepsJsonb,
    triggerEventJsonb,
    ruleSnapshotJsonb,
    error: execution.error != null ? redactString(execution.error) : null,
  }
}

// ── Row-to-domain mapper ────────────────────────────────────────────────────

function toExecution(row: Record<string, unknown>): AutomationExecution {
  return {
    id: row.id as string,
    ruleId: row.rule_id as string,
    triggeredBy: row.triggered_by as string,
    triggeredAt:
      row.triggered_at instanceof Date
        ? row.triggered_at.toISOString()
        : String(row.triggered_at),
    status: row.status as AutomationExecution['status'],
    steps: (typeof row.steps === 'string'
      ? JSON.parse(row.steps)
      : row.steps) as AutomationStepResult[],
    error: (row.error as string) ?? undefined,
    duration: row.duration != null ? Number(row.duration) : undefined,
    // A1 snapshot fields — null-safe for rows predating the migration.
    sheetId: (row.sheet_id as string) ?? undefined,
    triggerEvent: parseJsonColumn(row.trigger_event),
    ruleSnapshot: parseJsonColumn(row.rule_snapshot) as AutomationExecution['ruleSnapshot'],
    finishedAt:
      row.finished_at == null
        ? undefined
        : row.finished_at instanceof Date
          ? row.finished_at.toISOString()
          : String(row.finished_at),
    schemaVersion: row.schema_version != null ? Number(row.schema_version) : undefined,
    // #4196 §4 — null for pre-column executions (the retry guard is skipped on a missing fingerprint; rollout-safe).
    ruleActionFingerprint: (row.rule_action_fingerprint as string) ?? undefined,
    // A5 retry provenance — null-safe for non-retry / pre-A5 rows.
    rerunOfExecutionId: (row.rerun_of_execution_id as string) ?? undefined,
    initiatedBy: (row.initiated_by as string) ?? undefined,
  }
}

/** JSONB columns arrive as parsed objects from pg, but tolerate string form too. */
function parseJsonColumn(value: unknown): unknown {
  if (value == null) return undefined
  return typeof value === 'string' ? JSON.parse(value) : value
}

/**
 * Redact an IN-MEMORY AutomationExecution for an HTTP response — the same four
 * secret channels `record()` scrubs at persist (steps / triggerEvent / ruleSnapshot
 * / error), returning a NEW object with the flat AutomationExecution shape intact.
 *
 * Used as the SAFE fallback when the persisted (already-redacted) row can't be
 * re-fetched: a fresh in-memory execution carries the live rule (credentials) in
 * `ruleSnapshot` and raw action output in `steps`, which must never be serialized
 * raw. Prefer the persisted row; fall back to this — never the raw execution.
 */
export function redactAutomationExecutionForResponse(execution: AutomationExecution): AutomationExecution {
  return {
    ...execution,
    steps: redactValue(execution.steps) as AutomationStepResult[],
    triggerEvent: redactValue(execution.triggerEvent),
    ruleSnapshot: redactValue(execution.ruleSnapshot) as AutomationExecution['ruleSnapshot'],
    error: execution.error !== undefined ? redactString(execution.error) : undefined,
  }
}
