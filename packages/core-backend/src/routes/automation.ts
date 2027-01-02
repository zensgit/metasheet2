/**
 * Automation Routes — V1
 *
 * REST API for automation test runs, execution logs, and stats. These
 * routes supplement the automation CRUD in univer-meta.ts.
 *
 * Mount point: `/api/multitable` (via index.ts).
 *
 * Endpoints:
 *   POST /api/multitable/sheets/:sheetId/automations/:ruleId/test
 *   GET  /api/multitable/sheets/:sheetId/automations/:ruleId/logs
 *   GET  /api/multitable/sheets/:sheetId/automations/:ruleId/stats
 *   POST /api/multitable/sheets/:sheetId/automations/fwb/confirm
 *   POST /api/multitable/sheets/:sheetId/automations/dingtalk-person-recipient-status
 *   GET  /api/multitable/sheets/:sheetId/automations/integration-preview/catalog   (C1/S2, default OFF)
 *   POST /api/multitable/sheets/:sheetId/automations/:ruleId/integration-preview  (C1/S2, default OFF)
 *   POST /api/multitable/sheets/:sheetId/automations/:ruleId/steps-preview        (iPaaS S4-d, default OFF)
 *   POST /api/multitable/sheets/:sheetId/automations/:ruleId/steps-preview/write-back  (iPaaS R-115 ②, default OFF)
 *
 * Response shapes (match apps/web/src/multitable/api/client.ts):
 *   test  → AutomationExecution (flat object)
 *   logs  → { executions: AutomationExecution[] }
 *   stats → AutomationStats (flat object)
 *   fwb/confirm → { confirmationHash, templateId, sourceTemplateVersionId, targetSheetId, targetBaseId }
 */

import express, { Router, type Request, type Response } from 'express'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { isSheetInsideFence, type OrgBoundAccess } from '../org/object-org'
import { sheetAuditOrg } from '../audit/audit-org'
import {
  AutomationTestRunRejectedError,
  runAutomationPreviewTransaction,
  type AutomationService,
  type AutomationStoredRunSheetCheck,
  type AutomationTestRunSampleRecord,
} from '../multitable/automation-service'
import {
  isAttendanceMirrorReadable,
  loadAttendanceMirrorVerdicts,
  type AttendanceMirrorQueryFn,
} from '../multitable/attendance-mirror-access'
import { redactAutomationExecutionForResponse } from '../multitable/automation-log-service'
import { syntheticPreviewErrorCode } from '../integration/automation-synthetic-preview'
import { readPickedRow } from '../integration/automation-picked-row'
import { createRowFillService, rowFillAvailable, type RowFillInput } from '../integration/automation-row-fill'
import {
  offerRowWriteBack,
  parseConfirmation,
  readRowState,
  RowWriteBackError,
  writeRowBack,
  type RowWriteBackCode,
  type RowWriteBackConfirmation,
  type RowWriteBackDeps,
  type RowState,
} from '../integration/automation-row-writeback'
import { isRowWriteBackEnabled } from '../multitable/automation-call-connection'
import { parseStepsPreviewRequest, StepsPreviewError, type StepsPreviewCode, type StepsPreviewResult } from '../integration/automation-steps-preview'
import { createYidaSheetSourceHostDependencies } from '../integration/yida-sheet-source-host'
import { describeSyntheticPreviewCatalog } from '../integration/automation-operation-catalog'
import type { AutomationExecution, AutomationStepResult } from '../multitable/automation-executor'
import { legacyAutomationStatusToJobStatus } from '../multitable/workflow-job-contract'
import { requireAdminRole } from '../guards/audit-integration'
import { createRateLimiter } from '../middleware/rate-limiter'
import { resolveSheetCapabilities } from '../multitable/permission-service'
// The 403 body and the two liveness-404 bodies are a CLIENT CONTRACT (clients switch on
// `error.code`), so they come from one shared module instead of being hand-copied per route. See
// multitable/sheet-refusals.ts for the drift those copies used to invite.
import { isSheetOutsideFence, sendForbidden, sendSheetNotLive } from '../multitable/sheet-refusals'
import { poolManager } from '../integration/db/connection-pool'
import {
  INBOUND_WEBHOOK_BODY_LIMIT,
  INBOUND_WEBHOOK_RATE_LIMIT_PER_MINUTE,
  INBOUND_WEBHOOK_RATE_LIMIT_WINDOW_MS,
} from '../multitable/automation-inbound-webhook'
import {
  executionDisplayNames,
  resolveExecutionNameMaps,
  type ExecutionNameMaps,
} from '../multitable/automation-execution-names'
import {
  deriveFwbConfirmationHash,
  hasUnavailableFwbNumberMapping,
  isFwbTargetFieldTypeCompatible,
  isFwbWritebackEnabled,
  normalizeFwbMappings,
  normalizeFwbUpdateRecordLinkFieldId,
  parseFwbWriteMode,
  resolveRecordLinkTargetFromSchema,
} from '../multitable/approval-fwb-activation'
import { canReadApprovalTemplateForAutomation } from '../multitable/automation-approval-template-access'
import { loadReadableAutomationSampleRecord } from './automation-test-run-sample'
import { isUndefinedColumnError, isUndefinedTableError } from '../utils/database-errors'
import { resolveMultitableBusinessTimezone } from '../multitable/business-timezone'
import {
  DINGTALK_PERSON_RECIPIENT_STATUS_MAX_ID_LENGTH,
  DINGTALK_PERSON_RECIPIENT_STATUS_MAX_IDS,
  parseDingTalkPersonRecipientIds,
  readDingTalkPersonRecipientStatuses,
} from '../multitable/dingtalk-person-recipient-status'

/**
 * DB 未就绪(缺表 42P01 / 缺列 42703)= transient → 503,而不是 500。
 *
 * 这里必须先看 SQLSTATE:PG 的报错散文受 `lc_messages` 影响,222 测试机是中文,
 * `does not exist` 正则永远匹配不到「关系 "x" 不存在」。SQLSTATE 与语言无关。
 * 判定只影响 503/500 的选择,两条路都不放行任何能力 —— 权限解析失败依旧 fail-closed。
 */
function isDbNotReadySqlState(err: unknown): boolean {
  return isUndefinedTableError(err) || isUndefinedColumnError(err)
}

// ── A2 run-governance read mappers (boundary only — no storage change) ───────

const LEGACY_STATUSES = new Set(['running', 'success', 'failed', 'skipped'])
// C1 WorkflowJobStatus values that map 1:1 back to a stored legacy value (for filtering).
const C1_TO_LEGACY: Record<string, string> = {
  running: 'running',
  resolved: 'success',
  failed: 'failed',
  skipped: 'skipped',
}
// C1 future states no stored row can match yet → legal filter, empty result (no contract churn at A6).
const C1_FUTURE_STATUSES = new Set(['queued', 'suspended', 'rejected', 'errored'])

type RawBodyRequest = Request & { rawBody?: Buffer }

export const automationWebhookJsonParser = express.json({
  limit: INBOUND_WEBHOOK_BODY_LIMIT,
  strict: false,
  verify: (req, _res, buf) => {
    (req as RawBodyRequest).rawBody = Buffer.from(buf)
  },
})

const inboundWebhookRateLimiter = createRateLimiter({
  windowMs: INBOUND_WEBHOOK_RATE_LIMIT_WINDOW_MS,
  maxRequests: INBOUND_WEBHOOK_RATE_LIMIT_PER_MINUTE,
  keyPrefix: 'automation-inbound-webhook',
  keyFn: (req) => (typeof req.params.ruleId === 'string' && req.params.ruleId ? req.params.ruleId : undefined),
  onLimited: (_req, res, retryAfterSeconds) => {
    res.status(429).json({ ok: false, error: { code: 'RATE_LIMITED', retryAfter: retryAfterSeconds } })
  },
})

type StatusFilter =
  | { kind: 'none' }
  | { kind: 'legacy'; value: string }
  | { kind: 'empty' }
  | { kind: 'invalid' }

/** Resolve a `status=` query value (accepts C1 canonical OR legacy) to a stored-legacy equality. */
function resolveStatusFilter(input: string | undefined): StatusFilter {
  if (!input) return { kind: 'none' }
  if (LEGACY_STATUSES.has(input)) return { kind: 'legacy', value: input }
  if (Object.prototype.hasOwnProperty.call(C1_TO_LEGACY, input)) return { kind: 'legacy', value: C1_TO_LEGACY[input] }
  if (C1_FUTURE_STATUSES.has(input)) return { kind: 'empty' }
  return { kind: 'invalid' }
}

/** Map one persisted step to the C1 WorkflowJob view at the read boundary. */
function toWorkflowJobView(execution: AutomationExecution, step: AutomationStepResult, index: number) {
  return {
    id: `${execution.id}:step:${index}`,
    executionId: execution.id,
    stepKey: String(index),
    status: legacyAutomationStatusToJobStatus(step.status),
    upstreamJobId: index > 0 ? `${execution.id}:step:${index - 1}` : null,
    result: step.output ?? null,
    // `error` must be string-or-ABSENT to satisfy the C1 WorkflowJob contract
    // (normalizeWorkflowJob rejects a non-string error) — never emit null.
    ...(typeof step.error === 'string' ? { error: step.error } : {}),
  }
}

/** Map a persisted execution to the runs-API view; `includeSnapshot` adds the redacted blobs (detail only). */
// `jobs` (A6-1) are persisted C1 WorkflowJob views (already in the step-view shape). When present
// (an opted-in execution), they are the detail source-of-truth; otherwise we synthesize the C1 view
// from the legacy `execution.steps`. Job ids are `${exec}:job:i`; legacy fallback is `${exec}:step:i`.
const TERMINAL_JOB_STATUSES = new Set(['resolved', 'failed', 'skipped', 'rejected', 'errored'])

function toRunView(
  execution: AutomationExecution,
  { includeSnapshot, jobs }: { includeSnapshot: boolean; jobs?: ReturnType<typeof toWorkflowJobView>[] },
) {
  const hasCompleteTerminalJobs = shouldUsePersistedJobs(execution, jobs)
  return {
    id: execution.id,
    ruleId: execution.ruleId,
    sheetId: execution.sheetId ?? null,
    status: legacyAutomationStatusToJobStatus(execution.status),
    statusLegacy: execution.status,
    triggeredBy: execution.triggeredBy,
    triggeredAt: execution.triggeredAt,
    finishedAt: execution.finishedAt ?? null,
    duration: execution.duration ?? null,
    error: execution.error ?? null,
    schemaVersion: execution.schemaVersion ?? null,
    // A5 retry provenance (plain ids; surfaced in both list + detail so an operator
    // can see a run is a re-run and who triggered it).
    rerunOfExecutionId: execution.rerunOfExecutionId ?? null,
    initiatedBy: execution.initiatedBy ?? null,
    // A6-1: prefer persisted jobs only when they are coherent for this execution;
    // fall back to legacy steps for old/opt-out/degraded executions.
    steps: hasCompleteTerminalJobs ? jobs : (execution.steps ?? []).map((s, i) => toWorkflowJobView(execution, s, i)),
    ...(includeSnapshot
      ? { triggerEvent: execution.triggerEvent ?? null, ruleSnapshot: execution.ruleSnapshot ?? null }
      : {}),
  }
}

/**
 * #5779 — rule-scoped execution view for the per-rule `/logs` read.
 *
 * The route used to serialize the persisted row verbatim, which carries `triggerEvent` (the values of
 * the record that fired the rule) and `ruleSnapshot` (the rule as configured at run time, action
 * config included). Those two blobs are a governance/diagnosis surface: the cross-sheet runs API
 * keeps them behind `requireAdminRole()` AND only emits them on its DETAIL view
 * (`toRunView(..., { includeSnapshot: true })`). A per-rule log panel has no use for them.
 *
 * Why `redactAutomationExecutionForResponse` + two deletes, and NOT `toRunView(e, { includeSnapshot:
 * false })`: `toRunView` is the A2 runs-API projection — it re-states `status` in the C1
 * WorkflowJobStatus vocabulary and rewrites `steps` into WorkflowJob views. The rule log panel
 * (apps/web/src/multitable/components/MetaAutomationLogViewer.vue) filters on the LEGACY
 * success/failed/skipped values and renders `step.actionType` / `step.durationMs` / `step.output`,
 * none of which survive that projection. This keeps the pinned flat `AutomationExecution` shape
 * (and the secret-shape scrubbing the /test route already applies) and drops only the two blobs.
 */
function toRuleScopedExecutionView(execution: AutomationExecution): AutomationExecution {
  // redactAutomationExecutionForResponse returns a NEW object, so these deletes never mutate
  // the caller's row (and never the persisted one).
  const view = redactAutomationExecutionForResponse(execution)
  delete view.triggerEvent
  delete view.ruleSnapshot
  return view
}

/**
 * Fail-CLOSED refusal for a permission/rule resolution that threw.
 *
 * Never echo the raw error message (it can carry DB host/port/user). SQLSTATE is checked FIRST:
 * PG prose is `lc_messages`-dependent (222 runs a Chinese locale, where `does not exist` never
 * matches), and only the 503-vs-500 choice depends on it — neither branch admits the caller.
 */
function sendFailClosedResolutionError(
  res: Response,
  err: unknown,
  nonTransientCode: string,
  nonTransientMessage: string,
) {
  const raw = err instanceof Error ? err.message : ''
  const transient = isDbNotReadySqlState(err)
    || /ECONNREFUSED|ETIMEDOUT|not ready|unavailable|Connection terminated|too many clients|does not exist/i.test(raw)
  return res.status(transient ? 503 : 500).json({
    ok: false,
    error: {
      code: transient ? 'DB_NOT_READY' : nonTransientCode,
      message: transient ? 'Service temporarily unavailable' : nonTransientMessage,
    },
  })
}

/**
 * Transient-DB classification for a failure thrown out of `svc.testRun` ONLY.
 *
 * Unlike the permission/sample-record reads above, testRun runs the simulated planner and real
 * executors, whose own error prose routinely says "unavailable" / "not ready" / "does not exist"
 * about a target, view or field. Matching English message text here would relabel those as
 * 503 DB_NOT_READY. So the 503 decision uses only language-independent codes: SQLSTATE
 * (42P01/42703, connection-exception class 08, 53300 too_many_connections, 57P01-57P03 shutdown/
 * cannot-connect) and Node socket codes. The single message test is node-pg's own fixed driver
 * string, anchored at the start, which planner prose does not produce.
 */
const TEST_RUN_TRANSIENT_NODE_CODES = new Set(['ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN'])
const TEST_RUN_TRANSIENT_SQLSTATES = new Set(['53300', '57P01', '57P02', '57P03'])

function isTestRunTransientDbError(err: unknown): boolean {
  if (isDbNotReadySqlState(err)) return true
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: unknown }).code
  if (typeof code === 'string') {
    if (TEST_RUN_TRANSIENT_NODE_CODES.has(code)) return true
    if (TEST_RUN_TRANSIENT_SQLSTATES.has(code)) return true
    if (/^08[0-9A-Z]{3}$/.test(code)) return true
  }
  return err instanceof Error && /^Connection terminated/.test(err.message)
}

function shouldUsePersistedJobs(
  execution: AutomationExecution,
  jobs: ReturnType<typeof toWorkflowJobView>[] | undefined,
): jobs is ReturnType<typeof toWorkflowJobView>[] {
  if (!Array.isArray(jobs) || jobs.length === 0) return false

  const legacyStepCount = execution.steps?.length ?? 0
  if (legacyStepCount > 0 && jobs.length < legacyStepCount) return false

  // If the parent execution is terminal, stale non-terminal job rows usually mean
  // a fail-closed job-update failure happened after the action. The legacy step
  // row carries the action result/error, so prefer it over a misleading `running`
  // persisted job view.
  if (execution.status !== 'running' && jobs.some((job) => !TERMINAL_JOB_STATUSES.has(job.status))) {
    return false
  }

  return true
}

/**
 * Re-fetch the persisted (redacted) execution after a run/test/retry. A log-READ
 * failure must NOT mask an already-completed run (testRun/retry swallow log-WRITE
 * failures by design) — on throw, return undefined so the caller uses its redacted
 * fallback instead of bubbling a 500.
 */
async function safeGetPersistedExecution(
  svc: AutomationService,
  executionId: string,
  req: Request,
): Promise<AutomationExecution | undefined> {
  try {
    return await svc.logs.getById(executionId, ...runScope(runsSessionOrgId(req)))
  } catch {
    return undefined
  }
}

/**
 * Missing names fall back to the raw id. In strict mode the queries also check
 * the organization, so an error must propagate.
 */
async function safeResolveExecutionNameMaps(
  svc: AutomationService,
  executions: AutomationExecution[],
  sessionOrgId: string,
): Promise<ExecutionNameMaps> {
  try {
    return await resolveExecutionNameMaps(
      svc.dbClient,
      executions.map((e) => e.ruleId),
      executions.map((e) => e.sheetId),
      ...runScope(sessionOrgId),
    )
  } catch (err) {
    if (isMultiOrgStrict()) throw err
    return { ruleNames: new Map(), sheetNames: new Map() }
  }
}

// ── AOI-13: the attendance mirror fence on the runs API ─────────────────────────────────────────────────────────
//
// A stored execution of a rule on an attendance mirror holds the mirror row's values (trigger event, steps, rule
// snapshot). Under ATTENDANCE_SESSION_ORG_ENFORCE_V1 the runs API (list, detail, retry, resume) treats such an
// execution exactly like an absent one unless the session's organization may read the mirror, for every caller,
// administrators included: 404 on detail, retry and resume, left out of the list. These routes are addressed by an
// execution id or a resume token, so the check reads the sheet stored on the execution or the suspension. The
// organization is the verified claim only. With the switch off the fence issues no statement and these routes
// behave as before.

/** The fence's registry read on the main pool. Taken only when the fence asks (never with the switch off). */
const runsMirrorFenceQuery: AttendanceMirrorQueryFn = (sql, params) => poolManager.get().query(sql, params)

/** The organization the fence compares with: the verified tenant claim; never a header, the query or the body. */
function runsSessionOrgId(req: Request): string {
  return typeof req.authenticatedTenantId === 'string' ? req.authenticatedTenantId.trim() : ''
}

function runScope(sessionOrgId: string): [] | [OrgBoundAccess] {
  return isMultiOrgStrict() ? [{ authenticatedTenantId: sessionOrgId }] : []
}

/** A run without a sheet has no organization to verify in strict mode. */
function runsSheetReadCheck(req: Request): AutomationStoredRunSheetCheck {
  const sessionOrgId = runsSessionOrgId(req)
  return async (sheetId) => {
    if (isMultiOrgStrict()) {
      if (!sheetId || !(await isSheetInsideFence(runsMirrorFenceQuery, sheetId, { authenticatedTenantId: sessionOrgId }))) return false
    }
    const verdicts = await loadAttendanceMirrorVerdicts(runsMirrorFenceQuery, [sheetId])
    return isAttendanceMirrorReadable(typeof sheetId === 'string' ? verdicts.get(sheetId) : undefined, sessionOrgId)
  }
}

/** Re-reads of the list without the refused sheets before the last read is filtered as it is. */
const RUNS_LIST_REFILL_ROUNDS = 8

/**
 * The newest `limit` executions this session may read, newest first: the page it would get if the executions of
 * the mirrors it may not read did not exist. Refused rows go before any name lookup or view is built. A full read
 * that held refused rows is repeated with those sheets excluded in SQL, so the page refills; if refused sheets still
 * turn up after RUNS_LIST_REFILL_ROUNDS repeats, the last read is filtered and the page may be short (the list has
 * no total and no offset). Switch off: one read, no registry statement, the rows as read.
 */
async function listReadableExecutions(
  svc: AutomationService,
  filter: { sheetId?: string; ruleId?: string; status?: string; limit: number },
  sessionOrgId: string,
): Promise<AutomationExecution[]> {
  const readableBySheet = new Map<string, boolean>()
  const refused: string[] = []
  const scope = runScope(sessionOrgId)
  let batch = await svc.logs.listExecutions(filter, ...scope)
  for (let round = 0; ; round += 1) {
    const unjudged = [...new Set(batch.map((e) => e.sheetId))]
      .filter((sheetId): sheetId is string => typeof sheetId === 'string' && !readableBySheet.has(sheetId))
    const verdicts = await loadAttendanceMirrorVerdicts(runsMirrorFenceQuery, unjudged)
    const newlyRefused: string[] = []
    for (const sheetId of unjudged) {
      const readable = isAttendanceMirrorReadable(verdicts.get(sheetId), sessionOrgId)
      readableBySheet.set(sheetId, readable)
      if (!readable) newlyRefused.push(sheetId)
    }
    const page = batch.filter((e) => typeof e.sheetId !== 'string' || readableBySheet.get(e.sheetId) === true)
    if (newlyRefused.length === 0 || batch.length < filter.limit || round >= RUNS_LIST_REFILL_ROUNDS) return page
    refused.push(...newlyRefused)
    batch = await svc.logs.listExecutions({ ...filter, excludeSheetIds: refused }, ...scope)
  }
}

/**
 * Build the automation routes router.
 *
 * Accepts either an AutomationService instance or a resolver function. The
 * resolver form is useful when the service is initialized AFTER routes are
 * mounted (which is the case at server startup today) — each request will
 * lazily resolve the current service instance.
 */
export function createAutomationRoutes(
  serviceOrResolver: AutomationService | (() => AutomationService | undefined),
): Router {
  const router = Router()
  const resolve = typeof serviceOrResolver === 'function'
    ? serviceOrResolver
    : () => serviceOrResolver

  function getService(res: Response): AutomationService | null {
    const svc = resolve()
    if (!svc) {
      res.status(503).json({ error: 'Automation service is not initialized yet' })
      return null
    }
    return svc
  }

  /**
   * #5779 — authorization for the rule-addressed READS (`/logs`, `/stats`).
   *
   * THE GAP THIS CLOSES: both routes were registered with a single handler and NO middleware, and the
   * handler read only `:ruleId` — the `:sheetId` segment was decorative. The log service filters on
   * `rule_id` alone and `multitable_automation_executions` has no tenant column, so the only layer in
   * front of them was the global session JWT gate (index.ts), which AUTHENTICATES but does not
   * AUTHORIZE: any logged-in caller — including one holding NO automation authority anywhere — could
   * read any rule's execution history, raw `triggerEvent` / `ruleSnapshot` blobs included.
   *
   * WHAT IS CLOSED, EXACTLY — deliberately stated narrowly:
   *   - a caller with no automation capability at all is refused (403, nothing read), and
   *   - a rule that does not belong to the PATH sheet is refused (404), so `:sheetId` is load-bearing.
   *
   * WHAT IS **NOT** CLOSED (residual, and not this route's to close): `canManageAutomation` is a
   * GLOBAL capability tier — multitable/access.ts `deriveCapabilities()` derives it from the caller's
   * own permission codes (`workflow:all|write|create|execute`, and via `hasPermission()` also
   * `workflow:*` / `*:*`) or an admin role. `resolveSheetCapabilities()` narrows that tier by the
   * caller's per-sheet grants ONLY IF the caller holds grant rows on that sheet:
   * permission-service.ts `applySheetPermissionScope` returns early on `!scope.hasAssignments`, and
   * the narrowing line (`canManageAutomation && scope.canWrite`) is reached only below that early
   * return. So a workflow-capable principal with NO relationship to the sheet keeps the full tier and
   * reads that rule's history from a sheetId + ruleId pair alone — exactly as that same principal can
   * already list / PATCH / DELETE the sheet's rules through the sibling routes in
   * routes/univer-meta.ts, which run this identical composition. Do NOT read the cross-sheet 404
   * below as tenant isolation: it binds rule -> path-sheet, and nothing more.
   *
   * Its inverted corollary, stated plainly rather than left to be discovered: holding a READ-ONLY
   * share on the sheet makes the caller hold grant rows, which takes the `scope.canWrite` branch and
   * REFUSES them (403) — strictly less access than the same caller with no relationship at all. Both
   * halves are the platform composition shared by every automation surface, not something introduced
   * here, and neither is this route's to change unilaterally: narrowing the no-grant case would 403
   * every operator on a deployment that keeps no per-sheet grant rows (222 grants through roles), and
   * widening the read-only case would be a relaxation. Both are pinned as "RESIDUAL SCOPE" tests in
   * tests/unit/automation-rule-log-read-authz.test.ts so neither can be mistaken for a guarantee.
   *
   * BEHAVIOUR CHANGE, disclosed: step 5 also refuses a DELETED rule's history (no rule row -> 404),
   * which this endpoint used to serve out of the orphaned execution rows. The post-mortem path is
   * `GET /api/multitable/automation-executions?ruleId=…` (platform-admin only, below); the FE only
   * ever opens this panel from a live rule card.
   *
   * The gate below is the one the sibling rule-scoped reads already run
   * (`routes/univer-meta.ts` → `/sheets/:sheetId/automations/:ruleId/dingtalk-person-deliveries`),
   * in the SAME order:
   *   1. resolve capabilities for the PATH sheet (fail-CLOSED if the resolution throws)
   *   2. `canManageAutomation` — run history is part of the rule-authoring surface
   *   3. sheet liveness — a soft-deleted/absent sheet is a coded 404, not a 403
   *   4. service readiness (the pre-existing 503, unchanged)
   *   5. `rule.sheet_id === :sheetId` — step 2 only proves the capability TIER, and
   *      `getRule(ruleId)` is not sheet-bound, so a rule owned by another sheet must still 404.
   *
   * Returns null when it has already answered the request.
   */
  async function authorizeRuleScopedRead(
    req: Request,
    res: Response,
  ): Promise<{ svc: AutomationService; sheetId: string; ruleId: string } | null> {
    // TRIMMED: `/sheets/%20/automations/<id>/logs` decodes to a truthy single space, which would
    // otherwise skip this 400 and be answered by the liveness lookup as 'Sheet not found' — two
    // refusals for one malformed request. Matches the `.trim()` on the /fwb/confirm sibling below.
    const sheetId = typeof req.params.sheetId === 'string' ? req.params.sheetId.trim() : ''
    const ruleId = typeof req.params.ruleId === 'string' ? req.params.ruleId.trim() : ''
    if (!sheetId || !ruleId) {
      res.status(400).json({ error: 'sheetId and ruleId are required' })
      return null
    }

    try {
      const pool = poolManager.get()
      const { capabilities, sheetLiveness } = await resolveSheetCapabilities(req, pool.query.bind(pool), sheetId)
      if (!capabilities.canManageAutomation) {
        sendForbidden(res, { sheetLiveness })
        return null
      }
      if (sheetLiveness !== 'live') {
        sendSheetNotLive(res, sheetLiveness)
        return null
      }
    } catch (err) {
      sendFailClosedResolutionError(res, err, 'PERMISSION_CHECK_FAILED', 'Failed to resolve permissions')
      return null
    }

    const svc = getService(res)
    if (!svc) return null

    let rule: Awaited<ReturnType<AutomationService['getRule']>>
    try {
      rule = await svc.getRule(ruleId)
    } catch (err) {
      sendFailClosedResolutionError(res, err, 'RULE_LOOKUP_FAILED', 'Failed to resolve the automation rule')
      return null
    }
    // Values-free and identical for "no such rule" and "rule belongs to another sheet": the refusal
    // must not become an oracle for rule ids or for the owning sheet.
    if (!rule || rule.sheet_id !== sheetId) {
      res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Automation rule not found' } })
      return null
    }

    return { svc, sheetId, ruleId }
  }

  // ── T1-2 inbound webhook trigger ───────────────────────────────────────

  router.post(
    '/automation/webhooks/:ruleId',
    inboundWebhookRateLimiter,
    automationWebhookJsonParser,
    async (req: Request, res: Response) => {
      const ruleId = typeof req.params.ruleId === 'string' ? req.params.ruleId : ''
      const svc = getService(res)
      if (!svc) return undefined

      const rawBody = (req as RawBodyRequest).rawBody
      const result = await svc.handleInboundWebhook(
        ruleId, rawBody ?? Buffer.alloc(0), req.body, req.headers as Record<string, unknown>,
        undefined, { authenticatedTenantId: runsSessionOrgId(req) },
      )
      if (!result.accepted) {
        return res.status(401).json({ ok: false })
      }
      return res.status(202).json({ ok: true, executionId: result.execution.id, status: result.execution.status })
    },
  )

  // ── FWB confirmation (server-owned hash; Q6 gate 3) ─────────────────────
  //
  // The ordinary-user mapping editor asks the server to derive confirmationHash over the
  // canonicalized {templateId, sourceTemplateVersionId, targetBaseId, targetSheetId, mappings}
  // subject. The client MUST NOT invent a hash — save re-derives and rejects any mismatch.
  // Create mode targets the rule's own sheet. Update mode derives its target only from a top-level
  // record-link field in the selected approval template; client-supplied base/sheet ids are ignored.

  router.post('/sheets/:sheetId/automations/fwb/confirm', async (req: Request, res: Response) => {
    const sheetId = typeof req.params.sheetId === 'string' ? req.params.sheetId.trim() : ''
    if (!sheetId) {
      return res.status(400).json({ ok: false, error: { code: 'SHEET_ID_REQUIRED', message: 'sheetId is required' } })
    }

    if (!isFwbWritebackEnabled()) {
      return res.status(403).json({
        ok: false,
        error: { code: 'FWB_WRITEBACK_DISABLED', message: 'Approval form writeback is not enabled' },
      })
    }

    let authoringUserId = ''
    try {
      const pool = poolManager.get()
      const { access, capabilities, sheetLiveness } = await resolveSheetCapabilities(req, pool.query.bind(pool), sheetId)
      if (!capabilities.canManageAutomation || !capabilities.canManageSheetAccess) {
        return sendForbidden(res, { sheetLiveness })
      }
      authoringUserId = access.userId
      if (!authoringUserId) {
        return res.status(403).json({ ok: false, error: { code: 'FORBIDDEN', message: 'Insufficient permissions' } })
      }
      // #5803 follow-up: authority first (no liveness oracle), then liveness — a soft-deleted rule
      // sheet must not mint a confirmation hash nor write the confirmation audit row.
      if (sheetLiveness !== 'live') {
        return sendSheetNotLive(res, sheetLiveness)
      }
    } catch (err) {
      const raw = err instanceof Error ? err.message : ''
      // SQLSTATE 先判:42P01 缺表 / 42703 缺列在中文 locale 下散文是「关系 x 不存在」/
      // 「字段 x 不存在」,英文正则匹配不到,pre-migration 的 DB 会被误判成 500 而不是 503。
      const transient = isDbNotReadySqlState(err)
        || /ECONNREFUSED|ETIMEDOUT|not ready|unavailable|Connection terminated|too many clients|does not exist/i.test(raw)
      return res.status(transient ? 503 : 500).json({
        ok: false,
        error: {
          code: transient ? 'DB_NOT_READY' : 'PERMISSION_CHECK_FAILED',
          message: transient ? 'Service temporarily unavailable' : 'Failed to resolve permissions',
        },
      })
    }

    const body = (req.body ?? {}) as Record<string, unknown>
    const templateId = typeof body.templateId === 'string' ? body.templateId.trim() : ''
    const sourceTemplateVersionId = typeof body.sourceTemplateVersionId === 'string'
      ? body.sourceTemplateVersionId.trim()
      : ''
    if (!templateId || !sourceTemplateVersionId) {
      return res.status(400).json({
        ok: false,
        error: {
          code: 'FWB_CONFIRM_SUBJECT_REQUIRED',
          message: 'templateId and sourceTemplateVersionId are required',
        },
      })
    }

    const normalized = normalizeFwbMappings(body.mappings)
    if (normalized.ok === false) {
      return res.status(400).json({
        ok: false,
        error: { code: 'FWB_MAPPING_INVALID', message: `mapping config invalid: ${normalized.issue}` },
      })
    }
    const confirmedMappings = normalized.mappings
    if (hasUnavailableFwbNumberMapping(confirmedMappings)) {
      return res.status(400).json({
        ok: false,
        error: {
          code: 'FWB_EXACT_NUMBER_UNAVAILABLE',
          message: 'exact_number_mapping_unavailable',
        },
      })
    }
    const modeResult = parseFwbWriteMode(body.mode)
    if (!modeResult.ok) {
      return res.status(400).json({
        ok: false,
        error: { code: 'FWB_MODE_INVALID', message: 'mapping config invalid: unknown_mode' },
      })
    }
    const mode = modeResult.mode
    const linkFieldResult = mode === 'update'
      ? normalizeFwbUpdateRecordLinkFieldId(body.recordLinkFieldId)
      : null
    if (linkFieldResult?.ok === false) {
      return res.status(400).json({
        ok: false,
        error: { code: 'FWB_RECORD_LINK_REQUIRED', message: `mapping config invalid: ${linkFieldResult.issue}` },
      })
    }

    try {
      const pool = poolManager.get()
      const canReadSource = await canReadApprovalTemplateForAutomation(
        pool.query.bind(pool),
        templateId,
        authoringUserId,
        { authenticatedTenantId: runsSessionOrgId(req) },
      )
      if (!canReadSource) {
        return res.status(404).json({
          ok: false,
          error: { code: 'FWB_SOURCE_UNAVAILABLE', message: 'Approval template is unavailable' },
        })
      }
      const versionResult = await pool.query(
        `SELECT t.active_version_id, v.form_schema
           FROM approval_templates t
           JOIN approval_template_versions v ON v.id = t.active_version_id
          WHERE t.id = $1`,
        [templateId],
      )
      const versionRow = versionResult.rows[0] as {
        active_version_id?: unknown
        form_schema?: unknown
      } | undefined
      const activeVersionId = typeof versionRow?.active_version_id === 'string'
        ? versionRow.active_version_id
        : ''
      if (!activeVersionId || activeVersionId !== sourceTemplateVersionId) {
        return res.status(409).json({
          ok: false,
          error: { code: 'FWB_SOURCE_VERSION_STALE', message: 'The active approval template version changed' },
        })
      }
      const rawSchema = typeof versionRow?.form_schema === 'string'
        ? (() => { try { return JSON.parse(versionRow.form_schema as string) as unknown } catch { return null } })()
        : versionRow?.form_schema
      const schema = rawSchema && typeof rawSchema === 'object' && !Array.isArray(rawSchema)
        ? rawSchema as { fields?: unknown }
        : null
      const sourceFieldIds = new Set(
        (Array.isArray(schema?.fields) ? schema.fields : [])
          .map((field) => field && typeof field === 'object' && !Array.isArray(field)
            ? (field as { id?: unknown }).id
            : null)
          .filter((id): id is string => typeof id === 'string' && /[!-~]/.test(id)),
      )
      if (confirmedMappings.some((mapping) => !sourceFieldIds.has(mapping.formFieldId))) {
        return res.status(409).json({
          ok: false,
          error: { code: 'FWB_SOURCE_SCHEMA_STALE', message: 'The approval form schema changed' },
        })
      }

      let targetSheetId = sheetId
      let recordLinkFieldId: string | undefined
      let derivedTarget: { baseId: string; sheetId: string } | null = null
      if (mode === 'update') {
        recordLinkFieldId = linkFieldResult?.ok ? linkFieldResult.recordLinkFieldId : undefined
        derivedTarget = recordLinkFieldId
          ? resolveRecordLinkTargetFromSchema(rawSchema, recordLinkFieldId)
          : null
        if (!derivedTarget) {
          return res.status(404).json({
            ok: false,
            error: { code: 'FWB_TARGET_UNAVAILABLE', message: 'Target sheet is unavailable' },
          })
        }
        targetSheetId = derivedTarget.sheetId
      }

      const targetSheetResult = await pool.query('SELECT base_id FROM meta_sheets WHERE id = $1', [targetSheetId])
      const targetBaseId = (targetSheetResult.rows[0] as { base_id?: unknown } | undefined)?.base_id
      if (
        typeof targetBaseId !== 'string'
        || !targetBaseId
        || (derivedTarget && targetBaseId !== derivedTarget.baseId)
        || !await isSheetInsideFence(pool.query.bind(pool), targetSheetId, { authenticatedTenantId: runsSessionOrgId(req) })
      ) {
        return res.status(404).json({
          ok: false,
          error: { code: 'FWB_TARGET_UNAVAILABLE', message: 'Target sheet is unavailable' },
        })
      }

      if (targetSheetId !== sheetId) {
        const targetAccess = await resolveSheetCapabilities(req, pool.query.bind(pool), targetSheetId)
        const absent = isMultiOrgStrict() && targetAccess.sheetLiveness === 'absent'
        if (!absent && !targetAccess.capabilities.canManageSheetAccess) {
          return res.status(403).json({
            ok: false,
            error: { code: 'FORBIDDEN', message: 'Insufficient permissions' },
          })
        }
        // The `SELECT base_id FROM meta_sheets` above does not filter deleted_at, so a soft-deleted
        // update target would otherwise be confirmed. Answered with the route's existing values-free
        // "target unavailable" body (the PATH sheet is live; SHEET_DELETED would name the wrong one).
        if (targetAccess.sheetLiveness !== 'live') {
          return res.status(404).json({
            ok: false,
            error: { code: 'FWB_TARGET_UNAVAILABLE', message: 'Target sheet is unavailable' },
          })
        }
      }

      const fieldResult = await pool.query(
        'SELECT id, type, property FROM meta_fields WHERE sheet_id = $1 AND id = ANY($2::text[])',
        [targetSheetId, confirmedMappings.map((mapping) => mapping.targetFieldId)],
      )

      const targetFields = new Map<string, { type: string; property: unknown }>()
      for (const row of fieldResult.rows as Array<{ id?: unknown; type?: unknown; property?: unknown }>) {
        if (typeof row.id === 'string' && typeof row.type === 'string') {
          targetFields.set(row.id, { type: row.type, property: row.property })
        }
      }
      for (const mapping of confirmedMappings) {
        const field = targetFields.get(mapping.targetFieldId)
        if (!field || !isFwbTargetFieldTypeCompatible(field.type, mapping.targetType)) {
          return res.status(409).json({
            ok: false,
            error: { code: 'FWB_TARGET_SCHEMA_STALE', message: 'The target sheet schema changed' },
          })
        }
        if (mapping.targetType === 'select') {
          const property = typeof field.property === 'string'
            ? (() => { try { return JSON.parse(field.property) as Record<string, unknown> } catch { return {} } })()
            : (field.property && typeof field.property === 'object'
                ? field.property as Record<string, unknown>
                : {})
          const options = Array.isArray(property.options) ? property.options : []
          const allowed = new Set(
            options
              .map((option) => option && typeof option === 'object'
                ? (option as { value?: unknown }).value
                : undefined)
              .filter((value): value is string => typeof value === 'string'),
          )
          if ((mapping.selectOptions ?? []).some((option) => !allowed.has(option))) {
            return res.status(409).json({
              ok: false,
              error: { code: 'FWB_TARGET_SCHEMA_STALE', message: 'The target sheet schema changed' },
            })
          }
        }
      }

      const confirmationHash = deriveFwbConfirmationHash({
        templateId,
        sourceTemplateVersionId,
        targetBaseId,
        targetSheetId,
        mappings: confirmedMappings,
        ...(mode === 'update' ? { mode: 'update' as const, recordLinkFieldId } : {}),
      })

      const auditMetadata = {
        templateId,
        sourceTemplateVersionId,
        targetBaseId,
        targetSheetId,
        ...(mode === 'update' ? { mode: 'update', recordLinkFieldId } : {}),
        formFieldIds: confirmedMappings.map((mapping) => mapping.formFieldId),
        targetFieldIds: confirmedMappings.map((mapping) => mapping.targetFieldId),
        confirmationHash,
      }
      await pool.query(
        `INSERT INTO operation_audit_logs
           (actor_id, actor_type, action, resource_type, resource_id, metadata, meta, org_id, org_attribution)
         VALUES ($1, 'user', 'automation.fwb_confirm', 'automation_fwb_confirmation', $2, $3::jsonb, $3::jsonb, ${sheetAuditOrg('$4')})`,
        [authoringUserId, sheetId, JSON.stringify(auditMetadata), sheetId],
      )

      // Values-free response: identifiers + server hash only (Q6: 审计只记标识不记值).
      return res.json({
        confirmationHash,
        templateId,
        sourceTemplateVersionId,
        targetSheetId,
        targetBaseId,
      })
    } catch (err) {
      const raw = err instanceof Error ? err.message : ''
      // SQLSTATE 先判:42P01 缺表 / 42703 缺列在中文 locale 下散文是「关系 x 不存在」/
      // 「字段 x 不存在」,英文正则匹配不到,pre-migration 的 DB 会被误判成 500 而不是 503。
      const transient = isDbNotReadySqlState(err)
        || /ECONNREFUSED|ETIMEDOUT|not ready|unavailable|Connection terminated|too many clients|does not exist/i.test(raw)
      return res.status(transient ? 503 : 500).json({
        ok: false,
        error: {
          code: transient ? 'DB_NOT_READY' : 'FWB_CONFIRM_FAILED',
          message: transient ? 'Service temporarily unavailable' : 'Failed to derive confirmation hash',
        },
      })
    }
  })

  // ── DingTalk person-message recipient preflight (客户反馈 2026-10-21 item 1) ──────────
  //
  // The rule editor asks, for the local user ids an author TYPED into a 发送钉钉个人消息 action, whether
  // the sender would reach each one. The roster search (form-share-candidates) only lists users with a
  // multitable role on the sheet, while the sender has no such filter — so a directory-synced user with
  // no role got no link check and the real run reached 0 people. This reads the sender's OWN query
  // (DINGTALK_PERSON_RECIPIENT_STATUS_SQL) and answers booleans only: no name, email, DingTalk userid or
  // integration. Gate = the test-run gate: canManageAutomation on the PATH sheet (403 first, no liveness
  // oracle), then a live sheet; a permission-resolution failure fails closed. Read-only.
  // Scope (review round 1c, T-layer decision Ratified-by-default-2026-10-22): deliberately NOT narrowed to
  // the form-share roster. Local user ids are random UUIDs on every creation path, so these booleans only
  // describe ids the caller already holds; and the same canManageAutomation caller already reads name,
  // email and active state of every user a rule tried to reach in the per-rule DingTalk person delivery
  // records (in strict mode: of its organization's people). Roster scoping would answer "no such user" for exactly the roleless, directory-synced
  // recipients the sender does reach (the 2026-10-21 field case).

  router.post('/sheets/:sheetId/automations/dingtalk-person-recipient-status', async (req: Request, res: Response) => {
    const sheetId = typeof req.params.sheetId === 'string' ? req.params.sheetId.trim() : ''
    if (!sheetId) {
      return res.status(400).json({ ok: false, error: { code: 'SHEET_ID_REQUIRED', message: 'sheetId is required' } })
    }

    let access: OrgBoundAccess
    try {
      const pool = poolManager.get()
      const { access: caller, capabilities, sheetLiveness } = await resolveSheetCapabilities(req, pool.query.bind(pool), sheetId)
      if (!capabilities.canManageAutomation) {
        return sendForbidden(res, { sheetLiveness })
      }
      if (sheetLiveness !== 'live') {
        return sendSheetNotLive(res, sheetLiveness)
      }
      access = caller
    } catch (err) {
      return sendFailClosedResolutionError(res, err, 'PERMISSION_CHECK_FAILED', 'Failed to resolve permissions')
    }

    const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {}
    const parsed = parseDingTalkPersonRecipientIds(body.userIds)
    if (parsed.ok === false) {
      return res.status(400).json({
        ok: false,
        error: {
          code: parsed.code,
          message: parsed.code === 'TOO_MANY_USER_IDS'
            ? `At most ${DINGTALK_PERSON_RECIPIENT_STATUS_MAX_IDS} user ids per request`
            : `userIds must be a non-empty array of non-empty strings of at most ${DINGTALK_PERSON_RECIPIENT_STATUS_MAX_ID_LENGTH} characters`,
        },
      })
    }

    try {
      const pool = poolManager.get()
      const items = await readDingTalkPersonRecipientStatuses(pool.query.bind(pool), parsed.userIds, access)
      return res.json({ ok: true, data: { items } })
    } catch (err) {
      return sendFailClosedResolutionError(res, err, 'RECIPIENT_STATUS_FAILED', 'Failed to read recipient status')
    }
  })

  // ── Test run ────────────────────────────────────────────────────────────

  router.post('/sheets/:sheetId/automations/:ruleId/test', async (req: Request, res: Response) => {
    // TRIMMED like authorizeRuleScopedRead: a whitespace-only segment is a malformed request (400),
    // not a sheet the liveness lookup below would answer as 'Sheet not found'.
    const sheetId = typeof req.params.sheetId === 'string' ? req.params.sheetId.trim() : ''
    const ruleId = typeof req.params.ruleId === 'string' ? req.params.ruleId.trim() : ''
    if (!sheetId || !ruleId) {
      return res.status(400).json({ error: 'sheetId and ruleId are required' })
    }

    // G8 (retry/test-run governance lock §6): test-run requires the same per-sheet
    // canManageAutomation capability as rule authoring. The default run is simulate and dispatches
    // no business side effect; real_fire remains capability-gated too.
    // Mirrors the automation rule-CRUD gate at routes/univer-meta.ts (resolveSheetCapabilities →
    // canManageAutomation). The FE test button already only renders for canManageAutomation holders;
    // the route additionally makes the safe simulation default authoritative server-side.
    try {
      const pool = poolManager.get()
      const { capabilities, sheetLiveness } = await resolveSheetCapabilities(req, pool.query.bind(pool), sheetId)
      if (!capabilities.canManageAutomation) {
        return sendForbidden(res, { sheetLiveness })
      }
      // #5803 follow-up: capability FIRST, then liveness — same order as authorizeRuleScopedRead, so
      // an unauthorized caller gets the same 403 for a live and a soft-deleted sheet (no liveness
      // oracle). A soft-deleted sheet refuses BOTH modes here, before the sample-record read and
      // before testRun: simulate would otherwise plan against a dead sheet, and real_fire must not
      // rely on the sample-record read happening to join meta_sheets.
      if (sheetLiveness !== 'live') {
        return sendSheetNotLive(res, sheetLiveness)
      }
    } catch (err) {
      // A capability-resolution failure (e.g. DB not ready) must fail CLOSED — never fall through to
      // an ungated testRun. Same responder as the rule-scoped reads: SQLSTATE先判 (42P01/42703 在
      // 中文 locale 下散文匹配不到) -> 值无关的 503/500,绝不回显原始报错。ONE copy, so the
      // fail-closed sites in this file cannot drift apart. Either way the real run never fired.
      return sendFailClosedResolutionError(res, err, 'PERMISSION_CHECK_FAILED', 'Failed to resolve permissions')
    }

    const svc = getService(res)
    if (!svc) return undefined

    const body = req.body && typeof req.body === 'object'
      ? req.body as Record<string, unknown>
      : {}
    const rawMode = body.mode
    if (rawMode !== undefined && rawMode !== 'simulate' && rawMode !== 'real_fire') {
      return res.status(400).json({
        ok: false,
        error: { code: 'INVALID_TEST_RUN_MODE', message: 'mode must be simulate or real_fire' },
      })
    }
    if (rawMode === 'real_fire' && body.confirmSideEffects !== true) {
      return res.status(400).json({
        ok: false,
        error: { code: 'CONFIRM_SIDE_EFFECTS_REQUIRED', message: 'confirmSideEffects must be true for a real-fire test run' },
      })
    }
    if (rawMode === 'real_fire' && body.recordId === undefined) {
      return res.status(400).json({
        ok: false,
        error: { code: 'TEST_RUN_SAMPLE_RECORD_REQUIRED', message: 'A sample record is required for a real-fire test run' },
      })
    }

    const rawRecordId = body.recordId
    if (
      rawRecordId !== undefined
      && (typeof rawRecordId !== 'string' || rawRecordId.trim().length === 0 || rawRecordId.trim().length > 256)
    ) {
      return res.status(400).json({
        ok: false,
        error: { code: 'INVALID_TEST_RUN_RECORD_ID', message: 'recordId must be a non-empty string of at most 256 characters' },
      })
    }

    let sampleRecord: AutomationTestRunSampleRecord | undefined
    if (typeof rawRecordId === 'string') {
      try {
        const pool = poolManager.get()
        const loaded = await loadReadableAutomationSampleRecord(
          req,
          pool.query.bind(pool),
          sheetId,
          rawRecordId.trim(),
        )
        if ('status' in loaded) return res.status(loaded.status).json(loaded.body)
        sampleRecord = loaded.sampleRecord
      } catch (err) {
        const raw = err instanceof Error ? err.message : ''
        // 同上:SQLSTATE 先判,中文 locale 下英文正则匹配不到缺表/缺列。
        const transient = isDbNotReadySqlState(err)
          || /ECONNREFUSED|ETIMEDOUT|not ready|unavailable|Connection terminated|too many clients|does not exist/i.test(raw)
        return res.status(transient ? 503 : 500).json({
          ok: false,
          error: {
            code: transient ? 'DB_NOT_READY' : 'SAMPLE_RECORD_READ_FAILED',
            message: transient ? 'Service temporarily unavailable' : 'Failed to read sample record',
          },
        })
      }
    }

    try {
      const actorId = req.user?.id?.toString() ?? req.user?.sub?.toString() ?? req.user?.userId?.toString() ?? ''
      const execution = await svc.testRun(ruleId, sheetId, {
        mode: rawMode === 'real_fire' ? 'real_fire' : 'simulate',
        ...(sampleRecord ? { sampleRecord } : {}),
        ...(rawMode === 'real_fire'
          ? {
            actorId,
            testRunOperationId: typeof body.testRunOperationId === 'string'
              ? body.testRunOperationId
              : undefined,
            confirmSideEffects: true,
          }
          : {}),
      })
      // Simulation persistence is values-free and intentionally omits rule/record values. The
      // authorized caller still receives the response-level secret-redacted execution so future
      // sample-record previews can describe the planned action without widening the audit row.
      const response = redactAutomationExecutionForResponse(execution)
      return res.json({ ...response, dryRun: rawMode !== 'real_fire' })
    } catch (err) {
      // Typed rejections carry a fixed, values-free message chosen by the service, and pass through
      // with their status and code. That includes the rule gate (no rule / rule of another sheet /
      // disabled rule → one 404 TEST_RUN_RULE_NOT_FOUND, not an oracle for rule ids or the owning
      // sheet) and the service's own liveness refusal (404 SHEET_DELETED, the same body as the check
      // above) for a sheet deleted after that check. Refusals are recognised by TYPE, never by text.
      if (err instanceof AutomationTestRunRejectedError) {
        return res.status(err.status).json({ ok: false, error: { code: err.code, message: err.message } })
      }
      // Anything else is values-free for BOTH modes: the thrown message may carry the rule id or a
      // raw DB error (host/user/SQL), so it is only CLASSIFIED here, never echoed. Code-only
      // DB-not-ready → 503 (no English prose matching — planner/executor errors say
      // "unavailable"/"does not exist" about targets), else 500. Same fixed bodies as elsewhere.
      // A plain Error — even one that reads like the rule gate — is a 500 here.
      const transient = isTestRunTransientDbError(err)
      return res.status(transient ? 503 : 500).json({
        ok: false,
        error: transient
          ? { code: 'DB_NOT_READY', message: 'Service temporarily unavailable' }
          : { code: 'TEST_RUN_FAILED', message: 'Test run failed' },
      })
    }
  })

  // ── C1/S2 synthetic integration preview (default OFF) ──────────────────
  //
  // Manual, synthetic, zero-network: fixed plan -> synthetic named read-only operation -> in-run values ->
  // YiDa pure preview (integration/automation-synthetic-preview.ts). Gate order: no-store on EVERY answer,
  // canManageAutomation on the PATH sheet (403 first), sheet liveness, service readiness, the switch
  // (a fixed 404 INTEGRATION_PREVIEW_DISABLED before any catalog, provider or compiler), the authenticated
  // tenant claim (req.authenticatedTenantId from the verified JWT, never x-tenant-id or the body), then the
  // service, whose strict DTO accepts exactly { planId, fixtureId, mappingPresetId } and whose per-checkpoint
  // transaction re-proves rule ownership, the sheet scope and the live integration actor. Every refusal is a
  // fixed, values-free body; no raw error reaches the client or the default error middleware.

  const integrationPreviewRateLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 20,
    keyPrefix: 'automation-integration-preview',
    keyFn: (req) => req.user?.id?.toString() ?? req.user?.sub?.toString() ?? req.user?.userId?.toString() ?? undefined,
    onLimited: (_req, res, retryAfterSeconds) => {
      res.set('Cache-Control', 'no-store')
      res.status(429).json({ ok: false, error: { code: 'RATE_LIMITED', retryAfter: retryAfterSeconds } })
    },
  })

  const INTEGRATION_PREVIEW_REFUSALS: Record<string, { status: number; message: string }> = {
    INPUT: { status: 400, message: 'The preview request must be exactly { planId, fixtureId, mappingPresetId } from the fixed catalog' },
    DISABLED: { status: 404, message: 'Synthetic integration preview is not enabled' },
    DENIED: { status: 403, message: 'Synthetic integration preview is not authorized' },
    NOT_FOUND: { status: 404, message: 'Automation rule not found' },
    LIMIT: { status: 422, message: 'The synthetic preview exceeded its fixed budget' },
    REJECTED: { status: 422, message: 'The synthetic preview could not be compiled' },
    CANCELLED: { status: 409, message: 'The synthetic preview was cancelled' },
    TIMEOUT: { status: 504, message: 'The synthetic preview exceeded its deadline' },
    INACTIVE: { status: 503, message: 'Synthetic integration preview is not available right now' },
    UNAVAILABLE: { status: 503, message: 'Synthetic integration preview is not available right now' },
  }

  function sendIntegrationPreviewRefusal(res: Response, code: string) {
    const refusal = INTEGRATION_PREVIEW_REFUSALS[code] ?? INTEGRATION_PREVIEW_REFUSALS.UNAVAILABLE
    const fixed = INTEGRATION_PREVIEW_REFUSALS[code] ? code : 'UNAVAILABLE'
    res.set('Cache-Control', 'no-store')
    return res.status(refusal.status).json({ ok: false, error: { code: `INTEGRATION_PREVIEW_${fixed}`, message: refusal.message } })
  }

  /** Path sheet capability + liveness for the preview surface. Returns null once it answered. */
  async function authorizeIntegrationPreview(req: Request, res: Response): Promise<{ svc: AutomationService; sheetId: string } | null> {
    const sheetId = typeof req.params.sheetId === 'string' ? req.params.sheetId.trim() : ''
    if (!sheetId) {
      sendIntegrationPreviewRefusal(res, 'INPUT')
      return null
    }
    try {
      const pool = poolManager.get()
      const { capabilities, sheetLiveness } = await resolveSheetCapabilities(req, pool.query.bind(pool), sheetId)
      if (!capabilities.canManageAutomation) {
        res.set('Cache-Control', 'no-store')
        sendForbidden(res, { sheetLiveness })
        return null
      }
      if (sheetLiveness !== 'live') {
        res.set('Cache-Control', 'no-store')
        sendSheetNotLive(res, sheetLiveness)
        return null
      }
    } catch {
      sendIntegrationPreviewRefusal(res, 'UNAVAILABLE')
      return null
    }
    const svc = resolve()
    if (!svc) {
      sendIntegrationPreviewRefusal(res, 'UNAVAILABLE')
      return null
    }
    if (!svc.syntheticIntegrationPreviewEnabled()) {
      sendIntegrationPreviewRefusal(res, 'DISABLED')
      return null
    }
    return { svc, sheetId }
  }

  // Values-free discovery for the panel. OFF: the fixed disabled refusal, no catalog.
  router.get('/sheets/:sheetId/automations/integration-preview/catalog', integrationPreviewRateLimiter, async (req: Request, res: Response) => {
    const authorized = await authorizeIntegrationPreview(req, res)
    if (!authorized) return undefined
    res.set('Cache-Control', 'no-store')
    return res.json({ ok: true, enabled: true, synthetic: true, catalog: describeSyntheticPreviewCatalog() })
  })

  router.post('/sheets/:sheetId/automations/:ruleId/integration-preview', integrationPreviewRateLimiter, async (req: Request, res: Response) => {
    const ruleId = typeof req.params.ruleId === 'string' ? req.params.ruleId.trim() : ''
    if (!ruleId) return sendIntegrationPreviewRefusal(res, 'INPUT')
    const authorized = await authorizeIntegrationPreview(req, res)
    if (!authorized) return undefined
    const actorId = req.user?.id?.toString() ?? req.user?.sub?.toString() ?? req.user?.userId?.toString() ?? ''
    // The verified tenant claim only. A tenantless token cannot run the preview (fail closed).
    const tenantId = typeof req.authenticatedTenantId === 'string' ? req.authenticatedTenantId.trim() : ''
    if (!actorId || !tenantId) return sendIntegrationPreviewRefusal(res, 'DENIED')

    // HTTP disconnect cancels the run through the same abort/drain lifecycle as cancel/timeout/shutdown.
    const controller = new AbortController()
    const onClose = () => { if (!res.writableEnded) controller.abort() }
    res.on('close', onClose)
    try {
      const result = await authorized.svc.previewIntegrationPlan(
        { actorId, tenantId, sheetId: authorized.sheetId, ruleId },
        req.body,
        { signal: controller.signal },
      )
      res.set('Cache-Control', 'no-store')
      // Rebuilt here once more: the four authority flags are host constants, never the runtime's object.
      return res.json({
        ok: true,
        synthetic: true,
        summary: result.summary,
        preview: result.preview,
        canSend: false,
        canApply: false,
        tokenIssued: false,
        externalWriteAttempted: false,
      })
    } catch (error) {
      const code = syntheticPreviewErrorCode(error) ?? 'UNAVAILABLE'
      if (res.writableEnded || res.destroyed) return undefined
      return sendIntegrationPreviewRefusal(res, code)
    } finally {
      res.off('close', onClose)
    }
  })

  // ── iPaaS S4-d: manual steps preview (a real read; default OFF) ───────────
  //
  // Runs only the saved rule's call_connection / transform_records steps, for its owner, and returns the last step's
  // rows (integration/automation-steps-preview.ts). no-store on every answer; the body is exactly {} or { recordId };
  // every refusal is a fixed, values-free body.

  const previewActor = (req: Request) => req.user?.id?.toString() ?? req.user?.sub?.toString() ?? req.user?.userId?.toString()
  const stepsPreviewRateLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 20,
    keyPrefix: 'automation-steps-preview',
    keyFn: previewActor,
    onLimited: (_req, res, retryAfterSeconds) => {
      res.set('Cache-Control', 'no-store')
      if (res.locals.rowFill) {
        res.status(429).json({ ok: false, error: { code: 'RATE_LIMITED', message: 'Too many requests. Please try again later.' } })
        return
      }
      res.status(429).json({ ok: false, error: { code: 'RATE_LIMITED', retryAfter: retryAfterSeconds } })
    },
  })

  const STEPS_PREVIEW_REFUSALS: Record<StepsPreviewCode, { status: number; message: string }> = {
    INPUT: { status: 400, message: 'The preview takes { recordId } when the rule reads from a picked row, and nothing otherwise' },
    DISABLED: { status: 404, message: 'The steps preview is not enabled' },
    DENIED: { status: 403, message: 'Only the owner of the rule, with integration access, can preview it' },
    NOT_FOUND: { status: 404, message: 'Automation rule not found' },
    NOT_PREVIEWABLE: { status: 400, message: 'The rule has no connection step that can be previewed' },
    CANCELLED: { status: 409, message: 'The preview was cancelled' },
    INACTIVE: { status: 503, message: 'The preview is not available right now' },
    UNAVAILABLE: { status: 503, message: 'The preview is not available right now' },
  }

  function sendStepsPreviewRefusal(res: Response, code: StepsPreviewCode) {
    const { status, message } = STEPS_PREVIEW_REFUSALS[code]
    return res.status(status).json({ ok: false, error: { code: `STEPS_PREVIEW_${code}`, message } })
  }

  type StepsPreviewTarget = { sheetId: string; ruleId: string; signal: AbortSignal }
  /** Path sheet capability + liveness for the preview and its confirmation. Returns null once it answered. */
  async function authorizeStepsPreview(req: Request, res: Response): Promise<StepsPreviewTarget | null> {
    res.set('Cache-Control', 'no-store')
    const sheetId = typeof req.params.sheetId === 'string' ? req.params.sheetId.trim() : ''
    const ruleId = typeof req.params.ruleId === 'string' ? req.params.ruleId.trim() : ''
    if (!sheetId || !ruleId) {
      sendStepsPreviewRefusal(res, 'INPUT')
      return null
    }
    // Listening before the first wait: a page closed during it must not still cause a read.
    const controller = new AbortController()
    res.on('close', () => { if (!res.writableEnded) controller.abort() })
    try {
      const pool = poolManager.get()
      const { capabilities, sheetLiveness } = await resolveSheetCapabilities(req, pool.query.bind(pool), sheetId)
      if (!capabilities.canManageAutomation) {
        sendForbidden(res, { sheetLiveness })
        return null
      }
      if (sheetLiveness !== 'live') {
        sendSheetNotLive(res, sheetLiveness)
        return null
      }
    } catch {
      sendStepsPreviewRefusal(res, 'UNAVAILABLE')
      return null
    }
    return { sheetId, ruleId, signal: controller.signal }
  }

  const rowReader = (req: Request, sheetId: string, fill = false): RowWriteBackDeps['readRow'] => (recordId, columns) => (
    readPickedRow(req, { sheetId, recordId, columns, ...(fill ? { fill } : {}) }, createYidaSheetSourceHostDependencies())
  )

  /** Runs the preview for an authorized request and answers with what `finish` returns. */
  async function answerWithStepsPreview(
    req: Request,
    res: Response,
    { sheetId, ruleId, signal }: StepsPreviewTarget,
    previewBody: unknown,
    finish: (preview: StepsPreviewResult, actorId: string) => Promise<Record<string, unknown>>,
  ) {
    const refuse = (code: StepsPreviewCode) => sendStepsPreviewRefusal(res, code)
    if (signal.aborted) return undefined
    const svc = resolve()
    if (!svc) return refuse('UNAVAILABLE')
    const actorId = previewActor(req)
    const tenantId = runsSessionOrgId(req)
    if (!actorId || !tenantId) return refuse('DENIED')

    try {
      const preview = await svc.previewSteps({ actorId, tenantId, sheetId, ruleId }, previewBody, {
        clientSignal: signal,
        readRow: rowReader(req, sheetId),
      })
      if (signal.aborted) return undefined
      return res.json({ ok: true, ...await finish(preview, actorId) })
    } catch (error) {
      if (res.writableEnded || res.destroyed) return undefined
      if (error instanceof RowWriteBackError) return sendWriteBackRefusal(res, error.writeBackCode)
      return refuse(error instanceof StepsPreviewError ? error.previewCode : 'UNAVAILABLE')
    }
  }

  const ROW_WRITEBACK_REFUSALS: Record<RowWriteBackCode, { status: number; message: string }> = {
    DISABLED: { status: 404, message: 'Writing a result back is not enabled' },
    INPUT: { status: 400, message: 'The confirmation is exactly { recordId, recordVersion, digest } of a preview' },
    NOT_CONFIGURED: { status: 409, message: 'The rule does not write back to the row' },
    NOT_ONE_ROW: { status: 409, message: 'The read did not come to exactly one row; nothing was written' },
    FORBIDDEN: { status: 403, message: 'You may not edit one of these fields; nothing was written' },
    CHANGED: { status: 409, message: 'The row, the rule or the read data changed since the preview; nothing was written' },
    REFUSED: { status: 422, message: 'A field does not take this value, or the row is locked; nothing was written' },
    UNAVAILABLE: { status: 503, message: 'The result of the write is not known; look at the row before trying again' },
  }

  const rowWriteBackDeps = async (req: Request, sheetId: string, fill = false): Promise<RowWriteBackDeps> => {
    // Loaded when used: univer-meta is large and nothing else here needs it.
    const { buildRecordPatchContext, createManualRecordWriter } = await import('./univer-meta')
    const pool = poolManager.get()
    return {
      query: pool.query.bind(pool),
      buildPatchContext: buildRecordPatchContext,
      writer: createManualRecordWriter,
      readRow: rowReader(req, sheetId, fill),
    }
  }

  function sendWriteBackRefusal(res: Response, code: RowWriteBackCode) {
    const { status, message } = ROW_WRITEBACK_REFUSALS[code]
    return res.status(status).json({ ok: false, error: { code: `ROW_WRITEBACK_${code}`, message } })
  }

  router.post('/sheets/:sheetId/automations/:ruleId/steps-preview', stepsPreviewRateLimiter, async (req: Request, res: Response) => {
    const target = await authorizeStepsPreview(req, res)
    if (!target) return undefined
    const { sheetId, ruleId } = target
    const recordId = (req.body as { recordId?: unknown } | undefined)?.recordId
    let row: RowState | null = null
    // Before the read, so that any later change to the row fails the write.
    if (isRowWriteBackEnabled() && typeof recordId === 'string') {
      try {
        const pool = poolManager.get()
        row = await readRowState(pool.query.bind(pool), sheetId, recordId)
      } catch {
        return sendStepsPreviewRefusal(res, 'UNAVAILABLE')
      }
    }
    return answerWithStepsPreview(req, res, target, req.body, async ({ writeBack, rowFields, ...preview }) => {
      if (!writeBack || typeof recordId !== 'string' || row === null) return { preview }
      const offer = await offerRowWriteBack(req, { sheetId, ruleId, recordId, row }, { ...preview, writeBack, rowFields }, await rowWriteBackDeps(req, sheetId))
      return { preview: { ...preview, writeBack: offer } }
    })
  })

  // iPaaS step 2 (R-115 ②): a person confirms the write a preview offered. Reads the external system once more and
  // writes only what comes to the same digest (integration/automation-row-writeback.ts).
  router.post('/sheets/:sheetId/automations/:ruleId/steps-preview/write-back', (_req, res, next) => {
    // Before the limiter: a switched-off confirmation must not use up the previews' allowance.
    if (!isRowWriteBackEnabled()) {
      res.set('Cache-Control', 'no-store')
      return res.status(404).json({ ok: false, error: { code: 'ROW_WRITEBACK_DISABLED', message: ROW_WRITEBACK_REFUSALS.DISABLED.message } })
    }
    return next()
  }, stepsPreviewRateLimiter, async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store')
    let confirmation: RowWriteBackConfirmation
    try {
      confirmation = parseConfirmation(req.body)
    } catch {
      return sendWriteBackRefusal(res, 'INPUT')
    }
    const target = await authorizeStepsPreview(req, res)
    if (!target) return undefined
    const { sheetId, ruleId } = target
    return answerWithStepsPreview(req, res, target, { recordId: confirmation.recordId }, async (preview, actorId) => (
      { written: await writeRowBack(req, { sheetId, ruleId, actorId }, confirmation, preview, await rowWriteBackDeps(req, sheetId)) }
    ))
  })

  const ROW_FILL_REFUSALS = {
    INPUT: { status: 400, message: 'The row fill request is invalid' },
    DISABLED: { status: 404, message: 'Row fill is not enabled' },
    DENIED: { status: 403, message: 'You may not fill rows on this sheet' },
    NOT_FOUND: { status: 404, message: 'Row fill not found' },
    CANCELLED: { status: 409, message: 'The row fill was cancelled' },
    UNAVAILABLE: { status: 503, message: 'Row fill is not available right now' },
  }
  function rowFillRefusal(code: keyof typeof ROW_FILL_REFUSALS) {
    return { ok: false, error: { code: `ROW_FILL_${code}`, message: ROW_FILL_REFUSALS[code].message } }
  }

  const enableRowFill: express.RequestHandler = (_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    if (!rowFillAvailable()) return res.status(404).json(rowFillRefusal('DISABLED'))
    res.locals.rowFill = true
    return next()
  }

  async function answerRowFill(req: Request, res: Response, action: 'list' | 'fill' | 'confirm') {
    const actorId = previewActor(req)
    const tenantId = runsSessionOrgId(req)
    const sheetId = typeof req.params.sheetId === 'string' ? req.params.sheetId : ''
    const ruleId = typeof req.params.ruleId === 'string' ? req.params.ruleId : ''
    if (!actorId || !tenantId) return res.status(403).json(rowFillRefusal('DENIED'))
    if (!sheetId.trim() || (action !== 'list' && !ruleId.trim())) return res.status(400).json(rowFillRefusal('INPUT'))
    const controller = new AbortController()
    res.on('close', () => { if (!res.writableEnded) controller.abort() })
    try {
      const pool = poolManager.get()
      const { capabilities, sheetLiveness } = await resolveSheetCapabilities(req, pool.query.bind(pool), sheetId)
      if (!capabilities.canEditRecord) {
        return isSheetOutsideFence(sheetLiveness)
          ? res.status(404).json(rowFillRefusal('NOT_FOUND'))
          : res.status(403).json(rowFillRefusal('DENIED'))
      }
      if (sheetLiveness !== 'live') {
        res.status(404).json(rowFillRefusal('NOT_FOUND'))
        return
      }
      const svc = resolve()
      if (!svc) throw new StepsPreviewError('UNAVAILABLE')
      const fills = createRowFillService(svc, runAutomationPreviewTransaction)
      const scope = { actorId, tenantId, sheetId }
      const options = { req, writeBack: await rowWriteBackDeps(req, sheetId, true), clientSignal: controller.signal }
      if (controller.signal.aborted) return
      if (action === 'list') return res.json({ ok: true, rules: await fills.listRowFills(scope, options) })
      let input: RowFillInput
      if (action === 'confirm') input = parseConfirmation(req.body)
      else {
        const { recordId } = parseStepsPreviewRequest(req.body)
        if (!recordId) throw new StepsPreviewError('INPUT')
        input = { recordId }
      }
      const result = await fills.runRowFill({ ...scope, ruleId }, input, options)
      if (!controller.signal.aborted) return res.json({ ok: true, ...result })
    } catch (error) {
      if (res.writableEnded || res.destroyed) return
      if (action === 'confirm' && error instanceof RowWriteBackError) return sendWriteBackRefusal(res, error.writeBackCode)
      const refusal = error instanceof StepsPreviewError ? error.previewCode : syntheticPreviewErrorCode(error) === 'DENIED' ? 'DENIED' : 'UNAVAILABLE'
      const code = refusal === 'NOT_PREVIEWABLE' ? 'NOT_FOUND' : refusal === 'INACTIVE' ? 'UNAVAILABLE' : refusal
      return res.status(ROW_FILL_REFUSALS[code].status).json(rowFillRefusal(code))
    }
  }
  router.get('/sheets/:sheetId/row-fills', enableRowFill, stepsPreviewRateLimiter, (req, res) => answerRowFill(req, res, 'list'))
  router.post('/sheets/:sheetId/row-fills/:ruleId', enableRowFill, stepsPreviewRateLimiter, (req, res) => answerRowFill(req, res, 'fill'))
  router.post('/sheets/:sheetId/row-fills/:ruleId/confirm', enableRowFill, stepsPreviewRateLimiter, (req, res) => answerRowFill(req, res, 'confirm'))

  // ── Execution logs ──────────────────────────────────────────────────────

  router.get('/sheets/:sheetId/automations/:ruleId/logs', async (req: Request, res: Response) => {
    // #5779: capability → liveness → readiness → rule-owns-this-sheet. Nothing is read before it passes.
    const authorized = await authorizeRuleScopedRead(req, res)
    if (!authorized) return undefined
    const { svc, ruleId } = authorized

    try {
      const limit = Math.min(Math.max(parseInt(String(req.query.limit), 10) || 50, 1), 200)
      const executions = await svc.logs.getByRule(ruleId, limit, ...runScope(runsSessionOrgId(req)))
      // Client does parseJson<{ executions: AutomationExecution[] }>(res) — shape pinned; each row is
      // the rule-scoped view (no ruleSnapshot / triggerEvent), never the raw persisted row.
      return res.json({ executions: executions.map(toRuleScopedExecutionView) })
    } catch (err) {
      // VALUES-FREE, like the gate three screens up: a pg/kysely failure carries host, port, role and
      // SQL text in `err.message`, and this handler used to hand that to the browser verbatim. The
      // operator keeps the detail server-side.
      console.error('[automation] rule log read failed:', err)
      return sendFailClosedResolutionError(res, err, 'LOG_READ_FAILED', 'Failed to load execution logs')
    }
  })

  // ── Execution stats ─────────────────────────────────────────────────────

  router.get('/sheets/:sheetId/automations/:ruleId/stats', async (req: Request, res: Response) => {
    // #5779: same gate as /logs — aggregate counts for a rule are still that rule's history.
    const authorized = await authorizeRuleScopedRead(req, res)
    if (!authorized) return undefined
    const { svc, ruleId } = authorized

    try {
      const stats = await svc.logs.getStats(ruleId, ...runScope(runsSessionOrgId(req)))
      // Flat shape — client does parseJson<AutomationStats>(res)
      return res.json(stats)
    } catch (err) {
      // VALUES-FREE — same reason as /logs above.
      console.error('[automation] rule stats read failed:', err)
      return sendFailClosedResolutionError(res, err, 'STATS_READ_FAILED', 'Failed to load execution stats')
    }
  })

  // ── A2: read-only runs API (cross-rule; status emitted as C1 WorkflowJobStatus) ──

  // Cross-sheet run snapshots (incl. detail's triggerEvent/ruleSnapshot) are a
  // PLATFORM-ADMIN governance surface — gate behind requireAdminRole() (isAdmin,
  // fail-safe 503 on RBAC error). Narrowed from multitable:write per review so a
  // plain platform editor cannot read cross-sheet automation runs.
  router.get('/automation-executions', requireAdminRole(), async (req: Request, res: Response) => {
    const svc = getService(res)
    if (!svc) return undefined

    const statusFilter = resolveStatusFilter(
      typeof req.query.status === 'string' ? req.query.status : undefined,
    )
    if (statusFilter.kind === 'invalid') {
      return res.status(400).json({ error: 'invalid status filter' })
    }
    // A future-state C1 filter (queued/suspended/rejected/errored) is legal but no stored
    // row can match it yet — return empty rather than 400, so A6 adds no contract churn.
    // 客户反馈 2026-09-24 #4c follow-up: the runs page (AutomationExecutionsView) never loads /context, so the list
    // carries the instance business timezone itself — a zone id, instance-wide, not actor or run data — and the
    // run times show the same wall clock as the in-sheet log viewer.
    const businessTimezone = resolveMultitableBusinessTimezone()
    if (statusFilter.kind === 'empty') {
      return res.json({ executions: [], businessTimezone })
    }

    try {
      // Default missing/NaN → 50; clamp to [1,200]. Use a finite check (not `|| 50`)
      // so `?limit=0` clamps to 1 rather than falling back to the default.
      const rawLimit = parseInt(String(req.query.limit), 10)
      const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? rawLimit : 50, 1), 200)
      // AOI-13: the mirror fence applies here, before the name lookup and the views.
      const sessionOrgId = runsSessionOrgId(req)
      const executions = await listReadableExecutions(svc, {
        sheetId: typeof req.query.sheetId === 'string' ? req.query.sheetId : undefined,
        ruleId: typeof req.query.ruleId === 'string' ? req.query.ruleId : undefined,
        status: statusFilter.kind === 'legacy' ? statusFilter.value : undefined,
        limit,
      }, sessionOrgId)
      // B3-11: additive ruleName/sheetName for the monitoring list — batched (not
      // N+1), and in compatibility mode a lookup failure never masks the underlying
      // execution list (see safeResolveExecutionNameMaps); each row degrades to its raw id on its own.
      const nameMaps = await safeResolveExecutionNameMaps(svc, executions, sessionOrgId)
      return res.json({
        executions: executions.map((e) => ({
          ...toRunView(e, { includeSnapshot: false }),
          ...executionDisplayNames(e.ruleId, e.sheetId, nameMaps),
        })),
        businessTimezone,
      })
    } catch (err) {
      if (isMultiOrgStrict()) return sendFailClosedResolutionError(res, err, 'LOG_READ_FAILED', 'Failed to load execution logs')
      const message = err instanceof Error ? err.message : 'Failed to load runs'
      return res.status(500).json({ error: message })
    }
  })

  router.get('/automation-executions/:executionId', requireAdminRole(), async (req: Request, res: Response) => {
    const executionId = typeof req.params.executionId === 'string' ? req.params.executionId : ''
    if (!executionId) {
      return res.status(400).json({ error: 'executionId is required' })
    }

    const svc = getService(res)
    if (!svc) return undefined

    try {
      const execution = await svc.logs.getById(executionId, ...runScope(runsSessionOrgId(req)))
      // AOI-13: an execution on a mirror this session may not read answers exactly like an absent one, before any
      // job read or view.
      if (!execution || !(await runsSheetReadCheck(req)(execution.sheetId))) {
        return res.status(404).json({ error: 'execution not found' })
      }
      // A6-1: prefer persisted jobs for the detail step view (empty/unreadable for
      // legacy/opt-out/degraded executions → toRunView falls back to legacy steps).
      // Detail-only: list avoids the per-row job fetch (N+1). A job-read failure
      // must not hide the parent execution behind a 500.
      const jobs = await safeListJobs(svc, executionId)
      return res.json(toRunView(execution, { includeSnapshot: true, jobs }))
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load run'
      return res.status(500).json({ error: message })
    }
  })

  // A5 — whole-execution retry (admin-only; re-runs real side effects). Reconstructs from
  // the CURRENT enabled rule + the original stored trigger_event; new execution links back
  // via rerun_of_execution_id. (A4 design-lock #2039.)
  router.post('/automation-executions/:executionId/retry', requireAdminRole(), async (req: Request, res: Response) => {
    const executionId = typeof req.params.executionId === 'string' ? req.params.executionId : ''
    if (!executionId) {
      return res.status(400).json({ error: 'executionId is required' })
    }
    // D4: retry re-runs external side effects (record writes / webhook / email / DingTalk) —
    // require an explicit confirmation flag; absence is a 400, not a silent run.
    const body = (req.body ?? {}) as { confirmSideEffects?: unknown }
    if (body.confirmSideEffects !== true) {
      return res.status(400).json({
        ok: false,
        error: { code: 'CONFIRM_SIDE_EFFECTS_REQUIRED', message: 'confirmSideEffects must be true to retry (re-runs external side effects)' },
      })
    }

    const svc = getService(res)
    if (!svc) return undefined

    const initiatedBy = req.user?.id?.toString() ?? req.user?.sub?.toString() ?? req.user?.userId?.toString() ?? ''

    try {
      // AOI-13: the mirror fence runs inside, right after the execution is loaded (an absent execution's answer).
      const result = await svc.retryExecution(executionId, initiatedBy, runsSheetReadCheck(req), ...runScope(runsSessionOrgId(req)))
      if ('status' in result) {
        return res.status(result.status).json({ ok: false, error: { code: result.code, message: result.message } })
      }
      // Serialize the PERSISTED (redacted) row, NOT the raw in-memory execution: the new
      // execution's ruleSnapshot (current rule = LIVE credentials) + steps (raw action
      // output) are only scrubbed by record()'s at-persist redaction, which returns new
      // objects and does NOT mutate the in-memory execution. Re-fetch so the response
      // equals what is stored — same contract as the detail GET (no raw-secret leak).
      // safeGet: a log-read failure must not 500 a retry whose side effects already ran →
      // fall through to the minimal safe body below (never a 500 that hides the completed run).
      const persisted = await safeGetPersistedExecution(svc, result.execution.id, req)
      if (persisted) {
        return res.json(toRunView(persisted, { includeSnapshot: true }))
      }
      // record() is fire-and-forget; if persistence was swallowed, return a minimal safe
      // body (ids/status only) — never the raw in-memory snapshot/steps.
      return res.json({
        id: result.execution.id,
        status: legacyAutomationStatusToJobStatus(result.execution.status),
        statusLegacy: result.execution.status,
        rerunOfExecutionId: result.execution.rerunOfExecutionId ?? null,
        initiatedBy: result.execution.initiatedBy ?? null,
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Retry failed'
      return res.status(500).json({ error: message })
    }
  })

  // A6-2 — resume a suspended execution (admin-gated v1; runs the remaining actions' real side
  // effects). The single-use resume_token (D5/D8) is in the body; the public/webhook surface is
  // DEFERRED until a real token-emitter + consumer exist (design D5). Mirrors retry's confirm + shape.
  router.post('/automation/resume', requireAdminRole(), async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { resumeToken?: unknown; confirmSideEffects?: unknown }
    const resumeToken = typeof body.resumeToken === 'string' ? body.resumeToken : ''
    if (!resumeToken) {
      return res.status(400).json({ error: 'resumeToken is required' })
    }
    // Resume runs the remaining actions' external side effects — require explicit confirmation.
    if (body.confirmSideEffects !== true) {
      return res.status(400).json({
        ok: false,
        error: { code: 'CONFIRM_SIDE_EFFECTS_REQUIRED', message: "confirmSideEffects must be true to resume (runs the remaining actions' side effects)" },
      })
    }

    const svc = getService(res)
    if (!svc) return undefined

    const initiatedBy = req.user?.id?.toString() ?? req.user?.sub?.toString() ?? req.user?.userId?.toString() ?? ''

    try {
      // AOI-13: the mirror fence runs inside, right after the suspension is loaded (an unknown token's answer).
      const result = await svc.resumeExecution(resumeToken, initiatedBy, runsSheetReadCheck(req), ...runScope(runsSessionOrgId(req)))
      if ('status' in result) {
        return res.status(result.status).json({ ok: false, error: { code: result.code, message: result.message } })
      }
      // Same as retry: serialize the PERSISTED (redacted) row, never the raw in-memory execution.
      const persisted = await safeGetPersistedExecution(svc, result.execution.id, req)
      if (persisted) {
        return res.json(toRunView(persisted, { includeSnapshot: true }))
      }
      return res.json({
        id: result.execution.id,
        status: legacyAutomationStatusToJobStatus(result.execution.status),
        statusLegacy: result.execution.status,
        initiatedBy: result.execution.initiatedBy ?? null,
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Resume failed'
      return res.status(500).json({ error: message })
    }
  })

  return router
}

async function safeListJobs(
  svc: AutomationService,
  executionId: string,
): Promise<ReturnType<typeof toWorkflowJobView>[] | undefined> {
  try {
    return await svc.jobs.listByExecution(executionId)
  } catch {
    return undefined
  }
}
