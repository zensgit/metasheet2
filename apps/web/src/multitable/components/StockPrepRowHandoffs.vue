<template>
  <section
    v-if="list?.available || initialBatchId || error || pendingLink" v-handoff-session
    class="handoffs" :aria-label="t('物料交接', 'Material handoffs')">
    <StockPrepLightFill
      v-if="showFill && fillPage" :page="fillPage" :client="client" :sheet-id="sheetId" :is-zh="isZh"
      @available="fillAvailable = $event" @open-record="checkSession() && emit('open-record', $event)" />
    <div v-if="showFill && fillAvailable !== false" class="handoffs__bar">
      <button
        v-if="list?.canCreate || batchOptions.length" type="button" :aria-expanded="showSequence"
        @click="showSequence = !showSequence">
        {{ showSequence ? t('收起顺序交接', 'Hide sequential handoffs') : t('顺序交接与历史批次', 'Sequential handoffs and history') }}
      </button>
      <button type="button" @click="refresh">{{ t('刷新', 'Refresh') }}</button>
    </div>
    <div v-if="!showFill || fillAvailable === false || showSequence" class="handoffs__bar">
      <strong>{{ t('物料交接', 'Material handoffs') }}</strong>
      <small v-if="list?.canCreate && needsReselect">{{ t('账号或表已变更，请清空勾选后重新选择物料。', 'The session or table changed. Clear the selection and reselect materials.') }}</small>
      <button v-else-if="list?.canCreate && selectedIds.length" :disabled="locked" @click="startCreate">
        {{ t('交接选中行', 'Hand off selected rows') }} ({{ selectedIds.length }})
      </button>
      <select
        v-if="batchOptions.length" :value="batch?.id ?? ''" :disabled="locked"
        :aria-label="t('选择交接批次', 'Select handoff')" @change="chooseBatch">
        <option value="">{{ t('选择交接批次', 'Select handoff') }}</option>
        <option v-for="entry in batchOptions" :key="entry.id" :value="entry.id" :title="entry.id">
          {{ entry.projectNo }} · {{ roleName(entry.stepKey) }} · {{ entry.status === 'completed' ? t('已完成', 'Completed') : t('未完成', 'Open') }} · {{ entry.reference }}
        </option>
      </select>
      <button v-if="!showFill || fillAvailable === false" :disabled="locked" @click="refresh">{{ t('刷新', 'Refresh') }}</button>
    </div>
    <div v-if="pendingLink" class="handoffs__notice" role="status" data-testid="handoff-pending-link">
      <span>{{ submitting
        ? t('收到新的交接通知。正在提交原交接，请等待结果。', 'New handoff received. Waiting for the current submission.')
        : hasDraft
          ? t('收到新的交接通知。请先完成或取消当前编辑，再打开新交接。', 'Finish or cancel your work before opening the new handoff.')
          : t('有新的交接通知待打开。', 'There is a new handoff to open.') }}</span>
      <button type="button" data-testid="handoff-open-pending" :disabled="locked" @click="openPending">
        {{ t('打开新交接', 'Open new handoff') }}
      </button>
    </div>
    <p v-if="error" role="alert">{{ error }}</p>
    <small v-else-if="fillPageInvalid && fillPage">
      {{ t('账号或工作区已变更，请重新打开多维表查看填写进度。', 'Reopen the grid to see field progress after changing accounts or workspaces.') }}
    </small>
    <div v-if="createRows" class="handoffs__confirm">
      <p>{{ t('确认本次交接的物料', 'Confirm the materials in this handoff') }} ({{ createRows.length }})</p>
      <ul><li v-for="id in createRows" :key="id">{{ labels[id] || id }}</li></ul>
      <button :disabled="busy" @click="createBatch">{{ t('确认发起交接', 'Confirm handoff') }}</button>
      <button :disabled="busy" @click="createRows = null">{{ t('取消', 'Cancel') }}</button>
    </div>
    <div v-if="batch" class="handoffs__detail">
      <div v-if="batch.id === initialBatchId && progress && !pendingLink" class="handoffs__notice" aria-live="polite" data-testid="handoff-linked-summary">
        <span v-if="batch.status === 'completed'">{{ t('通知中的交接已完成，可查看岗位进度和办理记录。', 'This handoff is complete. Review progress and history below.') }}</span>
        <span v-else-if="entryBarrier">{{ entryBarrier }}{{ t('，岗位尚未开始办理。', '. Work has not started yet.') }}</span>
        <span v-else-if="canComplete">{{ t('本步已可交接，请核对整批后点击“完成本步交接”。', 'This step is ready. Check the entire batch, then select Complete this step.') }}</span>
        <template v-else-if="progress.counts.mine">
          <span>{{ t('已打开通知中的交接。你可办理', 'You can handle') }} {{ progress.counts.mine }} {{ t('行，点“保存办理结果”填写。', 'rows. Choose Save result to enter details.') }}</span>
          <button v-if="filter !== 'mine'" type="button" :disabled="locked" data-testid="handoff-show-mine" @click="filter = 'mine'">{{ t('只看我可办理', 'Show my actionable rows') }}</button>
        </template>
        <span v-else>{{ t('已打开通知中的交接。当前没有你可办理的物料，可核对岗位进度。', 'Handoff opened. No rows currently need your input. Review progress below.') }}</span>
      </div>
      <div class="handoffs__summary">
        <strong>{{ batch.projectNo }} · {{ roleName(batch.stepKey) }} · {{ batchStatus }}</strong>
        <span>{{ t('最近通知', 'Latest notification') }} ·
          <template v-if="batch.notification.stepKey">{{ roleName(batch.notification.stepKey) }} · </template>
          {{ noticeLabel }}
        </span>
      </div>
      <div v-for="{ flow, status, hint } in visibleFlows" :key="flow.id" class="handoffs__flow">
        <span>{{ flow.phase === 'entry' ? t('交接流程', 'Handoff workflow') : t('完工知会', 'Completion notice') }} · {{ status }}</span>
        <a v-if="flow.instanceId" :href="'/approvals/' + encodeURIComponent(flow.instanceId)">{{ t('查看流程及原始物料', 'View workflow and original materials') }}</a>
        <button
          v-if="canRetry(flow)"
          :disabled="locked" @click="retryFlow(flow)">{{ t('重试本流程', 'Retry workflow') }}</button>
        <p v-if="hint">{{ hint }}</p>
      </div>
      <StockPrepRowHandoffProgress
        v-if="progress" v-model="filter" :progress="progress" :disabled="locked"
        :is-zh="isZh" :completed="batch.status === 'completed'" :entry-barrier="entryBarrier" />
      <small v-if="batch.status === 'open' && !entryBarrier && !canComplete && progress?.active && !progress.counts.pending">
        {{ t('可见的有效物料均有本步结果，整批尚未交接。请由当前岗位核对整批状态和权限。', 'All visible active rows have results. The current step is still open. Ask the current handler to check the entire batch and access.') }}
      </small>
      <ul v-if="filteredRows.length" class="handoffs__materials">
        <li v-for="row in filteredRows" :key="row.recordId" class="handoffs__row">
          <button v-if="!row.missing" :disabled="locked" @click="checkSession() && $emit('open-record', row.recordId)">{{ row.displayName || row.recordId }}</button>
          <span v-else>{{ row.displayName || row.recordId }} · {{ t('原物料已失效，请核对', 'Original material unavailable') }}</span>
          <span>{{ rowStatus(row) }}</span>
          <button v-for="action in actions(row)" :key="action" :disabled="locked" @click="editRow(row, action)">{{ actionNames[action] }}</button>
          <StockPrepRowHandoffEditor
            v-if="editor?.id === row.recordId" :key="row.recordId + editor.action + row.version"
            :row="row" :action="editor.action" :action-names="actionNames" :is-zh="isZh" :busy="busy"
            :review="editor.review" @reload-material="reloadMaterial"
            :breaks-entry-selection="!!entryBarrier && !selectionChanged"
            @submit="update => updateRow(row, update)" @close="editor = null" />
          <details v-if="row.steps.length || row.audit.length">
            <summary>{{ t('办理记录', 'History') }}</summary>
            <ul><li v-for="step in row.steps" :key="step.stepKey">{{ roleName(step.stepKey) }} · {{ outcome(row, step) }} {{ step.result }}</li></ul>
            <ol><li v-for="(event, i) in row.audit" :key="i">
              <time :datetime="event.at">{{ eventTime(event.at) }}</time> · {{ event.actorId }} · {{ actionLabel(event.action) }} {{ event.stepKey && roleName(event.stepKey) }} {{ event.reason }} {{ event.result }}
              <ul v-if="event.changes.length"><li v-for="change in event.changes" :key="change.fieldId">
                {{ change.name }} · {{ change.before ?? '—' }} → {{ change.after ?? '—' }}
              </li></ul>
            </li></ol>
          </details>
        </li>
      </ul>
      <div v-if="canComplete" class="handoffs__bar">
        <button :disabled="locked" @click="completeBatch">{{ t('完成本步交接', 'Complete this step') }}</button>
        <small>{{ t('完成本步交接作用于整批，与当前筛选无关。', 'Completing this step applies to the whole handoff regardless of the filter.') }}</small>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useStockPrepHandoffSession } from '../useStockPrepHandoffSession'
import { stockPrepHandoffStepPlain } from '../../services/integration/stockPreparation/plainLanguage'
import { randomUuid } from '../../utils/uuid'
import type { MultitableApiClient } from '../api/client'
import type { HandoffBatch, HandoffFlow, HandoffList, HandoffMaterialReview, HandoffRow, HandoffUpdate, RowHandoffAction } from '../api/stock-prep-row-handoffs'
import StockPrepRowHandoffEditor from './StockPrepRowHandoffEditor.vue'
import StockPrepRowHandoffProgress from './StockPrepRowHandoffProgress.vue'
import StockPrepLightFill from './StockPrepLightFill.vue'
import type { StockPrepFillPage } from '../stockPrepLightFill'
import { handoffProgress, type HandoffRowFilter } from '../stockPrepHandoffProgress'

const props = defineProps<{
  sheetId: string; initialBatchId: string; client: MultitableApiClient; isZh: boolean
  selectedIds: string[]; labels: Record<string, string>
  displayedRecords?: readonly { id: string; version: number }[]
  fillPage?: StockPrepFillPage | null
}>()
const emit = defineEmits<{ 'open-record': [id: string]; changed: [] }>()
const list = ref<HandoffList | null>(null)
const batch = ref<HandoffBatch | null>(null)
const batchOptions = computed(() => {
  const summaries = list.value?.batches ?? []
  const selected = batch.value
  const items = selected && !summaries.some(item => item.id === selected.id) ? [selected, ...summaries] : summaries
  // A shortened reference identifies this handoff, never a PLM batch number.
  const counts = new Map<string, number>()
  for (const { id } of items) {
    const key = id.slice(0, 8)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return items.map(({ id, projectNo, stepKey, status }) => {
    const key = id.slice(0, 8)
    return { id, projectNo, stepKey, status, reference: counts.get(key) === 1 ? key : id }
  })
})
const editor = ref<{ id: string; action: RowHandoffAction; review?: HandoffMaterialReview | null } | null>(null)
const createRows = ref<string[] | null>(null)
const busy = ref(false)
const submitting = ref(false)
const pendingLink = ref('')
// The URL may already point at a second batch while the first is still being edited.
// Refresh and conflict recovery must continue to address the one actually opened.
let targetId = ''
const needsReselect = ref(false)
watch(() => props.selectedIds.length, count => { if (!count) needsReselect.value = false })
const hasDraft = computed(() => !!editor.value || !!createRows.value)
const locked = computed(() => busy.value || hasDraft.value)
const fillAvailable = ref<boolean | null>(null)
// A handoff refresh only reloads its index. The parent grid can still hold
// the previous account's labels, including when the row IDs happen to match.
const fillPageInvalid = ref(false)
const showSequence = ref(false)
const showFill = computed(() => !!props.fillPage && !fillPageInvalid.value && !!list.value?.available &&
  !props.initialBatchId && !batch.value && !locked.value && !needsReselect.value && !pendingLink.value && !error.value)
watch(showFill, visible => { if (!visible) fillAvailable.value = null })
function discardDraft() {
  if (submitting.value) return
  editor.value = null
  createRows.value = null
}
defineExpose({ hasDraft, submitting, discardDraft })
const filter = ref<HandoffRowFilter>('all')
const progress = computed(() => batch.value && handoffProgress(batch.value))
const filteredRows = computed(() => {
  const snapshot = progress.value
  return snapshot ? batch.value!.rows.filter(row => snapshot.matches(row, filter.value)) : []
})
const error = ref('')
let epoch = 0
let retry: { key: string; id: string } | null = null
const t = (zh: string, en: string) => props.isZh ? zh : en
const actionNames = computed(() => ({ save: t('保存办理结果', 'Save result'), skip: t('本步无需填写', 'No input needed'),
  withdraw: t('撤回本行', 'Withdraw row'), correct: t('更正', 'Correct'), void: t('作废本行', 'Void row') }))
const stepName = computed(() => ({ pending: t('待办理', 'Pending'), saved: t('已保存', 'Saved'), skipped: t('本步无需填写', 'No input needed') }))
// Only 'sent' requires every notification for the operation to have succeeded.
const noticeName = computed(() => ({
  pending: t('仍有通知待发送', 'At least one notification is pending'),
  sent: t('通知已发送', 'Notification sent'),
  failed: t('有通知发送失败或结果未确认', 'At least one notification failed or its status is unknown'),
  not_configured: t('有通知因缺少配置未发送', 'At least one notification was skipped due to missing settings'),
}))
const flowStatus = computed(() => ({ creating: t('正在发起', 'Starting'), pending: t('等待流程处理', 'Awaiting workflow'),
  released: t('已放行交接', 'Handoff released'), returned: t('已退回', 'Returned'), blocked: t('需要处理', 'Needs attention'), completed: t('已完成', 'Completed') }))
const visibleFlows = computed(() => [batch.value?.flows?.entry, batch.value?.flows?.completionCc]
  .filter((flow): flow is HandoffFlow => !!flow)
  .map(flow => ({
    flow, hint: flowHint(flow),
    status: flow.phase === 'completion_cc' && flow.status === 'completed'
      ? t('已发起', 'Initiated') : flowStatus.value[flow.status],
  })))
const entryBarrier = computed(() => {
  const entry = batch.value?.flows?.entry
  if (!entry || entry.status === 'released' || batch.value?.status !== 'open') return ''
  if (entry.status === 'returned') return t('流程已退回', 'Workflow returned')
  if (entry.status === 'blocked') return t('流程受阻', 'Workflow blocked')
  return t('等待放行', 'Awaiting release')
})
const noticeLabel = computed(() => {
  const notice = batch.value?.notification
  if (!notice) return ''
  // No notice is queued until entry release. This says nothing about channel configuration.
  if (!notice.stepKey && notice.status === 'not_configured') {
    return entryBarrier.value ? t('尚未通知首岗', 'First step not notified yet') : t('暂无岗位通知', 'No step notifications yet')
  }
  return noticeName.value[notice.status]
})
const batchStatus = computed(() => {
  if (batch.value?.status !== 'completed') return entryBarrier.value || t('办理中', 'In progress')
  return batch.value.flows?.completionCc?.status === 'blocked'
    ? t('已完成 · 知会受阻', 'Completed · Notice blocked') : t('已完成', 'Completed')
})
const canComplete = computed(() => batch.value?.status === 'open' && !entryBarrier.value &&
  batch.value.canComplete === true && progress.value?.counts.pending === 0 && !progress.value.counts.missing)
const selectionChanged = computed(() => batch.value?.rows.some(row => row.status !== 'active'))
function canRetry(flow: HandoffFlow) {
  const current = batch.value
  if (!current || !['returned', 'blocked'].includes(flow.status)) return false
  if (flow.phase === 'entry') return current.status === 'open' && current.flows?.entry?.id === flow.id &&
    current.canRetryEntryFlow === true && !selectionChanged.value
  return flow.phase === 'completion_cc' && current.status === 'completed' && current.flows?.completionCc?.id === flow.id &&
    current.canRetryCompletionCc === true
}
function flowHint(flow: HandoffFlow) {
  if (flow.phase === 'completion_cc') {
    if (flow.status === 'completed') return t('知会流程已建立，不代表收件人已读。', 'The notice was created. Recipient read status is unknown.')
    if (flow.status !== 'blocked') return ''
    return canRetry(flow)
      ? t('交接已完成，无需重新填写。请核对知会模板和收件人后重试。', 'Work is complete. No need to re-enter results. Check the notice template and recipients before retrying.')
      : t('交接已完成，无需重新填写。请联系流程负责人核对完工知会。', 'Work is complete. No need to re-enter results. Ask the workflow owner to check the notice.')
  }
  if (flow.status === 'pending') {
    if (flow.releaseOn === 'human_approved') return t('指定审批节点通过后，首岗开始办理。', 'The first step starts when the designated approval is granted.')
    if (flow.releaseOn === 'handler_completed') return t('指定办理节点完成后，首岗开始办理。', 'The first step starts when the designated workflow task is complete.')
  }
  if (flow.status !== 'blocked' && flow.status !== 'returned') return ''
  if (selectionChanged.value) return t('原物料清单已变动，本批不能重新送审。', 'The original selection changed. This batch cannot be resubmitted.')
  if (canRetry(flow)) return flow.status === 'returned'
    ? t('请核对退回原因，再重新发起流程。', 'Review the reason for return before resubmitting.')
    : t('请核对流程模板和人员权限后重试。', 'Check the workflow template and participant access before retrying.')
  return t('当前无法重试，请核对流程和物料权限。', 'Retry is unavailable. Check the workflow and material access.')
}
function roleName(key: string) { return stockPrepHandoffStepPlain(key)?.[props.isZh ? 'zh' : 'en'] ?? key }
function outcome(row: HandoffRow, step: HandoffRow['steps'][number]) {
  if (step.status !== 'pending') return stepName.value[step.status]
  if (row.status !== 'active' || row.missing) return t('无办理结果', 'No result')
  const phase = progress.value?.steps.find(item => item.stepKey === step.stepKey)?.phase
  if (phase === 'waiting') return entryBarrier.value
  if (phase === 'future') return batch.value?.status === 'completed' ? t('未进入', 'Not reached') : t('未轮到', 'Upcoming')
  return phase === 'current' ? stepName.value.pending : t('无办理结果', 'No result')
}
function rowStatus(row: HandoffRow) {
  if (row.status === 'voided') return t('已作废', 'Voided')
  if (row.status === 'withdrawn') return t('已撤回', 'Withdrawn')
  if (row.missing) return t('不计入进度', 'Excluded from progress')
  const step = row.steps.find(item => item.stepKey === batch.value?.stepKey)
  return step ? outcome(row, step) : t('状态待核对', 'Check status')
}
function actions(row: HandoffRow): RowHandoffAction[] {
  const available: RowHandoffAction[] = []
  if (progress.value?.matches(row, 'mine')) available.push('save', 'skip')
  const entryStatus = batch.value?.flows?.entry?.status
  if (row.canWithdraw === true && (!entryBarrier.value || entryStatus === 'returned' || entryStatus === 'blocked')) available.push('withdraw')
  if (entryBarrier.value) return available
  if (row.canCorrect) available.push('correct')
  if (row.canVoid) available.push('void')
  return available
}
const clock = computed(() => new Intl.DateTimeFormat(props.isZh ? 'zh-CN' : 'en', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
}))
function eventTime(value: string) {
  const instant = Date.parse(value)
  return Number.isFinite(instant) && value.includes('T') ? clock.value.format(instant) : value
}
function actionLabel(key: string) {
  if (key === 'create') return t('发起交接', 'Created handoff')
  if (key === 'complete') return t('完成本步交接', 'Completed step')
  if (key === 'entry_release') return t('流程放行', 'Workflow released')
  if (key === 'flow_retry') return t('重试流程', 'Retried workflow')
  return actionNames.value[key as RowHandoffAction] ?? key
}
function startCreate() {
  if (needsReselect.value || !checkSession()) return
  createRows.value = [...props.selectedIds]; editor.value = null; error.value = ''
}
function editRow(row: HandoffRow, action: RowHandoffAction) {
  if (locked.value || !checkSession()) return
  editor.value = { id: row.recordId, action }; createRows.value = null; error.value = ''
  if (action === 'withdraw' || action === 'void' || row.recordVersion == null) return
  // The batch can refresh independently of the grid, including for unselected rows.
  const displayed = props.displayedRecords ?? props.fillPage?.rows
  if (displayed && displayed.find(record => record.id === row.recordId)?.version !== row.recordVersion) {
    void reloadMaterial()
  }
}
function clearScope(keepPending = false) {
  ++epoch
  showSequence.value = false
  fillAvailable.value = null
  list.value = null; batch.value = null; editor.value = null; createRows.value = null
  filter.value = 'all'; retry = null; busy.value = false
  submitting.value = false
  if (!keepPending) pendingLink.value = ''
}
const { checkSession, vHandoffSession } = useStockPrepHandoffSession(() => {
  fillPageInvalid.value = true
  // A queued notification was never accepted. Even a second login must not silently
  // turn that discarded URL into a refresh target.
  if (pendingLink.value || targetId !== props.initialBatchId) targetId = ''
  clearScope()
  needsReselect.value = !!props.selectedIds.length
  error.value = t('账号或权限已变化，请刷新交接。', 'Your session changed. Refresh handoffs.')
})
function current(revision: number) { return revision === epoch && checkSession() }
onBeforeUnmount(() => { ++epoch })
function acceptDetail(detail: HandoffBatch, expected: string | null) {
  if (!detail?.id || detail.sheetId !== props.sheetId || (expected !== null && detail.id !== expected)
    || !detail.notification || !handoffProgress(detail)) return false
  const previous = batch.value
  if (previous?.id !== detail.id || previous.stepKey !== detail.stepKey || previous.status !== detail.status) filter.value = 'all'
  batch.value = detail
  targetId = detail.id
  return true
}
function unavailable() {
  clearScope(true)
  error.value = t('暂时无法查看该交接，请核对账号、表和权限后刷新。', 'This handoff is unavailable. Check your account, table and access before refreshing.')
}
async function load(id: string, afterConflict = false) {
  if (!checkSession()) return
  targetId = id
  const revision = ++epoch
  busy.value = true
  error.value = ''
  try {
    const index = await props.client.listStockPrepHandoffs(props.sheetId)
    if (!current(revision)) return
    if (index.available !== true) {
      if (id) unavailable()
      else clearScope(true)
      return
    }
    if (id) {
      const detail = await props.client.getStockPrepHandoff(props.sheetId, id)
      if (!current(revision)) return
      if (!acceptDetail(detail, id)) throw new Error('Invalid handoff detail')
    } else {
      batch.value = null
      filter.value = 'all'
    }
    list.value = index
    if (afterConflict) error.value = t('办理状态已变更。请核对最新记录，再选择可用操作。', 'The handoff changed. Review its current status before choosing an action.')
  } catch {
    if (current(revision)) unavailable()
  } finally {
    if (revision === epoch) busy.value = false
  }
}
function refresh() { if (!locked.value) void load(targetId) }
function chooseBatch(event: Event) {
  if (!(event.target instanceof HTMLSelectElement) || locked.value || !checkSession()) return
  batch.value = null
  if (pendingLink.value === event.target.value) pendingLink.value = ''
  void load(event.target.value)
}
function openPending() {
  if (locked.value || !pendingLink.value || !checkSession()) return
  const id = pendingLink.value
  clearScope()
  void load(id)
}
watch([() => props.sheetId, () => props.initialBatchId, () => props.client], ([sheet, id, client], [oldSheet, oldId, oldClient]) => {
  if (!checkSession()) return
  const sameTable = sheet === oldSheet && client === oldClient
  if (sameTable && (hasDraft.value || submitting.value || (id && (pendingLink.value || id === batch.value?.id)))) {
    pendingLink.value = id === targetId ? '' : id
    return
  }
  if (sameTable && !id) {
    // The URL stopped pointing at this table. Do not trigger another read of the outgoing one.
    const index = list.value
    clearScope()
    targetId = ''
    error.value = ''
    list.value = index
    return
  }
  if (oldSheet !== undefined && !sameTable) needsReselect.value = !!props.selectedIds.length
  const requested = !sameTable && id === oldId && targetId !== id ? '' : id
  clearScope()
  void load(requested)
}, { immediate: true })

// Read the current material without replacing the handoff, its item version or the draft.
async function reloadMaterial() {
  const editing = editor.value
  if (!editing || !checkSession()) return
  const revision = epoch
  busy.value = true
  editing.review = null
  try {
    const ctx = await props.client.getStockPrepHandoffMaterial(editing.id, { sheetId: props.sheetId })
    if (!current(revision) || editor.value !== editing) return
    if (ctx.sheet.id !== props.sheetId || ctx.record.id !== editing.id ||
      !Number.isSafeInteger(ctx.record.version) || ctx.record.version < 0) return
    const fields: HandoffMaterialReview['fields'] = []
    for (const { id, name } of ctx.fields) {
      if (ctx.fieldPermissions?.[id]?.visible === false || !Object.hasOwn(ctx.record.data, id)) continue
      const value = ctx.record.data[id]
      if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        fields.push({ id, name, value })
      }
    }
    if (fields.length) editing.review = { version: ctx.record.version, fields }
  } catch (cause) {
    if (!current(revision) || editor.value !== editing) return
    const status = (cause as { status?: number })?.status
    if (status === 401 || status === 403 || status === 404 || status === 410) unavailable()
  } finally {
    if (revision === epoch) busy.value = false
  }
}

async function write(key: string, send: (operationId: string) => Promise<HandoffBatch>) {
  if (busy.value || !checkSession()) return
  const revision = epoch
  const expected = createRows.value ? null : batch.value?.id
  if (expected === undefined) return
  busy.value = true; submitting.value = true; error.value = ''
  try {
    if (retry?.key !== key) retry = { key, id: randomUuid() }
    const next = await send(retry.id)
    if (!current(revision)) return
    if (!acceptDetail(next, expected)) {
      clearScope(true)
      error.value = t('无法核对提交结果，请刷新交接后查看。', 'Unable to verify the result. Refresh handoffs to check.')
      return
    }
    retry = null; editor.value = null; createRows.value = null
    const { id, projectNo, status, stepKey } = next
    if (list.value) list.value = {
      ...list.value, batches: [{ id, projectNo, status, stepKey }, ...list.value.batches.filter(item => item.id !== id)],
    }
    emit('changed')
  } catch (cause) {
    if (!current(revision)) return
    const status = (cause as { status?: number })?.status
    if (status === 401 || status === 403 || status === 404 || status === 410) {
      unavailable()
    } else if (status === 409 && editor.value && (cause as { code?: string }).code === 'STOCK_PREP_HANDOFF_MATERIAL_CHANGED') {
      retry = null
      await reloadMaterial()
    } else if (status === 409) {
      editor.value = null; createRows.value = null
      submitting.value = false
      retry = null
      await load(targetId, true)
      if (current(revision + 1) && batch.value?.id === expected && (cause as { code?: string }).code === 'STOCK_PREP_HANDOFF_MATERIAL_CHANGED') {
        error.value = t('请核对最新物料，更正结果后再完成交接。', 'Review the current materials and correct the results before completing the handoff.')
      }
    } else {
      error.value = t('提交未确认。可重试同一操作，也可先取消编辑，再刷新核对最新办理状态。', 'Submission unconfirmed. Retry the same action, or cancel editing and refresh to check its status.')
    }
  } finally {
    if (revision === epoch) { busy.value = false; submitting.value = false }
  }
}
function createBatch() {
  if (!createRows.value?.length) return
  const ids = [...createRows.value]
  void write(JSON.stringify(['create', ids]), id => props.client.createStockPrepHandoff(props.sheetId, id, ids))
}
function updateRow(row: HandoffRow, update: Omit<HandoffUpdate, 'operationId'>) {
  const id = batch.value?.id
  if (!id) return
  void write(JSON.stringify([id, row.recordId, update]),
    operationId => props.client.updateStockPrepHandoffRow(props.sheetId, id, row.recordId, { ...update, operationId }))
}
function completeBatch() {
  const current = batch.value
  if (!current || !canComplete.value) return
  void write(JSON.stringify(['complete', current.id, current.version]),
    operationId => props.client.completeStockPrepHandoff(props.sheetId, current.id, operationId, current.version))
}
function retryFlow(flow: HandoffFlow) {
  const current = batch.value
  if (!current || !canRetry(flow)) return
  void write(JSON.stringify(['retry-flow', current.id, current.version, flow.id]),
    operationId => props.client.retryStockPrepFlow(props.sheetId, current.id, operationId, current.version, flow.phase, flow.id))
}
</script>

<style scoped>
.handoffs { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; gap: .5rem; padding: .5rem 1rem; border-block-end: 1px solid var(--mt-border, #d1d5db); overflow-wrap: anywhere; }
.handoffs__bar, .handoffs__summary { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
.handoffs__summary { justify-content: space-between; padding-block: .25rem .65rem; }
.handoffs__notice { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; padding: .4rem .6rem; margin-bottom: .4rem; background: var(--mt-surface-raised, #eff6ff); border-inline-start: 3px solid var(--mt-primary, #2563eb); }
.handoffs__bar, .handoffs__bar select, .handoffs button { min-width: 0; max-width: 100%; }
.handoffs__detail, .handoffs__confirm { max-height: 48vh; overflow: auto; }
.handoffs__materials { padding: 0; margin-block: .5rem; list-style: none; }
.handoffs__row { padding-block: .4rem; border-top: 1px solid var(--mt-border, #d1d5db); }
.handoffs__row > button, .handoffs__row > span { margin-inline-end: .5rem; }
.handoffs__flow { padding: .5rem; border: 1px solid var(--mt-border, #d1d5db); }
.handoffs__flow > a, .handoffs__flow > button { margin-inline-start: .75rem; }
</style>
