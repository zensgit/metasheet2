<template>
  <div class="sp-snap" data-testid="stock-prep-snapshot-diff-view">
    <!-- No project selected: this slice has no project picker, so we simply ask for one. -->
    <p
      v-if="!hasProject"
      class="sp-snap__state sp-snap__state--muted"
      data-testid="stock-prep-snapshot-no-project"
      role="status"
    >
      {{ bi('请选择项目，查看已归档的 BOM 快照。', 'Select a project to view its archived BOM snapshots.') }}
    </p>

    <!-- Loading: values-free spinner copy only. -->
    <p
      v-else-if="loading"
      class="sp-snap__state sp-snap__state--muted"
      data-testid="stock-prep-snapshot-loading"
      role="status"
    >
      {{ bi('正在读取归档快照…', 'Loading archived snapshots…') }}
    </p>

    <!-- Error / endpoint-not-ready (GET rejects or 404s): neutral, non-alarming, never the raw body. -->
    <div
      v-else-if="batchFailure"
      class="sp-snap__state sp-snap__state--muted"
      data-testid="stock-prep-snapshot-error"
      role="status"
    >
      <p v-if="batchFailure === 'access'" class="sp-snap__state-msg">
        {{ bi('当前无法查看快照。请确认登录状态和查看权限后重试。', 'Snapshot access is unavailable. Check your sign-in and permissions, then retry.') }}
      </p>
      <p v-else class="sp-snap__state-msg">{{ bi('暂时无法读取快照，请稍后重试。', 'Snapshots are unavailable. Try again later.') }}</p>
      <!-- H4-3 retry: re-runs the same readonly batch-list load(); idempotent, no new endpoint. -->
      <button
        ref="batchRetryEl"
        type="button"
        class="sp-snap__retry"
        data-testid="stock-prep-snapshot-retry"
        :disabled="loading"
        :aria-label="bi('重试读取归档快照', 'Retry loading archived snapshots')"
        @click="onBatchRetry"
      >
        {{ bi('重试', 'Retry') }}
      </button>
    </div>

    <!-- An empty archive says nothing about previous pulls. -->
    <p
      v-else-if="isEmpty"
      class="sp-snap__state sp-snap__state--muted"
      data-testid="stock-prep-snapshot-empty"
    >
      {{ bi('本项目暂无可查看的归档快照，无法据此判断是否已拉取。', 'No archived snapshots are available for this project. This list cannot tell you whether a pull took place.') }}
    </p>

    <!-- Data: values-free batches table + a diff-summary panel for the selected batch. -->
    <div v-else-if="result" class="sp-snap__overview" data-testid="stock-prep-snapshot-overview">
      <header class="sp-snap__summary" data-testid="stock-prep-snapshot-summary">
        <span class="sp-snap__summary-count">
          {{ bi(`归档快照 ${result.batchCount} 份`, `Archived snapshots (${result.batchCount})`) }}
        </span>
        <span>{{ bi('快照版本和拉取批号分别编号，不能只凭号码配对。', 'Matching numbers alone cannot link a snapshot to a pull batch.') }}</span>
      </header>

      <!-- H4-3 keyboard: this wrap is the scroll container (both axes). Most rows carry a "View diff"
           button, but an incomplete batch's entry is DISABLED (removed from tab order) — if every
           batch happened to be incomplete the row content alone would give a keyboard operator no way
           to reach this scroll area, so the wrap itself is ALSO a native scroll-region. -->
      <div
        class="sp-snap__table-wrap"
        tabindex="0"
        role="region"
        :aria-label="bi('归档快照表格，可滚动', 'Archived snapshots, scrollable table')"
      >
        <table class="sp-snap__table">
          <thead>
            <tr>
              <th scope="col">{{ bi('快照版本', 'Snapshot version') }}</th>
              <th scope="col">{{ bi('快照状态', 'Snapshot status') }}</th>
              <th scope="col">{{ bi('明细行数', 'Rows') }}</th>
              <th scope="col">{{ bi('归档运行编号', 'Archive run ID') }}</th>
              <th scope="col">{{ bi('时间记录', 'Time recorded') }}</th>
              <th scope="col" class="sp-snap__col-action">{{ bi('对照上一版', 'Compare with previous version') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="batch in result.batches"
              :key="batch.snapshotBatchId"
              class="sp-snap__row"
              :class="{ 'sp-snap__row--selected': batch.snapshotBatchId === selectedBatchId }"
              data-testid="stock-prep-snapshot-batch-row"
            >
              <td class="sp-snap__num">{{ batch.snapshotVersion }}</td>
              <td>
                <span class="sp-snap__status" data-testid="stock-prep-snapshot-status-chip">
                  {{ batchStatusLabel(batch.snapshotStatus) }}
                </span>
                <code v-show="showTechnical && isBatchStatus(batch.snapshotStatus)" class="sp-snap__token">{{ batch.snapshotStatus }}</code>
                <!-- Values-free completeness flag (#4002): boolean only — a batch whose persist path
                     did not finish (zero lines or missing run row) is explicitly marked. -->
                <span
                  v-if="batch.incomplete"
                  class="sp-snap__incomplete"
                  data-testid="stock-prep-snapshot-incomplete-badge"
                >
                  {{ bi('不完整', 'incomplete') }}
                </span>
              </td>
              <td class="sp-snap__num">{{ batch.lineCount }}</td>
              <td>
                <code class="sp-snap__handle" data-testid="stock-prep-snapshot-run-handle">{{
                  batch.syncRunId ?? '—'
                }}</code>
              </td>
              <td>
                <span class="sp-snap__recorded" data-testid="stock-prep-snapshot-recorded">
                  {{ batch.createdAtPresent ? bi('已记录', 'recorded') : '—' }}
                </span>
              </td>
              <td class="sp-snap__col-action">
                <!-- Incomplete batches keep their diff entry visible but disabled: a diff against a
                     half-persisted batch would be misleading (lighter than hiding the column). -->
                <button
                  type="button"
                  class="sp-snap__select"
                  data-testid="stock-prep-snapshot-batch-select"
                  :aria-pressed="batch.snapshotBatchId === selectedBatchId"
                  :disabled="batch.incomplete"
                  :title="
                    batch.incomplete
                      ? bi('快照不完整，无法对照。', 'This snapshot is incomplete and cannot be compared.')
                      : undefined
                  "
                  @click="selectBatch(batch)"
                >
                  {{ bi('看改了什么', 'See what changed') }}
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- Diff-summary panel for the selected batch. -->
      <div class="sp-snap__diff-wrap">
        <p v-if="rowDetailOpen && diffRows?.rowCount" class="sp-snap__rows-note" data-testid="stock-prep-snapshot-preview-note">
          {{ bi('试算只用快照差异，不读取订单方案，也不会解除挂起。挂起标记来自本次对照，当时的确认结果和当前待办需另行核对。',
            'This preview uses snapshot differences only. It does not load order plans or release holds. Hold flags come from this comparison. Check past decisions and current tasks separately.') }}
        </p>
        <!-- Reuse only the already opened, values-free rows. Keep the trial while comparing
             batches in this project. This historical view never reads or writes live settings. -->
        <p v-if="rowDetailOpen && guardedMatches" class="sp-snap__rows-note" data-testid="stock-prep-snapshot-match-note">
          {{ bi('本次对照中有 BOM 路径重复或缺失，无法仅凭快照确认新增或移位物料的归属。这些项按必须确认试算。', 'Some BOM paths are duplicate or missing. Additions and moves require manual review because the snapshot cannot reliably identify the original demand.') }}
        </p>
        <StockPreparationDispositionPanel
          :key="dispositionScopeKey"
          :scope-key="dispositionScopeKey"
          :rows="rowDetailOpen ? previewRows : []"
          :is-zh="locale === 'zh-CN'"
          @preview="previewPlan = $event"
        />
        <StockPreparationBatchDetails
          v-if="selectedBatch" :key="'details:' + detailEpoch" :batch="selectedBatch" :scope="{ ...scope, projectId }"
          :show-history="!!diff" @access-lost="withdrawOnAccessLoss"
        />
        <!-- Default: nothing selected yet. -->
        <p
          v-if="!selectedBatchId"
          class="sp-snap__state sp-snap__state--muted"
          data-testid="stock-prep-snapshot-diff-hint"
        >
          {{ bi('请选择快照查看差异。', 'Select a snapshot to see the changes.') }}
        </p>

        <!-- Diff loading. -->
        <p
          v-else-if="diffLoading"
          class="sp-snap__state sp-snap__state--muted"
          data-testid="stock-prep-diff-loading"
          role="status"
        >
          {{ bi('正在加载差异…', 'Loading diff…') }}
        </p>

        <!-- Diff error / endpoint-not-ready: neutral copy, never the raw body. -->
        <div
          v-else-if="diffErrored"
          class="sp-snap__state sp-snap__state--muted"
          data-testid="stock-prep-diff-error"
          role="status"
        >
          <p class="sp-snap__state-msg">{{ bi('暂时无法读取快照，请稍后重试。', 'Snapshots are unavailable. Try again later.') }}</p>
          <!-- H4-3 retry: re-fetches the diff summary for the SAME selected batch (no re-selection). -->
          <button
            ref="diffRetryEl"
            type="button"
            class="sp-snap__retry"
            data-testid="stock-prep-diff-retry"
            :disabled="diffLoading"
            :aria-label="bi('重试读取差异', 'Retry loading the diff')"
            @click="onDiffRetry"
          >
            {{ bi('重试', 'Retry') }}
          </button>
        </div>

        <!-- Diff data: values-free per-kind change counts + blocking-exception count + base handle. -->
        <div v-else-if="diff" class="sp-snap__diff" data-testid="stock-prep-snapshot-diff">
          <header class="sp-snap__diff-head">
            <span class="sp-snap__diff-base" data-testid="stock-prep-snapshot-diff-base">
              <strong>{{ bi(`快照第 ${versionOf(selectedBatchId)} 版`, `Snapshot version ${versionOf(selectedBatchId)}`) }}</strong>
              <template v-if="diff.baseSnapshotBatchId">
                {{ bi('对照', 'compared to') }}
                <span v-if="versionOf(diff.baseSnapshotBatchId) !== ''">
                  {{ bi(`快照第 ${versionOf(diff.baseSnapshotBatchId)} 版`, `snapshot version ${versionOf(diff.baseSnapshotBatchId)}`) }}
                </span>
                <code v-show="showTechnical || versionOf(diff.baseSnapshotBatchId) === ''" class="sp-snap__handle">{{ diff.baseSnapshotBatchId }}</code>
              </template>
              <span v-else>{{ bi('无前序快照，按空清单对照。「新增」不代表追加需求。', 'There is no earlier snapshot. The comparison uses an empty list. Added rows do not imply extra demand.') }}</span>
            </span>
            <span class="sp-snap__diff-blocking" data-testid="stock-prep-snapshot-diff-blocking">
              {{ bi('阻断级异常（含已解决）', 'Blocking exceptions (including resolved)') }}: {{ diff.blockingExceptionCount }}
            </span>
          </header>

          <dl class="sp-snap__counts">
            <div
              v-for="entry in changeCountEntries"
              :key="entry.key"
              class="sp-snap__count"
              data-testid="stock-prep-snapshot-diff-count"
              :data-kind="entry.key"
            >
              <dt class="sp-snap__count-label">{{ entry.label }}</dt>
              <dd class="sp-snap__count-value">{{ entry.value }}</dd>
            </div>
          </dl>
          <p v-if="diff.changeCounts.specChanged === undefined" class="sp-snap__rows-note" data-testid="stock-prep-snapshot-spec-unavailable">
            {{ bi('此版本未比较规格，无法判断规格是否变化。', 'This version did not compare specifications, so specification changes are unknown.') }}
          </p>
          <p v-else class="sp-snap__rows-note" data-testid="stock-prep-snapshot-spec-coverage">
            {{ bi('仅比较能明确对应且两侧都有规格的物料行。这里只显示变化标记，0 表示这些行中未识别到规格变化。',
              'Only matched parts with a specification on both sides are compared. Only change flags are shown. Zero means no specification change was detected among those rows.') }}
          </p>


          <!-- Q3c: client-side, values-free 对账摘要 CSV — the change-distribution counts (including the
               two fingerprint-decomposition kinds above), held/ready counts (only when the row detail
               below has already been loaded — never triggers its own GET), and the diff-id list per
               change type. No material name / quantity / drawing number ever enters this file; see
               `buildDiffSummaryCsv` below for the exact contract. -->
          <button
            type="button"
            class="sp-snap__export"
            data-testid="stock-prep-snapshot-diff-export"
            @click="onExportDiffSummary"
          >
            {{ bi('导出对账摘要', 'Export reconciliation summary') }}
          </button>

          <!-- View-2 per-row drill-down: lazy, values-free (handles + enums + counts + opaque SHA-16
               fingerprints only — never a raw path key / drawing number / quantity / unit). -->
          <div class="sp-snap__rows-wrap">
            <button
              type="button"
              class="sp-snap__rows-toggle"
              data-testid="stock-prep-snapshot-diff-rows-toggle"
              :aria-expanded="rowDetailOpen"
              @click="toggleRowDetail"
            >
              {{ rowDetailOpen ? bi('收起逐行明细', 'Hide the row-by-row list') : bi('看逐行明细', 'See it row by row') }}
            </button>

            <template v-if="rowDetailOpen">
              <p
                v-if="rowsLoading"
                class="sp-snap__state sp-snap__state--muted"
                data-testid="stock-prep-snapshot-diff-rows-loading"
                role="status"
              >
                {{ bi('正在加载逐行明细…', 'Loading row detail…') }}
              </p>
              <div
                v-else-if="rowFailure"
                class="sp-snap__state sp-snap__state--muted"
                data-testid="stock-prep-snapshot-diff-rows-error"
                role="status"
              >
                <p v-if="rowFailure === 'too-large'" class="sp-snap__state-msg">
                  {{ bi('快照明细超过读取上限。请查看上方差异统计，当前无法逐行筛选或试算。',
                    'There are too many records to load. The summary remains available above. Row filters and previews are unavailable.') }}
                </p>
                <p v-else-if="rowFailure === 'incomplete'" class="sp-snap__state-msg">
                  {{ bi('对照的快照没有保存完整。请改选其他完整快照。',
                    'A snapshot in this comparison is incomplete. Select another complete snapshot.') }}
                </p>
                <p v-else-if="rowFailure === 'mismatch'" class="sp-snap__state-msg">
                  {{ bi('无法核实这份明细。请在上方重新选择该快照，更新对照基准。',
                    'The details could not be verified. Select this snapshot again above to refresh the comparison.') }}
                </p>
                <p v-else class="sp-snap__state-msg">{{ bi('逐行明细暂不可用,稍后再试。', 'Row detail is not available yet — try again later.') }}</p>
                <!-- H4-3 retry: re-runs the existing loadRowDetail() for the same batch. -->
                <button
                  v-if="rowFailure === 'unavailable'"
                  ref="rowsRetryEl"
                  type="button"
                  class="sp-snap__retry"
                  data-testid="stock-prep-snapshot-diff-rows-retry"
                  :disabled="rowsLoading"
                  :aria-label="bi('重试读取逐行明细', 'Retry loading row detail')"
                  @click="onRowsRetry"
                >
                  {{ bi('重试', 'Retry') }}
                </button>
              </div>
              <p
                v-else-if="diffRows && diffRows.rowCount === 0"
                class="sp-snap__state sp-snap__state--muted"
                data-testid="stock-prep-snapshot-diff-rows-empty"
              >
                {{ bi('本次快照对照没有差异行。', 'No row differences in this comparison.') }}
              </p>
              <div v-else-if="diffRows" data-testid="stock-prep-snapshot-diff-rows">
                <div class="sp-snap__filters" role="group" :aria-label="bi('筛选已加载的明细', 'Filter loaded details')">
                  <label>
                    {{ bi('变化类别', 'Change type') }}
                    <select ref="groupSelect" v-model="rowGroup" data-testid="stock-prep-snapshot-diff-group">
                      <option v-for="id in availableRowGroups" :key="id" :value="id">
                        {{ bi(...groupLabels[id]) }} ({{ groupedRows.counts[id] }})
                      </option>
                    </select>
                  </label>
                  <label>
                    <input v-model="heldOnly" type="checkbox" data-testid="stock-prep-snapshot-diff-held-only">
                    {{ bi('仅看挂起', 'Held only') }} ({{ groupedRows.heldCount }})
                  </label>
                  <button
                    type="button"
                    data-testid="stock-prep-snapshot-diff-reset-filters"
                    :disabled="rowGroup === 'all' && !heldOnly"
                    @click="clearRowFiltersAndFocus"
                  >{{ bi('清除筛选', 'Clear filters') }}</button>
                  <label class="sp-snap__technical">
                    <input v-model="showTechnical" type="checkbox" data-testid="stock-prep-snapshot-diff-technical">
                    {{ bi('显示技术标识', 'Show technical identifiers') }}
                  </label>
                </div>
                <p class="sp-snap__rows-meta" data-testid="stock-prep-snapshot-diff-rows-meta">
                  <strong role="status" data-testid="stock-prep-snapshot-diff-filter-summary">
                    {{ bi(`显示 ${groupedRows.visible.length} / 已加载 ${groupedRows.counts.all} 条记录`,
                      `Showing ${groupedRows.visible.length} of ${groupedRows.counts.all} loaded records`) }}
                  </strong>
                  {{ bi('同一条可归入多类。筛选只改变明细显示，整批统计、试算和导出范围不变。',
                    'A record can match several groups. Filters leave batch totals, previews and exports unchanged.') }}
                </p>
                <p v-if="rowGroup === 'quantity'" class="sp-snap__rows-note">
                  {{ bi('快照摘要只标记数量有变化。增减方向、件数和实际下发量需另行核对。',
                    'The snapshot flags a quantity change. Check the direction, amount and actual dispatch separately.') }}
                </p>
                <p v-if="diff.changeCounts.specChanged" class="sp-snap__rows-note" data-testid="stock-prep-snapshot-spec-note">
                  {{ bi('仅规格变化的行也会列入对照。「未挂起」只表示来源未标记挂起，实际下发情况请核对业务记录。',
                    'A specification change alone appears in the comparison. “Not held” describes the source hold flag. Check the business record for dispatch status.') }}
                </p>
                <p v-if="!groupedRows.visible.length" class="sp-snap__state sp-snap__state--muted" data-testid="stock-prep-snapshot-diff-no-matches">
                  {{ bi('已加载的明细中没有符合筛选条件的记录。', 'No loaded records match these filters.') }}
                </p>
                <!-- H4-3 keyboard: this drill-down table has NO focusable content in any row (plain
                     text cells only) — without this, a keyboard operator would have no way to reach
                     its horizontal scroll at all, so the wrap itself is a native scroll-region. -->
                <div
                  v-else
                  ref="rowsScroll"
                  class="sp-snap__rows-scroll"
                  tabindex="0"
                  role="region"
                  :aria-label="bi('逐行差异明细表格,可滚动', 'Row-detail diff table, scrollable')"
                >
                  <table
                    class="sp-snap__rows-table"
                    :class="{ 'sp-snap__rows-table--technical': showTechnical }"
                    data-testid="stock-prep-snapshot-diff-rows-table"
                  >
                    <thead>
                      <tr>
                        <th scope="col">{{ bi('序号', 'No.') }}</th>
                        <th scope="col">{{ bi('变更类型', 'Change') }}</th>
                        <th scope="col">{{ bi('对照标记', 'Comparison flag') }}</th>
                        <th scope="col">{{ bi('变更内容', 'What changed') }}</th>
                        <th scope="col" :title="bi('涉及的快照行数', 'Snapshot rows affected')">{{ bi('行数', 'Rows') }}</th>
                        <th v-show="showTechnical" scope="col">{{ bi('差异编号', 'Diff ID') }}</th>
                        <th v-show="showTechnical" scope="col">{{ bi('内部标识', 'Internal identifier') }}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr
                        v-for="{ row, level } in visibleDetails"
                        :key="row.diffId"
                        data-testid="stock-prep-snapshot-diff-row"
                        :data-diff-type="row.diffType"
                        :data-review-status="row.reviewStatus"
                      >
                        <td>{{ rowPositions.get(row.diffId) }}</td>
                        <td>
                          <span>{{ bi(...diffTypeLabels[row.diffType]) }}</span>
                          <code v-show="showTechnical" class="sp-snap__token">{{ row.diffType }}</code>
                        </td>
                        <td>
                          <span :class="{ 'sp-snap__held': row.reviewStatus === 'held' }">
                            {{ row.reviewStatus === 'held' ? bi('挂起', 'Held') : bi('未挂起', 'Not held') }}
                          </span>
                          <code v-show="showTechnical" class="sp-snap__token">{{ row.reviewStatus }}</code>
                        </td>
                        <td class="sp-snap__changes">
                          <span v-if="row.changeTypes.length">{{ row.changeTypes.map(changeLabel).join(bi('、', ', ')) }}</span>
                          <template v-else>—</template>
                          <code v-show="showTechnical && row.changeTypes.length" class="sp-snap__token">{{ row.changeTypes.join(', ') }}</code>
                          <small
                            v-if="level"
                            class="sp-snap__preview"
                            data-testid="stock-prep-snapshot-diff-preview"
                            :data-preview-level="level"
                          >{{ bi('试算', 'Preview') }} · {{ bi(...dispositionLevelLabels[level]) }}</small>
                          <small v-if="row.changeTypes.includes('source_fingerprint_changed')" class="sp-snap__preview">
                            {{ bi('来源内容有变，摘要无法列出所有变化，请核对原始快照。', 'The source changed. Check the original snapshots for details absent from the summary.') }}
                          </small>
                        </td>
                        <td>{{ row.rowCount }}</td>
                        <td v-show="showTechnical"><code class="sp-snap__handle">{{ row.diffId }}</code></td>
                        <td v-show="showTechnical"><code class="sp-snap__handle">{{ fingerprintLabel(row.keyFingerprint) }}</code></td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </template>
          </div>
        </div>
      </div>

      <StockPrepTechnicalDetails testid="stock-prep-snapshot-tech">
        <dl>
          <dt>{{ bi('变更类别枚举', 'Change-kind vocabulary') }}</dt>
          <dd>
            <span v-for="entry in changeCountEntries" :key="entry.key">
              <code>{{ entry.key }}</code> = {{ entry.label }};
            </span>
          </dd>
          <dt>{{ bi('「不完整」是什么意思', 'What “incomplete” means') }}</dt>
          <dd>
            {{ bi(
              '快照没有明细行或缺少归档运行记录时，系统会将其标为「不完整」并停用对照。',
              'A snapshot with no rows or no archive run record is marked incomplete and cannot be compared.',
            ) }}
          </dd>
          <dt>{{ bi('这些编号是什么', 'What those references are') }}</dt>
          <dd>
            {{ bi(
              '句柄和 sha16 指纹用于定位差异。原始接收明细与下发记录需单独查看，对账摘要不会导出这些明细。',
              'Handles and sha16 fingerprints identify differences. Open received lines and dispatch history separately. The reconciliation export excludes these details.',
            ) }}
          </dd>
        </dl>
      </StockPrepTechnicalDetails>
    </div>
  </div>
</template>

<script setup lang="ts">
// Stock Preparation MVP (#3751 — docs/development/stock-preparation-mvp-design-20260707.md),
// Frontend MVP view 2: BOM SNAPSHOT BATCH & DIFF, rendered inside the workspace shell's second tab.
//
// Read-only. The comparison and CSV use counts, flags and handles. Received
// lines and dispatch history need separate requests and never feed the CSV.
import { computed, nextTick, onMounted, ref, watch, type Ref } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import type { IntegrationApiErrorFields, IntegrationScope } from '../../../services/integration/workbench'
import {
  getStockPreparationSnapshotDiff,
  listStockPreparationSnapshotBatches,
  listStockPreparationSnapshotDiffRows,
  type StockPreparationSnapshotBatchStatus,
  type StockPreparationDiffChangeType,
  type StockPreparationDiffType,
  type StockPreparationSnapshotBatchListResult,
  type StockPreparationSnapshotBatchSummary,
  type StockPreparationSnapshotDiffSummary,
  type StockPreparationSnapshotDiffRowsResult,
} from '../../../services/integration/stockPreparation/bomSnapshotDiff'
import { dispositionLevelLabels, materialChangeLabels } from '../../../services/integration/stockPreparation/materialChangeLabels'
import { defaultPlan, previewDispositionLevel } from '../../../services/integration/stockPreparation/materialDisposition'
import {
  groupSnapshotDiffRows, snapshotDiffGroupIds, type SnapshotDiffGroup,
} from '../../../services/integration/stockPreparation/snapshotDiffGroups'
import StockPrepTechnicalDetails from './StockPrepTechnicalDetails.vue'
import StockPreparationDispositionPanel from './StockPreparationDispositionPanel.vue'
import StockPreparationBatchDetails from './StockPreparationBatchDetails.vue'
import {
  STOCK_PREP_DIFF_KIND_PLAIN,
  stockPrepEnumPlain,
} from '../../../services/integration/stockPreparation/plainLanguage'
import { downloadCsvFile } from '../../../services/integration/stockPreparation/stockPrepCsv'

const props = withDefaults(
  defineProps<{
    /** Internal MetaSheet project handle to list snapshot batches for. Absent → select-a-project. */
    projectId?: string
    /** Optional tenant/workspace scope passed straight through to the readonly GETs. */
    scope?: IntegrationScope
  }>(),
  { projectId: undefined, scope: () => ({}) },
)

const { locale } = useLocale()
const dispositionScopeKey = computed(() => JSON.stringify([
  props.scope.tenantId, props.scope.workspaceId, props.projectId,
]))

// Same synchronous locale idiom as the shell / view 1 / the rest of the integration surface.
function bi(zh: string, en: string): string {
  return locale.value === 'zh-CN' ? zh : en
}

const groupLabels: Record<SnapshotDiffGroup, [string, string]> = {
  all: ['全部', 'All'], added: ['新增', 'Added'], removed: ['移除', 'Removed'],
  quantity: ['数量变化', 'Quantity changes'], spec: ['规格变化', 'Specification changes'],
  parameters: ['参数变化', 'Parameter changes'],
  structure: ['结构变化', 'Structure changes'], source: ['来源内容变化', 'Source content changes'],
  issues: ['数据异常', 'Data issues'], unchanged: ['无变化', 'Unchanged'],
}
const diffTypeLabels: Record<StockPreparationDiffType, [string, string]> = {
  added: groupLabels.added, removed: groupLabels.removed, unchanged: groupLabels.unchanged,
  changed: ['变更', 'Changed'], held: ['匹配异常', 'Matching issue'],
}
const changeLabel = (type: StockPreparationDiffChangeType) => bi(...materialChangeLabels[type])
const batchStatusLabels: Record<StockPreparationSnapshotBatchStatus, [string, string]> = {
  active: ['当前快照', 'Current'], draft: ['草稿', 'Draft'],
  superseded: ['历史快照', 'Superseded'], rejected: ['已驳回', 'Rejected'],
}
function isBatchStatus(status: string): status is StockPreparationSnapshotBatchStatus {
  return Object.prototype.hasOwnProperty.call(batchStatusLabels, status)
}
function batchStatusLabel(status: string) {
  return isBatchStatus(status) ? bi(...batchStatusLabels[status]) : bi('状态未知', 'Unknown status')
}

const hasProject = computed(() => Boolean(props.projectId))

const loading = ref(Boolean(props.projectId))
const batchFailure = ref<'access' | 'unavailable' | null>(null)
const result = ref<StockPreparationSnapshotBatchListResult | null>(null)
function versionOf(batchId: string): number | '' {
  return result.value?.batches.find(batch => batch.snapshotBatchId === batchId)?.snapshotVersion ?? ''
}
// Monotonic guard for the batch-LIST load: a project switch bumps it, so a slow list response for the
// previous project (arriving after the operator moved on) is dropped, not committed over the new project.
let batchListSeq = 0

const isEmpty = computed(() => result.value !== null && result.value.batchCount === 0)

// Diff sub-state for the currently selected batch.
const selectedBatchId = ref<string | null>(null)
const diffLoading = ref(false)
const diffErrored = ref(false)
const diff = ref<StockPreparationSnapshotDiffSummary | null>(null)
const availableRowGroups = computed(() => snapshotDiffGroupIds.filter(id =>
  id !== 'spec' || diff.value?.changeCounts.specChanged !== undefined,
))
// Monotonic guard for the diff-SUMMARY load: a batch switch (or project switch, via resetDiff) bumps it,
// so batch A's late summary cannot overwrite batch B's.
let diffSeq = 0
const selectedBatch = computed(() => result.value?.batches.find(batch => batch.snapshotBatchId === selectedBatchId.value))
const detailEpoch = ref(0)

// Per-row detail sub-state (the view-2 drill-down under the summary). Lazy: the rows GET is issued only
// when the operator opens the detail, and re-fetched fresh per batch — never eagerly with the summary.
const rowDetailOpen = ref(false)
const rowsLoading = ref(false)
const rowFailure = ref<'too-large' | 'incomplete' | 'mismatch' | 'unavailable' | null>(null)
const diffRows = ref<StockPreparationSnapshotDiffRowsResult | null>(null)
const rowGroup = ref<SnapshotDiffGroup>('all')
const heldOnly = ref(false)
const showTechnical = ref(false)
const groupSelect = ref<HTMLSelectElement | null>(null)
const rowsScroll = ref<HTMLDivElement | null>(null)
// An unmatched singleton can be the other side of a duplicate or missing path.
// The redacted detail cannot link it back to that group. Assess the full pair
// before any UI filter, keeping the original diff, hold counts and CSV intact.
const previewRows = computed(() => {
  const rows = diffRows.value?.rows ?? []
  if (!rows.some(row => row.diffType === 'held' || row.changeTypes.includes('duplicate_path_key')
    || row.changeTypes.includes('missing_path_key'))) return rows
  return rows.map(row => row.diffType === 'added' || row.changeTypes.includes('path_changed')
    ? { ...row, uncertainMatch: true as const } : row)
})
const guardedMatches = computed(() => previewRows.value.some(row => 'uncertainMatch' in row))
const groupedRows = computed(() => groupSnapshotDiffRows(previewRows.value, rowGroup.value, heldOnly.value))
const previewPlan = ref(defaultPlan('std'))
const visibleDetails = computed(() => groupedRows.value.visible.map(row => ({
  row, level: previewDispositionLevel(row, previewPlan.value),
})))
const rowPositions = computed(() => new Map(diffRows.value?.rows.map((row, index) => [row.diffId, index + 1])))
watch([rowGroup, heldOnly], () => {
  if (rowsScroll.value) rowsScroll.value.scrollTop = 0
})

function clearRowFilters() {
  rowGroup.value = 'all'
  heldOnly.value = false
}

function clearRowFiltersAndFocus() {
  clearRowFilters()
  groupSelect.value?.focus()
}

// Monotonic guard: only the NEWEST rows load may commit. A batch switch (or re-open) bumps this, so a
// slow response for the previous batch — arriving after the operator moved on — is discarded instead of
// being cached under the wrong batch (A's late reply must never show up when B is open).
let rowsSeq = 0

// The fingerprint is the full opaque `sha16:<16 hex>` handle (never the raw path key) — 22 chars, short
// enough to show whole. (The old slice(0,10) cut the `sha16:` prefix down to 4 hex, which was misleading.)
function fingerprintLabel(fp: string | null): string {
  return fp ?? '—'
}

// Only counts reported by the source are eligible for display and export.
// Q3c: componentCodeChanged/materialChanged were added alongside the backend's changeCountsFromEvidence
// (stock-preparation-snapshot-reads.cjs) — both are independent of fingerprintChanged, not new totals
// carved out of it (a row can carry more than one changeType at once).
const changeCountEntries = computed(() => {
  const counts = diff.value?.changeCounts
  if (!counts) return []
  return [
    { key: 'added', value: counts.added },
    { key: 'removed', value: counts.removed },
    { key: 'quantityChanged', value: counts.quantityChanged },
    { key: 'unitChanged', value: counts.unitChanged },
    { key: 'versionChanged', value: counts.versionChanged },
    { key: 'pathChanged', value: counts.pathChanged },
    { key: 'missingChildBom', value: counts.missingChildBom },
    { key: 'fingerprintChanged', value: counts.fingerprintChanged },
    { key: 'componentCodeChanged', value: counts.componentCodeChanged },
    { key: 'materialChanged', value: counts.materialChanged },
    ...(counts.specChanged === undefined ? [] : [{ key: 'specChanged', value: counts.specChanged }]),
  ].map((entry) => {
    const plain = stockPrepEnumPlain(STOCK_PREP_DIFF_KIND_PLAIN, entry.key)
    return { ...entry, label: plain ? bi(plain.zh, plain.en) : entry.key }
  })
})

/** Point 9 idiom (shared with StockPreparationProjectSyncPanel.vue): filesystem-hostile chars → '_'. */
function sanitizeFilenameToken(value: string): string {
  return value.replace(/[\\/:*?"<>|]/g, '_')
}

function diffSummaryCsvFilename(): string {
  const now = new Date()
  const yyyy = now.getFullYear()
  const mm = String(now.getMonth() + 1).padStart(2, '0')
  const dd = String(now.getDate()).padStart(2, '0')
  const batchToken = sanitizeFilenameToken(selectedBatchId.value || 'batch')
  return `stock-prep-diff-summary-${batchToken}-${yyyy}${mm}${dd}.csv`
}

/**
 * Q3c: builds the client-side, values-free 对账摘要 export — everything here is already on screen,
 * so this issues NO new GET. Three sections, all under the fixed `section,key,value` header:
 *   - `batch`: the compared pair by internal handle + version (never a project/customer name).
 *   - `summary`: `blockingExceptionCount` plus `readyRowCount`/`heldRowCount` — the latter two are
 *     populated ONLY when the row-detail drill-down has already been opened and loaded
 *     (`diffRows.value`); when it has not, they are left blank rather than triggering a fetch of
 *     their own; `ready = rowCount - heldRowCount` matches the two vocabularies the row table itself
 *     renders (`STOCK_PREP_REVIEW_STATUSES`: only `ready`/`held` exist).
 *   - `changeCount`: the full whitelist `changeCountEntries` already renders on screen, including the
 *     two Q3c additions (componentCodeChanged/materialChanged) — same numbers, same keys.
 *   - `rowId`: only when row detail is loaded — one line per (changeType, diffId) pair, so a
 *     reviewer can jump from "N rows had a component-code swap" straight to which rows those are,
 *     without ever exporting the swap's actual values.
 * VALUES-FREE: every cell is a count, a fixed enum token, or an internal handle
 * (`snapshotBatchId`/`diffId`) — never a material name, quantity, drawing number, unit or path key.
 */
function buildDiffSummaryCsv(): { headers: string[]; rows: Array<Array<string | number>> } {
  const headers = ['section', 'key', 'value']
  const rows: Array<Array<string | number>> = []

  const currentBatchId = diff.value?.snapshotBatchId ?? selectedBatchId.value ?? ''
  const baseBatchId = diff.value?.baseSnapshotBatchId ?? ''

  rows.push(['batch', 'currentSnapshotBatchId', currentBatchId])
  rows.push(['batch', 'currentSnapshotVersion', currentBatchId ? versionOf(currentBatchId) : ''])
  rows.push(['batch', 'baseSnapshotBatchId', baseBatchId])
  rows.push(['batch', 'baseSnapshotVersion', baseBatchId ? versionOf(baseBatchId) : ''])

  rows.push(['summary', 'blockingExceptionCount', diff.value?.blockingExceptionCount ?? ''])
  const loadedRows = diffRows.value
  rows.push(['summary', 'readyRowCount', loadedRows ? loadedRows.rowCount - loadedRows.heldRowCount : ''])
  rows.push(['summary', 'heldRowCount', loadedRows ? loadedRows.heldRowCount : ''])

  for (const entry of changeCountEntries.value) {
    rows.push(['changeCount', entry.key, entry.value])
  }

  if (loadedRows) {
    for (const row of loadedRows.rows) {
      for (const changeType of row.changeTypes) {
        rows.push(['rowId', changeType, row.diffId])
      }
    }
  }

  return { headers, rows }
}

function onExportDiffSummary(): void {
  if (!diff.value) return
  const { headers, rows } = buildDiffSummaryCsv()
  // Guard ON — same reasoning as the missing-components export (stockPrepCsv.ts B3): defensive even
  // though every cell here is a fixed enum token or an internal handle, never a customer value.
  downloadCsvFile(diffSummaryCsvFilename(), headers, rows, { guardFormulas: true })
}

function resetRowDetail(): void {
  rowsSeq += 1 // invalidate any in-flight rows load for the batch we are leaving
  clearRowFilters()
  showTechnical.value = false
  rowDetailOpen.value = false
  rowsLoading.value = false
  rowFailure.value = null
  diffRows.value = null
}

function resetDiff(): void {
  diffSeq += 1 // invalidate any in-flight diff-summary load for the batch/project we are leaving
  selectedBatchId.value = null
  diffLoading.value = false
  diffErrored.value = false
  diff.value = null
  detailEpoch.value += 1
  resetRowDetail()
}

function withdrawOnAccessLoss(error: unknown): boolean {
  const status = (error as IntegrationApiErrorFields | null)?.status
  if (status !== 401 && status !== 403) return false
  batchListSeq += 1
  resetDiff()
  previewPlan.value = defaultPlan('std')
  result.value = null
  loading.value = false
  batchFailure.value = 'access'
  return true
}

async function loadBatches(): Promise<void> {
  resetDiff()
  const seq = (batchListSeq += 1)
  const projectId = props.projectId
  batchFailure.value = null
  result.value = null
  if (!projectId) {
    // No project handle → neutral select-a-project state; issue no GET.
    loading.value = false
    return
  }
  loading.value = true
  try {
    const listed = await listStockPreparationSnapshotBatches({ ...props.scope, projectId }, { cache: 'no-store' })
    if (seq !== batchListSeq || projectId !== props.projectId) return // superseded by a newer project load
    result.value = listed
  } catch (error) {
    if (seq !== batchListSeq || projectId !== props.projectId) return
    if (withdrawOnAccessLoss(error)) return
    // 404-soft: the backend read route may not exist yet. Surface a neutral state, NEVER the raw body.
    batchFailure.value = 'unavailable'
  } finally {
    if (seq === batchListSeq) loading.value = false
  }
}

// Shared by selectBatch (first load) and retryDiff (H4-3 error retry) — both fetch the diff summary
// for a batch already recorded in selectedBatchId, under the SAME monotonic diffSeq guard, so a
// retry can never let a stale response (from a batch switch mid-retry) win.
async function fetchDiffSummary(batchId: string): Promise<void> {
  const seq = (diffSeq += 1)
  diffLoading.value = true
  diffErrored.value = false
  try {
    const summary = await getStockPreparationSnapshotDiff(batchId, { ...props.scope, projectId: props.projectId })
    if (seq !== diffSeq || batchId !== selectedBatchId.value) return // superseded — batch A's late summary must not overwrite B
    diff.value = summary
  } catch (error) {
    if (seq !== diffSeq || batchId !== selectedBatchId.value) return
    if (withdrawOnAccessLoss(error)) return
    // 404-soft for the diff GET as well.
    diffErrored.value = true
    diff.value = null
  } finally {
    if (seq === diffSeq) diffLoading.value = false
  }
}

async function selectBatch(batch: StockPreparationSnapshotBatchSummary): Promise<void> {
  // Defense-in-depth (Layer B). Layer A — the row button's `:disabled` binding — is the observable,
  // tested guard, and today it is the ONLY caller, so this line has no reachable second path. It
  // exists solely so any future caller also cannot issue a diff GET for an incomplete batch.
  if (batch.incomplete || !result.value?.batches.includes(batch)) return
  const batchId = batch.snapshotBatchId
  selectedBatchId.value = batchId
  diff.value = null
  detailEpoch.value += 1
  resetRowDetail() // a new batch starts collapsed; its rows are re-fetched fresh when opened
  await fetchDiffSummary(batchId)
}

// H4-3 retry: re-fetch the diff summary for the CURRENTLY selected batch (selectedBatchId is already
// set — selectBatch sets it before the first fetch, and it is never cleared on a failed fetch), without
// re-running resetRowDetail — a plain retry of the summary should not discard an already-open row
// detail from a PRIOR successful load for this same batch.
async function retryDiff(): Promise<void> {
  const batchId = selectedBatchId.value
  if (!batchId) return
  await fetchDiffSummary(batchId)
}

async function loadRowDetail(): Promise<void> {
  const batchId = selectedBatchId.value
  const summary = diff.value
  if (!batchId || !summary) return
  const seq = (rowsSeq += 1) // this load owns the newest ticket
  rowsLoading.value = true
  rowFailure.value = null
  diffRows.value = null
  try {
    const result = await listStockPreparationSnapshotDiffRows(batchId, {
      ...props.scope,
      projectId: props.projectId,
    }, { baseSnapshotBatchId: summary.baseSnapshotBatchId })
    if (seq !== rowsSeq) return // superseded (batch switched / re-opened) — drop this stale response
    // This view requests all rows. A cached or older service can otherwise silently
    // mix a specification-aware summary with a different set of tagged rows.
    const specRows = result.rows.filter(row => row.changeTypes.includes('spec_changed')).length
    if (specRows !== (summary.changeCounts.specChanged ?? 0)) {
      rowFailure.value = 'mismatch'
      return
    }
    diffRows.value = result
  } catch (error) {
    if (seq !== rowsSeq) return
    if (withdrawOnAccessLoss(error)) return
    // Only select fixed translations. Never render the response message or details.
    const failure = error as IntegrationApiErrorFields | null
    if (failure?.status === 422 && failure.code === 'SNAPSHOT_READS_ROWS_TOO_LARGE') rowFailure.value = 'too-large'
    else if (failure?.status === 409 && failure.code === 'SNAPSHOT_DIFF_BATCH_INCOMPLETE') rowFailure.value = 'incomplete'
    else if (error instanceof Error && error.message === 'SNAPSHOT_DIFF_ROWS_MALFORMED') rowFailure.value = 'mismatch'
    else rowFailure.value = 'unavailable'
    diffRows.value = null
  } finally {
    if (seq === rowsSeq) rowsLoading.value = false
  }
}

function toggleRowDetail(): void {
  rowDetailOpen.value = !rowDetailOpen.value
  if (!rowDetailOpen.value) {
    clearRowFilters()
    showTechnical.value = false
  }
  // Lazy first-open fetch; a re-open reuses what we already have (batch switch clears it via resetRowDetail).
  if (rowDetailOpen.value && !diffRows.value && !rowsLoading.value && (!rowFailure.value || rowFailure.value === 'unavailable')) {
    void loadRowDetail()
  }
}

// H4-3 keyboard — retry focus restore (same pattern as StockPreparationDashboardView.vue's H4-1
// retry). Each of the three retry buttons above carries `:disabled` while its own load is in
// flight, and the button UNMOUNTS (its error branch yields to the loading branch, leaving the DOM) — the browser drops focus to
// <body>, stranding a keyboard operator who just pressed Retry. After the load settles we put focus
// back on the button, but ONLY when it is still rendered (the retry failed again, so there is
// something to press) AND focus is still on <body> (our own unmount dropped it, and the operator
// has not Tabbed elsewhere meanwhile) — the second condition is REQUIRED so this can never steal
// focus from wherever the operator moved to.
const batchRetryEl = ref<HTMLButtonElement | null>(null)
const diffRetryEl = ref<HTMLButtonElement | null>(null)
const rowsRetryEl = ref<HTMLButtonElement | null>(null)

async function restoreRetryFocus(el: Ref<HTMLButtonElement | null>): Promise<void> {
  await nextTick()
  if (document.activeElement === document.body) el.value?.focus()
}

async function onBatchRetry(): Promise<void> {
  await loadBatches()
  await restoreRetryFocus(batchRetryEl)
}

async function onDiffRetry(): Promise<void> {
  await retryDiff()
  await restoreRetryFocus(batchFailure.value === 'access' ? batchRetryEl : diffRetryEl)
}

async function onRowsRetry(): Promise<void> {
  await loadRowDetail()
  await restoreRetryFocus(batchFailure.value === 'access' ? batchRetryEl : rowsRetryEl)
}

onMounted(loadBatches)
watch(dispositionScopeKey, () => {
  previewPlan.value = defaultPlan('std')
  void loadBatches()
})
</script>

<style scoped>
.sp-snap {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--ms-space-3);
}

.sp-snap__state {
  margin: 0;
  padding: var(--ms-space-3);
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  background: var(--ms-bg-page);
  line-height: 1.6;
}

.sp-snap__state--muted {
  color: var(--ms-text-3);
}

.sp-snap__state-msg {
  margin: 0 0 var(--ms-space-2);
}

.sp-snap__retry {
  border: 1px solid var(--ms-border-light);
  border-radius: 6px;
  background: transparent;
  padding: 4px 12px;
  color: var(--ms-color-primary);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

.sp-snap__retry:hover:not(:disabled) {
  background: var(--el-fill-color-light);
}

.sp-snap__retry:disabled {
  opacity: 0.5;
  cursor: default;
}

.sp-snap__retry:focus-visible {
  outline: 2px solid var(--ms-color-primary);
  outline-offset: 1px;
}

.sp-snap__overview {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--ms-space-3);
}

.sp-snap__summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ms-space-2);
}

.sp-snap__summary-count {
  color: var(--ms-text-1);
  font-weight: var(--ms-font-weight-title);
}

/* H4-3 long-table: bounded height + BOTH-axis overflow, so the table scrolls inside its OWN box and
   the sticky thead below has an actual scroll range to stick within (an `overflow-x: auto`-only wrap
   never scrolls vertically, so a sticky header inside it would never engage). */
.sp-snap__table-wrap {
  max-height: 420px;
  overflow: auto;
}

.sp-snap__table-wrap:focus-visible {
  outline: 2px solid var(--ms-color-primary);
  outline-offset: 1px;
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

.sp-snap__col-action {
  text-align: right;
}

.sp-snap__num {
  color: var(--ms-text-1);
  font-variant-numeric: tabular-nums;
}

.sp-snap__status {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--el-fill-color-light);
  color: var(--ms-text-2);
  font-size: 12px;
}

/* Same warning-chip idiom as the workbench sections (IntegrationObjectTemplateSection). */
.sp-snap__incomplete {
  display: inline-flex;
  align-items: center;
  margin-left: var(--ms-space-1);
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--el-color-warning-light-9);
  color: var(--el-color-warning-dark-2);
  font-size: 12px;
}

.sp-snap__handle {
  color: var(--ms-text-3);
  font-size: 12px;
}

/* The engine's own enum, kept beside the words it means — subordinate, still copyable. */
.sp-snap__token {
  display: inline-block;
  margin-left: var(--ms-space-1);
  color: var(--ms-text-3);
  font-size: 11px;
  word-break: break-all;
}

.sp-snap__recorded {
  color: var(--ms-text-2);
  font-size: 12px;
}

.sp-snap__row--selected {
  background: var(--el-color-primary-light-9, #eef5ff);
}
.sp-snap__row--selected > :first-child { box-shadow: inset 3px 0 var(--ms-color-primary, #2563eb); }

.sp-snap__select {
  border: 1px solid var(--ms-border-light);
  border-radius: 6px;
  background: transparent;
  padding: 2px 10px;
  color: var(--ms-color-primary);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.sp-snap__select:hover {
  background: var(--el-fill-color-light);
}

.sp-snap__select:disabled {
  color: var(--ms-text-3);
  cursor: not-allowed;
}

.sp-snap__select:disabled:hover {
  background: transparent;
}

/* H4-3 keyboard: same ring idiom as the H4-2 dashboard/stepper rings and this file's own
   rows-toggle ring below — one focus-ring system across the stock-prep surface. */
.sp-snap__select:focus-visible {
  outline: 2px solid var(--ms-color-primary);
  outline-offset: 1px;
}

.sp-snap__diff-wrap {
  min-width: 0;
  overflow-wrap: anywhere;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--ms-space-3, 12px);
  border-top: 1px solid var(--ms-border-light);
  padding-top: var(--ms-space-3);
}

.sp-snap__diff {
  display: flex;
  flex-direction: column;
  gap: var(--ms-space-3);
}

.sp-snap__diff-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ms-space-3);
}
.sp-snap__diff-base strong { color: var(--ms-text-1); margin-inline-end: 4px; }

.sp-snap__diff-base,
.sp-snap__diff-blocking {
  color: var(--ms-text-2);
  font-size: 13px;
}

.sp-snap__counts {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
  gap: var(--ms-space-2);
  margin: 0;
}

.sp-snap__count {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--ms-space-2);
  padding: var(--ms-space-2) var(--ms-space-3);
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  background: var(--ms-bg-page);
}

.sp-snap__count-label {
  margin: 0;
  color: var(--ms-text-3);
  font-size: 12px;
}

.sp-snap__count-value {
  margin: 0;
  color: var(--ms-text-1);
  font-variant-numeric: tabular-nums;
  font-weight: var(--ms-font-weight-title);
}

.sp-snap__rows-wrap {
  margin-top: var(--ms-space-3);
  display: flex;
  flex-direction: column;
  gap: var(--ms-space-2);
}

.sp-snap__export {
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

.sp-snap__export:hover {
  background: var(--el-fill-color-light);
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

.sp-snap__rows-toggle:focus-visible {
  outline: 2px solid var(--ms-color-primary);
  outline-offset: 1px;
}

.sp-snap__filters,
.sp-snap__filters label {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--ms-space-2, 8px);
}

.sp-snap__filters {
  padding: var(--ms-space-2, 8px) 0;
  column-gap: var(--ms-space-4, 16px);
  color: var(--ms-text-1);
  font-size: 13px;
}

.sp-snap__filters select,
.sp-snap__filters button {
  min-height: 32px;
  max-width: 100%;
  padding: 4px 8px;
  border: 1px solid var(--ms-border-light);
  border-radius: 6px;
  background: var(--ms-bg-card);
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.sp-snap__filters button:disabled { opacity: .55; cursor: default; }
.sp-snap__filters input { margin: 0; accent-color: var(--ms-color-primary); }
.sp-snap__filters :focus-visible { outline: 2px solid var(--ms-color-primary); outline-offset: 2px; }
.sp-snap__technical { margin-inline-start: auto; }
.sp-snap__held { color: var(--el-color-warning-dark-2, #92530b); font-weight: 600; }
.sp-snap__preview { display: block; margin-top: 3px; color: var(--ms-text-2); font-size: 12px; }
.sp-snap__rows-meta strong { display: inline-block; margin-inline-end: 8px; color: var(--ms-text-1); }
.sp-snap__rows-meta,
.sp-snap__rows-note {
  margin: 0 0 8px;
  line-height: 1.6;
  color: var(--ms-text-2);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}

/* H4-3 long-table: bounded height (smaller than the batches table above — this is the secondary,
   nested drill-down) + BOTH-axis overflow, so its sticky thead has a real scroll range. */
.sp-snap__rows-scroll {
  max-height: 360px;
  overflow: auto;
}

.sp-snap__rows-scroll:focus-visible {
  outline: 2px solid var(--ms-color-primary);
  outline-offset: 1px;
}

.sp-snap__rows-table {
  width: 100%;
  min-width: 480px;
  border-collapse: collapse;
  font-size: 13px;
}

.sp-snap__rows-table th,
.sp-snap__rows-table td {
  text-align: left;
  padding: var(--ms-space-2) var(--ms-space-3);
  border-bottom: 1px solid var(--ms-border-light);
  white-space: nowrap;
}

.sp-snap__rows-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--ms-bg-card);
  color: var(--ms-text-2);
  font-weight: var(--ms-font-weight-title);
}

.sp-snap__rows-table td {
  color: var(--ms-text-1);
  font-variant-numeric: tabular-nums;
}

.sp-snap__rows-table td.sp-snap__changes { white-space: normal; min-width: 140px; }
.sp-snap__rows-table--technical td.sp-snap__changes { min-width: 230px; }
@media (max-width: 600px) {
  .sp-snap__technical { margin-inline-start: 0; }
  .sp-snap__counts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .sp-snap__table .sp-snap__col-action {
    position: sticky;
    right: 0;
    background: var(--ms-bg-card, #fff);
    box-shadow: -1px 0 var(--ms-border-light, #e0e5ed);
  }
  .sp-snap__table th.sp-snap__col-action { z-index: 2; }
  .sp-snap__row--selected .sp-snap__col-action { background: var(--el-color-primary-light-9, #eef5ff); }
  .sp-snap__rows-table:not(.sp-snap__rows-table--technical) {
    table-layout: fixed;
    min-width: 0;
    font-size: 12px;
  }
  .sp-snap__rows-table:not(.sp-snap__rows-table--technical) :is(td, th) {
    min-width: 0;
    padding: 7px 3px;
    white-space: normal;
    overflow-wrap: anywhere;
    vertical-align: top;
  }
  .sp-snap__rows-table:not(.sp-snap__rows-table--technical) th:first-child { width: 11%; }
  .sp-snap__rows-table:not(.sp-snap__rows-table--technical) th:nth-child(4) { width: 32%; }
  .sp-snap__rows-table:not(.sp-snap__rows-table--technical) th:nth-child(5) { width: 14%; }
}

</style>
