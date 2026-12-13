<template>
  <section class="batch-context" data-testid="batch-push-context" :aria-label="tr('本批记录', 'Batch records')">
    <h3>{{ tr('本批记录', 'Batch records') }}</h3>
    <p v-if="loading" role="status">{{ tr('正在读取…', 'Loading…') }}</p>
    <p v-if="error" role="alert">{{ tr('无法读取本批记录，请核对表格权限后重试。', 'Unable to read this batch. Check table access and retry.') }} <button @click="load">{{ tr('重试', 'Retry') }}</button></p>
    <template v-if="context">
      <p>{{ tr(`本流程共同处理 ${context.rows.length} 条记录。`, `This workflow handles ${context.rows.length} records together.`) }}</p>
      <p v-if="context.changedRecordIds.length">{{ tr('部分记录在下推后发生变化，以下展示当前可读取的内容。', 'Some records changed after submission. Current readable values are shown below.') }}</p>
      <div class="batch-context-scroll"><table><thead><tr><th>#</th><th v-for="field in context.fields" :key="field.id">{{ field.name }}</th></tr></thead>
        <tbody><tr v-for="(row, index) in context.rows" :key="row.id"><td>{{ index + 1 }}</td><td v-for="field in context.fields" :key="field.id">{{ valueText(row.data[field.id], field.type) }}</td></tr></tbody>
      </table></div>
      <a :href="`/multitable/${encodeURIComponent(context.sheetId)}`" target="_blank" rel="noopener">{{ tr('打开来源表', 'Open source table') }}</a>
      <BatchResultEditor v-if="context.handling" :instance-id="instanceId" :context="context" :is-zh="isZh"
        :refreshing="loading" :context-generation="generation" @source-updated="updateSource" />
    </template>
  </section>
</template>
<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import BatchResultEditor from './BatchResultEditor.vue'
import { multitableClient } from '../../multitable/api/client'
import type { BatchPushContext } from '../../multitable/api/batch-push'
import { formatUserFieldValue, userFieldValueIds } from '../../approvals/detailField'
import { ensureUserNamesResolved, getResolvedUserName } from '../../approvals/directoryResolve'
const props = defineProps<{ instanceId: string; isZh: boolean; version?: number }>()
const context = ref<BatchPushContext | null>(null)
const loading = ref(false)
const error = ref(false)
const generation = ref(0)
const tr = (zh: string, en: string) => props.isZh ? zh : en
const isPerson = (type: string) => ['person', 'user', 'createdBy', 'modifiedBy'].includes(type)
function applyContext(fresh: BatchPushContext | null) {
  context.value = fresh
  const people = fresh?.fields.filter(field => isPerson(field.type)) ?? []
  ensureUserNamesResolved(fresh?.rows.flatMap(row => people.flatMap(field => userFieldValueIds(row.data[field.id]))) ?? [])
}
function updateSource(fresh: BatchPushContext | null, sourceGeneration?: number) {
  if (sourceGeneration !== generation.value || loading.value || !context.value) return
  if (fresh && context.value.groupId !== fresh.groupId) return
  applyContext(fresh)
  error.value = fresh === null
}
function valueText(value: unknown, type: string): string {
  if (isPerson(type)) return formatUserFieldValue(value, getResolvedUserName, props.isZh)
  if (value == null || value === '') return '—'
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
onBeforeUnmount(() => { ++generation.value })
</script>
<style scoped>
.batch-context { margin-block: 16px; }.batch-context-scroll { overflow: auto; max-height: 400px; margin-block: 8px; }
table { border-collapse: collapse; min-width: 100%; }th, td { min-width: 100px; max-width: 300px; padding: 6px 10px; border: 1px solid var(--el-border-color); text-align: start; overflow-wrap: anywhere; }th:first-child, td:first-child { min-width: 30px; }
p { color: var(--el-text-color-secondary); }
</style>
