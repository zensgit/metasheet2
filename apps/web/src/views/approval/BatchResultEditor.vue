<template>
  <section class="batch-results" aria-label="逐条办理结果" data-testid="batch-result-editor">
    <h4>{{ tr('逐条办理结果', 'Results for each record') }}</h4>
    <p v-if="handling?.round && !blockedMessage">{{ tr('填写后点击“保存结果并回表”，结果立即写入来源表。全部记录保存后，再点击流程的“办理”完成当前环节。', 'Save results to write them to the source table immediately. After every record is saved, use Handle to complete this workflow step.') }}</p>
    <p v-if="handling?.round" role="status">{{ tr(`本环节已保存 ${saved.size} / ${rows.length} 条。`, `${saved.size} / ${rows.length} records saved in this step.`) }}</p>
    <p v-if="blockedMessage" role="alert">{{ blockedMessage }}</p>
    <p v-else-if="!handling?.round">{{ tr('当前没有可办理的环节。', 'There is no active handling step for you.') }}</p>
    <template v-if="handling?.round">
      <div v-if="!blockedMessage" class="batch-results__actions">
        <label><input type="checkbox" :checked="allSelected" :disabled="editingLocked || !editableIds.length" @change="selectAll" />{{ tr('全选可填写记录', 'Select editable records') }}</label>
        <MtButton :disabled="editingLocked || !selected.length" @click="bulkOpen = true">{{ tr('批量填写结果', 'Bulk fill results') }}</MtButton>
        <MtButton variant="primary" :disabled="editingLocked || !selected.length" @click="saveSelection">{{ busy ? tr('保存中…', 'Saving…') : tr('保存结果并回表', 'Save results to table') }}</MtButton>
      </div>
      <p v-if="!blockedMessage">{{ tr('批量填写先填入下方，保存后才回表。带 * 的结果每条必填；已保存的内容不会随流程撤销自动恢复。', 'Bulk fill updates the draft below; saving writes to the table. * marks required results. Revoking the workflow does not undo saved results.') }}</p>
      <div class="batch-results__scroll"><table :key="activeRound"><thead><tr><th>{{ tr('记录', 'Record') }}</th><th v-for="field in handling.fields" :key="field.id">{{ field.name }}{{ handling.requiredFieldIds.includes(field.id) ? ' *' : '' }}</th><th>{{ tr('状态', 'Status') }}</th></tr></thead>
        <tbody><tr v-for="(row, index) in rows" :key="row.id" :data-result-row="row.id">
          <td><label><input v-model="selected" type="checkbox" :value="row.id" :disabled="editingLocked || !editable(row.id)" />{{ recordLabel(row, index) }}</label></td>
          <td v-for="field in handling.fields" :key="field.id"><fieldset :disabled="editingLocked || !editable(row.id)"><MetaCellEditor :field="field" :model-value="row.data[field.id]" @update:model-value="edit(row.id, field.id, $event)" /></fieldset></td>
          <td>{{ saved.has(row.id) ? tr('已回表', 'Saved') : tr('待保存', 'Unsaved') }}<span v-if="!editable(row.id)"> · {{ tr('只读', 'Read only') }}</span></td>
        </tr></tbody></table></div>
    </template>
    <p v-if="error" role="alert">{{ error }}</p>
    <div v-if="outcome" role="status"><p>{{ tr(`本次成功 ${outcome.updated.length} 条，失败 ${outcome.failed.length} 条。`, `Saved ${outcome.updated.length}; failed ${outcome.failed.length}.`) }}</p><p v-for="item in outcome.failed" :key="item.recordId">{{ labelById(item.recordId) }} · {{ item.reason }}</p></div>
    <div v-if="pending && !blockedMessage" class="batch-results__actions">
      <MtButton :disabled="requestLocked" @click="submitPending">{{ tr('只重试未成功项', 'Retry unsuccessful records only') }}</MtButton>
      <MtButton :disabled="requestLocked" @click="refreshFailed">{{ tr('重新读取未成功项后修改', 'Reload unsuccessful records to edit') }}</MtButton>
    </div>
    <MetaBulkFillDialog v-if="bulkOpen && !editingLocked && handling?.round && !blockedMessage" :visible="true" :fields="handling.fields" :rows="rows" :record-ids="selected" :can-edit="true" :sheet-id="context.sheetId" @cancel="bulkOpen = false" @apply="applyBulk" />
  </section>
</template>
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { BatchPushContext, BatchResultHandling, BatchResultOutcome, BatchResultSave } from '../../multitable/api/batch-push'
import type { CellChange, MetaRecord } from '../../multitable/types'
import { multitableClient } from '../../multitable/api/client'
import MetaCellEditor from '../../multitable/components/cells/MetaCellEditor.vue'
import MetaBulkFillDialog from '../../multitable/components/MetaBulkFillDialog.vue'
import { MtButton } from '../../multitable/ui'
import { randomUuid } from '../../utils/uuid'
import { formatUserFieldValue, userFieldValueIds } from '../../approvals/detailField'
import { ensureUserNamesResolved, getResolvedUserName } from '../../approvals/directoryResolve'
const props = defineProps<{
  instanceId: string
  context: BatchPushContext
  isZh: boolean
  refreshing?: boolean
  contextGeneration?: number
}>()
const emit = defineEmits<{ (event: 'source-updated', context: BatchPushContext | null, contextGeneration?: number): void }>()
const rows = ref<MetaRecord[]>([])
const handling = ref<BatchResultHandling | null>(null)
const selected = ref<string[]>([])
const draftFields = ref(new Map<string, Set<string>>())
const acknowledged = ref(new Set<string>())
const busy = ref(false)
const bulkOpen = ref(false)
const error = ref('')
const pending = ref<BatchResultSave | null>(null)
const outcome = ref<BatchResultOutcome | null>(null)
const activeRound = ref('')
const requestLocked = computed(() => busy.value || props.refreshing)
const editingLocked = computed(() => requestLocked.value || !!pending.value)
let generation = 0
let resumeSourceRead: (() => void) | undefined

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value))
const tr = (zh: string, en: string) => props.isZh ? zh : en
const blockedMessage = computed(() => {
  switch (handling.value?.blockedReason) {
    case 'result_fields_unavailable':
      return tr('结果列不可用，当前只能查看。请联系表格管理员检查来源表中的结果列。', 'Result columns are unavailable. This step is read only. Ask the table administrator to check the result columns in the source table.')
    case 'source_write_denied':
      return tr('没有来源表写入权限，当前只能查看。请联系表格管理员确认记录和结果列的编辑权限。', 'You lack write access to the source table. This step is read only. Ask the table administrator to check your edit access to the records and result columns.')
    default:
      return ''
  }
})
const pendingIds = computed(() => new Set(pending.value?.rows.map(row => row.id)))
const saved = computed(() => {
  const receipts = new Set([...(handling.value?.savedRecordIds ?? []), ...acknowledged.value])
  return new Set(rows.value.filter(row => receipts.has(row.id) && !draftFields.value.has(row.id) && !pendingIds.value.has(row.id)).map(row => row.id))
})
const editable = (id: string) => !!handling.value?.round && !blockedMessage.value && handling.value.editableRecordIds.includes(id)
const editableIds = computed(() => rows.value.filter(row => editable(row.id)).map(row => row.id))
const allSelected = computed(() => editableIds.value.length > 0 && editableIds.value.every(id => selected.value.includes(id)))
function selectAll() {
  if (!editingLocked.value) selected.value = allSelected.value ? [] : [...editableIds.value]
}
function recordLabel(row: MetaRecord, index: number): string {
  const field = props.context.fields[0]
  const value = row.data[field?.id]
  if (field && ['person', 'user', 'createdBy', 'modifiedBy'].includes(field.type)) return formatUserFieldValue(value, getResolvedUserName, props.isZh)
  return typeof value === 'string' && value ? value : tr(`记录 ${index + 1}`, `Record ${index + 1}`)
}
watch(() => props.context, context => {
  const field = context.fields[0]
  if (field && ['person', 'user', 'createdBy', 'modifiedBy'].includes(field.type)) ensureUserNamesResolved(context.rows.flatMap(row => userFieldValueIds(row.data[field.id])))
}, { immediate: true })
function labelById(id: string) { const index = rows.value.findIndex(row => row.id === id); return index >= 0 ? recordLabel(rows.value[index], index) : tr('记录', 'Record') }
function edit(recordId: string, fieldId: string, value: unknown) {
  if (editingLocked.value || !editable(recordId)) return
  const row = rows.value.find(row => row.id === recordId)
  if (!row || JSON.stringify(row.data[fieldId] ?? null) === JSON.stringify(value ?? null)) return
  row.data[fieldId] = value
  draftFields.value.set(recordId, new Set([...(draftFields.value.get(recordId) ?? []), fieldId]))
}
function applyBulk(changes: CellChange[]) {
  for (const cell of changes) edit(cell.recordId, cell.fieldId, cell.value)
  bulkOpen.value = false
}
function saveSelection() {
  if (editingLocked.value || !handling.value?.round || blockedMessage.value) return
  const fields = handling.value.fields
  const selectedRows = rows.value.filter(row => selected.value.includes(row.id) && editable(row.id))
  if (!selectedRows.length) return
  pending.value = {
    operationId: randomUuid(),
    ...handling.value.round,
    rows: selectedRows.map(row => ({
      id: row.id,
      version: row.version!,
      data: Object.fromEntries(fields.map(field => [field.id, clone(row.data[field.id] ?? null)])),
    })),
  }
  outcome.value = null
  void submitPending()
}

function refreshContext(fresh: BatchPushContext, rebaseIds?: Set<string>) {
  const round = fresh.handling?.round
  const identity = JSON.stringify([props.instanceId, round?.nodeKey, round?.entryEpoch])
  if (identity !== activeRound.value) {
    activeRound.value = identity
    ++generation
    handling.value = clone(fresh.handling ?? null)
    rows.value = clone(fresh.rows)
    draftFields.value.clear()
    acknowledged.value.clear()
    pending.value = null
    outcome.value = null
    busy.value = false
    bulkOpen.value = false
    error.value = ''
    selected.value = editableIds.value.filter(id => !saved.value.has(id))
    return false
  }

  const previouslySaved = saved.value
  const previousRows = new Map(rows.value.map(row => [row.id, row]))
  handling.value = clone(fresh.handling ?? null)
  rows.value = clone(fresh.rows).map(row => {
    const previous = previousRows.get(row.id)
    const edited = draftFields.value.get(row.id)
    if (!previous || (!edited && !pendingIds.value.has(row.id))) return row

    // Keep the original row version for drafts so concurrent writes still trigger a conflict.
    const rebase = rebaseIds?.has(row.id)
    if (!rebase) row.version = previous.version
    for (const field of handling.value?.fields ?? []) {
      if (!rebase || edited?.has(field.id)) row.data[field.id] = previous.data[field.id]
    }
    return row
  })
  selected.value = selected.value.filter(id => editableIds.value.includes(id) && (previouslySaved.has(id) || !saved.value.has(id)))
  return true
}
function apiError(reason: unknown, fallback: string) {
  return reason instanceof Error && reason.name === 'MultitableApiError' && reason.message ? reason.message : fallback
}
async function refreshSource(own: number, rebaseIds?: Set<string>) {
  // A save can finish while the parent is still reading the current approval step.
  if (props.refreshing) await new Promise<void>(resolve => { resumeSourceRead = resolve })
  if (own !== generation) return
  const sourceGeneration = props.contextGeneration
  const isCurrent = () => own === generation && sourceGeneration === props.contextGeneration && !props.refreshing
  let fresh: BatchPushContext
  try {
    const result = await multitableClient.getBatchPushContext(props.instanceId)
    if (!result) throw new Error('CONTEXT_UNAVAILABLE')
    fresh = result
  } catch (reason) {
    if (!isCurrent()) return
    emit('source-updated', null, sourceGeneration)
    throw reason
  }
  if (!isCurrent()) return
  if (refreshContext(fresh, rebaseIds) && rebaseIds) {
    pending.value = null
    outcome.value = null
    selected.value = editableIds.value.filter(id => rebaseIds.has(id))
  }
  emit('source-updated', fresh, sourceGeneration)
}
async function submitPending() {
  if (!pending.value || requestLocked.value || blockedMessage.value) return
  const own = generation
  const request = clone(pending.value)
  busy.value = true
  error.value = ''
  try {
    const result = await multitableClient.saveBatchResults(props.instanceId, request)
    if (own !== generation) return
    // Only explicit receipts from this operation narrow its retry request.
    const success = new Set(result.updated.filter(id => request.rows.some(row => row.id === id)))
    const remaining = request.rows.filter(row => !success.has(row.id))
    const failures = new Map(result.failed.map(item => [item.recordId, item]))
    outcome.value = {
      updated: [...new Set([...(outcome.value?.updated ?? []), ...success])],
      failed: remaining.map(row => failures.get(row.id) ?? {
        recordId: row.id,
        reason: tr('未收到保存结果，请重试。', 'No result received. Retry.'),
        code: 'UNKNOWN',
      }),
    }
    for (const id of success) {
      draftFields.value.delete(id)
      acknowledged.value.add(id)
    }
    pending.value = remaining.length ? { ...request, rows: remaining } : null
    selected.value = remaining.map(row => row.id).filter(editable)

    await refreshSource(own)
  } catch (reason) {
    if (own === generation) error.value = apiError(reason, tr('保存结果或重新读取未完成。请重试未成功项，或重新打开流程核对已回表的记录。', 'Save or refresh did not finish. Retry pending records, or reopen the workflow to check saved records.'))
  } finally {
    if (own === generation) busy.value = false
  }
}
async function refreshFailed() {
  if (!pending.value || requestLocked.value || blockedMessage.value) return
  const own = generation
  const ids = new Set(pendingIds.value)
  busy.value = true
  error.value = ''
  try {
    await refreshSource(own, ids)
  } catch (reason) {
    if (own === generation) error.value = apiError(reason, tr('重新读取失败，请稍后重试。', 'Reload failed. Retry later.'))
  } finally {
    if (own === generation) busy.value = false
  }
}
watch(() => [props.instanceId, props.context, props.context.handling?.round?.nodeKey, props.context.handling?.round?.entryEpoch], () => {
  refreshContext(props.context)
}, { immediate: true })
function releaseSourceRead() {
  const resume = resumeSourceRead
  resumeSourceRead = undefined
  resume?.()
}
watch(() => props.refreshing, refreshing => {
  if (refreshing) bulkOpen.value = false
  else releaseSourceRead()
})
onBeforeUnmount(() => {
  ++generation
  releaseSourceRead()
})
</script>
<style scoped>
.batch-results { margin-block: 16px; padding: 12px; border: 1px solid var(--el-border-color); border-radius: 8px; max-width: 100%; min-width: 0; }
.batch-results__actions { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; }.batch-results__scroll { overflow: auto; max-height: 440px; margin-block: 12px; }table { border-collapse: collapse; min-width: 100%; }th, td { border: 1px solid var(--el-border-color); padding: 8px; min-width: 160px; text-align: start; }fieldset { border: 0; padding: 0; min-width: 150px; }p { line-height: 1.6; font-size: 13px; }label { display: flex; gap: 8px; align-items: center; }button { padding: 6px 10px; }
</style>
