<template>
  <PageShell width="wide" class="stock-prep">
    <header class="stock-prep__header" data-testid="stock-prep-workbench-header">
      <div class="stock-prep__bar">
        <div class="stock-prep__brand" data-testid="stock-prep-standalone-brand">
          <span aria-hidden="true">M</span>MetaSheet
        </div>
        <StockPreparationRail
          v-if="!expired"
          :groups="railGroups"
          :active-key="landingPending ? null : effectiveKey"
          :counts="railCounts"
          @click.capture="guardInteraction"
          @select="handleRailSelect"
        />
        <div v-if="headingNo" class="stock-prep__project" data-testid="stock-prep-project-context">
          <span aria-hidden="true">/</span>
          <strong>{{ headingName || headingNo }}</strong>
          <small v-if="headingName">{{ headingNo }}</small>
        </div>
        <button
          ref="helpButton"
          type="button"
          class="stock-prep__help-button"
          data-testid="stock-prep-workbench-help"
          :aria-label="bi('备料帮助', 'Stock preparation help')"
          aria-haspopup="dialog"
          aria-controls="stock-prep-workbench-help-dialog"
          @click="openHelp"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <path d="M9 9a3 3 0 1 1 4 2.83c-1 .4-1 1-1 2M12 17h.01" />
          </svg>
          {{ bi('帮助', 'Help') }}
        </button>
      </div>
    </header>

    <!-- Keep the help contents mounted. Opening them neither changes tabs nor reloads a project. -->
    <dialog
      id="stock-prep-workbench-help-dialog"
      ref="helpDialog"
      class="stock-prep__drawer"
      data-testid="stock-prep-workbench-help-dialog"
      aria-labelledby="stock-prep-workbench-help-title"
      @cancel.prevent="closeHelp"
      @keydown.esc.stop.prevent="closeHelp"
      @close="onHelpClosed"
    >
      <header class="stock-prep__drawer-header">
        <h2 id="stock-prep-workbench-help-title">{{ bi('备料帮助', 'Stock preparation help') }}</h2>
        <button
          ref="helpClose"
          type="button"
          class="stock-prep__help-button"
          data-testid="stock-prep-workbench-help-close"
          :aria-label="bi('关闭备料帮助', 'Close stock preparation help')"
          @click="closeHelp"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6" /></svg>
        </button>
      </header>
      <section v-if="activeView && !expired && !landingPending" :key="activeView.key">
        <h3>{{ bi(activeView.zh, activeView.en) }}</h3>
        <p :data-testid="operatorPanel ? `stock-prep-desc-${effectiveKey}` : undefined">
          {{ bi(activeView.zhDesc, activeView.enDesc) }}
        </p>
        <ul v-if="activeView.helpNotes" class="stock-prep__help-notes" data-testid="stock-prep-help-notes">
          <li v-for="note in activeView.helpNotes" :key="note.zh">{{ bi(note.zh, note.en) }}</li>
        </ul>
        <div v-if="activeView.helpCodes && helpOpened" class="stock-prep__help-codes">
          <StockPreparationCodeHelpPanel ref="codeHelp" />
        </div>
        <div v-if="!activeView.noEndpointBadge" class="stock-prep__panel-endpoint" data-testid="stock-prep-panel-endpoint">
          <p>{{ effectLabel(activeView) }}</p>
          <StockPrepTechnicalDetails testid="stock-prep-panel-endpoint-tech">
            <span class="stock-prep__badge">{{ badgeLabel(activeView) }}</span>
            <code>{{ activeView.endpoint }}</code>
          </StockPrepTechnicalDetails>
        </div>
      </section>
      <section class="stock-prep__boundary" data-testid="stock-prep-boundary">
        <h3>{{ bi('数据来源与写入范围', 'Data sources and changes') }}</h3>
        <p>{{ bi(
          '工作台从 PLM 读取项目和 BOM，从 ERP/K3 读取物料。需要核实的内容由您确认，再生成备料明细。',
          'The workbench reads projects and BOMs from PLM and materials from ERP/K3. Review uncertain items before generating preparation lines.',
        ) }}</p>
        <p class="stock-prep__boundary-text">{{ bi(
          '工作台对 PLM 和 ERP/K3 只读，不会自动创建 ERP 物料。备料明细保存在本系统的表里。',
          'PLM and ERP/K3 access is read-only. The workbench never creates ERP materials automatically. Preparation lines are saved in this system.',
        ) }}</p>
        <p>{{ bi(
          '打开项目或预览不会发送数据到宜搭。手动推送需要管理员权限、开启发送并单独确认。',
          'Opening a project or preview sends nothing to Yida. Manual delivery requires admin access, an enabled send switch and separate confirmation.',
        ) }}</p>
        <StockPrepTechnicalDetails testid="stock-prep-boundary-tech">
          {{ bi(
            '工作台不做 ERP/K3 写入，不触发 K3 Save / Submit / Audit，不提供原始 SQL 入口。',
            'The workbench cannot write to ERP/K3, trigger K3 Save / Submit / Audit, or run raw SQL.',
          ) }}
        </StockPrepTechnicalDetails>
      </section>
    </dialog>

    <p v-if="expired" role="alert" data-testid="stock-prep-session-expired">
      {{ bi('登录状态已变化，已关闭原项目。', 'Your session changed. The previous project was closed.') }}
      <button type="button" @click="restartWorkspace">{{ bi('重新进入备料工作台', 'Reopen workbench') }}</button>
    </p>
    <div v-else class="stock-prep__layout" @click.capture="guardInteraction" @submit.capture="guardInteraction">
      <div class="stock-prep__content">
    <!--
      D2=A, THE HELD LANDING. For a workbench-admin the landing depends on ONE read — the existing
      read-tier deployment preflight — and that read has not answered yet on first paint. Rendering
      「开始使用」 and then jumping to 「记录与排查」 a round-trip later would move the page under the
      reader's cursor on every single load of an installed deployment, so the panel waits instead and
      says why. The wait is bounded by the request: success, refusal and network failure all settle it
      (see `deploymentReady`), and 「读不到」 settles it to 开始使用, never to 记录与排查.

      NOBODY BELOW THAT TIER EVER WAITS. `landingPending` is false for an operator and for a queue
      watcher — their landing needs no read at all — so this line is not on the floor's path.
    -->
    <p
      v-if="landingPending"
      class="stock-prep__landing-pending"
      data-testid="stock-prep-landing-pending"
      role="status"
    >
      {{ bi(
        '正在确认这套部署装到哪一步,好把您送到该去的地方……',
        'Checking how far this deployment has got, so you land in the right place…',
      ) }}
    </p>
    <section
      v-else-if="activeView"
      id="stock-prep-panel"
      class="stock-prep__panel"
      :class="{ 'stock-prep__panel--operator': operatorPanel }"
      role="tabpanel"
      :aria-labelledby="`stock-prep-tab-${effectiveKey}`"
      data-testid="stock-prep-panel"
      :data-active="effectiveKey"
    >
      <div v-if="activeView.legacyMvp" class="stock-prep__legacy" data-testid="stock-prep-legacy-note">
        <p>{{ bi(
          '这是旧版页面，只有平台管理员能看到。日常备料请用「项目列表」。',
          'This is an older page that only platform administrators can see. For daily work, use Projects.',
        ) }}</p>
        <button type="button" data-testid="stock-prep-legacy-back" @click="handleRailSelect('home')">
          {{ bi('返回项目列表', 'Back to projects') }}
        </button>
      </div>
      <!-- Home and project details have their own headings and actions. Other tools retain
           their instructions and any provisioning or confirmation warning next to the controls. -->
      <template v-if="!operatorPanel">
        <h2 class="stock-prep__panel-title">{{ bi(activeView.zh, activeView.en) }}</h2>
        <p class="stock-prep__panel-desc" :data-testid="`stock-prep-desc-${effectiveKey}`">
          {{ bi(activeView.zhDesc, activeView.enDesc) }}
        </p>
        <p v-if="!activeView.noEndpointBadge" class="stock-prep__panel-effect">{{ effectLabel(activeView) }}</p>
      </template>
      <!-- O1' §附: the confirmation queue is what this page WAS ADOPTED FOR — the human confirmation
           loop's operator entry. It is the only tab a customer operator (stock-prep:read) sees; the
           six MVP tabs below were explicitly not revived by that ruling and stay platform-admin. -->
      <!-- 项目备料页 — the operator's single page. It composes the existing panels; the shell keeps
           owning routing and the shared project context, exactly as it does for every other tab. -->
      <!-- 项目列表 AND 项目备料 ARE ONE BRANCH, ON PURPOSE.
           P0 shipped the task home INSIDE this component, keyed on 「?projectNo= 无值即首页」. P1-1
           gives the home its own rail item WITHOUT reimplementing it: `home` is this same component
           with the number withheld, `project-board` is it with the number passed. One branch rather
           than two means switching between them changes a PROP, not a component — the view is not
           torn down and rebuilt, its directory read is not paid twice, and `?tab=project-board` with
           no number still renders the home page exactly as every existing link and spec expects. -->
      <StockPreparationOccurrenceReview
        v-if="stockReviewKey && (effectiveKey === 'home' || effectiveKey === 'project-board')"
        :review-key="stockReviewKey" :scope="scope" @open-project="handleProjectNoSelect"
      />
      <StockPreparationProjectBoardView
        ref="projectBoard"
        v-else-if="effectiveKey === 'home' || effectiveKey === 'project-board'"
        :scope="scope"
        :project-no="effectiveKey === 'home' ? '' : selectedProjectNo"
        :open-batch-history="effectiveKey === 'project-board' && batchHistoryProjectNo === selectedProjectNo"
        @batch-history-opened="batchHistoryProjectNo = null"
        @navigate-stage="handleNavigateStage"
        @open-multitable="handleOpenFillTarget"
        @select-project-no="handleProjectNoSelect"
        @project-deleted="onProjectDeleted"
        @refresh-changed="onRefreshChanged"
      />
      <!-- 项目查询 (P2-1) — 「怎么查询」。A SIBLING BRANCH of 今天要处理 / 项目备料, not a passenger
           on them: it owns four URL state bits of its own (`q` / `status` / `source` / `sel`) and one
           board read per selection, and folding it into the board component would have made that
           component read its own directory twice under two different opt-ins. Its two actions go out
           through the SAME `navigate-stage` the stepper and the wizard use — one nav surface. -->
      <StockPreparationProjectQueryView
        v-else-if="effectiveKey === 'project-query'"
        ref="projectQuery"
        :scope="scope"
        @navigate-stage="handleNavigateStage"
      />
      <StockPreparationMaterialRulesView
        v-else-if="effectiveKey === 'material-rules'"
        ref="materialRules"
        :scope="scope"
        :project-no="selectedProjectNo"
        :is-zh="locale === 'zh-CN'"
        @select-project-no="handleProjectNoSelect"
      />
      <!-- 确认队列's two platform-admin controls (建账本 / 重新扫描) emit; the SHELL calls. They
           emitted into nothing until now, so pressing either did nothing and said nothing — the
           purest form of a control that lies about what it does. The shell is the listener because
           the shell already owns every cross-tab service call on this page; the notice BELOW THE
           WHOLE TAB CHAIN is where the answer lands, values-free either way. -->
      <StockPreparationConfirmationQueueView
        v-else-if="effectiveKey === 'confirmation-queue'"
        ref="confirmationQueueEl"
        :scope="scope"
        :project-no="selectedProjectNo"
        @admin-action="handleAdminAction"
        @navigate-stage="handleNavigateStage"
      />
      <!-- 拉取待确认 (备料分批拉取第一期 step 4 PR-7, R-62 ①) — the puller's holds of the OPEN project. INSIDE the v-if
           chain (see the chain-split warning at its end). PULL tier only (`visibleViews`). -->
      <StockPreparationRefreshQueueView
        v-else-if="effectiveKey === 'refresh-queue'"
        ref="refreshQueue"
        :scope="scope"
        :project-no="selectedProjectNo"
        :open-dispatched-todo="openDispatchedTodo"
        :open-dispatched-history="openDispatchedHistory"
        @navigate-stage="handleNavigateStage"
        @refresh-changed="onRefreshChanged"
      />
      <!-- §14 (multitable-application-model-20260830.md): the INSTALL page — the app's defaults laid
           out for a customer admin to confirm, the deployment preflight, and a SKIP-aware install run
           that walks the bootstrap script's own step order. Workbench-admin tier; the run control
           inside it is platform-admin because the four routes it drives are. -->
      <!-- 开始使用 — the wizard, now a rail item of its own rather than a passenger on the install
           page's first screen. It is the SAME component as 数据来源与体检 below, switched by `mode`:
           the wizard needs seven derived deployment facts and two run entry points that
           StockPreparationInstallView already owns, and lifting them up here would have been a second
           implementation of the install surface living in the shell. -->
      <!-- ONE BRANCH for both pages, so moving between them keeps a check's or an install's result. -->
      <StockPreparationInstallView
        v-else-if="effectiveKey === 'getting-started' || effectiveKey === 'install'"
        :scope="scope"
        :mode="effectiveKey === 'install' ? 'review' : 'wizard'"
        @navigate-stage="handleNavigateStage"
        @open-code-help="openCodeHelp"
      />
      <!-- 记录与排查 (P1-4/P1-5) — the ops panel. It shipped mounted-but-unreachable while the rail
           it belongs on was still being built; this is the wave that puts it on a rail item. Its
           scope is the shell's, like every other panel here. -->
      <StockPreparationOpsPanel
        v-else-if="effectiveKey === 'ops'"
        :scope="scope"
      />
      <!-- 成员与权限 (S5b, R-39). Reachable only once the members read answered (switch on, caller
           admitted by the host port) — `visibleViews` folds `?tab=members` back to the landing until
           then, so with the switch off this branch can never render. -->
      <StockPreparationMembersView
        v-else-if="effectiveKey === 'members'"
        :scope="scope"
        :initial-outcome="membersOutcome"
        @outcome="handleMembersOutcome"
      />
      <!-- 帮助 — 「怎么用这个页面」(static) plus 「错误码对照」(the existing self-contained drawer).
           Two sections, one rail item: the drawer is a collapsed `<details>` of its own, so giving it
           a separate key would have been a second tab addressing one click. -->
      <div v-else-if="effectiveKey === 'help'" class="stock-prep__help" data-testid="stock-prep-help">
        <StockPreparationHelpCard
          :available-keys="visibleViewKeys"
          @navigate-stage="handleNavigateStage"
        />
        <section class="stock-prep__help-codes" data-testid="stock-prep-help-code-reference">
          <StockPreparationCodeHelpPanel />
        </section>
      </div>
      <!-- 旧「仪表盘」(dashboard) was retired with 旧「异常队列」 and 旧「备料行」 (owner 2026-10-27,
           「不用就去掉」): it was the six-stage navigator of that legacy pipeline, two of whose stages
           (生成 -> prep-line, 异常 -> exception-queue) and whose 「去「异常队列」」 copy would have pointed
           at removed pages. StockPreparationDashboardView.vue stays on disk unwired; revert to restore. -->
      <!-- Views 1-6 are all real views now (the placeholder branch remains only as a guard for any
           future tab). Views 2-6 share the shell-owned projectId context selected in view 1
           (#4017 pattern). -->
      <StockPreparationProjectWorkspaceView
        v-else-if="effectiveKey === 'project-workspace'"
        :scope="scope"
        :fill-target="workspaceFillTarget"
        @select-project="handleProjectSelect"
        @navigate-stage="handleNavigateStage"
        @open-multitable="handleOpenFillTarget"
      />
      <StockPreparationSnapshotDiffView
        v-else-if="effectiveKey === 'bom-snapshot-diff'"
        :project-id="selectedProjectId"
        :scope="scope"
      />
      <StockPreparationMappingConfirmView
        v-else-if="effectiveKey === 'material-mapping'"
        :project-id="selectedProjectId"
        :scope="scope"
      />
      <StockPreparationUnitConfirmView
        v-else-if="effectiveKey === 'unit-conversion'"
        :project-id="selectedProjectId"
        :scope="scope"
      />
      <!-- 旧「备料行」(prep-line) 与 旧「异常队列」(exception-queue) 已下线 (owner 2026-10-27:「不用就去掉」).
           UI entry only: the two view components, their services and specs stay on disk unwired, and the
           backend routes (/prep-lines, /generation/run, /exceptions*) and their tables are untouched, so
           reverting this change restores both tabs. A stale `?tab=` for either key folds to the landing. -->
      <p v-else class="stock-prep__panel-pending" data-testid="stock-prep-panel-pending">
        {{ bi('该视图将在后续 wave 落地,当前为容器占位。', 'This view lands in a later wave; this is a container placeholder for now.') }}
      </p>
      <!-- AFTER the whole v-if / v-else-if chain, deliberately and permanently.
           Vue attaches a `v-else-if` to its immediately preceding sibling branch, so an element
           carrying its OWN `v-if` placed between two branches does not merely render in the middle —
           it SILENTLY SPLITS THE CHAIN IN TWO. The first cut of this notice sat between the queue and
           the install branch and did exactly that: `project-board` and `confirmation-queue` became a
           chain with no `v-else`, so the "container placeholder" paragraph rendered UNDER both of the
           only two tabs an operator ever sees, and the moment a notice appeared it became the head of
           the second chain and every panel below it (install, dashboard and the six legacy tabs)
           stopped rendering. The compiler reports none of this. Keeping the notice outside the chain
           is what makes it a notice rather than a branch. -->
      <p
        v-if="adminActionNotice"
        class="stock-prep__admin-notice"
        data-testid="stock-prep-admin-action-notice"
        role="status"
      >
        {{ bi(adminActionNotice.zh, adminActionNotice.en) }}
        <code v-if="adminActionErrorCode" class="stock-prep__admin-token">{{ adminActionErrorCode }}</code>
      </p>
    </section>
      </div>
    </div>
  </PageShell>
</template>

<script setup lang="ts">
// Stock Preparation MVP (#3751 — docs/development/stock-preparation-mvp-design-20260707.md).
// A routed, tabbed workspace SHELL. It is deliberately a thin container: the six MVP operator views
// (project workspace / BOM snapshot-batch & diff / material-mapping confirm / unit-conversion confirm
// / prep-line / exception queue) each land later in their own DISJOINT files (parallel-lane merge
// safety) and mount into this shell in place of the placeholder panel.
//
// Boundary (mutation-tested gates): READONLY-FIRST — this shell has no write path, calls no service,
// and only renders values-free copy. NAMING — the snapshot surface uses 快照批次 / "snapshot batch"
// to avoid colliding with PLM view-state "snapshot" and k3WiseSetup "mapping" vocabularies.
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { matchedRouteKey, onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, useRouter, type LocationQueryRaw } from 'vue-router'
import { useLocale } from '../../../composables/useLocale'
import { AppRouteNames } from '../../../router/types'
import { getDefaultIntegrationScope } from '../../../services/integration/workbench'
import PageShell from '../../layout/PageShell.vue'
import StockPreparationProjectWorkspaceView from './StockPreparationProjectWorkspaceView.vue'
import StockPreparationSnapshotDiffView from './StockPreparationSnapshotDiffView.vue'
import StockPreparationMappingConfirmView from './StockPreparationMappingConfirmView.vue'
import StockPreparationUnitConfirmView from './StockPreparationUnitConfirmView.vue'
import StockPreparationConfirmationQueueView from './StockPreparationConfirmationQueueView.vue'
import StockPreparationOccurrenceReview from './StockPreparationOccurrenceReview.vue'
import StockPreparationProjectBoardView from './StockPreparationProjectBoardView.vue'
import StockPreparationProjectQueryView from './StockPreparationProjectQueryView.vue'
import StockPreparationMaterialRulesView from './StockPreparationMaterialRulesView.vue'
import StockPreparationRefreshQueueView from './StockPreparationRefreshQueueView.vue'
import StockPreparationInstallView from './StockPreparationInstallView.vue'
import StockPreparationOpsPanel from './StockPreparationOpsPanel.vue'
import StockPreparationMembersView from './StockPreparationMembersView.vue'
import StockPreparationCodeHelpPanel from './StockPreparationCodeHelpPanel.vue'
import StockPreparationHelpCard from './StockPreparationHelpCard.vue'
import StockPreparationRail from './StockPreparationRail.vue'
import StockPrepTechnicalDetails from './StockPrepTechnicalDetails.vue'
import { useAuth } from '../../../composables/useAuth'
import { useStockPrepSessionGuard } from '../../../composables/useStockPrepSessionGuard'
import { prefersStockPrepHome } from '../../../utils/siteHome'
import {
  STOCK_PREP_RAIL_GROUPS,
  canOpenStockPrepHelp,
  canOpenStockPrepInstallView,
  canOpenStockPrepMembersPage,
  canOpenStockPrepProjectBoard,
  canOpenStockPrepProjectQuery,
  canOpenStockPrepRefreshQueue,
  canUseLegacyMvpTabs,
  landsOnStockPrepProjectBoard,
  stockPrepLandingKey,
} from '../../../services/integration/stockPreparation/workbenchAccess'
import { stockPrepRefreshRailCount, type StockPrepRefreshStanza } from '../../../services/integration/stockPreparation/refreshState'
import { readStockPreparationPreflight } from '../../../services/integration/stockPreparation/installPlan'
import { readStockPrepMembers, type StockPrepMembersReadOutcome } from '../../../services/integration/stockPreparation/members'
import { createStockPreparationInstallApi } from '../../../services/integration/stockPreparation/installRun'
import { createStockPreparationProjectSyncApi } from '../../../services/integration/stockPreparation/projectSync'
import { readStockPreparationOperatorHomeDirectory } from '../../../services/integration/stockPreparation/operatorHomeDirectory'
import { onStockPrepProjectDeleteCommitted } from '../../../services/integration/stockPreparation/projectDelete'
import type { StockPreparationFillTarget } from '../../../services/integration/stockPreparation/projectBoard'
import {
  stockPrepAdminActionPlain,
  stockPrepErrorPlain,
  type StockPrepPlainText,
} from '../../../services/integration/stockPreparation/plainLanguage'

const { locale } = useLocale()
const auth = useAuth()
const scope = getDefaultIntegrationScope()
const { expired, current: sessionCurrent, guardInteraction } = useStockPrepSessionGuard()
const refreshQueue = ref<InstanceType<typeof StockPreparationRefreshQueueView>>()
const projectQuery = ref<InstanceType<typeof StockPreparationProjectQueryView>>()
const materialRules = ref<InstanceType<typeof StockPreparationMaterialRulesView>>()
const helpButton = ref<HTMLButtonElement | null>(null)
const helpDialog = ref<HTMLDialogElement | null>(null)
const helpClose = ref<HTMLButtonElement | null>(null)
/** The long error-code table joins the drawer the first time it opens, and stays. */
const helpOpened = ref(false)

function openHelp(): void {
  const dialog = helpDialog.value
  if (!dialog || dialog.open) return
  helpOpened.value = true
  dialog.showModal()
  dialog.scrollTop = 0
  helpClose.value?.focus({ preventScroll: true })
}

const codeHelp = ref<InstanceType<typeof StockPreparationCodeHelpPanel> | null>(null)
let helpOpener: HTMLElement | null = null

/** The drawer, opened at the error-code table. The page underneath stays mounted, with its results. */
async function openCodeHelp(): Promise<void> {
  helpOpener = document.activeElement instanceof HTMLButtonElement ? document.activeElement : null
  openHelp()
  await nextTick()
  const table = codeHelp.value?.$el as HTMLDetailsElement | undefined
  if (!table) return
  table.open = true
  table.parentElement?.scrollIntoView?.({ block: 'start' })
  table.querySelector('input')?.focus({ preventScroll: true })
}

function onHelpClosed(): void {
  const opener = helpOpener?.isConnected ? helpOpener : helpButton.value
  helpOpener = null
  opener?.focus({ preventScroll: true })
}

function closeHelp(): void {
  if (helpDialog.value?.open) helpDialog.value.close()
}

function mayLeaveRules(): boolean {
  return !sessionCurrent() || ((refreshQueue.value?.confirmRuleLeave() ?? true)
    && (materialRules.value?.confirmRuleLeave() ?? true)
    && (projectBoard.value?.confirmRuleLeave?.() ?? true))
}

// Same synchronous locale pattern as the rest of the integration surface (IntegrationHelpView /
// errorCodeLabels): read `locale.value` directly in the template.
function bi(zh: string, en: string): string {
  return locale.value === 'zh-CN' ? zh : en
}

type StockPreparationViewKey =
  // P1-1's four new keys. P1-1 REMOVED NO OLD KEY — `project-board`, `install` and the legacy keys
  // all kept resolving. The owner's 2026-10-27 ruling (「不用就去掉」) later retired three legacy keys,
  // `dashboard`, `prep-line` and `exception-queue`; a stale `?tab=` naming any of them folds to the landing.
  | 'home'
  | 'getting-started'
  | 'ops'
  // S5b (R-39) 成员与权限 — behind its server switch; see `membersPage` below.
  | 'members'
  | 'help'
  | 'project-board'
  | 'project-query'
  | 'confirmation-queue'
  // 备料分批拉取第一期 step 4 PR-7 (R-62 ①): 拉取待确认.
  | 'refresh-queue'
  | 'material-rules'
  | 'install'
  | 'project-workspace'
  | 'bom-snapshot-diff'
  | 'material-mapping'
  | 'unit-conversion'

interface StockPreparationViewTab {
  key: StockPreparationViewKey
  zh: string
  en: string
  zhDesc: string
  enDesc: string
  /** The readonly (GET) summary endpoint the view reads. Values-free path only. */
  endpoint: string
  /** The panel writes its own title, so the shell adds no second one; the description stays in help. */
  ownHeading?: boolean
  /** Longer explanations for this page, shown in the help drawer. */
  helpNotes?: ReadonlyArray<{ zh: string; en: string }>
  /** The help drawer also carries the error-code table while this page is open. */
  helpCodes?: boolean
  /**
   * True for the views whose actions issue MULTITABLE-INTERNAL writes: the two confirmation views
   * (W3b human confirms), the prep-line view (W4a generation run), and the exception queue (W4a
   * resolutions). Still no external ERP/K3 write — the badge copy reflects the human-confirm nature.
   */
  confirmWrites?: boolean
  /**
   * True for the install tab alone. Its badge must not claim "readonly · GET": the panel reads the
   * manifest and the preflight, and its admin-only run calls the EXISTING idempotent ensure /
   * customer-pack routes. Still no external write and still no new authority — the badge just says
   * what it is instead of what the two older shapes are.
   */
  provisioning?: boolean
  /** True for a tab that aggregates several existing reads client-side, so it has no single
   *  endpoint to badge (see the panel-endpoint paragraph's v-if). */
  noEndpointBadge?: boolean
  /**
   * O2 / R-11. True for the six MVP tabs, whose every route is still PLATFORM-ADMIN gated and which
   * the O1' ruling explicitly did not revive when it narrowed this page to the confirmation queue.
   * They render only for a platform admin: showing them to a stock-prep operator would put six tabs
   * of controls on screen that 403 on click — the "visible but not actionable" half of R-11.
   */
  legacyMvp?: boolean
  /**
   * §14 install tab. Gated on `stock-prep:admin` — the workbench-scoped ceiling — rather than on
   * platform admin, because everything the PANEL itself reads (the app-catalog manifest and the
   * read-tier preflight) is answerable to that holder. The one control inside it that needs more
   * (the install run, which drives four platform-admin routes) does its own R-11 gating there, so a
   * workbench admin never sees a button that would 403.
   */
  workbenchAdminOnly?: boolean
  /**
   * 项目备料页. True for the project board alone. Gated on the OPERATOR tier (`stock-prep:operate` ∧
   * `stock-prep:read`) — the same tier its own board read is gated on server-side — rather than on
   * platform admin, because that is the tier every control on it is answerable to. A `stock-prep:read`
   * holder does not see it: the board carries project numbers and names, and the read tier is the
   * values-free queue-watcher tier.
   */
  operatorBoard?: boolean
  /**
   * 【帮助】. Gated on reachability alone (`canOpenStockPrepHelp` — the route's own read code):
   * the view is static copy plus the error-code dictionary, it issues no request and it names no
   * value, so there is nothing behind it that can 403.
   */
  helpOnly?: boolean
  /**
   * 成员与权限 (S5b, R-39). Two halves, BOTH required: the workbench-admin permission
   * (`canOpenStockPrepMembersPage`) and the server having answered the members read — which it does
   * only with STOCK_PREP_MEMBERS_PAGE_ENABLED on and the caller admitted by the host port (platform
   * admin or the stock-prep delegated admin). Switch off ⇒ 404 ⇒ the tab does not exist.
   */
  membersPage?: boolean
  /**
   * 拉取待确认 and 物料变更规则. Gated on the PULL tier exactly
   * (`canOpenStockPrepRefreshQueue` — the six routes' own gate; never `integration:write`).
   */
  pullOnly?: boolean
}

// Tab order follows the MVP business loop (design §"MVP Goal"). Descriptions are values-free — they
// name fields/statuses, never customer drawing numbers, material codes, or quantities.
const views: StockPreparationViewTab[] = [
  // 项目备料页 — THE PAGE THAT STRINGS THE FOUR STEPS TOGETHER, and the operator's landing view.
  //
  // Listed FIRST because it is what a floor operator came for: every PART of their flow already
  // shipped and no page put them in the order the job runs. A platform admin does NOT land here —
  // `landsOnStockPrepProjectBoard` keeps their landing on the confirmation queue, because their job
  // on this page is the queue and the install/health surfaces and moving it is a change nobody asked
  // for. That is why the landing tab is computed rather than left to "the first visible one".
  // 项目列表 — P1-1's own rail item for the task home P0 shipped inside 项目备料. Same
  // `operatorBoard` flag as the board below, and that is not shorthand: it IS the same component,
  // the same directory read and the same tier, addressed with no project open.
  {
    key: 'home',
    operatorBoard: true,
    zh: '项目列表',
    en: 'Projects',
    zhDesc: '按项目号或名称搜索，也可以按待办状态筛选。选择项目查看明细，或直接处理对应的待办。',
    enDesc: 'Search by project number or name, or filter by status. Select a project to view details or act on a pending task.',
    endpoint: '/api/integration/stock-preparation/operator/projects',
  },
  {
    key: 'project-board',
    operatorBoard: true,
    zh: '项目备料',
    en: 'Project Board',
    zhDesc: '一个项目,一页做完:从 PLM 把 BOM 拉过来、到多维表里填采购和仓库的进度、填完通知下一步、需要给别人时导出成 Excel。',
    enDesc: 'One project, one page: pull the BOM in from PLM, fill in purchasing and warehouse progress in the multitable, tell the next person when you are done, and export to Excel when someone needs a copy.',
    endpoint: '/api/integration/stock-preparation/projects/:projectNo/board',
    confirmWrites: true,
  },
  // 项目查询 (P2-1, 设计稿 §6.3 第一行) — 「怎么查询」的那一屏:两级筛选 + 主从视图 + URL 状态位。
  //
  // Same `operatorBoard` tier as the two above, and for the same reason 今天要处理 shares it: the
  // panel's data is the SAME U2 directory union (through the same throttled wrapper) plus one board
  // read for the row the reader selects — no read this tier is not already granted, and no value it
  // is not already shown. Listed immediately after 项目备料 because that is where 设计稿 §2.2 puts it
  // in 【工作】, and the rail's ORDER comes from the manifest, not from this array.
  {
    key: 'project-query',
    operatorBoard: true,
    zh: '项目查询',
    en: 'Project Query',
    zhDesc: '按状态和来源筛出一批项目,再点开其中一个看它的行数、待确认和最近变更。筛选条件写在网址里,刷新或者发给别人都还是这一屏。',
    enDesc: 'Filter projects by status and source, then open one to see its row count, pending decisions and latest change. The filters live in the URL, so a reload or a shared link reopens the same view.',
    endpoint: '/api/integration/stock-preparation/operator/projects',
  },
  // O1' §附 (owner, 2026-08-29): `/stock-prep` is adopted as THE CONFIRMATION-QUEUE WORKBENCH — the
  // operator entry into the human confirmation loop. It stays the PLATFORM ADMIN's landing view (see
  // `landingKey` below) and it stays exactly as it was; everything below it is a legacy MVP surface
  // the same ruling declined to revive.
  {
    key: 'confirmation-queue',
    zh: '确认队列',
    en: 'Confirmation Queue',
    zhDesc: '系统拿不准的地方会停下来问您:同一样东西出现了好几条,或者前后两份数据对不上。您在这里逐条拿主意,系统按您的决定继续往下走。',
    enDesc: 'Wherever the system is not sure — the same thing appearing several times, or two records that disagree — it stops and asks you here. You decide each one, and it carries on from your decision.',
    endpoint: '/api/integration/stock-preparation/confirmation-decisions',
    confirmWrites: true,
  },
  // 拉取待确认 — 备料分批拉取第一期 step 4 PR-7 (design §13; R-62 ①). The puller's page for a GOVERNED project's
  // holds: a whole pull is suspended until a 拉取人员 has looked at each held item (old vs new, the demand evidence)
  // and confirmed the relationship, kept it for now, or ended it. PULL tier only; a distinct label so a platform
  // admin never sees two 「异常队列」 (the legacy one stays in 深度工具). Never `legacyMvp` (F-06 counts 4).
  // PR-9 (R-77 ①): the change plan (变更计划) and the review (变更复核) are sections of this page, not a new rail item.
  {
    key: 'refresh-queue',
    pullOnly: true,
    zh: '拉取待确认',
    en: 'Pull Holds',
    zhDesc: '分批拉取:整次挂起的拉取在这里逐项看清新旧对照和需求依据,由拉取人员确认沿用、确认内容变更计划、完成变更复核、暂不处理或结束沿用关系;处理完要重新试算。',
    enDesc: 'Batch refresh: a suspended pull lists each held item here with its old-versus-new comparison and demand evidence; the puller confirms a relationship, confirms the content change plan, completes the change review, keeps an item for now, or ends a relationship — then previews again.',
    endpoint: '/api/integration/stock-preparation/projects/:projectNo/refresh/holds',
    confirmWrites: true,
  },
  {
    key: 'material-rules',
    pullOnly: true,
    zh: '物料变更规则',
    en: 'Material change rules',
    zhDesc: '按项目调整物料变更的处理方式。保存的规则用于本表后续的变更确认。',
    enDesc: 'Set how future material changes are reviewed for this project table.',
    endpoint: '/api/integration/stock-preparation/projects/:projectNo/target/material-change-rules',
    confirmWrites: true,
  },
  // §14 (docs/development/platform-overall-design/multitable-application-model-20260830.md):
  // "安装页展示默认配置,由客户确认". Listed SECOND so the confirmation queue stays the landing view
  // for the operator this page was adopted for, while the customer admin who has to install the app
  // finds it one click away rather than in a separate console.
  // 开始使用 — the onboarding wizard, promoted out of the install page's first screen onto its own
  // rail item (设计稿 §2.2). Same tier and same component as 数据来源与体检 below.
  {
    key: 'getting-started',
    workbenchAdminOnly: true,
    zh: '开始使用',
    en: 'Getting Started',
    zhDesc: '第一次接入,按顺序走完这七步,一线就能开始用了。任何一步都能点开看 —— 这是一张地图,不是一道闸机。',
    enDesc: 'Setting up for the first time: seven steps, in order, and the floor can start using it. Every step opens — this is a map, not a turnstile.',
    endpoint: '/api/platform/apps/stock-preparation',
    provisioning: true,
    ownHeading: true,
    helpCodes: true,
    helpNotes: [
      {
        zh: '第①步是两件事，分成 ①a、①b：先在数据工厂连接客户的数据库，再让备料能用这条连接。',
        en: 'The first step is two separate acts, so it is split into 1a and 1b: connect the customer database in Data Factory, then let stock prep use that connection.',
      },
      {
        zh: '第③步只是选「读哪里」：选一个已经登记好的只读数据库连接，不会改动那个库里的任何东西。',
        en: 'Step ③ only chooses where to read: pick a read-only database connection that is already registered. Nothing in that database is ever changed.',
      },
      {
        zh: '第⑤步：装好之后，系统不会自动给任何人权限。要让一线能打开这个页面，得先把权限挂到一个角色上，再把人放进那个角色。',
        en: 'Step ⑤: once installed, nobody gets any permission automatically. For the floor to open this page, the permissions have to be attached to a role, and people placed in that role.',
      },
      {
        zh: '第⑥步是浏览器里的一次试算。正式验收由随版本发布的脚本判定，不在页面上点按钮完成。',
        en: 'Step ⑥ is a trial run in the browser. Formal acceptance is judged by the script that ships with the release, not by a button on the page.',
      },
    ],
  },
  {
    // THE LABEL IS NOW 「数据来源与体检」, matching 设计稿 §2.2 exactly. It shipped as 「安装 / 体检」
    // through P0/P1 because two OTHER components pointed a reader at this tab BY NAME (the board's
    // 「请管理员在『安装 / 体检』里把表建出来」 and a since-corrected wizard TODO string), and one of
    // those strings is something an admin copies into a chat window — renaming the tab alone would
    // have left instructions naming a tab that no longer exists. This hardening wave renames BOTH
    // ends together: the board's hint string below now reads the new name too (grep 「数据来源与体检」
    // to find every reference this rename had to carry). The KEY stays `install` — no route, no
    // `?tab=` deep link and no rail-manifest gate token moved, only the two rendered words did.
    key: 'install',
    workbenchAdminOnly: true,
    zh: '数据来源与体检',
    en: 'Sources & Health Check',
    zhDesc: '把这套部署会装的东西摆出来给您确认,然后看看还缺什么、建该建的表、再检查一次。跳过的步骤是还需要人来做的事,不是装失败了。',
    enDesc: 'Lays out what this deployment installs for you to confirm, then checks what is missing, creates what needs creating, and checks again. A skipped step is work still waiting for a person, not a failed install.',
    endpoint: '/api/platform/apps/stock-preparation',
    provisioning: true,
    ownHeading: true,
    helpCodes: true,
    helpNotes: [
      {
        zh: '安装分三步：先看一遍这套部署还缺什么，再把该建的表建起来，最后回头再看一次，确认建好了。',
        en: 'Installing takes three steps: check what this deployment is missing, create what needs creating, then check again to confirm it worked.',
      },
      {
        zh: '「会装哪些东西」全是确认题，没有填空题：列的都是默认值，装之前看一眼对不对就行。',
        en: '“What gets installed” is something to confirm, not to fill in: those are the defaults, to look over once before installing.',
      },
      {
        zh: '表名和字段名是给人看的，装好之后管理员可以在多维表里改成贵司习惯的叫法。系统内部不靠名字找东西，改名不会影响任何功能，所以这一页不提供改名入口。',
        en: 'Table and field names are for people to read: once installed, an admin renames them in the multitable to whatever your team calls things. Nothing in the system finds anything by its display name, so renaming breaks nothing — which is why this page offers no rename control.',
      },
      {
        zh: '「数据来源」只是选「读哪里」：选一个已经登记好的只读数据库连接，不会改动那个库里的任何东西。',
        en: '“Data source” only chooses where to read: pick a read-only database connection that is already registered. Nothing in that database is ever changed.',
      },
      {
        zh: '装完之后、或者以后要重新体检、重装时，都回到这一页。',
        en: 'Come back to this page right after installing, or later to run another health check or reinstall.',
      },
    ],
  },
  // 记录与排查 (设计稿 线框 E / §6.2 P1-4+P1-5). Six honest health cells plus the project-scoped
  // audit lookup. `noEndpointBadge` for the same reason the dashboard carries it: the panel
  // aggregates several existing GETs client-side and has no single endpoint to badge.
  {
    key: 'ops',
    workbenchAdminOnly: true,
    zh: '记录与排查',
    en: 'Records & Diagnostics',
    zhDesc: '上面是这套部署现在好不好 —— 没检查过的项会明说「未检查」,不涂绿也不涂红;下面按项目号查谁在什么时候动过它,那份记录涵盖哪几类动作,面板上写着。',
    enDesc: 'The top half says whether this deployment is healthy right now — anything never checked says so rather than being painted green or red. The bottom half looks up who touched a project and when, and states which kinds of action that record covers.',
    endpoint: '',
    noEndpointBadge: true,
  },
  // 成员与权限 (ADR adr-stock-prep-project-sheets-20261008 §11.6, S5b, R-39) — the app's own roles and
  // members, managed by its main administrator. Last in 【部署与接入】 per the rail manifest. It writes
  // (roles, appointments, admissions) through servers that decide every case themselves, so it carries
  // no endpoint badge of its own; the panel says what it changes in words.
  {
    key: 'members',
    membersPage: true,
    zh: '成员与权限',
    en: 'Members & access',
    zhDesc: '本应用的成员和角色：任命、撤销、开通插件使用，以及按需建自定义角色。内置角色只读；主管理员由平台管理员任命。',
    enDesc: 'This app\'s members and roles: appoint, revoke, turn on plugin access, and create custom roles where needed. Built-in roles are read-only; the main administrator is appointed by a platform administrator.',
    endpoint: '',
    noEndpointBadge: true,
  },
  // 旧「仪表盘」(dashboard, H1/H2 #4202) was retired here on 2026-10-27 together with 旧「备料行」 and
  // 旧「异常队列」 (owner: 「不用就去掉」) — it navigated the legacy pipeline those two tabs ended.
  {
    key: 'project-workspace',
    legacyMvp: true,
    zh: '项目工作台',
    en: 'Project Workspace',
    zhDesc: '按项目查看归档快照数、待办事项、可用行数和受阻行数。',
    enDesc: 'See archived snapshots, pending tasks, usable rows and blocked rows for each project.',
    endpoint: '/api/integration/stock-preparation/projects',
  },
  {
    key: 'bom-snapshot-diff',
    legacyMvp: true,
    zh: 'BOM 快照批次与差异',
    en: 'BOM Snapshot Batch & Diff',
    zhDesc: '选择一份 BOM 快照，与上一版对照。拉取成功也可能没有新快照。',
    enDesc: 'Compare a BOM snapshot with the previous version. A successful pull may leave the archive unchanged.',
    endpoint: '/api/integration/stock-preparation/snapshot-batches',
  },
  {
    key: 'material-mapping',
    legacyMvp: true,
    zh: '物料映射确认',
    en: 'Material Mapping Confirm',
    zhDesc: '把 PLM 的图号对到 ERP 里的物料。对不上、或者对上了好几个的,都交给您来定 —— 系统绝不会自己去 ERP 建物料。',
    enDesc: 'Match a PLM drawing to a material in ERP. Anything that does not match, or matches several, comes to you to decide — the system never creates a material in ERP by itself.',
    endpoint: '/api/integration/stock-preparation/material-mappings/summary',
    confirmWrites: true,
  },
  {
    key: 'unit-conversion',
    legacyMvp: true,
    zh: '单位换算确认',
    en: 'Unit Conversion Confirm',
    zhDesc: '把图纸上的设计单位换算成实际领用的单位。没有唯一一条规则可用时,这一行会进待处理清单 —— 系统不会替您猜。',
    enDesc: 'Convert the unit on the drawing into the unit things are actually issued in. Where no single rule applies, the row goes to the problem list rather than being guessed at.',
    endpoint: '/api/integration/stock-preparation/unit-conversions/summary',
    confirmWrites: true,
  },
  // 旧「备料行」(prep-line) and 旧「异常队列」(exception-queue) were retired here (owner 2026-10-27:
  // 「不用就去掉」). Nothing live fed them: the exception sheet's only writer is the generation run, which
  // only the 备料行 tab triggered, and its rows were cleared only from the 异常队列 tab. Backend routes and
  // tables stay; revert this change to bring both tabs back.
  // 【帮助】— 怎么用这个页面 + 错误码对照. LAST in this array on purpose: `landingKey` falls back to
  // `visible[0]` only when no landing candidate is visible at all, and a help page is the one view
  // nobody should ever be dropped onto by default.
  {
    key: 'help',
    helpOnly: true,
    zh: '怎么用这个页面',
    en: 'How to use this page',
    zhDesc: '三段大白话:平常怎么用、第一次怎么装、出问题了去哪查。下面还有一张错误码对照表,遇到大写英文码可以直接搜。',
    enDesc: 'Three short answers in plain words: how this page is used day to day, how a deployment is set up the first time, and where to look when something goes wrong — plus a searchable reference for the all-caps error codes.',
    endpoint: '',
    noEndpointBadge: true,
  },
]

interface StockPreparationRailItemView {
  key: string
  zh: string
  en: string
}

interface StockPreparationRailGroupView {
  group: string
  zh: string
  en: string
  items: StockPreparationRailItemView[]
  advanced: StockPreparationRailItemView[]
}

/**
 * The three GROUP HEADINGS (设计稿 §2.2). They live here rather than in the manifest for the same
 * reason the tab labels do: the manifest is the values-free structure both sides mirror, and a
 * bilingual UI string is neither structural nor something the server has an opinion about.
 */
const RAIL_GROUP_LABELS: Record<string, { zh: string; en: string }> = {
  work: { zh: '工作', en: 'Work' },
  deploy: { zh: '部署与接入', en: 'Deployment' },
  help: { zh: '帮助', en: 'Help' },
}

// O2 / R-11 — the tab strip IS a control surface, so it obeys the same rule as every other control:
// a tab whose panel would 403 on every action is not rendered. The six legacy MVP tabs are still
// platform-admin gated end to end, so only a platform admin sees them; a customer operator holding
// stock-prep:read sees exactly the confirmation queue this page was adopted for.
const visibleViews = computed(() => {
  // THE PRINCIPAL, NOT A PROBE. `workbenchAccess.ts` takes a `{ roles, permissions }` snapshot so its
  // literal, server-shaped ladder cannot be handed `useAuth().hasPermission`'s expanding one — see
  // that file's 「两侧同形,不吃通配」 header.
  const principal = auth.getAccessSnapshot()
  return views.filter((view) => {
    if (view.legacyMvp) return canUseLegacyMvpTabs(principal)
    if (view.workbenchAdminOnly) return canOpenStockPrepInstallView(principal)
    // S5b: the permission half AND the server's answer — see `membersOutcome`.
    if (view.membersPage) return canOpenStockPrepMembersPage(principal) && membersPageAvailable.value
    if (view.pullOnly) return canOpenStockPrepRefreshQueue(principal)
    // 项目查询 rides its OWN named predicate rather than the board's, even though the two are one
    // expression today: the rail manifest gates it on its own token, and a shell that consulted a
    // different predicate than the manifest names is precisely the drift F-09 exists to catch.
    if (view.key === 'project-query') return canOpenStockPrepProjectQuery(principal)
    if (view.operatorBoard) return canOpenStockPrepProjectBoard(principal)
    if (view.helpOnly) return canOpenStockPrepHelp(principal)
    return true
  })
})

/**
 * 拉取待确认's rail count (备料分批拉取第一期 step 4 PR-7, R-62 ④): the OPEN project's open holds, as the board (or the
 * holds page) last reported them — values-free. Shown ONLY to a PULL-tier viewer (「只显示本人能处理的计数」, design
 * §13); a floor operator sees the board's banner instead. Reset when the opened project changes.
 */
const currentRefresh = ref<StockPrepRefreshStanza | null>(null)

function onRefreshChanged(stanza: StockPrepRefreshStanza | null): void {
  if (!sessionCurrent()) return
  currentRefresh.value = stanza
}

const railCounts = computed<Record<string, number>>(() => {
  const counts: Record<string, number> = {}
  if (!canOpenStockPrepRefreshQueue(auth.getAccessSnapshot())) return counts
  const count = stockPrepRefreshRailCount(currentRefresh.value)
  if (count !== null) counts['refresh-queue'] = count
  return counts
})

/** The visible keys as plain strings — what the help card checks its links against. */
const visibleViewKeys = computed<string[]>(() => visibleViews.value.map((view) => view.key))

/**
 * THE RAIL, ASSEMBLED. Membership and order come from `STOCK_PREP_RAIL_GROUPS` (the manifest the
 * plugin module mirrors); the labels come from `views` above; the filtering is `visibleViews`, which
 * is the one place a permission is consulted. A key present in the manifest but absent from `views`
 * simply does not render — the manifest cannot conjure a tab, only place one — and the alignment of
 * the two lists is asserted in StockPreparationRail.spec.ts rather than defended at runtime.
 *
 * 项目备料 is listed only while a project is open: without one it renders the same page as 项目列表.
 * It stays in `visibleViews`, so links and jumps that name it keep working.
 */
const railGroups = computed<StockPreparationRailGroupView[]>(() => {
  const visible = visibleViews.value
  const byKey = new Map(visible.map((view) => [view.key as string, view]))
  const label = (key: string): StockPreparationRailItemView | null => {
    if (key === 'project-board' && selectedProjectNo.value.length === 0) return null
    const view = byKey.get(key)
    return view ? { key: view.key, zh: view.zh, en: view.en } : null
  }
  const isItem = (item: StockPreparationRailItemView | null): item is StockPreparationRailItemView => item !== null
  return STOCK_PREP_RAIL_GROUPS
    .map((group) => {
      const heading = RAIL_GROUP_LABELS[group.group]
      return {
        group: group.group,
        zh: heading?.zh ?? group.group,
        en: heading?.en ?? group.group,
        items: group.items.map((item) => label(item.key)).filter(isItem),
        advanced: (group.advanced ?? []).map((key) => label(key)).filter(isItem),
      }
    })
    .filter((group) => group.items.length > 0 || group.advanced.length > 0)
})

/**
 * `?projectNo=` HAS ALREADY ANSWERED "which view", for anyone whose rail carries 项目备料.
 *
 * Declared beside the landing rather than inside it because TWO things read it: the landing itself,
 * and the D2 hold below — an admin arriving on a shared project link has nothing to wait for, so
 * making them read 「正在确认这套部署装到哪一步…」 first would be a spinner in front of an answer we
 * already have.
 *
 * (`selectedProjectNo` is declared further down. A computed body runs on first ACCESS — during
 * render — by which time every ref in this setup has been initialised.)
 */
const deepLinkedProjectBoard = computed<boolean>(() => (
  selectedProjectNo.value.length > 0
  && visibleViews.value.some((view) => view.key === 'project-board')
))

// Only override the role-based landing. Explicit tabs, projects and reviews keep their own routes.
const defaultToProjectList = computed(() => prefersStockPrepHome()
  && !deepLinkedProjectBoard.value && !selectedProjectId.value && !stockReviewKey.value
  && visibleViews.value.some(view => view.key === 'home'))

const landingKey = computed<StockPreparationViewKey>(() => {
  const visible = visibleViews.value
  if (visible.length === 0) return views[0].key
  const principal = auth.getAccessSnapshot()
  // A PROJECT IN THE URL OUTRANKS EVERY LANDING RULE, D2 included.
  //
  // §2.3 makes `?projectNo=` the 首页 ⇄ 工作区 state bit and says in so many words that a reload, a
  // shared link and the back button all reopen the same project. P1-1's first cut broke that in the
  // one place it is used most: a floor operator's landing became `home`, and the `home` branch below
  // deliberately passes an EMPTY project number — so `/stock-prep?projectNo=…` painted the task list
  // and dropped the number off the screen while leaving it in the address bar, the exact
  // URL-disagrees-with-page state `handleProjectNoSelect` warns about a hundred lines down.
  //
  // Read here rather than in `stockPrepLandingKey`: the ruling that predicate mirrors is about who
  // the principal IS, and this is about what the link asked for. Folded through `visible` like every
  // other branch, so it can never name a tab this principal cannot open — a `stock-prep:read` queue
  // watcher with a number in their URL still lands on the queue, because 项目备料 is not theirs.
  //
  if (deepLinkedProjectBoard.value) return 'project-board'
  if (defaultToProjectList.value) return 'home'
  // D2=A. The whole decision is one call into workbenchAccess.ts, which is what lets the ruling be
  // asserted against the predicate and against the DOM without either restating the other.
  const preferred = stockPrepLandingKey(principal, deploymentReady.value)
  if (visible.some((view) => view.key === preferred)) return preferred as StockPreparationViewKey
  // FOLDED THROUGH `visibleViews`, always. A landing the principal cannot see would render an empty
  // page; the fallbacks below are the pre-P1 order, unchanged.
  if (landsOnStockPrepProjectBoard(principal) && visible.some((view) => view.key === 'project-board')) {
    return 'project-board'
  }
  const queue = visible.find((view) => view.key === 'confirmation-queue')
  return queue ? queue.key : visible[0].key
})

// ---------------------------------------------------------------------------
// D2=A — 「装完没有」, read ONCE, from the route that already answers it
// ---------------------------------------------------------------------------
//
// THE SOURCE IS THE EXISTING READ-TIER PREFLIGHT. `GET .../deployment/preflight` already answers
// `ready` and `blockerCount`, the install page already reads it, and D2's condition is written in
// exactly those two fields. No new endpoint, no new gate, no new shape — the shell just asks the
// same question one screen earlier so it can decide where to put the reader.
//
// THREE VALUES, AND THE THIRD IS THE POINT:
//   true   installed        -> 记录与排查
//   false  not installed    -> 开始使用
//   null   could not read   -> 开始使用
// A refusal, a 500 and an offline browser all land on `null`, and `null` goes to the wizard.
// 「看不到」 must never be rendered as 「装完了」: sending an admin to a health page for a deployment
// nobody could read would be telling them a story we do not have.
const deploymentReady = ref<boolean | null>(null)
/** True only while the ONE read is in flight, and only for a principal whose landing depends on it. */
const deploymentPending = ref(false)

/**
 * Hold the panel — not the rail — until the landing is decided. Rendering 开始使用 and jumping to
 * 记录与排查 one round-trip later would move the page under the reader on every load of an installed
 * deployment. The rail is up the whole time, so the wait costs navigation nothing; and it is bounded
 * by a request that always settles, in a `finally`.
 *
 * `activeKey` short-circuits it: the moment the reader picks a tab themselves, there is nothing left
 * to decide and the panel renders immediately even if the read is still out.
 */
const landingPending = computed<boolean>(() => (
  activeKey.value === null && deploymentPending.value && !deepLinkedProjectBoard.value
))

async function readDeploymentPosture(): Promise<void> {
  // NOTHING LEFT TO DECIDE, NOTHING READ. A `?tab=` deep link has already fixed the panel, so the
  // landing this read exists to choose is never consulted — and the two panels it would send an
  // admin to (开始使用 / 数据来源与体检) read the same preflight for themselves anyway.
  if (activeKey.value !== null) return
  // ...AND NEITHER HAS A `?projectNo=` DEEP LINK ALREADY ANSWERED IT. `landingKey` gives the URL's
  // project number precedence over D2, so for those arrivals the posture this read exists to choose
  // is never consulted — and the tab it opens (项目备料页) reads nothing from the preflight. Placed
  // AFTER the `activeKey` short-circuit and read as a value (never at setup time) because
  // `deepLinkedProjectBoard` is declared further up as a computed over `selectedProjectNo`.
  if (deepLinkedProjectBoard.value || defaultToProjectList.value) return
  const principal = auth.getAccessSnapshot()
  // Only the tier whose landing depends on it pays for it. An operator's landing (今天要处理) and a
  // queue watcher's (确认队列) are decided from permissions alone, so they issue nothing.
  if (!canOpenStockPrepInstallView(principal)) return
  deploymentPending.value = true
  try {
    const preflight = await readStockPreparationPreflight(scope)
    deploymentReady.value = preflight.ready === true && preflight.blockerCount === 0
  } catch {
    // Values-free and SILENT (G3): this is a preload nobody asked for, so its failure degrades the
    // landing rather than producing a banner. `null` is already the honest answer.
    deploymentReady.value = null
  } finally {
    deploymentPending.value = false
  }
}

// ---------------------------------------------------------------------------
// S5b (R-39) — 成员与权限: is the page there at all?
// ---------------------------------------------------------------------------
//
// ONE READ, for the workbench-admin tier only, and its answer is the whole decision: the server's
// members read answers 200 (switch on, caller admitted by the host port — platform admin or the
// stock-prep delegated admin) or 403 ROLE_DELEGATION_SCOPE_REQUIRED (the delegated admin nobody has
// scoped yet — the page then shows only that notice); everything else (404 switch-off, 403 not the
// delegated admin, a network failure) leaves the item hidden. Nobody below the tier issues it.
// `null` while unknown — hidden, so a switch-off deployment never flashes the item.
const membersOutcome = ref<StockPrepMembersReadOutcome | null>(null)
const membersPageAvailable = computed<boolean>(() => (
  membersOutcome.value !== null && membersOutcome.value.kind !== 'disabled'
))

async function readMembersPosture(): Promise<void> {
  if (!canOpenStockPrepMembersPage(auth.getAccessSnapshot())) return
  try {
    membersOutcome.value = await readStockPrepMembers()
  } catch {
    // Values-free and silent, like the D2 preload: an unreadable page is a hidden page.
    membersOutcome.value = null
  }
}

function handleMembersOutcome(next: StockPrepMembersReadOutcome): void {
  membersOutcome.value = next
}

// `null` means "the operator has not chosen a tab yet", which is what lets the landing above stay
// reactive; once they click, activeKey holds their choice. It can never name a hidden tab: without
// this fold an operator arriving on a stale/deep-linked legacy key would render a panel of controls
// that all 403 — the exact "visible but not actionable" failure, reintroduced through the back door.
const activeKey = ref<StockPreparationViewKey | null>(null)

/**
 * D3 (hardening wave, 2026-09-08) — 无项目号时两入口收敛.
 *
 * `home` and `project-board` are the SAME component with the project number withheld or not (§2.3) —
 * naming 项目备料 (`?tab=project-board`, 开始使用's button) while `selectedProjectNo` is still empty
 * renders EXACTLY what 项目列表 would, and the rail has no 项目备料 item to highlight at that point.
 *
 * This folds the effective key, not the raw choice: `activeKey.value` still remembers
 * `'project-board'` was asked for (so a project opened moments later from 项目列表's own picker still
 * reads as "the reader is on the board", not as a second navigation), but `activeView` below renders
 * `home`'s label/description and the rail highlights `home` for as long as no number is open.
 *
 * `?projectNo=` still outranks everything here, exactly as it always has: `deepLinkedProjectBoard`
 * above is what makes `landingKey` resolve to `project-board` in the first place when a link carries a
 * number, and `selectedProjectNo` is non-empty for the whole of that visit — so this fold's own guard
 * (`selectedProjectNo.value.length === 0`) never engages for a deep-linked project, and behaviour there
 * is byte-identical to before this wave.
 */
function foldEmptyProjectBoardToHome(
  key: StockPreparationViewKey,
  visible: StockPreparationViewTab[],
): StockPreparationViewKey {
  if (key !== 'project-board') return key
  if (selectedProjectNo.value.length > 0) return key
  return visible.some((view) => view.key === 'home') ? 'home' : key
}

const activeView = computed(() => {
  const visible = visibleViews.value
  if (visible.length === 0) return null
  const chosen = activeKey.value
  if (chosen) {
    const folded = foldEmptyProjectBoardToHome(chosen, visible)
    const hit = visible.find((view) => view.key === folded)
    if (hit) return hit
  }
  return visible.find((view) => view.key === landingKey.value) ?? visible[0]
})
// The key the PANEL actually renders. Every panel branch below keys off this, never off the raw
// activeKey ref — otherwise a hidden legacy key would title the panel "Confirmation Queue" while
// mounting the admin-only dashboard beneath it.
const effectiveKey = computed<StockPreparationViewKey | null>(() => activeView.value?.key ?? null)
const operatorPanel = computed(() => effectiveKey.value === 'home' || effectiveKey.value === 'project-board'
  || effectiveKey.value === 'material-rules' || effectiveKey.value === 'confirmation-queue'
  || effectiveKey.value === 'refresh-queue' || Boolean(activeView.value?.ownHeading))

// Shared project context (view 1 → view 2). The shell is the single owner of the selected
// projectId: view 1 emits it (row action), view 2 receives it as a prop, and the `?projectId=`
// route query seeds/mirrors it so a reload or shared link keeps the same project scope. The
// projectId is an internal MetaSheet handle — kept in state/URL, never rendered (values-free).
const route = useRoute()
if (route.matched?.length && inject(matchedRouteKey, null)?.value) {
  onBeforeRouteLeave(mayLeaveRules)
  // Back, Forward or the top link can name another project on this same route. The shell's own replaces never do:
  // they carry the number already selected.
  onBeforeRouteUpdate((to) => {
    if (!sessionCurrent() || (effectiveKey.value !== 'home' && effectiveKey.value !== 'project-board')) return true
    const review = typeof to.query.bomReview === 'string' && to.query.bomReview !== ''
    const no = typeof to.query.projectNo === 'string' ? to.query.projectNo.trim() : ''
    if (review ? stockReviewKey.value !== '' : no === selectedProjectNo.value.trim()) return true
    if (!mayLeaveRules()) return false
    if (!review) applyProjectNo(no)
    return true
  })
}
const router = useRouter()
const stockReviewKey = computed(() => typeof route.query?.bomReview === 'string' ? route.query.bomReview : '')

/**
 * 项目查询's OWN four URL state bits (P2-1) — the shell's half of that contract.
 *
 * The panel writes `?tab=project-query&q=&status=&source=&sel=` itself (see its own header for why it
 * mirrors `?tab=` when nothing else on this page does). What it cannot do is clean up after itself:
 * by the time the reader has clicked another rail item the panel is unmounted, and an unmount-time
 * `router.replace` would race the shell's own. So the SHELL drops the five keys the moment the active
 * key stops being `project-query` — otherwise a reader who filters, then opens 确认队列, then reloads
 * is thrown back into a query panel they had already left, with filters they had already finished
 * with. That is the same class of URL-disagrees-with-page state `handleProjectNoSelect` warns about.
 *
 * EVERY GUARD HERE IS 「are those keys actually present」, never 「which tab is it」 alone: with none of
 * them in the query this is a pure no-op that issues NO `router.replace` at all, which is what keeps
 * the shell's existing replace-call contract (the project-number specs read `replace.mock.calls[0]`)
 * byte-identical for every route that never visits this panel.
 *
 * `tab` IS ONE OF THOSE KEYS, and it has to be. The panel writes `tab=project-query` on every state
 * write while a DEFAULT value deletes its own key, so 「筛一下、再筛回全部」 leaves a URL carrying
 * `?tab=project-query` and nothing else. A staleness test that looked only at the four filter keys
 * called that clean, issued no replace, and let the tab bit outlive the visit — so the next reload
 * threw the reader back into a panel they had already left. That is the exact failure this block was
 * written to prevent, reached by two clicks. (No route outside this panel can carry the value: the
 * shell never writes `?tab=` itself.)
 */
const PROJECT_QUERY_STATE_KEYS = ['q', 'status', 'source', 'sel'] as const

/**
 * True when the URL still carries 项目查询's state while the panel is no longer the active one.
 *
 * Keyed off `effectiveKey`, never off the raw `activeKey` ref — the same rule every panel branch
 * above follows. `tabFromQuery()` accepts a key by NAME, without asking whether this principal may
 * see it, so a reader who cannot open 项目查询 can still arrive with `activeKey === 'project-query'`
 * while `activeView` folds them back to their landing. Reading `activeKey` here would call that
 * reader's panel "active", keep five keys belonging to a screen they never saw, and carry them
 * forward through every later replace.
 */
function hasStaleProjectQueryState(): boolean {
  if (effectiveKey.value === 'project-query') return false
  if (route.query?.tab === 'material-rules' && effectiveKey.value !== 'material-rules') return true
  if (route.query?.tab === 'project-query') return true
  return PROJECT_QUERY_STATE_KEYS.some((key) => route.query?.[key] !== undefined)
}

/**
 * `{ ...route.query }` for every replace this shell makes, minus 项目查询's bits when that panel is
 * not the active one. Every existing call site spread `route.query` directly; routing them through
 * this is what stops one of them from faithfully carrying a stale `sel=` forward into a URL that has
 * nothing to do with it.
 */
function shellQueryBase(): LocationQueryRaw {
  const query: LocationQueryRaw = { ...route.query }
  delete query.bomReview
  if (effectiveKey.value === 'material-rules') query.tab = 'material-rules'
  else if (query.tab === 'material-rules') delete query.tab
  if (effectiveKey.value === 'project-query') return query
  for (const key of PROJECT_QUERY_STATE_KEYS) delete query[key]
  if (query.tab === 'project-query') delete query.tab
  return query
}

/** Drop them on their own, for the paths that make no other replace. No-op when there is nothing to drop. */
function dropStaleProjectQueryState(): void {
  if (!hasStaleProjectQueryState()) return
  void router.replace({ query: shellQueryBase() })
}

/**
 * `?tab=` — the deep link into one rail item.
 *
 * SEEDED SYNCHRONOUSLY, during setup, so a shared link paints its destination on the FIRST frame
 * rather than painting the landing and then swapping. It is read through `views` (not through a
 * literal list), so EVERY key is accepted — the four new ones and every old one, `project-board` and
 * the remaining legacy keys included. An unknown value (a retired key among them) is ignored rather than treated as an error: a
 * stale link should land somewhere sensible, and `activeView` folds any key this principal cannot
 * see back to their landing anyway.
 *
 * IT IS NOT MIRRORED BACK. Switching tabs does not write `?tab=` into the URL, deliberately: the
 * shell's `router.replace` calls are part of its contract with the project-number specs (which read
 * `replace.mock.calls[0]`), and a landing-time replace would insert a call ahead of every one of
 * them. Deep links in, no URL churn out — see the PR body's 「没做/偏离」.
 *
 * The shell keeps the rules tab with its project number. 项目查询 writes `tab=project-query`
 * itself, because its four filter keys are worthless in a URL that reopens on somebody else's
 * landing tab. It is the WRITER; the shell is the CLEANER (`hasStaleProjectQueryState` /
 * `shellQueryBase` above), so no unmount-time replace from the panel can race one of the shell's.
 * Any future panel that mirrors its own `?tab=` inherits both halves of that deal.
 */
function tabFromQuery(): StockPreparationViewKey | null {
  const raw = route.query?.tab
  const value = Array.isArray(raw) ? raw[0] : raw
  if (typeof value !== 'string' || value.length === 0) return null
  const hit = views.find((view) => view.key === value)
  return hit ? hit.key : null
}

function projectIdFromQuery(): string | undefined {
  const raw = route.query?.projectId
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

const selectedProjectId = ref<string | undefined>(projectIdFromQuery())

/**
 * 项目备料页's shared context. Deliberately a SECOND ref rather than a reuse of `selectedProjectId`:
 * that one holds the internal MetaSheet handle the values-free surfaces trade in, this one holds the
 * customer's own PROJECT NUMBER, and conflating a handle with a business value is exactly the
 * confusion the values-free posture exists to prevent. The number is mirrored into `?projectNo=` so a
 * reload or a shared link reopens the same project.
 */
function projectNoFromQuery(): string {
  const raw = route.query?.projectNo
  if (tabFromQuery() === 'material-rules' && Array.isArray(raw)) return ''
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' && value.length > 0 ? value : ''
}

const selectedProjectNo = ref<string>(projectNoFromQuery())

// PR-7 (R-62 ④): the rail count is the OPEN project's — a different project starts from nothing until its board or
// holds page reports.
watch(selectedProjectNo, () => {
  currentRefresh.value = null
})

// The `?tab=` seed, applied now that `route` exists. Synchronous — before the first render — so a
// deep link never paints the landing first.
activeKey.value = tabFromQuery()

const projectBoard = ref<InstanceType<typeof StockPreparationProjectBoardView> | null>(null)
const headingNo = computed(() => {
  if (expired.value || landingPending.value || stockReviewKey.value) return ''
  if (!visibleViews.value.some(view => view.key === 'project-board')) return ''
  const tab = effectiveKey.value
  return tab === 'project-board' || tab === 'refresh-queue' || tab === 'confirmation-queue' || tab === 'material-rules'
    ? selectedProjectNo.value.trim()
    : ''
})
// A queue replaces the board component. Carry across its verified label only while the
// same project remains selected and accessible. A direct link cannot supply its own name.
const headingName = ref('')
watch([headingNo, projectBoard, () => projectBoard.value?.projectNameFor?.(headingNo.value)],
  ([no, source, name], [previousNo]) => {
    if (!no || no !== previousNo) headingName.value = ''
    if (no && source) headingName.value = name ?? ''
  }, { flush: 'sync' })

// D2's one read, fired during setup for the same reason: the landing hold is shortest when the
// request starts before the first paint rather than in `onMounted` after it.
if (sessionCurrent()) void readDeploymentPosture()
// S5b: the members page's existence read, fired alongside it (workbench-admin tier only).
if (sessionCurrent()) void readMembersPosture()

/**
 * P0-8's handle onto the mounted queue instance — the shell's only way to tell it "reload now" after
 * a successful admin action, since the shell (not the queue) owns the reconcile call. `null` whenever
 * the confirmation-queue tab is not the active panel; a v-else-if branch that has never rendered, or
 * has since unmounted, leaves this null and `handleAdminAction` below already guards on that.
 */
const confirmationQueueEl = ref<InstanceType<typeof StockPreparationConfirmationQueueView> | null>(null)

/** A rail click. The rail decides nothing — it names a key and this is what acts on it. */
function handleRailSelect(key: string): void {
  if (!sessionCurrent() || !visibleViewKeys.value.includes(key) || (key !== effectiveKey.value && !mayLeaveRules())) return
  if (key === 'material-rules') {
    const current = effectiveKey.value
    if (current === key) return
    // Opens the list of sheets. Only a project selected in the query view goes straight to its own rules.
    const no = current === 'project-query' ? projectQuery.value?.selection ?? '' : ''
    activeKey.value = key
    handleProjectNoSelect(no)
    return
  }
  if (stockReviewKey.value) void router.replace({ query: { ...shellQueryBase(), tab: key } })
  activeKey.value = key as StockPreparationViewKey
  // 项目列表 MEANS 「没有项目打开」, so picking it clears the state bit that says otherwise.
  // Without this the URL keeps `?projectNo=` while the panel shows the task list, and the next
  // reload (which now honours the number — see `deepLinkedProjectBoard`) would reopen the project
  // the reader just navigated away from. The board's own 「返回项目列表」 already goes through
  // `handleProjectNoSelect('')`; this puts the rail on the same path rather than a second one.
  if (key === 'home' && selectedProjectNo.value.length > 0) {
    // `handleProjectNoSelect` already rebuilds the query through `shellQueryBase()`, so letting it
    // make the ONE replace keeps this path at exactly one navigation, as it has always been.
    handleProjectNoSelect('')
    return
  }
  dropStaleProjectQueryState()
}

/** Select a project number on screen. Returns whether it changed; the URL is the caller's. */
function applyProjectNo(projectNo: string): boolean {
  // The board and snapshot picker do not supply a verified number-to-handle mapping.
  // On a new selection, drop the other context from both the shell and its reload URL.
  const changed = selectedProjectNo.value.trim() !== projectNo.trim()
  if (changed) selectedProjectId.value = undefined
  selectedProjectNo.value = projectNo
  // 项目列表 ⇄ 项目备料 FOLLOW THE NUMBER. The two rail items are one component switched by a prop
  // (see the panel branch), so opening a project from the home page has to move the RAIL as well —
  // otherwise the reader presses 「打开」 and the rail still highlights 项目列表 while the panel
  // shows a project. Compared against `effectiveKey` rather than `activeKey` because a reader who has
  // not clicked anything yet is on their LANDING, which is exactly the case this fires in most often.
  //
  // Only these two keys move. Every other caller (the queue's closure button, the dashboard, the
  // wizard) names its own destination through `handleNavigateStage` and is untouched by this.
  //
  // THE SECOND BRANCH READS `activeKey`, NOT `effectiveKey`, and that asymmetry is deliberate. By the
  // time it runs, `selectedProjectNo` is ALREADY empty (first line of this function), so D3's fold has
  // already turned `effectiveKey` into `'home'` — the branch could never fire against it, and the raw
  // `activeKey` would have been left saying `'project-board'` for ever. Nothing rendered differs
  // either way (every panel branch keys off `effectiveKey`), but a state ref that disagrees with the
  // screen is a trap for whoever reads it next, and a condition that cannot be true is worse.
  if (projectNo && effectiveKey.value === 'home') activeKey.value = 'project-board'
  else if (!projectNo && activeKey.value === 'project-board') activeKey.value = 'home'
  return changed
}

function handleProjectNoSelect(projectNo: string): void {
  if (!sessionCurrent()) return
  const changed = applyProjectNo(projectNo)
  // Replace, not push: opening a project is not a history step.
  //
  // AN EMPTY NUMBER REMOVES THE KEY rather than writing `?projectNo=`. This is the 返回项目列表
  // path (§2.3 makes `?projectNo=` the 首页 ⇄ 工作区 state bit), and a query that still carries an
  // empty value is not the same URL as one that carries none — reloading or sharing it would land
  // on a page whose own reading of "is a project open" disagreed with the shell's.
  const query = shellQueryBase()
  if (changed) delete query.projectId
  if (projectNo) {
    query.projectNo = projectNo
    // A tab left over from the incoming link would override the newly opened project on reload.
    if (effectiveKey.value === 'project-board' && query.tab !== 'project-board') delete query.tab
  } else delete query.projectNo
  void router.replace({ query })
}

function handleProjectSelect(projectId: string): void {
  if (!sessionCurrent()) return
  const changed = selectedProjectId.value !== projectId
  if (changed) selectedProjectNo.value = ''
  selectedProjectId.value = projectId
  // Jump straight into view 2 already scoped — no re-select there.
  activeKey.value = 'bom-snapshot-diff'
  // Mirror the handle into the query (replace: selecting is not a history step).
  const query = shellQueryBase()
  if (changed) delete query.projectNo
  query.projectId = projectId
  void router.replace({ query })
}

// H2: the stepper / recommend-action navigates by reusing this SAME activeKey ref — a satellite of
// the one tab-nav surface, never a second one. viewKey is a plain string at the stageOverview.ts
// boundary (STOCK_PREPARATION_STAGE_VIEW_KEY) to avoid a circular type import; every value it can
// hold is one of this file's own StockPreparationViewKey literals.
//
// Home queue shortcuts, project lookup and confirmation completion can name a project.
// Apply the tab and number together so the destination never reads the previous project.
//
// A key this principal cannot see is refused: `activeView` would fold it to their landing page.
function handleNavigateStage(viewKey: string, projectNo?: string): boolean {
  if (!sessionCurrent() || !visibleViewKeys.value.includes(viewKey)) return false
  if ((viewKey !== effectiveKey.value || (projectNo?.trim() && projectNo.trim() !== selectedProjectNo.value)) && !mayLeaveRules()) return false
  activeKey.value = viewKey as StockPreparationViewKey
  if (typeof projectNo === 'string' && projectNo.trim().length > 0) {
    // One replace, made by `handleProjectNoSelect` — whose query already comes from `shellQueryBase()`,
    // so 项目查询's bits are dropped in the SAME navigation rather than in a second one racing it.
    handleProjectNoSelect(projectNo.trim())
  } else if (viewKey === 'home' && selectedProjectNo.value.length > 0) {
    // Same as picking 项目列表 in the menu: the list means no project is open.
    handleProjectNoSelect('')
  } else dropStaleProjectQueryState()
  return true
}

const batchHistoryProjectNo = ref<string | null>(null)
watch([effectiveKey, selectedProjectNo, expired], ([tab, projectNo, sessionExpired]) => {
  if (tab !== 'project-board' || projectNo !== batchHistoryProjectNo.value || sessionExpired) batchHistoryProjectNo.value = null
}, { flush: 'sync' })

function openDispatchedHistory(projectNo: string): void {
  if (!projectNo || effectiveKey.value !== 'refresh-queue' || selectedProjectNo.value !== projectNo
    || !canOpenStockPrepRefreshQueue(auth.getAccessSnapshot())) return
  if (handleNavigateStage('project-board', projectNo)) batchHistoryProjectNo.value = projectNo
}

/**
 * 项目接入's 「到多维表」 HANDLE, for the ONE tab that had none.
 *
 * WHAT WAS WRONG. This shell used to route that button to the multitable HOME unconditionally,
 * because 「the sheetId is a physical handle the values-free read surfaces never hand to the
 * browser」. That was true of the reads this tab makes, and it is no longer true of the operator
 * directory: it returns the same tenant-gated `{ sheetId, viewId }` 项目备料页 has always returned.
 * So the operator who just imported a BOM lands in their own 备料主表 instead of a table chooser.
 *
 * ONE READ PER SHELL MOUNT, AND ONLY ON THIS TAB. The handle rides `?includePullTargets=1`, whose
 * scan the owner ruled may not be charged on every open, so it is fetched lazily when this tab is
 * first shown and never again — through the SAME 5-second throttle 今天要处理 uses, so a shell that
 * opened the home page a moment ago pays nothing at all here.
 *
 * A FAILED READ IS 「no handle」, NOT AN ERROR ON SCREEN. The buttons then behave exactly as they
 * did before this pass: they open the multitable workbench.
 */
const workspaceFillTarget = ref<StockPreparationFillTarget | null>(null)
let workspaceFillTargetRequested = false
let workspaceFillTargetGeneration = 0

// Do not carry project identifiers or a selection into the next session, even on a reload.
watch(expired, closed => {
  if (!closed) return
  closeHelp()
  workspaceFillTargetGeneration++
  workspaceFillTarget.value = null
  selectedProjectNo.value = ''
  selectedProjectId.value = undefined
  currentRefresh.value = null
  const query: LocationQueryRaw = { ...route.query }
  for (const key of [...PROJECT_QUERY_STATE_KEYS, 'tab', 'bomReview', 'projectNo', 'projectId']) delete query[key]
  void router.replace({ query })
}, { immediate: true, flush: 'sync' })

function restartWorkspace(): void {
  window.location.replace(router.resolve({ path: route.path }).href)
}

function onProjectDeleted(): void {
  activeKey.value = 'home'
}

const stopProjectDelete = onStockPrepProjectDeleteCommitted((commit) => {
  if (commit.scope.tenantId !== scope.tenantId) return
  workspaceFillTargetGeneration += 1
  workspaceFillTargetRequested = false
  workspaceFillTarget.value = null
  if (selectedProjectNo.value !== commit.projectNo) {
    if (effectiveKey.value === 'project-workspace') void loadWorkspaceFillTarget()
    return
  }
  currentRefresh.value = null
  if (effectiveKey.value !== 'project-board') {
    onProjectDeleted()
    handleProjectNoSelect('')
  }
})
onBeforeUnmount(stopProjectDelete)

async function loadWorkspaceFillTarget(): Promise<void> {
  if (!sessionCurrent() || workspaceFillTargetRequested) return
  workspaceFillTargetRequested = true
  const mine = ++workspaceFillTargetGeneration
  try {
    const directory = await readStockPreparationOperatorHomeDirectory(scope)
    if (mine !== workspaceFillTargetGeneration || !sessionCurrent() || directory.tenantId !== scope.tenantId) return
    const target = directory.fillTarget
    workspaceFillTarget.value = target
      && typeof target.sheetId === 'string' && target.sheetId.length > 0
      && typeof target.viewId === 'string' && target.viewId.length > 0
      ? target
      : null
  } catch {
    if (mine === workspaceFillTargetGeneration) workspaceFillTarget.value = null
  }
}

watch(effectiveKey, (key) => {
  if (key === 'project-workspace') void loadWorkspaceFillTarget()
}, { immediate: true })

/**
 * 项目备料页's 「到多维表填写这个项目」 — AND, since this pass, every other 到多维表 button on this
 * workbench: 今天要处理's own entry and 项目工作台's panels all arrive here, because they all now have
 * a handle to route from. The board read returns `{ sheetId, viewId }`, and only when the server has
 * proved that sheet exists and belongs to the caller's own tenant; the operator directory returns the
 * same object from the same gate for the surfaces that have no board read.
 *
 * WHAT THIS LINK DOES NOT CLAIM. It is not permission-checked here and cannot be: the plugin has no
 * user-aware multitable ACL seam, so it can say the sheet exists and nothing about who may open it.
 * MULTITABLE ENFORCES ACCESS ON LANDING. An operator without access lands on multitable's own
 * refusal, which is the right place for that answer to come from.
 *
 * No `?filter=` is composed. A transient per-project filter would need a non-persisting overlay in
 * the multitable view model that does not exist today — see the PR body — and inventing a query
 * param the workbench ignores would be a link that quietly lies about what it does.
 *
 * NO HANDLE STILL GOES SOMEWHERE. `null` (or a malformed handle) falls back to the plain multitable
 * route — the exact destination `handleOpenMultitable` above uses for the legacy tab. The board's
 * composed sync panel renders its own 「到多维表看数据」 off the run verdict, which knows nothing
 * about deep-link handles, so without this fallback that button was a silent no-op on this tab.
 */
function handleOpenFillTarget(target: { sheetId: string; viewId: string; yidaSettings?: true } | null): void {
  if (!sessionCurrent()) return
  if (!target || !target.sheetId || !target.viewId) {
    void router.push({ path: '/multitable' })
    return
  }
  void router.push({
    ...(target.yidaSettings === true ? { query: { stockPrepYida: 'settings' } } : {}),
    path: `/multitable/${encodeURIComponent(target.sheetId)}/${encodeURIComponent(target.viewId)}`,
  })
}

// This receipt belongs to the puller's current project. Never fall back to the shared table.
function openDispatchedTodo(projectNo: string, target: StockPreparationFillTarget, recordId?: string): void {
  if (!sessionCurrent() || effectiveKey.value !== 'refresh-queue' || selectedProjectNo.value !== projectNo
    || !canOpenStockPrepRefreshQueue(auth.getAccessSnapshot()) || !target.sheetId || !target.viewId) return
  if (recordId) {
    void router.push({
      name: AppRouteNames.MULTITABLE,
      params: { sheetId: target.sheetId, viewId: target.viewId },
      query: { recordId },
    })
    return
  }
  handleOpenFillTarget(target)
}

// ---------------------------------------------------------------------------
// 确认队列's two platform-admin buttons — THE WIRING
// ---------------------------------------------------------------------------
//
// WHAT WAS BROKEN. `StockPreparationConfirmationQueueView` renders 建立确认账本 and 重新扫描待确认的事
// behind the PLATFORM_ADMIN_GATE and emitted `admin-action` for both. This shell — the component's
// only mount point — declared no listener, so both clicks were swallowed: no request, no error, no
// notice. A control that is visible, enabled and inert is worse than an absent one, because the
// admin who presses it believes the ensure ran.
//
// WHAT THIS DOES NOT CHANGE. The buttons' VISIBILITY is untouched: it stays on
// `STOCK_PREP_WORKBENCH_CAPABILITIES`' PLATFORM_ADMIN_GATE, evaluated inside the queue component, so
// an operator still never sees either. This adds the calls behind them and nothing else.
//
// WHICH CLIENTS. Both already existed and neither is re-implemented here:
//   * ensure    -> `createStockPreparationInstallApi(scope).ensureConfirmationLedger()`, the same
//                  idempotent POST the install tab's run drives (body strictly empty: the staging
//                  project is auth-derived, and a request projectId would be a steering vector).
//   * reconcile -> `createStockPreparationProjectSyncApi(scope).reconcile(projectNo)`, the same call
//                  step 2 of 从PLM拉取 makes, on the same frozen pull-bom action id.
//
// VALUES-FREE. The notice is one of three fixed sentences (plainLanguage's admin-action table) or the
// error table's sentence for a clamped code; a returned count, a project number or a part number
// never reaches it. The raw code is rendered beside the sentence, in the same shape the queue's own
// error line uses, because that token is what a person quotes when they ask for help.
//
// WHICH FAILURES CARRY A CODE, stated exactly rather than generously: the reconcile client throws an
// error that carries the server's `code`, so a refusal renders its own sentence plus that token. The
// INSTALL client's error type (`StockPreparationInstallCallError`) carries a status and nothing else
// by design, so an ensure failure renders the error table's generic sentence with NO token beside it.
// That is the honest rendering of what the client actually knows — not a gap to paper over here.
const adminActionNotice = ref<StockPrepPlainText | null>(null)
/** Non-null ONLY on a failure — it is the code shown beside the sentence, never a success marker. */
const adminActionErrorCode = ref<string | null>(null)
/** Guards a double-press from queueing a second identical run while the first is still in flight. */
const adminActionBusy = ref(false)

/** Identifier-shaped codes only: a server message must never reach the screen through this field. */
const ADMIN_ACTION_ERROR_CODE = /^[A-Z0-9_]{1,80}$/

function adminActionCodeOf(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && ADMIN_ACTION_ERROR_CODE.test(code) ? code : null
}

async function handleAdminAction(action: 'ensure' | 'reconcile', projectNo: string): Promise<void> {
  if (adminActionBusy.value) return
  const trimmed = typeof projectNo === 'string' ? projectNo.trim() : ''
  // reconcile is scoped to ONE project server-side. Saying so here beats sending a request that can
  // only come back as a shapeless 400.
  if (action === 'reconcile' && trimmed.length === 0) {
    adminActionErrorCode.value = null
    adminActionNotice.value = stockPrepAdminActionPlain('PROJECT_NO_REQUIRED')
    return
  }
  adminActionBusy.value = true
  adminActionNotice.value = null
  adminActionErrorCode.value = null
  try {
    if (action === 'ensure') {
      await createStockPreparationInstallApi(scope).ensureConfirmationLedger()
      adminActionNotice.value = stockPrepAdminActionPlain('ENSURE_OK')
      // P0-8's other half. The one fact this changes on the queue's screen is `ledgerReady`, and that
      // arrives in the DIRECTORY payload — so the DIRECTORY is what has to be re-read. Reloading the
      // queue instead would change nothing: the `ledger_missing` empty state (and its 去装 button)
      // would stay put until a manual refresh, which is the dead end this wave exists to close, back
      // one action later. The queue list itself is deliberately NOT re-read here — 建账本 needs no
      // project number, and firing a queue read without one is a request that can only 400.
      void confirmationQueueEl.value?.loadDirectory?.()
    } else {
      await createStockPreparationProjectSyncApi(scope).reconcile(trimmed)
      adminActionNotice.value = stockPrepAdminActionPlain('RECONCILE_OK')
      // P0-8: action → result → AUTO-RELOAD. A successful reconcile rescans the confirmation ledger
      // server-side, so the queue this admin is looking at is now stale the instant this resolves —
      // reload it on their behalf rather than leaving a "these numbers may be old" gap the old copy
      // used to paper over with "click refresh again". `?.` because the queue tab may have been
      // navigated away from while this request was in flight; a reload aimed at an unmounted instance
      // is simply skipped, never an error.
      void confirmationQueueEl.value?.loadQueue?.()
    }
  } catch (error) {
    const code = adminActionCodeOf(error)
    adminActionErrorCode.value = code
    // `stockPrepErrorPlain` falls back to its own generic for an unknown/absent code, so there is no
    // state in which the notice renders empty after a failure.
    adminActionNotice.value = stockPrepErrorPlain(code ?? '')
  } finally {
    adminActionBusy.value = false
  }
}

// The notice answers ONE press on ONE tab, so it dies with that tab. Without this it survives every
// later navigation: an admin who pressed 建账本 would carry "确认账本已经就位" onto the install page,
// the dashboard and every legacy tab until the page was reloaded — a stale sentence about a screen
// the reader is no longer on.
watch(effectiveKey, () => {
  adminActionNotice.value = null
  adminActionErrorCode.value = null
})

/** What the panel's endpoint badge claims. One expression, so no tab can claim the wrong shape. */
function badgeLabel(view: StockPreparationViewTab): string {
  if (view.provisioning) return bi('读清单 + 幂等建表(管理员)', 'manifest read + idempotent ensure (admin)')
  if (view.confirmWrites) return bi('只读 + 人工确认', 'readonly + human confirm')
  return `${bi('只读', 'readonly')} · GET`
}

/**
 * THE SAME FACT AS `badgeLabel`, said to the person who has to trust it rather than to the reviewer
 * who has to audit it. It is derived from the identical two flags, so the two can never disagree —
 * and the badge itself is still one click away in the disclosure beside this line, because "readonly
 * · GET" is what an implementer matches against the route table.
 */
function effectLabel(view: StockPreparationViewTab): string {
  if (view.key === 'home') {
    return bi(
      '查看项目不会修改数据。有权限的人员可以创建或刷新本系统的项目总览表。',
      'Browsing projects makes no changes. Authorized users can create or refresh the project overview in this system.',
    )
  }
  if (view.provisioning) {
    return bi(
      '这一页会读取安装清单;建表由平台管理员执行,重复运行不会重复建。',
      'This tab reads the install manifest. Creating tables is a platform administrator\'s action, and running it again creates nothing twice.',
    )
  }
  if (view.confirmWrites) {
    return bi(
      '这一页可以由您做确认。确认的结果只写进本系统自己的表,不会写到 ERP/K3。',
      'You can confirm things on this tab. What you confirm is written only into this system\'s own tables, never into ERP/K3.',
    )
  }
  return bi('这一页只看不改:不会改动任何数据。', 'This tab only looks: it changes no data.')
}
</script>

<style scoped>
.ms-page-shell.stock-prep { padding: 0; }

.stock-prep {
  --ms-text-1: #19283d;
  --ms-text-2: #596b82;
  --ms-text-3: var(--ms-text-2);
  --ms-color-primary: #245dce;
  --ms-border-light: #e3e9f1;
  --ms-bg-page: #f4f6fa;
  --ms-bg-card: #fff;
  --sp-selected: #edf4ff;
  --sp-accent: var(--ms-color-primary);
  box-sizing: border-box;
  /* .app-main is the flex space left after the wrapping application navigation. */
  min-height: 100%;
  font: 14px/1.55 system-ui, "Microsoft YaHei", sans-serif;
  background: var(--ms-bg-page);
  color: var(--ms-text-1);
}

@supports (color: light-dark(black, white)) {
  .stock-prep {
    color-scheme: light dark;
    --ms-text-1: light-dark(#19283d, #eaf0fa);
    --ms-text-2: light-dark(#596b82, #a9b9ce);
    --ms-border: light-dark(#d1d5db, #465671);
    --ms-border-light: light-dark(#e3e9f1, #313b4e);
    --ms-bg-page: light-dark(#f4f6fa, #111723);
    --ms-bg-card: light-dark(#fff, #181e29);
    --sp-selected: light-dark(#edf4ff, #22334e);
    --sp-accent: light-dark(#245dce, #8db8ff);
  }

  :global(.dark .stock-prep),
  :global([data-theme="dark"] .stock-prep) { color-scheme: dark; }
  :global([data-theme="light"] .stock-prep) { color-scheme: light; }
}

.stock-prep__header {
  background: var(--ms-bg-card);
  border-bottom: 1px solid var(--ms-border-light);
}

.stock-prep__bar,
.stock-prep__layout {
  box-sizing: border-box;
  width: 100%;
  max-width: 1440px;
  margin-inline: auto;
}

.stock-prep__bar {
  position: relative;
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 54px;
  padding: 9px clamp(14px, 2vw, 24px);
}

.stock-prep__brand {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
  font-size: 16px;
  font-weight: 680;
  letter-spacing: -.35px;
}

.stock-prep__brand span {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  border-radius: 7px;
  background: linear-gradient(145deg, #518bff, #1542b7);
  color: white;
  font-size: 16px;
  font-weight: 750;
}

.stock-prep__brand::after {
  content: '';
  height: 20px;
  margin-left: 8px;
  border-right: 1px solid var(--ms-border-light);
}

/* The full application already provides the brand immediately above this workspace. */
.app-nav ~ .app-main .stock-prep__brand {
  display: none;
}

.stock-prep__project {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
  overflow-wrap: anywhere;
}

.stock-prep__project span,
.stock-prep__project small {
  color: var(--ms-text-2);
}

.stock-prep__project strong { font-weight: 650; }
.stock-prep__project small { font-size: 12px; }
.stock-prep__bar > button {
  margin-left: auto;
  flex-shrink: 0;
}

@media (min-width: 641px) {
  .stock-prep__bar {
    min-height: 70px;
    gap: 16px;
    padding-inline: clamp(14px, 3.2vw, 34px);
  }
  .stock-prep__brand { font-size: 21px; gap: 10px; }
  .stock-prep__brand span { width: 34px; height: 34px; border-radius: 9px; font-size: 21px; }
  .stock-prep__brand::after { height: 26px; margin-left: 10px; }
  .stock-prep__project,
  .stock-prep__bar :deep(.sp-rail__trigger) { font-size: 17px; }
  .stock-prep__project small { font-size: 14px; }
  .stock-prep__bar > button { font-size: 15px; }

  .app-nav ~ .app-main .stock-prep__bar { min-height: 54px; }
}

.stock-prep__help-button {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  justify-content: center;
  min-height: 36px;
  min-width: 36px;
  padding: 6px 9px;
  border: 0;
  border-radius: var(--ms-radius-sm);
  background: transparent;
  color: var(--ms-text-2);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

.stock-prep__help-button:hover,
.stock-prep__help-button:focus-visible {
  background: var(--sp-selected);
  color: var(--sp-accent);
}

.stock-prep__help-button:focus-visible {
  outline: 2px solid var(--sp-accent);
}

.stock-prep__help-button svg {
  width: 18px;
  height: 18px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
}

.stock-prep__drawer {
  position: fixed;
  inset: 0 0 0 auto;
  box-sizing: border-box;
  width: min(400px, 100%);
  max-width: 100%;
  height: 100%;
  max-height: 100%;
  margin: 0;
  padding: 0 20px 24px;
  overflow: auto;
  overscroll-behavior: contain;
  overflow-wrap: anywhere;
  border: 0;
  border-left: 1px solid var(--ms-border-light);
  background: var(--ms-bg-card);
  color: var(--ms-text-2);
  font-size: 14px;
  line-height: 1.75;
}

.stock-prep__drawer::backdrop {
  background: rgb(16 31 55 / 28%);
}

.stock-prep__drawer-header {
  position: sticky;
  top: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 0;
  border-bottom: 1px solid var(--ms-border-light);
  background: var(--ms-bg-card);
}

.stock-prep__drawer h2,
.stock-prep__drawer h3 {
  margin: 0;
  color: var(--ms-text-1);
  font-size: 17px;
}

.stock-prep__drawer h3 {
  margin-top: 20px;
  font-size: 15px;
}

.stock-prep__drawer p {
  margin: 8px 0 0;
}

@media (max-width: 560px) {
  .stock-prep__drawer {
    inset: auto 0 0;
    width: 100%;
    height: auto;
    max-height: 82vh;
    max-height: 82dvh;
    padding: 0 16px calc(18px + env(safe-area-inset-bottom));
    border: 0;
    border-radius: 16px 16px 0 0;
  }
}

.stock-prep__layout {
  padding: 22px clamp(14px, 3.2vw, 34px) 24px;
}

@media (max-width: 640px) {
  .stock-prep__layout { padding: 16px 14px 24px; }
  .stock-prep__bar { flex-wrap: wrap; gap: 4px 8px; }
  .stock-prep__brand { font-size: 14px; gap: 6px; }
  .stock-prep__brand::after { margin-left: 4px; }
  .stock-prep__bar > button { padding-inline: 4px; }
  .stock-prep__project {
    order: 1;
    flex-basis: 100%;
    flex-wrap: wrap;
    gap: 2px 8px;
  }
  .stock-prep__project span { display: none; }
}

.stock-prep__content {
  min-width: 0;
}

.stock-prep__landing-pending {
  margin: 0;
  padding: var(--ms-space-4);
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  background: var(--ms-bg-card);
  color: var(--ms-text-3);
  font-size: 13px;
}

.stock-prep__help {
  display: flex;
  flex-direction: column;
  gap: var(--ms-space-4);
}

.stock-prep__help-notes {
  display: grid;
  gap: var(--ms-space-2);
  margin: var(--ms-space-3) 0;
  padding-left: 1.2em;
  line-height: 1.65;
}

.stock-prep__help-codes {
  padding-top: var(--ms-space-2);
  border-top: 1px solid var(--ms-border-light);
}

.stock-prep__drawer .stock-prep__help-codes {
  margin: var(--ms-space-4) 0;
  scroll-margin-top: 60px;
}

.stock-prep__panel:not(.stock-prep__panel--operator) {
  padding: var(--ms-space-4);
  border-radius: var(--ms-radius-md);
  background: var(--ms-bg-card);
}

.stock-prep__legacy {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ms-space-2) var(--ms-space-3);
  margin: 0 0 var(--ms-space-3);
  padding: var(--ms-space-2) var(--ms-space-3);
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  background: var(--ms-bg-page);
  color: var(--ms-text-2);
  font-size: 13px;
  line-height: 1.6;
}

.stock-prep__legacy p { margin: 0; }

.stock-prep__legacy button {
  padding: 5px var(--ms-space-3);
  border: 1px solid var(--ms-border-light);
  border-radius: 6px;
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
  font: inherit;
  cursor: pointer;
}

.stock-prep__legacy button:hover {
  color: var(--ms-color-primary);
  border-color: var(--ms-color-primary);
}

.stock-prep__panel-title {
  margin: 0 0 var(--ms-space-2);
  font-size: var(--ms-font-size-section-title);
  color: var(--ms-text-1);
}

.stock-prep__panel-desc {
  margin: 0 0 var(--ms-space-3);
  color: var(--ms-text-2);
  line-height: 1.6;
}

.stock-prep__panel-effect {
  margin: 0 0 var(--ms-space-3);
  color: var(--ms-text-2);
  font-size: 13px;
  line-height: 1.6;
}

.stock-prep__panel-endpoint code {
  font-size: 12px;
  color: var(--ms-text-2);
}

.stock-prep__badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--ms-bg-page);
  color: var(--ms-text-2);
  font-weight: var(--ms-font-weight-title);
}

.stock-prep__panel-pending {
  margin: 0;
  color: var(--ms-text-3);
  font-size: 13px;
}

.stock-prep__admin-notice {
  margin: var(--ms-space-3) 0 0;
  color: var(--ms-text-2);
  font-size: 13px;
  line-height: 1.6;
}

.stock-prep__admin-token {
  margin-left: var(--ms-space-2);
  font-size: 12px;
  color: var(--ms-text-3);
}
</style>
