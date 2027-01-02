<template>
  <section class="sp-shortage" data-testid="stock-prep-shortage">
    <div class="sp-shortage__heading">
      <h2>{{ bi('物料缺口', 'Shortage') }}</h2>
      <button
        v-if="showRefreshInventory"
        type="button"
        data-testid="stock-prep-shortage-refresh-inventory"
        :disabled="refreshDisabled"
        @click="refreshInventory"
      >
        {{ refreshing ? bi('刷新中…', 'Refreshing…') : bi('刷新库存', 'Refresh inventory') }}
      </button>
    </div>

    <p v-if="inventoryNotice" :class="inventoryProblem ? 'sp-shortage__warning' : 'sp-shortage__updated'" role="status" data-testid="stock-prep-shortage-inventory-notice">
      {{ inventoryNoticeText }}
    </p>

    <p v-if="loading && !data" class="sp-shortage__muted" data-testid="stock-prep-shortage-loading">
      {{ bi('读取中…', 'Loading…') }}
    </p>

    <template v-else-if="failure">
      <div class="sp-shortage__error" role="alert" data-testid="stock-prep-shortage-error">
        <p v-if="failure.kind !== 'conflict'">{{ failureText(failure) }}</p>
        <template v-if="failure.kind === 'conflict'">
          <p>{{ failureText(failure) }}</p>
          <ul v-if="failure.details.projects.length" class="sp-shortage__projects" data-testid="stock-prep-shortage-conflict-projects">
            <li v-for="projectNo in failure.details.projects" :key="projectNo">{{ projectNo }}</li>
          </ul>
          <p v-if="failure.details.affectedProjectCount > failure.details.projects.length">
            {{ bi(
              `共涉及 ${failure.details.affectedProjectCount} 个项目，已列出 ${failure.details.projects.length} 个。`,
              `Showing ${failure.details.projects.length} of ${failure.details.affectedProjectCount} affected projects.`,
            ) }}
          </p>
          <button
            v-if="failure.details.reason === 'default_warehouse_missing' && canManageSettings"
            type="button"
            data-testid="stock-prep-shortage-open-settings"
            @click="emit('open-warehouse-settings')"
          >
            {{ bi('设置默认发料仓库', 'Set default issuing warehouse') }}
          </button>
          <button
            v-if="failure.details.retryable"
            type="button"
            data-testid="stock-prep-shortage-retry"
            :disabled="loading || refreshing"
            @click="retry"
          >
            {{ bi('重试', 'Retry') }}
          </button>
        </template>
        <template v-else-if="failure.kind !== 'disabled'">
          <button type="button" data-testid="stock-prep-shortage-retry" :disabled="loading || refreshing" @click="retry">
            {{ bi('重试', 'Retry') }}
          </button>
        </template>
      </div>
    </template>

    <template v-else-if="data">
      <p class="sp-shortage__summary" data-testid="stock-prep-shortage-summary">
        <span>{{ bi('默认仓库', 'Default warehouse') }}：<code>{{ data.warehouseCode }}</code></span>
        <span>{{ bi('库存数据时间', 'Inventory data as of') }}：<time :datetime="data.dataAsOf">{{ displayTime(data.dataAsOf) }}</time></span>
        <span>{{ bi('计算时间', 'Computed at') }}：<time :datetime="data.computedAt">{{ displayTime(data.computedAt) }}</time></span>
        <span>{{ bi('项目数', 'Projects') }}：{{ data.projectCount }}</span>
      </p>

      <p v-if="dataUpdated" class="sp-shortage__updated" role="status" data-testid="stock-prep-shortage-data-updated">
        {{ bi('数据已更新', 'Data has been updated') }}
      </p>
      <div v-if="!data.complete" class="sp-shortage__warning" data-testid="stock-prep-shortage-incomplete" role="alert">
        <strong>{{ bi(`有 ${data.incompleteProjectCount} 个项目的拉取未完成，数字可能偏小`, `${data.incompleteProjectCount} projects have unfinished pulls; quantities may be too low`) }}</strong>
        <details>
          <summary>{{ bi('查看项目和原因', 'Show projects and reasons') }}</summary>
          <ul>
            <li v-for="project in data.incompleteProjects" :key="project.projectNo">
              <span>{{ project.projectNo }}</span> — {{ incompleteReason(project.reason) }}
            </li>
          </ul>
          <p v-if="data.incompleteProjectCount > data.incompleteProjects.length" class="sp-shortage__muted">
            {{ bi(`只显示前 ${data.incompleteProjects.length} 个项目。`, `Only the first ${data.incompleteProjects.length} projects are shown.`) }}
          </p>
        </details>
      </div>

      <div v-if="!data.warehouseInStock" class="sp-shortage__warning" data-testid="stock-prep-shortage-warehouse-missing" role="alert">
        <strong>{{ bi('库存快照里找不到默认仓，暂不计算可用量和缺口。请核对仓库代码。', 'The default warehouse was not found. Availability and shortages are unknown. Check the warehouse code.') }}</strong>
      </div>

      <div v-if="data.codeMatch" class="sp-shortage__coverage" data-testid="stock-prep-shortage-code-match">
        <strong>{{ data.complete ? bi('物料编码匹配率', 'Material code match rate') : bi('当前主表编码匹配率（拉取未完成）', 'Code match rate in current sheets (pulls incomplete)') }}</strong>
        <span v-if="data.codeMatch.distinctCodes">
          {{ formatRate(data.codeMatch.matchedCodes, data.codeMatch.distinctCodes) }}
          ({{ data.codeMatch.matchedCodes }} / {{ data.codeMatch.distinctCodes }})
        </span>
        <span v-else>{{ bi('暂无可比对的编码', 'No codes to compare yet') }}</span>
        <span v-if="data.codeMatch.missingCodeRows">{{ bi(
          `另有 ${data.codeMatch.missingCodeRows} 行未填编码`,
          `${data.codeMatch.missingCodeRows} rows have no code`,
        ) }}</span>
        <span class="sp-shortage__muted">{{ bi(
          '按全部项目的编码去重，在任一仓库找到相同编码即算匹配。单位不一致仍须核对。',
          'Each code counts once across projects. A match in any warehouse counts, even if the unit needs review.',
        ) }}</span>
      </div>

      <p class="sp-shortage__note" data-testid="stock-prep-shortage-note">
        {{ bi(
          '已发料的行目前仍计入需求，项目归档后不再计入。在途数量只供参考，没有从缺口中扣除。',
          'Issued rows still count toward demand until the project is archived. In-transit quantities are informational and are not deducted from shortages.',
        ) }}
      </p>

      <div class="sp-shortage__table-scroll" data-testid="stock-prep-shortage-table-scroll">
        <table class="sp-shortage__table" data-testid="stock-prep-shortage-table">
          <thead>
            <tr>
              <th scope="col">{{ bi('物料编码', 'Material code') }}</th>
              <th scope="col">{{ bi('单位', 'Unit') }}</th>
              <th scope="col">{{ bi('需求', 'Demand') }}</th>
              <th scope="col">{{ bi('可用库存', 'Available') }}</th>
              <th scope="col">{{ bi('缺口', 'Shortage') }}</th>
              <th scope="col">{{ bi('在途', 'In transit') }}</th>
              <th scope="col">{{ bi('状态', 'Status') }}</th>
            </tr>
          </thead>
          <tbody v-for="(item, rowIndex) in data.items" :key="rowId(rowIndex)">
            <tr :data-testid="item.status === 'review' ? 'stock-prep-shortage-review-row' : 'stock-prep-shortage-row'">
              <td>
                <button
                  type="button"
                  class="sp-shortage__expand"
                  :aria-expanded="expandedRow === rowId(rowIndex)"
                  :aria-controls="`stock-prep-shortage-projects-${rowId(rowIndex)}`"
                  :data-testid="`stock-prep-shortage-expand-${rowId(rowIndex)}`"
                  @click="toggleProjects(rowIndex)"
                >
                  <span aria-hidden="true">{{ expandedRow === rowId(rowIndex) ? '▾' : '▸' }}</span>
                  {{ item.componentCode ?? bi('未填物料编码', 'Missing material code') }}
                </button>
              </td>
              <td><code v-if="item.designUnit !== null" class="sp-shortage__unit">{{ item.designUnit }}</code><template v-else>—</template></td>
              <td class="sp-shortage__quantity">{{ item.demand ?? '—' }}</td>
              <td class="sp-shortage__quantity">{{ item.netAvailable ?? '—' }}</td>
              <td class="sp-shortage__quantity">
                {{ item.status === 'review' ? bi('待核', 'Review') : isZero(item.shortage) ? bi('不缺', 'None') : item.shortage }}
              </td>
              <td class="sp-shortage__quantity">
                {{ item.inTransit ?? (item.inTransitReason ? inTransitReason(item.inTransitReason) : '—') }}
              </td>
              <td>
                <template v-if="item.status === 'review'">
                  <strong>{{ bi('待核', 'Review') }}</strong>
                  <small class="sp-shortage__reason">{{ reviewReason(item.reason) }}</small>
                </template>
                <template v-else>{{ isZero(item.shortage) ? bi('正常', 'OK') : bi('有缺口', 'Short') }}</template>
              </td>
            </tr>
            <tr v-if="expandedRow === rowId(rowIndex)" :id="`stock-prep-shortage-projects-${rowId(rowIndex)}`" data-testid="stock-prep-shortage-project-details">
              <td colspan="7">
                <div class="sp-shortage__breakdown">
                  <section>
                    <p v-if="item.stockBasis" class="sp-shortage__mobile-total" data-testid="stock-prep-shortage-mobile-total">
                      <span>{{ bi('总需求', 'Demand') }} {{ item.demand }} {{ item.designUnit }}</span>
                      <strong>{{ bi('缺口', 'Shortage') }} {{ item.shortage }} {{ item.designUnit }}</strong>
                      <span>{{ bi('在途', 'In transit') }} {{ item.inTransit ?? '—' }} {{ item.inTransit === null ? '' : item.designUnit }}</span>
                    </p>
                    <h3>{{ bi('各项目需求', 'Demand by project') }}</h3>
                    <div
                      class="sp-shortage__detail-scroll"
                      role="region"
                      :aria-label="bi('各项目需求', 'Demand by project')"
                      tabindex="0"
                    >
                      <table class="sp-shortage__project-table">
                        <thead><tr><th scope="col">{{ bi('项目号', 'Project') }}</th><th scope="col">{{ bi('需求', 'Demand') }}</th><th scope="col">{{ bi('单位', 'Unit') }}</th></tr></thead>
                        <tbody>
                          <tr v-for="project in item.projects" :key="project.projectNo">
                            <td>{{ project.projectNo }}</td>
                            <td class="sp-shortage__quantity">{{ project.quantity ?? bi('待核', 'Review') }}</td>
                            <td><code v-if="(project.designUnit ?? item.designUnit) !== null" class="sp-shortage__unit">{{ project.designUnit ?? item.designUnit }}</code><template v-else>—</template></td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                    <p v-if="item.projectCount > item.projects.length" class="sp-shortage__muted">
                      {{ bi(`项目较多，只显示前 ${item.projects.length} 个。`, `Only the first ${item.projects.length} projects are shown.`) }}
                    </p>
                  </section>
                  <section v-if="item.stockBasis" class="sp-shortage__basis" data-testid="stock-prep-shortage-stock-basis">
                    <h3>{{ bi('默认仓可用量', 'Available in default warehouse') }} · <code>{{ data.warehouseCode }}</code></h3>
                    <p v-if="item.stockBasis.detailCount === 0">{{ bi(
                      '仅在其他仓库找到该物料，默认仓可用量为 0。',
                      'This material appears only in other warehouses. Available here is 0.',
                    ) }}</p>
                    <template v-else>
                      <p class="sp-shortage__formula">
                        <span>{{ bi('现存', 'On hand') }} {{ item.stockBasis.onHand }}</span>
                        <span>− {{ bi('已预留', 'Reserved') }} {{ item.stockBasis.reserved }}</span>
                        <strong>= {{ bi('可用', 'Available') }} {{ item.netAvailable }} {{ item.designUnit }}</strong>
                      </p>
                      <p v-if="item.stockBasis.batchCount === null" class="sp-shortage__muted">{{ bi(
                        '库存来源未提供批次口径，无法核对批数。', 'The source does not identify batches.',
                      ) }}</p>
                      <p v-else-if="item.stockBasis.batchCount === 0" class="sp-shortage__muted">{{ bi(
                        '该物料不按批次管理。', 'This material is not batch tracked.',
                      ) }}</p>
                      <template v-else>
                        <p class="sp-shortage__muted">{{ bi(
                          `${item.stockBasis.detailCount} 条库存明细，合计 ${item.stockBasis.batchCount} 批。同批不同库位合并显示。`,
                          `${item.stockBasis.detailCount} stock records in ${item.stockBasis.batchCount} batches. Locations are grouped by batch.`,
                        ) }}</p>
                        <div
                          v-if="item.stockBasis.batches"
                          class="sp-shortage__detail-scroll"
                          role="region"
                          :aria-label="bi('各批次可用量', 'Availability by batch')"
                          tabindex="0"
                        >
                          <table class="sp-shortage__batch-table" data-testid="stock-prep-shortage-batches">
                            <thead><tr>
                              <th scope="col">{{ bi('批号', 'Batch') }}</th>
                              <th scope="col">{{ bi('明细数', 'Records') }}</th>
                              <th scope="col">{{ bi('现存', 'On hand') }}</th>
                              <th scope="col">{{ bi('已预留', 'Reserved') }}</th>
                              <th scope="col">{{ bi('可用', 'Available') }}</th>
                            </tr></thead>
                            <tbody>
                              <tr v-for="batch in item.stockBasis.batches" :key="batch.batchNo">
                                <th scope="row"><code>{{ batch.batchNo }}</code></th>
                                <td>{{ batch.detailCount }}</td>
                                <td>{{ batch.onHand }}</td>
                                <td>{{ batch.reserved }}</td>
                                <td>{{ batch.netAvailable }}</td>
                              </tr>
                            </tbody>
                          </table>
                        </div>
                        <p v-else class="sp-shortage__muted">{{ bi(
                          '超过 20 批，仅显示完整汇总。', 'More than 20 batches. Only the full totals are shown.',
                        ) }}</p>
                      </template>
                    </template>
                  </section>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-if="data.items.length === 0" class="sp-shortage__muted" data-testid="stock-prep-shortage-empty">
          {{ data.complete ? bi('没有需要汇总的物料。', 'No materials to summarize.')
            : bi('项目拉取尚未完成，暂时没有可汇总的物料。', 'Project pulls are incomplete. No materials are available to summarize yet.') }}
        </p>
      </div>

      <div class="sp-shortage__pagination" data-testid="stock-prep-shortage-pagination">
        <span>{{ bi(`共 ${data.total} 项，待核 ${data.reviewCount} 项`, `${data.total} items, ${data.reviewCount} for review`) }}</span>
        <button type="button" data-testid="stock-prep-shortage-previous" :disabled="loading || refreshing || data.page <= 1" @click="goToPage(data.page - 1)">
          {{ bi('上一页', 'Previous') }}
        </button>
        <span>{{ bi(`第 ${data.page} / ${totalPages} 页`, `Page ${data.page} of ${totalPages}`) }}</span>
        <button type="button" data-testid="stock-prep-shortage-next" :disabled="loading || refreshing || data.page >= totalPages" @click="goToPage(data.page + 1)">
          {{ bi('下一页', 'Next') }}
        </button>
      </div>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import { useAuth } from '../../../composables/useAuth'
import type { IntegrationScope } from '../../../services/integration/workbench'
import {
  createStockPreparationOrgShortageApi,
  StockPreparationOrgShortageCallError,
  STOCK_PREP_SHORTAGE_PAGE_SIZE,
  type StockPrepOrgShortagePage,
  type StockPrepShortageConflictDetails,
  type StockPrepShortageConflictReason,
  type StockPrepShortageIncompleteReason,
  type StockPrepShortageItem,
  type StockPrepShortageReviewReason,
} from '../../../services/integration/stockPreparation/orgShortage'
import {
  canOpenStockPrepInstallView,
  holdsPlatformAdmin,
} from '../../../services/integration/stockPreparation/workbenchAccess'

const props = withDefaults(defineProps<{ scope?: IntegrationScope }>(), { scope: () => ({}) })
const emit = defineEmits<{ (e: 'open-warehouse-settings'): void }>()
const { locale } = useLocale()
const auth = useAuth()
const zh = computed(() => locale.value === 'zh-CN')

function bi(zhText: string, enText: string): string {
  return zh.value ? zhText : enText
}

const CONFLICT_COPY: Record<StockPrepShortageConflictReason, { zh: string; en: string }> = {
  default_warehouse_missing: { zh: '请先设置默认仓库。', en: 'Set the default warehouse first.' },
  warehouse_changed: { zh: '默认仓库已变更，请重试。', en: 'The default warehouse changed. Try again.' },
  not_configured: { zh: '请先配置库存来源。', en: 'Configure an inventory source first.' },
  multiple_sources: { zh: '库存来源不止一个，请只保留一个。', en: 'More than one inventory source is configured. Keep only one.' },
  source_config_invalid: { zh: '请检查库存来源设置。', en: 'Check the inventory source settings.' },
  inventory_missing: { zh: '请先刷新库存。', en: 'Refresh inventory first.' },
  inventory_expired: { zh: '库存快照已过期，请刷新库存。', en: 'The inventory snapshot expired. Refresh inventory.' },
  inventory_changed: { zh: '库存快照已更新，请重试。', en: 'The inventory snapshot changed. Try again.' },
  inventory_unavailable: { zh: '无法读取库存，请稍后重试。', en: 'Inventory is unavailable. Try again later.' },
  registry_incomplete: { zh: '项目清单不完整，请重试。', en: 'The project list is incomplete. Try again.' },
  project_read_failed: { zh: '无法读取部分项目的备料主表，请重试。', en: 'Some project tables could not be read. Try again.' },
  project_incomplete: { zh: '备料主表没有读全，请核对后重试。', en: 'A project table was not read completely. Check it and try again.' },
  project_writing: { zh: '正在写入备料主表，请稍后重试。', en: 'A project table is being written. Try again later.' },
  project_changed: { zh: '读取期间项目数据已变更，请重试。', en: 'Project data changed while reading. Try again.' },
  row_limit_exceeded: { zh: '在用项目的备料主表合计超过 50000 行。', en: 'Active project tables contain more than 50,000 rows in total.' },
}

const REVIEW_COPY: Record<StockPrepShortageReviewReason, { zh: string; en: string }> = {
  missing_component_code: { zh: '有行未填物料编码', en: 'A row has no material code' },
  unverified_row: { zh: '有行的来源或内容待确认', en: 'A row’s source or content needs confirmation' },
  warehouse_not_in_stock: { zh: '默认仓未核实', en: 'Default warehouse not verified' },
  code_not_in_stock: { zh: '库存里找不到这个物料', en: 'Material not found in inventory' },
  missing_unit: { zh: '缺少单位', en: 'Missing unit' },
  stale_stock: { zh: '库存数据已过期', en: 'Inventory data is stale' },
  reserved_not_configured: { zh: '预留库存未设置', en: 'Reserved stock is not configured' },
  reserved_permission_denied: { zh: '无权读取预留库存', en: 'No access to reserved stock' },
  reserved_read_failed: { zh: '预留库存读取失败', en: 'Could not read reserved stock' },
  in_transit_not_configured: { zh: '在途数据未设置', en: 'In-transit data is not configured' },
  in_transit_permission_denied: { zh: '无权读取在途数据', en: 'No access to in-transit data' },
  in_transit_read_failed: { zh: '在途数据读取失败', en: 'Could not read in-transit data' },
  negative_stock: { zh: '库存为负数', en: 'Inventory is negative' },
  invalid_quantity: { zh: '数量格式不正确', en: 'Invalid quantity' },
  conflicting_line: { zh: '同一备料行内容不一致', en: 'Conflicting preparation rows' },
  conflicting_stock: { zh: '同一物料的库存记录不一致', en: 'Conflicting inventory records' },
  unit_mismatch: { zh: '单位不一致', en: 'Units do not match' },
  missing_stock: { zh: '缺少库存记录', en: 'Missing inventory record' },
  scope_incomplete: { zh: '汇总范围不完整', en: 'Incomplete summary scope' },
  partial_input: { zh: '数据不完整', en: 'Incomplete data' },
  scope_mismatch: { zh: '数据范围不一致', en: 'Data scopes do not match' },
}

const data = ref<StockPrepOrgShortagePage | null>(null)
const loading = ref(false)
const refreshing = ref(false)
const dataUpdated = ref(false)
const inventoryNotice = ref('')
const inventoryProblem = ref(false)
// Recomputing demand or changing pages doesn't replace the inventory snapshot.
const failedRefreshSnapshot = ref<string | null>(null)
const inventoryNoticeText = computed(() => {
  if (data.value?.inventorySnapshot !== failedRefreshSnapshot.value) return inventoryNotice.value
  return inventoryNotice.value + bi('下方显示最近一次有效的库存快照。', ' Showing the last valid inventory snapshot.')
})
const expandedRow = ref<string | null>(null)
type Failure = { kind: 'forbidden' | 'denied' | 'disabled' | 'failed' } | { kind: 'conflict'; details: StockPrepShortageConflictDetails }
const failure = ref<Failure | null>(null)
let scopeGeneration = 0
let loadTicket = 0
let refreshTicket = 0

const canRefreshInventory = computed(() => holdsPlatformAdmin(auth.getAccessSnapshot()))
const showRefreshInventory = computed(() => canRefreshInventory.value
  && (!failure.value || failure.value.kind === 'conflict' || failure.value.kind === 'failed'))
const refreshDisabled = computed(() => refreshing.value || (loading.value && !data.value))
const canManageSettings = computed(() => canOpenStockPrepInstallView(auth.getAccessSnapshot()))
const api = computed(() => createStockPreparationOrgShortageApi({ ...props.scope }))
const totalPages = computed(() => data.value ? Math.max(1, Math.ceil(data.value.total / STOCK_PREP_SHORTAGE_PAGE_SIZE)) : 1)

function displayTime(value: string): string {
  return new Date(value).toLocaleString(zh.value ? 'zh-CN' : 'en-US')
}

function formatRate(matched: number, total: number): string {
  return new Intl.NumberFormat(zh.value ? 'zh-CN' : 'en-US', {
    style: 'percent', maximumFractionDigits: 3,
  }).format(matched / total)
}

function conflictText(reason: StockPrepShortageConflictReason): string {
  const copy = CONFLICT_COPY[reason]
  return bi(copy.zh, copy.en)
}

function failureText(value: Failure): string {
  if (value.kind === 'conflict') return conflictText(value.details.reason)
  if (value.kind === 'disabled') {
    return bi('当前未启用项目分表，暂时无法汇总缺口。请联系管理员。', 'Project sheets must be enabled to calculate shortages. Contact an administrator.')
  }
  if (value.kind === 'forbidden') {
    return bi('需要能查看本组织全部在用项目，才能看缺口汇总。', 'You need access to every active project in this organization to view the shortage summary.')
  }
  if (value.kind === 'denied') {
    return bi('你没有查看权限，或当前组织不对。请联系管理员。', 'You do not have view access, or the current organization is incorrect. Contact an administrator.')
  }
  return bi('缺口数据读取失败，请重试。', 'Could not load shortage data. Try again.')
}

function reviewReason(reason: StockPrepShortageReviewReason | null): string {
  if (!reason) return ''
  const copy = REVIEW_COPY[reason]
  return bi(copy.zh, copy.en)
}

function incompleteReason(reason: StockPrepShortageIncompleteReason): string {
  return reason === 'pull_required'
    ? bi('从未拉取', 'Never pulled')
    : bi('上次拉取未处理完', 'Last pull was not completed')
}

function inTransitReason(reason: NonNullable<StockPrepShortageItem['inTransitReason']>): string {
  const copy = REVIEW_COPY[reason]
  return bi(copy.zh, copy.en)
}

function isZero(quantity: string | null): boolean {
  return typeof quantity === 'string' && /^0(?:\.0+)?$/.test(quantity)
}

function rowId(rowIndex: number): string {
  return String(rowIndex)
}

function toggleProjects(rowIndex: number): void {
  checkExpiry()
  if (!data.value) return
  const id = rowId(rowIndex)
  expandedRow.value = expandedRow.value === id ? null : id
}

function resultChanged(previous: StockPrepOrgShortagePage, next: StockPrepOrgShortagePage): boolean {
  if (previous.warehouseCode !== next.warehouseCode || previous.inventorySnapshot !== next.inventorySnapshot
    || previous.total !== next.total) return true
  // Cache expiry can change computedAt without changing the underlying result.
  return previous.resultVersion && next.resultVersion
    ? previous.resultVersion !== next.resultVersion
    : previous.computedAt !== next.computedAt
}

// The displayed page keeps its own deadline even when a later page or a refresh is in flight.
let expiry: { wall: number, monotonic: number } | null = null
let expiryTimer: number | undefined

function checkExpiry(): void {
  if (!expiry) return
  window.clearTimeout(expiryTimer)
  // Elapsed wall time covers sleep. Monotonic time covers a clock set back while the tab was open.
  const remaining = Math.min(expiry.wall - Date.now(), expiry.monotonic - performance.now())
  if (remaining > 0) {
    // A laptop can sleep with the tab still focused and its timer paused. Recheck locally on wake.
    const delay = document.hidden ? remaining : Math.min(remaining, 1000)
    expiryTimer = window.setTimeout(checkExpiry, Math.ceil(delay))
    return
  }
  clearSummary()
  if (!refreshing.value && !inventoryProblem.value) inventoryNotice.value = ''
  failure.value = {
    kind: 'conflict',
    details: { reason: 'inventory_expired', projects: [], affectedProjectCount: 0, retryable: true },
  }
}

async function load(requestedPage: number, detectUpdate: boolean): Promise<void> {
  const generation = scopeGeneration
  const ticket = ++loadTicket
  const client = api.value
  const current = () => generation === scopeGeneration && ticket === loadTicket
  loading.value = true
  failure.value = null
  const previous = data.value
  // Count the whole round trip against the server's remaining lifetime, without comparing device and server clocks.
  const wall = Date.now()
  const monotonic = performance.now()
  try {
    const result = await client.getPage(requestedPage)
    if (!current()) return
    failure.value = null
    if (detectUpdate && previous && resultChanged(previous, result)) {
      clearSummary()
      dataUpdated.value = true
      if (requestedPage !== 1) {
        void load(1, false)
        return
      }
    }
    if (failedRefreshSnapshot.value && result.inventorySnapshot !== failedRefreshSnapshot.value) {
      failedRefreshSnapshot.value = null
      inventoryNotice.value = ''
    }
    data.value = result
    expandedRow.value = null
    expiry = { wall: wall + result.inventoryRemainingMs, monotonic: monotonic + result.inventoryRemainingMs }
    checkExpiry()
  } catch (error) {
    if (!current()) return
    clearSummary()
    if (error instanceof StockPreparationOrgShortageCallError && error.status === 403
      && error.code === 'STOCK_PREP_SHORTAGE_FORBIDDEN') {
      failure.value = { kind: 'forbidden' }
    } else if (error instanceof StockPreparationOrgShortageCallError && error.status === 403) {
      failure.value = { kind: 'denied' }
    } else if (error instanceof StockPreparationOrgShortageCallError && error.status === 404
      && error.code === 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED') {
      failure.value = { kind: 'disabled' }
    } else if (error instanceof StockPreparationOrgShortageCallError && error.status === 409 && error.details) {
      failure.value = { kind: 'conflict', details: error.details }
    } else {
      failure.value = { kind: 'failed' }
    }
  } finally {
    if (current()) loading.value = false
  }
}

function requestPage(page: number, detectUpdate: boolean): void {
  if (loading.value || refreshing.value) return
  dataUpdated.value = false
  if (!failedRefreshSnapshot.value) inventoryNotice.value = ''
  void load(page, detectUpdate)
}

function goToPage(page: number): void {
  checkExpiry()
  if (!data.value || page < 1 || page > totalPages.value) return
  requestPage(page, true)
}

function retry(): void {
  requestPage(data.value?.page ?? 1, false)
}

function clearSummary(): void {
  window.clearTimeout(expiryTimer)
  expiry = null
  data.value = null
  expandedRow.value = null
  dataUpdated.value = false
}

function clearReplacedInventory(): void {
  clearSummary()
  if (failure.value?.kind === 'conflict' && failure.value.details.reason === 'inventory_expired') failure.value = null
}

async function refreshInventory(): Promise<void> {
  checkExpiry()
  if (!showRefreshInventory.value || refreshDisabled.value) return
  const generation = scopeGeneration
  const ticket = ++refreshTicket
  const client = api.value
  const current = () => generation === scopeGeneration && ticket === refreshTicket && canRefreshInventory.value
  const previousSnapshot = data.value?.inventorySnapshot ?? failedRefreshSnapshot.value
  const interruptedLoad = loading.value
  let reloaded = false
  loadTicket += 1
  loading.value = false
  refreshing.value = true
  inventoryProblem.value = false
  failedRefreshSnapshot.value = null
  inventoryNotice.value = bi('正在刷新库存…', 'Refreshing inventory…')
  try {
    const result = await client.refreshInventory()
    if (!current()) return
    // A published snapshot supersedes the old one even if its source data has already expired.
    clearReplacedInventory()
    if (!result.configured || result.expired) {
      inventoryProblem.value = true
      inventoryNotice.value = result.expired
        ? bi('最新库存数据已过期，请检查库存来源的数据时间。', 'The latest inventory data has expired. Check the source timestamp.')
        : conflictText('not_configured')
      return
    }
    reloaded = true
    await load(1, false)
    if (current()) {
      inventoryProblem.value = Boolean(failure.value)
      inventoryNotice.value = failure.value
        ? `${bi('库存已刷新，但缺口没有算出来。', 'Inventory refreshed, but shortages could not be calculated.')} ${failureText(failure.value)}`
        : bi('库存已刷新。', 'Inventory refreshed.')
    }
  } catch (error) {
    if (!current()) return
    inventoryProblem.value = true
    const refreshError = error instanceof StockPreparationOrgShortageCallError ? error : null
    const reason = refreshError?.refreshConflict
    if (reason && reason !== 'updating') clearReplacedInventory()
    if (reason === 'updating') {
      inventoryNotice.value = bi('已有库存刷新任务在进行，请稍后重试。', 'An inventory refresh is already running. Try again later.')
    } else if (reason === 'source_changed') {
      inventoryNotice.value = bi('库存来源已变更，请重新刷新。', 'The inventory source changed. Refresh again.')
    } else if (reason) {
      inventoryNotice.value = conflictText(reason)
    } else if (refreshError?.refreshFailure === 'read') {
      inventoryNotice.value = bi('未能读取库存来源，请稍后重试。', 'Could not read the inventory source. Try again later.')
    } else if (refreshError?.refreshFailure === 'validation') {
      inventoryNotice.value = bi('库存刷新失败，本次读取的数据未通过校验。', 'Inventory refresh failed. The source data did not pass validation.')
    } else {
      inventoryNotice.value = bi('库存刷新失败，请稍后重试。', 'Inventory refresh failed. Try again later.')
    }
    // The previous snapshot may have expired since this tab opened. GET checks
    // the current local snapshot and permissions without issuing another K3 read.
    // A retryable read can leave the page empty between two failed refreshes.
    if (!reason || reason === 'updating') failedRefreshSnapshot.value = previousSnapshot
    if (data.value) {
      clearSummary()
      reloaded = true
      await load(1, false)
    }
  } finally {
    if (generation === scopeGeneration && ticket === refreshTicket) {
      refreshing.value = false
      if (!canRefreshInventory.value) inventoryNotice.value = ''
      if (interruptedLoad && !reloaded && current()) void load(1, false)
    }
  }
}

watch(
  [() => props.scope.tenantId, () => props.scope.workspaceId],
  () => {
    scopeGeneration += 1
    loadTicket += 1
    refreshTicket += 1
    clearSummary()
    failure.value = null
    loading.value = false
    refreshing.value = false
    inventoryNotice.value = ''
    failedRefreshSnapshot.value = null
    void load(1, false)
  },
  { immediate: true },
)

onMounted(() => {
  document.addEventListener('visibilitychange', checkExpiry)
  window.addEventListener('pageshow', checkExpiry)
  window.addEventListener('focus', checkExpiry)
})

onBeforeUnmount(() => {
  window.clearTimeout(expiryTimer)
  document.removeEventListener('visibilitychange', checkExpiry)
  window.removeEventListener('pageshow', checkExpiry)
  window.removeEventListener('focus', checkExpiry)
  scopeGeneration += 1
  loadTicket += 1
  refreshTicket += 1
})
</script>

<style scoped>
.sp-shortage {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  overflow-wrap: anywhere;
  gap: var(--ms-space-3, 12px);
}

.sp-shortage__heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ms-space-3, 12px);
}

.sp-shortage__heading h2 {
  margin: 0;
  font-size: var(--ms-font-size-page-title, 20px);
}

.sp-shortage button {
  min-height: 34px;
  padding: 5px 12px;
  border: 1px solid var(--ms-border-light, #d8dee8);
  border-radius: var(--ms-radius-sm, 6px);
  background: var(--ms-bg-card, #fff);
  color: var(--ms-text-1, #172033);
  font: inherit;
  cursor: pointer;
}

.sp-shortage button:hover:not(:disabled),
.sp-shortage button:focus-visible {
  border-color: var(--ms-color-primary, #3563d9);
  color: var(--ms-color-primary, #3563d9);
}

.sp-shortage button:focus-visible,
.sp-shortage summary:focus-visible {
  outline: 2px solid var(--ms-color-primary, #3563d9);
  outline-offset: 2px;
}

.sp-shortage button:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.sp-shortage__summary,
.sp-shortage__coverage {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 18px;
  margin: 0;
  color: var(--ms-text-2, #526077);
  font-size: 13px;
}

.sp-shortage__coverage {
  align-items: baseline;
  gap: 4px 10px;
}

.sp-shortage__coverage strong {
  color: var(--ms-text-1, #172033);
}

.sp-shortage__warning,
.sp-shortage__error,
.sp-shortage__updated {
  margin: 0;
  padding: 10px 12px;
  border-radius: var(--ms-radius-sm, 6px);
}

.sp-shortage__warning {
  border: 1px solid #e5b567;
  background: #fff7e8;
  color: #815000;
}

.sp-shortage__warning details { margin-top: 6px; }
.sp-shortage__warning summary { cursor: pointer; }
.sp-shortage__warning ul { margin-bottom: 0; }
.sp-shortage__error { border: 1px solid #e5aaaa; background: #fff2f2; color: #9d2929; }
.sp-shortage__error p { margin-top: 0; }
.sp-shortage__updated { border: 1px solid #8dc9aa; background: #edf9f2; color: #14663d; }
.sp-shortage__projects { max-height: 180px; overflow: auto; }
.sp-shortage__note,
.sp-shortage__muted { margin: 0; color: var(--ms-text-2, #526077); font-size: 12px; }

.sp-shortage__table-scroll {
  max-width: 100%;
  overflow-x: auto;
  border: 1px solid var(--ms-border-light, #d8dee8);
  border-radius: var(--ms-radius-sm, 6px);
}

.sp-shortage__table {
  width: 100%;
  min-width: 840px;
  border-collapse: collapse;
  background: var(--ms-bg-card, #fff);
}

.sp-shortage__table th,
.sp-shortage__table td {
  padding: 9px 10px;
  border-bottom: 1px solid var(--ms-border-light, #e3e8ef);
  text-align: left;
  vertical-align: middle;
}

.sp-shortage__table thead th {
  background: var(--ms-bg-page, #f6f8fb);
  color: var(--ms-text-2, #526077);
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}

.sp-shortage__table > tbody > tr > td:last-child:not([colspan]) {
  min-width: 9em;
}

.sp-shortage__table > thead > tr > th:first-child {
  min-width: 190px;
}

.sp-shortage__quantity {
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.sp-shortage__unit {
  white-space: pre;
}

.sp-shortage .sp-shortage__expand {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 0;
  border: 0;
  background: transparent;
  text-align: left;
}

.sp-shortage__reason {
  display: block;
  margin-top: 3px;
  color: #9a5a00;
}

.sp-shortage__breakdown {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 16px 32px;
  padding: 6px 8px 10px;
  max-width: clamp(272px, calc(100vw - 86px), 1050px);
}

.sp-shortage__breakdown section { min-width: 0; overflow-wrap: anywhere; }
.sp-shortage__breakdown section:first-child { flex: 1 1 290px; }

/* The sticky mobile panel stays in place when the outer table scrolls.
   Each detail table needs its own way to reach exact, unbroken quantities. */
.sp-shortage__detail-scroll { overflow-x: auto; }

.sp-shortage__basis { flex: 1.4 1 410px; }

.sp-shortage__mobile-total { display: none; }

.sp-shortage__breakdown h3 {
  margin: 0 0 9px;
  font-size: 14px;
}

.sp-shortage__formula {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
  margin: 4px 0;
  font-variant-numeric: tabular-nums;
}

.sp-shortage__project-table,
.sp-shortage__batch-table {
  border-collapse: collapse;
  width: 100%;
  min-width: 290px;
}

.sp-shortage__batch-table {
  margin-top: 8px;
  font-variant-numeric: tabular-nums;
}

.sp-shortage__batch-table th[scope="row"] code {
  display: inline-block;
  width: max-content;
  max-width: 18ch;
  overflow-wrap: anywhere;
}

.sp-shortage__batch-table td,
.sp-shortage__batch-table thead th:not(:first-child) {
  text-align: right;
  white-space: nowrap;
}

.sp-shortage__project-table th,
.sp-shortage__project-table td {
  padding: 5px 12px 5px 0;
}

.sp-shortage__pagination {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  color: var(--ms-text-2, #526077);
  font-size: 13px;
}

@media (max-width: 900px) {
  .sp-shortage__breakdown {
    flex-direction: column;
    padding-inline: 0;
    width: clamp(272px, calc(100vw - 86px), 530px);
    position: sticky;
    left: 10px;
  }
  .sp-shortage__breakdown section, .sp-shortage__breakdown section:first-child { width: 100%; flex: none; }
  .sp-shortage__mobile-total {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 12px;
    margin: 0 0 12px;
    font-size: 13px;
    font-variant-numeric: tabular-nums;
  }
  .sp-shortage__project-table, .sp-shortage__batch-table { min-width: 0; }
  .sp-shortage__batch-table th, .sp-shortage__batch-table td { padding: 5px 4px; font-size: 12px; }
}

@media (max-width: 640px) {
  .sp-shortage__heading { align-items: flex-start; }
  .sp-shortage__heading button { flex-shrink: 0; }
}
</style>
