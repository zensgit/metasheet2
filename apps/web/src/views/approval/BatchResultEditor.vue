<template>
  <section ref="container" class="batch-results" :aria-label="tr('逐条办理结果', 'Results for each record')" data-testid="batch-result-editor">
    <h4>{{ post ? tr('本岗位填写', 'Position fields') : tr('逐条办理结果', 'Results for each record') }}</h4>
    <template v-if="post">
      <p role="status" data-testid="post-counts">
        {{ tr(`负责 ${rows.length} 行，已填 ${rows.length - outstanding.size} 行，待填 ${outstanding.size} 行。`,
          `Assigned ${rows.length} rows. Filled ${rows.length - outstanding.size}, outstanding ${outstanding.size}.`) }}
      </p>
      <div class="batch-results__actions">
        <MtButton :aria-pressed="!showAll" data-testid="pending-rows" @click="showAll = false">{{ tr('我的待填', 'My outstanding rows') }}</MtButton>
        <MtButton :aria-pressed="showAll" data-testid="whole-batch" @click="showAll = true">{{ tr('查看整批', 'View whole batch') }}</MtButton>
      </div>
      <p v-if="!blockedMessage">{{ tr('保存会更新原表的本岗字段，可多次保存。带 * 的字段提交前必填。保存或勾选业务完成状态后，仍需提交本岗位。', 'Save updates your columns on the original table. You may save more than once. Complete all * fields before submitting. Saving or changing business status leaves your position pending.') }}</p>
      <p v-if="!displayRows.length && rows.length">{{ tr('本岗位已填完，可提交或查看整批。', 'All rows filled. Submit or review the batch.') }}</p>
    </template>
    <template v-else-if="handling?.round && handling.independent">
      <p v-if="!blockedMessage">{{ tr('每人独立办理同一批记录。个人结果仅保存在本流程中，不会改动来源表。逐条保存或跳过后，点击“办理”完成自己的任务。', 'Each person handles the same records independently. Your results stay in this workflow and leave the source table unchanged. Save or skip every record, then use Handle to finish your task.') }}</p>
      <p role="status">{{ tr(`我的进度 ${saved.size + skipped.size} / ${rows.length} 条，已保存 ${saved.size} 条，已跳过 ${skipped.size} 条。`, `My progress ${saved.size + skipped.size} / ${rows.length} records. Saved ${saved.size}, skipped ${skipped.size}.`) }}</p>
    </template>
    <template v-else-if="handling?.round">
      <p v-if="!blockedMessage">{{ tr('填写后点击“保存结果并回表”，结果立即写入来源表。全部记录保存后，再点击流程的“办理”完成当前环节。', 'Save results to write them to the source table immediately. After every record is saved, use Handle to complete this workflow step.') }}</p>
      <p role="status">{{ tr(`本环节已保存 ${saved.size} / ${rows.length} 条。`, `${saved.size} / ${rows.length} records saved in this step.`) }}</p>
    </template>
    <p v-if="blockedMessage" role="alert">{{ blockedMessage }}</p>
    <p v-else-if="!handling?.round">{{ tr('当前没有可办理的环节。', 'There is no active handling step for you.') }}</p>
    <template v-if="handling?.round">
      <div v-if="!blockedMessage && displayRows.length" class="batch-results__actions">
        <label><input type="checkbox" :checked="allSelected" :disabled="editingLocked || !editableIds.length" @change="selectAll" />{{ tr('全选可填写记录', 'Select editable records') }}</label>
        <MtButton v-if="handling.fields.length" :disabled="editingLocked || !selected.length" @click="bulkOpen = true">{{ tr('批量填写结果', 'Bulk fill results') }}</MtButton>
        <MtButton v-if="handling.independent && !post" :disabled="editingLocked || !canSkipSelected" @click="saveSelection(selected, true)">{{ tr('跳过所选', 'Skip selected') }}</MtButton>
        <MtButton variant="primary" :disabled="editingLocked || !selected.length" @click="saveSelection(selected)">{{ busy ? tr('保存中…', 'Saving…') : saveLabel }}</MtButton>
      </div>
      <p v-if="!post && !blockedMessage && handling.independent">{{ tr('跳过会立即替换该条个人结果。完成办理前，可重新勾选并保存。', 'Skipping immediately replaces your result. You can select and save a skipped record again before you finish.') }} {{ handling.requiredFieldIds.length ? tr('未跳过的记录须填写带 * 的结果。', '* marks required results for records you keep.') : '' }}</p>
      <p v-else-if="!post && !blockedMessage">{{ tr('批量填写先填入下方，保存后才回表。带 * 的结果每条必填，已保存的内容不会随流程撤销自动恢复。', 'Bulk fill updates the draft below. Saving writes to the table. * marks required results. Revoking the workflow does not undo saved results.') }}</p>
      <p v-if="post && validationMessage" role="alert">{{ validationMessage }}</p>
      <div v-if="displayRows.length" class="batch-results__scroll"><table :key="activeRound"><thead><tr><th>{{ tr('记录', 'Record') }}</th><th v-for="field in handling.fields" :key="field.id">{{ field.name }}{{ handling.requiredFieldIds.includes(field.id) ? ' *' : '' }}</th><th>{{ tr('状态', 'Status') }}</th></tr></thead>
        <tbody><tr v-for="(row, index) in displayRows" :key="row.id" :data-result-row="row.id" :class="{ 'batch-results__invalid': invalidId === row.id }">
          <td><label><input v-model="selected" type="checkbox" :value="row.id" :disabled="editingLocked || !editable(row.id)" />{{ recordLabel(row, index) }}</label></td>
          <td v-for="field in handling.fields" :key="field.id" :data-field="field.id">
            <fieldset :disabled="editingLocked || !editable(row.id)">
              <select v-if="handling.independent && field.type === 'boolean'" :aria-label="field.name" :value="row.data[field.id] ?? ''" @change="editBoolean(row.id, field.id, $event)">
                <option value="">{{ tr('请选择', 'Choose') }}</option>
                <option value="true">{{ tr('是', 'Yes') }}</option>
                <option value="false">{{ tr('否', 'No') }}</option>
              </select>
              <MetaCellEditor v-else :field="field" :model-value="row.data[field.id]" @update:model-value="edit(row.id, field.id, $event)" />
            </fieldset>
          </td>
          <td>
            {{ rowStatus(row.id) }}<span v-if="!editable(row.id)"> · {{ tr('只读', 'Read only') }}</span>
            <MtButton v-else-if="handling.independent && !post && !skipped.has(row.id)" :disabled="editingLocked" @click="saveSelection([row.id], true)">{{ tr('跳过', 'Skip') }}</MtButton>
            <MtButton v-if="post" @click="historyId = historyId === row.id ? null : row.id">{{ tr('记录历史', 'Record history') }}</MtButton>
          </td>
        </tr></tbody></table></div>
      <section v-if="post && historyRow" class="batch-results__history">
        <strong>{{ historyLabel }} · {{ tr('本岗字段历史', 'Field history for this position') }}</strong>
        <MtButton @click="historyId = null">{{ tr('关闭历史', 'Close history') }}</MtButton>
        <MetaRecordHistoryPanel :key="historyRow.id" :sheet-id="context.sheetId" :record="historyRow" :fields="handling.fields" :api-client="historyApi" :can-edit="false" />
      </section>
    </template>
    <p v-if="error" role="alert">{{ error }}</p>
    <div v-if="outcome" role="status"><p>{{ tr(`本次成功 ${outcome.updated.length} 条，失败 ${outcome.failed.length} 条。`, `Saved ${outcome.updated.length}; failed ${outcome.failed.length}.`) }}</p><p v-for="item in outcome.failed" :key="item.recordId">{{ labelById(item.recordId) }} · {{ item.reason }}</p></div>
    <div v-if="pending && !blockedMessage" class="batch-results__actions">
      <MtButton :disabled="requestLocked || !canRetry" @click="submitPending">{{ tr('只重试未成功项', 'Retry unsuccessful records only') }}</MtButton>
      <MtButton :disabled="requestLocked" @click="refreshFailed">{{ tr('重新读取未成功项后修改', 'Reload unsuccessful records to edit') }}</MtButton>
    </div>
    <MetaBulkFillDialog v-if="bulkOpen && !editingLocked && handling?.round && !blockedMessage" :visible="true" :fields="handling.fields" :rows="rows" :record-ids="selected" :can-edit="true" :sheet-id="context.sheetId" @cancel="bulkOpen = false" @apply="applyBulk" />
  </section>
</template>
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { BatchPushContext, BatchResultHandling, BatchResultOutcome, BatchResultSave } from '../../multitable/api/batch-push'
import type { CellChange, MetaRecord } from '../../multitable/types'
import { multitableClient } from '../../multitable/api/client'
import MetaCellEditor from '../../multitable/components/cells/MetaCellEditor.vue'
import MetaBulkFillDialog from '../../multitable/components/MetaBulkFillDialog.vue'
import MetaRecordHistoryPanel from '../../multitable/components/MetaRecordHistoryPanel.vue'
import { isEmptyValue } from '../../approvals/fieldVisibility'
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
const post = computed(() => !!handling.value?.postLabel)
const showAll = ref(false)
const historyId = ref<string | null>(null)
const invalidId = ref('')
const validationMessage = ref('')
const container = ref<HTMLElement>()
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
const saveLabel = computed(() => {
  if (post.value) return tr('保存本岗填写', 'Save position fields')
  if (!handling.value?.independent) return tr('保存结果并回表', 'Save results to table')
  return handling.value.fields.length ? tr('保存个人结果', 'Save my results') : tr('确认所选', 'Confirm selected')
})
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
function cleanReceipts(ids: string[]) {
  const receipts = new Set(ids)
  return new Set(rows.value.filter(row => receipts.has(row.id) && !draftFields.value.has(row.id) && !pendingIds.value.has(row.id)).map(row => row.id))
}
const saved = computed(() => cleanReceipts([...(handling.value?.savedRecordIds ?? []), ...acknowledged.value]))
const skipped = computed(() => cleanReceipts(handling.value?.skippedRecordIds ?? []))
const missingValue = (value: unknown) => isEmptyValue(value) || (typeof value === 'string' && !value.trim())
const outstanding = computed(() => {
  const missing = new Set(handling.value?.missingRecordIds ?? [])
  return new Set(rows.value.filter(row => !saved.value.has(row.id) || missing.has(row.id)
    || handling.value?.requiredFieldIds.some(id => missingValue(row.data[id]))).map(row => row.id))
})
const displayRows = computed(() => post.value && !showAll.value ? rows.value.filter(row => outstanding.value.has(row.id)) : rows.value)
const historyRow = computed(() => displayRows.value.find(row => row.id === historyId.value))
const historyLabel = computed(() => historyRow.value ? labelById(historyRow.value.id) : '')
const historyApi: typeof multitableClient = Object.create(multitableClient)
historyApi.listRecordHistory = async (sheetId, recordId, options) => {
  if (sheetId !== props.context.sheetId || recordId !== historyRow.value?.id) return []
  const visible = new Set(handling.value?.fields.map(field => field.id))
  const filtered = (values: Record<string, unknown>) => Object.fromEntries(Object.entries(values).filter(([id]) => visible.has(id)))
  const entries = await multitableClient.listRecordHistory(sheetId, recordId, options)
  return entries.filter(entry => entry.sheetId === sheetId && entry.recordId === recordId).map(entry => ({
    ...entry, changedFieldIds: entry.changedFieldIds.filter(id => visible.has(id)),
    patch: filtered(entry.patch), snapshot: entry.snapshot && filtered(entry.snapshot),
  }))
}
watch(showAll, () => {
  historyId.value = null
  selected.value = selected.value.filter(id => displayRows.value.some(row => row.id === id))
})
const canSkipSelected = computed(() => selected.value.some(id => !skipped.value.has(id)))
function rowStatus(id: string) {
  if (post.value && saved.value.has(id) && outstanding.value.has(id)) return tr('已暂存，待补填', 'Saved, incomplete')
  if (skipped.value.has(id)) return tr('已跳过', 'Skipped')
  if (!saved.value.has(id)) return tr('待保存', 'Unsaved')
  return tr(handling.value?.independent ? '已保存' : '已回表', 'Saved')
}
const editable = (id: string) => !!handling.value?.round && !blockedMessage.value && handling.value.editableRecordIds.includes(id)
const canRetry = computed(() => !handling.value?.independent || pending.value?.rows.every(row => editable(row.id)))
const editableIds = computed(() => displayRows.value.filter(row => editable(row.id)).map(row => row.id))
const allSelected = computed(() => editableIds.value.length > 0 && editableIds.value.every(id => selected.value.includes(id)))
function selectAll() {
  if (!editingLocked.value) selected.value = allSelected.value ? [] : [...editableIds.value]
}
// Only identity columns may accompany a position's own fields. Avoid using arbitrary
// neighbouring columns (including another post's notes) as fallback labels.
const identityFields = computed(() => props.context.fields.filter(field =>
  /^(?:名称|图号|物料(?:名称|编码|编号|图号|号)?|零件(?:名称|号)?|品名|名称规格|材料名称|组件名称|component (?:code|name)|material(?: name| code)?|part (?:name|number)|name|drawing number)$/i.test(field.name.trim())
    && !handling.value?.fields.some(item => item.id === field.id)))
function recordLabel(row: MetaRecord, index: number): string {
  if (post.value) {
    const values = identityFields.value.map(field => row.data[field.id]).filter(value => (typeof value === 'string' && value.trim()) || typeof value === 'number')
    const position = rows.value.findIndex(item => item.id === row.id) + 1
    return [...new Set(values)].slice(0, 3).join(' · ') || tr(`记录 ${position}`, `Record ${position}`)
  }
  const field = props.context.fields[0]
  const source = handling.value?.independent ? props.context.rows[index] : row
  const value = source?.data[field?.id]
  if (field && ['person', 'user', 'createdBy', 'modifiedBy'].includes(field.type)) return formatUserFieldValue(value, getResolvedUserName, props.isZh)
  return typeof value === 'string' && value ? value : tr(`记录 ${index + 1}`, `Record ${index + 1}`)
}
watch(() => props.context, context => {
  const field = context.fields[0]
  if (field && ['person', 'user', 'createdBy', 'modifiedBy'].includes(field.type)) ensureUserNamesResolved(context.rows.flatMap(row => userFieldValueIds(row.data[field.id])))
}, { immediate: true })
function labelById(id: string) { const index = rows.value.findIndex(row => row.id === id); return index >= 0 ? recordLabel(rows.value[index], index) : tr('记录', 'Record') }
function editBoolean(recordId: string, fieldId: string, event: Event) {
  const value = (event.target as HTMLSelectElement).value
  edit(recordId, fieldId, value === '' ? null : value === 'true')
}
function edit(recordId: string, fieldId: string, value: unknown) {
  if (editingLocked.value || !editable(recordId)) return
  const row = rows.value.find(row => row.id === recordId)
  if (!row || JSON.stringify(row.data[fieldId] ?? null) === JSON.stringify(value ?? null)) return
  row.data[fieldId] = value
  validationMessage.value = ''
  invalidId.value = ''
  draftFields.value.set(recordId, new Set([...(draftFields.value.get(recordId) ?? []), fieldId]))
  if (handling.value?.independent && !selected.value.includes(recordId)) selected.value.push(recordId)
}
function applyBulk(changes: CellChange[]) {
  for (const cell of changes) edit(cell.recordId, cell.fieldId, cell.value)
  bulkOpen.value = false
}
function saveSelection(ids: string[], skip = false) {
  if (editingLocked.value || !handling.value?.round || blockedMessage.value) return
  const { fields, independent, personalOperationIds } = handling.value
  if (skip && (!independent || post.value)) return
  const selectedRows = rows.value.filter(row => ids.includes(row.id) && editable(row.id) && !(skip && skipped.value.has(row.id)))
  if (!selectedRows.length) return
  pending.value = {
    operationId: randomUuid(),
    ...handling.value.round,
    rows: selectedRows.map(row => ({
      id: row.id,
      version: row.version!,
      ...(independent && personalOperationIds?.[row.id] ? { previousOperationId: personalOperationIds[row.id] } : {}),
      ...(skip ? { skip: true as const, data: {} } : {
        data: Object.fromEntries(fields.map(field => [field.id, clone(row.data[field.id] ?? null)])),
      }),
    })),
  }
  outcome.value = null
  void submitPending()
}

function resultRows(fresh: BatchPushContext) {
  const result = clone(fresh.rows)
  const step = fresh.handling
  if (!step?.independent || step.postLabel) return result
  // The source may contain a previous step's results. Never seed a personal answer with them.
  const skips = new Set(step.skippedRecordIds)
  for (const row of result) {
    const answer = skips.has(row.id) ? undefined : step.personalResults?.[row.id]
    for (const field of step.fields) row.data[field.id] = clone(answer?.[field.id] ?? null)
  }
  return result
}

function refreshContext(fresh: BatchPushContext, rebaseIds?: Set<string>) {
  const round = fresh.handling?.round
  const identity = JSON.stringify([props.instanceId, fresh.groupId, fresh.sheetId, round?.nodeKey, round?.entryEpoch, !!fresh.handling?.independent, fresh.handling?.postLabel])
  if (identity !== activeRound.value) {
    activeRound.value = identity
    ++generation
    handling.value = clone(fresh.handling ?? null)
    rows.value = resultRows(fresh)
    draftFields.value.clear()
    acknowledged.value.clear()
    pending.value = null
    outcome.value = null
    busy.value = false
    bulkOpen.value = false
    error.value = ''
    showAll.value = false
    historyId.value = null
    invalidId.value = validationMessage.value = ''
    selected.value = post.value ? [] : editableIds.value.filter(id => !saved.value.has(id) && !skipped.value.has(id))
    return false
  }

  const previouslySaved = saved.value
  const previouslySkipped = skipped.value
  const priorOperations = handling.value?.personalOperationIds
  const previousRows = new Map(rows.value.map(row => [row.id, row]))
  handling.value = clone(fresh.handling ?? null)
  rows.value = resultRows(fresh).map(row => {
    const previous = previousRows.get(row.id)
    const edited = draftFields.value.get(row.id)
    if (!previous || (!edited && !pendingIds.value.has(row.id))) return row

    // Keep the original row version for drafts so concurrent writes still trigger a conflict.
    const rebase = rebaseIds?.has(row.id)
    if (!rebase) {
      row.version = previous.version
      // A background refresh must not silently authorize overwriting a newer personal answer.
      if (handling.value?.independent) {
        const operations = handling.value.personalOperationIds ??= {}
        if (priorOperations?.[row.id]) operations[row.id] = priorOperations[row.id]
        else delete operations[row.id]
      }
    }
    for (const field of handling.value?.fields ?? []) {
      if (!rebase || edited?.has(field.id)) row.data[field.id] = previous.data[field.id]
    }
    return row
  })
  selected.value = selected.value.filter(id => editableIds.value.includes(id)
    && (previouslySaved.has(id) || !saved.value.has(id)) && (previouslySkipped.has(id) || !skipped.value.has(id)))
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
  if (!pending.value || requestLocked.value || blockedMessage.value || !canRetry.value) return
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
      if (!handling.value?.independent) acknowledged.value.add(id)
    }
    pending.value = remaining.length ? { ...request, rows: remaining } : null
    selected.value = handling.value?.independent
      ? selected.value.filter(id => !success.has(id) && editable(id))
      : remaining.map(row => row.id).filter(editable)

    await refreshSource(own)
  } catch (reason) {
    if (own === generation) error.value = apiError(reason, tr('保存结果或重新读取未完成。请重试未成功项，或重新打开流程核对已保存的记录。', 'Save or refresh did not finish. Retry pending records, or reopen the workflow to check saved records.'))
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
function validatePost() {
  if (!post.value || editingLocked.value || blockedMessage.value || !rows.value.length) return false
  const first = rows.value.find(row => outstanding.value.has(row.id))
  if (!first) return true
  const field = handling.value?.fields.find(item => handling.value?.requiredFieldIds.includes(item.id) && missingValue(first.data[item.id]))
  invalidId.value = first.id
  validationMessage.value = labelById(first.id) + ' · ' + (field
    ? tr(`请填写“${field.name}”后保存。`, `Complete “${field.name}” and save.`)
    : tr('请先保存此行。', 'Save this row first.'))
  void nextTick(() => {
    const row = Array.from(container.value?.querySelectorAll<HTMLElement>('[data-result-row]') ?? []).find(el => el.dataset.resultRow === first.id)
    const cell = Array.from(row?.querySelectorAll<HTMLElement>('[data-field]') ?? []).find(el => el.dataset.field === field?.id)
    row?.scrollIntoView?.({ block: 'nearest' })
    const input = (cell ?? row)?.querySelector<HTMLElement>('input:not([disabled]), textarea, select, button')
    input?.focus()
  })
  return false
}
defineExpose({ validatePost, busy, editingLocked, dirty: computed(() => draftFields.value.size > 0 || !!pending.value) })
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
.batch-results__actions [aria-pressed=true] { color: var(--el-color-primary); border-color: currentColor; }
.batch-results__invalid { background: var(--el-color-warning-light-9); }
.batch-results__history { max-height: 260px; overflow: auto; }
.batch-results [role="alert"] { color: var(--el-color-danger); }
.batch-results { margin-block: 16px; padding: 12px; border: 1px solid var(--el-border-color); border-radius: 8px; max-width: 100%; min-width: 0; }
.batch-results__actions { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; }.batch-results__scroll { overflow: auto; max-height: 440px; margin-block: 12px; }table { border-collapse: collapse; min-width: 100%; }th, td { border: 1px solid var(--el-border-color); padding: 8px; min-width: 160px; text-align: start; }fieldset { border: 0; padding: 0; min-width: 150px; }p { line-height: 1.6; font-size: 13px; }label { display: flex; gap: 8px; align-items: center; }button { padding: 6px 10px; }
</style>
