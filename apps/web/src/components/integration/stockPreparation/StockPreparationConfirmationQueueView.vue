<template>
  <div
    class="stock-prep-confirm"
    :class="{ 'stock-prep-confirm--embedded': embedded }"
    data-testid="stock-prep-confirmation-queue"
  >
    <!-- P1-2: EMBEDDED MODE hides this header and the notes at the bottom, because the host composing
         this view in place (StockPreparationProjectBoardView's Panel 2) already carries its own
         heading for the same section. -->
    <header v-if="!embedded" class="stock-prep-confirm__header">
      <h2>{{ bi('数据冲突确认', 'Data Conflicts') }}</h2>
      <p class="stock-prep-confirm__lead" data-testid="stock-prep-confirmation-lead">
        {{ canDecide
          ? bi('同步时系统拿不准的行，会列在这里等您来定。没定完之前，同步不会写入这个项目的新数据。', 'Rows a sync is unsure about are listed here for you to decide. Until all are settled, syncing does not write this project\'s new data.')
          : bi('同步时系统拿不准的行，会列在这里等人来定。没定完之前，同步不会写入这个项目的新数据。', 'Rows a sync is unsure about are listed here for someone to decide. Until all are settled, syncing does not write this project\'s new data.') }}
      </p>
      <p v-if="!canDecide" class="stock-prep-confirm__readonly" data-testid="stock-prep-confirmation-readonly">
        {{ bi('您的账号只能查看，处理要请备料人员来做。', 'Your account can only look. Ask the preparation team to decide these.') }}
      </p>
      <p class="stock-prep-confirm__other" data-testid="stock-prep-confirmation-other-page">
        <template v-if="canOpenRefreshQueue">
          {{ bi('物料换了位置、内容有变，拉取停住的，到另一页处理：', 'If a pull stopped because materials moved or changed, use the other page:') }}
          <button
            type="button" class="stock-prep-confirm__quiet" data-testid="stock-prep-confirmation-go-refresh"
            @click="goRefreshQueue"
          >{{ bi('去「物料变更确认」', 'Open Material Changes') }}</button>
        </template>
        <template v-else>{{ bi('物料换了位置、内容有变，拉取停住的，由拉取人员在「物料变更确认」处理。', 'If a pull stopped because materials moved or changed, the puller handles it in Material Changes.') }}</template>
      </p>
      <p v-if="refusedJump && refusedJump === projectNo.trim() && directoryComplete && !projectKnown" class="stock-prep-confirm__notice stock-prep-confirm__notice--warn" data-testid="stock-prep-confirmation-jump-refused" role="alert">
        {{ bi(`项目清单里没有「${refusedJump}」，没有跳转。请核对号码；刚拉取的项目，先点「刷新我的项目」再试。`, `"${refusedJump}" is not in the project list, so nothing was opened. Check the number; if the project was pulled just now, press Refresh my projects and try again.`) }}
      </p>
    </header>

    <!-- 一线看得见自己工厂的项目 — THE WORKLIST. Rendered on mount, before anything is typed, so the
         page opens on "here is your work" instead of on an empty box demanding a number the operator
         was supposed to have memorised. Only projects with pending work appear here; the full
         directory is still behind the input's datalist above, which is what lets the empty states
         below tell "unknown number" from "nothing pending". -->
    <!-- P1-2: EMBEDDED MODE hides the worklist, for the SAME reason the project-no input is hidden
         and with more force. `pickProject` writes this view's own `projectNo` ref — NOT the host's
         prop — so one click in here would point 面板 2 at a different project while the title, the
         status card, the sync panel, 导出 and 通知下一步 above it all stayed on the one the operator
         opened: a cross-project mis-operation, not a display glitch. The host's own page IS the way
         to change projects (its search box and 今天要处理 cards both funnel through `openProject`),
         and this list is unchanged on the confirmation-queue tab, where it is the whole point of the
         page. -->
    <section
      v-if="!embedded && can('confirmationQueue.projectDirectory') && worklist.length > 0"
      class="stock-prep-confirm__card stock-prep-confirm__worklist"
      data-testid="stock-prep-operator-project-worklist"
    >
      <h3>{{ bi('您这边等着处理的项目', 'Projects waiting on you') }}</h3>
      <ul>
        <li v-for="project in worklist" :key="project.projectId ?? project.projectNo ?? ''">
          <button
            type="button"
            class="stock-prep-confirm__worklist-item"
            :aria-pressed="project.projectNo === projectNo ? 'true' : 'false'"
            data-testid="stock-prep-operator-project-pick"
            :disabled="busy || !project.projectNo"
            @click="pickProject(project)"
          >
            <span class="stock-prep-confirm__worklist-name">{{ project.projectName || project.projectNo }}</span>
            <span v-if="project.projectName" class="stock-prep-confirm__worklist-no">{{ project.projectNo }}</span>
            <span class="stock-prep-confirm__worklist-count">
              {{ bi('等您处理', 'waiting') }}: {{ worklistCounts(project).here }}
              <small v-if="worklistCounts(project).holds > 0" data-testid="stock-prep-operator-project-pull-holds">
                {{ bi(`另有 ${worklistCounts(project).holds} 项在「物料变更确认」`, `${worklistCounts(project).holds} more in Material Changes`) }}
              </small>
            </span>
          </button>
        </li>
      </ul>
    </section>
    <!-- Nothing on this page for these; the puller's page is where they are waiting. -->
    <section
      v-if="!embedded && can('confirmationQueue.projectDirectory') && holdOnlyProjects.length > 0"
      class="stock-prep-confirm__elsewhere" data-testid="stock-prep-operator-hold-only"
    >
      <template v-if="canOpenRefreshQueue">
        <span>{{ bi('只在「物料变更确认」等着的项目：', 'Waiting only in Material Changes:') }}</span>
        <button
          v-for="project in holdOnlyProjects" :key="project.projectId ?? project.projectNo ?? ''"
          type="button" class="stock-prep-confirm__quiet" data-testid="stock-prep-operator-hold-only-pick"
          @click="emit('navigate-stage', 'refresh-queue', project.projectNo ?? '')"
        >{{ project.projectName || project.projectNo }} · {{ bi(`${worklistCounts(project).holds} 项`, `${worklistCounts(project).holds} waiting`) }}</button>
      </template>
      <span v-else>{{ bi(`另有 ${holdOnlyProjects.length} 个项目在等拉取人员处理。`, `${holdOnlyProjects.length} more project(s) are waiting for a pull operator.`) }}</span>
    </section>

    <!-- CONTROL GATING (O2 / R-11). Every control below renders only when its capability is granted
         by `canStockPrepCapability`, which mirrors the server gate exactly. A control that would 403
         is never in the DOM — no disabled-but-present decoy, because a disabled control still tells
         the operator the capability exists here, and the matrix suite asserts on presence. -->
    <section :class="embedded ? 'stock-prep-confirm__bar' : 'stock-prep-confirm__card stock-prep-confirm__bar'">
      <!-- 项目号 with a NATIVE datalist. The list carries every project in the caller's own tenant,
           each option's VALUE being the number and its LABEL the name, so the browser's own
           type-ahead filters on either — which is the whole point: an operator who only remembers
           「示例乙型」 can now find 200000006 without being told it. The input stays a plain text
           field, so the hand-typed path a trained operator already uses is unchanged. -->
      <!-- P1-2: EMBEDDED MODE hides this input — the host already knows the project (it passed
           `:project-no`, and this view's own P0-1 watcher keeps `projectNo` in step with it), so a
           second, editable box for the SAME number would invite it to drift from the page around it.
           Non-embedded (every caller today) renders this exactly as before. -->
      <label v-if="!embedded" class="stock-prep-confirm__field">
        <span>{{ bi('项目号(可按号码或名称搜)', 'Project no. (search by number or name)') }}</span>
        <input
          v-model="projectNo"
          type="text"
          list="stock-prep-project-directory-options"
          data-testid="stock-prep-confirmation-project-input"
          :placeholder="bi('项目号或名称', 'Project number or name')"
        >
        <datalist id="stock-prep-project-directory-options" data-testid="stock-prep-operator-project-datalist">
          <option
            v-for="project in directoryProjects"
            :key="project.projectId ?? project.projectNo ?? ''"
            :value="project.projectNo ?? ''"
          >{{ project.projectName ?? '' }}</option>
        </datalist>
      </label>

      <!-- P1-2: EMBEDDED MODE hides the status filter, and this one is a HONESTY fix, not a tidiness
           one (G4「不得假绿」). The server's `byStatus` is counted over the rows this request actually
           returned (stock-preparation-confirmation-decisions.cjs's `listConfirmationDecisions`:
           `queryAll(scoped, filters)` THEN the tally), so a filtered LIST answers with a filtered
           tally. The host's 进度条 reads exactly that field: leaving this control next to the bar
           would let 「只看这种进展 = 已确认」 render a full green 「已处理 N / 共 N」 with every pending
           row still open. Hidden here, `statusFilter` can only ever be '' in embedded mode, which is
           the one case where `byStatus` is the whole project. The confirmation-queue TAB — where no
           progress bar exists to mislead — keeps the filter exactly as it was. -->
      <label v-if="!embedded" class="stock-prep-confirm__field">
        <span>{{ bi('只看这种进展', 'Show only') }}</span>
        <select v-model="statusFilter" data-testid="stock-prep-confirmation-status-filter">
          <option value="">{{ bi('全部', 'All') }}</option>
          <option v-for="status in STOCK_PREPARATION_DECISION_STATUSES" :key="status" :value="status">
            {{ decisionStatusLabel(status) }}
          </option>
        </select>
      </label>

      <button
        v-if="can('confirmationQueue.list')"
        type="button"
        class="stock-prep-confirm__btn"
        :class="{ 'stock-prep-confirm__btn--solid': viewIsPrimary }"
        data-testid="stock-prep-confirmation-queue-refresh"
        :disabled="busy"
        @click="loadQueue"
      >
        {{ embedded || queue || listTried ? bi('刷新列表', 'Refresh the list') : bi('查看', 'Show') }}
      </button>

      <div class="stock-prep-confirm__tools">
      <!-- 一线看得见自己工厂的项目 — THE capability's control. It renders whenever the capability is
           granted, unconditionally on data: R-11's "what is permitted must be visible" is a statement
           about the PERMISSION, and a control that appeared only once the worklist happened to be
           non-empty would make the alignment assertion depend on fixtures. The worklist itself is
           data-conditional and sits below. -->
      <!-- KEPT IN EMBEDDED MODE, unlike the two surfaces it feeds. The datalist and the worklist are
           both hidden there, but the directory read has a THIRD consumer that stays: `emptyState`
           below is decided from `directoryAvailable` / `directoryReady` / `ledgerReady` /
           `projectKnown`, so without a directory 面板 2 cannot tell 「表还没建好」 from 「号码不认识」
           from 「真的清完了」 — it would fall back to the most conservative diagnosis and say the wrong
           one. This button is the retry for that read, and it does exactly what it says in both modes. -->
      <button
        v-if="can('confirmationQueue.projectDirectory')"
        type="button"
        class="stock-prep-confirm__quiet"
        data-testid="stock-prep-operator-project-directory"
        :disabled="directoryBusy"
        @click="loadDirectory()"
      >
        {{ bi('刷新我的项目', 'Refresh my projects') }}
      </button>

      <button
        v-if="can('confirmationQueue.readiness')"
        type="button"
        class="stock-prep-confirm__quiet"
        data-testid="stock-prep-confirmation-readiness"
        :disabled="busy"
        @click="loadReadiness"
      >
        {{ bi('检查是否准备好', 'Check it is ready') }}
      </button>

      <!-- 按项目导出物料 Excel — 仓库/采购 take this after the approval chain completes. Gated one
           notch tighter than the queue (same code as "看填过的内容"), because the workbook carries
           material names and quantities, not just handles/enums. -->
      <!-- P1-2: EMBEDDED MODE hides this — G1「每屏一个主操作位」. The host renders 导出物料清单(Excel)
           in its OWN 面板 3 for the SAME project, with its own disabled rule; two identically-worded
           buttons a screen apart, each greyed out under different conditions, is the 「按钮堆」 this
           redesign exists to delete. The capability is unchanged and its control is still on the
           confirmation-queue tab, where nothing else offers it. -->
      <button
        v-if="!embedded && can('confirmationQueue.export')"
        type="button"
        class="stock-prep-confirm__quiet"
        data-testid="stock-prep-confirmation-export"
        :disabled="busy || !projectNo"
        :title="!projectNo ? bi('先填项目号', 'Enter a project number first') : ''"
        @click="exportMaterials"
      >
        {{ bi('导出物料清单(Excel)', 'Export materials (Excel)') }}
      </button>
      </div>
    </section>

    <!-- TWO LINES (P0-5): 发生了什么 / 该做什么, plus a copy button carrying only the code and a
         fixed, values-free sentence — never the dynamic prose above it. -->
    <p v-if="errorCode" class="stock-prep-confirm__error" data-testid="stock-prep-confirmation-error" role="alert">
      {{ bi(errorPlain(errorCode).zh, errorPlain(errorCode).en) }}
      <code class="stock-prep-confirm__token">{{ errorCode }}</code>
      <span v-if="errorPlain(errorCode).zhNext" class="stock-prep-confirm__hint" data-testid="stock-prep-confirmation-error-next">
        {{ bi(errorPlain(errorCode).zhNext || '', errorPlain(errorCode).enNext || '') }}
      </span>
      <button type="button" class="stock-prep-confirm__quiet" data-testid="stock-prep-confirmation-error-copy" @click="copyError(errorCode)">
        {{ errorCopyLabel === 'copy' ? bi('复制这条报错', 'Copy this error') : bi('已复制', 'Copied') }}
      </button>
    </p>

    <!-- The download still happened — a valid, headers-only workbook — this is purely the notice. -->
    <p v-if="exportEmptyNotice" class="stock-prep-confirm__notice" data-testid="stock-prep-confirmation-export-empty">
      {{ bi(
        '这个项目号下没有有效的物料行,已下载一份仅含表头的空白模板。',
        'This project number has no active material rows — an empty, headers-only template was downloaded.',
      ) }}
    </p>

    <p v-if="readiness !== null" class="stock-prep-confirm__notice" data-testid="stock-prep-confirmation-readiness-result">
      {{ readiness.ready === true
        ? bi('可以开始:记录确认结果的表已经建好了。', 'Ready to go: the table that records your decisions is in place.')
        : bi('还不能开始:记录确认结果的表还没建好,需要管理员先创建。', 'Not ready yet: the table that records your decisions has not been created — an admin has to create it first.') }}
    </p>

    <p v-if="showStart" class="stock-prep-confirm__empty" data-testid="stock-prep-confirmation-start">
      {{ startHint }}
    </p>

    <!-- Whose turn it is. Renders for ANYONE who could read the status — the point of a turn signal
         is that the other four people can see it too, not only the one person holding the turn. A
         deployment with no chain configured renders nothing at all here. -->
    <!-- P1-2: EMBEDDED MODE hides the turn signal's status line and the resend invitation below it.
         The host's status card already says 轮到谁 for this project from its own read, and the button
         this invitation names is hidden in embedded (see 通知下一步 above) — an invitation to press a
         control that is not on screen is worse than silence. -->
    <p v-if="!embedded && handoff.configured" class="stock-prep-confirm__hint" data-testid="stock-prep-handoff-status">
      <template v-if="handoff.completed">
        {{ bi('这个项目的备料接力已经走完。', 'The handoff chain for this project has run to the end.') }}
      </template>
      <template v-else>
        {{ bi('当前在:', 'Currently with: ') }}{{ handoffStepLabel(handoff.currentStepKey) }}
        <code v-if="handoff.currentStepKey" class="stock-prep-confirm__token">{{ handoff.currentStepKey }}</code>
      </template>
    </p>

    <!-- STILL OWED, STILL SENDABLE. The first version of this banner fired on exactly this state and
         told the operator it could NOT be resent — copy that discourages the one click that fixes it.
         It is an invitation now, and it renders only for the handler who can actually act on it. -->
    <p
      v-if="!embedded && handoffResendableStepKey"
      class="stock-prep-confirm__notice stock-prep-confirm__notice--warn"
      data-testid="stock-prep-handoff-notification-resendable"
    >
      {{ bi(
        '上一跳的群通知还没发出去,再点一次「通知下一步」就会补发。',
        'The group notice for the previous step has not gone out yet — press 通知下一步 again and it will be sent.',
      ) }}
      <code class="stock-prep-confirm__token">{{ handoffResendableStepKey }}</code>
    </p>

    <!-- GONE FOR GOOD. A later hop's claim moved the monotonic max past this one, so nothing the
         system can do will send it. Named from the append-only trail, because an interior gap has no
         other representation. -->
    <p
      v-if="handoffLostStepKeys.length > 0"
      class="stock-prep-confirm__notice stock-prep-confirm__notice--warn"
      data-testid="stock-prep-handoff-notification-gap"
    >
      {{ bi(
        `「${handoffLostStepLabels}」这一步的群通知没发出去,系统已经不能补发了 —— 请您口头跟相关的人确认一下。`,
        `The group notice for "${handoffLostStepLabels}" never went out and can no longer be resent — please confirm with the people involved in person.`,
      ) }}
    </p>

    <!-- What just happened to the turn AND to the message — two separate facts, said as two facts.
         The enum stays on screen subordinate to the sentence, like every other token on this page. -->
    <p v-if="handoffNoticeText" class="stock-prep-confirm__notice" data-testid="stock-prep-handoff-notice">
      {{ handoffNoticeText }}
      <code v-if="handoffNoticeToken" class="stock-prep-confirm__token">{{ handoffNoticeToken }}</code>
    </p>
    <p v-if="!embedded && loadedHandoff?.reopen && loadedHandoff.projectNo === projectNo.trim()" class="stock-prep-confirm__hint" role="status">
      {{ bi('请重新打开项目，核对交接状态。', 'Reopen the project to check the handoff status.') }}
    </p>
    <!-- 通知下一步 — A TURN SIGNAL, NOT A GUARD.
         Several people fill their own fields on this project's rows in order; this button moves
         whose-turn-it-is on one notch and tells the group chat who is up next (the last step also
         tells 仓库/采购). It decides NOTHING about who may write which column — per-column write
         enforcement is a separate, deferred decision.
         The `isCurrentHandler` half of the condition is COURTESY, not enforcement: the server
         re-checks it on the advance and answers 403 NOT_CURRENT_HANDLER regardless of what this
         template rendered. Hiding the button simply keeps five people from all seeing a button
         that only one of them can use.
         This pair is why `handoff.read`/`handoff.advance` carry `control: null` in the manifest:
         they are additionally gated on RUNTIME state, so presence ≠ grant and the F-04 matrix
         cannot measure them. StockPreparationHandoff.spec.ts covers their visibility instead. -->
    <!-- J1: the SECOND condition is the resend. The owed-notice invitation above is only honest if
         the button it names is on screen, and in that state `isCurrentHandler` is false — the turn
         has already moved on; what is outstanding is the message for the hop this caller completed.
         The server decides both (it holds the monotonic claim column and the step rosters); the
         page only renders what it is told. `completed` is deliberately NOT a bar on this branch: a
         terminal hop whose claim was interrupted leaves the chain finished and the 仓库/采购 notice
         still owed, which is the single most important message this feature sends.
         The rule itself is confirmationQueue.ts `stockPreparationHandoffMayPress`, shared with
         项目备料页 so the two buttons cannot disagree about who may press. -->
    <!-- P1-2: EMBEDDED MODE hides this for the same G1 reason as 导出 above, plus a sharper one —
         the host renders its OWN 通知下一步 fed by its OWN `readStockPreparationHandoff` call. Two
         independently-fetched copies of "whose turn is it" on one screen do not refresh each other,
         so advancing from one leaves the other showing the previous holder until something else
         reloads it. One turn signal per screen; the tab keeps its own. -->
    <button
      v-if="!embedded && can('handoff.advance') && stockPreparationHandoffMayPress(handoff)"
      type="button"
      class="stock-prep-confirm__btn stock-prep-confirm__btn--start"
      data-testid="stock-prep-handoff-advance"
      :disabled="busy || !projectNo"
      :title="!projectNo ? bi('先填项目号', 'Enter a project number first') : ''"
      @click="advanceHandoff"
    >
      {{ handoffResendableStepKey
        ? bi('通知下一步(补发上一步的群消息)', 'Notify the next person (resend the previous step\'s message)')
        : (handoff.terminal
          ? bi('通知仓库和采购', 'Notify warehouse & purchasing')
          : bi('通知下一步', 'Notify the next person')) }}
    </button>

    <!-- A filtered read tallies only the rows it returned, so it never states how many are waiting. -->
    <div v-if="queue" class="stock-prep-confirm__counts" data-testid="stock-prep-confirmation-counts">
      <span v-if="loadedStatus">
        {{ bi(`按「${decisionStatusLabel(loadedStatus)}」筛选，共 ${queue.rowCount} 行`, `Filtered by "${decisionStatusLabel(loadedStatus)}": ${queue.rowCount} rows`) }}
      </span>
      <template v-else>
        <span :title="pendingTooltip">
          {{ canDecide ? bi('等您处理', 'Waiting for you') : bi('等人处理', 'Waiting') }}: <strong>{{ pendingCount }}</strong>
          <small v-if="pendingUnconfirmableCount > 0" data-testid="stock-prep-confirmation-counts-elsewhere">{{ bi(`（其中 ${pendingUnconfirmableCount} 条在这一页定不了，办法见各行）`, ` (${pendingUnconfirmableCount} cannot be decided here; see each row)`) }}</small>
        </span>
        <span>{{ bi('先挂起的', 'Parked for later') }}: {{ queue.parkedCount }}</span>
        <span>{{ bi('全部', 'All rows') }}: {{ queue.rowCount }}</span>
      </template>
    </div>
    <p v-if="allSettled" class="stock-prep-confirm__notice" data-testid="stock-prep-confirmation-settled">
      {{ settledText }}
    </p>

    <!-- 顶部一句话 (2026-09-10 field report): when every row still waiting on a human is a kind this
         page cannot decide, the per-row hints below are each individually true but the page as a
         whole never SAID that — an operator had to open every row to learn the same fact six times.
         values-free on purpose: names counts and points at the per-row 「什么情况」 column, never a
         cell's content.

         IT NAMES NO CAUSE (2026-09-10, second cut). The first cut said "the problem is in the source
         data" and offered the source fix as THE way out. That is true of the coercion family and of
         missing_component — and false of the carry family (`carry_reattach_requires_confirm` and its
         two siblings), which is a question about OUR reattachment to a previous version, with
         nothing in the source system to go change; its confirmation surface is the K2 carry route
         (anonymous-hold-identity-spec-20260829.md:258), not this page. A banner covering a mixed set
         cannot diagnose it, so this one only routes: the reasons differ, they are per-row, and the
         source fix is offered CONDITIONALLY ("能在源系统修正的") rather than as the diagnosis. -->
    <p
      v-if="queue && allPendingRowsUnconfirmable"
      class="stock-prep-confirm__notice stock-prep-confirm__notice--warn"
      data-testid="stock-prep-confirmation-all-unconfirmable-banner"
    >
      {{ bi(
        `这 ${pendingUnconfirmableCount} 条目前都在这里确认不了,原因各不相同,请看每行「什么情况」;能在源系统修正的,请先修正${canSync ? '再同步' : ',再请拉取人员同步'};其余请联系管理员。`,
        `None of these ${pendingUnconfirmableCount} rows can be confirmed here right now, and the reasons differ — see "What happened" on each row. Fix what you can in the source system, then ${canSync ? 'sync' : 'ask a pull operator to sync'}; for the rest, contact an administrator.`,
      ) }}
    </p>

    <table v-if="queue && queue.rows.length > 0" class="stock-prep-confirm__table" data-testid="stock-prep-confirmation-rows">
      <thead>
        <tr>
          <th>{{ bi('什么情况', 'What happened') }}</th>
          <th>{{ bi('进展', 'Where it stands') }}</th>
          <th>{{ bi('编号', 'Reference') }}</th>
          <th>{{ bi('处理', 'Decide') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="row in queue.rows" :key="row.decisionId || ''" data-testid="stock-prep-confirmation-row"
          :class="{ 'is-selected': Boolean(row.decisionId) && row.decisionId === (selected ? selected.decisionId : refusedDecisionId) }"
        >
          <td class="stock-prep-confirm__what" :title="row.conflictType || undefined" data-testid="stock-prep-confirmation-conflict-type">{{ conflictTypeLabel(row.conflictType) }}</td>
          <td class="stock-prep-confirm__progress">
            <span class="stock-prep-confirm__badge" :data-status="row.status || undefined" :title="row.status || undefined">{{ decisionStatusLabel(row.status) }}</span>
            <span v-if="row.resolutionAction" class="stock-prep-confirm__choice" :title="row.resolutionAction">{{ decisionActionLabel(row.resolutionAction) }}</span>
            <!-- PRESENCE only — the queue never carries the value itself. -->
            <span v-if="row.resolvedValuePresent" class="stock-prep-confirm__choice">{{ bi('已填过值', 'A value was entered') }}</span>
          </td>
          <td class="stock-prep-confirm__ref" :data-label="bi('编号', 'Reference')"><code class="stock-prep-confirm__token">{{ row.decisionId }}</code></td>
          <td class="stock-prep-confirm__act">
            <!-- The server takes a decision on a pending row only. -->
            <button
              v-if="can('confirmationQueue.confirm') && row.status === 'pending'"
              type="button"
              class="stock-prep-confirm__btn stock-prep-confirm__btn--tinted"
              data-testid="stock-prep-confirmation-select"
              :disabled="busy || !row.decisionId || !isConfirmableConflictType(row.conflictType)"
              :title="rowUnconfirmableReason(row) || undefined"
              @click="selectRow(row)"
            >
              {{ bi('我来定…', 'I\'ll decide…') }}
            </button>
            <button
              v-if="can('confirmationQueue.valueEntry')"
              type="button"
              class="stock-prep-confirm__quiet"
              data-testid="stock-prep-confirmation-value-entry"
              :disabled="busy || !row.decisionId"
              @click="loadValueEntry(row.decisionId)"
            >
              {{ bi('看填过的内容', 'See what was entered') }}
            </button>
            <!-- SAY WHY, AND SAY WHAT WOULD WORK. A disabled button with no reason sends the
                 operator to support; this row's whole problem is that the answer is not in this
                 page at all. -->
            <p
              v-if="rowUnconfirmableReason(row)"
              class="stock-prep-confirm__row-hint"
              data-testid="stock-prep-confirmation-unconfirmable-hint"
            >
              {{ rowUnconfirmableReason(row) }}
            </p>
            <span v-if="!canDecide || row.status !== 'pending'" class="stock-prep-confirm__hint" data-testid="stock-prep-confirmation-reader-hint">{{ readerHint(row) }}</span>
          </td>
        </tr>
      </tbody>
    </table>

    <!-- EMPTY-STATE HONESTY. This used to be one sentence — 「都清了」 — shown for three unrelated
         situations: nothing was ever synced here, the number was mistyped, and the project really is
         clear. Only the last is good news. `stockPrepDirectoryEmptyState` decides which of the four
         it actually is from facts the server now returns, and each carries the next step (or says
         plainly that the next step is not the operator's to take). -->
    <p
      v-else-if="queue && filterHidesRows"
      class="stock-prep-confirm__empty"
      data-testid="stock-prep-confirmation-filter-empty"
    >
      {{ bi(`「${decisionStatusLabel(loadedStatus)}」这一类里没有行。要看其他行，请把「只看这种进展」改回「全部」再刷新。`, `No rows are "${decisionStatusLabel(loadedStatus)}". To see other rows, set "Show only" back to All and refresh.`) }}
      <span v-if="emptyState === 'directory_unavailable'" class="stock-prep-confirm__hint">{{ bi('项目清单读不到，无法判断这个项目是否已同步。', 'The project list is unavailable, so we cannot tell whether this project was ever synced.') }}</span>
    </p>
    <p
      v-else-if="queue && emptyState"
      class="stock-prep-confirm__empty"
      data-testid="stock-prep-confirmation-empty"
      :data-empty-state="emptyState"
    >
      {{ bi(emptyStateText.zh, emptyStateText.en) }}
      <span v-if="emptyNext" class="stock-prep-confirm__hint" data-testid="stock-prep-confirmation-empty-next">
        {{ emptyNext }}
      </span>
      <!-- P0-7 / D2: the ONE dead-end this wave closes. A platform admin landing here on a fresh
           deployment previously had no button anywhere on this page saying "go install it" — this is
           that button, and it changes nothing else about this empty state (same text, same testid).

           GATED ON WHO CAN ACTUALLY ARRIVE (R-11「可见即可用」). `ledger_missing` is reachable by any
           caller who can read the directory — an operator on a half-installed deployment sees this
           empty state too — but 「部署」 is filtered out of `visibleViews` for anyone without
           `stock-prep:admin`, so for them `activeKey='getting-started'` silently falls back to their landing
           tab. A button that teleports an operator to the project board is a NEW dead end, not a
           closed one. Ungated, they keep the empty state's own zhNext:「得先请管理员建这张表」. -->
      <!-- P1-2: STAYS in embedded mode, and it works there — unlike the two `admin-action` buttons
           above, this one rides `navigate-stage`, which the host (项目备料页) already emits to the
           shell for its own reasons and now re-emits verbatim for this view. So the click still lands
           on 「部署」. It is gated on `canOpenInstallView`, so only a caller whose shell actually
           renders that tab ever sees it — in either mode. -->
      <!-- P1-1: 「部署」 opens the wizard via `getting-started`. The `install` tab shares its
           permission gate but renders only the review page. -->
      <button
        v-if="emptyState === 'ledger_missing' && canOpenInstallView"
        type="button"
        class="stock-prep-confirm__btn"
        :class="{ 'stock-prep-confirm__btn--solid': !embedded && !selected }"
        data-testid="stock-prep-confirmation-empty-go-install"
        @click="emit('navigate-stage', 'getting-started')"
      >{{ bi(ledgerMissingActionLabel.zh, ledgerMissingActionLabel.en) }}</button>
      <!-- P0-9 (线框 D ④): "把『确认完要回来再同步一次』从词表句子变成控件" — the closed-loop button
           for the ONE step every day loses the most. Goes back to the project board FOR THE SAME
           PROJECT (§2.3's `?projectNo=` state bit), reusing the same event `admin-action`'s sibling
           already uses — no new route, no new controlled control.

           GATED ON WHO CAN SYNC (R-11「可见即可用」): `canRunStockPrepProjectSync`, the sync panel's own
           predicate, which also implies the project page opens. Everyone else is told in words to ask
           a pull operator.

           NOT the main button when the list was filtered to 「等您确认」: decided rows are then off
           screen, and a sync may not write them (confirmationOutcomeCopy.ts). -->
      <button
        v-if="emptyState === 'nothing_pending' && canSync"
        type="button"
        class="stock-prep-confirm__btn"
        :class="{ 'stock-prep-confirm__btn--solid': !embedded && !selected && !loadedStatus }"
        data-testid="stock-prep-confirmation-empty-resync"
        @click="handleResync"
      >{{ bi(resyncActionLabel.zh, resyncActionLabel.en) }}</button>
      <!-- P1-2: the LABEL changes with the mode because the journey does. See
           STOCK_PREP_QUEUE_RESYNC_ACTION_EMBEDDED's own comment: 线框 D ④ writes it 「回到上面再同步一
           次」, and in the host the button really does go back up the page and run the sync panel
           sitting there (the host's `embedded-resync` handler scrolls to it and calls its `run`). -->
    </p>

    <!-- The value-entry pane: the ONE content-bearing surface, gated on the same code as confirm. -->
    <section
      v-if="queue && valueEntry && can('confirmationQueue.valueEntry')"
      class="stock-prep-confirm__card stock-prep-confirm__pane"
      data-testid="stock-prep-confirmation-value-entry-pane"
    >
      <!-- The answer does not say who entered it, so neither may the page. -->
      <h3>{{ bi('这一条上填过的内容', 'What was entered on this one') }}</h3>
      <p v-if="valueEntry.decisionId" class="stock-prep-confirm__hint">{{ bi('编号', 'Reference') }}<code class="stock-prep-confirm__token">{{ valueEntry.decisionId }}</code></p>
      <!-- 2026-09-10 field report: the raw request-body field name (`resolvedValue` etc.) used to sit
           right next to the plain label here, and a reader who is not the person who built this page
           read it as "the grey word is what I'm looking at" — it is not, it is the wire name. The
           same three names are still on screen, verbatim, in 技术详情 below (「请求体字段名」), which
           is where an implementer actually needs them; this readback keeps only the plain label. -->
      <dl>
        <dt>{{ bi('填的值', 'The value entered') }}</dt>
        <dd data-testid="stock-prep-confirmation-value-entry-value">{{ valueEntry.valueEntry.resolvedValue }}</dd>
        <dt>{{ bi('附带的值', 'The extra value') }}</dt>
        <dd data-testid="stock-prep-confirmation-value-entry-aux">{{ valueEntry.valueEntry.resolvedAuxValue }}</dd>
        <dt>{{ bi('备注', 'Note') }}</dt>
        <dd data-testid="stock-prep-confirmation-value-entry-notes">{{ valueEntry.valueEntry.notes }}</dd>
      </dl>
    </section>

    <section
      v-if="unsavedDraft" class="stock-prep-confirm__notice stock-prep-confirm__notice--warn"
      data-testid="stock-prep-confirmation-unsaved" role="alert"
    >
      <p>
        {{ bi(`表单已经关上，您刚才在项目「${unsavedDraft.projectNo}」的这一行填的没有保存：`, `The form was closed, and what you typed for this row of project "${unsavedDraft.projectNo}" was not saved:`) }}
        <code class="stock-prep-confirm__token">{{ unsavedDraft.decisionId }}</code>
      </p>
      <dl>
        <template v-if="unsavedDraft.action !== 'keep_multiple_rows'"><dt>{{ bi('处理办法', 'What to do') }}</dt><dd>{{ decisionActionLabel(unsavedDraft.action) }}</dd></template>
        <template v-if="unsavedDraft.value"><dt>{{ bi('填的值', 'The value entered') }}</dt><dd>{{ unsavedDraft.value }}</dd></template>
        <template v-if="unsavedDraft.aux"><dt>{{ bi('附带的值', 'The extra value') }}</dt><dd>{{ unsavedDraft.aux }}</dd></template>
        <template v-if="unsavedDraft.notes"><dt>{{ bi('备注', 'Note') }}</dt><dd>{{ unsavedDraft.notes }}</dd></template>
      </dl>
      <button type="button" class="stock-prep-confirm__quiet" data-testid="stock-prep-confirmation-unsaved-dismiss" @click="unsavedDraft = null">
        {{ bi('知道了', 'Got it') }}
      </button>
    </section>

    <!-- The confirm form: the frozen action vocabulary + the Q2-A value fields, one gate. -->
    <form
      v-if="queue && selected && can('confirmationQueue.confirm')"
      ref="formEl"
      class="stock-prep-confirm__card stock-prep-confirm__form"
      data-testid="stock-prep-confirmation-form"
      @submit.prevent="submitConfirm"
    >
      <h3>{{ bi('这一条您打算怎么处理', 'How do you want to handle this one') }}</h3>
      <p class="stock-prep-confirm__hint">
        {{ conflictTypeLabel(selected.conflictType) }}<code class="stock-prep-confirm__token">{{ selected.decisionId }}</code>
      </p>
      <label class="stock-prep-confirm__field">
        <span>{{ bi('处理办法', 'What to do') }}</span>
        <select v-model="resolutionAction" data-testid="stock-prep-confirmation-action-select">
          <option v-for="action in STOCK_PREPARATION_RESOLUTION_ACTIONS" :key="action" :value="action">
            {{ decisionActionLabel(action) }}
          </option>
        </select>
      </label>
      <p v-if="selectedActionHint" class="stock-prep-confirm__hint" data-testid="stock-prep-confirmation-action-hint">
        {{ selectedActionHint }}
        <strong class="stock-prep-confirm__effect" data-testid="stock-prep-confirmation-action-effect">{{ selectedActionEffect }}</strong>
      </p>
      <label class="stock-prep-confirm__field">
        <span>{{ bi('记下您认为对的值(可不填；只作记录，不会填进项目表)', 'The value you think is right (optional; a record only, never filled into the sheet)') }}</span>
        <input v-model="resolvedValue" type="text" data-testid="stock-prep-confirmation-value-input">
      </label>
      <label class="stock-prep-confirm__field">
        <span>{{ bi('附带的值(可不填)', 'An extra value (optional)') }}</span>
        <input v-model="resolvedAuxValue" type="text" data-testid="stock-prep-confirmation-aux-input">
      </label>
      <label class="stock-prep-confirm__field">
        <span>{{ bi('备注:为什么这么定(可不填)', 'Note: why you decided this (optional)') }}</span>
        <input v-model="notes" type="text" data-testid="stock-prep-confirmation-notes-input">
      </label>
      <div class="stock-prep-confirm__submit">
        <button
          type="submit" class="stock-prep-confirm__btn"
          :class="embedded ? 'stock-prep-confirm__btn--tinted' : 'stock-prep-confirm__btn--solid'"
          data-testid="stock-prep-confirmation-confirm" :disabled="busy"
        >
          {{ bi('就这么定', 'Save this decision') }}
        </button>
        <span class="stock-prep-confirm__hint">{{ bi('只写进本系统自己的表，不会写到 ERP/K3。', 'Saved only in this system\'s own tables, never in ERP/K3.') }}</span>
      </div>
    </form>

    <details v-if="showAdminTools" class="stock-prep-confirm__fold" data-testid="stock-prep-confirmation-admin">
      <summary>{{ bi('平台管理员工具：创建确认账本、重新扫描待确认的事', 'Platform administrator tools: create the ledger, re-scan') }}</summary>
      <div class="stock-prep-confirm__fold-body">
        <!-- Platform-admin capabilities. Reconcile performs a SOURCE READ (and consumes a B2a
             operation claim when armed); ensure PROVISIONS the ledger table. Both stay owner-level, so
             an operator never sees either. -->
        <!-- P1-2: EMBEDDED MODE hides BOTH admin controls and the note under them — R-11「可见即可用」,
             applied to the one thing that breaks it hardest: a control whose click goes nowhere.
             These two are the only things this view EMITS to a caller (`admin-action`), and the caller
             that owns the calls is the SHELL. 项目备料页 composes this view directly; it has no
             `admin-action` of its own to re-emit and giving it one would mean editing
             StockPreparationWorkspace.vue, which this wave does not touch. Rendering them here would
             therefore put two buttons a platform admin can press and nothing would happen — worse than
             absent, and exactly what the gate on the 去「部署」 button exists to prevent. They are
             unchanged and fully live on the confirmation-queue tab, which is where the shell listens.
             (Neither belongs in 「等您拿主意」 anyway: ensure PROVISIONS the ledger, and reconcile runs
             per FACTORY, not per project — see the note's own words.) -->
        <button
          v-if="!embedded && can('confirmationQueue.ensure')"
          type="button"
          class="stock-prep-confirm__btn"
          data-testid="stock-prep-confirmation-ensure"
          :disabled="busy"
          @click="emit('admin-action', 'ensure', projectNo)"
        >
          {{ bi('创建确认账本(管理员)', 'Create the confirmation ledger (admin)') }}
        </button>

        <button
          v-if="!embedded && can('confirmationQueue.reconcile')"
          type="button"
          class="stock-prep-confirm__btn"
          data-testid="stock-prep-confirmation-reconcile"
          :disabled="busy"
          @click="emit('admin-action', 'reconcile', projectNo)"
        >
          {{ bi('重新扫描待确认的事(管理员)', 'Re-scan for things to confirm (admin)') }}
        </button>
        <!-- I-13 (P0-7): today's ONLY reconcile note — it runs per FACTORY, not per project, and can
             supersede a colleague's already-queued row. New, never shown before. -->
        <small v-if="!embedded && can('confirmationQueue.reconcile')" class="stock-prep-confirm__hint" data-testid="stock-prep-confirmation-reconcile-note">
          {{ bi(reconcileButtonNote.zh, reconcileButtonNote.en) }}
        </small>
      </div>
    </details>

    <details v-if="!embedded" class="stock-prep-confirm__fold" data-testid="stock-prep-confirmation-notes">
      <summary>{{ bi('说明', 'About this page') }}</summary>
      <div class="stock-prep-confirm__fold-body">
        <p data-testid="stock-prep-confirmation-scope">
          {{ bi(
            '这里列出系统拿不准、需要人拿主意的事。每一条说明是什么情况,选一个处理办法。列表本身不显示具体内容,只有点开某一条时才会读出填过的值。',
            'This is where the system lists what it cannot decide on its own. Each row says what the situation is, to be handled one by one. The list itself shows no content — what was entered is read back only when you open a single row.',
          ) }}
        </p>
        <p data-testid="stock-prep-confirmation-notes-outcome">{{ bi(
          `${STOCK_PREP_KEPT_ROWS_COPY.note.zh}选另外两种，${heldProject.zh}${STOCK_PREP_DECISION_FINAL.zh}`,
          `${STOCK_PREP_KEPT_ROWS_COPY.note.en} With either other choice: ${heldProject.en} ${STOCK_PREP_DECISION_FINAL.en}`,
        ) }}</p>
        <p data-testid="stock-prep-confirmation-notes-old-name">{{ bi('这一页原来叫「确认队列」。', 'This page used to be called Confirmation Queue.') }}</p>
        <p>{{ bi('数据量特别大、走后台拉取的项目，拿不准的行不会出现在这里，请联系管理员。', 'For very large projects pulled in the background, these rows do not appear here. Contact an administrator.') }}</p>
      </div>
    </details>

    <!-- Everything this pane used to lead with, kept and one click away: the frozen server
         vocabularies (which is what an implementer matches a support thread against) and the exact
         field names a request body carries. -->
    <StockPrepTechnicalDetails testid="stock-prep-confirmation-tech">
      <dl>
        <dt>{{ bi('进展枚举', 'Decision status vocabulary') }}</dt>
        <dd>
          <span v-for="status in STOCK_PREPARATION_DECISION_STATUSES" :key="status">
            <code>{{ status }}</code> = {{ decisionStatusLabel(status) }};
          </span>
        </dd>
        <dt>{{ bi('处理办法枚举(服务端冻结)', 'Resolution-action vocabulary (frozen server-side)') }}</dt>
        <dd>
          <span v-for="action in STOCK_PREPARATION_RESOLUTION_ACTIONS" :key="action">
            <code>{{ action }}</code> = {{ decisionActionLabel(action) }};
          </span>
        </dd>
        <dt>{{ bi('请求体字段名', 'Request-body field names') }}</dt>
        <dd><code>resolvedValue</code> · <code>resolvedAuxValue</code> · <code>notes</code> · <code>inputFingerprint</code></dd>
        <dt>{{ bi('队列投影是 values-free 的', 'The queue projection is values-free') }}</dt>
        <dd>
          {{ bi(
            '队列只携带计数、指纹、状态与动作枚举;值内容仅在单条「值录入」读取中出现。',
            'The queue carries counts, fingerprints and the status/action enums only; entered content appears solely in the per-decision value-entry read.',
          ) }}
        </dd>
      </dl>
    </StockPrepTechnicalDetails>
  </div>
</template>

<script setup lang="ts">
// O1' / O2 — the confirmation-queue operator pane of `/stock-prep`.
//
// Two disciplines govern this file:
//
//  1. R-11 ALIGNMENT. Control visibility is decided ONLY by `canStockPrepCapability` over the shared
//     capability manifest (workbenchAccess.ts, mirrored from the plugin module the server gates
//     with). No control hand-rolls a `hasPermission('stock-prep:…')` probe, because the operate tier
//     is a conjunction and a hand-rolled probe would drift. A control the caller cannot exercise is
//     ABSENT, not disabled.
//  2. VALUES-FREE except one pane. The queue projection carries presence booleans; only the
//     value-entry pane renders content, and it renders under the same gate the server puts on that
//     read. Errors surface as the CLAMPED enum-shaped code from confirmApi.ts — never a server
//     message, which could carry a value.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useWorkbenchDraft } from './workbenchDrafts'
import { readAuthSessionSignature } from '../../../composables/authPrincipal'
import { useLocale } from '../../../composables/useLocale'
import { useAuth } from '../../../composables/useAuth'
import { readStockPrepBrowserScope } from '../../../utils/stockPrepBrowserScope'
import type { IntegrationScope } from '../../../services/integration/workbench'
import {
  STOCK_PREPARATION_DECISION_STATUSES,
  STOCK_PREPARATION_RESOLUTION_ACTIONS,
  advanceStockPreparationHandoff,
  confirmStockPreparationDecision,
  exportStockPreparationPrepLines,
  listStockPreparationDecisions,
  readStockPreparationDecisionReadiness,
  readStockPreparationHandoff,
  readStockPreparationOperatorDirectory,
  readStockPreparationValueEntry,
  stockPreparationHandoffAdvanceWasReplay,
  stockPreparationHandoffFromStepKey,
  stockPreparationHandoffMayPress,
  stockPreparationHandoffResendableStepKey,
  type StockPreparationDecisionQueue,
  type StockPreparationDecisionReadiness,
  type StockPreparationDecisionRow,
  type StockPreparationDecisionStatus,
  type StockPreparationDecisionValueEntry,
  type StockPreparationHandoffAdvanceResult,
  type StockPreparationHandoffStatus,
  type StockPreparationOperatorDirectory,
  type StockPreparationOperatorProject,
  type StockPreparationResolutionAction,
  isCarryConflictType,
  isConfirmableConflictType,
} from '../../../services/integration/stockPreparation/confirmationQueue'
import {
  STOCK_PREP_WORKBENCH_CAPABILITIES,
  canOpenStockPrepInstallView,
  canOpenStockPrepRefreshQueue,
  canRunStockPrepProjectSync,
  canStockPrepCapability,
} from '../../../services/integration/stockPreparation/workbenchAccess'
import { StockPreparationConfirmApiError } from '../../../services/integration/stockPreparation/confirmApi'
import { captureStockPrepSession } from '../../../services/integration/stockPreparation/privateRead'
import {
  STOCK_PREP_ASK_PULLER_TO_SYNC,
  STOCK_PREP_DECISION_FINAL,
  STOCK_PREP_KEPT_ROWS_COPY,
  STOCK_PREP_MAY_SYNC,
  stockPrepHeldProjectCopy,
  stockPrepStandingDecisionCopy,
} from '../../../services/integration/stockPreparation/confirmationOutcomeCopy'
import {
  invalidateStockPreparationOperatorHomeDirectory,
  readStockPreparationOperatorHomeDirectory,
} from '../../../services/integration/stockPreparation/operatorHomeDirectory'
import StockPrepTechnicalDetails from './StockPrepTechnicalDetails.vue'
import { copyTextToClipboard } from '../../../views/plm/plmClipboard'
import {
  STOCK_PREP_DECISION_ACTION_PLAIN,
  STOCK_PREP_DECISION_STATUS_PLAIN,
  STOCK_PREP_LEDGER_MISSING_ACTION,
  STOCK_PREP_QUEUE_RESYNC_ACTION,
  STOCK_PREP_QUEUE_RESYNC_ACTION_EMBEDDED,
  STOCK_PREP_RECONCILE_BUTTON_NOTE,
  STOCK_PREP_TOOLTIP_PENDING_CONFIRM,
  stockPrepConflictTypePlain,
  stockPrepDirectoryEmptyPlain,
  stockPrepDirectoryEmptyState,
  stockPrepEnumPlain,
  stockPrepErrorCopyText,
  stockPrepDirectoryErrorPlain,
  stockPrepErrorPlain,
  stockPrepHandoffOutcomePlain,
  stockPrepHandoffStepPlain,
  type StockPrepPlainEntry,
  type StockPrepPlainText,
} from '../../../services/integration/stockPreparation/plainLanguage'

const props = defineProps<{
  scope: IntegrationScope
  projectNo?: string
  /**
   * P1-2 (§6.2 P1-2) — composed IN PLACE by StockPreparationProjectBoardView's own Panel 2 (线框
   * C/D). `false`/unset is the ONLY value every caller before this pass ever passed, so this prop's
   * whole contract is additive: the non-embedded render path below is byte-for-byte what it was.
   * WHAT EMBEDDED HIDES, and the ONE test each hide had to pass — "would this control, HERE, either
   * lie or act on something other than the project the page is about?":
   *   · 项目号输入框 + 顶部说明段 — the host carries both; a second editable copy of the SAME number
   *     invites drift from the page around it.
   *   · 跨项目工作清单 (`pickProject`) — the same drift, but worse: it rewrites this view's own
   *     `projectNo` while the whole page above stays on the opened project.
   *   · 状态筛选 — the server tallies `byStatus` over the FILTERED rows, and the host's 进度条 reads
   *     that field; a filter next to the bar is a way to render 100% green with pending rows open (G4).
   *   · 导出 / 通知下一步 / 轮到谁 / 补发提醒 — the host renders its own, from its own reads (G1).
   *   · 建账本 / 重新扫描 + 那条说明 — their `admin-action` emit is answered by the SHELL, and the
   *     host is not the shell; rendered here they would be buttons that do nothing (R-11).
   * WHAT IT DOES NOT HIDE: 刷新列表, 检查是否准备好, 刷新我的项目 (all act on this view alone), the
   * rows and the confirm form (the point of the panel), the empty states, and 去「部署」 — that
   * one rides `navigate-stage`, which the host re-emits to the shell.
   * It also reroutes the closed-loop 「回到上面再同步一次」 button to an emit instead of a tab switch,
   * because the host already IS "上面", and gives it the wireframe's own longer label to say so.
   */
  embedded?: boolean
}>()
/**
 * The two platform-admin controls below are the ONLY things this component emits. The shell owns the
 * calls (it owns every other service call on this page's siblings too), so the payload carries the
 * one thing the shell cannot know: WHICH project the admin is looking at. reconcile is scoped to a
 * single project number server-side, and the number lives in this component's own input.
 *
 * ONE SIGNATURE FOR BOTH ACTIONS, deliberately. `ensure` does NOT take a project — its request body
 * is strictly empty and the staging project is auth-derived — so the shell ignores the number for it.
 * A second event shape for the sake of one unused argument would buy nothing and give the shell two
 * listeners to keep in step.
 */
const emit = defineEmits<{
  (event: 'admin-action', action: 'ensure' | 'reconcile', projectNo: string): void
  // P0-7 / D2: the `ledger_missing` empty state's [去「部署」] button, and now (P0-9) the
  // `nothing_pending` empty state's [再同步一次] button too. Reuses the SAME event/handler
  // `StockPreparationWorkspace.vue` already wires for the dashboard tab's own stepper
  // (`handleNavigateStage`) — this view stays a pure emitter, exactly like `admin-action` above; the
  // shell is still the only thing that owns tab navigation. `projectNo` is OPTIONAL and additive: the
  // ledger_missing button still calls this with one argument, unaffected; the nothing_pending button
  // carries the queue's OWN current number so the shell can bring the board back to the SAME project
  // (§2.3's `?projectNo=` state bit) rather than whatever it last had open — no new route, no new
  // controlled control (workbenchAccess.ts is untouched: this is a plain event payload, not a capability).
  (event: 'navigate-stage', viewKey: string, projectNo?: string): void
  /**
   * P1-2 — EMBEDDED MODE's own escape hatch for the SAME "回到上面再同步一次" button `navigate-stage`
   * above already carries. When this view is composed in place (StockPreparationProjectBoardView's
   * Panel 2) the host already IS "上面": a `navigate-stage('project-board', …)` there would ask the
   * shell to switch to a tab the operator is already looking at — a no-op dressed as an action, and
   * on a `stock-prep:read`-only queue-tab session it would even be wrong (see the button's own R-11
   * comment). The host listens for this instead and scrolls/focuses its own sync panel; no route, no
   * new controlled control (this is a plain event payload, exactly like `navigate-stage` itself).
   */
  (event: 'embedded-resync'): void
  /**
   * P1-2 — the queue's OWN response, forwarded so a host composing this view in place (Panel 2's
   * progress bar) can read `byStatus`/`parkedCount` without a second fetch or a new interface. Fires
   * on every `queue` change, embedded or not — a non-embedded caller that does not listen loses
   * nothing, and this adds no DOM, so it cannot be the "one byte" P1-2's non-embedded guarantee
   * covers.
   */
  (event: 'queue-changed', queue: StockPreparationDecisionQueue | null): void
}>()

const { locale } = useLocale()
const auth = useAuth()

function bi(zh: string, en: string): string {
  return locale.value === 'zh-CN' ? zh : en
}

const capabilityById = computed(() => {
  const byId = new Map<string, (typeof STOCK_PREP_WORKBENCH_CAPABILITIES)[number]>()
  for (const capability of STOCK_PREP_WORKBENCH_CAPABILITIES) byId.set(capability.capability, capability)
  return byId
})

/** THE single visibility predicate. Unknown capability ids fail closed. */
function can(capabilityId: string): boolean {
  const capability = capabilityById.value.get(capabilityId)
  if (!capability) return false
  return canStockPrepCapability(capability, auth.getAccessSnapshot())
}

/**
 * The server vocabularies, in words. Both fall back to the raw token for anything the table does not
 * know, so a status or action added server-side reads exactly as it does today rather than blanking.
 */
function decisionStatusLabel(status: string | null): string {
  if (status === 'pending' && !canDecide.value) return bi('等确认', 'Waiting')
  const plain = stockPrepEnumPlain(STOCK_PREP_DECISION_STATUS_PLAIN, status)
  return plain ? bi(plain.zh, plain.en) : (status ?? '—')
}

function decisionActionLabel(action: string | null): string {
  const plain = stockPrepEnumPlain(STOCK_PREP_DECISION_ACTION_PLAIN, action)
  return plain ? bi(plain.zh, plain.en) : (action ?? '—')
}

/** Only a failed read of the project list is not about a project number (see `loadDirectory`). */
function errorPlain(code: string): StockPrepPlainEntry {
  return failure.value?.projectNo === null ? stockPrepDirectoryErrorPlain(code) : stockPrepErrorPlain(code)
}
const reconcileButtonNote = STOCK_PREP_RECONCILE_BUTTON_NOTE
const ledgerMissingActionLabel = STOCK_PREP_LEDGER_MISSING_ACTION
/**
 * P1-2: 线框 D ④'s label, per mode. In the TAB the button leaves this page for 项目备料页, and
 * 「再同步一次」 is the whole of what it promises. Composed in place it does not leave anything — it
 * takes the operator back UP the same page and runs the sync panel already sitting there — so it uses
 * the wireframe's own longer wording, which says the journey out loud.
 */
const resyncActionLabel = computed<StockPrepPlainText>(() => (props.embedded
  ? STOCK_PREP_QUEUE_RESYNC_ACTION_EMBEDDED
  : STOCK_PREP_QUEUE_RESYNC_ACTION))

/**
 * THE SAME predicate the shell filters the install tab with (`workbenchAccess.ts`), not a second
 * opinion: whoever this answers `false` for cannot reach that tab, so they must not be offered a
 * button that navigates to it. Deliberately NOT `can('confirmationQueue.ensure')` — that is the
 * platform-admin write gate, and a `stock-prep:admin` holder who may READ the install page but not
 * run it should still be able to go look at it.
 */
const canOpenInstallView = computed(() => canOpenStockPrepInstallView(auth.getAccessSnapshot()))

/** The sync panel's own rule. Anyone it answers `false` for has no sync button to be sent to. */
const canSync = computed(() => canRunStockPrepProjectSync(auth.getAccessSnapshot()))
/** The shell's own rule for 「物料变更确认」: anyone it answers `false` for gets the words, not a link. */
const canOpenRefreshQueue = computed(() => canOpenStockPrepRefreshQueue(auth.getAccessSnapshot()))
const canDecide = computed(() => can('confirmationQueue.confirm'))
const pendingTooltip = computed(() => (canDecide.value
  ? bi(STOCK_PREP_TOOLTIP_PENDING_CONFIRM.zh, STOCK_PREP_TOOLTIP_PENDING_CONFIRM.en)
  : bi('等人处理 = 还没被确认或挂起的行数。', 'Waiting = rows not yet confirmed or parked.')))
const showAdminTools = computed(() => !props.embedded
  && (can('confirmationQueue.ensure') || can('confirmationQueue.reconcile')))

/** 「复制这条报错」(P0-5, I-21). idle → copy → copied → idle again 3s later; never a permanent state. */
const errorCopyLabel = ref<'copy' | 'copied'>('copy')
let errorCopyResetTimer: ReturnType<typeof setTimeout> | null = null
async function copyError(code: string): Promise<void> {
  // Guarded: `copyTextToClipboard`'s own fallback calls `document.execCommand`, which an environment
  // without any copy mechanism (this project's jsdom test host included) may not implement at all.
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

// #3365「卸载即作废」 — a scheduled callback dies with the view that scheduled it.
onBeforeUnmount(() => {
  if (errorCopyResetTimer) clearTimeout(errorCopyResetTimer)
  errorCopyResetTimer = null
})

/** The step vocabulary in words, degrading to the raw key exactly like the two labels above. */
function handoffStepLabel(key: string | null): string {
  const plain = stockPrepHandoffStepPlain(key ?? '')
  return plain ? bi(plain.zh, plain.en) : (key ?? '—')
}

const projectNo = ref<string>(props.projectNo ?? '')

/**
 * P0-1 (F5) — the shell keeps `props.projectNo` in step with the project open elsewhere on this page.
 * NON-IMMEDIATE on purpose: the initial value is already captured by the `ref()` seed above, and this
 * view's own contract (see StockPreparationHandoff.spec.ts's `render()` helper) is "no onMounted, no
 * watcher firing on mount — it loads when the operator asks". So this fires ONLY on a genuine
 * post-mount CHANGE — the shell's `?projectNo=` moving under an already-mounted instance (P1's
 * `embedded` panel; today's tab-switch remounts fresh so the seed alone already covers it) or a test
 * driving the prop directly. A change RESETS the input to the new number and, when it is non-empty,
 * RELOADS that project's queue; an emptied value only resets the box — there is no project to load a
 * queue for.
 */
watch(() => props.projectNo, (next) => {
  const value = typeof next === 'string' ? next : ''
  if (value === projectNo.value) return
  projectNo.value = value
  if (value) void loadQueue()
})

const statusFilter = ref<StockPreparationDecisionStatus | ''>('')
const busy = ref(false)
/** What went wrong last, with the number it is about; null for what is not about one project. */
const failure = ref<{ code: string; projectNo: string | null } | null>(null)
const errorCode = computed<string | null>(() => {
  const last = failure.value
  return last && (last.projectNo === null || last.projectNo === projectNo.value.trim()) ? last.code : null
})
/** Has a list read been asked for this number? `errorCode` cannot answer that: the project directory sets it too. */
const triedProjectNo = ref<string | null>(null)
const listTried = computed(() => triedProjectNo.value === projectNo.value.trim())
/** The last list read, with the number it was read for. */
const loadedList = ref<{ projectNo: string; queue: StockPreparationDecisionQueue } | null>(null)
/** The list on screen. Rows of one project never stand under the number of another. */
const queue = computed<StockPreparationDecisionQueue | null>(() => {
  const list = loadedList.value
  return list && list.projectNo === projectNo.value.trim() ? list.queue : null
})
/** The filter the rows on screen were read with; the select may have moved on since. */
const loadedStatus = ref<StockPreparationDecisionStatus | ''>('')
/** P1-2: forward every change to `queue` up to whoever composed this view — see the emit's own
 *  comment for why (Panel 2's progress bar reads `byStatus` off this, no second fetch). */
watch(queue, (value) => {
  emit('queue-changed', value)
})
const readiness = ref<StockPreparationDecisionReadiness | null>(null)
const loadedEntry = ref<{ projectNo: string; entry: StockPreparationDecisionValueEntry } | null>(null)
const valueEntry = computed<StockPreparationDecisionValueEntry | null>(() => {
  const loaded = loadedEntry.value
  return loaded && loaded.projectNo === projectNo.value.trim() ? loaded.entry : null
})
const selected = ref<StockPreparationDecisionRow | null>(null)
/** The row that was being decided and could not be: marked in the list, so its result can be found. */
const refusedDecisionId = ref<string | null>(null)
/** Keep the closed form until dismissed or the same decision revision is reopened. */
const unsavedDraft = ref<{
  projectNo: string
  decisionId: string
  inputFingerprint: string | null
  action: StockPreparationResolutionAction
  value: string
  aux: string
  notes: string
} | null>(null)
const formEl = ref<HTMLFormElement | null>(null)
const resolutionAction = ref<StockPreparationResolutionAction>('keep_multiple_rows')
const resolvedValue = ref('')
const resolvedAuxValue = ref('')
const notes = ref('')
const decisionChanged = () => Boolean(resolvedValue.value.trim() || resolvedAuxValue.value.trim()
  || notes.value.trim() || resolutionAction.value !== 'keep_multiple_rows')
const editingDecision = () => !!selected.value && decisionChanged()
const hasDraft = () => !!unsavedDraft.value || editingDecision()
useWorkbenchDraft(hasDraft)

function confirmDiscard(): boolean {
  return window.confirm(bi('放弃未保存的冲突处理决定？', 'Discard the unsaved conflict decision?'))
}
/** Set after a successful export whose project had zero ACTIVE material rows — the download still
 *  happened (a valid, headers-only workbook), this is purely the plain-language notice for it. */
const exportEmptyNotice = ref(false)

// --- 一线看得见自己工厂的项目 ------------------------------------------------------------------
//
// The caller's OWN-TENANT project directory. Loaded on mount so the page opens on the operator's work
// rather than on an empty input; the server refuses this read to any principal without a tenant of
// its own, so nothing here can show one tenant another tenant's names.
const directory = ref<StockPreparationOperatorDirectory | null>(null)

const directoryProjects = computed<StockPreparationOperatorProject[]>(() => {
  // `Array.isArray` rather than a truthiness check on `directory.value`: this page renders whatever
  // the envelope parser hands back, and a degraded or partial payload (an older server, a truncated
  // response) must leave the operator with an empty list, never a blank page from a thrown computed.
  const projects = directory.value && Array.isArray(directory.value.projects) ? directory.value.projects : []
  // Only rows that actually carry a number can be picked or typed — a nameless/numberless row would
  // be an unselectable datalist entry, which is worse than absent.
  return projects.filter((project) => typeof project.projectNo === 'string' && project.projectNo.length > 0)
})

/** An archived project takes no decisions, and the project list keeps it apart as well. */
const activeProjects = computed(() => directoryProjects.value.filter((project) => project.archived !== true))

/** The worklist proper: the projects with something waiting ON THIS PAGE, busiest first, then by number. */
const worklist = computed<StockPreparationOperatorProject[]>(() =>
  activeProjects.value
    .filter((project) => worklistCounts(project).here > 0)
    .slice()
    .sort((left, right) => (worklistCounts(right).here - worklistCounts(left).here)
      || String(left.projectNo).localeCompare(String(right.projectNo))))
/** Projects whose waiting items are all pull holds: opening them here would show nothing to do. */
const holdOnlyProjects = computed<StockPreparationOperatorProject[]>(() =>
  activeProjects.value.filter((project) => worklistCounts(project).here === 0 && worklistCounts(project).holds > 0))

/** Is the number in the box a project of the caller's? The host only embeds this view in a project it has read. */
const projectKnown = computed<boolean>(() => props.embedded === true
  || directoryProjects.value.some((project) => project.projectNo === projectNo.value.trim()))
/** Set when a refresh failed: the older list stays on screen, but a project may have been pulled since. */
const directoryStale = ref(false)
/** Only an answer that says it read every project proves that a number is missing. */
const directoryComplete = computed<boolean>(() => directory.value !== null && !directoryStale.value
  && directory.value.pullTargetReady === true && directory.value.directoryMayBeIncomplete === false)

/**
 * WHICH empty state, if any. Decided by the pure helper in plainLanguage.ts rather than inline, so
 * the copy and the condition it belongs to cannot drift apart.
 *
 * NO DIRECTORY IS ITSELF A STATE, not silence. Returning null here — which the first version did
 * whenever `directory.value` was null — rendered NOTHING for the three principals who never get a
 * directory: a `stock-prep:read`-only queue watcher (no request is issued for them at all), an
 * operate-holder whose load failed, and the tenantless platform admin the server refuses by design.
 * All three previously saw 「都清了」; a blank page is a worse answer than a wrong one, because the
 * operator cannot even tell the page finished loading.
 */
const emptyState = computed<string | null>(() => {
  const loaded = directory.value
  // `directoryReady` is about the archive table only; with one table per project, projects exist without it.
  const hasProject = projectKnown.value || directoryProjects.value.length > 0
  return stockPrepDirectoryEmptyState({
    directoryAvailable: loaded !== null && (directoryComplete.value || projectKnown.value),
    // Coerced defensively for the same reason as above: a partial payload must read as a project list
    // that could not be read, never crash and never claim "all clear".
    directoryReady: hasProject || (loaded !== null && loaded.directoryReady === true),
    ledgerReady: loaded !== null && loaded.ledgerReady === true,
    projectCount: hasProject ? 1 : loaded?.projectCount ?? 0,
    projectNo: projectNo.value,
    projectKnown: projectKnown.value,
    pendingRowCount: queue.value && Array.isArray(queue.value.rows) ? queue.value.rows.length : 0,
  })
})

const emptyStateText = computed<StockPrepPlainEntry>(() =>
  stockPrepDirectoryEmptyPlain(emptyState.value) ?? { zh: '', en: '' })

/**
 * Only a filter that leaves 「等您确认」 out can hide work. Every other empty list keeps its own state,
 * with its reason and its button; without a directory that state would claim nothing is waiting.
 */
const filterHidesRows = computed(() => Boolean(loadedStatus.value) && loadedStatus.value !== 'pending'
  && (emptyState.value === 'nothing_pending' || emptyState.value === 'directory_unavailable'))

const heldProject = computed<StockPrepPlainText>(() => stockPrepHeldProjectCopy(canSync.value))
const standingDecision = computed<StockPrepPlainText>(() => stockPrepStandingDecisionCopy(canSync.value))
const syncWhenNeeded = computed<StockPrepPlainText>(() => (canSync.value ? STOCK_PREP_MAY_SYNC : STOCK_PREP_ASK_PULLER_TO_SYNC))

const emptyNext = computed<string>(() => {
  if (emptyState.value === 'nothing_pending') {
    // Filtered to 「等您确认」: earlier decisions are off screen, so this has to hold with and without them.
    if (loadedStatus.value) {
      return `${bi(STOCK_PREP_KEPT_ROWS_COPY.settled.zh, STOCK_PREP_KEPT_ROWS_COPY.settled.en)}${bi('改回「全部」再刷新，可以看到每行是怎么定的。', ' Set "Show only" back to All and refresh to see how each row was decided.')}`
    }
    if (!canSync.value) return bi(STOCK_PREP_ASK_PULLER_TO_SYNC.zh, STOCK_PREP_ASK_PULLER_TO_SYNC.en)
  }
  return bi(emptyStateText.value.zhNext ?? '', emptyStateText.value.enNext ?? '')
})

/** What follows once nothing is pending depends on what was chosen; no choice at all leaves an ordinary sync. */
const settledText = computed<string>(() => {
  const chosen = (queue.value?.rows ?? []).filter((row) => row.status === 'confirmed')
  const kept = chosen.some((row) => row.resolutionAction === 'keep_multiple_rows')
  const held = chosen.filter((row) => row.resolutionAction === 'accept_current' || row.resolutionAction === 'manual_hold').length
  const parts = [canDecide.value ? bi('没有等您定的行了。', 'Nothing is waiting for you.') : bi('没有等着定的行了。', 'Nothing is waiting for a decision.')]
  if (held > 0) parts.push(bi(`有 ${held} 条选了先不采用新数据。${standingDecision.value.zh}`, `${held} row(s) were set not to use the new data. ${standingDecision.value.en}`))
  if (kept) parts.push(bi(STOCK_PREP_KEPT_ROWS_COPY.settled.zh, STOCK_PREP_KEPT_ROWS_COPY.settled.en))
  if (!held && !kept) parts.push(bi(syncWhenNeeded.value.zh, syncWhenNeeded.value.en))
  return parts.join(bi('', ' '))
})

/** `byStatus` counts every row of an unfiltered read; an answer without it falls back to the row count. */
const pendingCount = computed<number>(() => {
  const tally = queue.value?.byStatus ?? {}
  if (typeof tally.pending === 'number') return tally.pending
  return Object.keys(tally).length > 0 ? 0 : queue.value?.rowCount ?? 0
})
const allSettled = computed(() => Boolean(queue.value) && !loadedStatus.value
  && pendingCount.value === 0 && (queue.value?.rows.length ?? 0) > 0)

/** The directory adds open pull holds to `pendingDecisionCount`; those are handled on the other page. */
function worklistCounts(project: StockPreparationOperatorProject): { here: number; holds: number } {
  const total = project.pendingDecisionCount
  const holds = project.openRefreshHoldCount
  return typeof holds === 'number' && holds > 0 && holds <= total
    ? { here: total - holds, holds }
    : { here: total, holds: 0 }
}

/** Until the first read there are no rows to act on, so 「查看」 is the one main button. */
const viewIsPrimary = computed(() => !props.embedded && !queue.value
  && (projectNo.value !== '' || worklist.value.length === 0))
const showStart = computed(() => !props.embedded && !queue.value && !(listTried.value && errorCode.value))
const startHint = computed<string>(() => {
  if (busy.value) return bi('正在读取…', 'Reading…')
  if (projectNo.value) return bi('点「查看」，读取这个项目等着处理的行。', 'Press Show to read what this project is waiting on.')
  if (directoryBusy.value) return bi('正在读取您的项目…', 'Reading your projects…')
  if (worklist.value.length > 0) return bi('点上面一个项目，看看要处理什么。', 'Pick a project above to see what needs a decision.')
  if (emptyState.value === 'nothing_synced' || emptyState.value === 'ledger_missing') {
    return bi(
      `${emptyStateText.value.zh}${emptyStateText.value.zhNext ?? ''}`,
      `${emptyStateText.value.en} ${emptyStateText.value.enNext ?? ''}`,
    )
  }
  if (emptyState.value === 'nothing_pending') {
    return bi('现在没有项目在等您处理。要看某个项目以前的记录，输入项目号后点「查看」。', 'No project is waiting for you. To look at past decisions, enter a project number and press Show.')
  }
  return bi('输入项目号，再点「查看」，就能看到这个项目等着处理的行。', 'Enter a project number and press Show to see what it is waiting on.')
})

/**
 * The directory load has its OWN busy flag rather than sharing `busy` with the queue.
 *
 * That is not tidiness. `busy` disables the queue's own controls, and this load starts on mount — so
 * sharing it would leave 「刷新列表」 and every other control dead for the duration of a request the
 * operator did not ask for, and would make "can I click refresh yet" depend on a race with a
 * background fetch. The two concerns are independent and their spinners must be too.
 */
const directoryBusy = ref(false)

/**
 * THE TWO SERVER REFUSALS THAT ARE NOT FAULTS.
 *
 * The directory read is scoped to the caller's OWN tenant and requires the host to vouch for the
 * pairing, so it refuses two whole classes of principal BY DESIGN:
 *
 *   OPERATOR_SCOPE_TENANT_REQUIRED     — a tenantless platform admin (us: the consultant, support).
 *                                        They pass the permission gate and are then refused because
 *                                        they have no tenant of their own, which is the guard doing
 *                                        its job, not an outage.
 *   OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE — the deployment injects no host membership seam, so the
 *                                        read fails closed. Nothing the person at the screen can do.
 *
 * Both arrive on MOUNT, unprompted, which put a red write-flavoured error line on the page for every
 * platform admin on every single page open. Neither is actionable and neither is news, so neither
 * becomes an error banner. They are not silent, either: `directory_unavailable` renders in the empty
 * state and says exactly what is and is not known. The list is a CLOSED set of two codes — any other
 * failure, a 500 included, still surfaces, because a directory that genuinely broke IS news.
 */
const DIRECTORY_NOT_FOR_THIS_PRINCIPAL = Object.freeze([
  'OPERATOR_SCOPE_TENANT_REQUIRED',
  'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE',
])

let directoryRead = 0

/**
 * The tab needs the project list's own read: with one table per project, only that one returns the projects
 * people pulled. It shares one answer for five seconds, which is good enough on opening the page; whoever
 * presses refresh or has just saved a decision needs a new one. Embedded, only `ledgerReady` is used, so
 * that stays the plain read (its cost ruling is in operatorHomeDirectory.ts).
 */
async function loadDirectory(when: 'opened' | 'asked' | 'decided' = 'asked'): Promise<void> {
  if (!can('confirmationQueue.projectDirectory')) return
  const mine = ++directoryRead
  const sameSession = queueSessionCurrent()
  directoryBusy.value = true
  try {
    if (when !== 'opened') invalidateStockPreparationOperatorHomeDirectory(props.scope)
    const loaded = await (props.embedded
      ? readStockPreparationOperatorDirectory(props.scope)
      : readStockPreparationOperatorHomeDirectory(props.scope))
    if (mine !== directoryRead || !sameSession()) return
    directory.value = loaded
    directoryStale.value = false
    // Its own earlier failure, not one of a project.
    if (failure.value?.projectNo === null) failure.value = null
  } catch (error) {
    if (mine !== directoryRead || !sameSession()) return
    // The decision itself was saved, so no error line; the old counts are wrong now and must not stay.
    if (when === 'decided') {
      directory.value = null
      return
    }
    if (error instanceof StockPreparationConfirmApiError
      && DIRECTORY_NOT_FOR_THIS_PRINCIPAL.includes(error.code)) {
      // Not an error to report — see above. `directory.value` null is what the empty
      // state reads to say "no worklist for you, and we cannot judge this number".
      directory.value = null
      return
    }
    // Every other failure surfaces on the page's one error line like any other — an operator whose
    // worklist silently failed to load would read the empty page as "no work", which is the exact
    // dishonesty this change exists to remove.
    directoryStale.value = true
    recordError(error, null)
  } finally {
    if (mine === directoryRead) directoryBusy.value = false
  }
}

/**
 * P1-2: the "回到上面再同步一次" button's ONE handler, for both modes. Embedded routes through the
 * new `embedded-resync` emit (the host already IS "上面"); every existing, non-embedded caller keeps
 * emitting exactly the `navigate-stage` call it always has — same event name, same two arguments.
 */
function handleResync(): void {
  if (props.embedded) {
    emit('embedded-resync')
    return
  }
  emit('navigate-stage', 'project-board', projectNo.value)
}

/**
 * The shell keeps whatever project it has open when no number is sent, so the number in the box always
 * goes along; one the directory does not hold is refused here instead. Without a complete directory nothing
 * can be checked, and 「物料变更确认」 shows the number it was given.
 */
const refusedJump = ref('')
function goRefreshQueue(): void {
  const target = projectNo.value.trim()
  const known = target === (props.projectNo ?? '').trim() || projectKnown.value
  refusedJump.value = directoryComplete.value && !known ? target : ''
  if (refusedJump.value) return
  if (target) emit('navigate-stage', 'refresh-queue', target)
  else emit('navigate-stage', 'refresh-queue')
}

/** Pick a project from the worklist: fill the number the typed path already uses, then load it. */
async function pickProject(project: StockPreparationOperatorProject): Promise<void> {
  if (!project.projectNo) return
  projectNo.value = project.projectNo
  await loadQueue()
}

// The page opens on the operator's own work. A caller without the capability loads nothing and sees
// exactly the surface they saw before this change.
onMounted(() => {
  void loadDirectory('opened')
})

/**
 * 通知下一步 state. INERT is the fail-soft resting position, and it is what the view holds whenever
 * the status is unknown for ANY reason — no project number typed yet, no `handoff.read` grant, a
 * deployment whose backend predates this route, or a rejected fetch. `configured: false` renders no
 * control and no status line, which is exactly the behaviour of a deployment that has not set a
 * chain up, so an outage degrades to "feature absent" rather than to a broken queue.
 */
const HANDOFF_INERT: StockPreparationHandoffStatus = Object.freeze({
  configured: false,
  projectNo: '',
  expectedTargetId: null,
  steps: [],
  stepCount: 0,
  stepIndex: null,
  currentStepKey: null,
  terminal: false,
  completed: false,
  isCurrentHandler: false,
  notifiedStepIndex: null,
  notificationsConfigured: false,
  resendableStepKey: null,
  lostStepKeys: [],
})

/** Whose turn it is, with the number it was read for: nobody may see or pass on one project's turn under another's number. */
const loadedHandoff = ref<{
  projectNo: string
  status: StockPreparationHandoffStatus
  registration: string | null | undefined
  reopen: boolean
} | null>(null)
const handoff = computed<StockPreparationHandoffStatus>(() => {
  const turn = loadedHandoff.value
  return turn && turn.projectNo === projectNo.value.trim() ? turn.status : HANDOFF_INERT
})
/** The last advance's result — the source of the plain-language notice, cleared on each new press. */
const handoffAdvance = ref<StockPreparationHandoffAdvanceResult | null>(null)
// What the last press did says nothing about another number.
watch(() => projectNo.value.trim(), () => {
  handoffAdvance.value = null
  exportEmptyNotice.value = false
})

/**
 * What to tell the operator after an advance.
 *
 * THE DISCRIMINATOR IS `notifyOutcome`, NOT `changed`, and that correction is the whole of this
 * comment. `changed` says whether the TURN moved; it says nothing about whether a message went out.
 * Those two used to be the same question, and the first version of this notice short-circuited on
 * `changed === false` and printed 「没有重复通知」.
 *
 * They came apart when the notification claim became a compare-and-set of its own: a request that is
 * BOTH a replay and the one that finally sends the owed notice is now ordinary, and so is the same
 * request FAILING to send it. On the old wording an operator whose resend had just failed — or
 * half-failed across 仓库 and 采购 — was told in words that nothing needed sending. The claim is spent
 * by then, so no later click can ever resend it: being told the wrong thing here is terminal, and the
 * group that missed the notice is never chased.
 *
 * So: if something was actually attempted (sent / partial / failed), say what happened to it. Only
 * `skipped` and `not_configured` on an unchanged turn are genuinely "nothing needed sending".
 */
const handoffNoticeText = computed<string>(() => {
  const result = handoffAdvance.value
  if (!result) return ''
  // J2: `resumed` is the COMMITTED verdict that this click took the claim, so a request carrying it
  // may never render the replay sentence — whatever the outcome. The first cut checked only
  // `attempted`, which left one outcome ('not_configured', now 'no_destination') reaching the
  // 「没什么要发」 wording on a click that had just spent the hop's one chance to be announced.
  // The predicate lives in confirmationQueue.ts, shared with 项目备料页, so the two cannot disagree.
  if (stockPreparationHandoffAdvanceWasReplay(result)) {
    return bi(
      '这一步之前已经交接过了,没有重复通知。',
      'This step had already been handed on, so nobody was notified a second time.',
    )
  }
  const plain = stockPrepHandoffOutcomePlain(result.notifyOutcome)
  if (!plain) return bi('已经交给下一步了。', 'It has been handed on to the next step.')
  const lead = bi(plain.zh, plain.en)
  const next = bi(plain.zhNext ?? '', plain.enNext ?? '')
  const body = next ? `${lead} ${next}` : lead
  // A RESUME is not the same event as a first advance and must not be described as one: the turn
  // moved earlier, and what this click did was send the notice that hop had been owed since.
  if (result.resumed === true && result.notifyOutcome === 'sent') {
    return `${bi('这一跳之前没发出去的通知,这次补发了。', 'The notice this step had been owed was sent now.')} ${body}`
  }
  return body
})

/** The enum, kept on screen but subordinate — what a person quotes when they ask us about it. */
const handoffNoticeToken = computed<string | null>(() => handoffAdvance.value?.notifyOutcome ?? null)

/**
 * IS THERE A HOP WHOSE NOTICE NEVER WENT OUT? The claim is monotonic, so once a later hop is claimed
 * an earlier owed one can never be sent by anyone — pressing the button again does not help, and
 * until this line existed nothing on the screen said so.
 *
 * Two guards, both load-bearing. `notificationsConfigured` keeps a deliberate turn-state-only
 * deployment — whose `notifiedStepIndex` is null forever and correctly so — from being told it has
 * lost every notice it never meant to send. And the comparison is against `stepIndex - 1` because the
 * CURRENT hop has not been handed off yet: its notice is not late, it is not due.
 */
const handoffLostStepKeys = computed<string[]>(() => {
  const state = handoff.value
  if (!state.configured) return []
  return Array.isArray(state.lostStepKeys) ? state.lostStepKeys : []
})

/**
 * The step whose notice is still owed AND still sendable by this caller. Server-computed. The
 * derivation is shared with 项目备料页 (confirmationQueue.ts) so the two buttons cannot disagree.
 */
const handoffResendableStepKey = computed<string | null>(() => stockPreparationHandoffResendableStepKey(handoff.value))

/** The committed labels for the lost hops, so the sentence names them rather than counting them. */
const handoffLostStepLabels = computed<string>(() =>
  handoffLostStepKeys.value.map((key) => handoffStepLabel(key)).join('、'))

/** What the currently chosen handling actually does, in one line, before the operator commits. */
const selectedActionHint = computed<string>(() => {
  const plain = stockPrepEnumPlain(STOCK_PREP_DECISION_ACTION_PLAIN, resolutionAction.value)
  if (!plain) return ''
  const entry = STOCK_PREP_DECISION_ACTION_PLAIN[resolutionAction.value]
  return bi(entry?.zhNext ?? '', entry?.enNext ?? '')
})

/** Only `keep_multiple_rows` releases the rows (the server's READBACK_POLICY_BY_RESOLUTION_ACTION). */
const selectedActionEffect = computed<string>(() => {
  const effect = resolutionAction.value === 'keep_multiple_rows' ? STOCK_PREP_KEPT_ROWS_COPY.choice : heldProject.value
  return bi(`${effect.zh}${STOCK_PREP_DECISION_FINAL.zh}`, `${effect.en} ${STOCK_PREP_DECISION_FINAL.en}`)
})

/** Only the clamped enum code reaches state — a server message could carry a value. */
function recordError(error: unknown, about: string | null): void {
  failure.value = {
    code: error instanceof StockPreparationConfirmApiError ? error.code : 'STOCK_PREPARATION_CONFIRM_REQUEST_FAILED',
    projectNo: about,
  }
}

async function run(task: () => Promise<void>, isCurrent: () => boolean = () => true): Promise<void> {
  const about = projectNo.value.trim()
  busy.value = true
  failure.value = null
  try {
    await task()
  } catch (error) {
    if (!isCurrent()) return
    recordError(error, about)
  } finally {
    busy.value = false
  }
}

/**
 * Read the registration before the queue and display both answers together.
 *
 * The turn signal is an addition to this page, not a precondition of it: a
 * deployment whose backend predates the handoff route, or one having a bad minute, must leave the
 * confirmation queue — the only page a floor operator has — working exactly as before. So this
 * swallows its own failure into INERT (feature absent) and never touches `errorCode` or `busy`.
 */
let handoffRead = 0
async function loadHandoff(requested: string): Promise<typeof loadedHandoff.value | undefined> {
  const mine = ++handoffRead
  if (!requested || !can('handoff.read')) return null
  const previous = loadedHandoff.value?.projectNo === requested ? loadedHandoff.value : null
  if (previous?.reopen) return previous
  let status = HANDOFF_INERT
  try {
    const answer = await readStockPreparationHandoff({ ...props.scope, projectNo: requested })
    if (answer && typeof answer === 'object') status = answer
  } catch {
    // Stays inert, see above.
  }
  // Kept with its number also when the box has moved on: back at this number, the turn from before would be wrong.
  if (mine !== handoffRead) return
  const registration = status.configured ? status.expectedTargetId ?? null : previous?.registration
  const reopen = status.configured && (status.projectNo !== requested
    || (previous?.registration !== undefined && previous.registration !== registration))
  return { projectNo: requested, status: reopen ? HANDOFF_INERT : status, registration, reopen }
}

/**
 * The queue reload point — the operator's own 刷新列表 press, the P0-1 prop watcher (a project
 * change elsewhere on the page), the P0-8 auto-reload after a successful admin reconcile (the shell
 * calls this SAME function via `defineExpose`), and a successful confirm submit. One implementation,
 * so none of those four callers can end up re-fetching a slightly different shape.
 *
 * THE RESPONSE IS CHECKED, not trusted verbatim — and "unreadable" is NOT normalised into "empty".
 *
 * Two different failures used to share one outcome here. A payload that IS a queue but is missing a
 * field (an older backend that answers no `parkedCount`, a truncated `byStatus`) has to be filled in
 * defensively, or `queue.rows` stays `undefined` and the very next render white-screens the only page
 * a floor operator has. But a payload that is not a queue AT ALL — `{}`, `undefined` from an
 * unparseable 200, the HTML an SPA-fallback proxy answers with (this repo shipped exactly that in
 * r12–r16) — carries no evidence about anything, and filling THAT in produced a fabricated
 * `{rowCount: 0, rows: []}`. With a ready ledger and a known project that renders as
 * `nothing_pending`「没有要您拿主意的事」 plus an action button: the page confidently telling an
 * operator their project is clear because it could not read it. G4 (「看不到」不能渲染成「没有」).
 *
 * So the shape is the branch. Queue-shaped (a numeric `rowCount` or an array `rows`) → fill in the
 * rest. Anything else → an ordinary error on this page's one error line, `queue.value` untouched, no
 * empty state and no button — the same "say nothing about rows nobody could read" the page did before
 * the auto-reload existed, minus the crash.
 */
const QUEUE_UNREADABLE_CODE = 'STOCK_PREPARATION_DECISION_QUEUE_UNREADABLE'

function isQueueShaped(result: unknown): result is StockPreparationDecisionQueue {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false
  const candidate = result as Partial<StockPreparationDecisionQueue>
  return typeof candidate.rowCount === 'number' || Array.isArray(candidate.rows)
}

let queueRead = 0
let disposed = false
onBeforeUnmount(() => { disposed = true })

function queueSessionCurrent() {
  const session = captureStockPrepSession()
  const { tenantId, workspaceId } = props.scope
  return () => !disposed && session.current() && tenantId === props.scope.tenantId && workspaceId === props.scope.workspaceId
}

async function loadQueue(): Promise<void> {
  const mine = ++queueRead
  const sameSession = queueSessionCurrent()
  const current = () => mine === queueRead && sameSession()
  const requestedProjectNo = projectNo.value.trim()
  const requestedStatus = statusFilter.value
  triedProjectNo.value = requestedProjectNo
  await run(async () => {
    const turn = await loadHandoff(requestedProjectNo)
    if (!current() || turn === undefined) return
    const turnRead = handoffRead
    const result = await listStockPreparationDecisions({
      ...props.scope,
      projectNo: requestedProjectNo,
      status: requestedStatus === '' ? null : requestedStatus,
    })
    // An older answer never replaces a newer one.
    if (!current() || turnRead !== handoffRead) return
    if (!isQueueShaped(result)) {
      // Thrown, not assigned: `run` turns it into the page's error line, and a THROW is what leaves
      // `queue.value` exactly as it was — a previous good read stays on screen rather than being
      // replaced by a made-up empty one.
      throw new StockPreparationConfirmApiError(200, QUEUE_UNREADABLE_CODE, null)
    }
    loadedHandoff.value = turn
    loadedStatus.value = requestedStatus
    const before = loadedList.value
    if (before?.projectNo !== requestedProjectNo) loadedEntry.value = null
    const rows = Array.isArray(result.rows) ? result.rows : []
    loadedList.value = {
      projectNo: requestedProjectNo,
      queue: {
        rowCount: typeof result.rowCount === 'number' ? result.rowCount : 0,
        byStatus: result.byStatus && typeof result.byStatus === 'object' ? result.byStatus : {},
        byResolutionAction: result.byResolutionAction && typeof result.byResolutionAction === 'object' ? result.byResolutionAction : {},
        parkedCount: typeof result.parkedCount === 'number' ? result.parkedCount : 0,
        rows,
      },
    }
    // The form may stay open only for a row that is on screen and still waiting.
    const open = selected.value
    if (open) {
      selected.value = rows.find((row) => row.decisionId === open.decisionId && row.status === 'pending') ?? null
      if (!selected.value) keepUnsavedDraft(open, before?.projectNo ?? requestedProjectNo)
    }
  }, current)
}

async function loadReadiness(): Promise<void> {
  await run(async () => {
    readiness.value = await readStockPreparationDecisionReadiness(props.scope)
  })
}

let entryRead = 0
async function loadValueEntry(decisionId: string | null): Promise<void> {
  if (!decisionId) return
  const mine = ++entryRead
  const requested = projectNo.value.trim()
  await run(async () => {
    const entry = await readStockPreparationValueEntry({ ...props.scope, decisionId })
    if (mine === entryRead) loadedEntry.value = { projectNo: requested, entry }
  })
}

/** Same client-side trigger the generic Multitable export uses (MultitableWorkbench.vue): a Blob
 *  object URL + a synthetic `<a download>` click, never a direct `<a href>` to the API (which would
 *  carry no Authorization header) and never window.open. */
function triggerExportDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  URL.revokeObjectURL(url)
}

async function exportMaterials(): Promise<void> {
  if (!projectNo.value) return
  exportEmptyNotice.value = false
  const requested = projectNo.value.trim()
  const exportSignature = () => {
    const browserScope = readStockPrepBrowserScope()
    if (browserScope === null) return null
    return JSON.stringify([readAuthSessionSignature(), browserScope, props.scope])
  }
  const requestedSession = exportSignature()
  const sameSession = () => requestedSession !== null && exportSignature() === requestedSession
  await run(async () => {
    const result = await exportStockPreparationPrepLines({ ...props.scope, projectNo: projectNo.value }, () => {
      if (!sameSession()) throw new Error('session changed')
    })
    if (!sameSession()) return
    triggerExportDownload(result.blob, result.filename)
    exportEmptyNotice.value = result.activeRowCount === 0 && requested === projectNo.value.trim()
  }, sameSession)
}

/**
 * 通知下一步. `fromStepKey` is the step this view BELIEVES is current; the server compares it to the
 * one it actually holds and answers 409 STEP_MISMATCH when somebody else moved first — which is why
 * a stale page cannot double-advance the chain. The server also re-checks that the caller is the
 * current handler; the button's `isCurrentHandler` condition is courtesy, not the gate.
 */
async function advanceHandoff(): Promise<void> {
  // FINISH WHAT IS OWED BEFORE MOVING ON. When a hop's notice is still unsent, replaying THAT hop is
  // what sends it; advancing the current one instead would claim the next step and push the monotonic
  // max past the owed hop, losing it for good. So the resend wins when both are possible — which is
  // also what the invitation on screen promises the click will do. The shared helper is the same one
  // 项目备料页 presses with.
  const cursor = handoff.value
  const fromStepKey = stockPreparationHandoffFromStepKey(cursor)
  if (!projectNo.value || !fromStepKey) return
  handoffAdvance.value = null
  const requested = projectNo.value.trim()
  const sameSession = queueSessionCurrent()
  await run(async () => {
    const result = await advanceStockPreparationHandoff({
      ...props.scope,
      projectNo: requested,
      fromStepKey,
      expectedTargetId: cursor.expectedTargetId,
    })
    if (!sameSession()) return
    if (requested === projectNo.value.trim()) handoffAdvance.value = result
    if (loadedHandoff.value?.projectNo === requested) {
      const turn = await loadHandoff(requested)
      if (turn !== undefined && sameSession()) loadedHandoff.value = turn
    }
  }, sameSession)
}

/**
 * Why this row cannot be decided here, in the operator's own words — or `''` when it can.
 *
 * The confirm endpoint implements exactly one conflict type today; every other row answers 409 with
 * "resolutionAction is not valid for this conflict type", which reads like "pick a different
 * option" when in fact no option on this page will ever work. Observed against the customer's own
 * PLM on 2026-09-04: BOM lines pointing at parts absent from the parts library hold as
 * `missing_component`, land in this queue as pending, and cannot be cleared from here at all — the
 * only way out is repairing the source and syncing again. (No promise that the entry then closes: the
 * sync skips the reconcile that closes entries when its plan holds nothing.)
 * So the row says that, instead of offering three buttons that all fail.
 */
function rowUnconfirmableReason(row: StockPreparationDecisionRow): string {
  if (!row.decisionId || row.status !== 'pending') return ''
  if (isConfirmableConflictType(row.conflictType)) return ''
  if (row.conflictType === 'missing_component') {
    return bi(
      '这条在这一页处理不了:BOM 里引用的零件在源系统的物料表里找不到。请到源系统补上该零件(或修正它的编号),再重新同步。',
      'This one cannot be settled here: the BOM line points at a part that is not in the source system\'s parts library. Add the part there (or correct its id), then sync again.',
    )
  }
  // THE CARRY FAMILY IS NOT A SOURCE-DATA DEFECT (2026-09-10, second cut). Splicing the source-fix
  // remedy onto every mapped type produced sentences that contradicted their own first half:
  // 「这一行要不要接上一版数据,需要有人确认。请到源系统修正数据后重新同步」 — the customer's source
  // system holds nothing to correct, and the next sync leaves the row exactly where it is. A carry
  // hold asks whether THIS new ADD row continues from an earlier version; its confirmation surface
  // is the K2 carry route (`applyCarryViaConfirm` / `carry_via_confirm`, see
  // docs/development/takeover-beiliao-20260821/anonymous-hold-identity-spec-20260829.md:258), which
  // this queue does not drive. So: describe it, refuse it, route it to a human who can — and claim
  // no cause. MUST stay ahead of the mapped branch below, which is the one that offers the fix.
  if (isCarryConflictType(row.conflictType)) {
    // Fail-soft exactly like every other lookup on this page: a carry type the vocabulary somehow
    // lacks still gets the refusal, with its raw token standing in for the description.
    const carryPlain = stockPrepConflictTypePlain(row.conflictType)
    const carryZh = carryPlain ? carryPlain.zh : (row.conflictType || '')
    const carryEn = carryPlain ? carryPlain.en : (row.conflictType || '')
    return bi(
      `这条在这一页处理不了:${carryZh}。这一类不是源数据问题,本页还没有对应的确认入口,请联系管理员。`,
      `This one cannot be settled here: ${carryEn}. This kind is not a source-data problem — this page has no place to confirm it yet; contact an administrator.`,
    )
  }
  // Any OTHER conflict type this vocabulary knows about — today exactly the per-cell coercion family
  // (`SOURCE_VALUE_*`), the carry family having been routed above and `missing_component` having
  // returned already — gets the same "what it means, what would work" shape as the missing_component
  // branch; anything it does NOT know about (a genuinely future type) degrades to the conservative
  // sentence that follows — still refused, still explained.
  // ADDING A KEY TO `STOCK_PREP_CONFLICT_TYPE_PLAIN` MEANS CHOOSING A BRANCH HERE: landing in this
  // one asserts a person can fix the row in the source system. `StockPreparationUnconfirmableHold`
  // pins the vocabulary's key set for that reason — a new family turns it red until it is routed.
  const plain = stockPrepConflictTypePlain(row.conflictType)
  if (plain) {
    return bi(
      `这条在这一页处理不了:${plain.zh}。请到源系统修正数据后重新同步;确实需要人工处理请联系管理员。`,
      `This one cannot be settled here: ${plain.en}. Fix the data in the source system and sync again; contact an administrator if it genuinely needs manual handling.`,
    )
  }
  return bi(
    '这一类目前还不能在这一页确认,系统会拒绝。请联系我们,或先到源系统修正数据后重新同步。',
    'This kind cannot be confirmed here yet — the server refuses it. Contact us, or fix the data in the source system and sync again.',
  )
}

/** 「什么情况」column text — the plain sentence when the vocabulary knows this conflict type, the raw
 *  server token otherwise (EVERY LOOKUP FAILS SOFT — see plainLanguage.ts). The raw code stays on
 *  screen either way via the cell's `title`. */
function conflictTypeLabel(conflictType: string | null): string {
  const plain = stockPrepConflictTypePlain(conflictType)
  if (plain) return bi(plain.zh, plain.en)
  return conflictType || ''
}

/**
 * 顶部一句话 (2026-09-10). True only when there is at least one row still waiting on a human AND
 * every one of them is a conflict type this page cannot act on — never true on an empty queue (there
 * is nothing to say), never true while a single confirmable row remains (that row's own controls are
 * the more useful thing on screen). Scoped to `status === 'pending'`: a `confirmed`/`superseded` row
 * is not "waiting", whatever its conflict type, and `queue.rows` can hold all three statuses at once
 * once the status filter above is set to "all".
 */
const pendingQueueRows = computed<StockPreparationDecisionRow[]>(() =>
  (queue.value?.rows ?? []).filter((row) => row.status === 'pending' && Boolean(row.decisionId)),
)
const pendingUnconfirmableCount = computed<number>(() =>
  pendingQueueRows.value.filter((row) => !isConfirmableConflictType(row.conflictType)).length)
const allPendingRowsUnconfirmable = computed<boolean>(() =>
  pendingQueueRows.value.length > 0 && pendingUnconfirmableCount.value === pendingQueueRows.value.length,
)

/** A row without a button in 「处理」 still gets an answer there, unless the row already explains itself. */
function readerHint(row: StockPreparationDecisionRow): string {
  if (row.status !== 'pending') return bi('不用再处理', 'Nothing left to do')
  return rowUnconfirmableReason(row) ? '' : bi('由备料人员处理', 'For the preparation team')
}

function selectRow(row: StockPreparationDecisionRow): void {
  if (row.status !== 'pending' || !isConfirmableConflictType(row.conflictType)) return
  if (editingDecision() && !confirmDiscard()) return
  // The answer about the row before must not stand beside this one.
  refusedDecisionId.value = null
  if (failure.value && ROW_CHANGED_CODES.includes(failure.value.code)) failure.value = null
  selected.value = row
  const retained = unsavedDraft.value
  const draft = retained?.projectNo === projectNo.value.trim() && retained.decisionId === row.decisionId
    && retained.inputFingerprint === row.inputFingerprint ? retained : null
  resolutionAction.value = draft?.action ?? 'keep_multiple_rows'
  resolvedValue.value = draft?.value ?? ''
  resolvedAuxValue.value = draft?.aux ?? ''
  notes.value = draft?.notes ?? ''
  if (draft) unsavedDraft.value = null
  // The form opens below the list, which can be off screen.
  void nextTick(() => formEl.value?.scrollIntoView?.({ block: 'nearest' }))
}

/** The form closes with its row. What was typed there is shown once more instead of being lost without a word. */
function keepUnsavedDraft(row: StockPreparationDecisionRow, ofProject: string): void {
  if (!decisionChanged()) return
  unsavedDraft.value = {
    projectNo: ofProject, decisionId: row.decisionId ?? '', inputFingerprint: row.inputFingerprint,
    action: resolutionAction.value, value: resolvedValue.value, aux: resolvedAuxValue.value, notes: notes.value,
  }
  refusedDecisionId.value = row.decisionId
}

/** Client-side: the decision was saved, and only the list read that follows it failed. */
const SAVED_BUT_NOT_RELOADED_CODE = 'STOCK_PREPARATION_DECISION_SAVED_LIST_UNREAD'

/** The server's answers for a row that changed since it was read; saving it again can never work. */
const ROW_CHANGED_CODES = Object.freeze([
  'CONFIRMATION_DECISION_NOT_PENDING',
  'CONFIRMATION_DECISION_REVISION_MISMATCH',
  'CONFIRMATION_DECISION_NOT_FOUND',
])

async function submitConfirm(): Promise<void> {
  const row = selected.value
  if (!row || !row.decisionId || !row.inputFingerprint) return
  refusedDecisionId.value = null
  const requested = projectNo.value.trim()
  const sameSession = queueSessionCurrent()
  let answer = ''
  await run(async () => {
    try {
      await confirmStockPreparationDecision({
        decisionId: row.decisionId as string,
        inputFingerprint: row.inputFingerprint as string,
        resolutionAction: resolutionAction.value,
        resolvedValue: resolvedValue.value,
        resolvedAuxValue: resolvedAuxValue.value,
        notes: notes.value,
      })
      answer = SAVED_BUT_NOT_RELOADED_CODE
    } catch (error) {
      if (!sameSession()) return
      if (!(error instanceof StockPreparationConfirmApiError) || !ROW_CHANGED_CODES.includes(error.code)) throw error
      answer = error.code
      keepUnsavedDraft(row, requested)
      refusedDecisionId.value = row.decisionId
      // A filter on 「等您确认」 would hide the very row whose result is to be shown.
      statusFilter.value = ''
    }
    if (!sameSession()) return
    selected.value = null
    void loadDirectory('decided')
    if (requested === projectNo.value.trim()) await loadQueue()
  }, sameSession)
  if (!answer || !sameSession()) return
  const moved = requested !== projectNo.value.trim()
  const unread = failure.value?.projectNo === requested
  // Without a newer list, the one from before still offers a row that no longer waits.
  if ((moved || unread) && loadedList.value?.projectNo === requested) loadedList.value = null
  if (moved && triedProjectNo.value === requested) triedProjectNo.value = null
  // Last, because the reload clears the error line. What the number now in the box reported stays.
  if (unread || (answer !== SAVED_BUT_NOT_RELOADED_CODE && !failure.value)) failure.value = { code: answer, projectNo: requested }
}

// P0-8: the shell's ONE handle onto this view for the "action → result → auto-reload" wiring — after
// a SUCCESSFUL admin-triggered reconcile, the shell calls `loadQueue()` on this same mounted instance
// so the operator sees the rescanned queue without an extra manual refresh. `can` was already exposed;
// `loadQueue` reuses the view's own load path verbatim (same project number, same status filter) —
// no second implementation of "what does refreshing this queue mean".
// `loadDirectory` joins `loadQueue` here for the SECOND half of P0-8's 「任一管理动作完成 → 动作 →
// 结果 → 自动重读」: 建立确认账本 changes exactly one fact this view renders — `ledgerReady` — and that
// fact lives in the DIRECTORY payload, not the queue. Without this the admin who just created the
// ledger kept staring at 「记录确认结果的表还没建好」 and its 去「部署」 button until they refreshed by hand:
// the dead end this wave closed, re-opened one action later. The shell calls it; nothing else does.
defineExpose({ can, loadQueue, loadDirectory, mayLeave: () => !hasDraft() || confirmDiscard() })
</script>

<style scoped>
/* Type sizes, spacing and card treatment follow StockPreparationOperatorHome. */
.stock-prep-confirm {
  --ink: var(--ms-text-1);
  --sub: var(--ms-text-2);
  --line: var(--ms-border-light);
  --paper: var(--ms-bg-card);
  --blue: var(--ms-color-primary);
  --wash: color-mix(in srgb, var(--blue) 6%, var(--paper));
  container: confirm / inline-size;
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  color: var(--ink);
  font-size: 14px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.stock-prep-confirm p,
.stock-prep-confirm :is(h2, h3, dl, dd, ul) { margin: 0; }

.stock-prep-confirm__header { display: grid; gap: 6px; margin-bottom: 4px; }
.stock-prep-confirm__header h2 { font-size: var(--ms-font-size-page-title); font-weight: 700; line-height: 1.35; }
.stock-prep-confirm__lead { max-width: 52em; }
.stock-prep-confirm__readonly { font-weight: 600; }
.stock-prep-confirm__other { color: var(--sub); }

.stock-prep-confirm__card {
  box-sizing: border-box;
  min-width: 0;
  padding: var(--ms-space-4);
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--paper);
}
.stock-prep-confirm h3 { font-size: var(--ms-font-size-section-title); font-weight: 650; }

.stock-prep-confirm__bar { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 12px 14px; }
.stock-prep-confirm__tools { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 18px; min-height: var(--ms-control-height); }
.stock-prep-confirm__card > .stock-prep-confirm__tools { margin-inline-start: auto; }

.stock-prep-confirm__field { display: flex; flex-direction: column; gap: 5px; min-width: 0; color: var(--sub); font-size: 13px; }
.stock-prep-confirm__field :is(input, select) {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  height: var(--ms-control-height);
  padding: 0 10px;
  border: 1px solid color-mix(in srgb, var(--sub) 30%, var(--line));
  border-radius: 8px;
  background: var(--paper);
  color: var(--ink);
  font: inherit;
  font-size: 14px;
}
.stock-prep-confirm__bar .stock-prep-confirm__field { width: 210px; }
.stock-prep-confirm__bar .stock-prep-confirm__field + .stock-prep-confirm__field { width: 150px; }
.stock-prep-confirm__field :is(input, select):focus-visible { outline: 0; border-color: var(--blue); box-shadow: 0 0 0 3px var(--wash); }

.stock-prep-confirm__btn {
  min-height: var(--ms-control-height);
  padding: 4px 12px;
  border: 1px solid color-mix(in srgb, var(--sub) 30%, var(--line));
  border-radius: 8px;
  background: var(--paper);
  color: var(--ink);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}
.stock-prep-confirm__btn:enabled:hover { border-color: var(--blue); color: var(--blue); }
.stock-prep-confirm__btn--tinted { border-color: transparent; background: color-mix(in srgb, var(--blue) 8%, var(--paper)); color: var(--blue); }
.stock-prep-confirm__btn--solid,
.stock-prep-confirm__btn--solid:enabled:hover { border-color: var(--ms-color-primary); background: var(--ms-color-primary); color: #fff; }
.stock-prep-confirm__btn--solid:enabled:hover { filter: brightness(.93); }
.stock-prep-confirm__btn--start { align-self: flex-start; }
.stock-prep-confirm__quiet {
  padding: 4px 0;
  border: 0;
  background: transparent;
  color: var(--blue);
  font: inherit;
  text-align: start;
  cursor: pointer;
}
.stock-prep-confirm__quiet:enabled:hover { text-decoration: underline; }
.stock-prep-confirm :is(.stock-prep-confirm__btn, .stock-prep-confirm__quiet):disabled { opacity: .55; cursor: not-allowed; }
.stock-prep-confirm :is(button, summary):focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }

.stock-prep-confirm__error {
  padding: 11px 14px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--ms-color-danger) 8%, var(--paper));
  color: var(--sp-danger);
}
.stock-prep-confirm__error .stock-prep-confirm__hint { display: block; color: var(--ink); }

.stock-prep-confirm__notice { padding: 10px 14px; border-radius: 8px; background: var(--wash); }
.stock-prep-confirm__notice--warn { background: color-mix(in srgb, var(--ms-color-warning) 12%, var(--paper)); }

/* A grep-able identifier that is no longer the point of the line: still selectable and copyable,
   visibly subordinate to the sentence beside it. */
.stock-prep-confirm__token { margin-inline-start: 6px; color: var(--sub); font-size: 12px; word-break: break-all; }
.stock-prep-confirm__hint { color: var(--sub); font-size: 13px; }

/* 一线看得见自己工厂的项目 — the worklist is what an operator opens this page to see. */
.stock-prep-confirm__worklist { display: grid; gap: 10px; }
.stock-prep-confirm__worklist ul { display: grid; gap: 8px; padding: 0; list-style: none; }
.stock-prep-confirm__worklist-item {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
  width: 100%;
  padding: 8px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: transparent;
  color: var(--ink);
  font: inherit;
  text-align: start;
  cursor: pointer;
}
.stock-prep-confirm__worklist-item:enabled:hover,
.stock-prep-confirm__worklist-item[aria-pressed='true'] { border-color: var(--blue); background: var(--wash); }
.stock-prep-confirm__worklist-item:disabled { cursor: default; opacity: .6; }
.stock-prep-confirm__worklist-name { font-size: 15px; font-weight: 650; }
.stock-prep-confirm__worklist-no { color: var(--sub); font-size: 13px; }
.stock-prep-confirm__worklist-count { margin-inline-start: auto; color: var(--sp-warning); font-weight: 600; }
.stock-prep-confirm__worklist-count small { margin-inline-start: 6px; color: var(--sub); font-size: 13px; font-weight: 400; }

.stock-prep-confirm__elsewhere { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 16px; color: var(--sub); }

.stock-prep-confirm__empty { padding: 20px 16px; border: 1px solid var(--line); border-radius: 12px; background: var(--paper); text-align: center; }
.stock-prep-confirm__empty .stock-prep-confirm__hint { display: block; margin-top: 4px; }
.stock-prep-confirm__empty .stock-prep-confirm__btn { display: block; margin: 14px auto 0; }

.stock-prep-confirm__counts { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 16px; color: var(--sub); }
.stock-prep-confirm__counts strong { color: var(--ink); font-size: var(--ms-font-size-section-title); }
.stock-prep-confirm__counts small { font-size: 13px; }

.stock-prep-confirm__table { width: 100%; border: 1px solid var(--line); border-radius: 12px; border-spacing: 0; background: var(--paper); }
.stock-prep-confirm__table :is(th, td) { padding: 9px 12px; border-top: 1px solid var(--line); text-align: start; vertical-align: top; }
.stock-prep-confirm__table th { border-top: 0; color: var(--sub); font-weight: 500; }
.stock-prep-confirm__table th:nth-child(1) { width: 32%; }
.stock-prep-confirm__table th:nth-child(2) { width: 17%; }
.stock-prep-confirm__table th:nth-child(3) { width: 15%; }
.stock-prep-confirm__table tr.is-selected td { background: var(--wash); }
.stock-prep-confirm__what { font-weight: 600; }
.stock-prep-confirm__choice { display: block; margin-top: 4px; color: var(--sub); font-size: 13px; }
.stock-prep-confirm__ref .stock-prep-confirm__token { margin: 0; }
.stock-prep-confirm__act .stock-prep-confirm__quiet { margin-inline-start: 14px; }
.stock-prep-confirm__act .stock-prep-confirm__quiet:first-child { margin-inline-start: 0; }
.stock-prep-confirm__act .stock-prep-confirm__quiet + .stock-prep-confirm__hint { margin-inline-start: 14px; }
.stock-prep-confirm__badge {
  --tone: var(--sub);
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 8px;
  font-size: 13px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--tone) 9%, var(--paper));
  color: var(--tone);
  font-weight: 500;
}
.stock-prep-confirm__badge::before { content: ''; flex: none; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.stock-prep-confirm__badge[data-status='pending'] { --tone: var(--ms-color-warning); color: var(--sp-warning); }
.stock-prep-confirm__badge[data-status='confirmed'] { --tone: var(--ms-color-success); color: var(--sp-success); }

/* The reason a row cannot be decided here sits under its disabled button. */
.stock-prep-confirm .stock-prep-confirm__row-hint { max-width: 36em; margin-top: 6px; color: var(--sub); font-size: 13px; }

.stock-prep-confirm__pane { display: grid; gap: 8px; }
.stock-prep-confirm__pane dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 16px; }
.stock-prep-confirm__pane dt { color: var(--sub); }

.stock-prep-confirm__form { display: grid; gap: 14px; border-color: var(--blue); }
.stock-prep-confirm__form .stock-prep-confirm__field { max-width: 460px; }
.stock-prep-confirm__effect { display: block; color: var(--ink); font-size: 14px; }
.stock-prep-confirm__submit { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; }

.stock-prep-confirm__fold { color: var(--sub); }
.stock-prep-confirm__fold > summary { width: fit-content; max-width: 100%; padding: 6px 0; cursor: pointer; }
.stock-prep-confirm__fold > summary:hover { color: var(--blue); }
.stock-prep-confirm__fold-body {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 14px;
  margin-top: 6px;
  padding: 14px 16px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--paper);
}
.stock-prep-confirm__fold-body > :is(p, small) { flex-basis: 100%; }

@container confirm (max-width: 760px) {
  .stock-prep-confirm__bar .stock-prep-confirm__field,
  .stock-prep-confirm__bar .stock-prep-confirm__field + .stock-prep-confirm__field { flex: 1 1 140px; width: auto; }
  .stock-prep-confirm__card > .stock-prep-confirm__tools { flex-basis: 100%; margin: 0; min-height: 0; }
  .stock-prep-confirm__worklist-count { flex-basis: 100%; margin: 0; }
  /* One card per row; the header row would repeat what each cell already says. */
  .stock-prep-confirm__table, .stock-prep-confirm__table tbody { display: block; }
  .stock-prep-confirm__table thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .stock-prep-confirm__table tr { display: grid; gap: 8px; padding: 14px; border-top: 1px solid var(--line); }
  .stock-prep-confirm__table tbody tr:first-child { border-top: 0; }
  .stock-prep-confirm__table tr.is-selected { background: var(--wash); }
  .stock-prep-confirm__table td { padding: 0; border: 0; }
  .stock-prep-confirm__choice { display: inline-block; margin: 0 0 0 10px; }
  .stock-prep-confirm__ref::before { content: attr(data-label) ' '; color: var(--sub); font-size: 12px; }
}
</style>
