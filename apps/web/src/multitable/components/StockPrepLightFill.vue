<template>
  <section v-if="summary" class="light-fill" data-testid="stock-prep-light-fill" :aria-label="t('轻量回填', 'Direct entry')">
    <div class="light-fill__head">
      <strong>{{ t('轻量回填 · 填写进度', 'Direct entry · Field progress') }}</strong>
      <span>{{ page.selected ? t('选中行', 'Selection') : t('本页', 'This page') }} ·
        {{ t(`参与统计 ${summary.total} 行，待填写 ${summary.pending} 行`, `${summary.total} included, ${summary.pending} incomplete`) }}</span>
    </div>
    <div class="light-fill__roles">
      <button
        v-for="role in summary.roles" :key="role.key" type="button"
        :data-testid="'stock-prep-fill-' + role.key" :aria-expanded="expanded === role.key"
        :disabled="!role.pending.length" @click="expanded = expanded === role.key ? '' : role.key">
        <strong>{{ isZh ? role.title.zh : role.title.en }}{{ role.mine ? t('（我）', ' (me)') : '' }}</strong>
        <span v-if="expanded !== role.key">{{ role.names.join(isZh ? '、' : ', ') }}</span>
        <b>{{ role.filled }}/{{ summary.total }}</b>
        <span v-if="!role.pending.length">{{ t('已填齐', 'Filled') }}</span>
        <span v-else>{{ role.mine ? t('查看我的待填', 'See my pending records') : t('查看待填', 'See pending') }}</span>
      </button>
    </div>
    <template v-if="opened">
      <p class="light-fill__fields" data-testid="stock-prep-fill-role-fields">
        {{ t(`${opened.title.zh}岗位字段：${opened.names.join('、')}`, `${opened.title.en} role fields: ${opened.names.join(', ')}`) }}
      </p>
      <div class="light-fill__rows" data-testid="stock-prep-fill-pending">
        <button v-for="(row, i) in opened.pending" :key="row.id" type="button" @click="emit('open-record', row.id)">
          {{ row.label || t(`待填记录 ${i + 1}`, `Pending record ${i + 1}`) }}
        </button>
      </div>
    </template>
    <StockPrepExecutionCheck
      v-if="selectedRecord" :key="JSON.stringify([sheetId, selectedRecord.id, selectedRecord.version])"
      :sheet-id="sheetId" :record-id="selectedRecord.id" :record-version="selectedRecord.version"
      :client="client" :is-zh="isZh" />
    <small>{{ t('按岗位字段是否填齐统计。点待填物料打开原记录，按原有权限填写。这里不会发通知或推进流程。', 'Counts filled fields by role. Open pending records with your existing permissions. This panel sends no notifications and advances no workflow.') }}</small>
  </section>
  <small v-else-if="page.overLimit" role="status" data-testid="stock-prep-fill-limit">
    {{ t('请在本页勾选最多 200 行查看填写进度。', 'Select up to 200 rows on this page to see field progress.') }}
  </small>
  <p v-else-if="failed" role="status" class="light-fill__error">
    {{ t('填写进度暂不可用，请核对可见列并刷新表格。', 'Field progress unavailable. Check visible columns and refresh the grid.') }}
  </p>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import type { MultitableApiClient } from '../api/client'
import StockPrepExecutionCheck from './StockPrepExecutionCheck.vue'
import { matchFillProgress, type StockPrepFillPage } from '../stockPrepLightFill'

const props = defineProps<{
  sheetId: string
  page: StockPrepFillPage
  client: Pick<MultitableApiClient, 'readStockPrepFillProgress' | 'readStockPrepExecutionChecks' | 'updateStockPrepExecutionChecks'>
  isZh: boolean
}>()
const emit = defineEmits<{ 'open-record': [id: string]; available: [shown: boolean | null] }>()
const t = (zh: string, en: string) => props.isZh ? zh : en
const summary = shallowRef<ReturnType<typeof matchFillProgress>>(null)
const expanded = ref('')
const failed = ref(false)
const opened = computed(() => summary.value?.roles.find(role => role.key === expanded.value))

const selectedRecord = computed(() => summary.value?.executionCheckAvailable && props.page.selected && props.page.rows.length === 1
  ? props.page.rows[0] : null)

// Inputs come from the current grid, never the off-page selection cache.
watch([() => props.sheetId, () => props.page, () => props.client], async ([sheetId, page, client], _, cleanup) => {
  const controller = new AbortController()
  cleanup(() => controller.abort())
  summary.value = null
  failed.value = false
  emit('available', null)
  if (page.overLimit) return
  if (!sheetId || !page.rows.length || page.rows.length > 200 || !page.fields.length) {
    emit('available', false)
    return
  }
  try {
    const reply = await client.readStockPrepFillProgress(sheetId, page.rows.map(row => row.id), controller.signal)
    if (controller.signal.aborted) return
    if (reply?.available === false) {
      emit('available', false)
      return
    }
    summary.value = matchFillProgress(sheetId, page, reply)
    failed.value = !summary.value
    if (!opened.value?.pending.length) expanded.value = ''
    emit('available', summary.value ? true : null)
  } catch {
    if (!controller.signal.aborted) failed.value = true
  }
}, { immediate: true })
</script>

<style scoped>
.light-fill {
  display: grid; grid-template-columns: minmax(0, 1fr); grid-auto-rows: max-content;
  gap: 8px; min-width: 0; max-height: min(40vh, 22rem); overflow: auto; overscroll-behavior: contain;
  font-size: 14px; overflow-wrap: anywhere;
}
.light-fill__head, .light-fill__roles, .light-fill__rows { display: flex; gap: 8px 14px; align-items: center; flex-wrap: wrap; }
.light-fill__head span, .light-fill small, .light-fill__error { color: var(--mt-text-secondary, #52647c); }
.light-fill__fields { margin: 0; }
.light-fill__roles button, .light-fill__rows button {
  display: inline-flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; min-width: 0; max-width: 100%;
  padding: 7px 11px; background: var(--mt-surface, white); color: inherit; font: inherit;
  border: 1px solid var(--mt-border, #d6e0eb); border-radius: 7px; cursor: pointer; text-align: start;
}
.light-fill__roles button:disabled { cursor: default; opacity: 1; }
.light-fill button[aria-expanded="true"] { background: var(--mt-selected-bg, #eff6ff); }
.light-fill button:enabled span:last-child, .light-fill__rows button { color: var(--mt-primary, #2259ba); }
.light-fill__roles b { font-variant-numeric: tabular-nums; }
@media (max-width: 600px) {
  .light-fill__roles button { width: 100%; }
  .light-fill__roles b { margin-inline-start: auto; }
}
</style>
