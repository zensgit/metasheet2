<template>
  <div class="sp-board" data-testid="stock-prep-project-board" data-control="stock-prep-operator-project-board">
    <p v-if="showHome && projectDeleteSucceeded" class="sp-board__delete-success" role="status" data-testid="stock-prep-project-delete-success">
      {{ bi('项目及全部备料数据已删除。', 'The project and all its stock-preparation data were deleted.') }}
    </p>

    <div v-if="!showHome" class="sp-board__back">
      <button
        type="button"
        class="sp-board__back-button"
        data-testid="stock-prep-project-board-back-home"
        @click="goHome"
      >
        {{ bi('‹ 返回项目列表', '‹ Back to projects') }}
      </button>
      <button
        ref="switchProjectEl"
        type="button"
        class="sp-board__quiet"
        data-testid="stock-prep-project-board-switch"
        aria-controls="stock-prep-quick-open"
        :aria-expanded="quickOpen"
        @click="quickOpen ? closeQuickOpen() : focusProjectNoInput()"
      >{{ bi('切换项目', 'Switch project') }}</button>
    </div>

    <div v-if="!showHome" v-show="quickOpen" id="stock-prep-quick-open" class="sp-board__search" @keydown.esc="closeQuickOpen">
      <label class="sp-board__field">
        <span>{{ bi('项目号', 'Project number') }}</span>
        <input
          ref="projectNoInputEl"
          v-model="projectNoInput"
          type="text"
          list="stock-prep-board-directory-options"
          data-testid="stock-prep-project-board-input"
          :placeholder="bi('输入或选择项目号', 'Enter or select a project number')"
          @keydown.enter="onProjectNumberEnter"
        >
        <!-- D1=A: the union, not the directory alone. The home page's quick-open hint (#6088) says the
             list holds 「这台电脑最近开过的项目、平台登记的项目,以及备料表里已经有数据的项目」 — so it
             has to. A directory row is labelled by its own name; a row only this computer's memory
             knows is labelled with the home page's words for that half of the list, verbatim. The
             memory is written only when this page opens a project, so "opened" is literally true. -->
        <datalist id="stock-prep-board-directory-options" data-testid="stock-prep-project-board-datalist">
          <option
            v-for="project in directoryProjects"
            :key="project.projectId ?? project.projectNo ?? ''"
            :value="project.projectNo ?? ''"
          >{{ project.projectName ?? '' }}</option>
          <option
            v-for="entry in memoryOnlyProjectNos"
            :key="`memory:${entry}`"
            :value="entry"
          >{{ bi('这台电脑最近开过的项目', 'A project this computer recently opened') }}</option>
        </datalist>
      </label>
      <button
        type="button"
        class="sp-board__open"
        data-testid="stock-prep-project-board-open"
        :disabled="busy || refreshing || projectNoInput.trim().length === 0"
        @click="openProject"
      >
        {{ busy ? bi('正在打开…', 'Opening…') : bi('打开这个项目', 'Open this project') }}
      </button>
      <button type="button" class="sp-board__quiet" @click="closeQuickOpen">{{ bi('取消', 'Cancel') }}</button>
    </div>

    <h2 v-if="!showHome" ref="projectTitleEl" tabindex="-1" class="sp-board__title" :data-testid="board ? 'stock-prep-project-board-title' : undefined">
      <span class="sp-board__identity">
        <span>{{ board?.projectName || openedProjectNo }}</span>
        <span v-if="board?.projectName" class="sp-board__no">{{ board.projectNo }}</span>
      </span>
      <!-- P0-6: the workspace title's own posture badge — same word as the home card / the sync
           panel's own status line, one shared `stockPrepPosture` call. -->
      <span
        v-if="board" class="sp-board__posture"
        :class="`sp-board__posture--${syncPanelEl?.pullPhase === 'waiting' ? 'warning' : posture.tone}`"
        data-testid="stock-prep-project-board-posture"
      >{{ syncPanelEl?.pullPhase === 'waiting' ? bi('等待确认', 'Awaiting confirmation')
        : syncPanelEl?.pullPhase === 'checking' ? bi('正在查询 PLM', 'Checking PLM') : bi(posture.zh, posture.en) }}</span>
    </h2>

    <!-- P0-2 (§2.3 寄生): `?projectNo=` empty renders the task-oriented home page, right here inside
         the SAME `project-board` tab — zero tab-structure change, zero landing-page change. Once a
         project is opened (below, or from a home card) this gives way to the existing workspace,
         which renders exactly as it did before this pass. -->
    <StockPreparationOperatorHome
      v-if="showHome"
      ref="homePanelEl"
      :key="homeGeneration"
      :scope="scope"
      :directory="directory"
      :directory-loaded="directoryLoaded"
      :directory-error-code="directoryErrorCode"
      :memory="recentProjects"
      :can-pull="canRunPull"
      :pulling-project-no="pullingProjectNo"
      :pull-phase="syncPanelEl?.pullPhase"
      :pull-error="pullError"
      :pull-notice="pullNotice"
      :can-open-refresh-queue="canOpenRefreshQueue"
      :project-targets="projectTargetList"
      :counts-unread="projectTargetList === null"
      :can-refresh-overview="canRefreshOverview"
      :can-ensure-overview="canEnsureOverview"
      :target-api="projectTargetApi"
      :list-query="listQuery"
      @list-query-change="(query: StockPrepListQuery) => emit('list-query-change', query)"
      @navigate-stage="(viewKey: string, no: string) => emit('navigate-stage', viewKey, no)"
      @open-project="onHomeOpenProject"
      @open-project-settings="onHomeOpenProjectSettings"
      @open-project-in-queue="onHomeOpenProjectInQueue"
      @open-project-in-refresh="onHomeOpenProjectInRefresh"
      @pull-project="onHomePullProject"
      @open-multitable="onHomeOpenMultitable"
      @overview-refreshed="loadProjectTargetList"
      @overview-ensured="loadProjectTargetList"
    />

    <!-- The clamped enum code stays on screen — it is what a person quotes when they ask for help —
         subordinate to a sentence that says what actually happened.

         TWO THINGS THIS BANNER NOW GETS RIGHT.
         (1) READ-SHAPED COPY. This page writes nothing, so a failed board read must not say
             「这一步没有保存成功」 — that answers a question nobody asked and implies lost work that
             never existed. The board's own failures resolve through `stockPrepBoardErrorPlain`,
             which falls back to a READ generic. The two controls here that really do write or
             download (通知下一步, 导出) keep the write-shaped table, chosen per action rather than
             per page.
         (2) IT DOES NOT DOUBLE UP WITH THE EMPTY STATE. A 404 used to render this banner AND the
             empty state below, saying two different things about one fact. When the empty state is
             already explaining the miss, the banner stays out of the way. -->
    <!-- TWO LINES (P0-5 / I-21): 发生了什么 on the first, 该做什么(含找谁) on the second, plus the
         one payload a person can hand to us. This is the render point that matters most for the
         floor: `HANDOFF_NOT_CURRENT_HANDLER`'s second line 「看上面「轮到谁」…」 has nowhere else to
         appear, because handoff refusals surface here and nowhere else. -->
    <p v-if="visibleErrorCode" class="sp-board__error" data-testid="stock-prep-project-board-error">
      {{ bi(errorText.zh, errorText.en) }}
      <code class="sp-board__token">{{ visibleErrorCode }}</code>
      <span v-if="errorText.zhNext" class="sp-board__hint" data-testid="stock-prep-project-board-error-next">
        {{ bi(errorText.zhNext, errorText.enNext ?? '') }}
      </span>
      <button type="button" data-testid="stock-prep-project-board-error-copy" @click="copyError(visibleErrorCode)">
        {{ errorCopyLabel === 'copy' ? bi('复制这条报错', 'Copy this error') : bi('已复制', 'Copied') }}
      </button>
    </p>

    <!-- THREE-WAY EMPTY STATE, reused verbatim from #5445 rather than re-derived: it is the one
         place that can tell 「号码打错了」 from 「这台系统里还没有任何项目」 from 「表还没建好」. -->
    <p v-if="emptyPlain && !ledgerPending" class="sp-board__empty" data-testid="stock-prep-project-board-empty">
      {{ bi(emptyPlain.zh, emptyPlain.en) }}
      <span v-if="emptyPlain.zhNext" class="sp-board__empty-next">
        {{ bi(emptyPlain.zhNext, emptyPlain.enNext ?? '') }}
      </span>
    </p>

    <!-- P0-3 「下一步」条 — the workspace's ONE filled primary button (G1). §4.2's seven rules,
         evaluated by the pure `operatorNextStep` — this bar never invents its own priority order. -->
    <section
      v-if="nextStep && (nextStep.key !== 'clear' || handoffRefresh === 'idle')"
      class="sp-board__next-step"
      data-testid="stock-prep-project-board-next-step"
      :data-next-step="nextStep.key"
    >
      <div>
        <strong class="sp-board__next-step-label">{{ bi('下一步', 'Next step') }}</strong>
        <p class="sp-board__next-step-text">{{ bi(nextStep.zh, nextStep.en) }}</p>
        <p v-if="primaryOpensFillTarget" class="sp-board__fill-hint">
          {{ bi('填写前请核对表里的项目号。', 'Check the project number in the table before filling it in.') }}
        </p>
      </div>
      <button
        v-if="nextStep.action"
        type="button"
        class="sp-board__next-step-button"
        data-testid="stock-prep-project-board-next-step-action"
        data-primary-cta="stock-prep-project-board-next-step"
        :disabled="nextStep.action === 'notify-next' && busy"
        @click="onNextStepAction"
      >
        {{ bi(nextStep.actionZh, nextStep.actionEn) }}
      </button>
    </section>

    <section v-if="board" class="sp-board__actions" data-testid="stock-prep-project-board-actions">
      <!-- 从PLM拉取 lives ABOVE, outside `v-if="board"` — see the section that renders it. It is
           ONE instance either way: mounting a second copy here would give the operator two panels
           that disagree about which run is in flight. -->
      <div class="sp-board__buttons">
        <!-- 通知下一步 — the #5442 contract. ABSENT, not disabled, when the deployment has no
             handoff chain: a disabled button still tells the operator the capability exists here. -->
        <button
          v-if="handoff"
          type="button"
          class="sp-board__button"
          data-testid="stock-prep-project-board-notify-next"
          :disabled="busy || !notifyPressable"
          :title="notifyTitle"
          @click="notifyNext"
        >
          {{ notifyLabel }}
        </button>

        <!-- 导出Excel — the #5437 client, reused. Same route, same gate, same download trigger. -->
        <button
          type="button"
          class="sp-board__button"
          data-testid="stock-prep-project-board-export"
          :disabled="busy || !board.projectNo || board.pullProgressUnread"
          @click="exportMaterials()"
        >
          {{ bi('导出物料清单(Excel)', 'Export materials (Excel)') }}
        </button>
        <button
          type="button"
          class="sp-board__quiet"
          data-testid="stock-prep-project-board-reconciliation"
          :disabled="busy || !board.projectNo || board.pullProgressUnread"
          @click="exportMaterials('reconciliation')"
        >
          {{ bi('导出 BOM 对账明细', 'Export BOM reconciliation') }}
        </button>
      </div>

      <p v-if="handoffNotice || handoffRefresh === 'failed'" class="sp-board__notice" data-testid="stock-prep-project-board-handoff-notice" role="status">
        {{ handoffNotice }}
        <template v-if="handoffRefresh === 'failed'">
          {{ bi('最新交接状态暂时读不到。', 'The latest handoff status is temporarily unavailable.') }}
          <button type="button" class="sp-board__quiet" data-testid="stock-prep-project-board-handoff-retry" @click="refreshHandoff">
            {{ bi('重新读取交接状态', 'Reload handoff status') }}
          </button>
        </template>
      </p>
      <p v-if="exportEmptyNotice" class="sp-board__notice" data-testid="stock-prep-project-board-export-empty">
        {{ bi(
          '这个项目号下没有有效的物料行,已下载一份仅含表头的空白模板。',
          'This project number has no active material rows — an empty, headers-only template was downloaded.',
        ) }}
      </p>
    </section>

    <!-- ── 2'. 从PLM拉取, OUTSIDE the board ────────────────────────────────────────────────────────
         THE BUG THIS FIXES. The pull panel used to live inside `v-if="board"`, and the board 404s
         for a project number this tenant has no data for. So the ONE control that creates that data
         was reachable only after the data existed: an operator could never pull a NEW project from
         the page built for them to pull projects.

         The panel is now rendered whenever a project number has been opened, board or no board, and
         it is SEEDED with that number so nobody retypes it. Nothing about the tenant boundary moves:
         the board still answers a foreign tenant's project number with a 404 byte-identical to the
         one an unknown number gets (the server decides that, and its suite asserts it) — what
         changed is only what this tab renders around that refusal. -->
    <!-- 一个项目一张备料表 (S2, R-36) — THIS PROJECT'S SHEET, said in one line. The projectTarget.read
         control of the workbench manifest (OPERATE, the board's own tier): rendered only once GET
         …/projects/:projectNo/target answered, i.e. the server's switch is on. 「直接打开」 deep-links
         the fill view of the project's OWN sheet; archived reads 「打开(已归档)」 and says who restores
         it. A caller without the pull right is told to contact a pull operator — never pointed at a
         button they do not have. -->
    <section
      v-if="openedProjectNo && (projectTarget || targetRecheck !== 'idle')"
      class="sp-board__target"
      :data-testid="projectTarget ? 'stock-prep-project-target-status' : undefined"
      :data-target-status="projectTarget?.status"
    >
      <p v-if="projectTarget" class="sp-board__target-line">
        {{ bi(targetStatusText.zh, targetStatusText.en) }}
        <span v-if="targetRowsText" class="sp-board__target-rows" data-testid="stock-prep-project-target-rows">{{ targetRowsText }}</span>
      </p>
      <p v-if="targetNextText" class="sp-board__hint" data-testid="stock-prep-project-target-next">
        {{ bi(targetNextText.zh, targetNextText.en) }}
        <template v-if="canRestoreTarget">{{ bi('恢复按钮在本页下方的「高级」里。', 'The restore button is under “Advanced” further down this page.') }}</template>
      </p>
      <button
        v-if="projectTargetFillTarget"
        type="button"
        class="sp-board__link"
        data-testid="stock-prep-project-target-open"
        @click="openProjectTargetSheet"
      >
        {{ projectTarget?.status === 'archived'
          ? bi(targetPlain('open_archived_action').zh, targetPlain('open_archived_action').en)
          : bi(targetPlain('open_action').zh, targetPlain('open_action').en) }}
      </button>
      <button
        v-if="registeredTodoTarget && targetRecheck !== 'checking' && targetRecheck !== 'confirm'"
        type="button"
        class="sp-board__link"
        data-testid="stock-prep-project-target-open-todo"
        :disabled="todoNavigation === 'checking'"
        @click="openRegisteredTodo"
      >
        {{ todoNavigation === 'checking'
          ? bi('正在核对待填写视图…', 'Checking pending entries…')
          : bi('打开待填写', 'Open pending entries') }}
      </button>
      <p
        v-if="registeredTodoTarget && todoNavigation === 'unavailable'"
        class="sp-board__hint" role="status" data-testid="stock-prep-project-target-todo-status"
      >
        {{ bi('暂时无法打开待填写视图，请核对表格访问权限。', 'Cannot open pending entries right now. Check your access to the table.') }}
      </p>
      <button
        v-if="todoNavigation === 'unavailable' || targetRecheck === 'unavailable' || targetRecheck === 'checking'"
        type="button" class="sp-board__link" data-testid="stock-prep-project-target-recheck"
        :disabled="targetRecheckBusy || targetRecheck === 'confirm'" @click="requestTargetRecheck"
      >{{ bi('重新核对登记表', 'Recheck the registered table') }}</button>
      <div v-if="targetRecheck === 'confirm'" data-testid="stock-prep-project-target-recheck-confirmation">
        <p class="sp-board__hint">
          {{ bi('项目资料有未保存的修改。重新核对登记表会丢弃这些修改。', 'Unsaved changes to project details will be discarded if you recheck the registered table.') }}
        </p>
        <button
          type="button" class="sp-board__link" data-testid="stock-prep-project-target-recheck-confirm"
          :disabled="targetRecheckBusy" @click="recheckProjectTarget"
        >{{ bi('丢弃修改并重新核对', 'Discard changes and recheck') }}</button>
        <button
          type="button" class="sp-board__link" data-testid="stock-prep-project-target-recheck-cancel"
          @click="targetRecheck = 'idle'"
        >{{ bi('取消', 'Cancel') }}</button>
      </div>
      <p
        v-if="targetRecheckText" class="sp-board__hint" role="status" data-testid="stock-prep-project-target-recheck-status"
        :data-recheck-state="targetRecheck"
      >{{ targetRecheckText }}</p>
    </section>

    <section v-if="openedProjectNo || pullingProjectNo" v-show="!quietReadOnlyBoard" class="sp-board__pull" data-testid="stock-prep-project-board-pull">
      <!-- H14: this page's step 1 is 从PLM拉取数据, and its empty state already sends people to a
           button by that name. `run-variant` makes the button actually carry it. See the panel. -->
      <StockPreparationProjectSyncPanel
        ref="syncPanelEl"
        :scope="scope"
        :project-no="openedProjectNo || pullingProjectNo"
        :home-pull="showHome"
        :pending-shared-recreation="pendingSharedRecreations.get(openedProjectNo || pullingProjectNo)"
        @shared-recreation-retry="rememberSharedRecreation"
        run-variant="pull"
        :run-emphasis="nextStep ? 'secondary' : 'primary'"
        :api="syncApi"
        :large-bom-api="largeBomApi"
        :large-bom-poll-wait="largeBomPollWait"
        :fill-target="composedFillTarget"
        :target-api="projectTargetApi"
        no-link-hint-context="board"
        :refresh-status="refreshStanza ? refreshStanza.status : null"
        :refresh-settled="refreshStanza ? refreshStanza.settled : false"
        :can-open-refresh-queue="canOpenRefreshQueue"
        :can-open-project-batches="canOpenProjectBatches"
        :project-target="projectTarget"
        @navigate-stage="(key: string, no?: string) => emit('navigate-stage', key, no)"
        @open-multitable="openFillTarget"
        @open-project-batches="openProjectBatches"
        @synced="onSyncReportChanged"
        @received-archive-available="receivedArchiveRevision++"
        @busy-changed="onSyncBusyChanged"
        @project-target-changed="onProjectTargetChanged"
      />
    </section>

    <template v-if="board">
      <StockPreparationBoardAssistant
        v-if="board.assistantEnabled && board.projectNo === openedProjectNo"
        :key="openedProjectNo"
        :project-no="openedProjectNo"
        :scope="scope"
        :target="targetRecheck === 'idle' && !blockLegacyFillTarget ? board.fillTarget : projectTargetFillTarget"
        :can-read-plan="canOpenRefreshQueue"
        @open-multitable="onHomeOpenMultitable"
      />
      <!-- ── 2. 状态条 ──────────────────────────────────────────────────────────────────────────
           Everything an operator needs to know before deciding what to press, in one line each. No
           row values: a name, a number, counts, a step key and two timestamps. -->
      <section class="sp-board__status" data-testid="stock-prep-project-board-status">
        <!-- 备料分批拉取第一期 step 4 PR-7 (design §13): THE REFRESH BANNER, for everyone who can open this board —
             counts and words only, never a hold payload. ABSENT (no element at all) for a project the batch refresh
             does not govern, for a complete-and-checked one, and for an older backend that sends no stanza, so every
             such page is the DOM it was. The link to 「物料变更确认」 renders only for the PULL tier (R-11). -->
        <p
          v-if="refreshBanner"
          class="sp-board__refresh-banner"
          data-testid="stock-prep-project-board-refresh-banner"
          :data-refresh-status="refreshBanner.key"
          role="status"
        >
          {{ bi(refreshBanner.zh, refreshBanner.en) }}
          <span class="sp-board__hint">{{ bi(refreshBanner.zhNext, refreshBanner.enNext) }}</span>
          <button
            v-if="refreshBanner.link"
            type="button"
            class="sp-board__link"
            data-testid="stock-prep-project-board-refresh-open-queue"
            @click="openRefreshQueue"
          >{{ bi('去「物料变更确认」', 'Open Material Changes') }}</button>
        </p>
        <StockPreparationProjectBatches
          v-if="canOpenProjectBatches"
          ref="projectBatchesEl"
          :key="JSON.stringify([homeGeneration, targetRecheckRevision, openedProjectNo, projectBatchesSheetId, scope.tenantId, scope.workspaceId])"
          :project-no="openedProjectNo" :scope="scope" :is-current="projectBatchesCurrent"
          :processing-history-revision="processingHistoryRevision"
          :received-archive-revision="receivedArchiveRevision"
        />
        <dl class="sp-board__facts">
          <div class="sp-board__fact" data-testid="stock-prep-project-board-rows">
            <dt :title="bi(rowsTooltip.zh, rowsTooltip.en)">{{ bi('表里有多少行', 'Rows in the table') }}</dt>
            <dd>{{ rowsText }}</dd>
          </div>
          <div class="sp-board__fact" data-testid="stock-prep-project-board-pull-state">
            <dt>{{ bi('拉取状态', 'Pull status') }}</dt>
            <dd>{{ pullStateText }}</dd>
          </div>
          <div class="sp-board__fact" data-testid="stock-prep-project-board-turn">
            <dt>{{ bi('轮到谁', 'Whose turn') }}</dt>
            <dd>{{ turnText }}</dd>
          </div>
          <div class="sp-board__fact" data-testid="stock-prep-project-board-last-changed-from-plm">
            <dt
              :title="bi(
              '该项目最近一次同步中有行发生变更(新增/更新/失效)的时间;同步无变更时不更新,不代表最近一次同步的时间。',
              'The last time a sync for this project actually changed a row (added/updated/inactivated). It does not update on a sync with no changes, so it is NOT the last sync time.',
            )">{{ bi('最近变更(来自 PLM)', 'Last change (from PLM)') }}</dt>
            <dd>{{ lastChangedFromPlmText }}</dd>
          </div>
          <div class="sp-board__fact" data-testid="stock-prep-project-board-last-export">
            <dt>{{ bi('最近导出', 'Last export') }}</dt>
            <dd>{{ lastExportText }}</dd>
          </div>
        </dl>
        <!-- 批次标识 BI-3 (design §11, §5.5; R-65): the latest pull batch, or why batches are paused — a status line, no
             control (P-7) — and ONCE under it what 首次批次 / 本次拉取 mean on THIS sheet, following its CAPTURED rule.
             ABSENT (no element) while the switch is off: the server sends no `pullBatch` key, so the page is the DOM it
             was (C6). The label is the ledger's own, rendered verbatim. -->
        <p
          v-if="pullBatchBoard && pullBatchLine"
          class="sp-board__pull-batch"
          data-testid="stock-prep-project-board-pull-batch"
          :data-pull-batch-state="pullBatchBoard.state"
          role="status"
        >
          {{ bi(pullBatchLine.zh, pullBatchLine.en) }}
          <span v-if="pullBatchLine.zhNext" class="sp-board__hint">{{ bi(pullBatchLine.zhNext, pullBatchLine.enNext ?? '') }}</span>
        </p>
        <p
          v-if="pullBatchBoard && pullBatchMeaning.length > 0"
          class="sp-board__hint"
          data-testid="stock-prep-project-board-pull-batch-meaning"
          :data-pull-batch-rule="pullBatchBoard.rule ?? 'none'"
        >
          <span v-for="(sentence, idx) in pullBatchMeaning" :key="idx" class="sp-board__pull-batch-sentence">{{ bi(sentence.zh, sentence.en) }}</span>
        </p>
        <!-- THE ADMINISTRATOR'S ARCHIVE, said to be exactly that. These numbers come from the MVP
             snapshot tables, which mvp-persist writes and mvp-persist is platform-admin — so on an
             operator's own run they are legitimately absent, and a bare 「0 次」 above the fold read
             as 「还没拉过」 when the rows were sitting in the sheet the whole time. Subordinate,
             labelled, and never the answer to 「拉过了吗?」. -->
        <p class="sp-board__archive" data-testid="stock-prep-project-board-archive">
          {{ bi(archiveText.zh, archiveText.en) }}
        </p>
        <!-- P1-2: the SENTENCE no longer says 「在『数据冲突确认』里」. It was true when the only way to
             act was a tab switch; now 面板 2 below composes that queue on THIS page, so naming
             another tab would send the operator away from the control that is already in front of
             them. The link stays — it goes to the CROSS-PROJECT queue, which this page does not
             replace — but it is a text link, not the primary action; the 「下一步」 bar above owns
             that (G1) and now opens 面板 2 in place. -->
        <p v-if="ledgerPending > 0" class="sp-board__pending" data-testid="stock-prep-project-board-pending">
          {{ bi(
            `这个项目有 ${ledgerPending} 件事等您拿主意 —— 在下面的「等您拿主意」里就能处理。`,
            `${ledgerPending} thing(s) on this project are waiting for your decision — you can handle them in 「等您拿主意」 below.`,
          ) }}
          <button
            type="button"
            class="sp-board__link"
            data-testid="stock-prep-project-board-goto-queue"
            @click="emit('navigate-stage', 'confirmation-queue')"
          >{{ bi('去「数据冲突确认」', 'Open Data Conflicts') }}</button>
        </p>
      </section>

      <!-- ── 2c. 面板 2:等您拿主意 (P1-2, 设计稿 §6.2 P1-2 / 线框 C·D) ───────────────────────────
           Composes #5445's confirmation queue IN PLACE, via its own `embedded` prop — same service
           calls, same capability gates, same rows; this section only decides WHERE it renders. The
           progress bar reads the SAME response the composed view already fetched (`byStatus`) via its
           `queue-changed` emit — no second fetch, no new interface.

           COLLAPSED BY DEFAULT. 线框 C's own marginal note tags the expand toggle itself as the P1
           feature; nothing under it calls the server until the operator presses 展开 — which also
           means every existing fixture that never clicks it (nearly all of them: the default
           `pendingDecisionCount` is 0) gains no request it did not already make.

           ENTRY CONDITION §2.4 P-2c: `pendingDecisionCount > 0`. The `|| confirmPanelExpanded` half is
           not a loosening of it — it is what stops the panel from vanishing UNDER the operator at the
           exact moment they confirm the last row in it, which is the one moment this panel exists
           for. Once they collapse it (or open another project, which resets the flag) the entry
           condition is the only thing left holding it open. -->
      <section
        v-if="ledgerPending > 0 || confirmPanelExpanded"
        ref="confirmPanelEl"
        class="sp-board__confirm-panel"
        data-testid="stock-prep-project-board-confirm-panel"
      >
        <div class="sp-board__confirm-panel-header">
          <h3 class="sp-board__confirm-panel-title">
            {{ bi('等您拿主意', 'Waiting on your decision') }}
            <span v-if="ledgerPending > 0">({{ ledgerPending }})</span>
          </h3>
          <button
            type="button"
            class="sp-board__link"
            data-testid="stock-prep-project-board-confirm-toggle"
            @click="toggleConfirmPanel"
          >
            {{ confirmPanelExpanded ? bi('收起 ▴', 'Collapse ▴') : bi('展开逐条处理 ▾', 'Expand to review one by one ▾') }}
          </button>
        </div>
        <!-- I-3 (线框 C 面板 2): the STANDING sentence, in BOTH states. Collapsed, it is the only
             thing on screen that says what this box is and that confirming is not the last step;
             expanded, it is the reminder the closed-loop button at the bottom acts on. -->
        <p class="sp-board__confirm-panel-note" data-testid="stock-prep-project-board-confirm-note">
          {{ bi(confirmPanelNote.zh, confirmPanelNote.en) }}
        </p>
        <template v-if="confirmPanelExpanded">
          <!-- 进度条 — 已确认 / 待确认, straight off the composed queue's OWN `byStatus`. `null` (no
               bar) until it has answered once, or when confirmed+pending is 0 (nothing to show a
               ratio of — the empty-state text inside the composed queue already says so in words).

               INSIDE THE EXPANDED REGION (线框 D ① draws it there). Outside it, a collapsed panel kept
               showing the last ratio it saw — including, after a project switch, the PREVIOUS
               project's, since the numbers come from a composed child that is no longer mounted.

               NOT GREEN UNTIL IT IS ACTUALLY DONE. §4.4 reserves 🟢 for 可以导出/已就绪; a half-filled
               green bar next to 「等您拿主意 (2)」 is a mixed signal, so the fill is `primary` until
               the ratio reaches 100%. -->
          <div
            v-if="confirmProgress"
            class="sp-board__confirm-progress"
            data-testid="stock-prep-project-board-confirm-progress"
          >
            <span
              :title="bi(
              '「共」= 已确认 + 待确认,不含已作废(被新一次扫描取代)的行,所以它可能小于下面表格的行数。',
              'The total counts confirmed + pending only. Superseded rows (replaced by a later scan) are excluded, so it can be smaller than the row count in the table below.',
            )">{{ bi(
              `进度:已处理 ${confirmProgress.confirmed} / 共 ${confirmProgress.total}`,
              `Progress: ${confirmProgress.confirmed} of ${confirmProgress.total} handled`,
            ) }}</span>
            <div class="sp-board__confirm-progress-track">
              <div
                class="sp-board__confirm-progress-fill"
                :class="{ 'sp-board__confirm-progress-fill--done': confirmProgress.percent >= 100 }"
                :style="{ width: `${confirmProgress.percent}%` }"
              />
            </div>
          </div>
          <!-- `@navigate-stage` is the composed queue's ONE surviving navigation in embedded mode:
               the `ledger_missing` empty state's 去「部署」 (its 「回到上面再同步一次」 sibling
               routes through `embedded-resync` instead). Forwarded verbatim, exactly the way the sync
               panel above forwards its own, so the button lands on 「部署」 rather than emitting into
               nothing. One argument, like this view's own emit — the second one the queue can pass is
               a project number, and the only branch that carries it is the non-embedded one. -->
          <StockPreparationConfirmationQueueView
            ref="confirmQueueEl"
            :scope="scope"
            :project-no="openedProjectNo"
            embedded
            @queue-changed="onEmbeddedQueueChanged"
            @embedded-resync="onEmbeddedResync"
            @navigate-stage="(key: string) => emit('navigate-stage', key)"
          />
        </template>
      </section>

      <!-- ── 4. 填写区 ──────────────────────────────────────────────────────────────────────────
           Filling happens in the multitable grid, not here — this page has no editable cell by
           design. What it offers is the shortest path to the right sheet. -->
      <section
        v-if="(!blockLegacyFillTarget || projectTargetFillTarget) && !primaryOpensFillTarget"
        class="sp-board__fill" data-testid="stock-prep-project-board-fill"
      >
        <template v-if="board.fillTarget || (targetRecheck !== 'idle' && projectTargetFillTarget)">
          <button
            type="button"
            class="sp-board__fill-cta"
            data-testid="stock-prep-project-board-open-multitable"
            @click="openFillTarget"
          >
            {{ bi('到多维表填写这个项目', 'Open the multitable to fill this project in') }}
          </button>
          <p class="sp-board__fill-hint">
            {{ bi(
              '这是这套部署的备料表,请按项目号确认是您要处理的项目。',
              'This is this deployment’s stock-preparation table — confirm the project number before you work on it.',
            ) }}
          </p>
        </template>
        <template v-else>
          <!-- NO HANDLE IS NOT NO DESTINATION. The board only issues a `fillTarget` when the server
               has proved the bound sheet exists AND is this tenant's own; without one there is still
               the plain multitable workbench, which is exactly where the legacy tab's own button
               goes. So the control stays, says plainly that it cannot land on the right sheet, and
               opens the workbench — never nothing, which is what a no-op button teaches an operator
               to expect from every other button too. -->
          <button
            type="button"
            class="sp-board__fill-cta sp-board__fill-cta--fallback"
            data-testid="stock-prep-project-board-open-multitable-fallback"
            @click="openFillTarget"
          >
            {{ bi('打开多维表首页', 'Open the multitable home') }}
          </button>
          <p class="sp-board__fill-hint" data-testid="stock-prep-project-board-no-fill-target">
            {{ bi(
              '填写用的备料主表还没建好,所以没法直接跳到那张表 —— 这个按钮只会打开多维表首页。请管理员在「数据来源与体检」里把表建出来。',
              'The stock-preparation table you would fill in has not been created yet, so there is no direct jump to it — this button opens the multitable home instead. Ask an administrator to create it on the Sources & Health Check tab.',
            ) }}
          </p>
        </template>
      </section>
    </template>
    <!-- 表设置 — what is set once per project sheet, below the daily work. Outside `v-if="board"`: the rules editor
         must survive a board that is being read again. -->
    <section v-if="settingsVisible" class="sp-board__settings" data-testid="stock-prep-project-settings">
      <h3 ref="settingsTitleEl" tabindex="-1" class="sp-board__settings-title" data-testid="stock-prep-project-settings-title">{{ bi('表设置', 'Sheet settings') }}</h3>
      <!-- S3 (ADR §5 O2(a), register R-37) — 负责人 / 备注 / 计划完成. The projectFields.read control of the
           workbench manifest (OPERATE): read LAZILY, only once this page knows the sheet exists (active or
           archived — never on absent), and only for a holder of the capability. 「保存」 is the
           projectFields.update control: rendered only for its holder AND when the server says the sheet
           takes the write (`may.update`, i.e. active). Saving sends ONLY the fields the operator changed.
           Archived: the three show read-only with 「已归档，不能改」 — the grid itself stays fillable. -->
      <div
        v-if="projectFields"
        class="sp-board__fields"
        role="group"
        data-testid="stock-prep-project-fields"
        :data-fields-status="projectFields.status"
        :aria-label="bi(fieldsPlain('fields_title').zh, fieldsPlain('fields_title').en)"
      >
        <p class="sp-board__fields-title">{{ bi(fieldsPlain('fields_title').zh, fieldsPlain('fields_title').en) }}</p>
        <label class="sp-board__fields-field">
          <span>{{ bi(fieldsPlain('field_responsibleLabel').zh, fieldsPlain('field_responsibleLabel').en) }}</span>
          <input
            v-model="fieldsDraft.responsibleLabel"
            type="text"
            class="sp-board__fields-input"
            data-testid="stock-prep-project-fields-responsible"
            :maxlength="STOCK_PREP_PROJECT_FIELD_TEXT_LIMITS.responsibleLabel"
            :disabled="!fieldsEditable || fieldsBusy"
          />
        </label>
        <label class="sp-board__fields-field sp-board__fields-field--grow">
          <span>{{ bi(fieldsPlain('field_note').zh, fieldsPlain('field_note').en) }}</span>
          <input
            v-model="fieldsDraft.note"
            type="text"
            class="sp-board__fields-input"
            data-testid="stock-prep-project-fields-note"
            :maxlength="STOCK_PREP_PROJECT_FIELD_TEXT_LIMITS.note"
            :disabled="!fieldsEditable || fieldsBusy"
          />
        </label>
        <label class="sp-board__fields-field">
          <span>{{ bi(fieldsPlain('field_plannedFinishOn').zh, fieldsPlain('field_plannedFinishOn').en) }}</span>
          <input
            v-model="fieldsDraft.plannedFinishOn"
            type="date"
            class="sp-board__fields-input"
            data-testid="stock-prep-project-fields-planned-finish"
            :disabled="!fieldsEditable || fieldsBusy"
          />
        </label>
        <button
          v-if="canSaveProjectFields"
          type="button"
          class="sp-board__link"
          data-testid="stock-prep-project-fields-save"
          :disabled="fieldsBusy || !fieldsEditable || !fieldsChanged"
          @click="saveProjectFields"
        >
          {{ fieldsBusy && !fieldsConflict
            ? bi(fieldsPlain('fields_saving').zh, fieldsPlain('fields_saving').en)
            : bi(fieldsPlain('fields_save_action').zh, fieldsPlain('fields_save_action').en) }}
        </button>
        <p
          v-if="projectFields.status === 'archived'"
          class="sp-board__hint"
          data-testid="stock-prep-project-fields-archived"
        >
          {{ bi(fieldsPlain('fields_archived_readonly').zh, fieldsPlain('fields_archived_readonly').en) }}
        </p>
        <p v-else class="sp-board__hint">{{ bi(fieldsPlain('fields_hint').zh, fieldsPlain('fields_hint').en) }}</p>
        <p v-if="fieldsUnverified" class="sp-board__hint" role="status">
          {{ bi('已保留草稿。核对项目登记后才能保存。', 'Draft kept. Verify the project registration before saving.') }}
          <button type="button" class="sp-board__link" data-testid="stock-prep-project-fields-verify" :disabled="fieldsBusy" @click="retryFieldsVerification">
            {{ bi('重新核对', 'Check again') }}
          </button>
        </p>
        <p
          v-if="fieldsNotice"
          class="sp-board__hint"
          role="status"
          data-testid="stock-prep-project-fields-result"
          :data-result="fieldsNotice.kind"
          :data-field="fieldsNotice.kind === 'refused' ? (fieldsNotice.field ?? '') : ''"
        >
          {{ bi(fieldsNoticeText.zh, fieldsNoticeText.en) }}
          <span v-if="fieldsNoticeText.zhNext">{{ bi(fieldsNoticeText.zhNext, fieldsNoticeText.enNext ?? '') }}</span>
          <code v-if="fieldsNotice.kind === 'refused' && fieldsNotice.code" class="sp-board__token">{{ fieldsNotice.code }}</code>
        </p>
        <div v-if="fieldsConflict" class="sp-board__fields-conflict" data-testid="stock-prep-project-fields-conflict">
          <span v-if="fieldsBusy">{{ bi('正在读取最新值…', 'Loading the latest values…') }}</span>
          <template v-else-if="!conflictingFields.length">
            {{ bi('未能读取最新值。', 'Could not load the latest values.') }}
            <button type="button" class="sp-board__link" data-testid="stock-prep-project-fields-retry" @click="readProjectFieldsConflict">
              {{ bi('重新读取', 'Try again') }}
            </button>
          </template>
          <div v-for="key in conflictingFields" :key="key" class="sp-board__fields-choice">
            <span>
              {{ bi(fieldsPlain(`field_${key}`).zh, fieldsPlain(`field_${key}`).en) }}
              {{ bi('最新值', 'Latest value') }}
              <strong>{{ projectFields.fields?.[key] ?? bi('（空）', '(empty)') }}</strong>
            </span>
            <button type="button" class="sp-board__link" :data-testid="`stock-prep-project-fields-use-latest-${key}`" @click="resolveProjectField(key, 'latest')">
              {{ bi('采用最新值', 'Use latest value') }}
            </button>
            <button type="button" class="sp-board__link" :data-testid="`stock-prep-project-fields-keep-draft-${key}`" @click="resolveProjectField(key, 'draft')">
              {{ bi('保留我的草稿', 'Keep my draft') }}
            </button>
          </div>
        </div>
      </div>
      <StockPreparationProjectRules
        v-if="rulesVisible"
        ref="projectRulesEl"
        :key="rulesSheetId"
        :scope="scope"
        :project-no="openedProjectNo"
        :sheet-id="rulesSheetId"
        :refresh="refreshStanza"
        :no-data="!board && !largeBomRunning && projectTarget?.rowCount === 0"
        :registration-unread="projectTarget === null"
        @open-queue="openRefreshQueue"
        @recheck="requestTargetRecheck"
      />
      <StockPreparationYidaProjectSettings
        v-if="yidaSectionVisible"
        ref="projectYidaEl"
        :key="JSON.stringify([homeGeneration, openedProjectNo, rulesSheetId, scope.tenantId, scope.workspaceId])"
        :project-no="openedProjectNo"
        :sheet-id="rulesSheetId"
        :sheet-status="projectTarget?.status ?? null"
        :api="projectYidaApi"
        :is-current="projectYidaCurrent"
        :allowed="yidaEntriesVisible"
        :opening-sheet="openingYida"
        :sheet-blocked="busy || !board"
        :sheet-error="yidaEntryError"
        @open-sheet="openYidaSettings"
        @open-setup="openYidaSetup"
        @recheck="requestTargetRecheck"
      />
    </section>

    <!-- 高级 — rare or irreversible. Collapsed, but a prompt or an answer in it opens it (`advancedPending`). -->
    <details
      v-if="advancedVisible" class="sp-board__advanced" data-testid="stock-prep-project-advanced"
      :open="advancedOpen" @toggle="onAdvancedToggle"
    >
      <summary>{{ bi('高级', 'Advanced') }}</summary>
      <!-- S4 (ADR §6, register R-38) — 归档代替删除 (Q2). The projectTarget.archive / .restore controls
           of the workbench manifest (PULL tier): rendered only when the caller holds that capability
           AND the server says the action fits this sheet's state (`may.archive` / `may.restore`). A
           caller without the pull right gets no button — the sheet line above already says to contact a
           pull operator. Pressing asks for the project number to be TYPED before anything is sent. -->
      <button
        v-if="canArchiveTarget"
        type="button"
        class="sp-board__link"
        data-testid="stock-prep-project-target-archive"
        :disabled="lifecycleBusy"
        @click="openLifecyclePrompt('archive')"
      >{{ bi(targetPlain('archive_action').zh, targetPlain('archive_action').en) }}</button>
      <button
        v-if="canRestoreTarget"
        type="button"
        class="sp-board__link"
        data-testid="stock-prep-project-target-restore"
        :disabled="lifecycleBusy"
        @click="openLifecyclePrompt('restore')"
      >{{ bi(targetPlain('restore_action').zh, targetPlain('restore_action').en) }}</button>
      <div
        v-if="lifecyclePrompt"
        class="sp-board__lifecycle"
        role="group"
        data-testid="stock-prep-project-target-lifecycle-prompt"
        :data-action="lifecyclePrompt.action"
      >
        <p class="sp-board__hint">
          {{ lifecyclePrompt.action === 'archive'
            ? bi(targetPlain('confirm_archive').zh, targetPlain('confirm_archive').en)
            : bi(targetPlain('confirm_restore').zh, targetPlain('confirm_restore').en) }}
        </p>
        <p v-if="lifecyclePrompt.action === 'archive'" class="sp-board__hint" data-testid="stock-prep-project-target-lifecycle-remove-vs-archive">
          {{ bi(targetPlain('remove_vs_archive').zh, targetPlain('remove_vs_archive').en) }}
        </p>
        <label class="sp-board__lifecycle-field">
          <span>
            {{ bi(targetPlain('confirm_type_project_no').zh, targetPlain('confirm_type_project_no').en) }}
            <strong data-testid="stock-prep-project-target-lifecycle-project-no">{{ openedProjectNo }}</strong>
          </span>
          <input
            v-model="lifecycleTyped"
            type="text"
            class="sp-board__lifecycle-input"
            data-testid="stock-prep-project-target-lifecycle-input"
            :disabled="lifecycleBusy"
            :aria-label="bi(targetPlain('confirm_type_project_no').zh, targetPlain('confirm_type_project_no').en)"
          />
        </label>
        <button
          type="button"
          class="sp-board__link"
          data-testid="stock-prep-project-target-lifecycle-confirm"
          :disabled="lifecycleBusy || !lifecycleTypedMatches"
          @click="confirmLifecycle"
        >
          {{ lifecyclePrompt.action === 'archive'
            ? bi(targetPlain('confirm_archive_action').zh, targetPlain('confirm_archive_action').en)
            : bi(targetPlain('confirm_restore_action').zh, targetPlain('confirm_restore_action').en) }}
        </button>
        <button
          type="button"
          class="sp-board__link"
          data-testid="stock-prep-project-target-lifecycle-cancel"
          :disabled="lifecycleBusy"
          @click="closeLifecyclePrompt"
        >{{ bi(targetPlain('confirm_lifecycle_cancel').zh, targetPlain('confirm_lifecycle_cancel').en) }}</button>
      </div>
      <p
        v-if="lifecycleNotice"
        class="sp-board__hint"
        role="status"
        data-testid="stock-prep-project-target-lifecycle-result"
        :data-result="lifecycleNotice.kind"
      >
        {{ bi(lifecycleNoticeText.zh, lifecycleNoticeText.en) }}
        <span v-if="lifecycleNoticeText.zhNext">{{ bi(lifecycleNoticeText.zhNext, lifecycleNoticeText.enNext ?? '') }}</span>
        <code v-if="lifecycleNotice.kind === 'refused' && lifecycleNotice.code" class="sp-board__token">{{ lifecycleNotice.code }}</code>
      </p>
      <!-- 备料分批拉取第一期 step 3 PR B (register R-53 / R-54) — THE PILOT MARKER. The projectTarget.pilotRead
           control (ADMIN): read LAZILY, only once this page knows the sheet exists (active or archived — never on
           absent) and only for a holder of the capability; it says whether the pilot is on and, while it is off,
           WHICH readiness checks still fail (closed ids, never values). 「启用分批拉取试点」 is the
           projectTarget.pilotEnable control (ADMIN): rendered only for its holder AND when the server says the
           sheet is ready and not yet enabled (`may.enable`). Enabling is SET-ONCE (no disable anywhere — R-53 ②),
           so the project number must be typed before anything is sent. -->
      <div
        v-if="projectPilot"
        class="sp-board__hint"
        data-testid="stock-prep-project-pilot-status"
        :data-pilot-enabled="projectPilot.pilot && projectPilot.pilot.enabled ? 'true' : 'false'"
        :data-pilot-ready="projectPilot.readiness ? (projectPilot.readiness.ready ? 'true' : 'false') : 'none'"
      >
        {{ bi(pilotStatusText.zh, pilotStatusText.en) }}
        <template v-if="pilotFailingIds.length > 0">
          <span>{{ bi(targetPlain('pilot_not_ready').zh, targetPlain('pilot_not_ready').en) }}</span>
          <ul class="sp-board__conditions">
            <li v-for="id in pilotFailingIds" :key="id" data-testid="stock-prep-project-pilot-failing">{{ bi(stockPrepPilotConditionPlain(id).zh, stockPrepPilotConditionPlain(id).en) }}</li>
          </ul>
          <StockPrepTechnicalDetails testid="stock-prep-project-pilot-failing-tech">
            <code v-for="id in pilotFailingIds" :key="id" class="sp-board__token">{{ id }}</code>
          </StockPrepTechnicalDetails>
        </template>
      </div>
      <button
        v-if="canEnablePilot"
        type="button"
        class="sp-board__link"
        data-testid="stock-prep-project-pilot-enable"
        :disabled="pilotBusy"
        @click="openPilotPrompt"
      >{{ bi(targetPlain('pilot_enable_action').zh, targetPlain('pilot_enable_action').en) }}</button>
      <div
        v-if="pilotPrompt"
        class="sp-board__lifecycle"
        role="group"
        data-testid="stock-prep-project-pilot-prompt"
      >
        <p class="sp-board__hint">{{ bi(targetPlain('pilot_confirm_enable').zh, targetPlain('pilot_confirm_enable').en) }}</p>
        <label class="sp-board__lifecycle-field">
          <span>
            {{ bi(targetPlain('confirm_type_project_no').zh, targetPlain('confirm_type_project_no').en) }}
            <strong data-testid="stock-prep-project-pilot-project-no">{{ openedProjectNo }}</strong>
          </span>
          <input
            v-model="pilotTyped"
            type="text"
            class="sp-board__lifecycle-input"
            data-testid="stock-prep-project-pilot-input"
            :disabled="pilotBusy"
            :aria-label="bi(targetPlain('confirm_type_project_no').zh, targetPlain('confirm_type_project_no').en)"
          />
        </label>
        <button
          type="button"
          class="sp-board__link"
          data-testid="stock-prep-project-pilot-confirm"
          :disabled="pilotBusy || !pilotTypedMatches"
          @click="confirmPilotEnable"
        >{{ bi(targetPlain('pilot_confirm_enable_action').zh, targetPlain('pilot_confirm_enable_action').en) }}</button>
        <button
          type="button"
          class="sp-board__link"
          data-testid="stock-prep-project-pilot-cancel"
          :disabled="pilotBusy"
          @click="closePilotPrompt"
        >{{ bi(targetPlain('pilot_confirm_enable_cancel').zh, targetPlain('pilot_confirm_enable_cancel').en) }}</button>
      </div>
      <div
        v-if="pilotNotice"
        class="sp-board__hint"
        role="status"
        data-testid="stock-prep-project-pilot-result"
        :data-result="pilotNotice.kind"
      >
        {{ bi(pilotNoticeText.zh, pilotNoticeText.en) }}
        <span v-if="pilotNoticeText.zhNext">{{ bi(pilotNoticeText.zhNext, pilotNoticeText.enNext ?? '') }}</span>
        <code v-if="pilotNotice.kind === 'refused' && pilotNotice.code" class="sp-board__token">{{ pilotNotice.code }}</code>
        <template v-if="pilotNotice.kind === 'refused' && pilotNotice.failing.length > 0">
          <span>{{ bi(targetPlain('pilot_not_ready').zh, targetPlain('pilot_not_ready').en) }}</span>
          <ul class="sp-board__conditions">
            <li v-for="id in pilotNotice.failing" :key="id" data-testid="stock-prep-project-pilot-refused-failing">{{ bi(stockPrepPilotConditionPlain(id).zh, stockPrepPilotConditionPlain(id).en) }}</li>
          </ul>
          <StockPrepTechnicalDetails testid="stock-prep-project-pilot-refused-failing-tech">
            <code v-for="id in pilotNotice.failing" :key="id" class="sp-board__token">{{ id }}</code>
          </StockPrepTechnicalDetails>
        </template>
      </div>
    </details>

    <footer v-if="!showHome" class="sp-board__secondary">
      <details class="sp-board__guide">
        <summary>{{ bi('备料流程说明', 'Preparation guide') }}</summary>
        <p class="sp-board__lede" data-testid="stock-prep-project-board-lede">
          {{ bi(
            '从 PLM 拉取物料清单。采购和仓库在多维表更新进度，完成后通知下一步。需要交付清单时可导出 Excel。',
            'Pull the bill of materials from PLM. Purchasing and warehouse staff update progress in the multitable and notify the next person when finished. Export to Excel when a copy is needed.',
          ) }}
        </p>
        <p v-if="quietReadOnlyBoard" class="sp-board__lede">
          {{ bi('需要再次从 PLM 拉取时，请联系拉取人员或平台管理员。', 'For another PLM pull, contact a pull operator or platform administrator.') }}
        </p>
      </details>
      <StockPreparationProjectDelete
        :key="openedProjectNo"
        :project-no="openedProjectNo"
        :scope="scope"
        :disabled="busy || refreshing"
        @receipt-closed="returnFromDeleteReceipt"
      />
    </footer>
  </div>
</template>

<script setup lang="ts">
import StockPreparationBoardAssistant from './StockPreparationBoardAssistant.vue'
import StockPreparationProjectBatches from './StockPreparationProjectBatches.vue'
// 项目备料页 — THE PAGE THAT STRINGS THE FOUR STEPS TOGETHER.
//
// WHAT THIS COMPONENT IS, AND WHAT IT DELIBERATELY IS NOT.
//
// It is COMPOSITION. Every part of the operator's flow already shipped and none of it is reimplemented
// here: the project search is #5445's directory and its three-way empty state, the pull is the
// existing 项目接入 panel (with #5435's large-BOM progress inside it, unforked), the export is
// #5437's client and the same download trigger, and the 通知下一步 button is #5442's contract. What
// this file adds is the ONE read that lets those four sit on a page in an order that matches the job,
// and the sentences that say which one to press next.
//
// IT HAS NO EDITABLE CELL, on purpose. Filling stays in the multitable grid, where the column-level
// write permissions and the human-field wall already live. A cell here would be a second write path
// into the same rows with none of that behind it. (S3's three project-level fields — 负责人 / 备注 /
// 计划完成 — are not cells of any sheet: they live on the server's registry row and have their own
// OPERATE route, ADR §5 O2(a); the overview only projects them, read-only.)
//
// THE DEEP LINK IS A LINK, NOT A PERMISSION CHECK. The board returns a handle only when the sheet
// exists; whether this operator may open it is multitable's answer, given when they land. The page
// says nothing to the contrary, and the fill-area copy says plainly that the sheet holds every
// project's rows — because a transient per-project filter turned out to need changes across the
// multitable view model and ACL layers, and promising a filter we did not build would be worse than
// the honest sentence.
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { provideWorkbenchDrafts } from './workbenchDrafts'
import { onAuthSessionSwitch, readAuthSessionSignature } from '../../../composables/authPrincipal'
import { useLocale } from '../../../composables/useLocale'
import { readStockPrepBrowserScope } from '../../../utils/stockPrepBrowserScope'
import type { IntegrationScope } from '../../../services/integration/workbench'
import StockPreparationProjectSyncPanel from './StockPreparationProjectSyncPanel.vue'
import StockPreparationOperatorHome from './StockPreparationOperatorHome.vue'
import StockPrepTechnicalDetails from './StockPrepTechnicalDetails.vue'
import StockPreparationProjectDelete from './StockPreparationProjectDelete.vue'
import StockPreparationProjectRules from './StockPreparationProjectRules.vue'
import StockPreparationConfirmationQueueView from './StockPreparationConfirmationQueueView.vue'
import StockPreparationYidaProjectSettings from './StockPreparationYidaProjectSettings.vue'
import {
  advanceStockPreparationHandoff,
  exportStockPreparationPrepLines,
  readStockPreparationOperatorDirectory,
  stockPreparationHandoffAdvanceWasReplay,
  stockPreparationHandoffFromStepKey,
  stockPreparationHandoffMayPress,
  stockPreparationHandoffResendableStepKey,
  type StockPreparationDecisionQueue,
  type StockPreparationHandoffAdvanceResult,
  type StockPreparationOperatorDirectory,
  type StockPreparationOperatorProject,
} from '../../../services/integration/stockPreparation/confirmationQueue'
import { StockPreparationConfirmApiError } from '../../../services/integration/stockPreparation/confirmApi'
import { invalidateStockPreparationOperatorHomeDirectory, readStockPreparationOperatorHomeDirectory } from '../../../services/integration/stockPreparation/operatorHomeDirectory'
import { homePendingWork } from '../../../services/integration/stockPreparation/operatorHomePending'
import { onStockPrepProjectDeleteCommitted } from '../../../services/integration/stockPreparation/projectDelete'
import {
  readStockPreparationHandoff,
  readStockPreparationProjectBoard,
  type StockPreparationHandoffCursor,
  type StockPreparationProjectBoard,
} from '../../../services/integration/stockPreparation/projectBoard'
import {
  STOCK_PREP_PROTECTED_SPEC_CHANGE_REASON,
  type StockPreparationProjectSyncApi,
  type StockPreparationProjectSyncReport,
} from '../../../services/integration/stockPreparation/projectSync'
import {
  changeStockPreparationProjectTargetLifecycle,
  createStockPreparationProjectTargetApi,
  enableStockPreparationProjectPilot,
  isStockPrepProjectSheetsDisabled,
  saveStockPreparationProjectFields,
  stockPrepProjectFieldsChangedPatch,
  stockPrepProjectFieldsDraft,
  stockPrepProjectNumbersMatch,
  stockPrepProjectTargetFillTarget,
  STOCK_PREP_PROJECT_FIELD_KEYS,
  STOCK_PREP_PROJECT_FIELD_TEXT_LIMITS,
  type StockPrepProjectFieldKey,
  type StockPrepProjectFieldsDraft,
  type StockPrepProjectFieldsSaveOutcome,
  type StockPrepProjectFieldsState,
  type StockPrepProjectLifecycleAction,
  type StockPrepProjectLifecycleOutcome,
  type StockPrepProjectPilotEnableOutcome,
  type StockPrepProjectPilotState,
  type StockPrepProjectTargetList,
  type StockPrepProjectTargetState,
  type StockPreparationProjectTargetApi,
} from '../../../services/integration/stockPreparation/projectTarget'
import type { StockPreparationLargeBomJobApi } from '../../../services/integration/stockPreparation/largeBomPull'
import {
  STOCK_PREP_CONFIRM_PANEL_NOTE,
  STOCK_PREP_TOOLTIP_ROWS_IN_TABLE,
  STOCK_PREP_TOOLTIP_TOOLBAR_ROWS_ARE_VIEW_ROWS,
  stockPrepAccountRefusalPlain,
  stockPrepBoardErrorPlain,
  stockPrepProjectOverviewPlain,
  stockPrepPilotConditionPlain,
  stockPrepProjectTargetPlain,
  stockPrepProjectTargetRowCountText,
  stockPrepErrorCopyText,
  stockPrepErrorPlain,
  stockPrepHandoffOutcomePlain,
  stockPrepHandoffStepPlain,
  type StockPrepPlainEntry,
  type StockPrepPlainText,
} from '../../../services/integration/stockPreparation/plainLanguage'
import { copyTextToClipboard } from '../../../views/plm/plmClipboard'
import {
  canOpenStockPrepProjectBoard,
  canOpenStockPrepRefreshQueue,
  canOpenStockPrepYidaEntries,
  canRunStockPrepProjectSync,
  grantedStockPrepCapabilities,
} from '../../../services/integration/stockPreparation/workbenchAccess'
import { requestYidaSetupOpen, takeYidaSetupOpen } from '../../../services/integration/stockPreparation/yidaSetupArrival'
import {
  parseStockPrepRefreshStanza,
  stockPrepPendingSplit,
  stockPrepRefreshBanner,
  type StockPrepRefreshBanner,
  type StockPrepRefreshStanza,
} from '../../../services/integration/stockPreparation/refreshState'
import {
  parseStockPrepPullBatchBoardStanza,
  stockPrepPullBatchBoardLine,
  stockPrepPullBatchMeaning,
  type StockPrepPullBatchBoard,
} from '../../../services/integration/stockPreparation/pullBatch'
import { useAuth } from '../../../composables/useAuth'
import { isStockPreparationDispatchLocatorHandle } from '../../../services/integration/stockPreparation/bomSnapshotDiff'
import {
  operatorNextStep,
  STOCK_PREP_NOTIFY_LAST_STEP_LABEL,
  type OperatorNextStepResult,
} from '../../../services/integration/stockPreparation/operatorNextStep'
import { PULL_INCOMPLETE, stockPrepPosture, stockPrepPullGap, type StockPrepPosture, type StockPrepPullGap } from '../../../services/integration/stockPreparation/projectPosture'
import {
  readStockPrepRecentProjects,
  readStockPrepRememberedPosture,
  recordStockPrepProjectVisit,
  type StockPrepRecentProjectEntry,
} from '../../../services/integration/stockPreparation/operatorHomeMemory'
import type { StockPrepListQuery } from '../../../services/integration/stockPreparation/projectQuery'

const props = withDefaults(
  defineProps<{
    scope?: IntegrationScope
    /** Seeded from the shell's `?projectNo=` query so a reload or a shared link keeps the project. */
    projectNo?: string
    /** One explicit request from the queue for this project's batch picker. */
    openBatchHistory?: boolean
    /** The list's filters from the shell's URL — handed to the list, which starts from them. */
    listQuery?: StockPrepListQuery | null
    /** Test seam ONLY — forwarded to the composed sync panel so specs never hit a real endpoint. */
    syncApi?: StockPreparationProjectSyncApi | null
    /** Test seam ONLY — forwarded to the large-BOM sub-panel. */
    largeBomApi?: StockPreparationLargeBomJobApi | null
    /** Test seam ONLY — forwarded so specs never wait on a real timer. */
    largeBomPollWait?: ((ms: number) => Promise<void>) | null
    /**
     * Test seam ONLY (S2) — the project-target client, shared with the composed pull panel. Null in
     * production: built from `scope`.
     */
    projectTargetApi?: StockPreparationProjectTargetApi | null
  }>(),
  { scope: () => ({}), projectNo: '', listQuery: null, syncApi: null, largeBomApi: null, largeBomPollWait: null, projectTargetApi: null },
)

const emit = defineEmits<{
  /** Reuses the shell's ONE tab-nav surface. */
  (e: 'navigate-stage', viewKey: string, projectNo?: string): void
  /**
   * The shell owns routing; this view composes no route. `null` means "no handle — open the plain
   * multitable workbench", which is what the legacy tab's own button does. It is never "do nothing".
   */
  (e: 'open-multitable', target: { sheetId: string; viewId: string; yidaSettings?: true } | null): void
  /** Mirrors the opened project into the shell's `?projectNo=` query. */
  (e: 'select-project-no', projectNo: string): void
  (e: 'batch-history-opened'): void
  /** The list's filters changed. The shell mirrors them into the URL. */
  (e: 'list-query-change', query: StockPrepListQuery): void
  (e: 'project-deleted'): void
  /**
   * 备料分批拉取第一期 step 4 PR-7: the open project's refresh stanza (values-free tokens / counts / booleans — the
   * parsed board `refresh` key), or null when none is open / the backend sends none. The shell's 物料变更确认 rail
   * count reads it (R-62 ④); nothing values-bearing rides this emit.
   */
  (e: 'refresh-changed', stanza: StockPrepRefreshStanza | null): void
}>()

const { locale } = useLocale()
const auth = useAuth()

function bi(zh: string, en: string): string {
  return locale.value === 'zh-CN' ? zh : en
}

const projectNoInput = ref<string>(props.projectNo ?? '')
const busy = ref(false)
/**
 * A RE-READ IS NOT A TEARDOWN. `busy` covers a first load, where there is nothing on screen to
 * protect; `refreshing` covers a re-read of a board the operator is already looking at. Keeping the
 * two apart is the whole fix for the report that used to vanish the instant a run finished.
 */
const refreshing = ref(false)
const errorCode = ref<string | null>(null)
/**
 * PR-7 (PR-5 pg review N1): the last failure's clamped `details.reason` token (confirmApi.ts) — so the export's
 * `lease_in_flight` / `state` / `not_settled` refusals read as three different sentences. Never a message.
 */
const errorReason = ref<string | null>(null)
/**
 * WHICH VOCABULARY THE LAST FAILURE BELONGS TO. This page mixes a read (the board) with two actions
 * that genuinely write or download (通知下一步, 导出), and 「这一步没有保存成功」 is right for one of
 * those and wrong for the other. The shape is recorded per ACTION rather than assumed per page.
 */
const errorShape = ref<'read' | 'write'>('read')
/**
 * REQUEST GENERATION. Every load takes a ticket; only the newest ticket may write to the page.
 *
 * THE BUG. A refresh triggered by a finishing pull is in flight for a network round trip, and the
 * operator can open a DIFFERENT project inside that window — the 「打开这个项目」 button was not
 * disabled during a refresh, and the refresh branch did not re-check which project it was for. Its
 * response then landed on top of the project they had just opened: the wrong board, silently, with
 * no error and nothing on screen to suggest the numbers belonged to another job.
 */
let loadGeneration = 0
// A background refresh belongs to the current opening. Leaving and reopening the same number starts another.
const projectOpening = ref(0)
const board = ref<StockPreparationProjectBoard | null>(null)
const handoff = ref<StockPreparationHandoffCursor | null | undefined>(null)
const handoffNotice = ref<string>('')
const handoffRefresh = ref<'idle' | 'reading' | 'failed' | 'reopen'>('idle')
const exportEmptyNotice = ref(false)
const projectNoInputEl = ref<HTMLInputElement | null>(null)
const switchProjectEl = ref<HTMLButtonElement | null>(null)
const projectTitleEl = ref<HTMLElement | null>(null)
const settingsTitleEl = ref<HTMLElement | null>(null)
const quickOpen = ref(false)
let quickOpenTrigger: HTMLElement | null = null
const directory = ref<StockPreparationOperatorDirectory | null>(null)
// The shell may display only the name matching its current number, never the full directory.
defineExpose({
  projectNameFor(no: string): string {
    if (!no) return ''
    const current = board.value
    if (current?.projectNo === no && current.tenantId === props.scope.tenantId
      && typeof current.projectName === 'string' && current.projectName.trim()) return current.projectName.trim()
    if (!directory.value || (props.scope.tenantId && directory.value.tenantId !== props.scope.tenantId)) return ''
    const matches = directoryProjects.value.filter(project => project.projectNo === no)
    return matches.length === 1 && typeof matches[0].projectName === 'string' ? matches[0].projectName.trim() : ''
  },
  confirmRuleLeave: () => mayLeave(),
})
const projectDeleteSucceeded = ref(false)
let directoryGeneration = 0
const homeGeneration = ref(0)
/** True once the FIRST directory read has settled (success or failure) — see `directoryLoaded` below. */
const directoryLoaded = ref(false)
/** Why the last directory read failed; null when it did not, or when the server gave no reason. */
const directoryErrorCode = ref<string | null>(null)
/**
 * The number a load actually asked for — frozen at request time, decoupled from the live input.
 *
 * SEEDED FROM THE PROP AT SETUP, not in `onMounted`. `showHome` is derived from this, `onMounted`
 * runs AFTER the first render, and the directory read it awaited added a whole network round-trip on
 * top: a mount carrying `?projectNo=` therefore painted a full screen of task home — its
 * 「这里还没有您的项目」 empty state included — before the workspace replaced it, on every deep link
 * and every tab switch back to 项目备料.
 */
const openedProjectNo = ref<string>((props.projectNo ?? '').trim())
const openingYida = ref(false)
const yidaEntryError = ref(false)
let yidaAttempt = 0
function resetYidaEntry() {
  yidaAttempt++
  openingYida.value = false
  yidaEntryError.value = false
}

watch([openedProjectNo, () => props.projectNo, () => props.scope.tenantId, () => props.scope.workspaceId], () => {
  resetYidaEntry()
}, { flush: 'sync' })

function boardSessionSignature(): string {
  try {
    const session = readAuthSessionSignature()
    const browserScope = readStockPrepBrowserScope()
    if (session === 'invalid' || browserScope === null) return 'invalid'
    return JSON.stringify([
      session,
      browserScope,
      localStorage.getItem('user_permissions'),
      localStorage.getItem('user_roles'),
    ])
  } catch {
    return 'invalid'
  }
}

let boardSession = boardSessionSignature()
let disposed = false
/** R-11: the 宜搭 entries follow the same session snapshot, re-read whenever that snapshot changes. */
const yidaEntriesVisible = ref<boolean>(canOpenStockPrepYidaEntries(auth.getAccessSnapshot()))
function checkBoardSession(): boolean {
  if (disposed) return true
  const current = boardSessionSignature()
  if (current === boardSession) return current === 'invalid'
  boardSession = current
  resetYidaEntry()
  yidaEntriesVisible.value = canOpenStockPrepYidaEntries(auth.getAccessSnapshot())
  invalidateStockPreparationOperatorHomeDirectory(props.scope)
  resetHomeContext()
  return true
}

/** First-time setup is one per deployment and lives under 「数据来源与体检」. */
async function openYidaSetup(): Promise<void> {
  if (checkBoardSession() || !yidaEntriesVisible.value) return
  requestYidaSetupOpen()
  emit('navigate-stage', 'install')
  // The page over there took the request while it mounted. If the way out was refused, nobody may take it later.
  await nextTick()
  takeYidaSetupOpen()
}

function onAdvancedToggle(event: Event) {
  advancedOpen.value = (event.target as HTMLDetailsElement).open
}

async function openYidaSettings() {
  if (checkBoardSession() || !yidaEntriesVisible.value || openingYida.value || busy.value) return
  const project = openedProjectNo.value
  const generation = homeGeneration.value
  const providedApi = props.projectTargetApi
  const target = projectBatchesSheetId.value
  const attempt = ++yidaAttempt
  const current = () => attempt === yidaAttempt && !checkBoardSession() && generation === homeGeneration.value
    && providedApi === props.projectTargetApi && project === openedProjectNo.value && project === board.value?.projectNo
    && (!target || target === projectBatchesSheetId.value) && canOpenStockPrepYidaEntries(auth.getAccessSnapshot())
  openingYida.value = true
  yidaEntryError.value = false
  try {
    const verified = await projectTargetClient().readVerifiedYidaSheet?.(project, target, current)
    if (!current()) return
    if (!verified || (projectBatchesSheetId.value && verified.sheetId !== projectBatchesSheetId.value)) {
      yidaEntryError.value = true
      return
    }
    emit('open-multitable', { sheetId: verified.sheetId, viewId: verified.viewId, yidaSettings: true })
  } catch {
    if (current()) yidaEntryError.value = true
  } finally {
    if (attempt === yidaAttempt) openingYida.value = false
  }
}

const stopBoardSessionSwitch = onAuthSessionSwitch(checkBoardSession)
window.addEventListener('storage', checkBoardSession)
window.addEventListener('focus', checkBoardSession)
onBeforeUnmount(() => {
  disposed = true
  loadGeneration++
  projectTargetGeneration++
  directoryGeneration++
  projectTargetListGeneration++
  stopBoardSessionSwitch()
  window.removeEventListener('storage', checkBoardSession)
  window.removeEventListener('focus', checkBoardSession)
})

// ---------------------------------------------------------------------------
// P0-2/P0-3/P0-6 — the task-oriented home page, the "下一步" bar, and the shared posture badge.
// ---------------------------------------------------------------------------

/**
 * No project open yet — 设计稿 §2.3: `?projectNo=` empty renders the home page, in the SAME tab.
 *
 * `openedProjectNo` is seeded SYNCHRONOUSLY (see `onMounted`) rather than after the directory read
 * resolves. Deriving this from a value that only arrives one network round-trip later meant a mount
 * carrying `?projectNo=` painted a whole screen of task home — 「这里还没有您的项目」 and all —
 * before swapping to the workspace, on every single tab switch back to 项目备料.
 */
const showHome = computed<boolean>(() => openedProjectNo.value === '')

/**
 * D1=A's local half, read ONCE per mount and handed down — the home page never touches storage
 * itself. Re-read (not mutated in place) after each write so the card list reflects what this
 * browser just learned without a second component owning the same state.
 */
const recentProjects = ref<StockPrepRecentProjectEntry[]>(readStockPrepRecentProjects(props.scope))

/** Numbers this browser remembers that the directory does not carry — the F1 gap, for the datalist. */
const memoryOnlyProjectNos = computed<string[]>(() => {
  const known = new Set(directoryProjects.value.map((project) => project.projectNo ?? ''))
  return recentProjects.value.map((entry) => entry.projectNo).filter((no) => !known.has(no))
})

/** The composed sync panel's own report, mirrored up here ONLY so the "下一步" bar can read it. */
const syncReport = ref<StockPreparationProjectSyncReport | null>(null)
const processingHistoryRevision = ref(0)
const receivedArchiveRevision = ref(0)
const syncBusy = ref(false)
const syncPanelEl = ref<InstanceType<typeof StockPreparationProjectSyncPanel> | null>(null)
/** This project's sheet; null = no line (switch off, unreadable, or not loaded yet). */
const projectTarget = ref<StockPrepProjectTargetState | null>(null)
const progressUnknown = ref(true)
const pullingProjectNo = ref('')
const homePanelEl = ref<{ focusPullFeedback(): void } | null>(null)
const pullError = ref('')
const pullNotice = ref('')
const pendingSharedRecreations = reactive(new Map<string, string>())
let homePullRequest = 0

function rememberSharedRecreation(project: string, deletionId: string | null): void {
  if (checkBoardSession() || project !== (openedProjectNo.value || pullingProjectNo.value)) return
  if (deletionId) pendingSharedRecreations.set(project, deletionId)
  else pendingSharedRecreations.delete(project)
}

function clearHomePull(): void {
  homePullRequest++
  pullingProjectNo.value = ''
  pullError.value = ''
  pullNotice.value = ''
}
const projectBatchesEl = ref<InstanceType<typeof StockPreparationProjectBatches> | null>(null)

// ---------------------------------------------------------------------------
// P1-2 (§6.2 P1-2, 线框 C/D) — Panel 2: 就地展开 embedded 队列 + 进度条.
// ---------------------------------------------------------------------------

/**
 * Collapsed by default — 线框 C's own P1 marginal note tags the expand toggle as the whole of what P1
 * adds here. Session-local (not remembered across a mount): the composed queue's own contract is "no
 * onMounted, no watcher firing on mount — it loads when the operator asks" (see its P0-1 comment), and
 * a panel that reopened itself already-expanded on every visit would fetch on the operator's behalf
 * without being asked, the exact thing that contract exists to avoid.
 */
const confirmPanelExpanded = ref(false)
function toggleConfirmPanel(): void {
  if (confirmPanelExpanded.value && confirmQueueEl.value?.mayLeave() === false) return
  confirmPanelExpanded.value = !confirmPanelExpanded.value
}
/** I-3 (线框 C 面板 2) — the standing sentence, from the shared word table so the panel and the
 *  「下一步」 bar cannot end up describing the same closing step in two different ways. */
const confirmPanelNote = STOCK_PREP_CONFIRM_PANEL_NOTE
const confirmQueueEl = ref<InstanceType<typeof StockPreparationConfirmationQueueView> | null>(null)
/** The panel's own <section>, so the 「下一步」 bar can scroll to it after opening it. */
const confirmPanelEl = ref<HTMLElement | null>(null)
/**
 * THE composed queue's OWN response — forwarded up by its `queue-changed` emit, not fetched a second
 * time here and not the same number as `board.pendingDecisionCount` (that counts STILL-OPEN rows
 * only; the progress bar below needs confirmed-vs-pending, which only the queue's `byStatus` carries).
 */
const embeddedQueue = ref<StockPreparationDecisionQueue | null>(null)

/**
 * THE PANEL'S ANSWER COMES BACK TO THE WHOLE PAGE, not just to the progress bar.
 *
 * Before this, confirming a row inside 面板 2 left four numbers on one screen disagreeing: the status
 * card, the panel's own 「(N)」 and the 「下一步」 bar all read `board.pendingDecisionCount`, whose last
 * read happened before the panel was even expanded, while the progress bar under them read the live
 * queue. So the page could say 「等您拿主意 (2)」 directly above 「已处理 2 / 共 2」.
 *
 * `board.pendingDecisionCount` and this `byStatus.pending` are the same quantity from the same table —
 * the directory tallies ledger rows with `status = pending` for this projectNo
 * (stock-preparation-operator-project-directory.cjs's `pendingDecisionCountsByProjectNo`), which is
 * what `byStatus.pending` counts for an unfiltered LIST (and embedded hides the status filter, so it
 * is always unfiltered here). A difference therefore means the board's copy is STALE, and the fix is
 * to re-read it.
 *
 * NO FEEDBACK LOOP: `reloadBoard` re-reads the BOARD, never the queue, so it cannot cause another
 * `queue-changed`. Worst case — a deployment where the two numbers genuinely disagree — this costs
 * one board re-read per queue response, not a loop.
 */
function onEmbeddedQueueChanged(next: StockPreparationDecisionQueue | null): void {
  embeddedQueue.value = next
  const byStatus = next?.byStatus
  if (!byStatus) return
  const pending = typeof byStatus.pending === 'number' ? byStatus.pending : 0
  const current = board.value
  // PR-7: the queue counts LEDGER rows; compare against the board's ledger part, never the union with holds
  // (which would re-read the board on every queue response of a governed project).
  if (current === null || ledgerPending.value === pending) return
  // §4.2 rule 4 ON THE IN-PLACE PATH. Its wording is 「本次会话内 pending 归零」, and until now the ONLY
  // way that could be observed was `watch(board.pendingDecisionCount)` after a tab round-trip, which
  // this path never makes — so 「都确认完了。再同步一次」, the step the design calls 「每天漏得最多的
  // 一步」, would never have fired for the operator who confirmed without leaving the page. Set from
  // the transition itself (was > 0, is now 0), so it cannot latch on a project that was already clear.
  if (pending === 0 && ledgerPending.value > 0) justConfirmedFlag.value = true
  void reloadBoard()
}

/** 进度条 (P1-2) — confirmed vs. pending, straight off `byStatus`. `null` (no bar) until the composed
 *  queue has actually answered once, or when there is nothing to show a ratio of (0 of 0). */
const confirmProgress = computed<{ confirmed: number; pending: number; total: number; percent: number } | null>(() => {
  const byStatus = embeddedQueue.value?.byStatus
  if (!byStatus) return null
  const confirmed = typeof byStatus.confirmed === 'number' ? byStatus.confirmed : 0
  const pending = typeof byStatus.pending === 'number' ? byStatus.pending : 0
  const total = confirmed + pending
  if (total <= 0) return null
  return { confirmed, pending, total, percent: Math.round((confirmed / total) * 100) }
})

/**
 * THE ONE LOAD THIS PANEL SUPPLIES. The composed queue never loads on its own mount (see above), so
 * expanding Panel 2 has to be the "operator asked" moment — fired once, exactly when a fresh instance
 * of the queue actually mounts (the toggle just flipped true, or a NEW project opened while it was
 * already expanded — `loadBoard`'s non-refresh path nulls `board`, tearing this whole section down and
 * rebuilding it). A project switch AFTERWARDS is already covered by the queue's own P0-1 prop watcher,
 * which this same instance keeps: no second wiring of "what does a project change mean" here.
 */
watch(confirmQueueEl, (instance) => {
  if (instance) void instance.loadQueue()
})

/** P1-2: put 面板 2 in front of the operator after the 「下一步」 bar opens it. Same try/catch as every
 *  other scroll on this page — jsdom implements no `scrollIntoView` at all. */
async function scrollToConfirmPanel(): Promise<void> {
  await nextTick()
  try {
    confirmPanelEl.value?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
  } catch {
    // jsdom / an older browser without smooth-scroll support: no-op, never a thrown error.
  }
}

/**
 * P1-2 (线框 D ④) — 「回到上面再同步一次」 in embedded mode. The parent already IS "上面": this page
 * composes the queue in place, so asking the shell to switch to a tab the operator is already looking
 * at would be a no-op dressed as an action.
 *
 * IT ACTUALLY RUNS THE SYNC, for exactly the reason `onNextStepAction`'s own pull/resync branch does
 * (see its comment): a button labelled 再同步一次 that only scrolled would put two near-identically
 * worded buttons on one screen with the upper one doing the work — the 「which of these do I press」
 * this redesign exists to delete. It scrolls FIRST so the operator watches the run they just started,
 * on the panel that reports it.
 *
 * NEVER AN UNEXERCISABLE PRESS. The composed queue renders this button only for a caller who passes
 * `canOpenStockPrepProjectBoard` (operate ∧ read); `canRunStockPrepProjectSync` is one rung ABOVE
 * that since R-33 (pull ∧ operate ∧ read, or platform admin), and `nextStep` below strips the
 * pull/resync action for a caller who fails it — so every caller who can see this button can run
 * it. The panel's own `run` re-checks permission and busy state anyway; this adds no second
 * implementation of what 同步 means.
 */
async function onEmbeddedResync(): Promise<void> {
  await nextTick()
  try {
    syncPanelEl.value?.$el?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
  } catch {
    // jsdom / an older browser without smooth-scroll support: no-op, never a thrown error.
  }
  const runButton = (syncPanelEl.value?.$el as HTMLElement | undefined)
    ?.querySelector?.('[data-testid="stock-prep-project-sync-run"]') as HTMLButtonElement | null | undefined
  runButton?.focus()
  void syncPanelEl.value?.run?.()
}

/** §4.2 rule 4: this browser saw a `held` verdict for the currently-open project and has not yet
 *  re-run sync. Cleared the moment a DIFFERENT verdict lands, or a different project is opened. */
const wasHeldPending = ref(false)
/** §4.2 rule 4's OWN condition: pending just hit zero while `wasHeldPending` was true. */
const justConfirmedFlag = ref(false)
/**
 * §4.2 rule 4, THE PART THAT SURVIVES AN UNMOUNT. The only way to clear `pendingDecisionCount` in
 * this release is the confirmation-queue tab, and the shell mounts these tabs with `v-if` — no
 * KeepAlive anywhere in the chain — so going to confirm and coming back destroys and rebuilds this
 * whole component. Every session-local flag above is therefore guaranteed to be false at exactly the
 * moment rule 4 is supposed to fire, and the operator would instead be told 「数据都在多维表里了」
 * about rows that were never written. This ref carries the one fact that has to outlive the unmount,
 * read out of the SAME 本机记忆 D8 already sanctions (a closed enum key, nothing else), and captured
 * BEFORE this mount's own `watch(posture)` overwrites it.
 */
const rememberedHeld = ref(false)

const missingComponentsCount = computed<number>(() => {
  const list = syncReport.value?.missingComponents
  if (!list) return 0
  if (list.items.length === 0 && list.distinctCount <= 0) return 0
  return list.distinctCount > 0 ? list.distinctCount : list.items.length
})

const directoryProjects = computed<StockPreparationOperatorProject[]>(() => {
  // `Array.isArray` rather than a truthiness check: a degraded or partial payload must leave the
  // operator with an empty list, never a blank page from a thrown computed.
  const projects = directory.value && Array.isArray(directory.value.projects) ? directory.value.projects : []
  return projects.filter((project) => typeof project.projectNo === 'string' && project.projectNo.length > 0)
})

/**
 * MAY THIS CALLER PRESS 从PLM拉取数据 — the same predicate the composed panel gates its own control
 * on, so the empty state below can never point at a button this caller does not have.
 */
const canRunPull = computed<boolean>(() => canRunStockPrepProjectSync(auth.getAccessSnapshot()))

/** The project whose board read has ended, well or not. */
const boardAnsweredFor = ref('')
/** The board's 404 also stands for a table it could not read. This project's sheet is counted on its own. */
const boardUnreadable = computed(() => !board.value && projectTarget.value?.status === 'active' && projectTarget.value.rowCount !== 0)

/**
 * WHICH empty state, if any — decided by #5445's pure helper rather than inline, so the copy and the
 * condition it belongs to cannot drift apart. `pendingRowCount` is 1 when a board is in hand, which
 * is how the helper is told "there is something to show, render no empty state at all".
 */
const emptyPlain = computed<StockPrepPlainEntry | null>(() => {
  // Nothing is known about the table while the page is still reading.
  if (board.value || busy.value) return null
  if (openedProjectNo.value === '') return null
  // The account was refused, which the line above says. That is no reason to pull anything.
  if (stockPrepAccountRefusalPlain(errorCode.value)) return null
  // The next-step bar and the pull panel say that this project is being written, and that leaving would stop it.
  if (largeBomRunning.value) return null
  // The first pull was stopped or broke off. The next-step bar says what to do.
  if (pullGap.value) {
    const gap = PULL_INCOMPLETE[pullGap.value]
    return rowsUnread.value
      ? { zh: `${gap.zh}。`, en: `${gap.en}.` }
      : { zh: `${gap.zh},表里还没有数据。`, en: `${gap.en}; the table is still empty.` }
  }
  if (boardUnreadable.value) {
    return {
      zh: '暂时读不到这个项目的数据。读不到不等于没有。',
      en: 'The data of this project cannot be read right now. That does not mean there is none.',
      zhNext: '请过一会儿再看;一直这样,请联系管理员。',
      enNext: 'Look again in a while. If it stays like this, contact an administrator.',
    }
  }
  // Not known before the board has answered, nor after another failure than its own 404.
  if (boardAnsweredFor.value !== openedProjectNo.value) return null
  if (errorCode.value && errorCode.value !== 'STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND') return null

  // THE ANSWER IS RIGHT BELOW THIS SENTENCE, so say so.
  //
  // The directory's three-way empty state was written for the CONFIRMATION QUEUE, where there is no
  // pull button and 「请管理员先把项目同步进来」 is genuinely the next step. On this page that is a
  // dead end pointing away from the fix: 从PLM拉取数据 renders directly underneath, and this operator
  // may press it. Sending them to find an administrator when the control is six inches below is the
  // same class of wrong answer as 「都清了」 for a project nobody has ever heard of.
  //
  // So the board says the honest thing FIRST — this number has no data here yet — and names the
  // control. The 「请联系拉取人员」 sentence is kept for the one case where it is true: the pull panel
  // is absent because this caller may not press it. Since R-33 (2026-10-08) that is every floor
  // operator — pulling belongs to a holder of `stock-prep:pull` (the 拉取人员), a `stock-prep:admin`
  // or a platform administrator — so the sentence names the 拉取人员 first, never 「备料操作权限」,
  // which the reader already holds.
  if (canRunPull.value) {
    return {
      zh: `这个项目号在您这里还没有数据。`,
      en: 'There is no data for this project number here yet.',
      zhNext: '点击下面的「从PLM拉取数据」查询项目。新项目找到可拉取的物料后，会自动建表并试算，供您确认写入。',
      enNext: 'Use 从PLM拉取数据 below to check PLM. For a new project with available materials, the table is created and changes are previewed for confirmation.',
    }
  }
  return {
    zh: '这个项目号在您这里还没有数据,而拉取数据不是您能做的一步。',
    en: 'There is no data for this project number here yet, and pulling it in is not a step you can run.',
    zhNext: '请联系拉取人员(或平台管理员)把它拉进来;也请顺便核对一下号码有没有打错。',
    enNext: 'Please contact a pull operator (拉取人员) — or a platform administrator — to pull it in, and check the number for a typo while you are at it.',
  }
})

/**
 * THE FAILURE SENTENCE, and which table it comes from. A board read that failed says so as a READ;
 * an export or a handoff that failed keeps the write vocabulary the rest of this workbench uses.
 */
const errorText = computed<StockPrepPlainEntry>(() => {
  const code = errorCode.value
  if (!code) return stockPrepBoardErrorPlain('')
  return errorShape.value === 'write' ? stockPrepErrorPlain(code, errorReason.value) : stockPrepBoardErrorPlain(code)
})

/**
 * 「复制这条报错」(P0-5, I-21). The payload is the CODE plus one committed sentence — never the prose
 * above it, and never anything the server sent — so a person can paste it into a chat without
 * carrying a project number or a part out of the system with it.
 */
const errorCopyLabel = ref<'copy' | 'copied'>('copy')
let errorCopyResetTimer: ReturnType<typeof setTimeout> | null = null
async function copyError(code: string): Promise<void> {
  // Guarded: `copyTextToClipboard`'s fallback calls `document.execCommand`, which a host without any
  // copy mechanism (jsdom included) may not implement at all rather than answering `false`.
  let ok = false
  try {
    ok = await copyTextToClipboard(stockPrepErrorCopyText(code, locale.value === 'zh-CN'))
  } catch {
    ok = false
  }
  if (!ok) return
  errorCopyLabel.value = 'copied'
  if (errorCopyResetTimer) clearTimeout(errorCopyResetTimer)
  errorCopyResetTimer = setTimeout(() => { errorCopyLabel.value = 'copy' }, 3000)
}

// #3365「卸载即作废」.
onBeforeUnmount(() => {
  if (errorCopyResetTimer) clearTimeout(errorCopyResetTimer)
  errorCopyResetTimer = null
})

/**
 * The banner is suppressed when the empty state below is already explaining the SAME fact. A 404 on
 * a project number is one event, and rendering it twice — once as "that did not save" and once as
 * "this project has no data yet" — was two answers to one question, one of which was false.
 */
const visibleErrorCode = computed<string | null>(() => {
  const code = errorCode.value
  if (!code) return null
  if ((emptyPlain.value || largeBomRunning.value) && code === 'STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND') return null
  return code
})

/**
 * 表里有多少行 — THE OPERATOR'S OWN EVIDENCE. Counted in the sheet `apply` writes, not in the MVP
 * snapshot tables an administrator archives, because those two answer different questions and only
 * this one answers 「我刚才拉进来了吗?」.
 */
const rowsText = computed<string>(() => {
  const current = board.value
  if (!current) return '—'
  if (!current.pullTargetReady) return bi('备料主表还没建好', 'The stock-preparation table is not set up yet')
  if (current.pulledRowCount === 0) return bi('还没有行', 'No rows yet')
  const atLeast = current.pulledRowCountBounded
  const total = atLeast
    ? bi(`超过 ${current.pulledRowCount} 行`, `more than ${current.pulledRowCount} row(s)`)
    : bi(`${current.pulledRowCount} 行`, `${current.pulledRowCount} row(s)`)
  if (current.activePulledRowCount === current.pulledRowCount) return total
  return bi(
    `${total},其中 ${current.activePulledRowCount} 行还有效`,
    `${total}, ${current.activePulledRowCount} of them still active`,
  )
})

const pullStateText = computed<string>(() => {
  const current = board.value
  if (!current) return '—'
  if (current.pullProgressUnread) return bi('暂时看不到拉取进度，无法导出。请稍后刷新。', 'Pull progress is unavailable. Refresh shortly before exporting.')
  // THE ROWS DECIDE, not the archive's runId. `lastSyncRunId` is written by mvp-persist, which is
  // platform-admin — so on an operator's own successful pull it stays null, and reading it here was
  // what made the bar say 「还没从 PLM 拉过这个项目」 over a table full of rows they had just
  // imported. If there are rows for this project, it has been pulled. That is not an inference.
  // Not from the badge: open decisions come first there, and the write is still unfinished behind them.
  const gap = pullGap.value && PULL_INCOMPLETE[pullGap.value]
  if (gap) {
    if (!current.pullTargetReady) return bi(gap.zh, gap.en)
    return current.pulledRowCount > 0
      ? bi(`${gap.zh},表里现在有 ${current.activePulledRowCount} 行可以用`, `${gap.en}; ${current.activePulledRowCount} usable row(s) in the table now`)
      : bi(`${gap.zh},表里还没有数据`, `${gap.en}; the table is still empty`)
  }
  if (current.pulledRowCount > 0) {
    if (current.activePulledRowCount < current.pulledRowCount) {
      return bi(
        `已拉进来,${current.activePulledRowCount} 行可以用(另有 ${current.pulledRowCount - current.activePulledRowCount} 行已失效)`,
        `Pulled in — ${current.activePulledRowCount} row(s) usable (${current.pulledRowCount - current.activePulledRowCount} no longer active)`,
      )
    }
    return bi(`已拉进来,${current.activePulledRowCount} 行可以用`, `Pulled in, ${current.activePulledRowCount} row(s) usable`)
  }
  if (!current.pullTargetReady) {
    return bi(
      '看不到备料主表,所以说不准拉没拉过',
      'The stock-preparation table cannot be read, so whether it was pulled is unknown',
    )
  }
  return bi('还没从 PLM 拉过这个项目', 'This project has not been pulled from PLM yet')
})

/**
 * 管理员留存的快照 — subordinate, and labelled as somebody else's numbers. Absent is the NORMAL
 * shape for an operator's own run (mvp-persist stayed platform-admin), so absence is stated as
 * "nobody has archived it", never as "nothing was pulled".
 */
const archiveText = computed<StockPrepPlainEntry>(() => {
  const current = board.value
  if (!current || !current.archivedSnapshotPresent) {
    return {
      zh: '管理员还没有为这个项目留存快照 —— 这不影响您上面的数据,只影响「BOM 快照批次与差异」。',
      en: 'An administrator has not archived a snapshot of this project — that does not affect your data above, only “BOM Snapshot Batch & Diff”.',
    }
  }
  return {
    zh: `管理员留存的快照:${current.snapshotBatchCount} 批,${current.heldLineCount} 行卡着、${current.readyLineCount} 行就绪,${current.openExceptionCount} 个未处理的问题。`,
    en: `Administrator's archived snapshot: ${current.snapshotBatchCount} batch(es), ${current.heldLineCount} row(s) held and ${current.readyLineCount} ready, ${current.openExceptionCount} open issue(s).`,
  }
})

/**
 * 轮到谁. Three honest answers, and the first one is the important one: a deployment with no handoff
 * chain must not be told a turn it does not have.
 *
 * ONLY `completed` MEANS DONE. `terminal` is the LAST step being the CURRENT one, not yet handed on —
 * reading it as "finished" told the last handler 「已经走完最后一步」 about the step still in front of them.
 */
const turnText = computed<string>(() => {
  if (handoffRefresh.value === 'reopen') return bi('请重新打开项目，核对交接状态。', 'Reopen the project to check the handoff status.')
  const cursor = handoff.value
  if (cursor === undefined) return bi('暂时读不到交接状态。', 'Handoff status is temporarily unavailable.')
  if (!cursor) return bi('这台系统没有设置流转顺序', 'No handoff order is set up on this system')
  if (cursor.completed) return bi('已经走完最后一步', 'The last step is done')
  const step = cursor.currentStepKey ?? ''
  const position = cursor.stepIndex !== null && cursor.stepCount > 0
    ? bi(`(第 ${cursor.stepIndex + 1}/${cursor.stepCount} 步)`, ` (step ${cursor.stepIndex + 1} of ${cursor.stepCount})`)
    : ''
  if (!step) return bi('还没开始', 'Not started yet')
  if (cursor.isCurrentHandler) return bi(`轮到您了${position}`, `It is your turn${position}`)
  // SOMEBODY ELSE'S STEP, by the desk's name — a bare key like `final_review` tells the floor nothing.
  // The closed step vocabulary (plainLanguage.ts, the same one the queue labels its status line with);
  // a key it does not know keeps today's raw text rather than a guess.
  const plain = stockPrepHandoffStepPlain(step)
  return plain
    ? bi(`${plain.zh}${position}`, `${plain.en}${position}`)
    : bi(`${step}${position}`, `${step}${position}`)
})

const lastExportText = computed<string>(() => {
  const at = board.value?.lastExportAt
  if (!at) return bi('还没导出过', 'Never exported')
  const parsed = new Date(at)
  if (Number.isNaN(parsed.getTime())) return bi('还没导出过', 'Never exported')
  return parsed.toLocaleString(locale.value === 'zh-CN' ? 'zh-CN' : 'en-US')
})

/**
 * 最近变更(来自 PLM) — the latest `lastPlmRefreshAt` the board saw across this project's pulled rows.
 *
 * NOT "上次同步". `lastPlmRefreshAt` is written by the conflict planner's `runPatch`, which only rides
 * along an add/update/inactive DECISION (stock-preparation-conflict-planner.cjs makeAddDecision /
 * makeUpdateDecision / makeInactiveDecision). `makeSkipDecision` — the decision an UNCHANGED row gets
 * — calls no `runPatch` at all, so a sync where nothing changed leaves every row's stamp exactly where
 * the LAST sync that changed something left it. A BOM that has been stable for a week and pulled
 * every day since would show a week-old timestamp here even though the pull ran (and answered
 * "nothing changed") every single day. The label and this tooltip say so; do not read this as
 * "拉取成功的时间" anywhere this value is surfaced.
 *
 * THREE STATES, and the middle one exists only because the scan behind it can be TRUNCATED:
 *   * `lastChangedFromPlmBounded` — the row scan hit its page bound before it could see every row, and
 *     an unordered, offset-paged scan cannot safely report a partial max (a row past the bound could
 *     carry a NEWER stamp than anything seen). This is deliberately NOT the same message as "never
 *     changed" — the data may have changed recently, the page just could not prove it.
 *   * `lastChangedFromPlmAt === null` (not bounded) — no rows carry the stamp yet, or the bound target
 *     does not bind the (optional) `lastPlmRefreshAt` column. `—`, same as every other absent
 *     timestamp on this card.
 *   * otherwise — the timestamp, formatted exactly like `lastExportText`.
 */
const lastChangedFromPlmText = computed<string>(() => {
  const current = board.value
  if (!current) return '—'
  if (current.lastChangedFromPlmBounded) {
    return bi(
      '行数超过看板上限,未统计',
      'Row count exceeds the board scan limit — not counted',
    )
  }
  const at = current.lastChangedFromPlmAt
  if (!at) return '—'
  const parsed = new Date(at)
  if (Number.isNaN(parsed.getTime())) return '—'
  return parsed.toLocaleString(locale.value === 'zh-CN' ? 'zh-CN' : 'en-US')
})

/** I-20: 表里有多少行's tooltip, the design's own worked example. */
const rowsTooltip: StockPrepPlainText = {
  zh: `${STOCK_PREP_TOOLTIP_ROWS_IN_TABLE.zh}${STOCK_PREP_TOOLTIP_TOOLBAR_ROWS_ARE_VIEW_ROWS.zh}`,
  en: `${STOCK_PREP_TOOLTIP_ROWS_IN_TABLE.en} ${STOCK_PREP_TOOLTIP_TOOLBAR_ROWS_ARE_VIEW_ROWS.en}`,
}

const notifyTitle = computed<string>(() => {
  const cursor = handoff.value
  if (!cursor || handoffRefresh.value !== 'idle') return ''
  // An owed notice is this caller's to send even when the turn is somebody else's — the queue's own
  // invitation sentence, so the two surfaces say the same thing about the same state.
  if (stockPreparationHandoffResendableStepKey(cursor)) {
    return bi(
      '上一跳的群通知还没发出去,再点一次「通知下一步」就会补发。',
      'The group notice for the previous step has not gone out yet — press 通知下一步 again and it will be sent.',
    )
  }
  if (!cursor.isCurrentHandler) return bi('现在不是轮到您,所以不用您来通知', 'It is not your turn, so this is not yours to send')
  return ''
})

/**
 * MAY THIS CALLER PRESS 通知下一步 — the confirmation queue's own rule (confirmationQueue.ts
 * `stockPreparationHandoffMayPress`), so the two buttons cannot disagree about who may press.
 *
 * `terminal` is NOT "the chain is done": the server sets it when the LAST step is the current one and
 * has not been handed on (http-routes.cjs, the GET /handoff answer: `terminal: !completed && stepIndex
 * === steps.length - 1`), and pressing it there is what tells 仓库/采购. Only `completed` means nothing
 * is left — except an OWED notice (`resendableStepKey`), which the server offers only to a handler of
 * that hop and which stays theirs to send after the turn, or the whole chain, has moved on.
 * The server re-checks the handler on the POST whatever this says; the page only stops hiding it.
 */
const notifyPressable = computed<boolean>(() => handoffRefresh.value === 'idle' && stockPreparationHandoffMayPress(handoff.value))

/**
 * WHAT A PRESS WOULD SEND, once, for everything that names it: an owed resend (the press sends THAT
 * hop's notice, not the current step's), the LAST step (the press tells 仓库/采购, the queue's H-09),
 * or an ordinary hand-over. The button label and the 「下一步」 bar both read this, so the two
 * controls for one press cannot describe it in two ways.
 */
const notifyTarget = computed<'resend' | 'last-step' | 'next'>(() => {
  const cursor = handoff.value
  if (stockPreparationHandoffResendableStepKey(cursor)) return 'resend'
  if (cursor && cursor.terminal) return 'last-step'
  return 'next'
})

/** The button's words, the queue's own labels. */
const notifyLabel = computed<string>(() => {
  if (notifyTarget.value === 'resend') {
    return bi('通知下一步(补发上一步的群消息)', 'Tell the next person (resend the previous step’s message)')
  }
  if (notifyTarget.value === 'last-step') return bi(STOCK_PREP_NOTIFY_LAST_STEP_LABEL.zh, STOCK_PREP_NOTIFY_LAST_STEP_LABEL.en)
  return bi('通知下一步', 'Tell the next person')
})

/** What is known about the last pull: from the project's own table, or from the board when all projects share one. */
const lastPull = computed(() => projectTarget.value ?? board.value)
/**
 * P0-6: the workspace title's own posture badge — the second of the "三处同词一致" call sites, fed
 * from THIS page's own live `board` + the composed sync panel's `busy`/report state (via `syncBusy`/
 * `missingComponentsCount` above).
 */
const posture = computed<StockPrepPosture>(() => {
  const stanza = refreshStanza.value
  return stockPrepPosture({
    busy: syncBusy.value || largeBomRunning.value,
    // PR-7: the LEDGER part only — holds are a puller's work, said by the banner and the refresh posture below.
    pendingDecisionCount: ledgerPending.value,
    missingComponentsCount: missingComponentsCount.value,
    pulledRowCount: board.value?.pulledRowCount ?? 0,
    progressUnknown: progressUnknown.value || board.value?.pullProgressUnread === true,
    lastPullOutcome: progressUnknown.value ? null : lastPull.value?.lastPullOutcome,
    lastPullCode: lastPull.value?.lastPullCode,
    // PR-7 (#6566 review N5): `settled`, NEVER `exportAllowed` — a complete-but-unsettled project is 「待核对」.
    // Absent stanza (older backend): no refresh input at all, so the posture is exactly the pre-PR-5 one.
    ...(stanza
      ? {
        refreshStatus: stanza.status,
        refreshSettled: stanza.settled,
        refreshPendingConfirmCount: stanza.counts?.pendingConfirm ?? 0,
      }
      : {}),
  })
})

/**
 * 备料分批拉取第一期 step 4 PR-7 — THE BOARD'S REFRESH STANZA (design §13; plan §8). Parsed once; `null` when the
 * backend sends none (pre-PR-5: the page is exactly what it was), the `unreadable` stanza for anything malformed.
 */
const refreshStanza = computed<StockPrepRefreshStanza | null>(() => parseStockPrepRefreshStanza(board.value?.refresh))
const largeBomRunning = computed<boolean>(() => syncPanelEl.value?.largeBomRunning === true)
/** Why the table does not hold what the last pull should have written; null while that is not known. */
const pullGap = computed<StockPrepPullGap | null>(() => stockPrepPullGap({
  lastPullOutcome: progressUnknown.value ? null : lastPull.value?.lastPullOutcome,
  lastPullCode: lastPull.value?.lastPullCode,
  refreshStatus: refreshStanza.value?.status,
}))
/** Not known whether the table holds rows. The board answers 404 for an unreadable table too, so then the sheet's own count decides. */
const rowsUnread = computed<boolean>(() => (board.value ? !board.value.pullTargetReady : projectTarget.value?.rowCount !== 0))
/** The project whose sheet state was read since the last pull on this page. */
let progressReadFor = ''
watch(() => syncBusy.value || largeBomRunning.value, () => { progressReadFor = '' }, { flush: 'sync' })
/** 「物料变更确认」 is the PULL tier exactly — the six routes' own gate (R-62 ①). */
const canOpenRefreshQueue = computed<boolean>(() => {
  // The access snapshot also comes from storage, outside Vue's dependency tracking.
  void homeGeneration.value
  return canOpenStockPrepRefreshQueue(auth.getAccessSnapshot())
})
const projectBatchesSheetId = computed(() => {
  const target = projectTarget.value
  if (!openedProjectNo.value || board.value?.projectNo !== openedProjectNo.value || target?.status !== 'active') return null
  return target.sheetId
})
const canOpenProjectBatches = computed(() => canOpenRefreshQueue.value && !!projectBatchesSheetId.value)

function projectBatchesCurrent(): boolean {
  return !checkBoardSession() && !!projectBatchesSheetId.value
    && canOpenStockPrepRefreshQueue(auth.getAccessSnapshot())
}

function openProjectBatches(): boolean {
  const picker = projectBatchesEl.value
  if (!picker || !projectBatchesCurrent()) return false
  void picker.openProjectBatches()
  return true
}

// The board and its active target arrive independently. Only the mounted
// picker can accept the request. The operator still chooses the batch.
watch([() => props.openBatchHistory, projectBatchesEl], ([requested, picker]) => {
  if (requested && picker && openedProjectNo.value === props.projectNo.trim()
    && projectTargetHomeGeneration.value === homeGeneration.value && openProjectBatches()) emit('batch-history-opened')
}, { flush: 'post' })
/**
 * The board's 「等您拿主意」 is LEDGER work only (R-62 ⑥): since PR-5 `board.pendingDecisionCount` is the union of
 * the ledger's pending rows and the open holds; the holds are a puller's, shown by the banner. For an absent /
 * unreadable stanza `ledger === board.pendingDecisionCount`, so every pre-PR-7 fixture renders unchanged.
 */
const pendingSplit = computed(() => stockPrepPendingSplit(board.value, refreshStanza.value))
const ledgerPending = computed<number>(() => {
  const report = syncReport.value
  // A held pull can queue decisions before the board has any rows to report.
  if (pendingSplit.value.ledger > 0) return pendingSplit.value.ledger
  if (report?.verdict === 'held' && !justConfirmedFlag.value) return report.queuedDecisionCount
  if (!board.value && !report && errorCode.value === 'STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND') {
    return homePendingWork(directory.value, props.scope.tenantId).get(openedProjectNo.value)?.ledger ?? 0
  }
  return 0
})
/** The banner, for EVERYONE who can open the board; `null` (no element) for absent / not_governed / complete ∧ settled. */
const refreshBanner = computed<StockPrepRefreshBanner | null>(() => stockPrepRefreshBanner(refreshStanza.value, { canOpenQueue: canOpenRefreshQueue.value }))
/**
 * 批次标识 BI-3 — the board's pull-batch stanza, parsed once; `null` (nothing renders) when the server sends none, which
 * is every board while the switch is off (C6).
 */
const pullBatchBoard = computed<StockPrepPullBatchBoard | null>(() => parseStockPrepPullBatchBoardStanza(board.value?.pullBatch))
const pullBatchLine = computed<StockPrepPlainEntry | null>(() => (pullBatchBoard.value ? stockPrepPullBatchBoardLine(pullBatchBoard.value) : null))
const pullBatchMeaning = computed<StockPrepPlainText[]>(() => (
  pullBatchBoard.value ? stockPrepPullBatchMeaning(pullBatchBoard.value.rule, pullBatchBoard.value.state) : []
))

function openRefreshQueue(): void {
  if (checkBoardSession() || !canOpenStockPrepRefreshQueue(auth.getAccessSnapshot())) return
  emit('navigate-stage', 'refresh-queue')
}

/**
 * P0-3: the "下一步" bar's input — every field already lives on this page or the composed panel; see
 * operatorNextStep.ts's own header for why this adds no fetch. `null` while no project is open, or
 * while a genuine read failure is already showing its own red banner (G3: that banner is the answer;
 * a second, guessed suggestion underneath it would contradict it — a `boardFound: false` reading of a
 * 500 would wrongly say "never pulled").
 */
const nextStep = computed<OperatorNextStepResult | null>(() => {
  if (!openedProjectNo.value || visibleErrorCode.value || (busy.value && !board.value)) return null
  if (boardUnreadable.value && !largeBomRunning.value && !pullGap.value && ledgerPending.value <= 0) return null
  if (posture.value.key === 'unknown' || (progressUnknown.value && syncBusy.value && !largeBomRunning.value)) return null
  const stanza = refreshStanza.value
  const step = operatorNextStep({
    boardFound: board.value !== null,
    pulledRowCount: board.value?.pulledRowCount ?? 0,
    rowsUnread: rowsUnread.value,
    missingComponentsCount: missingComponentsCount.value,
    // PR-7: rule 3 reads the LEDGER part only; the holds go to rule 3b below.
    pendingDecisionCount: ledgerPending.value,
    justConfirmed: justConfirmed.value,
    // PR-7: rule 3b — the stanza's values-free inputs (absent: the rule never fires).
    refreshStatus: stanza ? stanza.status : null,
    refreshSettled: stanza ? stanza.settled : false,
    refreshPendingConfirmCount: stanza?.counts?.pendingConfirm ?? null,
    canOpenRefreshQueue: canOpenRefreshQueue.value,
    hasExported: Boolean(board.value?.lastExportAt),
    // The SAME rule as the button, so the bar never offers a press the button refuses — or says
    // 「没有等您的事」 above a last step that is still waiting on this operator.
    isCurrentHandler: notifyPressable.value,
    // …and the SAME words as the button: on the last step both say 「通知仓库和采购」.
    handoffLastStep: notifyTarget.value === 'last-step',
    // R-33: the SAME predicate as the pull button, so the two pull-driving sentences name the
    // 拉取人员 for a floor operator instead of telling them to press a button they do not have.
    canPull: canRunPull.value,
    pullGap: pullGap.value,
    backgroundPullRunning: largeBomRunning.value,
  })
  // R-11 again: a control the caller cannot exercise is ABSENT, not disabled and not silently inert.
  // Both sync-driving actions are gated by the same predicate the composed panel gates its own run
  // button with, so the bar can never offer a button whose click would be swallowed. The SENTENCE
  // still renders — knowing what the next step is remains useful to someone who has to ask a
  // colleague to press it, and the panel below says in words who that is.
  if ((step.action === 'pull' || step.action === 'resync' || step.action === 'check') && !canRunPull.value) {
    return { ...step, action: null, actionZh: '', actionEn: '' }
  }
  // Another project is still being written from this page: the panel below says so, and no pull starts meanwhile.
  if ((step.action === 'pull' || step.action === 'resync') && syncPanelEl.value?.writingProjectNo) {
    return { ...step, action: null, actionZh: '', actionEn: '' }
  }
  // PR-7: 「物料变更确认」 is the PULL tier exactly — absent, not disabled, for anyone else (R-11).
  if (step.action === 'go-refresh-queue' && !canOpenRefreshQueue.value) {
    return { ...step, action: null, actionZh: '', actionEn: '' }
  }
  return step
})

// An operator can still see reports, warnings and first-pull guidance. Only suppress
// the empty intake controls when the board positively confirms a ready table.
const quietReadOnlyBoard = computed(() => !canRunPull.value && board.value?.pullTargetReady
  && posture.value.key === 'ready' && !refreshBanner.value && !errorCode.value
  && !busy.value && !refreshing.value && !syncBusy.value && !syncReport.value
  && (!projectTarget.value || projectTarget.value.status === 'active') && targetRecheck.value === 'idle'
  && (nextStep.value?.key === 'fill' || nextStep.value?.key === 'notify' || nextStep.value?.key === 'clear'))
const primaryOpensFillTarget = computed(() => quietReadOnlyBoard.value && nextStep.value?.action === 'open-fill'
  && !!board.value?.fillTarget && !!composedFillTarget.value)

/**
 * §4.2 rule 4's real condition: everything this browser knows says the operator has just finished
 * confirming and has not yet re-synced. Either half is enough — the live one for "confirmed without
 * leaving the tab" (P1's embedded panel), the remembered one for the only path P0 actually has.
 * `pulledRowCount > 0` keeps it off a project that has never been pulled at all, where rule 1 owns
 * the bar.
 */
const justConfirmed = computed<boolean>(() => {
  if (justConfirmedFlag.value) return true
  if (!rememberedHeld.value) return false
  if (syncReport.value) return false // a run landed in THIS mount; its verdict is the newer fact
  const current = board.value
  return current !== null && ledgerPending.value === 0 && current.pulledRowCount > 0
})

// justConfirmed tracking (§4.2 rule 4), SESSION-LOCAL and reset whenever a different project opens.
watch(openedProjectNo, () => {
  wasHeldPending.value = false
  justConfirmedFlag.value = false
  syncReport.value = null
  syncBusy.value = false
  // P1-2: 面板 2 collapses with everything else. Left expanded it would pull the new project's queue
  // before being asked (the composed view's contract is "it loads when the operator asks"), and left
  // populated its `embeddedQueue` would draw the PREVIOUS project's progress bar over the new page
  // for as long as the new request took — or forever, if that request failed.
  confirmPanelExpanded.value = false
  embeddedQueue.value = null
})

watch(syncReport, (report) => {
  if (!report) return
  // A hold with nothing waiting on 「数据冲突确认」 is not something the operator can finish there.
  wasHeldPending.value = report.verdict === 'held' && report.pendingConfirmCount > 0
  justConfirmedFlag.value = false
  rememberedHeld.value = false
})

watch(() => pendingSplit.value.ledger, (count) => {
  if (wasHeldPending.value && count === 0) {
    justConfirmedFlag.value = true
    wasHeldPending.value = false
  }
})

// P0-6/D8: refresh this browser's memory of the open project's posture whenever it actually changes —
// see operatorHomeMemory.ts for what is (and is not) stored.
//
// ONLY FOR A PROJECT THAT REALLY RESOLVED. Without the `board` guard a mistyped number would 404,
// leave `board` null, settle on 「还没拉过」 and be remembered forever: the home page would grow a
// permanent junk card per typo, and 30 of them would evict every real entry.
// PR-7 (R-62 ④): the shell's 物料变更确认 rail count follows the OPEN project's stanza — values-free, null when none.
watch(refreshStanza, (stanza) => {
  emit('refresh-changed', stanza)
}, { immediate: true })

watch(posture, (value) => {
  if (!openedProjectNo.value || board.value === null || checkBoardSession()) return
  recordStockPrepProjectVisit(openedProjectNo.value, value.key, props.scope)
  recentProjects.value = readStockPrepRecentProjects(props.scope)
})

async function run(work: () => Promise<void>, shape: 'read' | 'write' = 'read', isCurrent: () => boolean = () => true): Promise<void> {
  const opening = projectOpening.value
  busy.value = true
  errorCode.value = null
  errorReason.value = null
  errorShape.value = shape
  try {
    await work()
  } catch (error) {
    if (opening !== projectOpening.value || !isCurrent()) return
    const code = (error as { code?: unknown })?.code
    // PR-7: the clamped reason token (StockPreparationConfirmApiError.reason) — already lower_snake or null.
    const reason = (error as { reason?: unknown })?.reason
    errorReason.value = typeof reason === 'string' && /^[a-z][a-z0-9_]{0,47}$/.test(reason) ? reason : null
    // The fallback code differs by shape for the same reason the copy does: an unlabelled read
    // failure must not borrow the confirm surface's "nothing was saved" identity.
    errorCode.value = typeof code === 'string'
      ? code
      : (shape === 'write' ? 'STOCK_PREPARATION_CONFIRM_REQUEST_FAILED' : 'STOCK_PREPARATION_PROJECT_BOARD_READ_FAILED')
  } finally {
    if (opening === projectOpening.value) busy.value = false
  }
}

/** How long the home page waits for the counts of its cards (`loadDirectory`). */
const TARGET_LIST_WAIT_MS = 5000

/**
 * The directory read. Loaded independently of any board read: an operator arriving with nothing typed
 * must still see their own projects in the type-ahead, and a directory failure must not stop a board
 * read that was going to work.
 *
 * IT IS TWO DIFFERENT READS, chosen by which of this component's two faces is on screen — and that
 * split is a CONTRACT, not a preference.
 *
 * This one file is both 今天要处理 (the home page, `showHome`) and 项目备料页 (the workspace, a project
 * open). Only the home page needs the U2 union: its cards, its three-sentence banner and its
 * pull-target-only rows all come from `?includePullTargets=1`. The workspace
 * needs none of it — the only thing it renders off `directory` is the search box's datalist, which
 * the plain archived-project list has always filled.
 *
 * And the union is not free. `stock-preparation-operator-project-directory.cjs` states the cost and
 * the owner's ruling on it in its own header: the scan reads the whole binding sheet and pages by
 * LIMIT/OFFSET, so it is quadratic (~2.5·10⁶ rows touched at the 50,000-row bound), and 「项目备料页
 * does not opt in — it runs its own NARROWED scan and must not also pay an unnarrowed one」. The board
 * already pays a narrowed pull-target read of its own (`readPullTargetRowFacts`). Sending the opted-in
 * call from a workspace mount would charge that scan to every single project an operator opens, which
 * the 5-second throttle cannot help with at all — opening A, then B, then C is minutes apart, so it is
 * three full scans.
 *
 * So: home → the opted-in, throttled wrapper. Workspace → the plain call, byte-for-byte what this view
 * sent before this pass. `watch(showHome)` below covers the one transition that flips faces without
 * remounting.
 */
async function loadDirectory(): Promise<void> {
  // Read the face ONCE, up front: `showHome` can flip while the request is in flight, and a `finally`
  // that re-read it could label the response with the wrong mode.
  const home = showHome.value
  const mine = ++directoryGeneration
  try {
    if (checkBoardSession()) return
    // See operatorHomeDirectory.ts for why the home call opts in and throttles and this page does not.
    const targetList = home
      ? Promise.race([loadProjectTargetList(), new Promise((resolve) => setTimeout(resolve, TARGET_LIST_WAIT_MS))])
      : null
    const next = home
      ? await readStockPreparationOperatorHomeDirectory(props.scope)
      : await readStockPreparationOperatorDirectory(props.scope)
    // The cards take their fill state from this list, which can answer later when edited sheets are counted again.
    // Drawn without it, a project with rows still to fill would read 「可以导出」 for that moment. It never rejects. The
    // server answers within 2.5 seconds; a list that takes much longer must not hold the page, and is drawn when it comes.
    if (targetList) await targetList
    if (mine === directoryGeneration && !checkBoardSession()) {
      if (home && props.scope.tenantId && next.tenantId !== props.scope.tenantId) throw new Error('Directory scope mismatch')
      directory.value = next
      directoryErrorCode.value = null
      if (home && next.deletedRecentProjectNos?.length) recentProjects.value = readStockPrepRecentProjects(props.scope)
    }
  } catch (error) {
    if (mine === directoryGeneration && !checkBoardSession()) {
      directory.value = null
      directoryErrorCode.value = error instanceof StockPreparationConfirmApiError ? error.code : null
    }
  } finally {
    // P0-2: lets the home page tell "the read failed" (directory stays null AFTER this settles) apart
    // from "still loading" (directory is null BEFORE it settles) — see StockPreparationOperatorHome
    // .vue's `directoryAvailable`.
    if (mine === directoryGeneration) directoryLoaded.value = true
  }
}

/**
 * 返回今天要处理 — the ONE transition that changes face without changing component.
 *
 * `goHome` (and the shell's `?projectNo=` dropping for any other reason) clears `openedProjectNo` on a
 * component that is already mounted, so nothing re-runs `onMounted`. Without this the home page would
 * render off whatever directory the WORKSPACE mount fetched — the un-opted-in one — and every U2
 * surface would be silently, permanently dead: the three sentences never appear (their fields are
 * absent, and absent means "unknown, say nothing"), and self-service pull-target projects never show
 * up in the card list. So the moment this view comes home, it re-reads with the opt-in.
 *
 * ONE DIRECTION ONLY. Going the other way — home → a project — keeps the union already in hand, which
 * is a superset of what the workspace needs; re-reading there would pay for less data.
 */
watch(showHome, (isHome) => {
  if (!isHome) return
  quickOpen.value = false
  quickOpenTrigger = null
  resetProjectDirectory()
  void loadDirectory()
})

/**
 * READ ONE PROJECT'S BOARD.
 *
 * `mode: 'refresh'` is the load that happens UNDER the operator — after a pull finishes, while they
 * are reading the four-step report that just appeared. It must not unmount anything.
 *
 * THE BUG THIS FIXES. `@synced="reloadBoard"` fires inside the sync panel's emit, and the first
 * statement of the old loader was `board.value = null`. Vue therefore tore the whole
 * `v-if="board"` subtree down — the composed sync panel with it — BEFORE it had ever rendered the
 * finished report, and rebuilt a fresh panel with empty state once the re-read resolved. The
 * operator watched their own run's result flash out of existence at the moment it succeeded.
 *
 * A refresh now keeps the current board on screen, swaps on success, and — critically — leaves it
 * alone on failure: a background re-read that 500s must not take away numbers that were correct a
 * second ago. A FIRST load still clears, because there is nothing to protect and stale numbers from
 * a different project would be worse than none.
 */
async function loadBoard(projectNo: string, mode: 'open' | 'refresh' = 'open'): Promise<void> {
  if (checkBoardSession()) return
  const mine = ++loadGeneration
  const target = projectNo.trim()
  const stale = () => mine !== loadGeneration || openedProjectNo.value !== target || checkBoardSession()
  const changesProject = openedProjectNo.value !== target
  const refresh = mode === 'refresh' && !changesProject
  // Read the remembered conclusion BEFORE this mount's own `watch(posture)` overwrites it — that
  // watch fires as soon as the board lands, so anything read afterwards would be this mount's own
  // echo rather than what the previous mount left behind. A refresh must not re-read it: by then the
  // entry has already been rewritten, and rule 4 would latch on forever.
  if (!refresh) {
    rememberedHeld.value = target !== ''
      && readStockPrepRememberedPosture(target, props.scope) === 'pending_decision'
  }
  openedProjectNo.value = target
  if (target) projectDeleteSucceeded.value = false
  if (!refresh) {
    // A refresh that is still waiting for an answer belongs to the project just left, and will not end this itself.
    projectOpening.value++
    busy.value = false
    refreshing.value = false
    board.value = null
    handoff.value = null
    handoffNotice.value = ''
    handoffRefresh.value = 'idle'
    exportEmptyNotice.value = false
    projectTarget.value = null
    progressReadFor = ''
    if (changesProject || !lifecycleBusy.value) resetLifecycle()
  }
  if (!target) return
  // S2: this project's sheet state — independent of the board read, silent on failure (switch off is
  // a 404 DISABLED and means "no line", not an error the operator should see).
  const sheetRead = loadProjectTarget(target)
  if (refresh && board.value !== null) {
    refreshing.value = true
    errorCode.value = null
    errorShape.value = 'read'
    try {
      const previousHandoff = handoff.value
      const nextHandoff = await readStockPreparationHandoff({ ...props.scope, projectNo: target })
      if (stale()) return
      const next = await readStockPreparationProjectBoard({ ...props.scope, projectNo: target })
      // The badge reads both answers: a new board beside the earlier sheet state could call an unfinished project ready.
      await sheetRead
      // STALE RESPONSES ARE DROPPED, not rendered. If a newer load started while this one was in
      // flight — the operator opened another project — this answer is about a project nobody is
      // looking at any more, and writing it would silently show them the wrong board.
      if (stale()) return
      board.value = next
      // A read started before an advance must not restore the old handler while the sheet loads.
      if (handoff.value === previousHandoff && handoffRefresh.value !== 'reading'
        && (nextHandoff || handoffRefresh.value === 'idle')) {
        applyHandoffRefresh(previousHandoff, nextHandoff)
      }
    } catch {
      // A BACKGROUND re-read that fails says nothing. The operator did not ask for it, the numbers
      // on screen are still the ones that were correct a moment ago, and an error banner about a
      // request they never made is noise that outlives the failure.
    } finally {
      if (mine === loadGeneration) refreshing.value = false
    }
    return
  }
  await run(async () => {
    // A timed-out or absent handoff leaves the board available without a turn.
    const nextHandoff = await readStockPreparationHandoff({ ...props.scope, projectNo: target })
    if (stale()) return
    const next = await readStockPreparationProjectBoard({ ...props.scope, projectNo: target })
    if (stale()) return
    board.value = next
    handoff.value = nextHandoff
  }, 'read', () => !stale())
  if (!stale()) boardAnsweredFor.value = target
}

/** The one place that actually opens a project — the search box below and the home page above both
 *  funnel through this, so "typed a number" and "clicked a home card" can never diverge in behaviour. */
async function openProjectByNo(no: string): Promise<void> {
  const target = no.trim()
  if (!target) return
  if (target === openedProjectNo.value ? !confirmDrafts(target) : !confirmRuleLeave(target)) return
  projectNoInput.value = target
  emit('select-project-no', target)
  await loadBoard(target)
}

async function openProject(): Promise<void> {
  const target = projectNoInput.value.trim()
  if (!target || busy.value || refreshing.value) return
  const hadFocus = projectNoInputEl.value?.closest('.sp-board__search')?.contains(document.activeElement)
  await openProjectByNo(target)
  if (disposed || openedProjectNo.value !== target || !quickOpen.value) return
  quickOpen.value = false
  quickOpenTrigger = null
  if (hadFocus && projectNoInputEl.value?.closest('.sp-board__search')?.contains(document.activeElement)) {
    (projectTitleEl.value ?? switchProjectEl.value)?.focus()
  }
}

function onProjectNumberEnter(event: KeyboardEvent): void {
  if (event.isComposing) return
  event.preventDefault()
  void openProject()
}

/** 线框 C ①: back to 今天要处理. The shell owns the URL, so this asks it to drop `?projectNo=`;
 *  the prop watcher below then brings this view home, exactly as a browser Back button would. */
function goHome(): void {
  if (confirmRuleLeave()) leaveToHome()
}

function leaveToHome(): void {
  emit('select-project-no', '')
  void loadBoard('')
}

function resetProjectDirectory(): void {
  directoryGeneration += 1
  directory.value = null
  directoryLoaded.value = false
  directoryErrorCode.value = null
  projectTargetListGeneration += 1
  projectTargetList.value = null
}

function resetHomeContext(): void {
  pendingSharedRecreations.clear()
  clearHomePull()
  quickOpen.value = false
  quickOpenTrigger = null
  resetProjectDirectory()
  loadGeneration++
  projectOpening.value++
  busy.value = false
  projectTargetGeneration++
  refreshing.value = false
  homeGeneration.value++
  resetLifecycle()
  recentProjects.value = readStockPrepRecentProjects(props.scope)
  if (showHome.value) {
    projectNoInput.value = ''
    if (boardSession !== 'invalid') {
      // A workspace that is being closed for a session change unmounts before this tick.
      void nextTick(() => { if (!disposed && showHome.value) void loadDirectory() })
    } else directoryLoaded.value = true
  }
}
watch([() => props.scope.tenantId, () => props.scope.workspaceId], resetHomeContext, { flush: 'sync' })

function returnFromDeleteReceipt(): void {
  resetProjectDirectory()
  leaveToHome()
}

const stopProjectDelete = onStockPrepProjectDeleteCommitted(({ projectNo, scope }) => {
  if (scope.tenantId !== props.scope.tenantId) return
  recentProjects.value = readStockPrepRecentProjects(props.scope)
  resetProjectDirectory()
  if (projectNo !== openedProjectNo.value) {
    void loadDirectory()
    return
  }
  projectNoInput.value = ''
  errorCode.value = null
  errorReason.value = null
  refreshing.value = false
  projectDeleteSucceeded.value = true
  emit('project-deleted')
  // The project is gone: there is nothing left to save its rules to.
  leaveToHome()
})
onBeforeUnmount(stopProjectDelete)

async function focusProjectNoInput(): Promise<void> {
  if (!quickOpen.value) quickOpenTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null
  quickOpen.value = true
  await nextTick()
  projectNoInputEl.value?.focus()
}

function closeQuickOpen(): void {
  quickOpen.value = false
  if (quickOpenTrigger?.isConnected) quickOpenTrigger.focus()
  else switchProjectEl.value?.focus()
  quickOpenTrigger = null
}

/** P0-2: a home card / the home page's own fallback input opened a project. */
async function onHomeOpenProject(projectNo: string): Promise<void> {
  if (checkBoardSession()) return
  quickOpen.value = false
  quickOpenTrigger = null
  await openProjectByNo(projectNo)
}

/** 「表设置」 on a home card: the same open, then the section it names. Every other way in stays at the top. */
async function onHomeOpenProjectSettings(projectNo: string): Promise<void> {
  await onHomeOpenProject(projectNo)
  await nextTick()
  // Without a board the error at the top is what to read. And whoever moved on while it loaded is not pulled away.
  if (disposed || openedProjectNo.value !== projectNo.trim() || board.value?.projectNo !== openedProjectNo.value
    || (document.activeElement && document.activeElement !== document.body)) return
  settingsTitleEl.value?.scrollIntoView?.({ block: 'start' })
  settingsTitleEl.value?.focus({ preventScroll: true })
}

async function onHomePullProject(value: string): Promise<void> {
  if (disposed || checkBoardSession() || !showHome.value || pullingProjectNo.value) return
  pullError.value = ''
  pullNotice.value = ''
  if (!canRunPull.value) {
    pullError.value = bi('请联系有拉取权限的同事。', 'Contact a colleague with pull access.')
    return
  }
  const project = typeof value === 'string' ? value.trim() : ''
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/.test(project)) {
    pullError.value = bi('请输入完整、有效的项目号。', 'Enter a complete, valid project number.')
    return
  }
  const request = ++homePullRequest
  const current = () => !disposed && !checkBoardSession() && request === homePullRequest
    && canRunPull.value && showHome.value && pullingProjectNo.value === project
  pullingProjectNo.value = project
  try {
    await nextTick()
    if (!current()) return
    const result = await syncPanelEl.value?.runFromHome()
    if (!current()) return
    if (result) invalidateStockPreparationOperatorHomeDirectory(props.scope)
    if (!result?.open) {
      const message = result?.message || bi('未完成拉取，请重试。', 'Pull did not finish. Try again.')
      if (result?.cancelled) pullNotice.value = message
      else pullError.value = message
      // The page stays on the list, and nothing else re-reads it: without this a sheet the run just created is missing
      // until a reload, under a notice that says it was created.
      if (result?.listChanged) void loadDirectory()
      return
    }
    const session = boardSession
    const generation = homeGeneration.value
    const opening = onHomeOpenProject(project)
    const boardLoad = loadGeneration
    await opening
    if (!disposed && !checkBoardSession() && boardSession === session && homeGeneration.value === generation
      && loadGeneration === boardLoad && openedProjectNo.value === project && result.report) syncReport.value = result.report
  } catch {
    if (current()) pullError.value = bi('未完成拉取，请核对项目号和权限后重试。', 'Pull did not finish. Check the project number and access, then try again.')
  } finally {
    if (request === homePullRequest) {
      pullingProjectNo.value = ''
      await nextTick()
      if (request === homePullRequest && (pullError.value || pullNotice.value)) homePanelEl.value?.focusPullFeedback?.()
    }
  }
}

watch([openedProjectNo, canRunPull], clearHomePull, { flush: 'sync' })

/** Bind the project and regular queue in a single navigation, without a speculative board read. */
function onHomeOpenProjectInQueue(projectNo: string): void {
  if (checkBoardSession() || !showHome.value || !directoryLoaded.value) return
  const work = homePendingWork(directory.value, props.scope.tenantId).get(projectNo)
  if (!work?.ledger) return
  emit('navigate-stage', 'confirmation-queue', projectNo)
}

/** One shell navigation binds the project and queue together. No speculative board or private hold read. */
function onHomeOpenProjectInRefresh(projectNo: string): void {
  if (checkBoardSession() || !showHome.value || !directoryLoaded.value || !canOpenStockPrepRefreshQueue(auth.getAccessSnapshot())) return
  const work = homePendingWork(directory.value, props.scope.tenantId).get(projectNo)
  if (work?.kind === 'pull' || work?.kind === 'review') emit('navigate-stage', 'refresh-queue', projectNo)
}

/**
 * The sync panel's `@synced`. A REFRESH, never a reload: the panel that emitted this is still on
 * screen showing the run it just finished, and the operator is reading it.
 */
async function reloadBoard(): Promise<void> {
  if (!openedProjectNo.value) return
  await loadBoard(openedProjectNo.value, 'refresh')
}

/** P0-3: the composed sync panel just finished a run (or forwarded the large-BOM channel's own). */
function onSyncReportChanged(report: StockPreparationProjectSyncReport | null): void {
  if (showHome.value) return
  syncReport.value = report
  // The received rows are an archive, but their processing history can change in place.
  if (report?.imported || report?.verdict === 'partial' || report?.steps.some(step =>
    step.id === 'dry-run' && step.reason === 'PLAN_SUSPENDED' &&
    step.detail.reopenedReason === STOCK_PREP_PROTECTED_SPEC_CHANGE_REASON)) {
    processingHistoryRevision.value++
  }
  void reloadBoard()
}

function onSyncBusyChanged(value: boolean): void {
  syncBusy.value = value
}

/**
 * P0-3: the "下一步" bar's ONE button. Each action reuses an existing control's own handler/emit —
 * this function adds no new capability, it only decides which existing one to reach for.
 */
function onNextStepAction(): void {
  const step = nextStep.value
  if (!step || !step.action) return
  if (step.action === 'pull' || step.action === 'resync') {
    // IT ACTUALLY RUNS THE SYNC. An earlier revision only scrolled down to the panel's own run
    // button, which put two nearly-identically-worded buttons on one screen where the upper one did
    // nothing — the exact "which of these do I press" this redesign exists to delete. The panel
    // exposes its single `onRun` (permission- and busy-guarded there too), so there is still only
    // one implementation of what 同步 means.
    void syncPanelEl.value?.run?.()
    return
  }
  if (step.action === 'view-missing') {
    // A LIST, not an action: the missing-parts table is rendered by the panel below, so the honest
    // thing this button can do is put it in front of the operator.
    try {
      syncPanelEl.value?.$el?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
    } catch {
      // jsdom / an older browser without smooth-scroll support: no-op, never a thrown error.
    }
    return
  }
  if (step.action === 'go-confirm') {
    if (!board.value) {
      emit('navigate-stage', 'confirmation-queue', openedProjectNo.value)
      return
    }
    // P1-2 (§5 流程 1's P1 column: 「主按钮就地展开面板 2」). It used to switch tabs. 面板 2 now composes
    // the SAME queue, for the SAME project, on this page — so sending the operator to another tab
    // would walk them past the control they were reaching for, and cost the return trip this wave
    // exists to delete (3 击 0 跳转). Expand and scroll; the cross-project queue is still one text
    // link away in the status card for the times that is genuinely what someone wants.
    confirmPanelExpanded.value = true
    void scrollToConfirmPanel()
    return
  }
  if (step.action === 'open-fill') {
    openFillTarget()
    return
  }
  if (step.action === 'check') {
    // PR-7 「核对」: the composed panel's own dry-run-only check (one preview, nothing written), like `resync`
    // reaching the panel's own run — one implementation.
    void syncPanelEl.value?.runSettlementCheck?.()
    return
  }
  if (step.action === 'go-refresh-queue') {
    openRefreshQueue()
    return
  }
  if (step.action === 'notify-next') {
    void notifyNext()
  }
}

/** Somebody else moved this step first; the server's compare-and-set refused the press (409). */
const HANDOFF_STEP_MISMATCH_CODE = 'STOCK_PREPARATION_HANDOFF_STEP_MISMATCH'

function applyHandoffRefresh(previous: typeof handoff.value, next: typeof handoff.value): void {
  if (handoffRefresh.value === 'reopen') return
  // A timeout says nothing about the turn. Keep the known target to compare with the next answer.
  if (previous && next === undefined) {
    handoffRefresh.value = 'failed'
    return
  }
  if (previous && next && (previous.projectNo !== next.projectNo
    || (previous.expectedTargetId ?? null) !== (next.expectedTargetId ?? null))) {
    handoffRefresh.value = 'reopen'
    return
  }
  handoff.value = next
  handoffRefresh.value = 'idle'
}

async function refreshHandoff(): Promise<void> {
  const cursor = handoff.value
  const projectNo = board.value?.projectNo
  if (!cursor || !projectNo || handoffRefresh.value === 'reading' || handoffRefresh.value === 'reopen' || checkBoardSession()) return
  const opening = projectOpening.value
  const current = () => cursor === handoff.value && opening === projectOpening.value && !checkBoardSession()
  handoffRefresh.value = 'reading'
  try {
    const next = await readStockPreparationHandoff({ ...props.scope, projectNo })
    if (!current()) return
    // An optional route can be absent at first load. After a receipt that is an unavailable read.
    if (!next || next.projectNo !== projectNo) {
      handoffRefresh.value = 'failed'
      return
    }
    applyHandoffRefresh(cursor, next)
  } catch {
    if (current()) handoffRefresh.value = 'failed'
  }
}

async function notifyNext(): Promise<void> {
  const current = board.value
  const cursor = handoff.value
  if (busy.value || !current || !current.projectNo || !cursor || !notifyPressable.value) return
  // THE STEP THIS PRESS COMPLETES, derived exactly as the confirmation queue derives it: the owed
  // resend first, then the current step. The route refuses a press without it (400
  // STOCK_PREPARATION_HANDOFF_REQUEST_INVALID) — which is what every press on this page got while it
  // posted through a client that never sent one. No step to name means there is nothing to press for.
  const fromStepKey = stockPreparationHandoffFromStepKey(cursor)
  if (!fromStepKey) return
  const projectNo = current.projectNo
  const opening = projectOpening.value
  const stillOpen = () => projectNo === openedProjectNo.value && opening === projectOpening.value && !checkBoardSession()
  handoffNotice.value = ''
  // A WRITE: 「这一步没有保存成功」 is the right sentence when this one fails.
  await run(async () => {
    let result: StockPreparationHandoffAdvanceResult
    try {
      result = await advanceStockPreparationHandoff({ ...props.scope, projectNo, fromStepKey, expectedTargetId: cursor.expectedTargetId })
    } catch (error) {
      // 409 STEP_MISMATCH: the cursor on screen is stale — somebody else already handed this step on.
      // Re-read it so 轮到谁 and the button show where the chain really is, then let the refusal reach
      // the error line with its own sentence (the same entry the queue shows), never the generic
      // 「过一会儿再点一次」: pressing again against a stale step can only be refused again.
      if ((error as { code?: unknown })?.code === HANDOFF_STEP_MISMATCH_CODE && stillOpen()) {
        try {
          const next = await readStockPreparationHandoff({ ...props.scope, projectNo })
          if (stillOpen()) applyHandoffRefresh(cursor, next)
        } catch {
          // The refusal is what the operator needs to read; a failed re-read must not replace it.
        }
      }
      throw error
    }
    if (!stillOpen()) return
    // The POST confirms the new step. Only a subsequent GET can grant handler or resend rights.
    const { currentStepKey, stepIndex, stepCount } = result
    handoff.value = {
      configured: true, projectNo, expectedTargetId: cursor.expectedTargetId, currentStepKey, stepIndex, stepCount,
      completed: currentStepKey === null,
      terminal: stepIndex !== null && stepIndex === stepCount - 1,
      isCurrentHandler: false,
    }
    // WHAT HAPPENED TO THE MESSAGE decides the sentence — not whether the turn moved. This used to key
    // off `changed`, which told an operator whose message had just FAILED either 「这台系统没有配通知
    // 渠道」 (a fresh advance) or 「没有重复交」 (an owed resend). The at-most-once claim is spent by
    // then, so no later click can resend: the only fix is a word in person, and they were not told so.
    // "Was it a plain replay" is the confirmation queue's own predicate (confirmationQueue.ts), and a
    // message that went out wrong or not at all is said in the queue's own words (plainLanguage.ts).
    // The three sentences that were already right — sent, no destination, replay — are unchanged.
    const outcomePlain = result.notifyOutcome === 'sent' || result.notifyOutcome === 'no_destination'
      ? null
      : stockPrepHandoffOutcomePlain(result.notifyOutcome)
    if (stockPreparationHandoffAdvanceWasReplay(result)) {
      handoffNotice.value = bi('这一步已经交出去了,没有重复交。', 'This step had already been handed on; it was not handed on twice.')
    } else if (result.notifyOutcome === 'sent') {
      handoffNotice.value = bi('已经交给下一步,并且通知到了。', 'Handed to the next step, and they were notified.')
    } else if (outcomePlain) {
      // failed / partial / skipped: the turn moved and the message did not reach everyone it should.
      const lead = bi(outcomePlain.zh, outcomePlain.en)
      const next = bi(outcomePlain.zhNext ?? '', outcomePlain.enNext ?? '')
      handoffNotice.value = next ? `${lead} ${next}` : lead
    } else {
      // no_destination (or an older backend's not_configured): the turn moved, and there was nowhere
      // to send. "已经通知" here would be a claim we cannot back.
      handoffNotice.value = bi(
        '已经交给下一步。这台系统没有配通知渠道,所以没有发出提醒 —— 记得口头知会一声。',
        'Handed to the next step. This system has no notification channel configured, so no alert was sent — tell them yourself.',
      )
    }
    void refreshHandoff()
  }, 'write', stillOpen)
}

async function exportMaterials(layout?: 'reconciliation'): Promise<void> {
  const projectNo = board.value?.projectNo
  if (!projectNo || board.value?.pullProgressUnread) return
  exportEmptyNotice.value = false
  const exportSignature = () => {
    const browserScope = readStockPrepBrowserScope()
    if (browserScope === null) return null
    return JSON.stringify([boardSessionSignature(), browserScope, props.scope])
  }
  const requestedSession = exportSignature()
  const sameSession = () => requestedSession !== null && exportSignature() === requestedSession
  // A DOWNLOAD, which the workbench's write vocabulary already covers correctly ("that did not
  // save" is wrong, but this table's export entries say what actually happened).
  await run(async () => {
    const result = await exportStockPreparationPrepLines({ ...props.scope, projectNo, layout }, () => {
      if (!sameSession()) {
        checkBoardSession()
        throw new Error('session changed')
      }
    })
    if (!sameSession()) {
      checkBoardSession()
      return
    }
    triggerExportDownload(result.blob, result.filename)
    exportEmptyNotice.value = result.activeRowCount === 0
  }, 'write', sameSession)
}

/** The same client-side trigger #5437 uses: a Blob object URL + a synthetic `<a download>` click,
 *  never a direct `<a href>` to the API (which would carry no Authorization header). */
function triggerExportDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  URL.revokeObjectURL(url)
}

/**
 * THE HANDLE THIS TAB CAN OFFER RIGHT NOW, and WHICH READ IS ALLOWED TO ANSWER.
 *
 * `openFillTarget` below emits exactly this, and the composed 项目接入 panel is handed it so its
 * button can NAME the destination instead of promising a sheet the shell cannot reach. One
 * expression, so the label and the navigation can never disagree — a button that reads
 * 「打开备料多维表」 and lands on the workbench chooser is the failure this whole pass is about.
 *
 * A BOARD THAT ANSWERED WINS OUTRIGHT, null included. `fillTarget: null` on a board read is the
 * server SAYING 「这台系统上没有能证明属于您的备料主表」, and the fallback copy under the button says
 * exactly that; letting a directory handle override it would make the page contradict its own
 * sentence. The directory is consulted only where NO board answered — 今天要处理 (no project is open,
 * so that read never happens) and a project the board 404s on — where nothing has claimed anything.
 */
const composedFillTarget = computed(() => {
  // S2: once the project has its OWN sheet (switch on, registry row), that sheet's fill view is the
  // destination — the registry is the one authority for "which sheet is this project's" (ADR §3).
  if (projectTargetFillTarget.value) return projectTargetFillTarget.value
  if (blockLegacyFillTarget.value) return null
  if (board.value) return board.value.fillTarget ?? null
  return directory.value?.fillTarget ?? null
})
/**
 * The shell owns routing — this view hands it the handle the server proved exists, or `null`.
 *
 * IT NEVER DOES NOTHING. The old body returned early when there was no `fillTarget`, which made the
 * composed panel's 「到多维表看数据」 a dead button on this tab: the panel renders that link off its
 * own run verdict, which knows nothing about whether a deep-link handle was issued. A button that
 * silently ignores a click is worse than an absent one, because it teaches an operator that clicks
 * on this page may or may not mean anything. `null` tells the shell to open the plain multitable
 * workbench, which is exactly where the legacy tab's own button goes.
 */
function openFillTarget(): void {
  // TWO SOURCES, ONE RESOLVER, and the second one is what makes the home page's button work at
  // all. On 项目备料页 the board read supplies the handle. On 今天要处理 there IS no board read (no
  // project is open — that read 404s by design), so the handle comes from the directory this
  // component already fetched with `?includePullTargets=1`. Both are the SAME server-side object
  // from the SAME tenant gate, so preferring the board's is a matter of freshness, not of trust.
  // The workspace's own directory read is un-opted-in and carries no handle, which is exactly why
  // this falls through to `null` there rather than inventing one.
  if (!blockLegacyFillTarget.value || composedFillTarget.value) emit('open-multitable', composedFillTarget.value)
}

/**
 * The home page's two multitable entries. 「打开备料多维表」 sends no target and resolves through
 * `openFillTarget` exactly as before; S3's 「打开项目总览」 sends the overview's own handles (the
 * overview is not the fill sheet, so `composedFillTarget` must not answer for it), which go to the
 * shell unchanged — the shell's `handleOpenFillTarget` pushes `/multitable/<sheetId>/<viewId>`.
 */
function onHomeOpenMultitable(target?: { sheetId: string; viewId: string }): void {
  if (checkBoardSession()) return
  if (openedProjectNo.value && blockLegacyFillTarget.value && !projectTargetFillTarget.value) return
  if (target && typeof target.sheetId === 'string' && target.sheetId && typeof target.viewId === 'string' && target.viewId) {
    emit('open-multitable', { sheetId: target.sheetId, viewId: target.viewId })
    return
  }
  openFillTarget()
}

/**
 * The shell's `?projectNo=` is the state bit for 首页 ⇄ 工作区 (§2.3), so it has to be followed in
 * BOTH directions. The empty case used to early-return, which meant browser Back — and the shell's
 * own 「返回今天要处理」 — left the workspace on screen with no way out.
 */
watch(() => props.projectNo, (next) => {
  const target = (next ?? '').trim()
  if (target === openedProjectNo.value) return
  if (!confirmRuleLeave(target)) {
    emit('select-project-no', openedProjectNo.value)
    return
  }
  projectNoInput.value = target
  void loadBoard(target)
})

// ── 一个项目一张备料表 (S2, R-36) — the project's own sheet, as the server's registry states it ──────

// A project number can be reused across scopes. Only a target read for this board can offer pending entries.
const projectTargetHomeGeneration = ref(-1)
/** The tenant's registry rows, for 今天要处理; null = the switch is off or the list was unreadable. */
const projectTargetList = ref<StockPrepProjectTargetList | null>(null)
let projectTargetGeneration = 0
let projectTargetListGeneration = 0

function projectTargetClient(): StockPreparationProjectTargetApi {
  return props.projectTargetApi ?? createStockPreparationProjectTargetApi(props.scope)
}

async function loadProjectTarget(
  projectNo: string, ownerCurrent?: () => boolean,
): Promise<StockPrepProjectTargetState | null | undefined> {
  const mine = ++projectTargetGeneration
  // A plain refresh keeps the state on screen; after a pull, or for another project, the earlier one proves nothing.
  if (progressReadFor !== projectNo) progressUnknown.value = true
  const current = () => mine === projectTargetGeneration && openedProjectNo.value === projectNo
    && (!ownerCurrent || ownerCurrent()) && !checkBoardSession()
  try {
    const api = projectTargetClient()
    const state = ownerCurrent ? await api.get(projectNo, current) : await api.get(projectNo)
    if (!current()) return
    projectTargetHomeGeneration.value = homeGeneration.value
    projectTarget.value = state
    progressUnknown.value = false
    progressReadFor = projectNo
    return state
  } catch (error) {
    if (!current()) return
    projectTarget.value = null
    progressUnknown.value = !isStockPrepProjectSheetsDisabled(error)
    progressReadFor = progressUnknown.value ? '' : projectNo
    return null
  }
}

async function loadProjectTargetList(): Promise<void> {
  const mine = ++projectTargetListGeneration
  try {
    const list = await projectTargetClient().list()
    if (mine === projectTargetListGeneration && !checkBoardSession()) projectTargetList.value = list
  } catch {
    if (mine === projectTargetListGeneration) projectTargetList.value = null
  }
}

/** The pull panel re-read the sheet after a create or a re-pull — no second request needed. */
function onProjectTargetChanged(state: StockPrepProjectTargetState | null): void {
  if (state) {
    projectTargetGeneration += 1
    projectTargetHomeGeneration.value = homeGeneration.value
    projectTarget.value = state
    progressUnknown.value = false
    progressReadFor = openedProjectNo.value
  } else if (openedProjectNo.value) {
    void loadProjectTarget(openedProjectNo.value)
  }
}

/**
 * The active sheet the rules editor is open on, as last CONFIRMED by the registry. A read that failed (`projectTarget`
 * null) says nothing about the sheet and must not unmount an editor with unsaved edits. Another sheet, an archive, no
 * sheet, another project or another session does.
 */
const rulesSheetId = ref('')
const projectRulesEl = ref<InstanceType<typeof StockPreparationProjectRules> | null>(null)
watch([openedProjectNo, homeGeneration, () => props.projectTargetApi], () => { rulesSheetId.value = '' }, { flush: 'sync' })
watch(projectTarget, (state) => {
  if (state) rulesSheetId.value = state.status === 'active' && state.sheetId ? state.sheetId : ''
}, { flush: 'sync' })
const rulesVisible = computed(() => openedProjectNo.value !== '' && canOpenRefreshQueue.value && rulesSheetId.value !== '')

/** Like the rules editor, the YiDa settings stay while the board or the registration is being read again. */
const yidaSectionVisible = computed(() => board.value !== null || rulesSheetId.value !== '')
const projectYidaEl = ref<InstanceType<typeof StockPreparationYidaProjectSettings> | null>(null)
const projectYidaApi = computed(projectTargetClient)
function projectYidaCurrent(): boolean {
  return !checkBoardSession() && canOpenStockPrepYidaEntries(auth.getAccessSnapshot())
}

const { confirmLeave: confirmDrafts, pullStop } = provideWorkbenchDrafts(bi, () => fieldsChanged.value)

/** May the editors in 表设置 be left? A save in flight refuses before anything is asked: the YiDa one is checked here, the
 * rules refuse by themselves and come first. Then each asks about its own unsaved edits, and they close only when both
 * agree: a refusal keeps the edits of both. A changed session keeps none.
 * A pull that would stop is asked about in one question, which names the unsaved edits as well. */
function mayLeave(nextProjectNo = ''): boolean {
  if (checkBoardSession()) return true
  if (projectYidaEl.value?.saving) return false
  if (pullStop(nextProjectNo)) {
    return !projectRulesEl.value?.saving
      && confirmDrafts(nextProjectNo, Boolean(projectRulesEl.value?.dirty || projectYidaEl.value?.dirty))
  }
  return (projectRulesEl.value?.mayLeave() ?? true) && (projectYidaEl.value?.mayLeave() ?? true) && confirmDrafts(nextProjectNo)
}

function confirmRuleLeave(nextProjectNo = ''): boolean {
  if (!mayLeave(nextProjectNo)) return false
  projectRulesEl.value?.close()
  projectYidaEl.value?.close()
  return true
}

const settingsVisible = computed(() => openedProjectNo.value !== ''
  && (yidaSectionVisible.value || projectFields.value !== null))

const targetRecheck = ref<'idle' | 'confirm' | 'checking' | 'active' | 'archived' | 'absent' | 'unavailable'>('idle')
const targetRecheckRevision = ref(0)
const boardBeforeTargetRecheck = ref<StockPreparationProjectBoard | null>(null)
const blockLegacyFillTarget = computed(() =>
  targetRecheck.value === 'checking' || targetRecheck.value === 'absent' || targetRecheck.value === 'unavailable'
  || (boardBeforeTargetRecheck.value !== null && boardBeforeTargetRecheck.value === board.value))
const projectTargetFillTarget = computed(() => projectTargetHomeGeneration.value === homeGeneration.value
  && targetRecheck.value !== 'checking' ? stockPrepProjectTargetFillTarget(projectTarget.value) : null)
const registeredTodoTarget = computed(() => {
  const state = projectTarget.value
  const projectNo = openedProjectNo.value
  if (!projectNo || board.value?.projectNo !== projectNo || projectTargetHomeGeneration.value !== homeGeneration.value
    || state?.status !== 'active' || !canOpenStockPrepProjectBoard(auth.getAccessSnapshot())
    || (props.projectTargetApi && !props.projectTargetApi.readVerifiedTodo)
    || !isStockPreparationDispatchLocatorHandle(state.sheetId) || !isStockPreparationDispatchLocatorHandle(state.viewId)
    || !isStockPreparationDispatchLocatorHandle(state.todoViewId) || state.todoViewId === state.viewId
    || state.todoViewId === state.sheetId || state.viewId === state.sheetId) return null
  return { sheetId: state.sheetId, viewId: state.todoViewId }
})
const todoNavigation = ref<'idle' | 'checking' | 'unavailable'>('idle')
let todoNavigationGeneration = 0
watch(registeredTodoTarget, () => {
  todoNavigationGeneration += 1
  todoNavigation.value = 'idle'
}, { flush: 'sync' })

async function openRegisteredTodo(): Promise<void> {
  if (checkBoardSession() || todoNavigation.value === 'checking'
    || targetRecheck.value === 'checking' || targetRecheck.value === 'confirm') return
  const target = registeredTodoTarget.value
  const client = projectTargetClient()
  if (!target || !client.readVerifiedTodo) return
  const read = client.readVerifiedTodo
  const providedApi = props.projectTargetApi
  const projectNo = openedProjectNo.value
  const scope = props.scope
  const targetGeneration = projectTargetGeneration
  const ticket = ++todoNavigationGeneration
  const current = () => ticket === todoNavigationGeneration && target === registeredTodoTarget.value
    && targetGeneration === projectTargetGeneration && openedProjectNo.value === projectNo && scope === props.scope
    && providedApi === props.projectTargetApi && client.readVerifiedTodo === read
    && canOpenStockPrepProjectBoard(auth.getAccessSnapshot()) && !checkBoardSession()
  if (!current()) return
  todoNavigation.value = 'checking'
  try {
    const verified = await client.readVerifiedTodo(projectNo, target.sheetId, current)
    if (!current()) return
    if (verified?.sheetId === target.sheetId && verified.viewId === target.viewId) emit('open-multitable', target)
    else todoNavigation.value = 'unavailable'
  } catch {
    if (current()) todoNavigation.value = 'unavailable'
  } finally {
    if (ticket === todoNavigationGeneration && todoNavigation.value === 'checking') todoNavigation.value = 'idle'
  }
}

const targetRecheckBusy = computed(() => targetRecheck.value === 'checking' || fieldsBusy.value
  || lifecycleBusy.value || pilotBusy.value || syncBusy.value || refreshing.value)
const targetRecheckText = computed(() => {
  switch (targetRecheck.value) {
    case 'checking': return bi('正在核对登记表…', 'Checking the registered table…')
    case 'active': return registeredTodoTarget.value
      ? bi('已重新核对登记表。请再次点击「打开待填写」。', 'Registered table verified. Select Open pending entries again.')
      : bi('已核对登记表，当前没有可用的待填写视图。', 'Registered table verified. A pending entries view is unavailable.')
    case 'archived': return bi('项目已归档，当前不能打开待填写。', 'This project is archived. Pending entries cannot be opened.')
    case 'absent': return bi('项目当前没有已登记的备料表。', 'No stock preparation table is registered for this project.')
    case 'unavailable': return bi('暂时无法核对登记表，请稍后重试。', 'Cannot verify the registered table right now. Try again later.')
    default: return ''
  }
})
watch([openedProjectNo, homeGeneration, () => props.projectTargetApi], () => {
  targetRecheck.value = 'idle'
}, { flush: 'sync' })

function requestTargetRecheck(): void {
  if (checkBoardSession() || targetRecheckBusy.value || !canOpenStockPrepProjectBoard(auth.getAccessSnapshot())) return
  if (fieldsChanged.value) targetRecheck.value = 'confirm'
  else void recheckProjectTarget()
}

async function recheckProjectTarget(): Promise<void> {
  if (checkBoardSession() || targetRecheckBusy.value || !canOpenStockPrepProjectBoard(auth.getAccessSnapshot())) return
  if (fieldsChanged.value && targetRecheck.value !== 'confirm') return
  const projectNo = openedProjectNo.value
  if (!projectNo) return
  const scope = props.scope
  const api = props.projectTargetApi
  const owner = homeGeneration.value
  const revision = ++targetRecheckRevision.value
  const current = () => revision === targetRecheckRevision.value && targetRecheck.value === 'checking'
    && owner === homeGeneration.value && openedProjectNo.value === projectNo && scope === props.scope
    && api === props.projectTargetApi && canOpenStockPrepProjectBoard(auth.getAccessSnapshot()) && !checkBoardSession()
  targetRecheck.value = 'checking'
  boardBeforeTargetRecheck.value = board.value
  todoNavigation.value = 'idle'
  // The registration may have changed even if all its public handles are reused.
  projectTarget.value = null
  progressReadFor = ''
  projectFieldsGeneration += 1
  setProjectFields(null)
  fieldsNotice.value = null
  closeLifecyclePrompt()
  closePilotPrompt()
  lifecycleNotice.value = null
  pilotNotice.value = null
  const state = await loadProjectTarget(projectNo, current)
  if (current()) targetRecheck.value = state?.status ?? 'unavailable'
}

function targetPlain(id: string): StockPrepPlainEntry {
  return stockPrepProjectTargetPlain(id) ?? { zh: id, en: id }
}

const targetStatusText = computed<StockPrepPlainText>(() => {
  const status = projectTarget.value?.status ?? 'absent'
  return targetPlain(`status_${status}`)
})

/** Who acts next — never a button this caller does not have. */
const targetNextText = computed<StockPrepPlainText | null>(() => {
  const state = projectTarget.value
  if (!state) return null
  if (state.status === 'absent') return targetPlain(canRunPull.value && state.may.create ? 'absent_can_create' : 'contact_puller_create')
  if (state.status === 'archived') return targetPlain(canRunPull.value && state.may.restore ? 'restore_pending' : 'contact_puller_restore')
  return null
})

const targetRowsText = computed<string>(() => {
  const state = projectTarget.value
  if (!state || state.status === 'absent') return ''
  const text = stockPrepProjectTargetRowCountText(state)
  return text ? bi(text.zh, text.en) : ''
})

function openProjectTargetSheet(): void {
  emit('open-multitable', projectTargetFillTarget.value)
}

// ── S4 (ADR §6, register R-38) — archive / restore this project's sheet ─────────────────────────────
//
// The two controls render iff the caller holds the manifest capability (the PULL tier — the same
// mirror the server's gate is checked against in StockPreparationProjectArchive.spec.ts) AND the
// server's `may.*` says the action fits the sheet's current state. The project number must be typed
// before anything is sent; `changeStockPreparationProjectTargetLifecycle` stops a mismatch locally and
// the server compares it again.

function holdsLifecycleCapability(capability: 'projectTarget.archive' | 'projectTarget.restore'): boolean {
  return holdsWorkbenchCapability(capability)
}

/**
 * ONE resolver for every manifest-gated control on this page: the caller's capabilities as the
 * workbench manifest mirror computes them (F-01 keeps the mirror byte-equal to the plugin's rows).
 * S4's archive / restore and S3's project-fields / overview-refresh all go through it.
 */
function holdsWorkbenchCapability(
  capability: 'projectTarget.archive' | 'projectTarget.restore' | 'projectTarget.pilotRead' | 'projectTarget.pilotEnable' | 'projectFields.read' | 'projectFields.update' | 'projectOverview.refresh' | 'projectOverview.ensure',
): boolean {
  return grantedStockPrepCapabilities(auth.getAccessSnapshot()).includes(capability)
}

const canArchiveTarget = computed<boolean>(() => {
  const state = projectTarget.value
  return Boolean(state && state.status === 'active' && state.may.archive && holdsLifecycleCapability('projectTarget.archive'))
})

const canRestoreTarget = computed<boolean>(() => {
  const state = projectTarget.value
  return Boolean(state && state.status === 'archived' && state.may.restore && holdsLifecycleCapability('projectTarget.restore'))
})

const lifecyclePrompt = ref<{ action: StockPrepProjectLifecycleAction; targetId: string | null } | null>(null)
const lifecycleTyped = ref('')
const lifecycleBusy = ref(false)
const lifecycleNotice = ref<StockPrepProjectLifecycleOutcome | null>(null)
let lifecycleGeneration = 0
watch(() => props.projectTargetApi, resetLifecycle, { flush: 'sync' })
const lifecycleTypedMatches = computed<boolean>(() => stockPrepProjectNumbersMatch(openedProjectNo.value, lifecycleTyped.value))

function openLifecyclePrompt(action: StockPrepProjectLifecycleAction): void {
  lifecyclePrompt.value = { action, targetId: projectTarget.value?.targetId ?? null }
  lifecycleTyped.value = ''
  lifecycleNotice.value = null
}

function closeLifecyclePrompt(): void {
  lifecyclePrompt.value = null
  lifecycleTyped.value = ''
}

function resetLifecycle(): void {
  lifecycleGeneration += 1
  closeLifecyclePrompt()
  lifecycleNotice.value = null
  lifecycleBusy.value = false
}

async function confirmLifecycle(): Promise<void> {
  const prompt = lifecyclePrompt.value
  const projectNo = openedProjectNo.value
  if (!prompt || !projectNo || lifecycleBusy.value || checkBoardSession()) return
  const { action, targetId } = prompt
  // Archiving closes the editors in 表设置.
  if (action === 'archive' && !confirmRuleLeave(projectNo)) return
  const ticket = ++lifecycleGeneration
  const current = () => ticket === lifecycleGeneration && openedProjectNo.value === projectNo && !checkBoardSession()
  lifecycleBusy.value = true
  try {
    const outcome = await changeStockPreparationProjectTargetLifecycle({
      targetApi: projectTargetClient(),
      canPull: holdsLifecycleCapability(action === 'archive' ? 'projectTarget.archive' : 'projectTarget.restore'),
      isCurrent: current,
    }, action, projectNo, lifecycleTyped.value, targetId)
    if (!current()) return
    lifecycleNotice.value = outcome
    if (outcome.kind === 'done') {
      closeLifecyclePrompt()
      onProjectTargetChanged(outcome.state)
    }
  } finally {
    if (current()) lifecycleBusy.value = false
  }
}

const lifecycleNoticeText = computed<StockPrepPlainEntry>(() => {
  const notice = lifecycleNotice.value
  if (!notice) return { zh: '', en: '' }
  if (notice.kind === 'done') return targetPlain(notice.action === 'archive' ? 'archived_done' : 'restored_done')
  if (notice.kind === 'mismatch') return stockPrepErrorPlain('STOCK_PREPARATION_PROJECT_CONFIRM_MISMATCH')
  if (notice.kind === 'contact_puller') return targetPlain('contact_puller_restore')
  return stockPrepErrorPlain(notice.code ?? '')
})

// ── 备料分批拉取第一期 step 3 PR B (register R-53 / R-54) — the pilot marker of this project's sheet ──
//
// The pilot line renders iff the caller holds projectTarget.pilotRead (ADMIN) and the sheet exists; the
// enable button iff the caller holds projectTarget.pilotEnable (ADMIN) AND the server's `may.enable` says the
// sheet is ready and not yet a pilot. Set-once: there is no disable control, by design (R-53 ②).

/** This project's pilot state; null = no line (absent, not loaded, no right, no port, unreadable). */
const projectPilot = ref<StockPrepProjectPilotState | null>(null)
let projectPilotGeneration = 0

const canReadPilot = computed<boolean>(() => holdsWorkbenchCapability('projectTarget.pilotRead'))

const canEnablePilot = computed<boolean>(() => {
  const state = projectPilot.value
  return Boolean(state && state.status === 'active' && state.may.enable && !(state.pilot && state.pilot.enabled) && holdsWorkbenchCapability('projectTarget.pilotEnable'))
})

async function loadProjectPilot(projectNo: string): Promise<void> {
  const mine = ++projectPilotGeneration
  const api = projectTargetClient()
  if (!canReadPilot.value || typeof api.getPilot !== 'function') {
    if (mine === projectPilotGeneration) projectPilot.value = null
    return
  }
  try {
    const state = await api.getPilot(projectNo)
    if (mine === projectPilotGeneration && openedProjectNo.value === projectNo) projectPilot.value = state.status === 'absent' ? null : state
  } catch {
    if (mine === projectPilotGeneration) projectPilot.value = null
  }
}

// Lazy, after the sheet state: the pilot read is asked only of a sheet that exists.
watch(projectTarget, (state) => {
  const projectNo = openedProjectNo.value
  if (state && state.status !== 'absent' && projectNo) void loadProjectPilot(projectNo)
  else { projectPilotGeneration += 1; projectPilot.value = null }
})

const pilotStatusText = computed<StockPrepPlainEntry>(() => {
  const state = projectPilot.value
  if (!state) return { zh: '', en: '' }
  if (state.pilot && state.pilot.enabled) return targetPlain('pilot_status_enabled')
  if (state.readiness && state.readiness.ready) return targetPlain('pilot_status_ready')
  return targetPlain('pilot_status_not_enabled')
})

/** The readiness check ids still failing (closed tokens from the server), shown only while the pilot is off. */
const pilotFailingIds = computed<string[]>(() => {
  const state = projectPilot.value
  if (!state || (state.pilot && state.pilot.enabled) || !state.readiness) return []
  return state.readiness.failing
})

const pilotPrompt = ref(false)
const pilotTyped = ref('')
const pilotBusy = ref(false)
const pilotNotice = ref<StockPrepProjectPilotEnableOutcome | null>(null)
const pilotTypedMatches = computed<boolean>(() => stockPrepProjectNumbersMatch(openedProjectNo.value, pilotTyped.value))

function openPilotPrompt(): void {
  pilotPrompt.value = true
  pilotTyped.value = ''
  pilotNotice.value = null
}

function closePilotPrompt(): void {
  pilotPrompt.value = false
  pilotTyped.value = ''
}

async function confirmPilotEnable(): Promise<void> {
  const projectNo = openedProjectNo.value
  if (!projectNo || pilotBusy.value) return
  pilotBusy.value = true
  try {
    const outcome = await enableStockPreparationProjectPilot({
      targetApi: projectTargetClient(),
      canEnable: holdsWorkbenchCapability('projectTarget.pilotEnable'),
    }, projectNo, pilotTyped.value)
    if (openedProjectNo.value !== projectNo) return
    pilotNotice.value = outcome
    if (outcome.kind === 'done') {
      closePilotPrompt()
      if (openedProjectNo.value === projectNo) {
        projectPilotGeneration += 1
        if (outcome.state) projectPilot.value = outcome.state
        else void loadProjectPilot(projectNo)
      }
    }
  } finally {
    pilotBusy.value = false
  }
}

const pilotNoticeText = computed<StockPrepPlainEntry>(() => {
  const notice = pilotNotice.value
  if (!notice) return { zh: '', en: '' }
  if (notice.kind === 'done') return targetPlain(notice.result.alreadyEnabled ? 'pilot_already_enabled' : 'pilot_enabled_done')
  if (notice.kind === 'mismatch') return stockPrepErrorPlain('STOCK_PREPARATION_PROJECT_CONFIRM_MISMATCH')
  if (notice.kind === 'not_permitted') return targetPlain('pilot_not_permitted')
  return stockPrepErrorPlain(notice.code ?? '')
})

// 「高级」 starts collapsed on every project. A prompt or an answer inside it opens it, so neither can go unseen.
const advancedOpen = ref(false)
const advancedPending = computed(() => Boolean(lifecyclePrompt.value || lifecycleNotice.value || pilotPrompt.value || pilotNotice.value))
const advancedVisible = computed(() => openedProjectNo.value !== '' && (canArchiveTarget.value || canRestoreTarget.value
  || projectPilot.value !== null || advancedPending.value))
watch([openedProjectNo, homeGeneration], () => {
  closePilotPrompt()
  pilotNotice.value = null
  advancedOpen.value = false
}, { flush: 'sync' })
watch([lifecyclePrompt, lifecycleNotice, pilotPrompt, pilotNotice], () => {
  if (advancedPending.value) advancedOpen.value = true
})

// ── S3 (ADR §5 O2(a) / Q5, register R-37) — the project-level columns and the overview refresh ─────
//
// 「刷新项目总览」 lives on the home page; this page only resolves whether the caller holds it.
const canRefreshOverview = computed<boolean>(() => holdsWorkbenchCapability('projectOverview.refresh'))
// S3 fix round 1 (R6): 「建立项目总览」 is the PULL tier's (the manifest's projectOverview.ensure row).
const canEnsureOverview = computed<boolean>(() => holdsWorkbenchCapability('projectOverview.ensure'))

/** This project's three project-level texts; null = no form (not loaded, absent, switch off, no right, unreadable). */
const projectFields = ref<StockPrepProjectFieldsState | null>(null)
const fieldsDraft = ref<StockPrepProjectFieldsDraft>(stockPrepProjectFieldsDraft(null))
const fieldsBusy = ref(false)
const fieldsUnverified = ref(false)
const fieldsNotice = ref<StockPrepProjectFieldsSaveOutcome | null>(null)
const fieldsConflict = computed(() => fieldsNotice.value?.kind === 'refused'
  && fieldsNotice.value.status === 409 && fieldsNotice.value.code === 'STOCK_PREPARATION_PROJECT_FIELDS_CONFLICT')
const fieldsReloadRequired = computed(() => fieldsNotice.value?.kind === 'refused'
  && (fieldsNotice.value.code === 'STOCK_PREPARATION_PROJECT_TARGET_REPLACED'
    || fieldsNotice.value.code === 'STOCK_PREPARATION_PROJECT_RELOAD_REQUIRED'))
const conflictingFields = ref<StockPrepProjectFieldKey[]>([])
let projectFieldsGeneration = 0

function fieldsPlain(id: string): StockPrepPlainEntry {
  return stockPrepProjectOverviewPlain(id) ?? { zh: id, en: id }
}

function setProjectFields(state: StockPrepProjectFieldsState | null): void {
  fieldsUnverified.value = false
  conflictingFields.value = []
  if (fieldsConflict.value || fieldsReloadRequired.value) fieldsNotice.value = null
  projectFields.value = state
  fieldsDraft.value = stockPrepProjectFieldsDraft(state?.fields ?? null)
}

function verifyFieldsRegistration(original: StockPrepProjectFieldsState, latest: StockPrepProjectFieldsState): boolean {
  if (latest.registrationVersion && latest.registrationVersion === original.registrationVersion) return true
  fieldsNotice.value = {
    kind: 'refused', status: 409, field: null,
    code: latest.registrationVersion ? 'STOCK_PREPARATION_PROJECT_TARGET_REPLACED' : 'STOCK_PREPARATION_PROJECT_RELOAD_REQUIRED',
  }
  return false
}

function retryFieldsVerification(): void {
  const projectNo = openedProjectNo.value
  if (!projectNo || fieldsBusy.value || !fieldsUnverified.value || checkBoardSession()) return
  if (projectTarget.value) void loadProjectFields(projectNo)
  else void loadProjectTarget(projectNo)
}

/**
 * LAZY: read only once the sheet-state line knows the sheet EXISTS (active / archived — never on
 * absent, never with the switch off), and only for a holder of `projectFields.read`. Silent on
 * failure — a predread nobody asked for; the line simply shows no form.
 */
async function loadProjectFields(projectNo: string): Promise<void> {
  const mine = ++projectFieldsGeneration
  const api = projectTargetClient()
  if (typeof api.getProjectFields !== 'function') return
  try {
    const state = await api.getProjectFields(projectNo)
    if (mine !== projectFieldsGeneration || openedProjectNo.value !== projectNo || !projectTarget.value || checkBoardSession()) return
    const original = projectFields.value
    if (fieldsUnverified.value && original && state.status === 'active') {
      // Keep the comparison values and any unresolved choices until the user accepts new values.
      fieldsUnverified.value = false
      if (verifyFieldsRegistration(original, state)) projectFields.value = { ...original, may: state.may }
      return
    }
    setProjectFields(state.status === 'absent' ? null : state)
  } catch {
    if (mine === projectFieldsGeneration && !fieldsUnverified.value) setProjectFields(null)
  }
}

watch(projectOpening, () => {
  projectFieldsGeneration += 1
  fieldsNotice.value = null
  setProjectFields(null)
}, { flush: 'sync' })

/** Re-read on a change of PROJECT or of the sheet's STATUS (archive / restore) — not on every re-read of the same state. */
watch(
  // Multi-source on purpose: Vue compares each source on its own, so replacing `projectTarget` with
  // an equal-status state (every board re-read does) does not re-read the fields.
  [openedProjectNo, () => projectTargetHomeGeneration.value === homeGeneration.value
    ? projectTarget.value?.status ?? null : null, targetRecheckRevision],
  ([projectNo, status]) => {
    if (projectNo && status === null && progressUnknown.value && projectFields.value
      && (fieldsChanged.value || fieldsConflict.value) && holdsWorkbenchCapability('projectFields.read')) {
      fieldsUnverified.value = true
      return
    }
    if (!projectNo || (status !== 'active' && status !== 'archived') || !holdsWorkbenchCapability('projectFields.read')) {
      projectFieldsGeneration += 1
      setProjectFields(null)
      return
    }
    void loadProjectFields(projectNo)
  },
)

/** Editing also waits while an uncertain registration is being rechecked or the draft discard is undecided. */
const canSaveProjectFields = computed<boolean>(() => {
  const state = projectFields.value
  return Boolean(targetRecheck.value !== 'confirm' && targetRecheck.value !== 'checking'
    && state && state.status === 'active' && state.may.update && holdsWorkbenchCapability('projectFields.update'))
})

const fieldsEditable = computed<boolean>(() => canSaveProjectFields.value && !fieldsConflict.value && !fieldsReloadRequired.value
  && !fieldsUnverified.value && projectTarget.value?.status === 'active')

const fieldsChanged = computed<boolean>(() =>
  Object.keys(stockPrepProjectFieldsChangedPatch(projectFields.value?.fields ?? null, fieldsDraft.value)).length > 0)

/** The refusal carries no values. Keep edits against the new GET baseline so a retry also detects later changes. */
async function readProjectFieldsConflict(): Promise<void> {
  const projectNo = openedProjectNo.value
  const state = projectFields.value
  if (!projectNo || !state || fieldsBusy.value || !fieldsConflict.value || checkBoardSession() || !holdsWorkbenchCapability('projectFields.read')) return
  const mine = ++projectFieldsGeneration
  fieldsBusy.value = true
  try {
    const latest = await projectTargetClient().getProjectFields?.(projectNo)
    if (mine !== projectFieldsGeneration || openedProjectNo.value !== projectNo || checkBoardSession() || !latest?.fields) return
    if (!verifyFieldsRegistration(state, latest)) return
    const edits = stockPrepProjectFieldsChangedPatch(state.fields, fieldsDraft.value)
    const merged = stockPrepProjectFieldsDraft(latest.fields)
    const conflicts: StockPrepProjectFieldKey[] = []
    for (const key of STOCK_PREP_PROJECT_FIELD_KEYS) {
      if (edits[key] === undefined) continue
      merged[key] = fieldsDraft.value[key]
      if ((state.fields?.[key] ?? null) !== latest.fields[key]) conflicts.push(key)
    }
    projectFields.value = latest
    fieldsDraft.value = merged
    conflictingFields.value = conflicts
    if (!conflicts.length) fieldsNotice.value = null
  } catch {
    // Keep the original baseline and draft. Retry only the read, never the PATCH.
  } finally {
    fieldsBusy.value = false
  }
}

function resolveProjectField(key: StockPrepProjectFieldKey, choice: 'latest' | 'draft'): void {
  if (choice === 'latest') fieldsDraft.value[key] = projectFields.value?.fields?.[key] ?? ''
  conflictingFields.value = conflictingFields.value.filter((field) => field !== key)
  if (!conflictingFields.value.length) fieldsNotice.value = null
}

async function saveProjectFields(): Promise<void> {
  const projectNo = openedProjectNo.value
  const state = projectFields.value
  if (!projectNo || !state || fieldsBusy.value || !fieldsEditable.value || checkBoardSession()) return
  const mine = projectFieldsGeneration
  fieldsBusy.value = true
  fieldsNotice.value = null
  try {
    const outcome = await saveStockPreparationProjectFields(projectTargetClient(), projectNo, state, fieldsDraft.value)
    if (mine !== projectFieldsGeneration || openedProjectNo.value !== projectNo || checkBoardSession()) return
    fieldsNotice.value = outcome
    if (outcome.kind === 'saved') {
      projectFieldsGeneration += 1
      setProjectFields({ ...state, status: outcome.saved.status, fields: outcome.saved.fields, updatedAt: outcome.saved.updatedAt })
    } else if (outcome.kind === 'refused' && outcome.code === 'STOCK_PREPARATION_PROJECT_ARCHIVED') {
      // A colleague archived it meanwhile: re-read the sheet's state; the form follows it.
      void loadProjectTarget(projectNo)
    }
  } finally {
    fieldsBusy.value = false
  }
  if (fieldsConflict.value) await readProjectFieldsConflict()
}

/** The one result line: 已保存, or the refusal's plain sentence — naming the FIELD for a 422, never its value. */
const fieldsNoticeText = computed<StockPrepPlainEntry>(() => {
  const notice = fieldsNotice.value
  if (!notice) return { zh: '', en: '' }
  if (notice.kind === 'saved') return fieldsPlain('fields_saved')
  if (notice.kind === 'unchanged') return { zh: '', en: '' }
  if (notice.code === 'STOCK_PREPARATION_PROJECT_ARCHIVED') return fieldsPlain('fields_archived_refused')
  if (notice.code === 'STOCK_PREPARATION_PROJECT_FIELDS_INVALID') {
    // S3 fix round 1 (R13): a 400 under this code is the control-character refusal, whichever field it names.
    const specific = notice.status === 400
      ? stockPrepProjectOverviewPlain('fields_invalid_control')
      : (notice.field && notice.field !== 'body' ? stockPrepProjectOverviewPlain(`fields_invalid_${notice.field}`) : null)
    const general = stockPrepErrorPlain('STOCK_PREPARATION_PROJECT_FIELDS_INVALID')
    return specific ? { zh: specific.zh, en: specific.en, zhNext: general.zhNext, enNext: general.enNext } : general
  }
  return stockPrepErrorPlain(notice.code ?? '')
})

onMounted(async () => {
  const seeded = (props.projectNo ?? '').trim()
  const generation = homeGeneration.value
  await loadDirectory()
  if (seeded && generation === homeGeneration.value && seeded === openedProjectNo.value && !checkBoardSession()) await loadBoard(seeded)
})
</script>

<style scoped>
.sp-board {
  display: flex;
  flex-direction: column;
  gap: var(--ms-space-4);
  min-width: 0;
  color: var(--ms-text-1);
}

.sp-board :is(button, summary, input):focus-visible {
  outline: 2px solid var(--sp-accent, var(--ms-color-primary));
  outline-offset: 2px;
}

.sp-board__lede {
  margin: 0;
  color: var(--ms-text-2);
  font-size: 13px;
  line-height: 1.7;
}

.sp-board__search {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: var(--ms-space-2);
  padding: var(--ms-space-3);
  border: 1px solid var(--ms-border-light);
  border-radius: var(--ms-radius-md);
  background: var(--ms-bg-card);
}

.sp-board__field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--ms-text-2);
}

.sp-board__field input {
  box-sizing: border-box;
  width: min(100%, 260px);
  min-height: 36px;
  padding: 6px 10px;
  color: var(--ms-text-1);
  background: var(--ms-bg-card);
  border: 1px solid var(--ms-border-light);
  border-radius: 6px;
  font: inherit;
}

.sp-board__open,
.sp-board__button,
.sp-board__fill-cta {
  padding: 7px 14px;
  border: 1px solid var(--ms-border-light);
  border-radius: 6px;
  background: var(--ms-bg-page);
  color: var(--ms-text-1);
  font: inherit;
  cursor: pointer;
}

.sp-board__open:disabled,
.sp-board__button:disabled,
.sp-board__fill-cta:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.sp-board__error,
.sp-board__empty,
.sp-board__notice {
  margin: 0;
  padding: var(--ms-space-3);
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  background: var(--ms-bg-page);
  color: var(--ms-text-2);
  font-size: 13px;
  line-height: 1.7;
}

.sp-board__empty-next {
  display: block;
  margin-top: 4px;
}

.sp-board__token {
  margin-left: 6px;
  font-size: 12px;
  color: var(--ms-text-3);
}

.sp-board__status {
  background: var(--ms-bg-card);
  padding: var(--ms-space-3);
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
}

.sp-board__title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--ms-space-3);
  margin: 0;
  font-size: 15px;
  line-height: 1.3;
}

.sp-board__identity {
  display: grid;
  gap: 3px;
  min-width: 0;
  overflow-wrap: anywhere;
}

.sp-board__no {
  color: var(--ms-text-2);
  font-size: 13px;
  font-weight: 400;
  font-variant-numeric: tabular-nums;
}

.sp-board__posture {
  margin-left: auto;
  padding: 2px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
}

.sp-board__posture--warning { background: color-mix(in srgb, var(--ms-color-warning) 10%, var(--ms-bg-card)); color: var(--sp-warning); }
.sp-board__posture--danger { background: color-mix(in srgb, var(--ms-color-danger) 10%, var(--ms-bg-card)); color: var(--sp-danger); }
.sp-board__posture--primary { background: color-mix(in srgb, var(--ms-color-primary) 8%, var(--ms-bg-card)); color: var(--sp-accent, var(--ms-color-primary)); }
.sp-board__posture--success { background: color-mix(in srgb, var(--ms-color-success) 10%, var(--ms-bg-card)); color: var(--sp-success); }
.sp-board__posture--info { background: color-mix(in srgb, var(--ms-color-info) 12%, var(--ms-bg-card)); color: var(--ms-text-2); }
.sp-board__posture--neutral { background: var(--ms-bg-page); color: var(--ms-text-3); }

.sp-board__back {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--ms-space-2);
}

.sp-board__delete-success {
  color: var(--ms-text-1);
  background: color-mix(in srgb, var(--ms-color-success) 12%, var(--ms-bg-card));
  border-inline-start: 3px solid var(--ms-color-success);
  border-radius: var(--ms-radius-sm);
  padding: var(--ms-space-3);
}

.sp-board__back-button {
  padding: 4px 0;
  border: none;
  background: none;
  color: var(--sp-accent, var(--ms-color-primary));
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

.sp-board__quiet {
  padding: 6px 10px;
  border: 1px solid transparent;
  border-radius: var(--ms-radius-sm);
  background: transparent;
  color: var(--ms-text-2);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

.sp-board__secondary {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--ms-space-3);
  border-top: 1px solid var(--ms-border-light);
  padding-top: var(--ms-space-3);
}

.sp-board__guide {
  min-width: 0;
  max-width: 65ch;
  color: var(--ms-text-2);
  font-size: 13px;
}

.sp-board__guide summary { cursor: pointer; }
.sp-board__guide[open] summary { margin-bottom: var(--ms-space-2); }

.sp-board__button:hover:not(:disabled),
.sp-board__open:hover:not(:disabled),
.sp-board__quiet:hover {
  border-color: var(--sp-accent, var(--ms-color-primary));
  color: var(--sp-accent, var(--ms-color-primary));
}

.sp-board__next-step {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--ms-space-3);
  padding: var(--ms-space-3);
  border: 1px solid var(--ms-border-light);
  border-inline-start: 3px solid var(--ms-color-primary);
  border-radius: 8px;
  background: var(--sp-selected, var(--ms-bg-page));
}

.sp-board__next-step-text {
  margin: 0;
  color: var(--ms-text-1);
  font-size: 13px;
  line-height: 1.7;
}

.sp-board__next-step-label {
  color: var(--sp-accent, var(--ms-color-primary));
  font-size: 13px;
}

.sp-board__next-step-button {
  flex-shrink: 0;
  padding: 8px 16px;
  border: 1px solid var(--ms-color-primary);
  border-radius: 6px;
  background: var(--ms-color-primary);
  color: #fff;
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}

.sp-board__facts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 180px), 1fr));
  gap: var(--ms-space-3);
  margin: 0;
}

.sp-board__fact dt {
  color: var(--ms-text-3);
  font-size: 12px;
}

.sp-board__fact dd {
  margin: 2px 0 0;
  color: var(--ms-text-1);
  font-size: 13px;
}

.sp-board__pending {
  margin: var(--ms-space-3) 0 0;
  color: var(--ms-text-2);
  font-size: 13px;
  line-height: 1.7;
}

/* PR-7: the refresh banner — the warning tone of the posture badge, one line of copy plus its next step. */
.sp-board__refresh-banner {
  margin: var(--ms-space-2) 0 0;
  padding: var(--ms-space-2) var(--ms-space-3);
  border-left: 3px solid var(--ms-color-warning);
  background: color-mix(in srgb, var(--ms-color-warning) 10%, transparent);
  color: var(--ms-text-1);
  font-size: 13px;
  line-height: 1.7;
}

.sp-board__link {
  border: none;
  background: none;
  padding: 0;
  color: var(--sp-accent, var(--ms-color-primary));
  font: inherit;
  cursor: pointer;
  text-decoration: underline;
}

/* S4: the typed confirmation for archive / restore, inside the sheet-state line. */
.sp-board__lifecycle {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ms-space-2) var(--ms-space-3);
  flex-basis: 100%;
}

.sp-board__lifecycle-field {
  display: inline-flex;
  align-items: center;
  gap: var(--ms-space-2);
}

.sp-board__lifecycle-input {
  min-width: 10em;
}

/* S3: 负责人 / 备注 / 计划完成, inside the sheet-state line — a small inline form, never a grid. */
.sp-board__fields {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: var(--ms-space-2) var(--ms-space-3);
  flex-basis: 100%;
}

.sp-board__fields-title {
  flex-basis: 100%;
  margin: 0;
  font-size: 12px;
  color: var(--ms-text-2);
}

.sp-board__fields-conflict {
  flex-basis: 100%;
  overflow-wrap: anywhere;
}

.sp-board__fields-choice {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ms-space-2) var(--ms-space-3);
  align-items: baseline;
}

.sp-board__fields-field {
  display: inline-flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--ms-text-2);
}

.sp-board__fields-field--grow {
  flex: 1 1 16em;
}

.sp-board__fields-input {
  padding: 4px 6px;
  border: 1px solid var(--ms-border-light);
  border-radius: 6px;
  font: inherit;
}

/* P1-2: Panel 2 — 就地展开 embedded 队列 + 进度条. */
.sp-board__confirm-panel {
  display: flex;
  flex-direction: column;
  gap: var(--ms-space-3);
  padding: var(--ms-space-3);
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
}

.sp-board__confirm-panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ms-space-2);
}

.sp-board__confirm-panel-title {
  margin: 0;
  color: var(--ms-text-1);
  font-size: 14px;
}

.sp-board__confirm-panel-note {
  margin: 0;
  color: var(--ms-text-2);
  font-size: 12px;
  line-height: 1.6;
}

.sp-board__confirm-progress {
  display: flex;
  flex-direction: column;
  gap: 4px;
  color: var(--ms-text-2);
  font-size: 12px;
}

.sp-board__confirm-progress-track {
  height: 6px;
  border-radius: 999px;
  background: var(--ms-bg-page);
  overflow: hidden;
}

/* §4.4 keeps 🟢 for 可以导出 / 已就绪. A half-green bar under a heading that reads 「等您拿主意 (2)」
   is a mixed signal, so the running state is `primary` and only a finished ratio turns green. */
.sp-board__confirm-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--ms-color-primary);
  transition: width 0.2s ease;
}

.sp-board__confirm-progress-fill--done {
  background: var(--ms-color-success);
}

.sp-board__actions {
  display: flex;
  flex-direction: column;
  gap: var(--ms-space-3);
}

.sp-board__buttons {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ms-space-2);
}

.sp-board__fill {
  display: flex;
  flex-direction: column;
  gap: var(--ms-space-2);
  padding: var(--ms-space-3);
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
}

.sp-board__fill-cta {
  align-self: flex-start;
  font-weight: 600;
}

.sp-board__fill-hint {
  margin: 0;
  color: var(--ms-text-2);
  font-size: 13px;
  line-height: 1.7;
}

.sp-board__fill-cta--fallback {
  font-weight: 400;
  border-style: dashed;
}

/* Subordinate by design: the archive is somebody else's numbers, not the answer to 「拉过了吗?」. */
.sp-board__archive {
  margin: var(--ms-space-3) 0 0;
  color: var(--ms-text-3);
  font-size: 12px;
  line-height: 1.7;
}

/* 批次标识 BI-3: one status line and, under it, the two or three meaning sentences — each on its own line. */
.sp-board__pull-batch {
  margin: var(--ms-space-3) 0 0;
  color: var(--ms-text-1);
  font-size: 13px;
  line-height: 1.7;
}

.sp-board__pull-batch .sp-board__hint {
  margin-left: var(--ms-space-2);
  color: var(--ms-text-3);
  font-size: 12px;
}

.sp-board__pull-batch-sentence {
  display: block;
  margin: var(--ms-space-1) 0 0;
  color: var(--ms-text-3);
  font-size: 12px;
  line-height: 1.7;
}

.sp-board__pull {
  display: flex;
  flex-direction: column;
  gap: var(--ms-space-3);
}

/* S2: this project's own sheet, one line. Outlined, never a filled primary (G1). */
.sp-board__target {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ms-space-2) var(--ms-space-3);
  padding: var(--ms-space-2) var(--ms-space-3);
  border: 1px solid var(--ms-border-light);
  border-radius: 6px;
  background: var(--ms-bg-page);
  font-size: 13px;
  line-height: 1.6;
}

/* 表设置 and 高级: one card each, their parts one under the other. */
.sp-board__settings,
.sp-board__advanced {
  padding: var(--ms-space-3);
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  background: var(--ms-bg-card);
  font-size: 13px;
  line-height: 1.6;
}
.sp-board__settings { display: grid; gap: var(--ms-space-3); min-width: 0; }
.sp-board__settings > * + * { padding-top: var(--ms-space-3); border-top: 1px solid var(--ms-border-light); }
.sp-board__settings > .sp-board__settings-title + * { padding-top: 0; border-top: 0; }
.sp-board__settings-title { margin: 0; font-size: 15px; }
.sp-board__advanced > summary { color: var(--ms-text-2); cursor: pointer; }
.sp-board__advanced > :not(summary) { margin-top: var(--ms-space-3); }
.sp-board__advanced > .sp-board__link { display: block; }
.sp-board__conditions { margin: 4px 0; padding-inline-start: 1.4em; }

.sp-board__target-line {
  margin: 0;
  color: var(--ms-text-1);
}

.sp-board__target-rows {
  margin-left: var(--ms-space-2);
  color: var(--ms-text-2);
}
@media (max-width: 600px) {
  .sp-board__field { flex-basis: 100%; }
  .sp-board__field input { width: 100%; }
  .sp-board__next-step-button { max-width: 100%; }
  .sp-board__posture { margin-left: 0; }
}
</style>
