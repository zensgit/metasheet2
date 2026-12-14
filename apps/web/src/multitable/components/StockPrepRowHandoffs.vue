<template>
  <section v-if="list?.available || initialBatchId || error" class="handoffs" :aria-label="t('物料交接', 'Material handoffs')">
    <div class="handoffs__bar">
      <strong>{{ t('物料交接', 'Material handoffs') }}</strong>
      <button v-if="list?.canCreate && selectedIds.length" :disabled="busy" @click="startCreate">
        {{ t('交接选中行', 'Hand off selected rows') }} ({{ selectedIds.length }})
      </button>
      <select v-if="list?.batches.length" :value="batch?.id ?? ''" :disabled="busy"
        :aria-label="t('选择交接批次', 'Select handoff')" @change="chooseBatch">
        <option value="">{{ t('选择交接批次', 'Select handoff') }}</option>
        <option v-for="entry in list.batches" :key="entry.id" :value="entry.id">
          {{ entry.projectNo }} · {{ entry.stepKey }} · {{ entry.id }}
        </option>
      </select>
      <button :disabled="busy" @click="refresh">{{ t('刷新', 'Refresh') }}</button>
    </div>
    <p v-if="error" role="alert">{{ error }}</p>
    <div v-if="createRows" class="handoffs__confirm">
      <p>{{ t('确认本次交接的物料', 'Confirm the materials in this handoff') }} ({{ createRows.length }})</p>
      <ul><li v-for="id in createRows" :key="id">{{ labels[id] || id }}</li></ul>
      <button :disabled="busy" @click="createBatch">{{ t('确认发起交接', 'Confirm handoff') }}</button>
      <button :disabled="busy" @click="createRows = null">{{ t('取消', 'Cancel') }}</button>
    </div>
    <div v-if="batch" class="handoffs__detail">
      <p>{{ batch.projectNo }} · {{ batch.stepKey }} · {{ batchStatus }}
        · {{ noticeName[batch.notification.status] }}</p>
      <div v-for="flow in visibleFlows" :key="flow.id" class="handoffs__flow">
        <span>{{ flow.phase === 'entry' ? t('交接流程', 'Handoff workflow') : t('完工知会', 'Completion notice') }} · {{ flowStatus[flow.status] }}</span>
        <a v-if="flow.instanceId" :href="'/approvals/' + encodeURIComponent(flow.instanceId)">{{ t('查看流程及原始物料', 'View workflow and original materials') }}</a>
        <button v-if="flow.phase === 'entry' ? batch.canRetryEntryFlow : batch.canRetryCompletionCc"
          :disabled="busy" @click="retryFlow(flow)">{{ t('重试本流程', 'Retry workflow') }}</button>
        <p v-if="flow.status === 'blocked'">{{ t('流程未能继续，请核对当前模板配置和人员权限后重试。可撤回的物料会显示撤回操作。', 'The workflow could not continue. Check the current template configuration and participant access before retrying. Materials that can be withdrawn show a Withdraw action.') }}</p>
        <p v-else-if="flow.status === 'returned' && flow.phase === 'entry'">{{ t('流程已退回，可重新发起，或撤回原物料。', 'The workflow was returned. Retry it or withdraw the original materials.') }}</p>
      </div>
      <ul>
        <li v-for="row in batch.rows" :key="row.recordId" class="handoffs__row">
          <button v-if="!row.missing" @click="$emit('open-record', row.recordId)">{{ row.displayName || labels[row.recordId] || row.recordId }}</button>
          <span v-else>{{ row.displayName || labels[row.recordId] || row.recordId }} · {{ t('原物料已失效，请核对', 'Original material unavailable') }}</span>
          <span>{{ rowStatus(row) }}</span>
          <button v-for="action in actions(row)" :key="action" :disabled="busy" @click="editRow(row, action)">{{ actionNames[action] }}</button>
          <StockPrepRowHandoffEditor v-if="editor?.id === row.recordId" :key="row.recordId + editor.action + row.version"
            :row="row" :action="editor.action" :action-names="actionNames" :is-zh="isZh" :busy="busy"
            @submit="update => updateRow(row, update)" @close="editor = null" />
          <details v-if="row.steps.length || row.audit.length">
            <summary>{{ t('办理记录', 'History') }}</summary>
            <ul><li v-for="step in row.steps" :key="step.stepKey">{{ step.stepKey }} · {{ stepName[step.status] }} {{ step.result }}</li></ul>
            <ol><li v-for="(event, i) in row.audit" :key="i">
              <time>{{ event.at }}</time> · {{ event.actorId }} · {{ actionLabel(event.action) }} {{ event.stepKey }} {{ event.reason }} {{ event.result }}
              <ul v-if="event.changes.length"><li v-for="change in event.changes" :key="change.fieldId">
                {{ change.name }} · {{ change.before ?? '—' }} → {{ change.after ?? '—' }}
              </li></ul>
            </li></ol>
          </details>
        </li>
      </ul>
      <button v-if="batch.canComplete" :disabled="busy" @click="completeBatch">{{ t('完成本步交接', 'Complete this step') }}</button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { randomUuid } from '../../utils/uuid'
import type { MultitableApiClient } from '../api/client'
import type { HandoffBatch, HandoffFlow, HandoffList, HandoffRow, HandoffUpdate, RowHandoffAction } from '../api/stock-prep-row-handoffs'
import StockPrepRowHandoffEditor from './StockPrepRowHandoffEditor.vue'

const props = defineProps<{
  sheetId: string; initialBatchId: string; client: MultitableApiClient; isZh: boolean
  selectedIds: string[]; labels: Record<string, string>
}>()
const emit = defineEmits<{ 'open-record': [id: string]; changed: [] }>()
const list = ref<HandoffList | null>(null)
const batch = ref<HandoffBatch | null>(null)
const editor = ref<{ id: string; action: RowHandoffAction } | null>(null)
const createRows = ref<string[] | null>(null)
const busy = ref(false)
const error = ref('')
let epoch = 0
let retry: { key: string; id: string } | null = null
const t = (zh: string, en: string) => props.isZh ? zh : en
const actionNames = computed(() => ({ save: t('保存办理结果', 'Save result'), skip: t('本步无需填写', 'No input needed'),
  withdraw: t('撤回本行', 'Withdraw row'), correct: t('更正', 'Correct'), void: t('作废本行', 'Void row') }))
const stepName = computed(() => ({ pending: t('待办理', 'Pending'), saved: t('已办理', 'Saved'), skipped: t('本步无需填写', 'No input needed') }))
const noticeName = computed(() => ({ pending: t('通知待发送', 'Notification pending'), sent: t('通知已发送', 'Notification sent'),
  failed: t('通知发送失败', 'Notification failed'), not_configured: t('未配置通知', 'Notification not configured') }))
const flowStatus = computed(() => ({ creating: t('正在发起', 'Starting'), pending: t('等待流程处理', 'Awaiting workflow'),
  released: t('已放行交接', 'Handoff released'), returned: t('已退回', 'Returned'), blocked: t('需要处理', 'Needs attention'), completed: t('已完成', 'Completed') }))
const visibleFlows = computed(() => [batch.value?.flows?.entry, batch.value?.flows?.completionCc].filter((flow): flow is HandoffFlow => !!flow))
const batchStatus = computed(() => batch.value?.status === 'completed' ? t('已完成', 'Completed')
  : batch.value?.flows?.entry && batch.value.flows.entry.status !== 'released' ? t('等待交接流程', 'Awaiting handoff workflow') : t('办理中', 'In progress'))
function rowStatus(row: HandoffRow) {
  if (row.status === 'voided') return t('已作废', 'Voided')
  if (row.status === 'withdrawn') return t('已撤回', 'Withdrawn')
  return stepName.value[row.steps.find(step => step.stepKey === batch.value?.stepKey)?.status ?? 'pending']
}
function actions(row: HandoffRow): RowHandoffAction[] {
  const available: RowHandoffAction[] = []
  if (row.canHandle) available.push('save', 'skip')
  if (row.canWithdraw) available.push('withdraw')
  if (row.canCorrect) available.push('correct')
  if (row.canVoid) available.push('void')
  return available
}
function actionLabel(key: string) { return actionNames.value[key as RowHandoffAction] ?? key }
function startCreate() { createRows.value = [...props.selectedIds]; editor.value = null; error.value = '' }
function editRow(row: HandoffRow, action: RowHandoffAction) { editor.value = { id: row.recordId, action }; createRows.value = null; error.value = '' }
async function load(id: string) {
  const revision = ++epoch
  busy.value = true
  error.value = ''
  try {
    const index = await props.client.listStockPrepHandoffs(props.sheetId)
    if (revision !== epoch) return
    list.value = index
    const detail = id && index.available ? await props.client.getStockPrepHandoff(props.sheetId, id) : null
    if (revision === epoch) batch.value = detail
  } catch {
    if (revision === epoch) { batch.value = null; error.value = t('无法读取交接。请核对权限后刷新。', 'Unable to read this handoff. Check access and refresh.') }
  } finally {
    if (revision === epoch) busy.value = false
  }
}
function refresh() { editor.value = null; createRows.value = null; void load(batch.value?.id || props.initialBatchId) }
function chooseBatch(event: Event) {
  if (!(event.target instanceof HTMLSelectElement)) return
  editor.value = null; createRows.value = null; batch.value = null
  void load(event.target.value)
}
watch(() => [props.sheetId, props.initialBatchId], () => {
  list.value = null; batch.value = null; editor.value = null; createRows.value = null; retry = null
  void load(props.initialBatchId)
}, { immediate: true })
onBeforeUnmount(() => { ++epoch })

async function write(key: string, send: (operationId: string) => Promise<HandoffBatch>) {
  if (busy.value) return
  const revision = epoch
  busy.value = true; error.value = ''
  try {
    if (retry?.key !== key) retry = { key, id: randomUuid() }
    const next = await send(retry.id)
    if (revision !== epoch) return
    retry = null; batch.value = next; editor.value = null; createRows.value = null
    if (list.value) list.value.batches = [next, ...list.value.batches.filter(item => item.id !== next.id)]
    emit('changed')
  } catch (cause) {
    if (revision !== epoch) return
    if ((cause as { status?: number })?.status === 409) {
      editor.value = null
      retry = null
      await load(batch.value?.id || props.initialBatchId)
      if (!error.value) error.value = t('办理状态已变更。请核对最新记录，再选择可用操作。', 'The handoff changed. Review its current status before choosing an action.')
    } else {
      error.value = t('提交未确认。可重试同一操作，或刷新核对最新办理状态。', 'Submission unconfirmed. Retry the same action or refresh to check its status.')
    }
  } finally {
    if (revision === epoch) busy.value = false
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
  if (!current?.canComplete) return
  void write(JSON.stringify(['complete', current.id, current.version]),
    operationId => props.client.completeStockPrepHandoff(props.sheetId, current.id, operationId, current.version))
}
function retryFlow(flow: HandoffFlow) {
  const current = batch.value
  if (!current || !(flow.phase === 'entry' ? current.canRetryEntryFlow : current.canRetryCompletionCc)) return
  void write(JSON.stringify(['retry-flow', current.id, current.version, flow.id]),
    operationId => props.client.retryStockPrepFlow(props.sheetId, current.id, operationId, current.version, flow.phase, flow.id))
}
</script>

<style scoped>
.handoffs { display: grid; gap: .5rem; padding: .5rem 1rem; border-block-end: 1px solid var(--mt-border, #d1d5db); }
.handoffs__bar { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
.handoffs__detail, .handoffs__confirm { max-height: 48vh; overflow: auto; }
.handoffs__row { padding-block: .4rem; }
.handoffs__row > button, .handoffs__row > span { margin-inline-end: .5rem; }
.handoffs__flow { padding: .5rem; border: 1px solid var(--mt-border, #d1d5db); }
.handoffs__flow > a, .handoffs__flow > button { margin-inline-start: .75rem; }
</style>
