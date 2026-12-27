<template>
  <section
    class="sp-summary" role="region" :aria-labelledby="titleId"
    data-testid="stock-prep-project-summary" :data-project-no="projectNo"
  >
    <header class="sp-summary__head">
      <h3 :id="titleId" ref="titleEl" tabindex="-1" data-testid="stock-prep-project-summary-title">
        {{ bi('项目摘要', 'Project summary') }} · {{ [name, projectNo].filter(Boolean).join(' ') }}
      </h3>
      <button type="button" class="sp-summary__link" data-testid="stock-prep-project-summary-close" @click="emit('close')">
        {{ bi('收起', 'Close') }}
      </button>
    </header>

    <p v-if="outsideList" class="sp-summary__hint" data-testid="stock-prep-project-summary-outside-list">
      {{ bi(
        '这个项目现在没有显示在下面的列表里：不符合当前的筛选条件，或已从列表移除。',
        'This project is not shown in the list below: it does not match the current filters, or it was removed from the list.',
      ) }}
    </p>

    <p v-if="loading" class="sp-summary__hint" data-testid="stock-prep-project-summary-loading" role="status">
      {{ bi('正在读取项目摘要…', 'Reading the project summary…') }}
    </p>
    <!-- G3: opening the summary is a person's own click, so its failure is visible. The words come from the
         project page's own table; a second wording here would not match the error-code list. -->
    <p v-else-if="error" class="sp-summary__error" data-testid="stock-prep-project-summary-error" role="status">
      <template v-if="listed && error.code === 'STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND'">
        {{ canPull
          ? bi('还没有拉取过，点「拉取」把数据拉进来。', 'No pull yet. Select “Pull” to bring in the data.')
          : bi('还没有拉取过，请联系负责拉取的同事。', 'No pull yet. Contact the colleague responsible for pulling data.') }}
      </template>
      <template v-else>
        {{ bi(error.text.zh, error.text.en) }}
        <code v-if="error.code">{{ error.code }}</code>
        <span v-if="error.text.zhNext" class="sp-summary__hint">{{ bi(error.text.zhNext, error.text.enNext ?? '') }}</span>
      </template>
    </p>
    <dl v-else-if="board" class="sp-summary__metrics">
      <div data-testid="stock-prep-project-summary-rows">
        <dt>{{ bi('表里有多少行', 'Rows in the table') }}</dt>
        <dd>{{ rowCountText }}</dd>
      </div>
      <div data-testid="stock-prep-project-summary-pending">
        <dt>{{ bi('待确认', 'Pending') }}</dt>
        <dd>{{ board.pendingDecisionCount }}</dd>
      </div>
      <div data-testid="stock-prep-project-summary-held">
        <dt>{{ bi('存档里卡着的行', 'Rows held in the archive') }}</dt>
        <dd>{{ heldText }}</dd>
      </div>
      <div data-testid="stock-prep-project-summary-changed">
        <dt>{{ bi('最近变更（来自 PLM）', 'Latest change (from PLM)') }}</dt>
        <dd>{{ lastChangedText }}</dd>
      </div>
    </dl>

    <!-- Outlined links: the list's one filled button is the toolbar's. -->
    <div class="sp-summary__actions">
      <button type="button" class="sp-summary__link" data-testid="stock-prep-project-summary-open-board" @click="emit('open-board')">
        {{ bi('打开项目备料', 'Open project board') }}
      </button>
      <button type="button" class="sp-summary__link" data-testid="stock-prep-project-summary-open-queue" @click="emit('open-queue')">
        {{ bi('去「数据冲突确认」', 'Go to Data Conflicts') }}
      </button>
    </div>
  </section>
</template>

<script setup lang="ts">
// 项目摘要 — one project's four figures, read without leaving 项目列表. It was the right-hand pane of
// 项目查询, moved here when that page was merged into the list (2026-12-25).
//
// ONE board read per project, and only for a project a person asked for (a row's 「项目摘要」, or `?sel=`
// in a link). No polling, no prefetch.
import { computed, ref, useId, watch } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import type { IntegrationScope } from '../../../services/integration/workbench'
import {
  readStockPreparationProjectBoard,
  type StockPreparationProjectBoard,
} from '../../../services/integration/stockPreparation/projectBoard'
import { stockPrepBoardErrorPlain, type StockPrepPlainEntry } from '../../../services/integration/stockPreparation/plainLanguage'

const props = withDefaults(defineProps<{
  scope?: IntegrationScope
  projectNo: string
  /** The list's own name for the project; the board's is only the fallback. */
  projectName?: string | null
  listed?: boolean
  canPull?: boolean
  /** The list knows this project but does not show it right now. */
  outsideList?: boolean
}>(), { scope: () => ({}), projectName: null, outsideList: false })

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'open-board'): void
  (e: 'open-queue'): void
}>()

const { locale } = useLocale()
function bi(zh: string, en: string): string {
  return locale.value === 'zh-CN' ? zh : en
}

const titleId = useId()
const titleEl = ref<HTMLElement>()
defineExpose({
  focusTitle(): void {
    titleEl.value?.focus({ preventScroll: true })
    titleEl.value?.scrollIntoView?.({ block: 'nearest' })
  },
})

const board = ref<StockPreparationProjectBoard | null>(null)
const loading = ref(false)
const error = ref<{ code: string | null; text: StockPrepPlainEntry } | null>(null)
let generation = 0

// Opening another project's summary while the first read is out: only the newest answer may be shown.
watch(() => props.projectNo, async (projectNo) => {
  const mine = ++generation
  board.value = null
  error.value = null
  loading.value = true
  try {
    const next = await readStockPreparationProjectBoard({ ...props.scope, projectNo })
    if (mine === generation) board.value = next
  } catch (failure) {
    if (mine !== generation) return
    const raw = (failure as { code?: unknown } | null)?.code
    const code = typeof raw === 'string' && raw ? raw : null
    error.value = { code, text: stockPrepBoardErrorPlain(code ?? '') }
  } finally {
    if (mine === generation) loading.value = false
  }
}, { immediate: true })

const name = computed(() => props.projectName ?? board.value?.projectName ?? null)

/**
 * Word for word the project page's `rowsText`: a table that is not set up is never 「0 行」, because the
 * server sends 0 for it too.
 */
const rowCountText = computed<string>(() => {
  const current = board.value
  if (!current) return '—'
  if (!current.pullTargetReady) return bi('备料主表还没建好', 'The stock-preparation table is not set up yet')
  if (current.pulledRowCount === 0) return bi('还没有行', 'No rows yet')
  const total = current.pulledRowCountBounded
    ? bi(`超过 ${current.pulledRowCount} 行`, `more than ${current.pulledRowCount} row(s)`)
    : bi(`${current.pulledRowCount} 行`, `${current.pulledRowCount} row(s)`)
  if (current.activePulledRowCount === current.pulledRowCount) return total
  return bi(
    `${total},其中 ${current.activePulledRowCount} 行还有效`,
    `${total}, ${current.activePulledRowCount} of them still active`,
  )
})

/** The archive's number. Without an archive a 0 would be made up, so it says there is none. */
const heldText = computed<string>(() => {
  const current = board.value
  if (!current) return '—'
  if (!current.archivedSnapshotPresent) return bi('管理员还没有留存快照', 'No administrator snapshot yet')
  return String(current.heldLineCount)
})

const lastChangedText = computed<string>(() => {
  const current = board.value
  if (!current) return '—'
  if (current.lastChangedFromPlmBounded) return bi('行数超过看板上限,未统计', 'Row count exceeds the board scan limit — not counted')
  const at = current.lastChangedFromPlmAt ? new Date(current.lastChangedFromPlmAt) : null
  return at && !Number.isNaN(at.getTime()) ? at.toLocaleString(locale.value) : '—'
})
</script>

<style scoped>
.sp-summary {
  padding: 14px clamp(16px, 2.1vw, 30px);
  border: 1px solid var(--ms-border-light, #e3e9f1);
  border-radius: 12px;
  background: var(--ms-bg-card, #fff);
}
.sp-summary p { margin: 6px 0 0; }
.sp-summary__head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
.sp-summary__head h3 { margin: 0; font-size: 16px; overflow-wrap: anywhere; }
.sp-summary__hint { color: var(--ms-text-2, #596b82); font-size: 13px; }
.sp-summary__error { color: var(--ms-color-danger); font-size: 13px; }
.sp-summary__error .sp-summary__hint { display: block; }
.sp-summary__metrics {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 10px 18px;
  margin: 10px 0 0;
}
.sp-summary__metrics dt { color: var(--ms-text-2, #596b82); font-size: 13px; }
.sp-summary__metrics dd { margin: 0; }
.sp-summary__actions { display: flex; flex-wrap: wrap; gap: 6px 18px; margin-top: 10px; }
.sp-summary__link {
  flex: none;
  padding: 3px 0;
  border: 0;
  background: transparent;
  color: var(--sp-accent, #245dce);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.sp-summary__link:hover { text-decoration: underline; }
.sp-summary__link:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
</style>
