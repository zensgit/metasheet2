<template>
  <section
    class="sp-large-bom"
    data-testid="stock-prep-large-bom-pull"
    :data-phase="state.phase"
    role="status"
  >
    <p class="sp-large-bom__status" data-testid="stock-prep-large-bom-status">
      <strong>{{ statusText }}</strong>
      <span v-if="readTime && state.phase === 'done'">{{ bi(`数据读取于 ${readTime}`, `Data read at ${readTime}`) }}</span>
      <span v-if="statusNext" class="sp-large-bom__next">{{ statusNext }}</span>
    </p>

    <p v-if="state.percent !== null" class="sp-large-bom__percent" data-testid="stock-prep-large-bom-percent">
      {{ bi(`已用展开预算 ${state.percent}%`, `${state.percent}% of the expansion budget used`) }}
    </p>

    <p v-if="state.applyCounts" class="sp-large-bom__counts" data-testid="stock-prep-large-bom-apply-counts">
      {{ appliedCountsSentence }}
    </p>
    <!-- 批次标识 BI-3 (P-6): how the large pull was recorded, from the last chunk's answer. Absent while the switch is off
         (no key), for not_installed, and before done. Never 「并入」 here (critic C-3: chunks after the first re-join the
         job's own batch). -->
    <p v-if="state.phase === 'done' && largePullBatchText" class="sp-large-bom__counts" data-testid="stock-prep-large-bom-pull-batch">
      {{ largePullBatchText }}
    </p>

    <button
      v-if="state.phase === 'done' && !otherProject"
      type="button"
      class="sp-large-bom__link"
      data-testid="stock-prep-large-bom-open-multitable"
      :data-fill-target="fillTarget ? 'bound' : 'none'"
      @click="emit('open-multitable')"
    >
      {{ fillTarget
        ? bi('打开备料多维表', 'Open the stock-preparation table')
        : bi('打开多维表首页', 'Open the multitable home') }}
    </button>
    <!-- 客户反馈 2026-10-21 9a: same sentence, same condition as the parent panel's no-handle button. -->
    <p
      v-if="state.phase === 'done' && !otherProject && !fillTarget"
      class="sp-large-bom__no-link-hint"
      data-testid="stock-prep-large-bom-no-sheet-link-hint"
    >
      {{ bi(noSheetLinkHint.zh, noSheetLinkHint.en) }}
    </p>

    <StockPrepTechnicalDetails testid="stock-prep-large-bom-tech">
      <dl>
        <dt>{{ bi('后台展开与写入用到的路由', 'The routes the background channel drove') }}</dt>
        <dd>
          <ul>
            <li><code>{{ bi('展开任务', 'expansion job') }}</code> <code data-testid="stock-prep-large-bom-tech-job-id">{{ state.jobId ?? '—' }}</code> <code>{{ state.expansionStatus ?? '—' }}</code></li>
            <li><code>{{ bi('写入任务', 'apply job') }}</code> <code data-testid="stock-prep-large-bom-tech-apply-job-id">{{ state.applyJobId ?? '—' }}</code> <code>{{ state.applyStatus ?? '—' }}</code></li>
            <li v-if="state.errorCode"><code>{{ bi('错误码', 'error code') }}</code> <code data-testid="stock-prep-large-bom-tech-error-code">{{ state.errorCode }}</code></li>
          </ul>
        </dd>
      </dl>
    </StockPrepTechnicalDetails>
  </section>
</template>

<script setup lang="ts">
// 大 BOM 后台通道 — the panel half of largeBomPull.ts. Mounted by StockPreparationProjectSyncPanel
// ONLY when a run's 试算 SKIPped with `PLAN_LARGE_BOM_BOUNDED`; it starts driving the background
// channel as soon as it exists, because that SKIP is exactly the moment the audit found the operator
// stranded with no link, no progress and no completion signal.
//
// VALUES-FREE, same register as the parent panel: every string on screen is a status token, a count,
// or plainLanguage.ts prose keyed by one of those tokens. `open-multitable` is the SAME event the
// parent panel emits on a normal import — this component invents no destination and composes no
// route. What it now DOES have is the parent's `fillTarget`: the operator directory hands out the
// same tenant-gated `{ sheetId, viewId }` 项目备料页 has always returned, so the label can name the
// 备料主表 when the shell really can land there, and say 「打开多维表首页」 when it cannot. (Until
// this pass the sheet id was never available to any of these surfaces — see
// StockPreparationWorkspace.vue's `loadWorkspaceFillTarget`.)
import { computed, onMounted, onUnmounted, reactive } from 'vue'
import { formatLocalTimestamp } from '../../../utils/networkErrors'
import { useLocale } from '../../../composables/useLocale'
import StockPrepTechnicalDetails from './StockPrepTechnicalDetails.vue'
import {
  createStockPreparationLargeBomJobApi,
  runStockPreparationLargeBomPull,
  type StockPreparationLargeBomJobApi,
  type StockPreparationLargeBomPullOptions,
  type StockPreparationLargeBomPullState,
} from '../../../services/integration/stockPreparation/largeBomPull'
import {
  STOCK_PREPARATION_PULL_BOM_ACTION_ID,
  STOCK_PREP_KEPT_DUPLICATES_REVIEW_REQUIRED_CODE,
  STOCK_PREP_READ_PAGE_INCOMPLETE_CODE,
  STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED_CODE,
} from '../../../services/integration/stockPreparation/projectSync'
import type { IntegrationScope } from '../../../services/integration/workbench'
import { stockPrepPullBatchOutcomeLine } from '../../../services/integration/stockPreparation/pullBatch'
import type { StockPreparationFillTarget } from '../../../services/integration/stockPreparation/projectBoard'
import {
  STOCK_PREP_ERROR_GENERIC,
  STOCK_PREP_LARGE_BOM_WRITE_RESULT_UNKNOWN,
  stockPrepIdentityChangesWaitText,
  stockPrepLargeBomErrorPlain,
  stockPrepLargeBomPhasePlain,
  stockPrepNoSheetLinkHint,
  type StockPrepNoSheetLinkHintContext,
} from '../../../services/integration/stockPreparation/plainLanguage'

const props = withDefaults(
  defineProps<{
    projectNo: string
    confirmWrite?: StockPreparationLargeBomPullOptions['confirmWrite']
    confirmKeptDuplicates?: StockPreparationLargeBomPullOptions['confirmKeptDuplicates']
    confirmIdentityChanges?: StockPreparationLargeBomPullOptions['confirmIdentityChanges']
    scope?: IntegrationScope
    actionId?: string
    /** Test seam ONLY — production always builds its own client from `scope`/`actionId`. */
    api?: StockPreparationLargeBomJobApi | null
    /** Test seam ONLY — an instant resolver so specs never wait on a real timer. */
    wait?: ((ms: number) => Promise<void>) | null
    pollIntervalMs?: number
    /** The 备料主表 handle the parent holds, or null. Label only — this panel routes nothing. */
    fillTarget?: StockPreparationFillTarget | null
    /** The page shows another project than this pull, so its sheet link would open the wrong sheet. */
    otherProject?: boolean
    /** Where the parent panel is mounted — picks the no-link sentence's last clause only. */
    noLinkHintContext?: StockPrepNoSheetLinkHintContext
  }>(),  {
    scope: () => ({}),
    actionId: STOCK_PREPARATION_PULL_BOM_ACTION_ID,
    api: null,
    wait: null,
    pollIntervalMs: 2000,
    fillTarget: null,
    noLinkHintContext: 'workspace',
  },
)

const noSheetLinkHint = computed(() => stockPrepNoSheetLinkHint(props.noLinkHintContext))

const emit = defineEmits<{
  /** Identical to the parent panel's own event — the shell owns the one navigation this surface has. */
  (e: 'open-multitable'): void
  /**
   * THE RUN IS OVER AND ROWS ARE IN THE SHEET.
   *
   * The bounded background channel is a SECOND completion path, and it was silent. The small route
   * ends inside `runStockPreparationProjectSync` and the parent panel emits `synced`, which the
   * board listens to; a large BOM leaves that function early — it hands off to this panel — so a run
   * that imported 620 rows here finished with nobody told. The board never re-read: no export
   * button, no row count, an empty state still telling the operator to ask an administrator to sync
   * a project they had just synced themselves.
   *
   * Emitted once, when the channel reaches 'done' — the phase a landed apply produces, which
   * includes a PARTIAL write (`runStockPreparationLargeBomPull` folds 'succeeded' and 'partial' into
   * it), because a partial write still put rows in the sheet.
   */
  (e: 'synced'): void
  /** The run ended without landing. The server may have recorded something about the project meanwhile: re-read it. */
  (e: 'stopped'): void
}>()

const { locale } = useLocale()

function bi(zh: string, en: string): string {
  return locale.value === 'zh-CN' ? zh : en
}

const state = reactive<StockPreparationLargeBomPullState>({
  phase: 'queued',
  jobId: null,
  applyJobId: null,
  expansionStatus: null,
  applyStatus: null,
  percent: null,
  applyCounts: null,
  manualConfirmCount: 0,
  identityRows: 0,
  errorCode: null,
  errorReason: null,
  imported: false,
  pullBatch: null,
})

let cancelled = false

// FAILED renders through `stockPrepLargeBomErrorPlain`: the SAME lookup every other failure on this
// workbench uses (`stockPrepErrorPlain`, which fails soft to the generic "did not save" sentence for a
// null or unmapped code), except for the few codes the large lane reads differently (PR #6501: a
// superseded plan means 「重新展开」 here), and per reason — never the raw code itself. Every other phase
// renders through STOCK_PREP_LARGE_BOM_PHASE_PLAIN.
const failurePlain = computed(() => {
  const plain = stockPrepLargeBomErrorPlain(state.errorCode ?? '', state.errorReason)
  // Start only queues the job. Even the first chunk can write before its reply is lost.
  return state.applyJobId && plain === STOCK_PREP_ERROR_GENERIC ? STOCK_PREP_LARGE_BOM_WRITE_RESULT_UNKNOWN : plain
})

const statusText = computed<string>(() => {
  if (state.phase === 'failed') {
    return bi(failurePlain.value.zh, failurePlain.value.en)
  }
  const plain = stockPrepLargeBomPhasePlain(state.phase)
  return plain ? bi(plain.zh, plain.en) : ''
})

/** The failures that say what to do next. */
const FAILURES_WITH_NEXT_STEP: readonly string[] = [
  STOCK_PREP_READ_PAGE_INCOMPLETE_CODE,
  'LARGE_BOM_DUPLICATE_PREP_FIELDS_REQUIRED',
  'LARGE_BOM_REPARENTED_PREP_FIELDS_REQUIRED',
  'TABLE_ACTION_CAPACITY_EXCEEDED',
  STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED_CODE,
  STOCK_PREP_KEPT_DUPLICATES_REVIEW_REQUIRED_CODE,
  'WRITE_KEPT_DUPLICATES_NOT_SHOWN',
  'WRITE_KEPT_DUPLICATES_UNREADABLE',
  'WRITE_IDENTITY_CHANGES_NOT_SHOWN',
]

const statusNext = computed<string>(() => {
  if (state.phase === 'failed') {
    const plain = failurePlain.value
    if (plain !== STOCK_PREP_LARGE_BOM_WRITE_RESULT_UNKNOWN && !FAILURES_WITH_NEXT_STEP.includes(state.errorCode ?? '')) return ''
    return bi(plain.zhNext ?? '', plain.enNext ?? '')
  }
  const plain = stockPrepLargeBomPhasePlain(state.phase)
  const next = plain ? bi(plain.zhNext ?? '', plain.enNext ?? '') : ''
  if (state.phase !== 'confirm_required' || state.identityRows === 0) return next
  const renamed = stockPrepIdentityChangesWaitText(state.identityRows)
  return `${next}${bi(renamed.zh, ` ${renamed.en}`)}`
})

const largePullBatchText = computed<string>(() => {
  const line = stockPrepPullBatchOutcomeLine(state.pullBatch, { lane: 'large' })
  return line ? bi(line.zh, line.en) : ''
})

const appliedCountsSentence = computed<string>(() => {
  const counts = state.applyCounts
  if (!counts) return ''
  const parts: string[] = []
  if (counts.created > 0) parts.push(bi(`新增 ${counts.created} 行`, `${counts.created} rows added`))
  if (counts.updated > 0) parts.push(bi(`更新 ${counts.updated} 行`, `${counts.updated} rows updated`))
  if (counts.inactive > 0) parts.push(bi(`标成无效 ${counts.inactive} 行`, `${counts.inactive} rows marked inactive`))
  if (counts.failed > 0) parts.push(bi(`${counts.failed} 行没有写成`, `${counts.failed} rows did not write`))
  if (parts.length === 0) return ''
  return bi(`已处理:${parts.join('、')}。`, `Processed so far: ${parts.join(', ')}.`)
})

const ENDED_PHASES: readonly StockPreparationLargeBomPullState['phase'][] = ['confirm_required', 'write_declined', 'done', 'failed']
/** The background pull lives on this page: until it has ended, leaving the page cuts it off. */
const running = computed<boolean>(() => !ENDED_PHASES.includes(state.phase))
/** Nothing is left to ask: the write goes on whatever project the page shows. */
const writing = computed<boolean>(() => state.phase === 'applying')
const readTime = computed(() => {
  if (!state.readAt) return ''
  const date = new Date(state.readAt)
  return Number.isFinite(date.getTime()) ? formatLocalTimestamp(date).slice(11, 16) : ''
})
defineExpose({ running, writing, readTime })

/** Emitted at most once per mount: a completion is a fact, not a repeating state. */
let announcedCompletion = false

onMounted(async () => {
  const api = props.api ?? createStockPreparationLargeBomJobApi(props.scope, props.actionId)
  await runStockPreparationLargeBomPull(api, props.projectNo, {
    confirmWrite: props.confirmWrite,
    confirmKeptDuplicates: props.confirmKeptDuplicates,
    confirmIdentityChanges: props.confirmIdentityChanges,
    onUpdate: (next) => {
      Object.assign(state, next)
      // ROWS ARE IN THE SHEET -> tell the parent, so the board re-reads. Guarded by `cancelled` for
      // the same reason the poll loop is: a component that is gone must not drive its parent.
      if (cancelled || announcedCompletion) return
      // 'done' IS the landing phase for a partial write too: `runStockPreparationLargeBomPull` folds
      // both 'succeeded' and 'partial' apply statuses into it (APPLY_LANDED), because a partial write
      // still put rows in the sheet — the same test the parent panel's own sheet link uses. There is
      // no separate 'partial' phase to check for, and checking for one was a type error CI caught.
      if (state.phase === 'done') {
        announcedCompletion = true
        emit('synced')
      } else if (!running.value) {
        announcedCompletion = true
        emit('stopped')
      }
    },
    wait: props.wait ?? undefined,
    pollIntervalMs: props.pollIntervalMs,
    isCancelled: () => cancelled,
  })
})

onUnmounted(() => {
  // No timer to clear directly — `runStockPreparationLargeBomPull` is one async function, not a
  // self-rescheduling setTimeout chain — but the flag stops it from making another API call or
  // another `onUpdate` after this component is gone, which is the same guarantee useAiBulkFill's
  // `pollToken` gives its own poll loop.
  cancelled = true
})
</script>

<style scoped>
.sp-large-bom {
  display: flex;
  flex-direction: column;
  gap: var(--ms-space-2);
  margin-top: var(--ms-space-3);
  padding: var(--ms-space-3);
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  background: var(--ms-bg-page);
}

.sp-large-bom__status {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  color: var(--ms-text-1);
  line-height: 1.6;
}

.sp-large-bom__next {
  color: var(--ms-text-2);
  font-size: 13px;
}

.sp-large-bom__percent,
.sp-large-bom__counts,
.sp-large-bom__no-link-hint {
  margin: 0;
  color: var(--ms-text-2);
  font-size: 13px;
}

.sp-large-bom__link {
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

.sp-large-bom__link:hover {
  background: var(--el-fill-color-light);
}

.sp-large-bom__link:focus-visible {
  outline: 2px solid var(--ms-color-primary);
  outline-offset: 1px;
}
</style>
