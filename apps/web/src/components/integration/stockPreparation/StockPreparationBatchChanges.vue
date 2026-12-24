<template>
  <section class="batch-changes" aria-labelledby="stock-prep-batch-changes-heading">
    <h3 id="stock-prep-batch-changes-heading">{{ bi('PLM 批次变更', 'PLM batch changes') }}</h3>
    <button
      v-if="!changes" type="button" class="batch-changes__button" :disabled="loading"
      data-testid="stock-prep-batch-changes-load" @click="load(page)"
    >{{ loading ? bi('正在读取…', 'Loading…') : bi('查看本批变更', 'View batch changes') }}</button>
    <p v-if="failed" role="status">{{ bi('暂时无法核对本批变更。', 'Changes for this batch are unavailable.') }}</p>
    <template v-if="changes">
      <p role="status" data-testid="stock-prep-batch-changes-baseline">
        {{ changes.baseSnapshotVersion === null ? bi('首批接收，作为后续比较基准', 'First receipt, used as the baseline for later batches')
          : bi(`与 PLM 第 ${changes.baseSnapshotVersion} 批比较`, `Compared with PLM batch ${changes.baseSnapshotVersion}`) }}
      </p>
      <ul v-if="visibleKinds.length || changes.reviewCount" class="batch-changes__counts" data-testid="stock-prep-batch-changes-counts">
        <li v-for="kind in visibleKinds" :key="kind">{{ label(kind) }} {{ changes.counts[kind] }}</li>
        <li v-if="changes.reviewCount">{{ bi('待核对', 'Needs review') }} {{ changes.reviewCount }}</li>
      </ul>
      <p v-else-if="changes.baseSnapshotVersion !== null">{{ bi('本批未发现新增、移除、数量或规格变化。', 'No additions, removals, quantity changes or specification changes in this batch.') }}</p>
      <div v-if="changes.rows.length" class="batch-changes__scroll" role="region" tabindex="0" aria-labelledby="stock-prep-batch-changes-heading">
        <table data-testid="stock-prep-batch-changes">
          <thead>
            <tr>
              <th scope="col">{{ bi('物料', 'Material') }}</th>
              <th scope="col">{{ bi('变更', 'Change') }}</th>
              <th scope="col">{{ bi('PLM 数量', 'PLM quantity') }}</th>
              <th scope="col">{{ bi('规格型号', 'Specification') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in changes.rows" :key="row.snapshotLineId">
              <td>
                {{ row.componentCode ?? row.componentName ?? '—' }}
                <small v-if="row.componentCode && row.componentName">{{ row.componentName }}</small>
              </td>
              <td>{{ row.changes.map(label).join(bi('、', ', ')) }}</td>
              <td>
                {{ compare(row.beforeQuantity, row.afterQuantity) }} {{ row.designUnit }}
                <small v-if="row.changes.includes('increased') || row.changes.includes('decreased')">
                  {{ delta(row.beforeQuantity, row.afterQuantity) }}
                </small>
              </td>
              <td>{{ compare(row.beforeSpecification, row.afterSpecification) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="batch-changes__actions">
        <template v-if="changes.page.count > 1">
          <button
            type="button" class="batch-changes__button" :disabled="changes.page.index === 0"
            data-testid="stock-prep-batch-changes-prev" @click="load(changes.page.index - 1)"
          >{{ bi('上一页', 'Previous') }}</button>
          <span>{{ changes.page.index + 1 }} / {{ changes.page.count }}</span>
          <button
            type="button" class="batch-changes__button" :disabled="changes.page.next === null"
            data-testid="stock-prep-batch-changes-next" @click="load(changes.page.next)"
          >{{ bi('下一页', 'Next') }}</button>
        </template>
        <button type="button" class="batch-changes__button" @click="close">{{ bi('收起变更', 'Close changes') }}</button>
      </div>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import type { IntegrationApiErrorFields } from '../../../services/integration/workbench'
import {
  getStockPreparationSnapshotChanges, STOCK_PREPARATION_BATCH_CHANGE_KINDS,
  type StockPreparationBatchChangeKind, type StockPreparationProjectBatch, type StockPreparationSnapshotChanges,
} from '../../../services/integration/stockPreparation/bomSnapshotDiff'

const props = defineProps<{ batch: StockPreparationProjectBatch; isCurrent: () => boolean }>()
const emit = defineEmits<{ (e: 'access-lost'): void }>()
const { locale } = useLocale()
const bi = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const labels: Record<StockPreparationBatchChangeKind, [string, string]> = {
  added: ['新增物料', 'Added material'],
  removed: ['移除物料', 'Removed material'],
  increased: ['数量增加', 'Quantity increased'],
  decreased: ['数量减少', 'Quantity decreased'],
  specChanged: ['规格变更', 'Specification changed'],
}

const changes = ref<StockPreparationSnapshotChanges | null>(null)
const page = ref(0)
const loading = ref(false)
const failed = ref(false)
const canLoadDetails = computed(() => !changes.value && !loading.value)
const visibleKinds = computed(() => STOCK_PREPARATION_BATCH_CHANGE_KINDS.filter(kind => (changes.value?.counts[kind] ?? 0) > 0))
const formatDelta = computed(() => new Intl.NumberFormat(locale.value, {
  signDisplay: 'exceptZero', maximumSignificantDigits: 15,
}))
let sequence = 0

function label(kind: StockPreparationBatchChangeKind): string {
  return bi(...labels[kind])
}

function compare(before: string | number | null, after: string | number | null): string {
  if (before === after) return String(after ?? '—')
  return `${before ?? '—'} → ${after ?? '—'}`
}

function delta(before: number | null, after: number | null): string {
  return before === null || after === null ? '' : formatDelta.value.format(after - before)
}

function close(): void {
  sequence += 1
  page.value = 0
  changes.value = null
  failed.value = false
  loading.value = false
}

onBeforeUnmount(close)

async function load(index: number | null): Promise<void> {
  if (index === null || loading.value || !props.isCurrent()) return
  const request = ++sequence
  page.value = index
  changes.value = null
  failed.value = false
  loading.value = true
  try {
    const result = await getStockPreparationSnapshotChanges(props.batch, index)
    if (request === sequence && props.isCurrent()) changes.value = result
  } catch (error) {
    if (request !== sequence || !props.isCurrent()) return
    const status = (error as IntegrationApiErrorFields | null)?.status
    if (status === 401 || status === 403) emit('access-lost')
    else failed.value = true
  } finally {
    if (request === sequence) loading.value = false
  }
}

function loadMissingDetails(): Promise<void> | undefined {
  if (canLoadDetails.value) return load(page.value)
}

defineExpose({ canLoadDetails, loadMissingDetails })
</script>

<style scoped>
.batch-changes {
  display: grid;
  gap: var(--ms-space-2);
  min-width: 0;
  justify-items: start;
}
.batch-changes h3, .batch-changes p { margin: 0; font-size: 14px; }
.batch-changes__actions, .batch-changes__counts {
  display: flex;
  gap: var(--ms-space-2);
  align-items: center;
  flex-wrap: wrap;
}
.batch-changes__counts {
  list-style: none;
  margin: 0;
  padding: 0;
}
.batch-changes__counts li {
  padding: 3px 8px;
  border-radius: 5px;
  background: var(--ms-bg-page);
}
.batch-changes__button {
  background: var(--ms-bg-card);
  border: 1px solid var(--ms-border-light);
  border-radius: 6px;
  padding: 5px 10px;
  color: var(--ms-color-primary);
  font: inherit;
  cursor: pointer;
}
.batch-changes__button:disabled { opacity: .6; cursor: default; }
.batch-changes__scroll { max-width: 100%; overflow: auto; }
.batch-changes table { border-collapse: collapse; min-width: min(560px, 100%); }
.batch-changes :is(th, td) {
  text-align: left;
  vertical-align: top;
  padding: 8px 10px;
  border-bottom: 1px solid var(--ms-border-light);
}
.batch-changes small { display: block; color: var(--ms-text-secondary); }
</style>
