<template>
  <section v-handoff-session class="stock-prep-context" :aria-label="text('本次物料', 'Materials in this workflow')" data-testid="stock-prep-flow-context">
    <h3>{{ text('本次物料', 'Materials in this workflow') }}</h3>
    <p v-if="loading" role="status">{{ text('正在读取原始物料清单…', 'Loading original materials…') }}</p>
    <p v-else-if="sessionChanged" role="status">
      {{ text('登录状态已变化。', 'Your session has changed.') }}
      <button @click="load">{{ text('重新读取物料', 'Reload materials') }}</button>
    </p>
    <p v-else-if="failed" role="alert">
      {{ text('无法读取原始物料，请核对权限后重试。', 'Unable to read the original materials. Check access and retry.') }}
      <button @click="load">{{ text('重试', 'Retry') }}</button>
    </p>
    <template v-else-if="context">
      <p>{{ context.projectNo }} · {{ context.rows.length }} {{ text('项物料', 'materials') }}</p>
      <div class="stock-prep-context__scroll">
        <table>
          <thead><tr><th scope="col">#</th><th v-for="field in context.fields" :key="field.id" scope="col">{{ field.name }}</th></tr></thead>
          <tbody><tr v-for="(row, index) in context.rows" :key="row.recordId">
            <th scope="row">{{ index + 1 }}</th><td v-for="field in context.fields" :key="field.id">{{ valueText(row.values[field.id], field) }}</td>
          </tr></tbody>
        </table>
      </div>
      <p>{{ text('此清单绑定发起时选中的物料。显示内容受当前读取权限约束。', 'This list is bound to the originally selected materials and respects your current read access.') }}</p>
    </template>
    <p v-else>{{ text('没有可读取的关联物料。', 'No linked materials are available.') }}</p>
  </section>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { multitableClient } from '../../multitable/api/client'
import type { HandoffFlowContext } from '../../multitable/api/stock-prep-row-handoffs'
import { formatUserFieldValue, userFieldValueIds } from '../../approvals/detailField'
import { ensureUserNamesResolved, getResolvedUserName } from '../../approvals/directoryResolve'
import { useStockPrepHandoffSession } from '../../multitable/useStockPrepHandoffSession'

const props = defineProps<{ instanceId: string; isZh: boolean }>()
const context = ref<HandoffFlowContext | null>(null)
const loading = ref(false)
const failed = ref(false)
const sessionChanged = ref(false)
let revision = 0
let controller: AbortController | undefined
const text = (zh: string, en: string) => props.isZh ? zh : en
const isPersonField = (field: { type: string }) => ['person', 'user', 'createdBy', 'modifiedBy'].includes(field.type)
function valueText(value: unknown, field: { type: string }): string {
  if (isPersonField(field)) return formatUserFieldValue(value, getResolvedUserName, props.isZh)
  if (value == null || value === '') return '—'
  if (typeof value === 'boolean') return value ? text('是', 'Yes') : text('否', 'No')
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  // Rich values are not editable or expanded into implementation metadata here.
  if (Array.isArray(value)) return value.filter(v => ['string', 'number'].includes(typeof v)).join(', ') || '—'
  return '—'
}
const { checkSession, vHandoffSession } = useStockPrepHandoffSession(() => {
  ++revision
  controller?.abort()
  context.value = null
  loading.value = false
  failed.value = false
  sessionChanged.value = true
})
async function load() {
  if (!checkSession()) return
  controller?.abort()
  controller = new AbortController()
  const ownRevision = ++revision
  const isCurrent = () => ownRevision === revision && checkSession()
  context.value = null
  loading.value = true
  failed.value = false
  sessionChanged.value = false
  try {
    const result = await multitableClient.getStockPrepFlowContext(props.instanceId, controller.signal)
    if (isCurrent()) {
      context.value = result
      const personFields = result?.fields.filter(isPersonField) ?? []
      ensureUserNamesResolved(result?.rows.flatMap(row => personFields.flatMap(field => userFieldValueIds(row.values[field.id]))) ?? [])
    }
  } catch {
    if (isCurrent()) failed.value = true
  } finally {
    if (isCurrent()) loading.value = false
  }
}
watch(() => props.instanceId, load, { immediate: true })
onBeforeUnmount(() => {
  ++revision
  controller?.abort()
})
</script>

<style scoped>
.stock-prep-context { margin-block: 1rem; }
.stock-prep-context__scroll { overflow: auto; max-height: 24rem; }
table { width: max-content; min-width: 100%; border-collapse: collapse; }
th, td { min-width: 8rem; max-width: 24rem; padding: .4rem .6rem; text-align: start; overflow-wrap: anywhere; border: 1px solid var(--el-border-color, #d1d5db); }
th:first-child { min-width: 2.5rem; }
thead th { white-space: nowrap; }
p { color: var(--el-text-color-secondary, #606266); }
</style>
