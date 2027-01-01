<template>
  <div v-if="visible" class="meta-log-viewer__overlay" @click.self="$emit('close')">
    <div class="meta-log-viewer">
      <div class="meta-log-viewer__header">
        <h4 class="meta-log-viewer__title">{{ automationLabel('log.title', isZh) }}</h4>
        <MtIconButton class="meta-log-viewer__close" @click="$emit('close')">&times;</MtIconButton>
      </div>

      <div class="meta-log-viewer__body">
        <!-- Stats bar -->
        <div v-if="stats" class="meta-log-viewer__stats" data-stats="true">
          <div class="meta-log-viewer__stat">
            <span class="meta-log-viewer__stat-label">{{ automationLabel('log.total', isZh) }}</span>
            <span class="meta-log-viewer__stat-value">{{ stats.total }}</span>
          </div>
          <div class="meta-log-viewer__stat">
            <span class="meta-log-viewer__stat-label">{{ automationLabel('log.success', isZh) }}</span>
            <span class="meta-log-viewer__stat-value meta-log-viewer__stat-value--success">{{ stats.success }}</span>
          </div>
          <div class="meta-log-viewer__stat">
            <span class="meta-log-viewer__stat-label">{{ automationLabel('log.failed', isZh) }}</span>
            <span class="meta-log-viewer__stat-value meta-log-viewer__stat-value--failed">{{ stats.failed }}</span>
          </div>
          <!-- 客户反馈 2026-09-24 #3 final review F1: skipped runs (e.g. a record.deleted rule whose trigger record is
               gone) were counted in 总计 but in no other column. The backend stats already carry `skipped`. -->
          <div class="meta-log-viewer__stat" data-stat="skipped">
            <span class="meta-log-viewer__stat-label">{{ automationLabel('log.skipped', isZh) }}</span>
            <span class="meta-log-viewer__stat-value meta-log-viewer__stat-value--skipped" data-field="stat-skipped">{{ stats.skipped ?? 0 }}</span>
          </div>
          <div class="meta-log-viewer__stat">
            <span class="meta-log-viewer__stat-label">{{ automationLabel('log.avgDuration', isZh) }}</span>
            <span class="meta-log-viewer__stat-value">{{ stats.avgDuration }}ms</span>
          </div>
        </div>

        <!-- Toolbar -->
        <div class="meta-log-viewer__toolbar">
          <select v-model="statusFilter" class="meta-log-viewer__select" data-field="statusFilter">
            <option value="">{{ automationLabel('status.all', isZh) }}</option>
            <option value="success">{{ automationStatusLabel('success', isZh) }}</option>
            <option value="failed">{{ automationStatusLabel('failed', isZh) }}</option>
            <option value="skipped">{{ logStatusLabel('skipped') }}</option>
          </select>
          <MtButton class="meta-log-viewer__btn" data-action="refresh" @click="loadData">{{ automationLabel('log.refresh', isZh) }}</MtButton>
        </div>

        <!-- Load error (replaces previous silent catch) -->
        <div
          v-if="loadError"
          class="meta-log-viewer__error"
          data-error="true"
          role="alert"
        >
          <span class="meta-log-viewer__error-label">{{ automationLabel('log.errorPrefix', isZh) }}</span>
          <span class="meta-log-viewer__error-message" data-field="error-message">{{ loadError }}</span>
          <MtButton
            class="meta-log-viewer__btn meta-log-viewer__btn--retry"
            data-action="retry"
            @click="loadData"
          >{{ automationLabel('log.retry', isZh) }}</MtButton>
        </div>

        <!-- Log list -->
        <div v-if="loading" class="meta-log-viewer__empty">{{ automationLabel('log.loading', isZh) }}</div>
        <div v-else-if="!loadError && filteredLogs.length === 0" class="meta-log-viewer__empty" data-empty="true">{{ automationLabel('log.empty', isZh) }}</div>
        <div
          v-for="log in filteredLogs"
          :key="log.id"
          class="meta-log-viewer__log-item"
          :data-log-id="log.id"
          @click="toggleExpand(log.id)"
        >
          <button
            type="button"
            class="meta-log-viewer__log-summary"
            :aria-expanded="expandedId === log.id"
            @click.stop="toggleExpand(log.id)"
          >
            <span class="meta-log-viewer__log-time">{{ formatTime(log.triggeredAt) }}</span>
            <span
              class="meta-log-viewer__badge"
              :class="`meta-log-viewer__badge--${log.status}`"
              :data-status="log.status"
            >{{ logStatusLabel(log.status) }}</span>
            <span class="meta-log-viewer__log-trigger" data-field="triggeredBy">{{ triggeredByText(log.triggeredBy) }}</span>
            <span class="meta-log-viewer__log-duration">{{ log.duration ?? '-' }}ms</span>
          </button>
          <div v-if="expandedId === log.id && log.steps" class="meta-log-viewer__log-detail" data-detail="true">
            <div class="meta-log-viewer__support-actions">
              <MtButton
                class="meta-log-viewer__btn meta-log-viewer__btn--support"
                data-action="copy-support-packet"
                @click.stop="copySupportPacket(log)"
              >{{ automationLabel('support.copyPacket', isZh) }}</MtButton>
              <MtButton
                class="meta-log-viewer__btn meta-log-viewer__btn--support"
                data-action="download-support-packet"
                @click.stop="downloadSupportPacket(log)"
              >{{ automationLabel('support.downloadJson', isZh) }}</MtButton>
              <span
                v-if="supportPacketStatus[log.id]"
                class="meta-log-viewer__support-status"
                data-field="support-packet-status"
              >{{ supportPacketStatus[log.id] }}</span>
            </div>
            <div
              v-for="(step, idx) in log.steps"
              :key="idx"
              class="meta-log-viewer__step"
            >
              <span class="meta-log-viewer__step-num">{{ idx + 1 }}.</span>
              <span class="meta-log-viewer__step-type">{{ stepActionLabel(step) }}</span>
              <span
                class="meta-log-viewer__badge meta-log-viewer__badge--sm"
                :class="`meta-log-viewer__badge--${step.status}`"
              >{{ logStatusLabel(step.status) }}</span>
              <span v-if="step.durationMs" class="meta-log-viewer__step-dur">{{ step.durationMs }}ms</span>
              <!-- 客户反馈 2026-10-21 item 1 follow-up: no English error line under a zh DingTalk count sentence,
                   and a legacy error that listed user ids renders as a values-free sentence. -->
              <div
                v-if="stepErrorText(step)"
                class="meta-log-viewer__step-error"
                data-field="step-error"
              >{{ stepErrorText(step) }}</div>
              <!-- F1: a recognised values-free reason code renders as a sentence, and is dropped from the JSON below. -->
              <div
                v-if="stepOutputView(step, idx).reason"
                class="meta-log-viewer__step-reason"
                data-field="step-reason"
              >{{ stepOutputView(step, idx).reason }}</div>
              <a
                v-if="approvalHref(step)"
                :href="approvalHref(step)"
                data-action="open-batch-approval"
                target="_blank"
                rel="noopener"
                @click.stop
              >{{ recordLabel('approval.viewInstance', isZh) }}</a>
              <!-- R-69 1b-iii: one values-free line per project unit (configured project number, outcome, reason, counts). -->
              <ul v-if="rijStepView(step)?.units.length" class="meta-log-viewer__step-units" data-field="step-units">
                <li
                  v-for="(unit, unitIdx) in rijStepView(step)?.units ?? []"
                  :key="unitIdx"
                  data-field="step-unit"
                >{{ unit.projectNo ? `${unit.projectNo}: ` : '' }}{{ unit.text }}{{ unit.counts ? ` · ${unit.counts}` : '' }}</li>
              </ul>
              <!-- 客户反馈 2026-10-21 item 1 (review round 1): the log names no recipient; who was skipped is in the
                   rule's 钉钉个人消息投递记录 — one click away, opened on 跳过（未绑定）. -->
              <MtButton
                v-if="showsPersonDeliveriesLink(step)"
                class="meta-log-viewer__btn meta-log-viewer__btn--support"
                data-action="open-person-deliveries"
                @click.stop="$emit('open-person-deliveries', ruleId)"
              >{{ automationLabel('log.openPersonDeliveries', isZh) }}</MtButton>
              <ol v-if="conditionBranchView(step, idx)?.steps.length" class="meta-log-viewer__branch-steps">
                <li
                  v-for="(branchStep, branchIdx) in conditionBranchView(step, idx)?.steps ?? []"
                  :key="branchIdx"
                  class="meta-log-viewer__branch-step"
                  data-field="condition-branch-step"
                >
                  <span class="meta-log-viewer__step-num">{{ branchIdx + 1 }}.</span>
                  <span class="meta-log-viewer__step-type">{{ automationActionTypeLabel(branchStep.actionType, isZh) }}</span>
                  <span
                    class="meta-log-viewer__badge meta-log-viewer__badge--sm"
                    :class="`meta-log-viewer__badge--${branchStep.status}`"
                  >{{ logStatusLabel(branchStep.status) }}</span>
                  <span v-if="branchStep.detail" data-field="condition-branch-step-reason">{{ branchStep.detail }}</span>
                </li>
              </ol>
              <div
                v-if="stepOutputView(step, idx).output"
                class="meta-log-viewer__step-output"
                data-field="step-output"
              >{{ summarizeStepOutput(stepOutputView(step, idx).output) }}</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { copyText } from '../../utils/clipboard'
import { ref, computed, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import type { AutomationExecution, AutomationRule, AutomationStats, AutomationStepResult } from '../types'
import { formatBusinessTimestamp } from '../utils/business-timezone'
import type { MultitableApiClient } from '../api/client'
import { isMergeMessage } from '../automationMergeRows'
import { mergeRefusalText } from '../automationMergeRefusals'
import { recordLabel } from '../utils/meta-record-labels'
import {
  automationActionTypeLabel,
  automationBatchStepText,
  automationLabel,
  automationStatusLabel,
  automationStepErrorText,
  automationStepOutputView,
  batchReasonLabel,
  readDingTalkRecipientOutcome,
  supportCopyFailed,
  supportDownloadFailed,
  type AutomationStepOutputView,
} from '../utils/meta-automation-labels'
import { callConnectionStepText, isConnectionStepType } from '../callConnectionStepView'
import {
  conditionBranchStepErrorText,
  conditionBranchStepView,
  type ConditionBranchName,
  type ConditionBranchStepView,
} from '../conditionBranchStepView'
import {
  RUN_INTEGRATION_JOB_ACTION_TYPE,
  runIntegrationJobStepView,
  type RunIntegrationJobStepView,
} from '../runIntegrationJobAuthoring'
import {
  redactString,
  summarizeStepError,
  summarizeStepOutput,
} from '../utils/automation-log-redact'
import {
  createAutomationLogSupportPacketFilename,
  renderAutomationLogSupportPacketJson,
  renderAutomationLogSupportPacketMarkdown,
} from '../utils/automation-log-support-packet'
import { MtButton, MtIconButton } from '../ui'

const props = defineProps<{
  sheetId: string
  ruleId: string
  visible: boolean
  client?: MultitableApiClient
  /** The rule as it is now, so two branches with the same name can be told apart. */
  rule?: Pick<AutomationRule, 'actions'> | null
}>()

defineEmits<{
  (e: 'close'): void
  (e: 'open-person-deliveries', ruleId: string): void
}>()

const loading = ref(false)
const logs = ref<AutomationExecution[]>([])
const stats = ref<AutomationStats | null>(null)
const statusFilter = ref('')
const expandedId = ref<string | null>(null)
const loadError = ref<string | null>(null)
const supportPacketStatus = ref<Record<string, string>>({})
const { isZh } = useLocale()

const filteredLogs = computed(() => {
  if (!statusFilter.value) return logs.value
  return logs.value.filter((l) => l.status === statusFilter.value)
})

function toggleExpand(id: string) {
  expandedId.value = expandedId.value === id ? null : id
}

// F1: this panel says 已跳过 for a skipped run / step (and in the filter). The shared `status.skipped` wording is
// left alone: the delivery viewers and the manager's last-run chip use it for other kinds of "skipped".
function logStatusLabel(status: string): string {
  return status === 'skipped' ? automationLabel('log.statusSkipped', isZh.value) : automationStatusLabel(status, isZh.value)
}

function branchNamesAt(stepIndex: number): ConditionBranchName[] | undefined {
  const action = props.rule?.actions?.[stepIndex]
  if (!action || action.type !== 'condition_branch' || !action.config || typeof action.config !== 'object') return undefined
  const config = action.config as { branches?: unknown; defaultBranch?: unknown }
  const names: ConditionBranchName[] = []
  const push = (branch: unknown) => {
    if (!branch || typeof branch !== 'object') return
    const row = branch as { key?: unknown; label?: unknown }
    if (typeof row.key !== 'string' || row.key.trim() === '') return
    names.push({ key: row.key, label: typeof row.label === 'string' ? row.label : '' })
  }
  if (Array.isArray(config.branches)) config.branches.forEach(push)
  push(config.defaultBranch)
  return names.length > 0 ? names : undefined
}

/** Null for a branch that never ran: it stores no output, and there is nothing to say about it. */
function conditionBranchView(step: AutomationStepResult, stepIndex: number): ConditionBranchStepView | null {
  if (step.actionType !== 'condition_branch' || step.output === undefined || step.output === null) return null
  return conditionBranchStepView(step.output, isZh.value, branchNamesAt(stepIndex))
}

// A historical step must be identified by its own result, even after the rule changes.
function stepActionLabel(step: AutomationStepResult): string {
  if (step.actionType === 'start_approval' && (
    automationBatchStepText(step.output, isZh.value, step.actionType)
    || step.error === '加入批次失败' || step.error === '当前步骤不能合并多行'
    || batchReasonLabel(step.error, isZh.value) || mergeRefusalText(step.error, isZh.value)
  )) return automationLabel('mergeApproval.short', isZh.value)
  return automationActionTypeLabel(step.actionType, isZh.value)
}

function approvalHref(step: AutomationStepResult): string | undefined {
  const output = step.output
  if (step.actionType !== 'start_approval' || step.simulated || !output || typeof output !== 'object' || !('batchResult' in output)) return
  const result = output.batchResult
  if (!result || typeof result !== 'object' || !('instanceId' in result)) return
  const id = result.instanceId
  if (typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)) return `/approvals/${encodeURIComponent(id)}`
}

function stepOutputView(step: AutomationStepResult, stepIndex = 0): AutomationStepOutputView {
  if (isMergeMessage(step.actionType) || step.actionType === 'start_approval') {
    const batch = automationBatchStepText(step.output, isZh.value, step.actionType)
    if (batch) return { reason: redactString(batch), output: null }
  }
  // R-69 1b-iii: run_integration_job reads as a values-free sentence (outcome + reason); its output JSON is never
  // rendered raw (each unit's scopeKey carries the tenant id). The per-project lines come from rijStepView().
  const rij = rijStepView(step)
  if (rij) return { reason: rij.text, output: null }
  const branch = conditionBranchView(step, stepIndex)
  if (branch) return { reason: branch.summary, output: null }
  if (isConnectionStepType(step.actionType)) return { reason: callConnectionStepText(step.output, isZh.value), output: null }
  return automationStepOutputView(step.output, isZh.value)
}

function rijStepView(step: AutomationStepResult): RunIntegrationJobStepView | null {
  if (step.actionType !== RUN_INTEGRATION_JOB_ACTION_TYPE) return null
  return runIntegrationJobStepView(step.output, isZh.value)
}

function showsPersonDeliveriesLink(step: AutomationStepResult): boolean {
  return step.actionType === 'send_dingtalk_person_message' && readDingTalkRecipientOutcome(step.output) !== null
}

function stepErrorText(step: AutomationStepResult): string {
  if (step.error && (isMergeMessage(step.actionType) || step.actionType === 'start_approval')) {
    const reason = batchReasonLabel(step.error, isZh.value) ?? mergeRefusalText(step.error, isZh.value)
    if (reason) return reason
  }
  if (step.actionType === 'condition_branch') {
    const text = conditionBranchStepErrorText(step.error, step.output, isZh.value)
    if (text !== null) return summarizeStepError(text)
  }
  // R-69 1b-iii: the executor's error line repeats the same outcome/reason codes in English; the sentence above says it.
  if (rijStepView(step) || (isConnectionStepType(step.actionType) && callConnectionStepText(step.output, isZh.value))) return ''
  return summarizeStepError(automationStepErrorText(step.error, step.output, isZh.value))
}

const TRIGGERED_BY_LABELS: Readonly<Record<string, Readonly<{ zh: string; en: string }>>> = {
  event: { zh: '事件', en: 'Event' },
  schedule: { zh: '定时', en: 'Schedule' },
  date_reminder: { zh: '日期提醒', en: 'Date reminder' },
  'webhook.received': { zh: 'Webhook', en: 'Webhook' },
  manual_test: { zh: '测试运行', en: 'Test run' },
}

function triggeredByText(triggeredBy: string): string {
  const label = Object.prototype.hasOwnProperty.call(TRIGGERED_BY_LABELS, triggeredBy)
    ? TRIGGERED_BY_LABELS[triggeredBy]
    : undefined
  return label ? label[isZh.value ? 'zh' : 'en'] : triggeredBy
}

// 客户反馈 2026-09-24 #4c follow-up: the business timezone, fixed 24-hour format — not the browser's zone / locale.
function formatTime(ts: string): string {
  return formatBusinessTimestamp(ts, { precision: 'second' }) ?? ts
}

function setSupportPacketStatus(executionId: string, message: string) {
  supportPacketStatus.value = {
    ...supportPacketStatus.value,
    [executionId]: message,
  }
}

async function copySupportPacket(log: AutomationExecution) {
  try {
    // copyText never rejects and already falls back to execCommand('copy') on plain-HTTP deployments;
    // `false` means no copy mechanism worked at all.
    if (!(await copyText(renderAutomationLogSupportPacketMarkdown(log)))) {
      throw new Error(automationLabel('support.clipboardUnavailable', isZh.value))
    }
    setSupportPacketStatus(log.id, automationLabel('support.copied', isZh.value))
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    setSupportPacketStatus(log.id, redactString(supportCopyFailed(message, isZh.value)))
  }
}

function downloadSupportPacket(log: AutomationExecution) {
  try {
    const blob = new Blob([renderAutomationLogSupportPacketJson(log)], {
      type: 'application/json',
    })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = createAutomationLogSupportPacketFilename(log)
    link.click()
    URL.revokeObjectURL(url)
    setSupportPacketStatus(log.id, automationLabel('support.downloaded', isZh.value))
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    setSupportPacketStatus(log.id, redactString(supportDownloadFailed(message, isZh.value)))
  }
}

async function loadData() {
  if (!props.client || !props.sheetId || !props.ruleId) return
  loading.value = true
  loadError.value = null
  try {
    const [logsResult, statsResult] = await Promise.all([
      props.client.getAutomationLogs(props.sheetId, props.ruleId, 50),
      props.client.getAutomationStats(props.sheetId, props.ruleId),
    ])
    logs.value = logsResult
    stats.value = statsResult
  } catch (err: unknown) {
    // Surface a redacted error to the operator. Previous behaviour was a
    // silent catch which left the panel showing "No execution logs found"
    // when fetches actually failed (the user could not tell the difference
    // between an empty rule and a backend / network error).
    const message = err instanceof Error ? err.message : String(err)
    loadError.value = redactString(message) || automationLabel('error.unknown', isZh.value)
    logs.value = []
    stats.value = null
  } finally {
    loading.value = false
  }
}

watch(
  () => props.visible,
  (v) => {
    if (v) {
      expandedId.value = null
      statusFilter.value = ''
      loadError.value = null
      supportPacketStatus.value = {}
      void loadData()
    }
  },
  { immediate: true },
)
</script>

<style scoped>
.meta-log-viewer__overlay {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.35);
}

.meta-log-viewer {
  background: #fff;
  border-radius: 14px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.18);
  width: 620px;
  max-width: 95vw;
  max-height: 85vh;
  display: flex;
  flex-direction: column;
}

.meta-log-viewer__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 18px 20px 12px;
  border-bottom: 1px solid #e2e8f0;
}

.meta-log-viewer__title { margin: 0; font-size: 16px; font-weight: 700; color: #0f172a; }
/* .meta-log-viewer__close: now <MtIconButton> (ghost, token-styled; the &times; glyph char passes
   through its default-slot icon fallback (size token-normalized to the icon control)). Bespoke hardcoded CSS
   removed (UI-P2-1c T1 batch-4). Class kept on the element only for selector stability. */

.meta-log-viewer__body {
  padding: 16px 20px 20px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
  flex: 1;
}

.meta-log-viewer__stats {
  display: flex;
  gap: 16px;
  padding: 12px;
  background: #f8fafc;
  border-radius: 10px;
}

.meta-log-viewer__stat { display: flex; flex-direction: column; align-items: center; gap: 2px; flex: 1; }
.meta-log-viewer__stat-label { font-size: 11px; color: #94a3b8; text-transform: uppercase; font-weight: 600; }
.meta-log-viewer__stat-value { font-size: 18px; font-weight: 700; color: #0f172a; }
.meta-log-viewer__stat-value--success { color: #16a34a; }
.meta-log-viewer__stat-value--failed { color: #dc2626; }
.meta-log-viewer__stat-value--skipped { color: #64748b; }

.meta-log-viewer__toolbar { display: flex; gap: 8px; align-items: center; }

.meta-log-viewer__select {
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  padding: 6px 10px;
  font-size: 13px;
  background: #fff;
}

/* .meta-log-viewer__btn (+ --retry / --support modifiers, below): Refresh, Retry, and both support-packet
   controls are now <MtButton> (ghost, token-styled — all were neutral bordered-white secondary actions, same
   family as the MERGED GDV/PDV Refresh migrations #3869/#3870). Their bespoke CSS was removed to avoid
   double-styling the MtButton root: `--retry`'s pink/red accent (border-color #fecaca, color #b91c1c — a
   tint layered on the same unfilled shape, not a solid-fill destructive action) and `--support`'s smaller
   padding/font-size (4px 10px / 12px vs the base 6px 14px / 13px) are both dropped in favor of MtButton's
   uniform ghost/md styling (sanctioned normalization, same treatment already applied to MetaChartLoadError's
   retry control #3823). Classes + data-action kept for selector stability. The header close-× glyph stays
   bespoke. */

.meta-log-viewer__empty {
  padding: 10px 12px;
  border-radius: 10px;
  font-size: 13px;
  background: #f8fafc;
  color: #64748b;
}

.meta-log-viewer__error {
  padding: 10px 12px;
  border-radius: 10px;
  font-size: 13px;
  background: #fef2f2;
  color: #b91c1c;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.meta-log-viewer__error-label { font-weight: 600; }
.meta-log-viewer__error-message { flex: 1; word-break: break-word; }

.meta-log-viewer__log-item {
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 10px 12px;
  cursor: pointer;
}

.meta-log-viewer__log-item:hover { background: #f8fafc; }

.meta-log-viewer__log-summary {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  width: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  font: inherit;
  font-size: 14px;
  cursor: pointer;
}
.meta-log-viewer__log-summary:focus-visible { outline: 2px solid var(--ms-color-primary); outline-offset: 2px; }
.meta-log-viewer__log-time { color: #64748b; min-width: 140px; }
.meta-log-viewer__log-trigger { color: #475569; }
.meta-log-viewer__log-duration { margin-left: auto; color: #94a3b8; }

.meta-log-viewer__badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
}

.meta-log-viewer__badge--success { background: #dcfce7; color: #16a34a; }
.meta-log-viewer__badge--failed { background: #fef2f2; color: #dc2626; }
.meta-log-viewer__badge--skipped { background: #f1f5f9; color: #64748b; }
.meta-log-viewer__badge--sm { font-size: 10px; padding: 1px 6px; }

.meta-log-viewer__log-detail {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid #e2e8f0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.meta-log-viewer__support-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 4px 0 2px;
}

.meta-log-viewer__support-status {
  font-size: 12px;
  color: #64748b;
}

.meta-log-viewer__step { display: flex; align-items: center; gap: 8px; font-size: 12px; flex-wrap: wrap; }
.meta-log-viewer__step-num { font-weight: 700; color: #2563eb; }
.meta-log-viewer__step-type { color: #475569; }
.meta-log-viewer__step-dur { color: #94a3b8; margin-left: auto; }
.meta-log-viewer__step-error { width: 100%; padding: 4px 8px; background: #fef2f2; color: #dc2626; border-radius: 4px; font-size: 11px; }
.meta-log-viewer__step-reason {
  width: 100%;
  padding: var(--ms-space-1) var(--ms-space-2);
  background: var(--ms-bg-page);
  color: var(--ms-text-1);
  border-radius: var(--ms-radius-sm);
  font-size: 14px;
  line-height: 1.6;
  white-space: pre-line;
  overflow-wrap: anywhere;
}
.meta-log-viewer__branch-steps { width: 100%; margin: 0; padding: 4px 8px; list-style: none; background: #f8fafc; border-radius: 4px; }
.meta-log-viewer__branch-step { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 2px 0; }
.meta-log-viewer__step-output { width: 100%; padding: 4px 8px; background: #f8fafc; color: #475569; border-radius: 4px; font-size: 11px; word-break: break-all; }
</style>
