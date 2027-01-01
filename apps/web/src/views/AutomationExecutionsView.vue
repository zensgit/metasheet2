<template>
  <section class="automation-runs">
    <header class="automation-runs__header">
      <h1 class="automation-runs__title">{{ automationLabel('runs.title', isZh) }}</h1>
      <p class="automation-runs__subtitle">{{ automationLabel('runs.subtitle', isZh) }}</p>
    </header>

    <!-- Admin-only surface (backend is gated by requireAdminRole; this is the UX mirror) -->
    <div v-if="!isAdmin" class="automation-runs__denied" role="alert" data-denied="true">
      {{ automationLabel('runs.adminOnly', isZh) }}
    </div>

    <template v-else>
      <div class="automation-runs__toolbar">
        <select v-model="statusFilter" class="automation-runs__select" data-field="statusFilter">
          <option value="">{{ automationLabel('status.all', isZh) }}</option>
          <option v-for="s in STATUS_OPTIONS" :key="s" :value="s">{{ automationStatusLabel(s, isZh) }}</option>
        </select>
        <input
          v-model.trim="sheetFilter"
          class="automation-runs__input"
          data-field="sheetFilter"
          :placeholder="automationLabel('runs.sheetFilter', isZh)"
        />
        <button class="automation-runs__btn" type="button" data-action="refresh" @click="loadData">
          {{ automationLabel('log.refresh', isZh) }}
        </button>
      </div>

      <div v-if="loadError" class="automation-runs__error" role="alert" data-error="true">
        <span>{{ automationLabel('log.errorPrefix', isZh) }}</span>
        <span data-field="error-message">{{ loadError }}</span>
        <button class="automation-runs__btn" type="button" data-action="retry" @click="loadData">
          {{ automationLabel('log.retry', isZh) }}
        </button>
      </div>

      <EmptyState v-if="loading" :title="automationLabel('log.loading', isZh)" />
      <EmptyState
        v-else-if="!loadError && runs.length === 0"
        data-empty="true"
        :title="automationLabel('log.empty', isZh)"
      />

      <div
        v-for="run in runs"
        :key="run.id"
        class="automation-runs__item"
        :data-run-id="run.id"
        @click="toggleExpand(run.id)"
      >
        <div class="automation-runs__summary">
          <span class="automation-runs__time">{{ formatTime(run.triggeredAt) }}</span>
          <StatusTag domain="automationRun" :status="run.status" />
          <span class="automation-runs__rule" data-field="ruleName">
            <template v-if="run.ruleName && run.ruleName !== run.ruleId">{{ run.ruleName }}</template>
            <code v-else class="automation-runs__code" data-field="ruleId">{{ run.ruleId }}</code>
          </span>
          <span v-if="run.sheetId" class="automation-runs__sheet" data-field="sheetName">
            <template v-if="run.sheetName && run.sheetName !== run.sheetId">{{ run.sheetName }}</template>
            <code v-else class="automation-runs__code" data-field="sheetId">{{ run.sheetId }}</code>
          </span>
          <span class="automation-runs__trigger" data-field="triggeredBy">{{ run.triggeredBy }}</span>
          <span class="automation-runs__duration">{{ run.duration ?? '-' }}ms</span>
        </div>

        <div v-if="expandedId === run.id" class="automation-runs__detail" data-detail="true">
          <div v-if="detailLoading" class="automation-runs__empty">{{ automationLabel('runs.loadingDetail', isZh) }}</div>
          <template v-else-if="detail">
            <h2 class="automation-runs__detail-h">{{ automationLabel('runs.steps', isZh) }}</h2>
            <div
              v-for="step in detail.steps"
              :key="step.id"
              class="automation-runs__step"
              :class="{ 'automation-runs__step--branch-child': branchChildStep(step.stepKey) || parallelChildStep(step.stepKey) }"
            >
              <span class="automation-runs__step-key">{{ step.stepKey }}</span>
              <span v-if="snapshotBatchApproval(step)">{{ automationLabel('mergeApproval.short', isZh) }}</span>
              <span v-if="branchChildStep(step.stepKey)" class="automation-runs__branch-child" data-field="branch-child">
                ↳ {{ automationLabel('runs.branchStep', isZh) }} {{ branchChildStep(step.stepKey)?.branchKey }} · #{{ branchChildStep(step.stepKey)?.actionIndex }}
              </span>
              <span v-else-if="parallelChildStep(step.stepKey)" class="automation-runs__branch-child" data-field="parallel-child">
                ↳ {{ automationLabel('runs.parallelBranchStep', isZh) }} {{ parallelChildStep(step.stepKey)?.branchKey }} · #{{ parallelChildStep(step.stepKey)?.actionIndex }}
              </span>
              <StatusTag domain="automationRun" :status="step.status" size="sm" />
              <!-- A6-2: resume a suspended step (admin detail only; token used internally, never shown). -->
              <button
                v-if="step.status === 'suspended' && step.suspend?.resumeToken"
                class="automation-runs__btn automation-runs__btn--sm"
                type="button"
                data-action="resume"
                :disabled="resuming === step.id"
                @click.stop="resumeStep(step)"
              >{{ automationLabel('runs.resume', isZh) }}</button>
              <div v-if="stepErrorText(step)" class="automation-runs__step-error" data-field="step-error">
                {{ stepErrorText(step) }}
              </div>
              <div v-if="conditionBranchSelection(step)" class="automation-runs__branch-selection" data-field="branch-selection">
                <template v-if="conditionBranchSelection(step)?.key">{{ automationLabel('runs.selectedBranch', isZh) }} {{ conditionBranchSelection(step)?.label ? `${conditionBranchSelection(step)?.label} (${conditionBranchSelection(step)?.key})` : conditionBranchSelection(step)?.key }}</template>
                <template v-else>{{ automationLabel('runs.branchNoMatch', isZh) }}</template>
              </div>
              <div v-if="parallelBranchSummary(step)" class="automation-runs__branch-selection" data-field="parallel-summary">
                {{ automationLabel('runs.parallelJoinAll', isZh) }}
                <span v-for="branch in parallelBranchSummary(step)?.branches" :key="branch.key" class="automation-runs__parallel-branch" data-field="parallel-branch-status">
                  {{ branch.label ? `${branch.label} (${branch.key})` : branch.key }}: {{ automationStatusLabel(branch.status, isZh) }}
                </span>
              </div>
              <!-- 客户反馈 2026-09-24 #3 final review F1: a recognised values-free reason code (trigger record gone)
                   renders as a sentence and is dropped from the JSON line below. -->
              <div v-if="stepOutputView(step).reason" class="automation-runs__step-reason" data-field="step-reason">
                {{ stepOutputView(step).reason }}
              </div>
              <!-- R-69 1b-iii (I4 verifier F1): one values-free line per project unit, as in the rule's run log. -->
              <ul v-if="rijStepView(step)?.units.length" class="automation-runs__step-units" data-field="step-units">
                <li
                  v-for="(unit, unitIdx) in rijStepView(step)?.units ?? []"
                  :key="unitIdx"
                  data-field="step-unit"
                >{{ unit.projectNo ? `${unit.projectNo}: ` : '' }}{{ unit.text }}{{ unit.counts ? ` · ${unit.counts}` : '' }}</li>
              </ul>
              <div v-if="stepOutputView(step).output !== undefined && stepOutputView(step).output !== null && !conditionBranchSelection(step) && !parallelBranchSummary(step)" class="automation-runs__step-output" data-field="step-output">
                {{ summarizeStepOutput(stepOutputView(step).output) }}
              </div>
            </div>

            <!-- A6-2: resume failures map the discriminated code to an INLINE message (never a generic toast). -->
            <div v-if="resumeError" class="automation-runs__step-error" data-field="resume-error" role="alert">{{ resumeError }}</div>

            <!--
              P3-4: whole-EXECUTION re-run (distinct from per-step Resume above), state-gated on the
              SAME status the backend's retryExecution() enforces (failed/skipped only). TWO admin
              gates are in force here and BOTH are load-bearing: the outer `<template v-else>` wrapper
              (nothing below it renders for a non-admin) and the `isAdmin &&` conjunct on this block.
              Round-2 B2 replaced the previous claim that the conjunct is "observably a no-op" — that
              was only true while the wrapper held; the gate spec now removes BOTH in one mutation and
              reddens, so neither may be dropped as redundant.

              Round-2 B1: rows the backend REFUSES using data this view has already loaded render the
              button DISABLED with the refusal reason (rerunBlockedReasonKey) instead of sending a
              request that is deterministically 409'd.
            -->
            <div v-if="isAdmin && canRerunExecution(run)" class="automation-runs__rerun" data-field="rerun-panel">
              <button
                class="automation-runs__btn automation-runs__btn--rerun"
                type="button"
                data-action="rerun"
                :disabled="rerunning === run.id || rerunBlockedReason(run) !== null"
                :title="rerunBlockedReason(run) ?? undefined"
                :aria-describedby="rerunBlockedReason(run) ? `rerun-blocked-${run.id}` : undefined"
                @click.stop="rerunExecution(run)"
              >{{ automationLabel('runs.rerun', isZh) }}</button>
              <!--
                The reason is a VISIBLE sibling, not only the button's `title`: a disabled button is
                dropped from the accessibility tree by some assistive tech, which would hide a
                title-only reason from exactly the readers who need it. `aria-describedby` points at
                this span for the tech that does expose it.
              -->
              <span
                v-if="rerunBlockedReason(run)"
                :id="`rerun-blocked-${run.id}`"
                class="automation-runs__rerun-blocked"
                data-field="rerun-blocked-reason"
                role="note"
              >{{ rerunBlockedReason(run) }}</span>
              <span
                v-if="rerunTargetId === run.id && rerunSuccessId !== null"
                class="automation-runs__rerun-success"
                data-field="rerun-success"
              >{{ automationLabel('runs.rerunSuccessPrefix', isZh) }} {{ rerunSuccessId }}</span>
              <span
                v-else-if="rerunTargetId === run.id && rerunSuccessGeneric"
                class="automation-runs__rerun-success"
                data-field="rerun-success"
              >{{ automationLabel('runs.rerunSuccessGeneric', isZh) }}</span>
            </div>
            <div
              v-if="rerunTargetId === run.id && rerunError"
              class="automation-runs__step-error"
              data-field="rerun-error"
              role="alert"
            >{{ rerunError }}</div>

            <h2 class="automation-runs__detail-h">{{ automationLabel('runs.triggerEvent', isZh) }}</h2>
            <pre class="automation-runs__json" data-field="trigger-event">{{ jsonView(detail.triggerEvent) }}</pre>
            <h2 class="automation-runs__detail-h">{{ automationLabel('runs.ruleSnapshot', isZh) }}</h2>
            <pre class="automation-runs__json" data-field="rule-snapshot">{{ jsonView(ruleSnapshotForDisplay(detail.ruleSnapshot)) }}</pre>
          </template>
        </div>
      </div>
    </template>
  </section>
</template>

<script setup lang="ts">
import { onUnmounted, ref, watch } from 'vue'
import { ElMessageBox } from 'element-plus'
import { useLocale } from '../composables/useLocale'
import { useAuth } from '../composables/useAuth'
import { getAuthPrincipalKey, onAuthPrincipalChange } from '../composables/authPrincipal'
import { authHeaders } from '../utils/api'
import { multitableClient, type MultitableApiClient } from '../multitable/api/client'
import type { AutomationActionType, AutomationRunView, AutomationRunStepView, WorkflowJobStatus } from '../multitable/types'
import {
  automationActionTypeLabel, automationBatchStepText, automationLabel, automationStatusLabel,
  automationStepErrorText, automationStepOutputView, batchReasonLabel,
  type AutomationLabelKey, type AutomationStepOutputView,
} from '../multitable/utils/meta-automation-labels'
import { isMergedApproval } from '../multitable/automationFlowView'
import { mergeRefusalText } from '../multitable/automationMergeRefusals'
import { redactString, redactValue, summarizeStepError, summarizeStepOutput } from '../multitable/utils/automation-log-redact'
import { formatBusinessTimestamp } from '../multitable/utils/business-timezone'
import { CALL_CONNECTION_ACTION_TYPE, callConnectionStepText, isConnectionStepType, looksLikeCallConnectionOutput } from '../multitable/callConnectionStepView'
import { conditionBranchStepErrorText } from '../multitable/conditionBranchStepView'
import { RUN_INTEGRATION_JOB_ACTION_TYPE, runIntegrationJobStepView, type RunIntegrationJobStepView } from '../multitable/runIntegrationJobAuthoring'
import StatusTag from '../components/status/StatusTag.vue'
import EmptyState from '../components/status/EmptyState.vue'

const props = defineProps<{ client?: MultitableApiClient }>()
const client = props.client ?? multitableClient

const { isZh } = useLocale()
const auth = useAuth()
const isAdmin = auth.hasAdminAccess()

// Statuses a stored run can currently carry (legacy 4-state mapped to C1). The other
// C1 states (queued/suspended/rejected/errored) only appear once the convergence
// engine lands — the A2 API returns empty for them, so they are omitted from the UI.
const STATUS_OPTIONS: WorkflowJobStatus[] = ['resolved', 'failed', 'skipped', 'running']

const runs = ref<AutomationRunView[]>([])
const loading = ref(false)
const loadError = ref<string | null>(null)
const statusFilter = ref('')
const sheetFilter = ref('')
const expandedId = ref<string | null>(null)
const SERVER_STAMP_MARKER = '[server-stamped]'
const detail = ref<AutomationRunView | null>(null)
const detailLoading = ref(false)
const resuming = ref<string | null>(null)
const resumeError = ref<string | null>(null)

// P3-4: whole-execution re-run state. `rerunTargetId` scopes success/error display to the run
// that was actually re-run (only one row can be expanded at a time, but this stays explicit
// rather than relying on that coincidence).
const rerunning = ref<string | null>(null)
const rerunTargetId = ref<string | null>(null)
const rerunSuccessId = ref<string | null>(null)
const rerunSuccessGeneric = ref(false)
const rerunError = ref<string | null>(null)
let detailRequestScope = ''
let detailRequestGeneration = 0
let rerunGeneration = 0
let disposed = false
const invalidateRerun = () => { rerunGeneration += 1 }
const unsubscribeRerun = onAuthPrincipalChange(invalidateRerun)
watch([expandedId, detail], invalidateRerun, { flush: 'sync' })
onUnmounted(() => {
  disposed = true
  invalidateRerun()
  unsubscribeRerun()
})

// Equality only, never logged or used as authorization. Includes the actual token (and its org
// claims), effective tenant header and explicit session epoch from the shared auth resolvers.
function executionRequestScope(): string | null {
  try {
    return JSON.stringify([getAuthPrincipalKey(), authHeaders()])
  } catch {
    // An explicit session-org transition is unreadable, not an empty scope.
    return null
  }
}

// A6-3-2b/A6-3-4 (read-only): surface branch lineage from the persisted C1 jobs.
// Parent step's result carries { selectedBranchKey, matched }; nested branch-action jobs use a
// `${stepIndex}.branch.${key}.${i}` stepKey. parallel_branch uses the same shape with
// `${stepIndex}.parallel.${key}.${i}` and a parent result containing branchStatuses.
// Pure readers over the existing run-view shape.
function conditionBranchSelection(step: AutomationRunStepView): { key: string; label: string; matched: boolean } | null {
  const r = step.result
  if (r && typeof r === 'object' && !Array.isArray(r) && 'selectedBranchKey' in r) {
    const rec = r as Record<string, unknown>
    return {
      key: typeof rec.selectedBranchKey === 'string' ? rec.selectedBranchKey : '',
      label: typeof rec.selectedBranchLabel === 'string' ? rec.selectedBranchLabel : '',
      matched: Boolean(rec.matched),
    }
  }
  return null
}
function stepOutputView(step: AutomationRunStepView): AutomationStepOutputView {
  // The admin API returns the original collection result. Only the rule log adds live batch results.
  const type = snapshotActionType(step)
  if (type === 'start_approval' || type === 'send_dingtalk_group_message') {
    const text = automationBatchStepText(step.result, isZh.value, type)
    if (text) return { reason: text, output: null }
  }
  // R-69 1b-iii (I4 verifier F1): run_integration_job reads as a values-free sentence, exactly as in the rule's
  // run log; its output JSON is never rendered raw (each unit's scopeKey carries the tenant id).
  if (isRunIntegrationJobStep(step)) return { reason: rijStepView(step)?.text ?? null, output: null }
  if (isCallConnectionStep(step)) return { reason: callConnectionStepText(step.result, isZh.value), output: null }
  return automationStepOutputView(step.result, isZh.value)
}
// 客户反馈 2026-10-21 item 1 follow-up: same step-error text as the rule's run log (no raw user ids from legacy
// DingTalk errors; zh shows the count sentence alone).
function stepErrorText(step: AutomationRunStepView): string {
  if (step.error && (snapshotBatchApproval(step) || snapshotActionType(step) === 'send_dingtalk_group_message')) {
    const reason = batchReasonLabel(step.error, isZh.value) ?? mergeRefusalText(step.error, isZh.value)
    if (reason) return reason
  }
  // R-69 1b-iii: the executor's error line repeats the outcome/reason codes in English; the sentence says it.
  if (rijStepView(step) || (isCallConnectionStep(step) && callConnectionStepText(step.result, isZh.value))) return ''
  if (isConditionBranchStep(step)) {
    // Its steps are rows of their own here, and only when their records can be read, so the reason stays on this one too.
    const text = conditionBranchStepErrorText(step.error, null, isZh.value)
    if (text !== null) return summarizeStepError(text)
  }
  return summarizeStepError(automationStepErrorText(step.error, step.result, isZh.value))
}
function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}
/**
 * A run step carries no actionType (the runs API projects it away), so the step is classified by the rule snapshot:
 * run_integration_job is top-level only (not branch-authorable), and a top-level step's key is its action index.
 * Fail-closed floor when the snapshot is missing or malformed: only the executor's run_integration_job output carries
 * a `units` array (automation-executor.ts aggregateRunIntegrationJobUnits), so a result with one is treated the same.
 */
function isRunIntegrationJobStep(step: AutomationRunStepView): boolean {
  return snapshotActionType(step) === RUN_INTEGRATION_JOB_ACTION_TYPE || Array.isArray(asRecord(step.result)?.units)
}
function snapshotAction(step: AutomationRunStepView) {
  if (!/^\d+$/.test(step.stepKey)) return undefined
  const actions = asRecord(detail.value?.ruleSnapshot)?.actions
  return Array.isArray(actions) ? asRecord(actions[Number(step.stepKey)]) : undefined
}
function snapshotActionType(step: AutomationRunStepView): unknown {
  return snapshotAction(step)?.type
}
function snapshotBatchApproval(step: AutomationRunStepView): boolean {
  const action = snapshotAction(step)
  return typeof action?.type === 'string' && isMergedApproval(action.type, asRecord(action.config) ?? {})
}
/** iPaaS S3-b2: also top-level only, with the same floor for a missing snapshot. */
function isCallConnectionStep(step: AutomationRunStepView): boolean {
  return isConnectionStepType(snapshotActionType(step)) || looksLikeCallConnectionOutput(step.result)
}
function isConditionBranchStep(step: AutomationRunStepView): boolean {
  return snapshotActionType(step) === 'condition_branch' || conditionBranchSelection(step) !== null
}
function rijStepView(step: AutomationRunStepView): RunIntegrationJobStepView | null {
  if (!isRunIntegrationJobStep(step)) return null
  return runIntegrationJobStepView(step.result, isZh.value)
}
/**
 * Mask server-stamped bindings and batch approval pins on a display copy only.
 */
function ruleSnapshotForDisplay(snapshot: unknown): unknown {
  const rule = asRecord(snapshot)
  return rule && Array.isArray(rule.actions) ? { ...rule, actions: rule.actions.map(actionForDisplay) } : snapshot
}
function actionForDisplay(entry: unknown): unknown {
  const action = asRecord(entry)
  const config = asRecord(action?.config)
  if (!action || !config) return entry
  const shown = { ...config }
  const bound = action.type === RUN_INTEGRATION_JOB_ACTION_TYPE || action.type === CALL_CONNECTION_ACTION_TYPE
  if (bound && 'binding' in shown) shown.binding = SERVER_STAMP_MARKER
  if (action.type === 'start_approval' && 'batchApprovalPin' in shown) shown.batchApprovalPin = SERVER_STAMP_MARKER
  if (Array.isArray(shown.branches)) shown.branches = shown.branches.map(branchForDisplay)
  if ('defaultBranch' in shown) shown.defaultBranch = branchForDisplay(shown.defaultBranch)
  return { ...action, config: shown }
}
function branchForDisplay(entry: unknown): unknown {
  const branch = asRecord(entry)
  return branch && Array.isArray(branch.actions) ? { ...branch, actions: branch.actions.map(actionForDisplay) } : entry
}
function branchChildStep(stepKey: string): { branchKey: string; actionIndex: string } | null {
  const m = /\.branch\.([A-Za-z0-9_-]+)\.(\d+)$/.exec(stepKey)
  return m ? { branchKey: m[1], actionIndex: m[2] } : null
}
function parallelChildStep(stepKey: string): { branchKey: string; actionIndex: string } | null {
  const m = /\.parallel\.([A-Za-z0-9_-]+)\.(\d+)$/.exec(stepKey)
  return m ? { branchKey: m[1], actionIndex: m[2] } : null
}
function parallelBranchSummary(step: AutomationRunStepView): { branches: Array<{ key: string; label: string; status: WorkflowJobStatus }> } | null {
  const r = step.result
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null
  const rec = r as Record<string, unknown>
  if (rec.joinMode !== 'all' || !rec.branchStatuses || typeof rec.branchStatuses !== 'object' || Array.isArray(rec.branchStatuses)) return null
  const labels = rec.branchLabels && typeof rec.branchLabels === 'object' && !Array.isArray(rec.branchLabels)
    ? rec.branchLabels as Record<string, unknown>
    : {}
  const branches = Object.entries(rec.branchStatuses as Record<string, unknown>)
    .map(([key, status]) => ({
      key,
      label: typeof labels[key] === 'string' ? labels[key] : '',
      status: (typeof status === 'string' ? status : 'running') as WorkflowJobStatus,
    }))
  return { branches }
}

async function loadData() {
  loading.value = true
  loadError.value = null
  expandedId.value = null
  detail.value = null
  try {
    runs.value = await client.listAutomationRuns({
      status: statusFilter.value || undefined,
      sheetId: sheetFilter.value || undefined,
      limit: 100,
    })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    loadError.value = redactString(message) || automationLabel('error.unknown', isZh.value)
    runs.value = []
  } finally {
    loading.value = false
  }
}

async function toggleExpand(id: string) {
  const requestGeneration = ++detailRequestGeneration
  resumeError.value = null
  rerunError.value = null
  rerunSuccessId.value = null
  rerunSuccessGeneric.value = false
  rerunTargetId.value = null
  if (expandedId.value === id) {
    expandedId.value = null
    detail.value = null
    return
  }
  expandedId.value = id
  detail.value = null
  detailLoading.value = true
  const requestScope = executionRequestScope()
  const generation = rerunGeneration
  let run: AutomationRunView | null = null
  try {
    run = await client.getAutomationRun(id)
  } catch {
    run = null
  }
  // Drop a STALE response: if a newer row was expanded while this fetch was in
  // flight, expandedId has moved on — that newer flow owns the state, so this
  // (older) response must not paint its detail under the wrong row.
  if (expandedId.value !== id || requestGeneration !== detailRequestGeneration) return
  if (disposed) return
  if (requestScope === null || generation !== rerunGeneration || requestScope !== executionRequestScope()) {
    expandedId.value = null
    detailLoading.value = false
    return
  }
  if (run) {
    detailRequestScope = requestScope
    detail.value = run
  } else {
    expandedId.value = null // detail failed for the still-current row → collapse
  }
  detailLoading.value = false
}

const RESUME_ERROR_LABELS: Record<string, AutomationLabelKey> = {
  NOT_FOUND: 'runs.resumeError.notFound',
  ALREADY_RESUMED: 'runs.resumeError.alreadyResumed',
  RULE_CHANGED: 'runs.resumeError.ruleChanged',
  RULE_MISSING_OR_DISABLED: 'runs.resumeError.ruleMissingOrDisabled',
  RECORD_GONE: 'runs.resumeError.recordGone',
  // #5803: 409 from resumeExecution() when the rule's sheet is soft-deleted. The token is NOT claimed, so
  // the same resume works once the sheet is restored. Without this entry a zh session saw the raw English.
  SHEET_DELETED: 'runs.resumeError.sheetDeleted',
  // 409 from resumeExecution() when the suspended execution record (read before the token claim) is gone.
  EXECUTION_GONE: 'runs.resumeError.executionGone',
  // 409 from resumeExecution() when the stored resume cursor is structurally invalid or does not match the
  // current branch position; resuming would risk continuing the wrong step, so it fails closed instead.
  SUSPENSION_CURSOR_INVALID: 'runs.resumeError.suspensionCursorInvalid',
}

/** Map the resume endpoint's discriminated code → an inline localized message (never a generic toast). */
function mapResumeError(err: unknown): string {
  const code = (err as { code?: string })?.code
  if (code && RESUME_ERROR_LABELS[code]) return automationLabel(RESUME_ERROR_LABELS[code], isZh.value)
  const msg = err instanceof Error ? err.message : String(err)
  return redactString(msg) || automationLabel('runs.resumeError.generic', isZh.value)
}

// UF-8: ElMessageBox.confirm replaces window.confirm (design-lock §3.6).
async function confirmResumeStep(): Promise<boolean> {
  try {
    await ElMessageBox.confirm(
      automationLabel('runs.resumeConfirm', isZh.value),
      automationLabel('runs.resumeConfirmTitle', isZh.value),
      { type: 'warning', confirmButtonText: automationLabel('runs.resume', isZh.value), cancelButtonText: automationLabel('editor.cancel', isZh.value) },
    )
    return true
  } catch {
    return false
  }
}

/**
 * A6-2: resume a suspended step. Confirm-gated (the remaining actions re-run, with possible external
 * side effects — same mental model as A5 retry's confirmSideEffects). The token is used internally and
 * never displayed. On success the run detail reloads in place; on failure the code maps to INLINE error.
 */
async function resumeStep(step: AutomationRunStepView) {
  if (resuming.value || !step.suspend?.resumeToken) return
  if (!(await confirmResumeStep())) return
  const runId = expandedId.value
  resumeError.value = null
  resuming.value = step.id
  try {
    await client.resumeAutomation(step.suspend.resumeToken)
    if (runId && expandedId.value === runId) {
      const refreshed = await client.getAutomationRun(runId).catch(() => null)
      if (expandedId.value === runId && refreshed) detail.value = refreshed
    }
  } catch (err) {
    resumeError.value = mapResumeError(err)
  } finally {
    resuming.value = null
  }
}

// P3-4 — whole-execution re-run (A5 `POST /automation-executions/:id/retry`, mirrored from
// packages/core-backend/src/multitable/automation-service.ts retryExecution()). CONFIRM_SIDE_EFFECTS_REQUIRED
// is deliberately NOT mapped here: this client always sends confirmSideEffects:true, so that code
// firing means the request stopped sending it — let it fall through to the raw message instead of
// dressing up a real defect as a normal rejection reason.
const RERUN_ERROR_LABELS: Record<string, AutomationLabelKey> = {
  NOT_FOUND: 'runs.rerunError.notFound',
  NOT_RETRYABLE: 'runs.rerunError.notRetryable',
  TEST_RUN_NOT_RETRYABLE: 'runs.rerunError.testRunNotRetryable',
  MISSING_TRIGGER_EVENT: 'runs.rerunError.missingTriggerEvent',
  RETRY_WINDOW_EXPIRED: 'runs.rerunError.retryWindowExpired',
  START_APPROVAL_ALREADY_CREATED: 'runs.rerunError.approvalAlreadyCreated',
  RULE_MISSING_OR_DISABLED: 'runs.rerunError.ruleMissingOrDisabled',
  RULE_CHANGED: 'runs.rerunError.ruleChanged',
  RETRY_LEDGER_EVIDENCE_MISSING: 'runs.rerunError.ledgerEvidenceMissing',
  // #5803: item 11 of the enumeration below.
  SHEET_DELETED: 'runs.rerunError.sheetDeleted',
  // 客户反馈 2026-09-24 #3 final review F2: item 4 of the enumeration below (normally mirrored, never sent).
  TARGET_RECORD_MISSING_NOT_RETRYABLE: 'runs.rerunError.targetRecordMissing',
  // R-69 I6d r7 (R1 / R2): items 12-15 of the enumeration below — an integration execution whose run-time gates
  // no longer hold, or a re-running admin without the authority in the rule's tenant.
  INTEGRATION_RUN_EVENT_DISABLED: 'runs.rerunError.integrationRunEventDisabled',
  INTEGRATION_RUN_FINISHED_RETRY_CREATOR_UNAUTHORIZED: 'runs.rerunError.integrationRunFinishedCreatorUnauthorized',
  INTEGRATION_RUN_FINISHED_RETRY_UNAUTHORIZED: 'runs.rerunError.integrationRunFinishedRetryUnauthorized',
  RUN_INTEGRATION_JOB_RETRY_UNAUTHORIZED: 'runs.rerunError.runIntegrationJobRetryUnauthorized',
  // iPaaS S3-a1: items 16-19 of the enumeration below.
  CALL_CONNECTION_DISABLED: 'runs.rerunError.callConnectionDisabled',
  CALL_CONNECTION_SCHEDULE_DISABLED: 'runs.rerunError.callConnectionScheduleDisabled',
  CALL_CONNECTION_USER_UNAUTHORIZED: 'runs.rerunError.callConnectionUserUnauthorized',
  CALL_CONNECTION_RULE_NOT_RUNNABLE: 'runs.rerunError.callConnectionRuleNotRunnable',
  // Round-2 B5 — the route guard's 403 body is `{ error: 'AccessDenied', code: 'ADMIN_REQUIRED',
  // message: '<English>' }` (routes/automation.ts:793 requireAdminRole). The SHARED normalizer
  // (multitable/api/client.ts normalizeApiErrorPayload) only reads a top-level `code` when `error`
  // is an OBJECT; for the string-`error` shape it keys the thrown error as `AccessDenied` and drops
  // `ADMIN_REQUIRED`, so without this entry the raw English server string renders in a zh session.
  // Both keys are mapped: `AccessDenied` is what the client actually throws today, `ADMIN_REQUIRED`
  // is the code the backend documents. Widening the shared normalizer instead would change
  // `error.code` for EVERY endpoint returning `{error:'<string>', code:'<X>'}` — an unbounded
  // caller set for a one-button slice; that is the right long-term home, not this change.
  AccessDenied: 'runs.rerunError.adminRequired',
  ADMIN_REQUIRED: 'runs.rerunError.adminRequired',
}

/** Map the retry endpoint's discriminated code → an inline localized message (never a generic toast). */
function mapRerunError(err: unknown): string {
  const code = (err as { code?: string })?.code
  if (code && RERUN_ERROR_LABELS[code]) return automationLabel(RERUN_ERROR_LABELS[code], isZh.value)
  const msg = err instanceof Error ? err.message : String(err)
  return redactString(msg) || automationLabel('runs.rerunError.generic', isZh.value)
}

/**
 * COMPLETE enumeration of the refusals `retryExecution()` can return
 * (packages/core-backend/src/multitable/automation-service.ts), and which of them this view can
 * predict from data it has ALREADY loaded. Nothing here guesses at state the client cannot see.
 * The SET of codes (not the `:NNNN` line references, which predate later edits to automation-service.ts;
 * search by code) is pinned against retryExecution() by
 * packages/core-backend/tests/unit/automation-retry-resume-refusal-codes-web-parity.test.ts.
 *
 *  PREDICTABLE (mirrored below — never sent):
 *   1. 409 NOT_RETRYABLE            automation-service.ts:2723-2729 — status ∉ {failed, skipped}.
 *      Mirrored by `canRerunExecution` on the list row's `status`; the C1 `status` field is
 *      identity-mapped to the legacy status for exactly those two values
 *      (routes/automation.ts toRunView + workflow-job-contract.ts legacyAutomationStatusToJobStatus),
 *      so the mirror is neither wider nor narrower. → the button is NOT RENDERED (see below).
 *   2. 409 TEST_RUN_NOT_RETRYABLE   automation-service.ts:2733-2739 — `triggeredBy === 'manual_test'`.
 *      The list row carries the same field (routes/automation.ts:139 `triggeredBy:
 *      execution.triggeredBy`) and renders it as `data-field="triggeredBy"`; the value is stamped
 *      server-side (automation-executor.ts:1599 from `_triggeredBy`, set by testRun at
 *      automation-service.ts:3774). → button DISABLED + reason.
 *   3. 409 MISSING_TRIGGER_EVENT    automation-service.ts:2740-2743, predicate at :903-908 — the
 *      stored trigger event must be a NON-EMPTY, non-array plain object. The detail GET serializes
 *      the SAME persisted object the retry guard reads (`svc.logs.getById` → toRunView
 *      `triggerEvent: execution.triggerEvent ?? null`, routes/automation.ts:152), so
 *      `hasUsableStoredTriggerEvent` below restates the same predicate. Claim scope: the mirror is
 *      asserted equal to :903 for the values the spec exercises — null, `[]`, `{}`, a populated
 *      event, and a record-less `{ _triggeredBy: 'schedule' }` — not proven equivalent over all
 *      inputs. It fails CLOSED on `undefined`/absent, which the current detail path cannot produce.
 *      → button DISABLED + reason.
 *   4. 409 TARGET_RECORD_MISSING_NOT_RETRYABLE  客户反馈 2026-09-24 #3 final review F2,
 *      `isTargetRecordMissingSkippedExecution` (multitable/automation-retry-eligibility.ts) — the run is
 *      `skipped` and EVERY step was skipped with the values-free `reason: 'target_record_missing'` (a
 *      record.deleted rule acting on its own, already-gone, trigger record): a retry can only skip again.
 *      The detail GET carries each step's `output` as the step view's `result` (routes/automation.ts
 *      toWorkflowJobView, and the persisted-jobs path stores the same redacted output), so
 *      `isTargetRecordMissingSkippedRun` below restates the predicate over the loaded detail. → button
 *      DISABLED + reason.
 *
 *  NOT PREDICTABLE (still sent; the server's refusal is surfaced verbatim-by-code via mapRerunError):
 *   5. 404 NOT_FOUND                     :2721 — the row can be deleted between list and click.
 *   6. 409 RETRY_WINDOW_EXPIRED          :2748-2753 — measured on the LINEAGE ROOT's triggeredAt
 *      (a row this view may never have loaded) against a backend-only window
 *      (multitable/automation-retry-eligibility.ts:111, not imported by apps/web).
 *   7. 409 START_APPROVAL_ALREADY_CREATED :2757-2760 — approval-bridge query over the lineage.
 *   8. 409 RULE_MISSING_OR_DISABLED      :2764-2765 — CURRENT rule state; the run only carries a
 *      historical snapshot.
 *   9. 409 RULE_CHANGED                  :2775-2781 — fingerprint of the CURRENT rule vs the one
 *      stored at run time; the stored fingerprint is not on the run view at all.
 *  10. 409 RETRY_LEDGER_EVIDENCE_MISSING :2790-2795 — retry-ledger evidence query.
 *  11. 409 SHEET_DELETED                 #5803, `ruleSheetLive` in retryExecution (code
 *      `SHEET_DELETED_CODE`) — the rule's sheet is soft-deleted. Sheet state is not on the run
 *      view, and the sheet can be deleted between list and click. Nothing runs or is recorded and the
 *      first-retry marker is not spent, so the same re-run works once the sheet is restored.
 *  12. 409 INTEGRATION_RUN_EVENT_DISABLED  R-69 I6d r7, R1 — an integration.run_finished execution while
 *      INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED is not 'true' (a deployment switch, not on the run view).
 *  13. 409 INTEGRATION_RUN_FINISHED_RETRY_CREATOR_UNAUTHORIZED  R1 — the rule's binding no longer names its
 *      creator and the run's tenant, or the creator lost the integration read authority (a live server read).
 *  14. 409 INTEGRATION_RUN_FINISHED_RETRY_UNAUTHORIZED  R1 — the re-running admin lacks the integration read
 *      authority in the rule's tenant (a live server read; `isAdmin` says nothing about a tenant).
 *  15. 409 RUN_INTEGRATION_JOB_RETRY_UNAUTHORIZED  R2 — the re-running admin lacks the job authority in the
 *      rule's tenant, or it could not be checked (a live server read).
 *  16. 409 CALL_CONNECTION_DISABLED  iPaaS S3-a1 — the rule calls a connection while
 *      INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED is not 'true' (a deployment switch, not on the run view).
 *  17. 409 CALL_CONNECTION_USER_UNAUTHORIZED  S3-a1 — the re-running admin may not use one of the rule's connection
 *      operations in the rule's tenant, or it could not be checked (a live server read).
 *  18. 409 CALL_CONNECTION_SCHEDULE_DISABLED  the rule calls a connection while
 *      INTEGRATION_AUTOMATION_CALL_CONNECTION_SCHEDULE_ENABLED is not 'true' (a deployment switch, not on the run view).
 *  19. 409 CALL_CONNECTION_RULE_NOT_RUNNABLE  the rule reads or converts inside a branch and a step option it uses
 *      is switched off, or its sheet no longer qualifies (deployment state, not on the run view).
 *      12-19: nothing runs or is recorded and the first-retry marker is not spent.
 *  (400 CONFIRM_SIDE_EFFECTS_REQUIRED is not a row property — this client always sends the flag;
 *   403 ADMIN_REQUIRED is mirrored by `isAdmin`, an approximation — see the B4 disclosure.)
 */
function canRerunExecution(run: AutomationRunView): boolean {
  return run.status === 'failed' || run.status === 'skipped'
}

/** Byte-faithful mirror of automation-service.ts:903 `isRetryableStoredTriggerEvent`. */
function hasUsableStoredTriggerEvent(value: unknown): boolean {
  return typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && Object.keys(value as Record<string, unknown>).length > 0
}

/**
 * Class 4 above — mirror of automation-retry-eligibility.ts `isTargetRecordMissingSkippedExecution` over the
 * loaded detail: status `skipped`, at least one step, and every step `skipped` with a plain-object result
 * whose `reason` is the values-free `target_record_missing`. Never wider than the backend: a skipped run with
 * any other skip reason, or a failed run containing such a step, stays enabled.
 */
function isTargetRecordMissingSkippedRun(run: AutomationRunView): boolean {
  if (run.status !== 'skipped') return false
  const steps = detail.value?.id === run.id ? detail.value.steps ?? [] : []
  return steps.length > 0 && steps.every((step) => (
    step.status === 'skipped'
    && typeof step.result === 'object'
    && step.result !== null
    && !Array.isArray(step.result)
    && (step.result as Record<string, unknown>).reason === 'target_record_missing'
  ))
}

/**
 * Round-2 B1 — the refusal this row would deterministically get, or null when the request is worth
 * sending. Only classes 2, 3 and 4 above; `detail` is always THIS run's detail where the button
 * renders (toggleExpand nulls it before each fetch and drops stale responses).
 */
function rerunBlockedReasonKey(run: AutomationRunView): AutomationLabelKey | null {
  if (run.triggeredBy === 'manual_test') return 'runs.rerunError.testRunNotRetryable'
  if (!hasUsableStoredTriggerEvent(detail.value?.triggerEvent)) return 'runs.rerunError.missingTriggerEvent'
  if (isTargetRecordMissingSkippedRun(run)) return 'runs.rerunError.targetRecordMissing'
  return null
}

function rerunBlockedReason(run: AutomationRunView): string | null {
  const key = rerunBlockedReasonKey(run)
  return key ? automationLabel(key, isZh.value) : null
}

// Exhaustive over the current leaf vocabulary; a new action must acquire an explicit preview policy.
const RERUN_LEAF_TYPES: Record<Exclude<AutomationActionType, 'condition_branch' | 'parallel_branch'>, true> = {
  update_record: true, create_record: true, send_webhook: true, send_notification: true,
  start_approval: true, send_email: true, send_dingtalk_group_message: true,
  send_dingtalk_person_message: true, send_dingtalk_approval_card: true, delete_record: true,
  lock_record: true, wait_for_callback: true, write_approval_form_values: true, call_connection: true,
  transform_records: true,
  // R-69 1b-iii: a top-level leaf; a re-run lists it like any other action (it re-runs the dry run only).
  run_integration_job: true,
  notify: true, update_field: true,
}

/** Enumerate all possible action kinds, including unselected branches, or refuse the whole list. */
type RerunConsequences = { state: 'enumerated'; labels: string[] } | { state: 'unknown' }

function rerunConsequences(): RerunConsequences {
  const snapshot = detail.value?.ruleSnapshot
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return { state: 'unknown' }
  const actions = (snapshot as Record<string, unknown>).actions
  if (!Array.isArray(actions) || actions.length === 0) return { state: 'unknown' }
  const kinds = new Set<string>()
  function visit(value: unknown, parent?: 'condition_branch' | 'parallel_branch'): boolean {
    if (!Array.isArray(value)) return false
    for (const action of value) {
      if (!action || typeof action !== 'object' || Array.isArray(action)) return false
      const type = action.type
      if (typeof type !== 'string') return false
      if (type === 'condition_branch' || type === 'parallel_branch') {
        // The executor supports only top-level containers with leaf children. This also bounds
        // traversal of malformed/deep/cyclic snapshots without inventing a nested-DAG contract.
        if (parent) return false
        const config = action.config
        if (!config || typeof config !== 'object' || Array.isArray(config)) return false
        if (!Array.isArray(config.branches) || config.branches.length === 0) return false
        if (type === 'parallel_branch' && (config.joinMode !== 'all' || config.branches.length > 10)) return false
        const branches = [...config.branches]
        if (type === 'condition_branch' && config.defaultBranch != null) branches.push(config.defaultBranch)
        const keys = new Set<string>()
        let childCount = 0
        for (const branch of branches) {
          if (!branch || typeof branch !== 'object' || Array.isArray(branch)) return false
          if (typeof branch.key !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(branch.key) || keys.has(branch.key)) return false
          keys.add(branch.key)
          const childActions = branch.actions ?? []
          if (!Array.isArray(childActions)) return false
          childCount += childActions.length
          if (type === 'parallel_branch' && (childActions.length === 0 || childCount > 20)) return false
          if (!visit(childActions, type)) return false
        }
      } else {
        if (!Object.prototype.hasOwnProperty.call(RERUN_LEAF_TYPES, type)) return false
        if (parent === 'condition_branch' && type === 'start_approval') return false
        if (parent === 'parallel_branch' && type !== 'update_record' && type !== 'send_notification') return false
      }
      kinds.add(isMergedApproval(type, asRecord(action.config) ?? {})
        ? automationLabel('mergeApproval.short', isZh.value)
        : automationActionTypeLabel(type, isZh.value))
    }
    return true
  }
  return visit(actions) ? { state: 'enumerated', labels: [...kinds] } : { state: 'unknown' }
}

// UF-8: ElMessageBox.confirm replaces window.confirm (design-lock §3.6). Enumerates the
// consequences from data already on the row (rule/sheet) + the loaded detail (action kinds) —
// req (2): the operator sees what will run again before confirming, not just a generic warning.
async function confirmRerunExecution(run: AutomationRunView, isCurrent: () => boolean): Promise<boolean> {
  const ruleName = run.ruleName || run.ruleId
  const sheetName = run.sheetName || run.sheetId || automationLabel('runs.rerunConfirmNoSheet', isZh.value)
  const consequences = rerunConsequences()
  const kindsText = consequences.state === 'enumerated'
    ? consequences.labels.join(', ')
    : automationLabel('runs.rerunConfirmUnknownActions', isZh.value)
  const message = [
    `${automationLabel('runs.rerunConfirmRuleLabel', isZh.value)} ${ruleName}`,
    `${automationLabel('runs.rerunConfirmSheetLabel', isZh.value)} ${sheetName}`,
    `${automationLabel('runs.rerunConfirmActionsLabel', isZh.value)} ${kindsText}`,
    automationLabel('runs.rerunConfirmFooter', isZh.value),
  ].join('\n')
  try {
    await ElMessageBox.confirm(
      message,
      automationLabel('runs.rerunConfirmTitle', isZh.value),
      { type: 'warning', confirmButtonText: automationLabel('runs.rerun', isZh.value), cancelButtonText: automationLabel('editor.cancel', isZh.value) },
    )
  } catch {
    return false
  }
  if (!isCurrent()) return false
  // Round-2 B3 — when the consequences could NOT be enumerated, the first dialog showed an honest
  // "cannot be listed" line rather than an action list, so the operator has approved a side-effecting
  // run they were unable to preview. Require a SECOND, differently-worded acknowledgement before
  // sending. (Chosen over refusing the re-run outright: an unusable ruleSnapshot is NOT one of the
  // backend's refusals — retryExecution() never reads it — so refusing here would withdraw a
  // capability the server still grants, and would do it silently.)
  if (consequences.state === 'unknown') {
    try {
      await ElMessageBox.confirm(
        automationLabel('runs.rerunUnknownActionsAckMessage', isZh.value),
        automationLabel('runs.rerunUnknownActionsAckTitle', isZh.value),
        {
          type: 'warning',
          confirmButtonText: automationLabel('runs.rerunUnknownActionsAckConfirm', isZh.value),
          cancelButtonText: automationLabel('editor.cancel', isZh.value),
        },
      )
    } catch {
      return false
    }
  }
  return true
}

/**
 * P3-4: re-run a whole execution through the EXISTING A5 retry endpoint (never a new one).
 * Confirm-gated; on success shows the new execution id inline (never auto-reloads the list, which
 * would collapse this just-confirmed row); on failure the discriminated code maps to an INLINE
 * message next to the button that was clicked (per-row, honest — never a generic toast, never
 * silently swallowed into the existing list).
 */
async function rerunExecution(run: AutomationRunView) {
  if (rerunning.value || !canRerunExecution(run)) return
  // Round-2 B1: belt-and-braces only, and stated as such — the rendered `disabled` attribute is the
  // gate that the spec actually pins. Removing THIS line alone leaves all 22 specs green (mutation
  // run in round 2), because a disabled button swallows the click before the handler; it earns its
  // place only against a future refactor that drops `disabled`. Silent by design: the reason is
  // already on screen next to the button (`data-field="rerun-blocked-reason"`).
  if (rerunBlockedReasonKey(run) !== null) return
  const generation = rerunGeneration
  const requestScope = detailRequestScope
  const isCurrent = () => !disposed && generation === rerunGeneration
    && expandedId.value === run.id && detail.value?.id === run.id
    && requestScope === executionRequestScope() && auth.hasAdminAccess()
  if (!isCurrent()) return
  // Reserve before awaiting either dialog so repeated clicks cannot queue duplicate executions.
  rerunning.value = run.id
  try {
    if (!(await confirmRerunExecution(run, isCurrent)) || !isCurrent()) return
    rerunTargetId.value = run.id
    rerunError.value = null
    rerunSuccessId.value = null
    rerunSuccessGeneric.value = false
    const result = await client.retryAutomationExecution(run.id)
    if (!isCurrent()) return
    if (typeof result?.id === 'string' && result.id) {
      rerunSuccessId.value = result.id
    } else {
      rerunSuccessGeneric.value = true
    }
  } catch (err) {
    if (isCurrent()) rerunError.value = mapRerunError(err)
  } finally {
    rerunning.value = null
  }
}

// 客户反馈 2026-09-24 #4c follow-up: the business timezone, fixed 24-hour format — not the browser's zone / locale
// (the same run times MetaAutomationLogViewer shows inside the sheet).
function formatTime(ts: string): string {
  return formatBusinessTimestamp(ts, { precision: 'second' }) ?? ts
}

/**
 * Render a redacted snapshot blob (A2 already scrubs at persist; this is
 * defense-in-depth). Uses redactValue (not redactString) so the UI-side guard
 * also masks structured secret keys (authorization/cookie/…), matching the
 * step-output redaction path — not just in-string patterns.
 */
function jsonView(value: unknown): string {
  if (value === undefined || value === null) return '—'
  try {
    return JSON.stringify(redactValue(value), null, 2)
  } catch {
    return '—'
  }
}

if (isAdmin) void loadData()
</script>

<style scoped>
.automation-runs { padding: 20px 24px; max-width: 1000px; margin: 0 auto; }
.automation-runs__header { margin-bottom: 16px; }
.automation-runs__title { margin: 0; font-size: 20px; font-weight: 700; color: var(--ms-text-1); }
.automation-runs__subtitle { margin: 4px 0 0; font-size: 13px; color: var(--ms-text-2); }
.automation-runs__denied { padding: 14px 16px; border-radius: 10px; background: var(--el-color-danger-light-9); color: var(--el-color-danger-dark-2); font-size: 14px; }
.automation-runs__toolbar { display: flex; gap: 8px; align-items: center; margin-bottom: 12px; flex-wrap: wrap; }
.automation-runs__select, .automation-runs__input { border: 1px solid var(--ms-border); border-radius: 8px; padding: 6px 10px; font-size: 13px; background: var(--ms-bg-card); }
.automation-runs__btn { border: 1px solid var(--ms-border); border-radius: 8px; padding: 6px 14px; background: var(--ms-bg-card); color: var(--ms-text-1); font-size: 13px; cursor: pointer; }
/* P3-4: visually distinct from the plain `.automation-runs__btn` load-failure Retry (req 1) —
   warning-toned border/text, same family as the destructive/side-effect affordances elsewhere. */
.automation-runs__btn--rerun { border-color: var(--el-color-warning); color: var(--el-color-warning-dark-2); }
.automation-runs__rerun { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin: 4px 0; }
.automation-runs__rerun-success { font-size: 12px; color: var(--el-color-success); }
/* Round-2 B1: the reason a deterministically-refused row's button is disabled, shown next to it. */
.automation-runs__rerun-blocked { font-size: 12px; color: var(--ms-text-2); }
.automation-runs__btn--rerun:disabled { cursor: not-allowed; opacity: 0.6; }
.automation-runs__empty { padding: 10px 12px; border-radius: 10px; font-size: 13px; background: var(--ms-bg-page); color: var(--ms-text-2); }
.automation-runs__error { padding: 10px 12px; border-radius: 10px; font-size: 13px; background: var(--el-color-danger-light-9); color: var(--el-color-danger-dark-2); display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 12px; }
.automation-runs__item { border: 1px solid var(--ms-border-light); border-radius: 8px; padding: 10px 12px; cursor: pointer; margin-bottom: 8px; }
.automation-runs__item:hover { background: var(--ms-bg-page); }
.automation-runs__summary { display: flex; align-items: center; gap: 10px; font-size: 13px; flex-wrap: wrap; }
.automation-runs__time { color: var(--ms-text-2); min-width: 150px; }
.automation-runs__rule { color: var(--ms-text-2); font-weight: 600; }
.automation-runs__sheet { color: var(--ms-text-2); }
/* B3-11: the list payload now resolves ruleName/sheetName via a batched server-side lookup
   (UF-8's prior "no lookup available" constraint is lifted). A resolved name renders as plain
   text; an UNRESOLVED one (rule/sheet deleted, or name === id) still degrades to the honest
   <code> id fallback — it names the value as a machine id instead of dressing it up as a
   plain label (design-lock §3.5). */
.automation-runs__code { font-family: monospace; font-size: 11px; background: var(--ms-bg-page); padding: 1px 4px; border-radius: var(--ms-radius-sm); }
.automation-runs__trigger { color: var(--ms-text-2); }
.automation-runs__duration { margin-left: auto; color: var(--ms-text-3); }
/* UF-3: the run/step status badges are now <StatusTag domain="automationRun"> (utils/
   statusDomains.ts) — this file's own uppercase/hex badge palette (one of six independent
   status-color implementations the UI foundation design-lock audit found) is removed. */
.automation-runs__detail { margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--ms-border-light); display: flex; flex-direction: column; gap: 6px; }
.automation-runs__detail-h { margin: 6px 0 2px; font-size: 12px; font-weight: 700; color: var(--ms-text-2); text-transform: uppercase; }
.automation-runs__step { display: flex; align-items: center; gap: 8px; font-size: 12px; flex-wrap: wrap; }
.automation-runs__step-key { font-weight: 700; color: var(--ms-color-primary); }
.automation-runs__step--branch-child { margin-left: 20px; border-left: 2px solid var(--ms-border-light); padding-left: 8px; }
.automation-runs__branch-child { color: var(--ms-text-2); font-size: 11px; }
.automation-runs__branch-selection { width: 100%; padding: 4px 8px; background: var(--el-color-primary-light-9); color: var(--el-color-primary-dark-2); border-radius: 4px; font-size: 11px; font-weight: 600; }
.automation-runs__step-error { width: 100%; padding: 4px 8px; background: var(--el-color-danger-light-9); color: var(--ms-color-danger); border-radius: 4px; font-size: 11px; }
.automation-runs__step-output { width: 100%; padding: 4px 8px; background: var(--ms-bg-page); color: var(--ms-text-2); border-radius: 4px; font-size: 11px; word-break: break-all; }
.automation-runs__step-reason { width: 100%; padding: 4px 8px; background: var(--ms-bg-page); color: var(--ms-text-1); border-radius: 4px; font-size: 12px; }
.automation-runs__json { width: 100%; margin: 0; padding: 8px; background: var(--ms-bg-page); color: var(--ms-text-2); border-radius: 6px; font-size: 11px; white-space: pre-wrap; word-break: break-all; max-height: 200px; overflow: auto; }
</style>
