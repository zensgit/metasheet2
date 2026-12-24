<template>
  <Teleport to="body">
    <div v-if="visible" class="archive-recovery-overlay" data-test="archive-recovery-modal" @click.self="close">
      <section class="archive-recovery-modal" role="dialog" :aria-label="l('title')">
        <header class="archive-recovery__header">
          <div>
            <strong>{{ l('title') }}</strong>
            <span>{{ l('subtitle') }}</span>
          </div>
          <div class="archive-recovery__header-actions">
            <MtIconButton
              v-if="!job"
              :icon="RefreshRight"
              :title="l('recheck')"
              :aria-label="l('recheck')"
              :disabled="busy || jobDiscoveryLoading || catalogLoading"
              data-test="archive-recovery-recheck"
              @click="recheckArchive"
            />
            <MtIconButton class="archive-recovery__close" :aria-label="l('close')" @click="close">&times;</MtIconButton>
          </div>
        </header>

        <div class="archive-recovery__body">
          <ManualArchiveCapture
            v-if="jobDiscoveryResolved && !job && captureArchive && readCapture"
            :sheet-id="sheetId" :sheet-name="sheetName" :is-zh="isZh"
            :capture="captureArchive" :read="readCapture" @completed="recheckArchive"
          />
          <p v-if="unconfirmedNotice" class="archive-recovery__state archive-recovery__state--warning" role="alert" data-test="archive-recovery-unconfirmed">{{ unconfirmedNotice }}</p>
          <p v-if="result && !job" class="archive-recovery__state archive-recovery__state--success" role="status" data-test="archive-recovery-result">{{ resultLabel }}</p>
          <p v-if="jobDiscoveryError && !scopeSetup" class="archive-recovery__state archive-recovery__state--error" data-test="archive-recovery-discovery-error">{{ jobDiscoveryError }}</p>
          <div v-if="scopeSetup" class="archive-recovery__scope-setup" data-test="archive-recovery-scope-setup">
            <p class="archive-recovery__state archive-recovery__state--warning">{{ l(SCOPE_SETUP_TEXT[scopeSetup]) }}</p>
            <template v-if="scopeSetup === 'available' && enableScope">
              <label class="archive-recovery__confirm">
                <input v-model="scopeConfirmed" type="checkbox" :disabled="scopeBusy" data-test="archive-recovery-scope-confirm" />
                <span>{{ scopeConfirmLabel }}</span>
              </label>
              <button type="button" class="archive-recovery__scope-enable" :disabled="!scopeConfirmed || scopeBusy" data-test="archive-recovery-scope-enable" @click="enableSheetScope">{{ l('scopeEnable') }}</button>
            </template>
            <p v-if="scopeError" class="archive-recovery__state archive-recovery__state--error" role="alert" data-test="archive-recovery-scope-error">{{ scopeError }}</p>
          </div>
          <p v-if="jobDiscoveryLoading" class="archive-recovery__state" data-test="archive-recovery-discovery-loading">{{ l('loading') }}</p>
          <template v-else-if="jobDiscoveryError" />
          <p v-else-if="!job && catalogLoading" class="archive-recovery__state" data-test="archive-recovery-loading">{{ l('loading') }}</p>
          <p v-else-if="!job && catalogError" class="archive-recovery__state archive-recovery__state--error" data-test="archive-recovery-catalog-error">{{ catalogError }}</p>
          <p v-else-if="!job && entries.length === 0" class="archive-recovery__state" data-test="archive-recovery-empty">{{ l('empty') }}</p>
          <div v-else-if="!job" class="archive-recovery__catalog" data-test="archive-recovery-catalog">
            <button
              v-for="entry in entries"
              :key="entry.generationId"
              type="button"
              class="archive-recovery__entry"
              :class="{ 'archive-recovery__entry--selected': selectedGenerationId === entry.generationId }"
              :data-test="`archive-recovery-entry-${entry.generationId}`"
              :disabled="executing || Boolean(job)"
              @click="selectEntry(entry.generationId)"
            >
              <span class="archive-recovery__entry-time">{{ formatTime(entry.recoveryPointAt) }}</span>
              <span class="archive-recovery__entry-meta">{{ coverageLabel(entry.coverageRowCount) }}</span>
              <span v-if="entry.superseded" class="archive-recovery__entry-state">{{ l('superseded') }}</span>
            </button>
          </div>
          <button
            v-if="!job && nextCursor"
            type="button"
            class="archive-recovery__load-more"
            data-test="archive-recovery-load-more"
            :disabled="catalogLoading || Boolean(job)"
            @click="loadCatalog(false)"
          >{{ l('loadMore') }}</button>

          <div v-if="jobDiscoveryResolved && selectedEntry && !job" class="archive-recovery__preview" data-test="archive-recovery-preview-area">
            <div class="archive-recovery__scope" role="group" :aria-label="l('scope')">
              <span class="archive-recovery__scope-title">{{ l('scope') }}</span>
              <label class="archive-recovery__scope-option">
                <input v-model="scopeKind" type="radio" value="whole_sheet" :disabled="busy" />
                <span>{{ l('wholeSheet') }}</span>
              </label>
              <label class="archive-recovery__scope-option" :class="{ 'archive-recovery__scope-option--disabled': selectedRecordIds.length === 0 }">
                <input v-model="scopeKind" type="radio" value="selected_records" :disabled="busy || selectedRecordIds.length === 0" />
                <span>{{ selectedRecordsLabel }}</span>
              </label>
              <label class="archive-recovery__scope-option" :class="{ 'archive-recovery__scope-option--disabled': selectedRecordIds.length === 0 || recoverableFields.length === 0 }">
                <input v-model="scopeKind" type="radio" value="selected_fields" :disabled="busy || selectedRecordIds.length === 0 || recoverableFields.length === 0" />
                <span>{{ l('selectedFields') }}</span>
              </label>
            </div>

            <div v-if="scopeKind === 'selected_fields'" class="archive-recovery__fields" data-test="archive-recovery-fields">
              <div class="archive-recovery__fields-head">
                <span>{{ l('fields') }}</span>
                <span>
                  <button type="button" :disabled="busy" @click="selectAllFields">{{ l('selectAll') }}</button>
                  <button type="button" :disabled="busy" @click="clearAllFields">{{ l('clearAll') }}</button>
                </span>
              </div>
              <label v-for="field in fields" :key="field.id" class="archive-recovery__field-option">
                <input
                  type="checkbox"
                  :checked="selectedFieldIds.has(field.id)"
                  :disabled="busy || pullMaintained.has(field.id)"
                  @change="toggleField(field.id)"
                />
                <span>{{ pullMaintained.has(field.id) ? `${field.name} (${l('managedField')})` : field.name }}</span>
              </label>
              <p v-if="selectedFieldIds.size === 0" class="archive-recovery__state archive-recovery__state--warning">{{ l('chooseField') }}</p>
            </div>

            <div class="archive-recovery__mode" role="group" :aria-label="l('mode')">
              <button
                v-for="candidate in MODES"
                :key="candidate"
                type="button"
                class="archive-recovery__mode-button"
                :class="{ 'archive-recovery__mode-button--active': mode === candidate }"
                :data-test="`archive-recovery-mode-${candidate}`"
                :disabled="busy"
                @click="mode = candidate; clearPreview()"
              >{{ modeLabel(candidate) }}</button>
              <button
                type="button"
                class="archive-recovery__preview-button"
                data-test="archive-recovery-request-preview"
                :disabled="!canPreview || busy"
                @click="requestPreview"
              >{{ previewLoading ? l('previewing') : l('preview') }}</button>
            </div>

            <p v-if="previewError" class="archive-recovery__state archive-recovery__state--error" data-test="archive-recovery-preview-error">{{ previewError }}</p>
            <template v-else-if="preview">
              <dl class="archive-recovery__summary" data-test="archive-recovery-summary">
                <div><dt>{{ l('changes') }}</dt><dd>{{ preview.summary.effectiveWriteCount }}</dd></div>
                <div><dt>{{ l('reverts') }}</dt><dd>{{ preview.summary.reverts.length }}</dd></div>
                <div><dt>{{ l('resurrections') }}</dt><dd>{{ preview.summary.resurrectIds.length }}</dd></div>
                <div><dt>{{ l('deletions') }}</dt><dd>{{ preview.summary.deleteIds.length }}</dd></div>
                <div><dt>{{ l('kept') }}</dt><dd>{{ preview.summary.keptCreatedAfterAnchorCount }}</dd></div>
                <div><dt>{{ l('drift') }}</dt><dd>{{ preview.summary.driftCount }}</dd></div>
              </dl>

              <p v-if="preview.executionKind === 'async'" class="archive-recovery__state archive-recovery__state--warning" data-test="archive-recovery-async-required">{{ l('asyncRequired') }}</p>
              <p v-if="!canRunPreview" class="archive-recovery__state archive-recovery__state--warning" data-test="archive-recovery-blocked">{{ blockedLabel(preview.blockedReason) }}</p>

              <template v-else>
                <label class="archive-recovery__confirm" data-test="archive-recovery-confirm-label">
                  <input v-model="confirmed" type="checkbox" data-test="archive-recovery-confirm-input" />
                  <span>{{ confirmLabel }}</span>
                </label>
                <button
                  type="button"
                  class="archive-recovery__execute"
                  data-test="archive-recovery-execute"
                  :disabled="!confirmed || executing || accepting || syncPending"
                  @click="runPreview"
                >{{ actionLabel }}</button>
              </template>
            </template>
          </div>

          <section v-if="jobDiscoveryResolved && job" class="archive-recovery__job" data-test="archive-recovery-job" aria-live="polite">
            <div class="archive-recovery__job-head">
              <strong>{{ l('jobTitle') }}</strong>
              <span data-test="archive-recovery-job-state">{{ jobStateLabel }}</span>
            </div>
            <div class="archive-recovery__job-counts">
              <span>{{ l('progress') }}</span>
              <strong data-test="archive-recovery-job-counts">{{ job.completedCount }} / {{ job.totalCount }}</strong>
            </div>
            <div
              class="archive-recovery__progress"
              role="progressbar"
              :aria-label="l('progress')"
              :aria-valuemin="0"
              :aria-valuemax="100"
              :aria-valuenow="jobProgressPercent"
            ><span :style="{ width: `${jobProgressPercent}%` }"></span></div>
            <p v-if="jobActive" class="archive-recovery__state">{{ deadlineLabel }}</p>
            <p v-if="job.state === 'paused_retryable'" class="archive-recovery__state" data-test="archive-recovery-job-paused-hint">{{ l('jobPausedHint') }}</p>
            <p v-if="jobOutcomeLabel" class="archive-recovery__state" :class="jobOutcomeClass" data-test="archive-recovery-job-outcome">{{ jobOutcomeLabel }}</p>
            <p v-if="jobNotice" class="archive-recovery__state archive-recovery__state--error" data-test="archive-recovery-job-error">{{ jobNotice }}</p>
            <div class="archive-recovery__job-actions">
              <button type="button" :disabled="jobBusy" data-test="archive-recovery-job-refresh" @click="refreshCurrentJob(false)">{{ l('refresh') }}</button>
              <button v-if="job.state === 'paused_retryable'" type="button" :disabled="jobBusy" data-test="archive-recovery-job-resume" @click="resumeCurrentJob">{{ l('resume') }}</button>
              <button v-if="jobActive" type="button" class="archive-recovery__job-cancel" :disabled="jobBusy" data-test="archive-recovery-job-cancel" @click="cancelCurrentJob">{{ l('cancelJob') }}</button>
              <button v-if="jobTerminal" type="button" data-test="archive-recovery-new" @click="clearJob">{{ l('newRecovery') }}</button>
            </div>
          </section>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { RefreshRight } from '@element-plus/icons-vue'
import ManualArchiveCapture from './ManualArchiveCapture.vue'
import { formatBusinessTimestamp } from '../utils/business-timezone'
import { pullMaintainedFieldIds } from '../utils/field-permissions'
import { describeGatewayInterference, isGatewayInterferenceError, isWriteRefused } from '../../utils/networkErrors'

import type {
  RecoveryArchiveCatalogEntry,
  RecoveryArchiveCaptureStatus,
  RecoveryArchiveCatalogPage,
  RecoveryArchiveExecuteResult,
  RecoveryArchiveJobPage,
  RecoveryArchiveJobSnapshot,
  RecoveryArchivePreview,
  RecoveryArchiveScope,
  RecoveryArchiveSheetScopeState,
} from '../api/client'
import { MtIconButton } from '../ui'

export interface RecoveryArchiveFieldOption {
  id: string
  name: string
  property?: Record<string, unknown>
}

const MODES = ['revert', 'reset'] as const
const TERMINAL_JOB_STATES = new Set(['done', 'abandoned_partial', 'cancelled_zero_write'])
const JOB_POLL_MS = 2_000
// The server answers these 503 codes before it starts a write. Any other 5xx leaves the outcome unknown.
const NOT_STARTED_CODES = new Set([
  'RECOVERY_ARCHIVE_RUNTIME_UNAVAILABLE',
  'RECOVERY_ARCHIVE_SCOPE_UNAVAILABLE',
  'RECOVERY_ARCHIVE_PREVIEW_DISABLED',
  'RECOVERY_ARCHIVE_PREVIEW_RUNTIME_UNAVAILABLE',
  'RECOVERY_ARCHIVE_RESTORE_JOB_DISABLED',
])

const props = defineProps<{
  visible: boolean
  sheetId: string
  sheetName?: string
  captureArchive?: (sheetId: string, requestId: string) => Promise<RecoveryArchiveCaptureStatus>
  readCapture?: (sheetId: string, requestId: string) => Promise<RecoveryArchiveCaptureStatus>
  /** Platform administrator setup for a sheet whose base names no workspace. The server decides who may use it. */
  readScope?: (sheetId: string) => Promise<RecoveryArchiveSheetScopeState>
  enableScope?: (sheetId: string) => Promise<RecoveryArchiveSheetScopeState>
  isZh: boolean
  fields: RecoveryArchiveFieldOption[]
  selectedRecordIds: string[]
  listCatalog: (sheetId: string, params?: { cursor?: string; limit?: number }) => Promise<RecoveryArchiveCatalogPage>
  listJobs: (sheetId: string, params?: { cursor?: string; limit?: number }) => Promise<RecoveryArchiveJobPage>
  previewArchive: (sheetId: string, input: { generationId: string; mode: 'revert' | 'reset'; scope: RecoveryArchiveScope }) => Promise<RecoveryArchivePreview>
  executeArchive: (sheetId: string, input: { previewIdentity: string; scope: RecoveryArchiveScope }) => Promise<RecoveryArchiveExecuteResult>
  acceptJob: (sheetId: string, previewIdentity: string) => Promise<RecoveryArchiveJobSnapshot>
  readJob: (sheetId: string, jobId: string) => Promise<RecoveryArchiveJobSnapshot>
  resumeJob: (sheetId: string, jobId: string) => Promise<RecoveryArchiveJobSnapshot>
  cancelJob: (sheetId: string, jobId: string) => Promise<RecoveryArchiveJobSnapshot>
}>()

const emit = defineEmits<{ (e: 'close'): void; (e: 'executed'): void; (e: 'refresh'): void }>()

const entries = ref<RecoveryArchiveCatalogEntry[]>([])
const nextCursor = ref<string | null>(null)
const selectedGenerationId = ref<string | null>(null)
const mode = ref<'revert' | 'reset'>('revert')
const scopeKind = ref<RecoveryArchiveScope['kind']>('whole_sheet')
// Columns a system writer owns are never restored from an archive, so they are listed but cannot be chosen.
const pullMaintained = computed(() => pullMaintainedFieldIds(props.fields))
const recoverableFields = computed(() => props.fields.filter((field) => !pullMaintained.value.has(field.id)))
const selectedFieldIds = ref<Set<string>>(new Set(recoverableFields.value.map((field) => field.id)))
const catalogLoading = ref(false)
const catalogError = ref<string | null>(null)
const previewLoading = ref(false)
const previewError = ref<string | null>(null)
const preview = ref<RecoveryArchivePreview | null>(null)
const previewScope = ref<RecoveryArchiveScope | null>(null)
const confirmed = ref(false)
const executing = ref(false)
// A result names the recovery point it came from: it can arrive after the user has moved to another one.
type FinishedRestore = { recoveryPointAt: string; data: RecoveryArchiveExecuteResult }
const result = ref<FinishedRestore | null>(null)
const finishedWhileAway = new Map<string, FinishedRestore>()
const job = ref<RecoveryArchiveJobSnapshot | null>(null)
const jobBusy = ref(false)
const jobError = ref<string | null>(null)
const cancelBusy = ref(false)
const jobDiscoveryLoading = ref(false)
const jobDiscoveryError = ref<string | null>(null)
const jobDiscoveryResolved = ref(false)
// What a platform administrator is told; everyone else keeps the plain discovery message.
const SCOPE_SETUP_TEXT = {
  available: 'scopeSetupHint',
  invalid: 'scopeInvalid',
  unsupported: 'scopeUnsupported',
  unlocked: 'scopeUnlocked',
  off: 'scopeSetupOff',
} as const
const scopeSetup = ref<keyof typeof SCOPE_SETUP_TEXT | null>(null)
const scopeConfirmed = ref(false)
const scopeBusy = ref(false)
const scopeError = ref<string | null>(null)
let scopeRequest = 0
const jobsBySheet = new Map<string, RecoveryArchiveJobSnapshot>()
// Keep a pending write bound to its sheet while allowing read-only rediscovery on return.
const pendingAccepts = reactive(new Set<string>())
const accepting = computed(() => pendingAccepts.has(props.sheetId))
const pendingExecutes = reactive(new Set<string>())
const syncPending = computed(() => pendingExecutes.has(props.sheetId))
// Acceptances without a known job yet: sheet -> the finished job already reported when they were submitted.
// While an entry exists, that earlier job must not pass for the new one on any discovery path.
const unresolvedAccepts = new Map<string, string | undefined>()
// Writes whose outcome is unknown, by sheet. A new preview settles a sync write; only a new job settles an async one.
const unconfirmedWrites = reactive(new Map<string, { kind: 'sync' | 'async'; reason: string }>())
const unconfirmedNotice = computed(() => {
  const write = unconfirmedWrites.get(props.sheetId)
  return write ? `${l(write.kind === 'async' ? 'jobUnconfirmed' : 'executeUnconfirmed')} ${write.reason}` : ''
})
const rediscoverAfterTerminal = new Set<string>()
const lastReportedTerminal = new Map<string, string>()
let catalogRequest = 0
let previewRequest = 0
let executeRequest = 0
let jobRequest = 0
let jobDiscoveryRequest = 0
let jobPollTimer: ReturnType<typeof setTimeout> | null = null
let unmounted = false

const selectedEntry = computed(() => entries.value.find((entry) => entry.generationId === selectedGenerationId.value) ?? null)
const canPreview = computed(() => {
  if (scopeKind.value === 'whole_sheet') return true
  if (props.selectedRecordIds.length === 0) return false
  return scopeKind.value === 'selected_records' || selectedFieldIds.value.size > 0
})
const canExecuteSync = computed(() =>
  preview.value?.executionKind === 'sync' &&
  preview.value.executable === true &&
  typeof preview.value.previewIdentity === 'string' &&
  preview.value.previewIdentity.length > 0,
)
const canAcceptAsync = computed(() =>
  preview.value?.executionKind === 'async' &&
  preview.value.executable === true &&
  typeof preview.value.previewIdentity === 'string' &&
  preview.value.previewIdentity.length > 0,
)
const canRunPreview = computed(() => canExecuteSync.value || canAcceptAsync.value)
const busy = computed(() => previewLoading.value || executing.value || jobBusy.value)
const jobActive = computed(() => Boolean(job.value && !TERMINAL_JOB_STATES.has(job.value.state)))
const jobNotice = computed(() => jobError.value ?? (cancelBusy.value && jobActive.value ? l('cancelBusy') : null))
const jobTerminal = computed(() => Boolean(job.value && TERMINAL_JOB_STATES.has(job.value.state)))
const selectedRecordsLabel = computed(() => props.isZh
  ? `选中的 ${props.selectedRecordIds.length} 条记录`
  : `${props.selectedRecordIds.length} selected records`)
const scopeConfirmLabel = computed(() => {
  const name = props.sheetName || props.sheetId
  return props.isZh ? `我确认为“${name}”启用归档恢复，启用后不能在此撤销。` : `I confirm enabling archive recovery for “${name}”. It cannot be undone here.`
})
const confirmLabel = computed(() => props.isZh
  ? `我确认执行${mode.value === 'reset' ? '重置' : '回退'}。`
  : `I confirm this ${mode.value === 'reset' ? 'reset' : 'revert'}.`)
const actionLabel = computed(() => {
  if (accepting.value) return l('startingJob')
  if (executing.value || syncPending.value) return l('executing')
  return canAcceptAsync.value ? l('startJob') : l('execute')
})
const resultLabel = computed(() => {
  if (!result.value) return ''
  const { data, recoveryPointAt } = result.value
  const point = formatTime(recoveryPointAt)
  return props.isZh
    ? `恢复点 ${point} 已执行完成：回退 ${data.revertedCount}，恢复 ${data.resurrectedCount}，删除 ${data.deletedCount}。`
    : `Recovery point ${point} completed: ${data.revertedCount} reverted, ${data.resurrectedCount} restored, ${data.deletedCount} deleted.`
})
const jobProgressPercent = computed(() => progressPercent(job.value))
// The server also reports `abandoned_partial` for a job that expired or lost authority before its first write.
const jobStoppedBeforeWrites = computed(() => job.value?.state === 'abandoned_partial' && job.value.completedCount === '0')
const jobStateLabel = computed(() => {
  if (!job.value) return ''
  return l(jobStoppedBeforeWrites.value ? 'job_stopped_zero_write' : `job_${job.value.state}`)
})
const deadlineLabel = computed(() => job.value
  ? `${l('resumeDeadline')}: ${formatTime(job.value.resumeDeadline)}`
  : '')
const jobOutcomeLabel = computed(() => {
  if (!job.value) return ''
  if (job.value.state === 'done') return l('jobDone')
  if (job.value.state === 'cancelled_zero_write') return l('jobCancelled')
  if (job.value.state === 'abandoned_partial') return l(jobStoppedBeforeWrites.value ? 'jobStopped' : 'jobPartial')
  return ''
})
const jobOutcomeClass = computed(() => job.value?.state === 'done'
  ? 'archive-recovery__state--success'
  : 'archive-recovery__state--warning')

function l(key: string): string {
  const zh: Record<string, string> = {
    title: '归档恢复', subtitle: '选择恢复点、作用域和模式，预览后再执行。', close: '关闭归档恢复', loading: '正在加载归档恢复点…',
    empty: '没有可用的归档恢复点。', loadMore: '加载更多', superseded: '已被后续归档替代', mode: '恢复模式', scope: '恢复范围',
    wholeSheet: '整张表', selectedFields: '选中记录的指定字段', fields: '字段', selectAll: '全选', clearAll: '清空', chooseField: '请至少选择一个字段。',
    preview: '生成预览', previewing: '正在生成预览…', changes: '写入变更', reverts: '回退记录', resurrections: '恢复记录',
    deletions: '删除记录', kept: '保留后建记录', drift: '架构漂移', asyncRequired: '变更量超过同步上限，将作为可恢复的后台作业执行。',
    startingJob: '正在创建作业…', startJob: '创建恢复作业', executing: '正在执行…', execute: '执行恢复', blocked: '服务器未允许执行此预览。',
    no_changes: '当前状态没有需要恢复的变更。', unsupported_attachments: '当前服务配置或所选范围不支持附件恢复。未执行恢复。', schema_drift: '当前架构与归档恢复点不兼容。', inbound_unprovable: '关联完整性无法证明，服务器拒绝执行。',
    async_plan_required: '需要后台恢复作业。', runtimeUnavailable: '归档恢复当前不可用。', forbidden: '没有归档恢复权限。', notFound: '恢复点或作业不存在。',
    disabled: '归档恢复尚未启用。', serviceNotReady: '归档恢复服务尚未就绪。', scopeUnavailable: '这张表尚未启用归档恢复。请联系平台管理员在此处为这张表启用。',
    jobScopeUnavailable: '这张表的归档恢复已停用，无法读取或操作此作业。已完成的写入会保留，请联系系统维护人员核对这张表的登记信息。',
    scopeSetupHint: '你是平台管理员，可以为这张备料表启用归档恢复。启用只影响这一张表，不会改动表格数据。', scopeEnable: '启用归档恢复',
    scopeInvalid: '这张表曾启用归档恢复，但之后所在位置或登记信息发生了变化，已停止使用。请联系系统维护人员核对，不能在此重新启用。',
    scopeUnsupported: '只有已登记的备料项目表可以启用归档恢复，这张表不符合条件，数据未改动。如果它应当是备料项目表，请联系系统维护人员核对登记信息。',
    scopeUnlocked: '这张备料项目表由拉取维护的列还没有加锁，启用后恢复可能改写这些列，所以暂不能启用。请联系系统维护人员先为这个项目执行一次选项同步，补上列锁后再启用。',
    scopeSetupOff: '这张表尚未启用归档恢复，而且系统没有开放启用功能，数据未改动。请联系系统维护人员开放后再启用。',
    scopeEnableUnconfirmed: '未能确认是否已启用。请重新检查归档恢复。',
    dataUnavailable: '归档恢复数据暂时不可用。', unauthenticated: '请重新登录后访问归档恢复。', recheck: '重新检查归档恢复',
    conflict: '恢复状态已变化，请刷新后重试。', requestFailed: '归档恢复请求失败。', timeUnavailable: '时间不可用', jobTitle: '恢复作业', progress: '进度',
    resumeDeadline: '最晚继续时间', refresh: '刷新', resume: '继续作业', cancelJob: '取消作业', newRecovery: '开始新的恢复',
    cancelBusy: '这张表正忙，未能取消恢复作业。请稍后重试。',
    job_planned: '等待执行', job_applying: '正在执行', job_paused_retryable: '已暂停，可继续', job_done: '已完成', job_abandoned_partial: '部分执行后终止', job_cancelled_zero_write: '未写入并已取消',
    jobPausedHint: '可以继续作业。如果继续后又暂停，请检查范围内是否有物料在预览后被交接或提交审批：先在备料业务办理入口撤回，再继续作业。已经处理、不能撤回的，请取消作业，再不选这些记录重新生成预览。',
    jobDone: '作业已完整完成。', jobCancelled: '作业在写入前取消。', jobPartial: '作业仅完成部分写入，未发布完整恢复结果。',
    job_stopped_zero_write: '未写入并已终止', jobStopped: '作业在写入前已终止，表格数据未改动。如仍需恢复，请重新生成预览。',
    executeUnconfirmed: '未能确认恢复是否已执行，系统不会自动重试。请先核对表格数据，再重新生成预览。',
    jobUnconfirmed: '未能确认恢复作业是否已创建，系统不会自动重试。请重新检查恢复作业；没有出现新作业时，再重新生成预览。',
    trustRequired: '恢复所需的安全检查未就绪，未写入任何数据。重试不会解决，请联系管理员检查恢复安全设置，完成后重新生成预览。',
    inProgress: '这张表正在执行其他恢复或归档任务，请稍后重试。', recordLocked: '恢复范围内有已锁定的记录，未写入任何数据。请解锁后重新生成预览。',
    managedField: '由备料拉取维护，不可恢复',
    system_managed_fields: '恢复范围包含由备料拉取维护的列（如总数量），归档恢复不会改写这些列，数据未改动。要恢复人工填写的内容，请先选中记录，再选择“选中记录的指定字段”；数量请通过重新拉取或核减流程处理。',
    system_managed_rows: '此次重置会删除由备料拉取维护的物料行，已拒绝执行，数据未改动。请改用“回退”；物料增减请在 PLM 处理后重新拉取。',
    handoff_protected: '恢复范围内有已交接或提交审批的物料，归档恢复不会改写，数据未改动。请先在备料业务办理入口撤回这些物料；不能撤回的，请只选中其他记录后重新生成预览。',
  }
  const en: Record<string, string> = {
    title: 'Archive recovery', subtitle: 'Choose a recovery point, scope, and mode, then preview before running.', close: 'Close archive recovery', loading: 'Loading archive recovery points…',
    empty: 'No archive recovery points are available.', loadMore: 'Load more', superseded: 'Superseded by a newer archive', mode: 'Recovery mode', scope: 'Recovery scope',
    wholeSheet: 'Whole sheet', selectedFields: 'Chosen fields on selected records', fields: 'Fields', selectAll: 'Select all', clearAll: 'Clear', chooseField: 'Select at least one field.',
    preview: 'Preview', previewing: 'Preparing preview…', changes: 'Write changes', reverts: 'Records reverted', resurrections: 'Records restored',
    deletions: 'Records deleted', kept: 'Later records kept', drift: 'Schema drift', asyncRequired: 'This change exceeds the synchronous limit and will run as a resumable background job.',
    startingJob: 'Starting job…', startJob: 'Start recovery job', executing: 'Executing…', execute: 'Execute recovery', blocked: 'The server did not allow this preview.',
    no_changes: 'There are no changes to recover.', unsupported_attachments: 'The current service configuration or selected scope does not support attachment recovery. No recovery was performed.', schema_drift: 'The current schema is incompatible with this archive point.', inbound_unprovable: 'Link integrity cannot be proven, so the server refused execution.',
    async_plan_required: 'A background recovery job is required.', runtimeUnavailable: 'Archive recovery is currently unavailable.', forbidden: 'You do not have archive recovery permission.', notFound: 'The recovery point or job was not found.',
    disabled: 'Archive recovery is not enabled.', serviceNotReady: 'The archive recovery service is not ready.', scopeUnavailable: 'Archive recovery is not enabled for this sheet. Ask a platform administrator to enable it here.',
    jobScopeUnavailable: 'Archive recovery is no longer available for this sheet, so this job cannot be read or changed. Anything already written stays. Ask the system maintainer to check the registration of this sheet.',
    scopeSetupHint: 'As a platform administrator you can enable archive recovery for this stock-preparation sheet. It affects only this sheet and does not change its data.', scopeEnable: 'Enable archive recovery',
    scopeInvalid: 'Archive recovery was enabled for this sheet, but its location or registration has changed since, so it is no longer used. Ask the system maintainer to check it; it cannot be enabled again here.',
    scopeUnsupported: 'Only a registered stock-preparation project sheet can be enabled, and this sheet does not qualify. No data was changed. If it should be a project sheet, ask the system maintainer to check its registration.',
    scopeUnlocked: 'The columns maintained by the stock-preparation pull are not locked on this sheet yet, so recovery could rewrite them and it cannot be enabled. Ask the system maintainer to run the options sync for this project first, then enable it.',
    scopeSetupOff: 'Archive recovery is not enabled for this sheet, and enabling is switched off on this system. No data was changed. Ask the system maintainer to switch it on first.',
    scopeEnableUnconfirmed: 'Could not confirm whether it was enabled. Check archive recovery again.',
    dataUnavailable: 'Archive recovery data is currently unavailable.', unauthenticated: 'Sign in again to access archive recovery.', recheck: 'Check archive recovery again',
    conflict: 'Recovery state changed. Refresh and try again.', requestFailed: 'Archive recovery request failed.', timeUnavailable: 'Time unavailable', jobTitle: 'Recovery job', progress: 'Progress',
    resumeDeadline: 'Resume deadline', refresh: 'Refresh', resume: 'Resume job', cancelJob: 'Cancel job', newRecovery: 'Start another recovery',
    cancelBusy: 'The sheet is busy. Try cancelling the recovery job again shortly.',
    job_planned: 'Queued', job_applying: 'Applying', job_paused_retryable: 'Paused and resumable', job_done: 'Completed', job_abandoned_partial: 'Stopped after partial application', job_cancelled_zero_write: 'Cancelled before writes',
    jobPausedHint: 'You can resume the job. If it pauses again, check whether materials in this recovery were handed off or submitted for approval after the preview: withdraw them in the stock-preparation process, then resume. If they were already processed and cannot be withdrawn, cancel the job and preview again without those records.',
    jobDone: 'The recovery job completed in full.', jobCancelled: 'The job was cancelled before any write.', jobPartial: 'Only part of the job was applied; no complete recovery result was published.',
    job_stopped_zero_write: 'Stopped before writes', jobStopped: 'The job stopped before any write, so the sheet data is unchanged. Preview again if you still need this recovery.',
    executeUnconfirmed: 'Could not confirm whether the recovery ran. It will not be retried automatically. Check the sheet data, then preview again.',
    jobUnconfirmed: 'Could not confirm whether the recovery job was created. It will not be retried automatically. Check for a recovery job, and preview again only if no new job appears.',
    trustRequired: 'The safety checks required for recovery are not ready, so nothing was written. Retrying will not help. Ask an administrator to check the recovery safety setup, then preview again.',
    inProgress: 'Another recovery or archive task is running on this sheet. Try again shortly.', recordLocked: 'A record in this recovery is locked, so nothing was written. Unlock it, then preview again.',
    managedField: 'maintained by the stock-preparation pull, not recoverable',
    system_managed_fields: 'This scope includes columns maintained by the stock-preparation pull, such as total quantity. Archive recovery does not rewrite them, and no data was changed. To restore manually entered values, select the records and use “Chosen fields on selected records”. Change quantities through a new pull or the reduction process.',
    system_managed_rows: 'This reset would delete material rows maintained by the stock-preparation pull, so it was refused and no data was changed. Use Revert instead; add or remove materials in PLM, then pull again.',
    handoff_protected: 'This scope includes materials already handed off or under approval. Archive recovery does not rewrite them, and no data was changed. Withdraw them in the stock-preparation process first. If they cannot be withdrawn, select only other records and preview again.',
  }
  return (props.isZh ? zh : en)[key] ?? key
}

function modeLabel(value: 'revert' | 'reset'): string {
  return props.isZh ? (value === 'revert' ? '回退' : '重置') : (value === 'revert' ? 'Revert' : 'Reset')
}

function blockedLabel(reason: RecoveryArchivePreview['blockedReason']): string {
  return reason ? l(reason) : l('blocked')
}

function coverageLabel(value: string): string {
  return props.isZh ? `${value} 项归档证据` : `${value} archive evidence entries`
}

// 客户反馈 2026-09-24 #4c follow-up: the business timezone, fixed 24-hour format — not the browser's zone / locale.
function formatTime(value: string): string {
  return formatBusinessTimestamp(value, { precision: 'second' }) ?? l('timeUnavailable')
}

/** A job may already have written part of its plan, so its errors must not read like a sheet that was never enabled. */
function jobMessageFor(error: unknown): string {
  return errorCode(error) === 'RECOVERY_ARCHIVE_SCOPE_UNAVAILABLE' ? l('jobScopeUnavailable') : messageFor(error)
}

function messageFor(error: unknown): string {
  // #6867: a network security device replaced the server's answer (e.g. a typed 503 became a
  // NUL-padded HTML 500). Keep this modal's own failure sentence and add the interception notice
  // with local time and request id, instead of a bare "request failed".
  if (isGatewayInterferenceError(error)) return `${l('requestFailed')} ${describeGatewayInterference(error, props.isZh)}`
  const status = typeof error === 'object' && error !== null ? (error as { status?: unknown }).status : undefined
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
  if (status === 401) return l('unauthenticated')
  if (status === 403) return l('forbidden')
  if (status === 404) return l('notFound')
  if (status === 409 && code === 'RECOVERY_IN_PROGRESS') return l('inProgress')
  if (status === 409 && code === 'RECORD_LOCKED') return l('recordLocked')
  if (status === 409 && code === 'RECOVERY_TRUST_REQUIRED') return l('trustRequired')
  if (status === 409 && code === 'STOCK_PREP_ROW_PROTECTED') return l('handoff_protected')
  if (status === 409) return l('conflict')
  switch (code) {
    case 'RECOVERY_ARCHIVE_CATALOG_DISABLED':
    case 'RECOVERY_ARCHIVE_PREVIEW_DISABLED':
    case 'RECOVERY_ARCHIVE_RESTORE_JOB_DISABLED':
      return l('disabled')
    case 'RECOVERY_ARCHIVE_RUNTIME_UNAVAILABLE':
    case 'RECOVERY_ARCHIVE_PREVIEW_RUNTIME_UNAVAILABLE':
      return l('serviceNotReady')
    case 'RECOVERY_ARCHIVE_SCOPE_UNAVAILABLE':
      return l('scopeUnavailable')
    case 'RECOVERY_ARCHIVE_PREVIEW_SUBSTRATE_INVALID':
    case 'RECOVERY_ARCHIVE_CATALOG_PERSISTENCE_INVALID':
    case 'RECOVERY_ARCHIVE_RESTORE_JOB_PERSISTENCE_INVALID':
      return l('dataUnavailable')
  }
  if (status === 503) return l('runtimeUnavailable')
  return l('requestFailed')
}

function isWriteNotStarted(error: unknown): boolean {
  if (isWriteRefused(error)) return true
  const failure = typeof error === 'object' && error !== null ? error as { status?: unknown; code?: unknown } : {}
  return failure.status === 503 && typeof failure.code === 'string' && NOT_STARTED_CODES.has(failure.code)
}

/** The request may have reached the server: drop the used preview and re-read, never resend. */
function markUnconfirmed(sheetId: string, kind: 'sync' | 'async', error: unknown): void {
  const known = kind === 'async' ? jobsBySheet.get(sheetId) : undefined
  if (known) {
    // A job found while the request was pending is newer than the submission. Once it has settled,
    // the server list decides which job is latest.
    if (TERMINAL_JOB_STATES.has(known.state)) rediscoverAfterAcceptance(sheetId)
    else rediscoverAfterTerminal.add(sheetId)
    return
  }
  unconfirmedWrites.set(sheetId, { kind, reason: messageFor(error) })
  if (sheetId !== props.sheetId) return
  result.value = null
  clearPreview()
  if (kind === 'sync') emit('refresh')
  else if (props.visible) void discoverCurrentSheetJob(true)
}

function recheckArchive(): void {
  if (!props.visible || !props.sheetId || job.value || busy.value || jobDiscoveryLoading.value || catalogLoading.value) return
  catalogRequest++
  catalogError.value = null
  entries.value = []
  nextCursor.value = null
  selectedGenerationId.value = null
  result.value = null
  clearPreview()
  // A durable job may have appeared since the previous catalog read.
  void discoverCurrentSheetJob()
}

function clearPreview(): void {
  previewRequest++
  previewLoading.value = false
  preview.value = null
  previewScope.value = null
  previewError.value = null
  confirmed.value = false
}

function selectEntry(generationId: string): void {
  if (!jobDiscoveryResolved.value || executing.value || job.value) return
  selectedGenerationId.value = generationId
  result.value = null
  clearPreview()
}

function toggleField(fieldId: string): void {
  const next = new Set(selectedFieldIds.value)
  if (next.has(fieldId)) next.delete(fieldId)
  else next.add(fieldId)
  selectedFieldIds.value = next
  clearPreview()
}

function selectAllFields(): void {
  selectedFieldIds.value = new Set(recoverableFields.value.map((field) => field.id))
  clearPreview()
}

function clearAllFields(): void {
  selectedFieldIds.value = new Set()
  clearPreview()
}

function buildScope(): RecoveryArchiveScope | null {
  if (scopeKind.value === 'whole_sheet') return { kind: 'whole_sheet' }
  if (props.selectedRecordIds.length === 0) return null
  if (scopeKind.value === 'selected_records') {
    return { kind: 'selected_records', recordIds: [...props.selectedRecordIds] }
  }
  const fieldIds = recoverableFields.value.filter((field) => selectedFieldIds.value.has(field.id)).map((field) => field.id)
  if (fieldIds.length === 0) return null
  return { kind: 'selected_fields', recordIds: [...props.selectedRecordIds], fieldIds }
}

async function loadCatalog(reset: boolean): Promise<void> {
  const sheetId = props.sheetId
  if (!jobDiscoveryResolved.value || !sheetId || catalogLoading.value || job.value || (!reset && !nextCursor.value)) return
  const request = ++catalogRequest
  catalogLoading.value = true
  catalogError.value = null
  if (reset) {
    entries.value = []
    nextCursor.value = null
    selectedGenerationId.value = null
    clearPreview()
  }
  try {
    const page = await props.listCatalog(sheetId, reset ? { limit: 50 } : { cursor: nextCursor.value ?? undefined, limit: 50 })
    if (request !== catalogRequest || sheetId !== props.sheetId) return
    entries.value = reset ? page.entries : [...entries.value, ...page.entries]
    nextCursor.value = page.nextCursor
  } catch (error) {
    if (request === catalogRequest) catalogError.value = messageFor(error)
  } finally {
    if (request === catalogRequest) catalogLoading.value = false
  }
}

async function discoverCurrentSheetJob(preserveResult = false): Promise<void> {
  const sheetId = props.sheetId
  if (!sheetId || job.value) {
    jobDiscoveryResolved.value = Boolean(job.value)
    return
  }
  const request = ++jobDiscoveryRequest
  jobDiscoveryLoading.value = true
  jobDiscoveryError.value = null
  jobDiscoveryResolved.value = false
  clearScopeSetup()
  try {
    const page = await props.listJobs(sheetId, { limit: 1 })
    if (request !== jobDiscoveryRequest || !props.visible || sheetId !== props.sheetId || job.value) return
    jobDiscoveryResolved.value = true
    const next = page.entries[0]
    const predatesSubmission = unresolvedAccepts.has(sheetId) && unresolvedAccepts.get(sheetId) === next?.jobId
    if (next && !predatesSubmission) applyJobSnapshot(sheetId, next)
    else if (!preserveResult || entries.value.length === 0) await loadCatalog(true)
  } catch (error) {
    if (request === jobDiscoveryRequest && props.visible && sheetId === props.sheetId) {
      jobDiscoveryError.value = messageFor(error)
      if (errorCode(error) === 'RECOVERY_ARCHIVE_SCOPE_UNAVAILABLE') void loadScopeSetup(sheetId)
    }
  } finally {
    if (request === jobDiscoveryRequest && props.visible && sheetId === props.sheetId) {
      jobDiscoveryLoading.value = false
    }
  }
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
}

function clearScopeSetup(): void {
  scopeRequest++
  scopeSetup.value = null
  scopeConfirmed.value = false
  scopeBusy.value = false
  scopeError.value = null
}

/** The server refuses anyone but a platform administrator before it reports a state or the switch. */
async function loadScopeSetup(sheetId: string): Promise<void> {
  if (!props.readScope) return
  const request = ++scopeRequest
  try {
    const state = await props.readScope(sheetId)
    // 'base' and 'enabled' mean the sheet became usable meanwhile: checking again is enough.
    if (request === scopeRequest && state !== 'base' && state !== 'enabled') scopeSetup.value = state
  } catch (error) {
    // Otherwise the discovery message already tells the user what to do.
    if (request === scopeRequest && errorCode(error) === 'RECOVERY_ARCHIVE_SHEET_SCOPE_DISABLED') scopeSetup.value = 'off'
  }
}

async function enableSheetScope(): Promise<void> {
  const sheetId = props.sheetId
  if (!props.enableScope || scopeSetup.value !== 'available' || !scopeConfirmed.value || scopeBusy.value) return
  const request = ++scopeRequest
  scopeBusy.value = true
  scopeError.value = null
  try {
    await props.enableScope(sheetId)
    if (request === scopeRequest) void discoverCurrentSheetJob()
  } catch (error) {
    if (request !== scopeRequest) return
    scopeConfirmed.value = false
    const code = errorCode(error)
    if (code === 'RECOVERY_ARCHIVE_SHEET_SCOPE_CHANGED') scopeSetup.value = 'invalid'
    else if (code === 'RECOVERY_ARCHIVE_SHEET_SCOPE_UNSUPPORTED') scopeSetup.value = 'unsupported'
    else if (code === 'RECOVERY_ARCHIVE_SHEET_SCOPE_COLUMNS_UNLOCKED') scopeSetup.value = 'unlocked'
    else if (code === 'RECOVERY_ARCHIVE_SHEET_SCOPE_DISABLED') scopeSetup.value = 'off'
    else if (isWriteRefused(error)) scopeError.value = messageFor(error)
    else scopeError.value = l('scopeEnableUnconfirmed')
  } finally {
    if (request === scopeRequest) scopeBusy.value = false
  }
}

async function requestPreview(): Promise<void> {
  const generationId = selectedGenerationId.value
  const sheetId = props.sheetId
  const scope = buildScope()
  if (!jobDiscoveryResolved.value || !generationId || !sheetId || !scope || previewLoading.value || executing.value || job.value) return
  const request = ++previewRequest
  previewLoading.value = true
  previewError.value = null
  preview.value = null
  previewScope.value = null
  confirmed.value = false
  result.value = null
  try {
    const next = await props.previewArchive(sheetId, { generationId, mode: mode.value, scope })
    if (request !== previewRequest || generationId !== selectedGenerationId.value || sheetId !== props.sheetId) return
    preview.value = next
    previewScope.value = scope
    if (unconfirmedWrites.get(sheetId)?.kind === 'sync') unconfirmedWrites.delete(sheetId)
  } catch (error) {
    if (request === previewRequest) previewError.value = messageFor(error)
  } finally {
    if (request === previewRequest) previewLoading.value = false
  }
}

function runPreview(): void {
  if (canAcceptAsync.value) void acceptPreviewJob()
  else void executePreview()
}

async function executePreview(): Promise<void> {
  const current = preview.value
  const scope = previewScope.value
  const sheetId = props.sheetId
  if (!current || !scope || !canExecuteSync.value || !confirmed.value || !sheetId || executing.value || accepting.value || syncPending.value) return
  const previewIdentity = current.previewIdentity
  const recoveryPointAt = selectedEntry.value?.recoveryPointAt ?? ''
  if (!previewIdentity) return
  const request = ++executeRequest
  pendingExecutes.add(sheetId)
  executing.value = true
  previewError.value = null
  result.value = null
  try {
    const finished = { recoveryPointAt, data: await props.executeArchive(sheetId, { previewIdentity, scope }) }
    if (unmounted) return
    if (sheetId !== props.sheetId) {
      finishedWhileAway.set(sheetId, finished)
      return
    }
    // The user left this sheet and came back: a preview made meanwhile predates the restore.
    if (request !== executeRequest) clearPreview()
    result.value = finished
    emit('executed')
    confirmed.value = false
  } catch (error) {
    if (unmounted) return
    if (!isWriteNotStarted(error)) markUnconfirmed(sheetId, 'sync', error)
    else if (request === executeRequest && sheetId === props.sheetId) previewError.value = messageFor(error)
  } finally {
    pendingExecutes.delete(sheetId)
    if (request === executeRequest && sheetId === props.sheetId) executing.value = false
  }
}

async function acceptPreviewJob(): Promise<void> {
  const current = preview.value
  const sheetId = props.sheetId
  if (!current || !canAcceptAsync.value || !confirmed.value || !sheetId || executing.value || accepting.value || syncPending.value) return
  const previewIdentity = current.previewIdentity
  if (!previewIdentity) return
  const request = ++executeRequest
  const earlierUnresolved = unresolvedAccepts.has(sheetId)
  unresolvedAccepts.set(sheetId, lastReportedTerminal.get(sheetId))
  pendingAccepts.add(sheetId)
  executing.value = true
  previewError.value = null
  try {
    const next = await props.acceptJob(sheetId, previewIdentity)
    if (unmounted) return
    if (request !== executeRequest) {
      const known = jobsBySheet.get(sheetId)
      if (known?.jobId === next.jobId) return
      // Don't replace a live job or redirect its cancellation to a different job.
      // Once it settles, only the server list can tell which job is latest.
      if (known && !TERMINAL_JOB_STATES.has(known.state)) {
        rediscoverAfterTerminal.add(sheetId)
        return
      }
      if (known || sheetId === props.sheetId) return rediscoverAfterAcceptance(sheetId)
    }
    applyJobSnapshot(sheetId, next)
    if (request === executeRequest && sheetId === props.sheetId) confirmed.value = false
  } catch (error) {
    if (unmounted) return
    if (!isWriteNotStarted(error)) return markUnconfirmed(sheetId, 'async', error)
    if (!earlierUnresolved) unresolvedAccepts.delete(sheetId)
    if (request === executeRequest && sheetId === props.sheetId) previewError.value = messageFor(error)
  } finally {
    pendingAccepts.delete(sheetId)
    if (request === executeRequest && sheetId === props.sheetId) executing.value = false
  }
}

function rediscoverAfterAcceptance(sheetId: string): void {
  jobsBySheet.delete(sheetId)
  if (sheetId !== props.sheetId) return
  resetForSheet()
  if (props.visible) void discoverCurrentSheetJob()
}

async function refreshCurrentJob(background: boolean): Promise<void> {
  const current = job.value
  const sheetId = props.sheetId
  if (!current || !sheetId || jobBusy.value) return
  const request = ++jobRequest
  if (!background) {
    jobBusy.value = true
    cancelBusy.value = false
  }
  jobError.value = null
  clearJobPoll()
  try {
    const next = await props.readJob(sheetId, current.jobId)
    if (request !== jobRequest || sheetId !== props.sheetId || current.jobId !== job.value?.jobId) return
    applyJobSnapshot(sheetId, next)
  } catch (error) {
    if (request === jobRequest && sheetId === props.sheetId) {
      jobError.value = jobMessageFor(error)
      scheduleJobPoll()
    }
  } finally {
    if (request === jobRequest) jobBusy.value = false
  }
}

async function resumeCurrentJob(): Promise<void> {
  const current = job.value
  const sheetId = props.sheetId
  if (!current || current.state !== 'paused_retryable' || !sheetId || jobBusy.value) return
  const request = ++jobRequest
  jobBusy.value = true
  cancelBusy.value = false
  jobError.value = null
  clearJobPoll()
  try {
    const next = await props.resumeJob(sheetId, current.jobId)
    if (request !== jobRequest || sheetId !== props.sheetId || current.jobId !== job.value?.jobId) return
    applyJobSnapshot(sheetId, next)
  } catch (error) {
    if (request === jobRequest && sheetId === props.sheetId) {
      jobError.value = jobMessageFor(error)
      scheduleJobPoll()
    }
  } finally {
    if (request === jobRequest) jobBusy.value = false
  }
}

async function cancelCurrentJob(): Promise<void> {
  const current = job.value
  const sheetId = props.sheetId
  if (!current || TERMINAL_JOB_STATES.has(current.state) || !sheetId || jobBusy.value) return
  const request = ++jobRequest
  jobBusy.value = true
  cancelBusy.value = false
  jobError.value = null
  clearJobPoll()
  try {
    const next = await props.cancelJob(sheetId, current.jobId)
    if (request !== jobRequest || sheetId !== props.sheetId || current.jobId !== job.value?.jobId) return
    applyJobSnapshot(sheetId, next)
  } catch (error) {
    if (request === jobRequest && sheetId === props.sheetId && current.jobId === job.value?.jobId) {
      // A status poll can update progress, but it never retries the user's cancellation.
      cancelBusy.value = typeof error === 'object' && error !== null
        && 'status' in error && error.status === 409
        && 'code' in error && error.code === 'RECOVERY_ARCHIVE_RESTORE_JOB_CLEANUP_BUSY'
      if (!cancelBusy.value) jobError.value = jobMessageFor(error)
      scheduleJobPoll()
    }
  } finally {
    if (request === jobRequest) jobBusy.value = false
  }
}

function applyJobSnapshot(sheetId: string, next: RecoveryArchiveJobSnapshot): void {
  if (unmounted) return
  const previous = jobsBySheet.get(sheetId)
  jobsBySheet.set(sheetId, next)
  // A job that was not known at submission answers whether the acceptance went through.
  if (unresolvedAccepts.get(sheetId) !== next.jobId) {
    unresolvedAccepts.delete(sheetId)
    if (unconfirmedWrites.get(sheetId)?.kind === 'async') unconfirmedWrites.delete(sheetId)
  }
  if (sheetId !== props.sheetId) return
  job.value = next
  if (previous?.jobId !== next.jobId || !jobActive.value) cancelBusy.value = false
  jobError.value = null
  if (jobTerminal.value) {
    // Dismissing a completed job clears the cache, not its completion notification.
    if (lastReportedTerminal.get(sheetId) !== next.jobId) {
      lastReportedTerminal.set(sheetId, next.jobId)
      if (next.state === 'done') emit('executed')
      if (next.state === 'abandoned_partial' && decimalCount(next.completedCount) > 0n) emit('refresh')
    }
    if (rediscoverAfterTerminal.delete(sheetId)) return rediscoverAfterAcceptance(sheetId)
  }
  scheduleJobPoll()
}

function scheduleJobPoll(): void {
  clearJobPoll()
  if (unmounted || !props.visible || !jobActive.value) return
  jobPollTimer = setTimeout(() => { void refreshCurrentJob(true) }, JOB_POLL_MS)
}

function clearJobPoll(): void {
  if (jobPollTimer !== null) clearTimeout(jobPollTimer)
  jobPollTimer = null
}

function forgetJob(sheetId: string): void {
  jobRequest++
  clearJobPoll()
  jobsBySheet.delete(sheetId)
  job.value = null
  jobBusy.value = false
  jobError.value = null
}

function clearJob(): void {
  if (!jobTerminal.value) return
  forgetJob(props.sheetId)
  void loadCatalog(true)
}

function resetForSheet(): void {
  catalogRequest++
  previewRequest++
  executeRequest++
  jobRequest++
  jobDiscoveryRequest++
  clearJobPoll()
  clearScopeSetup()
  entries.value = []
  nextCursor.value = null
  selectedGenerationId.value = null
  mode.value = 'revert'
  scopeKind.value = 'whole_sheet'
  selectedFieldIds.value = new Set(recoverableFields.value.map((field) => field.id))
  catalogLoading.value = false
  catalogError.value = null
  clearPreview()
  result.value = finishedWhileAway.get(props.sheetId) ?? null
  finishedWhileAway.delete(props.sheetId)
  executing.value = false
  job.value = jobsBySheet.get(props.sheetId) ?? null
  cancelBusy.value = false
  jobBusy.value = false
  jobError.value = null
  jobDiscoveryLoading.value = false
  jobDiscoveryError.value = null
  jobDiscoveryResolved.value = Boolean(job.value)
}

function progressPercent(snapshot: RecoveryArchiveJobSnapshot | null): number {
  if (!snapshot) return 0
  const total = decimalCount(snapshot.totalCount)
  const completed = decimalCount(snapshot.completedCount)
  if (total <= 0n) return 0
  const bounded = completed > total ? total : completed
  return Number((bounded * 10_000n) / total) / 100
}

function decimalCount(value: string): bigint {
  return /^(?:0|[1-9][0-9]*)$/.test(value) ? BigInt(value) : 0n
}

function invalidateArchiveReads(): void {
  catalogRequest++
  previewRequest++
  jobDiscoveryRequest++
  catalogLoading.value = false
  previewLoading.value = false
  jobDiscoveryLoading.value = false
  clearScopeSetup()
}

function close(): void {
  invalidateArchiveReads()
  clearJobPoll()
  emit('close')
}

watch(scopeKind, () => clearPreview())
watch(
  () => props.selectedRecordIds.join('\u0000'),
  () => {
    if (scopeKind.value !== 'whole_sheet') clearPreview()
  },
)
watch(
  () => recoverableFields.value.map((field) => field.id).join('\u0000'),
  () => {
    const allowed = new Set(recoverableFields.value.map((field) => field.id))
    selectedFieldIds.value = new Set([...selectedFieldIds.value].filter((fieldId) => allowed.has(fieldId)))
    if (scopeKind.value === 'selected_fields') clearPreview()
  },
)
watch(
  () => [props.visible, props.sheetId] as const,
  ([visible, sheetId], previous) => {
    const remembered = jobsBySheet.get(sheetId)
    // A newer job may have been started elsewhere, so the server list decides which one to show.
    if (visible && remembered && TERMINAL_JOB_STATES.has(remembered.state)) forgetJob(sheetId)
    if (!previous || sheetId !== previous[1]) resetForSheet()
    if (!visible) {
      invalidateArchiveReads()
      clearJobPoll()
      return
    }
    if (job.value) void refreshCurrentJob(true)
    else if (!executing.value) void discoverCurrentSheetJob(Boolean(result.value))
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  unmounted = true
  executeRequest++
  jobRequest++
  invalidateArchiveReads()
  clearJobPoll()
})
</script>

<style scoped>
.archive-recovery-overlay { position: fixed; inset: 0; z-index: 2100; display: grid; place-items: center; padding: 24px; background: rgb(15 23 42 / 42%); }
.archive-recovery-modal { width: min(780px, 100%); max-height: min(780px, calc(100vh - 48px)); display: flex; flex-direction: column; overflow: hidden; border: 1px solid var(--el-border-color); border-radius: 8px; background: var(--el-bg-color); box-shadow: 0 18px 48px rgb(15 23 42 / 28%); }
.archive-recovery__header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding: 16px 18px; border-bottom: 1px solid var(--el-border-color-lighter); }
.archive-recovery__header-actions { display: flex; flex: none; gap: 4px; }
.archive-recovery__header strong, .archive-recovery__header span { display: block; }
.archive-recovery__header span { margin-top: 4px; color: var(--el-text-color-secondary); font-size: 13px; }
.archive-recovery__body { overflow: auto; padding: 16px 18px 20px; }
.archive-recovery__state { margin: 0; color: var(--el-text-color-secondary); font-size: 14px; line-height: 1.5; }
.archive-recovery__state--error { color: var(--el-color-danger); }
.archive-recovery__state--warning { color: var(--el-color-warning-dark-2); }
.archive-recovery__state--success { margin-top: 12px; color: var(--el-color-success); }
.archive-recovery__catalog { display: grid; gap: 6px; }
.archive-recovery__entry { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; gap: 10px; align-items: center; width: 100%; min-height: 44px; padding: 10px 12px; border: 1px solid var(--el-border-color-lighter); border-radius: 6px; background: transparent; color: inherit; text-align: left; cursor: pointer; }
.archive-recovery__entry:hover, .archive-recovery__entry--selected { border-color: var(--el-color-primary); background: var(--el-color-primary-light-9); }
.archive-recovery__entry:disabled { cursor: not-allowed; opacity: .55; }
.archive-recovery__entry-time { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.archive-recovery__entry-meta, .archive-recovery__entry-state { color: var(--el-text-color-secondary); font-size: 12px; white-space: nowrap; }
.archive-recovery__entry-state { color: var(--el-color-warning-dark-2); }
.archive-recovery__load-more { margin-top: 10px; border: 0; background: transparent; color: var(--el-color-primary); cursor: pointer; }
.archive-recovery__preview, .archive-recovery__job { margin-top: 18px; padding-top: 16px; border-top: 1px solid var(--el-border-color-lighter); }
.archive-recovery__scope { display: grid; grid-template-columns: auto repeat(3, minmax(0, 1fr)); gap: 10px; align-items: center; }
.archive-recovery__scope-title { color: var(--el-text-color-secondary); font-size: 12px; }
.archive-recovery__scope-option { display: flex; gap: 6px; align-items: center; font-size: 13px; cursor: pointer; }
.archive-recovery__scope-option--disabled { color: var(--el-text-color-disabled); cursor: not-allowed; }
.archive-recovery__fields { max-height: 180px; overflow: auto; margin-top: 10px; padding: 8px 10px; border: 1px solid var(--el-border-color-lighter); border-radius: 6px; }
.archive-recovery__fields-head { display: flex; justify-content: space-between; gap: 12px; margin-bottom: 6px; color: var(--el-text-color-secondary); font-size: 12px; }
.archive-recovery__fields-head button { margin-left: 8px; padding: 0; border: 0; background: transparent; color: var(--el-color-primary); cursor: pointer; }
.archive-recovery__field-option { display: flex; gap: 8px; align-items: center; min-height: 30px; font-size: 13px; }
.archive-recovery__field-option span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.archive-recovery__mode { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 14px; }
.archive-recovery__mode-button, .archive-recovery__preview-button, .archive-recovery__execute, .archive-recovery__job-actions button { min-height: 32px; border: 1px solid var(--el-border-color); border-radius: 4px; background: var(--el-fill-color-blank); color: inherit; cursor: pointer; }
.archive-recovery__mode-button { padding: 0 12px; }
.archive-recovery__mode-button--active { border-color: var(--el-color-primary); color: var(--el-color-primary); }
.archive-recovery__preview-button { margin-left: auto; padding: 0 12px; border-color: var(--el-color-primary); color: var(--el-color-primary); }
.archive-recovery__summary { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin: 14px 0; }
.archive-recovery__summary div { padding: 8px 10px; border-left: 2px solid var(--el-border-color); }
.archive-recovery__summary dt { color: var(--el-text-color-secondary); font-size: 12px; }
.archive-recovery__summary dd { margin: 3px 0 0; font-variant-numeric: tabular-nums; }
.archive-recovery__confirm { display: flex; gap: 8px; align-items: center; margin-top: 14px; font-size: 14px; }
.archive-recovery__execute { margin-top: 10px; padding: 0 12px; border-color: var(--el-color-danger); color: var(--el-color-danger); }
.archive-recovery__scope-setup { margin-top: 12px; }
.archive-recovery__scope-enable { min-height: 32px; margin: 10px 0; padding: 0 12px; border: 1px solid var(--el-color-primary); border-radius: 4px; background: var(--el-fill-color-blank); color: var(--el-color-primary); cursor: pointer; }
.archive-recovery__scope-enable:disabled { cursor: not-allowed; opacity: .55; }
.archive-recovery__job-head, .archive-recovery__job-counts { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.archive-recovery__job-head span, .archive-recovery__job-counts { color: var(--el-text-color-secondary); font-size: 13px; }
.archive-recovery__job-counts { margin-top: 14px; }
.archive-recovery__progress { height: 8px; margin: 7px 0 12px; overflow: hidden; border-radius: 4px; background: var(--el-fill-color); }
.archive-recovery__progress span { display: block; height: 100%; background: var(--el-color-success); transition: width .2s ease; }
.archive-recovery__job-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
.archive-recovery__job-actions button { padding: 0 12px; }
.archive-recovery__job-actions .archive-recovery__job-cancel { border-color: var(--el-color-danger); color: var(--el-color-danger); }
.archive-recovery__mode-button:disabled, .archive-recovery__preview-button:disabled, .archive-recovery__execute:disabled, .archive-recovery__load-more:disabled, .archive-recovery__job-actions button:disabled, .archive-recovery__fields-head button:disabled { cursor: not-allowed; opacity: .55; }

@media (max-width: 700px) {
  .archive-recovery-overlay { padding: 12px; }
  .archive-recovery__entry { grid-template-columns: 1fr auto; }
  .archive-recovery__entry-state { grid-column: 1 / -1; }
  .archive-recovery__scope { grid-template-columns: 1fr; }
  .archive-recovery__summary { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .archive-recovery__preview-button { margin-left: 0; }
}
</style>
