<template>
  <div class="sp-snap__details">
    <section class="sp-snap__dispatch" aria-labelledby="stock-prep-received-lines-heading">
      <h3 id="stock-prep-received-lines-heading">{{ bi('原始接收明细', 'Original received lines') }}</h3>
      <button
        v-if="!receivedLines" type="button" class="sp-snap__rows-toggle"
        data-testid="stock-prep-received-lines-load" :disabled="receivedLoading" @click="loadReceivedLines(receivedPage)"
      >
        {{ receivedLoading ? bi('正在读取…', 'Loading…') : bi('查看原始接收明细', 'View received lines') }}
      </button>
      <p v-if="receivedError" role="status" data-testid="stock-prep-received-lines-error">{{ bi('暂时无法读取本批次原始接收明细。', 'Received lines for this batch are unavailable.') }}</p>
      <template v-if="receivedLines">
        <p class="sp-snap__rows-note" role="status">
          {{ bi(`第 ${receivedLines.snapshotVersion} 批共接收 ${receivedLines.receivedCount} 行，含尚未下发的物料。— 表示未记录。`,
            `Batch ${receivedLines.snapshotVersion} received ${receivedLines.receivedCount} lines, including any not yet dispatched. A dash means no value was recorded.`) }}
        </p>
        <button
          v-if="hasReceivedSourceVersion" type="button" class="sp-snap__rows-toggle"
          data-testid="stock-prep-received-source-version-toggle" :aria-expanded="showReceivedSourceVersion"
          aria-controls="stock-prep-received-lines-table" @click="showReceivedSourceVersion = !showReceivedSourceVersion"
        >{{ showReceivedSourceVersion ? bi('隐藏源版本', 'Hide source versions') : bi('显示源版本', 'Show source versions') }}</button>
        <div class="sp-snap__table-wrap" role="region" tabindex="0" aria-labelledby="stock-prep-received-lines-heading">
          <table id="stock-prep-received-lines-table" ref="receivedTable" class="sp-snap__table" data-testid="stock-prep-received-lines" aria-labelledby="stock-prep-received-lines-heading">
            <thead>
              <tr>
                <th scope="col">{{ bi('物料编码', 'Material code') }}</th>
                <th scope="col">{{ bi('物料名称', 'Material name') }}</th>
                <th scope="col">{{ bi('规格型号', 'Specification') }}</th>
                <th scope="col">{{ bi('接收数量', 'Received quantity') }}</th>
                <th scope="col">{{ bi('单位', 'Unit') }}</th>
                <th v-if="hasReceivedSourceVersion && showReceivedSourceVersion" scope="col">{{ bi('PLM 源版本', 'PLM source version') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in receivedLines.rows" :key="row.snapshotLineId" :data-received-line="row.snapshotLineId" tabindex="-1">
                <td>{{ row.componentCode || '—' }}</td>
                <td>{{ row.componentName || '—' }}</td>
                <td>{{ row.specification || '—' }}</td>
                <td>{{ row.receivedQuantity ?? '—' }}</td>
                <td>{{ row.designUnit || '—' }}</td>
                <td v-if="hasReceivedSourceVersion && showReceivedSourceVersion" data-testid="stock-prep-received-source-version">{{ row.sourceVersion || '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <section v-if="batchProcessingRows.length" class="sp-snap__spec-reviews" aria-labelledby="stock-prep-batch-processing-heading" data-testid="stock-prep-protected-spec-reviews">
          <div class="sp-snap__received-controls">
            <h4 id="stock-prep-batch-processing-heading">{{ bi('本批处理记录', 'Review history for this batch') }}</h4>
            <button
              v-if="deferredProcessingRows.length && deferredProcessingRows.length < batchProcessingRows.length"
              type="button" class="sp-snap__rows-toggle" data-testid="stock-prep-processing-deferred-filter"
              aria-controls="stock-prep-batch-processing-list" :aria-pressed="onlyDeferredProcessing"
              @click="onlyDeferredProcessing = !onlyDeferredProcessing"
            >{{ bi('本页只看暂缓（' + deferredProcessingRows.length + '）', 'Only deferred on this page (' + deferredProcessingRows.length + ')') }}</button>
          </div>
          <p v-if="visibleBatchProcessingRows.some(row => row.protection?.planRecordCount === 2)" data-testid="stock-prep-protected-spec-plan">
            {{ bi('同一计划有物料先标记完成，两项规格变更均退回待确认，原行保留。',
              'A material in this plan was marked complete. Both specification changes returned to confirmation, and their original rows were preserved.') }}
          </p>
          <ul id="stock-prep-batch-processing-list">
            <li v-for="row in visibleBatchProcessingRows" :key="row.snapshotLineId">
              <div class="sp-snap__received-controls">
                <strong>{{ row.componentCode || '—' }}<template v-if="row.protection"> · {{ bi('接收型号', 'Received model') }} {{ row.specification || '—' }}</template></strong>
                <button
                  type="button" class="sp-snap__rows-toggle" data-testid="stock-prep-locate-received-line"
                  @click="locateReceivedLine(row.snapshotLineId)"
                >{{ bi('定位原始行', 'Find received line') }}</button>
              </div>
              <div v-if="row.protection" class="sp-snap__spec-events" data-testid="stock-prep-protected-spec-review">
                <p>
                  {{ bi('确认时间', 'Confirmed at') }} <time :datetime="row.protection.confirmedAt">{{ reviewTime(row.protection.confirmedAt) }}</time>
                </p>
                <p>
                  {{ bi('确认失效时间', 'Confirmation invalidated at') }} <time :datetime="row.protection.invalidatedAt">{{ reviewTime(row.protection.invalidatedAt) }}</time>
                  <template v-if="!row.protection.planRecordCount">
                    {{ bi('采购或仓库已标记完成，原规格受保护。本次确认未写入。', 'Purchasing or the warehouse marked the row complete. The original specification was protected and this confirmation did not write the row.') }}
                  </template>
                </p>
                <p v-if="row.protection.deferredAt" data-testid="stock-prep-protected-spec-deferred">
                  {{ bi('暂缓时间', 'Deferred at') }} <time :datetime="row.protection.deferredAt">{{ reviewTime(row.protection.deferredAt) }}</time>
                </p>
              </div>
              <div v-if="row.appliedPair" class="sp-snap__spec-events" data-testid="stock-prep-applied-paired-review">
                <p><strong>{{ bi('原行名称和规格已写回', 'Name and specification written to the original row') }}</strong></p>
                <p>
                  {{ bi('名称', 'Name') }}
                  {{ row.appliedPair.name.beforeName?.trim() ? row.appliedPair.name.beforeName : bi('原名称未记录', 'Original name unavailable') }} → {{ row.appliedPair.name.afterName }}
                </p>
                <p>
                  {{ bi('规格', 'Specification') }}
                  {{ row.appliedPair.spec.beforeSpecification?.trim() ? row.appliedPair.spec.beforeSpecification : bi('原规格未记录', 'Original specification unavailable') }} → {{ row.appliedPair.spec.afterSpecification }}
                </p>
                <p>{{ bi('确认时间', 'Confirmed at') }} <time :datetime="row.appliedPair.spec.confirmedAt">{{ reviewTime(row.appliedPair.spec.confirmedAt) }}</time></p>
                <p>{{ bi('写回时间', 'Written at') }} <time :datetime="row.appliedPair.spec.writtenAt">{{ reviewTime(row.appliedPair.spec.writtenAt) }}</time></p>
                <p v-if="row.appliedPair.spec.reviewedAt" data-testid="stock-prep-applied-paired-reviewed">
                  {{ bi('复核时间', 'Reviewed at') }} <time :datetime="row.appliedPair.spec.reviewedAt">{{ reviewTime(row.appliedPair.spec.reviewedAt) }}</time>
                </p>
                <p v-else>{{ bi('待复核', 'Awaiting review') }}</p>
              </div>
              <div v-else-if="row.applied" class="sp-snap__spec-events" data-testid="stock-prep-applied-spec-review">
                <p>
                  <strong>{{ bi('原行规格已写回', 'Specification written to the original row') }}</strong>
                  {{ row.applied.beforeSpecification?.trim() ? row.applied.beforeSpecification : bi('原规格未记录', 'Original specification unavailable') }} → {{ row.applied.afterSpecification }}
                </p>
                <p>{{ bi('确认时间', 'Confirmed at') }} <time :datetime="row.applied.confirmedAt">{{ reviewTime(row.applied.confirmedAt) }}</time></p>
                <p>{{ bi('写回时间', 'Written at') }} <time :datetime="row.applied.writtenAt">{{ reviewTime(row.applied.writtenAt) }}</time></p>
                <p v-if="row.applied.reviewedAt" data-testid="stock-prep-applied-spec-reviewed">
                  {{ bi('复核时间', 'Reviewed at') }} <time :datetime="row.applied.reviewedAt">{{ reviewTime(row.applied.reviewedAt) }}</time>
                </p>
                <p v-else>{{ bi('待复核', 'Awaiting review') }}</p>
              </div>
              <div v-if="row.appliedName && !row.appliedPair" class="sp-snap__spec-events" data-testid="stock-prep-applied-name-review">
                <p>
                  <strong>{{ bi('原行名称已写回', 'Name written to the original row') }}</strong>
                  {{ row.appliedName.beforeName?.trim() ? row.appliedName.beforeName : bi('原名称未记录', 'Original name unavailable') }} → {{ row.appliedName.afterName }}
                </p>
                <p>{{ bi('确认时间', 'Confirmed at') }} <time :datetime="row.appliedName.confirmedAt">{{ reviewTime(row.appliedName.confirmedAt) }}</time></p>
                <p>{{ bi('写回时间', 'Written at') }} <time :datetime="row.appliedName.writtenAt">{{ reviewTime(row.appliedName.writtenAt) }}</time></p>
                <p v-if="row.appliedName.reviewedAt" data-testid="stock-prep-applied-name-reviewed">
                  {{ bi('复核时间', 'Reviewed at') }} <time :datetime="row.appliedName.reviewedAt">{{ reviewTime(row.appliedName.reviewedAt) }}</time>
                </p>
                <p v-else>{{ bi('待复核', 'Awaiting review') }}</p>
              </div>
              <div v-if="row.standaloneDeferral" class="sp-snap__spec-events" data-testid="stock-prep-standalone-deferral">
                <p>
                  {{ bi('已暂缓', 'Deferred') }}
                  <time :datetime="row.standaloneDeferral.deferredAt">{{ reviewTime(row.standaloneDeferral.deferredAt) }}</time>
                </p>
              </div>
              <div v-if="row.selectedDeferral" class="sp-snap__spec-events" data-testid="stock-prep-selected-deferral">
                <p>
                  {{ bi('下发其他物料时暂缓本项', 'Deferred when other materials were dispatched') }}
                  <time :datetime="row.selectedDeferral.deferredAt">{{ reviewTime(row.selectedDeferral.deferredAt) }}</time>
                </p>
              </div>
            </li>
          </ul>
        </section>
        <div class="sp-snap__received-controls">
          <template v-if="receivedLines.page.count > 1">
            <button
              type="button" class="sp-snap__rows-toggle" :disabled="receivedLines.page.index === 0"
              data-testid="stock-prep-received-lines-prev" @click="loadReceivedLines(receivedLines.page.index - 1)"
            >
              {{ bi('上一页', 'Previous') }}
            </button>
            <span>{{ receivedLines.page.index + 1 }} / {{ receivedLines.page.count }}</span>
            <button
              type="button" class="sp-snap__rows-toggle" :disabled="receivedLines.page.next === null"
              data-testid="stock-prep-received-lines-next" @click="loadReceivedLines(receivedLines.page.next)"
            >
              {{ bi('下一页', 'Next') }}
            </button>
          </template>
          <button type="button" class="sp-snap__rows-toggle" data-testid="stock-prep-received-lines-close" @click="resetReceivedLines">
            {{ bi('收起明细', 'Close details') }}
          </button>
        </div>
      </template>
    </section>
    <StockPreparationReductionHistory
      v-if="showHistory && scope.registeredProjectNo" :key="processingHistoryRevision"
      :project-no="scope.registeredProjectNo" :scope="fillProgressScope ?? scope"
      :batch="batch" :is-current="isCurrent" @access-lost="emit('access-lost', $event)"
    />
    <section v-if="showHistory" class="sp-snap__dispatch" aria-labelledby="stock-prep-dispatch-history-heading">
      <h3 id="stock-prep-dispatch-history-heading">{{ bi('本批次下发记录', 'Dispatch history for this batch') }}</h3>
      <button
        type="button"
        class="sp-snap__rows-toggle"
        :disabled="dispatchHistoryLoading || fillProgressLoading || openingDispatchLineId !== null"
        data-testid="stock-prep-dispatch-history-load"
        @click="loadDispatchHistory"
      >
        {{ dispatchHistoryLoading ? bi('正在读取…', 'Loading…')
          : dispatchHistory ? bi('刷新下发记录', 'Refresh dispatch history') : bi('查看下发记录', 'View dispatch history') }}
      </button>
      <p v-if="dispatchHistoryError" role="status">{{ bi('暂时无法读取本批次下发记录。', 'Dispatch history for this batch is unavailable.') }}</p>
      <p v-else-if="dispatchHistory?.dispatchedCount === 0">{{ bi('本批次暂无已下发记录。', 'No dispatches are recorded for this batch.') }}</p>
      <p v-if="dispatchRecordUnavailable" role="status" data-testid="stock-prep-dispatch-open-unavailable">
        {{ bi('暂时无法打开这条待填写记录。', 'This pending record is unavailable.') }}
      </p>
      <p v-if="fillProgressOverLimit" role="status" data-testid="stock-prep-dispatch-fill-progress-limit">
        {{ bi(`本批次下发超过 ${STOCK_PREPARATION_BATCH_FILL_LIMIT} 条记录，请到多维表按页查看填写进度。`,
          `This batch contains over ${STOCK_PREPARATION_BATCH_FILL_LIMIT} dispatched records. View fill progress page by page in the multitable.`) }}
      </p>
      <template v-else-if="canReadFillProgress">
        <button
          type="button" class="sp-snap__rows-toggle" data-testid="stock-prep-dispatch-fill-progress-open"
          :disabled="openingDispatchLineId !== null"
          :aria-expanded="fillProgressOpen" @click="toggleFillProgress"
        >{{ fillProgressOpen ? bi('收起填写进度', 'Hide fill progress') : bi('查看本批次填写进度', 'View batch fill progress') }}</button>
        <template v-if="fillProgressOpen">
          <button
            type="button" class="sp-snap__rows-toggle" data-testid="stock-prep-dispatch-fill-progress-refresh"
            :disabled="fillProgressLoading || openingDispatchLineId !== null"
            @click="loadFillProgress"
          >{{ bi('刷新填写进度', 'Refresh fill progress') }}</button>
          <p v-if="fillProgressLoading" role="status">{{ bi('正在读取填写进度…', 'Loading fill progress…') }}</p>
          <p v-else-if="!fillProgress" role="status" data-testid="stock-prep-dispatch-fill-progress-unavailable">
            {{ bi('暂时无法读取本批次填写进度。', 'Fill progress for this batch is unavailable.') }}
          </p>
          <div v-else class="sp-snap__fill-progress" data-testid="stock-prep-dispatch-fill-progress">
            <p v-if="fillProgress.visibleCount < fillProgress.recordCount" role="status">
              {{ bi(`本批次共 ${fillProgress.recordCount} 条已下发记录，填写进度仅统计其中 ${fillProgress.visibleCount} 条。`,
                `Fill progress covers ${fillProgress.visibleCount} of the ${fillProgress.recordCount} dispatched records.`) }}
            </p>
            <p v-else>{{ bi(`本批次共 ${fillProgress.recordCount} 条已下发记录。`,
              `This batch contains ${fillProgress.recordCount} dispatched records.`) }}</p>
            <ul v-if="fillProgress.visibleCount > 0">
              <li v-for="role in fillProgress.roles" :key="role.key" data-testid="stock-prep-dispatch-fill-progress-role">
                <span>{{ bi(role.title.zh, role.title.en) }}{{ role.mine ? bi('（我的岗位）', ' (my role)') : '' }}</span>
                <span>{{ bi(`已填写 ${role.filled} / ${fillProgress.visibleCount}`, `Filled ${role.filled} / ${fillProgress.visibleCount}`) }}</span>
                <button
                  v-if="role.pendingIds.length" type="button" class="sp-snap__rows-toggle"
                  data-testid="stock-prep-dispatch-fill-pending"
                  :aria-label="bi(`只看${role.title.zh}待填`, `Show only pending ${role.title.en} records`)"
                  :aria-pressed="pendingRoleKey === role.key"
                  @click="pendingRoleKey = pendingRoleKey === role.key ? '' : role.key"
                >{{ bi('只看待填', 'Show pending only') }}</button>
              </li>
            </ul>
          </div>
        </template>
      </template>
      <p v-if="pendingRole" role="status" data-testid="stock-prep-dispatch-pending-role">
        {{ bi(`显示${pendingRole.title.zh}待填的记录`, `Showing pending ${pendingRole.title.en} records`) }}
        <button
          type="button" class="sp-snap__rows-toggle" data-testid="stock-prep-dispatch-pending-clear"
          @click="pendingRoleKey = ''"
        >{{ bi('查看全部下发', 'Show all dispatched records') }}</button>
      </p>
      <div v-if="dispatchHistory?.rows.length" class="sp-snap__table-wrap" role="region" tabindex="0" aria-labelledby="stock-prep-dispatch-history-heading">
        <table class="sp-snap__table" data-testid="stock-prep-dispatch-history">
          <thead>
            <tr>
              <th scope="col">{{ bi('物料', 'Material') }}</th>
              <th scope="col">{{ bi('PLM 接收', 'Received from PLM') }}</th>
              <th scope="col">{{ bi('确认时基准', 'Baseline at confirmation') }}</th>
              <th scope="col">{{ bi('处置方式', 'Disposition') }}</th>
              <th scope="col">{{ bi('实际下发', 'Dispatched') }}</th>
              <th v-if="fillProgress" scope="col">{{ bi('填写状态', 'Fill status') }}</th>
              <th v-if="canOpenDispatchRecord" scope="col">{{ bi('待填写', 'Pending entries') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in visibleDispatchRows" :key="row.snapshotLineId">
              <td>{{ row.componentCode ?? bi('物料编码未记录', 'Material code unavailable') }}</td>
              <td>
                {{ row.receivedQuantity }} {{ row.designUnit }}
                <small
                  v-if="dispatchSourceModels.get(row.snapshotLineId)" class="sp-snap__basis-origin sp-snap__received-model"
                  data-testid="stock-prep-dispatch-received-model"
                >{{ bi('型号', 'Model') }} {{ dispatchSourceModels.get(row.snapshotLineId) }}</small>
                <button
                  v-if="dispatchSourceModels.has(row.snapshotLineId)" type="button"
                  class="sp-snap__rows-toggle sp-snap__basis-origin" data-testid="stock-prep-dispatch-locate-received-line"
                  :aria-label="row.componentCode ? bi('定位 ' + row.componentCode + ' 的原始行', 'Find received line for ' + row.componentCode) : undefined"
                  @click="locateReceivedLine(row.snapshotLineId)"
                >{{ bi('定位原始行', 'Find received line') }}</button>
              </td>
              <td>
                {{ row.comparisonQuantity === null ? '—' : `${row.comparisonQuantity} ${row.designUnit}` }}
                <small v-if="row.comparisonBasisBatchVersion" class="sp-snap__basis-origin">
                  {{ bi(`第 ${row.comparisonBasisBatchVersion} 批独立需求`, `Independent demand from batch ${row.comparisonBasisBatchVersion}`) }}
                </small>
                <button
                  v-if="canOpenDispatchBasis(row)" type="button" class="sp-snap__rows-toggle sp-snap__basis-origin"
                  data-testid="stock-prep-history-open-dispatch-basis" @click="activateDispatchBasis(row)"
                >{{ bi('查看第 ' + row.comparisonBasisBatchVersion + ' 批基准', 'View batch ' + row.comparisonBasisBatchVersion + ' baseline') }}</button>
                <small v-if="row.modelChange" class="sp-snap__basis-origin" data-testid="stock-prep-dispatch-prior-model">
                  {{ bi('原行型号', 'Original row model') }} {{ row.modelChange.priorModel }}
                </small>
              </td>
              <td>
                {{ row.modelChange ? bi('仅新增量使用新型号', 'Use new model for added quantity')
                  : row.mode === 'supplement' ? bi('补差', 'Supplement') : bi('独立新增', 'Add independent demand') }}
              </td>
              <td>
                {{ row.dispatchedQuantity }} {{ row.designUnit }}
                <small v-if="row.modelChange" class="sp-snap__basis-origin" data-testid="stock-prep-dispatch-added-model">
                  {{ bi('新增行型号', 'Added row model') }} {{ row.modelChange.receivedModel }}
                </small>
              </td>
              <td v-if="fillProgress" data-testid="stock-prep-dispatch-row-fill-status">
                {{ fillStatusByRecord.get(row.recordId) ?? bi('未纳入填写统计', 'Not included in fill progress') }}
              </td>
              <td v-if="canOpenDispatchRecord">
                <button
                  v-if="isStockPreparationDispatchLocatorHandle(row.recordId)"
                  type="button" class="sp-snap__rows-toggle" data-testid="stock-prep-dispatch-open-record"
                  :disabled="fillProgressLoading || openingDispatchLineId !== null" @click="activateDispatchRecord(row)"
                >
                  {{ openingDispatchLineId === row.snapshotLineId ? bi('核对中…', 'Checking…') : bi('在待填写中打开', 'Open in pending entries') }}
                </button>
                <span v-else>—</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import StockPreparationReductionHistory from './StockPreparationReductionHistory.vue'
import type { IntegrationApiErrorFields, IntegrationScope } from '../../../services/integration/workbench'
import {
  canReadStockPreparationBatchFillProgress, readStockPreparationBatchFillProgress, STOCK_PREPARATION_BATCH_FILL_LIMIT,
  type StockPreparationBatchFillSummary,
} from '../../../services/integration/stockPreparation/batchFillProgress'
import {
  getStockPreparationSnapshotReceivedLines, getStockPreparationSnapshotDispatchHistory, isStockPreparationDispatchLocatorHandle,
  type StockPreparationProjectBatch, type SnapshotDetailScope, type StockPreparationDispatchRegisteredTarget,
  type StockPreparationSnapshotReceivedLines, type StockPreparationSnapshotDispatchHistory,
} from '../../../services/integration/stockPreparation/bomSnapshotDiff'

const props = withDefaults(defineProps<{
  batch: StockPreparationProjectBatch & { lineCount?: number }
  scope: SnapshotDetailScope
  fillProgressScope?: IntegrationScope
  initialDispatchHistory?: StockPreparationSnapshotDispatchHistory
  availableBasisVersions?: readonly number[]
  processingHistoryRevision?: number
  showHistory?: boolean
  isCurrent?: () => boolean
  openDispatchRecord?: (
    batch: StockPreparationProjectBatch,
    target: StockPreparationDispatchRegisteredTarget,
    recordId: string,
    receiptCurrent: () => boolean,
  ) => Promise<boolean>
}>(), {
  showHistory: true,
  isCurrent: () => true,
  openDispatchRecord: undefined,
  fillProgressScope: undefined,
  initialDispatchHistory: undefined,
  availableBasisVersions: () => [],
  processingHistoryRevision: 0,
})
const emit = defineEmits<{
  (e: 'access-lost', error: unknown): void
  (e: 'open-dispatch-basis', version: number): void
}>()
type DispatchRow = StockPreparationSnapshotDispatchHistory['rows'][number]
const { locale } = useLocale()
const bi = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const receivedLines = ref<StockPreparationSnapshotReceivedLines | null>(null)
const receivedTable = ref<HTMLTableElement | null>(null)
const showReceivedSourceVersion = ref(false)
const hasReceivedSourceVersion = computed(() => receivedLines.value?.rows.some(row => Boolean(row.sourceVersion)) ?? false)

function locateReceivedLine(snapshotLineId: string): void {
  if (!props.isCurrent()) return
  const rows = receivedTable.value?.tBodies[0]?.rows
  if (!rows) return
  const row = Array.from(rows).find(candidate => candidate.dataset.receivedLine === snapshotLineId)
  row?.focus({ preventScroll: true })
  row?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
}
const batchProcessingRows = computed(() => {
  const page = receivedLines.value
  if (!page) return []
  const protectedById = new Map(page.protectedSpecReviews?.map(review => [review.snapshotLineId, review]))
  const appliedById = new Map(page.appliedSpecChanges?.map(change => [change.snapshotLineId, change]))
  const appliedNameById = new Map(page.appliedNameChanges?.map(change => [change.snapshotLineId, change]))
  const standaloneById = new Map(page.standaloneDeferrals?.map(deferral => [deferral.snapshotLineId, deferral]))
  const selectedById = new Map(page.selectedDeferrals?.map(deferral => [deferral.snapshotLineId, deferral]))
  return page.rows.flatMap(({ snapshotLineId, componentCode, specification }) => {
    const protection = protectedById.get(snapshotLineId)
    const applied = appliedById.get(snapshotLineId)
    const appliedName = appliedNameById.get(snapshotLineId)
    const appliedPair = applied && appliedName && applied.confirmedAt === appliedName.confirmedAt
      && applied.writtenAt === appliedName.writtenAt && applied.reviewedAt === appliedName.reviewedAt
      ? { spec: applied, name: appliedName } : null
    const standaloneDeferral = standaloneById.get(snapshotLineId)
    const selectedDeferral = selectedById.get(snapshotLineId)
    if (!protection && !applied && !appliedName && !standaloneDeferral && !selectedDeferral) return []
    return [{ snapshotLineId, componentCode, specification, protection, applied, appliedName, appliedPair, standaloneDeferral, selectedDeferral }]
  })
})
const onlyDeferredProcessing = ref(false)
const deferredProcessingRows = computed(() => batchProcessingRows.value.filter(row =>
  row.standaloneDeferral || row.selectedDeferral || row.protection?.deferredAt,
))
const visibleBatchProcessingRows = computed(() => onlyDeferredProcessing.value ? deferredProcessingRows.value : batchProcessingRows.value)
const reviewTime = (at: string) => new Date(at).toLocaleString(locale.value)
const receivedPage = ref(0)
const receivedLoading = ref(false)
const receivedError = ref(false)
let receivedSeq = 0
// The registered batch picker passes a fresh receipt only after restoring and
// validating its selection. The existing selection key discards it on exit.
const dispatchHistory = ref<StockPreparationSnapshotDispatchHistory | null>(
  props.initialDispatchHistory?.snapshotBatchId === props.batch.snapshotBatchId
    && props.initialDispatchHistory.snapshotVersion === props.batch.snapshotVersion
    && props.initialDispatchHistory.registeredTarget?.projectNo === props.scope.registeredProjectNo
    && props.isCurrent() ? props.initialDispatchHistory : null,
)
// The panel is keyed by selection. Keep only the verified target and line-to-record
// identities across transient failures, even while the displayed history is cleared.
function receiptIdentity(history: StockPreparationSnapshotDispatchHistory | null) {
  const target = history?.registeredTarget
  if (!history?.rows.length || !target || target.projectNo !== props.scope.registeredProjectNo) return null
  return { ...target, records: new Map(history.rows.map(row => [row.snapshotLineId, row.recordId])) }
}
let verifiedReceipt = receiptIdentity(dispatchHistory.value)
const dispatchSourceModels = computed(() => {
  const models = new Map<string, string | null>()
  const received = receivedLines.value
  const history = dispatchHistory.value
  if (!received || !history || received.snapshotBatchId !== history.snapshotBatchId
    || received.snapshotVersion !== history.snapshotVersion) return models
  const sources = new Map(received.rows.map(row => [row.snapshotLineId, row]))
  for (const row of history.rows) {
    const source = sources.get(row.snapshotLineId)
    if (source?.receivedQuantity === row.receivedQuantity && source.designUnit === row.designUnit
      && source.componentCode === row.componentCode) {
      models.set(row.snapshotLineId, source.specification?.trim() || null)
    }
  }
  return models
})
const dispatchHistoryLoading = ref(false)
const dispatchHistoryError = ref(false)
const openingDispatchLineId = ref<string | null>(null)
const dispatchRecordUnavailable = ref(false)
const canOpenDispatchRecord = computed(() => props.openDispatchRecord && dispatchHistory.value?.registeredTarget
  && dispatchHistory.value.rows.some(row => isStockPreparationDispatchLocatorHandle(row.recordId)))
let dispatchHistorySeq = 0
const fillProgressOpen = ref(false)
const fillProgressLoading = ref(false)
const fillProgress = ref<StockPreparationBatchFillSummary | null>(null)
const pendingRoleKey = ref('')
const pendingRole = computed(() => fillProgress.value?.roles.find(role => role.key === pendingRoleKey.value))
const visibleDispatchRows = computed(() => {
  const rows = dispatchHistory.value?.rows ?? []
  const role = pendingRole.value
  return role ? rows.filter(row => role.pendingIds.includes(row.recordId)) : rows
})
const fillStatusByRecord = computed(() => {
  const summary = fillProgress.value
  const statuses = new Map<string, string>()
  if (!summary) return statuses
  const pendingByRecord = new Map(summary.visibleIds.map(id => [id, [] as string[]]))
  for (const role of summary.roles) {
    const title = bi(role.title.zh, role.title.en)
    for (const id of role.pendingIds) pendingByRecord.get(id)?.push(title)
  }
  for (const [id, roles] of pendingByRecord) {
    statuses.set(id, roles.length
      ? bi(`待填写：${roles.join('、')}`, `Pending: ${roles.join(', ')}`)
      : bi('所示岗位已填齐', 'Shown roles have filled their fields'))
  }
  return statuses
})
let fillProgressSeq = 0
const registeredHistory = computed(() => {
  const history = dispatchHistory.value
  if (props.fillProgressScope && props.scope.registeredProjectNo
    && history?.registeredTarget?.projectNo === props.scope.registeredProjectNo) return history
  return null
})
const fillProgressOverLimit = computed(() => (registeredHistory.value?.dispatchedCount ?? 0) > STOCK_PREPARATION_BATCH_FILL_LIMIT)
const canReadFillProgress = computed(() => !!registeredHistory.value && canReadStockPreparationBatchFillProgress(registeredHistory.value))

// Both parents key the panel on selection. Invalidate even an outstanding
// access error when the user moves to another batch or project.
onBeforeUnmount(() => {
  receivedSeq += 1
  dispatchHistorySeq += 1
  fillProgressSeq += 1
})

function resetReceivedLines(): void {
  receivedSeq += 1
  receivedLines.value = null
  showReceivedSourceVersion.value = false
  onlyDeferredProcessing.value = false
  receivedPage.value = 0
  receivedLoading.value = false
  receivedError.value = false
}

watch(() => props.processingHistoryRevision, () => {
  if (!receivedLines.value && !receivedLoading.value && !receivedError.value) return
  const page = receivedPage.value
  resetReceivedLines()
  void loadReceivedLines(page)
})

async function loadReceivedLines(page: number | null): Promise<void> {
  const batch = props.batch
  if (!props.isCurrent() || page === null || receivedLoading.value) return
  const seq = ++receivedSeq
  receivedPage.value = page
  receivedLines.value = null
  showReceivedSourceVersion.value = false
  onlyDeferredProcessing.value = false
  receivedError.value = false
  receivedLoading.value = true
  try {
    const lines = await getStockPreparationSnapshotReceivedLines(batch, page, props.scope)
    if (seq === receivedSeq && props.isCurrent()) receivedLines.value = lines
  } catch (error) {
    if (seq !== receivedSeq || !props.isCurrent()) return
    const status = (error as IntegrationApiErrorFields | null)?.status
    if (status === 401 || (status === 403 && props.scope.registeredProjectNo)) {
      emit('access-lost', error)
      return
    }
    if (status === 403) resetDispatchHistory()
    receivedError.value = true
  } finally {
    if (seq === receivedSeq) receivedLoading.value = false
  }
}

function resetDispatchHistory(): void {
  dispatchHistorySeq += 1
  dispatchHistory.value = null
  dispatchHistoryLoading.value = false
  dispatchHistoryError.value = false
  openingDispatchLineId.value = null
  dispatchRecordUnavailable.value = false
  resetFillProgress()
}

function acceptDispatchHistory(history: StockPreparationSnapshotDispatchHistory): boolean {
  // A sibling can be appended, but an empty response after re-registration
  // cannot undo an already verified dispatch from this batch.
  const next = receiptIdentity(history)
  if (verifiedReceipt && (!next || next.registrationId !== verifiedReceipt.registrationId
    || next.projectNo !== verifiedReceipt.projectNo || next.sheetId !== verifiedReceipt.sheetId
    || [...verifiedReceipt.records].some(([line, record]) => next.records.get(line) !== record))) {
    resetDispatchHistory()
    resetReceivedLines()
    emit('access-lost', new Error('SNAPSHOT_DISPATCH_HISTORY_CHANGED'))
    return false
  }
  verifiedReceipt = next
  dispatchHistory.value = history
  return true
}

async function loadDispatchHistory(): Promise<void> {
  const { snapshotBatchId: batchId, snapshotVersion: version } = props.batch
  if (!props.isCurrent() || dispatchHistoryLoading.value) return
  resetDispatchHistory()
  const seq = dispatchHistorySeq
  dispatchHistoryLoading.value = true
  try {
    const data = await getStockPreparationSnapshotDispatchHistory(batchId, version, props.scope)
    if (seq === dispatchHistorySeq && props.isCurrent()) acceptDispatchHistory(data)
  } catch (error) {
    if (seq !== dispatchHistorySeq || !props.isCurrent()) return
    const status = (error as IntegrationApiErrorFields | null)?.status
    if (status === 401 || (status === 403 && props.scope.registeredProjectNo)) {
      emit('access-lost', error)
      return
    }
    if (status === 403) resetReceivedLines()
    dispatchHistoryError.value = true
  } finally {
    if (seq === dispatchHistorySeq) dispatchHistoryLoading.value = false
  }
}

const canLoadReceived = computed(() => !receivedLines.value && !receivedLoading.value)
const canLoadHistory = computed(() => props.showHistory && !dispatchHistory.value && !dispatchHistoryLoading.value)
const canLoadDetails = computed(() => canLoadReceived.value || canLoadHistory.value)

async function loadMissingDetails(): Promise<void> {
  await Promise.all([
    canLoadReceived.value ? loadReceivedLines(receivedPage.value) : undefined,
    canLoadHistory.value ? loadDispatchHistory() : undefined,
  ])
}

defineExpose({ canLoadDetails, loadMissingDetails })

function resetFillProgress(): void {
  fillProgressSeq += 1
  fillProgressOpen.value = false
  fillProgressLoading.value = false
  fillProgress.value = null
  pendingRoleKey.value = ''
}

function toggleFillProgress(): void {
  if (fillProgressOpen.value) return resetFillProgress()
  void loadFillProgress()
}

async function loadFillProgress(): Promise<void> {
  if (fillProgressLoading.value || openingDispatchLineId.value !== null) return
  let history = registeredHistory.value
  const target = history?.registeredTarget
  const scope = props.fillProgressScope
  if (!target || !scope || !canReadFillProgress.value || !props.isCurrent()) return
  const seq = ++fillProgressSeq
  const batch = props.batch
  const current = () => seq === fillProgressSeq && registeredHistory.value === history
    && props.batch === batch && props.fillProgressScope === scope && props.isCurrent()
  fillProgressOpen.value = true
  fillProgressLoading.value = true
  fillProgress.value = null
  pendingRoleKey.value = ''
  let refreshed = false
  try {
    // Another operator can dispatch another item from the same receipt while this panel stays open.
    const latest = await getStockPreparationSnapshotDispatchHistory(batch.snapshotBatchId, batch.snapshotVersion, props.scope)
    if (!current() || !acceptDispatchHistory(latest)) return
    history = registeredHistory.value
    refreshed = true
    if (!history || !canReadFillProgress.value) return resetFillProgress()
    const result = await readStockPreparationBatchFillProgress(scope, history, current)
    if (current()) fillProgress.value = result
  } catch (error) {
    if (!current()) return
    const status = (error as IntegrationApiErrorFields | null)?.status
    if (status === 401 || status === 403) {
      resetDispatchHistory()
      resetReceivedLines()
      emit('access-lost', error)
    } else if (!refreshed) {
      resetDispatchHistory()
      dispatchHistoryError.value = true
    }
  } finally {
    if (seq === fillProgressSeq) fillProgressLoading.value = false
  }
}

function canOpenDispatchBasis(row: DispatchRow): boolean {
  const version = row.comparisonBasisBatchVersion
  const target = dispatchHistory.value?.registeredTarget
  return row.mode === 'supplement' && version !== undefined && version < props.batch.snapshotVersion
    && props.availableBasisVersions.includes(version) && !!target
    && target.projectNo === props.scope.registeredProjectNo
}

function activateDispatchBasis(row: DispatchRow): void {
  const version = row.comparisonBasisBatchVersion
  if (version !== undefined && canOpenDispatchBasis(row)
    && dispatchHistory.value?.rows.includes(row) && props.isCurrent()) emit('open-dispatch-basis', version)
}

async function activateDispatchRecord(row: DispatchRow): Promise<void> {
  const history = dispatchHistory.value
  const open = props.openDispatchRecord
  const target = history?.registeredTarget
  if (!history || !target || !open || openingDispatchLineId.value !== null || !history.rows.includes(row)) return
  const batch = props.batch
  const seq = dispatchHistorySeq
  const current = () => seq === dispatchHistorySeq && dispatchHistory.value === history && props.batch === batch && props.isCurrent()
  if (!current()) return
  openingDispatchLineId.value = row.snapshotLineId
  dispatchRecordUnavailable.value = false
  try {
    if (await open(batch, target, row.recordId, current)) return
  } catch (error) {
    if (!current()) return
    const status = (error as IntegrationApiErrorFields | null)?.status
    if (status === 401 || status === 403) {
      emit('access-lost', error)
      return
    }
  } finally {
    if (seq === dispatchHistorySeq) openingDispatchLineId.value = null
  }
  if (current()) dispatchRecordUnavailable.value = true
}
</script>

<style scoped>
.sp-snap__details {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--ms-space-3);
  min-width: 0;
}
.sp-snap__dispatch h3, .sp-snap__dispatch p { margin: 0; font-size: 14px; }
.sp-snap__dispatch {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  justify-items: start;
  gap: var(--ms-space-2);
}

.sp-snap__received-controls {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--ms-space-2);
}

.sp-snap__spec-reviews h4 { margin: 0; font-size: 14px; }
.sp-snap__spec-reviews ul { display: grid; gap: var(--ms-space-2); margin: var(--ms-space-2) 0 0; padding: 0; list-style: none; }
.sp-snap__spec-reviews li, .sp-snap__spec-events { display: grid; gap: var(--ms-space-1); font-size: 13px; }

.sp-snap__dispatch .sp-snap__table-wrap {
  width: 100%;
}

.sp-snap__basis-origin {
  display: block;
}
.sp-snap__received-model {
  max-inline-size: 26ch;
  white-space: normal;
  overflow-wrap: anywhere;
}
.sp-snap__fill-progress ul {
  display: grid;
  gap: var(--ms-space-1);
  margin: var(--ms-space-2) 0 0;
  padding: 0;
  list-style: none;
}
.sp-snap__fill-progress li {
  display: flex;
  flex-wrap: wrap;
  column-gap: var(--ms-space-3);
  font-size: 13px;
}
.sp-snap__table-wrap {
  max-height: 420px;
  overflow: auto;
}

.sp-snap__table-wrap:focus-visible {
  outline: 2px solid var(--ms-color-primary);
  outline-offset: 1px;
}

.sp-snap__table tbody tr[data-received-line]:focus {
  outline: 2px solid var(--ms-color-primary);
  outline-offset: -2px;
}

.sp-snap__table {
  width: 100%;
  min-width: 720px;
  border-collapse: collapse;
  font-size: 13px;
}

.sp-snap__table th,
.sp-snap__table td {
  padding: var(--ms-space-2) var(--ms-space-3);
  border-bottom: 1px solid var(--ms-border-light);
  text-align: left;
  white-space: nowrap;
}

.sp-snap__table th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--ms-bg-card);
  color: var(--ms-text-3);
  font-weight: var(--ms-font-weight-title);
}

.sp-snap__rows-toggle {
  align-self: flex-start;
  border: 1px solid var(--ms-border-light);
  border-radius: 6px;
  background: transparent;
  padding: 4px 12px;
  color: var(--ms-color-primary);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

.sp-snap__rows-toggle:hover {
  background: var(--el-fill-color-light);
}

.sp-snap__rows-toggle[aria-pressed="true"] {
  border-color: var(--ms-color-primary);
  box-shadow: inset 0 0 0 1px currentColor;
}

.sp-snap__rows-toggle:focus-visible {
  outline: 2px solid var(--ms-color-primary);
  outline-offset: 1px;
}

.sp-snap__rows-note {
  margin: 0 0 8px;
  line-height: 1.6;
  color: var(--ms-text-2);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}

.sp-snap__rows-toggle:disabled { opacity: .6; cursor: default; }
</style>
