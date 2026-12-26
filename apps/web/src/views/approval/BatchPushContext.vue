<template>
  <section class="batch-context" data-testid="batch-push-context" :aria-label="tr('本批记录', 'Batch records')">
    <h3>{{ tr('本批记录', 'Batch records') }}</h3>
    <p v-if="loading" role="status">{{ tr('正在读取…', 'Loading…') }}</p>
    <p v-if="error" role="alert">{{ tr('无法读取本批记录，请核对表格权限后重试。', 'Unable to read this batch. Check table access and retry.') }} <button @click="load">{{ tr('重试', 'Retry') }}</button></p>
    <template v-if="context">
      <p>{{ tr(`本批共 ${recordCount} 条记录。`, `This batch contains ${recordCount} records.`) }}</p>
      <p v-if="context.deletedCount" role="status">{{ batchDeletedLabel(context.deletedCount, isZh) }}</p>
      <p v-if="context.changedRecordIds.length && !context.postProgress">{{ tr('部分记录在下推后发生变化，以下展示当前可读取的内容。', 'Some records changed after submission. Current readable values are shown below.') }}</p>
      <p v-if="context.postProgress && context.rows.length">{{ tr('以下显示本批物料在原表中的当前值。', 'Current source values for this batch.') }}</p>
      <p v-if="context.approvalStep" data-testid="batch-approval-only">
        {{ tr('本环节只需审批，不需要填写。', 'This step only needs approval. There is nothing to fill in.') }}
        <template v-if="!context.handling">{{ tr('如需填写，请管理员在流程中加「办理」环节，在「批次下推与办理设置」中选好结果列，再重新下推。', 'To collect input, an administrator adds a handler step to the workflow, selects result columns in the batch settings, and sends a new batch.') }}</template>
      </p>
      <div v-if="context.rows.length" class="batch-context-scroll"><table><thead><tr><th>#</th><th v-for="field in shownFields" :key="field.id">{{ field.name }}</th></tr></thead>
        <tbody><tr v-for="(row, index) in context.rows" :key="row.id"><td>{{ index + 1 }}</td><td v-for="field in shownFields" :key="field.id">{{ valueText(row.data[field.id], field) }}</td></tr></tbody>
      </table></div>
      <p v-if="context.rows.length && collapsedColumns.size">
        <template v-if="!showAllFields">{{ tr(`已收起 ${collapsedColumns.size} 列系统列或空列。`, `${collapsedColumns.size} system or empty columns are collapsed.`) }} </template>
        <button type="button" data-testid="batch-toggle-columns" @click="showAllFields = !showAllFields">{{ showAllFields ? tr('收起系统列和空列', 'Collapse system and empty columns') : tr('显示全部列', 'Show all columns') }}</button>
      </p>
      <p v-if="context.rows.length && tableOnlyFields.length" data-testid="batch-see-in-table">{{ tr(`以下字段请在表格中查看：${tableOnlyFields.map(field => field.name).join('、')}`, `See these fields in the table: ${tableOnlyFields.map(field => field.name).join(', ')}`) }}</p>
      <a v-if="context.viewId" data-testid="batch-open-source" :href="`/multitable/${encodeURIComponent(context.sheetId)}/${encodeURIComponent(context.viewId)}?batchRows=${encodeURIComponent(instanceId)}`" target="_blank" rel="noopener">{{ tr('打开来源表（只看本批）', 'Open source table (this batch only)') }}</a>
      <section v-if="reports.length" class="batch-context-results" data-testid="batch-independent-results">
        <h4>{{ tr('已完成的逐条办理结果', 'Completed results by record') }}</h4>
        <details v-for="report in reports" :key="report.key" class="batch-context-report">
          <summary>
            {{ report.step }} · {{ tr(`第 ${report.epoch} 轮`, `Round ${report.epoch}`) }} · {{ report.handler }}
            · {{ tr(`已保存 ${report.rows.length - report.skipped} 条，已跳过 ${report.skipped} 条`, `Saved ${report.rows.length - report.skipped}, skipped ${report.skipped}`) }}
          </summary>
          <div class="batch-context-scroll">
            <table>
              <thead><tr><th>#</th><th>{{ tr('状态', 'Status') }}</th><th v-for="field in report.fields" :key="field.id">{{ field.name }}</th></tr></thead>
              <tbody>
                <tr v-for="row in report.rows" :key="row.id">
                  <td>{{ recordNumbers.get(row.id) ?? '—' }}</td>
                  <td>{{ row.skip ? tr('已跳过', 'Skipped') : tr('已保存', 'Saved') }}</td>
                  <td v-for="field in report.fields" :key="field.id">{{ row.skip ? '—' : valueText(row.data[field.id], field) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </details>
      </section>
      <BatchResultEditor
        v-if="context.rows.length && context.handling && !context.handling.postLabel && (context.handling.round || (!context.postProgress && !reports.length))"
        :instance-id="instanceId" :context="context" :is-zh="isZh"
        :refreshing="loading" :context-generation="generation" @source-updated="updateSource"
      />
    </template>
  </section>
</template>
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import BatchResultEditor from './BatchResultEditor.vue'
import { batchDeletedLabel } from './batchPost'
import { multitableClient } from '../../multitable/api/client'
import type { BatchPushContext, BatchPushField } from '../../multitable/api/batch-push'
import { SEE_IN_TABLE_FIELD_TYPES } from '../../multitable/utils/batch-push-review'
import { formatDateTimeInZone, resolveDateTimeTimezone } from '../../multitable/utils/business-timezone'
import { isJsonObjectText } from '../../multitable/utils/batch-record-label'
import { formatUserFieldValue, userFieldValueIds } from '../../approvals/detailField'
import { ensureUserNamesResolved, getResolvedUserName } from '../../approvals/directoryResolve'
import { onAuthSessionSwitch } from '../../composables/authPrincipal'
const props = defineProps<{ instanceId: string; isZh: boolean; version?: number }>()
const context = ref<BatchPushContext | null>(null)
const recordCount = computed(() => context.value ? context.value.rows.length + (context.value.deletedCount ?? 0) : 0)
const loading = ref(false)
const error = ref(false)
const generation = ref(0)
const tr = (zh: string, en: string) => props.isZh ? zh : en
const isPerson = (type: string) => ['person', 'user', 'createdBy', 'modifiedBy'].includes(type)
const showAllFields = ref(false)
const isEmptyValue = (value: unknown) => value == null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length)
const readableFields = computed(() => (context.value?.fields ?? []).filter(field => !SEE_IN_TABLE_FIELD_TYPES.has(field.type)))
const tableOnlyFields = computed(() => (context.value?.fields ?? []).filter(field => SEE_IN_TABLE_FIELD_TYPES.has(field.type)))
/** Columns collapsed by default. Display only: the reader is allowed to read all of them. */
const collapsedColumns = computed(() => {
  const fields = readableFields.value
  const { rows = [], hiddenFieldIds = [], groupFieldIds = [], handling, independentResults = [] } = context.value ?? {}
  const filled = (id: string) => rows.map(row => row.data[id]).filter(value => !isEmptyValue(value))
  const system = (id: string) => hiddenFieldIds.includes(id) || (filled(id).length > 0 && filled(id).every(isJsonObjectText))
  // The title is the first column a person can read. A stock-preparation sheet starts with a system key instead.
  const kept = new Set([fields.find(field => !system(field.id))?.id, ...groupFieldIds, ...(handling?.fields ?? []).map(field => field.id),
    ...independentResults.flatMap(item => item.rows.flatMap(row => Object.keys(row.data)))])
  return new Set(fields.map(field => field.id).filter(id => !kept.has(id) && (system(id) || (rows.length > 0 && !filled(id).length))))
})
const shownFields = computed(() => readableFields.value.filter(field => showAllFields.value || !collapsedColumns.value.has(field.id)))
const recordNumbers = computed(() => new Map(context.value?.rows.map((row, index) => [row.id, index + 1])))
const reports = computed(() => {
  const completed = context.value?.independentResults ?? []
  const fields = context.value?.fields ?? []
  const steps = [...new Set(completed.map(item => item.nodeKey))]
  const handlers = [...new Set(completed.map(item => item.actorId))]
  return completed.map(({ actorId, nodeKey, nodeName, entryEpoch, rows }) => {
    const step = steps.indexOf(nodeKey) + 1
    const person = handlers.indexOf(actorId) + 1
    const visibleFields = new Set(rows.flatMap(row => row.skip ? [] : Object.keys(row.data)))
    return {
      key: JSON.stringify([nodeKey, entryEpoch, actorId]),
      step: nodeName || tr(`办理环节 ${step}`, `Step ${step}`),
      handler: getResolvedUserName(actorId) || tr(`办理人 ${person}`, `Handler ${person}`),
      epoch: entryEpoch,
      skipped: rows.filter(row => row.skip).length,
      fields: fields.filter(field => visibleFields.has(field.id)),
      rows,
    }
  })
})
function applyContext(fresh: BatchPushContext | null) {
  context.value = fresh
  if (!fresh) return
  const people = fresh.fields.filter(field => isPerson(field.type))
  const peopleIn = (rows: Array<{ data: Record<string, unknown> }>) => rows.flatMap(row => people.flatMap(field => userFieldValueIds(row.data[field.id])))
  const completed = fresh.independentResults ?? []
  ensureUserNamesResolved([...peopleIn(fresh.rows), ...completed.flatMap(item => [item.actorId, ...peopleIn(item.rows)])])
}
function updateSource(fresh: BatchPushContext | null, sourceGeneration?: number) {
  if (sourceGeneration !== generation.value || loading.value || !context.value) return
  if (fresh && context.value.groupId !== fresh.groupId) return
  applyContext(fresh)
  error.value = fresh === null
}
function valueText(value: unknown, field: BatchPushField): string {
  if (isPerson(field.type)) return formatUserFieldValue(value, getResolvedUserName, props.isZh)
  if (value == null || value === '') return '—'
  if (field.type === 'dateTime') return formatDateTimeInZone(value, resolveDateTimeTimezone(field.property)) ?? String(value)
  if (typeof value === 'boolean') return value ? tr('是', 'Yes') : tr('否', 'No')
  if (Array.isArray(value)) return value.filter(item => typeof item === 'string' || typeof item === 'number').join('、') || '—'
  return typeof value === 'object' ? '—' : String(value)
}
async function load() {
  const own = ++generation.value
  loading.value = true
  error.value = false
  try {
    const result = await multitableClient.getBatchPushContext(props.instanceId)
    if (own === generation.value) applyContext(result)
  } catch {
    if (own === generation.value) {
      context.value = null
      error.value = true
    }
  } finally {
    if (own === generation.value) loading.value = false
  }
}
watch([() => props.instanceId, () => props.version], ([instanceId], previous) => {
  if (instanceId !== previous?.[0]) context.value = null
  void load()
}, { immediate: true })
const stopSession = onAuthSessionSwitch(() => {
  context.value = null
  void load()
})
onBeforeUnmount(() => {
  stopSession()
  ++generation.value
})
</script>
<style scoped>
.batch-context { margin-block: 16px; }.batch-context-scroll { overflow: auto; max-height: 400px; margin-block: 8px; }
table { border-collapse: collapse; min-width: 100%; }th, td { min-width: 100px; max-width: 300px; padding: 6px 10px; border: 1px solid var(--el-border-color); text-align: start; overflow-wrap: anywhere; }th:first-child, td:first-child { min-width: 30px; }
p { color: var(--el-text-color-secondary); }
.batch-context-report { padding-block: 8px; border-bottom: 1px solid var(--el-border-color); }
.batch-context-results { margin-top: 16px; }
.batch-context-report summary { cursor: pointer; }
</style>
