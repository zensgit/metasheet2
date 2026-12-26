<template>
  <div class="sp-project" data-testid="stock-prep-project-workspace">
    <!-- 项目接入 — the owner's entry, at the TOP of this tab.
         「PLM系统接通后,在页面哪里可点击项目号,然后该项目号里的bom就自动导入到我们的多维表中」
         It sits above the already-synced table on purpose: 接入 and 已接入 belong on one screen, and
         it is what the per-row 刷新 below points at. The panel adds NO write authority — it drives the
         four table-action routes that already exist, each with the gate it already had. -->
    <!-- S2 fix round 1 (refuter #6): once a run lands on the project's OWN sheet (switch on), that
         sheet's fill view is where 「打开备料多维表」 goes — `project-target-changed` carries its
         handle, and it outranks the shell's deployment-level handle for the project just pulled. -->
    <StockPreparationProjectSyncPanel
      :scope="scope"
      :armed-at="syncArmedAt"
      :fill-target="composedFillTarget"
      @navigate-stage="(viewKey: string, projectNo?: string) => emit('navigate-stage', viewKey, projectNo)"
      @open-multitable="emit('open-multitable', composedFillTarget)"
      @synced="load"
      @project-target-changed="onProjectTargetChanged"
    />

    <!-- Loading: values-free spinner copy only. -->
    <p
      v-if="loading"
      class="sp-project__state sp-project__state--muted"
      data-testid="stock-prep-project-loading"
      role="status"
    >
      {{ bi('正在加载项目概览…', 'Loading project overview…') }}
    </p>

    <!-- Error / endpoint-not-ready (GET rejects or 404s): neutral, non-alarming, never the raw body. -->
    <div
      v-else-if="errored"
      class="sp-project__state sp-project__state--muted"
      data-testid="stock-prep-project-error"
      role="status"
    >
      <p class="sp-project__state-msg">{{ bi('同步后端尚未就绪,稍后再试。', 'Backend read not ready yet — try again later.') }}</p>
      <!-- H4-3 retry: re-runs the same readonly load(); idempotent, no new endpoint. -->
      <button
        ref="retryEl"
        type="button"
        class="sp-project__retry"
        data-testid="stock-prep-project-retry"
        :disabled="loading"
        :aria-label="bi('重试读取项目工作台', 'Retry loading the project workspace')"
        @click="onRetry"
      >
        {{ bi('重试', 'Retry') }}
      </button>
    </div>

    <!-- Empty: no projects have been synced yet. -->
    <p
      v-else-if="isEmpty"
      class="sp-project__state sp-project__state--muted"
      data-testid="stock-prep-project-empty"
    >
      {{ bi('暂无可查看的项目。', 'No projects are available to view.') }}
    </p>

    <!-- Data: values-free summary + per-project rows. -->
    <div v-else-if="overview" class="sp-project__overview" data-testid="stock-prep-project-overview">
      <header class="sp-project__summary" data-testid="stock-prep-project-summary">
        <span class="sp-project__summary-count">
          {{ bi('项目数', 'Projects') }}: {{ overview.projectCount }}
        </span>
        <span
          v-for="entry in statusEntries"
          :key="entry.status"
          class="sp-project__summary-chip"
          data-testid="stock-prep-project-status-chip"
        >
          {{ entry.status }}: {{ entry.count }}
        </span>
      </header>

      <!-- H4-3 keyboard: this wrap is the scroll container (both axes) — every row DOES carry a
           focusable action button, but a keyboard operator can also Tab to the WRAP ITSELF (native
           scroll-region idiom) and scroll with arrow/Page keys without depending on row content. -->
      <div
        class="sp-project__table-wrap"
        tabindex="0"
        role="region"
        :aria-label="bi('项目工作台表格,可滚动', 'Project workspace table, scrollable')"
      >
        <table class="sp-project__table">
          <thead>
            <tr>
              <th scope="col">{{ bi('项目状态', 'Project status') }}</th>
              <th scope="col">{{ bi('归档快照数', 'Archived snapshots') }}</th>
              <th scope="col">{{ bi('几件事待处理', 'Things waiting') }}</th>
              <th scope="col">{{ bi('几行可以用', 'Rows usable') }}</th>
              <th scope="col">{{ bi('几行卡着', 'Rows stuck') }}</th>
              <th scope="col">{{ bi('最近同步编号', 'Last sync run ID') }}</th>
              <th scope="col" class="sp-project__col-action">{{ bi('操作', 'Actions') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="project in overview.projects"
              :key="project.projectId"
              class="sp-project__row"
              data-testid="stock-prep-project-row"
            >
              <td>
                <span class="sp-project__status" data-testid="stock-prep-project-status">
                  {{ project.projectStatus }}
                </span>
              </td>
              <td class="sp-project__num">{{ project.snapshotBatchCount }}</td>
              <td class="sp-project__num">{{ project.openExceptionCount }}</td>
              <td class="sp-project__num">{{ project.readyLineCount }}</td>
              <td class="sp-project__num">{{ project.heldLineCount }}</td>
              <td>
                <code class="sp-project__handle" data-testid="stock-prep-project-run-handle">{{
                  project.lastSyncRunId ?? '—'
                }}</code>
              </td>
              <td class="sp-project__col-action">
                <!-- Shared project context (view 1 → view 2): emits the internal projectId handle so
                     the shell can open the snapshot-batch view already scoped — no re-select there. -->
                <button
                  type="button"
                  class="sp-project__select"
                  data-testid="stock-prep-project-select"
                  @click="emit('select-project', project.projectId)"
                >
                  {{ bi('查看归档快照', 'View archived snapshots') }}
                </button>
                <!-- 刷新 — re-run the same four-step import for a project that is already in.
                     It ARMS the 项目接入 panel above (focus + the one-sentence explanation) rather
                     than running immediately, and that is not a shortcut: this projection is
                     values-free by contract, so the row carries an internal handle and no project
                     NUMBER. Re-syncing needs the number, the server never hands it out, and a panel
                     that guessed would pull the wrong project's BOM. Serving the number here is the
                     follow-up named in the PR body; until then the honest control is one whose label
                     matches what one click actually does — points you at the field above, does not
                     submit anything on its own — rather than promising a re-sync it cannot perform. -->
                <button
                  type="button"
                  class="sp-project__select"
                  data-testid="stock-prep-project-refresh"
                  :aria-label="bi('在上方填写项目号来同步这个项目', 'Sync this project by typing its number above')"
                  @click="onRefreshProject(project.projectId)"
                >
                  {{ bi('刷新', 'Refresh') }}
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <StockPrepTechnicalDetails testid="stock-prep-project-tech">
        <dl>
          <dt>{{ bi('这张表显示什么、不显示什么', 'What this table does and does not show') }}</dt>
          <dd>
            {{ bi(
              '只读状态枚举、计数与内部导航句柄(lastSyncRunId)。projectId 只走 option value 与事件,从不作为可见文本;图号、物料编码、数量、项目名等业务值从不进入这个投影。',
              'Status enums, counts and one internal navigation handle (lastSyncRunId). The projectId rides option values and events only and is never rendered as text; drawing numbers, material codes, quantities and project names never enter this projection at all.',
            ) }}
          </dd>
          <dt>{{ bi('读取端点', 'Read endpoint') }}</dt>
          <dd><code>GET /api/integration/stock-preparation/projects</code></dd>
        </dl>
      </StockPrepTechnicalDetails>
    </div>
  </div>
</template>

<script setup lang="ts">
// Stock Preparation MVP (#3751 — docs/development/stock-preparation-mvp-design-20260707.md),
// Frontend MVP view 1: PROJECT WORKSPACE, rendered inside the workspace shell's first tab.
//
// READONLY: this view only GETs the values-free per-project overview through the landed service
// stub. It has no write path, issues no method override, and never triggers ERP/K3 writes.
//
// VALUES-FREE: it renders ONLY counts / status enums and an internal MetaSheet navigation handle
// (lastSyncRunId). It deliberately does NOT render projectId as a visible column, nor any customer
// business value — no drawing numbers, material codes, quantities, project names, hosts, tenants,
// or credentials — because the overview shape carries none and the template reads a fixed whitelist.
import { computed, nextTick, onMounted, ref, type Ref } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import type { IntegrationScope } from '../../../services/integration/workbench'
import {
  getStockPreparationWorkspaceOverview,
  type StockPreparationWorkspaceOverview,
} from '../../../services/integration/stockPreparation/projectWorkspace'
import StockPrepTechnicalDetails from './StockPrepTechnicalDetails.vue'
import StockPreparationProjectSyncPanel from './StockPreparationProjectSyncPanel.vue'
import type { StockPreparationFillTarget } from '../../../services/integration/stockPreparation/projectBoard'
import {
  stockPrepProjectTargetFillTarget,
  type StockPrepProjectTargetState,
} from '../../../services/integration/stockPreparation/projectTarget'

const props = withDefaults(
  defineProps<{
    /** Optional tenant/workspace scope passed straight through to the readonly GET. */
    scope?: IntegrationScope
    /**
     * The 备料主表 deep-link handle the SHELL resolved, or null when the server could not prove one
     * exists for this tenant. This view fetches nothing for it: the shell owns the one directory
     * read it comes from, exactly as it owns routing.
     */
    fillTarget?: StockPreparationFillTarget | null
  }>(),
  { scope: () => ({}), fillTarget: null },
)

const emit = defineEmits<{
  /**
   * Shared project context (view 1 → view 2): fired with the internal MetaSheet projectId handle
   * when the operator picks a project row. The handle is emitted, never rendered (values-free).
   */
  (e: 'select-project', projectId: string): void
  /**
   * Forwarded from the 项目接入 panel. It reuses the shell's ONE tab-nav surface (the same event the
   * dashboard's stepper emits) rather than growing a second navigation of its own.
   */
  (e: 'navigate-stage', viewKey: string, projectNo?: string): void
  /**
   * 到多维表. CARRIES THE HANDLE the shell resolved, or null. It used to carry nothing, which left
   * the shell with only one destination it could name — the multitable home — for a button whose
   * whole point is the sheet the import just wrote.
   */
  (e: 'open-multitable', target: StockPreparationFillTarget | null): void
}>()

const { locale } = useLocale()

// Same synchronous locale idiom as the shell / the rest of the integration surface.
/**
 * S2 fix round 1: the project sheet the panel's last project-sheet run resolved (null = none yet, or
 * the switch is off and the run took the old path). Its fill view outranks the shell's handle.
 */
const projectTargetFillTarget = ref<StockPreparationFillTarget | null>(null)

function onProjectTargetChanged(state: StockPrepProjectTargetState | null): void {
  projectTargetFillTarget.value = stockPrepProjectTargetFillTarget(state)
}

const composedFillTarget = computed<StockPreparationFillTarget | null>(() => projectTargetFillTarget.value ?? props.fillTarget ?? null)

function bi(zh: string, en: string): string {
  return locale.value === 'zh-CN' ? zh : en
}

const loading = ref(true)
const errored = ref(false)
const overview = ref<StockPreparationWorkspaceOverview | null>(null)

/**
 * A monotonic counter the 刷新 buttons bump to ARM the 项目接入 panel above (see the button's comment
 * for why arming rather than running). A counter, not a boolean: pressing 刷新 on two rows in a row
 * must re-focus the input both times.
 *
 * The projectId is deliberately NOT carried into the panel. It is an internal handle with no bearing
 * on the sync — the four routes are keyed by the project NUMBER — so passing it would only invite a
 * later change to treat it as one.
 */
const syncArmedAt = ref(0)

function onRefreshProject(_projectId: string): void {
  syncArmedAt.value += 1
}

const isEmpty = computed(() => overview.value !== null && overview.value.projectCount === 0)

const statusEntries = computed(() =>
  Object.entries(overview.value?.statusCounts ?? {}).map(([status, count]) => ({ status, count })),
)

async function load(): Promise<void> {
  loading.value = true
  errored.value = false
  try {
    overview.value = await getStockPreparationWorkspaceOverview(props.scope)
  } catch {
    // 404-soft: the backend read route may not exist yet. Surface a neutral, non-alarming state
    // and NEVER the raw error body.
    errored.value = true
    overview.value = null
  } finally {
    loading.value = false
  }
}

// H4-3 keyboard — retry focus restore (same pattern as StockPreparationDashboardView.vue's H4-1
// retry). The retry button carries `:disabled` while its own load is in flight, and the button UNMOUNTS — its error branch
// yields to the loading branch, leaving the DOM entirely — the browser drops focus to <body>, stranding a
// keyboard operator who just pressed Retry. After the load settles we put focus back on the button,
// but ONLY when it is still rendered (the retry failed again, so there is something to press) AND
// focus is still on <body> (our own unmount dropped it, and the operator has not Tabbed elsewhere
// meanwhile) — the second condition is REQUIRED so this can never steal focus from wherever the
// operator moved to.
const retryEl = ref<HTMLButtonElement | null>(null)

async function restoreRetryFocus(el: Ref<HTMLButtonElement | null>): Promise<void> {
  await nextTick()
  if (document.activeElement === document.body) el.value?.focus()
}

async function onRetry(): Promise<void> {
  await load()
  await restoreRetryFocus(retryEl)
}

onMounted(load)
</script>

<style scoped>
.sp-project {
  display: flex;
  flex-direction: column;
  gap: var(--ms-space-3);
}

.sp-project__state {
  margin: 0;
  padding: var(--ms-space-3);
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  background: var(--ms-bg-page);
  line-height: 1.6;
}

.sp-project__state--muted {
  color: var(--ms-text-3);
}

.sp-project__state-msg {
  margin: 0 0 var(--ms-space-2);
}

.sp-project__retry {
  border: 1px solid var(--ms-border-light);
  border-radius: 6px;
  background: transparent;
  padding: 4px 12px;
  color: var(--ms-color-primary);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

.sp-project__retry:hover:not(:disabled) {
  background: var(--el-fill-color-light);
}

.sp-project__retry:disabled {
  opacity: 0.5;
  cursor: default;
}

.sp-project__retry:focus-visible {
  outline: 2px solid var(--ms-color-primary);
  outline-offset: 1px;
}

.sp-project__summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ms-space-2);
}

.sp-project__summary-count {
  color: var(--ms-text-1);
  font-weight: var(--ms-font-weight-title);
}

.sp-project__summary-chip {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--el-fill-color-light);
  color: var(--ms-text-2);
  font-size: 12px;
}

/* H4-3 long-table: bounded height + BOTH-axis overflow so the table scrolls inside its OWN box —
   never the page body — and the sticky thead below has an actual scroll range to stick within
   (a wrap with `overflow-x: auto` alone never scrolls vertically, so a sticky header inside it would
   never engage; see StockPreparationMappingConfirmView.vue for the identical pattern reused here). */
.sp-project__table-wrap {
  max-height: 420px;
  overflow: auto;
}

.sp-project__table-wrap:focus-visible {
  outline: 2px solid var(--ms-color-primary);
  outline-offset: 1px;
}

.sp-project__table {
  width: 100%;
  min-width: 760px;
  border-collapse: collapse;
  font-size: 13px;
}

.sp-project__table th,
.sp-project__table td {
  padding: var(--ms-space-2) var(--ms-space-3);
  border-bottom: 1px solid var(--ms-border-light);
  text-align: left;
  white-space: nowrap;
}

.sp-project__table th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--ms-bg-card);
  color: var(--ms-text-3);
  font-weight: var(--ms-font-weight-title);
}

.sp-project__num {
  color: var(--ms-text-1);
  font-variant-numeric: tabular-nums;
}

.sp-project__status {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--el-fill-color-light);
  color: var(--ms-text-2);
  font-size: 12px;
}

.sp-project__handle {
  color: var(--ms-text-3);
  font-size: 12px;
}

.sp-project__col-action {
  text-align: right;
}

/* Same light row-action idiom as view 2's diff entry (sp-snap__select). */
.sp-project__select {
  border: 1px solid var(--ms-border-light);
  border-radius: 6px;
  background: transparent;
  padding: 2px 10px;
  color: var(--ms-color-primary);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.sp-project__select:hover {
  background: var(--el-fill-color-light);
}

/* H4-3 keyboard: one focus-ring system across the stock-prep surface (same idiom as the H4-2
   dashboard/stepper rings). */
.sp-project__select:focus-visible {
  outline: 2px solid var(--ms-color-primary);
  outline-offset: 1px;
}
</style>
